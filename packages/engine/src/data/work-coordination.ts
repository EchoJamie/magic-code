/**
 * 协作数据实现（schema v11 · 3 张瘦表）：
 * - `collab_members`: 协作名册 + 游标 (`read_seq` / `last_post_seq`) + 系统状态 (`state` / `last_error`)
 * - `board_messages`: 共享留言板（仅存工作进展与协调正文，绝不混入系统错误）
 * - `board_tasks`:    轻量 DAG 任务看板（仅做唯一 id + 无环校验，无审批锁/无自动实例化/无交付认收）
 */
import type { Database } from 'bun:sqlite'
import {
  type AgentModelConfig,
  type BoardDeliveryPayload,
  type BoardMessage,
  type BoardTask,
  type CollaborationId,
  type CollabMember,
  type CollabMemberState,
  type CollabWorkspaceMode,
  type ConsumeBoardResult,
  type RecordId,
  type SessionId,
  type SessionKind,
} from '@magic/protocol'
import {
  isValidMemberSlug,
  parseBoardMentions,
  validateBoardTasks,
  type CollaborationRecords,
} from '@magic/agent-core'
import { entryParamsOf } from './entries.ts'
import {
  BOARD_MESSAGES_TABLE,
  BOARD_TASKS_TABLE,
  COLLAB_MEMBERS_TABLE,
  ENTRIES_TABLE,
  SESSIONS_TABLE,
} from './schema.ts'

type MemberRow = {
  readonly collab_id: string
  readonly name: string
  readonly session_id: string
  readonly role: string | null
  readonly state: CollabMemberState
  readonly workspace_mode: CollabWorkspaceMode
  readonly worktree_path: string | null
  readonly model_json: string | null
  readonly readonly: number
  readonly task_id: string | null
  readonly read_seq: number
  readonly last_post_seq: number
  readonly last_error: string | null
  readonly updated_at: number
}

type MessageRow = {
  readonly collab_id: string
  readonly seq: number
  readonly sender: string
  readonly content: string
  readonly mentions_json: string
  readonly created_at: number
}

type TaskRow = {
  readonly id: string
  readonly collab_id: string
  readonly title: string
  readonly depends_on_json: string
  readonly owner: string | null
  readonly status: BoardTask['status']
  readonly note: string | null
  readonly updated_at: number
}

function rowToMember(row: MemberRow): CollabMember {
  return {
    collabId: row.collab_id,
    name: row.name,
    sessionId: row.session_id,
    ...(row.role === null ? {} : { role: row.role }),
    state: row.state,
    workspaceMode: row.workspace_mode,
    ...(row.worktree_path === null ? {} : { worktreePath: row.worktree_path }),
    ...(row.model_json === null ? {} : { model: JSON.parse(row.model_json) as AgentModelConfig }),
    readonly: row.readonly === 1,
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    readSeq: row.read_seq,
    lastPostSeq: row.last_post_seq,
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    updatedAt: row.updated_at,
  }
}

function rowToMessage(row: MessageRow): BoardMessage {
  return {
    collabId: row.collab_id,
    seq: row.seq,
    sender: row.sender,
    content: row.content,
    mentions: JSON.parse(row.mentions_json) as readonly string[],
    createdAt: row.created_at,
  }
}

function rowToTask(row: TaskRow): BoardTask {
  return {
    id: row.id,
    collabId: row.collab_id,
    title: row.title,
    dependsOn: JSON.parse(row.depends_on_json) as readonly string[],
    ...(row.owner === null ? {} : { owner: row.owner }),
    status: row.status,
    ...(row.note === null ? {} : { note: row.note }),
    updatedAt: row.updated_at,
  }
}

function mentionsMember(mentions: readonly string[], memberName: string): boolean {
  return mentions.includes(memberName) || mentions.includes('all')
}

export function createCollaborationRecords(
  db: Database,
  workspace: readonly string[],
  ids: { next(): RecordId },
): CollaborationRecords {
  type Param = string | number | null
  const workspaceJson = JSON.stringify(workspace)
  const run = (sql: string, ...params: Param[]) => db.query<never, Param[]>(sql).run(...params)
  const get = <T>(sql: string, ...params: Param[]) => db.query<T, Param[]>(sql).get(...params)
  const all = <T>(sql: string, ...params: Param[]) => db.query<T, Param[]>(sql).all(...params)
  const tx = <T>(fn: () => T): T => db.transaction(fn).immediate()

  const ensureSessionRow = (sessionId: SessionId, at: number, kind: SessionKind = 'user'): void => {
    run(
      `INSERT INTO ${SESSIONS_TABLE} (id, at, workspace, kind) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      sessionId,
      at,
      workspaceJson,
      kind,
    )
  }

  const readMemberBySession = (sessionId: SessionId): CollabMember | undefined => {
    const row = get<MemberRow>(`SELECT * FROM ${COLLAB_MEMBERS_TABLE} WHERE session_id = ?`, sessionId)
    return row === null ? undefined : rowToMember(row)
  }

  const readMemberByName = (collabId: CollaborationId, name: string): CollabMember | undefined => {
    const row = get<MemberRow>(`SELECT * FROM ${COLLAB_MEMBERS_TABLE} WHERE collab_id = ? AND name = ?`, collabId, name)
    return row === null ? undefined : rowToMember(row)
  }

  const readMembers = (collabId: CollaborationId): readonly CollabMember[] =>
    all<MemberRow>(
      `SELECT * FROM ${COLLAB_MEMBERS_TABLE} WHERE collab_id = ? ORDER BY CASE WHEN name = 'coordinator' THEN 0 ELSE 1 END, updated_at ASC, name ASC`,
      collabId,
    ).map(rowToMember)

  const readTaskRows = (collabId: CollaborationId): readonly BoardTask[] =>
    all<TaskRow>(
      `SELECT * FROM ${BOARD_TASKS_TABLE} WHERE collab_id = ? ORDER BY rowid ASC`,
      collabId,
    ).map(rowToTask)

  const readUnread = (member: CollabMember): { readonly messages: readonly BoardMessage[]; readonly hasMention: boolean } => {
    const rows = all<MessageRow>(
      `SELECT * FROM ${BOARD_MESSAGES_TABLE} WHERE collab_id = ? AND seq > ? AND sender <> ? ORDER BY seq ASC`,
      member.collabId,
      member.readSeq,
      member.name,
    ).map(rowToMessage)
    const hasMention = rows.some(msg => mentionsMember(msg.mentions, member.name))
    return { messages: rows, hasMention }
  }

  return {
    collabForSession(sessionId) {
      const self = readMemberBySession(sessionId)
      return self === undefined ? undefined : { collabId: self.collabId, self }
    },

    ensureCoordinator(input) {
      return tx(() => {
        ensureSessionRow(input.sessionId, input.at, 'user')
        const existing = readMemberByName(input.collabId, 'coordinator')
        if (existing !== undefined) {
          if (input.model !== undefined) {
            run(
              `UPDATE ${COLLAB_MEMBERS_TABLE} SET model_json = ?, updated_at = ? WHERE collab_id = ? AND name = 'coordinator'`,
              JSON.stringify(input.model),
              input.at,
              input.collabId,
            )
          }
          return readMemberByName(input.collabId, 'coordinator')!
        }
        run(
          `INSERT INTO ${COLLAB_MEMBERS_TABLE}
            (collab_id, name, session_id, role, state, workspace_mode, worktree_path, model_json, readonly, task_id, read_seq, last_post_seq, last_error, updated_at)
           VALUES (?, 'coordinator', ?, NULL, 'working', 'inherit', NULL, ?, 0, NULL, 0, 0, NULL, ?)`,
          input.collabId,
          input.sessionId,
          input.model === undefined ? null : JSON.stringify(input.model),
          input.at,
        )
        return readMemberByName(input.collabId, 'coordinator')!
      })
    },

    listMembers: readMembers,
    getMember: readMemberByName,
    getMemberBySession: readMemberBySession,

    registerWorker(input) {
      return tx(() => {
        if (!isValidMemberSlug(input.name)) {
          throw new Error(`成员名「${input.name}」无效：需为小写字母/数字开头的短标识，且不能为 all 或 coordinator`)
        }
        if (readMemberByName(input.collabId, input.name) !== undefined) {
          throw new Error(`成员「${input.name}」已存在，不能重名创建`)
        }
        if (input.taskId !== undefined) {
          const task = get<{ id: string }>(
            `SELECT id FROM ${BOARD_TASKS_TABLE} WHERE collab_id = ? AND id = ?`,
            input.collabId,
            input.taskId,
          )
          if (task === null) {
            throw new Error(`任务「${input.taskId}」不存在，无法绑定给成员「${input.name}」`)
          }
        }
        ensureSessionRow(input.sessionId, input.at, 'worker')
        run(`UPDATE ${SESSIONS_TABLE} SET kind = 'worker' WHERE id = ?`, input.sessionId)
        run(
          `INSERT INTO ${COLLAB_MEMBERS_TABLE}
            (collab_id, name, session_id, role, state, workspace_mode, worktree_path, model_json, readonly, task_id, read_seq, last_post_seq, last_error, updated_at)
           VALUES (?, ?, ?, ?, 'working', ?, ?, ?, ?, ?, 0, 0, NULL, ?)`,
          input.collabId,
          input.name,
          input.sessionId,
          input.role ?? null,
          input.workspaceMode ?? 'inherit',
          input.worktreePath ?? null,
          input.model === undefined ? null : JSON.stringify(input.model),
          input.readonly ? 1 : 0,
          input.taskId ?? null,
          input.at,
        )
        if (input.taskId !== undefined) {
          run(
            `UPDATE ${BOARD_TASKS_TABLE} SET owner = ?, status = CASE WHEN status = 'pending' THEN 'in_progress' ELSE status END, updated_at = ? WHERE collab_id = ? AND id = ?`,
            input.name,
            input.at,
            input.collabId,
            input.taskId,
          )
        }
        return readMemberByName(input.collabId, input.name)!
      })
    },

    updateMemberState(sessionId, input) {
      return tx(() => {
        const current = readMemberBySession(sessionId)
        if (current === undefined) return undefined
        if (input.lastError === undefined) {
          run(
            `UPDATE ${COLLAB_MEMBERS_TABLE} SET state = ?, updated_at = ? WHERE session_id = ?`,
            input.state,
            input.at,
            sessionId,
          )
        } else {
          run(
            `UPDATE ${COLLAB_MEMBERS_TABLE} SET state = ?, last_error = ?, updated_at = ? WHERE session_id = ?`,
            input.state,
            input.lastError,
            input.at,
            sessionId,
          )
        }
        return readMemberBySession(sessionId)
      })
    },

    updateMemberModel(collabId, name, model, at) {
      return tx(() => {
        const current = readMemberByName(collabId, name)
        if (current === undefined) throw new Error(`成员「${name}」不存在`)
        run(
          `UPDATE ${COLLAB_MEMBERS_TABLE} SET model_json = ?, updated_at = ? WHERE collab_id = ? AND name = ?`,
          JSON.stringify(model),
          at,
          collabId,
          name,
        )
        return readMemberByName(collabId, name)!
      })
    },

    updateMemberWorktree(collabId, name, worktreePath, at) {
      return tx(() => {
        const current = readMemberByName(collabId, name)
        if (current === undefined) return undefined
        run(
          `UPDATE ${COLLAB_MEMBERS_TABLE} SET worktree_path = ?, updated_at = ? WHERE collab_id = ? AND name = ?`,
          worktreePath,
          at,
          collabId,
          name,
        )
        return readMemberByName(collabId, name)
      })
    },

    bindMemberTask(collabId, name, taskId, at) {
      return tx(() => {
        const current = readMemberByName(collabId, name)
        if (current === undefined) return undefined
        if (taskId !== null) {
          const exists = get<{ id: string }>(
            `SELECT id FROM ${BOARD_TASKS_TABLE} WHERE collab_id = ? AND id = ?`,
            collabId,
            taskId,
          )
          if (exists === null) throw new Error(`任务「${taskId}」不存在`)
        }
        run(
          `UPDATE ${COLLAB_MEMBERS_TABLE} SET task_id = ?, updated_at = ? WHERE collab_id = ? AND name = ?`,
          taskId,
          at,
          collabId,
          name,
        )
        if (taskId !== null) {
          run(
            `UPDATE ${BOARD_TASKS_TABLE} SET owner = ?, status = CASE WHEN status = 'pending' THEN 'in_progress' ELSE status END, updated_at = ? WHERE collab_id = ? AND id = ?`,
            name,
            at,
            collabId,
            taskId,
          )
        }
        return readMemberByName(collabId, name)
      })
    },

    postMessage(input) {
      return tx(() => {
        const trimmed = input.content.trim()
        if (trimmed === '') throw new Error('留言板正文不能为空')
        const mentions = parseBoardMentions(trimmed)
        const nextRow = get<{ seq: number }>(
          `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM ${BOARD_MESSAGES_TABLE} WHERE collab_id = ?`,
          input.collabId,
        )
        const seq = nextRow?.seq ?? 1
        run(
          `INSERT INTO ${BOARD_MESSAGES_TABLE} (collab_id, seq, sender, content, mentions_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          input.collabId,
          seq,
          input.sender,
          trimmed,
          JSON.stringify(mentions),
          input.at,
        )
        run(
          `UPDATE ${COLLAB_MEMBERS_TABLE}
              SET last_post_seq = ?,
                  updated_at = ?
            WHERE collab_id = ? AND name = ?`,
          seq,
          input.at,
          input.collabId,
          input.sender,
        )
        return {
          collabId: input.collabId,
          seq,
          sender: input.sender,
          content: trimmed,
          mentions,
          createdAt: input.at,
        }
      })
    },

    getMessage(collabId, seq) {
      const row = get<MessageRow>(
        `SELECT * FROM ${BOARD_MESSAGES_TABLE} WHERE collab_id = ? AND seq = ?`,
        collabId,
        seq,
      )
      return row === null ? undefined : rowToMessage(row)
    },

    readMessages(collabId, opts) {
      const since = opts?.since ?? 0
      const limit = opts?.limit ?? 100
      return all<MessageRow>(
        `SELECT * FROM ${BOARD_MESSAGES_TABLE} WHERE collab_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
        collabId,
        since,
        limit,
      ).map(rowToMessage)
    },

    unreadMessages(sessionId) {
      const member = readMemberBySession(sessionId)
      if (member === undefined) return { messages: [], hasMention: false }
      return readUnread(member)
    },

    markRead(sessionId, seq) {
      return tx(() => {
        const current = readMemberBySession(sessionId)
        if (current === undefined) return undefined
        if (seq > current.readSeq) {
          run(
            `UPDATE ${COLLAB_MEMBERS_TABLE} SET read_seq = ?, updated_at = updated_at WHERE session_id = ?`,
            seq,
            sessionId,
          )
        }
        return readMemberBySession(sessionId)
      })
    },

    consumeBoard(sessionId, opts): ConsumeBoardResult {
      return tx(() => {
        const member = readMemberBySession(sessionId)
        if (member === undefined) return { messages: [], entryIds: [], hasMention: false }
        const { messages, hasMention } = readUnread(member)
        if (messages.length === 0) {
          // 请求发出前失败时（尚无 assistant/tool-call/tool-result/summary 后继条目），若末尾已有未响应的 @mention
          // `agent-message`，显式 re-wake 时仍须返回 hasMention=true 以便重试发送，不重复写 entries。
          const lastHandledId = get<{ maxId: number }>(
            `SELECT COALESCE(MAX(id), 0) AS maxId FROM ${ENTRIES_TABLE}
              WHERE session = ? AND kind IN ('assistant', 'tool-call', 'tool-result', 'summary')`,
            sessionId,
          )?.maxId ?? 0
          const trailing = all<{ payload: string | null }>(
            `SELECT payload FROM ${ENTRIES_TABLE}
              WHERE session = ? AND id > ? AND kind = 'agent-message'
              ORDER BY id ASC`,
            sessionId,
            lastHandledId,
          )
          const pendingRetryMention = trailing.some(row => {
            if (row.payload === null) return false
            try {
              const parsed = JSON.parse(row.payload) as { collabId?: string; seq?: number }
              if (typeof parsed.collabId !== 'string' || typeof parsed.seq !== 'number') return false
              const msgRow = get<MessageRow>(
                `SELECT * FROM ${BOARD_MESSAGES_TABLE} WHERE collab_id = ? AND seq = ?`,
                parsed.collabId,
                parsed.seq,
              )
              if (msgRow === null) return false
              const mentions = JSON.parse(msgRow.mentions_json) as readonly string[]
              return mentionsMember(mentions, member.name)
            } catch {
              return false
            }
          })
          return { messages: [], entryIds: [], hasMention: pendingRetryMention }
        }
        if (!opts.includeUnmentioned && !hasMention) {
          return { messages: [], entryIds: [], hasMention: false }
        }
        ensureSessionRow(sessionId, opts.at, member.name === 'coordinator' ? 'user' : 'worker')
        const insertEntry = db.query<never, Record<string, Param>>(
          `INSERT INTO ${ENTRIES_TABLE} (id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source)
           VALUES ($id, $session, $turn, $kind, $contentKind, $contentText, $contentBlob, $payload, $at, $source)`,
        )
        const entryIds: RecordId[] = []
        let maxSeq = member.readSeq
        for (const msg of messages) {
          if (msg.seq > maxSeq) maxSeq = msg.seq
          if (msg.sender === member.name) continue
          const existing = get<{ id: number }>(
            `SELECT id FROM ${ENTRIES_TABLE}
              WHERE session = ? AND kind = 'agent-message'
                AND json_extract(payload, '$.collabId') = ?
                AND json_extract(payload, '$.seq') = ?`,
            sessionId,
            msg.collabId,
            msg.seq,
          )
          if (existing !== null) continue
          const senderMember = readMemberByName(msg.collabId, msg.sender)
          const sourceSession = senderMember?.sessionId ?? msg.collabId
          ensureSessionRow(sourceSession, msg.createdAt, senderMember !== undefined && senderMember.name !== 'coordinator' ? 'worker' : 'user')
          const id = ids.next()
          const payload: BoardDeliveryPayload = {
            collabId: msg.collabId,
            seq: msg.seq,
            sender: msg.sender,
          }
          insertEntry.run(
            entryParamsOf(id, sessionId, {
              kind: 'agent-message',
              content: { text: '' },
              payload,
              source: sourceSession,
              at: opts.at,
            }),
          )
          entryIds.push(id)
        }
        run(
          `UPDATE ${COLLAB_MEMBERS_TABLE} SET read_seq = CASE WHEN read_seq < ? THEN ? ELSE read_seq END WHERE session_id = ?`,
          maxSeq,
          maxSeq,
          sessionId,
        )
        return { messages, entryIds, hasMention }
      })
    },

    listTasks: readTaskRows,

    mutateTasks(collabId, mutation, at) {
      return tx(() => {
        if (mutation.op === 'clear') {
          run(`DELETE FROM ${BOARD_TASKS_TABLE} WHERE collab_id = ?`, collabId)
          run(`UPDATE ${COLLAB_MEMBERS_TABLE} SET task_id = NULL, updated_at = ? WHERE collab_id = ?`, at, collabId)
          return []
        }

        const existing = readTaskRows(collabId)
        if (mutation.op === 'create') {
          const existingIds = new Set(existing.map(t => t.id))
          for (const item of mutation.tasks) {
            if (existingIds.has(item.id)) {
              throw new Error(`任务「${item.id}」已存在，请改用 tasks update 更新`)
            }
          }
          const created: BoardTask[] = mutation.tasks.map(item => {
            if (item.owner === 'all') throw new Error('任务负责人不能为 all')
            return {
              id: item.id.trim(),
              collabId,
              title: item.title,
              dependsOn: [...(item.dependsOn ?? [])],
              ...(item.owner === undefined ? {} : { owner: item.owner }),
              status: item.status ?? 'pending',
              ...(item.note === undefined ? {} : { note: item.note }),
              updatedAt: at,
            }
          })
          const candidate = [...existing, ...created]
          const check = validateBoardTasks(candidate)
          if (!check.ok) {
            throw new Error(`任务看板校验失败：${check.issues.map(i => i.message).join('；')}`)
          }
          for (const task of created) {
            run(
              `INSERT INTO ${BOARD_TASKS_TABLE} (id, collab_id, title, depends_on_json, owner, status, note, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              task.id,
              collabId,
              task.title,
              JSON.stringify(task.dependsOn),
              task.owner ?? null,
              task.status,
              task.note ?? null,
              at,
            )
          }
          return readTaskRows(collabId)
        }

        // mutation.op === 'update'
        const patch = mutation.task
        const target = existing.find(t => t.id === patch.id)
        if (target === undefined) {
          throw new Error(`任务「${patch.id}」不存在，无法更新`)
        }
        if (patch.owner === 'all') throw new Error('任务负责人不能为 all')
        const nextOwner = patch.owner === null ? undefined : patch.owner ?? target.owner
        const nextNote = patch.note === null ? undefined : patch.note ?? target.note
        const updated: BoardTask = {
          id: target.id,
          collabId,
          title: patch.title ?? target.title,
          dependsOn: patch.dependsOn === undefined ? target.dependsOn : [...patch.dependsOn],
          ...(nextOwner === undefined ? {} : { owner: nextOwner }),
          status: patch.status ?? target.status,
          ...(nextNote === undefined ? {} : { note: nextNote }),
          updatedAt: at,
        }
        const candidate = existing.map(t => (t.id === updated.id ? updated : t))
        const check = validateBoardTasks(candidate)
        if (!check.ok) {
          throw new Error(`任务看板校验失败：${check.issues.map(i => i.message).join('；')}`)
        }
        run(
          `UPDATE ${BOARD_TASKS_TABLE}
              SET title = ?, depends_on_json = ?, owner = ?, status = ?, note = ?, updated_at = ?
            WHERE collab_id = ? AND id = ?`,
          updated.title,
          JSON.stringify(updated.dependsOn),
          updated.owner ?? null,
          updated.status,
          updated.note ?? null,
          at,
          collabId,
          updated.id,
        )
        return readTaskRows(collabId)
      })
    },
  }
}
