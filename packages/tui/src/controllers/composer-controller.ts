import type { AgentId, Command, KernelEvent, SessionId } from '@magic/protocol'
import { resolveSkill } from '../boards/capabilities/materials.ts'
import { lineSpan } from '../components/composer.ts'
import {
  backspaceRange,
  deleteRange,
  insertText,
  removeRange,
  replaceWith,
  stepLeftOver,
  stepRightOver,
  type DraftRef,
} from '../components/inline.ts'
import type { HistoryEntry } from '../shell-reduce.ts'
import { NONE, type ShellEffect } from '../shell-types.ts'
import {
  applyCompletionCommand,
  applyConfirmedRecalls,
  computeCompletion,
  idleHintOf,
  moveCompletionSelection,
  opensPathAt,
  planQueuedRecall,
  restoreUnackedQueued,
  verticalCaretMove,
  type PendingRecallEntry,
} from '../store/composerSlice.ts'
import { activeWordOf, commandsForView, draftRefsFromWire, isTargetOffline, type PageTurn, type ShellView } from '../view.ts'
import type { LastSubmit } from './submission-controller.ts'

export type InputContext = {
  readonly draft: string
  readonly caret: number
  readonly refs: readonly DraftRef[]
  readonly history: HistoryEntry[]
  readonly historyAt: number
  readonly browsing: { readonly text: string; readonly refs: readonly DraftRef[]; readonly caret: number } | null
  readonly lastSubmit: LastSubmit | null
}

type WorkContext = {
  readonly member: AgentId | undefined
  readonly current: InputContext
  readonly members: Map<AgentId | undefined, InputContext>
  readonly purpose: ShellView['inputPurpose']
}

export type EditingPending<LayerSnapshot> = {
  readonly ref: string
  readonly revision: number
  readonly back: LayerSnapshot
  readonly purpose: ShellView['inputPurpose']
}

export type ComposerControllerDeps<LayerSnapshot> = {
  readonly isReady: () => boolean
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly resetImageNames: () => void
  readonly adoptImageNames: (refs: readonly DraftRef[]) => void
  readonly snapshotLayer: () => LayerSnapshot
  readonly restoreLayer: (layer: LayerSnapshot) => void
  readonly pushLayer: (layer: LayerSnapshot) => void
  readonly openPathsAt: () => void
  readonly readHistory: (session: SessionId) => void
  readonly submitOverlay: (viaOption?: boolean) => ShellEffect
}

/** 负责草稿编辑、行内引用位移、光标/多行导航、输入历史及工作上下文切换。 */
export function createComposerController<LayerSnapshot>(deps: ComposerControllerDeps<LayerSnapshot>) {
  let history: HistoryEntry[] = []
  let historyAt = -1
  let clearedSequence = 0
  let browsing: { readonly text: string; readonly refs: readonly DraftRef[]; readonly caret: number } | null = null
  const inputContexts = new Map<AgentId | undefined, InputContext>()
  const workContexts = new Map<SessionId | null, WorkContext>()
  let lastSubmit: LastSubmit | null = null
  let skillsAsked = false
  let verticalColumn: number | null = null
  let editingPending: EditingPending<LayerSnapshot> | null = null
  let pendingBlankAdopt = false
  const pendingRecalls = new Map<string, PendingRecallEntry>()

  const currentInput = (from: ShellView): InputContext => ({
    draft: from.draft,
    caret: from.caret,
    refs: from.refs,
    history,
    historyAt,
    browsing,
    lastSubmit,
  })

  const caretAt = (): number => {
    const view = deps.getView()
    return Math.max(0, Math.min(view.caret, view.draft.length))
  }

  const withCompletion = (next: ShellView): ShellView => computeCompletion(next, historyAt !== -1)

  const draft = (next: ShellView): void => {
    deps.commit(withCompletion(next))
  }

  const askSkills = (from: ShellView): void => {
    if (skillsAsked || !deps.isReady() || !deps.isConnected() || isTargetOffline(from)) return
    const word = activeWordOf(from.draft, from.caret)?.word
    if (word === undefined || !word.startsWith('/')) return
    skillsAsked = true
    deps.send({ type: 'skills.list' })
  }

  const edit = (next: ShellView): void => {
    historyAt = -1
    browsing = null
    lastSubmit = null
    draft(next)
    askSkills(next)
  }

  const editAt = (next: string, caret: number, refs?: readonly DraftRef[]): void => {
    const view = deps.getView()
    edit({ ...view, draft: next, caret: Math.max(0, Math.min(caret, next.length)), refs: refs ?? view.refs })
  }

  const insertAt = (text: string): void => {
    const view = deps.getView()
    const at = caretAt()
    const refs = insertText(view.refs, at, text.length)
    editAt(view.draft.slice(0, at) + text + view.draft.slice(at), at + text.length, refs)
  }

  const eraseAt = (from: number, to: number): void => {
    const view = deps.getView()
    editAt(view.draft.slice(0, from) + view.draft.slice(to), from, removeRange(view.refs, from, to))
  }

  const acceptBatchHistory = (batchHistory: HistoryEntry[], through: number): void => {
    const kept = batchHistory.filter((entry) => entry.cleared === undefined || entry.cleared > through)
    batchHistory.splice(0, batchHistory.length, ...kept)
    if (history === batchHistory) {
      historyAt = -1
      browsing = null
    }
    for (const [member, context] of inputContexts) {
      if (context.history === batchHistory) inputContexts.set(member, { ...context, historyAt: -1, browsing: null })
    }
    for (const [session, work] of workContexts) {
      const reset = (context: InputContext): InputContext =>
        context.history === batchHistory ? { ...context, historyAt: -1, browsing: null } : context
      workContexts.set(session, {
        ...work,
        current: reset(work.current),
        members: new Map([...work.members].map(([member, context]) => [member, reset(context)])),
      })
    }
  }

  const rememberInput = (text: string, refs: readonly DraftRef[], inputRef?: string): void => {
    const firstCleared = history.findIndex((entry) => entry.cleared !== undefined)
    history.splice(firstCleared === -1 ? history.length : firstCleared, 0, {
      text,
      refs,
      ...(inputRef === undefined ? {} : { inputRef }),
    })
    historyAt = -1
    browsing = null
  }

  const settleDraft = (ref: string | undefined, keepDraft: boolean): void => {
    const view = deps.getView()
    for (const [target, context] of inputContexts) {
      const held = context.lastSubmit
      if (held === null || held.ref !== ref) continue
      inputContexts.set(target, {
        ...context,
        lastSubmit: null,
        ...(keepDraft ? { draft: held.text, refs: held.refs, caret: held.text.length } : {}),
      })
      if ((target ?? undefined) === (view.inputMember ?? undefined) && keepDraft) {
        deps.commit(withCompletion({ ...view, draft: held.text, caret: held.text.length, refs: held.refs }))
      }
      return
    }
    const held = lastSubmit
    if (held === null || ref === undefined || held.ref !== ref) return

    lastSubmit = null
    if (!keepDraft) return
    deps.commit(
      withCompletion({
        ...view,
        draft: held.text,
        caret: held.caret ?? held.text.length,
        refs: held.refs,
      }),
    )
  }

  const recallHistory = (delta: number): void => {
    if (history.length === 0) return
    const view = deps.getView()
    const at = historyAt === -1 ? history.length : historyAt
    const next = at + delta
    if (next < 0) return

    if (next >= history.length) {
      const back = browsing
      browsing = null
      historyAt = -1
      if (back === null) return
      deps.commit({
        ...view,
        completion: null,
        draft: back.text,
        caret: Math.max(0, Math.min(back.caret, back.text.length)),
        refs: back.refs,
      })
      return
    }

    if (historyAt === -1) browsing = { text: view.draft, refs: view.refs, caret: caretAt() }

    const entry = history[next]
    if (entry === undefined) return

    historyAt = next
    deps.commit({
      ...view,
      completion: null,
      draft: entry.text,
      caret: entry.caret ?? entry.text.length,
      refs: entry.refs,
      status: { ...view.status, hint: idleHintOf({ ...view, draft: entry.text, refs: entry.refs }) },
    })
  }

  const pickCompletion = (): void => {
    const view = deps.getView()
    const completion = view.completion
    const row = completion?.candidates[completion.selected]
    const word = activeWordOf(view.draft, view.caret)
    if (row === undefined || word === undefined) return

    if (commandsForView(view).some((command) => command.name === row.name)) {
      deps.commit(applyCompletionCommand(view, historyAt !== -1))
      return
    }

    const hit = resolveSkill(row.name.slice(1), view.skills?.skills ?? [])
    if (hit.kind === 'one') {
      deps.commit(
        withCompletion({
          ...view,
          ...replaceWith(
            view.draft,
            view.refs,
            { from: word.start, to: word.end },
            { kind: 'skill', marker: `/${hit.skill.name}`, name: hit.skill.name, source: hit.skill.path },
            view.caret,
          ),
        }),
      )
    }
  }

  return {
    caretAt,
    withCompletion,
    draft,
    edit,
    editAt,
    insertAt,
    eraseAt,
    clearVerticalColumn: () => {
      verticalColumn = null
    },
    getHistory: () => history,
    getClearedSequence: () => clearedSequence,
    acceptBatchHistory,
    hasEmptyHistory: () => history.length === 0,
    appendHistory: (inputs: readonly HistoryEntry[]) => {
      history.push(...inputs)
    },
    isBrowsingHistory: () => historyAt !== -1,
    exitHistoryBrowse: () => {
      historyAt = -1
      browsing = null
    },
    getLastSubmit: () => lastSubmit,
    setLastSubmit: (next: LastSubmit | null) => {
      lastSubmit = next
    },
    lastSubmitRef: () => lastSubmit?.ref ?? null,
    isLastSubmitLocal: () => lastSubmit?.local === true,
    hasEditingPending: () => editingPending !== null,
    getEditingPending: () => editingPending,
    beginEditingPending: (input: {
      readonly ref: string
      readonly revision: number
      readonly purpose: ShellView['inputPurpose']
    }) => {
      editingPending = {
        ref: input.ref,
        revision: input.revision,
        back: deps.snapshotLayer(),
        purpose: input.purpose,
      }
    },
    cancelEditingPending: (): boolean => {
      if (editingPending === null) return false
      const pending = editingPending
      editingPending = null
      deps.restoreLayer(pending.back)
      return true
    },
    clearEditingPending: () => {
      editingPending = null
    },
    trackSentCommandOnBlank: (command: Command) => {
      const view = deps.getView()
      if (view.sessionId !== null) return
      if (command.type === 'session.open' || command.type === 'session.new') pendingBlankAdopt = false
      else if (command.type !== 'session.list') pendingBlankAdopt = true
    },
    saveWorkContextBeforeSwitch: (before: SessionId | null, turn: PageTurn | null) => {
      const view = deps.getView()
      const hasBlankUnsent =
        before === null &&
        lastSubmit === null &&
        view.queued.length === 0 &&
        !(turn === null && pendingBlankAdopt)
      if (!hasBlankUnsent) {
        workContexts.set(before, {
          member: view.inputMember,
          current: currentInput(view),
          members: new Map(inputContexts),
          purpose: view.inputPurpose,
        })
      } else {
        workContexts.delete(null)
      }
    },
    restoreWorkContextAfterSwitch: (
      before: SessionId | null,
      active: SessionId | null,
      prior: ShellView,
      turn: PageTurn | null,
    ) => {
      const view = deps.getView()
      const sameCollaboration =
        prior.collaboration !== undefined &&
        (prior.collaboration.originSession === active ||
          prior.collaboration.members.some((one) => one.member.sessionId === active))
      inputContexts.clear()
      const createdFromBlank =
        before === null &&
        turn === null &&
        ((lastSubmit !== null && lastSubmit.local !== true) || view.queued.length > 0)
      const keepBlankDraft = before === null && turn === null && pendingBlankAdopt
      pendingBlankAdopt = false
      if (createdFromBlank && active !== null && active !== '') {
        for (const [ref, entry] of pendingRecalls) {
          if (entry.sessionId === null) pendingRecalls.set(ref, { ...entry, sessionId: active })
        }
      } else {
        pendingRecalls.clear()
      }
      const saved =
        workContexts.get(active || null) ??
        (before === null && (lastSubmit !== null || turn === null) ? workContexts.get(null) : undefined)
      if (saved !== undefined) {
        for (const [member, context] of saved.members) inputContexts.set(member, context)
      }
      history = saved?.current.history ?? (keepBlankDraft ? history : [])
      historyAt = saved?.current.historyAt ?? (keepBlankDraft ? historyAt : -1)
      browsing = saved?.current.browsing ?? (keepBlankDraft ? browsing : null)
      lastSubmit = saved?.current.lastSubmit ?? (keepBlankDraft ? lastSubmit : null)
      deps.commit({
        ...view,
        background: undefined,
        collaboration: sameCollaboration ? prior.collaboration : undefined,
        messages: undefined,
        inputMember: saved?.member,
        inputPurpose: saved?.purpose ?? 'current',
        draft: saved?.current.draft ?? (keepBlankDraft ? view.draft : ''),
        refs: saved?.current.refs ?? (keepBlankDraft ? view.refs : []),
        caret: saved?.current.caret ?? (keepBlankDraft ? view.caret : 0),
        escapes: (view.escapes ?? []).filter((one) => one.session !== active),
        ...(createdFromBlank ? {} : { pendingInputs: [], unresolvedUserMessages: [] }),
      })
      if (active !== null && active !== '' && !createdFromBlank) deps.readHistory(active)
    },
    handleDetached: (): void => {
      pendingRecalls.clear()
      const view = deps.getView()
      const held = view.inputMember === undefined ? lastSubmit : inputContexts.get(undefined)?.lastSubmit
      if (held?.local !== true) settleDraft(held?.ref, true)
    },
    restoreQueuedOnOffline: (nextView: ShellView): { readonly view: ShellView; readonly restoredAny: boolean } => {
      pendingRecalls.clear()
      const restored = restoreUnackedQueued(nextView)
      if (restored.unacked.length === 0) return { view: nextView, restoredAny: false }
      if (lastSubmit !== null && restored.unacked.some((one) => one.ref === lastSubmit!.ref)) {
        lastSubmit = null
      }
      deps.adoptImageNames(restored.restoredRefs)
      return { view: restored.view, restoredAny: true }
    },
    recallQueued: (): void => {
      const view = deps.getView()
      if (!deps.isReady() || !deps.isConnected() || isTargetOffline(view)) return
      const plan = planQueuedRecall(view, view.inputMember, pendingRecalls)
      for (const entry of plan.added) pendingRecalls.set(entry.ref, entry)
      for (const command of plan.commands) deps.send(command)
    },
    reconcilePendingInputs: (
      event: Extract<KernelEvent, { readonly kind: 'input.pending' }>,
      priorView: ShellView,
    ): void => {
      if (pendingRecalls.size === 0) return
      const current = deps.getView()
      const matchesScope = (entry: PendingRecallEntry): boolean =>
        entry.member === current.inputMember &&
        (entry.sessionId === null || current.sessionId === null || entry.sessionId === current.sessionId)

      const withdrawnSet = new Set(event.data.withdrawnRefs ?? [])
      const toRestore: { readonly text: string; readonly refs?: readonly DraftRef[] }[] = []

      if (withdrawnSet.size > 0) {
        for (const [ref, entry] of [...pendingRecalls]) {
          if (!withdrawnSet.has(ref)) continue
          pendingRecalls.delete(ref)
          if (!matchesScope(entry)) continue
          const priorPending = priorView.pendingInputs.find((one) => one.ref === ref)
          const priorQueued = priorView.queued.find((one) => one.ref === ref)
          const latestRefs =
            priorPending?.input.refs !== undefined
              ? draftRefsFromWire(priorPending.input.refs)
              : (priorQueued?.refs ?? entry.refs)
          const text =
            priorPending !== undefined && priorPending.truncated !== true
              ? priorPending.input.text
              : (priorQueued?.text ?? entry.text)
          toRestore.push({ text, ...(latestRefs === undefined || latestRefs.length === 0 ? {} : { refs: latestRefs }) })
        }
      }

      if (toRestore.length > 0) {
        historyAt = -1
        browsing = null
        const restored = applyConfirmedRecalls(deps.getView(), toRestore)
        deps.adoptImageNames(restored.restoredRefs)
        deps.commit(withCompletion(restored.view))
      }

      const byRef = new Map(event.data.inputs.map((one) => [one.ref, one]))
      const truncated = (event.data.omitted ?? 0) > 0
      const latestQueued = deps.getView().queued
      for (const [ref, entry] of [...pendingRecalls]) {
        if (!matchesScope(entry)) continue
        const row = byRef.get(ref)
        if (!entry.sent) {
          if (row?.state === 'pending') {
            const wireRefs = row.input.refs === undefined ? entry.refs : draftRefsFromWire(row.input.refs)
            const text = row.truncated === true ? entry.text : row.input.text
            pendingRecalls.set(ref, {
              ...entry,
              text,
              ...(wireRefs === undefined || wireRefs.length === 0 ? {} : { refs: wireRefs }),
              sent: true,
              revision: row.revision,
            })
            deps.send({
              type: 'input.manage',
              action: 'withdraw',
              ref,
              revision: row.revision,
              ...(entry.member === undefined ? {} : { member: entry.member }),
            })
          } else if (row !== undefined) {
            pendingRecalls.delete(ref)
          }
          continue
        }
        if (
          (row !== undefined && (row.state !== 'pending' || (entry.revision !== undefined && row.revision !== entry.revision))) ||
          (row === undefined && !truncated && !latestQueued.some((one) => one.ref === ref))
        ) {
          pendingRecalls.delete(ref)
        }
      }
    },
    prunePendingRecalls: (refs: readonly string[]): void => {
      for (const ref of refs) pendingRecalls.delete(ref)
    },
    clearPendingRecalls: (): void => {
      pendingRecalls.clear()
    },
    clearDraftToHistory: (): boolean => {
      const view = deps.getView()
      if (view.dock.kind !== 'input' || editingPending !== null || (view.draft.length === 0 && view.refs.length === 0)) {
        return false
      }
      if (historyAt === -1 || history[historyAt]?.cleared === undefined) {
        history.push({ text: view.draft, refs: view.refs, caret: view.caret, cleared: ++clearedSequence })
      }
      deps.resetImageNames()
      edit({ ...view, draft: '', caret: 0, refs: [], completion: null })
      return true
    },
    moveVertical: (delta: -1 | 1, columns: number): void => {
      const view = deps.getView()
      if (view.completion !== null) {
        deps.commit(moveCompletionSelection(view, delta))
        return
      }
      if (historyAt !== -1) {
        recallHistory(delta)
        return
      }
      const moved = verticalCaretMove(view.draft, view.refs, view.caret, columns, delta, verticalColumn)
      if (moved !== null) {
        verticalColumn = moved.preferredColumn
        if (moved.caret !== view.caret) deps.commit({ ...view, caret: moved.caret })
      } else {
        recallHistory(delta)
      }
    },
    moveLeft: (): void => {
      const view = deps.getView()
      historyAt = -1
      browsing = null
      draft({ ...view, caret: stepLeftOver(view.refs, view.draft, caretAt()) })
    },
    moveRight: (): void => {
      const view = deps.getView()
      historyAt = -1
      browsing = null
      draft({ ...view, caret: stepRightOver(view.refs, view.draft, caretAt()) })
    },
    moveLineStartOrEnd: (edge: 'start' | 'end'): void => {
      const view = deps.getView()
      const [start, end] = lineSpan(view.draft, caretAt())
      historyAt = -1
      browsing = null
      draft({ ...view, caret: edge === 'start' ? start : end })
    },
    backspace: (): void => {
      const view = deps.getView()
      const erase = backspaceRange(view.refs, view.draft, caretAt())
      eraseAt(erase.from, erase.to)
    },
    deleteForward: (): void => {
      const view = deps.getView()
      const gone = deleteRange(view.refs, view.draft, caretAt())
      eraseAt(gone.from, gone.to)
    },
    typeChar: (char: string): void => {
      const previous = deps.snapshotLayer()
      insertAt(char)
      const view = deps.getView()
      if (char === '@' && opensPathAt(view.draft, caretAt()) && !isTargetOffline(view)) {
        deps.pushLayer(previous)
        deps.openPathsAt()
      }
    },
    handleEnterInInput: (viaOption?: boolean): ShellEffect => {
      const view = deps.getView()
      const bare = view.draft.trim()
      const pickedRow = view.completion?.candidates[view.completion.selected]
      const visibleCommands = commandsForView(view)
      const isCommand = pickedRow !== undefined && visibleCommands.some((command) => command.name === pickedRow.name)
      const bareCommand = visibleCommands.some((command) => command.name === bare)
      if (bare === '/' && isCommand && pickedRow !== undefined) {
        const argRequiredOrDestructive = new Set(['/rename', '/goal', '/compact', '/clear', '/exit'])
        if (!argRequiredOrDestructive.has(pickedRow.name)) {
          pickCompletion()
          return deps.submitOverlay(viaOption)
        }
      }
      if (isCommand && !/\s/.test(bare) && !bareCommand && pickedRow !== undefined && pickedRow.name.startsWith(bare)) {
        pickCompletion()
        return NONE
      }
      return deps.submitOverlay(viaOption)
    },
    rememberInput,
    settleDraft,
    recallHistory,
    pickCompletion,
    resetForTargetSwitch: (): void => {
      skillsAsked = false
      workContexts.clear()
      inputContexts.clear()
      history = []
      historyAt = -1
      browsing = null
      lastSubmit = null
      deps.resetImageNames()
      pendingBlankAdopt = false
      editingPending = null
      pendingRecalls.clear()
    },
    dispose: (): void => {
      history = []
      historyAt = -1
      browsing = null
      lastSubmit = null
      deps.resetImageNames()
      inputContexts.clear()
      workContexts.clear()
      editingPending = null
      pendingRecalls.clear()
    },
  }
}
