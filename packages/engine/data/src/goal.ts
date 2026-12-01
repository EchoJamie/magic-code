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
import type { GoalObject, GoalVerdict, SessionId } from '@magic/contracts'
import { GOAL_TABLE, GOAL_VERDICTS_TABLE } from './schema.ts'

/** /goal 持久面——目标状态与判决轨迹的读写（engine 唯一写者的组成部分）。 */
export type GoalRecords = {
  /** 当前目标（未设置＝null）。 */
  getGoal(session: SessionId): GoalObject | null
  /** 设置（或换）目标——旧判决轨迹一并清空（换目标同 clear 的轨迹语义）。 */
  setGoal(session: SessionId, goal: GoalObject): void
  /** 解除目标模式——goal 清除、判决记录一并清空。 */
  clearGoal(session: SessionId): void
  /** 追加一条判决（轨迹账——轨迹判与「无进展退出」的输入）。 */
  appendVerdict(session: SessionId, verdict: GoalVerdict): void
  /** 目标设置以来的判决轨迹（时间正序；`sinceAt` 给 goal 的 setAt）。 */
  verdictsSince(session: SessionId, sinceAt: number): readonly GoalVerdict[]
}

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

  return {
    getGoal(session) {
      const row = get<{ text: string; set_at: number }>(`SELECT text, set_at FROM ${GOAL_TABLE} WHERE session = ?`, session)
      return row === undefined ? null : { text: row.text, setAt: row.set_at }
    },
    setGoal(session, goal) {
      db.transaction(() => {
        run(`INSERT INTO ${GOAL_TABLE} (session, text, set_at) VALUES (?,?,?)
             ON CONFLICT(session) DO UPDATE SET text = excluded.text, set_at = excluded.set_at`, session, goal.text, goal.setAt)
        run(`DELETE FROM ${GOAL_VERDICTS_TABLE} WHERE session = ?`, session)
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
