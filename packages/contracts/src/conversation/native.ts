import type { ClusterAction, ClusterNodeId, ClusterProjection, WorkOrigin } from '../shared/cluster.ts'
import type { GoalVerdict } from './goal.ts'
import type { KernelEvent } from './events.ts'
import type { Entry, PlanStep, SessionSummary } from './entries.ts'
import type { QuestionAnswer, QuestionRequest } from './question.ts'
import type { RunNotice, RunState, StopPhase } from './runs.ts'
import type { WorkNodeState } from './work-node.ts'

/** 兼容准入以原生协议号为准（不按软件版本字符串硬绑定）；`SOFTWARE_VERSION` 仅作展示与诊断信息。 */
export const NATIVE_PROTOCOL = 4
export const SOFTWARE_VERSION = '0.2.0'

export type ServiceIdentity = {
  readonly protocol: number
  readonly version: string
  readonly source: string
  readonly serviceInstance: string
  readonly base: string
  readonly nodeId?: string
}

export type AttentionItem = RunNotice & {
  readonly deliveredTo: readonly string[]
  readonly fact: string
}

/** 同拍捕获的只读成员摘要；不含全文、模型配置或执行入口。 */
export type NativeMember = {
  readonly session: string
  readonly name: string
  readonly state: RunState
  readonly action?: string
  readonly reason?: string
  readonly retired?: boolean
}

/** 纯派生工作图 6 态（§2.2：绝不落库，只按状态/绑定/委派/核验纯派生）。 */
export type NativeWorkNodeDisplayState = 'pending' | 'ready' | 'running' | 'awaiting-review' | 'rework' | 'passed'

export type NativeWorkNodeDelivery = {
  readonly state: 'queued' | 'clarification' | 'accepted' | 'rejected' | 'delivered' | 'received' | 'cancelled'
  readonly conclusion?: string
  readonly artifacts?: readonly string[]
  readonly unresolved?: readonly string[]
  readonly deliveredAt?: number
  readonly receivedAt?: number
}

export type NativeVerificationCommandCheck = {
  readonly command: string
  readonly exitCode: number
  readonly output: string
}

export type NativeWorkNodeVerification = {
  readonly at: number
  readonly satisfied: readonly string[]
  readonly missing: readonly string[]
  readonly uncertain: readonly string[]
  readonly commandChecks?: readonly NativeVerificationCommandCheck[]
}

export type NativeWorkNodeUsage = {
  readonly calls: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
}

export type NativeWorkNode = {
  readonly nodeId: string
  readonly scope: string
  readonly expects: string
  readonly state: WorkNodeState
  readonly displayState: NativeWorkNodeDisplayState
  readonly dependsOn: readonly string[]
  readonly tools: readonly string[]
  readonly readPaths?: readonly string[]
  readonly writePaths?: readonly string[]
  readonly verify?: readonly string[]
  readonly assigneeSession?: string
  readonly assigneeName?: string
  readonly delegationId?: number
  readonly delivery?: NativeWorkNodeDelivery
  readonly verification?: NativeWorkNodeVerification
  readonly usage?: NativeWorkNodeUsage
}

export type NativeWorkGraph = {
  readonly collaborationId: string
  readonly authorized: boolean
  readonly nodes: readonly NativeWorkNode[]
}

export type NativeGoalSummary = {
  readonly text: string
  readonly setAt: number
  readonly verdicts: readonly GoalVerdict[]
}

export type NativePlanSummary = {
  readonly goal?: string
  readonly steps: readonly PlanStep[]
  readonly notes: string
}

export type NativePendingQuestion = QuestionRequest

export type NativePendingDelivery = {
  readonly delegationId: number
  readonly memberName: string
  readonly memberSession: string
  readonly scope: string
  readonly conclusion?: string
  readonly artifacts?: readonly string[]
  readonly deliveredAt?: number
  readonly nodeId?: string
}

/** 原生状态栏展示的 Git 分支摘要（同源于 `GitContext`）。 */
export type NativeGitContext = {
  readonly branch: string | null
  readonly shortSha?: string
  readonly repoName: string
  readonly isWorktree: boolean
  readonly path: string
}

/** 服务生成完整投影；UI 只按身份呈现，不从事件重建领域状态。 */
export type NativeWork = {
  /** 缺席表示运行快照无效，不能以零代替。 */
  readonly background?: number
  readonly session: string
  readonly title: string
  readonly workspace: readonly string[]
  readonly state: RunState
  readonly action?: string
  readonly reason?: string
  readonly since: number
  /** 当前停止目标的代次；新执行/新一轮输入使旧目标失效，与服务身份共同核对。 */
  readonly gen: number | null
  readonly affected: boolean
  readonly archived: boolean
  readonly canArchive: boolean
  readonly terminalOpen: boolean
  readonly currentNotice?: AttentionItem
  readonly members?: readonly NativeMember[]
  readonly git?: NativeGitContext
  readonly workGraph?: NativeWorkGraph
  readonly goal?: NativeGoalSummary
  readonly plan?: NativePlanSummary
  readonly pendingQuestion?: NativePendingQuestion
  readonly pendingDeliveries?: readonly NativePendingDelivery[]
  readonly queuedInputs?: number
  readonly origin?: WorkOrigin
}

export type NativeProjection = {
  readonly serviceInstance: string
  readonly revision: number
  readonly accepting: boolean
  readonly works: readonly NativeWork[]
  readonly configuration?: { readonly stamp: string | null; readonly preferencesStamp?: string | null; readonly error?: string }
  /** 证据目录（§3.1：仅路径不含正文）——设置页「复制路径/Finder 打开」的取材；缺省＝没有这一摊。 */
  readonly evidencePaths?: readonly string[]
  readonly cluster?: ClusterProjection
}

export type NativeSession = SessionSummary & { readonly background?: number; readonly state: RunState; readonly canArchive: boolean; readonly terminalOpen: boolean; readonly reason?: string }
export type SessionManagement = { readonly session: string; readonly action: 'archive' | 'restore' | 'rename'; readonly title?: string; readonly nodeId?: ClusterNodeId }
export type SessionManagementResult = SessionManagement & { readonly ok: boolean; readonly archived?: boolean; readonly error?: string }

export type NativeRequest =
  | { readonly t: 'native.knowledge'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly query?: import('./knowledge.ts').KnowledgeQuery }
  | ({ readonly t: 'native.memory'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId } & import('./notes.ts').NoteReadQuery)
  | ({ readonly t: 'native.memory.source'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId } & Omit<import('./control.ts').MemorySourceRead, 'type' | 'requestId' | 'session'>)
  | { readonly t: 'native.sessions'; readonly request: string; readonly nodeId?: ClusterNodeId; readonly archived?: boolean; readonly workspace?: readonly string[]; readonly search?: string }
  | { readonly t: 'native.history'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly after?: number; readonly source?: AttentionItem['source'] }
  | { readonly t: 'native.session.manage'; readonly request: string; readonly serviceInstance: string; readonly items: readonly SessionManagement[] }
  | { readonly t: 'hello'; readonly role: 'observer'; readonly protocol: number; readonly version: string; readonly source: string; readonly base: string }
  | { readonly t: 'native.engine.stop'; readonly request: string; readonly identity: ServiceIdentity; readonly idleOnly?: boolean }
  | { readonly t: 'native.refresh' }
  | { readonly t: 'native.runtime.read'; readonly request: string }
  | { readonly t: 'native.runtime.reconnect'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly gen: number; readonly name: string }
  | { readonly t: 'native.inspect'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly notice?: string }
  | { readonly t: 'native.stop'; readonly request: string; readonly serviceInstance: string; readonly targetServiceInstance?: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly gen: number }
  | { readonly t: 'native.read'; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly ids: readonly string[] }
  | { readonly t: 'native.delivered'; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly receiver?: string; readonly ids: readonly string[] }
  | { readonly t: 'native.question.answer'; readonly request: string; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly answer: QuestionAnswer }
  | { readonly t: 'native.goal.toggle'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly action: 'set' | 'clear'; readonly text?: string }
  | { readonly t: 'native.collaboration.resolve'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly delegation: number; readonly action: 'receive' | 'abandon' }
  | { readonly t: 'native.cluster.action'; readonly request: string; readonly serviceInstance: string; readonly action: ClusterAction }

export type NativeResponse =
  | { readonly t: 'native.knowledge.result'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly knowledge?: import('./knowledge.ts').KnowledgePage; readonly error?: string }
  | { readonly t: 'native.memory.result'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly notes?: import('./notes.ts').NoteState; readonly material?: import('./memory.ts').MaterialPage; readonly error?: string }
  | { readonly t: 'native.sessions.result'; readonly request: string; readonly serviceInstance: string; readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }
  | { readonly t: 'native.history.result'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly entries?: readonly Entry[]; readonly events?: readonly KernelEvent[]; readonly next?: number; readonly done: boolean; readonly truncated?: true; readonly error?: string }
  | { readonly t: 'native.session.managed'; readonly request: string; readonly serviceInstance: string; readonly results: readonly SessionManagementResult[] }
  | { readonly t: 'native.welcome'; readonly identity: ServiceIdentity; readonly projection: NativeProjection }
  | { readonly t: 'native.projection'; readonly projection: NativeProjection }
  | { readonly t: 'native.inspected'; readonly request: string; readonly work?: NativeWork; readonly error?: string }
  | { readonly t: 'native.stopped'; readonly request: string; readonly session: string; readonly phase: StopPhase; readonly note?: string }
  | { readonly t: 'native.attached'; readonly request: string; readonly session: string | null }
  | { readonly t: 'native.runtime.result'; readonly request: string; readonly serviceInstance: string; readonly mcp?: readonly { readonly session: string; readonly gen: number | null; readonly servers: readonly unknown[] }[]; readonly canChangeData?: boolean; readonly error?: string; readonly note?: string }
  | { readonly t: 'native.engine.result'; readonly request: string; readonly phase: 'accepted' | 'done' | 'failed'; readonly error?: string }
  | { readonly t: 'native.action.result'; readonly request: string; readonly serviceInstance: string; readonly ok: boolean; readonly note?: string; readonly error?: string }
  | { readonly t: 'native.cluster.result'; readonly request: string; readonly serviceInstance: string; readonly ok: boolean; readonly projection: ClusterProjection; readonly encodedInvite?: string; readonly nodeId?: string; readonly error?: string }
  | { readonly t: 'native.error'; readonly reason: string }

/** 当前 Engine 及最后一次生命周期结果；文件存在不代表在线。 */
export type EnginePhase = 'starting' | 'ready' | 'stopping' | 'stopped' | 'unreachable' | 'failed'
export type HostDiscovery = ServiceIdentity & {
  readonly socket: string
  readonly lifecycle: string
  readonly pid?: number
  readonly startedAt?: number
  readonly state: EnginePhase
  readonly request?: string
  readonly error?: string
}
