/**
 * 记录库共享基础设施：常量、入参守卫、会话行映射、keyset 分页与首次写建行辅助。
 */

import type { Database } from 'bun:sqlite'
import type { ModelChoice, SessionId, SessionSummary, Timestamp } from '@magic/protocol'
import { ENTRIES_TABLE, SESSIONS_TABLE, SESSION_WORKSPACE_COLUMN } from './schema.ts'

/** 库文件名——`<dataDir>/records.db`。 */
export const DATABASE_FILE = 'records.db'

/** 写等待缺省毫秒数（WAL 多连接并发下避免瞬时 SQLITE_BUSY 直接失败）。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000

/**
 * 分页读的块大小——采用 keyset 分页（按 id 推进）而非活游标：
 * `bun:sqlite` 的 `.iterate()` 在迭代期间独占连接，而读日志与写日志共用同一连接，
 * 块读每块一条语句、取完即释放连接，同时将长会话读取内存固定在常数级。
 */
export const READ_CHUNK = 512

/** `sessions` 查询结果行（`title` / `workspace` / 模型列可空，缺席时不在摘要中输出键）。 */
export type SessionRow = {
  readonly id: string
  readonly at: number
  readonly title: string | null
  readonly workspace: string | null
  readonly archived: number
  readonly model: string | null
  readonly model_provider: string | null
  readonly model_choice: ModelChoice | null
}

/** 在当前工作区视图下保证会话行存在（`ON CONFLICT DO NOTHING` 保持工作区一次性锚定）。 */
export type EnsureSession = (session: SessionId, at: Timestamp) => void

export function createEnsureSession(db: Database, workspaceColumn: string): EnsureSession {
  const stmt = db.query<never, [string, number, string]>(
    `INSERT INTO ${SESSIONS_TABLE} (id, at, ${SESSION_WORKSPACE_COLUMN}) VALUES (?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
  )
  return (session, at) => {
    stmt.run(session, at, workspaceColumn)
  }
}

/**
 * 会话查询共用同一排序（`at` 降序、同刻按 `id` 升序），保证 `listSessions` 与 `latestSession`
 * 的落点一致；协作成员的 `archived` 状态从协作根会话派生。
 */
export function sessionSelect(where = ''): string {
  return `SELECT s.id, COALESCE((SELECT MAX(e.at) FROM ${ENTRIES_TABLE} e WHERE e.session=s.id), s.at) AS at,
    s.title, s.workspace, COALESCE(root.archived, s.archived) AS archived, s.model, s.model_provider, s.model_choice
    FROM ${SESSIONS_TABLE} s
    LEFT JOIN collab_members member ON member.session_id=s.id
    LEFT JOIN ${SESSIONS_TABLE} root ON root.id=member.collab_id
    ${where} ORDER BY at DESC, s.id ASC`
}

export function escapeLikePrefix(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/** 工作区列按 JSON 落盘，读回规范化根列表。 */
export function parseWorkspace(column: string): readonly string[] {
  return JSON.parse(column) as readonly string[]
}

/** 行 → 摘要：可空列为 `null` 时省略对应键，避免「缺席」与空值混淆。 */
export function summaryOf(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    at: row.at,
    archived: row.archived === 1,
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.workspace === null ? {} : { workspace: parseWorkspace(row.workspace) }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.model_provider === null ? {} : { modelProvider: row.model_provider }),
    ...(row.model_choice === null ? {} : { modelChoice: row.model_choice }),
  }
}

/** keyset 分页——每块一条语句，块间让出事件循环，无活游标占锁。 */
export async function* paginate<Row extends { readonly id: number }, T>(
  fetch: (after: number) => readonly Row[],
  map: (row: Row) => T,
): AsyncGenerator<T> {
  let after = 0
  for (;;) {
    const rows = fetch(after)
    if (rows.length === 0) return
    for (const row of rows) yield map(row)

    const last = rows.at(-1)
    if (last === undefined || rows.length < READ_CHUNK) return
    after = last.id
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

/**
 * `dataDir` 只接受字面路径——前导 `~` 的展开归配置加载器（`expandHome`）。
 * 直接交给 fs/SQLite 会在 cwd 下静默创建名为 `~` 的错误目录，故此处显式拒绝。
 */
export function assertPlainDataDir(dataDir: string): string {
  if (dataDir.trim() === '') {
    throw new Error('dataDir 不得为空——数据落点须由配置加载器给出（技术方案 · 配置与密钥）')
  }
  if (dataDir === '~' || dataDir.startsWith('~/')) {
    throw new Error(
      `dataDir 含前导 \`~\`（${dataDir}）——记录库**不展开** \`~\`：展开归配置加载器` +
        `（@magic/protocol · expandHome），库只写字面路径。直通运行时库会静默落到 ` +
        `cwd 下的 \`~\` 目录（错误位置且不报错）——故此处拒绝。`,
    )
  }
  return dataDir
}

/** 会话 id 是事件分束的键——空串不是会话。 */
export function assertSessionId(session: SessionId): void {
  if (session === '') {
    throw new Error('session 不得为空——SessionId 是事件分束的键（技术方案 · 记录 · 信封）')
  }
}
