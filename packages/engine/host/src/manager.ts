import { CONFIG_FILE_NAME, NATIVE_PROTOCOL, NETWORK_FILE_NAME, PENDING_INPUT_LIMIT, PREFERENCES_FILE_NAME, SOFTWARE_VERSION, diagnosticsOf } from '@magic/contracts'
import type { ClusterNodeId, McpCatalogRow, NativeSession, NativeWork, SessionManagementResult, StopPhase } from '@magic/contracts'
import { loadConfig, loadNetworkFile, loadPreferences, watchConfig, watchNetwork, watchPreferences } from '@magic/state'
import { createRecordsStore, prepareRecordsDir } from '@magic/data'
import { ARCHIVED_NOTE, reconcile, refresh, runRowOf } from '@magic/host'
import type { McpProbeRow, RunRecord, StoredRun, WorkEnvironment } from '@magic/host'
import type { Socket } from 'bun'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { ensureRunDir, normalizeDataDir, tightenSocket } from './paths.ts'
import { DiagnosticLog } from './diagnostic-log.ts'
import { createClientConnections, type ClientConn } from './connections.ts'
import { createExecutorControl, sendToExecutor as send, type Executor } from './executor-control.ts'
import { createSessionManagement } from './session-management.ts'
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

export type { Manager, ManagerOptions, StartResult } from './manager/context.ts'
export type { ExecutorLauncher, ExecutorSpawn, ExecutorSpawned } from './launch.ts'

/** 重试次数——「尸首清掉再 bind」那一步；给三次是因为它只该有一次成功或彻底失败。 */
const BIND_ATTEMPTS = 3

const PROBE_INTERVAL_MS = 5_000

const STOP_GRACE_MS = 8_000

/** 工具 TERM/KILL 回收各阶段的等待预算。 */
const STOP_KILL_MS = 3_000

export async function startManager(options: ManagerOptions): Promise<StartResult> {
  const { paths } = options
  const now = options.now ?? Date.now

  ensureRunDir(paths.dir)

  for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt += 1) {
    const bound = await bindManager(options, now)
    if (bound !== undefined) return { role: 'manager', manager: bound }

    // bind 没成——**先问「是不是有人在」**，问到就连接它，一句都不清
    if (await someoneListens(paths.socket)) {
      return { role: 'existing', record: readRecord(paths) }
    }

    // 连也连不上 ⇒ 路径上是上一次的尸首。**清掉它**，下一轮重新 bind。
    // 清之前再确认一次（探测与清理合成不了一次原子动作）——探测失败的方向是**保守**的。
    if (!(await someoneListens(paths.socket))) clearStale(paths.socket)
  }

  return { role: 'failed', reason: `连着 ${BIND_ATTEMPTS} 次都没能占住 ${paths.socket}` }
}

/** 统一经由 `@magic/state` 语义校验读取 `<base>/network.json` 中的本机节点标识（只读、不建文件）。 */
function readValidatedNodeId(magic: ManagerOptions['magic']): string | undefined {
  const loaded = loadNetworkFile(magic)
  return loaded.ok ? loaded.nodeId : undefined
}

/** bind 成了就返回一个立好的管理者；没成返回 `undefined`（判归属的那三步在调用方）。 */
async function bindManager(options: ManagerOptions, now: () => number): Promise<Manager | undefined> {
  const { paths } = options
  const probeIntervalMs = options.probeIntervalMs ?? PROBE_INTERVAL_MS
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS
  const stopKillMs = options.stopKillMs ?? STOP_KILL_MS
  // 组级保活宽限（三期）：主+子全部空闲且无连接后，再留这一段才回收执行者。缺省 30 分钟。
  const keepAliveMs = options.keepAliveMs ?? 30 * 60_000
  // T1.2 对账器时限（§附：心跳 5s < 假死 15s < 慢消费者 30s，无冲突）。
  const HEARTBEAT_TIMEOUT_MS = 15_000
  const RECONCILE_INTERVAL_MS = 1_000
  const WAKE_COOLDOWN_MS = 5_000

  // 共享上下文：可变状态与跨模块助手都挂在这一份对象上。
  const ctx = {} as ManagerContext
  ctx.options = options
  ctx.paths = paths
  ctx.now = now
  ctx.probeIntervalMs = probeIntervalMs
  ctx.stopGraceMs = stopGraceMs
  ctx.stopKillMs = stopKillMs
  ctx.keepAliveMs = keepAliveMs

  const connections = createClientConnections(
    () => ctx.native.changed(),
    options.log,
    (executor) => {
      for (const conn of ctx.connections.watching(executor)) {
        ctx.replayQuestions(conn, executor.run.session, executor)
      }
    },
    (executor, why) => {
      ctx.stopPrewarmed?.(executor, why)
    },
  )
  ctx.connections = connections
  const { clients } = connections

  const executors = new Set<Executor>()
  const lastRuns = new Map<string, RunRecord>()
  ctx.executors = executors
  ctx.lastRuns = lastRuns
  ctx.nextGen = 1
  ctx.available = false
  ctx.stopped = false
  ctx.storeClosed = false
  let settle: () => void = () => { }
  ctx.exited = new Promise<void>((resolve) => {
    settle = resolve
  })
  ctx.settle = () => settle()

  // 先独占控制端点，再打开唯一记录连接；并发入口不同时迁移 SQLite。
  let server: ReturnType<typeof Bun.listen>
  try {
    server = Bun.listen({ unix: paths.socket, socket: socketHandlers(socket => ctx.accept(socket as Socket<unknown>)) })
  } catch { return undefined }
  ctx.server = server
  let store: ReturnType<typeof createRecordsStore>
  let savedRuns: readonly StoredRun[]
  let initialConfig: ReturnType<typeof loadConfig>
  try {
    // 先让数据服务引导旧库（备份移走并建新库），再读运行登记与配置。
    // 引导只 engine 启动做一次；执行者与其它连接一律零锁直连（createRecordsStore）。
    prepareRecordsDir(options.magic.base)
    store = createRecordsStore({ dataDir: options.magic.base, workspace: [], busyTimeoutMs: 5_000 })
    savedRuns = readRuns(paths)
    initialConfig = loadConfig({ magic: options.magic })
  } catch (error) {
    server.stop(true)
    clearStale(paths.socket)
    throw new Error(`记录库不可用：${String(error)}`)
  }
  ctx.store = store

  tightenSocket(paths.socket)

  const nodeId = readValidatedNodeId(options.magic)
  const identity: ManagerContext['identity'] = {
    protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(),
    serviceInstance: crypto.randomUUID(), base: options.magic.base,
    ...(nodeId === undefined ? {} : { nodeId }),
  }
  ctx.identity = identity
  ctx.nodeName = options.nodeName ?? (hostname() || 'magic-node')
  const diagnosticLog = new DiagnosticLog('manager', options.magic.base, diagnosticsOf(initialConfig.config).logLevel)
  diagnosticLog.write('info', 'manager.started', identity)
  ctx.diagnosticLog = diagnosticLog
  const record: ManagerRecord = {
    pid: process.pid,
    at: now(),
    dataDir: normalizeDataDir(options.magic.base),
    socket: paths.socket,
    v: RECORD_VERSION,
  }
  ctx.record = record
  writeRecord(paths, record)

  // 旧 Agent 已随 Engine 退出，持久工具责任在开放准入前逐项核对。
  for (const stored of savedRuns) {
    const run = reconcile(stored, now())
    lastRuns.set(run.session ?? run.executionId!, run)

    if (run.ended !== undefined && run.owned.length > 0) {
      run.reclaimPending = true
      refresh(run, now())
      // afterEnd 在初始化完成后统一接续该代核销。
    }
  }

  // 尚无工作环境时只列配置；连接与归属登记在工作装配时完成。
  const mcpCatalog: readonly McpCatalogRow[] = Object.entries(options.mcp ?? {}).map(([server, config]) => ({
    server, transport: 'url' in config ? 'http' : 'stdio', state: { status: 'idle' }, tools: [], rejected: [],
  }))
  const probed: readonly McpProbeRow[] = mcpCatalog.map(row => ({ server: row.server, state: row.state, rejected: 0 }))
  ctx.mcpCatalog = mcpCatalog
  ctx.probed = probed

  const environments = new Map<string, WorkEnvironment>()
  const closingEnvironments = new Set<Promise<void>>()
  ctx.environments = environments
  ctx.closingEnvironments = closingEnvironments

  const stopReports = new Map<number, (phase: import('@magic/contracts').StopPhase, note?: string) => void>()
  ctx.stopReports = stopReports
  ctx.nextStopRequest = -1
  ctx.nextStopGeneration = 1
  ctx.stopGenerations = new WeakMap()
  ctx.collaborationStopVersions = new Map()
  ctx.stopContent = new WeakMap()
  ctx.settledRuns = new WeakSet()
  ctx.shutdownInFlight = undefined
  ctx.admissionClosed = false

  const collaborationInputs = new Map<string, { conn: ClientConn; session: string; target: string; ref?: string }>()
  /**
   * 统一在途 question 请求（D7）：
   * - `secret-auth`（原 sudo 认证）：`requestId → 发起它的执行者`，密码不在这里留痕；
   * - `choice-input`（如开工确认）：`requestId → 关联协作与会话`，切换会话/重连可重放恢复。
   */
  const questionRequests: ManagerContext['questionRequests'] = new Map()
  ctx.collaborationInputs = collaborationInputs
  ctx.questionRequests = questionRequests

  const sessions = createSessionManagement({
    store, now, liveOf: session => ctx.liveOf(session), lastRuns, accepting: () => !ctx.stopped,
    terminalOpen: session => ctx.terminalClients(session).length > 0,
    onArchived(session) {
      for (const executor of executors) {
        if (executor.run.session !== null && sessions.workRoot(executor.run.session) === session) ctx.stopContent.delete(executor.run)
      }
    },
    changed(data) {
      for (const conn of clients.values()) {
        if (ctx.gateway?.isRemoteTargeted(conn.id)) continue
        conn.link.send({
          t: 'ev', gen: null,
          event: { id: 0, at: now(), turn: null, session: data.session, kind: 'session.changed', data },
        })
      }
      ctx.native.changed()
    },
  })
  ctx.sessions = sessions

  const compactions = createCompactController({
    store, now,
    publish: event => {
      for (const conn of clients.values()) if (conn.selectedSession === event.session) conn.link.send({ t: 'ev', gen: null, event })
    },
  })
  ctx.compactions = compactions

  const control = createExecutorControl(executor => {
    executor.run.stopping = true
    send(executor, { t: 'bye', why: '成员启动超时' })
    void ctx.runStops.escalateStop(executor)
  })
  ctx.control = control

  const collaboration = createManagedCollaboration({
    store, magic: options.magic, now, environment: session => ctx.environmentFor(session)?.env ?? {}, accepting: () => !ctx.stopped,
    notify: (session, fact) => {
      for (const conn of clients.values()) if (conn.selectedSession === session) conn.link.send({ t: 'notice', notice: { id: `collab-escape:${crypto.randomUUID()}`, session, kind: 'needs-you', at: now(), unread: true, detail: fact } })
    },
    start: agent => ctx.startMember(agent),
    wake: session => { if (sessions.isArchived(session)) return; const live = ctx.liveOf(session); if (live !== undefined) send(live, { t: 'collaboration.wake' }) },
    cancel: ids => ctx.cancelMembers(ids),
    input: (session, input, shared) => {
      const records = store.serviceFor(session)
      // **受理前移**（边界方案 §四#1/§五）：拒收与受理都是 engine 落账——帧只是加速信号。
      // shared 位落进行载荷（P0 修复）：执行者侧的判定以账本行为准，
      // 对账/ready 补发的 wake 帧不带 shared 也不会把补充错当普通交代。
      const durable = { ...input, ref: input.ref ?? crypto.randomUUID(), ...(shared ? { shared: true as const } : {}) }
      const rejectWith = (reason: string, kind: 'capacity' | 'closing' | 'archived'): never => {
        records.inputs.reject(durable, reason, now(), kind)
        const error = new Error(reason) as Error & { rejectedKind?: 'capacity' | 'closing' | 'archived' }
        error.rejectedKind = kind
        throw error
      }
      if (sessions.isArchived(session)) rejectWith(ARCHIVED_NOTE, 'archived')
      // 容量：每会话 pending 上限（PENDING_INPUT_LIMIT）——到限当场拒，原稿留输入位。
      if (records.inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT) rejectWith('待办已满', 'capacity')
      // 受理即落账（事务性发件箱：受理事实持久存在；同 ref 幂等，执行者侧 enqueue 再
      // accept 不冲突）。落账后送达失败不再是受理失败——成员没起/失联时等它起来消费，
      // 对账器兜底（界面只说「已受理，重启后自动继续」，N25）。
      records.inputs.accept(durable, now())
      const live = ctx.liveOf(session)
      if (live === undefined || live.link.closed) return
      live.run.busy = true
      refresh(live.run, now())
      ctx.clearTurnNotice(session)
      ctx.stopGenerations.set(live.run, ctx.nextStopGeneration++)
      // 帧已退化为信号（正文在账上）；shared 位随信号走（消费侧据此走 publish 语义）。
      send(live, { t: 'collaboration.input', shared })
    },
    configure: async (session, model) => {
      const live = ctx.liveOf(session)
      if (live === undefined) return
      await control.configure(live, model)
    },
    runs: () => [...executors].map(e => runRowOf(e.run)),
    decisions: () => 0,
    changed: () => {
      ctx.releaseEnvironments()
      ctx.native.changed(); for (const conn of clients.values()) void ctx.publishCollaboration(conn)
      for (const executor of executors) { const session = executor.run.session; if (session !== null && !sessions.isArchived(session) && store.serviceFor(session).inputs.list().some(one => one.state === 'pending' && one.purpose === 'next')) send(executor, { t: 'collaboration.wake' }) }
    },
  })
  ctx.collaboration = collaboration
  const recovering = collaboration.recover()

  // —— 模块装配：共享上下文只此一份，模块按职责读写它 ——

  installProjection(ctx)
  installPlacement(ctx)
  installKeepAlive(ctx)
  installNotices(ctx)
  installLifecycle(ctx)
  installCommands(ctx)

  const runtime = {
    read: async () => {
      const current = [...executors].filter(executor => !executor.exited && !executor.run.stopping)
      await Promise.all(current.map(executor => control.settings(executor, undefined, true)))
      return {
        canChangeData: !(await ctx.localNativeWorks()).some(work => work.affected) && executors.size === 0,
        mcp: current.flatMap(executor => executor.run.session === null ? [] : [{
          session: executor.run.session, gen: ctx.workStopGeneration(executor.run.session), servers: control.servers(executor) ?? [],
        }]),
      }
    },
    reconnect: async (session: string, gen: number, name: string) => {
      const executor = ctx.liveOf(session)
      if (executor === undefined || ctx.workStopGeneration(session) !== gen || executor.run.stopping) throw new Error('该会话已结束或已重启，未重连')
      return control.settings(executor, name)
    },
  }
  ctx.runtime = runtime
  ctx.configuration = { stamp: null, preferencesStamp: null }

  /** 证据目录（§3.1）：路径列表，native 投影与 welcome 帧共用同一来源。 */
  const evidencePathsOf = (): readonly string[] => [join(options.magic.base, 'logs')]
  ctx.evidencePaths = evidencePathsOf

  const cluster = createClusterService({
    magic: options.magic,
    name: ctx.nodeName,
    softwareVersion: SOFTWARE_VERSION,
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
  ctx.cluster = cluster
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
  ctx.router = router
  const remoteWorks = createRemoteWorksAggregator({
    cluster,
    router,
    onChanged: () => ctx.native.changed('local-only'),
  })
  ctx.remoteWorks = remoteWorks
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

  const stampPeerOrigin = <T extends { readonly origin?: import('@magic/contracts').WorkOrigin }>(
    item: T,
    nodeId: ClusterNodeId,
  ): T => {
    const peer = cluster.getPeer(nodeId)
    const nodeName = peer?.label ?? peer?.name ?? peer?.summary?.name ?? nodeId.slice(0, 8)
    return {
      ...item,
      origin: {
        nodeId,
        nodeName,
        dataLocation: item.origin?.dataLocation ?? peer?.summary?.dataLocation ?? '~/.magic',
        serviceInstance: item.origin?.serviceInstance ?? remoteWorks.getPeerServiceInstance(nodeId) ?? `remote-${nodeId.slice(0, 12)}`,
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
    const pendingQ = [...questionRequests.values()].find(q => {
      const s = q.kind === 'secret-auth' ? q.executor.run.session : q.session
      return s != null && sessions.workRoot(s) === root
    })
    const action = pendingQ === undefined ? undefined : pendingQ.kind === 'secret-auth' ? '等待 sudo 认证' : '等待确认开工'
    const baseWork = {
      session: root, title: summary.title ?? '未命名工作', workspace: summary.workspace ?? [],
      archived: summary.archived, canArchive: pendingQ === undefined ? summary.canArchive : false,
      terminalOpen: summary.terminalOpen,
      state: pendingQ === undefined ? summary.state : 'waiting' as const,
      since: run?.since ?? summary.at, gen: ctx.workStopGeneration(root),
      affected: pendingQ !== undefined || (!summary.archived && !summary.canArchive),
      origin: localWorkOriginOf({
        identity: { ...identity, nodeId: identity.nodeId ?? cluster.getSelfNodeId() },
        nodeName: ctx.nodeName,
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
    const pending = questionRequests.get(answer.requestId)
    if (pending === undefined) return { ok: false, error: '该请求已结束或不存在' }
    if (pending.kind === 'secret-auth') {
      if (answer.kind !== 'secret-auth') return { ok: false, error: '请求与回答类型不匹配' }
      questionRequests.delete(answer.requestId)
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
    if (answer.action === 'feedback' && answer.text.trim() === '') {
      return { ok: false, error: '请填写调整建议内容' }
    }
    questionRequests.delete(answer.requestId)
    const root = sessions.workRoot(pending.session)
    if (store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
      store.attention.clear(root)
    }
    for (const watcher of connections.clients.values()) {
      if (watcher.selectedSession === pending.session) watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
    }
    if (answer.action === 'approve') {
      collaboration.authorizeGraph(pending.collaborationId)
    } else {
      await collaboration.command(pending.session, { type: 'collaboration.input', input: { text: answer.text.trim() } })
    }
    ctx.native.changed()
    ctx.pushRuns(true)
    return { ok: true, note: answer.action === 'approve' ? '已确认开工' : '已提交调整建议' }
  }

  ctx.toggleNativeGoal = async ({ session, action, text }) => {
    if (!store.hasSession(session)) return { ok: false, error: '会话不存在' }
    const root = sessions.workRoot(session)
    if (sessions.isArchived(root)) return { ok: false, error: '会话已归档，请先恢复' }
    const ts = now()
    let note: string
    let kickoff: { readonly text: string; readonly notice?: true } | undefined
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
        kickoff = { text: '（/goal 恢复执行：请继续推进当前目标）', notice: true }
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
        const inputCmd: Extract<import('@magic/contracts').Command, { readonly type: 'input.submit' }> & { readonly ref: string } = {
          type: 'input.submit',
          text: kickoff.text,
          ref,
          ...(kickoff.notice === undefined ? {} : { notice: kickoff.notice }),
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

  ctx.resolveNativeCollaboration = async ({ session, delegation, action }) => {
    const root = sessions.workRoot(session)
    await collaboration.command(root, {
      type: action === 'receive' ? 'collaboration.receive' : 'collaboration.abandon',
      requestId: crypto.randomUUID(),
      delegation,
    })
    ctx.native.changed()
    ctx.pushRuns(true)
    return { ok: true, note: action === 'receive' ? '已认收交付' : '已放弃认收' }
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
    ctx.stopRun({ id }, session, 'run')
  }

  const nativeRemote: NativeRemoteRouter = {
    async memory(nodeId, msg) {
      if (msg.t === 'native.memory.source') {
        const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
          nodeId,
          'native.memory.source',
          msg as unknown as Record<string, unknown>,
        )
        return res.ok ? res.result : { error: res.error }
      }
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
        nodeId,
        'native.memory',
        msg as unknown as Record<string, unknown>,
      )
      return res.ok ? res.result : { error: res.error }
    },
    async sessions(nodeId, query) {
      const res = await router.callRpc<{ readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }>(
        nodeId,
        'native.sessions',
        query as Record<string, unknown>,
      )
      if (!res.ok) return { error: res.error }
      return {
        ...res.result,
        ...(res.result.sessions === undefined
          ? {}
          : { sessions: res.result.sessions.map((session) => stampPeerOrigin(session, nodeId)) }),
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
    async history(nodeId, msg) {
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['history']>>>(
        nodeId,
        'native.history',
        {
          session: msg.session,
          ...(msg.after === undefined ? {} : { after: msg.after }),
          ...(msg.source === undefined ? {} : { source: msg.source }),
        },
      )
      return res.ok ? res.result : { done: true, error: res.error }
    },
    async manage(nodeId, items) {
      const res = await router.callRpc<{ readonly results: readonly SessionManagementResult[] }>(
        nodeId,
        'native.session.manage',
        { items },
      )
      if (!res.ok) return items.map((item) => ({ ...item, ok: false, error: res.error }))
      return res.result.results
    },
    async inspect(nodeId, session) {
      const res = await router.callRpc<{ readonly work?: NativeWork; readonly error?: string }>(
        nodeId,
        'native.inspect',
        { session },
      )
      if (!res.ok) return { error: res.error }
      if (res.result.work === undefined) return res.result
      const stamped = stampPeerOrigin(res.result.work, nodeId)
      const peer = cluster.getPeer(nodeId)
      const nodeName = peer?.label ?? peer?.name ?? peer?.summary?.name ?? nodeId.slice(0, 8)
      return {
        work: stamped.pendingQuestion === undefined
          ? stamped
          : { ...stamped, pendingQuestion: { ...stamped.pendingQuestion, nodeId, nodeName } },
      }
    },
    async stop(nodeId, session, gen, targetServiceInstance) {
      const remoteWork = remoteWorks.getRemoteWorks().find(
        (work) => work.origin?.nodeId === nodeId && work.session === session,
      )
      const peerInstance = remoteWorks.getPeerServiceInstance(nodeId)
      const workInstance = remoteWork?.origin?.serviceInstance
      if (
        (targetServiceInstance !== undefined && peerInstance !== undefined && targetServiceInstance !== peerInstance)
        || (workInstance !== undefined && peerInstance !== undefined && workInstance !== peerInstance)
      ) {
        return { phase: 'unconfirmed', note: '远端工作所属 Engine 实例已变更，请刷新当前状态' }
      }
      const expectedServiceInstance = targetServiceInstance ?? workInstance ?? peerInstance
      const res = await router.callRpc<{ readonly phase: StopPhase; readonly note?: string }>(
        nodeId,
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
    async read(nodeId, ids) {
      await router.callRpc(nodeId, 'native.read', { ids })
    },
    async delivered(nodeId, receiver, ids) {
      await router.callRpc(nodeId, 'native.delivered', { receiver, ids })
    },
    async answerQuestion(nodeId, answer) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        nodeId,
        'native.question.answer',
        { answer },
      )
      return res.ok ? res.result : { ok: false, error: '处理远端挂起问题失败' }
    },
    async toggleGoal(nodeId, input) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        nodeId,
        'native.goal.toggle',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { ok: false, error: res.error }
    },
    async resolveCollaboration(nodeId, input) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        nodeId,
        'native.collaboration.resolve',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { ok: false, error: res.error }
    },
    async runtimeReconnect(nodeId, input) {
      const res = await router.callRpc<Awaited<ReturnType<NonNullable<NativeRemoteRouter['runtimeReconnect']>>>>(
        nodeId,
        'native.runtime.reconnect',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { error: res.error }
    },
  }

  const native = createNativeServer({
    configuration: () => ctx.configuration,
    evidencePaths: evidencePathsOf,
    cluster: () => cluster.getProjection(),
    applyClusterAction: action => cluster.applyAction(action),
    identity, store, accepting: () => !ctx.stopped, runtime,
    async engineStop(request, idleOnly) {
      // 核责任与关闭准入之间没有 await，新提交不能穿过实例切换。
      if (idleOnly) {
        const sessions = await store.listSessions()
        const groups = captureCollaborationNative(store.collaboration, sessions.map(session => session.id))
        // **空白预热件不算工作责任**（三期）：无会话、无在途的预热执行者随本次停止回收
        const working = [...executors].some(one => one.run.session !== null || one.run.busy || one.run.turnActive)
        if (working || [...lastRuns.values()].some(run => run.owned.length > 0 || run.ended === undefined) || mergeCollaborationNative([], groups).some(work => work.affected)) throw new Error('仍有未结束的工作任务或资源，不能切换数据目录')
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
    resolveCollaboration: ctx.resolveNativeCollaboration,
    stop: ctx.stopWorkForNative,
    ...(options.log === undefined ? {} : { log: options.log }),
  })
  ctx.native = native
  installClusterBridge(ctx)
  ctx.gateway = createClusterGateway(ctx)

  ctx.closeConfigWatch = watchConfig(`${options.magic.base}/${CONFIG_FILE_NAME}`, () => loadConfig({ magic: options.magic }), async loaded => {
    const diagnostics = diagnosticsOf(loaded.config)
    diagnosticLog.setLevel(diagnostics.logLevel)
    const current = [...executors].filter(executor => !executor.exited && !executor.run.stopping)
    await Promise.all(current.map(async executor => {
      await control.settings(executor, undefined, false, diagnostics)
      await control.settings(executor)
    }))
    ctx.configuration = {
      stamp: loaded.stamp ?? null,
      ...(ctx.configuration.preferencesStamp === undefined ? {} : { preferencesStamp: ctx.configuration.preferencesStamp }),
    }
    ctx.native.changed()
  }, error => {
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

  ctx.closeNetworkWatch = async () => {}

  ctx.manager = {
    identity,
    ready: async () => { },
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

  // 核对工具归属与可释放环境，刷新投影；静默不代表执行结束。
  const probe = setInterval(() => {
    for (const executor of executors) executor.ledger.list()
    ctx.keepAliveSweep()
    ctx.releaseEnvironments()
    ctx.pushRuns()
  }, probeIntervalMs)
  probe.unref?.()
  ctx.probe = probe

  // **对账器**（T1.2 · 边界方案 §四#8/§五 N3/G5）：周期 1s，按执行者有界扫——
  // ① 该会话有 pending 待办而执行者空闲 → 补发消费信号（5s 冷却去抖；信号丢失的兜底）；
  // ② 有 executing 输入而心跳缺失超 15s（3 心跳）→ failed(执行中断/无进展)，failedFrom='executing'。
  // 判据是「心跳缺失 3 周期」不是「无事件」——长思考有心跳，不触发；lastSeenAt 缺省
  // （还没收到过任何心跳）不判死（保守，等第一个心跳）。
  const reconcileTimer = setInterval(() => {
    for (const executor of executors) {
      if (executor.run.ended !== undefined || !executor.run.ready) continue
      const session = executor.run.session
      if (session === null || sessions.isArchived(session)) continue
      const records = store.serviceFor(session)
      const executing = records.inputs.list().filter(one => one.state === 'executing')
      const lastSeen = executor.lastSeenAt
      if (executing.length > 0 && lastSeen !== undefined && now() - lastSeen > HEARTBEAT_TIMEOUT_MS) {
        // **用户输入被收尾是大事，不能静默**（T1.5）：至少一条 manager 诊断事件。
        diagnosticLog.write('warn', 'reconcile.input-failed', { ...identity, session,
          reason: '执行中断/无进展', count: executing.length })
        for (const row of executing) records.inputs.fail(row.ref, '执行中断/无进展')
        ctx.saveRuns()
        ctx.pushRuns()
        continue
      }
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

  await recovering
  await compactions.recover()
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

/** 那条路径上有人 listen 吗——**用「连得上」判**（比 `stat` 准：尸首也 `stat` 得到）。 */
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
