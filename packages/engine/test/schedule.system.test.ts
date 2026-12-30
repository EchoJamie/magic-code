/**
 * MAGIC-21 Scheduler & Inbox 系统测试（Layer 2）：
 * - Manager 真实控制面连接 + 定时触发冷启动隔离执行者 -> 摘要落 Inbox -> /resume 隔离
 *   -> history.read 读净 -> 首条用户回复原子晋升并广播 session.state + schedule.inbox.changed；
 * - 对话委派 `schedule.request` 确认卡：取消零副作用，确认后持久落库并生效；
 * - 无人值守执行期内 `secret-auth` 即使有在线窗口也立即拒答不挂起。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONFIG_FILE_NAME,
  resolveMagicHome,
  type EventDataOf,
  type ExecutorToManager,
  type KernelEvent,
  type MagicHome,
  type ManagerToExecutor,
  type QuestionRequest,
  type ScheduleCatalogEventData,
  type ScheduleChangedEventData,
  type ScheduleInboxChangedEventData,
  type ScheduleRunsEventData,
} from '@magic/protocol'
import {
  createRecordsStore,
  runPathsOf,
  startManager,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
} from '../src/index.ts'
import { connectRawObserver } from './support/cluster.ts'
import { collaborationEngineRuntime, connectManager, localLinks, waitUntil } from './support/runtime.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* best-effort */ }
  }
})

function makeSandbox(label: string): {
  readonly root: string
  readonly home: string
  readonly ws: string
  readonly magic: MagicHome
} {
  const root = mkdtempSync(join('/tmp', `mg-sched-${label}-`))
  const home = join(root, 'home')
  const ws = join(root, 'ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, CONFIG_FILE_NAME), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [realpathSync(ws)],
    providers: {
      local: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', auth: 'none' },
    },
    models: {
      cantrip: { provider: 'local', model: 'm-big' },
      spell: { provider: 'local', model: 'm-big' },
    },
  }, null, 2), 'utf8')
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, ws: realpathSync(ws), magic }
}

type FakeExec = {
  readonly request: ExecutorSpawn
  readonly executorLink: ReturnType<typeof localLinks<ExecutorToManager, ManagerToExecutor>>[1]
  readonly received: ManagerToExecutor[]
  emitExit: (reason?: string) => void
}

function createFakeLauncher(opts: {
  readonly onInput?: (exec: FakeExec, text: string, origin?: string, ref?: string) => void
}): { readonly launcher: ExecutorLauncher; readonly spawns: FakeExec[] } {
  const spawns: FakeExec[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: Array<(reason: string) => void> = []
      const received: ManagerToExecutor[] = []
      let exited = false
      const fake: FakeExec = {
        request,
        executorLink,
        received,
        emitExit(reason = 'stopped') {
          if (exited) return
          exited = true
          managerLink.close()
          for (const l of [...exitListeners]) l(reason)
        },
      }
      spawns.push(fake)

      executorLink.onMessage((msg) => {
        received.push(msg)
        if (msg.t === 'snapshot') {
          executorLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          return
        }
        if (msg.t === 'cmd' && msg.cmd.type === 'input.submit') {
          opts.onInput?.(fake, msg.cmd.text, msg.cmd.origin, msg.cmd.ref)
          return
        }
        if (msg.t === 'bye') {
          executorLink.send({ t: 'stopping', why: msg.why })
          queueMicrotask(() => fake.emitExit(msg.why))
        }
      })

      queueMicrotask(() => {
        if (exited) return
        executorLink.send({ t: 'assembled', session: request.session, workspace: [request.cwd] })
        executorLink.send({ t: 'ready' })
      })

      return {
        link: managerLink,
        onExit: (l) => exitListeners.push(l),
        cancel: () => fake.emitExit('cancelled'),
        kill: () => fake.emitExit('killed'),
      }
    },
  }
  return { launcher, spawns }
}

describe('Schedule & Inbox system integration (Layer 2)', () => {
  test('定时任务冷启动 -> 摘要落 Inbox -> /resume 隔离 -> history.read 读净 -> 用户回复无缝晋升', async () => {
    const sb = makeSandbox('flow')
    const paths = runPathsOf(sb.magic, tmpdir())
    const clock = Date.UTC(2026, 11, 25, 8, 0, 0)
    const seenInputs: Array<{ session: string | null; text: string; origin?: string }> = []

    const { launcher, spawns } = createFakeLauncher({
      onInput: (exec, text, origin) => {
        seenInputs.push({ session: exec.request.session, text, origin })
        if (origin === 'schedule' && exec.request.session !== null) {
          exec.executorLink.send({
            t: 'ev',
            event: { id: 1, turn: 1, at: clock + 50, session: exec.request.session, kind: 'turn.start', data: {} },
          })
          exec.executorLink.send({
            t: 'ev',
            event: { id: 2, turn: 1, at: clock + 60, session: exec.request.session, kind: 'model.delta', data: { channel: 'text', text: '巡检完成：无失败用例' } },
          })
          exec.executorLink.send({
            t: 'ev',
            event: { id: 3, turn: 1, at: clock + 70, session: exec.request.session, kind: 'turn.end', data: { reason: 'settled' } },
          })
        }
      },
    })

    const started = await startManager({ paths, launch: launcher, magic: sb.magic, now: () => clock })
    expect(started.role).toBe('manager')
    if (started.role !== 'manager') throw new Error('expected manager')
    const manager = started.manager
    cleanups.push(async () => { manager.stop('test-done'); await manager.waitUntilExit() })

    const client = await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: manager.identity })
    expect(client).toBeDefined()
    if (client === undefined) throw new Error('expected client')
    cleanups.push(() => client.close())
    const events: KernelEvent[] = []
    client.onEvent((event) => events.push(event))

    // 通过控制面 RPC 创建定时任务并立即触发
    client.send({
      type: 'schedule.create',
      requestId: 'c1',
      title: '晨间巡检',
      workspace: sb.ws,
      prompt: '运行健康检查并汇总',
      trigger: { kind: 'interval', everyMs: 60 * 60_000 },
    })
    const createdEvent = await waitUntil(
      () => events.find((ev): ev is Extract<KernelEvent, { kind: 'schedule.changed' }> =>
        ev.kind === 'schedule.changed' && ev.data.action === 'created'),
      'schedule.changed created',
    )
    const scheduleId = (createdEvent.data as ScheduleChangedEventData).scheduleId

    client.send({ type: 'schedule.runNow', requestId: 'r1', id: scheduleId })
    const inboxEvent = await waitUntil(
      () => events.find((ev): ev is Extract<KernelEvent, { kind: 'schedule.inbox.changed' }> =>
        ev.kind === 'schedule.inbox.changed' && ev.data.run.outcome === 'succeeded'),
      'inbox succeeded report',
    )

    expect(seenInputs[0]?.origin).toBe('schedule')
    const run = (inboxEvent.data as ScheduleInboxChangedEventData).run
    expect(run.inboxStatus).toBe('unread')
    expect(run.summary).toBe('巡检完成：无失败用例')

    // 重连欢迎帧（welcome.notices）过滤未晋升调度会话，同时保留普通会话未读通知
    const inspectStore = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    try {
      inspectStore.createSession('normal-attn', clock)
      inspectStore.attention.put({
        id: 'attn-sched-stale',
        session: run.sessionId,
        kind: 'failed',
        fact: 'stale-sched',
        at: clock + 80,
        unread: true,
        deliveredTo: [],
      })
      inspectStore.attention.put({
        id: 'attn-normal',
        session: 'normal-attn',
        kind: 'failed',
        fact: 'normal-fail',
        at: clock + 80,
        unread: true,
        deliveredTo: [],
      })
    } finally {
      inspectStore.close()
    }
    const client2 = await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: manager.identity })
    expect(client2).toBeDefined()
    if (client2 === undefined) throw new Error('expected client2')
    cleanups.push(() => client2.close())
    expect(client2.unread.map(n => n.session)).toContain('normal-attn')
    expect(client2.unread.map(n => n.session)).not.toContain(run.sessionId)
    client2.close()

    // /resume（session.list）不包含未晋升调度会话
    events.length = 0
    client.send({ type: 'session.list' })
    const beforeStateEvent = await waitUntil(
      () => events.find((ev): ev is Extract<KernelEvent, { kind: 'session.state' }> => ev.kind === 'session.state'),
      'session.state before promote',
    )
    const beforeState = beforeStateEvent.data as EventDataOf['session.state']
    expect(beforeState.sessions.some(s => s.id === run.sessionId)).toBe(false)

    // 打开并读取历史保持 read-clean
    client.send({ type: 'session.open', session: run.sessionId })
    client.send({ type: 'history.read', session: run.sessionId })
    await waitUntil(
      () => events.some(ev => ev.kind === 'session.history' && ev.data.done),
      'history.read done',
    )

    events.length = 0
    client.send({ type: 'schedule.runs', requestId: 'runs-1', inboxStatus: 'unread' })
    const runsEvent = await waitUntil(
      () => events.find((ev): ev is Extract<KernelEvent, { kind: 'schedule.runs' }> => ev.kind === 'schedule.runs'),
      'schedule.runs unread',
    )
    const unreadRuns = (runsEvent.data as ScheduleRunsEventData).runs
    expect(unreadRuns.find(r => r.id === run.id)?.inboxStatus).toBe('unread')

    // 首条真实用户回复原子晋升，并广播 schedule.inbox.changed + session.state
    events.length = 0
    client.send({ type: 'input.submit', text: '把第二条细节展开说说', origin: 'user' })
    await waitUntil(
      () => events.some(ev => ev.kind === 'schedule.inbox.changed' && ev.data.run.inboxStatus === 'promoted')
        && events.some(ev => ev.kind === 'session.state' && ev.data.sessions.some(s => s.id === run.sessionId)),
      'promoted and surfaced in session.state',
    )
    expect(spawns.length).toBeGreaterThanOrEqual(1)
  })

  function seedReport(store: ReturnType<typeof createRecordsStore>, ws: string) {
    store.createSession('report', 1)
    store.anchorSessionWorkspace('report', [ws])
    store.schedules.create({ id: 'daily', title: '日报', workspace: ws, prompt: 'p', now: 1, status: 'paused', trigger: { kind: 'interval', everyMs: 86400000 }, nextRunAt: null })
    store.schedules.recordTerminalRun({ id: 'r', scheduleId: 'daily', sessionId: 'report', scheduledFor: 1, at: 2, outcome: 'succeeded', summary: '完成' })
  }

  test('伴侣新会话重发保留首选档位，不改写节点默认档位', async () => {
    const runtime = await collaborationEngineRuntime('new', () => ({ text: '完成' }), { defaultTier: null })
    cleanups.push(() => runtime.close())
    const { manager, magic, workspace, store } = runtime
    const client = await connectRawObserver(cleanups, manager, magic.base)
    client.send({
      t: 'companion.session.create', request: 'new', workspace,
      input: { text: '/gone', model: { choice: 'arcane' }, refs: [{ kind: 'skill', name: 'gone', marker: '/gone', at: 0, source: join(workspace, 'gone') }] },
    })
    const refused = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'new'), '新会话拒收')
    expect(refused).toMatchObject({ error: expect.stringContaining('gone'), session: expect.any(String) })
    const session = store.latestSession()!
    expect(refused).toMatchObject({ session })
    client.send({ t: 'companion.session.submit', request: 'retry', session, input: { text: '继续' } })
    const reply = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'retry'), '原会话重发')
    expect(reply).toMatchObject({ session })
    expect(store.serviceFor(session).inputs.list().at(-1)?.entry).toBeDefined()
    await runtime.wait('按所选档位发起首轮请求', () => runtime.calls.some(call => call.kind === 'agent'))
    expect(runtime.calls.find(call => call.kind === 'agent')?.model).toBe('descendant-model')
    expect((await Bun.file(join(magic.base, CONFIG_FILE_NAME)).json()).defaultTier).toBeUndefined()
  })

  test('战报首条回复等执行者收齐材料，拒收保留原战报，重发后正文入账并转正', async () => {
    const runtime = await collaborationEngineRuntime('report', () => ({ text: '完成' }))
    cleanups.push(() => runtime.close())
    const { manager, magic, store, workspace } = runtime
    seedReport(store, workspace)
    const client = await connectRawObserver(cleanups, manager, magic.base)
    client.send({
      t: 'companion.session.submit', request: 'missing', session: 'report',
      input: { text: '/gone', refs: [{ kind: 'skill', name: 'gone', marker: '/gone', at: 0, source: join(workspace, 'gone') }] },
    })
    const refused = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'missing'), '材料拒收')
    expect(refused).toMatchObject({ error: expect.stringContaining('gone') })
    expect(store.schedules.getRun('r')?.inboxStatus).toBe('unread')
    expect(runtime.calls).toBeEmpty()
    client.send({ t: 'companion.history', request: 'failed', session: 'report' })
    const failed = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'failed'), '拒收原因')
    expect(failed).toMatchObject({ note: expect.stringContaining('gone') })
    client.send({ t: 'companion.session.submit', request: 'retry', session: 'report', input: { text: '继续' } })
    const reply = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'retry'), '正文入账')
    expect(reply).toMatchObject({ session: 'report' })
    expect(store.serviceFor('report').inputs.list().at(-1)?.entry).toBeDefined()
    expect(store.schedules.getRun('r')?.inboxStatus).toBe('promoted')
    client.send({ t: 'companion.history', request: 'delivered', session: 'report' })
    const latest = await waitUntil(() => client.received.find(m => m.t === 'companion.result' && m.request === 'delivered'), '重发后历史')
    expect(latest).not.toHaveProperty('note')
  })

  test('伴侣无状态发送按会话寻址，首条回复转正且无需终端即可确认计划变更', async () => {
    const { magic, ws } = makeSandbox('mobile')
    const store = createRecordsStore({ dataDir: magic.base, workspace: [ws] })
    seedReport(store, ws)
    store.createSession('later', 3)
    store.anchorSessionWorkspace('later', [ws])
    const laterSvc = store.serviceFor('later')
    laterSvc.appendEntry({ kind: 'user', at: 3, content: { text: '定时巡检提示词' } })
    laterSvc.appendEntry({ kind: 'tool-call', at: 3, content: { text: '' }, payload: { id: 'c1', name: 'exec', args: { command: 'git status' } } })
    laterSvc.appendEntry({ kind: 'tool-result', at: 3, content: { text: 'clean' }, payload: { call: 'c1', ok: true, output: { text: 'clean' } } })
    const laterFinalId = laterSvc.appendEntry({
      kind: 'assistant',
      at: 4,
      content: { text: '## 日报结论\n\n全部检查通过。' },
      payload: { reasoning: '内部思考不应暴露' },
    })
    store.schedules.recordTerminalRun({
      id: 'new', scheduleId: 'daily', sessionId: 'later', scheduledFor: 3, at: 4,
      outcome: 'succeeded', inboxStatus: 'archived', finalEntryId: laterFinalId,
    })
    store.schedules.setStatus('daily', 'faulted', null, 5)
    cleanups.push(() => store.close())
    const { launcher, spawns } = createFakeLauncher({
      onInput(exec, text, _, ref) {
        const session = exec.request.session!
        const entry = store.serviceFor(session).inputs.consume(ref!, 0, { kind: 'user', at: 4, content: { text } })!
        const event = { id: store.serviceFor(session).nextId(), at: 4, session, turn: null, kind: 'message.user' as const, data: { entry, refs: [ref!] } }
        store.appendEvent(event)
        exec.executorLink.send({ t: 'ev', event })
      },
    })
    const started = await startManager({ paths: runPathsOf(magic, tmpdir()), launch: launcher, magic })
    if (started.role !== 'manager') throw new Error('expected manager')
    const { manager } = started
    cleanups.push(async () => { manager.stop('test-done'); await manager.waitUntilExit() })
    const client = await connectRawObserver(cleanups, manager, magic.base)
    const rpc = async (message: import('@magic/protocol').CompanionRPC) => {
      client.send(message)
      const result = await waitUntil(() => client.received.find((m): m is import('@magic/protocol').CompanionResult =>
        m.t === 'companion.result' && m.request === message.request), message.t)
      expect(result.error).toBeUndefined()
      return result
    }
    expect(client.latestProjection().scheduleSummary?.unreadCount).toBe(1)
    const latest = await rpc({ t: 'companion.schedule', request: 'latest', command: { type: 'schedule.runs', scheduleId: 'daily', limit: 1 } })
    expect(latest.runs).toMatchObject([{ id: 'new', faulted: true }])
    expect(latest.nextRun?.id).toBe('new')
    const linked = await rpc({ t: 'companion.report', request: 'linked', runId: 'r' })
    expect(linked.report).toMatchObject({ sessionId: 'report', inboxStatus: 'unread', title: '日报', faulted: true })
    expect(linked.reportBlocks).toEqual([])
    const fullReport = await rpc({ t: 'companion.report', request: 'full-report', runId: 'new' })
    expect(fullReport.report?.finalEntryId).toBe(laterFinalId)
    expect(fullReport.reportBlocks?.map(b => b.kind)).toEqual(['heading', 'prose'])
    expect(JSON.stringify(fullReport.reportBlocks)).toContain('日报结论')
    expect(JSON.stringify(fullReport.reportBlocks)).not.toContain('内部思考')
    expect(JSON.stringify(fullReport.reportBlocks)).not.toContain('定时巡检提示词')
    expect(JSON.stringify(fullReport.reportBlocks)).not.toContain('git status')
    await rpc({ t: 'companion.compact', request: 'empty', session: 'report' })
    await waitUntil(() => {
      const event = store.latestEvent('report', ['compact.state'])
      return event?.kind === 'compact.state' && event.data.state === 'no-material'
    }, '空战报压缩结束')
    expect((await rpc({ t: 'companion.history', request: 'empty-history', session: 'report' })).note).toContain('没有可压缩材料')
    store.setSessionModel('report', 'previous-model', 'local')
    const previous = await rpc({ t: 'companion.model.list', session: 'report', request: 'previous' })
    expect(previous.models?.current).toMatchObject({ choice: 'spell', provider: 'local', model: 'previous-model' })
    await rpc({ t: 'companion.model.switch', session: 'report', request: 'switch', model: { choice: 'spell' } })
    const catalog = await rpc({ t: 'companion.model.list', session: 'report', request: 'list' })
    expect(catalog.models?.current).toMatchObject({ choice: 'spell', model: 'm-big' })
    const reply = await rpc({ t: 'companion.session.submit', request: 'reply', session: 'report', input: { text: '继续' } })
    expect(reply.session).toBe('report')
    const continued = await rpc({ t: 'companion.history', request: 'continued', session: 'report' })
    expect(continued.note).toBeUndefined()
    expect(continued.modelChoice).toBe('spell')
    expect(store.schedules.getRun('r')?.inboxStatus).toBe('promoted')
    await waitUntil(() => client.latestProjection().scheduleSummary?.unreadCount === 0, '移出 Inbox')
    client.send({ t: 'native.sessions', request: 'search-workspace', search: ws.toUpperCase() })
    const found = await waitUntil(() => client.received.find(m => m.t === 'native.sessions.result' && m.request === 'search-workspace'), '按工作区搜索会话')
    expect(found).toMatchObject({ sessions: [expect.objectContaining({ id: 'report' })] })
    const created = await rpc({ t: 'companion.session.create', request: 'create', workspace: ws, input: { text: '新需求', goal: true } })
    expect(store.goal.getGoal(created.session!)?.text).toBe('新需求')
    await rpc({ t: 'companion.compact', request: 'compact', session: created.session! })
    const events = await Array.fromAsync(store.serviceFor(created.session!).readEvents(created.session!))
    expect(events.some(e => e.kind === 'compact.state' && e.data.requestId === 'compact' && e.data.accepted)).toBe(true)
    expect(store.readSessionSummary(created.session!)?.workspace).toEqual([ws])
    await rpc({ t: 'companion.session.submit', request: 'insert', session: 'report', input: { text: '补充', insert: true } })
    const original = spawns.find(s => s.request.session === 'report')!
    await waitUntil(() => original.received.some(m => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.insert), '插入原会话')
    original.executorLink.send({ t: 'schedule.request', requestId: 'enable', request: { action: 'resume', id: 'daily' } })
    const pending = await waitUntil(() => client.latestProjection().works.find(w => w.session === 'report')?.pendingQuestion,
      '仅伴侣在线时仍收到定时任务确认卡')
    expect(pending.kind).toBe('choice-input')
    expect(store.schedules.get('daily')?.status).toBe('faulted')
    client.send({
      t: 'native.question.answer', request: 'approve', serviceInstance: client.welcome.identity.serviceInstance,
      answer: { kind: 'choice-input', requestId: pending.requestId, action: 'approve' },
    })
    await waitUntil(() => original.received.some(m => m.t === 'schedule.reply' && m.requestId === 'enable' && m.reply.ok),
      '伴侣确认后执行者收到变更结果')
    expect(store.schedules.get('daily')?.status).toBe('active')
    expect((await rpc({ t: 'companion.report', request: 'resumed', runId: 'r' })).report?.faulted).toBeUndefined()
    await rpc({ t: 'companion.turn.interrupt', request: 'stop', session: 'report' })
    expect(original.received.some(m => m.t === 'cmd' && m.cmd.type === 'turn.interrupt')).toBe(true)
  })

  test('对话委派 schedule.request 确认卡：取消零副作用，确认后持久生效，无人值守期 secret-auth 立即拒答', async () => {
    const sb = makeSandbox('confirm')
    const paths = runPathsOf(sb.magic, tmpdir())
    const clock = Date.UTC(2026, 11, 25, 9, 0, 0)
    const { launcher, spawns } = createFakeLauncher({})

    const started = await startManager({ paths, launch: launcher, magic: sb.magic, now: () => clock })
    if (started.role !== 'manager') throw new Error('expected manager')
    const manager = started.manager
    cleanups.push(async () => { manager.stop('test-done'); await manager.waitUntilExit() })

    const client = await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: manager.identity })
    if (client === undefined) throw new Error('expected client')
    cleanups.push(() => client.close())
    const events: KernelEvent[] = []
    const questions: QuestionRequest[] = []
    let currentTarget: string | null = null
    client.onEvent((event) => events.push(event))
    client.onTarget((session) => { currentTarget = session })
    client.onQuestion((ev) => {
      if (ev.kind === 'request') questions.push(ev.question)
    })

    await waitUntil(() => spawns.length === 1, 'prewarm spawned')

    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    cleanups.push(() => store.close())
    store.createSession('coord-1', clock)
    const exec = spawns[0]!
    exec.executorLink.send({ t: 'bound', session: 'coord-1' })
    await waitUntil(() => currentTarget === 'coord-1', 'bound coord-1')

    // 1. 取消路径：零副作用
    exec.executorLink.send({
      t: 'schedule.request',
      requestId: 'sr-cancel',
      request: {
        action: 'create',
        title: '晚间备份检查',
        workspace: sb.ws,
        prompt: '检查备份状态',
        trigger: { kind: 'interval', everyMs: 3_600_000 },
      },
    })
    const qCancel = await waitUntil(
      () => questions.find((q): q is Extract<QuestionRequest, { kind: 'choice-input' }> => q.kind === 'choice-input'),
      'question.request cancel',
    )
    expect(qCancel.title).toBe('确认定时任务：创建')
    expect(qCancel.summary.join('\n')).toContain('晚间备份检查')

    client.answerQuestion({ kind: 'choice-input', requestId: qCancel.requestId, action: 'feedback', text: '暂不创建' })
    const cancelReply = await waitUntil(
      () => exec.received.find((m): m is Extract<ManagerToExecutor, { t: 'schedule.reply' }> =>
        m.t === 'schedule.reply' && m.requestId === 'sr-cancel'),
      'schedule.reply cancel',
    )
    expect(cancelReply.reply).toEqual({ ok: false, cancelled: true, reason: '暂不创建' })
    expect(store.schedules.list()).toHaveLength(0)

    // 2. 确认路径：持久落库并广播 catalog 可见
    questions.length = 0
    exec.executorLink.send({
      t: 'schedule.request',
      requestId: 'sr-approve',
      request: {
        action: 'create',
        title: '晚间备份检查',
        workspace: sb.ws,
        prompt: '检查备份状态',
        trigger: { kind: 'interval', everyMs: 3_600_000 },
      },
    })
    const qApprove = await waitUntil(
      () => questions.find((q): q is Extract<QuestionRequest, { kind: 'choice-input' }> => q.kind === 'choice-input'),
      'question.request approve',
    )
    client.answerQuestion({ kind: 'choice-input', requestId: qApprove.requestId, action: 'approve' })
    const approveReply = await waitUntil(
      () => exec.received.find((m): m is Extract<ManagerToExecutor, { t: 'schedule.reply' }> =>
        m.t === 'schedule.reply' && m.requestId === 'sr-approve'),
      'schedule.reply approve',
    )
    expect(approveReply.reply.ok).toBe(true)

    events.length = 0
    client.send({ type: 'schedule.list', requestId: 'list-after' })
    const catalogEvent = await waitUntil(
      () => events.find((ev): ev is Extract<KernelEvent, { kind: 'schedule.catalog' }> => ev.kind === 'schedule.catalog'),
      'schedule.catalog',
    )
    const catalog = catalogEvent.data as ScheduleCatalogEventData
    expect(catalog.schedules).toHaveLength(1)
    expect(catalog.schedules[0]?.title).toBe('晚间备份检查')

    // 3. 无人值守执行期内即使客户端在线，secret-auth 也立即拒答且不入 questionRequests
    const schedId = catalog.schedules[0]!.id
    client.send({ type: 'schedule.runNow', requestId: 'run-sudo', id: schedId })
    const schedExec = await waitUntil(() => spawns.find(s => s !== exec), 'schedule executor spawned')
    const runSession = schedExec.request.session!
    client.send({ type: 'session.open', session: runSession })
    await waitUntil(() => currentTarget === runSession, 'watcher attached to schedule run')
    questions.length = 0
    schedExec.executorLink.send({
      t: 'question.request',
      question: { kind: 'secret-auth', requestId: 'sudo-unattended', command: 'sudo ls' },
    })
    const rejectedAnswer = await waitUntil(
      () => schedExec.received.find((m): m is Extract<ManagerToExecutor, { t: 'question.answer' }> =>
        m.t === 'question.answer' && m.answer.requestId === 'sudo-unattended'),
      'secret-auth fast-rejected',
    )
    expect(rejectedAnswer.answer).toEqual({ kind: 'secret-auth', requestId: 'sudo-unattended', cancelled: true })
    expect(questions).toHaveLength(0)
  })
})
