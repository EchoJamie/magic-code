import type {
  CompactState,
  EventDataOf,
  InputManage,
  RulesLoad,
  SessionId,
  Timestamp,
  TurnId,
  UserInput,
} from '@magic/protocol'
import type { AgentHookRegistry } from '../hooks/agent-points.ts'
import type {
  EventSink,
  EventStamper,
  GoalStore,
  Materials,
  ModelGateway,
  ProjectRules,
  RebuildHandoff,
  RecordsService,
  Skills,
  ToolRuntime,
  WaitYieldTrigger,
  WorkingNotes,
} from '../ports.ts'
import type { PreparationCapacity } from './organize.ts'
import type { ContextPolicy } from './policy.ts'
import type { PromptBlock, PromptSection, PromptVars } from './prompt/index.ts'
import type { BtwAskRequest } from './side-fork.ts'
import type { CollaborationBoundary } from './work-coordination.ts'

/** 会话关闭单次执行协调态（由装配层与会话服务共享，避免并发重复触发 onSessionClose）。 */
export type SessionCloseState = {
  dispatched: boolean
  flight: Promise<void> | undefined
}

/**
 * 装配期构造入参——所有外部能力由装配根经端口注入，本域不感知具体实现。
 */
export type ConversationDeps = {
  readonly notes?: WorkingNotes
  readonly capacity?: () => PreparationCapacity
  /** 会话级生命周期钩子注册表；缺省创建空注册表并挂载内置钩子。 */
  readonly hooks?: AgentHookRegistry | undefined
  /** 会话关闭单次执行协调态（由装配层与会话服务共享，避免并发重复触发 onSessionClose）。 */
  readonly closeState?: SessionCloseState | undefined
  readonly collaboration?: CollaborationBoundary | undefined
  /** 会话标识——条目按会话读；信封的 `session` 由铸造器持有且同源。 */
  readonly session: SessionId
  /** 当前模型身份（用于 steps.provider/model 留痕）；缺省不记。 */
  readonly stepIdentity?: (() => { readonly provider: string; readonly model: string } | undefined) | undefined
  /** 提示词运行时注入值（非 coding 场景可省略或只给部分字段）。 */
  readonly prompt?: PromptVars | undefined
  /** 整体覆盖核心系统提示词分段结构（供场景插件提供专属骨架）。 */
  readonly promptSections?: (() => readonly PromptSection[]) | undefined
  /** 静态系统提示词扩展动态块（接在默认/自定义环境块之后）。 */
  readonly extraPromptBlocks?: readonly PromptBlock[] | undefined
  /** 覆盖项目规约在系统提示词中的格式化逻辑。 */
  readonly formatRules?: ((base: string, load: RulesLoad) => string) | undefined
  readonly gateway: ModelGateway
  readonly continuationGateway?: ModelGateway
  readonly tools: ToolRuntime
  readonly records: RecordsService
  readonly sink: EventSink
  /** 信封铸造器——装配按会话实例构造；`turn` 由本域在轮起止时切换。 */
  readonly stamper: EventStamper
  /** 时钟——用于条目时间戳，缺省 `Date.now`。 */
  readonly now?: (() => Timestamp) | undefined
  /** 上下文策略——缺省 `DEFAULT_CONTEXT_POLICY`。 */
  readonly context?: Partial<ContextPolicy> | undefined
  /** 项目规约来源面——缺省表示不加载规约。 */
  readonly rules?: ProjectRules | undefined
  /** 技能来源面——缺省表示不发现也不加载技能，与工具域 `skill` 工具共享同一实例。 */
  readonly skills?: Skills | undefined
  /** 材料来源面——正文 `@文件` / `@目录` 只读附件读取；缺省时带引用输入会被拒绝。 */
  readonly materials?: Materials | undefined
  /** 当前模型图像能力三态探针（支持 / 明确不支持 / 未知）；缺省视为未知并照发。 */
  readonly acceptsImages?: (() => boolean | undefined) | undefined
  /** AI 会话标题写面——首条真实用户交代落账后旁路生成标题；缺省不生成。 */
  readonly setTitle?: ((session: SessionId, title: string, at: Timestamp) => void) | undefined
  /** /goal 外部观测监工持久面——缺省不启用 /goal。 */
  readonly goal?: GoalStore | undefined
}

/** 一条交代被拦下来的结论——原因以及草稿是否还回输入行。 */
export type SubmitRefusal = {
  /** 给人看的一句话，原样落进 `input.settled.reason`。 */
  readonly reason: string
  /** 是否将草稿还回输入行；缺省还回，`false` 用于下一步需要直接输入命令的场景。 */
  readonly keepDraft?: boolean
}

/**
 * 一条会话的实例（域内形态）——由会话主面持有并转发控制面操作。
 */
export type ConversationSession = {
  /** 同一压缩链；忙时等待完整交互边界，空闲时不启动业务循环。 */
  compact(request: { requestId: string; focus?: string }, signal: AbortSignal, started: () => void): Promise<CompactState>
  /** 显式整理精简工作笔记 MEMORY.md；不修改上下文覆盖边界。 */
  tidyMemory(request: { requestId: string; focus?: string }, signal: AbortSignal): Promise<EventDataOf['memory.tidy.state']>
  /** /goal 命令的写面（目标设定、暂停、恢复与停止）。 */
  setGoal(request: { action: 'set'; text: string } | { action: 'pause' | 'resume' | 'stop' }): void
  /** 收件唤起，不伪造用户消息。 */
  wake(): void
  supplement(input: UserInput, shared: boolean): Promise<void>
  manage(command: InputManage): void
  submit(input: UserInput): void
  interrupt(): void
  shutdown(): Promise<void>
  /** 重建这条会话的现场——认下轮号水位与开工位（见 `RebuildHandoff`）。 */
  rebuild(handoff: RebuildHandoff): RebuildReport
  /** 正在干活（一轮在跑 / 排队中的交代还在 / 压缩挂起）——主面据以禁止忙时切会话。 */
  busy(): boolean
  /** 插入式消息让出探测与订阅（纯只读交集判据，异常安全）。 */
  readonly insertWake: WaitYieldTrigger
  /** 内存态只读旁路快问（不进入主队列、不改变 busy()、零持久化写入）。 */
  askBtw(request: BtwAskRequest): Promise<void>
  cancelBtw(forkId: string, requestId?: string): void
  closeBtw(forkId: string): void
}

/** 重建的回报——记录认下的会话与轮号水位。 */
export type RebuildReport = {
  readonly session: SessionId
  /** 认下的轮号水位（下一轮接着它走）；`null` 表示记录里还没有过轮。 */
  readonly lastTurn: TurnId | null
}

/** 压缩请求载荷（域内复用形态）。 */
export type CompactRequest = {
  readonly requestId: string
  readonly focus?: string
}

/**
 * 队列运行状态束——布尔位与在途 AbortController 收拢为单一共享引用，
 * 供输入受理（`input-ledger.ts`）与各会话子模块同步读写。
 */
export type SessionRunState = {
  closed: boolean
  running: boolean
  /** 在途工作的中止手柄——`interrupt` 与 `shutdown` 的唯一取消着力点（空闲时为 `undefined`）。 */
  current: AbortController | undefined
}

/** 轮号下限与首次开工标记——在 drain 启动与 rebuild 恢复之间共享。 */
export type SessionTurnProgress = {
  turnFloor: number
  started: boolean
}
