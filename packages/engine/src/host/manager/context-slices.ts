/**
 * ManagerContext 领域切片与模块能力契约。
 *
 * 将原本 128 个扁平可变字段按实际归属域与安装责任划分为 14 个互不重叠的内聚切片：
 * - 9 个核心状态/依赖切片（runtimeDeps / connections / executors / mcp / collaboration / cluster / nativeConfig / stopping / timers）
 * - 5 个子模块安装能力切片（projection / notices / placement / commands / lifecycle）
 *
 * 各子模块应仅通过 `Readonly<Pick<...>>` 声明自己实际读取的窄字段，
 * 并仅对自身负责安装或改写的字段保留写权限；底层共享的 `ManagerContext` 实例保持同一实时引用。
 */
import type {
  AgentModelConfig,
  AttentionItem,
  BackgroundView,
  ChoiceInputAnswer,
  ClientToManager,
  CollabMember,
  CollaborationCommand,
  CollaborationView,
  Command,
  ExecutorToManager,
  KernelEvent,
  McpCatalogRow,
  McpProbeRow,
  ModelSwitchRequest,
  NativeSession,
  NativeWork,
  NoticeKind,
  QuestionAnswer,
  QuestionRequest,
  RunRow,
  ServiceIdentity,
  StopPhase,
  StopScope,
  Wire,
  WorkContextSnapshot,
} from '@magic/protocol'
import type { WorkspaceIsolation } from '@magic/agent-core'
import type { Socket } from 'bun'
import type { RunPaths } from '../../state/paths.ts'
import type { WorkEnvironment } from '../../state/work-environment.ts'
import type { BtwController } from '../btw.ts'
import type { ClusterGateway } from '../cluster-gateway.ts'
import type { ClusterRouter } from '../cluster-router.ts'
import type { ClientConn } from '../connections.ts'
import type { DiagnosticLog } from '../diagnostic-log.ts'
import type { Executor } from '../executor-control.ts'
import type { RunRecord } from '../facts.ts'
import type { MobilePush } from '../mobile-push.ts'
import type { RemoteWorksAggregator } from '../remote-works.ts'
import type { ManagerRecord } from '../run-store.ts'
import type { Link } from '../wire.ts'
import type { CollaborationNativeGroup } from '../work-coordination-native.ts'
import type { Manager, ManagerMcpHost, ManagerOptions, NativeSessionsQuery, SpawnInput } from './context-types.ts'
import type { EngineHookRegistry } from './hooks.ts'
import type { ManagerScheduler } from './scheduler-types.ts'

export type Connections = ReturnType<typeof import('../connections.ts').createClientConnections>
export type Sessions = ReturnType<typeof import('../session-management.ts').createSessionManagement>
export type Compactions = ReturnType<typeof import('../compact.ts').createCompactController>
export type Btw = BtwController
export type Control = ReturnType<typeof import('../executor-control.ts').createExecutorControl>
export type Collaboration = ReturnType<typeof import('../work-coordination.ts').createManagedCollaboration>
export type Native = ReturnType<typeof import('../native-server.ts').createNativeServer>
export type RunStops = ReturnType<typeof import('../stopping.ts').createRunStops>
export type Store = ReturnType<typeof import('../../data/index.ts').createRecordsStore>
export type Cluster = ReturnType<typeof import('../cluster.ts').createClusterService>

export type ManagerRuntime = {
  read(): Promise<{
    canChangeData: boolean
    mcp: readonly McpCatalogRow[]
  }>
}

export type CollaborationInputBinding = {
  conn: ClientConn
  session: string
  target: string
  ref?: string
}

export type PendingQuestionRequest =
  | {
      readonly kind: 'secret-auth'
      readonly executor: Executor
      readonly question: Extract<QuestionRequest, { kind: 'secret-auth' }>
    }
  | {
      readonly kind: 'choice-input'
      readonly executor: Executor
      readonly question: Extract<QuestionRequest, { kind: 'choice-input' }>
      readonly resolve: (answer: ChoiceInputAnswer | undefined) => void
    }

export type StopContentRecord = {
  entry?: number
  event?: number
  error?: string
  stop?: KernelEvent
}

export type ManagerConfigurationState = {
  stamp: string | null
  error?: string
}

// ══ 核心状态与依赖切片（9 域）═══════════════════════════════════════════

/** 构造参数、路径、时序常数、身份标识、日志、记录库、钩子注册表与对外立面。 */
export type ManagerRuntimeDepsSlice = {
  options: ManagerOptions
  paths: RunPaths
  now: () => number
  probeIntervalMs: number
  stopGraceMs: number
  stopKillMs: number
  keepAliveMs: number
  hooks: EngineHookRegistry
  server: ReturnType<typeof Bun.listen>
  store: Store
  identity: { -readonly [K in keyof ServiceIdentity]: ServiceIdentity[K] }
  nodeName: string
  diagnosticLog: DiagnosticLog
  record: ManagerRecord
  evidencePaths: () => readonly string[]
  manager: Manager
}

/** 客户端连接、会话生命周期管理、压缩、旁路快问与工作环境池。 */
export type ManagerConnectionsSlice = {
  connections: Connections
  sessions: Sessions
  compactions: Compactions
  btw?: Btw
  environments: Map<string, WorkEnvironment>
  closingEnvironments: Set<Promise<void>>
}

/** 执行者集合、运行记录、执行通道控制、worktree 与启停退出标志。 */
export type ManagerExecutorsSlice = {
  executors: Set<Executor>
  lastRuns: Map<string, RunRecord>
  control: Control
  worktree: WorkspaceIsolation
  nextGen: number
  available: boolean
  stopped: boolean
  storeClosed: boolean
  settle: () => void
  exited: Promise<void>
}

/** Engine 主进程唯一的 MCP 托管服务与快照目录。 */
export type ManagerMcpSlice = {
  mcpCatalog: readonly McpCatalogRow[]
  probed: readonly McpProbeRow[]
  mcpHost: ManagerMcpHost
}

/** 多 Agent 协作、提问挂起表、实时会话模型解析与定时任务调度器。 */
export type ManagerCollaborationSlice = {
  collaboration: Collaboration
  collaborationInputs: Map<string, CollaborationInputBinding>
  questionRequests: Map<string, PendingQuestionRequest>
  /** 读取会话当前实际生效的模型（活执行者优先，其次会话摘要与成员记录）。 */
  sessionEffectiveModel?: (session: string) => AgentModelConfig | undefined
  /** 定时任务调度器与收件箱协调件（`scheduler.ts` 装配）。 */
  scheduler?: ManagerScheduler
}

/** 集群网络、RPC 路由、远端工作聚合、跨节点网关与移动推送。 */
export type ManagerClusterSlice = {
  cluster: Cluster
  router: ClusterRouter
  remoteWorks: RemoteWorksAggregator
  gateway: ClusterGateway | undefined
  unsubscribeCluster: () => void
  closeNetworkWatch: () => Promise<void>
  mobilePush?: MobilePush
}

/** 原生服务端、运行时状态读口、配置监听与原生控制操作。 */
export type ManagerNativeConfigSlice = {
  runtime: ManagerRuntime
  configuration: ManagerConfigurationState
  native: Native
  closeConfigWatch: () => Promise<void>
  answerNativeQuestion(answer: QuestionAnswer): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  toggleNativeGoal(input: {
    readonly session: string
    readonly action: 'set' | 'pause' | 'resume' | 'stop'
    readonly text?: string
  }): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  stopWorkForNative(session: string, gen: number, report: (phase: StopPhase, note?: string) => void): void
}

/** 停止编排、停止代次登记、回执映射、停机在途栅栏与准入关闭标记。 */
export type ManagerStoppingSlice = {
  runStops: RunStops
  stopReports: Map<number, (phase: StopPhase, note?: string) => void>
  nextStopRequest: number
  nextStopGeneration: number
  stopGenerations: WeakMap<RunRecord, number>
  collaborationStopVersions: Map<string, { signature: string; gen: number }>
  stopContent: WeakMap<RunRecord, StopContentRecord>
  settledRuns: WeakSet<RunRecord>
  shutdownInFlight: Promise<void> | undefined
  admissionClosed: boolean
}

/** 后台周期巡检、对账定时、推送/落盘防抖句柄与保活巡检函数。 */
export type ManagerTimersSlice = {
  probe: ReturnType<typeof setInterval>
  reconcileTimer?: ReturnType<typeof setInterval>
  pushTimer: ReturnType<typeof setTimeout> | undefined
  saveTimer: ReturnType<typeof setTimeout> | undefined
  /** 保活巡检（`keep-alive.ts` 安装）——probe 周期调用。 */
  keepAliveSweep: () => void
}

// ══ 子模块安装能力切片（5 组，与各自安装器一一对应）══════════════════════

/** `projection.ts` 安装的运行事实与原生工作投影能力。 */
export type ManagerProjectionCapabilities = {
  rows(): readonly RunRow[]
  /** 线上视图：有界、字段裁短；内部判定仍使用完整的 `rows()`。 */
  runsView(): readonly RunRow[]
  currentRevision(): number
  pushRuns(immediate?: boolean): void
  saveRuns(immediate?: boolean): void
  terminalClients(session: string): ClientConn[]
  localNativeWorks(): Promise<readonly NativeWork[]>
  nativeWorks(): Promise<readonly NativeWork[]>
  nativeSessions(query: NativeSessionsQuery): Promise<readonly NativeSession[]>
  inspectWork(session: string): Promise<NativeWork | undefined>
}

/** `notices.ts` 安装的提醒、后台命令视图与协作视图发布能力。 */
export type ManagerNoticesCapabilities = {
  backgroundView(session: string): BackgroundView
  publishBackground(conn: ClientConn, result?: BackgroundView['result']): void
  backgroundCommand(conn: ClientConn, command: Extract<Command, { type: `background.${string}` }>): void
  collaborationEvent(conn: ClientConn, view: CollaborationView): boolean
  viewingSelfGuard(conn: ClientConn, member: string | undefined): string | undefined
  publishCollaboration(conn: ClientConn): Promise<void>
  reconcileNotice(session: string): AttentionItem | undefined
  clearTurnNotice(session: string, options?: { readonly explicit?: boolean }): void
  notify(
    session: string,
    kind: NoticeKind,
    fact: string | number,
    detail?: string,
    source?: { session: string; event?: number; entry?: number },
    at?: number,
  ): void
  notifyStop(run: RunRecord, event: KernelEvent): Promise<void>
}

/** `placement.ts` 安装的执行者放置、环境归属与命令送达能力。 */
export type ManagerPlacementCapabilities = {
  releaseEnvironments(): void
  environmentFor(session: string): WorkEnvironment | undefined
  liveOf(session: string): Executor | undefined
  spawnFresh(conn: ClientConn, model?: ModelSwitchRequest): Executor | undefined
  spawn(input: SpawnInput): Executor | undefined
  retarget(conn: ClientConn, session: string): void
  bindEnvironment(executor: Executor, session: string | null): void
  deliver(executor: Executor, command: Command): void
}

/** `commands*.ts` 安装的连接准入、路由、预热切换、停止与提问答复能力。 */
export type ManagerCommandsCapabilities = {
  accept(socket: Socket<unknown>): void
  acceptLink(link: Link<Wire>, opts?: { readonly remotePeer?: { readonly nodeId: string; readonly name: string } }): void
  detachForSwitch(conn: ClientConn): void
  switchLocalTarget(
    conn: ClientConn,
    input: {
      readonly workspace?: string
      readonly session?: string
      readonly environment?: Readonly<Record<string, string>>
      readonly onBeforeAttach?: (context: WorkContextSnapshot) => void
      readonly onAfterAttach?: (context: WorkContextSnapshot) => void
    },
  ): Promise<{ readonly ok: true; readonly context: WorkContextSnapshot } | { readonly ok: false; readonly error: string }>
  workerEnvironment?: () => Readonly<Record<string, string>>
  stopPrewarmed?: (executor: Executor, why: string) => void
  catalog(conn: ClientConn, archived?: boolean): Promise<void>
  pushGitState(conn: ClientConn, session?: string | null): Promise<void>
  readHistory(conn: ClientConn, session: string): Promise<void>
  onCommand(conn: ClientConn, gen: number | null, command: Command): Promise<void>
  acceptCommand(conn: ClientConn, gen: number | null, command: Command): Promise<void>
  collaborationCommand(conn: ClientConn, command: CollaborationCommand): Promise<void>
  stopRun(conn: Pick<ClientConn, 'id'>, session: string, scope: StopScope): void
  confirmStop(conn: Pick<ClientConn, 'id' | 'link'>, session: string): void
  dropConnection(id: number): void
  answerQuestion(conn: ClientConn, message: Extract<ClientToManager, { t: 'question.answer' }>): void
  cancelQuestion(requestId: string, executor?: Executor): void
  clearSessionQuestion(session: string): void
  replayQuestions(conn: ClientConn, session: string | null, executor?: Executor): void
}

/** `lifecycle*.ts` 安装的执行者交接、事件流转、协作启停与停机能力。 */
export type ManagerLifecycleCapabilities = {
  startMember(member: CollabMember, environment?: Readonly<Record<string, string>>): Promise<Executor>
  cancelMembers(sessions: readonly string[]): Promise<void>
  onExecutorMessage(executor: Executor, message: ExecutorToManager): void
  markStopping(executor: Executor, why: string): void
  onEvent(executor: Executor, event: KernelEvent): void
  retire(executor: Executor, reason: string): void
  afterEnd(run: RunRecord): void
  reportStop(connId: number, session: string, scope: StopScope, phase: StopPhase, note?: string): void
  workStopGeneration(session: string, group?: CollaborationNativeGroup): number | null
  stop(why: string): void
  beginStop(why: string): Promise<void>
  shutdown(why: string): Promise<void>
}
