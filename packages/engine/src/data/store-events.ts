/**
 * 记录库事件门面：事件原子落库（`BEGIN IMMEDIATE`）、非建会话事件过滤，
 * 以及按会话分页、单条与按类型取最新查询。
 */

import type { Database } from 'bun:sqlite'
import type { EventKind, KernelEvent, RecordId, SessionId } from '@magic/protocol'
import { eventOfRow, eventParamsOf, isTransientEvent, type EventRow } from './events.ts'
import { EVENTS_TABLE, SESSIONS_TABLE, type NamedParams } from './schema.ts'
import {
  READ_CHUNK,
  assertSessionId,
  paginate,
  type EnsureSession,
} from './store-helpers.ts'

/** 不得隐式创建会话行的事件种类：错误、切模、本地指令与启停态只落入已存在会话。 */
export const NON_CREATING_EVENT_KINDS: ReadonlySet<EventKind> = new Set([
  'error',
  'model.switched',
  'input.local',
  'agent.start',
  'agent.state',
  'agent.end',
  'model.error',
])

export type EventsStore = {
  appendEvent(session: SessionId, event: KernelEvent): void
  readEvents(sessionId: SessionId): AsyncIterable<KernelEvent>
  readEvent(session: SessionId, id: RecordId): KernelEvent | undefined
  latestEvent(session: SessionId, kinds: readonly EventKind[]): KernelEvent | undefined
}

function prepareEventStatements(db: Database) {
  return {
    insertEvent: db.query<never, [NamedParams]>(
      `INSERT INTO ${EVENTS_TABLE} (id, session, turn_id, step_id, generation, at, kind, data)
       VALUES ($id, $session, $turn, $step, $generation, $at, $kind, $data)`,
    ),
    selectSessionExists: db.query<{ one: number }, [string]>(
      `SELECT 1 AS one FROM ${SESSIONS_TABLE} WHERE id = ? LIMIT 1`,
    ),
    selectEvents: db.query<EventRow, [string, number, number]>(
      `SELECT id, session, turn_id, step_id, generation, at, kind, data
         FROM ${EVENTS_TABLE}
        WHERE session = ? AND id > ?
        ORDER BY id
        LIMIT ?`,
    ),
    selectEventById: db.query<EventRow, [string, number]>(
      `SELECT id, session, turn_id, step_id, generation, at, kind, data
         FROM ${EVENTS_TABLE}
        WHERE session=? AND id=?`,
    ),
  }
}

export function createEventsStore(db: Database, ensureSession: EnsureSession): EventsStore {
  const stmts = prepareEventStatements(db)

  const writeEvent = db.transaction((event: KernelEvent): void => {
    if (NON_CREATING_EVENT_KINDS.has(event.kind)) {
      if (stmts.selectSessionExists.get(event.session) === null) return
      stmts.insertEvent.run(eventParamsOf(event))
      return
    }
    ensureSession(event.session, event.at)
    stmts.insertEvent.run(eventParamsOf(event))
  })

  return {
    appendEvent(session, event) {
      if (isTransientEvent(event.kind)) return // 流式增量不落库
      if (event.session !== session) {
        throw new Error(
          `事件信封的 session（${event.session}）与服务实例绑定（${session}）不一致——` +
            `信封由产出方按会话实例铸（技术方案 · 领域划分 · 信封的归属），跨会话串线此处即拒`,
        )
      }
      // NON_CREATING_EVENT_KINDS 先 SELECT 校验会话存在再 INSERT；必须 BEGIN IMMEDIATE 才能遵守 busy_timeout。
      writeEvent.immediate(event)
    },

    readEvents(sessionId) {
      assertSessionId(sessionId)
      return paginate(
        (after) => stmts.selectEvents.all(sessionId, after, READ_CHUNK),
        eventOfRow,
      )
    },

    readEvent(session, id) {
      const row = stmts.selectEventById.get(session, id)
      return row === null ? undefined : eventOfRow(row)
    },

    latestEvent(session, kinds) {
      if (kinds.length === 0) return undefined
      const params: NamedParams = { $session: session }
      const names = kinds.map((kind, index) => {
        const name = `$kind${index}`
        params[name] = kind
        return name
      })
      const row = db.query<EventRow, [NamedParams]>(
        `SELECT id, session, turn_id, step_id, generation, at, kind, data FROM ${EVENTS_TABLE}
         WHERE session=$session AND kind IN (${names.join(',')}) ORDER BY id DESC LIMIT 1`,
      ).get(params)
      return row === null ? undefined : eventOfRow(row)
    },
  }
}
