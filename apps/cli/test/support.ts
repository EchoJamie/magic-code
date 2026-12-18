/** 直读测试记录库（`records.db`）的轻量只读观察面；供 `ui/scenarios.ts` 与 E2E 测试共用。 */

import { Database } from 'bun:sqlite'

export type RawEntry = {
  readonly id: number
  readonly session: string
  readonly kind: string
  readonly content_kind: string
  readonly content_text: string | null
  readonly content_blob: string | null
  readonly payload: string | null
  readonly at: number
}

export type RawEvent = {
  readonly id: number
  readonly session: string | null
  readonly turn: number | null
  readonly at: number
  readonly kind: string
  readonly data: string
}

export type RawDatabase = {
  readonly sessions: readonly {
    readonly id: string
    readonly at: number
    readonly title: string | null
    readonly workspace: string | null
  }[]
  readonly entries: readonly RawEntry[]
  readonly events: readonly RawEvent[]
  close(): void
}

export function readDatabase(databasePath: string): RawDatabase {
  const db = new Database(databasePath, { readonly: true })
  return {
    sessions: db
      .query<{ id: string; at: number; title: string | null; workspace: string | null }, []>(
        'SELECT id, at, title, workspace FROM sessions ORDER BY at',
      )
      .all(),
    entries: db
      .query<RawEntry, []>(
        `SELECT id, session, kind, content_kind, content_text, content_blob, payload, at
           FROM entries ORDER BY id`,
      )
      .all(),
    events: db
      .query<RawEvent, []>('SELECT id, session, turn_id AS turn, at, kind, data FROM events ORDER BY id')
      .all(),
    close: () => db.close(),
  }
}
