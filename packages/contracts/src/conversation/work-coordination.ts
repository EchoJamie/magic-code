/**
 * 协作内核契约（MAGIC-19）：两层扁平协调者 / Worker + 共享任务与消息 Board。
 *
 * 仅含纯类型与无依赖纯函数（slug 校验、`@mention` 解析、轻量任务 DAG 无环校验、只读工具白名单）。
 * 持久实现在 `@magic/data`，运行时策略在 `@magic/assembly` 与 `@magic/host`。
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

/**
 * 只读 worker 许可工具白名单（覆盖调研、独立核验及原 `consult_arcane` 能力）：
 * 仅允许只读查询 + `board` + 只读/会话内自省工具；禁止 `agent` / `exec` / `write` / `edit` / `worktree_*` 写操作 / `background_*`。
 */
export const READONLY_WORKER_TOOL_NAMES: readonly string[] = [
  'read',
  'grep',
  'glob',
  'ls',
  'history_read',
  'plan',
  'skill',
  'worktree_list',
  'web_fetch',
  'web_search',
  'board',
]

/** 仅 coordinator 可用的工具（worker 严禁注册或越权调用）。 */
export const COORDINATOR_ONLY_TOOL_NAMES: readonly string[] = [
  'agent',
  'background_stop',
  'background_wait',
  'worktree_create',
  'worktree_switch',
  'worktree_leave',
  'worktree_remove',
]

const MEMBER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isValidMemberSlug(name: string): boolean {
  if (name === 'all' || name === 'coordinator') return false
  return MEMBER_SLUG_RE.test(name)
}

const MENTION_RE = /(?:^|[^a-zA-Z0-9._+-])@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g

export function parseBoardMentions(content: string): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const match of content.matchAll(MENTION_RE)) {
    const raw = match[1]?.toLowerCase()
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    result.push(raw)
  }
  return result
}

export function validateBoardTasks(
  tasks: readonly Pick<BoardTask, 'id' | 'title' | 'dependsOn'>[],
): BoardTaskValidationResult {
  const issues: BoardTaskIssue[] = []
  const byId = new Map<string, Pick<BoardTask, 'id' | 'title' | 'dependsOn'>>()

  for (const task of tasks) {
    const trimmedId = task.id.trim()
    if (trimmedId === '') {
      issues.push({ kind: 'missing-id', tasks: [task.id], message: '任务缺少非空 id' })
      continue
    }
    if (byId.has(trimmedId)) {
      issues.push({ kind: 'duplicate-id', tasks: [trimmedId], message: `任务 id 重复：${trimmedId}` })
    } else {
      byId.set(trimmedId, task)
    }
    if (task.title.trim() === '') {
      issues.push({ kind: 'empty-title', tasks: [trimmedId], message: `任务「${trimmedId}」标题为空` })
    }
  }

  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) {
        issues.push({
          kind: 'missing-dependency',
          tasks: [task.id, dep],
          message: `任务「${task.id}」依赖的「${dep}」不存在`,
        })
      }
    }
  }

  // DFS 环检测（唯一 id + 无环即可，不加任何审批锁或路径冲突拦截）。
  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const reportedCycles = new Set<string>()

  const visit = (id: string): void => {
    const mark = state.get(id) ?? 0
    if (mark === 2) return
    if (mark === 1) {
      const idx = stack.indexOf(id)
      const cycleNodes = idx >= 0 ? stack.slice(idx) : [id]
      const key = [...cycleNodes].sort().join(',')
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key)
        issues.push({
          kind: 'cycle',
          tasks: cycleNodes,
          message: `任务依赖存在环：${[...cycleNodes, id].join(' -> ')}`,
        })
      }
      return
    }
    state.set(id, 1)
    stack.push(id)
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        if (byId.has(dep)) visit(dep)
      }
    }
    stack.pop()
    state.set(id, 2)
  }

  for (const id of byId.keys()) {
    if ((state.get(id) ?? 0) === 0) visit(id)
  }

  return issues.length === 0 ? { ok: true, issues: [] } : { ok: false, issues }
}

export type ConsumeBoardResult = {
  readonly messages: readonly BoardMessage[]
  readonly entryIds: readonly RecordId[]
  readonly hasMention: boolean
}

/** SQLite 持久协作数据端口（3 张瘦表：collab_members / board_messages / board_tasks）。 */
export interface CollaborationRecords {
  collabForSession(sessionId: SessionId): { readonly collabId: CollaborationId; readonly self: CollabMember } | undefined
  ensureCoordinator(input: {
    readonly collabId: CollaborationId
    readonly sessionId: SessionId
    readonly model?: AgentModelConfig
    readonly at: Timestamp
  }): CollabMember
  listMembers(collabId: CollaborationId): readonly CollabMember[]
  getMember(collabId: CollaborationId, name: string): CollabMember | undefined
  getMemberBySession(sessionId: SessionId): CollabMember | undefined
  registerWorker(input: {
    readonly collabId: CollaborationId
    readonly name: string
    readonly sessionId: SessionId
    readonly role?: string
    readonly workspaceMode?: CollabWorkspaceMode
    readonly worktreePath?: string
    readonly model?: AgentModelConfig
    readonly readonly?: boolean
    readonly taskId?: string
    readonly at: Timestamp
  }): CollabMember
  updateMemberState(
    sessionId: SessionId,
    input: { readonly state: CollabMemberState; readonly at: Timestamp; readonly lastError?: string | null },
  ): CollabMember | undefined
  updateMemberModel(collabId: CollaborationId, name: string, model: AgentModelConfig, at: Timestamp): CollabMember
  updateMemberWorktree(collabId: CollaborationId, name: string, worktreePath: string | null, at: Timestamp): CollabMember | undefined
  bindMemberTask(collabId: CollaborationId, name: string, taskId: string | null, at: Timestamp): CollabMember | undefined
  postMessage(input: {
    readonly collabId: CollaborationId
    readonly sender: string
    readonly content: string
    readonly at: Timestamp
  }): BoardMessage
  getMessage(collabId: CollaborationId, seq: number): BoardMessage | undefined
  readMessages(collabId: CollaborationId, opts?: { readonly since?: number; readonly limit?: number }): readonly BoardMessage[]
  unreadMessages(sessionId: SessionId): { readonly messages: readonly BoardMessage[]; readonly hasMention: boolean }
  markRead(sessionId: SessionId, seq: number): CollabMember | undefined
  consumeBoard(sessionId: SessionId, opts: { readonly at: Timestamp; readonly includeUnmentioned?: boolean }): ConsumeBoardResult
  listTasks(collabId: CollaborationId): readonly BoardTask[]
  mutateTasks(collabId: CollaborationId, mutation: BoardTasksMutation, at: Timestamp): readonly BoardTask[]
}
