import type { AgentId, DelegationId, MessageId, OperationId, SessionId, Timestamp } from '../shared/ids.ts'
import type { AgentIdentity, AgentMessage, Assignment, MessagePart, WorkCoordination } from './work-coordination.ts'
import type { ModelSwitchRequest, UserInput } from './control.ts'
import type { Entry } from './entries.ts'
import type { RunRow, RunState } from './runs.ts'
import type { ModelUsage } from '../ports.ts'
import type { ReasoningSetting } from '../shared/model.ts'

/** 模型入口不接受 sender、工作区、授权来源或当前委派覆盖值。它们由宿主绑定。 */
export type WorkCoordinationRequest = CollaborationOperation & {
  /** 执行宿主注入的本次调用记录；不在模型参数 schema 中。 */
  readonly generatedFrom?: import('./work-coordination.ts').EntryReference
}
export type CollaborationRequest = WorkCoordinationRequest
/**
 * 协作命令目录——前半是模型/用户可见的操作；`registry` 段是**执行宿主边界的账本写**
 * （边界方案 §四#5「回执配对表补齐」）：执行者经 `collaboration.request` 帧请求写账本，
 * **身份（actor）由宿主按连接绑定**，不在载荷里自报；每条带 `operationId`，回执经
 * `collaboration.reply` 按它配对（`CollaborationReply`）。
 */
type CollaborationOperation =
  | { readonly action: 'list' }
  | { readonly action: 'output'; readonly member: string; readonly mode?: 'lastRun' | 'recent'; readonly limit?: number }
  | { readonly action: 'consult'; readonly operationId: string; readonly question: string; readonly body?: readonly MessagePart[]; readonly reasoning?: ReasoningSetting }
  | { readonly action: 'spawn'; readonly operationId: string; readonly name: string; readonly role?: string; readonly responsibility: string; readonly scope: string; readonly body: readonly MessagePart[]; readonly model?: ModelSwitchRequest; readonly modelReason?: string }
  | { readonly action: 'delegate'; readonly operationId: string; readonly recipient: AgentId; readonly scope: string; readonly body: readonly MessagePart[] }
  | { readonly action: 'send'; readonly operationId: string; readonly recipients: readonly AgentId[]; readonly purpose: 'inform' | 'question' | 'reply' | 'decision'; readonly body: readonly MessagePart[]; readonly replyTo?: MessageId; readonly discussionRoot?: MessageId; readonly startDiscussion?: boolean }
  | { readonly action: 'respond'; readonly operationId: string; readonly delegation: DelegationId; readonly response: 'accept' | 'reject' | 'clarify'; readonly reason?: string }
  | { readonly action: 'deliver'; readonly operationId: string; readonly delegation: DelegationId; readonly conclusion: string; readonly artifacts: readonly string[]; readonly verified: readonly string[]; readonly unresolved: readonly string[] }
  | { readonly action: 'receive'; readonly delegation: DelegationId }
  | { readonly action: 'read'; readonly message: MessageId; readonly discussion?: boolean }
  | { readonly action: 'stop'; readonly delegation?: DelegationId; readonly reason: string }
  | { readonly action: 'close' }
// —— 执行宿主边界的账本写（actor 由宿主绑定；operationId 配对回执）——
  /** 消费本成员收件箱：pending → consumed（engine 是账本唯一写者，执行者请求写）。 */
  | { readonly action: 'consumeInbox'; readonly operationId: OperationId; readonly at: Timestamp; readonly limit?: number }
  /** 消费后的条目已带入当前轮：落「已并入」持久痕迹（对应 InboxItem.includedAt）。 */
  | { readonly action: 'markIncluded'; readonly operationId: OperationId; readonly messageIds: readonly MessageId[]; readonly at: Timestamp }
  /** 准入登记（**在 dequeue 之前**）：一次执行的准入事实；回执给 `ExecutionAdmission`。 */
  | { readonly action: 'beginExecution'; readonly operationId: OperationId; readonly at: Timestamp; readonly delegationId?: DelegationId; readonly runId: string; readonly kind: import('./work-coordination.ts').ExecutionAdmission['kind']; readonly mode?: 'work' | 'coordination' }
  /** 结束一次执行；`execution` ＝ 要结束的那次准入的 operationId（与帧幂等键分开）。 */
  | { readonly action: 'finishExecution'; readonly operationId: OperationId; readonly execution: OperationId; readonly reason?: string }
  /** 宿主确认的真实 user 条目发布为共同约束（代理转述不能创建用户来源）。 */
  | { readonly action: 'publishConstraint'; readonly operationId: OperationId; readonly at: Timestamp; readonly source: import('./work-coordination.ts').EntryReference; readonly body: readonly MessagePart[]; readonly affectedAgents?: readonly AgentId[]; readonly replaces?: MessageId }
  /** 执行者登记身份（连回后第一件事；身份归属由宿主核对，不在载荷自报）。 */
  | { readonly action: 'registerIdentity'; readonly operationId: OperationId; readonly at: Timestamp; readonly session: SessionId }
  /**
   * **dequeue**（pending → executing 的唯一触发路径）：执行者收到消费信号后，先
   * `beginExecution`（run 级准入）再请求 dequeue，然后本地 consume（executing→consumed
   * 与落条目原子）。**engine 绝不允许先 dequeue 再发信号**——信号是唯一启动键，
   * dequeue 只由执行者在准入通过后请求；回执按 operationId 走 collaboration.reply。
   */
  | { readonly action: 'dequeue'; readonly operationId: OperationId; readonly refs: readonly string[]; readonly at: Timestamp }
  // —— 工作图（阶段一b · 图编辑权归协调者唯一）——
  /** 立骨架：批量建节点（scope/expects/dependsOn/实例化规格）。仅协调者。 */
  | { readonly action: 'graph.create'; readonly operationId: OperationId; readonly nodes: readonly { readonly nodeId: string; readonly scope: string; readonly expects: string; readonly dependsOn: readonly string[]; readonly tools: readonly string[]; readonly verify?: readonly string[]; readonly readPaths?: readonly string[]; readonly writePaths?: readonly string[] }[] }
  /** 编辑节点：改 scope/expects/dependsOn/规格（working 节点 status 外的一切；未到达节点可编辑）。仅协调者。 */
  | { readonly action: 'graph.edit'; readonly operationId: OperationId; readonly nodeId: string; readonly scope?: string; readonly expects?: string; readonly dependsOn?: readonly string[]; readonly tools?: readonly string[]; readonly verify?: readonly string[]; readonly readPaths?: readonly string[]; readonly writePaths?: readonly string[] }
  /** pass 翻转（验收记录形式；联动认收：绑定委派 delivered 未收 → 自动认收）。仅协调者。 */
  | { readonly action: 'graph.pass'; readonly operationId: OperationId; readonly nodeId: string }
  /** 重开 pass 节点（显式例外动作；不级联下游）。仅协调者。 */
  | { readonly action: 'graph.reopen'; readonly operationId: OperationId; readonly nodeId: string }
  /** 清空工作图（仅画图阶段未授权时可用；进入执行阶段禁止）。仅协调者。 */
  | { readonly action: 'graph.clear'; readonly operationId: OperationId }
  /** 读工作图（全部成员可读——图位注入 context 的材料）。 */
  | { readonly action: 'graph.read' }
  /** 预检工作图（依赖完整性/DAG 无环/expects/并行读写路径重叠，全部成员只读可调）。 */
  | { readonly action: 'graph.validate' }

export type WorkCoordinationReply = { readonly ok: true; readonly value: unknown; readonly knowledge?: readonly import('./knowledge.ts').KnowledgeReference[] } | { readonly ok: false; readonly reason: string }
export type CollaborationReply = WorkCoordinationReply
export type WorkCoordinationClient = { request(input: WorkCoordinationRequest): Promise<WorkCoordinationReply> }
export type CollaborationClient = WorkCoordinationClient

/** 仅从实际模型事件汇总；任一调用未报告的字段保持未知。 */
export type WorkGraphUsage = ModelUsage & { readonly calls: number; readonly reportedCalls: number }
export type CollaborationUsage = WorkGraphUsage
export type WorkGraphMemberView = {
  readonly usage?: WorkGraphUsage
  readonly agent: AgentIdentity
  readonly runtime?: RunRow
  /** **归并后的成员格**（与 App 投影同一语义）——TUI 呈现状态读它，不再自己从 runtime 直取。 */
  readonly merged?: { readonly state: RunState; readonly action?: string; readonly reason?: string }
  readonly delegation?: Assignment
  readonly pendingDecisions: number
}
export type CollaborationMemberView = WorkGraphMemberView
/** 关系查询的快照。成员正文仅在明确查看时取，不能复制为整体日志。 */
export type WorkGraphView = {
  readonly usage?: WorkGraphUsage
  readonly originSession: SessionId
  readonly collaboration?: WorkCoordination
  readonly members: readonly WorkGraphMemberView[]
  readonly delegations: readonly Assignment[]
  readonly constraints: readonly { readonly messageId: MessageId; readonly states: readonly { readonly agentId: AgentId; readonly state: 'pending' | 'consumed' | 'included' }[] }[]
  /** 工作图节点事实（阶段一b）——两区视图的图区数据源；纯事实，显示态由客户端派生。 */
  readonly workGraph?: readonly import('./work-node.ts').WorkNode[]
  /** 工作图是否已获开工授权（false/undefined＝画图阶段，true＝执行阶段）。 */
  readonly workGraphAuthorized?: boolean
  /** 阶段二成本归集（§8.3）：按 workGraph nodeId 归集的 token 消耗（含 worker 与交付核验）。 */
  readonly nodeUsage?: Readonly<Record<string, WorkGraphUsage>>
  readonly selectedMember?: AgentId
  readonly entries?: readonly Entry[]
  readonly messages?: readonly AgentMessage[]
  readonly note?: string
  /** 本份视图对应的命令配对键（认收/放弃等带 requestId 的命令完成后回执）。 */
  readonly requestId?: string
}
export type CollaborationView = WorkGraphView

export type WorkCoordinationCommand =
  | { readonly type: 'collaboration.read'; readonly member?: AgentId }
  | { readonly type: 'collaboration.input'; readonly member?: AgentId; readonly input: UserInput; readonly shared?: boolean }
  | { readonly type: 'collaboration.stop'; readonly delegation?: DelegationId }
  | { readonly type: 'collaboration.resume' }
  | { readonly type: 'collaboration.configure'; readonly member?: AgentId; readonly model: ModelSwitchRequest }
  /**
   * **认收交付**（N9 出口之一）：主会话收下成员交付——receivedAt 落账，结局「已完成」。
   * 回执按 `requestId` 走 collaboration.view（载荷带同 requestId）。
   */
  | { readonly type: 'collaboration.receive'; readonly requestId: string; readonly delegation: DelegationId }
  /**
   * **放弃交付**（N9 出口之一）：主会话明确不认收——received + reason='放弃认收'，
   * 结局「未完成」，不再等待。回执同上。
   */
  | { readonly type: 'collaboration.abandon'; readonly requestId: string; readonly delegation: DelegationId }
export type CollaborationCommand = WorkCoordinationCommand
