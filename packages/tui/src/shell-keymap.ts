/**
 * 会话壳顶层按键路由总表：按优先级依次经过语音／模态询问／断连与归档守卫／浮层／全局快捷键／主区编辑。
 */
import { appendFileSync } from 'node:fs'
import type { createModelSettings } from './boards/capabilities/model-settings.ts'
import type { createSessionPicker } from './boards/records/session-picker.ts'
import type { createComposerController } from './controllers/composer-controller.ts'
import type { createMediaController } from './controllers/media-controller.ts'
import type { createOverlayController } from './controllers/overlay-controller.ts'
import type { createOverlayPickers } from './controllers/overlay-pickers.ts'
import type { createPathsSkillsController } from './controllers/paths-skills-controller.ts'
import type { createScheduleController } from './controllers/schedule-controller.ts'
import type { createSessionActionsController } from './controllers/session-actions-controller.ts'
import type { createTargetSyncController } from './controllers/target-sync-controller.ts'
import type { createTaskExitController } from './controllers/task-exit-controller.ts'
import type { createVoiceController } from './controllers/voice-controller.ts'
import type { createWorkPanelController } from './controllers/work-panel-controller.ts'
import type { ShellKey } from './input.ts'
import type { createConnectionControl } from './shell-connection.ts'
import { NONE, OPEN_SCREEN, type ShellEffect } from './shell-types.ts'
import { noteResult } from './shell-view-store.ts'
import { routeGlobalShortcut, routeOverlayKey } from './store/keymap.ts'
import { isOverlayRoute, resolveActiveOverlay } from './store/overlaySlice.ts'
import { hasPlan, picked, type ShellView } from './view.ts'

export type ShellKeyRouterDeps = {
  readonly settingsOnly?: boolean | undefined
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly askStop: (scope: 'run' | 'turn') => ShellEffect
  readonly voice: ReturnType<typeof createVoiceController>
  readonly targetSync: ReturnType<typeof createTargetSyncController>
  readonly overlay: ReturnType<typeof createOverlayController>
  readonly overlayPickers: ReturnType<typeof createOverlayPickers>
  readonly composer: ReturnType<typeof createComposerController>
  readonly sessionActions: ReturnType<typeof createSessionActionsController>
  readonly connection: ReturnType<typeof createConnectionControl>
  readonly directory: ReturnType<typeof createSessionPicker>
  readonly taskExit: ReturnType<typeof createTaskExitController>
  readonly workPanel: ReturnType<typeof createWorkPanelController>
  readonly media: ReturnType<typeof createMediaController>
  readonly scheduleCtl: ReturnType<typeof createScheduleController>
  readonly pathsSkills: ReturnType<typeof createPathsSkillsController>
  readonly models: ReturnType<typeof createModelSettings>
}

export function openPickerDetailTopZero(view: ShellView, delta: -1 | 1): ShellView {
  if (view.dock.kind !== 'picker') return view
  const { picker } = view.dock
  const count = picker.rows.length
  if (count === 0) return view
  const selected = (picker.selected + delta + count) % count
  return { ...view, dock: { kind: 'picker', picker: { ...picker, selected, detailTop: 0 } } }
}

function traceStdinKey(input: ShellKey, view: ShellView): void {
  const tracePath = process.env['MAGIC_STDIN_TRACE']
  if (tracePath === undefined || view.dock.kind === 'prompt' || view.question?.kind === 'secret-auth') return
  try {
    appendFileSync(tracePath, `key ${JSON.stringify(input)} @${(Bun.nanoseconds() / 1e6).toFixed(0)}ms\n`)
  } catch {}
}

/** 处理先于常规输入／主编辑的高优路由：密文询问、选择题、重连与管理锁定、归档态与浮层接管。 */
function routePriorityKey(input: ShellKey, deps: ShellKeyRouterDeps): ShellEffect | undefined {
  const initialView = deps.getView()
  const activeOverlay = resolveActiveOverlay(initialView)
  if (activeOverlay?.kind === 'secret-auth') {
    const secretAction = routeOverlayKey(input, activeOverlay)
    if (secretAction !== null) return deps.overlay.handleOverlayAction(secretAction, activeOverlay)
  }

  const choiceEffect = deps.overlay.handleChoiceQuestionKey(input)
  if (choiceEffect !== undefined) return choiceEffect

  if (input.kind !== 'up' && input.kind !== 'down') deps.composer.clearVerticalColumn()

  if (input.kind === 'ctrl+r') {
    deps.sessionActions.clearManagementPending()
    return deps.connection.reconnect()
  }
  if (
    deps.sessionActions.isManagementPending() &&
    input.kind !== 'ctrl+c' &&
    activeOverlay?.kind !== 'task-interrupt'
  ) {
    return NONE
  }

  const currentView = deps.getView()
  if (input.kind === 'enter' && isOverlayRoute(currentView.dock, 'session') && currentView.flash?.endsWith(' · Enter 重试')) {
    deps.directory.query()
    return NONE
  }
  if (input.kind === 'ctrl+g') {
    if (isOverlayRoute(currentView.dock, 'session')) {
      const row = picked(currentView)
      if (row !== undefined) deps.sessionActions.showSessionActions(row.value)
    } else if (currentView.archived && currentView.dock.kind === 'input' && currentView.sessionId !== null) {
      deps.sessionActions.showSessionActions(currentView.sessionId)
    }
    return NONE
  }

  const archivedEffect = deps.overlay.handleArchivedInputKey(input)
  if (archivedEffect !== undefined) return archivedEffect

  const view = deps.getView()
  if (input.kind === 'enter' && view.dock.kind === 'input' && view.draft.trim() === '/connect') {
    deps.commit({ ...view, draft: '', caret: 0, refs: [], completion: null })
    return deps.connection.reconnect()
  }
  if (!deps.isConnected() && input.kind === 'enter' && view.dock.kind === 'input' && !view.draft.trim().startsWith('/')) {
    if (deps.settingsOnly === true) {
      deps.commit(noteResult(view, '集群管理界面不发送任务，草稿已保留；退出后运行 magic 开始工作。'))
    } else {
      deps.commit({ ...view, toast: { message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连', tone: 'warn' } })
    }
    return NONE
  }

  if (input.kind !== 'ctrl+c') deps.taskExit.disarmExit()
  if (deps.workPanel.handlePsKey(input)) return NONE

  return deps.overlay.handleActiveOverlayKey(input)
}

function routeGlobalAction(input: ShellKey, deps: ShellKeyRouterDeps): ShellEffect | undefined {
  const view = deps.getView()
  const globalAction = routeGlobalShortcut(input, view.dock.kind !== 'input')
  if (globalAction === null) return undefined

  switch (globalAction.type) {
    case 'open.transcript':
      return OPEN_SCREEN
    case 'toggle.plan':
      if (!hasPlan(view)) return NONE
      deps.commit({ ...view, planCollapsed: !view.planCollapsed })
      return NONE
    case 'submit.alternate':
      return deps.overlayPickers.submitOverlay(true)
    case 'recall.queued':
      deps.composer.recallQueued()
      return NONE
    case 'reconnect':
      return undefined
  }
}

function handleEscapeKey(deps: ShellKeyRouterDeps): ShellEffect {
  if (deps.composer.cancelEditingPending()) return NONE
  const view = deps.getView()
  if (view.dock.kind === 'picker') {
    if (isOverlayRoute(view.dock, 'task')) deps.taskExit.closeTaskMenu()
    else deps.overlay.popLayer()
    return NONE
  }
  if (view.dock.kind === 'prompt') return NONE
  if (view.completion !== null) {
    deps.commit({ ...view, completion: null })
    return NONE
  }
  deps.taskExit.stopCurrentRunOnEsc()
  return NONE
}

function handleTabKey(deps: ShellKeyRouterDeps): ShellEffect {
  if (deps.workPanel.switchPs(1)) return NONE
  if (deps.scheduleCtl.switchTab()) return NONE
  if (deps.getView().dock.kind === 'input' && deps.composer.isBrowsingHistory()) {
    deps.composer.exitHistoryBrowse()
    // draft() 会同步提交并重算补全，后续必须读取最新视图。
    deps.composer.draft(deps.getView())
    if (deps.getView().completion !== null) return NONE
  }
  const view = deps.getView()
  if (view.dock.kind === 'picker') {
    if (isOverlayRoute(view.dock, 'paths')) deps.pathsSkills.tabPath()
    if (isOverlayRoute(view.dock, 'session')) deps.directory.toggleScope()
    return NONE
  }
  if (view.completion !== null) deps.composer.pickCompletion()
  else if (view.collaboration?.collabId !== undefined || view.background !== undefined) {
    deps.workPanel.readCollaboration()
  }
  return NONE
}

function handlePickerRightKey(view: ShellView, deps: ShellKeyRouterDeps): ShellEffect {
  if (isOverlayRoute(view.dock, 'session') && picked(view)?.value === view.sessionId) {
    deps.workPanel.readCollaboration()
    return NONE
  }
  if (isOverlayRoute(view.dock, 'model') && deps.models.snapshot().modelScope !== 'session') {
    const pick = picked(view)?.pick
    if (pick !== undefined) {
      deps.overlay.enterLayer()
      deps.models.openDetail(pick)
    }
  }
  return NONE
}

function handlePickerCharKey(char: string, view: ShellView, deps: ShellKeyRouterDeps): ShellEffect {
  if (isOverlayRoute(view.dock, 'schedule-inbox', 'schedule-list', 'schedule-runs')) {
    const ch = char.toLowerCase()
    if (ch === 'f') deps.scheduleCtl.toggleInboxFilter()
    else if (ch === 'm') deps.scheduleCtl.toggleArchiveSelected()
    else if (ch === 'p') deps.scheduleCtl.togglePauseSelected()
    else if (ch === 'r') deps.scheduleCtl.runNowSelected()
    else if (ch === 'd') deps.scheduleCtl.deleteSelected()
  }
  return NONE
}

function routeDockKey(input: ShellKey, deps: ShellKeyRouterDeps): ShellEffect {
  const view = deps.getView()
  switch (input.kind) {
    case 'ctrl+c':
      if (deps.composer.clearDraftToHistory()) {
        deps.taskExit.disarmExit()
        return NONE
      }
      return deps.taskExit.exitOrInterrupt()
    case 'ctrl+p':
    case 'ctrl+n':
      if (view.dock.kind === 'input') deps.composer.recallHistory(input.kind === 'ctrl+p' ? -1 : 1)
      return NONE
    case 'paste':
      if (view.dock.kind === 'picker') return NONE
      deps.composer.insertAt(input.text)
      return NONE
    case 'ctrl+v':
      if (view.dock.kind === 'picker') return NONE
      deps.media.handleClipboardPaste()
      return NONE
    case 'escape':
      return handleEscapeKey(deps)
    case 'up':
    case 'down': {
      const delta = input.kind === 'up' ? -1 : 1
      if (view.dock.kind === 'picker') {
        deps.commit(openPickerDetailTopZero(view, delta))
        return NONE
      }
      deps.composer.moveVertical(delta, input.columns ?? 160)
      return NONE
    }
    case 'shift+tab':
      if (deps.workPanel.switchPs(-1)) return NONE
      if (deps.scheduleCtl.switchTab()) return NONE
      if (isOverlayRoute(deps.getView().dock, 'session')) deps.directory.toggleArchived()
      return NONE
    case 'tab':
      return handleTabKey(deps)
    case 'ctrl+x':
      return deps.askStop('run')
    case 'ctrl+w':
      return deps.askStop('turn')
    case 'enter':
      return view.dock.kind === 'input' ? deps.composer.handleEnterInInput() : deps.overlayPickers.submitOverlay()
    case 'left':
      deps.composer.moveLeft()
      return NONE
    case 'right':
      if (view.dock.kind === 'picker') return handlePickerRightKey(view, deps)
      deps.composer.moveRight()
      return NONE
    case 'lineStart':
    case 'lineEnd':
      if (view.dock.kind === 'picker') return NONE
      deps.composer.moveLineStartOrEnd(input.kind === 'lineStart' ? 'start' : 'end')
      return NONE
    case 'backspace':
      if (view.dock.kind === 'picker') return NONE
      deps.composer.backspace()
      return NONE
    case 'delete':
      if (view.dock.kind === 'picker') return NONE
      deps.composer.deleteForward()
      return NONE
    case 'char':
      if (view.dock.kind === 'picker') return handlePickerCharKey(input.char, view, deps)
      deps.composer.typeChar(input.char)
      return NONE
    case 'newline':
      if (view.dock.kind === 'picker') return NONE
      deps.composer.insertAt('\n')
      return NONE
    default:
      return NONE
  }
}

/** 创建会话壳按键路由器。 */
export function createShellKeyRouter(deps: ShellKeyRouterDeps): (input: ShellKey) => ShellEffect {
  return (input: ShellKey): ShellEffect => {
    deps.targetSync.clearPassiveResetOnKey()
    if (deps.isDisposed()) return NONE
    if (input.kind === 'escape' && deps.voice.cancelIfActive()) return NONE
    if (input.kind === 'voice') return deps.voice.toggleVoice()
    traceStdinKey(input, deps.getView())

    const priorityEffect = routePriorityKey(input, deps)
    if (priorityEffect !== undefined) return priorityEffect

    const globalEffect = routeGlobalAction(input, deps)
    if (globalEffect !== undefined) return globalEffect

    return routeDockKey(input, deps)
  }
}
