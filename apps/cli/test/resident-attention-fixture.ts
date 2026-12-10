import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { AttentionItem } from '@magic/contracts'

/** 观察运行中的 Engine 数据库；不初始化 schema 或争抢写锁。 */
export function attentionFacts(dataDir: string, _workspace: string): readonly AttentionItem[] {
  const db = new Database(join(dataDir, 'records.db'), { readonly: true })
  try {
    const deliveries = new Map<string, string[]>()
    for (const row of db.query('SELECT notice_id, receiver FROM attention_deliveries ORDER BY receiver ASC').all() as { notice_id: string; receiver: string }[]) {
      let list = deliveries.get(row.notice_id)
      if (list === undefined) { list = []; deliveries.set(row.notice_id, list) }
      list.push(row.receiver)
    }
    return (db.query('SELECT * FROM attention_items ORDER BY at, id').all() as (Omit<AttentionItem, 'unread' | 'deliveredTo' | 'detail' | 'source'> & { unread: number; delivered: number; detail: string | null; source: string | null })[])
      .map(({ unread, delivered: _delivered, detail, source, ...row }) => ({
        ...row,
        unread: unread === 1,
        deliveredTo: deliveries.get(row.id) ?? [],
        ...(detail === null ? {} : { detail }),
        ...(source === null ? {} : { source: JSON.parse(source) }),
      }))
  } finally { db.close() }
}
