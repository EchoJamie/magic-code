/**
 * /goal 外部观测监工的持久层——目标状态与判决轨迹（会话级）。
 *
 * 设计纪律（锚定 v1.6/v1.7）：
 * - **独立于对话条目流**——goal 事实不落 entries、不进执行者上下文（不变量 10：
 *   目标不注入执行者上下文）；持久层走独立两表（`goal_state` / `goal_verdicts`）。
 * - **判决记录只存轨迹**：done / needs-you 的归类在机制侧（判决器只出两态）。
 * - **换目标＝旧判决一并失效**：`setGoal` 清空该会话的判决轨迹（旧记录对新目标
 *   无轨迹意义）；`clearGoal` 同语义并解除目标。
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import type { GoalObject, GoalStatus, GoalVerdict, SessionId } from '@magic/protocol'
import type { GoalStore } from '@magic/agent-core'
import { GOAL_TABLE, GOAL_VERDICTS_TABLE } from './schema.ts'

/** /goal 持久面——目标状态与判决轨迹的读写（engine 唯一写者的组成部分）。 */
export type GoalRecords = GoalStore

export function createGoalRecords(db: Database): GoalRecords {
  type Binding = SQLQueryBindings
  const get = <T>(sql: string, ...args: Binding[]): T | undefined => db.query<T, Binding[]>(sql).get(...args) ?? undefined
  const all = <T>(sql: string, ...args: Binding[]): T[] => db.query<T, Binding[]>(sql).all(...args)
  const run = (sql: string, ...args: Binding[]) => db.query(sql).run(...args)

  function verdictRowOf(row: { at: number; verdict: string; cause: string | null; reason: string }): GoalVerdict {
    return {
      at: row.at,
      verdict: row.verdict as GoalVerdict['verdict'],
      ...(row.cause === null ? {} : { cause: row.cause as GoalVerdict['cause'] }),
      reason: row.reason,
    }
  }

  function readGoalRow(session: SessionId): GoalObject | null {
    const row = get<{ text: string; set_at: number; status: GoalStatus; elapsed_ms: number; active_since: number | null }>(
      `SELECT text, set_at, status, elapsed_ms, active_since FROM ${GOAL_TABLE} WHERE session = ?`,
      session,
    )
    return row === undefined ? null : {
      text: row.text,
      setAt: row.set_at,
      status: row.status,
      elapsedMs: row.elapsed_ms,
      activeSince: row.active_since,
    }
  }

  return {
    getGoal: readGoalRow,
    setGoal(session, goal) {
      const status = goal.status ?? 'active'
      const elapsedMs = goal.elapsedMs ?? 0
      const activeSince = goal.activeSince !== undefined ? goal.activeSince : (status === 'active' ? goal.setAt : null)
      db.transaction(() => {
        run(
          `INSERT INTO ${GOAL_TABLE} (session, text, set_at, status, elapsed_ms, active_since) VALUES (?,?,?,?,?,?)
           ON CONFLICT(session) DO UPDATE SET
             text = excluded.text,
             set_at = excluded.set_at,
             status = excluded.status,
             elapsed_ms = excluded.elapsed_ms,
             active_since = excluded.active_since`,
          session, goal.text, goal.setAt, status, elapsedMs, activeSince,
        )
        run(`DELETE FROM ${GOAL_VERDICTS_TABLE} WHERE session = ?`, session)
      }).immediate()
    },
    pauseGoal(session, at) {
      return db.transaction(() => {
        const current = readGoalRow(session)
        if (current === null || current.status !== 'active') return current
        const elapsedMs = current.elapsedMs + Math.max(0, at - (current.activeSince ?? at))
        const updated: GoalObject = { ...current, status: 'paused', elapsedMs, activeSince: null }
        run(`UPDATE ${GOAL_TABLE} SET status = 'paused', elapsed_ms = ?, active_since = NULL WHERE session = ?`, elapsedMs, session)
        return updated
      }).immediate()
    },
    resumeGoal(session, at) {
      return db.transaction(() => {
        const current = readGoalRow(session)
        if (current === null || current.status !== 'paused') return current
        const updated: GoalObject = { ...current, status: 'active', activeSince: at }
        run(`UPDATE ${GOAL_TABLE} SET status = 'active', active_since = ? WHERE session = ?`, at, session)
        return updated
      }).immediate()
    },
    finishGoal(session, at) {
      return db.transaction(() => {
        const current = readGoalRow(session)
        if (current === null || current.status === 'done') return current
        const elapsedMs = current.status === 'active'
          ? current.elapsedMs + Math.max(0, at - (current.activeSince ?? at))
          : current.elapsedMs
        const updated: GoalObject = { ...current, status: 'done', elapsedMs, activeSince: null }
        run(`UPDATE ${GOAL_TABLE} SET status = 'done', elapsed_ms = ?, active_since = NULL WHERE session = ?`, elapsedMs, session)
        return updated
      }).immediate()
    },
    clearGoal(session) {
      db.transaction(() => {
        run(`DELETE FROM ${GOAL_TABLE} WHERE session = ?`, session)
        run(`DELETE FROM ${GOAL_VERDICTS_TABLE} WHERE session = ?`, session)
      }).immediate()
    },
    appendVerdict(session, verdict) {
      run(`INSERT INTO ${GOAL_VERDICTS_TABLE} (session, at, verdict, cause, reason) VALUES (?,?,?,?,?)`,
        session, verdict.at, verdict.verdict, verdict.cause ?? null, verdict.reason)
    },
    verdictsSince(session, sinceAt) {
      return all<{ at: number; verdict: string; cause: string | null; reason: string }>(
        `SELECT at, verdict, cause, reason FROM ${GOAL_VERDICTS_TABLE} WHERE session = ? AND at >= ? ORDER BY id ASC`,
        session, sinceAt,
      ).map(verdictRowOf)
    },
  }
}
