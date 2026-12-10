import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent, NativeResponse, RunSnapshot, Wire } from '@magic/contracts'
import { resolveMagicHome } from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import { spawnOwned, reapOwned } from '@magic/resources'
import { startManager, type ExecutorSpawn, type ExecutorToManager, type Link, type ManagerOptions, type ManagerToExecutor } from '@magic/host'
import { localLinks } from './executor-test-channel.ts'
import { runPathsOf } from '@magic/host'
import { connectManager } from '@magic/host'
import { terminalConnection } from '../src/run/terminal.ts'
import { linkOf, socketHandlers } from '@magic/host'

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check() && Date.now() < deadline) await Bun.sleep(5)
  expect(check()).toBe(true)
}
function ground() {
  const root = mkdtempSync(join(tmpdir(), 'resident-manager-'))
  const magic = resolveMagicHome({}, root)
  const dataDir = magic.base
  return { root, magic, dataDir, paths: runPathsOf(magic, tmpdir()) }
}

test('空白首消息由引擎受理建会话并显式携带；同代不重取快照，宿主重开仍提交原 Session', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  const options: ManagerOptions = { ...g, stopGraceMs: 10, stopKillMs: 10,
    launch: { spawn(request) {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      launches.push({ request, link: agentLink })
      let end = (_reason: string) => {}
      return { link: managerLink, onExit(callback) { end = callback }, cancel() { end('测试执行者核销') } }
    } },
  }
  const started = await startManager(options)
  if (started.role !== 'manager') throw new Error('启动失败')
  let manager = started.manager
  const initial = (await connectManager(g.paths.socket))!
  const reconnectSessions: (string | undefined)[] = []
  const connection = terminalConnection(initial, async (session) => {
    reconnectSessions.push(session)
    return (await connectManager(g.paths.socket, { session }))!
  })
  const targets: { session: string | null; gen: number | null }[] = []
  const resumed: RunSnapshot[] = []
  const received: KernelEvent[] = []
  connection.client.onTarget((session) => targets.push({ session, gen: connection.client.gen() }))
  connection.client.onResumed((_gen, snapshot) => resumed.push(snapshot))
  connection.client.onEvent((event) => received.push(event))
  let executor: ReturnType<typeof linkOf> | undefined
  try {
    expect(await store.listSessions()).toHaveLength(0)
    // 预热件已配对（三期）：连接那一刻就起，等首条消息
    expect(manager.executors().every(one => one.session === null)).toBe(true)
    executor = launches[0]!.link
    const requests: Wire[] = []
    executor.onMessage((message) => requests.push(message))
    connection.client.send({ type: 'input.submit', text: '空白页第一次明确输入' })
    // **配对契约**（三期）：首条消息不再「spawn 显式携带会话」——engine 建好会话后，
    // 给预热件先送 `session.open`（会话归它），再送交代；预热件未 ready 前管理者等它。
    // 预热件自己的启动序列照旧：assembled（此刻还没有会话）→ ready → 收到配对帧。
    executor.send({ t: 'assembled', session: null, workspace: [g.root] })
    executor.send({ t: 'ready' })
    await waitFor(() => requests.some((message) => message.t === 'cmd' && (message as { cmd: { type: string } }).cmd.type === 'session.open'))
    const openFrame = requests.find((message) => message.t === 'cmd' && (message as { cmd: { type: string } }).cmd.type === 'session.open') as (Wire & { cmd: { session: string } }) | undefined
    if (openFrame === undefined) throw new Error('配对帧不在')
    const first = openFrame.cmd.session
    expect((await store.listSessions()).map((session) => session.id)).toEqual([first])
    const gen = launches[0]!.request.gen
    executor.send({ t: 'bound', session: first! })
    await waitFor(() => requests.some((message) => message.t === 'snapshot'))
    executor.send({ t: 'ev', event: { id: 1, session: first!, turn: null, at: 1, kind: 'agent.state', data: { state: 'waiting' } } })
    const snapshotRequest = requests.find((message) => message.t === 'snapshot')!
    const snapshot: RunSnapshot = { watermark: 1, turnOpen: false, tools: [] }
    executor.send({ t: 'snapshot', seq: snapshotRequest.seq, snapshot })
    await waitFor(() => resumed.length === 1)
    // 快照回执是处理屏障；旧实现红在实际 target 值，不靠等 target 超时。
    // target 序列（三期）：预热配对那拍（gen, null）→ 首条并入采纳会话那拍（gen, first）。
    expect(targets).toEqual([{ session: null, gen }, { session: first, gen }])
    expect(requests.filter((message) => message.t === 'snapshot')).toHaveLength(1) // 同代不重取
    expect(resumed).toEqual([snapshot])
    expect(launches).toHaveLength(1)

    manager.stop('受控宿主退出'); await manager.waitUntilExit()
    await waitFor(() => connection.client.closed)
    const restarted = await startManager(options)
    if (restarted.role !== 'manager') throw new Error('重启失败')
    manager = restarted.manager
    await connection.reopen()
    expect(reconnectSessions).toEqual([first])
    await waitFor(() => received.some((event) => event.kind === 'session.state' && event.data.active === first))
    expect(manager.executors()).toHaveLength(0)
    expect(launches).toHaveLength(1) // 重握手、历史接回均不执行。
    connection.client.send({ type: 'input.submit', text: '明确 Enter 继续原工作' })
    await waitFor(() => launches.length === 2)
    expect(launches[1]!.request.session).toBe(first)
    expect((await store.listSessions()).map((session) => session.id)).toEqual([first])
  } finally {
    connection.client.close(); executor?.close(); manager.stop('测试结束'); await manager.waitUntilExit()
    store.close(); rmSync(g.root, { recursive: true, force: true })
  }
})

test('窗口切走后旧执行者迟到 bound/event 只更新当前 watchers，不误指新目标', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  store.setSessionTitle('old', '原工作', 1)
  store.setSessionTitle('chosen', '主动切到的工作', 2)
  store.setSessionTitle('late-bound', '原执行者认领的持久工作', 3)
  store.setSessionTitle('late-active', '原执行者后来认领的工作', 3)
  const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  const started = await startManager({ ...g, stopGraceMs: 10, stopKillMs: 10,
    launch: { spawn(request) {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      launches.push({ request, link: agentLink })
      let end = (_reason: string) => {}
      return { link: managerLink, onExit(callback) { end = callback }, cancel() { end('已核销') } }
    } },
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  const manager = started.manager
  const left = (await connectManager(g.paths.socket, { session: 'old' }))!
  let right: Awaited<ReturnType<typeof connectManager>>
  let executor: ReturnType<typeof linkOf> | undefined
  try {
    left.send({ type: 'input.submit', text: '开始' })
    await waitFor(() => launches.length === 1)
    executor = launches[0]!.link
    executor.send({ t: 'assembled', session: 'old', workspace: [g.root] })
    executor.send({ t: 'ready' })
    right = (await connectManager(g.paths.socket, { session: 'old' }))!
    const leftTargets: (string | null)[] = [], rightTargets: (string | null)[] = []
    left.onTarget((session) => leftTargets.push(session))
    right.onTarget((session) => rightTargets.push(session))
    executor.send({ t: 'ev', event: { id: 1, session: 'old', turn: null, at: 1, kind: 'agent.state', data: { state: 'waiting' } } })
    left.send({ type: 'session.open', session: 'chosen' })
    await waitFor(() => leftTargets.at(-1) === 'chosen' && rightTargets.at(-1) === 'old')
    leftTargets.length = 0; rightTargets.length = 0
    executor.send({ t: 'bound', session: 'late-bound' })
    executor.send({ t: 'ev', event: { id: 1, turn: null, session: 'late-envelope', at: 1, kind: 'session.state',
      data: { active: 'late-active', sessions: [] } } })
    await waitFor(() => manager.executors()[0]?.session === 'late-active')
    // runs 在 target 之后发送，用客户端读数作为 socket 处理屏障。
    await waitFor(() => right!.runs().some((row) => row.session === 'late-active'))
    expect(leftTargets).toEqual([])
    expect(rightTargets).toEqual(['late-bound', 'late-active'])
    left.send({ type: 'input.submit', text: '仍继续主动选中的工作' })
    await waitFor(() => launches.length === 2)
    expect(launches[1]!.request.session).toBe('chosen')
  } finally {
    left.close(); right?.close(); executor?.close(); manager.stop('测试结束'); await manager.waitUntilExit()
    store.close(); rmSync(g.root, { recursive: true, force: true })
  }
})

test('原生停止绑定当前输入代次，旧菜单不误停下一轮，同一请求只执行一次', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  store.setSessionTitle('work', '连续工作', 1)
  const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  let end: (reason: string) => void = () => {}
  const started = await startManager({ ...g, stopGraceMs: 50, stopKillMs: 50,
    launch: { spawn(request) {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      launches.push({ request, link: agentLink })
      return { link: managerLink, onExit(callback) { end = callback }, cancel() { end('测试执行者退出') } }
    } },
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  const manager = started.manager
  const native = linkOf(await Bun.connect({ unix: g.paths.socket, socket: socketHandlers() }) as never)
  const responses: NativeResponse[] = []
  native.onMessage((message) => { if (message.t.startsWith('native.')) responses.push(message as NativeResponse) })
  const latest = () => responses.flatMap((one) => one.t === 'native.welcome' || one.t === 'native.projection' ? one.projection.works : []).at(-1)
  const client = await connectManager(g.paths.socket, { session: 'work' })
  let executor: ReturnType<typeof linkOf> | undefined
  try {
    native.send({ t: 'hello', role: 'observer', ...manager.identity })
    client?.send({ type: 'input.submit', text: '第一轮' })
    await waitFor(() => launches.length === 1)
    executor = launches[0]!.link
    const messages: Wire[] = []
    executor.onMessage((one) => {
      messages.push(one)
      // 与真实执行者同构（T1 消费流）：wake 后读共享账本 pending，请求 dequeue 并消费落账。
      // **同代继续**（三期）：直接送达的交代也走同一消费流（真实执行者由 conversation 消费）
      if (one.t === 'cmd' && (one.cmd as { type: string }).type === 'input.submit') {
        const records = store.serviceFor('work')
        const refs = records.inputs.list().filter((row) => row.state === 'pending').map((row) => row.ref)
        executor?.send({ t: 'collaboration.request', requestId: `rm-pair-${refs.join()}`, request: { action: 'dequeue', operationId: `op:pair-${refs.join()}`, refs, at: Date.now() } })
      }
      if (one.t === 'collaboration.wake') {
        const records = store.serviceFor('work')
        const refs = records.inputs.list().filter((row) => row.state === 'pending').map((row) => row.ref)
        executor?.send({ t: 'collaboration.request', requestId: `rm-consume-${refs.join()}`, request: { action: 'dequeue', operationId: `op:dequeue-${refs.join()}`, refs, at: Date.now() } })
      }
      if (one.t === 'collaboration.reply' && one.reply.ok) {
        for (const ref of (one.reply as { readonly value?: { readonly dequeued?: readonly string[] } }).value?.dequeued ?? []) {
          const records = store.serviceFor('work')
          const row = records.inputs.get(ref)
          if (row !== undefined) records.inputs.consume(ref, row.revision, { kind: 'user', content: { text: row.input.text }, at: Date.now() })
        }
      }
    })
    executor.send({ t: 'assembled', session: 'work', workspace: [g.root] })
    executor.send({ t: 'bound', session: 'work' }); executor.send({ t: 'ready' })
    await waitFor(() => store.serviceFor('work').inputs.list().filter((row) => row.state === 'consumed').length >= 1)
    native.send({ t: 'native.refresh' })
    await waitFor(() => latest()?.gen != null)
    const old = latest()!.gen!
    client?.send({ type: 'input.submit', text: '同一执行者的下一轮' })
    await waitFor(() => store.serviceFor('work').inputs.list().filter((row) => row.state === 'consumed').length >= 2)
    native.send({ t: 'native.stop', request: 'old-menu', session: 'work', serviceInstance: manager.identity.serviceInstance, gen: old })
    await waitFor(() => responses.some((one) => one.t === 'native.stopped' && one.request === 'old-menu'))
    expect(responses.find((one) => one.t === 'native.stopped' && one.request === 'old-menu')).toMatchObject({ phase: 'unconfirmed' })
    expect(messages.filter((one) => one.t === 'bye')).toHaveLength(0)
    native.send({ t: 'native.refresh' })
    await waitFor(() => latest()?.gen !== old)
    const stop = { t: 'native.stop' as const, request: 'current', session: 'work', serviceInstance: manager.identity.serviceInstance, gen: latest()!.gen! }
    native.send(stop); native.send(stop)
    await waitFor(() => messages.some((one) => one.t === 'bye'))
    expect(messages.filter((one) => one.t === 'bye')).toHaveLength(1)
    end('测试执行者已核销')
    await waitFor(() => responses.some((one) => one.t === 'native.stopped' && one.request === 'current' && one.phase === 'done'))
    const before = responses.length
    native.send(stop)
    await waitFor(() => responses.length > before)
    expect(responses.at(-1)).toMatchObject({ t: 'native.stopped', request: 'current', phase: 'done' })
    expect(launches).toHaveLength(1)
  } finally {
    executor?.close(); client?.close(); native.close(); manager.stop('测试结束'); await manager.waitUntilExit()
    store.close(); rmSync(g.root, { recursive: true, force: true })
  }
})

 test('纯观察：多次hello/订阅/目录/历史不标读，不起执行者；按事项读与投递独立', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  store.setSessionTitle('session-a', '同名工作', 1)
  store.attention.put({ id: 'one', session: 'session-a', kind: 'needs-you', at: 2, fact: 'event:1', unread: true, deliveredTo: [] })
  const stopEvent = { id: store.serviceFor('session-a').nextId(), session: 'session-a', turn: 1, at: 3, kind: 'turn.end' as const, data: { reason: 'settled' as const } }
  store.appendEvent(stopEvent)
  store.attention.put({ id: 'two', session: 'session-a', source: { session: 'session-a', event: stopEvent.id }, kind: 'done', at: 3, fact: String(stopEvent.id), unread: true, deliveredTo: [] })
  let spawns = 0
  const started = await startManager({ ...g, launch: { spawn() { spawns++; throw new Error('观察不执行') } } })
  if (started.role !== 'manager') throw new Error('启动失败')
  const manager = started.manager
  const socket = await Bun.connect({ unix: g.paths.socket, socket: socketHandlers() })
  const link = linkOf<NativeResponse>(socket as never)
  const received: NativeResponse[] = []
  link.onMessage((message) => received.push(message))
  try {
    link.send({ t: 'hello', role: 'observer', ...manager.identity })
    await waitFor(() => received.some((one) => one.t === 'native.welcome'))
    for (let i = 0; i < 3; i++) {
      const client = await connectManager(g.paths.socket, { session: 'session-a' })
      expect(client?.unread.map((one) => one.id)).toEqual(['two'])
      client?.send({ type: 'session.list' })
      client?.send({ type: 'history.read', session: 'session-a' })
      client?.close()
    }
    link.send({ t: 'native.inspect', request: 'read-barrier', session: 'session-a' })
    await waitFor(() => received.some((one) => one.t === 'native.inspected'))
    expect(store.attention.list().map((one) => [one.unread, one.deliveredTo])).toEqual([[true, []]])
    expect(spawns).toBe(0)
    expect(manager.executors()).toHaveLength(0)
    link.send({ t: 'native.read', serviceInstance: manager.identity.serviceInstance, ids: ['one'] })
    link.send({ t: 'native.delivered', serviceInstance: manager.identity.serviceInstance, ids: ['two'] })
    link.send({ t: 'native.inspect', request: 'ack-barrier-1', session: 'session-a' })
    await waitFor(() => received.some((one) => one.t === 'native.inspected' && one.request === 'ack-barrier-1'))
    expect(store.attention.list().map((one) => [one.unread, one.deliveredTo])).toEqual([[true, ['local']]])
    link.send({ t: 'native.delivered', serviceInstance: manager.identity.serviceInstance, receiver: 'macos:r2', ids: ['two'] })
    link.send({ t: 'native.inspect', request: 'ack-barrier-2', session: 'session-a' })
    await waitFor(() => received.some((one) => one.t === 'native.inspected' && one.request === 'ack-barrier-2'))
    expect(store.attention.list().map((one) => [one.unread, one.deliveredTo])).toEqual([[true, ['local', 'macos:r2']]])
    expect(store.attention.list()[0]?.kind).toBe('done')
  } finally {
    link.close(); manager.stop('测试宿主退出'); await manager.waitUntilExit(); store.close()
    rmSync(g.root, { recursive: true, force: true })
  }
})

 test('关闭持久准入抛错：本机门保持关闭，重试必须再次完成持久门', async () => {
  const g = ground()
  let closes = 0
  let drains = 0
  const faults: string[] = []
  const started = await startManager({
    ...g, launch: { spawn() { throw new Error('不应执行') } },
    lifecycle: {
      closeAdmission() { if (++closes === 1) throw new Error('controlled-write-failure') },
      async shutdown() { drains++ }, affected: async () => [],
    }, onShutdownError: (reason) => faults.push(reason),
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  try {
    started.manager.stop('第一次')
    await waitFor(() => faults.length > 0)
    expect(faults[0]).toContain('controlled-write-failure')
    expect(drains).toBe(0)
    await expect(connectManager(g.paths.socket, { timeoutMs: 100 })).rejects.toThrow('正在退出')
    started.manager.stop('重试')
    await started.manager.waitUntilExit()
    expect(closes).toBe(2)
    expect(drains).toBe(1)
  } finally { rmSync(g.root, { recursive: true, force: true }) }
})

 test('扩展收尾挂起不阻挡 Agent 取消与真实工具回收，也不伪报退出完成', async () => {
  const g = ground()
  let release: () => void = () => {}
  const extension = new Promise<void>((resolve) => { release = resolve })
  let child: Awaited<ReturnType<typeof spawnOwned<'ignore', 'ignore'>>> | undefined
  const faults: string[] = []
  const started = await startManager({ ...g, stopGraceMs: 600, stopKillMs: 600,
    launch: { spawn(request) {
      const [managerLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      let end = (_reason: string) => {}
      const ready = spawnOwned(['/bin/sleep', '300'], { stdout: 'ignore', stderr: 'ignore', ledger: request.ledger, kind: 'exec', what: '隔离测试工具' }).then(value => { child = value })
      return { link: managerLink, onExit(callback) { end = callback }, cancel() {
        void ready.then(async () => { for (const one of request.ledger.list()) await reapOwned(one); end('工具已收回') })
      } }
    } },
    lifecycle: { closeAdmission() {}, shutdown: () => extension, affected: async () => [] },
    onShutdownError: reason => faults.push(reason),
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  let exited = false
  void started.manager.waitUntilExit().then(() => { exited = true })
  const client = await connectManager(g.paths.socket)
  try {
    client?.send({ type: 'input.submit', text: '隔离测试' })
    await waitFor(() => child !== undefined)
    started.manager.stop('测试退出')
    await waitFor(() => faults.length > 0)
    await child!.process.exited
    expect(exited).toBe(false)
    expect(faults[0]).toContain('协作收尾尚未确认')
    release()
    await Bun.sleep(0)
    started.manager.stop('重试确认')
    await started.manager.waitUntilExit()
    expect(exited).toBe(true)
  } finally {
    release(); client?.close()
    started.manager.stop('测试清理'); await started.manager.waitUntilExit()
    rmSync(g.root, { recursive: true, force: true })
  }
}, 10000)

 test('已完成会话回放真实用户/助手/工具记录，跨分块无漏重、不执行、不消费事项', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  const records = store.serviceFor('history-session')
  const expected: import('@magic/contracts').Entry[] = []
  for (let i = 0; i < 14; i++) {
    const entries: import('@magic/contracts').NewEntry[] = [
      { kind: 'user', content: { text: `第${i}次交代\n保留原文` }, at: 10 + i * 4 },
      { kind: 'assistant', content: { text: `第${i}次答复` }, at: 11 + i * 4 },
      { kind: 'tool-call', content: { text: 'exec: echo fixture' }, payload: { id: 'call-fixture-1', name: 'exec', args: { description: '测试命令', command: 'echo fixture' } }, at: 12 + i * 4 },
      { kind: 'tool-result', content: { text: `fixture-${i}` }, payload: { ok: true, output: { text: `fixture-${i}` } }, at: 13 + i * 4 },
    ]
    for (const entry of entries) expected.push({ ...entry, id: records.appendEntry(entry) })
  }
  const finished: import('@magic/contracts').KernelEvent = { id: records.nextId(), session: 'history-session', turn: null, at: 100, kind: 'turn.end', data: { reason: 'settled' } }
  store.appendEvent(finished)
  store.attention.put({ id: 'history-done', session: 'history-session', kind: 'done', at: 100, fact: String(finished.id), source: { session: 'history-session', event: finished.id }, unread: true, deliveredTo: [] })
  let spawns = 0
  const started = await startManager({ ...g, launch: { spawn() { spawns++; throw new Error('只读回放不得执行') } } })
  if (started.role !== 'manager') throw new Error('启动失败')
  const socket = await Bun.connect({ unix: g.paths.socket, socket: socketHandlers() })
  const link = linkOf(socket as never)
  const chunks: { entries: readonly import('@magic/contracts').Entry[]; done: boolean }[] = []
  const active: string[] = []
  link.onMessage((message) => {
    if (message.t !== 'ev') return
    if (message.event.kind === 'session.state') active.push(message.event.data.active)
    if (message.event.kind === 'session.history') chunks.push(message.event.data)
  })
  try {
    link.send({ t: 'hello', role: 'client', protocol: started.manager.identity.protocol, version: started.manager.identity.version, source: started.manager.identity.source, cwd: '/tmp', session: 'history-session' })
    await waitFor(() => chunks.some((one) => one.done))
    expect(active).toContain('history-session')
    /**
     * 原锚：`[[50,false],[6,true]]`——末包把最后一批条目与 meta 装在同一帧。
     * 为何变：末包拆成「最后一批 entries（done:false）」＋「空 entries 的 done 帧
     * （inputs/timing/plan/…）」——否则 meta 会把末帧撑过单帧预算（2026-11-21）。
     * 新锚：`[[50,false],[6,false],[0,true]]`；条目总数与内容不变。
     */
    expect(chunks.map((one) => [one.entries.length, one.done])).toEqual([[50, false], [6, false], [0, true]])
    expect(chunks.flatMap((one) => one.entries)).toEqual(expected)
    chunks.length = 0
    // 两个同一读取在途的请求只回一份，不能把旧半批拼进新整批。
    link.send({ t: 'cmd', gen: null, cmd: { type: 'history.read', session: 'history-session' } })
    link.send({ t: 'cmd', gen: null, cmd: { type: 'history.read', session: 'history-session' } })
    await waitFor(() => chunks.some((one) => one.done))
    expect(chunks.flatMap((one) => one.entries)).toEqual(expected)
    expect(chunks.filter((one) => one.done)).toHaveLength(1)
    expect(spawns).toBe(0)
    expect(started.manager.executors()).toHaveLength(0)
    expect(store.attention.list()[0]?.unread).toBe(true)
    expect(await store.listSessions()).toHaveLength(1)
  } finally {
    link.close(); started.manager.stop('测试结束'); await started.manager.waitUntilExit(); store.close()
    rmSync(g.root, { recursive: true, force: true })
  }
})

test('ServiceIdentity.nodeId 只读读取 network.json（不自动创建，缺省省略，存在则按 Ed25519 SPKI DER 取 SHA-256）', async () => {
  const g1 = ground()
  const started1 = await startManager({ ...g1, launch: { spawn() { throw new Error('no spawn') } } })
  if (started1.role !== 'manager') throw new Error('启动失败')
  try {
    expect(started1.manager.identity.nodeId).toBeUndefined()
    expect(existsSync(join(g1.dataDir, 'network.json'))).toBe(false)
  } finally {
    started1.manager.stop('测试结束'); await started1.manager.waitUntilExit()
    rmSync(g1.root, { recursive: true, force: true })
  }

  const g2 = ground()
  mkdirSync(g2.dataDir, { recursive: true })
  const { publicKey: keyObj } = generateKeyPairSync('ed25519')
  const spkiDer = keyObj.export({ type: 'spki', format: 'der' })
  const publicKey = spkiDer.toString('base64url')
  const expectedNodeId = createHash('sha256').update(spkiDer).digest('hex')
  const wrongUtf8NodeId = createHash('sha256').update(publicKey, 'utf8').digest('hex')
  writeFileSync(join(g2.dataDir, 'network.json'), JSON.stringify({ identity: { publicKey } }))
  const started2 = await startManager({ ...g2, launch: { spawn() { throw new Error('no spawn') } } })
  if (started2.role !== 'manager') throw new Error('启动失败')
  try {
    expect(started2.manager.identity.nodeId).toBe(expectedNodeId)
    expect(started2.manager.identity.nodeId).not.toBe(wrongUtf8NodeId)
  } finally {
    started2.manager.stop('测试结束'); await started2.manager.waitUntilExit()
    rmSync(g2.root, { recursive: true, force: true })
  }

  const g3 = ground()
  mkdirSync(g3.dataDir, { recursive: true })
  writeFileSync(join(g3.dataDir, 'network.json'), JSON.stringify({ identity: { publicKey: 'not-a-valid-spki-der-key' } }))
  const started3 = await startManager({ ...g3, launch: { spawn() { throw new Error('no spawn') } } })
  if (started3.role !== 'manager') throw new Error('启动失败')
  try {
    expect(started3.manager.identity.nodeId).toBeUndefined()
  } finally {
    started3.manager.stop('测试结束'); await started3.manager.waitUntilExit()
    rmSync(g3.root, { recursive: true, force: true })
  }
})

test('input.manage(edit) 带剪贴板图片时落盘 blobs 并去除 data（非法图拒改）；preferences.json 变更同步 NativeProjection.configuration.preferencesStamp', async () => {
  const g = ground()
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.root] })
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const expectedBlob = createHash('sha256').update(PNG).digest('hex')
  const launches: Link<ManagerToExecutor>[] = []
  const started = await startManager({
    ...g,
    stopGraceMs: 10,
    stopKillMs: 10,
    launch: {
      spawn() {
        const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        launches.push(agentLink)
        let end = (_reason: string) => {}
        return { link: managerLink, onExit(callback) { end = callback }, cancel() { end('结束') } }
      },
    },
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  store.createSession('work', 1)
  const client = await connectManager(started.manager.socketPath, { cwd: g.root, session: 'work' })
  const observer = await Bun.connect({ unix: started.manager.socketPath, socket: socketHandlers() })
  const observerLink = linkOf(observer)
  const projections: Array<{ preferencesStamp?: string | null }> = []
  observerLink.onMessage((raw) => {
    const msg = raw as NativeResponse
    if (msg.t === 'native.welcome' || msg.t === 'native.projection') {
      if (msg.projection.configuration !== undefined) projections.push(msg.projection.configuration)
    }
  })
  observerLink.send({ t: 'hello', role: 'observer', ...started.manager.identity })

  try {
    if (!client) throw new Error('连接失败')
    await waitFor(() => projections.length >= 1)
    expect(projections.at(-1)?.preferencesStamp).toBeNull()

    // 修改 preferences.json -> 原生观察通道立即收到新 preferencesStamp
    writeFileSync(join(g.dataDir, 'preferences.json'), JSON.stringify({ theme: { preset: 'warm-carbon' } }), { mode: 0o600 })
    await waitFor(() => typeof projections.at(-1)?.preferencesStamp === 'string' && projections.at(-1)?.preferencesStamp !== null)

    client.send({ type: 'input.submit', ref: 'pending-ref', text: '旧正文' })
    await waitFor(() => store.serviceFor('work').inputs.get('pending-ref') !== undefined)
    const beforePending = store.serviceFor('work').inputs.get('pending-ref')!

    const events: KernelEvent[] = []
    client.onEvent((e) => events.push(e))

    // 非法图 edit 拒改：pending 记录不变
    client.send({
      type: 'input.manage',
      action: 'edit',
      ref: 'pending-ref',
      revision: beforePending.revision,
      input: {
        text: 'Image#1 坏图',
        refs: [{
          kind: 'image', at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png',
          data: Buffer.from(PNG.subarray(0, 10)).toString('base64'),
        }],
      },
    })
    await waitFor(() => events.some((e) => e.kind === 'input.pending' && e.data.note?.includes('未修改输入')))
    expect(store.serviceFor('work').inputs.get('pending-ref')?.input.text).toBe('旧正文')

    // 合法剪贴板图 edit：落入 blobs 且持久行去掉 data
    client.send({
      type: 'input.manage',
      action: 'edit',
      ref: 'pending-ref',
      revision: beforePending.revision,
      input: {
        text: 'Image#1 好图',
        refs: [{
          kind: 'image', at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png',
          data: PNG.toString('base64'),
        }],
      },
    })
    await waitFor(() => events.some((e) => e.kind === 'input.pending' && e.data.note === '已保存未消费输入'))
    const updated = store.serviceFor('work').inputs.get('pending-ref')!
    const storedRef = updated.input.refs?.[0]
    expect(storedRef?.kind === 'image' && storedRef.blob).toBe(expectedBlob)
    expect(storedRef?.kind === 'image' && 'data' in storedRef).toBe(false)
    expect(Buffer.from(await store.blobs.get(expectedBlob))).toEqual(PNG)
  } finally {
    observerLink.close()
    client?.close()
    started.manager.stop('测试结束')
    await started.manager.waitUntilExit()
    store.close()
    rmSync(g.root, { recursive: true, force: true })
  }
})
