/**
 * 记录库轮次与步门面：`turns` / `steps` 生命周期写入，以及协作成员耗时聚合查询。
 */

import type { Database } from 'bun:sqlite'
import type {
  SessionId,
  StepId,
  StepIdentity,
  StepStatus,
  Timestamp,
  TurnId,
  TurnStatus,
} from '@magic/protocol'
import { COLLAB_MEMBERS_TABLE, STEPS_TABLE, TURNS_TABLE } from './schema.ts'
import type { EnsureSession } from './store-helpers.ts'

export type MemberTiming = {
  elapsedMs: number
  activeSince: number | null
}

export type TurnsStore = {
  allocateTurn(session: SessionId, at: Timestamp, after?: TurnId): TurnId
  endTurn(session: SessionId, turn: TurnId, status: TurnStatus, at: Timestamp): void
  beginStep(session: SessionId, turn: TurnId, at: Timestamp, identity?: StepIdentity): StepId
  endStep(session: SessionId, turn: TurnId, step: StepId, status: StepStatus, at: Timestamp, identity?: StepIdentity): void
  readMemberTimings(root: SessionId): ReadonlyMap<SessionId, MemberTiming>
}

function prepareTurnStatements(db: Database) {
  return {
    // `turns.seq` 按会话递增，`turns.id` 是全局主键；事件与条目引用 `id`。
    maxTurnSeq: db.query<{ seq: number }, [string]>(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM ${TURNS_TABLE} WHERE session = ?`,
    ),
    insertTurn: db.query<never, [string, number, number, number]>(
      `INSERT INTO ${TURNS_TABLE} (session, id, seq, status, started_at)
       VALUES (?, ?, ?, 'running', ?)`,
    ),
    finishTurn: db.query<never, [string, number, string, number]>(
      `UPDATE ${TURNS_TABLE} SET status = ?, ended_at = ?
        WHERE session = ? AND id = ? AND ended_at IS NULL`,
    ),
    memberTimings: db.query<{ session: string; elapsedMs: number; activeSince: number | null }, [string]>(
      `SELECT session, TOTAL(ended_at - started_at) AS elapsedMs,
              MAX(started_at) FILTER (WHERE ended_at IS NULL) AS activeSince
         FROM ${TURNS_TABLE}
        WHERE session IN (SELECT session_id FROM ${COLLAB_MEMBERS_TABLE} WHERE collab_id = ?)
        GROUP BY session`,
    ),
    maxStepSeq: db.query<{ seq: number }, [string, number]>(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM ${STEPS_TABLE} WHERE session = ? AND turn = ?`,
    ),
    insertStep: db.query<never, [string, number, number, number, number, string | null, string | null]>(
      `INSERT INTO ${STEPS_TABLE} (session, turn, id, seq, status, started_at, provider, model)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    ),
    finishStep: db.query<never, [string, number, string | null, string | null, string, number, number]>(
      `UPDATE ${STEPS_TABLE}
          SET status = ?, ended_at = ?, provider = COALESCE(?, provider), model = COALESCE(?, model)
        WHERE session = ? AND turn = ? AND id = ? AND ended_at IS NULL`,
    ),
  }
}

export function createTurnsStore(db: Database, ensureSession: EnsureSession): TurnsStore {
  const stmts = prepareTurnStatements(db)

  return {
    allocateTurn(session, at, after) {
      ensureSession(session, at)
      const seq = Math.max(stmts.maxTurnSeq.get(session)?.seq ?? 0, after ?? 0) + 1
      stmts.insertTurn.run(session, seq, seq, at)
      return seq
    },

    endTurn(session, turn, status, at) {
      stmts.finishTurn.run(status, at, session, turn)
    },

    beginStep(session, turn, at, identity) {
      const id = (stmts.maxStepSeq.get(session, turn)?.seq ?? 0) + 1
      stmts.insertStep.run(session, turn, id, id, at, identity?.provider ?? null, identity?.model ?? null)
      return id
    },

    endStep(session, turn, step, status, at, identity) {
      stmts.finishStep.run(status, at, identity?.provider ?? null, identity?.model ?? null, session, turn, step)
    },

    readMemberTimings(root) {
      return new Map(stmts.memberTimings.all(root).map(row => [row.session, row]))
    },
  }
}
