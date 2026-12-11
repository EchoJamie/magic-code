import type { Database } from 'bun:sqlite'
import type { AttentionItem } from '@magic/contracts'
import { ATTENTION_DELIVERIES_TABLE, ATTENTION_TABLE, type NamedParams } from './schema.ts'

type AttentionQuery = {
  readonly sessions?: readonly string[]
  readonly unread?: boolean
}

/** 每件工作只维护当前来源；投递与呈现回执必须匹配该来源。 */
export type AttentionStore = {
  put(item: AttentionItem): boolean
  list(query?: AttentionQuery): readonly AttentionItem[]
  clear(session: string): void
  updateSource(id: string, source: NonNullable<AttentionItem['source']>): void
  markRead(ids: readonly string[]): void
  markDelivered(ids: readonly string[], receiver?: string): void
}

type AttentionRow = Omit<AttentionItem, 'detail' | 'source' | 'unread' | 'deliveredTo'> & {
  readonly detail: string | null
  readonly source: string | null
  readonly unread: number
}

const columns = 'id, session, kind, fact, at, detail, source, unread'
const order = "at DESC, COALESCE(json_extract(source, '$.event'), json_extract(source, '$.entry'), 0) DESC, id DESC"

function itemOf({ detail, source, unread, ...fact }: AttentionRow, deliveredTo: readonly string[]): AttentionItem {
  return {
    ...fact,
    ...(detail === null ? {} : { detail }),
    ...(source === null ? {} : { source: JSON.parse(source) as NonNullable<AttentionItem['source']> }),
    unread: unread === 1,
    deliveredTo,
  }
}

export function createAttentionStore(db: Database): AttentionStore {
  const current = db.query<AttentionRow, [string]>(
    `SELECT ${columns} FROM ${ATTENTION_TABLE} WHERE session=? ORDER BY ${order} LIMIT 1`,
  )
  const insert = db.query<never, [NamedParams]>(
    `INSERT INTO ${ATTENTION_TABLE} (${columns}, delivered)
     VALUES ($id, $session, $kind, $fact, $at, $detail, $source, $unread, $delivered)`,
  )
  const update = db.query<never, [NamedParams]>(
    `UPDATE ${ATTENTION_TABLE} SET id=$id, kind=$kind, fact=$fact, at=$at,
     detail=$detail, source=$source, unread=$unread, delivered=$delivered WHERE id=$previous AND session=$session`,
  )
  const exists = db.query<{ id: string }, [string]>(`SELECT id FROM ${ATTENTION_TABLE} WHERE id=?`)
  const insertDelivery = db.query<never, [string, string, number]>(
    `INSERT OR IGNORE INTO ${ATTENTION_DELIVERIES_TABLE} (notice_id, receiver, delivered_at) VALUES (?, ?, ?)`,
  )
  const deleteDeliveriesByNotice = db.query<never, [string]>(
    `DELETE FROM ${ATTENTION_DELIVERIES_TABLE} WHERE notice_id=?`,
  )
  const deleteDeliveriesBySession = db.query<never, [string]>(
    `DELETE FROM ${ATTENTION_DELIVERIES_TABLE} WHERE notice_id IN (SELECT id FROM ${ATTENTION_TABLE} WHERE session=?)`,
  )
  const deleteSessionItems = db.query<never, [string]>(`DELETE FROM ${ATTENTION_TABLE} WHERE session=?`)

  const put = db.transaction((item: AttentionItem): boolean => {
    if (exists.get(item.id) !== null) return false
    const previous = current.get(item.session)
    if (previous !== null) {
      const old = itemOf(previous, [])
      const sourceOrder = (one: AttentionItem) => one.source?.event ?? one.source?.entry ?? 0
      if (item.at < old.at || (item.at === old.at && sourceOrder(item) <= sourceOrder(old))) return false
    }
    const values: NamedParams = {
      $id: item.id, $session: item.session, $kind: item.kind, $fact: item.fact, $at: item.at,
      $detail: item.detail ?? null, $source: item.source === undefined ? null : JSON.stringify(item.source),
      $unread: Number(item.unread), $delivered: Number(item.deliveredTo.length > 0),
    }
    if (previous === null) insert.run(values)
    else {
      deleteDeliveriesByNotice.run(previous.id)
      update.run({ ...values, $previous: previous.id })
    }
    for (const receiver of item.deliveredTo) insertDelivery.run(item.id, receiver, item.at)
    return true
  })

  const markReadStmt = db.query<never, [string]>(
    `UPDATE ${ATTENTION_TABLE} SET unread=0 WHERE id=? AND unread<>0 AND id=(
     SELECT id FROM ${ATTENTION_TABLE} latest WHERE latest.session=${ATTENTION_TABLE}.session ORDER BY ${order} LIMIT 1)`,
  )
  const read = db.transaction((ids: readonly string[]) => {
    for (const id of ids) markReadStmt.run(id)
  })

  const markDeliveredStmt = db.query<never, [string, number, string]>(
    `INSERT OR IGNORE INTO ${ATTENTION_DELIVERIES_TABLE} (notice_id, receiver, delivered_at)
     SELECT id, ?, ? FROM ${ATTENTION_TABLE}
     WHERE id=? AND id=(
       SELECT id FROM ${ATTENTION_TABLE} latest WHERE latest.session=${ATTENTION_TABLE}.session ORDER BY ${order} LIMIT 1
     ) AND (SELECT COUNT(*) FROM ${ATTENTION_DELIVERIES_TABLE} WHERE notice_id=${ATTENTION_TABLE}.id) < 32`,
  )
  const updateSourceStmt = db.query<never, [string, string]>(
    `UPDATE ${ATTENTION_TABLE} SET source=? WHERE id=?`,
  )
  const delivered = db.transaction((ids: readonly string[], receiver: string, deliveredAt: number) => {
    for (const id of ids) markDeliveredStmt.run(receiver, deliveredAt, id)
  })

  const clear = db.transaction((session: string) => {
    deleteDeliveriesBySession.run(session)
    deleteSessionItems.run(session)
  })

  return {
    put: item => put.immediate(item),
    clear: session => clear.immediate(session),
    list(query = {}) {
      if (query.sessions?.length === 0) return []
      const params: NamedParams = {}
      const scope = query.sessions === undefined ? '' : `WHERE session IN (${query.sessions.map((session, index) => {
        const key = `$session${index}`
        params[key] = session
        return key
      }).join(',')})`
      const unread = query.unread === undefined ? '' : 'AND unread=$unread'
      if (query.unread !== undefined) params.$unread = Number(query.unread)
      // 先取当前来源，再筛未读；旧未读不能在新来源已读后重新出现。
      const rows = db.query<AttentionRow, [NamedParams]>(
        `SELECT ${columns} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY session ORDER BY ${order}) AS rank
         FROM ${ATTENTION_TABLE} ${scope}) WHERE rank=1 ${unread} ORDER BY at, id`,
      ).all(params)
      if (rows.length === 0) return []
      const deliveryParams: NamedParams = {}
      const placeholders = rows.map((row, index) => {
        const key = `$id${index}`
        deliveryParams[key] = row.id
        return key
      }).join(',')
      const deliveryRows = db.query<{ notice_id: string; receiver: string }, [NamedParams]>(
        `SELECT notice_id, receiver FROM ${ATTENTION_DELIVERIES_TABLE} WHERE notice_id IN (${placeholders}) ORDER BY receiver ASC`,
      ).all(deliveryParams)
      const byNotice = new Map<string, string[]>()
      for (const row of deliveryRows) {
        let receivers = byNotice.get(row.notice_id)
        if (receivers === undefined) {
          receivers = []
          byNotice.set(row.notice_id, receivers)
        }
        receivers.push(row.receiver)
      }
      return rows.map(row => itemOf(row, byNotice.get(row.id) ?? []))
    },
    updateSource: (id, source) => {
      updateSourceStmt.run(JSON.stringify(source), id)
    },
    markRead: ids => { if (ids.length > 0) read.immediate(ids) },
    markDelivered: (ids, receiver = 'local') => {
      const normalized = receiver.trim().slice(0, 128)
      if (ids.length > 0 && normalized !== '') delivered.immediate(ids, normalized, Date.now())
    },
  }
}
