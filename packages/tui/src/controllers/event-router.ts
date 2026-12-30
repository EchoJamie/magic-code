import type { EventKind, KernelEvent } from '@magic/protocol'
import { configReasoningOf, reasoningText } from '../boards/capabilities/models.ts'
import type { createModelSettings } from '../boards/capabilities/model-settings.ts'
import { memberForSession } from '../boards/conversation/work-graph.ts'
import type { createMemoryPicker } from '../boards/records/memory-picker.ts'
import type { createSessionPicker } from '../boards/records/session-picker.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import {
  appendReceipt,
  hydrateQueuedFromPending,
  patchStatus,
  pendingInputNotice,
  picked,
  reduce,
  type LogRow,
  type ShellView,
  type ToastState,
} from '../view.ts'
import type { createBtwController } from './btw-controller.ts'
import type { createComposerController } from './composer-controller.ts'
import type { createConfigController } from './config-controller.ts'
import type { createMediaController } from './media-controller.ts'
import type { createOverlayController } from './overlay-controller.ts'
import type { createOverlayPickers } from './overlay-pickers.ts'
import type { createPathsSkillsController } from './paths-skills-controller.ts'
import type { createScheduleController } from './schedule-controller.ts'
import type { createSessionActionsController } from './session-actions-controller.ts'
import { compactLabel, compactNote, type createSubmissionController } from './submission-controller.ts'
import type { createTargetSyncController } from './target-sync-controller.ts'
import type { createTaskExitController } from './task-exit-controller.ts'
import type { createWorkPanelController } from './work-panel-controller.ts'

const STREAMING: ReadonlySet<EventKind> = new Set<EventKind>(['model.delta', 'tool.output.delta'])

export type EventRouterDeps = {
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly isReopening: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView, streaming?: boolean) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly noteResult: (from: ShellView, text: string) => ShellView
  readonly accumulateHistory: (data: Extract<KernelEvent, { kind: 'session.history' }>['data']) => void
  readonly memory: ReturnType<typeof createMemoryPicker>
  readonly directory: ReturnType<typeof createSessionPicker>
  readonly models: ReturnType<typeof createModelSettings>
  readonly configCtl: ReturnType<typeof createConfigController>
  readonly workPanel: ReturnType<typeof createWorkPanelController>
  readonly pathsSkills: ReturnType<typeof createPathsSkillsController>
  readonly scheduleCtl: ReturnType<typeof createScheduleController>
  readonly sessionActions: ReturnType<typeof createSessionActionsController>
  readonly taskExit: ReturnType<typeof createTaskExitController>
  readonly btw?: ReturnType<typeof createBtwController> | undefined
  readonly composer: ReturnType<typeof createComposerController<import('./overlay-controller.ts').Layer>>
  readonly submission: ReturnType<typeof createSubmissionController<import('./overlay-controller.ts').Layer>>
  readonly media: ReturnType<typeof createMediaController>
  readonly overlay: ReturnType<typeof createOverlayController>
  readonly overlayPickers: ReturnType<typeof createOverlayPickers>
  readonly targetSync: ReturnType<typeof createTargetSyncController>
}

/** 集中分发控制传输到达的内核事件到各状态归约与领域控制器。 */
export function createEventRouter(deps: EventRouterDeps) {
  return (event: KernelEvent): void => {
    if (
      deps.isDisposed() ||
      (!deps.isConnected() &&
        !deps.isReopening() &&
        ![
          'model.catalog',
          'provider.catalog',
          'prefs.state',
          'web.state',
        ].includes(event.kind))
    ) {
      return
    }

    if (event.kind === 'btw.state') {
      deps.btw?.receiveEvent(event)
      return
    }

    if (event.kind === 'session.state') deps.targetSync.advanceStartup(3)
    else if (event.kind === 'session.history') deps.targetSync.advanceStartup(4)
    else if (event.kind === 'model.catalog') deps.targetSync.advanceStartup(5)
    else if (event.kind === 'skills.catalog') deps.targetSync.advanceStartup(6)
    else if (event.kind === 'git.state') deps.targetSync.advanceStartup(7)

    const view0 = deps.getView()
    if (
      event.kind === 'paths.catalog' &&
      view0.dock.kind === 'picker' &&
      isOverlayRoute(view0.dock, 'paths') &&
      event.data.query !== view0.dock.picker.filter
    ) {
      return
    }
    if (deps.memory.receive(event)) return
    if (event.kind === 'memory.tidy.state') {
      const view = deps.getView()
      if (view.sessionId !== event.session) return
      if (event.data.state === 'running') {
        deps.commit({ ...view, flash: '正在整理工作笔记 MEMORY.md…' })
        return
      }
      const cleared = { ...view, flash: null }
      if (event.data.state === 'completed') deps.commit(deps.noteResult(cleared, '已整理工作笔记 MEMORY.md'))
      else if (event.data.state === 'no-material') {
        deps.commit(deps.noteResult(cleared, event.data.reason ?? '当前会话尚无工作笔记或记录可整理'))
      } else {
        deps.commit(deps.noteResult(cleared, `整理工作笔记失败：${event.data.reason ?? '未知原因'}`))
      }
      return
    }
    if (event.kind === 'compact.state') {
      deps.submission.handleCompactDraftEvent(event)
      const view = deps.getView()
      const next = reduce(view, event)
      if (next === view) return
      deps.commit(next)
      if (isOverlayRoute(deps.getView().dock, 'compact-status')) deps.overlayPickers.showCompactions()
      else if (deps.getView().sessionId === event.session) {
        const line = `${compactLabel(event.data.state)}${event.data.reason ? '：' + event.data.reason : ''}${compactNote(event.data) ? '；' + compactNote(event.data) : ''}`
        deps.commit(
          ['pending', 'running'].includes(event.data.state) ? { ...next, flash: null } : deps.noteResult(next, line),
        )
      }
      return
    }

    deps.submission.matchBatchReply(event)

    const view1 = deps.getView()
    if (event.kind === 'session.state' && event.data.note === undefined && view1.flash === '正在读取会话目录…') {
      deps.commit({ ...view1, flash: null })
    }
    const view2 = deps.getView()
    if (
      event.kind === 'session.state' &&
      (deps.overlay.getWaiting() === 'session' || isOverlayRoute(view2.dock, 'session')) &&
      deps.overlay.getTurn() === null &&
      event.data.note !== undefined
    ) {
      if (deps.overlay.getWaiting() === 'session') {
        deps.overlay.setWaiting(null)
        deps.directory.open()
      }
      deps.commit(deps.noteResult(deps.getView(), `${event.data.note} · Enter 重试`))
      return
    }
    if (event.kind === 'session.changed') {
      deps.commit(reduce(deps.getView(), event))
      deps.btw?.onSessionChanged(deps.getView(), event.data)
      deps.sessionActions.handleSessionChanged(event)
      return
    }
    if (event.kind === 'session.managed') {
      deps.sessionActions.handleSessionManaged(event)
      return
    }
    if (
      deps.composer.isLastSubmitLocal() &&
      (('ok' in event.data && event.data.ok === false) ||
        (event.kind === 'session.state' && event.data.note !== undefined))
    ) {
      deps.composer.settleDraft(deps.composer.lastSubmitRef() ?? undefined, true)
    }

    if (event.kind === 'input.pending') {
      const view = deps.getView()
      const target =
        view.inputMember === undefined
          ? view.sessionId
          : view.collaboration?.members.find((one) => one.member.sessionId === view.inputMember || one.member.name === view.inputMember)?.member.sessionId
      if (target != null && event.session !== target) return
      const shown = new Set(
        [...view.settled, ...view.rows]
          .filter((row): row is Extract<LogRow, { kind: 'user' }> => row.kind === 'user' && row.entry !== undefined)
          .map((row) => row.entry!),
      )
      const doneRefs = new Set(
        event.data.inputs.filter((one) => one.entry !== undefined && shown.has(one.entry)).map((one) => one.ref),
      )
      const withdrawnRefs = new Set(event.data.withdrawnRefs ?? [])
      const filteredQueued =
        doneRefs.size === 0 && withdrawnRefs.size === 0
          ? view.queued
          : view.queued.filter((one) => !doneRefs.has(one.ref) && !withdrawnRefs.has(one.ref))
      const queued = hydrateQueuedFromPending(filteredQueued, event.data.inputs)
      deps.commit({ ...view, pendingInputs: event.data.inputs, queued })
      deps.composer.reconcilePendingInputs(event, view)
      if (isOverlayRoute(deps.getView().dock, 'input-pending')) deps.overlayPickers.openPendingInputs()
      const notice = event.data.note === undefined ? null : pendingInputNotice(event.data.note)
      if (notice !== null) {
        if (notice.persist === true) deps.commit(appendReceipt(deps.getView(), notice.message))
        deps.showToast(notice.message, notice.tone)
      }
      return
    }
    if (event.kind === 'background.state') {
      const view = deps.getView()
      if (view.sessionId !== null && event.session !== view.sessionId) return
      deps.workPanel.syncBackgroundEvent(event.data)
      return
    }
    if (
      event.kind === 'schedule.catalog' ||
      event.kind === 'schedule.runs' ||
      event.kind === 'schedule.changed' ||
      event.kind === 'schedule.inbox.changed'
    ) {
      deps.scheduleCtl.handleEvent(event)
      return
    }
    if (event.kind === 'collaboration.view') {
      const view = deps.getView()
      const data = event.data
      const sameWork =
        data.originSession === view.sessionId ||
        data.members.some((one) => one.member.sessionId === view.sessionId) ||
        view.collaboration?.originSession === data.originSession
      if (view.sessionId !== null && !sameWork) return
      deps.commit({ ...view, collaboration: data, ...(data.messages === undefined ? {} : { messages: data.messages }) })
      deps.workPanel.appendCollaborationMessages(data)
      if (data.note !== undefined) deps.commit(appendReceipt(deps.getView(), data.note))
      const latest = deps.getView()
      if (deps.overlay.getCollaborationQuery() !== null) {
        deps.overlay.setCollaborationQuery(null)
        if (!isOverlayRoute(latest.dock, 'background')) deps.workPanel.openCollaboration()
      } else if (latest.dock.kind === 'picker' && isOverlayRoute(latest.dock, 'collaboration')) {
        deps.workPanel.openCollaboration(latest.dock.picker.rows[latest.dock.picker.selected]?.value)
      }
      return
    }

    const viewBeforeMemberCheck = deps.getView()
    const controlFact = event.kind === 'session.state' || event.kind === 'input.settled'
    if (
      memberForSession(viewBeforeMemberCheck.collaboration, event.session) !== undefined &&
      event.session !== viewBeforeMemberCheck.sessionId &&
      !controlFact
    ) {
      return
    }

    if (event.kind === 'session.history') {
      if (deps.sessionActions.handleHistoryPreview(event.data)) return
      deps.accumulateHistory(event.data)
      return
    }

    const prior = deps.getView()
    const before = prior.sessionId
    if (event.kind === 'session.state' && event.data.active !== before) {
      deps.composer.saveWorkContextBeforeSwitch(before, deps.overlay.getTurn()?.kind ?? null)
    }

    let reduced = reduce(deps.getView(), event, { turn: deps.overlay.getTurn()?.kind ?? null })
    if (
      event.kind === 'session.state' &&
      event.data.active !== before &&
      reduced.question?.kind === 'choice-input' &&
      reduced.question.session !== event.data.active
    ) {
      reduced = { ...reduced, question: null }
    }
    deps.commit(reduced, STREAMING.has(event.kind))
    if (event.kind === 'message.user') {
      const promotedRefs = event.data.refs ?? (prior.queued[0] === undefined ? [] : [prior.queued[0].ref])
      if (promotedRefs.length > 0) deps.composer.prunePendingRecalls(promotedRefs)
    }
    if (event.kind === 'turn.end') deps.overlay.onTurnEndClearSecret()

    const afterReduce = deps.getView()
    const reasoning = configReasoningOf(afterReduce.modelCurrent)
    const currentRow =
      afterReduce.modelCurrent === null
        ? undefined
        : afterReduce.models.find((one) => one.provider === afterReduce.modelCurrent?.provider)
    const support = currentRow?.effectiveReasoning?.[afterReduce.modelCurrent?.model ?? '']
    const reasoningLabel = reasoning === undefined ? null : reasoningText(reasoning, support)
    if (afterReduce.status.reasoning !== reasoningLabel) {
      deps.commit(patchStatus(afterReduce, { reasoning: reasoningLabel }))
    }

    deps.overlay.resolveConfigPending(event.kind)

    if (event.kind === 'prefs.state') {
      const hasFields =
        event.data.statusLine !== undefined ||
        event.data.themePreset !== undefined ||
        event.data.themeMode !== undefined ||
        event.data.spinnerStyle !== undefined ||
        event.data.voice !== undefined ||
        event.data.turnDuration !== undefined ||
        event.data.inputMode !== undefined
      if (hasFields) {
        const view = deps.getView()
        const held = isOverlayRoute(view.dock, 'statusline')
          ? 'statusline'
          : isOverlayRoute(view.dock, 'config')
            ? 'config'
            : null
        deps.commit({
          ...view,
          statusLine: event.data.statusLine,
          themePreset: event.data.themePreset ?? view.themePreset,
          themeMode: event.data.themeMode ?? view.themeMode,
          spinnerStyle: event.data.spinnerStyle ?? view.spinnerStyle,
          voiceEnabled: event.data.voice === true,
          turnDuration: event.data.turnDuration ?? 'elapsed',
        })
        deps.submission.setInputMode(event.data.inputMode ?? 'queue')
        if (held === 'statusline') {
          const latest = deps.getView()
          deps.configCtl.openStatusLinePicker(
            picked(latest)?.value === undefined ? 0 : latest.dock.kind === 'picker' ? latest.dock.picker.selected : 0,
          )
        }
        if (held === 'config') deps.configCtl.refreshConfigPicker()
      }
      if (event.data.note !== undefined) deps.commit(appendReceipt(deps.getView(), event.data.note))
    }

    if (event.kind === 'session.state') {
      if (before !== (event.data.active || null)) {
        deps.overlay.onSessionSwitchedCleanup()
        deps.composer.restoreWorkContextAfterSwitch(
          before,
          event.data.active || null,
          prior,
          deps.overlay.getTurn()?.kind ?? null,
        )
        deps.btw?.onSessionSwitched(deps.getView())
      } else if (!prior.archived && deps.getView().archived && before !== null) {
        deps.btw?.onSessionSwitched(deps.getView())
      }
      if (deps.overlay.getWaiting() === 'session') {
        deps.overlay.setWaiting(null)
        deps.directory.open()
      } else {
        deps.directory.refresh()
      }
      const afterDir = deps.getView()
      if (afterDir.loading?.command === '/resume') deps.commit({ ...afterDir, loading: null })
      if (event.data.note !== undefined) deps.commit(appendReceipt(deps.getView(), event.data.note))

      const activeTurn = deps.overlay.getTurn()
      if (activeTurn !== null) {
        const label = activeTurn.label
        deps.overlay.clearTurn()
        if (label !== null && event.data.note === undefined && before !== event.data.active) {
          deps.showToast(`已切到 ${deps.sessionActions.nameOfSession(event.data.active)}`, 'info')
        }
      }

      deps.taskExit.onSessionState(event.data.note !== undefined)
    }

    if (event.kind === 'turn.end' && deps.getView().sessionId === null) {
      deps.taskExit.onTurnEndWithoutSession()
    }

    if (event.kind === 'model.catalog' || event.kind === 'provider.catalog' || event.kind === 'models.search') {
      deps.models.receive(event)
      const latest = deps.getView()
      if (latest.loading?.command === '/model' || latest.loading?.command === '/effort') {
        deps.commit({ ...latest, loading: null })
      }
    }
    if (event.kind === 'model.catalog' && isOverlayRoute(deps.getView().dock, 'web')) {
      deps.overlayPickers.refreshWebPicker()
    }
    if (event.kind === 'skills.catalog') {
      deps.btw?.onSkillsCatalog(event.data)
      deps.commit(deps.composer.withCompletion(deps.getView()))
      deps.overlay.onSkillsCatalog()
    }
    if (event.kind === 'paths.catalog') {
      deps.btw?.onPathsCatalog(event.data)
      deps.pathsSkills.refreshPaths()
    }
    if (event.kind === 'session.references') {
      if (deps.btw?.onSessionReferences(event.data) !== true) {
        deps.pathsSkills.receiveSessionReferences(event.data)
      }
    }
    if (event.kind === 'paths.identified') deps.pathsSkills.identifyPicked(event.data)
    if (event.kind === 'image.exported') void deps.media.handleImageExported(event.data)
    if (event.kind === 'input.settled') {
      if (!event.data.ok && event.data.ref !== undefined) deps.composer.prunePendingRecalls([event.data.ref])
      deps.submission.handleInputSettled(event, prior)
    }
    if (event.kind === 'mcp.catalog') deps.overlay.onMcpCatalog(event)
    if (event.kind === 'web.state') deps.overlay.onWebState(event)
    if (event.kind === 'worktree.catalog') deps.overlay.onWorktreeCatalog(event)
  }
}
