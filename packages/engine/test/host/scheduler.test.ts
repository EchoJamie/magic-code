import { describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent, QuestionAnswer, QuestionRequest, ScheduleTrigger } from '@magic/protocol'
import { MAX_TIMER_CHUNK_MS } from '../../src/data/index.ts'
import { createRecordsStore } from '../../src/data/index.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installProjection } from '../../src/host/manager/projection.ts'
import { installKeepAlive } from '../../src/host/manager/keep-alive.ts'
import { installLifecycle } from '../../src/host/manager/lifecycle.ts'
import { installCommands } from '../../src/host/manager/commands.ts'
import { READONLY_COMMANDS } from '../../src/host/manager/commands-read.ts'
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
    compactions: { active: () => false, close: () => Promise.resolve() },
    control: { ready: () => {}, observe: () => {}, retire: () => {} },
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
    closePreferencesWatch: async () => {},
    closeNetworkWatch: async () => {},
    settle: () => {},
    liveOf: (session: string) => [...executors].find(e => e.run.ended === undefined && e.run.session === session),
    bindEnvironment: () => {},
    deliver: () => {},
    saveRuns: () => {},
    pushRuns: () => {},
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

  test('连续失败 3 次自动熔断 faulted，成功清零，且下次触发注入 4 行上次运行摘要', () => withTempDir(async ({ dir, ws, store }) => {
    const h = makeHarness(dir, ws, store)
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
    expect(faulted.consecutiveFailures).toBe(3)
    expect(faulted.nextRunAt).toBeNull()
    expect(sent.some(m => {
      const ev = m.event as { kind?: string; data?: { action?: string } } | undefined
      return ev?.kind === 'schedule.changed' && ev.data?.action === 'faulted'
    })).toBe(true)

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
    h.ctx.answerQuestion(conn, {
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
    sent.length = 0
    expect(h.scheduler.remove(createdId, 'del-req')).toBe(true)
    expect(store.schedules.countUnread()).toBe(0)
    expect(sent.some(m => {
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

    // 未晋升调度会话：schedule 工具只读，且 sudoAuth 立即 fail-fast 不挂起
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
  }))
})
