/**
 * **v10→v11 旧库迁移与复活回归锚**：
 * 即使旧库曾存在 ledgers(state='closed') 与 9 张旧协作表，升级到 v11 后旧协作表安全清理，
 * 原会话记录（sessions / entries）100% 完整保留，提交新输入可立即开启新一代协作运行。
 */
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore, SCHEMA_VERSION } from '@magic/data'
import { connectManager } from '@magic/host'
import type { KernelEvent } from '@magic/contracts'
import { collaborationRuntime } from './run-work-coordination-fixture.ts'
import { magicAt, tempDir } from './tmp.ts'

test('v10 旧库 closed 协作经引擎启动迁移到 v11 后复活：原会话完整且可提交新输入', async () => {
  const root = realpathSync(tempDir('magic-revive-'))
  const magic = magicAt(root)
  const dataDir = magic.base
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const originSession = 'revive-root'
  const seeded = createRecordsStore({ dataDir, workspace: [workspace] })
  seeded.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '收尾前的旧交代' }, at: 1 })
  seeded.setSessionModel(originSession, 'entry-model', 'controlled')
  seeded.close()

  // 2. 降级模拟 v10 旧库：建回 ledgers(state='closed') 与 schema_version='10'
  const downgrade = new Database(join(dataDir, 'records.db'))
  try {
    downgrade.exec(`CREATE TABLE IF NOT EXISTS ledgers (id TEXT PRIMARY KEY, root_session TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)`)
    downgrade.query('INSERT INTO ledgers (id, root_session, data, updated_at) VALUES (?, ?, ?, ?)').run(
      originSession,
      originSession,
      JSON.stringify({ collaborationId: originSession, state: 'closed' }),
      2,
    )
    downgrade.query("UPDATE records_meta SET value = '10' WHERE key = 'schema_version'").run()
  } finally { downgrade.close() }

  // 3. 引擎 bootstrap：manager 打开旧库即完成 v10→v11 迁移
  const f = await collaborationRuntime('revive-v10-closed', async call => {
    if (call.kind === 'internal') return { text: 'ok' }
    return { text: '新一代已接手：旧协作已复活。' }
  }, { root })
  try {
    const snapshot = new Database(join(dataDir, 'records.db'), { readonly: true })
    try {
      expect(snapshot.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key = 'schema_version'").get()?.value).toBe(SCHEMA_VERSION)
      expect(snapshot.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='ledgers'").get()).toBeNull()
      expect(snapshot.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='collab_members'").get()?.name).toBe('collab_members')
      const entryCount = snapshot.query<{ n: number }, [string]>('SELECT count(*) AS n FROM entries WHERE session = ?').get(originSession)?.n
      expect(entryCount).toBe(1)
    } finally { snapshot.close() }

    // 4. 向原会话提交用户输入：正常受理并开出新一代运行
    const entry = await connectManager(f.manager.socketPath, { cwd: workspace, session: originSession, label: 'revive-entry', expectedIdentity: f.manager.identity, environment: process.env })
    if (entry === undefined) throw new Error('复活用例：客户端连不上管理者')
    const reviveEvents: KernelEvent[] = []
    entry.onEvent(event => reviveEvents.push(event))
    try {
      entry.send({ type: 'input.submit', text: '继续这项已收尾的工作' })

      await f.wait('入口新一代运行落定', () => {
        const run = f.manager.runs().find(one => one.session === originSession)
        return f.requests('entry-model').some(one => one.kind === 'agent') && run?.state === 'idle'
      })
      await f.wait('受理与新代运行事件到位', () =>
        reviveEvents.some(one => one.kind === 'message.user' && one.session === originSession) &&
        reviveEvents.some(one => one.kind === 'turn.end' && one.session === originSession))
      const inputs = f.store.serviceFor(originSession).inputs.list()
      expect(inputs.some(one => one.state === 'rejected')).toBe(false)
      expect(inputs.some(one => one.state === 'pending' || one.state === 'consumed' || one.state === 'included')).toBe(true)
      expect(reviveEvents.some(one => one.kind === 'message.user' && one.session === originSession)).toBe(true)
      expect(reviveEvents.filter(one => one.kind === 'input.settled' && (one.data as { ok?: boolean }).ok === false)).toEqual([])
      expect(f.errors).toEqual([])
      expect(reviveEvents.filter(one => one.kind === 'error')).toEqual([])
    } finally { entry.close() }
  } finally { await f.close() }
}, 30000)
