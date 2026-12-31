/**
 * Engine Manager 公开契约与基础常量。
 * 纯类型与常量叶模块，不依赖 `manager/*` 其他子上下文，确保上下文类型层严格单向无环。
 */
import type {
  ExecutorToManager,
  MagicHome,
  McpCatalogRow,
  McpServerConfig,
  ModelSwitchRequest,
  NativeWork,
  RunRow,
  ServiceIdentity,
} from '@magic/protocol'
import type { CodingOrInjection } from '../../coding-defaults.ts'
import type { RunPaths } from '../../state/paths.ts'
import type { Executor } from '../executor-control.ts'
import type { ExecutorLauncher } from '../launch.ts'
import type { ManagerRecord } from '../run-store.ts'
import type { EngineHookRegistry } from './hooks.ts'

export type ManagerMcpHost = {
  catalog(): readonly McpCatalogRow[]
  revision(): number
  ready(): Promise<void>
  refreshIfStale(): void
  sync(nextServers: Readonly<Record<string, McpServerConfig>>, nextStamp?: string | null): Promise<void>
  syncFromDiskIfChanged(): Promise<void>
  handleExecutorCall(executor: Executor, msg: Extract<ExecutorToManager, { t: 'mcp.call' }>): void
  handleExecutorCancel(executor: Executor, requestId: string): void
  handleExecutorRefresh(executor: Executor): void
  cancelExecutorCalls(executor: Executor): void
  pushSnapshotTo(executor: Executor): void
  shutdown(): Promise<void>
}

/** 运行行推送给终端客户端的合并窗（毫秒）。 */
export const RUNS_PUSH_MS = 100

/** 运行登记落盘的合并窗（毫秒）。 */
export const RUNS_SAVE_MS = 300

export type ManagerOptions = {
  readonly beforeExit?: () => Promise<void>
  readonly engineState?: (state: 'stopping' | 'stopped' | 'failed', request: string, error?: string) => Promise<void>
  readonly lifecycle?: {
    /** 同步持久关闭协作准入；先于任何执行收尾。 */
    readonly closeAdmission: () => void
    readonly shutdown: () => Promise<void>
    readonly affected: () => Promise<readonly NativeWork[]>
  }
  readonly onShutdownError?: (reason: string) => void

  /** 本次运行的三条路径（由 `runPathsOf` 计算）。 */
  readonly paths: RunPaths
  /** 执行者启动方式——由装配点显式声明，不存在生产缺省。 */
  readonly launch: ExecutorLauncher

  readonly magic: MagicHome

  readonly mcp?: Readonly<Record<string, McpServerConfig>> | undefined
  /** Engine 托管 MCP 的连接上限（毫秒）——缺省取适配器实现级常量；用例可调小。 */
  readonly mcpConnectTimeoutMs?: number | undefined
  /** 测试注入 HTTP MCP fetch。 */
  readonly mcpFetch?: import('@magic/agent-core').FetchLike | undefined
  /** MCP 按需连接生命周期参数（测试可覆盖缩短窗口）。 */
  readonly mcpLifecycle?:
    | {
        readonly idleTimeoutMs?: number
        readonly catalogTtlMs?: number
        readonly backoffBaseMs?: number
        readonly backoffMaxMs?: number
      }
    | undefined
  /** 时钟——缺省 `Date.now`。 */
  readonly now?: (() => number) | undefined
  /** 生命探测间隔（毫秒）——缺省 5 秒。 */
  readonly probeIntervalMs?: number | undefined

  readonly stopGraceMs?: number | undefined
  /** 停止时 TERM 之后再等多久才 KILL（毫秒）——缺省 3 秒。 */
  readonly stopKillMs?: number | undefined
  /** 组级保活宽限：主+子全部空闲且无连接后，再留这一段才回收执行者。缺省 30 分钟。 */
  readonly keepAliveMs?: number | undefined
  /** 诊断输出——缺省不打印（此通道不写业务日志）。 */
  readonly log?: ((line: string) => void) | undefined
  /** 运行期节点标识补全（如集群懒创建 identity）时通知宿主持久化发现文件。 */
  readonly onIdentityChanged?: ((identity: ServiceIdentity) => void) | undefined
  /** 节点对外展示名称（缺省 `hostname()`）。 */
  readonly nodeName?: string | undefined
  /** 集群重连与心跳时序（测试加速用）。 */
  readonly clusterTimings?: import('../cluster.ts').ClusterServiceTimings | undefined
  /** 可选注入编码域扩展（`@magic/coding` 的 `createCodingExtension()` 等）。 */
  readonly coding?: CodingOrInjection | undefined
  /** 在管理者子模块装配完成、`onEngineReady` 触发前注册宿主或扩展钩子。 */
  readonly registerHooks?: ((hooks: EngineHookRegistry) => void) | undefined
}

/**
 * 已就位的管理者立面。
 *
 * `clients()` / `executors()` / `runs()` 为诊断与验收读数，客户端自身只通过 socket 连接交互。
 */
export type Manager = {
  readonly identity: ServiceIdentity
  /** Engine 管理者侧统一生命周期与事件钩子注册表。 */
  readonly hooks: EngineHookRegistry
  ready(): Promise<void>

  readonly record: ManagerRecord
  readonly socketPath: string
  /** 当前挂载的客户端连接数。 */
  clients(): number
  /** 当前存活的执行者（按会话归属）。 */
  executors(): readonly { readonly session: string | null; readonly gen: number }[]
  /** 此刻运行事实——与推给窗口的那一份同一处产出（`rows()`）。 */
  runs(): readonly RunRow[]
  /** 显式收摊（收缩路径与用例收尾共用）。 */
  stop(why: string): void
  /** 等待彻底退净（socket 摘除、执行者收光、连接关闭）。 */
  waitUntilExit(): Promise<void>
}

export type StartResult =
  | { readonly role: 'manager'; readonly manager: Manager }
  /** 已有存活管理者——直接连接，不另起新实例。 */
  | { readonly role: 'existing'; readonly record: ManagerRecord | undefined }
  | { readonly role: 'failed'; readonly reason: string }

export type SpawnInput = {
  readonly session: string | null
  readonly explicit: boolean
  readonly environment?: Readonly<Record<string, string>>
  readonly cwd: string
  /** 显式指定的目标工作区路径（优先于 `config.workspaceRoots`）。 */
  readonly explicitWorkspace?: string | undefined
  readonly switch?: ModelSwitchRequest | undefined
  readonly activeWorktreeRoot?: string | undefined
  /** 冷会话只读旁路唤醒进程：完全隔离于主会话运行表、持久化落库与写位绑定。 */
  readonly readonlyWake?: true | undefined
}

export type NativeSessionsQuery = {
  archived?: boolean
  workspace?: readonly string[]
  search?: string
  ids?: readonly string[]
}
