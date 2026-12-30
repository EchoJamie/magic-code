import { localCompanion, scheduleSummary } from '../../src/host/manager/companion.ts'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTROL_FRAME_BUDGET_BYTES, type KernelEvent, type ModelSwitchRequest, type QuestionAnswer, type QuestionRequest, type ScheduleTrigger } from '@magic/protocol'
import { MAX_TIMER_CHUNK_MS } from '../../src/data/index.ts'
import { createRecordsStore } from '../../src/data/index.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installProjection, nativeSessionPage } from '../../src/host/manager/projection.ts'
import { installKeepAlive } from '../../src/host/manager/keep-alive.ts'
import { installLifecycle } from '../../src/host/manager/lifecycle.ts'
import { installCommands } from '../../src/host/manager/commands.ts'
import { READONLY_COMMANDS, installReadCommands } from '../../src/host/manager/commands-read.ts'
import { installNotices } from '../../src/host/manager/notices.ts'
import { readReferenceSessions } from '../../src/host/memory.ts'
import { createSessionManagement } from '../../src/host/session-management.ts'
import {
  SCHEDULE_CONFIRM_TITLE_PREFIX,
  buildScheduledPrompt,
  installScheduler,
  normalizeScheduleWorkspace,
  type ScheduleLaunchRequest,
  type SchedulerOptions,
  type SchedulerTimerPort,
} from '../../src/host/manager/scheduler.ts'
import { newRunRecord, type RunRecord } from '../../src/host/facts.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import type { ClientConn } from '../../src/host/connections.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import { createAgentSession } from '../../src/assembly/agent-assembly/session.ts'
import { FALLBACK_WORKSPACE_ISOLATION } from '../../src/coding-defaults.ts'
import { createWorkEnvironment } from '../../src/state/work-environment.ts'

function withTempDir(fn: (ctx: { dir: string; ws: string; store: ReturnType<typeof createRecordsStore> }) => void | Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'magic-sched-unit-')))
  const ws = join(dir, 'ws')
  const { mkdirSync } = require('node:fs') as typeof import('node:fs')
  mkdirSync(ws, { recursive: true })
  const store = createRecordsStore({ dataDir: dir, workspace: [ws] })
  const cleanup = () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const out = fn({ dir, ws, store })
    if (out instanceof Promise) return out.finally(cleanup)
    cleanup()
  } catch (error) {
    cleanup()
    throw error
  }
}

function createFakeTimers() {
  let nextId = 1
  const pending = new Map<number, { fn: () => void; ms: number }>()
  const scheduled: number[] = []
  const port: SchedulerTimerPort = {
    setTimeout: (fn, ms) => {
      const id = nextId++
      pending.set(id, { fn, ms })
      scheduled.push(ms)
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimeout: (handle) => {
      pending.delete(handle as unknown as number)
    },
  }
  return {
    port,
    pending,
    scheduled,
    fireNext: () => {
      const first = pending.entries().next()
      if (first.done) return false
      const [id, item] = first.value
      pending.delete(id)
      item.fn()
      return true
    },
  }
}

function makeExecutor(gen: number, session: string | null, overrides?: Partial<RunRecord>) {
  const sent: unknown[] = []
  let closed = false
  const run = newRunRecord({ gen, executionId: `exec-${gen}`, session, startedAt: 1_000, explicit: false })
  run.ready = true
  run.connected = true
  run.everConnected = true
  Object.assign(run, overrides)
  const executor = {
    gen,
    executionId: `exec-${gen}`,
    run,
    exited: false,
    link: {
      get closed() { return closed },
      send: (frame: unknown) => { sent.push(frame); return true },
      close: () => { closed = true },
    },
  } as unknown as Executor
  return { executor, sent }
}

function makeClient(id: number, selectedSession: string | null = null, opts?: { readonlyObserver?: true }) {
  const sent: Array<Record<string, unknown>> = []
  const conn = {
    id,
    selectedSession,
    cwd: '/tmp',
    localCwd: '/tmp',
    switch: undefined,
    environment: {},
    localEnvironment: {},
    collaborationMember: undefined,
    target: undefined,
    ...(opts?.readonlyObserver ? { readonlyObserver: true as const } : {}),
    link: {
      closed: false,
      send: (frame: unknown) => {
        sent.push(frame as Record<string, unknown>)
        return true
      },
      close: () => {},
    },
  } as unknown as ClientConn
  return { conn, sent }
}

function makeHarness(
  dir: string,
  ws: string,
  store: ReturnType<typeof createRecordsStore>,
  schedulerOpts?: Partial<SchedulerOptions>,
) {
  let clock = Date.UTC(2026, 11, 25, 4, 0, 0)
  const timers = createFakeTimers()
  const hooks = createEngineHooks()
  const executors = new Set<Executor>()
  const lastRuns = new Map<string, RunRecord>()
  const clients = new Map<number, ClientConn>()
  const questionRequests = new Map()
  const launched: ScheduleLaunchRequest[] = []
  const stopReasons: Array<{ session: string | null; why: string }> = []
  const catalogRefreshes: number[] = []

  const ctx = {
    options: { magic: { home: dir, base: dir }, coding: undefined },
    paths: { dir, socket: join(dir, 's.sock'), record: join(dir, 'm.json'), runs: join(dir, 'r.json') },
    now: () => clock,
    stopGraceMs: 10,
    stopKillMs: 10,
    keepAliveMs: 1_000,
    hooks,
    store,
    executors,
    lastRuns,
    environments: new Map(),
    closingEnvironments: new Set(),
    connections: {
      clients,
      watching: (executor: Executor) => [...clients.values()].filter(c => c.target === executor),
      bind: () => {},
      syncTarget: () => {},
      retrySnapshot: () => {},
      publish: () => {},
      detach: () => {},
      dropClient: (id: number) => { clients.delete(id) },
      detachSelection: () => {},
      selectSession: (conn: ClientConn, session: string | null) => { (conn as { selectedSession: string | null }).selectedSession = session },
      selectMember: () => {},
      close: () => {},
      beginHistory: () => 1,
      historyCurrent: () => true,
      finishHistory: () => {},
    },
    mcpCatalog: [],
    mcpHost: {
      catalog: () => [],
      revision: () => 0,
      ready: async () => {},
      refreshIfStale: () => {},
      sync: async () => {},
      syncFromDiskIfChanged: async () => {},
      handleExecutorCall: () => {},
      handleExecutorCancel: () => {},
      handleExecutorRefresh: () => {},
      cancelExecutorCalls: () => {},
      pushSnapshotTo: () => {},
      shutdown: async () => {},
    },
    compactions: { active: () => false, close: () => Promise.resolve() },
    control: { ready: () => {}, retire: () => {} },
    collaboration: { settled: async () => {}, failed: async () => {}, changed: () => {}, shutdown: () => {}, executorExited: async () => {} },
    collaborationInputs: new Map(),
    questionRequests,
    diagnosticLog: { write: () => {}, close: async () => {} },
    identity: { protocol: 1, version: '0', source: '/src', serviceInstance: 'svc', base: dir },
    nodeName: 'test-node',
    stopReports: new Map(),
    stopGenerations: new WeakMap(),
    collaborationStopVersions: new Map(),
    stopContent: new WeakMap(),
    settledRuns: new WeakSet(),
    nextStopGeneration: 1,
    nextStopRequest: -1,
    stopped: false,
    storeClosed: false,
    admissionClosed: false,
    shutdownInFlight: undefined,
    probe: setInterval(() => {}, 60_000),
    server: { stop: () => {} },
    cluster: { getSelfNodeId: () => 'node-1', close: async () => {} },
    router: { close: () => {} },
    remoteWorks: { getRemoteWorks: () => [], close: () => {} },
    native: { changed: () => {}, close: () => {} },
    unsubscribeCluster: () => {},
    closeConfigWatch: async () => {},
    closeNetworkWatch: async () => {},
    settle: () => {},
    liveOf: (session: string) => [...executors].find(e => e.run.ended === undefined && e.run.session === session),
    bindEnvironment: () => {},
    deliver: () => {},
    publishBackground: () => {},
    reconcileNotice: () => undefined,
    clearTurnNotice: () => {},
    clearSessionQuestion: () => {},
    notify: () => {},
    notifyStop: async () => {},
    afterEnd: () => {},
    releaseEnvironments: () => {},
    worktree: FALLBACK_WORKSPACE_ISOLATION,
    catalog: async (conn: ClientConn) => {
      catalogRefreshes.push(conn.id)
      const sessions = await ctx.nativeSessions({ archived: false })
      conn.link.send({
        t: 'ev',
        gen: null,
        event: {
          id: 0,
          turn: null,
          at: clock,
          session: conn.selectedSession ?? '',
          kind: 'session.state',
          data: { active: conn.selectedSession ?? '', sessions },
        },
      })
    },
    pushGitState: async () => {},
    readHistory: async () => {},
    spawn: () => undefined,
  } as unknown as ManagerContext
  clearInterval(ctx.probe)

  const sessions = createSessionManagement({
    store,
    now: () => clock,
    liveOf: (s) => ctx.liveOf(s),
    lastRuns,
    accepting: () => !ctx.stopped,
    terminalOpen: () => false,
    hooks,
    changed: () => {},
  })
  ctx.sessions = sessions

  installProjection(ctx)
  // 调度夹具直接读投影，不启动终端推送和落盘定时器。
  ctx.pushRuns = () => {}
  ctx.saveRuns = () => {}
  installKeepAlive(ctx)
  installLifecycle(ctx)

  const scheduler = installScheduler(ctx, {
    timers: timers.port,
    launchRun: (request) => {
      launched.push(request)
      const { executor } = makeExecutor(launched.length + 10, request.run.sessionId, { workspace: [ws] })
      executors.add(executor)
      return { ok: true, executor }
    },
    stopExecutor: (executor, why) => {
      stopReasons.push({ session: executor.run.session, why })
      executor.run.stopping = true
    },
    ...schedulerOpts,
  })
  ctx.scheduler = scheduler
  installCommands(ctx)

  const ready = async () => {
    await hooks.run('onEngineReady', { input: {} })
  }

  return {
    ctx,
    scheduler,
    sessions,
    timers,
    hooks,
    executors,
    clients,
    questionRequests,
    launched,
    stopReasons,
    catalogRefreshes,
    now: () => clock,
    setNow: (ts: number) => { clock = ts },
    advance: (ms: number) => { clock += ms },
    ready,
  }
}

describe('Manager scheduler (Layer 1)', () => {
  test('普通未读目录已满时，仍投影较早的定时运行及停机影响', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()
    const plan = h.scheduler.create({ title: '周报', workspace: ws, prompt: '汇总', trigger: { kind: 'interval', everyMs: 60_000 } })
    h.scheduler.runNow(plan.id)
    for (let i = 1; i <= 200; i++) {
      const session = 'recent-' + i
      const at = h.now() + i
      store.createSession(session, at)
      store.attention.put({ session, at, id: session, kind: 'failed', fact: session, unread: true, deliveredTo: [] })
    }
    expect((await h.ctx.localNativeWorks()).filter(w => w.affected).map(w => w.session)).toEqual([h.launched[0]!.run.sessionId])
  }))

  test('终端目录不探测历史工作区 Git，原生目录才显示分支', () => withTempDir(async ({ dir, ws, store }) => {
    const { ctx } = makeHarness(dir, ws, store)
    store.createSession('recent', 1)
    store.anchorSessionWorkspace('recent', [ws])
    Object.assign(ctx.options, { coding: { gitObserver: { readContext: () => ({ branch: 'main', repoName: 'work', isWorktree: false }) } } })
    const [row] = await ctx.nativeSessions({})
    expect(row?.git).toBeUndefined()
    expect((await nativeSessionPage(ctx, {})).sessions[0]?.git?.branch).toBe('main')
  }))

  test('跨节点搜索保留可用结果，部分节点失败不能误报无匹配', () => withTempDir(async ({ dir, ws, store }) => {
    const { ctx } = makeHarness(dir, ws, store)
    store.createSession('recent', 1)
    store.setSessionTitle('recent', 'project', 2)
    const failed = Promise.resolve({ error: 'timeout' })
    const page = await nativeSessionPage(ctx, { search: 'project' }, [failed])
    expect(page.sessions.map(row => row.id)).toEqual(['recent'])
    expect(page.error).toBe('部分节点未能完成搜索')
    const peer = Promise.resolve({ sessions: page.sessions, total: 255, truncated: true as const })
    expect(await nativeSessionPage(ctx, { search: 'remote' }, [peer])).toMatchObject({ total: 255, truncated: true })
    const missing = await nativeSessionPage(ctx, { search: 'remote' }, [Promise.reject(new Error('offline'))])
    expect(missing.sessions).toEqual([])
    expect(missing.error).toBe('部分节点未能完成搜索')
    expect((await nativeSessionPage(ctx, { search: 'remote' })).error).toBeUndefined()
  }))

  test('浏览工作区技能不依赖登录环境', () => withTempDir(async ({ dir, ws, store }) => {
    const { ctx } = makeHarness(dir, ws, store)
    ctx.workerEnvironment = () => { throw new Error('不应加载登录环境') }
    const result = await localCompanion(ctx, { t: 'companion.skills.list', request: 'skills', workspace: ws })
    expect(result.skills).toBeDefined()
  }))

  test('目标等待输入保留提醒，只有待答问题触发审批推送', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    installNotices(h.ctx)
    await h.ready()
    const pushes: string[] = []
    h.ctx.mobilePush = (_, id) => pushes.push(id)
    store.createSession('goal', h.now())
    h.ctx.notify('goal', 'needs-you', 'goal:needs-you:1')
    expect(store.attention.list()[0]?.kind).toBe('needs-you')
    expect(pushes).toEqual([])
    h.advance(1)
    h.ctx.notify('goal', 'needs-you', 'question:approval')
    expect(pushes).toEqual(['goal'])
  }))

  test('跨端暂停空闲计划也改变伴侣摘要', () => withTempDir(({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const plan = h.scheduler.create({ title: '周报', workspace: ws, prompt: '汇总', trigger: { kind: 'interval', everyMs: 60_000 } })
    const before = scheduleSummary(h.ctx, 'local')
    h.scheduler.pause(plan.id)
    expect(scheduleSummary(h.ctx, 'local')).not.toEqual(before)
  }))

  test('计划换工程后，战报仍指向该次执行的工程', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()
    const plan = h.scheduler.create({ title: '周报', workspace: ws, prompt: '汇总', trigger: { kind: 'interval', everyMs: 60_000 } })
    h.scheduler.runNow(plan.id)
    const run = h.launched[0]!.run
    h.scheduler.update({ id: plan.id, workspace: dir })
    const result = await localCompanion(h.ctx, { t: 'companion.report', request: 'report', runId: run.id })
    expect(result.report?.workspace).toBe(ws)
  }))

  test('单定时器按 24h 分片防 32 位溢出并逐跳收敛到目标时刻', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()
    expect(h.scheduler.hasActiveTimer()).toBe(false)

    const target = h.now() + 30 * 24 * 60 * 60 * 1000 // 30 天（超过 32 位 ~24.85d）
    const created = h.scheduler.create({
      title: '远期单次任务',
      workspace: ws,
      prompt: 'check release',
      trigger: { kind: 'once', runAt: target },
    })
    expect(h.timers.pending.size).toBe(1)
    expect(h.timers.scheduled.at(-1)).toBe(MAX_TIMER_CHUNK_MS)
    expect(h.scheduler.timerTargetAt()).toBe(target)

    // 推进 24h 分片：仍未到点，重新挂上剩余 24h 分片且不触发执行
    h.advance(MAX_TIMER_CHUNK_MS)
    h.timers.fireNext()
    expect(h.launched).toHaveLength(0)
    expect(h.timers.pending.size).toBe(1)
    expect(h.timers.scheduled.at(-1)).toBe(MAX_TIMER_CHUNK_MS)

    // 直接跳到目标时刻：恰好触发一次并清空 once nextRunAt
    h.setNow(target)
    h.timers.fireNext()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0]?.schedule.id).toBe(created.id)
    expect(h.launched[0]?.run.inboxStatus).toBe('unread')
  }))

  test('重启恢复：残留 running 归为 interrupted（不计失败），周期任务长逾期不雪崩，短抖动合并为一次', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const { conn, sent } = makeClient(1)
    h.clients.set(1, conn)
    const base = h.now()

    const longMissed = store.schedules.create({
      id: 'sched-long',
      title: '长逾期周期任务',
      workspace: ws,
      prompt: 'p1',
      trigger: { kind: 'interval', everyMs: 60_000 },
      status: 'active',
      nextRunAt: base - 10 * 60_000, // 逾期 10m（> 2m 抖动窗）
      now: base - 11 * 60_000,
    })
    store.createSession('sess-lingering', base - 10 * 60_000)
    store.schedules.recordRunStart({
      id: 'run-lingering',
      scheduleId: longMissed.id,
      sessionId: 'sess-lingering',
      scheduledFor: base - 10 * 60_000,
      startedAt: base - 10 * 60_000,
    })
    const shortJitter = store.schedules.create({
      id: 'sched-jitter',
      title: '短抖动周期任务',
      workspace: ws,
      prompt: 'p2',
      trigger: { kind: 'interval', everyMs: 60_000 },
      status: 'active',
      nextRunAt: base - 30_000, // 逾期 30s（<= 2m 抖动窗）
      now: base - 90_000,
    })

    await h.ready()

    expect(store.schedules.getRun('run-lingering')?.outcome).toBe('interrupted')
    expect(store.schedules.get(longMissed.id)?.consecutiveFailures).toBe(0)
    // 长逾期直接推进到未来，绝不重放 10 次积压
    expect(store.schedules.get(longMissed.id)?.nextRunAt).toBe(base + 60_000)
    // 短抖动仅合并触发一次，并将下次触发推向未来
    expect(h.launched.map(r => r.schedule.id)).toEqual([shortJitter.id])
    expect(store.schedules.get(shortJitter.id)?.nextRunAt).toBe(base + 60_000)
    expect(sent.some(m => (m.event as { kind?: string } | undefined)?.kind === 'schedule.inbox.changed')).toBe(true)
  }))

  test('once 宽限期：15m 内补跑一次，超 15m 标 completed 并写入 interrupted 收件箱报告', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const base = h.now()
    const graceOk = store.schedules.create({
      id: 'once-ok',
      title: '宽限内单次',
      workspace: ws,
      prompt: 'run once',
      trigger: { kind: 'once', runAt: base - 10 * 60_000 },
      status: 'active',
      nextRunAt: base - 10 * 60_000,
      now: base - 20 * 60_000,
    })
    const expired = store.schedules.create({
      id: 'once-expired',
      title: '过期单次',
      workspace: ws,
      prompt: 'too late',
      trigger: { kind: 'once', runAt: base - 16 * 60_000 },
      status: 'active',
      nextRunAt: base - 16 * 60_000,
      now: base - 30 * 60_000,
    })

    await h.ready()

    expect(h.launched.map(r => r.schedule.id)).toEqual([graceOk.id])
    const expiredSched = store.schedules.get(expired.id)!
    expect(expiredSched.status).toBe('completed')
    expect(expiredSched.nextRunAt).toBeNull()
    const expiredRuns = store.schedules.listRuns({ scheduleId: expired.id })
    expect(expiredRuns).toHaveLength(1)
    expect(expiredRuns[0]).toMatchObject({
      outcome: 'interrupted',
      inboxStatus: 'unread',
    })
    expect(store.hasSession(expiredRuns[0]!.sessionId)).toBe(true)
  }))

  test('同任务不重叠、同归一化工作区 FIFO 串行排队，且前台优先让位并在 turn.end 后唤醒', () => withTempDir(async ({ dir, ws, store }) => {
    const wsLink = join(dir, 'ws-link')
    symlinkSync(ws, wsLink)
    expect(normalizeScheduleWorkspace(`${wsLink}/`)).toBe(normalizeScheduleWorkspace(ws))

    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s1 = h.scheduler.create({
      title: '任务 1',
      workspace: ws,
      prompt: 'one',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    const s2 = h.scheduler.create({
      title: '任务 2',
      workspace: `${wsLink}/`,
      prompt: 'two',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })

    // 前台会话活跃占用同一工作区
    store.createSession('fg-1', h.now())
    store.anchorSessionWorkspace('fg-1', [ws])
    const fg = makeExecutor(1, 'fg-1', { workspace: [ws], busy: true, turnActive: true })
    h.executors.add(fg.executor)

    expect(h.scheduler.runNow(s1.id).ok).toBe(true)
    expect(h.scheduler.runNow(s1.id).ok).toBe(false) // 同任务已在队列中，跳过重叠
    expect(h.scheduler.runNow(s2.id).ok).toBe(true)
    expect(h.launched).toHaveLength(0)

    // continues:true 不释放前台让位
    h.ctx.onEvent(fg.executor, { id: 1, at: h.now(), turn: 1, session: 'fg-1', kind: 'turn.end', data: { reason: 'settled', continues: true } } as unknown as KernelEvent)
    expect(h.launched).toHaveLength(0)

    // 前台真正收轮（continues:false）后 FIFO 队首 s1 自动起跑；s2 仍串行等待
    h.ctx.onEvent(fg.executor, { id: 2, at: h.now(), turn: 1, session: 'fg-1', kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    h.ctx.onEvent(fg.executor, { id: 3, at: h.now(), turn: null, session: 'fg-1', kind: 'agent.state', data: { state: 'waiting' } } as unknown as KernelEvent)
    expect(h.launched.map(r => r.schedule.id)).toEqual([s1.id])
    expect(h.scheduler.runNow(s1.id).ok).toBe(false) // 运行中跳过重叠

    // s1 期间归档保护生效
    expect(h.sessions.canArchive(h.launched[0]!.run.sessionId)).toBe(false)
    expect(h.scheduler.isScheduleSessionRunning(h.launched[0]!.run.sessionId)).toBe(true)

    // s1 收轮后 s2 按序启动，且 s1 进程退出核销后允许归档
    const s1Exec = [...h.executors].find(e => e.run.session === h.launched[0]!.run.sessionId)!
    h.ctx.onEvent(s1Exec, { id: 4, at: h.now(), turn: 1, session: s1Exec.run.session!, kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    await h.scheduler.flush()
    expect(h.launched.map(r => r.schedule.id)).toEqual([s1.id, s2.id])
    h.ctx.retire(s1Exec, '定时任务执行完毕')
    expect(h.sessions.canArchive(h.launched[0]!.run.sessionId)).toBe(true)
  }))

  test('单次任务失败后计划完成，紧急提醒直达该次战报', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const pushes: string[][] = []
    h.ctx.mobilePush = (kind, id, nodeId) => pushes.push([kind, id, nodeId!])
    await h.ready()
    const plan = h.scheduler.create({ title: '单次', workspace: ws, prompt: '检查构建', trigger: { kind: 'once', runAt: h.now() + 1_000 } })
    h.advance(1_000)
    h.timers.fireNext()
    const run = h.launched[0]!.run
    const executor = [...h.executors].find(e => e.run.session === run.sessionId)!
    h.ctx.onEvent(executor, { id: 1, at: h.now(), turn: 1, session: run.sessionId, kind: 'turn.end', data: { reason: 'error' } })
    await h.scheduler.flush()
    expect(store.schedules.get(plan.id)?.status).toBe('completed')
    expect(pushes).toEqual([['failed', run.id, 'node-1']])
  }))

  test('连续失败 3 次自动熔断 faulted，成功清零，且下次触发注入 4 行上次运行摘要', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const pushes: string[][] = []
    h.ctx.mobilePush = (kind, id, nodeId) => pushes.push([kind, id, nodeId!])
    const { conn, sent } = makeClient(1)
    h.clients.set(1, conn)
    await h.ready()

    const s = h.scheduler.create({
      title: '熔断验证',
      workspace: ws,
      prompt: '检查构建状态',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })

    // 第 1 次：无历史，不注入摘要头；成功收束
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    expect(h.launched[0]!.promptText).toBe('检查构建状态')
    const ex1 = [...h.executors].find(e => e.run.session === h.launched[0]!.run.sessionId)!
    h.ctx.onEvent(ex1, { id: 1, at: h.now(), turn: 1, session: ex1.run.session!, kind: 'model.delta', data: { channel: 'text', text: '全部测试绿灯' } } as unknown as KernelEvent)
    h.ctx.onEvent(ex1, { id: 2, at: h.now(), turn: 1, session: ex1.run.session!, kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    await h.scheduler.flush()

    expect(store.schedules.get(s.id)?.consecutiveFailures).toBe(0)
    expect(store.schedules.get(s.id)?.lastRunSummary).toBe('全部测试绿灯')

    // 连续失败 3 次：第 2 次触发携带 4 行上次运行摘要
    for (let i = 1; i <= 3; i += 1) {
      h.advance(1_000)
      expect(h.scheduler.runNow(s.id).ok).toBe(true)
      const launch = h.launched.at(-1)!
      if (i === 1) {
        expect(launch.promptText).toContain('[上次运行摘要]')
        expect(launch.promptText).toContain('结果：成功')
        expect(launch.promptText).toContain('摘要：全部测试绿灯')
        expect(launch.promptText.endsWith('\n\n检查构建状态')).toBe(true)
        const headerLines = launch.promptText.split('\n\n')[0]!.split('\n')
        expect(headerLines.length).toBe(4)
      }
      const ex = [...h.executors].find(e => e.run.session === launch.run.sessionId)!
      h.ctx.onEvent(ex, { id: 10 + i, at: h.now(), turn: 1, session: ex.run.session!, kind: 'error', data: { message: `err-${i}` } } as unknown as KernelEvent)
      h.ctx.onEvent(ex, { id: 20 + i, at: h.now(), turn: 1, session: ex.run.session!, kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
      await h.scheduler.flush()
    }

    const faulted = store.schedules.get(s.id)!
    expect(faulted.status).toBe('faulted')
    expect(pushes).toEqual([
      ['report', h.launched[0]!.run.id, 'node-1'],
      ['failed', h.launched[1]!.run.id, 'node-1'],
      ['failed', h.launched[2]!.run.id, 'node-1'],
      ['faulted', h.launched[3]!.run.id, 'node-1'],
    ])
    expect(scheduleSummary(h.ctx, 'local').faultedCount).toBe(1)
    expect(faulted.consecutiveFailures).toBe(3)
    expect(faulted.nextRunAt).toBeNull()
    expect(sent.some(m => {
      const ev = m.event as { kind?: string; data?: { action?: string } } | undefined
      return ev?.kind === 'schedule.changed' && ev.data?.action === 'faulted'
    })).toBe(true)

    // 熔断期间允许手动试跑，成功只推送战报。
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    const retry = h.launched.at(-1)!.run
    const executor = [...h.executors].find(e => e.run.session === retry.sessionId)!
    h.ctx.onEvent(executor, { id: 1, at: h.now(), turn: 1, session: retry.sessionId, kind: 'turn.end', data: { reason: 'settled' } })
    await h.scheduler.flush()
    expect(pushes.slice(4)).toEqual([['report', retry.id, 'node-1']])
    expect(store.schedules.get(s.id)?.status).toBe('faulted')

    // 显式恢复清零计数并重新挂表
    const resumed = h.scheduler.resume(s.id)!
    expect(resumed.status).toBe('active')
    expect(resumed.consecutiveFailures).toBe(0)
    expect(resumed.nextRunAt).not.toBeNull()

    // 验证 buildScheduledPrompt 无历史返回原文本
    expect(buildScheduledPrompt({ ...resumed, lastRunAt: null, lastRunOutcome: null, lastRunSummary: null })).toBe(resumed.prompt)
  }))

  test('无人值守护栏：schedule 执行期即使有窗口观看也立即拒答 secret-auth 并阻断 schedule 写操作', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s = h.scheduler.create({
      title: '需要 sudo',
      workspace: ws,
      prompt: 'check',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    h.scheduler.runNow(s.id)
    const run = h.launched[0]!.run
    const ex = [...h.executors].find(e => e.run.session === run.sessionId)!
    const { conn } = makeClient(1, run.sessionId)
    ;(conn as { target?: Executor }).target = ex
    h.clients.set(1, conn)

    const sentBefore = (ex.link.send as unknown as { mock?: unknown }) && []
    void sentBefore
    const captured: unknown[] = []
    ;(ex.link as { send: (m: unknown) => boolean }).send = (m) => { captured.push(m); return true }

    // 即使有窗口在线，secret-auth 也立即取消且不挂起 questionRequests
    h.ctx.onExecutorMessage(ex, { t: 'question.request', question: { kind: 'secret-auth', requestId: 'q-sudo', command: 'sudo ls' } })
    expect(h.questionRequests.size).toBe(0)
    expect(captured).toContainEqual({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: 'q-sudo', cancelled: true } })

    // 无人值守期禁止写 schedules（防递归自调度）
    const mutateRes = await h.scheduler.handleExecutorMutation(ex, {
      action: 'create',
      title: 'self-spawn',
      workspace: ws,
      prompt: 'loop',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    expect(mutateRes.ok).toBe(false)
    expect(store.schedules.list()).toHaveLength(1)
  }))

  test('Inbox 隔离与读净写晋升：/resume 过滤未晋升会话，history.read 不改状态，首条用户回复原子晋升并广播', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const { conn, sent } = makeClient(1)
    h.clients.set(1, conn)
    await h.ready()

    store.createSession('normal-1', h.now())
    const s = h.scheduler.create({
      title: '日报任务',
      workspace: ws,
      prompt: 'daily summary',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    h.scheduler.runNow(s.id)
    const run = h.launched[0]!.run

    // /resume（无 ids 目录枚举）过滤未晋升调度会话；按显式 ids 仍可读
    const dirSessions = await h.ctx.nativeSessions({ archived: false })
    expect(dirSessions.map(x => x.id)).toEqual(['normal-1'])
    const exactLookup = await h.ctx.nativeSessions({ ids: [run.sessionId], archived: false })
    expect(exactLookup.map(x => x.id)).toEqual([run.sessionId])

    // history.read 保持读净
    await h.ctx.onCommand(conn, null, { type: 'history.read', session: run.sessionId })
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')

    // local: true 与非 user origin 均不晋升
    expect(h.scheduler.promoteIfNeeded(run.sessionId, 'user', true)).toBe(false)
    expect(h.scheduler.promoteIfNeeded(run.sessionId, 'schedule')).toBe(false)
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')

    // 只读连接放行 schedule.list / schedule.runs，拒绝 schedule.pause
    expect(READONLY_COMMANDS.has('schedule.list')).toBe(true)
    expect(READONLY_COMMANDS.has('schedule.runs')).toBe(true)
    const ro = makeClient(2, null, { readonlyObserver: true })
    h.clients.set(2, ro.conn)
    await h.ctx.onCommand(ro.conn, null, { type: 'schedule.list', requestId: 'r1' })
    await h.ctx.onCommand(ro.conn, null, { type: 'schedule.pause', id: s.id })
    expect(ro.sent.some(m => (m.event as { kind?: string } | undefined)?.kind === 'schedule.catalog')).toBe(true)
    expect(ro.sent.some(m => m.t === 'line')).toBe(true)

    // 首条真实用户 input.submit 在准入前原子晋升，并广播 session.state + schedule.inbox.changed
    ;(conn as { selectedSession: string | null }).selectedSession = run.sessionId
    const liveExec = [...h.executors].find(e => e.run.session === run.sessionId)!
    ;(conn as { target?: Executor }).target = liveExec
    sent.length = 0
    await h.ctx.onCommand(conn, null, { type: 'input.submit', text: '继续展开第二条建议', origin: 'user' })
    await new Promise<void>(resolve => setImmediate(resolve))

    const promoted = store.schedules.getRun(run.id)!
    expect(promoted.inboxStatus).toBe('promoted')
    expect(promoted.promotedAt).toBe(h.now())
    expect(sent.some(m => (m.event as { kind?: string } | undefined)?.kind === 'schedule.inbox.changed')).toBe(true)
    expect(sent.some(m => {
      const ev = m.event as { kind?: string; data?: { sessions?: Array<{ id: string }> } } | undefined
      return ev?.kind === 'session.state' && (ev.data?.sessions ?? []).some(x => x.id === run.sessionId)
    })).toBe(true)
    const afterPromote = await h.ctx.nativeSessions({ archived: false })
    expect(afterPromote.map(x => x.id)).toContain(run.sessionId)
  }))

  test('伴侣接续协作复用成员启动流程，旧代仍在回收时不受理新输入', () => withTempDir(async ({ dir, ws, store }) => {
    const { ctx } = makeHarness(dir, ws, store)
    const session = 'main-sess'
    store.createSession(session, 1_000)
    store.collaboration.ensureCoordinator({
      collabId: session, sessionId: session, at: 1_000,
      model: { protocol: 'chat-completions', endpoint: 'https://x', choice: 'cantrip', provider: 'p', model: 'm' },
    })
    ctx.workerEnvironment = () => ({})
    ctx.lastRuns.set(session, makeExecutor(1, session, { ended: { at: 2_000, why: '异常退出', kind: 'crashed' }, reclaimPending: true }).executor.run)
    await expect(localCompanion(ctx, { t: 'companion.session.submit', session, request: 'resume', input: { text: '继续' } }))
      .rejects.toThrow('该成员上一次执行的资源尚未确认释放')
    expect(store.serviceFor(session).inputs.list()).toBeEmpty()
  }))

  test('伴侣排队接管定时会话后，编辑待办仍保留执行者并以新正文晋升', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()
    const schedule = h.scheduler.create({ title: '日报', workspace: ws, prompt: '日报', trigger: { kind: 'interval', everyMs: 60_000 } })
    h.scheduler.runNow(schedule.id)
    const { id, sessionId: session } = h.launched[0]!.run
    const executor = h.ctx.liveOf(session)!
    h.ctx.onEvent(executor, { id: 1, at: h.now(), turn: 1, session, kind: 'turn.start', data: {} })
    const response = await localCompanion(h.ctx, { t: 'companion.session.submit', request: 'queue', session, input: { text: '继续', goal: true } })
    expect(response.session).toBe(session)
    const inputs = store.serviceFor(session).inputs
    const pending = inputs.list().at(-1)!
    expect(inputs.edit(pending.ref, pending.revision, { text: '继续分析' })).toBe(true)
    h.ctx.onEvent(executor, { id: 2, at: h.now(), turn: 1, session, kind: 'turn.end', data: { reason: 'settled' } })
    expect(store.schedules.getRun(id)).toMatchObject({ outcome: 'succeeded', inboxStatus: 'unread' })
    expect(h.stopReasons).toBeEmpty()
    const row = inputs.list().at(-1)!
    inputs.hold(row.ref, '用户中断')
    h.ctx.onEvent(executor, { id: 3, at: h.now(), turn: null, session, kind: 'input.settled', data: { ref: row.ref, ok: false, reason: '用户中断' } })
    const { conn } = makeClient(7, session)
    h.clients.set(conn.id, conn)
    await h.ctx.onCommand(conn, null, { type: 'input.manage', action: 'consume', ref: row.ref, revision: row.revision })
    const entry = inputs.consume(row.ref, row.revision, { kind: 'user', at: h.now(), content: { text: row.input.text } })!
    const revision = h.scheduler.revision
    h.ctx.onEvent(executor, { id: 4, at: h.now(), turn: null, session, kind: 'message.user', data: { entry, refs: [row.ref] } })
    expect(store.schedules.getRun(id)?.inboxStatus).toBe('promoted')
    expect(store.goal.getGoal(session)?.text).toBe('继续分析')
    expect(h.scheduler.revision).toBeGreaterThan(revision)
  }))

  test('对话委派确认卡：取消零副作用，确认后落库并重挂单定时器', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    store.createSession('main-1', h.now())
    const { executor } = makeExecutor(2, 'main-1', { workspace: [ws] })
    h.executors.add(executor)
    const { conn, sent } = makeClient(1, 'main-1')
    ;(conn as { target?: Executor }).target = executor
    h.clients.set(1, conn)

    const trigger: ScheduleTrigger = { kind: 'interval', everyMs: 5 * 60_000 }
    // 1. 取消（feedback）
    const cancelPromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'create',
      title: '巡检 PR',
      workspace: ws,
      prompt: 'check open PRs',
      trigger,
    })
    const q1 = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    expect(q1.title).toBe(`${SCHEDULE_CONFIRM_TITLE_PREFIX}创建`)
    expect(q1.summary.join('\n')).toContain('巡检 PR')
    expect(q1.summary.join('\n')).toContain(ws)
    expect(q1.summary.join('\n')).toContain('每 5 分钟')
    expect(q1.summary.join('\n')).toContain('check open PRs')

    h.ctx.answerQuestion(conn, {
      t: 'question.answer',
      answer: { kind: 'choice-input', requestId: q1.requestId, action: 'feedback', text: '先不要建' } satisfies QuestionAnswer,
    })
    const cancelOutcome = await cancelPromise
    expect(cancelOutcome).toEqual({ ok: false, cancelled: true, reason: '先不要建' })
    expect(store.schedules.list()).toHaveLength(0)

    // 2. 确认（approve）
    sent.length = 0
    const approvePromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'create',
      title: '巡检 PR',
      workspace: ws,
      prompt: 'check open PRs',
      trigger,
    })
    const q2 = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    h.ctx.dropConnection(conn.id)
    const next = makeClient(2, 'main-1')
    const resumed = { ...next.conn, target: executor }
    h.clients.set(2, resumed)
    h.ctx.replayQuestions(resumed, 'main-1', executor)
    expect(next.sent).toContainEqual({ t: 'question.request', question: q2 })
    h.ctx.answerQuestion(resumed, {
      t: 'question.answer',
      answer: { kind: 'choice-input', requestId: q2.requestId, action: 'approve' } satisfies QuestionAnswer,
    })
    const approveOutcome = await approvePromise
    expect(approveOutcome.ok).toBe(true)
    expect(store.schedules.list()).toHaveLength(1)
    expect(h.scheduler.hasActiveTimer()).toBe(true)

    // 删除含未读报告的任务后，广播 schedule.catalog 同步下降后的 unreadCount
    const createdId = store.schedules.list()[0]!.id
    store.createSession('del-unread-sess', h.now())
    store.schedules.recordRunStart({
      id: 'del-unread-run',
      scheduleId: createdId,
      sessionId: 'del-unread-sess',
      scheduledFor: h.now(),
      startedAt: h.now(),
      inboxStatus: 'unread',
    })
    expect(store.schedules.countUnread()).toBe(1)
    next.sent.length = 0
    expect(h.scheduler.remove(createdId, 'del-req')).toBe(true)
    expect(store.schedules.countUnread()).toBe(0)
    expect(next.sent.some(m => {
      const ev = m.event as { kind?: string; data?: { unreadCount?: number; schedules?: unknown[] } } | undefined
      return ev?.kind === 'schedule.catalog' && ev.data?.unreadCount === 0 && ev.data?.schedules?.length === 0
    })).toBe(true)
  }))

  test('session.ts：主会话暴露 schedule 工具且 Worker 不暴露；origin=schedule 时阻断写操作与交互 sudoAuth', () => withTempDir(async ({ dir, ws, store }) => {
    store.createSession('main-sess', 1_000)
    store.createSession('worker-sess', 1_000)
    store.collaboration.ensureCoordinator({
      collabId: 'main-sess',
      sessionId: 'main-sess',
      model: { protocol: 'chat-completions', endpoint: 'https://x', choice: 'cantrip', provider: 'p', model: 'm' },
      at: 1_000,
    })
    store.collaboration.registerWorker({
      collabId: 'main-sess',
      name: 'worker-1',
      sessionId: 'worker-sess',
      model: { protocol: 'chat-completions', endpoint: 'https://x', choice: 'cantrip', provider: 'p', model: 'm' },
      readonly: false,
      at: 1_000,
    })

    const stubCoding = {
      tools: [],
      createSession: (opts: { sudo?: { authenticate: (r: { command: string }) => Promise<unknown> } }) => {
        capturedSudo = opts.sudo
        return {
          tools: [],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          tailBlocks: [],
          promptSections: () => [],
          formatRules: () => '',
          ownNoteCall: () => false,
        }
      },
      rules: { load: async () => ({ documents: [], problems: [], truncated: false }) },
      git: { readContext: () => null },
      workspace: { create: ({ roots }: { roots: readonly string[] }) => ({ roots: () => roots, defaultRoot: () => roots[0]! }) },
    }
    let capturedSudo: { authenticate: (r: { command: string }) => Promise<unknown> } | undefined
    const makeSession = (sessionId: string) => {
      const sink = { emit: () => {}, subscribe: () => () => {} }
      let mutateCalls = 0
      const opened = createAgentSession({
        session: sessionId,
        magic: { home: dir, base: dir },
        coding: stubCoding as unknown as Parameters<typeof createAgentSession>[0]['coding'],
        context: undefined,
        prompt: undefined,
        webSource: undefined,
        modelGateway: () => ({ stream: () => { throw new Error('unused') } }),
        collaboration: async () => ({ ok: false, reason: 'unused' }),
        collaborationChanged: undefined,
        loaded: { path: join(dir, 'config.json'), config: { providers: {}, models: {}, workspaceRoots: [ws], defaultTier: 'cantrip' } } as unknown as Parameters<typeof createAgentSession>[0]['loaded'],
        recordsStore: store,
        workspace: { roots: () => [ws], defaultRoot: () => ws } as unknown as Parameters<typeof createAgentSession>[0]['workspace'],
        isolation: undefined,
        sudoAuth: { authenticate: async () => ({ ok: true as const }) },
        scheduleMutate: async () => { mutateCalls += 1; return { ok: true } },
        sink,
        now: () => 2_000,
        signal: new AbortController().signal,
        network: createWorkEnvironment({}),
        projectRules: { load: async () => ({ documents: [], problems: [], truncated: false }) },
        skills: { discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false, reason: 'none' }) } as unknown as Parameters<typeof createAgentSession>[0]['skills'],
        materials: { load: async () => ({ ok: false, reason: 'none' }) } as unknown as Parameters<typeof createAgentSession>[0]['materials'],
        mcpTools: () => [],
        setTitle: undefined,
        goal: undefined,
        model: {
          create: () => undefined,
          cantrip: () => ({ failure: 'none' } as never),
          canDistill: () => false,
          connections: () => 1,
          webSource: () => ({ ok: false, reason: 'none' } as never),
        },
      })
      return { opened, getMutateCalls: () => mutateCalls, sudo: capturedSudo }
    }

    const main = makeSession('main-sess')
    expect(main.opened.tools.definitions().map(t => t.name)).toContain('schedule')
    const worker = makeSession('worker-sess')
    expect(worker.opened.tools.definitions().map(t => t.name)).not.toContain('schedule')

    // 未晋升调度会话：schedule 工具动态拦截写操作（可写 schema 便于晋升后实时解锁），且 sudoAuth 立即 fail-fast 不挂起
    store.createSession('sched-sess', 1_000)
    store.schedules.create({
      id: 'sched-1',
      title: '定时巡检',
      workspace: ws,
      prompt: 'p',
      trigger: { kind: 'interval', everyMs: 60_000 },
      nextRunAt: 61_000,
      now: 1_000,
    })
    store.schedules.recordRunStart({
      id: 'run-1',
      scheduleId: 'sched-1',
      sessionId: 'sched-sess',
      scheduledFor: 61_000,
      startedAt: 61_000,
    })
    const sched = makeSession('sched-sess')
    const sudoOutcome = await sched.sudo!.authenticate({ command: 'sudo ls' })
    expect(sudoOutcome).toMatchObject({ ok: false, reason: 'failed' })
    const dispatchRes = await sched.opened.tools.invoke(
      { id: 'call-1', name: 'schedule', args: { action: 'create', title: 'x', workspace: ws, prompt: 'y', trigger: { kind: 'interval', everyMs: 60_000 } } },
      { origin: 'schedule' },
    )
    expect(dispatchRes.ok).toBe(false)
    expect(sched.getMutateCalls()).toBe(0)

    // 即使在未晋升会话中收到 origin='background'，仍保持无人值守护栏
    const bgDispatchRes = await sched.opened.tools.invoke(
      { id: 'call-2', name: 'schedule', args: { action: 'create', title: 'x', workspace: ws, prompt: 'y', trigger: { kind: 'interval', everyMs: 60_000 } } },
      { origin: 'background' },
    )
    expect(bgDispatchRes.ok).toBe(false)
    expect(sched.getMutateCalls()).toBe(0)
    expect(await sched.sudo!.authenticate({ command: 'sudo id' })).toMatchObject({ ok: false, reason: 'failed' })

    // 活执行者内会话晋升后，无需重启即可解锁 schedule 写操作与 sudoAuth
    store.schedules.promoteSessionRun('sched-sess', 2_500)
    const promotedDispatch = await sched.opened.tools.invoke(
      { id: 'call-3', name: 'schedule', args: { action: 'create', title: 'new', workspace: ws, prompt: 'y', trigger: { kind: 'interval', everyMs: 60_000 } } },
      { origin: 'user' },
    )
    expect(promotedDispatch.ok).toBe(true)
    expect(sched.getMutateCalls()).toBe(1)
    expect(await sched.sudo!.authenticate({ command: 'sudo id' })).toEqual({ ok: true })
  }))

  test('运行或排队期间周期任务逾期不触发 setTimeout(0) 空转并向前推进 nextRunAt', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s = h.scheduler.create({
      title: '高频任务',
      workspace: ws,
      prompt: 'tick',
      trigger: { kind: 'interval', everyMs: 5_000 },
    })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    expect(h.launched).toHaveLength(1)

    // 模拟运行耗时超过 interval：推进 6s，周期任务仍在 runningBySchedule 中
    h.advance(6_000)
    h.timers.fireNext()
    expect(h.launched).toHaveLength(1)
    expect(h.timers.scheduled.every(ms => ms > 0)).toBe(true)
    expect(store.schedules.get(s.id)?.nextRunAt).toBe(h.now() + 5_000)
  }))

  test('input.settled 拒绝时立即失败收口、计入失败次数并释放工作区 FIFO 队列', () => withTempDir(async ({ dir, ws, store }) => {
    let captureRef: ((ref: string) => void) | undefined
    const h = makeHarness(dir, ws, store, {
      launchRun: (request) => {
        captureRef = request.onInputRef
        request.onInputRef?.(`ref-${request.run.id}`)
        h.launched.push(request)
        const { executor } = makeExecutor(h.launched.length + 20, request.run.sessionId, { workspace: [ws] })
        h.executors.add(executor)
        return { ok: true, executor }
      },
    })
    await h.ready()

    const s1 = h.scheduler.create({ title: 'S1', workspace: ws, prompt: 'p1', trigger: { kind: 'interval', everyMs: 60_000 } })
    const s2 = h.scheduler.create({ title: 'S2', workspace: ws, prompt: 'p2', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s1.id).ok).toBe(true)
    expect(h.scheduler.runNow(s2.id).ok).toBe(true)
    expect(h.launched).toHaveLength(1)
    expect(captureRef).toBeDefined()

    const run1 = h.launched[0]!.run
    const ex1 = [...h.executors].find(e => e.run.session === run1.sessionId)!
    // 无关 ref 的拒绝不应误杀已知 inputRef 的运行
    h.ctx.onEvent(ex1, { id: 1, at: h.now(), turn: null, session: run1.sessionId, kind: 'input.settled', data: { ok: false, ref: 'other-ref', reason: 'noise' } } as unknown as KernelEvent)
    expect(h.scheduler.isScheduleSessionRunning(run1.sessionId)).toBe(true)

    // 匹配 inputRef 的拒绝必须立刻失败收口并推进 S2
    h.ctx.onEvent(ex1, { id: 2, at: h.now(), turn: null, session: run1.sessionId, kind: 'input.settled', data: { ok: false, ref: `ref-${run1.id}`, reason: '无可用模型' } } as unknown as KernelEvent)
    await h.scheduler.flush()

    expect(store.schedules.getRun(run1.id)?.outcome).toBe('failed')
    expect(store.schedules.get(s1.id)?.consecutiveFailures).toBe(1)
    expect(h.launched.map(r => r.schedule.id)).toEqual([s1.id, s2.id])
  }))

  test('defaultLaunchRun 在 ctx.spawn 失败或抛错时驳回待办输入，不留孤儿 pending 行', () => withTempDir(async ({ dir, ws, store }) => {
    let spawnShouldThrow = false
    const h = makeHarness(dir, ws, store, { launchRun: undefined })
    ;(h.ctx as { spawn: ManagerContext['spawn'] }).spawn = () => {
      if (spawnShouldThrow) throw new Error('spawn boom')
      return undefined
    }
    await h.ready()

    const s = h.scheduler.create({ title: '启动失败', workspace: ws, prompt: 'p', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    await h.scheduler.flush()
    const firstRun = store.schedules.listRuns({ scheduleId: s.id })[0]!
    expect(firstRun.outcome).toBe('failed')
    expect(store.serviceFor(firstRun.sessionId).inputs.list().filter(i => i.state === 'pending')).toHaveLength(0)

    spawnShouldThrow = true
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    await h.scheduler.flush()
    const secondRun = store.schedules.listRuns({ scheduleId: s.id })[0]!
    expect(secondRun.outcome).toBe('failed')
    expect(store.serviceFor(secondRun.sessionId).inputs.list().filter(i => i.state === 'pending')).toHaveLength(0)
  }))

  test('input.submit 在 spawn 失败或待办已满时不误晋升未晋升报告会话', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const { conn } = makeClient(1)
    h.clients.set(1, conn)
    await h.ready()

    const s = h.scheduler.create({ title: '防误晋升', workspace: ws, prompt: 'p', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    const run = h.launched[0]!.run
    ;(conn as { selectedSession: string | null }).selectedSession = run.sessionId

    // 1. 无活执行者且 spawn 返回 undefined → 不晋升
    const liveExec = [...h.executors].find(e => e.run.session === run.sessionId)!
    h.executors.delete(liveExec)
    ;(conn as { target?: Executor }).target = undefined
    ;(h.ctx as { spawn: ManagerContext['spawn'] }).spawn = () => undefined
    await h.ctx.onCommand(conn, null, { type: 'input.submit', text: 'reply 1', origin: 'user' })
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')

    h.executors.add(liveExec)
    ;(conn as { target?: Executor }).target = liveExec
    h.ctx.workerEnvironment = () => ({})
    const submit = () => localCompanion(h.ctx, { t: 'companion.session.submit', request: 'reply', session: run.sessionId, input: { text: '继续' } })
    const live = h.ctx.liveOf
    const retiring = live(run.sessionId)!
    retiring.run.stopping = true
    const exit = Promise.withResolvers<string>()
    Object.assign(retiring, { spawned: { onExit: (listener: (reason: string) => void) => exit.promise.then(listener) } })
    const reply = submit()
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')
    h.ctx.liveOf = () => undefined
    exit.resolve('done')
    await expect(reply).rejects.toThrow('无法启动执行进程')
    retiring.run.stopping = false
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')
    h.ctx.liveOf = live

    // 2. 待办队列已满（100 条）→ acceptInput 拒绝且不晋升
    const inputs = store.serviceFor(run.sessionId).inputs
    for (let i = 0; i < 100; i += 1) {
      inputs.accept({ ref: `fill-${i}`, text: `t-${i}`, origin: 'user' }, h.now())
    }
    let changes = 0
    h.ctx.pushRuns = () => { changes++ }
    await h.ctx.onCommand(conn, null, { type: 'input.submit', text: 'overflow', origin: 'user' })
    expect(changes).toBe(1)
    expect((await submit()).error).toBe('待办已满')
    expect(changes).toBe(2)
    expect(store.schedules.getRun(run.id)?.inboxStatus).toBe('unread')
  }))

  test('schedule.update 修改 workspace 重排到新队列，修改 trigger 清除过期的自动排队项', () => withTempDir(async ({ dir, ws, store }) => {
    const wsB = join(dir, 'ws-b')
    const { mkdirSync } = require('node:fs') as typeof import('node:fs')
    mkdirSync(wsB, { recursive: true })
    const h = makeHarness(dir, ws, store)
    await h.ready()

    // 让 ws 处于前台忙碌状态，使任务停留在队列中
    store.createSession('fg-ws', h.now())
    store.anchorSessionWorkspace('fg-ws', [ws])
    const fg = makeExecutor(1, 'fg-ws', { workspace: [ws], busy: true, turnActive: true })
    h.executors.add(fg.executor)

    const sMove = h.scheduler.create({ title: '迁移队列', workspace: ws, prompt: 'move', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(sMove.id).ok).toBe(true)
    expect(h.launched).toHaveLength(0)

    // workspace 改到空闲 wsB 后，应立即从 ws 迁至 wsB 并起跑
    h.scheduler.update({ id: sMove.id, workspace: wsB })
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0]?.schedule.id).toBe(sMove.id)
    expect(h.launched[0]?.workspaceKey).toBe(normalizeScheduleWorkspace(wsB))

    // 自动触发进入队列后，更新 trigger 应清除旧的自动排队项
    const sResched = h.scheduler.create({
      title: '改期任务',
      workspace: ws,
      prompt: 'resched',
      trigger: { kind: 'once', runAt: h.now() + 1_000 },
    })
    h.advance(1_000)
    h.timers.fireNext()
    expect(h.launched).toHaveLength(1) // ws 仍被 fg 占用，停留在队列中

    const futureAt = h.now() + 60 * 60_000
    h.scheduler.update({ id: sResched.id, trigger: { kind: 'once', runAt: futureAt } })
    // 释放 fg 后，旧的过期自动触发不得起跑
    h.ctx.onEvent(fg.executor, { id: 1, at: h.now(), turn: 1, session: 'fg-ws', kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    h.ctx.onEvent(fg.executor, { id: 2, at: h.now(), turn: null, session: 'fg-ws', kind: 'agent.state', data: { state: 'waiting' } } as unknown as KernelEvent)
    expect(h.launched).toHaveLength(1)
  }))

  test('隔离与删任务在途保护：不写入 attention、不入 @session/welcome/history 通知，删任务保持护栏并推进队列', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    installNotices(h.ctx)
    const readCmd = installReadCommands(h.ctx)
    const { conn, sent } = makeClient(1)
    h.clients.set(1, conn)
    await h.ready()

    store.createSession('normal-ref', h.now())
    const s1 = h.scheduler.create({ title: 'S1', workspace: ws, prompt: 'p1', trigger: { kind: 'interval', everyMs: 60_000 } })
    const s2 = h.scheduler.create({ title: 'S2', workspace: ws, prompt: 'p2', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s1.id).ok).toBe(true)
    expect(h.scheduler.runNow(s2.id).ok).toBe(true)
    const run1 = h.launched[0]!.run
    const ex1 = [...h.executors].find(e => e.run.session === run1.sessionId)!
    ex1.run.lastTurn = 'error'

    // notifyStop 跳过未晋升调度会话，不写 attention_items
    await h.ctx.notifyStop(ex1.run, { id: 1, at: h.now(), turn: 1, session: run1.sessionId, kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
    expect(store.attention.list()).toHaveLength(0)

    // 伴侣计入停机影响，既有残留通知不随运行态一起暴露。
    store.attention.put({
      id: 'attn-stale-1',
      session: run1.sessionId,
      kind: 'failed',
      fact: 'stale',
      at: h.now(),
      unread: true,
      deliveredTo: [],
    })
    const refs = await readReferenceSessions(store, { type: 'session.references', requestId: 'ref-1', query: '' })
    expect(refs.rows.map(x => x.id)).toEqual(['normal-ref'])
    const works = await h.ctx.nativeWorks()
    const active = works.find(w => w.session === run1.sessionId)
    expect(active).toMatchObject({ affected: true, state: 'running', since: run1.startedAt, canArchive: false })
    expect(active?.currentNotice).toBeUndefined()
    expect(scheduleSummary(h.ctx, 'local')).toMatchObject({ runningCount: 1, unreadCount: 0 })
    ;(conn as { selectedSession: string | null }).selectedSession = run1.sessionId
    sent.length = 0
    await readCmd.readHistory(conn, run1.sessionId)
    expect(sent.some(m => m.t === 'notice')).toBe(false)

    // 删除在途任务：即使有 watcher 仍停掉执行者、保持 isScheduleTurn 阻断交互直到 retire、并推进 S2
    ;(conn as { target?: Executor }).target = ex1
    const captured: unknown[] = []
    ;(ex1.link as { send: (m: unknown) => boolean }).send = (m) => { captured.push(m); return true }
    expect(h.scheduler.remove(s1.id, 'del-1')).toBe(true)
    expect(h.stopReasons.some(r => r.session === run1.sessionId)).toBe(true)
    expect(h.launched.map(r => r.schedule.id)).toEqual([s1.id, s2.id])

    h.ctx.onExecutorMessage(ex1, { t: 'question.request', question: { kind: 'secret-auth', requestId: 'q-after-del', command: 'sudo ls' } })
    expect(h.questionRequests.size).toBe(0)
    expect(captured).toContainEqual({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: 'q-after-del', cancelled: true } })
    const postDelMutate = await h.scheduler.handleExecutorMutation(ex1, {
      action: 'create',
      title: 'after-del',
      workspace: ws,
      prompt: 'x',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    expect(postDelMutate.ok).toBe(false)

    // 模拟退场途中晚到的 turn.end 触发 ensureSession 复活幽灵会话，retire 后应彻底清除
    store.appendEvent({
      id: 99,
      at: h.now(),
      turn: 1,
      session: run1.sessionId,
      kind: 'turn.end',
      data: { reason: 'aborted' },
    } as unknown as KernelEvent)
    expect(store.hasSession(run1.sessionId)).toBe(true)

    h.ctx.retire(ex1, '已删除')
    expect(store.hasSession(run1.sessionId)).toBe(false)
    expect((await h.ctx.nativeSessions({ archived: false })).map(x => x.id)).not.toContain(run1.sessionId)

    // 非 active 但仍存活的旧未晋升运行执行者（如被打开观看）在删任务时也应被停掉并在 retire 后清理复活行
    const oldSched = h.scheduler.create({ title: '旧运行观看', workspace: ws, prompt: 'old', trigger: { kind: 'interval', everyMs: 60_000 } })
    const oldSessionId = 'old-unpromoted-watched'
    store.createSession(oldSessionId, h.now())
    store.schedules.recordRunStart({
      id: 'old-run-1',
      scheduleId: oldSched.id,
      sessionId: oldSessionId,
      scheduledFor: h.now(),
      startedAt: h.now(),
      inboxStatus: 'unread',
    })
    store.schedules.finishRun({ runId: 'old-run-1', outcome: 'succeeded', endedAt: h.now(), summary: 'done' })
    const oldExec = makeExecutor(77, oldSessionId, { workspace: [ws] }).executor
    h.executors.add(oldExec)
    expect(h.scheduler.remove(oldSched.id, 'del-old')).toBe(true)
    expect(h.stopReasons.some(r => r.session === oldSessionId)).toBe(true)
    store.appendEvent({
      id: 100,
      at: h.now(),
      turn: 1,
      session: oldSessionId,
      kind: 'turn.end',
      data: { reason: 'aborted' },
    } as unknown as KernelEvent)
    expect(store.hasSession(oldSessionId)).toBe(true)
    h.ctx.retire(oldExec, '已删除')
    expect(store.hasSession(oldSessionId)).toBe(false)
  }))

  test('schedule.runNow 重复跳过与未找到命令广播带 note 的 schedule.catalog；空标题委派直接拒绝', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const { conn, sent } = makeClient(1)
    h.clients.set(1, conn)
    await h.ready()

    const s = h.scheduler.create({ title: '去重测试', workspace: ws, prompt: 'p', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)

    sent.length = 0
    await h.ctx.onCommand(conn, null, { type: 'schedule.runNow', id: s.id, requestId: 'dup-1' })
    expect(sent.some(m => {
      const ev = m.event as { kind?: string; data?: { requestId?: string; note?: string } } | undefined
      return ev?.kind === 'schedule.catalog' && ev.data?.requestId === 'dup-1' && typeof ev.data?.note === 'string' && ev.data.note.includes('跳过')
    })).toBe(true)

    sent.length = 0
    await h.ctx.onCommand(conn, null, { type: 'schedule.pause', id: 'missing-id', requestId: 'miss-1' })
    expect(sent.some(m => {
      const ev = m.event as { kind?: string; data?: { requestId?: string; note?: string } } | undefined
      return ev?.kind === 'schedule.catalog' && ev.data?.requestId === 'miss-1' && typeof ev.data?.note === 'string' && ev.data.note.includes('未找到')
    })).toBe(true)

    const { executor } = makeExecutor(99, 'main-empty', { workspace: [ws] })
    const blankRes = await h.scheduler.handleExecutorMutation(executor, {
      action: 'create',
      title: '   ',
      workspace: ws,
      prompt: 'p',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    expect(blankRes.ok).toBe(false)
    expect(h.questionRequests.size).toBe(0)
  }))

  test('不可计算 cron 触发器在 reconcileDue 中转 faulted 而非按 once 过期完成', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    const base = h.now()
    const pushes: string[][] = []
    h.ctx.mobilePush = (kind, id, nodeId) => pushes.push([kind, id, nodeId!])
    // 2 月 30 日在任意年份均不存在，computeNextRunAt / evaluateTriggerRecovery 判为 uncomputable
    const s = store.schedules.create({
      id: 'cron-bad',
      title: '坏 cron',
      workspace: ws,
      prompt: 'p',
      trigger: { kind: 'cron', expr: '0 9 30 2 *', timezone: 'UTC' },
      status: 'active',
      nextRunAt: base - 60_000,
      now: base - 120_000,
    })

    await h.ready()

    const updated = store.schedules.get(s.id)!
    expect(updated.status).toBe('faulted')
    expect(pushes).toEqual([['schedule', s.id, 'node-1']])
    expect(updated.nextRunAt).toBeNull()
    expect(store.schedules.listRuns({ scheduleId: s.id })).toHaveLength(0)
  }))

  test('定时任务运行收到瞬时档 model.error（退避耗尽）后，失败战报保留分档、供应商/型号与错误摘要', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s = h.scheduler.create({ title: '瞬时报错记录', workspace: ws, prompt: 'check', trigger: { kind: 'interval', everyMs: 60_000 } })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    const launched = h.launched.at(-1)!
    const runSession = launched.run.sessionId
    const runExec = [...h.executors].find(e => e.run.session === runSession)!

    h.ctx.onEvent(runExec, { id: 1, at: h.now(), turn: 1, session: runSession, kind: 'turn.start', data: {} } as unknown as KernelEvent)
    h.ctx.onEvent(runExec, {
      id: 2,
      at: h.now(),
      turn: 1,
      session: runSession,
      kind: 'model.error',
      data: {
        tier: 'transient',
        provider: 'cantrip',
        model: 'qwen-plus',
        message: 'HTTP 404（404 Not Found）：上游返回了 HTML 错误页',
      },
    } as unknown as KernelEvent)
    h.ctx.onEvent(runExec, { id: 3, at: h.now(), turn: 1, session: runSession, kind: 'turn.end', data: { reason: 'error' } } as unknown as KernelEvent)
    await h.scheduler.flush()

    const [run] = store.schedules.listRuns({ scheduleId: s.id })
    expect(run?.outcome).toBe('failed')
    expect(run?.error).toBe('模型错误（瞬时 · cantrip/qwen-plus）：HTTP 404（404 Not Found）：上游返回了 HTML 错误页')
  }))

  test('落定持久化 final_entry_id；companion.report 仅返回最终助手回复块，不含思考、工具、用户提示或晋升后多轮回复', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s = h.scheduler.create({
      title: '巡检战报',
      workspace: ws,
      prompt: '检查服务状态并汇总',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    const run = h.launched[0]!.run
    const executor = [...h.executors].find(e => e.run.session === run.sessionId)!
    const svc = store.serviceFor(run.sessionId)

    svc.appendEntry({ kind: 'user', at: h.now(), content: { text: 'USER_PROMPT_MUST_NOT_APPEAR' } })
    const midAssistant = svc.appendEntry({
      kind: 'assistant',
      at: h.now() + 1,
      content: { text: 'INTERMEDIATE_TURN_MUST_NOT_APPEAR' },
      payload: { reasoning: 'MID_REASONING_HIDDEN', reasoningMs: 500, hasToolCalls: true },
    })
    svc.appendEntry({
      kind: 'tool-call',
      at: h.now() + 2,
      content: { text: '' },
      payload: { id: 'c1', name: 'exec', args: { command: 'TOOL_CMD_HIDDEN' } },
    })
    svc.appendEntry({
      kind: 'tool-result',
      at: h.now() + 3,
      content: { text: 'TOOL_OUTPUT_HIDDEN' },
      payload: { call: 'c1', ok: true, output: { text: 'TOOL_OUTPUT_HIDDEN' } },
    })
    const finalReply = [
      '# 巡检结论',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| Engine | 正常 |',
      '',
      '```ts',
      'const healthy = true',
      '```',
    ].join('\n')
    const finalAssistant = svc.appendEntry({
      kind: 'assistant',
      at: h.now() + 4,
      content: { text: finalReply },
      payload: { reasoning: 'FINAL_REASONING_HIDDEN', reasoningMs: 1200 },
    })

    h.ctx.onEvent(executor, { id: 1, at: h.now() + 1, turn: 1, session: run.sessionId, kind: 'message.assistant', data: { entry: midAssistant } } as unknown as KernelEvent)
    h.ctx.onEvent(executor, { id: 2, at: h.now() + 4, turn: 1, session: run.sessionId, kind: 'message.assistant', data: { entry: finalAssistant } } as unknown as KernelEvent)
    h.ctx.onEvent(executor, { id: 3, at: h.now() + 5, turn: 1, session: run.sessionId, kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    await h.scheduler.flush()

    const settledRun = store.schedules.getRun(run.id)!
    expect(settledRun.finalEntryId).toBe(finalAssistant)
    expect(settledRun.summary).toContain('巡检结论')

    const first = await localCompanion(h.ctx, { t: 'companion.report', request: 'rep-1', runId: run.id })
    expect(first.report?.finalEntryId).toBe(finalAssistant)
    expect(first.rich).toBeUndefined()
    expect(first.reportBlocks?.map(b => b.kind)).toEqual(['heading', 'table', 'code'])
    const serialized = JSON.stringify(first.reportBlocks)
    expect(serialized).toContain('巡检结论')
    expect(serialized).toContain('Engine')
    expect(serialized).toContain('healthy')
    expect(serialized).not.toContain('USER_PROMPT_MUST_NOT_APPEAR')
    expect(serialized).not.toContain('INTERMEDIATE_TURN_MUST_NOT_APPEAR')
    expect(serialized).not.toContain('MID_REASONING_HIDDEN')
    expect(serialized).not.toContain('FINAL_REASONING_HIDDEN')
    expect(serialized).not.toContain('TOOL_CMD_HIDDEN')
    expect(serialized).not.toContain('TOOL_OUTPUT_HIDDEN')

    // 晋升后追加多轮对话，schedule_runs.final_entry_id 与 companion.report 仍锚定原始落定回复
    expect(store.schedules.promoteSessionRun(run.sessionId, h.now() + 10).promoted).toBe(true)
    svc.appendEntry({ kind: 'user', at: h.now() + 11, content: { text: '继续展开说明' } })
    svc.appendEntry({ kind: 'assistant', at: h.now() + 12, content: { text: 'LATER_TURN_REPLY_MUST_NOT_OVERWRITE' } })

    const afterPromote = await localCompanion(h.ctx, { t: 'companion.report', request: 'rep-2', runId: run.id })
    expect(afterPromote.report?.finalEntryId).toBe(finalAssistant)
    expect(afterPromote.reportBlocks).toEqual(first.reportBlocks)
    expect(JSON.stringify(afterPromote.reportBlocks)).not.toContain('LATER_TURN_REPLY_MUST_NOT_OVERWRITE')
  }))

  test('旧库运行（final_entry_id 为 NULL）回退到最后一条 assistant 条目；不臆造空末条回退；失败运行保留 error', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
    await h.ready()

    const s = h.scheduler.create({
      title: '历史兼容验证',
      workspace: ws,
      prompt: '检查',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })

    // 1. 历史运行（final_entry_id = NULL）：回退取最后一条 assistant，剥离思考和工具
    store.createSession('sess-legacy', h.now())
    const legacySvc = store.serviceFor('sess-legacy')
    legacySvc.appendEntry({ kind: 'user', at: h.now(), content: { text: 'LEGACY_USER' } })
    legacySvc.appendEntry({ kind: 'assistant', at: h.now() + 1, content: { text: 'LEGACY_EARLIER' } })
    legacySvc.appendEntry({ kind: 'tool-call', at: h.now() + 2, content: { text: '' }, payload: { id: 'tc1', name: 'read', args: { path: 'a.ts' } } })
    legacySvc.appendEntry({ kind: 'tool-result', at: h.now() + 3, content: { text: 'FILE_CONTENT' }, payload: { call: 'tc1', ok: true, output: { text: 'FILE_CONTENT' } } })
    legacySvc.appendEntry({
      kind: 'assistant',
      at: h.now() + 4,
      content: { text: '## 历史最终回复\n\n一切正常。' },
      payload: { reasoning: 'LEGACY_REASONING', reasoningMs: 300 },
    })
    store.schedules.recordTerminalRun({
      id: 'run-legacy',
      scheduleId: s.id,
      sessionId: 'sess-legacy',
      scheduledFor: h.now(),
      at: h.now() + 5,
      outcome: 'succeeded',
      summary: '旧摘要',
    })
    const legacyRes = await localCompanion(h.ctx, { t: 'companion.report', request: 'leg-1', runId: 'run-legacy' })
    expect(legacyRes.report?.finalEntryId).toBeUndefined()
    expect(legacyRes.reportBlocks?.map(b => b.kind)).toEqual(['heading', 'prose'])
    const legacyJson = JSON.stringify(legacyRes.reportBlocks)
    expect(legacyJson).toContain('历史最终回复')
    expect(legacyJson).not.toContain('LEGACY_EARLIER')
    expect(legacyJson).not.toContain('LEGACY_REASONING')
    expect(legacyJson).not.toContain('LEGACY_USER')
    expect(legacyJson).not.toContain('FILE_CONTENT')

    // 2. 末条 assistant 正文为空时不向前臆造回退
    store.createSession('sess-empty-last', h.now())
    const emptySvc = store.serviceFor('sess-empty-last')
    emptySvc.appendEntry({ kind: 'assistant', at: h.now() + 1, content: { text: 'EARLIER_NON_EMPTY' } })
    const emptyFinal = emptySvc.appendEntry({
      kind: 'assistant',
      at: h.now() + 2,
      content: { text: '' },
      payload: { reasoning: 'ONLY_THINKING' },
    })
    store.schedules.recordTerminalRun({
      id: 'run-empty-last',
      scheduleId: s.id,
      sessionId: 'sess-empty-last',
      scheduledFor: h.now(),
      at: h.now() + 3,
      outcome: 'succeeded',
      finalEntryId: emptyFinal,
    })
    const emptyRes = await localCompanion(h.ctx, { t: 'companion.report', request: 'emp-1', runId: 'run-empty-last' })
    expect(emptyRes.reportBlocks).toEqual([])

    // 3. 失败运行无助手回复：保留 error，reportBlocks 为空
    expect(h.scheduler.runNow(s.id).ok).toBe(true)
    const failRun = h.launched[0]!.run
    const failExec = [...h.executors].find(e => e.run.session === failRun.sessionId)!
    h.ctx.onEvent(failExec, { id: 10, at: h.now() + 10, turn: 1, session: failRun.sessionId, kind: 'error', data: { message: '模型鉴权失败' } } as unknown as KernelEvent)
    h.ctx.onEvent(failExec, { id: 11, at: h.now() + 11, turn: 1, session: failRun.sessionId, kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
    await h.scheduler.flush()
    const failRes = await localCompanion(h.ctx, { t: 'companion.report', request: 'fail-1', runId: failRun.id })
    expect(failRes.report?.outcome).toBe('failed')
    expect(failRes.report?.error).toBe('模型鉴权失败')
    expect(failRes.report?.finalEntryId).toBeUndefined()
    expect(failRes.reportBlocks).toEqual([])

    // 4. 超大 blob 助手回复遵守单帧 wire 预算
    store.createSession('sess-huge', h.now())
    const hugeSvc = store.serviceFor('sess-huge')
    const hugeBody = '```ts\n' + 'const line = "hello_world_12345"\n'.repeat(25_000) + '```'
    const hugeBlob = await store.blobs.put(hugeBody)
    const hugeEntry = hugeSvc.appendEntry({ kind: 'assistant', at: h.now() + 20, content: { blob: hugeBlob } })
    store.schedules.recordTerminalRun({
      id: 'run-huge',
      scheduleId: s.id,
      sessionId: 'sess-huge',
      scheduledFor: h.now(),
      at: h.now() + 21,
      outcome: 'succeeded',
      summary: '超大报告',
      finalEntryId: hugeEntry,
    })
    const hugeRes = await localCompanion(h.ctx, { t: 'companion.report', request: 'huge-1', runId: 'run-huge' })
    expect(hugeRes.reportBlocks?.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify({ t: 'companion.result', request: 'huge-1', ...hugeRes }), 'utf8'))
      .toBeLessThan(CONTROL_FRAME_BUDGET_BYTES)
  }))

  test('方案 A 模型语义：工具创建省略 model 继承调用方活模型并显式展示确认卡与落盘，直建省略存空按 defaultTier 动态解析，运行记录审计实际模型', () => withTempDir(async ({ dir, ws, store }) => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs')
    const writeCfg = (defaultTier?: 'cantrip' | 'spell' | 'arcane') => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({
        providers: {
          main: {
            protocol: 'chat-completions',
            baseURL: 'https://models.example/v1',
            auth: 'none',
            modelOverrides: {
              'm-arcane': { reasoningSupport: { levels: ['low', 'high'], disable: true } },
            },
          },
        },
        models: {
          cantrip: { provider: 'main', model: 'm-cantrip' },
          spell: { provider: 'main', model: 'm-spell' },
          arcane: { provider: 'main', model: 'm-arcane' },
        },
        ...(defaultTier === undefined ? {} : { defaultTier }),
      }))
    }
    writeCfg()

    const h = makeHarness(dir, ws, store)
    await h.ready()

    store.createSession('caller-1', h.now())
    const { executor } = makeExecutor(5, 'caller-1', {
      workspace: [ws],
      model: {
        choice: 'arcane',
        provider: 'main',
        model: 'm-arcane',
        protocol: 'chat-completions',
        endpoint: 'https://models.example/v1',
        reasoning: { mode: 'level', level: 'high' },
      },
    })
    h.executors.add(executor)
    const { conn, sent } = makeClient(1, 'caller-1')
    ;(conn as { target?: Executor }).target = executor
    h.clients.set(1, conn)

    const trigger: ScheduleTrigger = { kind: 'interval', everyMs: 60_000 }

    // 1. schedule(create) 工具省略 model → 继承调用方当前会话模型（Arcane + reasoning high），确认卡显式标出并持久化
    const inheritPromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'create',
      title: '继承当前会话模型',
      workspace: ws,
      prompt: '检查性能',
      trigger,
    })
    const qInherit = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    expect(qInherit.summary.join('\n')).toContain('模型：Arcane · 思考 high（继承当前会话）')
    h.ctx.answerQuestion(conn, { t: 'question.answer', answer: { kind: 'choice-input', requestId: qInherit.requestId, action: 'approve' } })
    const inheritRes = await inheritPromise
    expect(inheritRes.ok).toBe(true)
    const inheritedSched = inheritRes.ok ? inheritRes.schedule! : undefined
    expect(inheritedSched?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

    // 触发运行：解析 arcane，写入 session model 与 schedule_runs 审计列，并传递 resolvedModel（含 reasoning）
    expect(h.scheduler.runNow(inheritedSched!.id).ok).toBe(true)
    const launch1 = h.launched.at(-1)!
    expect(launch1.resolvedModel).toMatchObject({ choice: 'arcane', provider: 'main', model: 'm-arcane', reasoning: { mode: 'level', level: 'high' } })
    expect(store.readSessionSummary(launch1.run.sessionId)).toMatchObject({ modelChoice: 'arcane', modelProvider: 'main', model: 'm-arcane' })
    expect(store.schedules.getRun(launch1.run.id)).toMatchObject({
      modelChoice: 'arcane',
      modelProvider: 'main',
      modelName: 'm-arcane',
    })

    // 2. schedule(create) 工具显式传 model → 确认卡标出「显式指定」并持久化
    sent.length = 0
    const explicitPromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'create',
      title: '显式轻量巡检',
      workspace: ws,
      prompt: '检查心跳',
      trigger,
      model: { choice: 'cantrip' },
    })
    const qExplicit = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    expect(qExplicit.summary.join('\n')).toContain('模型：Cantrip（显式指定）')
    h.ctx.answerQuestion(conn, { t: 'question.answer', answer: { kind: 'choice-input', requestId: qExplicit.requestId, action: 'approve' } })
    const explicitRes = await explicitPromise
    expect(explicitRes.ok && explicitRes.schedule?.model).toEqual({ choice: 'cantrip' })

    // 3. update 省略 model 保留原配置（确认卡标「未变更」）；update 传新 model 覆盖（确认卡标「显式指定」）
    sent.length = 0
    const keepPromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'update',
      id: inheritedSched!.id,
      title: '继承当前会话模型 v2',
    })
    const qKeep = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    expect(qKeep.summary.join('\n')).toContain('模型：Arcane · 思考 high（未变更）')
    h.ctx.answerQuestion(conn, { t: 'question.answer', answer: { kind: 'choice-input', requestId: qKeep.requestId, action: 'approve' } })
    const keepRes = await keepPromise
    expect(keepRes.ok && keepRes.schedule?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

    // 直接命令 update 省略 model（模拟 Apple ScheduleEditorSheet 保存）同样保留原 model
    const directUpdated = h.scheduler.update({ id: inheritedSched!.id, title: '编辑后标题' })
    expect(directUpdated?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

    sent.length = 0
    const changePromise = h.scheduler.handleExecutorMutation(executor, {
      action: 'update',
      id: inheritedSched!.id,
      model: { choice: 'spell' },
    })
    const qChange = sent.find(m => m.t === 'question.request')?.question as Extract<QuestionRequest, { kind: 'choice-input' }>
    expect(qChange.summary.join('\n')).toContain('模型：Spell（显式指定）')
    h.ctx.answerQuestion(conn, { t: 'question.answer', answer: { kind: 'choice-input', requestId: qChange.requestId, action: 'approve' } })
    const changeRes = await changePromise
    expect(changeRes.ok && changeRes.schedule?.model).toEqual({ choice: 'spell' })

    // 4. 直接控制面 / Apple UI 创建省略 model → 存空，运行期按 config.defaultTier（未设兜底 spell）动态解析
    const directSched = h.scheduler.create({
      title: 'UI 直接创建',
      workspace: ws,
      prompt: '检查汇总',
      trigger,
    })
    expect(directSched.model).toBeUndefined()
    expect(h.scheduler.runNow(directSched.id).ok).toBe(true)
    const launchDefault = h.launched.at(-1)!
    // 结束前一个同工作区运行以推进队列
    h.hooks.runSync('onKernelEvent', {
      sessionId: launch1.run.sessionId,
      input: {
        executor: h.ctx.liveOf(launch1.run.sessionId)!,
        event: { id: 1, session: launch1.run.sessionId, turn: 1, at: h.now() + 10, kind: 'turn.end', data: { reason: 'settled' } },
      },
    })
    const launchedDirect = h.launched.find(l => l.schedule.id === directSched.id)!
    expect(launchedDirect.resolvedModel).toMatchObject({ choice: 'spell', provider: 'main', model: 'm-spell' })
    expect(store.schedules.getRun(launchedDirect.run.id)).toMatchObject({
      modelChoice: 'spell',
      modelProvider: 'main',
      modelName: 'm-spell',
    })
    expect(launchDefault).toBeDefined()

    // 切换全局 defaultTier 为 arcane 后，再次运行无 model 计划动态采用 arcane
    h.hooks.runSync('onKernelEvent', {
      sessionId: launchedDirect.run.sessionId,
      input: {
        executor: h.ctx.liveOf(launchedDirect.run.sessionId)!,
        event: { id: 2, session: launchedDirect.run.sessionId, turn: 1, at: h.now() + 20, kind: 'turn.end', data: { reason: 'settled' } },
      },
    })
    writeCfg('arcane')
    expect(h.scheduler.runNow(directSched.id).ok).toBe(true)
    const launchedAfterConfigChange = h.launched.at(-1)!
    expect(launchedAfterConfigChange.schedule.id).toBe(directSched.id)
    expect(launchedAfterConfigChange.resolvedModel).toMatchObject({ choice: 'arcane', provider: 'main', model: 'm-arcane' })
    expect(store.schedules.getRun(launchedAfterConfigChange.run.id)).toMatchObject({
      modelChoice: 'arcane',
      modelProvider: 'main',
      modelName: 'm-arcane',
    })

    // 5. 严格校验非法 model / reasoning 输入（即使 providers 为空也不落入损坏 model_json）
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ dataDir: dir, providers: {}, models: {} }))
    for (const badModel of [
      null,
      'spell',
      [],
      {},
      { choice: 'bogus' },
      { choice: 'spell', extra: 1 },
      { choice: 'spell', reasoning: null },
      { choice: 'spell', reasoning: { mode: 'bogus' } },
      { choice: 'spell', reasoning: { mode: 'default', level: 'high' } },
      { choice: 'spell', reasoning: { mode: 'level', level: 'high', budgetTokens: 100 } },
      { choice: 'spell', reasoning: { mode: 'budget', budgetTokens: -1 } },
      { choice: 'spell', reasoning: { mode: 'budget', budgetTokens: 100, level: 'high' } },
    ] as unknown as ModelSwitchRequest[]) {
      expect(() => h.scheduler.create({
        title: '非法模型',
        workspace: ws,
        prompt: 'p',
        trigger,
        model: badModel,
      })).toThrow()
      expect(() => h.scheduler.update({
        id: directSched.id,
        model: badModel,
      })).toThrow()
    }
    expect(store.schedules.get(directSched.id)?.model).toBeUndefined()
  }))
})
