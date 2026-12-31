/**
 * 记录库会话门面：会话显式建行与 `sessions.kind`、工作区一次性锚定、
 * 目录列表/前缀解析、归档根状态，以及标题与模型元数据维护。
 */

import { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ModelChoice,
  ResumeCandidate,
  ResumeResolution,
  SessionId,
  SessionKind,
  SessionQuery,
  SessionSummary,
  Timestamp,
} from '@magic/protocol'
import {
  SESSIONS_TABLE,
  SESSION_WORKSPACE_COLUMN,
  assertCurrentSchema,
  type NamedParams,
} from './schema.ts'
import {
  DATABASE_FILE,
  DEFAULT_BUSY_TIMEOUT_MS,
  assertPlainDataDir,
  assertSessionId,
  escapeLikePrefix,
  sessionSelect,
  summaryOf,
  type SessionRow,
} from './store-helpers.ts'

export type SessionStore = {
  createSession(session: SessionId, at: number, kind?: SessionKind): void
  sessionKind(session: SessionId): SessionKind | undefined
  anchorSessionWorkspace(session: SessionId, workspace: readonly string[]): void
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  readSessionSummary(session: SessionId): SessionSummary | undefined
  hasSession(session: SessionId): boolean
  resolveSession(query: string): ResumeResolution
  isSessionArchived(session: SessionId): boolean
  setSessionArchived(session: SessionId, archived: boolean): void
  latestSession(): SessionId | undefined
  setSessionTitle(session: SessionId, title: string, at: Timestamp): void
  setSessionModel(session: SessionId, model: string, provider: string | undefined, choice?: ModelChoice): void
}

/** `magic doctor` 等只读体检只读单项元数据，不创建目录、库或执行者。 */
export function readSessionSummary(
  dataDir: string,
  session: SessionId,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
): SessionSummary | undefined {
  assertSessionId(session)
  const path = join(assertPlainDataDir(dataDir), DATABASE_FILE)
  try { statSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const db = new Database(path, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    assertCurrentSchema(db, path)
    const row = db.query<SessionRow, [string]>(sessionSelect('WHERE s.id=?')).get(session)
    return row === null ? undefined : summaryOf(row)
  } finally { db.close() }
}

function buildSessionListWhere(query: SessionQuery): { where: string; params: NamedParams } {
  const clauses: string[] = []
  const params: NamedParams = {}
  if (query.archived !== undefined) {
    clauses.push('COALESCE(root.archived, s.archived)=$archived')
    params.$archived = Number(query.archived)
  }
  if (query.workspace !== undefined) {
    clauses.push('s.workspace=$workspace')
    params.$workspace = JSON.stringify(query.workspace)
  }
  if (query.ids !== undefined) {
    clauses.push(`s.id IN (${query.ids.map((id, index) => {
      const key = `$id${index}`
      params[key] = id
      return key
    }).join(',')})`)
  }
  if (query.kinds !== undefined) {
    clauses.push(`s.kind IN (${query.kinds.map((kind, index) => {
      const key = `$kind${index}`
      params[key] = kind
      return key
    }).join(',')})`)
  }
  return {
    where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`,
    params,
  }
}

function matchedResolution(query: string, row: SessionRow): ResumeResolution {
  return {
    status: 'matched',
    query,
    session: row.id,
    archived: row.archived === 1,
    ...(row.title === null ? {} : { title: row.title }),
  }
}

function resolvePrefixRows(query: string, rawRows: readonly SessionRow[]): ResumeResolution {
  const seen = new Set<string>()
  const uniqueRows: SessionRow[] = []
  for (const row of rawRows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    uniqueRows.push(row)
  }

  if (uniqueRows.length === 0) return { status: 'missing', query }
  if (uniqueRows.length === 1) return matchedResolution(query, uniqueRows[0]!)

  const candidates: ResumeCandidate[] = uniqueRows.slice(0, 5).map((row) => ({
    id: row.id,
    at: row.at,
    archived: row.archived === 1,
    ...(row.title === null ? {} : { title: row.title }),
  }))
  return { status: 'ambiguous', query, candidates }
}

function prepareSessionStatements(db: Database) {
  return {
    createSessionRow: db.query<never, [string, number, SessionKind]>(
      `INSERT INTO ${SESSIONS_TABLE} (id, at, kind) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ),
    selectSessionKind: db.query<{ kind: SessionKind }, [string]>(
      `SELECT kind FROM ${SESSIONS_TABLE} WHERE id = ?`,
    ),
    anchorWorkspace: db.query<never, [string, string]>(
      `UPDATE ${SESSIONS_TABLE} SET ${SESSION_WORKSPACE_COLUMN} = ? WHERE id = ? AND ${SESSION_WORKSPACE_COLUMN} IS NULL`,
    ),
    selectSessionExists: db.query<{ one: number }, [string]>(
      `SELECT 1 AS one FROM ${SESSIONS_TABLE} WHERE id = ? LIMIT 1`,
    ),
    selectSessionById: db.query<SessionRow, [string]>(sessionSelect('WHERE s.id = ?')),
    selectSessionsByPrefix: db.query<SessionRow, [string]>(
      `${sessionSelect("WHERE s.id LIKE ? ESCAPE '\\'")} LIMIT 12`,
    ),
    selectLatest: db.query<{ id: string }, []>(
      `${sessionSelect("WHERE COALESCE(root.archived, s.archived)=0 AND s.kind='user'")} LIMIT 1`,
    ),
    selectArchiveRoot: db.query<{ id: string; archived: number }, [string]>(`
      SELECT COALESCE(root.id, s.id) AS id, COALESCE(root.archived, s.archived) AS archived
      FROM ${SESSIONS_TABLE} s
      LEFT JOIN collab_members member ON member.session_id=s.id
      LEFT JOIN ${SESSIONS_TABLE} root ON root.id=member.collab_id
      WHERE s.id=?`),
    updateArchived: db.query<never, [number, string]>(`UPDATE ${SESSIONS_TABLE} SET archived=? WHERE id=?`),
    // 改名：有行即就地更新，没行即用调用方给出的时间戳建行（记录域不自行取时钟）。
    upsertTitle: db.query<never, [string, number, string]>(
      `INSERT INTO ${SESSIONS_TABLE} (id, at, title) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title`,
    ),
    // 会话模型只更新已存在会话行，绝不为未建会话隐式 UPSERT 空壳。
    updateModel: db.query<never, [string, string | null, ModelChoice | null, string]>(
      `UPDATE ${SESSIONS_TABLE} SET model = ?, model_provider = ?, model_choice = ? WHERE id = ?`,
    ),
  }
}

export function createSessionStore(db: Database): SessionStore {
  const stmts = prepareSessionStatements(db)
  const setSessionArchivedTx = db.transaction((session: SessionId, archived: boolean): void => {
    const root = stmts.selectArchiveRoot.get(session)
    if (root === null) throw new Error('会话不存在，无法整理')
    if (root.archived !== Number(archived)) stmts.updateArchived.run(Number(archived), root.id)
  })

  return {
    createSession(session, at, kind = 'user') {
      assertSessionId(session)
      stmts.createSessionRow.run(session, at, kind)
    },
    sessionKind(session) {
      assertSessionId(session)
      return stmts.selectSessionKind.get(session)?.kind
    },
    anchorSessionWorkspace(session, workspace) {
      assertSessionId(session)
      stmts.anchorWorkspace.run(JSON.stringify(workspace), session)
    },
    async listSessions(query: SessionQuery = {}): Promise<readonly SessionSummary[]> {
      if (query.ids?.length === 0 || query.kinds?.length === 0) return []
      const { where, params } = buildSessionListWhere(query)
      return db.query<SessionRow, [NamedParams]>(sessionSelect(where)).all(params).map(summaryOf)
    },
    readSessionSummary(session) {
      assertSessionId(session)
      const row = stmts.selectSessionById.get(session)
      return row === null ? undefined : summaryOf(row)
    },
    hasSession(session) {
      return stmts.selectSessionExists.get(session) !== null
    },
    resolveSession(query) {
      const trimmed = query.trim()
      if (trimmed === '') return { status: 'missing', query }

      const exact = stmts.selectSessionById.get(trimmed)
      if (exact !== null) return matchedResolution(trimmed, exact)

      return resolvePrefixRows(trimmed, stmts.selectSessionsByPrefix.all(`${escapeLikePrefix(trimmed)}%`))
    },
    isSessionArchived(session) {
      return stmts.selectArchiveRoot.get(session)?.archived === 1
    },
    setSessionArchived(session, archived) {
      setSessionArchivedTx.immediate(session, archived)
    },
    latestSession() {
      return stmts.selectLatest.get()?.id
    },
    setSessionTitle(session, title, at) {
      assertSessionId(session)
      stmts.upsertTitle.run(session, at, title)
    },
    setSessionModel(session, model, provider, choice) {
      assertSessionId(session)
      stmts.updateModel.run(model, provider ?? null, choice ?? null, session)
    },
  }
}
