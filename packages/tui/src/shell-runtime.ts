/**
 * 会话壳同步管线与外部数据源订阅：装配历史重建累加器、连接控制、目标节点同步、
 * 事件路由以及传输／集群／运行事实／偏好热监听的绑定与解绑。
 */
import type { ControlTransport, WorkContextSnapshot } from '@magic/protocol'
import { createEventRouter } from './controllers/event-router.ts'
import { createTargetSyncController } from './controllers/target-sync-controller.ts'
import { createConnectionControl } from './shell-connection.ts'
import type { ShellControllers } from './shell-controllers.ts'
import type { ShellDispatch } from './shell-dispatch.ts'
import type { ShellPreferences } from './shell-preferences.ts'
import { createHistoryAccumulator } from './shell-reduce.ts'
import type { ShellOptions } from './shell-types.ts'
import { noteResult, type ShellViewStore } from './shell-view-store.ts'

export type ShellSyncPipelineDeps = {
  readonly options: ShellOptions
  readonly booting: boolean
  readonly viewStore: ShellViewStore
  readonly dispatch: ShellDispatch
  readonly controllers: ShellControllers
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly setConnected: (value: boolean) => void
  readonly isReopening: () => boolean
  readonly setReopening: (value: boolean) => void
}

export type ShellSyncPipeline = {
  readonly accumulator: ReturnType<typeof createHistoryAccumulator>
  readonly connection: ReturnType<typeof createConnectionControl>
  readonly targetSync: ReturnType<typeof createTargetSyncController>
  readonly onEvent: ReturnType<typeof createEventRouter>
}

function createConnectionWiring(
  deps: ShellSyncPipelineDeps,
  accumulator: ReturnType<typeof createHistoryAccumulator>,
  resetRunRevision: () => void,
): ReturnType<typeof createConnectionControl> {
  const { options, viewStore, dispatch, controllers } = deps
  const { boards, workspace, sessions, input, overlays } = controllers
  return createConnectionControl({
    isDisposed: deps.isDisposed,
    isConnected: deps.isConnected,
    setConnected: deps.setConnected,
    isReopening: deps.isReopening,
    setReopening: deps.setReopening,
    getView: viewStore.getView,
    setView: viewStore.setView,
    commit: viewStore.commit,
    send: dispatch.send,
    readHistory: () => dispatch.readHistory(),
    resetRunRevision,
    memoryReconnected: () => boards.memory.reconnected(),
    memoryDisconnected: () => boards.memory.disconnected(),
    clearSudoPassword: () => overlays.overlay.clearSudoPassword(),
    clearOverlayOffline: () => overlays.overlay.onTargetGoingOffline(),
    clearManagementPending: () => sessions.sessionActions.hadManagementPendingAndClearForOffline(),
    clearSessionWait: () => sessions.taskExit.clearSessionWait(),
    onModelsOffline: () => boards.models.onTargetOffline('Engine 连接已断开'),
    onBtwOffline: (why) => input.btw.onDisconnected(why ? `Engine 连接已断开（${why}）` : 'Engine 连接已断开'),
    refreshConfigIfOpen: () => workspace.configCtl.refreshConfigPicker(),
    refreshConfigView: (next) => workspace.configCtl.refreshedConfigView(next),
    markConfigDisconnected: () => workspace.configCtl.markEngineDisconnected(),
    onConfigDisconnected: () => workspace.configCtl.onEngineDisconnected(),
    onConfigReconnected: () => workspace.configCtl.refreshConfigOnReconnect({ skipRepaint: true }),
    lastSubmitRef: () => input.composer.lastSubmitRef(),
    settleDraft: (ref, keepDraft) => input.composer.settleDraft(ref, keepDraft),
    restoreQueuedOnOffline: (nextView) => input.composer.restoreQueuedOnOffline(nextView),
    clearPendingRecalls: () => input.composer.clearPendingRecalls(),
    isRebuilding: () => accumulator.isRebuilding(),
    takeExitWait: () => sessions.taskExit.takeExitWait(),
    options,
  })
}

function createTargetSyncWiring(
  deps: ShellSyncPipelineDeps,
  accumulator: ReturnType<typeof createHistoryAccumulator>,
  connection: ReturnType<typeof createConnectionControl>,
): ReturnType<typeof createTargetSyncController> {
  const { options, viewStore, dispatch, controllers } = deps
  const { boards, workspace, sessions, input, overlays } = controllers
  return createTargetSyncController({
    settingsOnly: options.settingsOnly,
    initialReady: !deps.booting,
    initialRuns: options.runs?.current(),
    isDisposed: deps.isDisposed,
    isConnected: deps.isConnected,
    isReopening: deps.isReopening,
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    readHistory: dispatch.readHistory,
    cancelPendingResume: () => connection.cancelPendingResume(),
    resetAccumulator: () => accumulator.reset(),
    holdResume: (snapshot) => connection.hold(snapshot),
    finishCurrentExecution: () => connection.finishCurrent(),
    handleDetachedDraft: () => input.composer.handleDetached(),
    refreshDirectory: () => boards.directory.refresh(),
    resetComposerForTargetSwitch: () => {
      input.btw.close()
      input.composer.resetForTargetSwitch()
      input.submission.clear()
    },
    restoreQueuedOnOffline: (nextView) => input.composer.restoreQueuedOnOffline(nextView),
    resetOverlayForTargetSwitch: () => overlays.overlay.resetForTargetSwitch(),
    onOverlayTargetGoingOffline: () => overlays.overlay.onTargetGoingOffline(),
    hadManagementPendingAndClear: () => sessions.sessionActions.hadManagementPendingAndClearForOffline(),
    resetSessionActionsForTargetSwitch: () => sessions.sessionActions.resetForTargetSwitch(),
    clearTaskExitOnOffline: () => sessions.taskExit.clearForOffline(),
    resetTaskExitForTargetSwitch: () => sessions.taskExit.resetForTargetSwitch(),
    resetPathsSkillsForTargetSwitch: () => workspace.pathsSkills.resetForTargetSwitch(),
    clearWorkPanelPositions: () => workspace.workPanel.clearPositions(),
    resetScheduleForTargetSwitch: () => workspace.scheduleCtl.resetForTargetSwitch(),
    refreshScheduleIfOpen: () => workspace.scheduleCtl.refreshIfOpen(),
    onBtwOffline: (reason) => input.btw.onDisconnected(reason),
    refreshConfigIfOpen: () => workspace.configCtl.refreshConfigPicker(),
    refreshConfigView: (next) => workspace.configCtl.refreshedConfigView(next),
    markConfigDisconnected: () => workspace.configCtl.markEngineDisconnected(),
    onConfigDisconnected: () => workspace.configCtl.onEngineDisconnected(),
    onConfigReconnected: () => workspace.configCtl.refreshConfigOnReconnect({ skipModelList: true, skipRepaint: true }),
    getModels: () => boards.models,
    getMemory: () => boards.memory,
  })
}

/** 构造历史重建、连接控制、目标节点同步与内核事件路由管线。 */
export function createShellSyncPipeline(deps: ShellSyncPipelineDeps): ShellSyncPipeline {
  const { viewStore, dispatch, controllers } = deps
  const { boards, workspace, sessions, input, overlays } = controllers

  const accumulator = createHistoryAccumulator({
    getView: viewStore.getView,
    commit: viewStore.commit,
    send: dispatch.send,
    hasEmptyHistory: () => input.composer.hasEmptyHistory(),
    appendHistory: (inputs) => input.composer.appendHistory(inputs),
    drawResumed: () => connection.draw(),
  })

  const connection = createConnectionWiring(deps, accumulator, () => targetSync.resetRunRevision())
  const targetSync = createTargetSyncWiring(deps, accumulator, connection)

  const onEvent = createEventRouter({
    isDisposed: deps.isDisposed,
    isConnected: deps.isConnected,
    isReopening: deps.isReopening,
    getView: viewStore.getView,
    commit: viewStore.commit,
    showToast: viewStore.showToast,
    noteResult,
    accumulateHistory: (data) => accumulator.accumulate(data),
    memory: boards.memory,
    directory: boards.directory,
    models: boards.models,
    workPanel: workspace.workPanel,
    pathsSkills: workspace.pathsSkills,
    scheduleCtl: workspace.scheduleCtl,
    sessionActions: sessions.sessionActions,
    taskExit: sessions.taskExit,
    btw: input.btw,
    composer: input.composer,
    submission: input.submission,
    media: input.media,
    overlay: overlays.overlay,
    overlayPickers: overlays.overlayPickers,
    targetSync,
  })

  return { accumulator, connection, targetSync, onEvent }
}

export type ShellFeedsDeps = {
  readonly transport: ControlTransport
  readonly options: ShellOptions
  readonly initialTargetContext: WorkContextSnapshot | undefined
  readonly isDisposed: () => boolean
  readonly viewStore: ShellViewStore
  readonly preferences: ShellPreferences
  readonly controllers: ShellControllers
  readonly sync: ShellSyncPipeline
}

/** 订阅传输与全部外部数据源并执行首屏远程／集群引导，返回统一解绑函数。 */
export function bindShellFeeds(deps: ShellFeedsDeps): () => void {
  const { transport, options, initialTargetContext, viewStore, preferences, controllers, sync } = deps
  const { workspace, sessions, overlays } = controllers

  options.question?.subscribe((event) => overlays.overlay.handleQuestionEvent(event))
  const unsubscribeTransport = transport.subscribe(sync.onEvent)
  const unsubscribeCluster = options.cluster?.subscribe((projection) => {
    if (deps.isDisposed()) return
    workspace.clusterCtl.refreshActiveClusterView(projection)
    workspace.targetCtl.refreshActiveTargetView(projection)
  })
  const unsubscribeTargetContext = options.target?.subscribeContext((context, meta) =>
    sync.targetSync.applyTargetContext(context, meta?.switched === true, true),
  )
  const unsubscribeTargetStatus = options.target?.subscribeStatus((status) => sync.targetSync.applyTargetStatus(status))
  options.runs?.subscribe((rows, revision) => sync.targetSync.handleRunsUpdate(rows, revision))
  options.stopped?.((report) => {
    if (!deps.isDisposed()) sessions.taskExit.onStoppedReport(report)
  })
  options.lines?.((text) => sync.targetSync.handleLines(text))
  options.notices?.((notice) => sync.targetSync.handleNotice(notice))
  options.resumed?.subscribe((gen, snapshot) => sync.targetSync.handleResumed(gen, snapshot))
  options.detached?.(() => sync.targetSync.handleDetached())

  preferences.startWatch()

  if (options.initialOverlay === 'cluster') workspace.clusterCtl.openCluster()
  if (initialTargetContext?.origin.isRemote === true) {
    viewStore.updateTabTitle()
    sync.targetSync.ensureRemoteBootModelList()
  }

  return () => {
    unsubscribeTransport()
    preferences.stopWatch()
    unsubscribeCluster?.()
    unsubscribeTargetContext?.()
    unsubscribeTargetStatus?.()
  }
}
