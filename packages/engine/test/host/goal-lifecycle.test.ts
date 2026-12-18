import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMagicHome, type KernelEvent, type Wire } from '@magic/protocol'
import { createRecordsStore } from '../../src/data/index.ts'
import { runPathsOf, startManager, type ExecutorSpawn, type ExecutorToManager, type Link, type ManagerToExecutor } from '../../src/index.ts'
import { connectManager } from './support/test-client.ts'

function localLinks<A extends Wire, B extends Wire>(): [Link<A>, Link<B>] {
  let onA: ((msg: A) => void) | undefined
  let onB: ((msg: B) => void) | undefined
  let closed = false
  const linkA: Link<A> = {
    send(msg) { if (!closed) queueMicrotask(() => onB?.(msg as unknown as B)); return !closed },
    onMessage(fn) { onA = fn },
    onClose() {},
    close() { closed = true },
    get closed() { return closed },
  }
  const linkB: Link<B> = {
    send(msg) { if (!closed) queueMicrotask(() => onA?.(msg as unknown as A)); return !closed },
    onMessage(fn) { onB = fn },
    onClose() {},
    close() { closed = true },
    get closed() { return closed },
  }
  return [linkA, linkB]
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 4000
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5)
  expect(predicate()).toBe(true)
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

test('Host /goal 生命周期：空闲立即触发执行、运行中 pause/stop/update 不打断当前轮、paused→resume 续跑与真计时', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magic-goal-lifecycle-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const magic = resolveMagicHome({}, root)
  const paths = runPathsOf(magic, tmpdir())
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [workspace],
    defaultTier: 'cantrip',
    models: { cantrip: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))

  let clock = 10_000
  const launches: {
    readonly request: ExecutorSpawn
    readonly link: Link<ManagerToExecutor>
    readonly received: ManagerToExecutor[]
  }[] = []

  const started = await startManager({
    magic,
    paths,
    now: () => clock,
    stopGraceMs: 10,
    stopKillMs: 10,
    launch: {
      spawn(request) {
        const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const endings: ((reason: string) => void)[] = []
        const received: ManagerToExecutor[] = []
        let boundSession = request.session ?? null
        agentLink.onMessage(message => {
          received.push(message)
          if (message.t === 'cmd' && message.cmd.type === 'session.open') {
            boundSession = message.cmd.session
            agentLink.send({ t: 'assembled', session: boundSession, workspace: [workspace] })
          }
          if (message.t === 'snapshot') {
            agentLink.send({ t: 'snapshot', seq: message.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          }
          if (message.t === 'bye') for (const end of endings) end(message.why)
        })
        queueMicrotask(() => {
          agentLink.send({ t: 'assembled', session: boundSession, workspace: [workspace] })
          agentLink.send({ t: 'ready' })
        })
        launches.push({ request, link: agentLink, received })
        return {
          link: managerLink,
          onExit(end) { endings.push(end) },
          cancel() { for (const end of endings) end('停止') },
        }
      },
    },
  })
  if (started.role !== 'manager') throw new Error('Manager 未启动')
  cleanups.push(async () => {
    started.manager.stop('清理')
    await started.manager.waitUntilExit()
  })

  const client = await connectManager(paths.socket, { cwd: workspace })
  if (client === undefined) throw new Error('Client 未连上')
  cleanups.push(() => client.close())
  const events: KernelEvent[] = []
  client.onEvent(ev => events.push(ev))

  // 1) 全新空会话发送 goal.set：立即建会话、写 active goal、触发首条 kick-off input.submit
  client.send({ type: 'goal.set', text: '完成功能 Alpha' })
  await until(() =>
    launches.some(l => l.received.some(m => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.text === '完成功能 Alpha')),
  )
  const execLaunch = launches.find(l => l.received.some(m => m.t === 'cmd' && m.cmd.type === 'input.submit'))!
  const openMsg = execLaunch.received.find(m => m.t === 'cmd' && m.cmd.type === 'session.open')
  const session = execLaunch.request.session ?? (openMsg?.t === 'cmd' && openMsg.cmd.type === 'session.open' ? openMsg.cmd.session : undefined)!
  expect(session).toBeTruthy()
  await until(() => events.some(e => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Alpha'))
  const firstGoalEv = events.find((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Alpha')!
  expect(firstGoalEv.data.goal?.status).toBe('active')
  expect(firstGoalEv.data.goal?.elapsedMs).toBe(0)
  expect(firstGoalEv.data.goal?.activeSince).toBe(10_000)

  // 模拟正在运行中（turn.start + agent.state = working）
  const emit = (kind: KernelEvent['kind'], data: Record<string, unknown>, at: number) => {
    const ev = { id: Math.floor(at), turn: 1, at, session, kind, data } as unknown as KernelEvent
    execLaunch.link.send({ t: 'ev', event: ev })
  }
  emit('turn.start', {}, clock)
  emit('agent.state', { state: 'working' }, clock)
  await Bun.sleep(20)

  // 2) 运行中再次 goal.set：更新目标，但不中断当前轮也不重复投递 input.submit
  const beforeUpdateCount = execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length
  clock = 15_000
  client.send({ type: 'goal.set', session, text: '完成功能 Beta' })
  await until(() => events.some(e => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Beta'))
  await Bun.sleep(20)
  expect(execLaunch.received.some(m => m.t === 'cmd' && m.cmd.type === 'turn.interrupt')).toBe(false)
  expect(execLaunch.received.some(m => m.t === 'bye')).toBe(false)
  expect(execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length).toBe(beforeUpdateCount)

  // 3) 运行中执行 goal.pause：仅冻结外层监工并累计 elapsedMs=8000ms，绝不中止运行中轮次
  clock = 23_000
  client.send({ type: 'goal.pause', session })
  await until(() => events.some(e => e.kind === 'goal.changed' && e.data.goal?.status === 'paused'))
  const pausedEv = [...events].reverse().find((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed')!
  expect(pausedEv.data.goal?.elapsedMs).toBe(8_000)
  expect(pausedEv.data.goal?.activeSince).toBeNull()
  expect(execLaunch.received.some(m => m.t === 'cmd' && m.cmd.type === 'turn.interrupt')).toBe(false)
  expect(execLaunch.received.some(m => m.t === 'bye')).toBe(false)

  // 轮结束回到 Ready（idle）
  emit('agent.state', { state: 'waiting' }, 24_000)
  emit('turn.end', { reason: 'settled', continues: false }, 24_000)
  await Bun.sleep(20)

  // 4) paused + idle 时执行 goal.resume：恢复 active（保留 8000ms，activeSince=30_000）并立即提交续跑 input.submit
  clock = 30_000
  const beforeResumeCount = execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length
  client.send({ type: 'goal.resume', session })
  await until(() =>
    events.some(e => e.kind === 'goal.changed' && e.data.goal?.status === 'active' && e.data.goal.activeSince === 30_000)
    && execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length === beforeResumeCount + 1,
  )
  const resumedGoal = [...events].reverse().find((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed')?.data.goal
  expect(resumedGoal?.elapsedMs).toBe(8_000)
  expect(resumedGoal?.activeSince).toBe(30_000)

  // 5) 模拟再次处于运行中（包括经过 needs-you 后继续），执行 goal.stop：清空 goal 但绝不打断运行中轮次
  emit('turn.start', {}, 31_000)
  emit('agent.state', { state: 'working' }, 31_000)
  await Bun.sleep(20)
  clock = 35_000
  client.send({ type: 'goal.stop', session })
  await until(() => events.some(e => e.kind === 'goal.changed' && e.data.goal === null))
  expect(execLaunch.received.some(m => m.t === 'cmd' && m.cmd.type === 'turn.interrupt')).toBe(false)
  expect(execLaunch.received.some(m => m.t === 'bye')).toBe(false)

  // 6) Ready 空闲时设定新目标：再次立即触发 input.submit，并且 needs-you 等待期间 activeSince 持续生效
  emit('agent.state', { state: 'waiting' }, 36_000)
  emit('turn.end', { reason: 'settled', continues: false }, 36_000)
  await Bun.sleep(20)
  clock = 40_000
  const beforeIdleSet = execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length
  client.send({ type: 'goal.set', session, text: '空闲立即开跑目标' })
  await until(() =>
    execLaunch.received.filter(m => m.t === 'cmd' && m.cmd.type === 'input.submit').length === beforeIdleSet + 1,
  )
  const storeCheck = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
  try {
    expect(storeCheck.goal.getGoal(session)).toEqual({
      text: '空闲立即开跑目标',
      setAt: 40_000,
      status: 'active',
      elapsedMs: 0,
      activeSince: 40_000,
    })
  } finally {
    storeCheck.close()
  }
})

test('Host /goal 持久化回填：history.read、magic resume 建连与会话切换/重连均按序下发 goal.changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magic-goal-hydrate-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const magic = resolveMagicHome({}, root)
  const paths = runPathsOf(magic, tmpdir())
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [workspace],
    defaultTier: 'cantrip',
    models: { cantrip: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))

  const seedStore = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
  seedStore.createSession('sess-active', 1_000)
  seedStore.anchorSessionWorkspace('sess-active', [workspace])
  seedStore.serviceFor('sess-active').appendEntry({ kind: 'user', content: { text: '进行中任务' }, at: 1_001 })
  seedStore.goal.setGoal('sess-active', { text: '活跃目标 Alpha', setAt: 1_000 })

  seedStore.createSession('sess-paused', 2_000)
  seedStore.anchorSessionWorkspace('sess-paused', [workspace])
  seedStore.serviceFor('sess-paused').appendEntry({ kind: 'user', content: { text: '已暂停任务' }, at: 2_001 })
  seedStore.goal.setGoal('sess-paused', { text: '暂停目标 Beta', setAt: 2_000 })
  seedStore.goal.pauseGoal('sess-paused', 14_000)

  seedStore.createSession('sess-none', 3_000)
  seedStore.anchorSessionWorkspace('sess-none', [workspace])
  seedStore.serviceFor('sess-none').appendEntry({ kind: 'user', content: { text: '无目标会话' }, at: 3_001 })
  seedStore.close()

  const started = await startManager({
    magic,
    paths,
    stopGraceMs: 10,
    stopKillMs: 10,
    launch: {
      spawn() {
        throw new Error('仅恢复与只读历史不得启动执行器')
      },
    },
  })
  if (started.role !== 'manager') throw new Error('Manager 未启动')
  cleanups.push(async () => {
    started.manager.stop('清理')
    await started.manager.waitUntilExit()
  })

  // 1) 模拟 magic resume sess-paused：welcome 后自动 retarget → session.state → session.history(done) → goal.changed(paused)
  const resumed = await connectManager(paths.socket, { cwd: workspace, session: 'sess-paused' })
  if (resumed === undefined) throw new Error('resumed client 未连上')
  cleanups.push(() => resumed.close())
  const resumedEvents: KernelEvent[] = []
  resumed.onEvent(ev => resumedEvents.push(ev))

  await until(() =>
    resumedEvents.some(e => e.kind === 'session.history' && e.data.done)
    && resumedEvents.some(e => e.kind === 'goal.changed' && e.session === 'sess-paused'),
  )

  const stateIdx = resumedEvents.findIndex(e => e.kind === 'session.state' && e.data.active === 'sess-paused')
  const historyDoneIdx = resumedEvents.findIndex(e => e.kind === 'session.history' && e.data.done)
  const goalIdx = resumedEvents.findIndex(e => e.kind === 'goal.changed' && e.session === 'sess-paused')
  expect(stateIdx).toBeGreaterThanOrEqual(0)
  expect(historyDoneIdx).toBeGreaterThan(stateIdx)
  expect(goalIdx).toBeGreaterThan(historyDoneIdx)
  const pausedEv = resumedEvents[goalIdx] as Extract<KernelEvent, { kind: 'goal.changed' }>
  expect(pausedEv.data.lastVerdict).toBeUndefined()
  expect(pausedEv.data.goal).toEqual({
    text: '暂停目标 Beta',
    setAt: 2_000,
    status: 'paused',
    elapsedMs: 12_000,
    activeSince: null,
  })

  // 2) 预览非当前会话（history.read session='sess-active'）不得篡改当前会话的 goal
  const countBeforePreview = resumedEvents.length
  resumed.send({ type: 'history.read', session: 'sess-active' })
  await until(() =>
    resumedEvents.slice(countBeforePreview).some(e => e.kind === 'session.history' && e.data.session === 'sess-active' && e.data.done),
  )
  await Bun.sleep(20)
  expect(resumedEvents.slice(countBeforePreview).some(e => e.kind === 'goal.changed')).toBe(false)

  // 3) 经 /resume (session.open) 切换到 sess-active（active goal），再切到 sess-none（null goal）
  const beforeSwitchActive = resumedEvents.length
  resumed.send({ type: 'session.open', session: 'sess-active' })
  await until(() =>
    resumedEvents.slice(beforeSwitchActive).some(e => e.kind === 'goal.changed' && e.session === 'sess-active'),
  )
  const switchActiveSlice = resumedEvents.slice(beforeSwitchActive)
  const sActiveStateIdx = switchActiveSlice.findIndex(e => e.kind === 'session.state' && e.data.active === 'sess-active')
  const sActiveGoalIdx = switchActiveSlice.findIndex(e => e.kind === 'goal.changed' && e.session === 'sess-active')
  expect(sActiveStateIdx).toBeGreaterThanOrEqual(0)
  expect(sActiveGoalIdx).toBeGreaterThan(sActiveStateIdx)
  expect((switchActiveSlice[sActiveGoalIdx] as Extract<KernelEvent, { kind: 'goal.changed' }>).data).toEqual({
    goal: { text: '活跃目标 Alpha', setAt: 1_000, status: 'active', elapsedMs: 0, activeSince: 1_000 },
  })

  const beforeSwitchNone = resumedEvents.length
  resumed.send({ type: 'session.open', session: 'sess-none' })
  await until(() =>
    resumedEvents.slice(beforeSwitchNone).some(e => e.kind === 'goal.changed' && e.session === 'sess-none'),
  )
  const noneGoalEv = resumedEvents.slice(beforeSwitchNone).find(
    (e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed' && e.session === 'sess-none',
  )!
  expect(noneGoalEv.data).toEqual({ goal: null })

  // 4) 断线重连（模拟 terminalConnection.reopen + host.readHistory）同样拿回最新持久化的 goal
  resumed.close()
  const reconnected = await connectManager(paths.socket, { cwd: workspace, session: 'sess-active', reattach: true })
  if (reconnected === undefined) throw new Error('reconnected client 未连上')
  cleanups.push(() => reconnected.close())
  const reconEvents: KernelEvent[] = []
  reconnected.onEvent(ev => reconEvents.push(ev))
  await until(() => reconEvents.some(e => e.kind === 'session.history' && e.data.done))
  const afterInitialRead = reconEvents.length
  reconnected.send({ type: 'history.read' })
  await until(() =>
    reconEvents.slice(afterInitialRead).some(e => e.kind === 'goal.changed' && e.session === 'sess-active'),
  )
  const reconGoal = reconEvents.slice(afterInitialRead).find(
    (e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed',
  )!
  expect(reconGoal.data).toEqual({
    goal: { text: '活跃目标 Alpha', setAt: 1_000, status: 'active', elapsedMs: 0, activeSince: 1_000 },
  })
})
