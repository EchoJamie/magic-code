import type { ControlTransport } from '@magic/protocol'
import { createShellControllers } from './shell-controllers.ts'
import { createShellDispatch } from './shell-dispatch.ts'
import { createShellKeyRouter } from './shell-keymap.ts'
import { createShellPreferences } from './shell-preferences.ts'
import { bindShellFeeds, createShellSyncPipeline } from './shell-runtime.ts'
import { EXIT_ARM_MS, type Shell, type ShellOptions } from './shell-types.ts'
import { buildInitialShellView, createShellViewStore } from './shell-view-store.ts'

export type { ShellKey } from './input.ts'
export { EXIT_ARM_MS }
export type {
  QuestionFeed,
  ResumeFeed,
  RunFeed,
  Shell,
  ShellEffect,
  ShellOptions,
  StartupNote,
  StopReport,
  VoiceInput,
} from './shell-types.ts'

/** 建会话壳：构造即订阅控制传输与外部数据源，放开输入后受理提交。 */
export function createShell(transport: ControlTransport, options: ShellOptions): Shell {
  const initial = buildInitialShellView(options)
  let disposed = false
  let connected = options.settingsOnly !== true
  let reopening = false

  const isDisposed = (): boolean => disposed
  const isConnected = (): boolean => connected
  const isReopening = (): boolean => reopening

  const viewStore = createShellViewStore({
    initialView: initial.view,
    sessionTitleTab: options.sessionTitleTab,
    isDisposed,
    resolveCommitStatusHint: (input) => sync.targetSync.resolveCommitStatusHint(input),
    syncOverlayOnCommit: (next) => controllers.overlays.overlay.syncOnCommit(next),
  })

  const dispatch = createShellDispatch({
    transport,
    stop: options.stop,
    markRead: options.markRead,
    isDisposed,
    isConnected,
    isReady: () => sync.targetSync.isReady(),
    getView: viewStore.getView,
    showToast: viewStore.showToast,
    trackSentCommandOnBlank: (command) => controllers.input.composer.trackSentCommandOnBlank(command),
  })

  const preferences = createShellPreferences({
    preferences: options.preferences,
    initialVoiceConfig: options.voiceConfig,
    isDisposed,
    getView: viewStore.getView,
    commit: viewStore.commit,
    showToast: viewStore.showToast,
    buildStatusLineView: (next, selected) => controllers.workspace.configCtl.buildStatusLineView(next, selected),
    refreshedConfigView: (next) => controllers.workspace.configCtl.refreshedConfigView(next),
    setInputMode: (mode) => controllers.input.submission.setInputMode(mode),
  })

  const controllers = createShellControllers({
    options,
    viewStore,
    dispatch,
    updatePreferences: preferences.update,
    isDisposed,
    isConnected,
    isReady: () => sync.targetSync.isReady(),
    chooseInWindow: (request) => sync.targetSync.chooseInWindow(request),
    onTargetSwitched: (context) => sync.targetSync.applyTargetContext(context, true),
    reconnect: () => sync.connection.reconnect(),
  })

  const sync = createShellSyncPipeline({
    options,
    booting: initial.booting,
    viewStore,
    dispatch,
    controllers,
    isDisposed,
    isConnected,
    setConnected: (value) => {
      connected = value
    },
    isReopening,
    setReopening: (value) => {
      reopening = value
    },
  })

  const key = createShellKeyRouter({
    settingsOnly: options.settingsOnly,
    isDisposed,
    isConnected,
    getView: viewStore.getView,
    commit: viewStore.commit,
    askStop: dispatch.askStop,
    voice: controllers.sessions.voice,
    targetSync: sync.targetSync,
    overlay: controllers.overlays.overlay,
    overlayPickers: controllers.overlays.overlayPickers,
    composer: controllers.input.composer,
    sessionActions: controllers.sessions.sessionActions,
    connection: sync.connection,
    directory: controllers.boards.directory,
    taskExit: controllers.sessions.taskExit,
    workPanel: controllers.workspace.workPanel,
    media: controllers.input.media,
    scheduleCtl: controllers.workspace.scheduleCtl,
    pathsSkills: controllers.workspace.pathsSkills,
    models: controllers.boards.models,
  })

  const unbindFeeds = bindShellFeeds({
    transport,
    options,
    initialTargetContext: initial.initialTargetContext,
    isDisposed,
    viewStore,
    preferences,
    controllers,
    sync,
  })

  return {
    getView: viewStore.getView,
    getBtw: () => controllers.input.btw.getState(),
    btwKey: (btwInput, viewport) => controllers.input.btw.handleKey(btwInput, viewport),
    closeBtw: () => controllers.input.btw.close(),
    exitNote: () => controllers.sessions.taskExit.exitNote(),
    subscribe: viewStore.subscribe,
    key,
    presented: dispatch.presented,
    readHistory: dispatch.readHistory,
    attachMaterial: (material) => controllers.input.media.attachMaterial(material),
    exportMaterial: (material) => controllers.input.media.exportMaterial(material),
    openCluster: () => controllers.workspace.clusterCtl.openCluster(true),
    hostGone: () => sync.connection.disconnect('Magic Code 已退出'),
    releaseInput: () => sync.targetSync.releaseInput(),
    disconnected: sync.connection.disconnect,
    dispose: () => {
      // btw.close() 必须在 disposed=true 之前发送 btw.close 通知后端。
      controllers.input.btw.close()
      disposed = true
      preferences.clearPending()
      sync.connection.cancelPendingResume()
      controllers.boards.models.dispose()
      controllers.boards.prompt.clear()
      controllers.overlays.overlay.clearLayers()
      controllers.input.composer.dispose()
      controllers.input.submission.clear()
      viewStore.clearTransient()
      controllers.sessions.voice.dispose()
      controllers.sessions.taskExit.dispose()
      unbindFeeds()
      viewStore.clearSubscribers()
    },
  }
}
