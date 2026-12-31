/**
 * 记录库计划与恢复门面：`sessions.plan` O(1) 读写、在途恢复扫描与未处置输入失败提示。
 */

import type { Database } from 'bun:sqlite'
import type { Entry, KernelEvent, PlanSnapshot, SessionId } from '@magic/protocol'
import { scanForRecovery, type RecoveryScan } from './recovery.ts'
import { SESSIONS_TABLE } from './schema.ts'
import { assertSessionId } from './store-helpers.ts'

export type PlanRecoveryReaders = {
  readonly readEvents: (session: SessionId) => AsyncIterable<KernelEvent>
  readonly readEntries: (session: SessionId) => AsyncIterable<Entry>
}

export type PlanRecoveryStore = {
  readPlan(session: SessionId): PlanSnapshot
  writePlan(session: SessionId, snapshot: PlanSnapshot): void
  recoveryScan(session: SessionId): Promise<RecoveryScan>
  latestInputFailure(session: SessionId): string | undefined
}

export function createPlanRecoveryStore(
  db: Database,
  readers: PlanRecoveryReaders,
): PlanRecoveryStore {
  const selectSessionPlan = db.query<{ plan: string | null }, [string]>(
    `SELECT plan FROM ${SESSIONS_TABLE} WHERE id = ?`,
  )
  // 计划列只更新已存在会话行，绝不为未建会话隐式 UPSERT 空壳。
  const updatePlan = db.query<never, [string | null, string]>(
    `UPDATE ${SESSIONS_TABLE} SET plan = ? WHERE id = ?`,
  )
  // 失败前已经入队的后续消息即使执行成功，也不代表用户已处理这次失败。
  const selectUnaddressedFailures = db.query<{ reason: string }, [string]>(`
    SELECT DISTINCT reason FROM inputs
    WHERE session=?1 AND reason IS NOT NULL AND (
      state='pending' OR (state IN ('failed','rejected') AND COALESCE(failed_at, at) >=
        (SELECT COALESCE(MAX(at),0) FROM inputs WHERE session=?1 AND state IN ('consumed','included')))
    )`)

  return {
    readPlan(session) {
      assertSessionId(session)
      const row = selectSessionPlan.get(session)
      if (row === null || row.plan === null) return { entry: null, plan: null }
      return JSON.parse(row.plan) as PlanSnapshot
    },

    writePlan(session, snapshot) {
      assertSessionId(session)
      const encoded = snapshot.entry === null && snapshot.plan === null ? null : JSON.stringify(snapshot)
      updatePlan.run(encoded, session)
    },

    /**
     * 恢复扫描——分页读取事件与条目并交给纯函数 `scanForRecovery` 判定。
     * 先事件后条目：判据在事件侧（链引用），条目侧只补配对。
     */
    async recoveryScan(session) {
      const events: KernelEvent[] = []
      for await (const event of readers.readEvents(session)) events.push(event)

      const entries: Entry[] = []
      for await (const entry of readers.readEntries(session)) entries.push(entry)

      return scanForRecovery({ session, events, entries })
    },

    latestInputFailure(session) {
      const rows = selectUnaddressedFailures.all(session)
      return rows.map(row => row.reason).join('\n') || undefined
    },
  }
}
