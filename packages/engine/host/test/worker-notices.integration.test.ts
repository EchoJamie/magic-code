import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveMagicHome,
  type EventDataOf,
  type EventKind,
  type KernelEvent,
  type NativeRequest,
  type NativeResponse,
  type NativeWork,
  type RunNotice,
  type Wire,
} from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import {
  connectManager,
  linkOf,
  runPathsOf,
  socketHandlers,
  startManager,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type ExecutorToManager,
  type Link,
  type Manager,
  type ManagerToExecutor,
} from '@magic/host'

const MODEL = {
  protocol: 'chat-completions' as const,
  endpoint: 'https://models.example/v1',
  choice: 'cantrip' as const,
  provider: 'controlled',
  model: 'entry-model',
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function until(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await Bun.sleep(10)
  }
}

function localLinkPair<A extends Wire, B extends Wire>(): [Link<A>, Link<B>] {
  let closed = false
  const toAMsg: ((m: A) => void)[] = []
  const toBMsg: ((m: B) => void)[] = []
  const closeHooks: ((err?: Error) => void)[] = []
  const close = (err?: Error) => {
    if (closed) return
    closed = true
    for (const h of [...closeHooks]) h(err)
  }
  const linkA: Link<A> = {
    get closed() { return closed },
    send(msg: Wire) {
      if (closed) return false
      queueMicrotask(() => { if (!closed) for (const h of [...toBMsg]) h(msg as B) })
      return true
    },
    onMessage(h: (m: A) => void) { toAMsg.push(h) },
    onClose(h: (err?: Error) => void) {
      if (closed) { h(); return }
      closeHooks.push(h)
    },
    close() { close() },
  }
  const linkB: Link<B> = {
    get closed() { return closed },
    send(msg: Wire) {
      if (closed) return false
      queueMicrotask(() => { if (!closed) for (const h of [...toAMsg]) h(msg as A) })
      return true
    },
    onMessage(h: (m: B) => void) { toBMsg.push(h) },
    onClose(h: (err?: Error) => void) {
      if (closed) { h(); return }
      closeHooks.push(h)
    },
    close() { close() },
  }
  return [linkA, linkB]
}

type FakeExecutorHandle = {
  readonly request: ExecutorSpawn
  readonly link: Link<ManagerToExecutor>
  readonly received: ManagerToExecutor[]
  session: string | null
  exited: boolean
  emitExit(reason: string): void
}

async function createHostHarness(options?: {
  readonly seedBeforeStart?: (store: ReturnType<typeof createRecordsStore>, rootDir: string) => void
  readonly rootSession?: string
}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'magic-worker-notices-'))
  const magic = resolveMagicHome({}, rootDir)
  const paths = runPathsOf(magic, tmpdir())
  const rootSession = options?.rootSession ?? 'sess-root'
  const store = createRecordsStore({ dataDir: magic.base, workspace: [rootDir] })

  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [rootDir],
    defaultTier: 'cantrip',
    models: { cantrip: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))

  store.setSessionTitle(rootSession, '主协作任务', 1)
  store.serviceFor(rootSession).appendEntry({ kind: 'user', content: { text: '启动协作' }, at: 1 })
  store.collaboration.ensureCoordinator({ collabId: rootSession, sessionId: rootSession, model: MODEL, at: 2 })
  options?.seedBeforeStart?.(store, rootDir)

  const spawns: FakeExecutorHandle[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinkPair<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: ((reason: string) => void)[] = []
      const received: ManagerToExecutor[] = []
      const handle: FakeExecutorHandle = {
        request,
        link: executorLink,
        received,
        session: request.session,
        exited: false,
        emitExit(reason: string) {
          if (handle.exited) return
          handle.exited = true
          managerLink.close()
          for (const listener of [...exitListeners]) listener(reason)
        },
      }
      spawns.push(handle)

      executorLink.onMessage((msg) => {
        received.push(msg)
        if (msg.t === 'snapshot') {
          executorLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
        }
        if (msg.t === 'bye') {
          handle.emitExit(msg.why)
        }
      })

      queueMicrotask(() => {
        if (handle.exited) return
        executorLink.send({ t: 'assembled', session: handle.session, workspace: [rootDir] })
        executorLink.send({ t: 'ready' })
      })

      return {
        link: managerLink,
        onExit(listener) { exitListeners.push(listener) },
        cancel() {},
        kill() { handle.emitExit('killed') },
      }
    },
  }

  const started = await startManager({
    magic,
    paths,
    stopGraceMs: 20,
    stopKillMs: 20,
    launch: launcher,
  })
  if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
  const manager: Manager = started.manager

  const observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
  const responses: NativeResponse[] = []
  observer.onMessage((m) => responses.push(m))
  observer.send({ t: 'hello', role: 'observer', ...manager.identity })
  await until(() => responses.some((m) => m.t === 'native.welcome'), 'observer welcome')

  const clients: Array<Awaited<ReturnType<typeof connectManager>>> = []

  const connectClient = async (session: string | undefined = rootSession) => {
    const client = await connectManager(paths.socket, session === undefined ? {} : { session })
    if (!client) throw new Error('connectManager failed')
    clients.push(client)
    return client
  }

  const spawnWorker = async (coordinator: FakeExecutorHandle, name: string) => {
    const reqId = `spawn-${name}-${Math.random()}`
    const before = spawns.length
    coordinator.link.send({
      t: 'collaboration.request',
      requestId: reqId,
      request: { domain: 'agent', action: 'spawn', name, brief: `负责 ${name} 任务` },
    })
    await until(() => spawns.length > before && spawns.some((s) => {
      const m = store.collaboration.getMember(rootSession, name)
      return m !== undefined && s.request.session === m.sessionId
    }), `worker ${name} spawned`)
    const member = store.collaboration.getMember(rootSession, name)!
    const handle = spawns.find((s) => s.request.session === member.sessionId)!
    await until(() => manager.executors().some((e) => e.session === member.sessionId), `worker ${name} ready`)
    return { member, handle }
  }

  const emitEvent = <K extends EventKind>(
    handle: FakeExecutorHandle,
    session: string,
    kind: K,
    data: EventDataOf[K],
    turn: number | null = 1,
    at = Date.now(),
  ) => {
    const event = { id: store.serviceFor(session).nextId(), at, turn, session, kind, data } as KernelEvent
    store.appendEvent(event)
    handle.link.send({ t: 'ev', event })
    return event
  }

  const inspectRoot = async (): Promise<NativeWork | undefined> => {
    const req = `insp-${Math.random()}`
    observer.send({ t: 'native.inspect', request: req, session: rootSession } as NativeRequest)
    await until(() => responses.some((r) => r.t === 'native.inspected' && r.request === req), `inspect ${req}`)
    const found = responses.find((r) => r.t === 'native.inspected' && r.request === req)
    return found && found.t === 'native.inspected' ? found.work : undefined
  }

  const refreshProjection = async (): Promise<readonly NativeWork[]> => {
    const prev = responses.filter((r) => r.t === 'native.projection').length
    observer.send({ t: 'native.refresh' })
    await until(
      () => responses.filter((r) => r.t === 'native.projection').length > prev,
      'native.projection refreshed',
    )
    const proj = responses.findLast((r) => r.t === 'native.projection')
    return proj && proj.t === 'native.projection' ? proj.projection.works : []
  }

  const consumePending = (session: string) => {
    const svc = store.serviceFor(session)
    for (const row of svc.inputs.list().filter((r) => r.state === 'pending')) {
      if (svc.inputs.dequeue(row.ref, row.revision)) {
        const fresh = svc.inputs.get(row.ref)
        if (fresh) {
          svc.inputs.consume(fresh.ref, fresh.revision, { kind: 'user', content: { text: fresh.input.text }, at: Date.now() })
        }
      }
    }
  }

  cleanups.push(async () => {
    for (const c of clients) c?.close()
    observer.close()
    manager.stop('测试收尾')
    await manager.waitUntilExit()
    store.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  return {
    rootDir,
    rootSession,
    store,
    manager,
    spawns,
    responses,
    connectClient,
    spawnWorker,
    emitEvent,
    inspectRoot,
    refreshProjection,
    consumePending,
  }
}

describe('Worker 失败通知保留与同组轮次隔离回归测试（真实 Manager，无 notify mock）', () => {
  test('1. worker failed（model.error + turn.end）持久化保留在 attention/projection/welcome，不污染 board_messages，无双重前缀', async () => {
    const f = await createHostHarness()
    const client = await f.connectClient()
    const liveNotices: RunNotice[] = []
    client.onNotice((n) => liveNotices.push(n))

    client.send({ type: 'input.submit', text: '派发侦察任务', ref: 'boot-1' })
    await until(() => f.spawns.length >= 1 && f.manager.executors().some((e) => e.session === f.rootSession), 'coordinator ready')
    const coord = f.spawns.find((s) => s.request.session === f.rootSession)!
    f.consumePending(f.rootSession)

    const { member: scout, handle: scoutHandle } = await f.spawnWorker(coord, 'scout')
    f.consumePending(scout.sessionId)

    f.emitEvent(scoutHandle, scout.sessionId, 'turn.start', {}, 1)
    f.emitEvent(scoutHandle, scout.sessionId, 'model.error', { tier: 'terminal', message: '上游配额耗尽 429' }, 1)
    const endEv = f.emitEvent(scoutHandle, scout.sessionId, 'turn.end', { reason: 'error' }, 1)
    f.emitEvent(scoutHandle, scout.sessionId, 'agent.state', { state: 'waiting' }, 1)

    await until(() => f.store.attention.list({ sessions: [f.rootSession] }).length === 1, 'worker failed notice stored')
    await until(() => f.spawns.every(() => f.manager.runs().find((r) => r.session === scout.sessionId)?.lastTurnAt === endEv.at), 'turn.end settled')

    // 多次刷新 projection / inspect（均会触发 reconcileNotice）后依然保留，不被误清
    const works = await f.refreshProjection()
    const projected = works.find((w) => w.session === f.rootSession)
    expect(projected?.currentNotice).toBeDefined()
    expect(projected?.currentNotice?.kind).toBe('failed')
    expect(projected?.currentNotice?.source?.session).toBe(scout.sessionId)
    expect(projected?.currentNotice?.detail).toBe('scout：上游配额耗尽 429')

    const inspected = await f.inspectRoot()
    expect(inspected?.currentNotice?.id).toBe(projected?.currentNotice?.id)
    expect(inspected?.currentNotice?.detail).toBe('scout：上游配额耗尽 429')

    // 新连接的客户端 welcome.notices 也完整收到该 worker 失败提醒
    const secondClient = await f.connectClient()
    expect(secondClient.unread).toHaveLength(1)
    expect(secondClient.unread[0]?.kind).toBe('failed')
    expect(secondClient.unread[0]?.detail).toBe('scout：上游配额耗尽 429')

    // 仅收到一条 notice（未重复广播通用兜底）且 member.lastError 保留真实错误
    expect(liveNotices.filter((n) => n.kind === 'failed')).toHaveLength(1)
    expect(f.store.collaboration.getMember(f.rootSession, 'scout')?.lastError).toBe('上游配额耗尽 429')

    // 看板消息保持 100% 纯净：仅有最初 coordinator 的派工帖
    const boardMsgs = f.store.collaboration.readMessages(f.rootSession)
    expect(boardMsgs).toHaveLength(1)
    expect(boardMsgs[0]?.sender).toBe('coordinator')

    // 无前置 error/model.error、仅 turn.end(error) 兜底路径同样保留 failed 通知；随后成功 settled 时自动清错消退
    f.emitEvent(scoutHandle, scout.sessionId, 'turn.start', {}, 2)
    await until(() => f.store.attention.list({ sessions: [f.rootSession] }).length === 0, 'scout turn 2 cleared old failed notice')
    const fallbackErrEnd = f.emitEvent(scoutHandle, scout.sessionId, 'turn.end', { reason: 'error' }, 2)
    f.emitEvent(scoutHandle, scout.sessionId, 'agent.state', { state: 'waiting' }, 2)
    await until(
      () => f.store.attention.list({ sessions: [f.rootSession] })[0]?.kind === 'failed'
        && f.manager.runs().find((r) => r.session === scout.sessionId)?.lastTurnAt === fallbackErrEnd.at,
      'fallback turn.end(error) stored failed notice',
    )
    await f.refreshProjection()
    expect((await f.inspectRoot())?.currentNotice?.detail).toBe('scout：成员本轮执行失败，请检查状态')

    f.emitEvent(scoutHandle, scout.sessionId, 'turn.start', {}, 3)
    const recoveredEnd = f.emitEvent(scoutHandle, scout.sessionId, 'turn.end', { reason: 'settled' }, 3)
    f.emitEvent(scoutHandle, scout.sessionId, 'agent.state', { state: 'waiting' }, 3)
    await until(() => f.manager.runs().find((r) => r.session === scout.sessionId)?.lastTurnAt === recoveredEnd.at, 'scout turn 3 settled')
    expect(f.store.collaboration.getMember(f.rootSession, 'scout')?.lastError).toBeUndefined()
    expect((await f.inspectRoot())?.currentNotice).toBeUndefined()
  })

  test('2. worker 异常退出（executorExited）跨 reconcileNotice / projection 保留通知，恢复执行清除 lastError 后自动清理', async () => {
    const f = await createHostHarness()
    const client = await f.connectClient()
    client.send({ type: 'input.submit', text: '启动工程协作', ref: 'boot-2' })
    await until(() => f.manager.executors().some((e) => e.session === f.rootSession), 'coordinator ready')
    const coord = f.spawns.find((s) => s.request.session === f.rootSession)!
    f.consumePending(f.rootSession)

    const { member: alice, handle: aliceHandle } = await f.spawnWorker(coord, 'alice')
    f.consumePending(alice.sessionId)

    // 模拟在途轮次中进程异常崩溃退出（有 turn.start、无 turn.end）
    f.emitEvent(aliceHandle, alice.sessionId, 'turn.start', {}, 1)
    await until(() => f.manager.runs().find((r) => r.session === alice.sessionId)?.state === 'running', 'alice turn active')
    aliceHandle.emitExit('SIGKILL')

    await until(() => {
      const m = f.store.collaboration.getMember(f.rootSession, 'alice')
      const n = f.store.attention.list({ sessions: [f.rootSession] })[0]
      return m?.state === 'stopped' && m.lastError === 'SIGKILL' && n?.kind === 'failed'
    }, 'executorExited recorded failed notice')

    const works = await f.refreshProjection()
    const work = works.find((w) => w.session === f.rootSession)
    expect(work?.currentNotice?.kind).toBe('failed')
    expect(work?.currentNotice?.source?.session).toBe(alice.sessionId)
    expect(work?.currentNotice?.detail).toBe('alice：执行进程已退出：SIGKILL')

    const inspected = await f.inspectRoot()
    expect(inspected?.currentNotice?.detail).toBe('alice：执行进程已退出：SIGKILL')

    const reconnect = await f.connectClient()
    expect(reconnect.unread).toHaveLength(1)
    expect(reconnect.unread[0]?.detail).toBe('alice：执行进程已退出：SIGKILL')

    // 看板纯净
    expect(f.store.collaboration.readMessages(f.rootSession)).toHaveLength(1)

    // 恢复该 worker 执行（通过 collaboration.input 清空 lastError 并重启执行）→ 清理该 failed 通知
    client.send({ type: 'collaboration.input', member: alice.sessionId, input: { text: '重新继续任务', ref: 'retry-alice' } })
    await until(() => {
      const m = f.store.collaboration.getMember(f.rootSession, 'alice')
      return m?.state === 'working' && m.lastError === undefined
    }, 'alice resumed')
    await until(async () => (await f.inspectRoot())?.currentNotice === undefined, 'alice failed notice cleared after recovery')
    expect(f.store.attention.list({ sessions: [f.rootSession] })).toEqual([])
  })

  test('3. 服务重启恢复（recover）产生的 worker 中断通知跨 projection/inspect/welcome 保留，清除 lastError 后自动消退', async () => {
    let workerSessionId = ''
    const f = await createHostHarness({
      seedBeforeStart(store) {
        const worker = store.collaboration.registerWorker({
          collabId: 'sess-root',
          name: 'builder',
          sessionId: 'sess-builder-crash',
          model: MODEL,
          at: 10,
        })
        workerSessionId = worker.sessionId
        store.serviceFor(worker.sessionId).appendEntry({ kind: 'user', content: { text: '构建产物' }, at: 10 })
        // 在途轮次：仅有 turn.start 无 turn.end
        store.appendEvent({
          id: store.serviceFor(worker.sessionId).nextId(),
          at: 11,
          turn: 1,
          session: worker.sessionId,
          kind: 'turn.start',
          data: {},
        })
        store.collaboration.postMessage({
          collabId: 'sess-root',
          sender: 'coordinator',
          content: '@builder 请完成构建',
          at: 10,
        })
      },
    })

    const builder = f.store.collaboration.getMember(f.rootSession, 'builder')!
    expect(builder.state).toBe('stopped')
    expect(builder.lastError).toBe('后台服务已重启，成员执行已中断')

    const works = await f.refreshProjection()
    const projected = works.find((w) => w.session === f.rootSession)
    expect(projected?.currentNotice?.kind).toBe('failed')
    expect(projected?.currentNotice?.source?.session).toBe(workerSessionId)
    expect(projected?.currentNotice?.detail).toBe('builder：因服务重启中断')

    const inspected = await f.inspectRoot()
    expect(inspected?.currentNotice?.detail).toBe('builder：因服务重启中断')

    const client = await f.connectClient()
    expect(client.unread).toHaveLength(1)
    expect(client.unread[0]?.detail).toBe('builder：因服务重启中断')

    // board_messages 保持纯净
    expect(f.store.collaboration.readMessages(f.rootSession)).toHaveLength(1)

    // 成员恢复并清除 lastError（例如被重新激活或停止核销）后，reconcileNotice 自动清理旧 failed 通知
    f.store.collaboration.updateMemberState(workerSessionId, { state: 'waiting', lastError: null, at: Date.now() })
    await f.refreshProjection()
    expect((await f.inspectRoot())?.currentNotice).toBeUndefined()
    expect(f.store.attention.list({ sessions: [f.rootSession] })).toEqual([])
  })

  test('4. 同组 sibling worker 的 turn.start/turn.end 及协调者后台唤醒均不误清无关 done/failed 通知；仅当事方恢复或显式用户输入时清除', async () => {
    const f = await createHostHarness()
    const client = await f.connectClient()
    client.send({ type: 'input.submit', text: '启动两位成员', ref: 'boot-4' })
    await until(() => f.manager.executors().some((e) => e.session === f.rootSession), 'coordinator ready')
    const coord = f.spawns.find((s) => s.request.session === f.rootSession)!
    f.consumePending(f.rootSession)

    const { member: workerA, handle: handleA } = await f.spawnWorker(coord, 'worker-a')
    const { member: workerB, handle: handleB } = await f.spawnWorker(coord, 'worker-b')
    f.consumePending(workerA.sessionId)
    f.consumePending(workerB.sessionId)

    // 先让两位 worker 读取各自被 @ 的任务帖并进入 waiting 态，协调者收束并产生 root 的 done 通知
    handleA.link.send({ t: 'collaboration.request', requestId: 'read-a', request: { domain: 'board', action: 'read' } })
    handleB.link.send({ t: 'collaboration.request', requestId: 'read-b', request: { domain: 'board', action: 'read' } })
    await until(
      () => !f.store.collaboration.unreadMessages(workerA.sessionId).hasMention
        && !f.store.collaboration.unreadMessages(workerB.sessionId).hasMention,
      'workers read spawn mentions',
    )
    f.emitEvent(handleA, workerA.sessionId, 'turn.start', {}, 1)
    f.emitEvent(handleA, workerA.sessionId, 'turn.end', { reason: 'settled' }, 1)
    f.emitEvent(handleA, workerA.sessionId, 'agent.state', { state: 'waiting' }, 1)
    f.emitEvent(handleB, workerB.sessionId, 'turn.start', {}, 1)
    f.emitEvent(handleB, workerB.sessionId, 'turn.end', { reason: 'settled' }, 1)
    f.emitEvent(handleB, workerB.sessionId, 'agent.state', { state: 'waiting' }, 1)
    await until(
      () => f.store.collaboration.getMember(f.rootSession, 'worker-a')?.state === 'waiting'
        && f.store.collaboration.getMember(f.rootSession, 'worker-b')?.state === 'waiting',
      'workers waiting',
    )

    f.emitEvent(coord, f.rootSession, 'turn.start', {}, 1)
    const replyEntry = f.store.serviceFor(f.rootSession).appendEntry({
      kind: 'assistant',
      content: { text: '阶段汇总已就绪' },
      at: Date.now(),
    })
    f.emitEvent(coord, f.rootSession, 'message.assistant', { entry: replyEntry }, 1)
    const rootDoneEv = f.emitEvent(coord, f.rootSession, 'turn.end', { reason: 'settled' }, 1)
    f.emitEvent(coord, f.rootSession, 'agent.state', { state: 'waiting' }, 1)

    await until(() => f.store.attention.list({ sessions: [f.rootSession] })[0]?.kind === 'done', 'root done notice created')
    const rootDoneId = f.store.attention.list({ sessions: [f.rootSession] })[0]!.id

    // (A) sibling workerB 的 turn.start / turn.end 绝不能误清 root 的 done 通知
    f.emitEvent(handleB, workerB.sessionId, 'turn.start', {}, 2)
    const bEnd2 = f.emitEvent(handleB, workerB.sessionId, 'turn.end', { reason: 'settled' }, 2)
    f.emitEvent(handleB, workerB.sessionId, 'agent.state', { state: 'waiting' }, 2)
    await until(() => f.manager.runs().find((r) => r.session === workerB.sessionId)?.lastTurnAt === bEnd2.at, 'worker-b turn 2 finished')

    expect(f.store.attention.list({ sessions: [f.rootSession] })[0]?.id).toBe(rootDoneId)
    expect((await f.inspectRoot())?.currentNotice?.id).toBe(rootDoneId)
    expect(rootDoneEv.kind).toBe('turn.end')

    // root 自身开始新轮后，清除其自身的 done 通知
    f.emitEvent(coord, f.rootSession, 'turn.start', {}, 2)
    await until(() => f.store.attention.list({ sessions: [f.rootSession] }).length === 0, 'root new turn cleared root done')

    // (B) workerA 产生 failed 通知，sibling workerB 的 turn.start / turn.end 与协调者被 board 唤醒跑轮均不得擦除 workerA 的 failed 通知
    f.emitEvent(handleA, workerA.sessionId, 'turn.start', {}, 2)
    f.emitEvent(handleA, workerA.sessionId, 'model.error', { tier: 'terminal', message: 'worker-a 模型失败 503' }, 2)
    const aErrEnd = f.emitEvent(handleA, workerA.sessionId, 'turn.end', { reason: 'error' }, 2)
    f.emitEvent(handleA, workerA.sessionId, 'agent.state', { state: 'waiting' }, 2)
    await until(
      () => f.store.attention.list({ sessions: [f.rootSession] })[0]?.kind === 'failed'
        && f.manager.runs().find((r) => r.session === workerA.sessionId)?.lastTurnAt === aErrEnd.at,
      'worker-a failed notice stored',
    )
    const failedNoticeId = f.store.attention.list({ sessions: [f.rootSession] })[0]!.id

    // sibling workerB 跑完整轮并通过 board(post) 发帖唤醒 coordinator，甚至向 workerB 发送 collaboration.input
    f.emitEvent(handleB, workerB.sessionId, 'turn.start', {}, 3)
    const bEnd3 = f.emitEvent(handleB, workerB.sessionId, 'turn.end', { reason: 'settled' }, 3)
    f.emitEvent(handleB, workerB.sessionId, 'agent.state', { state: 'waiting' }, 3)
    await until(() => f.manager.runs().find((r) => r.session === workerB.sessionId)?.lastTurnAt === bEnd3.at, 'worker-b turn 3 finished')

    handleB.link.send({
      t: 'collaboration.request',
      requestId: 'wake-coord-1',
      request: { domain: 'board', action: 'post', content: '@coordinator [done] worker-b 已完成自身部分' },
    })
    await until(() => coord.received.some((m) => m.t === 'collaboration.wake'), 'coordinator woken by board post')
    client.send({ type: 'collaboration.input', member: workerB.sessionId, input: { text: '仅补充 worker-b 检查', ref: 'b-follow-1' } })
    await until(() => f.store.serviceFor(workerB.sessionId).inputs.list().some((r) => r.ref === 'b-follow-1'), 'worker-b input accepted')
    f.consumePending(workerB.sessionId)

    // coordinator 因后台协作推进（非显式用户输入）在 root 上执行工具中间轮或中断轮，也不得抹除 workerA 未读的 failed 通知
    const coordMidEnd = f.emitEvent(coord, f.rootSession, 'turn.end', { reason: 'settled', continues: true }, 2)
    await until(() => f.manager.runs().find((r) => r.session === f.rootSession)?.lastTurnAt === coordMidEnd.at, 'coord continues turn')
    f.emitEvent(coord, f.rootSession, 'turn.start', {}, 3)
    const coordAbortEnd = f.emitEvent(coord, f.rootSession, 'turn.end', { reason: 'aborted' }, 3)
    f.emitEvent(coord, f.rootSession, 'agent.state', { state: 'waiting' }, 3)
    await until(() => f.manager.runs().find((r) => r.session === f.rootSession)?.lastTurnAt === coordAbortEnd.at, 'coord aborted turn')

    expect(f.store.attention.list({ sessions: [f.rootSession] })[0]?.id).toBe(failedNoticeId)
    expect((await f.inspectRoot())?.currentNotice?.id).toBe(failedNoticeId)

    // 当事方 workerA 自己开始新一轮时，正常清理 workerA 自己的 failed 通知
    f.emitEvent(handleA, workerA.sessionId, 'turn.start', {}, 3)
    await until(() => f.store.attention.list({ sessions: [f.rootSession] }).length === 0, 'worker-a own turn.start cleared its failed notice')

    // (C) 再次产生 workerA failed 通知后，用户显式在 root 提交新输入时可以清掉通知
    f.emitEvent(handleA, workerA.sessionId, 'model.error', { tier: 'terminal', message: 'worker-a 再次失败' }, 3)
    f.emitEvent(handleA, workerA.sessionId, 'turn.end', { reason: 'error' }, 3)
    f.emitEvent(handleA, workerA.sessionId, 'agent.state', { state: 'waiting' }, 3)
    await until(() => f.store.attention.list({ sessions: [f.rootSession] })[0]?.kind === 'failed', 'worker-a second failed notice stored')

    client.send({ type: 'input.submit', text: '用户显式接管继续', ref: 'explicit-user-1' })
    await until(() => f.store.attention.list({ sessions: [f.rootSession] }).length === 0, 'explicit user input on root cleared notice')
    f.consumePending(f.rootSession)
  })
})
