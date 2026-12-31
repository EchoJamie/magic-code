/**
 * 会话壳子控制器装配：组合基础面板、工作区与会话控制器、输入与浮层控制器，
 * 将跨控制器依赖收敛在单一装配层，避免 `createShell` 承担巨型闭包与重复胶水。
 */
import type { ModelSwitchRequest, WorkContextSnapshot } from '@magic/protocol'
import { currentMember } from './boards/conversation/work-graph.ts'
import type { ConfigPaths } from './boards/settings/config.ts'
import { createBtwController } from './controllers/btw-controller.ts'
import { createClusterController } from './controllers/cluster-controller.ts'
import { createComposerController } from './controllers/composer-controller.ts'
import { createConfigController, type ConfigControllerDeps } from './controllers/config-controller.ts'
import { createMediaController } from './controllers/media-controller.ts'
import { createOverlayController, type Layer } from './controllers/overlay-controller.ts'
import { createOverlayPickers } from './controllers/overlay-pickers.ts'
import { createPathsSkillsController } from './controllers/paths-skills-controller.ts'
import { createScheduleController } from './controllers/schedule-controller.ts'
import { createSessionActionsController } from './controllers/session-actions-controller.ts'
import { createSubmissionController } from './controllers/submission-controller.ts'
import { createTargetController } from './controllers/target-controller.ts'
import { createTaskExitController } from './controllers/task-exit-controller.ts'
import { createVoiceController } from './controllers/voice-controller.ts'
import { createWorkPanelController } from './controllers/work-panel-controller.ts'
import { createShellBoards, type ShellBoards } from './shell-boards.ts'
import { createSlashRouter } from './shell-commands.ts'
import type { ShellDispatch } from './shell-dispatch.ts'
import type { ShellEffect, ShellOptions } from './shell-types.ts'
import {
  activeConfigPathsOf,
  activeWorkspaceRootsOf,
  noteResult,
  workspaceNameOf,
  type ShellViewStore,
} from './shell-view-store.ts'

export type ShellWorkspaceControllers = {
  readonly configCtl: ReturnType<typeof createConfigController>
  readonly clusterCtl: ReturnType<typeof createClusterController>
  readonly targetCtl: ReturnType<typeof createTargetController>
  readonly workPanel: ReturnType<typeof createWorkPanelController>
  readonly scheduleCtl: ReturnType<typeof createScheduleController>
  readonly pathsSkills: ReturnType<typeof createPathsSkillsController>
}

export type ShellSessionControllers = {
  readonly sessionActions: ReturnType<typeof createSessionActionsController>
  readonly taskExit: ReturnType<typeof createTaskExitController>
  readonly voice: ReturnType<typeof createVoiceController>
  readonly runSlash: ReturnType<typeof createSlashRouter>
}

export type ShellInputControllers = {
  readonly media: ReturnType<typeof createMediaController>
  readonly btw: ReturnType<typeof createBtwController>
  readonly composer: ReturnType<typeof createComposerController<Layer>>
  readonly submission: ReturnType<typeof createSubmissionController<Layer>>
}

export type ShellOverlayControllers = {
  readonly overlayPickers: ReturnType<typeof createOverlayPickers>
  readonly overlay: ReturnType<typeof createOverlayController>
}

export type ShellControllers = {
  readonly boards: ShellBoards
  readonly workspace: ShellWorkspaceControllers
  readonly sessions: ShellSessionControllers
  readonly input: ShellInputControllers
  readonly overlays: ShellOverlayControllers
}

export type ShellControllersDeps = {
  readonly options: ShellOptions
  readonly viewStore: ShellViewStore
  readonly dispatch: ShellDispatch
  readonly updatePreferences: ConfigControllerDeps['updatePreferences']
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly isReady: () => boolean
  readonly chooseInWindow: (request: ModelSwitchRequest) => boolean
  readonly onTargetSwitched: (context: WorkContextSnapshot) => void
  readonly reconnect: () => ShellEffect
}

function createWorkspaceControllers(
  deps: ShellControllersDeps,
  boards: ShellBoards,
  getInput: () => ShellInputControllers,
  getOverlays: () => ShellOverlayControllers,
): ShellWorkspaceControllers {
  const { options, viewStore, dispatch } = deps
  const configPaths = (): ConfigPaths => activeConfigPathsOf(viewStore.getView(), options)

  const configCtl = createConfigController({
    isConnected: deps.isConnected,
    settingsOnly: options.settingsOnly,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    updatePreferences: deps.updatePreferences,
    showToast: viewStore.showToast,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    setWaiting: (next) => getOverlays().overlay.setWaiting(next),
    setMcpServer: (server) => getOverlays().overlay.setMcpServer(server),
    cancelModelsOpen: () => boards.models.cancelOpen(),
    openModelSettings: () => {
      const member = currentMember(viewStore.getView())
      if (member === undefined) boards.models.sessionScope()
      else boards.models.target(member.member.sessionId)
      getOverlays().overlay.enterLayer()
      getOverlays().overlay.setWaiting(null)
      dispatch.send(boards.models.request('model'))
    },
    paths: configPaths,
    evidenceLines: () => getOverlays().overlayPickers.evidenceLines(),
  })

  const clusterCtl = createClusterController({
    cluster: options.cluster,
    getView: viewStore.getView,
    commit: viewStore.commit,
    showToast: viewStore.showToast,
    copyText: options.copyText,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    openPrompt: (ask) => boards.prompt.open(ask),
    closePrompt: () => boards.prompt.clear(),
  })

  const targetCtl = createTargetController({
    target: options.target,
    cluster: options.cluster,
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    showToast: viewStore.showToast,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    collapseToInput: () => getOverlays().overlay.collapseToInput(),
    openPrompt: (ask) => boards.prompt.open(ask),
    closePrompt: () => boards.prompt.close(),
    onSwitched: deps.onTargetSwitched,
  })

  const workPanel = createWorkPanelController({
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    setTurn: (next) => getOverlays().overlay.setTurn(next),
    setWaiting: (next) => getOverlays().overlay.setWaiting(next),
    cancelModelsOpen: () => boards.models.cancelOpen(),
    setCollaborationQuery: (next) => getOverlays().overlay.setCollaborationQuery(next),
    targetCollaborationModel: () => {
      boards.models.target()
      getOverlays().overlay.setWaiting(null)
      dispatch.send(boards.models.openSwitcher())
    },
    copyText: options.copyText,
    showToast: viewStore.showToast,
    isDisposed: deps.isDisposed,
    getReadingTop: (key) => getOverlays().overlay.getReadingTop(key),
  })

  const scheduleCtl = createScheduleController({
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    openPrompt: (ask) => boards.prompt.open(ask),
    clearPrompt: () => boards.prompt.clear(),
    openSession: (session, label) => workPanel.openSession(session, label),
  })

  const pathsSkills = createPathsSkillsController({
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    withCompletion: (next) => getInput().composer.withCompletion(next),
    caretAt: () => getInput().composer.caretAt(),
    editAt: (draftText, caret, refs) => getInput().composer.editAt(draftText, caret, refs),
    imageNumberOf: (blob, refs) => getInput().media.imageNumberOf(blob, refs),
  })

  return { configCtl, clusterCtl, targetCtl, workPanel, scheduleCtl, pathsSkills }
}

function createSessionControllers(
  deps: ShellControllersDeps,
  boards: ShellBoards,
  workspace: ShellWorkspaceControllers,
  getInput: () => ShellInputControllers,
  getOverlays: () => ShellOverlayControllers,
): ShellSessionControllers {
  const { options, viewStore, dispatch } = deps

  const sessionActions = createSessionActionsController({
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    noteResult,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    getReadingTop: (key) => getOverlays().overlay.getReadingTop(key),
    stop: options.stop,
    confirmStop: options.confirmStop,
    openPrompt: (ask) => boards.prompt.open(ask),
    clearPrompt: () => boards.prompt.clear(),
    directoryQuery: () => boards.directory.query(),
    directoryArchived: () => boards.directory.archived,
    directoryRestored: (session) => boards.directory.restored(session),
    directoryRefresh: () => boards.directory.refresh(),
    cancelModelsOpen: () => boards.models.cancelOpen(),
    setWaitingSession: () => getOverlays().overlay.setWaiting('session'),
    openRecords: (key, title, rows) => workspace.workPanel.openRecords(key, title, rows),
    openSession: (session, label) => workspace.workPanel.openSession(session, label),
    isLastSubmitLocal: () => getInput().composer.isLastSubmitLocal(),
    lastSubmitRef: () => getInput().composer.lastSubmitRef(),
    settleDraft: (ref, keepDraft) => getInput().composer.settleDraft(ref, keepDraft),
  })

  const taskExit = createTaskExitController({
    magicBase: options.magicBase,
    workspaceRoots: options.workspaceRoots,
    stop: options.stop,
    getView: viewStore.getView,
    commit: viewStore.commit,
    showToast: viewStore.showToast,
    enterLayer: () => getOverlays().overlay.enterLayer(),
    popLayer: () => getOverlays().overlay.popLayer(),
    nameOfSession: (session) => sessionActions.nameOfSession(session),
  })

  const voice = createVoiceController({
    voice: options.voice,
    getView: viewStore.getView,
    commit: viewStore.commit,
    noteResult,
  })

  const runSlash = createSlashRouter({
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    get workspaceRoots() {
      return activeWorkspaceRootsOf(viewStore.getView(), options.workspaceRoots)
    },
    setWaiting: (value) => getOverlays().overlay.setWaiting(value),
    setSkillSeed: (seed) => getOverlays().overlay.setSkillSeed(seed),
    setConfigPending: (pendingSet) => getOverlays().overlay.setConfigPending(pendingSet),
    setMcpServer: (server) => getOverlays().overlay.setMcpServer(server),
    setTurn: (value) => getOverlays().overlay.setTurn(value),
    setCollaborationQuery: (query) => getOverlays().overlay.setCollaborationQuery(query),
    openSchedule: (from) => workspace.scheduleCtl.open(from),
    openPs: (from) => workspace.workPanel.openPs(from),
    openConfigOffline: (from) => workspace.configCtl.buildConfigView(from),
    models: boards.models,
    noteResult,
  })

  return { sessionActions, taskExit, voice, runSlash }
}

function createInputControllers(
  deps: ShellControllersDeps,
  boards: ShellBoards,
  workspace: ShellWorkspaceControllers,
  sessions: ShellSessionControllers,
  getOverlays: () => ShellOverlayControllers,
): ShellInputControllers {
  const { options, viewStore, dispatch } = deps

  const media = createMediaController({
    isDisposed: deps.isDisposed,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    noteResult,
    withCompletion: (next) => composer.withCompletion(next),
    caretAt: () => composer.caretAt(),
    editAt: (draftText, caret, refs) => composer.editAt(draftText, caret, refs),
    pasteClipboardImage: options.pasteClipboardImage,
    saveExportedImage: options.saveExportedImage,
  })

  const btw = createBtwController({
    isDisposed: deps.isDisposed,
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    send: dispatch.send,
    notify: viewStore.notify,
    copyText: options.copyText,
    pasteClipboardImage: options.pasteClipboardImage,
  })

  const composer = createComposerController({
    isReady: deps.isReady,
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    resetImageNames: () => media.resetImageNames(),
    adoptImageNames: (refs) => media.adoptImageNames(refs),
    snapshotLayer: () => getOverlays().overlay.layerNow(),
    restoreLayer: (layer) => getOverlays().overlay.restoreLayer(layer),
    pushLayer: (layer) => getOverlays().overlay.pushLayer(layer),
    openPathsAt: () => workspace.pathsSkills.openPathsAt(),
    readHistory: dispatch.readHistory,
    submitOverlay: (viaOption) => getOverlays().overlayPickers.submitOverlay(viaOption),
  })

  const submission = createSubmissionController({
    initialInputMode: options.inputMode,
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    draft: (next) => composer.draft(next),
    withCompletion: (next) => composer.withCompletion(next),
    send: dispatch.send,
    showToast: viewStore.showToast,
    noteResult,
    workspaceName: (from) => workspaceNameOf(from, options.workspaceRoots),
    resetImageNames: () => media.resetImageNames(),
    rememberInput: (text, refs, inputRef) => composer.rememberInput(text, refs, inputRef),
    getHistory: () => composer.getHistory(),
    getClearedSequence: () => composer.getClearedSequence(),
    acceptBatchHistory: (history, through) => composer.acceptBatchHistory(history, through),
    getLastSubmit: () => composer.getLastSubmit(),
    setLastSubmit: (next) => composer.setLastSubmit(next),
    settleDraft: (ref, keepDraft) => composer.settleDraft(ref, keepDraft),
    hasEditingPending: () => composer.getEditingPending(),
    clearEditingPending: () => composer.clearEditingPending(),
    restoreLayer: (layer) => getOverlays().overlay.restoreLayer(layer),
    showCompactions: () => getOverlays().overlayPickers.showCompactions(),
    openMemory: () => boards.memory.open(),
    handleClusterSlash: (from, arg) => workspace.clusterCtl.handleSlash(from, arg),
    handleTargetSlash: (from, arg) => workspace.targetCtl.handleSlash(from, arg),
    runSlash: sessions.runSlash,
    openBtw: (btwInput) => btw.open(btwInput),
    onExitCommand: () => sessions.taskExit.onExitCommand(),
  })

  return { media, btw, composer, submission }
}

function createOverlayControllers(
  deps: ShellControllersDeps,
  boards: ShellBoards,
  workspace: ShellWorkspaceControllers,
  sessions: ShellSessionControllers,
  input: ShellInputControllers,
): ShellOverlayControllers {
  const { options, viewStore, dispatch } = deps

  const overlayPickers = createOverlayPickers({
    isDisposed: deps.isDisposed,
    isReady: deps.isReady,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    evidencePaths: options.evidencePaths,
    copyText: options.copyText,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    getMcpServer: () => overlay.getMcpServer(),
    setTurnOpen: (label) => overlay.setTurn({ kind: 'open', label }),
    taskAction: (value) => sessions.taskExit.taskAction(value),
    submitDraft: (viaOption) => input.submission.submitDraft(viaOption),
    beginEditingPending: (pendingInput) => input.composer.beginEditingPending(pendingInput),
    nameOfSession: (session) => sessions.sessionActions.nameOfSession(session),
    getModels: () => boards.models,
    getPrompt: () => boards.prompt,
    getDirectory: () => boards.directory,
    getMemory: () => boards.memory,
    getConfigCtl: () => workspace.configCtl,
    getClusterCtl: () => workspace.clusterCtl,
    getTargetCtl: () => workspace.targetCtl,
    getWorkPanel: () => workspace.workPanel,
    getPathsSkills: () => workspace.pathsSkills,
    getScheduleCtl: () => workspace.scheduleCtl,
    getSessionActions: () => sessions.sessionActions,
  })

  const overlay = createOverlayController({
    isConnected: deps.isConnected,
    getView: viewStore.getView,
    setView: viewStore.setView,
    commit: viewStore.commit,
    send: dispatch.send,
    showToast: viewStore.showToast,
    activeWorkspaceRoots: (from = viewStore.getView()) => activeWorkspaceRootsOf(from, options.workspaceRoots),
    questionFeed: options.question,
    reconnect: deps.reconnect,
    workExecuting: () => sessions.taskExit.workExecuting(),
    taskAction: (value) => sessions.taskExit.taskAction(value),
    closeTaskMenu: () => sessions.taskExit.closeTaskMenu(),
    hasEditingPending: () => input.composer.hasEditingPending(),
    getModels: () => boards.models,
    getPrompt: () => boards.prompt,
    getDirectory: () => boards.directory,
    getMemory: () => boards.memory,
    getConfigCtl: () => workspace.configCtl,
    getClusterCtl: () => workspace.clusterCtl,
    getTargetCtl: () => workspace.targetCtl,
    getWorkPanel: () => workspace.workPanel,
    getPathsSkills: () => workspace.pathsSkills,
    getScheduleCtl: () => workspace.scheduleCtl,
    getSessionActions: () => sessions.sessionActions,
    getOverlayPickers: () => overlayPickers,
    getOpenTaskMenu: () => sessions.taskExit.openTaskMenu(),
    editAt: (draftText, caret, refs) => input.composer.editAt(draftText, caret, refs),
  })

  return { overlayPickers, overlay }
}

/** 按分层组装壳内全部业务与交互控制器，并返回统一视图。 */
export function createShellControllers(deps: ShellControllersDeps): ShellControllers {
  const boards = createShellBoards({
    workspaceRoots: deps.options.workspaceRoots,
    isConnected: deps.isConnected,
    getView: deps.viewStore.getView,
    commit: deps.viewStore.commit,
    showToast: deps.viewStore.showToast,
    send: deps.dispatch.send,
    enterLayer: () => overlays.overlay.enterLayer(),
    popLayer: () => overlays.overlay.popLayer(),
    collapseToInput: () => overlays.overlay.collapseToInput(),
    nameOfSession: (session) => sessions.sessionActions.nameOfSession(session),
    handleRenameSubmit: (command, value) => sessions.sessionActions.handleRenameSubmit(command, value),
    withCompletion: (next) => input.composer.withCompletion(next),
    chooseInWindow: deps.chooseInWindow,
  })

  const workspace = createWorkspaceControllers(deps, boards, () => input, () => overlays)
  const sessions = createSessionControllers(deps, boards, workspace, () => input, () => overlays)
  const input = createInputControllers(deps, boards, workspace, sessions, () => overlays)
  const overlays = createOverlayControllers(deps, boards, workspace, sessions, input)

  return { boards, workspace, sessions, input, overlays }
}
