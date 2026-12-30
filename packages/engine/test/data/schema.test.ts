/**
 * 记录库 —— **判据 3（不落库清单）· 判据 4（schema）· 判据 6（数据落点）**。
 *
 * 判据 3：`model.delta` · `tool.output.delta` 不落库（按 `TRANSIENT_EVENT_KINDS`）——
 * 且**别的 kind 照落**（清单是白名单式的排除，不是「什么都不写」）。
 * 判据 4：按实际结构补齐；重开连接**续写**（append-only，不回改）。
 * 判据 6：`dataDir` 的前导 `~` 由**配置加载器**展开，**库不展开**。
 */

import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TRANSIENT_EVENT_KINDS, expandHome } from '@magic/protocol'
import type { Entry, EventDataOf, EventEnvelope, EventKind, KernelEvent, RecordId } from '@magic/protocol'
import { createRecordsStore, prepareRecordsDir, readSessionSummary } from '../../src/data/index.ts'
import { SCHEMA_VERSION, initSchema } from '../../src/data/schema.ts'
import { readRunsAt } from '../../src/data/run-snapshot.ts'
import { DEFAULT_BUSY_TIMEOUT_MS } from '../../src/data/store.ts'
import {
  databasePathOf,
  hasTildeDir,
  removeDataDir,
  tempDataDir,
} from './tmp.ts'

const SESSION = 's-schema'
const T0 = 1_700_000_000_000

/** 工作区根（`createRecordsStore` 必给）——本文件量的是库表结构，与归属无关。 */
const ROOTS = ['/work/alpha']

/** 条目的内联正文——`Content` 是两选一，测试里按判别取文本（取不到即空串）。 */
function textOf(entry: Entry): string {
  return 'text' in entry.content ? entry.content.text : ''
}

describe('判据 3 · 不落库清单', () => {
  test('瞬时事件不落库，其余 kind 照落（读回与直读两路同证）', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const records = store.serviceFor(SESSION)

      let clock = T0
      const stamp = <K extends EventKind>(kind: K, data: EventDataOf[K]): EventEnvelope<K> => {
        clock += 1
        return { id: records.nextId(), session: SESSION, turn: 1, at: clock, kind, data }
      }

      const persisted: KernelEvent[] = [
        stamp('model.call.start', { choice: 'cantrip', model: 'MiniMax-M3' }),
        stamp('model.usage', { inputTokens: 10, outputTokens: 20 }),
        stamp('tool.call', { name: 'exec', args: { command: 'ls' } }),
        stamp('tool.result', { call: 1, ok: true, output: { text: 'ok' } }),
      ]
      const transient: KernelEvent[] = [
        stamp('model.delta', { channel: 'text', text: '半句' }),
        stamp('model.delta', { channel: 'thinking', text: '想一下' }),
        stamp('model.delta', { channel: 'toolcall', text: '{"cmd"', name: 'exec', id: 'call_1' }),
        stamp('tool.output.delta', { call: 1, channel: 'stdout', text: '流式片段' }),
      ]

      // 交替投递——顺序无关，过滤只看 kind
      for (const event of [...persisted, ...transient]) records.appendEvent(event)

      const readBack: KernelEvent[] = []
      for await (const event of records.readEvents(SESSION)) readBack.push(event)
      expect(readBack).toEqual(persisted)

      const transientKinds = new Set(TRANSIENT_EVENT_KINDS)
      expect(readBack.some((event) => transientKinds.has(event.kind))).toBe(false)

      store.close()

      // 直读库表——不经读 API，防「读侧自己滤掉了」的假绿
      const db = new Database(databasePathOf(dir), { readonly: true })
      try {
        const rows = db.query<{ kind: string }, []>('SELECT kind FROM events ORDER BY id').all()
        expect(rows.map((row) => row.kind)).toEqual([
          'model.call.start',
          'model.usage',
          'tool.call',
          'tool.result',
        ])
        // 瞬时事件连号都不占：id 只发给落库的（其余号给了不落库者也不在表里）
        const ids = db.query<{ id: number }, []>('SELECT id FROM events ORDER BY id').all()
        expect(ids.length).toBe(4)
      } finally {
        db.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test('不落库清单＝契约常量（一字不差）', () => {
    // 第 17 轮补锚：`model.retry` 与两个实时增量同列——退避期间那个「正在等」是实时信号、
    // 不是重放事实；重试次数另落 `ModelCallResult.attempts`，故不落库不丢信息。
    // 锚：`session.state` 同列；第 19 轮：`session.history` 同列（读出来的，不是过程事实）——它是**快照**（此刻有哪些会话、当前在哪条），
    // 而重放要的是过程；落库只会把同一张表存 N 遍、重放时越读越乱。
    // 第 3 样补锚：`model.catalog` 同列——**原锚**是「读出来的不落库」（表在内存里，
    // 不在库里）；**为何变**：模型面也开了一条读面（`/model` 要看注册表全量）；
    // **新锚**：同一判据多一格，字面一个没动（记录域拦它的那一道因此照样生效）。
    // 锚：`grants.catalog` 同列——**还是同一条判据**（授权表在盘上的 `grants.json` 里、
    // 不在库里）；`/grants` 也是反复看的抽屉，落库＝把同一张表存 N 遍。
    // 锚：`skill.used`（依据在**条目载荷**里，同「读出来的不落库」）＋
    // `input.settled`（一次答复，同 `session.state`；配对键是外壳给的，落库就没人认领了）。
    // 终端入口补锚：`skills.catalog`——**原锚**是「读出来的不落库」那一条；
    // **为何变**：技能也开了一条读面（`/skills` 要看目录，同 `/model` 之于注册表）；
    // **新锚**：同一判据多一格（十条），字面规则一个没动——记录域拦它的那一道照样生效。
    // 锚：`paths.catalog`——**还是同一条判据**（目录本来就在盘上，`@` 要看的是它的现况）；
    // 且它是**边打边问**的动作（每改一个字问一次），落库只会把观测淹掉。
    // 锚：`mcp.catalog`——同 `skills.catalog` 那条（读出来的不落库 ＋ 反复看）；
    // 重连这个动作也不落库（它不产生外部效果）。
    // 锚：`plan.changed`——**原锚**是「读出来的不落库」那一条；
    // **为何变**：计划也开了一条读面（计划笔记要落进界面，更新完就报一声）；
    // **新锚**：同一判据多一格，字面规则一个没动——记录域拦它的那一道照样生效。
    // 锚：`provider.catalog`——同 `model.catalog` 那条（配置本来就在盘上，
    // 管理页看的就是它）；保存 / 移除这个动作也不落库（痕在配置文件里）。
    // **新锚**：十四条（两单各加一条，各自那条判据都没松）。
    // 锚：原有的 `attachments.catalog` 随 `/attachments` 整条撤掉——
    // **判据一个字没动**（它当年也是「读出来的不落库」），撤的是那条命令面自己。
    // 下面各条补锚的**序数照当时记**（都是「那一条加进来时是第几条」的写法）。
    // 锚：`input.unread`——同 `skill.used` 那条（依据在**条目**里：引用了哪几份在
    // `UserPayload.refs`，读没读在工具条目里；落库＝把同一件事存第二遍）。
    // 锚：`paths.identified`——同 `paths.catalog` 那一条（**读出来的**不落库：
    // 内容就在盘上，这一问只是「选定的这一条是什么」的当场答复，问几次都不混）。
    // 那一处引用到底带了什么材料同样**另有痕**（`user` 条目的载荷 `refs`，含图片那份 blob）。
    // **新锚**：十六条，字面规则一个没动。
    // 锚：`exec.background.done`——同 `skill.used` / `input.unread` 那一条
    // （依据在**条目**里：那条 `user` 条目载荷带着 `notice`，重放读它就说得清
    // 「当时跑过哪条后台命令、结局如何」）；这一条本身只是**给屏的实时通报**。
    // **新锚**：十七条，字面规则一个没动。
    // 锚：`input.pasted`——同 `paths.identified` 那一条（**一次动作的当场答复**，
    // 成败两种都不是记录：取到的那一份字节**另有痕**（`user` 条目的载荷 `refs` 里那个
    // blob），没取到那一句更是「当时按了一下、剪贴板里没图」的一刻）。
    // **新锚**：十八条，字面规则一个没动。
    // 锚：`image.exported`——同 `input.pasted` 那一条（一次动作的当场答复）。
    // 锚：`models.search`——同 `model.catalog` 那条（资料在盘上的 `models.dev.json` 里，
    // 检索是**边问边看**的动作，问几次都不混）。
    // **当前**：掉 ＋ 回导出那条 ＋ 本单这条。

    expect([...TRANSIENT_EVENT_KINDS].sort()).toEqual([
      'background.state',
      'btw.state',
      'collaboration.view',
      'exec.background.done',
      'git.state',
      // （本单追加）：导出原图的答复同列——一次动作的当场答复。
      'image.exported',
      'input.pending',
      'input.settled',
      'input.unread',
      'mcp.catalog',
      'memory.source',
      'memory.state',
      'memory.tidy.state',
      'model.catalog',
      'model.delta',
      'model.retry',
      // 手动对位 Models.dev：读出来的，不落库（同 `model.catalog`）。
      'models.search',
      'paths.catalog',
      'paths.identified',
      'plan.changed',
      'provider.catalog',
      'schedule.catalog',
      'schedule.changed',
      'schedule.inbox.changed',
      'schedule.runs',
      'session.changed',
      'session.history',
      'session.managed',
      'session.references',
      'session.state',
      'skill.used',
      'skills.catalog',
      'tool.output.delta',
      // 网页服务读数的答复——痕在配置文件的 `web.provider` 里，读配置就有。
      'web.state',
      'worktree.catalog',
    ])
  })
})

describe('判据 4 · schema（结构 · 重开续写）', () => {
  test('旧结构库拒开：不 ALTER、不补列、原文件不动', async () => {
    const dir = tempDataDir()
    try {
      const first = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      first.serviceFor(SESSION).appendEntry({ kind: 'user', content: { text: '保留原记录' }, at: T0 })
      first.close()
      const old = new Database(databasePathOf(dir))
      old.exec('ALTER TABLE sessions DROP COLUMN archived; ALTER TABLE attention_items DROP COLUMN source')
      old.close()
      const before = readFileSync(databasePathOf(dir))

      expect(() => createRecordsStore({ dataDir: dir, workspace: ROOTS })).toThrow('结构不符')
      expect(readFileSync(databasePathOf(dir))).toEqual(before)
    } finally { removeDataDir(dir) }
  })

  test('新库可重开续写，schema_version 保持最新', async () => {
    const dir = tempDataDir()
    try {
      const first = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const id = first.serviceFor(SESSION).appendEntry({ kind: 'user', content: { text: '保留原记录' }, at: T0 })
      first.setSessionTitle(SESSION, '原会话', T0)
      first.attention.put({ id: 'notice', session: SESSION, kind: 'done', fact: '原提醒', at: T0, unread: true, deliveredTo: [] })
      first.close()

      const reopened = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(await reopened.listSessions()).toEqual([{ id: SESSION, at: T0, title: '原会话', workspace: ROOTS, archived: false }])
        expect(reopened.attention.list()).toEqual([{ id: 'notice', session: SESSION, kind: 'done', fact: '原提醒', at: T0, unread: true, deliveredTo: [] }])
        expect(reopened.serviceFor(SESSION).appendEntry({ kind: 'assistant', content: { text: '继续写入' }, at: T0 + 1 })).toBeGreaterThan(id)
      } finally { reopened.close() }

      const snapshot = new Database(databasePathOf(dir), { readonly: true })
      try {
        expect(snapshot.query("SELECT value FROM records_meta WHERE key='schema_version'").get()).toEqual({ value: SCHEMA_VERSION })
      } finally { snapshot.close() }
      const again = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        const texts = []
        for await (const entry of again.readEntries(SESSION)) texts.push(textOf(entry))
        expect(texts).toEqual(['保留原记录', '继续写入'])
      } finally { again.close() }
    } finally { removeDataDir(dir) }
  })
  test('新库包含当前版本 的记录、执行、Board 协作、worktree 与定时任务表，并写入当前 schema_version', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      expect(store.paths.database).toBe(databasePathOf(dir))
      store.close()

      const db = new Database(databasePathOf(dir), { readonly: true })
      try {
        const tables = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
          .all()
          .map((row) => row.name)
          .filter((name) => !name.startsWith('sqlite_'))

        expect(tables).toEqual([
          'attention_deliveries', 'attention_items',
          'board_messages', 'board_tasks', 'collab_members',
          'entries', 'events', 'goal_state', 'goal_verdicts', 'inputs',
          'projects', 'records_meta', 'run_journal', 'runs', 'schedule_runs', 'schedules', 'sessions', 'steps', 'turns',
          'worktrees',
        ])
        expect(db.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key='schema_version'").get()).toEqual({
          value: SCHEMA_VERSION,
        })
        expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()).toEqual({
          user_version: 0,
        })
      } finally {
        db.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test.each([1, 2, 99])('历史 user_version=%i 不影响结构完整的库及只读查询', (version) => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor(SESSION).appendEntry({ kind: 'user', content: { text: '已有内容' }, at: T0 })
      store.close()
      const db = new Database(databasePathOf(dir))
      db.exec(`PRAGMA user_version = ${version}`)
      db.close()
      expect(readSessionSummary(dir, SESSION)?.id).toBe(SESSION)
      const reopened = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      reopened.close()
    } finally { removeDataDir(dir) }
  })

  test('重开连接续写：旧行原样（append-only 不回改）· 新号更大', async () => {
    const dir = tempDataDir()
    const T1 = T0 + 1

    const firstRun = createRecordsStore({ dataDir: dir, workspace: ROOTS })
    const firstRecords = firstRun.serviceFor(SESSION)
    const oldIds: RecordId[] = [1, 2, 3].map((n) =>
      firstRecords.appendEntry({ kind: 'user', content: { text: `第 ${n} 条` }, at: T1 + n }),
    )
    firstRecords.appendEvent({
      id: firstRecords.nextId(),
      session: SESSION,
      turn: null,
      at: T1 + 9,
      kind: 'agent.start',
      data: {},
    })
    firstRun.close()

    const secondRun = createRecordsStore({ dataDir: dir, workspace: ROOTS })
    const secondRecords = secondRun.serviceFor(SESSION)

    // 旧行原样
    const replayed: string[] = []
    for await (const entry of secondRecords.readEntries(SESSION)) replayed.push(textOf(entry))
    expect(replayed).toEqual(['第 1 条', '第 2 条', '第 3 条'])

    // 新号更大——id 水位不回退
    const fresh = secondRecords.appendEntry({
      kind: 'assistant',
      content: { text: '接着写' },
      at: T1 + 100,
    })
    expect(fresh).toBeGreaterThan(Math.max(...oldIds))

    // 会话表不重复、列表照旧
    // **原锚**：`[{ id, at }]`（摘要当时的全部字段）；现已包含 `workspace`
    // ——续写那一次**碰不到它**（`ON CONFLICT DO NOTHING`），故重开仍是首写锚下的那一组；
    // **新锚**：同一条规格（不重复 · 行原样），**全等照旧**。
    expect(await secondRun.listSessions()).toEqual([
      { id: SESSION, at: T1 + 100, workspace: ROOTS, archived: false },
    ])

    secondRun.close()

    const db = new Database(databasePathOf(dir), { readonly: true })
    try {
      const rows = db
        .query<{ id: number; kind: string; content_text: string | null; at: number }, []>(
          'SELECT id, kind, content_text, at FROM entries ORDER BY id',
        )
        .all()

      // 前三条逐列与首次写入时一致（没有被改写），第四条是续写
      expect(rows.map((row) => row.id)).toEqual([...oldIds, fresh])
      expect(rows.map((row) => row.kind)).toEqual(['user', 'user', 'user', 'assistant'])
      expect(rows.map((row) => row.content_text)).toEqual([
        '第 1 条',
        '第 2 条',
        '第 3 条',
        '接着写',
      ])
      expect(rows.map((row) => row.at)).toEqual([T1 + 1, T1 + 2, T1 + 3, T1 + 100])
    } finally {
      db.close()
    }

    removeDataDir(dir)
  })
})

describe('判据 6 · 数据落点（`~` 展开归配置加载器）', () => {
  test('配置加载器展开在前·库照字面用——落在展开后的目录里', () => {
    const home = tempDataDir()
    const dir = expandHome('~/magic-probe', home)

    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      expect(store.paths.database).toBe(join(home, 'magic-probe', 'records.db'))
      expect(store.paths.blobs).toBe(join(home, 'magic-probe', 'blobs'))
      expect(existsSync(join(home, 'magic-probe', 'records.db'))).toBe(true)
      expect(existsSync(join(home, 'magic-probe', 'blobs'))).toBe(true)
      store.close()

      // 展开之后进库的已是字面路径——家目录下没有多出来的 `~` 目录
      expect(hasTildeDir(home)).toBe(false)

      // 加载器的展开口径（纯函数，拿真家目录对一次）——库这边只是照字面用
      expect(expandHome('~/.magic', homedir())).toBe(join(homedir(), '.magic'))
      expect(expandHome('~', homedir())).toBe(homedir())
      expect(expandHome('/tmp/字面', homedir())).toBe('/tmp/字面')
    } finally {
      removeDataDir(home)
    }
  })

  test('库自己不展开：字面 `~` ＝一声响，而不是 cwd 下的垃圾目录', () => {
    const home = tempDataDir()
    try {
      expect(() => createRecordsStore({ dataDir: '~/.magic', workspace: ROOTS })).toThrow(/前导/)
      expect(() => createRecordsStore({ dataDir: '~', workspace: ROOTS })).toThrow(/前导/)
      expect(() => createRecordsStore({ dataDir: '  ', workspace: ROOTS })).toThrow(/不得为空/)

      // 坑的样子：静默在 cwd 下造一个名为 `~` 的目录——此处必须没有
      expect(hasTildeDir(process.cwd())).toBe(false)
      expect(existsSync(join(home, '.magic'))).toBe(false)
    } finally {
      removeDataDir(home)
    }
  })

  test('数据目录不存在即建（含中间层级）', () => {
    const root = tempDataDir()
    const dir = join(root, 'nested', 'deeper', 'magic')

    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      expect(existsSync(databasePathOf(dir))).toBe(true)
      expect(existsSync(join(dir, 'blobs'))).toBe(true)
      store.close()

      // 库是二进制文件，但页头带着 SQLite 的魔数——落对了地方
      expect(readFileSync(databasePathOf(dir)).subarray(0, 15).toString()).toBe('SQLite format 3')
    } finally {
      removeDataDir(root)
    }
  })

  test('v8 库经 prepareRecordsDir + createRecordsStore 原地迁移至 v9，delivered=1 迁入 attention_deliveries(local)', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor(SESSION).appendEntry({ kind: 'user', content: { text: '保留对话' }, at: T0 })
      store.close()

      const v8 = new Database(databasePathOf(dir))
      try {
        v8.exec(`
          DROP TABLE attention_deliveries;
          INSERT INTO attention_items (id, session, kind, fact, at, detail, source, unread, delivered)
            VALUES ('n-delivered', '${SESSION}', 'done', '10', ${T0 + 1}, '已投递旧提醒', NULL, 1, 1);
          INSERT INTO attention_items (id, session, kind, fact, at, detail, source, unread, delivered)
            VALUES ('n-pending', 'other-session', 'needs-you', '20', ${T0 + 2}, '未投递旧提醒', NULL, 1, 0);
          ALTER TABLE sessions DROP COLUMN model_choice;
          ALTER TABLE sessions DROP COLUMN kind;
          ALTER TABLE inputs DROP COLUMN failed_at;
          ALTER TABLE schedules DROP COLUMN model_json;
          ALTER TABLE schedule_runs DROP COLUMN final_entry_id;
          ALTER TABLE schedule_runs DROP COLUMN model_choice;
          ALTER TABLE schedule_runs DROP COLUMN model_provider;
          ALTER TABLE schedule_runs DROP COLUMN model_name;
          UPDATE records_meta SET value = '8' WHERE key = 'schema_version';
        `)
      } finally { v8.close() }

      prepareRecordsDir(dir)
      const migrated = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        const list = migrated.attention.list()
        expect(list).toEqual([
          { id: 'n-delivered', session: SESSION, kind: 'done', fact: '10', at: T0 + 1, detail: '已投递旧提醒', unread: true, deliveredTo: ['local'] },
          { id: 'n-pending', session: 'other-session', kind: 'needs-you', fact: '20', at: T0 + 2, detail: '未投递旧提醒', unread: true, deliveredTo: [] },
        ])
        const entries = []
        for await (const e of migrated.readEntries(SESSION)) entries.push(textOf(e))
        expect(entries).toEqual(['保留对话'])
      } finally { migrated.close() }

      const snapshot = new Database(databasePathOf(dir), { readonly: true })
      try {
        expect(snapshot.query("SELECT value FROM records_meta WHERE key='schema_version'").get()).toEqual({ value: SCHEMA_VERSION })
        expect(snapshot.query("SELECT notice_id, receiver, delivered_at FROM attention_deliveries").all()).toEqual([
          { notice_id: 'n-delivered', receiver: 'local', delivered_at: T0 + 1 },
        ])
      } finally { snapshot.close() }
    } finally { removeDataDir(dir) }
  })

  test('v9 库经 prepareRecordsDir + createRecordsStore 原地迁移至 v10：sessions.plan 与 goal_state 计时/状态完整保留与生命周期切换', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.serviceFor(SESSION).appendEntry({ kind: 'user', content: { text: 'v9 会话' }, at: T0 })
      store.close()

      const v9 = new Database(databasePathOf(dir))
      try {
        v9.exec(`
          DROP TABLE goal_state;
          CREATE TABLE goal_state (
            session TEXT PRIMARY KEY,
            text    TEXT    NOT NULL,
            set_at  INTEGER NOT NULL
          );
          INSERT INTO goal_state (session, text, set_at) VALUES ('${SESSION}', '完成端到端重构', ${T0});
          ALTER TABLE sessions DROP COLUMN plan;
          ALTER TABLE sessions DROP COLUMN model_choice;
          ALTER TABLE sessions DROP COLUMN kind;
          ALTER TABLE inputs DROP COLUMN failed_at;
          ALTER TABLE schedules DROP COLUMN model_json;
          ALTER TABLE schedule_runs DROP COLUMN final_entry_id;
          ALTER TABLE schedule_runs DROP COLUMN model_choice;
          ALTER TABLE schedule_runs DROP COLUMN model_provider;
          ALTER TABLE schedule_runs DROP COLUMN model_name;
          UPDATE records_meta SET value = '9' WHERE key = 'schema_version';
        `)
      } finally { v9.close() }

      prepareRecordsDir(dir)
      const migrated = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(SCHEMA_VERSION).toBe('15')
        expect(migrated.readPlan(SESSION)).toEqual({ entry: null, plan: null })
        const plan = { goal: '第一阶段', steps: [{ text: '迁移完成', status: 'completed' as const }], notes: 'ok' }
        migrated.serviceFor(SESSION).writePlan(SESSION, { entry: 7, plan })
        expect(migrated.readPlan(SESSION)).toEqual({ entry: 7, plan })

        expect(migrated.goal.getGoal(SESSION)).toEqual({
          text: '完成端到端重构',
          setAt: T0,
          status: 'active',
          elapsedMs: 0,
          activeSince: T0,
        })
        const paused = migrated.goal.pauseGoal(SESSION, T0 + 5_000)
        expect(paused).toEqual({
          text: '完成端到端重构',
          setAt: T0,
          status: 'paused',
          elapsedMs: 5_000,
          activeSince: null,
        })
        const resumed = migrated.goal.resumeGoal(SESSION, T0 + 20_000)
        expect(resumed).toEqual({
          text: '完成端到端重构',
          setAt: T0,
          status: 'active',
          elapsedMs: 5_000,
          activeSince: T0 + 20_000,
        })
        const finished = migrated.goal.finishGoal(SESSION, T0 + 32_000)
        expect(finished).toEqual({
          text: '完成端到端重构',
          setAt: T0,
          status: 'done',
          elapsedMs: 17_000,
          activeSince: null,
        })
      } finally { migrated.close() }
    } finally { removeDataDir(dir) }
  })

  test('v10 库经 prepareRecordsDir + createRecordsStore 原地迁移至 v11：退役 9 张旧协作表，新建 3 张 Board 表并 100% 保留 sessions/turns/entries/events', async () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const service = store.serviceFor(SESSION)
      const turnId = service.allocateTurn(T0)
      const userId = service.appendEntry({ kind: 'user', turn: turnId, content: { text: '保留的用户问题' }, at: T0 })
      const asstId = service.appendEntry({ kind: 'assistant', turn: turnId, content: { text: '保留的回答' }, at: T0 + 10 })
      service.endTurn(turnId, 'completed', T0 + 10)
      service.appendEvent({
        id: service.nextId(),
        session: SESSION,
        turn: turnId,
        at: T0 + 10,
        kind: 'turn.end',
        data: { reason: 'settled' },
      })
      store.close()

      const v10 = new Database(databasePathOf(dir))
      try {
        v10.exec(`
          DROP TABLE board_messages;
          DROP TABLE board_tasks;
          DROP TABLE collab_members;
          CREATE TABLE work_nodes (node_id TEXT PRIMARY KEY, collab_id TEXT NOT NULL, scope TEXT NOT NULL, expects TEXT NOT NULL, state TEXT NOT NULL);
          CREATE TABLE work_graph_meta (collab_id TEXT PRIMARY KEY, authorized_at INTEGER);
          CREATE TABLE work_verifications (delegation_id TEXT NOT NULL, node_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE TABLE ledgers (id TEXT PRIMARY KEY, origin_session TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE ledger_members (ledger TEXT NOT NULL, session TEXT NOT NULL, id TEXT, data TEXT NOT NULL, joined_at INTEGER NOT NULL);
          CREATE TABLE ledger_entries (id INTEGER PRIMARY KEY, ledger TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE TABLE ledger_deliveries (position INTEGER PRIMARY KEY, recipient TEXT NOT NULL, ledger_entry INTEGER NOT NULL);
          CREATE TABLE ledger_operations (id TEXT PRIMARY KEY, actor TEXT NOT NULL, kind TEXT NOT NULL, result TEXT NOT NULL);
          CREATE TABLE ledger_refs (entry INTEGER NOT NULL, ledger_entry INTEGER NOT NULL);
          INSERT INTO work_nodes VALUES ('n1', 'c1', 's', 'e', 'working');
          INSERT INTO ledgers VALUES ('c1', '${SESSION}', '{"state":"open"}', ${T0});
          INSERT INTO entries (id, session, turn_id, kind, content_kind, content_text, payload, at, source)
          VALUES (999, '${SESSION}', ${turnId}, 'agent-message', 'text', '', '{"messageId":1,"collaborationId":"c1","senderId":"a1"}', ${T0 + 5}, 'worker-old');
          ALTER TABLE sessions DROP COLUMN model_choice;
          ALTER TABLE sessions DROP COLUMN kind;
          ALTER TABLE inputs DROP COLUMN failed_at;
          ALTER TABLE schedules DROP COLUMN model_json;
          ALTER TABLE schedule_runs DROP COLUMN final_entry_id;
          ALTER TABLE schedule_runs DROP COLUMN model_choice;
          ALTER TABLE schedule_runs DROP COLUMN model_provider;
          ALTER TABLE schedule_runs DROP COLUMN model_name;
          UPDATE records_meta SET value = '10' WHERE key = 'schema_version';
        `)
      } finally { v10.close() }

      prepareRecordsDir(dir)
      const migrated = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        const entries = await Array.fromAsync(migrated.readEntries(SESSION))
        expect(entries.map(e => e.id)).toEqual([userId, asstId, 999])
        expect(entries[0]?.content).toEqual({ text: '保留的用户问题' })
        expect(entries[1]?.content).toEqual({ text: '保留的回答' })

        const events = await Array.fromAsync(migrated.readEvents(SESSION))
        expect(events).toHaveLength(1)
        expect(events[0]?.kind).toBe('turn.end')
        expect(migrated.hasSession(SESSION)).toBe(true)

        const db = new Database(databasePathOf(dir), { readonly: true })
        try {
          const tableNames = db
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .all()
            .map(r => r.name)
          for (const retired of ['work_nodes', 'work_graph_meta', 'work_verifications', 'ledgers', 'ledger_members', 'ledger_entries', 'ledger_deliveries', 'ledger_operations', 'ledger_refs']) {
            expect(tableNames).not.toContain(retired)
          }
          expect(tableNames).toContain('collab_members')
          expect(tableNames).toContain('board_messages')
          expect(tableNames).toContain('board_tasks')
          expect(db.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key='schema_version'").get()?.value).toBe(SCHEMA_VERSION)
        } finally { db.close() }
      } finally { migrated.close() }
    } finally { removeDataDir(dir) }
  })

  test.each(['11', '12', '13', '14'])('v%s 库原地升级保留会话模型、正文、定时计划表与索引', async version => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      const service = store.serviceFor(SESSION)
      const turnId = service.allocateTurn(T0)
      const entryId = service.appendEntry({ kind: 'user', turn: turnId, content: { text: '原有消息' }, at: T0 })
      service.endTurn(turnId, 'completed', T0 + 5)
      store.setSessionTitle(SESSION, '历史会话', T0)
      store.setSessionModel(SESSION, 'test-model', 'provider')
      store.goal.setGoal(SESSION, { text: '保持不变的目标', setAt: T0 })
      store.close()

      const previous = new Database(databasePathOf(dir))
      try {
        if (version === '11') previous.exec('DROP TABLE schedule_runs; DROP TABLE schedules;')
        else {
          previous.exec('ALTER TABLE schedules DROP COLUMN model_json')
          previous.exec('ALTER TABLE schedule_runs DROP COLUMN final_entry_id')
          previous.exec('ALTER TABLE schedule_runs DROP COLUMN model_choice')
          previous.exec('ALTER TABLE schedule_runs DROP COLUMN model_provider')
          previous.exec('ALTER TABLE schedule_runs DROP COLUMN model_name')
        }
        if (version !== '13' && version !== '14') previous.exec('ALTER TABLE sessions DROP COLUMN model_choice')
        if (version !== '14') previous.exec('ALTER TABLE inputs DROP COLUMN failed_at')
        previous.exec('ALTER TABLE sessions DROP COLUMN kind')
        previous.query("UPDATE records_meta SET value = ? WHERE key = 'schema_version'").run(version)
      } finally { previous.close() }

      prepareRecordsDir(dir)
      const migrated = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        const entries = await Array.fromAsync(migrated.readEntries(SESSION))
        expect(entries.map((e) => e.id)).toEqual([entryId])
        expect(entries[0]?.content).toEqual({ text: '原有消息' })
        expect(migrated.goal.getGoal(SESSION)?.text).toBe('保持不变的目标')
        expect(migrated.schedules.list()).toEqual([])
        const summary = migrated.readSessionSummary(SESSION)
        expect(summary).toMatchObject({ model: 'test-model', modelProvider: 'provider' })
        expect(summary?.modelChoice).toBeUndefined()
        migrated.setSessionModel(SESSION, 'test-model', 'provider', 'spell')
        expect(migrated.readSessionSummary(SESSION)?.modelChoice).toBe('spell')

        const db = new Database(databasePathOf(dir), { readonly: true })
        try {
          expect(db.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key='schema_version'").get()?.value).toBe(SCHEMA_VERSION)
          const schedIndexes = db
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='schedules'")
            .all()
            .map((r) => r.name)
          expect(schedIndexes).toContain('schedules_by_status_next_run')
          expect(schedIndexes).toContain('schedules_by_workspace_status')

          const runIndexes = db
            .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='schedule_runs'")
            .all()
          const runIndexNames = runIndexes.map((r) => r.name)
          expect(runIndexNames).toContain('schedule_runs_by_inbox_started')
          expect(runIndexNames).toContain('schedule_runs_by_schedule_started')
          expect(
            db.query<{ unique: number; origin: string; name: string }, []>('PRAGMA index_list(schedule_runs)')
              .all()
              .some((idx) => idx.unique === 1 && idx.origin === 'u'),
          ).toBe(true)
        } finally { db.close() }
      } finally { migrated.close() }
    } finally { removeDataDir(dir) }
  })

  test('v14 库单次原地迁移至 v15：同步补齐 sessions.kind 回填、schedule_runs.final_entry_id、schedules.model_json 与运行模型审计列并保持幂等', async () => {
    const dir = tempDataDir()
    const backupRoot = join(dir, '..', `${dir.split('/').at(-1)!}-backup`)
    try {
      const seeded = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      seeded.close()

      const v14 = new Database(databasePathOf(dir))
      try {
        v14.exec(`
          ALTER TABLE sessions DROP COLUMN kind;
          ALTER TABLE schedules DROP COLUMN model_json;
          ALTER TABLE schedule_runs DROP COLUMN final_entry_id;
          ALTER TABLE schedule_runs DROP COLUMN model_choice;
          ALTER TABLE schedule_runs DROP COLUMN model_provider;
          ALTER TABLE schedule_runs DROP COLUMN model_name;
          UPDATE records_meta SET value = '14' WHERE key = 'schema_version';

          -- 1. 活跃协作主会话（coordinator）与已登记 worker
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-coord', ${T0 + 10}, '协作主会话', '${JSON.stringify(ROOTS)}');
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-active-worker', ${T0 + 11}, '已有标题的成员', '${JSON.stringify(ROOTS)}');
          INSERT INTO collab_members (collab_id, name, session_id, state, workspace_mode, readonly, read_seq, last_post_seq, updated_at)
          VALUES ('s-coord', 'coordinator', 's-coord', 'waiting', 'inherit', 0, 0, 0, ${T0 + 10}),
                 ('s-coord', 'scout', 's-active-worker', 'waiting', 'inherit', 1, 0, 0, ${T0 + 11});
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at)
          VALUES (1, 's-coord', 'user', 'text', '请排查问题', NULL, ${T0 + 10}),
                 (2, 's-active-worker', 'user', 'text', '用户临时补充', NULL, ${T0 + 11});

          -- 2. 定时任务：未晋升（unread / archived）与已晋升（promoted）
          INSERT INTO schedules (id, title, workspace, prompt, trigger_json, status, consecutive_failures, created_at, updated_at)
          VALUES ('sched-1', '晨检', '/work/alpha', '检查构建', '{"kind":"interval","everyMs":60000}', 'active', 0, ${T0}, ${T0});
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-sched-unread', ${T0 + 20}, '晨检', '${JSON.stringify(ROOTS)}');
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-sched-archived', ${T0 + 21}, '晨检', '${JSON.stringify(ROOTS)}');
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-sched-promoted', ${T0 + 22}, '晨检', '${JSON.stringify(ROOTS)}');
          INSERT INTO schedule_runs (id, schedule_id, session_id, scheduled_for, started_at, outcome, summary, inbox_status, promoted_at)
          VALUES ('run-unread', 'sched-1', 's-sched-unread', ${T0 + 20}, ${T0 + 20}, 'succeeded', '旧摘要', 'unread', NULL),
                 ('run-archived', 'sched-1', 's-sched-archived', ${T0 + 21}, ${T0 + 21}, 'succeeded', NULL, 'archived', NULL),
                 ('run-promoted', 'sched-1', 's-sched-promoted', ${T0 + 22}, ${T0 + 22}, 'succeeded', NULL, 'promoted', ${T0 + 25});

          -- 3. 历史 v11 孤儿 worker（未登记在 collab_members、title IS NULL、无真实非通知用户条目、至少一条 agent-message）
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-orphan-pure', ${T0 + 30}, NULL, '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (10, 's-orphan-pure', 'agent-message', 'text', '', '{"messageId":1,"collaborationId":"old-c","senderId":"coord"}', ${T0 + 30}, 'old-coord'),
                 (11, 's-orphan-pure', 'assistant', 'text', '已完成子任务', NULL, ${T0 + 31}, NULL);

          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-orphan-notice', ${T0 + 32}, NULL, '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (12, 's-orphan-notice', 'agent-message', 'text', '', '{"collabId":"old-c2","seq":1,"sender":"coordinator"}', ${T0 + 32}, 'old-coord'),
                 (13, 's-orphan-notice', 'user', 'text', '后台命令完成', '{"notice":true}', ${T0 + 33}, NULL);

          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-orphan-handoff', ${T0 + 34}, NULL, '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (14, 's-orphan-handoff', 'agent-message', 'text', '', '{"collabId":"old-c3","seq":1,"sender":"coordinator"}', ${T0 + 34}, 'old-coord'),
                 (15, 's-orphan-handoff', 'user', 'text', '压缩交接摘要', '{"handoff":true}', ${T0 + 35}, NULL);

          -- 4. 各类普通用户会话（迁移后必须全部保持 kind = 'user'）
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-user-titled', ${T0 + 40}, '正常命名会话', '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at)
          VALUES (20, 's-user-titled', 'user', 'text', '你好', NULL, ${T0 + 40});

          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-user-untitled', ${T0 + 41}, NULL, '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at)
          VALUES (21, 's-user-untitled', 'user', 'text', '未命名但真实的提问', NULL, ${T0 + 41});

          -- 历史协作主会话（无标题且曾收到过 agent-message，但有真实用户条目，绝不能误判为 worker）
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-user-untitled-with-agent-msg', ${T0 + 42}, NULL, '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (22, 's-user-untitled-with-agent-msg', 'user', 'text', '帮我并行检查', '{"refs":[]}', ${T0 + 42}, NULL),
                 (23, 's-user-untitled-with-agent-msg', 'agent-message', 'text', '', '{"messageId":2,"collaborationId":"old-c","senderId":"w1"}', ${T0 + 43}, 's-orphan-pure');

          -- 显式命名过的会话即使只有 agent-message 也不误改
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-user-named-agent-msg', ${T0 + 44}, '人工命名', '${JSON.stringify(ROOTS)}');
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (24, 's-user-named-agent-msg', 'agent-message', 'text', '', '{"messageId":3,"collaborationId":"old-c","senderId":"w1"}', ${T0 + 44}, 's-orphan-pure');

          -- 无标题且无 agent-message 的空会话保持 user
          INSERT INTO sessions (id, at, title, workspace) VALUES ('s-user-untitled-empty', ${T0 + 45}, NULL, '${JSON.stringify(ROOTS)}');
        `)
      } finally { v14.close() }

      prepareRecordsDir(dir)
      expect(existsSync(backupRoot)).toBe(false)

      const migrated = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(SCHEMA_VERSION).toBe('15')
        const raw = new Database(databasePathOf(dir), { readonly: true })
        try {
          expect(raw.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key='schema_version'").get()?.value).toBe('15')
          const kindById = new Map(
            raw.query<{ id: string; kind: string }, []>('SELECT id, kind FROM sessions').all().map(r => [r.id, r.kind]),
          )
          expect(kindById.get('s-coord')).toBe('user')
          expect(kindById.get('s-active-worker')).toBe('worker')
          expect(kindById.get('s-sched-unread')).toBe('schedule')
          expect(kindById.get('s-sched-archived')).toBe('schedule')
          expect(kindById.get('s-sched-promoted')).toBe('user')
          expect(kindById.get('s-orphan-pure')).toBe('worker')
          expect(kindById.get('s-orphan-notice')).toBe('worker')
          expect(kindById.get('s-orphan-handoff')).toBe('worker')
          expect(kindById.get('s-user-titled')).toBe('user')
          expect(kindById.get('s-user-untitled')).toBe('user')
          expect(kindById.get('s-user-untitled-with-agent-msg')).toBe('user')
          expect(kindById.get('s-user-named-agent-msg')).toBe('user')
          expect(kindById.get('s-user-untitled-empty')).toBe('user')
        } finally { raw.close() }

        expect((await migrated.listSessions({ kinds: ['user'] })).map(s => s.id).sort()).toEqual([
          's-coord',
          's-sched-promoted',
          's-user-named-agent-msg',
          's-user-titled',
          's-user-untitled',
          's-user-untitled-empty',
          's-user-untitled-with-agent-msg',
        ])
        expect((await migrated.listSessions({ kinds: ['worker'] })).map(s => s.id).sort()).toEqual([
          's-active-worker',
          's-orphan-handoff',
          's-orphan-notice',
          's-orphan-pure',
        ])
        expect((await migrated.listSessions({ kinds: ['schedule'] })).map(s => s.id).sort()).toEqual([
          's-sched-archived',
          's-sched-unread',
        ])
        // 按显式 ids 查询不受默认 kind 限制，仍可直达 worker 与 schedule。
        expect((await migrated.listSessions({ ids: ['s-active-worker', 's-sched-unread'] })).map(s => s.id).sort()).toEqual([
          's-active-worker',
          's-sched-unread',
        ])
        // 原条目与协作数据完整无损。
        expect((await Array.fromAsync(migrated.readEntries('s-user-untitled'))).map(e => textOf(e))).toEqual(['未命名但真实的提问'])
        expect(migrated.collaboration.getMember('s-coord', 'scout')?.sessionId).toBe('s-active-worker')

        // 既有 schedules 与 schedule_runs 保留，新增列初始为缺省（NULL）。
        const legacySchedule = migrated.schedules.get('sched-1')
        expect(legacySchedule).toMatchObject({ id: 'sched-1', title: '晨检' })
        expect(legacySchedule?.model).toBeUndefined()
        const legacyRun = migrated.schedules.getRun('run-unread')
        expect(legacyRun).toMatchObject({ id: 'run-unread', summary: '旧摘要' })
        expect(legacyRun?.finalEntryId).toBeUndefined()
        expect(legacyRun?.modelChoice).toBeUndefined()
        expect(legacyRun?.modelProvider).toBeUndefined()
        expect(legacyRun?.modelName).toBeUndefined()

        // 迁移后可同时写入 schedules.model_json、schedule_runs.model_* 与 schedule_runs.final_entry_id。
        const updatedSchedule = migrated.schedules.update({
          id: 'sched-1',
          model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
          now: T0 + 60,
        })
        expect(updatedSchedule?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

        migrated.createSession('sess-v15-new', T0 + 70, 'schedule')
        const startedRun = migrated.schedules.recordRunStart({
          id: 'run-v15-new',
          scheduleId: 'sched-1',
          sessionId: 'sess-v15-new',
          scheduledFor: T0 + 70,
          startedAt: T0 + 71,
          modelChoice: 'arcane',
          modelProvider: 'ds',
          modelName: 'deepseek-reasoner',
        })
        expect(startedRun).toMatchObject({
          modelChoice: 'arcane',
          modelProvider: 'ds',
          modelName: 'deepseek-reasoner',
        })
        const finishedRun = migrated.schedules.finishRun({
          runId: 'run-v15-new',
          outcome: 'succeeded',
          endedAt: T0 + 80,
          summary: '新摘要',
          finalEntryId: 99,
        })
        expect(finishedRun?.run).toMatchObject({
          finalEntryId: 99,
          modelChoice: 'arcane',
          modelProvider: 'ds',
          modelName: 'deepseek-reasoner',
        })
        expect(migrated.schedules.getRun('run-v15-new')).toMatchObject({
          finalEntryId: 99,
          modelChoice: 'arcane',
          modelProvider: 'ds',
          modelName: 'deepseek-reasoner',
        })
      } finally { migrated.close() }

      // 重复引导与重开保持幂等（含手动重置 schema_version='14' 复跑 migrateV14toV15）。
      prepareRecordsDir(dir)
      const resetDb = new Database(databasePathOf(dir))
      try {
        resetDb.query("UPDATE records_meta SET value = '14' WHERE key = 'schema_version'").run()
      } finally { resetDb.close() }
      prepareRecordsDir(dir)
      expect(existsSync(backupRoot)).toBe(false)
      const verifyAfterRepeat = new Database(databasePathOf(dir), { readonly: true })
      try {
        expect(
          verifyAfterRepeat.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key='schema_version'").get()?.value,
        ).toBe('15')
      } finally { verifyAfterRepeat.close() }

      const reopened = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(reopened.sessionKind('s-orphan-pure')).toBe('worker')
        expect(reopened.sessionKind('s-sched-unread')).toBe('schedule')
        expect(reopened.sessionKind('s-user-untitled')).toBe('user')
        expect(reopened.schedules.get('sched-1')?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })
        expect(reopened.schedules.getRun('run-v15-new')).toMatchObject({
          finalEntryId: 99,
          modelChoice: 'arcane',
          modelProvider: 'ds',
          modelName: 'deepseek-reasoner',
        })
      } finally { reopened.close() }
    } finally { removeDataDir(dir) }
  })

  test('initSchema 事务内原子建齐 inputs 表与 inputs_by_session_state 索引，默认 busyTimeoutMs=5000', () => {
    expect(DEFAULT_BUSY_TIMEOUT_MS).toBe(5_000)
    const dir = tempDataDir()
    try {
      const dbPath = databasePathOf(dir)
      const db = new Database(dbPath, { create: true })
      try {
        initSchema(db, dbPath)
        const tables = db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map(r => r.name)
        const indexes = db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='inputs'")
          .all()
          .map(r => r.name)
        expect(tables).toContain('inputs')
        expect(indexes).toContain('inputs_by_session_state')
      } finally {
        db.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test('readRunsAt 与 readSessionSummary 不把 SQLITE_BUSY 静默吞成空状态或结构不符', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      store.createSession(SESSION, T0)
      store.close()

      const writer = new Database(databasePathOf(dir))
      try {
        writer.exec('PRAGMA journal_mode = DELETE')
        writer.exec('BEGIN EXCLUSIVE')
        expect(() => readRunsAt(dir, 0)).toThrow(/locked|SQLITE_BUSY/i)
        expect(() => readSessionSummary(dir, SESSION, 0)).toThrow(/locked|SQLITE_BUSY/i)
        writer.exec('ROLLBACK')
      } finally {
        writer.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })
})
