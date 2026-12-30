import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createRecordsStore } from '../../src/data/index.ts'
import { databasePathOf, removeDataDir, tempDataDir } from './tmp.ts'

test('共享连接的八个 Agent 交错写入：不重号、不漏读、会话内递增', async () => {
  const dataDir = tempDataDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  const issued: number[] = []
  try {
    const reports = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const session = `s-${index}`
      const view = store.forWorkspace([`${dataDir}/workspace-${index}`])
      const service = view.serviceFor(session)
      const written: number[] = []
      for (let i = 0; i < 600; i++) {
        if (i % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve))
        const id = service.appendEntry({ kind: 'user', content: { text: `${session}:${i}` }, at: i })
        written.push(id); issued.push(id)
        // 跨越编号预留块；交错的瞬时事件同样不能重号。
        for (let j = 0; j < 16; j++) issued.push(service.nextId())
      }
      view.close()
      return { session, written }
    }))
    expect(issued).toHaveLength(8 * 600 * 17)
    expect(new Set(issued).size).toBe(issued.length)
    for (const { session, written } of reports) {
      expect(written).toHaveLength(600)
      expect(written).toEqual([...written].sort((a, b) => a - b))
      expect((await Array.fromAsync(store.readEntries(session))).map(entry => entry.id)).toEqual(written)
    }
  } finally { store.close(); removeDataDir(dataDir) }
})

test('WAL 模式下非建会话事件 appendEvent 走 BEGIN IMMEDIATE 并遵守 busy_timeout（不跳过等待直接抛 SQLITE_BUSY）', () => {
  const dataDir = tempDataDir()
  const busyTimeoutMs = 80
  const store = createRecordsStore({ dataDir, workspace: [dataDir], busyTimeoutMs })
  const blocker = new Database(databasePathOf(dataDir))
  try {
    store.createSession('s-lock', 1_000)
    const eventId = store.serviceFor('s-lock').nextId()
    blocker.exec('BEGIN IMMEDIATE')
    blocker.exec("UPDATE records_meta SET value = value WHERE key = 'schema_version'")

    const start = performance.now()
    expect(() =>
      store.appendEvent({
        id: eventId,
        session: 's-lock',
        turn: null,
        at: 1_001,
        kind: 'agent.state',
        data: { state: 'resumed' },
      }),
    ).toThrow(/locked|SQLITE_BUSY/i)
    const elapsed = performance.now() - start
    // DEFERRED 事务先 SELECT 再 INSERT 升级写锁会立刻（<5ms）失败；BEGIN IMMEDIATE 必须至少等待 busy_timeout。
    expect(elapsed).toBeGreaterThanOrEqual(busyTimeoutMs - 20)

    blocker.exec('ROLLBACK')
    store.appendEvent({
      id: eventId,
      session: 's-lock',
      turn: null,
      at: 1_001,
      kind: 'agent.state',
      data: { state: 'resumed' },
    })
  } finally {
    try { blocker.exec('ROLLBACK') } catch { /* already rolled back */ }
    blocker.close()
    store.close()
    removeDataDir(dataDir)
  }
})
