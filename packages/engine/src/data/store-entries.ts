/**
 * 记录库条目门面：条目的原子追加（`BEGIN IMMEDIATE`）、范围/倒序/单条查询、
 * 历史存在性判定，以及全后缀形态的 LRU 增量记忆。
 */

import type { Database } from 'bun:sqlite'
import type { Entry, EntryRange, NewEntry, RecordId, SessionId } from '@magic/protocol'
import { assertEntryShape, entryOfRow, entryParamsOf, type EntryRow } from './entries.ts'
import type { IdSpace } from './ids.ts'
import { ENTRIES_TABLE, type NamedParams } from './schema.ts'
import {
  READ_CHUNK,
  assertSessionId,
  paginate,
  type EnsureSession,
} from './store-helpers.ts'

/**
 * 已解析条目的后缀记忆上限（LRU）：上下文重建与恢复扫描反复从某位置读到尾，
 * 条目只增不改且 id 单调，故按「起点 + MAX(id) 水位」缓存并增量续读；
 * 记忆段保留含 `continuation` 的全部行以便用纯索引 `MAX(id)` 校验，交回时再过滤。
 */
const ENTRY_MEMO_LIMIT = 8

type EntryMemo = {
  from: number
  maxId: number
  entries: Entry[]
}

export type EntriesStore = {
  appendEntry(session: SessionId, entry: NewEntry): RecordId
  readEntries(sessionId: SessionId, range?: EntryRange): AsyncIterable<Entry>
  readEntriesBack(sessionId: SessionId, before: RecordId | undefined, limit: number): readonly Entry[]
  readEntry(sessionId: SessionId, id: RecordId): Entry | undefined
  readLastEntryOfKind(sessionId: SessionId, kind: Entry['kind']): Entry | undefined
  hasEntries(session: SessionId): boolean
}

function prepareEntryStatements(db: Database) {
  return {
    insertEntry: db.query<never, [NamedParams]>(
      `INSERT INTO ${ENTRIES_TABLE}
         (id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source)
       VALUES ($id, $session, $turn, $kind, $contentKind, $contentText, $contentBlob, $payload, $at, $source)`,
    ),
    selectEntries: db.query<EntryRow, [string, number, number, number, number]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND id > ? AND id <= ? AND (? = 1 OR kind != 'continuation')
        ORDER BY id
        LIMIT ?`,
    ),
    // 倒序取最近一页，走同一个 `(session, id)` 索引，交回前再翻回记录序。
    selectEntriesBack: db.query<EntryRow, [string, number, number]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND id < ? AND kind != 'continuation'
        ORDER BY id DESC
        LIMIT ?`,
    ),
    selectEntryById: db.query<EntryRow, [string, number]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND id = ?`,
    ),
    selectLastEntryByKind: db.query<EntryRow, [string, string]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND kind = ?
        ORDER BY id DESC
        LIMIT 1`,
    ),
    maxEntryIdOf: db.query<{ id: number | null }, [string]>(
      `SELECT MAX(id) AS id FROM ${ENTRIES_TABLE} WHERE session = ?`,
    ),
    selectEntriesRaw: db.query<EntryRow, [string, number, number]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND id > ?
        ORDER BY id
        LIMIT ?`,
    ),
    // 含 continuation：压缩产物同样算作历史条目。
    selectAnyEntry: db.query<{ id: number }, [string]>(
      `SELECT id FROM ${ENTRIES_TABLE} WHERE session = ? LIMIT 1`,
    ),
  }
}

type EntryStatements = ReturnType<typeof prepareEntryStatements>

function keepEntryMemo(cache: Map<SessionId, EntryMemo>, session: SessionId, memo: EntryMemo): void {
  cache.delete(session)
  cache.set(session, memo)
  while (cache.size > ENTRY_MEMO_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** 全后缀形态（`to` 不限、不含辅助条目）的读——走水位记忆，Miss 时整段重建或接增量。 */
async function* readEntriesSuffix(
  stmts: EntryStatements,
  entryMemo: Map<SessionId, EntryMemo>,
  session: SessionId,
  floor: number,
): AsyncGenerator<Entry> {
  const live = stmts.maxEntryIdOf.get(session)?.id ?? 0
  const cached = entryMemo.get(session)
  const reusable = cached !== undefined && cached.from <= floor + 1 ? cached : undefined

  if (reusable !== undefined && reusable.maxId === live) {
    keepEntryMemo(entryMemo, session, reusable)
    for (const entry of reusable.entries) if (entry.id > floor && entry.kind !== 'continuation') yield entry
    return
  }

  // 可复用段必须连续续接，确保日后更早起点的读仍可直接命中同一缓存段。
  const entries = reusable === undefined ? [] : [...reusable.entries]
  let after = reusable === undefined ? floor : reusable.maxId
  for (;;) {
    const rows = stmts.selectEntriesRaw.all(session, after, READ_CHUNK)
    if (rows.length === 0) break
    for (const row of rows) entries.push(entryOfRow(row))
    const last = rows.at(-1)
    if (last === undefined || rows.length < READ_CHUNK) break
    after = last.id
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const maxId = Math.max(entries.at(-1)?.id ?? floor, floor)
  keepEntryMemo(entryMemo, session, {
    from: reusable === undefined ? floor + 1 : Math.min(reusable.from, floor + 1),
    maxId,
    entries,
  })
  for (const entry of entries) if (entry.id > floor && entry.kind !== 'continuation') yield entry
}

export function createEntriesStore(
  db: Database,
  ids: IdSpace,
  ensureSession: EnsureSession,
): EntriesStore {
  const stmts = prepareEntryStatements(db)
  const entryMemo = new Map<SessionId, EntryMemo>()

  // 一次写入＝一个事务：先确保会话行存在再落条目，避免半截写入留下孤儿行。
  const writeEntry = db.transaction((session: SessionId, entry: NewEntry, id: RecordId): void => {
    ensureSession(session, entry.at)
    stmts.insertEntry.run(entryParamsOf(id, session, entry))
  })

  return {
    appendEntry(session, entry) {
      if (entry.kind === 'agent-message') throw new Error('agent-message references must be appended through collaboration send/consume')
      assertEntryShape(entry) // 形态硬闸在取号之前，不合法条目不消耗编号
      const id = ids.next()
      // 使用 BEGIN IMMEDIATE 获取写锁，避免在 WAL 模式下先读后写升级触发跳过 busy_timeout 的 SQLITE_BUSY。
      writeEntry.immediate(session, entry, id)
      return id
    },

    readEntries(sessionId, range) {
      assertSessionId(sessionId)
      const floor = range?.from === undefined ? 0 : range.from - 1
      const ceiling = range?.to ?? Number.MAX_SAFE_INTEGER

      if (range?.to === undefined && range?.auxiliary !== true) {
        return readEntriesSuffix(stmts, entryMemo, sessionId, floor)
      }

      return paginate(
        (after) => stmts.selectEntries.all(sessionId, Math.max(after, floor), ceiling, range?.auxiliary === true ? 1 : 0, READ_CHUNK),
        entryOfRow,
      )
    },

    readEntriesBack(sessionId, before, limit) {
      assertSessionId(sessionId)
      const ceiling = before ?? Number.MAX_SAFE_INTEGER
      const rows = limit <= 0 ? [] : stmts.selectEntriesBack.all(sessionId, ceiling, limit)
      return rows.reverse().map(entryOfRow)
    },

    readEntry(sessionId, id) {
      assertSessionId(sessionId)
      const row = stmts.selectEntryById.get(sessionId, id)
      return row === null ? undefined : entryOfRow(row)
    },

    readLastEntryOfKind(sessionId, kind) {
      assertSessionId(sessionId)
      const row = stmts.selectLastEntryByKind.get(sessionId, kind)
      return row === null ? undefined : entryOfRow(row)
    },

    hasEntries(session) {
      assertSessionId(session)
      return stmts.selectAnyEntry.get(session) !== null
    },
  }
}
