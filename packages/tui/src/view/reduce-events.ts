import type { KernelEvent, ModelSelectionRef, PendingInputView, RecordId } from '@magic/protocol'
import { isTurnTimingEvent } from '@magic/protocol'
import { foldRound } from '../boards/conversation/round.ts'
import { modelLabel } from '../boards/capabilities/models.ts'
import {
  addToolOutput,
  appendRow,
  appendText,
  backgroundDoneText,
  clearFlash,
  closeThinking,
  countTool,
  draftRefsFromWire,
  findToolIndex,
  hydrateQueuedFromPending,
  indexOfCall,
  mergeMaterializedRefs,
  patchTool,
  quietTool,
  reduceToolCall,
  secondsLabel,
  textOfLines,
  tierLabel,
  toolNameOf,
  userImages,
} from './row-helpers.ts'
import {
  appendReceipt,
  bannerFirst,
  dirLabelOf,
  foldRunState,
  hintKeepingDock,
  patchStatus,
  pendingInputNotice,
  settle,
  windowBudgetForModel,
  withPlan,
  workspaceLabelOf,
} from './status-helpers.ts'
import type { LogRow, PageTurn, ShellView, UnresolvedUserMessage, UnresolvedUserPart, UserImage } from './types.ts'
import { HINT_IDLE, HINT_RETRYING_TAIL, HINT_WORKING } from './types.ts'

/** 退避重试的上限档数（与状态行 `n/m` 展示口径一致）。 */
const RETRY_MAX = 3

/** 待迟到 `input.pending` 补全的 `message.user` 记录上限，避免长会话无界增长。 */
const MAX_UNRESOLVED_USER_MESSAGES = 50

function resetRetryingStatus(view: ShellView): ShellView {
  if (view.status.state !== 'retrying') return view
  return patchStatus(view, {
    state: 'working',
    amount: null,
    hint: hintKeepingDock(view, HINT_WORKING),
  })
}

type DeltaData = Extract<KernelEvent, { kind: 'model.delta' }>['data']
type ToolOutputData = Extract<KernelEvent, { kind: 'tool.output.delta' }>['data']
type ToolResultData = Extract<KernelEvent, { kind: 'tool.result' }>['data']
type VerdictData = Extract<KernelEvent, { kind: 'tool.decision' }>['data']
type SessionStateData = Extract<KernelEvent, { kind: 'session.state' }>['data']

export function reduce(
  view: ShellView,
  event: KernelEvent,
  options: { readonly turn?: PageTurn | null; readonly timing?: boolean } = {},
): ShellView {
  if (options.timing !== false && isTurnTimingEvent(event) && (view.sessionId === null || event.session === view.sessionId)) {
    const round = foldRound(view.round, event)
    view = { ...view, round }
  }
  switch (event.kind) {
    case 'model.delta':
      return reduceDelta(resetRetryingStatus(view), event.id, event.data, event.at)

    case 'tool.call':
      return reduceToolCall(view, event.id, event.data, event.at)
    case 'tool.output.delta':
      return reduceToolOutput(view, event.data)
    case 'tool.result':
      return reduceToolResult(view, event.data, event.at)
    case 'tool.decision':
      return reduceVerdict(view, event.data)

    case 'message.user': {
      const next = resetRetryingStatus(view)
      return promoteQueued(
        {
          ...next,
          taskEntry: event.data.entry,
          sessionId: next.sessionId ?? (event.session || null),
        },
        event.data.entry,
        event.data.refs,
      )
    }
    case 'message.assistant':
      return {
        ...view,
        rows: view.rows.map((row) =>
          row.kind === 'assistant' && row.entry === undefined ? { ...row, entry: event.data.entry } : row,
        ),
      }

    case 'turn.start':
      return patchStatus({ ...clearFlash(view), turnTools: 0, notice: undefined }, {
        state: 'working',
        amount: null,
        hint: hintKeepingDock(view, HINT_WORKING),
      })
    case 'turn.end': {
      const final =
        !event.data.continues &&
        view.round?.end !== null &&
        view.round !== null &&
        ![...view.settled, ...view.rows].some((row) => row.key === view.round?.key)
          ? { ...view, rows: [...view.rows, { kind: 'round' as const, key: view.round.key, timing: view.round }] }
          : view
      const settled = settle(final)
      return patchStatus(settled, {
        state: event.data.continues ? 'working' : event.data.reason === 'error' ? 'error' : 'idle',
        amount: null,
        hint: hintKeepingDock(settled, event.data.continues ? HINT_WORKING : HINT_IDLE),
      })
    }

    case 'agent.state':
    case 'agent.start':
    case 'agent.end':
      return view

    case 'model.call.start': {
      const next = resetRetryingStatus(view)
      return patchStatus(next, {
        model: event.data.choice === undefined ? next.status.model : modelLabel(event.data.choice),
        window: event.data.inputBudget ?? null,
      })
    }
    case 'model.usage':
      return patchStatus(view, { usage: event.data.inputTokens })
    case 'model.call.end':
      return view
    case 'model.retry': {
      const maxAttempts =
        typeof event.data.maxAttempts === 'number' &&
        Number.isInteger(event.data.maxAttempts) &&
        event.data.maxAttempts > 0
          ? event.data.maxAttempts
          : RETRY_MAX
      return patchStatus(view, {
        state: 'retrying',
        amount: `${event.data.attempt}/${maxAttempts}`,
        hint: `${secondsLabel(event.data.delayMs)}${HINT_RETRYING_TAIL}`,
      })
    }

    case 'paths.catalog':
      return { ...view, paths: event.data }

    case 'model.switched': {
      const updated =
        event.data.ok && event.data.model !== undefined
          ? patchStatus(
              {
                ...view,
                modelChoice: {
                  ...(event.data.choice === undefined ? {} : { choice: event.data.choice }),
                  ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
                },
                modelCurrent:
                  event.data.provider === undefined ||
                  event.data.choice === undefined ||
                  event.data.protocol === undefined ||
                  event.data.endpoint === undefined
                    ? view.modelCurrent
                    : {
                        protocol: event.data.protocol,
                        endpoint: event.data.endpoint,
                        choice: event.data.choice,
                        provider: event.data.provider,
                        model: event.data.model,
                        ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
                      },
              },
              {
                model: event.data.choice === undefined ? view.status.model : modelLabel(event.data.choice),
                window: event.data.inputBudget ?? null,
              },
            )
          : view

      if (event.data.ok) {
        const label = event.data.choice === undefined ? 'updated' : modelLabel(event.data.choice)
        return { ...updated, toast: { message: `Switched model tier to ${label}`, tone: 'ok' } }
      }
      return { ...updated, toast: { message: event.data.reason ?? 'Model switch failed', tone: 'danger' } }
    }

    case 'model.catalog': {
      const configuredModels = event.data.configuredModels ?? {}
      const pendingChoice = view.sessionId === null ? view.modelChoice?.choice : undefined
      const pendingReasoning = view.sessionId === null ? view.modelChoice?.reasoning : undefined
      const pendingConfigured = pendingChoice === undefined ? undefined : configuredModels[pendingChoice]

      let modelCurrent: ModelSelectionRef | null = event.data.current ?? null
      let nextModelLabel = event.data.current === undefined ? view.status.model : modelLabel(event.data.current.choice)
      let nextWindow = event.data.currentInputBudget ?? null

      if (pendingChoice !== undefined && pendingConfigured !== undefined) {
        const sameAsEventCurrent =
          event.data.current?.provider === pendingConfigured.provider && event.data.current.model === pendingConfigured.model
        const sameAsViewCurrent =
          view.modelCurrent?.provider === pendingConfigured.provider && view.modelCurrent.model === pendingConfigured.model
        const reasoning = pendingReasoning ?? (sameAsEventCurrent ? event.data.current?.reasoning : undefined)
        modelCurrent = {
          protocol: sameAsEventCurrent
            ? event.data.current!.protocol
            : sameAsViewCurrent
              ? view.modelCurrent!.protocol
              : 'chat-completions',
          endpoint: sameAsEventCurrent
            ? event.data.current!.endpoint
            : sameAsViewCurrent
              ? view.modelCurrent!.endpoint
              : '',
          choice: pendingChoice,
          provider: pendingConfigured.provider,
          model: pendingConfigured.model,
          ...(reasoning === undefined ? {} : { reasoning }),
        }
        nextModelLabel = modelLabel(pendingChoice)
        nextWindow =
          windowBudgetForModel(event.data.entries, pendingConfigured) ??
          (sameAsEventCurrent ? (event.data.currentInputBudget ?? null) : view.status.window)
      } else if (pendingReasoning !== undefined && modelCurrent !== null) {
        modelCurrent = { ...modelCurrent, reasoning: pendingReasoning }
      }

      return {
        ...view,
        models: event.data.entries,
        modelCurrent,
        configuredModels,
        status: { ...view.status, model: nextModelLabel, window: nextWindow },
      }
    }

    case 'provider.catalog':
      return {
        ...view,
        models: event.data.entries,
        vendors: event.data.vendors,
      }

    case 'models.search':
      return view

    case 'skills.catalog':
      return { ...view, skills: event.data }

    case 'mcp.catalog':
      return { ...view, mcp: event.data }

    case 'plan.changed':
      if (view.sessionId !== null && event.session !== view.sessionId) return view
      return withPlan(view, event.data.entry, event.data.plan)

    case 'session.managed':
      return view
    case 'session.changed':
      return {
        ...view,
        archived:
          event.data.session === view.sessionId || event.data.session === view.collaboration?.originSession
            ? event.data.archived
            : view.archived,
        catalog: view.catalog.map((one) => (one.id === event.data.session ? { ...one, ...event.data } : one)),
      }
    case 'session.state':
      return reduceSessionState(view, event.data, options.turn ?? null)

    case 'session.history':
      return view

    case 'skill.used':
      return appendReceipt(
        view,
        `本次使用技能：${event.data.skills.map((one) => one.name).join(' · ')}`,
      )

    case 'input.unread':
      return event.data.markers.length === 0
        ? view
        : appendReceipt(view, `本次没读：${event.data.markers.join(' · ')}`)

    case 'input.pending': {
      if (view.sessionId !== null && event.session !== '' && event.session !== view.sessionId) return view
      const withdrawn = new Set(event.data.withdrawnRefs ?? [])
      const remainingQueued = withdrawn.size === 0 ? view.queued : view.queued.filter((one) => !withdrawn.has(one.ref))
      const nextView = backfillUnresolvedUserMessages(
        {
          ...view,
          pendingInputs: event.data.inputs,
          queued: hydrateQueuedFromPending(remainingQueued, event.data.inputs),
        },
        event.data.inputs,
      )
      const notice = event.data.note === undefined ? null : pendingInputNotice(event.data.note)
      if (notice === null) return nextView
      const persisted = notice.persist === true ? appendReceipt(nextView, notice.message) : nextView
      return { ...persisted, toast: { message: notice.message, tone: notice.tone } }
    }
    case 'input.settled': {
      const item = event.data.ref === undefined ? undefined : view.queued.find((one) => one.ref === event.data.ref)
      if (item !== undefined) {
        if (event.data.ok) {
          const pendingRow = view.pendingInputs.find((one) => one.ref === event.data.ref)
          const wireRefs = event.data.refs ?? pendingRow?.input.refs
          view = {
            ...view,
            queued: view.queued.map((one) => {
              if (one.ref !== event.data.ref) return one
              if (wireRefs !== undefined) {
                const nextRefs = mergeMaterializedRefs(one.refs, wireRefs, event.data.stage !== 'included')
                const nextImages = userImages(nextRefs)
                return {
                  ...one,
                  ack: true as const,
                  refs: nextRefs,
                  ...(nextImages.length === 0 ? {} : { images: nextImages }),
                }
              }
              if (event.data.stage !== 'included') return { ...one, ack: true as const }
              const nextRefs = one.refs?.map((ref) => {
                if (ref.kind !== 'image' || ref.data === undefined || ref.blob === undefined) return ref
                const { data: _data, ...rest } = ref
                return rest
              })
              return { ...one, ack: true as const, ...(nextRefs === undefined ? {} : { refs: nextRefs }) }
            }),
          }
        } else {
          view = { ...view, queued: view.queued.filter((one) => one.ref !== event.data.ref) }
          if (event.data.keepDraft !== false && view.draft === '') {
            const text = item.text
            view = {
              ...view,
              draft: text,
              caret: text.length,
              refs: [...view.refs, ...(item.refs ?? []).map((ref) => ({ ...ref }))],
            }
          }
        }
      }
      return event.data.ok ? view : appendReceipt(view, `没送出：${event.data.reason ?? '未说缘由'}`)
    }
    case 'exec.background.done':
      return appendReceipt(view, backgroundDoneText(event.data))

    case 'model.error': {
      const provider = event.data.provider?.trim() || undefined
      const model = event.data.model?.trim() || undefined
      const target = provider && model ? `${provider}/${model}` : (model ?? provider)
      const head =
        target === undefined
          ? `模型错误（${tierLabel(event.data.tier)}）`
          : `模型错误（${tierLabel(event.data.tier)} · ${target}）`
      return patchStatus(
        appendReceipt(view, `${head}：${event.data.message}`, {
          session: event.session,
          event: event.id,
        }),
        { state: 'error', amount: null, hint: HINT_IDLE },
      )
    }
    case 'error':
      return patchStatus(
        appendReceipt(view, `内核异常：${event.data.message}`, { session: event.session, event: event.id }),
        { state: 'error', amount: null, hint: HINT_IDLE },
      )

    case 'context.compacted':
    case 'memory.model':
    case 'session.references':
    case 'memory.state':
    case 'memory.source':
    case 'memory.tidy.state':
      return view
    case 'compact.state': {
      const previous = view.compactions.find(
        (one) => one.session === event.session && one.state.requestId === event.data.requestId,
      )
      if (
        previous &&
        !['pending', 'running', 'unknown'].includes(previous.state.state) &&
        ['pending', 'running', 'unknown'].includes(event.data.state)
      ) {
        return view
      }
      return {
        ...view,
        compactions: [
          ...view.compactions.filter((one) => one !== previous),
          { session: event.session, at: event.at, state: event.data },
        ],
      }
    }

    case 'background.state':
      return { ...view, background: event.data }
    case 'paths.identified':
    case 'collaboration.view':
      return view

    case 'image.exported':
      return event.data.data === undefined
        ? appendReceipt(view, `原图没能导出：${event.data.problem ?? '（没说为什么）'}`)
        : view

    case 'input.local':
      return view

    case 'web.state':
      return { ...view, web: event.data }
    case 'git.state':
      return {
        ...view,
        gitState: event.data,
        workspace:
          view.workspace === null || (view.gitState !== null && view.gitState.primaryRoot !== event.data.primaryRoot)
            ? workspaceLabelOf(event.data.primaryRoot === undefined ? undefined : [event.data.primaryRoot])
            : view.workspace,
      }
    case 'worktree.catalog':
    case 'btw.state':
      return view
    case 'goal.changed': {
      const goalView = { ...view, goal: event.data.goal }
      const gv = event.data.lastVerdict
      if (gv === undefined) return goalView
      const causeText = gv.cause === 'done' ? '目标达成' : '等待你的输入'
      return appendReceipt(goalView, `（/goal：${causeText}——${gv.reason}）`)
    }
    case 'schedule.catalog':
      return {
        ...view,
        schedules: event.data.schedules,
        scheduleUnreadCount: event.data.unreadCount,
      }
    case 'schedule.runs':
      return {
        ...view,
        scheduleRuns: event.data.runs,
      }
    case 'schedule.changed': {
      const prev = view.schedules ?? []
      if (event.data.action === 'deleted') {
        return {
          ...view,
          schedules: prev.filter((one) => one.id !== event.data.scheduleId),
        }
      }
      const nextSchedule = event.data.schedule
      if (nextSchedule === undefined) return view
      const idx = prev.findIndex((one) => one.id === nextSchedule.id)
      const schedules = idx === -1 ? [...prev, nextSchedule] : prev.map((one, i) => (i === idx ? nextSchedule : one))
      return { ...view, schedules }
    }
    case 'schedule.inbox.changed': {
      const prevRuns = view.scheduleRuns ?? []
      const incoming = event.data.run
      const idx = prevRuns.findIndex((one) => one.id === incoming.id)
      const scheduleRuns = idx === -1 ? [incoming, ...prevRuns] : prevRuns.map((one, i) => (i === idx ? incoming : one))
      return {
        ...view,
        scheduleRuns,
        scheduleUnreadCount: event.data.unreadCount,
      }
    }

    default:
      return assertNever(event)
  }
}

function reduceDelta(view: ShellView, id: RecordId, data: DeltaData, at: number): ShellView {
  if (data.channel === 'text') {
    return appendText(closeThinking(view), id, 'assistant', data.text, at)
  }
  if (data.channel === 'thinking') return appendText(view, id, 'thinking', data.text, at)

  return appendToolFragment(closeThinking(view), id, data.name, data.id, data.text)
}

/** 工具调用增量——按供应商侧调用 id 分组；无 id 时并进最老的未配对工具行。 */
function appendToolFragment(
  view: ShellView,
  id: RecordId,
  name: string | undefined,
  providerId: string | undefined,
  text: string,
): ShellView {
  const target =
    providerId === undefined
      ? findToolIndex(view, (row) => row.call === null)
      : findToolIndex(view, (row) => row.key === `tool:tc:${providerId}`)

  if (target === -1) {
    return countTool(
      appendRow(view, {
        kind: 'tool',
        key: `tool:${providerId === undefined ? `d${id}` : `tc:${providerId}`}`,
        call: null,
        name: name === undefined ? '工具' : toolNameOf(name),
        argsText: text,
        args: null,
        state: 'running',
        elapsedMs: null,
        startedAt: null,
        output: [],
        ...(name !== undefined && quietTool(name) ? { quiet: true as const } : {}),
      }),
    )
  }

  return patchTool(view, target, (row) => ({
    ...row,
    name: name === undefined ? row.name : toolNameOf(name),
    argsText: row.argsText + text,
  }))
}

function reduceToolOutput(view: ShellView, data: ToolOutputData): ShellView {
  return addToolOutput(view, data.call, data.text)
}

function reduceToolResult(view: ShellView, data: ToolResultData, at: number): ShellView {
  if (typeof data.cwd === 'string' && data.cwd !== '') {
    const root = view.catalog.find((one) => one.id === view.sessionId)?.workspace?.[0]
    view = { ...view, workspace: dirLabelOf(data.cwd, root) }
  }

  const target = indexOfCall(view, data.call)
  if (target === -1) return view

  const bulk = 'blob' in data.output
  const text = 'text' in data.output ? data.output.text : ''
  const unexecuted = data.notExecuted === true

  return patchTool(view, target, (row) => ({
    ...row,
    state: row.state === 'rejected' ? 'rejected' : unexecuted ? 'unexecuted' : data.ok ? 'ok' : 'failed',
    ...(bulk ? { bulk: true as const } : { output: textOfLines(text) }),
    elapsedMs:
      unexecuted || row.state === 'rejected' || row.startedAt === null || at < row.startedAt
        ? null
        : at - row.startedAt,
  }))
}

function reduceVerdict(view: ShellView, data: VerdictData): ShellView {
  const target = indexOfCall(view, data.call)
  const rows =
    target === -1
      ? view.rows
      : view.rows.map((row, index) => {
          if (index !== target || row.kind !== 'tool') return row
          return {
            ...row,
            ...(data.decision === 'reject' ? { state: 'rejected' as const } : {}),
          }
        })

  return { ...view, rows }
}

/** 目录回执确认当前会话：按页切换意图清屏或更新目录。 */
function reduceSessionState(view: ShellView, data: SessionStateData, turn: PageTurn | null): ShellView {
  const active = data.active || null
  const switched = view.sessionId !== null && view.sessionId !== active
  const turned = data.note === undefined && (turn === 'new' || (turn === 'open' ? view.sessionId !== active : switched))
  const member = view.collaboration?.members.find(
    (one) =>
      one.member.sessionId === active && one.member.name !== 'coordinator',
  )
  const title =
    data.sessions.find((row) => row.id === data.active)?.title ??
    member?.member.name ??
    (active === view.sessionId ? view.status.session : null)

  const usage = turn === 'new' ? 0 : null

  const base: ShellView = {
    ...view,
    sessionId: active,
    notice: active === view.sessionId ? view.notice : undefined,
    archived: data.sessions.find((row) => row.id === active)?.archived ?? (active === view.sessionId && view.archived),
    catalog: data.sessions,
    status: { ...view.status, session: title, ...(turned ? { usage } : {}) },
  }

  const after = turned
    ? {
        ...base,
        round: null,
        rows: [],
        settled: turn === 'new' ? bannerFirst([]) : [],
        page: view.page + 1,
        plan: { entry: null, plan: null },
        planCollapsed: false,
        goal: null,
        pendingInputs: [],
        unresolvedUserMessages: [],
      }
    : base

  return foldRunState(after)
}

function pendingInputText(row: PendingInputView): string {
  if (row.truncated !== true) return row.input.text
  return row.textBytes === undefined
    ? `${row.input.text}…（已截断，重开会话查看全文）`
    : `${row.input.text}…（已截断，共 ${row.textBytes} 字节，重开会话查看全文）`
}

function hasShownUserEntry(view: ShellView, entry: RecordId): boolean {
  return [...view.rows, ...view.settled].some((one) => one.kind === 'user' && one.entry === entry)
}

function orderedUniqueRefs(refs?: readonly string[]): readonly string[] {
  if (refs === undefined || refs.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const ref of refs) {
    if (seen.has(ref)) continue
    seen.add(ref)
    out.push(ref)
  }
  return out
}

function recordUnresolvedUserMessage(
  list: readonly UnresolvedUserMessage[],
  item: UnresolvedUserMessage,
): readonly UnresolvedUserMessage[] {
  const next = [...list.filter((one) => one.entry !== item.entry), item]
  return next.length > MAX_UNRESOLVED_USER_MESSAGES ? next.slice(-MAX_UNRESOLVED_USER_MESSAGES) : next
}

/**
 * `message.user` 到来时按 `refs` 原序拼装上屏：
 * - 有 `refs` 时逐项优先取本端 `queued`（完整本地正文），缺项从 `pendingInputs` 仅按 ref 取回（跳过 `notice`）；
 * - 仍有未到齐的 ref 时记入 `unresolvedUserMessages`，待迟到 `input.pending` 原位补全或原地补齐；
 * - 无 `refs` 时先取本端队首，否则落入 `promoteWatched` 按 `entry` 配对。
 */
function promoteQueued(view: ShellView, entry: RecordId, refs?: readonly string[]): ShellView {
  const orderedRefs = orderedUniqueRefs(refs)
  if (orderedRefs.length === 0) {
    if (hasShownUserEntry(view, entry)) return view
    const [first, ...rest] = view.queued
    if (first === undefined) return promoteWatched(view, entry, orderedRefs)
    const row: LogRow = {
      kind: 'user',
      key: `user.${entry}`,
      text: first.text,
      inputRef: first.ref,
      entry,
      echoed: false,
      ...(first.images !== undefined && first.images.length > 0 ? { images: first.images } : {}),
    }
    return { ...view, queued: rest, rows: [...view.rows, row] }
  }

  const wanted = new Set(orderedRefs)
  const restQueued = view.queued.filter((one) => !wanted.has(one.ref))
  if (hasShownUserEntry(view, entry)) {
    return restQueued.length === view.queued.length ? view : { ...view, queued: restQueued }
  }

  const queuedByRef = new Map(view.queued.map((one) => [one.ref, one]))
  const hasLocal = orderedRefs.some((ref) => queuedByRef.has(ref))
  if (!hasLocal) return promoteWatched(view, entry, orderedRefs)

  const pendingByRef = new Map(view.pendingInputs.map((one) => [one.ref, one]))
  const parts: UnresolvedUserPart[] = []
  const resolvedParts: Record<string, UnresolvedUserPart> = {}
  const trackedRefs: string[] = []
  let firstLocalRef: string | undefined
  let missingCount = 0

  for (const ref of orderedRefs) {
    const local = queuedByRef.get(ref)
    if (local !== undefined) {
      if (firstLocalRef === undefined) firstLocalRef = local.ref
      const part: UnresolvedUserPart = {
        text: local.text,
        ...(local.images !== undefined && local.images.length > 0 ? { images: local.images } : {}),
      }
      parts.push(part)
      resolvedParts[ref] = part
      trackedRefs.push(ref)
      continue
    }
    const remote = pendingByRef.get(ref)
    if (remote === undefined) {
      missingCount += 1
      trackedRefs.push(ref)
      continue
    }
    if (remote.input.notice === true) continue
    const images = userImages(draftRefsFromWire(remote.input.refs ?? []))
    const part: UnresolvedUserPart = {
      text: pendingInputText(remote),
      ...(images.length === 0 ? {} : { images }),
    }
    parts.push(part)
    resolvedParts[ref] = part
    trackedRefs.push(ref)
  }

  const images = parts.flatMap((one) => one.images ?? [])
  const row: LogRow = {
    kind: 'user',
    key: `user.${entry}`,
    text: parts.map((one) => one.text).join('\n\n'),
    ...(firstLocalRef === undefined ? {} : { inputRef: firstLocalRef }),
    entry,
    echoed: false,
    ...(images.length === 0 ? {} : { images }),
  }

  const unresolvedUserMessages =
    missingCount === 0
      ? view.unresolvedUserMessages
      : recordUnresolvedUserMessage(view.unresolvedUserMessages, {
          entry,
          refs: trackedRefs,
          resolvedParts,
          partial: true,
        })

  return {
    ...view,
    queued: restQueued,
    rows: [...view.rows, row],
    unresolvedUserMessages,
  }
}

/**
 * 监听端上屏——纯他端提交（本端 `queued` 无命中）：
 * - 有 `refs` 时**仅**按 `refs` 原序在 `pendingInputs` 查找（不按 `entry` 兜底，避免跨会话同号串行）；
 * - 无 `refs` 时才按 `entry` 兜底；
 * - 命中为 `notice` 时静默跳过；`pendingInputs` 尚未带回匹配项时登记 `unresolvedUserMessages`，
 *   等后续 `input.pending` 补全上屏。
 */
function promoteWatched(view: ShellView, entry: RecordId, orderedRefs: readonly string[]): ShellView {
  if (hasShownUserEntry(view, entry)) return view
  const anchorKey = view.rows[view.rows.length - 1]?.key ?? view.settled[view.settled.length - 1]?.key

  if (orderedRefs.length === 0) {
    const matched = view.pendingInputs.filter((one) => one.entry === entry)
    if (matched.length === 0) {
      return {
        ...view,
        unresolvedUserMessages: recordUnresolvedUserMessage(view.unresolvedUserMessages, {
          entry,
          ...(anchorKey === undefined ? {} : { anchorKey }),
        }),
      }
    }
    const visible = matched.filter((one) => one.input.notice !== true)
    if (visible.length === 0) return view
    const images = userImages(draftRefsFromWire(visible.flatMap((one) => one.input.refs ?? [])))
    const row: LogRow = {
      kind: 'user',
      key: `user.${entry}`,
      text: visible.map((one) => pendingInputText(one)).join('\n\n'),
      entry,
      echoed: false,
      ...(images.length === 0 ? {} : { images }),
    }
    return appendRow(view, row)
  }

  const pendingByRef = new Map(view.pendingInputs.map((one) => [one.ref, one]))
  const parts: UnresolvedUserPart[] = []
  const resolvedParts: Record<string, UnresolvedUserPart> = {}
  const trackedRefs: string[] = []
  let missingCount = 0

  for (const ref of orderedRefs) {
    const remote = pendingByRef.get(ref)
    if (remote === undefined) {
      missingCount += 1
      trackedRefs.push(ref)
      continue
    }
    if (remote.input.notice === true) continue
    const images = userImages(draftRefsFromWire(remote.input.refs ?? []))
    const part: UnresolvedUserPart = {
      text: pendingInputText(remote),
      ...(images.length === 0 ? {} : { images }),
    }
    parts.push(part)
    resolvedParts[ref] = part
    trackedRefs.push(ref)
  }

  if (parts.length === 0) {
    if (missingCount === 0) return view
    return {
      ...view,
      unresolvedUserMessages: recordUnresolvedUserMessage(view.unresolvedUserMessages, {
        entry,
        refs: trackedRefs,
        ...(anchorKey === undefined ? {} : { anchorKey }),
      }),
    }
  }

  const images = parts.flatMap((one) => one.images ?? [])
  const row: LogRow = {
    kind: 'user',
    key: `user.${entry}`,
    text: parts.map((one) => one.text).join('\n\n'),
    entry,
    echoed: false,
    ...(images.length === 0 ? {} : { images }),
  }
  const next = appendRow(view, row)
  if (missingCount === 0) return next
  return {
    ...next,
    unresolvedUserMessages: recordUnresolvedUserMessage(next.unresolvedUserMessages, {
      entry,
      refs: trackedRefs,
      resolvedParts,
      partial: true,
    }),
  }
}

/** 迟到 `input.pending` 到达时，按已登记的 `unresolvedUserMessages` 补全或补齐用户行（去重且忽略 `notice`）。 */
export function backfillUnresolvedUserMessages(
  view: ShellView,
  inputs: readonly PendingInputView[],
): ShellView {
  if (view.unresolvedUserMessages.length === 0) return view

  const pendingByRef = new Map(inputs.map((one) => [one.ref, one]))
  let rows = view.rows
  let settled = view.settled
  const remaining: UnresolvedUserMessage[] = []
  const anchorRemap = new Map<string | undefined, string>()
  let changed = false
  let settledMutated = false

  const isShown = (entry: RecordId): boolean =>
    rows.some((one) => one.kind === 'user' && one.entry === entry) ||
    settled.some((one) => one.kind === 'user' && one.entry === entry)

  const insertRow = (anchorKey: string | undefined, row: LogRow): void => {
    const effectiveAnchor = anchorRemap.has(anchorKey) ? anchorRemap.get(anchorKey) : anchorKey
    if (effectiveAnchor === undefined) {
      if (settled.length > 0) {
        settled = [row, ...settled]
        settledMutated = true
      } else {
        rows = [row, ...rows]
      }
      anchorRemap.set(anchorKey, row.key)
      return
    }

    const rowIdx = rows.findIndex((one) => one.key === effectiveAnchor)
    if (rowIdx !== -1) {
      rows = [...rows.slice(0, rowIdx + 1), row, ...rows.slice(rowIdx + 1)]
      anchorRemap.set(anchorKey, row.key)
      return
    }

    const settledIdx = settled.findIndex((one) => one.key === effectiveAnchor)
    if (settledIdx !== -1) {
      if (settledIdx === settled.length - 1) {
        rows = [row, ...rows]
      } else {
        settled = [...settled.slice(0, settledIdx + 1), row, ...settled.slice(settledIdx + 1)]
        settledMutated = true
      }
      anchorRemap.set(anchorKey, row.key)
      return
    }

    rows = [...rows, row]
    anchorRemap.set(anchorKey, row.key)
  }

  const patchExistingUserRow = (entry: RecordId, text: string, images: readonly UserImage[]): boolean => {
    let patched = false
    const update = (one: LogRow): LogRow => {
      if (one.kind !== 'user' || one.entry !== entry) return one
      patched = true
      const { images: _prev, ...rest } = one
      return {
        ...rest,
        text,
        ...(images.length === 0 ? {} : { images }),
      }
    }
    const nextRows = rows.map(update)
    if (patched) {
      rows = nextRows
      return true
    }
    const nextSettled = settled.map(update)
    if (patched) {
      settled = nextSettled
      settledMutated = true
      return true
    }
    return false
  }

  const keepUnresolved = (item: UnresolvedUserMessage): void => {
    if (item.partial === true || !anchorRemap.has(item.anchorKey)) {
      remaining.push(item)
      return
    }
    const nextAnchor = anchorRemap.get(item.anchorKey)
    remaining.push(nextAnchor === undefined ? item : { ...item, anchorKey: nextAnchor })
  }

  for (const unresolved of view.unresolvedUserMessages) {
    const orderedRefs = unresolved.refs ?? []
    if (unresolved.partial !== true && isShown(unresolved.entry)) {
      changed = true
      continue
    }

    if (orderedRefs.length === 0) {
      const matched = inputs.filter((one) => one.entry === unresolved.entry)
      if (matched.length === 0) {
        keepUnresolved(unresolved)
        continue
      }
      changed = true
      const visible = matched.filter((one) => one.input.notice !== true)
      if (visible.length === 0) continue
      const images = userImages(draftRefsFromWire(visible.flatMap((one) => one.input.refs ?? [])))
      insertRow(unresolved.anchorKey, {
        kind: 'user',
        key: `user.${unresolved.entry}`,
        text: visible.map((one) => pendingInputText(one)).join('\n\n'),
        entry: unresolved.entry,
        echoed: false,
        ...(images.length === 0 ? {} : { images }),
      })
      continue
    }

    const nextResolvedParts: Record<string, UnresolvedUserPart> = { ...(unresolved.resolvedParts ?? {}) }
    const nextTrackedRefs: string[] = []
    const parts: UnresolvedUserPart[] = []
    let missingCount = 0
    let newlyResolved = false

    for (const ref of orderedRefs) {
      const cached = nextResolvedParts[ref]
      if (cached !== undefined) {
        parts.push(cached)
        nextTrackedRefs.push(ref)
        continue
      }
      const remote = pendingByRef.get(ref)
      if (remote === undefined) {
        missingCount += 1
        nextTrackedRefs.push(ref)
        continue
      }
      newlyResolved = true
      if (remote.input.notice === true) continue
      const images = userImages(draftRefsFromWire(remote.input.refs ?? []))
      const part: UnresolvedUserPart = {
        text: pendingInputText(remote),
        ...(images.length === 0 ? {} : { images }),
      }
      nextResolvedParts[ref] = part
      parts.push(part)
      nextTrackedRefs.push(ref)
    }

    if (!newlyResolved) {
      keepUnresolved(unresolved)
      continue
    }

    changed = true
    const text = parts.map((one) => one.text).join('\n\n')
    const images = parts.flatMap((one) => one.images ?? [])

    if (parts.length > 0) {
      if (unresolved.partial === true) {
        if (!patchExistingUserRow(unresolved.entry, text, images) && !isShown(unresolved.entry)) {
          insertRow(unresolved.anchorKey, {
            kind: 'user',
            key: `user.${unresolved.entry}`,
            text,
            entry: unresolved.entry,
            echoed: false,
            ...(images.length === 0 ? {} : { images }),
          })
        }
      } else {
        insertRow(unresolved.anchorKey, {
          kind: 'user',
          key: `user.${unresolved.entry}`,
          text,
          entry: unresolved.entry,
          echoed: false,
          ...(images.length === 0 ? {} : { images }),
        })
      }
    }

    if (missingCount > 0) {
      const effectiveAnchor = anchorRemap.has(unresolved.anchorKey) ? anchorRemap.get(unresolved.anchorKey) : unresolved.anchorKey
      remaining.push({
        entry: unresolved.entry,
        refs: nextTrackedRefs,
        ...(effectiveAnchor === undefined ? {} : { anchorKey: effectiveAnchor }),
        resolvedParts: nextResolvedParts,
        ...(parts.length > 0 ? { partial: true as const } : {}),
      })
    }
  }

  if (!changed) return view
  return {
    ...view,
    rows,
    settled,
    ...(settledMutated ? { page: view.page + 1 } : {}),
    unresolvedUserMessages: remaining,
  }
}

function assertNever(event: never): ShellView {
  throw new Error(`未处理的事件：${JSON.stringify(event)}`)
}
