import type { Command, CompactState, InputMode, KernelEvent, SessionId } from '@magic/protocol'
import { WIRE_IMAGE_MESSAGE_BUDGET_BYTES, WIRE_MESSAGE_BUDGET_BYTES } from '@magic/protocol'
import { resolveSkill } from '../boards/capabilities/materials.ts'
import { currentMember } from '../boards/conversation/work-graph.ts'
import { putRef, refStartingAt, wire, type DraftRef } from '../components/inline.ts'
import type { HistoryEntry } from '../shell-reduce.ts'
import { NONE, OPEN_BTW_SCREEN, type ShellEffect } from '../shell-types.ts'
import { COMMANDS, appendEcho, canUseBtw, isTargetOffline, settle, userImages, type ShellView, type ToastState } from '../view.ts'

export function compactLabel(state: CompactState['state']): string {
  return {
    pending: '等待完整交互边界',
    running: '正在整理笔记',
    completed: '压缩完成',
    failed: '压缩失败',
    cancelled: '已取消',
    interrupted: '已中断',
    'no-material': '没有可压材料',
    unknown: '受理或结果尚未确认',
  }[state]
}

export function compactNote(state: CompactState): string {
  return state.notesSaved && state.state !== 'completed' ? '已保存的笔记保留，本次历史收缩未完成' : ''
}

export type LastSubmit = {
  readonly ref: string
  readonly local?: true
  readonly caret?: number
  readonly text: string
  readonly refs: readonly DraftRef[]
}

export type SubmissionControllerDeps<LayerSnapshot> = {
  readonly initialInputMode?: InputMode | undefined
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly draft: (next: ShellView) => void
  readonly withCompletion: (next: ShellView) => ShellView
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly noteResult: (from: ShellView, text: string) => ShellView
  readonly workspaceName: (from: ShellView) => string
  readonly resetImageNames: () => void
  readonly rememberInput: (text: string, refs: readonly DraftRef[], inputRef?: string) => void
  readonly getHistory: () => HistoryEntry[]
  readonly getClearedSequence: () => number
  readonly acceptBatchHistory: (history: HistoryEntry[], through: number) => void
  readonly getLastSubmit: () => LastSubmit | null
  readonly setLastSubmit: (next: LastSubmit | null) => void
  readonly settleDraft: (ref: string | undefined, keepDraft: boolean) => void
  readonly hasEditingPending: () => {
    readonly ref: string
    readonly revision: number
    readonly back: LayerSnapshot
    readonly purpose: ShellView['inputPurpose']
  } | null
  readonly clearEditingPending: () => void
  readonly restoreLayer: (layer: LayerSnapshot) => void
  readonly showCompactions: () => void
  readonly openMemory: () => void
  readonly handleClusterSlash: (from: ShellView, arg: string) => ShellView
  readonly handleTargetSlash: (from: ShellView, arg: string) => ShellView
  readonly runSlash: (
    from: ShellView,
    text: string,
  ) => { readonly next: ShellView; readonly commands: readonly Command[]; readonly leaving: boolean }
  readonly openBtw: (input: {
    readonly session: SessionId
    readonly initialQuestion?: { readonly text: string; readonly refs: readonly DraftRef[] } | undefined
  }) => void
  readonly onExitCommand: () => ShellEffect
}

/** 负责提交验证、消息发送/排队、slash/compact/memory 命令提交及批次受理回执匹配。 */
export function createSubmissionController<LayerSnapshot>(deps: SubmissionControllerDeps<LayerSnapshot>) {
  const submittedBatches = new Map<
    string,
    { history: HistoryEntry[]; through: number; replies?: Set<KernelEvent['kind']> }
  >()
  const compactDrafts = new Map<string, { session: string; text: string; refs: readonly DraftRef[]; caret: number }>()
  let inputMode: InputMode = deps.initialInputMode ?? 'queue'

  const acceptBatch = (ref: string | undefined, ok: boolean): void => {
    if (ref === undefined) return
    const batch = submittedBatches.get(ref)
    if (batch === undefined) return
    submittedBatches.delete(ref)
    if (!ok) return
    deps.acceptBatchHistory(batch.history, batch.through)
  }

  const matchBatchReply = (event: KernelEvent): void => {
    for (const [ref, batch] of submittedBatches) {
      if (!batch.replies?.has(event.kind)) continue
      const failed =
        ('ok' in event.data && event.data.ok === false) ||
        (event.kind === 'session.state' && event.data.note !== undefined)
      batch.replies.delete(event.kind)
      if (failed || batch.replies.size === 0) acceptBatch(ref, !failed)
      break
    }
  }

  const sendInput = (text: string, refs: readonly DraftRef[], insert?: boolean): ShellEffect => {
    const view = deps.getView()
    if (!deps.isConnected()) {
      deps.showToast('Engine 未连接；草稿保留，按 Ctrl+R 重连', 'warn')
      return NONE
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}；草稿已保留，按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return NONE
    }
    const wireRefs = refs.length === 0 ? undefined : wire(refs)
    const hasInlineImage = wireRefs?.some((ref) => ref.kind === 'image' && ref.data !== undefined) === true
    const budget = (hasInlineImage ? WIRE_IMAGE_MESSAGE_BUDGET_BYTES : WIRE_MESSAGE_BUDGET_BYTES) - 64 * 1024
    const payloadBytes =
      new TextEncoder().encode(text).byteLength +
      (wireRefs === undefined ? 0 : new TextEncoder().encode(JSON.stringify(wireRefs)).byteLength)
    if (payloadBytes > budget) {
      deps.commit({ ...view, flash: '这一句（含附件）太长，单条消息装不下——请拆成几条，或压缩图片后再试' })
      return NONE
    }

    const ref = crypto.randomUUID()
    deps.setLastSubmit({ ref, text, refs })
    submittedBatches.set(ref, { history: deps.getHistory(), through: deps.getClearedSequence() })
    const purpose = view.inputPurpose

    const cleared: ShellView = { ...view, draft: '', caret: 0, refs: [], inputPurpose: 'current' }
    deps.resetImageNames()
    deps.rememberInput(text, refs, ref)

    deps.draft({
      ...cleared,
      queued: [
        ...view.queued,
        {
          ref,
          text,
          ...(refs.length === 0 ? {} : { refs }),
          ...(userImages(refs).length === 0 ? {} : { images: userImages(refs) }),
        },
      ],
    })

    const input = {
      text,
      ref,
      purpose,
      ...(insert === true ? { insert: true as const } : {}),
      ...(refs.length === 0 ? {} : { refs: wire(refs) }),
      ...(view.modelChoice === null ? {} : { model: view.modelChoice }),
    }
    const sub = currentMember(view)
    deps.send(
      view.collaboration?.collabId === undefined
        ? { type: 'input.submit', ...input }
        : sub !== undefined
          ? { type: 'collaboration.input', member: sub.member.sessionId, input }
          : { type: 'collaboration.input', input, ...(view.inputMember === undefined ? {} : { member: view.inputMember }) },
    )
    return NONE
  }

  const submitDraft = (viaOption?: boolean): ShellEffect => {
    const view = deps.getView()
    const insert = viaOption === true ? inputMode !== 'insert' : inputMode === 'insert'
    const text = view.draft
    const pending = deps.hasEditingPending()
    if (pending !== null) {
      deps.clearEditingPending()
      deps.send({
        type: 'input.manage',
        action: 'edit',
        ref: pending.ref,
        revision: pending.revision,
        input: { text, refs: wire(view.refs), purpose: pending.purpose },
      })
      deps.restoreLayer(pending.back)
      return NONE
    }
    if (text.trim() === '') return NONE
    const placed = view.refs

    const trimmedText = text.trim()

    const btwPrefix = /^\s*\/btw(?:(\s+)|$)/u.exec(text)
    if (btwPrefix !== null) {
      if (!canUseBtw(view)) return NONE
      if (!deps.isConnected()) {
        deps.showToast('Engine 未连接；草稿保留，按 Ctrl+R 重连', 'warn')
        return NONE
      }
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast(`远端节点 ${nodeName} ${stateText}；草稿已保留，按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      const sub = currentMember(view)
      const memberSession =
        sub?.member.sessionId ??
        (view.inputMember === undefined
          ? undefined
          : view.collaboration?.members.find(
              (one) => one.member.sessionId === view.inputMember || one.member.name === view.inputMember,
            )?.member.sessionId)
      const targetSession = memberSession ?? view.sessionId
      if (targetSession === null) return NONE

      const offset = btwPrefix[0].length
      const questionText = text.slice(offset)
      let shiftedRefs: readonly DraftRef[] = placed
        .filter((ref) => ref.start >= offset)
        .map((ref) => ({
          ...ref,
          start: ref.start - offset,
          end: ref.end - offset,
        }))

      if (questionText.startsWith('/') && refStartingAt(shiftedRefs, 0) === undefined) {
        const firstWord = questionText.split(/\s+/)[0] ?? ''
        if (firstWord.length > 1 && !COMMANDS.some((command) => command.name === firstWord)) {
          const hit = resolveSkill(firstWord.slice(1), view.skills?.skills ?? [])
          if (hit.kind === 'one') {
            shiftedRefs = putRef(shiftedRefs, {
              kind: 'skill',
              marker: `/${hit.skill.name}`,
              name: hit.skill.name,
              source: hit.skill.path,
              start: 0,
              end: firstWord.length,
            })
          }
        }
      }

      const hasQuestion = questionText.trim() !== '' || shiftedRefs.length > 0
      if (hasQuestion) {
        const wireRefs = shiftedRefs.length === 0 ? undefined : wire(shiftedRefs)
        const hasInlineImage = wireRefs?.some((ref) => ref.kind === 'image' && ref.data !== undefined) === true
        const budget = (hasInlineImage ? WIRE_IMAGE_MESSAGE_BUDGET_BYTES : WIRE_MESSAGE_BUDGET_BYTES) - 64 * 1024
        const payloadBytes =
          new TextEncoder().encode(questionText).byteLength +
          (wireRefs === undefined ? 0 : new TextEncoder().encode(JSON.stringify(wireRefs)).byteLength)
        if (payloadBytes > budget) {
          deps.commit({ ...view, flash: '这一句（含附件）太长，单条消息装不下——请拆成几条，或压缩图片后再试' })
          return NONE
        }
        deps.rememberInput(text, placed)
      }

      deps.resetImageNames()
      deps.draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
      deps.openBtw(
        hasQuestion
          ? { session: targetSession, initialQuestion: { text: questionText, refs: shiftedRefs } }
          : { session: targetSession },
      )
      return OPEN_BTW_SCREEN
    }

    if (trimmedText.startsWith('/compact ') || trimmedText === '/compact') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast(`远端节点 ${nodeName} ${stateText}，无法执行 /compact；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      if (view.sessionId === null) {
        deps.showToast(`你想让我们在 ${deps.workspaceName(view)} 中处理些什么？`, 'info')
        return NONE
      }
      if (!deps.isConnected()) {
        deps.commit(deps.noteResult(view, '连接已断开；命令保留，重连后先查询原请求。'))
        return NONE
      }
      const bare = trimmedText === '/compact'
      const previous = [...compactDrafts].find(([, one]) => one.session === view.sessionId && one.text === text)
      if (previous) {
        deps.send({ type: 'compact.query', session: previous[1].session, requestId: previous[0] })
        return NONE
      }
      if (bare && view.compactions.some((one) => one.session === view.sessionId)) {
        deps.draft({ ...view, draft: '', refs: [], caret: 0, completion: null })
        deps.showCompactions()
        return NONE
      }
      const requestId = crypto.randomUUID()
      const session = view.sessionId
      const focus = trimmedText.slice('/compact'.length).trim()
      compactDrafts.set(requestId, { session, text, refs: placed, caret: view.caret })
      deps.commit({
        ...view,
        compactions: [
          ...view.compactions,
          { session, at: Date.now(), state: { requestId, trigger: 'slash', focus, state: 'unknown' } },
        ],
        flash: '正在提交本次压缩请求…',
      })
      deps.send({ type: 'compact.request', session, requestId, ...(focus ? { focus } : {}) })
      return NONE
    }

    if (trimmedText.startsWith('/memory ') || trimmedText === '/memory') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast(`远端节点 ${nodeName} ${stateText}，无法执行 /memory；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      if (trimmedText === '/memory') {
        deps.rememberInput(text, placed)
        deps.draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
        deps.openMemory()
        return NONE
      }
      if (trimmedText === '/memory tidy' || trimmedText.startsWith('/memory tidy ')) {
        if (view.sessionId === null) {
          deps.showToast(`你想让我们在 ${deps.workspaceName(view)} 中处理些什么？`, 'info')
          return NONE
        }
        if (!deps.isConnected()) {
          deps.commit(deps.noteResult(view, '连接已断开；请重连后再执行 /memory tidy。'))
          return NONE
        }
        const focus = trimmedText.slice('/memory tidy'.length).trim()
        deps.rememberInput(text, placed)
        deps.draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
        deps.commit({ ...deps.getView(), flash: '正在整理工作笔记 MEMORY.md…' })
        deps.send({
          type: 'memory.tidy',
          requestId: crypto.randomUUID(),
          session: view.sessionId,
          ...(focus ? { focus } : {}),
        })
        return NONE
      }
      deps.commit(deps.noteResult(view, '用法：/memory 或 /memory tidy [重点]'))
      return NONE
    }

    if (trimmedText.startsWith('/cluster ') || trimmedText === '/cluster') {
      const arg = trimmedText === '/cluster' ? '' : trimmedText.slice('/cluster'.length).trim()
      deps.rememberInput(text, placed)
      deps.commit(deps.handleClusterSlash(view, arg))
      return NONE
    }

    if (trimmedText.startsWith('/target ') || trimmedText === '/target') {
      const arg = trimmedText === '/target' ? '' : trimmedText.slice('/target'.length).trim()
      deps.rememberInput(text, placed)
      deps.commit(deps.handleTargetSlash(view, arg))
      return NONE
    }

    if (text.startsWith('/')) {
      const word = text.split(/\s+/)[0] ?? ''
      if (!COMMANDS.some((command) => command.name === word)) {
        if (refStartingAt(placed, 0) !== undefined) return sendInput(text, placed, insert)
        const hit = resolveSkill(word.slice(1), view.skills?.skills ?? [])
        if (hit.kind === 'one') {
          return sendInput(
            text,
            putRef(placed, {
              kind: 'skill',
              marker: `/${hit.skill.name}`,
              name: hit.skill.name,
              source: hit.skill.path,
              start: 0,
              end: word.length,
            }),
            insert,
          )
        }
      }

      if (COMMANDS.some((command) => text.startsWith(command.name + ' ') || text.trim() === command.name)) {
        deps.rememberInput(text, placed)
        const ref = crypto.randomUUID()
        deps.setLastSubmit({ ref, text, refs: placed, caret: view.caret, local: true })
        const batch = { history: deps.getHistory(), through: deps.getClearedSequence() }
        const input = { text, refs: wire(placed), local: true as const, ref }
        if (deps.isConnected() && !isTargetOffline(view)) {
          deps.send(
            view.inputMember === undefined
              ? { type: 'input.submit', ...input }
              : { type: 'collaboration.input', member: view.inputMember, input },
          )
        }
        const echoKey = `user.echo:${view.echoes}`
        const echoed = settle(appendEcho(view, text, userImages(placed)))
        const { next, commands, leaving } = deps.runSlash(echoed, text)
        const interactive = next.dock.kind === 'picker' || next.dock.kind === 'prompt'
        const slashed = interactive ? { ...next, settled: next.settled.filter((row) => row.key !== echoKey) } : next
        const failed =
          !leaving &&
          commands.length === 0 &&
          ([...slashed.settled, ...slashed.rows].at(-1)?.kind === 'receipt' ||
            (slashed.flash !== null && slashed.flash !== view.flash) ||
            (slashed.toast !== null && slashed.toast !== view.toast))
        deps.draft(failed ? { ...slashed, draft: text, refs: placed, caret: view.caret } : slashed)
        if (!failed) {
          const replyOf: Partial<Record<Command['type'], KernelEvent['kind']>> = {
            'session.new': 'session.state',
            'session.rename': 'session.managed',
            'session.list': 'session.state',
            'model.list': 'model.catalog',
            'model.refresh': 'model.catalog',
            'provider.list': 'provider.catalog',
            'skills.list': 'skills.catalog',
            'mcp.list': 'mcp.catalog',
            'mcp.reconnect': 'mcp.catalog',
          }
          const replies = new Set(
            commands.flatMap((command) => (replyOf[command.type] === undefined ? [] : [replyOf[command.type]!])),
          )
          if (commands.length === 0 || deps.isConnected()) {
            submittedBatches.set(ref, { ...batch, replies })
            if (replies.size === 0) acceptBatch(ref, true)
          }
        }
        for (const command of commands) deps.send(command)
        return leaving ? deps.onExitCommand() : NONE
      }
    }

    return sendInput(text, placed, insert)
  }

  const handleCompactDraftEvent = (event: Extract<KernelEvent, { kind: 'compact.state' }>): void => {
    const view = deps.getView()
    const pending = compactDrafts.get(event.data.requestId)
    if (
      pending?.session === event.session &&
      (event.data.accepted === true || ['pending', 'running', 'completed'].includes(event.data.state))
    ) {
      deps.rememberInput(pending.text, pending.refs)
      if (view.sessionId === pending.session && view.draft === pending.text && view.refs === pending.refs) {
        deps.draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
      }
      compactDrafts.delete(event.data.requestId)
    }
    if (pending && event.data.accepted !== true && ['failed', 'no-material'].includes(event.data.state)) {
      compactDrafts.delete(event.data.requestId)
    }
  }

  const handleInputSettled = (event: Extract<KernelEvent, { kind: 'input.settled' }>, prior: ShellView): void => {
    const view = deps.getView()
    const batch = event.data.ref === undefined ? undefined : submittedBatches.get(event.data.ref)
    if (event.data.ok && event.data.refs !== undefined && batch !== undefined) {
      const refs = event.data.refs.map(({ at, ...ref }) => ({ ...ref, start: at, end: at + ref.marker.length }))
      const at = batch.history.findIndex((entry) => entry.inputRef === event.data.ref)
      const old = batch.history[at]
      if (old !== undefined) {
        batch.history[at] = { ...old, refs }
        if (view.refs === old.refs) deps.commit({ ...view, refs })
      }
    }
    acceptBatch(event.data.ref, event.data.ok)
    if (event.data.stage !== 'accepted') {
      const wasQueued = prior.queued.some((one) => one.ref === event.data.ref)
      if (wasQueued) deps.settleDraft(event.data.ref, false)
      else deps.settleDraft(event.data.ref, !event.data.ok && event.data.keepDraft !== false)
    }
    if (event.data.ok && event.session !== '') {
      const latest = deps.getView()
      if (!latest.catalog.some((one) => one.id === event.session)) deps.send({ type: 'session.list' })
    }
  }

  return {
    getInputMode: () => inputMode,
    setInputMode: (mode: InputMode) => {
      inputMode = mode
    },
    matchBatchReply,
    submitDraft,
    handleCompactDraftEvent,
    handleInputSettled,
    clear: () => {
      submittedBatches.clear()
      compactDrafts.clear()
    },
  }
}
