import type { Database } from 'bun:sqlite'
import type { NewEntry, RecordId, StoredInput, UserInput } from '@magic/protocol'
import type { InputRecords } from '@magic/agent-core'

// 中断时挂起的输入仍在 pending 列表里，须等用户明确继续。
export function canAutoConsume(row: StoredInput): boolean {
  return row.state === 'pending' && row.reason === undefined
}

type InputRow = {
  ref: string
  body: string
  purpose: StoredInput['purpose']
  at: number
  revision: number
  state: StoredInput['state']
  entry: number | null
  turn: number | null
  reason: string | null
  failed_from: string | null
  rejected_kind: string | null
}

export function initInputSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS inputs (
    session TEXT NOT NULL, ref TEXT NOT NULL, body TEXT NOT NULL, purpose TEXT NOT NULL,
    at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending', entry INTEGER, turn INTEGER, reason TEXT,
    failed_from TEXT, failed_at INTEGER, rejected_kind TEXT,
    PRIMARY KEY(session,ref)
  );
  CREATE INDEX IF NOT EXISTS inputs_by_session_state ON inputs (session, state);`)
}

function ofRow(row: InputRow): StoredInput {
  return {
    ref: row.ref,
    input: JSON.parse(row.body),
    purpose: row.purpose,
    at: row.at,
    revision: row.revision,
    state: row.state,
    ...(row.entry === null ? {} : { entry: row.entry }),
    ...(row.turn === null ? {} : { turn: row.turn }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.failed_from === null ? {} : { failedFrom: row.failed_from as 'pending' | 'executing' }),
    ...(row.rejected_kind === null ? {} : { rejectedKind: row.rejected_kind as 'capacity' | 'closing' | 'archived' }),
  }
}

/**
 * 输入七态状态机——**每迁移一个写者**：
 * - 受理/拒收/出队/撤回/失败/重试/并入：engine（本模块，manager 进程持有写权）；
 * - 消费：executor（`consume` 与落条目同一事务，同时写 `turn`——`turn` 只在这一处写，
 *   消费前写 `turn` 的任何路径都违规，见反向断言）。
 */
export function createInputRecords(
  db: Database,
  session: string,
  append: (entry: NewEntry, input: UserInput) => RecordId,
  ensure: (at: number) => void,
): InputRecords {
  const get = (ref: string): StoredInput | undefined => {
    const row = db.query('SELECT * FROM inputs WHERE session=? AND ref=?').get(session, ref) as InputRow | null
    if (row === null) return undefined
    return ofRow(row)
  }
  const list = (): StoredInput[] =>
    (db.query('SELECT * FROM inputs WHERE session=? ORDER BY at, rowid').all(session) as InputRow[])
      .map(ofRow)

  return {
    get,
    list,
    accept(input, at) {
      return db.transaction(() => {
        ensure(at)
        db.query('INSERT INTO inputs(session,ref,body,purpose,at) VALUES (?,?,?,?,?) ON CONFLICT(session,ref) DO NOTHING')
          .run(session, input.ref, JSON.stringify(input), input.purpose ?? 'current', at)
        return get(input.ref)!
      }).immediate()
    },
    /** 受理即拒（容量/closing/archived）：不经 pending 直接落 `rejected` 行，原稿留在账上。 */
    reject(input, reason, at, kind) {
      return db.transaction(() => {
        ensure(at)
        db.query("INSERT INTO inputs(session,ref,body,purpose,at,state,reason,rejected_kind) VALUES (?,?,?,?,?,'rejected',?,?) ON CONFLICT(session,ref) DO NOTHING")
          .run(session, input.ref, JSON.stringify(input), input.purpose ?? 'current', at, reason, kind)
        return get(input.ref)!
      }).immediate()
    },
    edit(ref, revision, input) {
      const prev = get(ref)
      const insert = input.insert ?? prev?.input.insert
      const next: UserInput = {
        ...input,
        ref,
        purpose: prev?.purpose ?? 'current',
        ...(prev?.input.origin && { origin: prev.input.origin }),
        ...(prev?.input.goal && { goal: true }),
        ...(insert === undefined ? {} : { insert }),
      }
      return db.query("UPDATE inputs SET body=?,revision=revision+1 WHERE session=? AND ref=? AND revision=? AND state='pending'")
        .run(JSON.stringify(next), session, ref, revision).changes === 1
    },
    /** pending → withdrawn。**只从 pending**（不存在 executing→withdrawn 迁移）。 */
    withdraw(ref, revision) {
      return db.query("UPDATE inputs SET state='withdrawn',failed_from=NULL,revision=revision+1 WHERE session=? AND ref=? AND revision=? AND state='pending'")
        .run(session, ref, revision).changes === 1
    },
    /** pending → rejected（已受理后拒：closing/archived）。回执 (session,ref) 由调用方发。 */
    rejectPending(ref, reason, kind) {
      return db.query("UPDATE inputs SET state='rejected',failed_at=?,reason=?,rejected_kind=?,revision=revision+1 WHERE session=? AND ref=? AND state='pending'")
        .run(Date.now(), reason, kind, session, ref).changes === 1
    },
    /** pending → executing（仅在执行准入通过后推进状态，revision 乐观锁防并发重复出队）。 */
    dequeue(ref, revision) {
      return db.query("UPDATE inputs SET state='executing',revision=revision+1 WHERE session=? AND ref=? AND revision=? AND state='pending'")
        .run(session, ref, revision).changes === 1
    },
    consume(ref, revision, entry, extras) {
      return db.transaction(() => {
        const row = get(ref)
        // 合法来源：executing（状态机终版）。pending 是过渡期执行者直通消费的现状路径，
        // 正文改为从账本读取后，该迁移分支已收窄为 executing-only。
        if ((row?.state !== 'executing' && row?.state !== 'pending') || row.revision !== revision) return undefined
        for (const extra of extras ?? []) {
          const extraRow = get(extra.ref)
          if ((extraRow?.state !== 'executing' && extraRow?.state !== 'pending') || extraRow.revision !== extra.revision) {
            return undefined
          }
        }
        const id = append(entry, row.input)
        const markConsumed = db.query("UPDATE inputs SET state='consumed',entry=?,turn=?,revision=revision+1,failed_from=NULL WHERE session=? AND ref=? AND state IN ('pending','executing')")
        markConsumed.run(id, entry.turn ?? null, session, ref)
        for (const extra of extras ?? []) {
          markConsumed.run(id, entry.turn ?? null, session, extra.ref)
        }
        return id
      }).immediate()
    },
    /** 并入既有条目（队列合并）：行转 consumed 指向已存在的条目，不另落条目；`turn` 由调用方给。 */
    attach(ref, revision, entry, turn) {
      return db.transaction(() => {
        const row = get(ref)
        if ((row?.state !== 'executing' && row?.state !== 'pending') || row.revision !== revision) return false
        db.query("UPDATE inputs SET state='consumed',entry=?,turn=?,revision=revision+1,failed_from=NULL WHERE session=? AND ref=? AND state IN ('pending','executing')")
          .run(entry, turn, session, ref)
        return true
      }).immediate()
    },
    hold(ref, reason) {
      db.query("UPDATE inputs SET reason=? WHERE session=? AND ref=? AND state='pending'").run(reason ?? null, session, ref)
    },
    /** pending/executing → failed；`failedFrom` 记失败前状态（`retry` 按 `failedFrom` 区分文案）。 */
    fail(ref, reason) {
      db.query("UPDATE inputs SET state='failed',failed_from=state,failed_at=?,reason=?,revision=revision+1 WHERE session=? AND ref=? AND state IN ('pending','executing')")
        .run(Date.now(), reason, session, ref)
    },
    /** failed/rejected → pending（用户重试/重发）；清 `failedFrom` 与 `reason`。 */
    retry(ref, revision) {
      return db.query("UPDATE inputs SET state='pending',failed_from=NULL,failed_at=NULL,reason=NULL,revision=revision+1 WHERE session=? AND ref=? AND revision=? AND state IN ('failed','rejected')")
        .run(session, ref, revision).changes === 1
    },
    included(entries) {
      return db.transaction(() => {
        const rows = list().filter(row => row.state === 'consumed' && row.entry !== undefined && entries.includes(row.entry))
        for (const row of rows) {
          db.query("UPDATE inputs SET state='included' WHERE session=? AND ref=? AND state='consumed'").run(session, row.ref)
        }
        return rows
      }).immediate()
    },
  }
}
