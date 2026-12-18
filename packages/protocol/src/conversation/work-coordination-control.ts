/**
 * 协作控制面契约（`agent` / `board` 两件正交工具 IPC、UI 聚合视图与控制命令）。
 */
import type { CollaborationId, SessionId, Timestamp } from '../shared/ids.ts'
import type { ModelSwitchRequest, UserInput } from './control.ts'
import type { Entry } from './entries.ts'
import type { RunRow, RunState } from './runs.ts'
import type { ModelUsage } from '../shared/wire-types.ts'
import type {
  BoardMessage,
  BoardTask,
  BoardTaskInput,
  BoardTaskPatch,
  CollabMember,
  CollabModelInput,
  CollabWorkspaceMode,
  EntryReference,
} from './work-coordination.ts'

export type AgentSpawnArgs = {
  readonly action: 'spawn'
  readonly name: string
  readonly brief: string
  readonly role?: string
  readonly workspace?: CollabWorkspaceMode
  readonly model?: CollabModelInput
  readonly readonly?: boolean
  readonly taskId?: string
}

export type AgentStatusArgs = {
  readonly action: 'status'
}

export type AgentModelArgs = {
  readonly action: 'model'
  readonly name: string
  readonly model: CollabModelInput
}

export type AgentStopArgs = {
  readonly action: 'stop'
  readonly name?: string
}

export type AgentRequest = AgentSpawnArgs | AgentStatusArgs | AgentModelArgs | AgentStopArgs

export type BoardPostArgs = {
  readonly action: 'post'
  readonly content: string
}

export type BoardReadArgs = {
  readonly action: 'read'
  readonly since?: number
}

export type BoardTasksArgs =
  | { readonly action: 'tasks'; readonly op: 'create'; readonly tasks: readonly BoardTaskInput[] }
  | { readonly action: 'tasks'; readonly op: 'update'; readonly task: BoardTaskPatch }
  | { readonly action: 'tasks'; readonly op: 'clear' }

export type BoardRequest = BoardPostArgs | BoardReadArgs | BoardTasksArgs

/** 执行者经 `collaboration.request` 帧转发给宿主的请求；actor 由宿主按连接会话绑定。 */
export type WorkCoordinationRequest =
  | ({ readonly domain: 'agent'; readonly generatedFrom?: EntryReference } & AgentRequest)
  | ({ readonly domain: 'board'; readonly generatedFrom?: EntryReference } & BoardRequest)

export type CollaborationRequest = WorkCoordinationRequest

export type WorkCoordinationReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string }

export type CollaborationReply = WorkCoordinationReply

export type WorkCoordinationClient = {
  request(input: WorkCoordinationRequest): Promise<WorkCoordinationReply>
}

export type CollaborationClient = WorkCoordinationClient

export type CollaborationUsage = ModelUsage & { readonly calls: number; readonly reportedCalls: number }

export type CollaborationMemberView = {
  readonly usage?: CollaborationUsage
  readonly member: CollabMember
  readonly runtime?: RunRow
  /** 与 App 投影同一语义的归并态（run + collabState + lastError）。 */
  readonly merged: { readonly state: RunState; readonly action?: string; readonly reason?: string }
}

export type CollaborationView = {
  readonly usage?: CollaborationUsage
  readonly originSession: SessionId
  readonly collabId?: CollaborationId
  readonly members: readonly CollaborationMemberView[]
  readonly messages: readonly BoardMessage[]
  readonly tasks: readonly BoardTask[]
  readonly selectedMember?: SessionId
  readonly entries?: readonly Entry[]
  readonly note?: string
  readonly updatedAt?: Timestamp
}

export type WorkCoordinationCommand =
  | { readonly type: 'collaboration.read'; readonly member?: SessionId }
  | { readonly type: 'collaboration.input'; readonly member?: SessionId; readonly input: UserInput }
  | { readonly type: 'collaboration.stop'; readonly member?: string }
  | { readonly type: 'collaboration.configure'; readonly member?: string; readonly model: ModelSwitchRequest }

export type CollaborationCommand = WorkCoordinationCommand
