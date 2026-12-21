/**
 * 运行登记快照——宿主读写 `runs` 表的窄口，避免宿主直接触 SQLite。
 */
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRunRecords, type RunRecord } from './runs.ts'
import { isSqliteBusyError } from './schema.ts'
import { createRecordsStore, DATABASE_FILE, DEFAULT_BUSY_TIMEOUT_MS } from './store.ts'

/** 读一份运行快照（库不存在＝空）。 */
export function readRunsAt(dataDir: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): readonly RunRecord[] {
  const path = join(dataDir, DATABASE_FILE)
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    return createRunRecords(db).list()
  } catch (error) {
    if (isSqliteBusyError(error)) throw error
    // 旧 schema / 半建库：运行登记读不出来＝没有登记；真正的迁移由 createRecordsStore 引导。
    return []
  } finally { db.close() }
}

/** 以全量快照替换运行登记（库不存在则建库）。 */
export function replaceRunsAt(
  dataDir: string,
  records: readonly RunRecord[],
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
): void {
  // **写等待**要对齐执行者那一侧（5s）：运行登记的快照替换常撞上执行者装配期的长写，
  // 缺省 0 意味着锁冲突**当场失败**——管理者会因此把正在装配/运行的执行者当成
  // 「工作记录处理失败」收回（SIGTERM），误杀整轮工作。
  const store = createRecordsStore({ dataDir, workspace: [], busyTimeoutMs })
  try { store.runs.replaceAll(records) } finally { store.close() }
}
