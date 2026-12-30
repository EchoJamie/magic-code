import {
  CONFIG_FILE_NAME,
  NATIVE_PROTOCOL,
  NETWORK_FILE_NAME,
  PENDING_INPUT_LIMIT,
  PREFERENCES_FILE_NAME,
  SOFTWARE_FULL_VERSION,
  diagnosticsOf,
  type ClusterNodeId,
  type McpCatalogRow,
  type McpProbeRow,
  type McpServerConfig,
  type NativeSession,
  type NativeWork,
  type SessionManagementResult,
  type StopPhase,
  type WorkOrigin,
} from '@magic/protocol'
import { configStamp, loadConfig, loadNetworkFile, loadPreferences, watchConfig, watchNetwork, watchPreferences } from '../state/index.ts'
import { query as observe } from '../state/observation.ts'
import { createRecordsStore, prepareRecordsDir } from '../data/index.ts'
import { FALLBACK_WORKSPACE_ISOLATION } from '../coding-defaults.ts'
import { resolveManagedModel } from '../state/agent-models.ts'
import { ARCHIVED_NOTE, createSessionManagement } from './session-management.ts'
import { reconcile, refresh, type RunRecord, type StoredRun } from './facts.ts'
import type { WorkEnvironment } from '../state/work-environment.ts'
import type { Socket } from 'bun'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { ensureRunDir, normalizeDataDir, tightenSocket } from '../state/paths.ts'
import { DiagnosticLog } from './diagnostic-log.ts'
import { createClientConnections } from './connections.ts'
import { createExecutorControl, sendToExecutor as send, type Executor } from './executor-control.ts'
import { createBtwController } from './btw.ts'
import { createCompactController } from './compact.ts'
import { createManagedCollaboration } from './work-coordination.ts'
import { captureCollaborationNative, mergeCollaborationNative } from './work-coordination-native.ts'
import { enrichNativeWork } from './native-projection.ts'
import { createNativeServer, type NativeRemoteRouter } from './native-server.ts'
import { createClusterService } from './cluster.ts'
import { createClusterRouter } from './cluster-router.ts'
import { createRemoteWorksAggregator } from './remote-works.ts'
import { installClusterBridge } from './cluster-bridge.ts'
import { createClusterGateway } from './cluster-gateway.ts'
import { localWorkOriginOf } from './work-context.ts'
import { socketHandlers } from './wire.ts'
import { softwareSource } from './runtime-launch.ts'
import { RECORD_VERSION, clearStale, readRecord, readRuns, writeRecord, type ManagerRecord } from './run-store.ts'
import type { Manager, ManagerContext, ManagerOptions, StartResult } from './manager/context.ts'
import { installNotices } from './manager/notices.ts'
import { installProjection } from './manager/projection.ts'
import { installPlacement } from './manager/placement.ts'
import { installCommands } from './manager/commands.ts'
import { installLifecycle } from './manager/lifecycle.ts'
import { installKeepAlive } from './manager/keep-alive.ts'
import { installScheduler } from './manager/scheduler.ts'
import { createEngineHooks } from './manager/hooks.ts'

export type { Manager, ManagerOptions, StartResult } from './manager/context.ts'
export type { ExecutorLauncher, ExecutorSpawn, ExecutorSpawned } from './launch.ts'

const BIND_ATTEMPTS = 3
const PROBE_INTERVAL_MS = 5_000
const STOP_GRACE_MS = 8_000
const STOP_KILL_MS = 3_000

function uninitialized(name: string): never {
  throw new Error(`Manager 模块「${name}」尚未完成初始化`)
}

type ManagerState = {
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
    pushTimer: ReturnType<typeof setTimeout> | undefined
    saveTimer: ReturnType<typeof setTimeout> | undefined
    closeConfigWatch: () => Promise<void>
    closePreferencesWatch: () => Promise<void>
    closeNetworkWatch: () => Promise<void>
    reconcileTimer: ReturnType<typeof setInterval> | undefined
  }
}

type ManagerLateHooks = {
  keepAliveSweep: ManagerContext['keepAliveSweep']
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
  publishPreferences: ManagerContext['publishPreferences']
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

export async function startManager(options: ManagerOptions): Promise<StartResult> {
  const { paths } = options
  const now = options.now ?? Date.now

  ensureRunDir(paths.dir)

  for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt += 1) {
    const bound = await bindManager(options, now)
    if (bound !== undefined) return { role: 'manager', manager: bound }

    if (await someoneListens(paths.socket)) {
      return { role: 'existing', record: readRecord(paths) }
    }

    if (!(await someoneListens(paths.socket))) clearStale(paths.socket)
  }

  return { role: 'failed', reason: `连着 ${BIND_ATTEMPTS} 次都没能占住 ${paths.socket}` }
}

function readValidatedNodeId(magic: ManagerOptions['magic']): string | undefined {
  const loaded = loadNetworkFile(magic)
  return loaded.ok ? loaded.nodeId : undefined
}

async function bindManager(options: ManagerOptions, now: () => number): Promise<Manager | undefined> {
  const { paths } = options
  const probeIntervalMs = options.probeIntervalMs ?? PROBE_INTERVAL_MS
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS
  const stopKillMs = options.stopKillMs ?? STOP_KILL_MS
  const keepAliveMs = options.keepAliveMs ?? 30 * 60_000
  const RECONCILE_INTERVAL_MS = 1_000
  const WAKE_COOLDOWN_MS = 5_000

  let settle: () => void = () => {}
  const exited = new Promise<void>((resolve) => {
    settle = resolve
  })

  const lateHooks: ManagerLateHooks = {
    keepAliveSweep: () => {},
    worktree: FALLBACK_WORKSPACE_ISOLATION,
    manager: {
      identity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_FULL_VERSION,
        source: softwareSource(),
        serviceInstance: '',
        base: options.magic.base,
      },
      get hooks() { return hooks },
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
      reconnect: () => uninitialized('runtime.reconnect'),
    },
    native: {
      changed: () => {},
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
    publishPreferences: () => {},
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

  let server: ReturnType<typeof Bun.listen>
  try {
    server = Bun.listen({
      unix: paths.socket,
      socket: socketHandlers(socket => lateHooks.accept(socket as Socket<unknown>)),
    })
  } catch {
    return undefined
  }

  let store: ReturnType<typeof createRecordsStore>
  let savedRuns: readonly StoredRun[]
  let initialConfig: ReturnType<typeof loadConfig>
  try {
    prepareRecordsDir(options.magic.base)
    store = createRecordsStore({ dataDir: options.magic.base, workspace: [], busyTimeoutMs: 5_000 })
    savedRuns = readRuns(store)
    initialConfig = loadConfig({ magic: options.magic })
  } catch (error) {
    server.stop(true)
    clearStale(paths.socket)
    throw new Error(`记录库不可用：${String(error)}`)
  }

  tightenSocket(paths.socket)

  const nodeId = readValidatedNodeId(options.magic)
  const identity: ManagerContext['identity'] = {
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_FULL_VERSION,
    source: softwareSource(),
    serviceInstance: crypto.randomUUID(),
    base: options.magic.base,
    ...(nodeId === undefined ? {} : { nodeId }),
  }
  const nodeName = options.nodeName ?? (hostname() || 'magic-node')
  const diagnosticLog = new DiagnosticLog('manager', options.magic.base, diagnosticsOf(initialConfig.config).logLevel)
  diagnosticLog.write('info', 'manager.started', identity)
  const hooks = createEngineHooks({
    onDiagnostic(diagnostic) {
      diagnosticLog.write(diagnostic.level, diagnostic.code, {
        ...identity,
        kind: `${diagnostic.point}:${diagnostic.hookId}`.replace(/[^a-zA-Z0-9:._-]/g, '_').slice(0, 64),
        reason: `${diagnostic.tier} · ${diagnostic.reason.replace(/[\u0000-\u001f\u007f]/g, ' ')}`.slice(0, 120),
      })
    },
  })
  const record: ManagerRecord = {
    pid: process.pid,
    at: now(),
    dataDir: normalizeDataDir(options.magic.base),
    socket: paths.socket,
    v: RECORD_VERSION,
  }
  writeRecord(paths, record)

  const executors = new Set<Executor>()
  const lastRuns = new Map<string, RunRecord>()
  for (const stored of savedRuns) {
    const run = reconcile(stored, now())
    lastRuns.set(run.session ?? run.executionId!, run)
    if (run.ended !== undefined && run.owned.length > 0) {
      run.reclaimPending = true
      refresh(run, now())
    }
  }

  const canonicalMcpConfig = (config: McpServerConfig): string => {
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical)
      if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(
          Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([key, item]) => [key, canonical(item)]),
        )
      }
      return value
    }
    const normalized = 'url' in config
      ? {
          ...config,
          ...(config.headers !== undefined && Object.keys(config.headers).length === 0 ? { headers: undefined } : {}),
        }
      : {
          ...config,
          ...(config.args !== undefined && config.args.length === 0 ? { args: undefined } : {}),
          ...(config.env !== undefined && Object.keys(config.env).length === 0 ? { env: undefined } : {}),
        }
    return JSON.stringify(['url' in config ? 'http' : 'stdio', canonical(normalized)])
  }

  let configuredMcpStamp: string | null = initialConfig.stamp ?? null
  let configuredMcp: Readonly<Record<string, McpServerConfig>> =
    options.mcp ?? initialConfig.config.mcp?.servers ?? {}
  let mcpConfigVersion = 0
  const mcpServerVersions = new Map<string, number>()
  const executorMcpVersion = new WeakMap<Executor, number>()

  const initialMcpCatalog: readonly McpCatalogRow[] = Object.entries(configuredMcp).map(([serverName, config]) => ({
    server: serverName,
    transport: 'url' in config ? 'http' : 'stdio',
    state: { status: 'idle' },
    tools: [],
    rejected: [],
  }))
  const initialProbed: readonly McpProbeRow[] = initialMcpCatalog.map(row => ({ server: row.server, state: row.state, rejected: 0 }))
  let lastBroadcastMcpSignature = JSON.stringify(initialMcpCatalog)
  let lastSkillsSourcesSignature = JSON.stringify(initialConfig.config.skills?.sources ?? [])
  let configApplySeq = 0

  const state: ManagerState = {
    options,
    paths,
    now,
    probeIntervalMs,
    stopGraceMs,
    stopKillMs,
    keepAliveMs,
    executors,
    lastRuns,
    server,
    store,
    identity,
    nodeName,
    diagnosticLog,
    record,
    environments: new Map(),
    closingEnvironments: new Set(),
    stopReports: new Map(),
    stopGenerations: new WeakMap(),
    collaborationStopVersions: new Map(),
    stopContent: new WeakMap(),
    settledRuns: new WeakSet(),
    collaborationInputs: new Map(),
    questionRequests: new Map(),
    evidencePaths: () => [join(options.magic.base, 'logs')],
    exited,
    settle: () => settle(),
    flags: {
      nextGen: 1,
      nextStopRequest: -1,
      nextStopGeneration: 1,
      available: false,
      stopped: false,
      storeClosed: false,
      admissionClosed: false,
      shutdownInFlight: undefined,
      configuration: { stamp: null, preferencesStamp: null },
      mcpCatalog: initialMcpCatalog,
      probed: initialProbed,
      pushTimer: undefined,
      saveTimer: undefined,
      closeConfigWatch: async () => {},
      closePreferencesWatch: async () => {},
      closeNetworkWatch: async () => {},
      reconcileTimer: undefined,
    },
  }

  const connections = createClientConnections(
    () => lateHooks.native.changed(),
    options.log,
    (executor) => {
      for (const conn of connections.watching(executor)) {
        lateHooks.replayQuestions(conn, executor.run.session, executor)
      }
    },
    (executor, why) => {
      lateHooks.stopPrewarmed?.(executor, why)
    },
  )
  const { clients } = connections

  const sessions = createSessionManagement({
    store,
    now,
    liveOf: session => lateHooks.liveOf(session),
    lastRuns,
    accepting: () => !state.flags.stopped,
    terminalOpen: session => lateHooks.terminalClients(session).length > 0,
    hooks,
    changed(data) {
      for (const conn of clients.values()) {
        if (lateHooks.gateway?.isRemoteTargeted(conn.id)) continue
        conn.link.send({
          t: 'ev',
          gen: null,
          event: { id: 0, at: now(), turn: null, session: data.session, kind: 'session.changed', data },
        })
      }
      lateHooks.native.changed()
    },
  })
  hooks.register('onSessionArchived', {
    id: 'archive.clear-stop-content',
    tier: 'builtin',
    order: -50,
    run({ input: { session } }) {
      btw.dropSession(session, '会话已归档，旁路视窗已关闭')
      for (const executor of executors) {
        if (executor.run.session !== null && sessions.workRoot(executor.run.session) === session) {
          state.stopContent.delete(executor.run)
        }
      }
    },
  })

  const compactions = createCompactController({
    store,
    now,
    publish: event => {
      for (const conn of clients.values()) {
        if (conn.selectedSession === event.session) conn.link.send({ t: 'ev', gen: null, event })
      }
    },
  })

  const control = createExecutorControl(
    executor => {
      executor.run.stopping = true
      send(executor, { t: 'bye', why: '成员启动超时' })
      void lateHooks.runStops.escalateStop(executor)
    },
    {
      onBtwSendFailed: (executor, frame) => {
        btw.deliverState(executor, {
          forkId: frame.forkId,
          requestId: frame.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '控制通道发送至执行进程失败，请稍后重试',
        })
      },
    },
  )

  const btw = createBtwController({
    now,
    workRoot: (session) => sessions.workRoot(session),
    sendToClient: (connId, event) => {
      const target = clients.get(connId)
      if (target !== undefined && !target.link.closed) {
        target.link.send({ t: 'ev', gen: null, event })
      }
    },
    closeOnExecutor: (executor, session, forkId) => {
      control.btwClose(executor, { t: 'btw.close', session, forkId })
    },
  })

  const collaboration = createManagedCollaboration({
    store,
    now,
    accepting: () => !state.flags.stopped,
    loadConfig: async () => loadConfig({ magic: options.magic }).config,
    newSession: async ({ originSession, at }) => {
      const id = crypto.randomUUID()
      store.createSession(id, at)
      const originMeta = (await store.listSessions({ ids: [originSession] }))[0]
      if (originMeta !== undefined && originMeta.workspace !== undefined && originMeta.workspace.length > 0) {
        store.anchorSessionWorkspace(id, originMeta.workspace)
      }
      return id
    },
    resolveModel: async ({ session, defaults, role, roleName, config }) => {
      const loaded = loadConfig({ magic: options.magic })
      const resolvedRoleName = roleName ?? (role === undefined
        ? undefined
        : Object.entries(loaded.config?.agentRoles ?? {}).find(([, v]) => JSON.stringify(v) === JSON.stringify(role))?.[0])
      return resolveManagedModel({
        magic: options.magic,
        environment: lateHooks.environmentFor(session)?.env ?? {},
        ...(defaults === undefined ? {} : { defaults }),
        ...(resolvedRoleName === undefined ? {} : { role: resolvedRoleName }),
        ...(config === undefined ? {} : { model: config }),
      })
    },
    primaryRootOf: async session => {
      const liveRoot = lateHooks.liveOf(session)?.run.workspace[0]
      if (liveRoot !== undefined) return liveRoot
      const metaRoot = (await store.listSessions({ ids: [session] }))[0]?.workspace?.[0]
      if (metaRoot !== undefined) return metaRoot
      return [...clients.values()].find(c => c.selectedSession !== null && sessions.workRoot(c.selectedSession) === session)?.cwd
    },
    createWorktree: async ({ session, primaryRoot, branch }) => {
      const res = lateHooks.worktree.create === undefined
        ? { ok: false as const, error: '当前运行环境不支持创建 worktree' }
        : await lateHooks.worktree.create({
            session,
            workRoot: session,
            primaryRoot,
            branch,
            createBranch: true,
            switchTo: true,
          })
      if (!res.ok || res.worktree === undefined) return { ok: false, reason: res.error ?? '创建 worktree 失败' }
      return { ok: true, path: res.worktree.path }
    },
    removeWorktree: async ({ session, primaryRoot, target }) => {
      if (lateHooks.worktree.remove === undefined) {
        throw new Error('当前运行环境不支持移除 worktree')
      }
      const res = await lateHooks.worktree.remove({
        session,
        workRoot: session,
        primaryRoot,
        target,
        force: true,
      })
      if (!res.ok) throw new Error(res.error ?? '移除 worktree 失败')
    },
    memberRun: session => lateHooks.rows().find(r => r.session === session),
    hasLiveRun: session => {
      for (const one of executors) {
        if (!one.readonlyWake && one.run.ended === undefined && one.run.session === session) return true
      }
      return false
    },
    start: member => {
      void lateHooks.startMember(member).catch(error => {
        const reason = error instanceof Error ? error.message : String(error)
        options.log?.(`启动成员失败：${reason}`)
        if (state.flags.storeClosed) return
        const found = store.collaboration.collabForSession(member.sessionId)
        if (found !== undefined && found.self.state === 'working') {
          store.collaboration.updateMemberState(member.sessionId, {
            state: found.self.name === 'coordinator' ? 'waiting' : 'stopped',
            at: now(),
            lastError: reason,
          })
          collaboration.changed()
        }
      })
    },
    wake: session => {
      if (sessions.isArchived(session)) return
      const live = lateHooks.liveOf(session)
      if (live !== undefined) send(live, { t: 'collaboration.wake' })
    },
    input: (session, input) => {
      const records = store.serviceFor(session)
      const durable = { ...input, ref: input.ref ?? crypto.randomUUID() }
      const rejectWith = (reason: string, kind: 'capacity' | 'closing' | 'archived'): never => {
        records.inputs.reject(durable, reason, now(), kind)
        const error = new Error(reason) as Error & { rejectedKind?: 'capacity' | 'closing' | 'archived' }
        error.rejectedKind = kind
        throw error
      }
      if (sessions.isArchived(session)) rejectWith(ARCHIVED_NOTE, 'archived')
      if (records.inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT) rejectWith('待办已满', 'capacity')
      records.inputs.accept(durable, now())
      const live = lateHooks.liveOf(session)
      if (live === undefined || live.link.closed) return
      live.run.busy = true
      refresh(live.run, now())
      lateHooks.clearTurnNotice(session, { explicit: true })
      state.stopGenerations.set(live.run, state.flags.nextStopGeneration++)
      send(live, { t: 'collaboration.input' })
    },
    configureExecutor: async (session, model) => {
      for (const one of executors) {
        if (
          one.readonlyWake === true &&
          (one.readonlySwitchKey ?? 'null') === 'null' &&
          one.run.session === session &&
          one.run.ended === undefined &&
          !one.run.stopping &&
          !one.exited
        ) {
          if (one.run.ready || btw.hasActiveForks(one)) {
            await control.configure(one, model).catch(() => undefined)
          } else {
            one.run.stopping = true
            send(one, { t: 'bye', why: '成员模型已切换，回收尚未就绪的旧只读旁路实例' })
            void lateHooks.runStops.escalateStop(one)
          }
        }
      }
      const live = lateHooks.liveOf(session)
      if (live === undefined) return undefined
      await control.configure(live, model)
      return model
    },
    stopExecutor: async (session) => {
      const live = lateHooks.liveOf(session)
      if (live !== undefined) await lateHooks.cancelMembers([session])
    },
    notify: (session, kind, group, detail, source) => {
      lateHooks.notify(session, kind, group, detail, source)
    },
    changed: () => {
      lateHooks.releaseEnvironments()
      lateHooks.native.changed()
      for (const conn of clients.values()) void lateHooks.publishCollaboration(conn)
      for (const executor of executors) {
        if (executor.readonlyWake) continue
        const session = executor.run.session
        if (session !== null && !sessions.isArchived(session) && store.serviceFor(session).inputs.list().some(one => one.state === 'pending' && one.purpose === 'next')) {
          send(executor, { t: 'collaboration.wake' })
        }
      }
    },
    log: options.log,
  })

  const cluster = createClusterService({
    magic: options.magic,
    name: nodeName,
    softwareVersion: SOFTWARE_FULL_VERSION,
    dataLocation: normalizeDataDir(options.magic.base),
    ...(options.clusterTimings === undefined ? {} : { timings: options.clusterTimings }),
    log: (level, event, fields) => {
      diagnosticLog.write(level, event, {
        ...identity,
        ...(typeof fields?.['reason'] === 'string' ? { reason: fields['reason'] } : {}),
        ...(typeof fields?.['code'] === 'string' ? { kind: fields['code'] } : {}),
      })
    },
  })

  const router = createClusterRouter({
    cluster,
    log: (level, event, fields) => {
      diagnosticLog.write(level, event, {
        ...identity,
        ...(typeof fields?.['reason'] === 'string' ? { reason: fields['reason'] } : {}),
        ...(typeof fields?.['code'] === 'string' ? { kind: fields['code'] } : {}),
      })
    },
  })

  const remoteWorks = createRemoteWorksAggregator({
    cluster,
    router,
    onChanged: () => lateHooks.native.changed('local-only'),
  })

  const probe = setInterval(() => {
    lateHooks.keepAliveSweep()
    lateHooks.releaseEnvironments()
    lateHooks.pushRuns()
  }, probeIntervalMs)
  probe.unref?.()

  const ctx: ManagerContext = {
    options: state.options,
    paths: state.paths,
    now: state.now,
    probeIntervalMs: state.probeIntervalMs,
    stopGraceMs: state.stopGraceMs,
    stopKillMs: state.stopKillMs,
    keepAliveMs: state.keepAliveMs,
    get keepAliveSweep() { return lateHooks.keepAliveSweep },
    set keepAliveSweep(value) { lateHooks.keepAliveSweep = value },
    hooks,

    connections,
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

    environments: state.environments,
    closingEnvironments: state.closingEnvironments,
    sessions,
    compactions,
    btw,

    collaborationInputs: state.collaborationInputs,
    questionRequests: state.questionRequests,
    control,
    collaboration,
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
    get closePreferencesWatch() { return state.flags.closePreferencesWatch },
    set closePreferencesWatch(value) { state.flags.closePreferencesWatch = value },
    cluster,
    router,
    remoteWorks,
    get gateway() { return lateHooks.gateway },
    set gateway(value) { lateHooks.gateway = value },
    get unsubscribeCluster() { return lateHooks.unsubscribeCluster },
    set unsubscribeCluster(value) { lateHooks.unsubscribeCluster = value },
    get closeNetworkWatch() { return state.flags.closeNetworkWatch },
    set closeNetworkWatch(value) { state.flags.closeNetworkWatch = value },
    get runStops() { return lateHooks.runStops },
    set runStops(value) { lateHooks.runStops = value },
    probe,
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
    get publishPreferences() { return lateHooks.publishPreferences },
    set publishPreferences(value) { lateHooks.publishPreferences = value },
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

  const mcpRowRank = (row: McpCatalogRow): number => {
    switch (row.state.status) {
      case 'available': return 3
      case 'unavailable': return 2
      case 'connecting': return 1
      default: return 0
    }
  }

  const computeMcpCatalog = (): readonly McpCatalogRow[] => {
    const liveExecutors = [...executors].filter(
      executor =>
        !executor.readonlyWake &&
        !executor.exited &&
        !executor.run.stopping &&
        executor.run.ended === undefined,
    )
    return Object.entries(configuredMcp).map(([serverName, config]) => {
      const transport: McpCatalogRow['transport'] = 'url' in config ? 'http' : 'stdio'
      const requiredVersion = mcpServerVersions.get(serverName) ?? 0
      let best: McpCatalogRow | undefined
      for (const executor of liveExecutors) {
        if ((executorMcpVersion.get(executor) ?? 0) < requiredVersion) continue
        const observed = control.servers(executor)?.find(
          row => row.server === serverName && row.transport === transport,
        )
        if (observed === undefined) continue
        if (
          best === undefined
          || mcpRowRank(observed) > mcpRowRank(best)
          || (mcpRowRank(observed) === mcpRowRank(best) && observed.tools.length > best.tools.length)
        ) {
          best = observed
        }
      }
      return best ?? {
        server: serverName,
        transport,
        state: { status: 'idle' },
        tools: [],
        rejected: [],
      }
    })
  }

  const refreshMcpProjection = (broadcastToBlank = false): void => {
    const nextCatalog = computeMcpCatalog()
    const nextProbed: readonly McpProbeRow[] = nextCatalog.map(row => ({
      server: row.server,
      state: row.state,
      rejected: row.rejected.length,
    }))
    state.flags.mcpCatalog = nextCatalog
    state.flags.probed = nextProbed
    if (!broadcastToBlank) return
    const signature = JSON.stringify(nextCatalog)
    if (signature === lastBroadcastMcpSignature) return
    lastBroadcastMcpSignature = signature
    const at = now()
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      if (conn.target === undefined || conn.target.run.session === null) {
        conn.link.send({
          t: 'ev',
          gen: null,
          event: {
            id: 0,
            turn: null,
            at,
            session: conn.selectedSession ?? '',
            kind: 'mcp.catalog',
            data: { servers: nextCatalog },
          },
        })
      }
    }
  }

  const broadcastBlankSkillsCatalog = (): void => {
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      if (conn.target !== undefined && conn.target.run.session !== null) continue
      const session = conn.selectedSession
      void observe({ type: 'skills.list' }, {
        magic: options.magic,
        cwd: conn.cwd,
        ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
        store,
        session,
        mcp: ctx.mcpCatalog,
        now,
        ...(conn.switch === undefined ? {} : { switch: conn.switch }),
        ...(options.coding === undefined ? {} : { coding: options.coding }),
      }).then((event) => {
        if (event !== undefined && !conn.link.closed && conn.selectedSession === session) {
          conn.link.send({ t: 'ev', gen: null, event })
        }
      }).catch(() => undefined)
    }
  }

  const applyLoadedMcpConfig = (loaded: ReturnType<typeof loadConfig>, broadcastToBlank = false): void => {
    const nextStamp = loaded.stamp ?? null
    // 启动显式注入 options.mcp 且磁盘指纹尚未变化时保留注入值；文件一经改动即切换为磁盘权威配置。
    if (options.mcp !== undefined && nextStamp === configuredMcpStamp && mcpConfigVersion === 0) return
    const nextServers = loaded.config.mcp?.servers ?? {}
    const prevKeys = new Map(Object.entries(configuredMcp).map(([name, cfg]) => [name, canonicalMcpConfig(cfg)]))
    let anyChanged = false
    const nextVersion = mcpConfigVersion + 1
    for (const [name, cfg] of Object.entries(nextServers)) {
      const prev = prevKeys.get(name)
      if (prev === undefined || prev !== canonicalMcpConfig(cfg)) {
        anyChanged = true
        mcpServerVersions.set(name, nextVersion)
      }
    }
    for (const name of prevKeys.keys()) {
      if (!Object.hasOwn(nextServers, name)) {
        anyChanged = true
        mcpServerVersions.delete(name)
      }
    }
    configuredMcpStamp = nextStamp
    configuredMcp = nextServers
    if (anyChanged) mcpConfigVersion = nextVersion
    refreshMcpProjection(broadcastToBlank)
  }

  const syncMcpCatalogFromDisk = (): void => {
    const stamp = configStamp(`${options.magic.base}/${CONFIG_FILE_NAME}`)
    if (stamp === configuredMcpStamp) {
      refreshMcpProjection(false)
      return
    }
    try {
      applyLoadedMcpConfig(loadConfig({ magic: options.magic }), false)
    } catch {
      // 配置文件编辑中途暂不可解析时保持上次有效投影。
    }
  }

  ctx.refreshMcpProjection = refreshMcpProjection
  ctx.syncMcpCatalogFromDisk = syncMcpCatalogFromDisk
  ctx.currentMcpVersion = () => mcpConfigVersion
  ctx.markExecutorMcpVersion = (executor, version = mcpConfigVersion) => {
    executorMcpVersion.set(executor, Math.max(executorMcpVersion.get(executor) ?? 0, version))
  }

  hooks.register('onEngineReady', {
    id: 'engine.collaboration-recover',
    tier: 'builtin',
    order: -200,
    run: async () => {
      await collaboration.recover()
    },
  })
  hooks.register('onEngineReady', {
    id: 'engine.compactions-recover',
    tier: 'builtin',
    order: -100,
    run: async () => {
      await compactions.recover()
    },
  })

  installProjection(ctx)
  installPlacement(ctx)
  installKeepAlive(ctx)
  installNotices(ctx)
  installLifecycle(ctx)
  ctx.scheduler = installScheduler(ctx)
  installCommands(ctx)

  ctx.runtime = {
    read: async () => {
      syncMcpCatalogFromDisk()
      const current = [...executors].filter(
        executor => !executor.readonlyWake && !executor.exited && !executor.run.stopping,
      )
      await Promise.all(current.map(executor => control.settings(executor, undefined, true)))
      refreshMcpProjection(false)
      const hasBusyExecutor = [...executors].some(
        one => !one.readonlyWake || ctx.btw?.hasActiveForks(one) === true,
      )
      return {
        canChangeData: !(await ctx.localNativeWorks()).some(work => work.affected) && !hasBusyExecutor,
        mcp: current.flatMap(executor => executor.run.session === null ? [] : [{
          session: executor.run.session,
          gen: ctx.workStopGeneration(executor.run.session),
          servers: control.servers(executor) ?? [],
        }]),
      }
    },
    reconnect: async (session: string, gen: number, name: string) => {
      const executor = ctx.liveOf(session)
      if (executor === undefined || ctx.workStopGeneration(session) !== gen || executor.run.stopping) {
        throw new Error('该会话已结束或已重启，未重连')
      }
      return control.settings(executor, name)
    },
  }

  ctx.unsubscribeCluster = cluster.subscribe((projection) => {
    if (projection.nodeId !== undefined && identity.nodeId !== projection.nodeId) {
      identity.nodeId = projection.nodeId
      options.onIdentityChanged?.({ ...identity })
    }
    ctx.native.changed('local-only')
    for (const conn of clients.values()) {
      if (!conn.link.closed) conn.link.send({ t: 'cluster.state', cluster: projection })
    }
  })

  const stampPeerOrigin = <T extends { readonly origin?: WorkOrigin }>(
    item: T,
    peerNodeId: ClusterNodeId,
  ): T => {
    const peer = cluster.getPeer(peerNodeId)
    const peerName = peer?.label ?? peer?.name ?? peer?.summary?.name ?? peerNodeId.slice(0, 8)
    return {
      ...item,
      origin: {
        nodeId: peerNodeId,
        nodeName: peerName,
        dataLocation: item.origin?.dataLocation ?? peer?.summary?.dataLocation ?? '~/.magic',
        serviceInstance: item.origin?.serviceInstance ?? remoteWorks.getPeerServiceInstance(peerNodeId) ?? `remote-${peerNodeId.slice(0, 12)}`,
        isRemote: true,
      },
    }
  }

  ctx.inspectWork = async (session) => {
    if (!store.hasSession(session)) return undefined
    const root = sessions.workRoot(session)
    const summary = (await ctx.nativeSessions({ ids: [root], archived: sessions.isArchived(root) }))[0]
    if (summary === undefined) return undefined
    const notice = ctx.reconcileNotice(root)
    const run = ctx.liveOf(root)?.run ?? lastRuns.get(root)
    const pendingQ = [...state.questionRequests.values()].find(q => {
      const s = q.executor.run.session
      return s != null && sessions.workRoot(s) === root
    })
    const action = pendingQ === undefined
      ? undefined
      : pendingQ.kind === 'secret-auth'
        ? '等待 sudo 认证'
        : pendingQ.question.title.startsWith('确认定时任务：')
          ? '等待确认定时任务'
          : '等待确认开工'
    const baseWork = {
      session: root,
      title: summary.title ?? '未命名工作',
      workspace: summary.workspace ?? [],
      archived: summary.archived,
      canArchive: pendingQ === undefined ? summary.canArchive : false,
      terminalOpen: summary.terminalOpen,
      state: pendingQ === undefined ? summary.state : 'waiting' as const,
      since: run?.since ?? summary.at,
      gen: ctx.workStopGeneration(root),
      affected: pendingQ !== undefined || (!summary.archived && !summary.canArchive),
      origin: localWorkOriginOf({
        identity: { ...identity, nodeId: identity.nodeId ?? cluster.getSelfNodeId() },
        nodeName,
        base: options.magic.base,
        isRemote: false,
      }),
      ...(action === undefined ? {} : { action }),
      ...(summary.reason === undefined ? {} : { reason: summary.reason }),
      ...(notice === undefined ? {} : { currentNotice: notice }),
    }
    return enrichNativeWork(store, baseWork, {
      ...(pendingQ === undefined ? {} : { pendingQuestion: pendingQ.question }),
    })
  }

  ctx.answerNativeQuestion = async (answer) => {
    const pending = state.questionRequests.get(answer.requestId)
    if (pending === undefined) return { ok: false, error: '该请求已结束或不存在' }
    if (pending.kind === 'secret-auth') {
      if (answer.kind !== 'secret-auth') return { ok: false, error: '请求与回答类型不匹配' }
      state.questionRequests.delete(answer.requestId)
      const root = sessions.workRoot(pending.executor.run.session ?? '')
      if (root !== '' && store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
        store.attention.clear(root)
      }
      send(pending.executor, { t: 'question.answer', answer })
      for (const watcher of connections.watching(pending.executor)) {
        watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
      }
      ctx.native.changed()
      ctx.pushRuns(true)
      return { ok: true, note: answer.cancelled ? '已取消认证' : '已提交认证' }
    }
    if (answer.kind !== 'choice-input') return { ok: false, error: '请求与回答类型不匹配' }
    state.questionRequests.delete(answer.requestId)
    const root = sessions.workRoot(pending.executor.run.session ?? '')
    if (root !== '' && store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
      store.attention.clear(root)
    }
    pending.resolve(answer)
    for (const watcher of connections.watching(pending.executor)) {
      watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
    }
    ctx.native.changed()
    ctx.pushRuns(true)
    return { ok: true, note: answer.action === 'approve' ? '已确认执行' : '已取消变更' }
  }

  ctx.toggleNativeGoal = async ({ session, action, text }) => {
    if (!store.hasSession(session)) return { ok: false, error: '会话不存在' }
    const root = sessions.workRoot(session)
    if (sessions.isArchived(root)) return { ok: false, error: '会话已归档，请先恢复' }
    const ts = now()
    let note: string
    let kickoff: { readonly text: string; readonly notice?: true; readonly origin?: 'goal' } | undefined
    if (action === 'stop') {
      store.goal.clearGoal(root)
      note = '已停止 /goal'
    } else if (action === 'pause') {
      store.goal.pauseGoal(root, ts)
      note = '已暂停 /goal'
    } else if (action === 'resume') {
      const current = store.goal.getGoal(root)
      if (current === null) return { ok: false, error: '当前会话尚未设定 /goal' }
      if (current.status === 'done') return { ok: false, error: '当前 /goal 已完成，请重新设定目标' }
      if (current.status === 'paused') {
        store.goal.resumeGoal(root, ts)
        kickoff = { text: '（/goal 恢复执行：请继续推进当前目标）', notice: true, origin: 'goal' as const }
      }
      note = '已恢复 /goal'
    } else {
      const trimmed = (text ?? '').trim()
      if (trimmed === '') return { ok: false, error: '目标内容不能为空' }
      store.goal.setGoal(root, { text: trimmed, setAt: ts })
      kickoff = { text: trimmed }
      note = '已设定 /goal'
    }
    const goal = store.goal.getGoal(root)
    for (const conn of connections.clients.values()) {
      if (!conn.link.closed && conn.selectedSession === root) {
        conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: ts, session: root, kind: 'goal.changed', data: { goal } } })
      }
    }
    if (kickoff !== undefined) {
      const live = ctx.liveOf(root)
      const isRunning = live !== undefined && (live.run.busy || live.run.turnActive || (live.run.ended === undefined && !live.run.ready))
      if (!isRunning) {
        const ref = crypto.randomUUID()
        const inputCmd = {
          type: 'input.submit' as const,
          text: kickoff.text,
          ref,
          ...(kickoff.notice === undefined ? {} : { notice: kickoff.notice }),
          ...(kickoff.origin === undefined ? {} : { origin: kickoff.origin }),
        }
        store.serviceFor(root).inputs.accept(inputCmd, ts)
        if (live !== undefined && !live.run.stopping) {
          ctx.deliver(live, inputCmd)
        } else {
          const meta = (await store.listSessions({ ids: [root] }))[0]
          const ws = meta?.workspace ?? []
          const watcher = [...connections.clients.values()].find(c => c.selectedSession === root)
          const spawned = ctx.spawn({
            session: root,
            explicit: false,
            cwd: ws[0] ?? watcher?.cwd ?? process.cwd(),
            ...(ws.length === 0 && watcher?.explicitWorkspace !== undefined ? { explicitWorkspace: watcher.explicitWorkspace } : {}),
            environment: watcher?.environment ?? watcher?.localEnvironment ?? {},
          })
          if (spawned !== undefined) {
            for (const client of connections.clients.values()) {
              if (client.selectedSession === root && client.target !== spawned) connections.bind(client, spawned)
            }
            ctx.deliver(spawned, inputCmd)
            ctx.deliver(spawned, { type: 'session.list' })
          }
        }
      }
    }
    ctx.native.changed()
    return { ok: true, note }
  }

  ctx.stopWorkForNative = (session, gen, report) => {
    if (ctx.workStopGeneration(session) !== gen) {
      report('unconfirmed', '目标工作已结束或已重启，请刷新当前状态')
      ctx.native.changed()
      return
    }
    const id = ctx.nextStopRequest--
    ctx.stopReports.set(id, (phase, note) => {
      report(phase, note)
      if (phase !== 'accepted') ctx.stopReports.delete(id)
    })
    const scope = store.collaboration.collabForSession(session) !== undefined ? 'collaboration' : 'run'
    ctx.stopRun({ id }, session, scope)
  }

  const nativeRemote: NativeRemoteRouter = {
    async memory(peerNodeId, msg) {
      if (msg.t === 'native.memory.source') {
        const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
          peerNodeId,
          'native.memory.source',
          msg as unknown as Record<string, unknown>,
        )
        return res.ok ? res.result : { error: res.error }
      }
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
        peerNodeId,
        'native.memory',
        msg as unknown as Record<string, unknown>,
      )
      return res.ok ? res.result : { error: res.error }
    },
    async sessions(peerNodeId, query) {
      const res = await router.callRpc<{ readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }>(
        peerNodeId,
        'native.sessions',
        query as Record<string, unknown>,
      )
      if (!res.ok) return { error: res.error }
      return {
        ...res.result,
        ...(res.result.sessions === undefined
          ? {}
          : { sessions: res.result.sessions.map((session) => stampPeerOrigin(session, peerNodeId)) }),
      }
    },
    async sessionsAll(query) {
      const online = cluster.getProjection().peers.filter((peer) => peer.state === 'online')
      if (online.length === 0) return []
      const results = await Promise.allSettled(
        online.map(async (peer) => ({
          nodeId: peer.nodeId,
          res: await router.callRpc<{ readonly sessions?: readonly NativeSession[] }>(
            peer.nodeId,
            'native.sessions',
            query as Record<string, unknown>,
          ),
        })),
      )
      const combined: NativeSession[] = []
      for (const entry of results) {
        if (entry.status !== 'fulfilled' || !entry.value.res.ok) continue
        for (const session of entry.value.res.result.sessions ?? []) {
          combined.push(stampPeerOrigin(session, entry.value.nodeId))
        }
      }
      return combined
    },
    async history(peerNodeId, msg) {
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['history']>>>(
        peerNodeId,
        'native.history',
        {
          session: msg.session,
          ...(msg.after === undefined ? {} : { after: msg.after }),
          ...(msg.source === undefined ? {} : { source: msg.source }),
        },
      )
      return res.ok ? res.result : { done: true, error: res.error }
    },
    async manage(peerNodeId, items) {
      const res = await router.callRpc<{ readonly results: readonly SessionManagementResult[] }>(
        peerNodeId,
        'native.session.manage',
        { items },
      )
      if (!res.ok) return items.map((item) => ({ ...item, ok: false, error: res.error }))
      return res.result.results
    },
    async inspect(peerNodeId, session) {
      const res = await router.callRpc<{ readonly work?: NativeWork; readonly error?: string }>(
        peerNodeId,
        'native.inspect',
        { session },
      )
      if (!res.ok) return { error: res.error }
      if (res.result.work === undefined) return res.result
      const stamped = stampPeerOrigin(res.result.work, peerNodeId)
      const peer = cluster.getPeer(peerNodeId)
      const peerName = peer?.label ?? peer?.name ?? peer?.summary?.name ?? peerNodeId.slice(0, 8)
      return {
        work: stamped.pendingQuestion === undefined
          ? stamped
          : { ...stamped, pendingQuestion: { ...stamped.pendingQuestion, nodeId: peerNodeId, nodeName: peerName } },
      }
    },
    async stop(peerNodeId, session, gen, targetServiceInstance) {
      const remoteWork = remoteWorks.getRemoteWorks().find(
        (work) => work.origin?.nodeId === peerNodeId && work.session === session,
      )
      const peerInstance = remoteWorks.getPeerServiceInstance(peerNodeId)
      const workInstance = remoteWork?.origin?.serviceInstance
      if (
        (targetServiceInstance !== undefined && peerInstance !== undefined && targetServiceInstance !== peerInstance)
        || (workInstance !== undefined && peerInstance !== undefined && workInstance !== peerInstance)
      ) {
        return { phase: 'unconfirmed', note: '远端工作所属 Engine 实例已变更，请刷新当前状态' }
      }
      const expectedServiceInstance = targetServiceInstance ?? workInstance ?? peerInstance
      const res = await router.callRpc<{ readonly phase: StopPhase; readonly note?: string }>(
        peerNodeId,
        'native.stop',
        {
          session,
          gen,
          ...(expectedServiceInstance === undefined ? {} : { serviceInstance: expectedServiceInstance }),
        },
        45_000,
      )
      return res.ok ? res.result : { phase: 'unconfirmed', note: res.error }
    },
    async read(peerNodeId, ids) {
      await router.callRpc(peerNodeId, 'native.read', { ids })
    },
    async delivered(peerNodeId, receiver, ids) {
      await router.callRpc(peerNodeId, 'native.delivered', { receiver, ids })
    },
    async answerQuestion(peerNodeId, answer) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        peerNodeId,
        'native.question.answer',
        { answer },
      )
      return res.ok ? res.result : { ok: false, error: '处理远端挂起问题失败' }
    },
    async toggleGoal(peerNodeId, input) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        peerNodeId,
        'native.goal.toggle',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { ok: false, error: res.error }
    },
    async runtimeReconnect(peerNodeId, input) {
      const res = await router.callRpc<Awaited<ReturnType<NonNullable<NativeRemoteRouter['runtimeReconnect']>>>>(
        peerNodeId,
        'native.runtime.reconnect',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { error: res.error }
    },
  }

  ctx.native = createNativeServer({
    configuration: () => ctx.configuration,
    evidencePaths: state.evidencePaths,
    cluster: () => cluster.getProjection(),
    applyClusterAction: action => cluster.applyAction(action),
    identity,
    store,
    accepting: () => !ctx.stopped,
    runtime: ctx.runtime,
    async engineStop(request, idleOnly) {
      if (idleOnly) {
        const list = await store.listSessions()
        const groups = captureCollaborationNative(store.collaboration, list.map(session => session.id))
        const working = [...executors].some(
          one =>
            (!one.readonlyWake && one.run.session !== null) ||
            one.run.busy ||
            one.run.turnActive ||
            ctx.btw?.hasActiveForks(one) === true,
        )
        if (working || [...lastRuns.values()].some(run => run.owned.length > 0 || run.ended === undefined) || mergeCollaborationNative([], groups).some(work => work.affected)) {
          throw new Error('仍有未结束的工作任务或资源，不能切换数据目录')
        }
      }
      const completion = ctx.beginStop('停止 Magic Engine')
      return (async () => {
        await options.engineState?.('stopping', request)
        try { await completion; await options.engineState?.('stopped', request) }
        catch (error) { await options.engineState?.('failed', request, String(error)); throw error }
      })()
    },
    record: (level, event, request) => diagnosticLog.write(level, event, { ...identity, request }),
    works: () => ctx.nativeWorks(),
    localWorks: () => ctx.localNativeWorks(),
    sessions: query => ctx.nativeSessions(query),
    manage: sessions.manageSession,
    remote: nativeRemote,
    inspect: ctx.inspectWork,
    answerQuestion: ctx.answerNativeQuestion,
    toggleGoal: ctx.toggleNativeGoal,
    stop: ctx.stopWorkForNative,
    ...(options.log === undefined ? {} : { log: options.log }),
  })
  installClusterBridge(ctx)
  ctx.gateway = createClusterGateway(ctx)

  ctx.closeConfigWatch = watchConfig(`${options.magic.base}/${CONFIG_FILE_NAME}`, () => loadConfig({ magic: options.magic }), async loaded => {
    const applySeq = ++configApplySeq
    const diagnostics = diagnosticsOf(loaded.config)
    diagnosticLog.setLevel(diagnostics.logLevel)
    applyLoadedMcpConfig(loaded, true)
    const version = mcpConfigVersion

    const nextSkillsSourcesSignature = JSON.stringify(loaded.config.skills?.sources ?? [])
    if (nextSkillsSourcesSignature !== lastSkillsSourcesSignature) {
      lastSkillsSourcesSignature = nextSkillsSourcesSignature
      broadcastBlankSkillsCatalog()
    }

    // 异步下发给各活执行者（不阻塞 watchConfig 读盘循环），使后续连续编辑能立刻发车
    // 并触发 McpServers.sync() 对慢握手连接的提前中止；单执行者故障互相隔离。
    // 有活执行者时，待本次同步全部落定后再推进 configuration.stamp，确保 macOS App 响应
    // stamp 变更调用 native.runtime.read 时直接读到同步完成后的最新 MCP 运行态。
    const current = [...executors].filter(executor => !executor.exited && !executor.run.stopping && executor.run.ended === undefined)
    if (current.length === 0) {
      ctx.configuration = {
        stamp: loaded.stamp ?? null,
        ...(ctx.configuration.preferencesStamp === undefined ? {} : { preferencesStamp: ctx.configuration.preferencesStamp }),
      }
      ctx.native.changed()
      return
    }
    if (ctx.configuration.error !== undefined) {
      ctx.configuration = {
        stamp: ctx.configuration.stamp,
        ...(ctx.configuration.preferencesStamp === undefined ? {} : { preferencesStamp: ctx.configuration.preferencesStamp }),
      }
      ctx.native.changed()
    }
    const syncTasks: Promise<unknown>[] = []
    for (const executor of current) {
      syncTasks.push(
        control.settings(executor, undefined, false, diagnostics).catch(error => {
          if (ctx.stopped || executor.exited || executor.run.stopping || executor.run.ended !== undefined) return
          if (applySeq !== configApplySeq) return
          diagnosticLog.write('warn', 'configuration.diagnostics.sync-failed', { ...identity, run: String(executor.gen) })
          options.log?.(`执行者 #${executor.gen} 诊断配置同步失败：${String(error)}`)
        }),
      )
      syncTasks.push(
        control.settings(executor).then(() => {
          if (executor.exited || executor.run.ended !== undefined) return
          executorMcpVersion.set(executor, Math.max(executorMcpVersion.get(executor) ?? 0, version))
          refreshMcpProjection(true)
        }, error => {
          if (ctx.stopped || executor.exited || executor.run.stopping || executor.run.ended !== undefined) return
          if (applySeq !== configApplySeq) return
          diagnosticLog.write('warn', 'configuration.settings.sync-failed', { ...identity, run: String(executor.gen) })
          options.log?.(`执行者 #${executor.gen} 配置热加载同步失败：${String(error)}`)
        }),
      )
    }
    void Promise.allSettled(syncTasks).then(() => {
      if (ctx.stopped || applySeq !== configApplySeq) return
      ctx.configuration = {
        stamp: loaded.stamp ?? null,
        ...(ctx.configuration.preferencesStamp === undefined ? {} : { preferencesStamp: ctx.configuration.preferencesStamp }),
      }
      ctx.native.changed()
    })
  }, error => {
    configApplySeq += 1
    ctx.configuration = { ...ctx.configuration, error: String(error) }
    ctx.native.changed()
    diagnosticLog.write('error', 'configuration.apply.failed', identity)
    options.log?.(`配置采用失败：${String(error)}`)
  })

  ctx.closePreferencesWatch = watchPreferences(`${options.magic.base}/${PREFERENCES_FILE_NAME}`, () => loadPreferences({ magic: options.magic }), async loaded => {
    ctx.publishPreferences()
    ctx.configuration = { ...ctx.configuration, preferencesStamp: loaded.stamp ?? null }
    ctx.native.changed()
  }, error => {
    diagnosticLog.write('error', 'preferences.apply.failed', identity)
    options.log?.(`偏好配置采用失败：${String(error)}`)
  })

  ctx.manager = {
    identity,
    hooks,
    ready: async () => {},
    record,
    socketPath: paths.socket,
    clients: () => ctx.connections.clients.size,
    executors: () =>
      [...executors]
        .filter((one) => one.run.ended === undefined)
        .map((one) => ({ session: one.run.session, gen: one.gen })),
    runs: () => ctx.rows(),
    stop: why => ctx.stop(why),
    waitUntilExit: () => ctx.exited,
  }

  const reconcileTimer = setInterval(() => {
    if (ctx.stopped || ctx.storeClosed) return
    for (const executor of executors) {
      if (executor.readonlyWake || executor.run.ended !== undefined || !executor.run.ready) continue
      const session = executor.run.session
      if (session === null || sessions.isArchived(session)) continue
      const records = store.serviceFor(session)
      const hasPending = records.inputs.list().some(one => one.state === 'pending')
      const lastWake = executor.lastWakeAt
      if (hasPending && !executor.run.busy && (lastWake === undefined || now() - lastWake >= WAKE_COOLDOWN_MS)) {
        executor.lastWakeAt = now()
        diagnosticLog.write('debug', 'reconcile.redeliver', { ...identity, session })
        send(executor, { t: 'collaboration.wake' })
      }
    }
  }, RECONCILE_INTERVAL_MS)
  reconcileTimer.unref?.()
  ctx.reconcileTimer = reconcileTimer

  options.registerHooks?.(hooks)
  const readyCtx = await hooks.run('onEngineReady', { input: {} })
  try {
    // 协作与压缩恢复钩子完成后，再进入陈旧运行回收与对外就绪阶段。
  } finally {
    await readyCtx.runFinallies()
  }
  await Promise.all([...lastRuns.values()].map(async run => {
    if (run.ended === undefined) return
    const note = run.owned.length > 0 ? await ctx.runStops.reclaimRun(run) : undefined
    ctx.runStops.settleStop(run, note)
  }))
  ctx.available = true
  await cluster.start()
  if (!ctx.stopped) {
    ctx.closeNetworkWatch = watchNetwork(
      join(options.magic.base, NETWORK_FILE_NAME),
      () => cluster.reload(),
      error => {
        diagnosticLog.write('error', 'cluster.network.watch-failed', identity)
        options.log?.(`集群网络文件监听失败：${String(error)}`)
      },
    )
  }
  options.log?.(`管理者就位 pid=${ctx.manager.record.pid} socket=${paths.socket}`)
  return ctx.manager
}

async function someoneListens(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false
  try {
    const socket = await Bun.connect({ unix: socketPath, socket: socketHandlers() })
    socket.end()
    return true
  } catch {
    return false
  }
}
