import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_FULL_VERSION } from '@magic/protocol'
import { bindSessionReferences } from '@magic/agent-core'
import { attachShell } from '@magic/faux'
import { createRecordsStore, prepareRecordsDir } from '../../src/data/index.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installProjection, nativeSessionPage } from '../../src/host/manager/projection.ts'
import { readReferenceSessions } from '../../src/host/memory.ts'
import { createSessionManagement } from '../../src/host/session-management.ts'
import { newRunRecord } from '../../src/host/facts.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import { makeEngineStage } from '../support/faux-stage.ts'

const MODEL = {
  protocol: 'chat-completions' as const,
  endpoint: 'https://model.invalid/v1',
  choice: 'cantrip' as const,
  provider: 'test',
  model: 'test-model',
}

function makeProjectionCtx(base: string, store: ReturnType<typeof createRecordsStore>, executors = new Set<Executor>()): ManagerContext {
  const hooks = createEngineHooks()
  const lastRuns = new Map()
  const sessions = createSessionManagement({
    store,
    now: () => 1_700_000_100_000,
    liveOf: (sid) => [...executors].find(e => e.run.session === sid && e.run.ended === undefined),
    lastRuns,
    accepting: () => true,
    terminalOpen: () => false,
    hooks,
    changed: () => {},
  })
  const ctx = {
    options: { magic: { base, home: base } },
    paths: { dir: base, socket: join(base, 's.sock'), record: join(base, 'record.json'), runs: join(base, 'runs.json') },
    now: () => 1_700_000_100_000,
    store,
    storeClosed: false,
    stopped: false,
    executors,
    lastRuns,
    connections: { clients: new Map() },
    sessions,
    questionRequests: new Map(),
    diagnosticLog: { write: () => {} },
    identity: {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: 'test',
      serviceInstance: 'srv-filter-1',
      base,
      nodeId: 'node-local',
    },
    nodeName: 'local-node',
    cluster: { getSelfNodeId: () => 'node-local' },
    native: { changed: () => {} },
    reconcileNotice: () => undefined,
    workStopGeneration: () => 1,
    liveOf: (sid: string) => [...executors].find(e => e.run.session === sid && e.run.ended === undefined),
    publishBackground: () => {},
  } as unknown as ManagerContext
  installProjection(ctx)
  return ctx
}

describe('MAGIC-54 · 持久 session.kind 在各读面的精准过滤与直达保持', () => {
  test('主目录（session.list / nativeSessions / nativeSessionPage）、@ 引用目录与 works 投影各司其职', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'magic-surface-filter-')))
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const T0 = 1_700_000_000_000
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: [ws] })
      try {
        // 1. 普通命名用户会话 + 普通未命名用户会话
        store.serviceFor('u-titled').appendEntry({ kind: 'user', content: { text: '排查登录问题' }, at: T0 + 10 })
        store.setSessionTitle('u-titled', '登录问题', T0 + 10)
        store.serviceFor('u-untitled').appendEntry({ kind: 'user', content: { text: '未命名用户会话首句' }, at: T0 + 11 })

        // 2. 协作主会话（user）与已登记 worker（worker）
        store.serviceFor('u-coord').appendEntry({ kind: 'user', content: { text: '协调多成员排查' }, at: T0 + 20 })
        store.setSessionTitle('u-coord', '协同排查', T0 + 20)
        store.collaboration.ensureCoordinator({ collabId: 'u-coord', sessionId: 'u-coord', model: MODEL, at: T0 + 20 })
        store.createSession('w-scout', T0 + 21, 'worker')
        store.anchorSessionWorkspace('w-scout', [ws])
        store.collaboration.registerWorker({
          collabId: 'u-coord',
          name: 'scout',
          sessionId: 'w-scout',
          role: 'reviewer',
          workspaceMode: 'inherit',
          readonly: true,
          model: MODEL,
          at: T0 + 21,
        })
        store.serviceFor('w-scout').appendEntry({ kind: 'assistant', content: { text: 'scout 查证结果' }, at: T0 + 22 })

        // 3. 历史孤儿 worker（未在 collab_members，持久 kind = 'worker'）
        store.createSession('w-orphan', T0 + 25, 'worker')
        store.anchorSessionWorkspace('w-orphan', [ws])

        // 4. 定时任务：未晋升（空闲 + 运行中）与已晋升
        store.schedules.create({
          id: 'sched-daily',
          title: '每日构建',
          workspace: ws,
          prompt: '运行构建',
          trigger: { kind: 'interval', everyMs: 60_000 },
          nextRunAt: T0 + 60_000,
          now: T0,
        })
        store.createSession('sch-idle', T0 + 30, 'schedule')
        store.anchorSessionWorkspace('sch-idle', [ws])
        store.setSessionTitle('sch-idle', '每日构建', T0 + 30)
        store.schedules.recordTerminalRun({
          id: 'run-idle',
          scheduleId: 'sched-daily',
          sessionId: 'sch-idle',
          scheduledFor: T0 + 30,
          at: T0 + 31,
          outcome: 'succeeded',
          summary: 'ok',
        })

        store.createSession('sch-running', T0 + 32, 'schedule')
        store.anchorSessionWorkspace('sch-running', [ws])
        store.setSessionTitle('sch-running', '每日构建', T0 + 32)
        store.schedules.recordRunStart({
          id: 'run-running',
          scheduleId: 'sched-daily',
          sessionId: 'sch-running',
          scheduledFor: T0 + 32,
          startedAt: T0 + 32,
        })

        store.createSession('sch-promoted', T0 + 33, 'schedule')
        store.anchorSessionWorkspace('sch-promoted', [ws])
        store.setSessionTitle('sch-promoted', '已转正战报', T0 + 33)
        store.schedules.recordTerminalRun({
          id: 'run-promoted',
          scheduleId: 'sched-daily',
          sessionId: 'sch-promoted',
          scheduledFor: T0 + 33,
          at: T0 + 34,
          outcome: 'succeeded',
          summary: 'done',
        })
        store.schedules.promoteSessionRun('sch-promoted', T0 + 35)

        expect(store.sessionKind('u-titled')).toBe('user')
        expect(store.sessionKind('u-untitled')).toBe('user')
        expect(store.sessionKind('u-coord')).toBe('user')
        expect(store.sessionKind('w-scout')).toBe('worker')
        expect(store.sessionKind('w-orphan')).toBe('worker')
        expect(store.sessionKind('sch-idle')).toBe('schedule')
        expect(store.sessionKind('sch-running')).toBe('schedule')
        expect(store.sessionKind('sch-promoted')).toBe('user')

        // —— 读面 ①：nativeSessions & nativeSessionPage（TUI /resume 与 Apple 会话侧栏）——
        const workerRun = newRunRecord({ gen: 2, executionId: 'exec-w', session: 'w-scout', startedAt: T0 + 21, explicit: false })
        workerRun.busy = true
        const executors = new Set<Executor>([
          { gen: 2, executionId: 'exec-w', run: workerRun, exited: false } as unknown as Executor,
        ])
        const ctx = makeProjectionCtx(dir, store, executors)

        const expectedUserIds = ['sch-promoted', 'u-coord', 'u-titled', 'u-untitled']
        const nativeList = await ctx.nativeSessions({ archived: false })
        expect(nativeList.map(s => s.id).sort()).toEqual(expectedUserIds)

        const page = await nativeSessionPage(ctx, { archived: false })
        expect(page.sessions.map(s => s.id).sort()).toEqual(expectedUserIds)

        // —— 读面 ②：assembly conversation session.list ——
        const stage = makeEngineStage()
        const app = stage.assemble({
          records: store,
          modelFetch: async () => Response.json({ object: 'list', data: [] }),
        })
        const shell = attachShell(app.shell)
        try {
          const stateP = shell.until(e => e.kind === 'session.state')
          shell.send({ type: 'session.list' })
          const state = await stateP
          expect(state.kind === 'session.state' ? state.data.sessions.map(s => s.id).sort() : []).toEqual(expectedUserIds)
        } finally {
          shell.dispose()
          await app.shutdown()
          stage.dispose()
        }

        // —— 读面 ③：@ 引用目录（readReferenceSessions + bindSessionReferences）——
        // 保留已登记协作成员并附带 member.name；排除未晋升定时任务与历史孤儿 worker。
        const refs = await readReferenceSessions(store, { type: 'session.references', requestId: 'ref-all', query: '' })
        expect(refs.rows.map(r => r.id).sort()).toEqual([...expectedUserIds, 'w-scout'].sort())
        const scoutRef = refs.rows.find(r => r.id === 'w-scout')
        expect(scoutRef?.member).toEqual({
          name: 'scout',
          originSession: 'u-coord',
          originTitle: '协同排查',
        })
        const bound = await bindSessionReferences(
          { text: '参考 @scout', refs: [{ kind: 'session', source: 'w-scout', at: 3, marker: '@scout' }] },
          store,
        )
        expect(bound.refs?.[0]).toMatchObject({ kind: 'session', source: 'w-scout' })

        // —— 读面 ④：works / 协作投影（localNativeWorks + inspectWork）——
        const works = await ctx.localNativeWorks()
        const coordWork = works.find(w => w.session === 'u-coord')
        expect(coordWork).toBeDefined()
        expect(coordWork?.members?.map(m => m.name)).toContain('scout')
        expect(coordWork?.members?.find(m => m.name === 'scout')?.session).toBe('w-scout')
        expect(works.some(w => w.session === 'sch-running')).toBe(true)
        expect(works.some(w => w.session === 'sch-idle')).toBe(false)
        expect(works.some(w => w.session === 'w-orphan')).toBe(false)

        const inspectedWorker = await ctx.inspectWork('w-scout')
        expect(inspectedWorker?.session).toBe('u-coord')
        expect(inspectedWorker?.members?.some(m => m.session === 'w-scout' && m.name === 'scout')).toBe(true)
        const inspectedRunningSched = await ctx.inspectWork('sch-running')
        expect(inspectedRunningSched?.session).toBe('sch-running')

        // —— 读面 ⑤：显式 ID 查询与直接解析仍可触达所有会话类型 ——
        expect((await store.listSessions({ ids: ['w-scout', 'w-orphan', 'sch-idle'] })).map(s => s.id).sort()).toEqual([
          'sch-idle',
          'w-orphan',
          'w-scout',
        ])
        expect(store.readSessionSummary('w-scout')?.id).toBe('w-scout')
        expect(store.resolveSession('w-scout')).toMatchObject({ status: 'matched', session: 'w-scout' })
        expect(store.resolveSession('sch-idle')).toMatchObject({ status: 'matched', session: 'sch-idle' })

        // —— 晋升流转：未晋升定时任务 promote 后立刻出现在主目录与 @ 引用目录 ——
        expect(store.schedules.promoteSessionRun('sch-idle', T0 + 99).promoted).toBe(true)
        expect(store.sessionKind('sch-idle')).toBe('user')
        expect((await ctx.nativeSessions({ archived: false })).map(s => s.id)).toContain('sch-idle')
        const refsAfterPromote = await readReferenceSessions(store, { type: 'session.references', requestId: 'ref-2', query: '' })
        expect(refsAfterPromote.rows.map(r => r.id)).toContain('sch-idle')
      } finally {
        store.close()
      }

      // 验证经 v14→v15 原地迁移后的历史孤儿 worker 同样从主目录与 @ 引用目录消失。
      const raw = new Database(join(dir, 'records.db'))
      try {
        raw.exec(`
          ALTER TABLE sessions DROP COLUMN kind;
          UPDATE records_meta SET value = '14' WHERE key = 'schema_version';
          INSERT INTO entries (id, session, kind, content_kind, content_text, payload, at, source)
          VALUES (9999, 'w-orphan', 'agent-message', 'text', '', '{"messageId":9,"collaborationId":"c-old","senderId":"coord"}', ${T0 + 25}, 'old-root');
        `)
      } finally {
        raw.close()
      }
      prepareRecordsDir(dir)
      const migrated = createRecordsStore({ dataDir: dir, workspace: [ws] })
      try {
        const ctxAfter = makeProjectionCtx(dir, migrated)
        expect(migrated.sessionKind('w-orphan')).toBe('worker')
        expect((await ctxAfter.nativeSessions({ archived: false })).map(s => s.id)).not.toContain('w-orphan')
        const refsAfter = await readReferenceSessions(migrated, { type: 'session.references', requestId: 'ref-3', query: '' })
        expect(refsAfter.rows.map(r => r.id)).not.toContain('w-orphan')
        expect(refsAfter.rows.map(r => r.id)).toContain('w-scout')
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
