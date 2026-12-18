/**
 * 协作内核契约：两层扁平协调者 / Worker + 共享任务与消息 Board 共享值类型。
 */
import type { AgentId, CollaborationId, MessageId, RecordId, SessionId, Timestamp } from '../shared/ids.ts'
import type { ModelChoice, ModelSource, ReasoningSetting } from '../shared/model.ts'

export type AgentModelConfig = ModelSource & {
  readonly choice: ModelChoice
  readonly provider: string
  readonly model: string
  readonly reasoning?: ReasoningSetting
}

export type CollabModelInput = {
  readonly choice?: ModelChoice
  readonly reasoning?: ReasoningSetting
}

export type EntryReference = { readonly sessionId: SessionId; readonly entryId: RecordId }

export type CollabMemberState = 'working' | 'waiting' | 'stopped'
export type CollabWorkspaceMode = 'inherit' | 'worktree'
export type BoardTaskStatus = 'pending' | 'in_progress' | 'done'

export type CollabMember = {
  readonly collabId: CollaborationId
  readonly name: string
  readonly sessionId: SessionId
  readonly role?: string
  readonly state: CollabMemberState
  readonly workspaceMode: CollabWorkspaceMode
  readonly worktreePath?: string
  readonly model?: AgentModelConfig
  readonly readonly: boolean
  readonly taskId?: string
  readonly readSeq: number
  readonly lastPostSeq: number
  readonly lastError?: string
  readonly updatedAt: Timestamp
}

export type BoardMessage = {
  readonly collabId: CollaborationId
  readonly seq: number
  readonly sender: string
  readonly content: string
  readonly mentions: readonly string[]
  readonly createdAt: Timestamp
}

export type BoardTask = {
  readonly id: string
  readonly collabId: CollaborationId
  readonly title: string
  readonly dependsOn: readonly string[]
  readonly owner?: string
  readonly status: BoardTaskStatus
  readonly note?: string
  readonly updatedAt: Timestamp
}

export type BoardTaskInput = {
  readonly id: string
  readonly title: string
  readonly dependsOn?: readonly string[]
  readonly owner?: string
  readonly status?: BoardTaskStatus
  readonly note?: string
}

export type BoardTaskPatch = {
  readonly id: string
  readonly title?: string
  readonly dependsOn?: readonly string[]
  readonly owner?: string | null
  readonly status?: BoardTaskStatus
  readonly note?: string | null
}

export type BoardTaskIssueKind =
  | 'missing-id'
  | 'duplicate-id'
  | 'empty-title'
  | 'missing-dependency'
  | 'cycle'

export type BoardTaskIssue = {
  readonly kind: BoardTaskIssueKind
  readonly tasks: readonly string[]
  readonly message: string
}

export type BoardTaskValidationResult =
  | { readonly ok: true; readonly issues: readonly [] }
  | { readonly ok: false; readonly issues: readonly BoardTaskIssue[] }

export type BoardTasksMutation =
  | { readonly op: 'create'; readonly tasks: readonly BoardTaskInput[] }
  | { readonly op: 'update'; readonly task: BoardTaskPatch }
  | { readonly op: 'clear' }

export type CollabIdentity = {
  readonly collabId: CollaborationId
  readonly name: string
  readonly sessionId: SessionId
  readonly isCoordinator: boolean
  readonly role?: string
  readonly readonly: boolean
  readonly workspaceMode: CollabWorkspaceMode
  readonly worktreePath?: string
  readonly taskId?: string
  readonly model?: AgentModelConfig
}

/** 写入侧新格式：按协作 + seq 引用 `board_messages`（board 纯净、单源重放）。 */
export type BoardDeliveryPayload = {
  readonly collabId: CollaborationId
  readonly seq: number
  readonly sender: string
}

/** 兼容迁移前保留在 `entries` 表里的历史消息条目（v10 及更早库）。 */
export type LegacyAgentMessagePayload = {
  readonly messageId: MessageId
  readonly collaborationId: CollaborationId
  readonly senderId: AgentId
}

export type AgentMessagePayload = BoardDeliveryPayload | LegacyAgentMessagePayload

export type ConsumeBoardResult = {
  readonly messages: readonly BoardMessage[]
  readonly entryIds: readonly RecordId[]
  readonly hasMention: boolean
}
