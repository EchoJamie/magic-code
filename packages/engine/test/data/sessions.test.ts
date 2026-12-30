import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { NewEntry } from '@magic/protocol'
import { createRecordsStore, prepareRecordsDir, readSessionSummary } from '../../src/data/index.ts'
import { databasePathOf, removeDataDir, tempDataDir } from './tmp.ts'

/** 本文件里那组根——归属与迁移无关，取一件固定的即可（专测见 `workspace.test.ts`）。 */
const ROOTS = ['/work/alpha']

const A = 's-alpha'
const B = 's-beta'
const T0 = 1_700_000_000_000

/** 一条用户条目——标题派生的取材物（此处只当普通条目写）。 */
function userEntry(text: string, at: number): NewEntry {
  return { kind: 'user', content: { text }, at }
}

describe('标题列（改过的标题存这儿）', () => {
  test('落定 · 读回 · 重开仍在', async () => {
    const dir = tempDataDir()
    try {
      const first = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      first.serviceFor(A).appendEntry(userEntry('看看工作区里有什么', T0))
      // 没改过＝没有标题（不是空串——缺席可辨，空串不可辨）
      expect((await first.listSessions())[0]?.title).toBeUndefined()

      first.setSessionTitle(A, '看看工作区', T0 + 5)
      expect((await first.listSessions())[0]?.title).toBe('看看工作区')
      first.close()

      // 重开——标题是**持久事实**（append-only 库里少有的可改位；改的是会话属性，不是内容）
      const second = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      expect((await second.listSessions())[0]?.title).toBe('看看工作区')
      second.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('改两次＝后写的说了算（就地更新，不追加）', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor(A).appendEntry(userEntry('第一件', T0))

      store.setSessionTitle(A, '甲', T0 + 1)
      store.setSessionTitle(A, '乙', T0 + 2)
      expect((await store.listSessions())[0]?.title).toBe('乙')
      // 会话表不因改名多出行——一条会话一行
      expect((await store.listSessions()).length).toBe(1)
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('改一条没写过的会话——建行，标题落定（不静默丢）', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.setSessionTitle(A, '空会话也有名字', T0)

      const listed = await store.listSessions()
      expect(listed.map((row) => [row.id, row.title])).toEqual([[A, '空会话也有名字']])
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })
})

describe('最近会话（启动流转的取材口）', () => {
  test('时间降序取第一——没有会话则 undefined', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      expect(store.latestSession()).toBeUndefined()

      store.serviceFor(A).appendEntry(userEntry('先来的', T0))
      store.serviceFor(B).appendEntry(userEntry('后来的', T0 + 1000))

      expect(store.latestSession()).toBe(B)
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })
})

describe('schema 边界', () => {
  /** 旧库备份目录里那份 `records.db`（首启引导只备份一份）。 */
  function backupDatabaseOf(dir: string): string {
    const root = join(dirname(dir), `${basename(dir)}-backup`)
    const [entry] = readdirSync(root)
    return join(root, entry ?? '', 'records.db')
  }

  test('无法识别的已有库：createRecordsStore 拒开不动文件，prepareRecordsDir 备份后移走', async () => {
    const dir = tempDataDir()
    try {
      const db = new Database(databasePathOf(dir), { create: true })
      db.exec('CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES (\'保留\')')
      db.close()
      // 连接方不猜结构：拒开、原文件不动（引导归 engine 启动的 prepareRecordsDir）。
      expect(() => createRecordsStore({ dataDir: dir, workspace: ROOTS })).toThrow('结构不符')
      prepareRecordsDir(dir)
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.close()
      const backup = new Database(backupDatabaseOf(dir), { readonly: true })
      try {
        expect(backup.query('SELECT * FROM unrelated').all()).toEqual([{ value: '保留' }])
      } finally { backup.close() }
      const reopened = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(await reopened.listSessions()).toEqual([])
      } finally { reopened.close() }
    } finally { removeDataDir(dir) }
  })

  test('早期会话库（无 schema_version）：只读面拒开，引导备份移走', () => {
    const dir = tempDataDir()
    try {
      const db = new Database(databasePathOf(dir), { create: true })
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, at INTEGER NOT NULL)')
      db.query('INSERT INTO sessions VALUES (?, ?)').run(A, T0)
      db.close()
      expect(() => readSessionSummary(dir, A)).toThrow('结构不符')
      expect(() => createRecordsStore({ dataDir: dir, workspace: ROOTS })).toThrow('结构不符')
      prepareRecordsDir(dir)
      const backup = new Database(backupDatabaseOf(dir), { readonly: true })
      try {
        expect(backup.query('SELECT id FROM sessions').all()).toEqual([{ id: A }])
      } finally { backup.close() }
    } finally { removeDataDir(dir) }
  })

  test('缺少必要原始字段：createRecordsStore 拒开，引导备份后原记录留在备份里', () => {
    const dir = tempDataDir()
    try {
      const db = new Database(databasePathOf(dir), { create: true })
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)')
      db.query('INSERT INTO sessions VALUES (?)').run(A)
      db.close()
      expect(() => createRecordsStore({ dataDir: dir, workspace: ROOTS })).toThrow('结构不符')
      prepareRecordsDir(dir)
      const backup = new Database(backupDatabaseOf(dir), { readonly: true })
      try {
        expect(backup.query('SELECT id FROM sessions').all()).toEqual([{ id: A }])
      } finally { backup.close() }
    } finally { removeDataDir(dir) }
  })
})

describe('resolveSession（前缀解析与歧义判定）', () => {
  test('空串与空白直接判 missing', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor('abcd1111-0000-0000-0000-000000000001').appendEntry(userEntry('内容', T0))
      expect(store.resolveSession('')).toEqual({ status: 'missing', query: '' })
      expect(store.resolveSession('   ')).toEqual({ status: 'missing', query: '   ' })
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('精确匹配优先于同名更长前缀', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor('abc').appendEntry(userEntry('短 id', T0))
      store.setSessionTitle('abc', '精确会话', T0 + 1)
      store.serviceFor('abcdef').appendEntry(userEntry('长 id', T0 + 2))
      expect(store.resolveSession('abc')).toEqual({
        status: 'matched',
        query: 'abc',
        session: 'abc',
        title: '精确会话',
        archived: false,
      })
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('唯一前缀命中返回完整 SessionId、标题与归档状态', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const fullId = '44c5e3f4-1111-2222-3333-444455556666'
      store.serviceFor(fullId).appendEntry(userEntry('测试', T0))
      store.setSessionTitle(fullId, '目标工作', T0 + 1)
      store.setSessionArchived(fullId, true)
      expect(store.resolveSession('44c5e3')).toEqual({
        status: 'matched',
        query: '44c5e3',
        session: fullId,
        title: '目标工作',
        archived: true,
      })
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('多条命中判为歧义，按时间降序排列且最多返回 5 条候选', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      for (let i = 1; i <= 7; i += 1) {
        const id = `beef000${i}-0000-0000-0000-000000000000`
        store.serviceFor(id).appendEntry(userEntry(`第 ${i}`, T0 + i * 1000))
        store.setSessionTitle(id, `会话 ${i}`, T0 + i * 1000)
      }
      const res = store.resolveSession('beef000')
      expect(res.status).toBe('ambiguous')
      if (res.status === 'ambiguous') {
        expect(res.query).toBe('beef000')
        expect(res.candidates).toHaveLength(5)
        expect(res.candidates.map((c) => c.id)).toEqual([
          'beef0007-0000-0000-0000-000000000000',
          'beef0006-0000-0000-0000-000000000000',
          'beef0005-0000-0000-0000-000000000000',
          'beef0004-0000-0000-0000-000000000000',
          'beef0003-0000-0000-0000-000000000000',
        ])
      }
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('SQL LIKE 通配符按字面量转义，不存在的查询返回 missing', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor('abcd-1234').appendEntry(userEntry('普通', T0))
      store.serviceFor('a_cd-5678').appendEntry(userEntry('下划线', T0 + 1))
      expect(store.resolveSession('%')).toEqual({ status: 'missing', query: '%' })
      expect(store.resolveSession('a_cd')).toEqual({
        status: 'matched',
        query: 'a_cd',
        session: 'a_cd-5678',
        archived: false,
      })
      expect(store.resolveSession('nonexistent')).toEqual({ status: 'missing', query: 'nonexistent' })
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })
})

describe('listRecentWorkspaces（最近使用工作区去重与排序）', () => {
  test('按主根去重、统计会话数、依最近活跃时间降序，并忽略空值或坏数据', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ['/work/alpha', '/work/extra'] })
      store.serviceFor('s-1').appendEntry(userEntry('alpha 第一轮', T0))
      store.serviceFor('s-2').appendEntry(userEntry('alpha 第二轮', T0 + 5000))

      const betaStore = store.forWorkspace(['/work/beta'])
      betaStore.serviceFor('s-3').appendEntry(userEntry('beta 第一轮', T0 + 2000))

      // 无工作区的纯标题会话与畸形 JSON 行都应安全跳过
      store.setSessionTitle('s-no-ws', '无工作区', T0 + 9000)
      const rawDb = new Database(databasePathOf(dir))
      try {
        rawDb.query('INSERT INTO sessions (id, at, workspace) VALUES (?, ?, ?)').run('s-bad-ws', T0 + 8000, '{bad-json')
        rawDb.query('INSERT INTO sessions (id, at, workspace) VALUES (?, ?, ?)').run('s-empty-ws', T0 + 7000, '[]')
      } finally {
        rawDb.close()
      }

      expect(store.listRecentWorkspaces()).toEqual([
        { path: '/work/alpha', lastUsedAt: T0 + 5000, sessionCount: 2 },
        { path: '/work/beta', lastUsedAt: T0 + 2000, sessionCount: 1 },
      ])
      expect(store.listRecentWorkspaces(1)).toEqual([
        { path: '/work/alpha', lastUsedAt: T0 + 5000, sessionCount: 2 },
      ])
      expect(store.listRecentWorkspaces(0)).toEqual([])
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('listRecentWorkspaces 与 latestSession 仅统计 user 会话，排除 worker 与未晋升 schedule', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ['/work/user'] })
      store.serviceFor('s-user').appendEntry(userEntry('用户主会话', T0 + 1000))

      const workerStore = store.forWorkspace(['/work/worker-only'])
      workerStore.createSession('s-worker', T0 + 5000, 'worker')
      workerStore.anchorSessionWorkspace('s-worker', ['/work/worker-only'])

      const schedStore = store.forWorkspace(['/work/schedule-only'])
      schedStore.createSession('s-sched', T0 + 9000, 'schedule')
      schedStore.anchorSessionWorkspace('s-sched', ['/work/schedule-only'])

      expect(store.latestSession()).toBe('s-user')
      expect(store.listRecentWorkspaces()).toEqual([
        { path: '/work/user', lastUsedAt: T0 + 1000, sessionCount: 1 },
      ])
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })
})

describe('显式会话存在性（禁止状态/错误写面隐式 UPSERT 零消息幽灵会话）', () => {
  test('对不存在会话调用 setSessionModel / anchorSessionWorkspace / writePlan / 非建行事件不造会话也不留孤儿事件', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const ghost = 's-never-opened'
      const svc = store.serviceFor(ghost)

      store.setSessionModel(ghost, 'model-x', 'prov-x', 'spell')
      store.anchorSessionWorkspace(ghost, ROOTS)
      store.writePlan(ghost, { entry: 1, plan: { goal: 'g', steps: [], notes: '' } })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 1, kind: 'error', data: { message: 'boom' } })
      svc.appendEvent({
        id: svc.nextId(),
        session: ghost,
        turn: null,
        at: T0 + 2,
        kind: 'model.switched',
        data: { ok: true, choice: 'cantrip', provider: 'prov-x', model: 'model-x', protocol: 'responses', endpoint: 'https://x.invalid' },
      })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 3, kind: 'input.local', data: { text: '/help', refs: [], ref: 'r1' } })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 4, kind: 'agent.start', data: {} })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 5, kind: 'agent.state', data: { state: 'waiting' } })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 6, kind: 'agent.end', data: {} })
      svc.appendEvent({
        id: svc.nextId(),
        session: ghost,
        turn: 1,
        at: T0 + 7,
        kind: 'model.error',
        data: { tier: 'terminal', message: 'bad key' },
      })

      expect(store.hasSession(ghost)).toBe(false)
      expect(await store.listSessions()).toEqual([])
      expect(await Array.fromAsync(store.readEvents(ghost))).toEqual([])
      expect(store.readPlan(ghost)).toEqual({ entry: null, plan: null })

      // 一旦显式建会话，后续状态写入与错误事件均正常持久化。
      store.createSession(ghost, T0 + 10)
      store.anchorSessionWorkspace(ghost, ROOTS)
      store.setSessionModel(ghost, 'model-x', 'prov-x', 'spell')
      store.writePlan(ghost, { entry: 2, plan: { goal: '已建会话计划', steps: [], notes: '' } })
      svc.appendEvent({ id: svc.nextId(), session: ghost, turn: null, at: T0 + 11, kind: 'error', data: { message: 'real-error' } })

      expect(store.hasSession(ghost)).toBe(true)
      expect(store.readSessionSummary(ghost)).toMatchObject({
        id: ghost,
        workspace: ROOTS,
        model: 'model-x',
        modelProvider: 'prov-x',
        modelChoice: 'spell',
      })
      expect(store.readPlan(ghost).plan?.goal).toBe('已建会话计划')
      expect((await Array.fromAsync(store.readEvents(ghost))).map(e => e.kind)).toEqual(['error'])
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })

  test('schedule 运行建行标记 kind=schedule，promoteSessionRun 原子翻转为 kind=user', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.schedules.create({
        id: 'sch-1',
        title: '巡检',
        workspace: '/work/alpha',
        prompt: '检查',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      store.createSession('s-sch', T0 + 1, 'schedule')
      store.schedules.recordRunStart({ id: 'run-1', scheduleId: 'sch-1', sessionId: 's-sch', scheduledFor: T0, startedAt: T0 + 1 })
      expect(store.sessionKind('s-sch')).toBe('schedule')
      expect((await store.listSessions({ kinds: ['user'] })).map(s => s.id)).toEqual([])

      const promoted = store.schedules.promoteSessionRun('s-sch', T0 + 10)
      expect(promoted.promoted).toBe(true)
      expect(store.sessionKind('s-sch')).toBe('user')
      expect((await store.listSessions({ kinds: ['user'] })).map(s => s.id)).toEqual(['s-sch'])
      store.close()
    } finally {
      removeDataDir(dir)
    }
  })
})
