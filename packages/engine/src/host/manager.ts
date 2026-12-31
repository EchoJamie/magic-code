/**
 * Engine Manager 装配入口。
 *
 * 负责 UDS 端口占座与记录库引导、按既定顺序装配各领域子模块与外部桥接，
 * 并在执行就绪钩子与陈旧运行回收后对外暴露 `Manager` 立面。
 */
import {
  NATIVE_PROTOCOL,
  SOFTWARE_FULL_VERSION,
  diagnosticsOf,
  type McpServerConfig,
} from '@magic/protocol'
import type { Socket } from 'bun'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { createRecordsStore, prepareRecordsDir } from '../data/index.ts'
import { loadConfig, loadNetworkFile } from '../state/index.ts'
import { ensureRunDir, normalizeDataDir, tightenSocket } from '../state/paths.ts'
import { installClusterBridge } from './cluster-bridge.ts'
import { createClusterGateway } from './cluster-gateway.ts'
import { DiagnosticLog } from './diagnostic-log.ts'
import type { Executor } from './executor-control.ts'
import { reconcile, refresh, type RunRecord, type StoredRun } from './facts.ts'
import { RECORD_VERSION, clearStale, readRecord, readRuns, writeRecord, type ManagerRecord } from './run-store.ts'
import { softwareSource } from './runtime-launch.ts'
import { socketHandlers } from './wire.ts'
import {
  createClusterServices,
  createNativeRemoteRouter,
  startClusterAndWatchNetwork,
  subscribeClusterProjection,
} from './manager/cluster-wiring.ts'
import {
  createCollaborationService,
  createSessionEffectiveModelReader,
} from './manager/collaboration-wiring.ts'
import { installCommands } from './manager/commands.ts'
import type {
  Manager,
  ManagerConnectionsSlice,
  ManagerContext,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerOptions,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
  StartResult,
} from './manager/context.ts'
import {
  createInitialLateHooks,
  createManagerContext,
  createManagerState,
} from './manager/context-factory.ts'
import { createCoreServices, registerEngineRecoveryHooks } from './manager/core-services.ts'
import { createEngineHooks, type EngineHookRegistry } from './manager/hooks.ts'
import { installKeepAlive } from './manager/keep-alive.ts'
import { installLifecycle } from './manager/lifecycle.ts'
import { installMcpHost } from './manager/mcp.ts'
import {
  createManagerRuntime,
  createNativeServerForManager,
  installNativeActions,
} from './manager/native-wiring.ts'
import { installNotices } from './manager/notices.ts'
import { installPlacement } from './manager/placement.ts'
import { installProjection } from './manager/projection.ts'
import {
  installConfigWatch,
  startProbeTimer,
  startReconcileTimer,
} from './manager/runtime-watchers.ts'
import { installScheduler } from './manager/scheduler.ts'

export type { Manager, ManagerOptions, StartResult } from './manager/context.ts'
export type { ExecutorLauncher, ExecutorSpawn, ExecutorSpawned } from './launch.ts'

const BIND_ATTEMPTS = 3
const PROBE_INTERVAL_MS = 5_000
const STOP_GRACE_MS = 8_000
const STOP_KILL_MS = 3_000
const DEFAULT_KEEP_ALIVE_MS = 30 * 60_000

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

function recoverSavedRuns(savedRuns: readonly StoredRun[], at: number): Map<string, RunRecord> {
  const lastRuns = new Map<string, RunRecord>()
  for (const stored of savedRuns) {
    const run = reconcile(stored, at)
    lastRuns.set(run.session ?? run.executionId!, run)
    if (run.ended !== undefined && run.owned.length > 0) {
      run.reclaimPending = true
      refresh(run, at)
    }
  }
  return lastRuns
}

function openSocketAndStore(
  options: ManagerOptions,
  onSocket: (socket: Socket<unknown>) => void,
): {
  readonly server: ReturnType<typeof Bun.listen>
  readonly store: ManagerContext['store']
  readonly savedRuns: readonly StoredRun[]
  readonly initialConfig: ReturnType<typeof loadConfig>
} | undefined {
  const { paths } = options
  let server: ReturnType<typeof Bun.listen>
  try {
    server = Bun.listen({
      unix: paths.socket,
      socket: socketHandlers(socket => onSocket(socket as Socket<unknown>)),
    })
  } catch {
    return undefined
  }

  try {
    prepareRecordsDir(options.magic.base)
    const store = createRecordsStore({ dataDir: options.magic.base, workspace: [], busyTimeoutMs: 5_000 })
    const savedRuns = readRuns(store)
    const initialConfig = loadConfig({ magic: options.magic })
    tightenSocket(paths.socket)
    return { server, store, savedRuns, initialConfig }
  } catch (error) {
    server.stop(true)
    clearStale(paths.socket)
    throw new Error(`记录库不可用：${String(error)}`)
  }
}

type ManagerFacadeContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'identity' | 'hooks' | 'record' | 'paths'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'exited'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'rows'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'stop'>>

function createManagerFacade(ctx: ManagerFacadeContext): Manager {
  return {
    identity: ctx.identity,
    hooks: ctx.hooks,
    ready: async () => {},
    record: ctx.record,
    socketPath: ctx.paths.socket,
    clients: () => ctx.connections.clients.size,
    executors: () =>
      [...ctx.executors]
        .filter((one) => one.run.ended === undefined)
        .map((one) => ({ session: one.run.session, gen: one.gen })),
    runs: () => ctx.rows(),
    stop: why => ctx.stop(why),
    waitUntilExit: () => ctx.exited,
  }
}

async function bindManager(options: ManagerOptions, now: () => number): Promise<Manager | undefined> {
  const { paths } = options
  let settle: () => void = () => {}
  const exited = new Promise<void>((resolve) => { settle = resolve })

  let hooksRef: EngineHookRegistry | undefined
  const lateHooks = createInitialLateHooks(options, paths, exited, () => hooksRef!)

  const opened = openSocketAndStore(options, socket => lateHooks.accept(socket))
  if (opened === undefined) return undefined
  const { server, store, savedRuns, initialConfig } = opened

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
  hooksRef = hooks

  const record: ManagerRecord = {
    pid: process.pid,
    at: now(),
    dataDir: normalizeDataDir(options.magic.base),
    socket: paths.socket,
    v: RECORD_VERSION,
  }
  writeRecord(paths, record)

  const state = createManagerState({
    options,
    paths,
    now,
    probeIntervalMs: options.probeIntervalMs ?? PROBE_INTERVAL_MS,
    stopGraceMs: options.stopGraceMs ?? STOP_GRACE_MS,
    stopKillMs: options.stopKillMs ?? STOP_KILL_MS,
    keepAliveMs: options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS,
    executors: new Set<Executor>(),
    lastRuns: recoverSavedRuns(savedRuns, now()),
    server,
    store,
    identity,
    nodeName,
    diagnosticLog,
    record,
    exited,
    settle: () => settle(),
  })

  const core = createCoreServices(state, lateHooks, hooks)
  const sessionEffectiveModel = createSessionEffectiveModelReader({ state, lateHooks })
  const collaboration = createCollaborationService({
    state,
    lateHooks,
    ...core,
    readSessionEffectiveModel: sessionEffectiveModel,
  })
  const clusterServices = createClusterServices({ state, lateHooks })
  const ctx = createManagerContext(state, lateHooks, {
    hooks,
    ...core,
    collaboration,
    sessionEffectiveModel,
    ...clusterServices,
  })

  const initialMcpServers: Readonly<Record<string, McpServerConfig>> =
    options.mcp ?? initialConfig.config.mcp?.servers ?? {}
  ctx.mcpHost = installMcpHost(ctx, {
    servers: initialMcpServers,
    stamp: initialConfig.stamp ?? null,
    injected: options.mcp !== undefined,
  })
  registerEngineRecoveryHooks(hooks, collaboration, core.compactions)

  const publishTerminalRuns = installProjection(ctx)
  ctx.probe = startProbeTimer(ctx, publishTerminalRuns)
  installPlacement(ctx)
  installKeepAlive(ctx)
  installNotices(ctx)
  installLifecycle(ctx)
  ctx.scheduler = installScheduler(ctx)
  installCommands(ctx)

  ctx.runtime = createManagerRuntime(ctx)
  ctx.unsubscribeCluster = subscribeClusterProjection(ctx)
  installNativeActions(ctx)
  const nativeRemote = createNativeRemoteRouter(ctx)
  ctx.native = createNativeServerForManager(ctx, nativeRemote)
  installClusterBridge(ctx)
  ctx.gateway = createClusterGateway(ctx)
  ctx.closeConfigWatch = installConfigWatch(ctx, initialConfig.config.skills?.sources)
  ctx.manager = createManagerFacade(ctx)
  ctx.reconcileTimer = startReconcileTimer(ctx)

  options.registerHooks?.(hooks)
  const readyCtx = await hooks.run('onEngineReady', { input: {} })
  try {
    // 协作与压缩恢复钩子完成后，再进入陈旧运行回收与对外就绪阶段。
  } finally {
    await readyCtx.runFinallies()
  }
  await Promise.all([...state.lastRuns.values()].map(async run => {
    if (run.ended === undefined) return
    const note = run.owned.length > 0 ? await ctx.runStops.reclaimRun(run) : undefined
    ctx.runStops.settleStop(run, note)
  }))
  ctx.available = true
  await startClusterAndWatchNetwork(ctx)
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
