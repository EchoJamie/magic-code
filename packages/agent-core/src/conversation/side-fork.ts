/**
 * 内存态多轮只读旁路分支（`/btw`）——在不打断主循环、不写入任何持久化存储的前提下，
 * 冻结主会话当前上下文快照，提供 100% 命中热 Prompt Cache 的多轮只读问答分支。
 */

import {
  IMAGE_TOTAL_MAX_BYTES,
  decodeBase64Strict,
  validateImageBytes,
  type BlobRef,
  type EventDataOf,
  type InputRef,
  type InputRefEntry,
  type Material,
  type MaterialRequest,
  type ModelErrorTier,
  type ModelMessage,
  type SessionId,
  type ToolSpec,
  type UserMessageContent,
} from '@magic/protocol'
import { BTW_INSTRUCTION_MARKER } from '../model/ai-sdk.ts'
import type {
  EventStamper,
  Materials,
  ModelGateway,
  RecordsService,
  Skills,
  WorkingNotes,
} from '../ports.ts'
import {
  COMPACTION_HANDOFF_PREFIX,
  appendUserTail,
  assembleContext,
  ephemeralUserBodyOf,
  messageTokens,
  type EphemeralRefEntry,
} from './context.ts'
import { imageRefusalReasonFromInputRefs } from './input-intake.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import { preparationReserve, type PreparationCapacity } from './organize.ts'
import { readSessionRefEntry } from './refs.ts'
import { buildStaticSystemPrompt, renderPlanBlock } from './turn-cycle.ts'
import { collaborationPrompt, type CollaborationBoundary } from './work-coordination.ts'

export const MAX_BTW_FORKS_PER_SESSION = 2
export const MAX_BTW_TURNS = 20
export const BTW_FORK_IDLE_TTL_MS = 15 * 60_000
export const BTW_TURN_TIMEOUT_MS = 90_000

const FOLD_BTW_TOOL_CHARS = 8_000
const LIVE_STREAM_TAIL_LIMIT = 1_500
const LIVE_TOOL_TAIL_LIMIT = 500

async function sessionOwnsImageBlob(
  records: Pick<RecordsService, 'readEntries'>,
  session: SessionId,
  blob: BlobRef,
): Promise<boolean> {
  for await (const entry of records.readEntries(session)) {
    const payload = entry.payload as
      | { readonly refs?: readonly InputRefEntry[]; readonly inputRefs?: readonly InputRef[] }
      | undefined
    if (payload === undefined) continue
    if (Array.isArray(payload.refs) && payload.refs.some((ref) => ref.kind === 'image' && ref.blob === blob)) {
      return true
    }
    if (
      Array.isArray(payload.inputRefs) &&
      payload.inputRefs.some((ref) => ref.kind === 'image' && ref.blob === blob)
    ) {
      return true
    }
  }
  return false
}

export type MainLiveSnapshot = {
  /** 主循环当前是否有活跃轮次在跑。 */
  readonly turnOpen: boolean
  /** 主循环正在流式生成但尚未落入条目的助手正文末尾预览。 */
  readonly streamingTextTail?: string
  /** 主循环此刻正在前台执行的工具列表（名称 + 简要输出尾行）。 */
  readonly runningTools?: readonly { readonly name: string; readonly tail?: string }[]
  /** 宿主只读运行态补充（如当前活跃工作树或后台命令快照）。 */
  readonly dynamicState?: string
}

export type BtwAskRequest = {
  readonly forkId: string
  readonly requestId: string
  readonly text: string
  readonly refs?: readonly InputRef[]
  readonly liveSnapshot?: MainLiveSnapshot
  readonly onState: (payload: EventDataOf['btw.state']) => void
}

export type SideForkDeps = {
  readonly session: SessionId
  readonly runtime: LoopRuntime
  readonly gateway: () => ModelGateway
  readonly records: RecordsService
  readonly tools: () => readonly ToolSpec[]
  readonly materials?: Materials | undefined
  readonly skills?: Skills | undefined
  readonly notes?: WorkingNotes | undefined
  readonly collaboration?: CollaborationBoundary | undefined
  readonly acceptsImages?: (() => boolean | undefined) | undefined
  readonly capacity?: (() => PreparationCapacity) | undefined
  readonly now: () => number
  readonly idleTtlMs?: number | undefined
  readonly turnTimeoutMs?: number | undefined
}

export type SideForkManager = {
  ask(request: BtwAskRequest): Promise<void>
  cancel(forkId: string, requestId?: string): void
  close(forkId: string): void
  closeAll(): void
  activeCount(): number
}

type ActiveTurn = {
  readonly requestId: string
  readonly controller: AbortController
  cancelledByUser: boolean
  evictedReason?: string | undefined
}

type SideFork = {
  readonly forkId: string
  readonly createdAt: number
  lastActiveAt: number
  /** 首轮冻结的静态系统提示词 + 已落账历史消息（已剔除末尾悬空空壳 assistant）。 */
  readonly baseMessages: readonly ModelMessage[]
  /** 首轮冻结的工具规格表（仅供对齐主会话 Prompt Cache 前缀，绝不挂载执行器）。 */
  readonly tools: readonly ToolSpec[]
  /** 已完成的旁路多轮对话对（字节严格不可变，保障第 2..N 轮前缀缓存连续命中）。 */
  readonly turns: ModelMessage[]
  turnCount: number
  active?: ActiveTurn | undefined
  idleTimer?: ReturnType<typeof setTimeout> | undefined
  onEvicted?: ((payload: EventDataOf['btw.state']) => void) | undefined
}

function formatWorkspaceImageRefusal(
  acceptsImages: (() => boolean | undefined) | undefined,
  imageNames: readonly string[],
): string | undefined {
  if (imageNames.length === 0 || acceptsImages?.() !== false) return undefined
  const which = imageNames.join(' · ')
  return (
    `这一条带${imageNames.length === 1 ? '了一张图片' : `了 ${imageNames.length} 张图片`}（${which}），` +
    `而当前模型明确不支持图片输入——换一个支持看图的模型（用 /model 看此刻是谁），` +
    `或把这几处图片引用去掉再发（这一条没跑，原稿还在）。`
  )
}

/**
 * 剔除基线中所有在途未闭合或纯空白无配对工具的空壳 `assistant` 消息。
 *
 * 主循环写下纯工具调用（或仅吐出 `\n\n` 前导空白）`assistant` 条目、工具尚在执行未回填 `tool-result` 时，
 * `assembleContext` 会剥离未配对 `toolCalls` 并留下 `content.trim() === ''` 的空 `assistant` 消息
 * （若期间收到协作看板消息，该空壳消息还可能位于数组中部而非末尾）；
 * 过滤全部无工具纯空白 `assistant` 既根绝 Anthropic 空文本块 HTTP 400，又避免把 `cache_control` 浪费在空白块上。
 */
export function sanitizeBaseMessages(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.filter(
    (msg, index) =>
      index === 0 ||
      !(msg.role === 'assistant' && msg.content.trim() === '' && (msg.toolCalls?.length ?? 0) === 0),
  )
}

function partitionUserTurns(messages: readonly ModelMessage[]): ModelMessage[][] {
  const groups: ModelMessage[][] = []
  let index = 0
  while (index < messages.length) {
    if (messages[index]!.role !== 'user') {
      let end = index + 1
      while (end < messages.length && messages[end]!.role !== 'user') end += 1
      groups.push(messages.slice(index, end))
      index = end
      continue
    }
    let end = index + 1
    while (end < messages.length && messages[end]!.role !== 'user') end += 1
    groups.push(messages.slice(index, end))
    index = end
  }
  return groups
}

function fitEphemeralBase(
  baseMessages: readonly ModelMessage[],
  turns: readonly ModelMessage[],
  userMessage: ModelMessage,
  budget: number | undefined,
): { readonly ok: true; readonly base: readonly ModelMessage[] } | { readonly ok: false; readonly reason: string } {
  if (budget === undefined) return { ok: true, base: baseMessages }
  const room = Math.max(0, budget - preparationReserve(budget))
  const tailTokens = turns.reduce((sum, msg) => sum + messageTokens(msg), 0) + messageTokens(userMessage)
  const totalWith = (candidate: readonly ModelMessage[]) =>
    candidate.reduce((sum, msg) => sum + messageTokens(msg), 0) + tailTokens

  if (totalWith(baseMessages) <= room) return { ok: true, base: baseMessages }

  const folded = baseMessages.map((msg) =>
    msg.role === 'tool' && msg.ok && msg.output.length > FOLD_BTW_TOOL_CHARS
      ? { ...msg, output: `【较早工具结果已折叠 · ${msg.output.length} 字符】` }
      : msg,
  )
  if (totalWith(folded) <= room) return { ok: true, base: folded }

  let headCount = folded.length > 0 && folded[0]!.role === 'system' ? 1 : 0
  const second = folded[headCount]
  if (second?.role === 'user' && typeof second.content === 'string' && second.content.startsWith(COMPACTION_HANDOFF_PREFIX)) {
    headCount += 1
  }
  const head = folded.slice(0, headCount)
  const groups = partitionUserTurns(folded.slice(headCount))
  while (groups.length > 0 && totalWith([...head, ...groups.flat()]) > room) {
    groups.shift()
    while (groups.length > 0 && groups[0]![0]?.role !== 'user') {
      groups.shift()
    }
  }
  while (groups.length > 0 && groups[0]![0]?.role !== 'user' && head.every((m) => m.role === 'system')) {
    groups.shift()
  }
  const trimmed = [...head, ...groups.flat()]
  const estimated = totalWith(trimmed)
  if (estimated <= room) return { ok: true, base: trimmed }

  return {
    ok: false,
    reason: `本次旁路快问约 ${estimated} tokens，超出当前模型输入预算 ${room}（窗口输入上限 ${budget}）；请减少引用材料或关闭视窗重新提问`,
  }
}

function sanitizeSurrogateEdges(raw: string): string {
  let start = 0
  let end = raw.length
  while (start < end) {
    const code = raw.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
    else break
  }
  while (end > start) {
    const code = raw.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
    else break
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end)
}

function clipTail(rawText: string, maxChars: number): string {
  const text = sanitizeSurrogateEdges(rawText)
  if (text.length <= maxChars) return text
  const start = text.length - maxChars
  const first = text.charCodeAt(start)
  const safeStart = first >= 0xdc00 && first <= 0xdfff ? start + 1 : start
  return `…${text.slice(safeStart)}`
}

function formatLiveContextSection(
  snapshot: MainLiveSnapshot | undefined,
  planBlock: string | undefined,
  collabBlock: string | undefined,
): string {
  const sections: string[] = []
  if (planBlock !== undefined && planBlock.trim() !== '') {
    sections.push(planBlock.trim())
  }
  if (collabBlock !== undefined && collabBlock.trim() !== '') {
    sections.push(collabBlock.trim())
  }
  if (snapshot?.dynamicState !== undefined && snapshot.dynamicState.trim() !== '') {
    sections.push(snapshot.dynamicState.trim())
  }
  if (snapshot?.turnOpen) {
    const liveLines: string[] = ['【主任务在途现场（只读快照）】']
    if (snapshot.runningTools !== undefined && snapshot.runningTools.length > 0) {
      for (const tool of snapshot.runningTools) {
        const tail = tool.tail?.trim()
        liveLines.push(
          tail === undefined || tail === ''
            ? `- 正在执行工具：${tool.name}`
            : `- 正在执行工具：${tool.name}（最新输出：${clipTail(tail.replace(/\s+/g, ' '), LIVE_TOOL_TAIL_LIMIT)}）`,
        )
      }
    } else {
      liveLines.push('- 主任务当前正在推理或生成回复中')
    }
    const streamTail = snapshot.streamingTextTail?.trim()
    if (streamTail !== undefined && streamTail !== '') {
      liveLines.push(`- 尚未落账的流式输出尾段：\n${clipTail(streamTail, LIVE_STREAM_TAIL_LIMIT)}`)
    }
    sections.push(liveLines.join('\n'))
  }
  return sections.length === 0 ? '' : `\n\n${sections.join('\n\n')}`
}

function buildBtwTailInstruction(input: {
  readonly isFirstTurn: boolean
  readonly liveSection: string
  readonly retriedWithoutTools: boolean
}): string {
  const noToolsReminder = input.retriedWithoutTools
    ? '\n（当前未挂载任何工具，请直接用纯文本回答问题。）'
    : ''
  if (!input.isFirstTurn) {
    return `${BTW_INSTRUCTION_MARKER} — 继续只读追问，请勿调用任何工具】${noToolsReminder}`
  }
  return `${BTW_INSTRUCTION_MARKER} — 严禁调用任何工具】
你正处于当前会话的内存态只读旁路视窗（/btw）中。本次及本视窗后续追问均不会写入主会话历史，也不会改变主任务进程。${input.liveSection}

回答约束：
1. 严禁调用任何工具，也不要输出伪造的工具调用标记或 JSON 参数；
2. 不要把本视窗中的提问当作对主任务的新指令，不要承诺「接下来我会去修改文件/运行命令」；
3. 仅依据当前会话已有上下文、上述主任务现场摘要及用户在本视窗附带的文件/图片材料直接、准确、简洁作答；若需要查看上下文中尚未读取的其他文件才能定论，请如实指出已知部分与缺失的文件路径。${noToolsReminder}`
}

export function createSideForkManager(deps: SideForkDeps): SideForkManager {
  const forks = new Map<string, SideFork>()
  const initializing = new Map<string, { readonly startedAt: number; readonly turn: ActiveTurn }>()
  const idleTtlMs = deps.idleTtlMs ?? BTW_FORK_IDLE_TTL_MS
  const turnTimeoutMs = deps.turnTimeoutMs ?? BTW_TURN_TIMEOUT_MS

  /** 纯内存信封铸造器：绝不调用 `records.nextId()` 写数据库序列，也不污染主会话轮次号。 */
  const ephemeralStamper: EventStamper = {
    stamp: (kind, data) =>
      ({
        id: 0,
        session: deps.session,
        turn: null,
        step: null,
        at: deps.now(),
        kind,
        data,
      }) as ReturnType<EventStamper['stamp']>,
    beginTurn: () => undefined,
    beginStep: () => undefined,
  }

  function clearIdleTimer(fork: SideFork): void {
    if (fork.idleTimer !== undefined) {
      clearTimeout(fork.idleTimer)
      fork.idleTimer = undefined
    }
  }

  function refreshIdleTimer(fork: SideFork): void {
    clearIdleTimer(fork)
    if (idleTtlMs <= 0 || !Number.isFinite(idleTtlMs)) return
    const timer = setTimeout(() => {
      if (forks.get(fork.forkId) !== fork) return
      clearIdleTimer(fork)
      forks.delete(fork.forkId)
      const reason = '旁路视窗空闲超时已自动释放，请按 Esc 返回后重新打开 /btw'
      if (fork.active !== undefined) {
        fork.active.evictedReason = reason
        fork.active.controller.abort()
      } else {
        fork.onEvicted?.({
          forkId: fork.forkId,
          requestId: '',
          state: 'failed',
          forkTerminated: true,
          reason,
        })
      }
    }, idleTtlMs)
    timer.unref?.()
    fork.idleTimer = timer
  }

  function evictIfAtCapacity(incomingForkId: string): void {
    const occupiedCount =
      forks.size + [...initializing.keys()].filter((id) => id !== incomingForkId && !forks.has(id)).length
    if (forks.has(incomingForkId) || occupiedCount < MAX_BTW_FORKS_PER_SESSION) return
    let victim: SideFork | undefined
    for (const candidate of forks.values()) {
      if (candidate.active === undefined) {
        if (victim === undefined || candidate.lastActiveAt < victim.lastActiveAt) {
          victim = candidate
        }
      }
    }
    if (victim !== undefined) {
      evictFork(victim.forkId, '同一会话并发旁路视窗已达上限，较早视窗已被回收')
      return
    }
    let earliestId: string | undefined
    let earliestAt = Number.POSITIVE_INFINITY
    for (const candidate of forks.values()) {
      if (candidate.lastActiveAt < earliestAt) {
        earliestAt = candidate.lastActiveAt
        earliestId = candidate.forkId
      }
    }
    for (const [id, init] of initializing.entries()) {
      if (id !== incomingForkId && init.startedAt < earliestAt) {
        earliestAt = init.startedAt
        earliestId = id
      }
    }
    if (earliestId !== undefined) {
      evictFork(earliestId, '同一会话并发旁路视窗已达上限，较早视窗已被回收')
    }
  }

  async function loadEphemeralRefs(
    refs: readonly InputRef[],
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly refs: readonly EphemeralRefEntry[] } | { readonly ok: false; readonly reason: string }> {
    if (refs.length === 0) return { ok: true, refs: [] }
    const ordered = [...refs].sort((left, right) => left.at - right.at)

    const earlyRefusal = imageRefusalReasonFromInputRefs(deps.acceptsImages, ordered)
    if (earlyRefusal !== undefined) return { ok: false, reason: earlyRefusal }

    const decodedImages = new Map<number, { readonly bytes: Uint8Array; readonly mime: string }>()
    let totalImageBytes = 0

    for (let i = 0; i < ordered.length; i += 1) {
      const ref = ordered[i]!
      if (ref.kind !== 'image') continue
      if (ref.data !== undefined) {
        const bytes = decodeBase64Strict(ref.data)
        if (bytes === undefined) {
          return { ok: false, reason: `图片「${ref.name}」不是有效的 base64 数据（此刻一份都没送出去）。` }
        }
        const checked = validateImageBytes(bytes, `图片「${ref.name}」`)
        if (!checked.ok) return { ok: false, reason: checked.reason }
        totalImageBytes += bytes.length
        if (totalImageBytes > IMAGE_TOTAL_MAX_BYTES) {
          return {
            ok: false,
            reason: `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再发（此刻一份都没送出去）。`,
          }
        }
        decodedImages.set(i, { bytes, mime: checked.mime })
        continue
      }
      if (ref.blob === undefined) {
        return { ok: false, reason: `图片「${ref.name}」缺少字节或记录引用（此刻一份都没送出去）。` }
      }
      try {
        const owned = await sessionOwnsImageBlob(deps.records, deps.session, ref.blob)
        if (!owned) {
          return {
            ok: false,
            reason: `当前会话记录里找不到图片「${ref.name}」（可能属于其他会话或记录已不可达），拒绝读取。`,
          }
        }
        const bytes = await deps.records.blobs.get(ref.blob)
        const checked = validateImageBytes(bytes, `图片「${ref.name}」`)
        if (!checked.ok) return { ok: false, reason: checked.reason }
        totalImageBytes += bytes.length
        if (totalImageBytes > IMAGE_TOTAL_MAX_BYTES) {
          return {
            ok: false,
            reason: `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再发（此刻一份都没送出去）。`,
          }
        }
        decodedImages.set(i, { bytes, mime: checked.mime })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return { ok: false, reason: `图片「${ref.name}」读取失败（${detail}）。` }
      }
    }

    const wanted = ordered.filter((ref) => ref.kind === 'file' || ref.kind === 'dir')
    if (wanted.length > 0 && deps.materials === undefined) {
      return { ok: false, reason: '这次装配没有接材料来源——文件 / 目录引用取不了，所以这一条没跑' }
    }

    let materials: readonly Material[] = []
    if (wanted.length > 0) {
      const requests: MaterialRequest[] = wanted.map((ref) =>
        ref.kind === 'dir'
          ? { kind: 'dir', source: ref.source, ...(ref.external === true ? { external: true as const } : {}) }
          : { kind: 'file', source: ref.source, ...(ref.external === true ? { external: true as const } : {}) },
      )
      const loaded = await deps.materials!.load(requests, signal)
      if (!loaded.ok) return { ok: false, reason: loaded.reason }
      materials = loaded.materials
    }

    const workspaceImageNames: string[] = []
    for (const material of materials) {
      if (material.kind !== 'image') continue
      workspaceImageNames.push(material.name)
      totalImageBytes += material.bytes.length
      if (totalImageBytes > IMAGE_TOTAL_MAX_BYTES) {
        return {
          ok: false,
          reason: `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再发（此刻一份都没送出去）。`,
        }
      }
    }
    const workspaceImageRefusal = formatWorkspaceImageRefusal(deps.acceptsImages, workspaceImageNames)
    if (workspaceImageRefusal !== undefined) return { ok: false, reason: workspaceImageRefusal }

    const resolved: EphemeralRefEntry[] = []
    let matIndex = 0
    for (let i = 0; i < ordered.length; i += 1) {
      const ref = ordered[i]!
      if (ref.kind === 'note') {
        if (ref.session !== deps.session || deps.notes === undefined) {
          return { ok: false, reason: '笔记对象与当前会话不一致或未启用工作笔记' }
        }
        try {
          const current = await deps.notes.read({ path: ref.source })
          if (!current.page) return { ok: false, reason: `所选笔记「${ref.source}」不存在` }
          const page = current.page
          resolved.push({
            kind: 'note',
            at: ref.at,
            marker: ref.marker,
            source: ref.source,
            session: ref.session,
            label: ref.source,
            text: `当前工作笔记 ${page.absolute}${page.complete ? '' : `（节选，后续从字符 ${page.next}起）`}：\n${page.text}`,
          })
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
        continue
      }
      if (ref.kind === 'session') {
        try {
          resolved.push(await readSessionRefEntry(ref, deps.records, { resolveUnboundThrough: true }))
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
        continue
      }
      if (ref.kind === 'skill') {
        if (deps.skills === undefined) {
          return { ok: false, reason: '这次装配没有接技能来源——选定的技能取不了，所以这一条没跑' }
        }
        const read = await deps.skills.readMain(ref.name, ref.source, signal)
        if (!read.ok) return { ok: false, reason: read.reason }
        resolved.push({
          kind: 'skill',
          at: ref.at,
          marker: ref.marker,
          name: read.material.skill.name,
          source: read.material.skill.path,
          label: read.material.skill.label,
          text: read.material.text,
        })
        continue
      }
      if (ref.kind === 'image') {
        const decoded = decodedImages.get(i)!
        resolved.push({
          kind: 'image',
          at: ref.at,
          marker: ref.marker,
          source: ref.source,
          label: ref.label,
          name: ref.name,
          mime: decoded.mime,
          bytes: decoded.bytes,
          ...(ref.external === true ? { external: true as const } : {}),
        })
        continue
      }

      const material = materials[matIndex++]
      if (material === undefined) {
        return { ok: false, reason: `材料没能取齐（${ref.marker}）——请重新发送这一条` }
      }
      if (material.kind === 'image') {
        resolved.push({
          kind: 'image',
          at: ref.at,
          marker: ref.marker,
          source: material.path,
          label: material.label,
          name: material.name,
          mime: material.mime,
          bytes: material.bytes,
          ...(ref.kind === 'file' && ref.external === true ? { external: true as const } : {}),
        })
      } else if (material.kind === 'dir') {
        resolved.push({
          kind: 'dir',
          at: ref.at,
          marker: ref.marker,
          source: material.path,
          label: material.label,
          text: material.text,
          ...(material.omitted === undefined ? {} : { omitted: material.omitted }),
        })
      } else {
        resolved.push({
          kind: 'file',
          at: ref.at,
          marker: ref.marker,
          source: material.path,
          label: material.label,
          text: material.text,
          ...(material.truncated === true ? { truncated: true as const } : {}),
          ...(ref.kind === 'file' && ref.external === true ? { external: true as const } : {}),
        })
      }
    }

    return { ok: true, refs: resolved }
  }

  async function ensureFork(forkId: string, signal: AbortSignal, activeTurn: ActiveTurn): Promise<SideFork> {
    const existing = forks.get(forkId)
    if (existing !== undefined) return existing

    evictIfAtCapacity(forkId)
    const staticSystem = await buildStaticSystemPrompt(deps.runtime, signal, { readOnly: true })
    if (signal.aborted || initializing.get(forkId)?.turn !== activeTurn) {
      throw new Error('旁路视窗在初始化阶段已中止')
    }
    const budget = deps.capacity?.().inputBudget
    const pruneRoom = budget === undefined ? undefined : Math.max(0, budget - preparationReserve(budget))
    const rawBase = await assembleContext({
      records: deps.records,
      session: deps.session,
      systemPrompt: staticSystem,
      advancePrune: false,
      pruneRoom,
    })
    if (signal.aborted || initializing.get(forkId)?.turn !== activeTurn) {
      throw new Error('旁路视窗在初始化阶段已中止')
    }
    const createdAt = deps.now()
    const created: SideFork = {
      forkId,
      createdAt,
      lastActiveAt: createdAt,
      baseMessages: sanitizeBaseMessages(rawBase),
      tools: [...deps.tools()],
      turns: [],
      turnCount: 0,
      active: activeTurn,
    }
    initializing.delete(forkId)
    forks.set(forkId, created)
    return created
  }

  function dropEmptyUncommittedFork(fork: SideFork): void {
    if (fork.turnCount === 0 && fork.turns.length === 0 && forks.get(fork.forkId) === fork) {
      clearIdleTimer(fork)
      forks.delete(fork.forkId)
    }
  }

  function cancel(forkId: string, requestId?: string): void {
    const init = initializing.get(forkId)
    if (init !== undefined && (requestId === undefined || init.turn.requestId === requestId)) {
      init.turn.cancelledByUser = true
      init.turn.controller.abort()
      return
    }
    const fork = forks.get(forkId)
    if (fork?.active === undefined) return
    if (requestId !== undefined && fork.active.requestId !== requestId) return
    fork.active.cancelledByUser = true
    fork.active.controller.abort()
  }

  function evictFork(forkId: string, reason: string): void {
    const init = initializing.get(forkId)
    if (init !== undefined) {
      initializing.delete(forkId)
      init.turn.evictedReason = reason
      init.turn.controller.abort()
    }
    const fork = forks.get(forkId)
    if (fork === undefined) return
    clearIdleTimer(fork)
    forks.delete(forkId)
    if (fork.active !== undefined) {
      fork.active.evictedReason = reason
      fork.active.controller.abort()
    } else {
      fork.onEvicted?.({
        forkId,
        requestId: '',
        state: 'failed',
        forkTerminated: true,
        reason,
      })
    }
  }

  function close(forkId: string): void {
    const init = initializing.get(forkId)
    if (init !== undefined) {
      initializing.delete(forkId)
      init.turn.cancelledByUser = true
      init.turn.controller.abort()
    }
    const fork = forks.get(forkId)
    if (fork === undefined) return
    clearIdleTimer(fork)
    forks.delete(forkId)
    if (fork.active !== undefined) {
      fork.active.cancelledByUser = true
      fork.active.controller.abort()
    }
  }

  function closeAll(): void {
    for (const forkId of [...initializing.keys()]) {
      close(forkId)
    }
    for (const forkId of [...forks.keys()]) {
      close(forkId)
    }
  }

  async function ask(request: BtwAskRequest): Promise<void> {
    const { forkId, requestId } = request
    const refs = request.refs ?? []
    if (request.text.trim() === '' && refs.length === 0) {
      request.onState({
        forkId,
        requestId,
        state: 'failed',
        beforeFirstToken: true,
        reason: '旁路快问内容不能为空',
      })
      return
    }

    const existing = forks.get(forkId)
    if (existing?.active !== undefined || initializing.has(forkId)) {
      request.onState({
        forkId,
        requestId,
        state: 'failed',
        beforeFirstToken: true,
        reason: '上一轮旁路快问仍在生成中，请等待完成或按 Esc 停止后再追问',
      })
      return
    }
    if (existing !== undefined && existing.turnCount >= MAX_BTW_TURNS) {
      request.onState({
        forkId,
        requestId,
        state: 'failed',
        beforeFirstToken: true,
        reason: `当前旁路视窗已达 ${MAX_BTW_TURNS} 轮上限；请按 q 退出并重新打开 /btw 以刷新上下文`,
      })
      return
    }

    const controller = new AbortController()
    const activeTurn: ActiveTurn = { requestId, controller, cancelledByUser: false }
    let timedOut = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let fork: SideFork | undefined
    try {
      timeoutTimer =
        turnTimeoutMs > 0 && Number.isFinite(turnTimeoutMs)
          ? setTimeout(() => {
              timedOut = true
              controller.abort()
            }, turnTimeoutMs)
          : undefined
      timeoutTimer?.unref?.()

      if (existing !== undefined) {
        fork = existing
        fork.active = activeTurn
        fork.onEvicted = request.onState
        fork.lastActiveAt = deps.now()
        clearIdleTimer(fork)
      } else {
        initializing.set(forkId, { startedAt: deps.now(), turn: activeTurn })
      }
      if (fork === undefined) {
        fork = await ensureFork(forkId, controller.signal, activeTurn)
        if (fork.active !== undefined && fork.active !== activeTurn) {
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: true,
            reason: '上一轮旁路快问仍在生成中，请等待完成或按 Esc 停止后再追问',
          })
          return
        }
        fork.active = activeTurn
        fork.onEvicted = request.onState
        fork.lastActiveAt = deps.now()
        clearIdleTimer(fork)
      }

      const settlePreStreamAbort = (): boolean => {
        if (!controller.signal.aborted && forks.get(forkId) === fork) return false
        if (fork !== undefined && forks.get(forkId) === fork) {
          dropEmptyUncommittedFork(fork)
        }
        if (activeTurn.evictedReason !== undefined) {
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            forkTerminated: true,
            beforeFirstToken: true,
            reason: activeTurn.evictedReason,
          })
        } else if (activeTurn.cancelledByUser || !timedOut) {
          request.onState({
            forkId,
            requestId,
            state: 'cancelled',
            beforeFirstToken: true,
          })
        } else {
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: true,
            reason: `旁路快问超时（超过 ${Math.ceil(turnTimeoutMs / 1000)} 秒未完成）`,
          })
        }
        return true
      }

      if (settlePreStreamAbort()) return
      const loadedRefs = await loadEphemeralRefs(refs, controller.signal)
      if (settlePreStreamAbort()) return
      if (!loadedRefs.ok) {
        dropEmptyUncommittedFork(fork)
        request.onState({
          forkId,
          requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: loadedRefs.reason,
        })
        return
      }

      const expandedBody: UserMessageContent = ephemeralUserBodyOf(request.text, loadedRefs.refs)
      const isFirstTurn = fork.turnCount === 0
      const planBlock = isFirstTurn ? renderPlanBlock(deps.runtime) : undefined
      const collabBlock =
        isFirstTurn && deps.collaboration !== undefined
          ? (await collaborationPrompt('', deps.collaboration)).trim()
          : undefined
      if (settlePreStreamAbort()) return
      const liveSection = isFirstTurn ? formatLiveContextSection(request.liveSnapshot, planBlock, collabBlock) : ''

      let activeTools: readonly ToolSpec[] | undefined = fork.tools.length > 0 ? fork.tools : undefined
      let retriedWithoutTools = false

      for (;;) {
        const tailInstruction = buildBtwTailInstruction({
          isFirstTurn,
          liveSection,
          retriedWithoutTools,
        })
        const userMessage: ModelMessage = {
          role: 'user',
          content: appendUserTail(expandedBody, tailInstruction),
        }
        const fitted = fitEphemeralBase(fork.baseMessages, fork.turns, userMessage, deps.capacity?.().inputBudget)
        if (!fitted.ok) {
          dropEmptyUncommittedFork(fork)
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: true,
            reason: fitted.reason,
          })
          return
        }

        let model: string | undefined
        let provider: string | undefined
        let announcedThinking = false
        let text = ''
        let failure: { readonly tier: ModelErrorTier; readonly message: string } | undefined

        const stream = deps.gateway().stream(
          {
            messages: [...fitted.base, ...fork.turns, userMessage],
            ...(activeTools !== undefined ? { tools: activeTools } : {}),
          },
          {
            signal: controller.signal,
            stamper: ephemeralStamper,
          },
        )
        void stream.result.catch(() => {})

        try {
          for await (const event of stream.events) {
            if (event.kind === 'model.call.start') {
              model = event.data.model
              provider = event.data.provider
              continue
            }
            if (event.kind === 'model.delta') {
              if (event.data.channel === 'thinking' && !announcedThinking && text === '') {
                announcedThinking = true
                request.onState({
                  forkId,
                  requestId,
                  state: 'thinking',
                  ...(model === undefined ? {} : { model }),
                  ...(provider === undefined ? {} : { provider }),
                })
              } else if (event.data.channel === 'text' && event.data.text !== '') {
                text += event.data.text
                request.onState({
                  forkId,
                  requestId,
                  state: 'streaming',
                  delta: event.data.text,
                  ...(model === undefined ? {} : { model }),
                  ...(provider === undefined ? {} : { provider }),
                })
              }
              continue
            }
            if (event.kind === 'model.error') {
              failure = event.data
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            failure ??= { tier: 'terminal', message: error instanceof Error ? error.message : String(error) }
          }
        }

        const result = await stream.result.catch(() => ({
          complete: false,
          finishReason: 'error' as const,
          toolCalls: undefined,
        }))

        const unsupportedToolsFailure =
          failure !== undefined && failure.message.includes('不支持工具调用')
        if (
          !controller.signal.aborted &&
          text.trim() === '' &&
          !retriedWithoutTools &&
          activeTools !== undefined &&
          (unsupportedToolsFailure ||
            (failure === undefined &&
              (result.finishReason === 'tool-calls' || (result.toolCalls?.length ?? 0) > 0)))
        ) {
          retriedWithoutTools = true
          activeTools = undefined
          continue
        }

        const streamAborted = (result as { readonly aborted?: boolean }).aborted === true
        const streamIncomplete = result.complete === false || result.finishReason === 'error' || streamAborted
        if (!controller.signal.aborted && failure === undefined && streamIncomplete) {
          failure = {
            tier: 'transient',
            message: streamAborted ? '上游模型流意外中断' : '上游模型流未正常结束',
          }
        }

        const identity = {
          ...(model === undefined ? {} : { model }),
          ...(provider === undefined ? {} : { provider }),
        }
        const stillMounted = forks.get(forkId) === fork

        const hasMeaningfulText = text.trim() !== ''

        if (activeTurn.evictedReason !== undefined) {
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            forkTerminated: true,
            beforeFirstToken: !hasMeaningfulText,
            reason: activeTurn.evictedReason,
            ...identity,
          })
          return
        }

        if (activeTurn.cancelledByUser || (!timedOut && controller.signal.aborted)) {
          if (stillMounted && hasMeaningfulText) {
            fork.turns.push(userMessage, { role: 'assistant', content: `${text}\n\n[用户已中止本次生成]` })
            fork.turnCount += 1
          } else if (stillMounted) {
            dropEmptyUncommittedFork(fork)
          }
          request.onState({
            forkId,
            requestId,
            state: 'cancelled',
            beforeFirstToken: !hasMeaningfulText,
            ...identity,
          })
          return
        }

        if (timedOut) {
          if (stillMounted && hasMeaningfulText) {
            fork.turns.push(userMessage, { role: 'assistant', content: `${text}\n\n[生成超时中断]` })
            fork.turnCount += 1
          } else if (stillMounted) {
            dropEmptyUncommittedFork(fork)
          }
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: !hasMeaningfulText,
            reason: `旁路快问超时（超过 ${Math.ceil(turnTimeoutMs / 1000)} 秒未完成）`,
            ...identity,
          })
          return
        }

        if (failure !== undefined) {
          if (stillMounted && hasMeaningfulText) {
            fork.turns.push(userMessage, { role: 'assistant', content: `${text}\n\n[生成异常中断]` })
            fork.turnCount += 1
          } else if (stillMounted) {
            dropEmptyUncommittedFork(fork)
          }
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: !hasMeaningfulText,
            reason: failure.message,
            ...identity,
          })
          return
        }

        if (!hasMeaningfulText) {
          if (stillMounted) dropEmptyUncommittedFork(fork)
          request.onState({
            forkId,
            requestId,
            state: 'failed',
            beforeFirstToken: true,
            reason: `${model ?? '当前模型'}未返回文本回答（finish_reason=${result.finishReason ?? 'unknown'}）`,
            ...identity,
          })
          return
        }

        if (stillMounted) {
          // 存入内存分支的 assistant 消息恒为纯文本，绝不保留误吐的 toolCalls 或思考签名块。
          fork.turns.push(userMessage, { role: 'assistant', content: text })
          fork.turnCount += 1
        }
        request.onState({
          forkId,
          requestId,
          state: 'completed',
          ...identity,
        })
        return
      }
    } catch (error) {
      if (fork !== undefined && forks.get(forkId) === fork) {
        dropEmptyUncommittedFork(fork)
      }
      if (activeTurn.evictedReason !== undefined) {
        request.onState({
          forkId,
          requestId,
          state: 'failed',
          forkTerminated: true,
          beforeFirstToken: true,
          reason: activeTurn.evictedReason,
        })
      } else if (activeTurn.cancelledByUser) {
        request.onState({ forkId, requestId, state: 'cancelled', beforeFirstToken: true })
      } else if (timedOut) {
        request.onState({
          forkId,
          requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: `旁路快问超时（超过 ${Math.ceil(turnTimeoutMs / 1000)} 秒未完成）`,
        })
      } else {
        request.onState({
          forkId,
          requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (initializing.get(forkId)?.turn === activeTurn) {
        initializing.delete(forkId)
      }
      if (fork !== undefined) {
        if (fork.active === activeTurn) {
          fork.active = undefined
        }
        if (forks.get(forkId) === fork) {
          fork.lastActiveAt = deps.now()
          refreshIdleTimer(fork)
        }
      }
    }
  }

  return {
    ask,
    cancel,
    close,
    closeAll,
    activeCount: () => forks.size + initializing.size,
  }
}
