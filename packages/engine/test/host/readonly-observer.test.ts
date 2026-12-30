/** 连接层第二读者只读语义与空闲会话被他端唤醒时的旁观者同步绑定。 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutorToManager, Link, Wire } from '../../src/index.ts'
import type { ClientToManager, Command } from '@magic/protocol'
import { newRunRecord, refresh } from '../../src/index.ts'
import { createRecordsStore } from '../../src/data/index.ts'
import { createClientConnections, type ClientConn } from '../../src/host/connections.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installCommands } from '../../src/host/manager/commands.ts'
import { bindIdleWatchers } from '../../src/host/manager/commands-input.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'

function fakeLink(): { readonly sent: Wire[]; readonly link: Link<ClientToManager> } {
  const sent: Wire[] = []
  return { sent, link: { send: message => { sent.push(message); return true }, onMessage() {}, onClose() {}, close() {}, get closed() { return false } } }
}

function fakeExecutor(gen: number, session: string): Executor {
  const run = newRunRecord({ gen, session, startedAt: 1, explicit: false })
  refresh(run, 1)
  return {
    ledger: { list: () => [] } as never,
    network: {} as never,
    gen, executionId: `${gen}-x`, run,
    spawned: { onExit: () => () => {} } as never,
    exited: false,
    link: { send: () => true, onMessage() {}, onClose() {}, close() {}, get closed() { return false } } as Link<ExecutorToManager>,
    diagnostic: () => {},
  }
}

function clientOf(connections: ReturnType<typeof createClientConnections>, source: string): ClientConn & { readonly sent: Wire[] } {
  const { link, sent } = fakeLink()
  const conn = connections.create({ link, cwd: '/w', switch: undefined, selectedSession: null, source })
  connections.accept(conn)
  return Object.assign(conn, { sent })
}

test('第二读者只读：明示占用方、标记只读；写者离开后写位释放', () => {
  const connections = createClientConnections(() => {})
  const executor = fakeExecutor(1, 's-1')
  const writer = clientOf(connections, 'tui-a')
  connections.bind(writer, executor)
  expect(executor.writerConn).toBe(writer.id)
  expect(writer.readonlyObserver).toBeUndefined()

  const reader = clientOf(connections, 'tui-b')
  connections.bind(reader, executor)
  // 第二读者：标记只读 + line 明示占用方（不静默变成旁观者，更不能双写）。
  expect(reader.readonlyObserver).toBe(true)
  expect(reader.sent.some(one => one.t === 'line' && JSON.stringify(one).includes('已在别处运行'))).toBe(true)
  expect(executor.writerConn).toBe(writer.id)

  // 写者断开：若仍有观察者在场，晋升第一个存活观察者接管写位（保持单写者互斥）；
  // 新接入的第三窗口仍为只读，直至写位完全无人持有才清空。
  connections.dropClient(writer.id)
  expect(executor.writerConn).toBe(reader.id)
  expect(reader.readonlyObserver).toBeUndefined()
  const returning = clientOf(connections, 'tui-c')
  connections.bind(returning, executor)
  expect(executor.writerConn).toBe(reader.id)
  expect(returning.readonlyObserver).toBe(true)

  connections.dropClient(reader.id)
  expect(executor.writerConn).toBe(returning.id)
  expect(returning.readonlyObserver).toBeUndefined()

  connections.dropClient(returning.id)
  expect(executor.writerConn).toBeUndefined()
})

test('只读观察者断开：不解除同目标其它观察者的保护（写位仍在写者手里）', () => {
  const connections = createClientConnections(() => {})
  const executor = fakeExecutor(2, 's-2')
  const writer = clientOf(connections, 'tui-a')
  connections.bind(writer, executor)
  const readerA = clientOf(connections, 'tui-b')
  connections.bind(readerA, executor)
  const readerB = clientOf(connections, 'tui-c')
  connections.bind(readerB, executor)
  expect(executor.writerConn).toBe(writer.id)
  expect(readerA.readonlyObserver).toBe(true)
  expect(readerB.readonlyObserver).toBe(true)

  // **其中一个观察者走了**：写位没动，另一个观察者的保护原样留着——
  // 此前 releaseTarget 无条件清同目标全部连接的标记，剩下的「只读浏览」窗口
  // 能发出写命令，与仍在场的写者构成双写。
  connections.dropClient(readerA.id)
  expect(executor.writerConn).toBe(writer.id)
  expect(readerB.readonlyObserver).toBe(true)
})

test('写者离开只晋升首个存活观察者；切走释放旧写位且切回自有写位清除 readonlyObserver', () => {
  const connections = createClientConnections(() => {})
  const execA = fakeExecutor(3, 's-a')
  const execB = fakeExecutor(4, 's-b')
  const writer = clientOf(connections, 'tui-a')
  const reader1 = clientOf(connections, 'tui-b')
  const reader2 = clientOf(connections, 'tui-c')

  connections.bind(writer, execA)
  connections.bind(reader1, execA)
  connections.bind(reader2, execA)
  expect(execA.writerConn).toBe(writer.id)
  expect(reader1.readonlyObserver).toBe(true)
  expect(reader2.readonlyObserver).toBe(true)

  // writer 切往 execB：execA 仅晋升 reader1，reader2 保持只读
  connections.bind(writer, execB)
  expect(execA.writerConn).toBe(reader1.id)
  expect(reader1.readonlyObserver).toBeUndefined()
  expect(reader2.readonlyObserver).toBe(true)
  expect(execB.writerConn).toBe(writer.id)
  expect(writer.readonlyObserver).toBeUndefined()

  // 防御性自锁恢复：若 writerConn 已指向自身但连接仍残留 readonlyObserver，重新 bind 时清除
  ;(writer as { readonlyObserver?: true }).readonlyObserver = true
  connections.bind(writer, execB)
  expect(execB.writerConn).toBe(writer.id)
  expect(writer.readonlyObserver).toBeUndefined()
})

test('空闲会话被另一端 TUI 或 /goal 唤醒时，同会话空闲监听者自动绑定并遵守只读观察语义', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'magic-idle-watcher-'))
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  try {
    store.createSession('s-idle', 100)
    store.createSession('s-goal', 100)
    store.createSession('s-other', 100)

    const connections = createClientConnections(() => {})
    const executors = new Set<Executor>()
    const delivered: Array<{ executor: Executor; command: Command }> = []
    let nextGen = 1
    let remoteTargetedId = -1

    const ctx = {
      options: { magic: { home: dir, base: dir } },
      paths: { dir, socket: join(dir, 's.sock'), record: join(dir, 'm.json'), runs: join(dir, 'r.json') },
      now: () => 1_000,
      store,
      executors,
      lastRuns: new Map(),
      environments: new Map(),
      closingEnvironments: new Set(),
      connections,
      sessions: {
        workRoot: (s: string) => s,
        isArchived: () => false,
        admit: () => () => {},
        manageSession: () => { throw new Error('unused') },
      },
      mcpCatalog: [],
      compactions: {},
      control: { waitUntilReady: async () => {} },
      collaboration: {},
      collaborationInputs: new Map(),
      questionRequests: new Map(),
      diagnosticLog: { write: () => {} },
      identity: { protocol: 1, version: '0', source: '/src', serviceInstance: 'svc', base: dir },
      hooks: createEngineHooks(),
      stopReports: new Map(),
      stopGenerations: new WeakMap(),
      stopContent: new WeakMap(),
      collaborationStopVersions: new Map(),
      nextStopGeneration: 1,
      nextStopRequest: -1,
      liveOf: (session: string) => [...executors].find((one) => one.run.ended === undefined && one.run.session === session),
      spawn: (input: { session?: string | null }) => {
        const exec = fakeExecutor(nextGen++, input.session ?? 's-new')
        executors.add(exec)
        return exec
      },
      deliver: (executor: Executor, command: Command) => { delivered.push({ executor, command }) },
      saveRuns: () => {},
      pushRuns: () => {},
      gateway: {
        isRemoteTargeted: (id: number) => id === remoteTargetedId,
        unregisterLocalConn: () => {},
      },
      native: { changed: () => {} },
      settledRuns: new WeakSet(),
      stopped: false,
      storeClosed: false,
    } as unknown as ManagerContext

    installCommands(ctx)

    const makeClient = (source: string, selectedSession: string | null, closed = false) => {
      const sent: Wire[] = []
      const link: Link<ClientToManager> = {
        send: (message) => { sent.push(message); return !closed },
        onMessage() {},
        onClose() {},
        close() {},
        get closed() { return closed },
      }
      const conn = connections.create({ link, cwd: dir, switch: undefined, selectedSession, source })
      connections.accept(conn)
      return Object.assign(conn, { sent })
    }

    // 1) 空闲会话 s-idle：tui-a 发起提交唤醒执行者，同会话空闲 tui-b 自动绑定为只读观察者；
    //    其它会话、已断连与远端目标客户端不被误绑。
    const writer = makeClient('tui-a', 's-idle')
    const watcher = makeClient('tui-b', 's-idle')
    const bystander = makeClient('tui-other', 's-other')
    const closedWatcher = makeClient('tui-closed', 's-idle', true)
    const remoteWatcher = makeClient('tui-remote', 's-idle')
    remoteTargetedId = remoteWatcher.id

    await ctx.onCommand(writer, null, { type: 'input.submit', text: '唤醒空闲会话', ref: 'r-wake' })

    const execIdle = ctx.liveOf('s-idle')!
    expect(execIdle).toBeDefined()
    expect(writer.target).toBe(execIdle)
    expect(execIdle.writerConn).toBe(writer.id)
    expect(writer.readonlyObserver).toBeUndefined()

    expect(watcher.target).toBe(execIdle)
    expect(watcher.readonlyObserver).toBe(true)
    expect(watcher.sent.some((one) => one.t === 'target' && one.session === 's-idle')).toBe(true)
    expect(watcher.sent.some((one) => one.t === 'line' && JSON.stringify(one).includes('已在别处运行'))).toBe(true)

    expect(bystander.target).toBeUndefined()
    expect(closedWatcher.target).toBeUndefined()
    expect(remoteWatcher.target).toBeUndefined()
    expect(delivered.some((one) => one.executor === execIdle && one.command.type === 'input.submit')).toBe(true)

    // 2) dispatchAcceptedSubmit（如 /goal set 跨会话唤醒 s-goal，bindToConn=false）：
    //    原发起连接不换绑，同会话空闲监听者依次绑定并保持单写者互斥语义。
    const goalWatcher1 = makeClient('tui-g1', 's-goal')
    const goalWatcher2 = makeClient('tui-g2', 's-goal')
    await ctx.onCommand(bystander, null, { type: 'goal.set', session: 's-goal', text: '完成回归验证' })

    const execGoal = ctx.liveOf('s-goal')!
    expect(execGoal).toBeDefined()
    expect(bystander.target).toBeUndefined()
    expect(goalWatcher1.target).toBe(execGoal)
    expect(goalWatcher2.target).toBe(execGoal)
    expect(execGoal.writerConn).toBe(goalWatcher1.id)
    expect(goalWatcher1.readonlyObserver).toBeUndefined()
    expect(goalWatcher2.readonlyObserver).toBe(true)

    // 3) dispatchAcceptedSubmit 等待 existingLive.ready 期间执行者转入 stopping：
    //    绝不绑定连接/空闲监听者，也不向正在停止的执行者投递命令。
    store.createSession('s-stopping', 100)
    const dyingExec = fakeExecutor(nextGen++, 's-stopping')
    dyingExec.run.ready = false
    executors.add(dyingExec)
    const stopTrigger = makeClient('tui-stop-trigger', 's-other')
    const stopWatcher = makeClient('tui-stop-watcher', 's-stopping')
    const deliveredBefore = delivered.length
    ctx.control.waitUntilReady = async (executor: Executor) => {
      executor.run.stopping = true
    }
    await ctx.onCommand(stopTrigger, null, { type: 'goal.set', session: 's-stopping', text: '不应投递给正在停止的执行者' })
    expect(stopWatcher.target).toBeUndefined()
    expect(stopTrigger.target).toBeUndefined()
    expect(delivered.length).toBe(deliveredBefore)

    // 4) bindIdleWatchers 入口防线：对 stopping / exited / ended / readonlyWake / 会话不匹配一律静默拒绝绑定
    store.createSession('s-guard', 100)
    const guardWatcher = makeClient('tui-guard', 's-guard')
    const wrongSessionExec = fakeExecutor(nextGen++, 's-other')
    bindIdleWatchers(ctx, 's-guard', wrongSessionExec)
    expect(guardWatcher.target).toBeUndefined()

    const readonlyBtwExec = fakeExecutor(nextGen++, 's-guard')
    ;(readonlyBtwExec as { readonlyWake?: boolean }).readonlyWake = true
    bindIdleWatchers(ctx, 's-guard', readonlyBtwExec)
    expect(guardWatcher.target).toBeUndefined()

    const stoppingExec = fakeExecutor(nextGen++, 's-guard')
    stoppingExec.run.stopping = true
    bindIdleWatchers(ctx, 's-guard', stoppingExec)
    expect(guardWatcher.target).toBeUndefined()

    const endedExec = fakeExecutor(nextGen++, 's-guard')
    endedExec.run.ended = { at: 2_000, reason: 'idle' } as never
    bindIdleWatchers(ctx, 's-guard', endedExec)
    expect(guardWatcher.target).toBeUndefined()

    const exitedExec = fakeExecutor(nextGen++, 's-guard')
    ;(exitedExec as { exited: boolean }).exited = true
    bindIdleWatchers(ctx, 's-guard', exitedExec)
    expect(guardWatcher.target).toBeUndefined()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
