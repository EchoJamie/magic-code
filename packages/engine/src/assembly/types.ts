/** 装配对外契约类型：配置入参、MCP 服务器视图与装配产物门面。 */
import type {
  AgentModelConfig,
  CollaborationReply,
  CollaborationRequest,
  CompactState,
  ControlTransport,
  EventDataOf,
  MagicHome,
  McpConnectionState,
  McpToolRejection,
  ModelSwitchRequest,
  RulesLoad,
  ScheduleExecutorReply,
  ScheduleExecutorRequest,
  SessionId,
  SkillCatalog,
  Timestamp,
  UserInput,
  WorktreeOperation,
  WorktreeOperationReply,
} from '@magic/protocol'
import type {
  AgentHookRegistry,
  BtwAskRequest,
  ContextPolicy,
  EventStamper,
  FetchLike,
  HookDiagnostic,
  McpServers,
  ModelGateway,
  ModelInfoService,
  ModelRegistry,
  ModelSwitchResult,
  ProcessLedger,
  SudoValidator,
  WebSource,
} from '@magic/agent-core'
import type { CodingOrInjection } from '../coding-defaults.ts'
import type { RecordsStore } from '../data/index.ts'
import type { LoadedConfig } from '../state/index.ts'
import type { WorkEnvironment } from '../state/work-environment.ts'
import type { EnvironmentVars } from './agent-assembly/session.ts'

export type WorktreeArbitrator = (session: SessionId, request: WorktreeOperation) => Promise<WorktreeOperationReply>

export type AssembleOptions = {
  readonly coding?: CodingOrInjection | undefined
  readonly ledger?: ProcessLedger
  readonly environment?: Readonly<Record<string, string>>
  readonly network?: WorkEnvironment
  readonly signal?: AbortSignal

  readonly records?: RecordsStore

  readonly collaboration?: ((session: SessionId, request: CollaborationRequest) => Promise<CollaborationReply>) | undefined
  readonly collaborationChanged?: (() => void) | undefined
  readonly executionId?: string | undefined
  readonly cwd: string
  readonly explicitWorkspace?: string | undefined
  readonly config?: LoadedConfig | undefined

  readonly modelGateway?: ((stamper: EventStamper) => ModelGateway) | undefined
  readonly modelFetch?: FetchLike | undefined
  readonly webSource?: WebSource | undefined
  readonly session?: SessionId | undefined
  readonly now?: (() => Timestamp) | undefined

  readonly context?: Partial<ContextPolicy> | undefined
  readonly prompt?: EnvironmentVars | undefined
  readonly magic: MagicHome

  readonly mcp?: McpServers | undefined
  readonly mcpTimeouts?:
    | {
        readonly connectTimeoutMs?: number
        readonly callTimeoutMs?: number
        readonly idleTimeoutMs?: number
        readonly catalogTtlMs?: number
        readonly backoffBaseMs?: number
        readonly backoffMaxMs?: number
      }
    | undefined

  readonly sudoAuth?: SudoValidator | undefined
  readonly aiTitle?: true | undefined

  readonly worktreeArbitrator?: WorktreeArbitrator | undefined
  readonly scheduleMutate?: ((request: ScheduleExecutorRequest) => Promise<ScheduleExecutorReply>) | undefined
  readonly activeWorktreeRoot?: string | undefined
  /** 冷会话只读旁路唤醒模式：严格禁止任何 SQLite 持久事件/序列号/模型配置落盘。 */
  readonly readonlyWake?: true | undefined
  readonly onHookDiagnostic?: ((diagnostic: HookDiagnostic) => void) | undefined
  readonly registerSessionHooks?:
    | ((hooks: AgentHookRegistry, context: { readonly session: SessionId }) => void)
    | undefined
}

export type McpServerView = {
  readonly server: string
  readonly transport: 'stdio' | 'http'
  readonly state: McpConnectionState
  readonly tools: readonly string[]
  readonly rejected: readonly McpToolRejection[]
}

export type Assembly = {
  compact(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal, started: () => void): Promise<CompactState>
  tidyMemory(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal): Promise<EventDataOf['memory.tidy.state']>
  setGoal(session: string, request: { action: 'set'; text: string } | { action: 'pause' | 'resume' | 'stop' }): void
  askBtw(session: string, request: BtwAskRequest): Promise<void>
  cancelBtw(session: string, forkId: string, requestId?: string): void
  closeBtw(session: string, forkId: string): void
  refreshSettings(): Promise<void>
  hasPendingInput(): boolean
  hasPendingLedgerInput(): boolean
  wakeCollaboration(): void
  supplementCollaboration(input: UserInput, shared: boolean): Promise<void>
  consumeLedgerInputs(shared?: boolean): Promise<void>
  readonly applyModel: (selection: AgentModelConfig) => ModelSwitchResult
  readonly switchModel: (request: ModelSwitchRequest) => ModelSwitchResult
  readonly modelInfo: ModelInfoService
  readonly shell: ControlTransport
  readonly session: SessionId | undefined
  readonly config: LoadedConfig
  readonly magic: MagicHome
  readonly models: ModelRegistry | undefined
  readonly records: RecordsStore
  readonly paths: { readonly database: string; readonly blobs: string }
  notices(): Promise<readonly string[]>
  readonly mcpServers: () => readonly McpServerView[]
  /** 外部注入代理收到更新时，同步最新 `mcp.catalog` 投影。 */
  readonly emitMcpCatalogIfChanged?: () => void
  ready(): Promise<void>
  shutdown(): Promise<void>
  readonly contextWindow: number | null
  readonly readRules: (targets?: readonly string[]) => Promise<RulesLoad>
  readonly readSkills: () => Promise<SkillCatalog>
  readonly workspaceRoots: readonly string[]
  boot(): Promise<void>
  close(): void
  readonly ledger: ProcessLedger
}
