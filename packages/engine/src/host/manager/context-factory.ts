/**
 * Manager 运行态容器、延迟钩子槽位与统一 `ManagerContext` 活代理工厂。
 *
 * 所有模块共享同一底层 `state` 与 `lateHooks` 引用；`createManagerContext` 仅通过
 * getter/setter 暴露实时视图，避免值拷贝导致 stale capture 或安装顺序回归。
 */
import {
  NATIVE_PROTOCOL,
  SOFTWARE_FULL_VERSION,
  type McpCatalogRow,
  type McpProbeRow,
} from '@magic/protocol'
import { join } from 'node:path'
import { FALLBACK_WORKSPACE_ISOLATION } from '../../coding-defaults.ts'
import type { WorkEnvironment } from '../../state/work-environment.ts'
import type { DiagnosticLog } from '../diagnostic-log.ts'
import type { Executor } from '../executor-control.ts'
import type { RunRecord } from '../facts.ts'
import type { MobilePush } from '../mobile-push.ts'
import { RECORD_VERSION, type ManagerRecord } from '../run-store.ts'
import { softwareSource } from '../runtime-launch.ts'
import type {
  Btw,
  Cluster,
  Collaboration,
  Compactions,
  Connections,
  Control,
  ManagerContext,
  ManagerOptions,
  Sessions,
} from './context.ts'
import type { EngineHookRegistry } from './hooks.ts'

export function uninitialized(name: string): never {
  throw new Error(`Manager 模块「${name}」尚未完成初始化`)
}

export type ManagerState = {
  readonly options: ManagerOptions
  readonly paths: ManagerOptions['paths']
  readonly now: () => number
  readonly probeIntervalMs: number
  readonly stopGraceMs: number
  readonly stopKillMs: number
  readonly keepAliveMs: number
  readonly executors: Set<Executor>
  readonly lastRuns: Map<string, RunRecord>
  readonly server: ReturnType<typeof Bun.listen>
  readonly store: ManagerContext['store']
  readonly identity: ManagerContext['identity']
  readonly nodeName: string
  readonly diagnosticLog: DiagnosticLog
  readonly record: ManagerRecord
  readonly environments: Map<string, WorkEnvironment>
  readonly closingEnvironments: Set<Promise<void>>
  readonly stopReports: ManagerContext['stopReports']
  readonly stopGenerations: ManagerContext['stopGenerations']
  readonly collaborationStopVersions: ManagerContext['collaborationStopVersions']
  readonly stopContent: ManagerContext['stopContent']
  readonly settledRuns: ManagerContext['settledRuns']
  readonly collaborationInputs: ManagerContext['collaborationInputs']
  readonly questionRequests: ManagerContext['questionRequests']
  readonly evidencePaths: () => readonly string[]
  readonly exited: Promise<void>
  readonly settle: () => void
  readonly flags: {
    nextGen: number
    nextStopRequest: number
    nextStopGeneration: number
    available: boolean
    stopped: boolean
    storeClosed: boolean
    admissionClosed: boolean
    shutdownInFlight: Promise<void> | undefined
    configuration: ManagerContext['configuration']
    mcpCatalog: readonly McpCatalogRow[]
    probed: readonly McpProbeRow[]
    probe: ReturnType<typeof setInterval> | undefined
    pushTimer: ReturnType<typeof setTimeout> | undefined
    saveTimer: ReturnType<typeof setTimeout> | undefined
    closeConfigWatch: () => Promise<void>
    closeNetworkWatch: () => Promise<void>
    reconcileTimer: ReturnType<typeof setInterval> | undefined
  }
}

export type ManagerLateHooks = {
  keepAliveSweep: ManagerContext['keepAliveSweep']
  mcpHost: ManagerContext['mcpHost']
  scheduler: ManagerContext['scheduler']
  worktree: ManagerContext['worktree']
  manager: ManagerContext['manager']
  runtime: ManagerContext['runtime']
  native: ManagerContext['native']
  gateway: ManagerContext['gateway']
  unsubscribeCluster: ManagerContext['unsubscribeCluster']
  runStops: ManagerContext['runStops']
  inspectWork: ManagerContext['inspectWork']
  answerNativeQuestion: ManagerContext['answerNativeQuestion']
  toggleNativeGoal: ManagerContext['toggleNativeGoal']
  stopWorkForNative: ManagerContext['stopWorkForNative']
  confirmStop: ManagerContext['confirmStop']
  releaseEnvironments: ManagerContext['releaseEnvironments']
  environmentFor: ManagerContext['environmentFor']
  startMember: ManagerContext['startMember']
  cancelMembers: ManagerContext['cancelMembers']
  rows: ManagerContext['rows']
  runsView: ManagerContext['runsView']
  currentRevision: ManagerContext['currentRevision']
  pushRuns: ManagerContext['pushRuns']
  saveRuns: ManagerContext['saveRuns']
  terminalClients: ManagerContext['terminalClients']
  localNativeWorks: ManagerContext['localNativeWorks']
  nativeWorks: ManagerContext['nativeWorks']
  nativeSessions: ManagerContext['nativeSessions']
  backgroundView: ManagerContext['backgroundView']
  publishBackground: ManagerContext['publishBackground']
  backgroundCommand: ManagerContext['backgroundCommand']
  collaborationEvent: ManagerContext['collaborationEvent']
  viewingSelfGuard: ManagerContext['viewingSelfGuard']
  publishCollaboration: ManagerContext['publishCollaboration']
  reconcileNotice: ManagerContext['reconcileNotice']
  clearTurnNotice: ManagerContext['clearTurnNotice']
  notify: ManagerContext['notify']
  notifyStop: ManagerContext['notifyStop']
  accept: ManagerContext['accept']
  acceptLink: ManagerContext['acceptLink']
  detachForSwitch: ManagerContext['detachForSwitch']
  switchLocalTarget: ManagerContext['switchLocalTarget']
  workerEnvironment: ManagerContext['workerEnvironment']
  stopPrewarmed: ManagerContext['stopPrewarmed']
  catalog: ManagerContext['catalog']
  pushGitState: ManagerContext['pushGitState']
  readHistory: ManagerContext['readHistory']
  onCommand: ManagerContext['onCommand']
  acceptCommand: ManagerContext['acceptCommand']
  collaborationCommand: ManagerContext['collaborationCommand']
  stopRun: ManagerContext['stopRun']
  liveOf: ManagerContext['liveOf']
  spawnFresh: ManagerContext['spawnFresh']
  spawn: ManagerContext['spawn']
  retarget: ManagerContext['retarget']
  bindEnvironment: ManagerContext['bindEnvironment']
  deliver: ManagerContext['deliver']
  dropConnection: ManagerContext['dropConnection']
  answerQuestion: ManagerContext['answerQuestion']
  cancelQuestion: ManagerContext['cancelQuestion']
  clearSessionQuestion: ManagerContext['clearSessionQuestion']
  replayQuestions: ManagerContext['replayQuestions']
  onExecutorMessage: ManagerContext['onExecutorMessage']
  markStopping: ManagerContext['markStopping']
  onEvent: ManagerContext['onEvent']
  retire: ManagerContext['retire']
  afterEnd: ManagerContext['afterEnd']
  reportStop: ManagerContext['reportStop']
  workStopGeneration: ManagerContext['workStopGeneration']
  stop: ManagerContext['stop']
  beginStop: ManagerContext['beginStop']
  shutdown: ManagerContext['shutdown']
}

export type ManagerStateInit = {
  readonly options: ManagerOptions
  readonly paths: ManagerOptions['paths']
  readonly now: () => number
  readonly probeIntervalMs: number
  readonly stopGraceMs: number
  readonly stopKillMs: number
  readonly keepAliveMs: number
  readonly executors: Set<Executor>
  readonly lastRuns: Map<string, RunRecord>
  readonly server: ReturnType<typeof Bun.listen>
  readonly store: ManagerContext['store']
  readonly identity: ManagerContext['identity']
  readonly nodeName: string
  readonly diagnosticLog: DiagnosticLog
  readonly record: ManagerRecord
  readonly exited: Promise<void>
  readonly settle: () => void
}

export type ManagerContextServices = {
  readonly hooks: EngineHookRegistry
  readonly connections: Connections
  readonly sessions: Sessions
  readonly compactions: Compactions
  readonly btw: Btw
  readonly control: Control
  readonly collaboration: Collaboration
  readonly sessionEffectiveModel: NonNullable<ManagerContext['sessionEffectiveModel']>
  readonly cluster: Cluster
  readonly router: ManagerContext['router']
  readonly remoteWorks: ManagerContext['remoteWorks']
  readonly mobilePush?: MobilePush | undefined
}

export function createInitialLateHooks(
  options: ManagerOptions,
  paths: ManagerOptions['paths'],
  exited: Promise<void>,
  getHooks: () => EngineHookRegistry,
): ManagerLateHooks {
  return {
    keepAliveSweep: () => {},
    mcpHost: {
      catalog: () => [],
      revision: () => 0,
      ready: () => Promise.resolve(),
      refreshIfStale: () => {},
      sync: () => uninitialized('mcpHost.sync'),
      syncFromDiskIfChanged: () => uninitialized('mcpHost.syncFromDiskIfChanged'),
      handleExecutorCall: () => uninitialized('mcpHost.handleExecutorCall'),
      handleExecutorCancel: () => uninitialized('mcpHost.handleExecutorCancel'),
      handleExecutorRefresh: () => uninitialized('mcpHost.handleExecutorRefresh'),
      cancelExecutorCalls: () => {},
      pushSnapshotTo: () => {},
      shutdown: () => Promise.resolve(),
    },
    scheduler: undefined,
    worktree: FALLBACK_WORKSPACE_ISOLATION,
    manager: {
      identity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_FULL_VERSION,
        source: softwareSource(),
        serviceInstance: '',
        base: options.magic.base,
      },
      get hooks() { return getHooks() },
      ready: async () => {},
      record: { pid: process.pid, at: 0, dataDir: options.magic.base, socket: paths.socket, v: RECORD_VERSION },
      socketPath: paths.socket,
      clients: () => 0,
      executors: () => [],
      runs: () => [],
      stop: () => {},
      waitUntilExit: () => exited,
    },
    runtime: {
      read: () => uninitialized('runtime.read'),
    },
    native: {
      hasDesktopObserver: false,
      changed: () => {},
      pushToPeers: () => {},
      acceptCompanion: () => uninitialized('native.acceptCompanion'),
      acceptClusterObserver: () => uninitialized('native.acceptClusterObserver'),
      close: () => {},
      receive: () => false,
    },
    gateway: undefined,
    unsubscribeCluster: () => {},
    runStops: {
      stopExecution: () => uninitialized('runStops.stopExecution'),
      settleStop: () => uninitialized('runStops.settleStop'),
      reclaimStale: () => uninitialized('runStops.reclaimStale'),
      reclaimRun: () => uninitialized('runStops.reclaimRun'),
      escalateStop: () => uninitialized('runStops.escalateStop'),
      drainReclaims: () => uninitialized('runStops.drainReclaims'),
    },
    inspectWork: () => uninitialized('inspectWork'),
    answerNativeQuestion: () => uninitialized('answerNativeQuestion'),
    toggleNativeGoal: () => uninitialized('toggleNativeGoal'),
    stopWorkForNative: () => uninitialized('stopWorkForNative'),
    confirmStop: () => uninitialized('confirmStop'),
    releaseEnvironments: () => uninitialized('releaseEnvironments'),
    environmentFor: () => undefined,
    startMember: () => uninitialized('startMember'),
    cancelMembers: () => uninitialized('cancelMembers'),
    rows: () => [],
    runsView: () => [],
    currentRevision: () => 0,
    pushRuns: () => {},
    saveRuns: () => {},
    terminalClients: () => [],
    localNativeWorks: () => uninitialized('localNativeWorks'),
    nativeWorks: () => uninitialized('nativeWorks'),
    nativeSessions: () => uninitialized('nativeSessions'),
    backgroundView: () => ({ commands: [], waiting: [] }),
    publishBackground: () => {},
    backgroundCommand: () => {},
    collaborationEvent: () => false,
    viewingSelfGuard: () => undefined,
    publishCollaboration: () => Promise.resolve(),
    reconcileNotice: () => undefined,
    clearTurnNotice: () => {},
    notify: () => {},
    notifyStop: () => Promise.resolve(),
    accept: (socket) => { socket.end() },
    acceptLink: () => {},
    detachForSwitch: () => {},
    switchLocalTarget: () => uninitialized('switchLocalTarget'),
    workerEnvironment: undefined,
    stopPrewarmed: undefined,
    catalog: () => Promise.resolve(),
    pushGitState: () => Promise.resolve(),
    readHistory: () => Promise.resolve(),
    onCommand: () => Promise.resolve(),
    acceptCommand: () => Promise.resolve(),
    collaborationCommand: () => Promise.resolve(),
    stopRun: () => {},
    liveOf: () => undefined,
    spawnFresh: () => undefined,
    spawn: () => undefined,
    retarget: () => {},
    bindEnvironment: () => {},
    deliver: () => {},
    dropConnection: () => {},
    answerQuestion: () => {},
    cancelQuestion: () => {},
    clearSessionQuestion: () => {},
    replayQuestions: () => {},
    onExecutorMessage: () => {},
    markStopping: () => {},
    onEvent: () => {},
    retire: () => {},
    afterEnd: () => {},
    reportStop: () => {},
    workStopGeneration: () => null,
    stop: () => {},
    beginStop: () => uninitialized('beginStop'),
    shutdown: () => uninitialized('shutdown'),
  }
}

export function createManagerState(init: ManagerStateInit): ManagerState {
  return {
    options: init.options,
    paths: init.paths,
    now: init.now,
    probeIntervalMs: init.probeIntervalMs,
    stopGraceMs: init.stopGraceMs,
    stopKillMs: init.stopKillMs,
    keepAliveMs: init.keepAliveMs,
    executors: init.executors,
    lastRuns: init.lastRuns,
    server: init.server,
    store: init.store,
    identity: init.identity,
    nodeName: init.nodeName,
    diagnosticLog: init.diagnosticLog,
    record: init.record,
    environments: new Map(),
    closingEnvironments: new Set(),
    stopReports: new Map(),
    stopGenerations: new WeakMap(),
    collaborationStopVersions: new Map(),
    stopContent: new WeakMap(),
    settledRuns: new WeakSet(),
    collaborationInputs: new Map(),
    questionRequests: new Map(),
    evidencePaths: () => [join(init.options.magic.base, 'logs')],
    exited: init.exited,
    settle: init.settle,
    flags: {
      nextGen: 1,
      nextStopRequest: -1,
      nextStopGeneration: 1,
      available: false,
      stopped: false,
      storeClosed: false,
      admissionClosed: false,
      shutdownInFlight: undefined,
      configuration: { stamp: null },
      mcpCatalog: [],
      probed: [],
      probe: undefined,
      pushTimer: undefined,
      saveTimer: undefined,
      closeConfigWatch: async () => {},
      closeNetworkWatch: async () => {},
      reconcileTimer: undefined,
    },
  }
}

/** 构造共享同一实时引用的完整 `ManagerContext` 代理，供各模块按窄切片消费。 */
export function createManagerContext(
  state: ManagerState,
  lateHooks: ManagerLateHooks,
  services: ManagerContextServices,
): ManagerContext {
  const { mobilePush } = services
  return {
    options: state.options,
    paths: state.paths,
    now: state.now,
    probeIntervalMs: state.probeIntervalMs,
    stopGraceMs: state.stopGraceMs,
    stopKillMs: state.stopKillMs,
    keepAliveMs: state.keepAliveMs,
    get keepAliveSweep() { return lateHooks.keepAliveSweep },
    set keepAliveSweep(value) { lateHooks.keepAliveSweep = value },
    hooks: services.hooks,

    connections: services.connections,
    executors: state.executors,
    lastRuns: state.lastRuns,
    get nextGen() { return state.flags.nextGen },
    set nextGen(value) { state.flags.nextGen = value },
    get available() { return state.flags.available },
    set available(value) { state.flags.available = value },
    get stopped() { return state.flags.stopped },
    set stopped(value) { state.flags.stopped = value },
    get storeClosed() { return state.flags.storeClosed },
    set storeClosed(value) { state.flags.storeClosed = value },
    settle: state.settle,
    exited: state.exited,

    server: state.server,
    store: state.store,
    identity: state.identity,
    diagnosticLog: state.diagnosticLog,
    record: state.record,
    get mcpCatalog() { return state.flags.mcpCatalog },
    set mcpCatalog(value) { state.flags.mcpCatalog = value },
    get probed() { return state.flags.probed },
    set probed(value) { state.flags.probed = value },
    get mcpHost() { return lateHooks.mcpHost },
    set mcpHost(value) { lateHooks.mcpHost = value },

    environments: state.environments,
    closingEnvironments: state.closingEnvironments,
    sessions: services.sessions,
    compactions: services.compactions,
    btw: services.btw,

    collaborationInputs: state.collaborationInputs,
    questionRequests: state.questionRequests,
    control: services.control,
    collaboration: services.collaboration,
    sessionEffectiveModel: services.sessionEffectiveModel,
    get scheduler() { return lateHooks.scheduler },
    set scheduler(value) { lateHooks.scheduler = value },
    get worktree() { return lateHooks.worktree },
    set worktree(value) { lateHooks.worktree = value },

    get pushTimer() { return state.flags.pushTimer },
    set pushTimer(value) { state.flags.pushTimer = value },
    get saveTimer() { return state.flags.saveTimer },
    set saveTimer(value) { state.flags.saveTimer = value },

    get manager() { return lateHooks.manager },
    set manager(value) { lateHooks.manager = value },
    stopReports: state.stopReports,
    get nextStopRequest() { return state.flags.nextStopRequest },
    set nextStopRequest(value) { state.flags.nextStopRequest = value },
    get nextStopGeneration() { return state.flags.nextStopGeneration },
    set nextStopGeneration(value) { state.flags.nextStopGeneration = value },
    stopGenerations: state.stopGenerations,
    collaborationStopVersions: state.collaborationStopVersions,
    stopContent: state.stopContent,
    settledRuns: state.settledRuns,

    nodeName: state.nodeName,
    get runtime() { return lateHooks.runtime },
    set runtime(value) { lateHooks.runtime = value },
    get configuration() { return state.flags.configuration },
    set configuration(value) { state.flags.configuration = value },
    get native() { return lateHooks.native },
    set native(value) { lateHooks.native = value },
    get inspectWork() { return lateHooks.inspectWork },
    set inspectWork(value) { lateHooks.inspectWork = value },
    get answerNativeQuestion() { return lateHooks.answerNativeQuestion },
    set answerNativeQuestion(value) { lateHooks.answerNativeQuestion = value },
    get toggleNativeGoal() { return lateHooks.toggleNativeGoal },
    set toggleNativeGoal(value) { lateHooks.toggleNativeGoal = value },
    get stopWorkForNative() { return lateHooks.stopWorkForNative },
    set stopWorkForNative(value) { lateHooks.stopWorkForNative = value },
    get closeConfigWatch() { return state.flags.closeConfigWatch },
    set closeConfigWatch(value) { state.flags.closeConfigWatch = value },
    cluster: services.cluster,
    router: services.router,
    mobilePush(kind, id, nodeId) {
      mobilePush?.(kind, id, nodeId)
      lateHooks.native.pushToPeers({ t: 'cluster.push', kind, id })
    },
    remoteWorks: services.remoteWorks,
    get gateway() { return lateHooks.gateway },
    set gateway(value) { lateHooks.gateway = value },
    get unsubscribeCluster() { return lateHooks.unsubscribeCluster },
    set unsubscribeCluster(value) { lateHooks.unsubscribeCluster = value },
    get closeNetworkWatch() { return state.flags.closeNetworkWatch },
    set closeNetworkWatch(value) { state.flags.closeNetworkWatch = value },
    get runStops() { return lateHooks.runStops },
    set runStops(value) { lateHooks.runStops = value },
    get probe() { return state.flags.probe ?? uninitialized('probe') },
    set probe(value) { state.flags.probe = value },
    get reconcileTimer() { return state.flags.reconcileTimer },
    set reconcileTimer(value) { state.flags.reconcileTimer = value },
    evidencePaths: state.evidencePaths,
    get confirmStop() { return lateHooks.confirmStop },
    set confirmStop(value) { lateHooks.confirmStop = value },
    get shutdownInFlight() { return state.flags.shutdownInFlight },
    set shutdownInFlight(value) { state.flags.shutdownInFlight = value },
    get admissionClosed() { return state.flags.admissionClosed },
    set admissionClosed(value) { state.flags.admissionClosed = value },

    get releaseEnvironments() { return lateHooks.releaseEnvironments },
    set releaseEnvironments(value) { lateHooks.releaseEnvironments = value },
    get environmentFor() { return lateHooks.environmentFor },
    set environmentFor(value) { lateHooks.environmentFor = value },
    get startMember() { return lateHooks.startMember },
    set startMember(value) { lateHooks.startMember = value },
    get cancelMembers() { return lateHooks.cancelMembers },
    set cancelMembers(value) { lateHooks.cancelMembers = value },

    get rows() { return lateHooks.rows },
    set rows(value) { lateHooks.rows = value },
    get runsView() { return lateHooks.runsView },
    set runsView(value) { lateHooks.runsView = value },
    get currentRevision() { return lateHooks.currentRevision },
    set currentRevision(value) { lateHooks.currentRevision = value },
    get pushRuns() { return lateHooks.pushRuns },
    set pushRuns(value) { lateHooks.pushRuns = value },
    get saveRuns() { return lateHooks.saveRuns },
    set saveRuns(value) { lateHooks.saveRuns = value },
    get terminalClients() { return lateHooks.terminalClients },
    set terminalClients(value) { lateHooks.terminalClients = value },
    get localNativeWorks() { return lateHooks.localNativeWorks },
    set localNativeWorks(value) { lateHooks.localNativeWorks = value },
    get nativeWorks() { return lateHooks.nativeWorks },
    set nativeWorks(value) { lateHooks.nativeWorks = value },
    get nativeSessions() { return lateHooks.nativeSessions },
    set nativeSessions(value) { lateHooks.nativeSessions = value },

    get backgroundView() { return lateHooks.backgroundView },
    set backgroundView(value) { lateHooks.backgroundView = value },
    get publishBackground() { return lateHooks.publishBackground },
    set publishBackground(value) { lateHooks.publishBackground = value },
    get backgroundCommand() { return lateHooks.backgroundCommand },
    set backgroundCommand(value) { lateHooks.backgroundCommand = value },
    get collaborationEvent() { return lateHooks.collaborationEvent },
    set collaborationEvent(value) { lateHooks.collaborationEvent = value },
    get viewingSelfGuard() { return lateHooks.viewingSelfGuard },
    set viewingSelfGuard(value) { lateHooks.viewingSelfGuard = value },
    get publishCollaboration() { return lateHooks.publishCollaboration },
    set publishCollaboration(value) { lateHooks.publishCollaboration = value },
    get reconcileNotice() { return lateHooks.reconcileNotice },
    set reconcileNotice(value) { lateHooks.reconcileNotice = value },
    get clearTurnNotice() { return lateHooks.clearTurnNotice },
    set clearTurnNotice(value) { lateHooks.clearTurnNotice = value },
    get notify() { return lateHooks.notify },
    set notify(value) { lateHooks.notify = value },
    get notifyStop() { return lateHooks.notifyStop },
    set notifyStop(value) { lateHooks.notifyStop = value },

    get accept() { return lateHooks.accept },
    set accept(value) { lateHooks.accept = value },
    get acceptLink() { return lateHooks.acceptLink },
    set acceptLink(value) { lateHooks.acceptLink = value },
    get detachForSwitch() { return lateHooks.detachForSwitch },
    set detachForSwitch(value) { lateHooks.detachForSwitch = value },
    get switchLocalTarget() { return lateHooks.switchLocalTarget },
    set switchLocalTarget(value) { lateHooks.switchLocalTarget = value },
    get workerEnvironment() { return lateHooks.workerEnvironment },
    set workerEnvironment(value) { lateHooks.workerEnvironment = value },
    get stopPrewarmed() { return lateHooks.stopPrewarmed },
    set stopPrewarmed(value) { lateHooks.stopPrewarmed = value },
    get catalog() { return lateHooks.catalog },
    set catalog(value) { lateHooks.catalog = value },
    get pushGitState() { return lateHooks.pushGitState },
    set pushGitState(value) { lateHooks.pushGitState = value },
    get readHistory() { return lateHooks.readHistory },
    set readHistory(value) { lateHooks.readHistory = value },
    get onCommand() { return lateHooks.onCommand },
    set onCommand(value) { lateHooks.onCommand = value },
    get acceptCommand() { return lateHooks.acceptCommand },
    set acceptCommand(value) { lateHooks.acceptCommand = value },
    get collaborationCommand() { return lateHooks.collaborationCommand },
    set collaborationCommand(value) { lateHooks.collaborationCommand = value },
    get stopRun() { return lateHooks.stopRun },
    set stopRun(value) { lateHooks.stopRun = value },

    get liveOf() { return lateHooks.liveOf },
    set liveOf(value) { lateHooks.liveOf = value },
    get spawnFresh() { return lateHooks.spawnFresh },
    set spawnFresh(value) { lateHooks.spawnFresh = value },
    get spawn() { return lateHooks.spawn },
    set spawn(value) { lateHooks.spawn = value },
    get retarget() { return lateHooks.retarget },
    set retarget(value) { lateHooks.retarget = value },
    get bindEnvironment() { return lateHooks.bindEnvironment },
    set bindEnvironment(value) { lateHooks.bindEnvironment = value },
    get deliver() { return lateHooks.deliver },
    set deliver(value) { lateHooks.deliver = value },
    get dropConnection() { return lateHooks.dropConnection },
    set dropConnection(value) { lateHooks.dropConnection = value },
    get answerQuestion() { return lateHooks.answerQuestion },
    set answerQuestion(value) { lateHooks.answerQuestion = value },
    get cancelQuestion() { return lateHooks.cancelQuestion },
    set cancelQuestion(value) { lateHooks.cancelQuestion = value },
    get clearSessionQuestion() { return lateHooks.clearSessionQuestion },
    set clearSessionQuestion(value) { lateHooks.clearSessionQuestion = value },
    get replayQuestions() { return lateHooks.replayQuestions },
    set replayQuestions(value) { lateHooks.replayQuestions = value },

    get onExecutorMessage() { return lateHooks.onExecutorMessage },
    set onExecutorMessage(value) { lateHooks.onExecutorMessage = value },
    get markStopping() { return lateHooks.markStopping },
    set markStopping(value) { lateHooks.markStopping = value },
    get onEvent() { return lateHooks.onEvent },
    set onEvent(value) { lateHooks.onEvent = value },
    get retire() { return lateHooks.retire },
    set retire(value) { lateHooks.retire = value },
    get afterEnd() { return lateHooks.afterEnd },
    set afterEnd(value) { lateHooks.afterEnd = value },
    get reportStop() { return lateHooks.reportStop },
    set reportStop(value) { lateHooks.reportStop = value },
    get workStopGeneration() { return lateHooks.workStopGeneration },
    set workStopGeneration(value) { lateHooks.workStopGeneration = value },
    get stop() { return lateHooks.stop },
    set stop(value) { lateHooks.stop = value },
    get beginStop() { return lateHooks.beginStop },
    set beginStop(value) { lateHooks.beginStop = value },
    get shutdown() { return lateHooks.shutdown },
    set shutdown(value) { lateHooks.shutdown = value },
  }
}
