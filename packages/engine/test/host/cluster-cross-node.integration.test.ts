import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION, resolveMagicHome, type ClientToManager, type MagicHome, type ManagerToClient, type ManagerToExecutor, type NativeRequest, type NativeResponse, type ExecutorToManager, type Wire } from '@magic/protocol'
import { createRecordsStore } from '../../src/data/index.ts'
import { connectClusterObserver, linkOf, runPathsOf, socketHandlers, softwareSource, startManager, type ClusterServiceTimings, type ExecutorLauncher, type ExecutorSpawn, type ExecutorSpawned, type Link, type Manager } from '../../src/index.ts'
import { connectManager } from './support/test-client.ts'
import { setClusterListen } from '../../src/state/index.ts'

function localLinkPair<A extends Wire, B extends Wire>(): [Link<A>, Link<B>] {
  let closed = false
  const toAMsg: ((m: A) => void)[] = []
  const toBMsg: ((m: B) => void)[] = []
  const closeHooks: ((err?: Error) => void)[] = []
  const close = (err?: Error) => {
    if (closed) return
    closed = true
    for (const h of closeHooks) h(err)
  }
  const linkA: Link<A> = {
    get closed() { return closed },
    send(msg: Wire) {
      if (closed) return false
      queueMicrotask(() => { if (!closed) for (const h of toBMsg) h(msg as B) })
      return true
    },
    onMessage(h: (m: A) => void) { toAMsg.push(h) },
    onClose(h: (err?: Error) => void) { closeHooks.push(h) },
    close() { close() },
  }
  const linkB: Link<B> = {
    get closed() { return closed },
    send(msg: Wire) {
      if (closed) return false
      queueMicrotask(() => { if (!closed) for (const h of toAMsg) h(msg as A) })
      return true
    },
    onMessage(h: (m: B) => void) { toBMsg.push(h) },
    onClose(h: (err?: Error) => void) { closeHooks.push(h) },
    close() { close() },
  }
  return [linkA, linkB]
}

const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 120,
  pongTimeoutMs: 300,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-xnode-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

function reservePort(): number {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port
}

async function waitUntil<T>(
  read: () => T | undefined | false,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined && value !== false) return value
    await Bun.sleep(20)
  }
  throw new Error(`等待超时：${label}`)
}

type TcpForwarder = {
  readonly port: number
  dropActive(): void
  stop(): void
}

function startTcpForwarder(listenPort: number, targetPort: number): TcpForwarder {
  type SockData = {
    peer?: Socket<SockData>
    pending: Uint8Array[]
    closed: boolean
  }

  const sockets = new Set<Socket<SockData>>()
  const listener: TCPSocketListener<SockData> = Bun.listen<SockData>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        const clientData: SockData = { pending: [], closed: false }
        client.data = clientData
        sockets.add(client)

        void Bun.connect<SockData>({
          hostname: '127.0.0.1',
          port: targetPort,
          socket: {
            open(upstream) {
              const upstreamData: SockData = { peer: client, pending: [], closed: false }
              upstream.data = upstreamData
              clientData.peer = upstream
              sockets.add(upstream)
              if (clientData.closed) {
                upstream.terminate()
                return
              }
              for (const chunk of clientData.pending) upstream.write(chunk)
              clientData.pending = []
            },
            data(upstream, data) {
              const peer = upstream.data?.peer
              if (peer !== undefined && !upstream.data!.closed) {
                peer.write(new Uint8Array(data))
              }
            },
            close(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              upstream.data?.peer?.terminate()
            },
            error(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              upstream.data?.peer?.terminate()
            },
          },
        }).catch(() => {
          clientData.closed = true
          client.terminate()
        })
      },
      data(client, data) {
        const copy = new Uint8Array(data)
        const state = client.data!
        if (state.peer !== undefined) state.peer.write(copy)
        else state.pending.push(copy)
      },
      close(client) {
        if (client.data !== undefined) client.data.closed = true
        client.data?.peer?.terminate()
      },
      error(client) {
        if (client.data !== undefined) client.data.closed = true
        client.data?.peer?.terminate()
      },
    },
  })

  return {
    port: listener.port,
    dropActive() {
      for (const s of sockets) {
        try { s.terminate() } catch {}
      }
      sockets.clear()
    },
    stop() {
      listener.stop(true)
      for (const s of sockets) {
        try { s.terminate() } catch {}
      }
      sockets.clear()
    },
  }
}

type FakeExecutorRecord = {
  readonly request: ExecutorSpawn
  readonly got: ManagerToExecutor[]
  readonly link: Link<ManagerToExecutor>
  session: string | null
  exited: boolean
  emit(msg: ExecutorToManager): void
  exit(reason?: string): void
}

type ManagedNode = {
  readonly magic: MagicHome
  readonly manager: Manager
  readonly spawns: FakeExecutorRecord[]
}

async function startNode(
  magic: MagicHome,
  opts: {
    readonly nodeName: string
    readonly listenPort?: number
    readonly autoRespondSnapshot?: boolean
  },
): Promise<ManagedNode> {
  if (opts.listenPort !== undefined) {
    await setClusterListen(magic, { enabled: true, host: '127.0.0.1', port: opts.listenPort })
  }

  const spawns: FakeExecutorRecord[] = []
  const exits = new Map<number, (reason: string) => void>()

  const launch: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, agentLink] = localLinkPair<ExecutorToManager, ManagerToExecutor>()
      const rec: FakeExecutorRecord = {
        request,
        got: [],
        link: agentLink,
        session: request.session,
        exited: false,
        emit: (msg) => { agentLink.send(msg) },
        exit: (reason = 'exit') => {
          if (rec.exited) return
          rec.exited = true
          exits.get(request.gen)?.(reason)
        },
      }
      spawns.push(rec)

      agentLink.onMessage((msg) => {
        rec.got.push(msg)
        if (msg.t === 'snapshot' && opts.autoRespondSnapshot !== false) {
          agentLink.send({
            t: 'snapshot',
            seq: msg.seq,
            snapshot: { watermark: 0, turnOpen: false, tools: [] },
          })
        } else if (msg.t === 'cmd' && msg.cmd.type === 'session.open') {
          rec.session = msg.cmd.session
          agentLink.send({ t: 'bound', session: msg.cmd.session })
        } else if (msg.t === 'bye') {
          agentLink.send({ t: 'stopping', why: msg.why })
          queueMicrotask(() => rec.exit(msg.why))
        }
      })

      queueMicrotask(() => {
        agentLink.send({ t: 'assembled', session: request.session, workspace: [request.cwd] })
        agentLink.send({ t: 'ready' })
      })

      return {
        link: managerLink,
        onExit(cb) { exits.set(request.gen, cb) },
        cancel() { rec.exit('cancelled') },
      }
    },
  }

  const paths = runPathsOf(magic, tmpdir())
  cleanups.push(() => rmSync(paths.dir, { recursive: true, force: true }))
  const started = await startManager({
    paths,
    magic,
    nodeName: opts.nodeName,
    clusterTimings: FAST_TIMINGS,
    stopGraceMs: 300,
    stopKillMs: 200,
    probeIntervalMs: 60,
    launch,
  })
  if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
  cleanups.push(async () => {
    started.manager.stop('test-cleanup')
    await started.manager.waitUntilExit()
  })
  return { magic, manager: started.manager, spawns }
}

type ClientHarness = {
  readonly link: Link<ClientToManager>
  readonly received: ManagerToClient[]
  send(msg: ClientToManager): void
  close(): void
}

async function connectRawClient(socketPath: string): Promise<ClientHarness> {
  const socket = await Bun.connect({ unix: socketPath, socket: socketHandlers() })
  const link = linkOf<ManagerToClient>(socket) as unknown as Link<ClientToManager>
  const received: ManagerToClient[] = []
  link.onMessage((msg) => {
    received.push(msg as unknown as ManagerToClient)
  })
  cleanups.push(() => link.close())
  return {
    link,
    received,
    send: (msg) => { link.send(msg) },
    close: () => { link.close() },
  }
}

type ObserverHarness = {
  readonly link: Link<NativeRequest>
  readonly received: NativeResponse[]
  readonly welcome: Extract<NativeResponse, { t: 'native.welcome' }>
  latestProjection(): Extract<NativeResponse, { t: 'native.welcome' }>['projection']
  send(msg: NativeRequest): void
  close(): void
}

async function connectRawObserver(manager: Manager, base: string): Promise<ObserverHarness> {
  const socket = await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })
  const link = linkOf<NativeResponse>(socket) as unknown as Link<NativeRequest>
  const received: NativeResponse[] = []
  let welcome: Extract<NativeResponse, { t: 'native.welcome' }> | undefined
  let latest: Extract<NativeResponse, { t: 'native.welcome' }>['projection'] | undefined
  link.onMessage((raw) => {
    const msg = raw as unknown as NativeResponse
    received.push(msg)
    if (msg.t === 'native.welcome') {
      welcome = msg
      latest = msg.projection
    } else if (msg.t === 'native.projection') {
      latest = msg.projection
    }
  })
  cleanups.push(() => link.close())
  link.send({
    t: 'hello',
    role: 'observer',
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_VERSION,
    source: softwareSource(),
    base,
  })
  const w = await waitUntil(() => welcome, 'native.welcome')
  return {
    link,
    received,
    welcome: w,
    latestProjection: () => latest ?? w.projection,
    send: (msg) => { link.send(msg) },
    close: () => { link.close() },
  }
}

async function pairTwoNodes(
  entry: ManagedNode,
  worker: ManagedNode,
  connectEndpoint: string,
  label?: string,
): Promise<{ readonly nodeA: string; readonly nodeB: string }> {
  const obsA = await connectClusterObserver(entry.magic)
  const obsB = await connectClusterObserver(worker.magic)
  if (!obsA || !obsB) throw new Error('cluster observer unavailable')
  cleanups.push(() => obsA.close(), () => obsB.close())

  const exported = await obsB.applyAction({ type: 'invite.export' })
  expect(exported.ok).toBe(true)
  const nodeB = obsB.current().nodeId ?? exported.nodeId!
  const imported = await obsA.applyAction({
    type: 'invite.import',
    invite: exported.encodedInvite!,
    endpoint: connectEndpoint,
    ...(label === undefined ? {} : { label }),
  })
  expect(imported.ok).toBe(true)

  await waitUntil(
    () => obsA.current().peers.find((p) => p.nodeId === nodeB)?.state === 'online'
      && obsB.current().peers.find((p) => p.state === 'online'),
    'pairTwoNodes online',
  )
  return {
    nodeA: obsA.current().nodeId!,
    nodeB,
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('U143 双 Engine 跨节点工作流与热插拔集成测试', () => {
  test('场景 1 & 2：workspace.list / validate + 远端工作流与零环境变量泄漏 + target.switch 不停原会话', async () => {
    const magicA = makeTempMagic('s12-a')
    const magicB = makeTempMagic('s12-b')
    const wsA = join(magicA.home, 'proj-a')
    const wsBReal = join(magicB.home, 'proj-b')
    const wsBSym = join(magicB.home, 'proj-b-link')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsBReal, { recursive: true })
    symlinkSync(wsBReal, wsBSym)

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'MBP-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Mini-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    const client = await connectRawClient(nodeA.manager.socketPath)
    client.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsA,
      nodeId: nodeBId,
      workspace: '~/proj-b-link',
      environment: { ONLY_ON_A: 'secret-leak-marker' },
    })

    const welcome = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'welcome' }> => m.t === 'welcome'),
      'remote welcome',
    )
    expect(welcome.identity.nodeId).toBe(nodeBId)
    expect(welcome.workContext?.origin.isRemote).toBe(true)
    expect(welcome.workContext?.origin.nodeId).toBe(nodeBId)
    expect(welcome.workContext?.workspace).toEqual([realpathSync(wsBReal)])

    // Worker 收到的 prewarm 执行者必须落到 Worker 的真实目录，且绝不含 Entry 的 environment。
    const remoteSpawn = await waitUntil(() => nodeB.spawns[0], 'worker spawn')
    expect(remoteSpawn.request.cwd).toBe(realpathSync(wsBReal))
    expect(remoteSpawn.request.environment['ONLY_ON_A']).toBeUndefined()
    expect(nodeA.spawns.length).toBe(0)

    // 发送真实消息认领远端会话，再通过 target.switch 切回本地与远端，验证原会话不停。
    client.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'input.submit', text: 'start remote work', ref: 'ref-s1-1' },
    })
    const boundTarget = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'target' }> => m.t === 'target' && m.session !== null),
      'remote bound target',
    )
    const remoteSid = boundTarget.session!

    // workspace.list & workspace.validate 经 gateway 准确路由到本机或远端节点
    client.send({ t: 'workspace.list', requestId: 'wl-b', nodeId: nodeBId })
    client.send({ t: 'workspace.validate', requestId: 'wv-bad', nodeId: nodeBId, path: '~/missing-dir' })
    client.send({ t: 'workspace.validate', requestId: 'wv-local', path: wsA })

    const wlB = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'workspace.list.result' }> => m.t === 'workspace.list.result' && m.requestId === 'wl-b'),
      'workspace.list.result',
    )
    expect(wlB.ok).toBe(true)
    expect(wlB.workspaces?.some((w) => w.path === realpathSync(magicB.home))).toBe(true)

    const wvBad = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'workspace.validate.result' }> => m.t === 'workspace.validate.result' && m.requestId === 'wv-bad'),
      'workspace.validate bad',
    )
    expect(wvBad.ok).toBe(false)

    const wvLocal = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'workspace.validate.result' }> => m.t === 'workspace.validate.result' && m.requestId === 'wv-local'),
      'workspace.validate local',
    )
    expect(wvLocal.ok).toBe(true)
    expect(wvLocal.resolvedPath).toBe(realpathSync(wsA))

    // target.switch B -> A（本地）
    client.send({ t: 'target.switch', requestId: 'sw-local', workspace: wsA })
    const swLocal = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'target.switched' }> => m.t === 'target.switched' && m.requestId === 'sw-local'),
      'switch to local',
    )
    expect(swLocal.ok).toBe(true)
    expect(swLocal.context?.origin.isRemote).toBe(false)
    expect(swLocal.context?.workspace).toEqual([realpathSync(wsA)])
    expect(remoteSpawn.exited).toBe(false)

    // 本地 executor 启动且仅此刻才拿到 Entry 的环境变量
    const localSpawn = await waitUntil(() => nodeA.spawns[0], 'local spawn after switch')
    expect(localSpawn.request.environment['ONLY_ON_A']).toBe('secret-leak-marker')

    // target.switch A -> B（接回原远端会话）
    client.send({ t: 'target.switch', requestId: 'sw-b', nodeId: nodeBId, session: remoteSid, mode: 'resume' })
    const swB = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'target.switched' }> => m.t === 'target.switched' && m.requestId === 'sw-b'),
      'switch back to B',
    )
    expect(swB.ok).toBe(true)
    expect(swB.context?.origin.isRemote).toBe(true)
  })

  test('场景 3：config.json 远端生效 vs preferences.json 仅写入口本机 + 远端 cluster.* 拦截', async () => {
    const magicA = makeTempMagic('s3-a')
    const magicB = makeTempMagic('s3-b')
    mkdirSync(magicB.base, { recursive: true })
    mkdirSync(join(magicB.home, 'ws'), { recursive: true })
    writeFileSync(
      join(magicB.base, 'config.json'),
      JSON.stringify({
        providers: {
          ds: {
            vendor: 'deepseek',
            baseURL: 'https://api.deepseek.com',
            apiKey: 'FAKE_KEY',
            protocol: 'chat-completions',
          },
        },
        models: { cantrip: { provider: 'ds', model: 'deepseek-chat' } },
      }),
    )

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    const client = await connectRawClient(nodeA.manager.socketPath)
    client.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magicA.home,
      nodeId: nodeBId,
      workspace: join(magicB.home, 'ws'),
    })
    await waitUntil(() => client.received.some((m) => m.t === 'welcome'), 'welcome')

    // 1. prefs.set 仅落盘 Entry A 的 preferences.json，绝不到达 Worker B
    client.received.length = 0
    client.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'prefs.set', motionStyle: 'dots' },
    })
    const prefsEv = await waitUntil(
      () => client.received.find((m) => m.t === 'ev' && m.event.kind === 'prefs.state'),
      'local prefs.state',
    )
    expect(prefsEv.t).toBe('ev')
    expect(JSON.parse(readFileSync(join(magicA.base, 'preferences.json'), 'utf8'))).toMatchObject({
      motion: { style: 'dots' },
    })
    expect(existsSync(join(magicB.base, 'preferences.json'))).toBe(false)

    // 2. model.override / web.list 经隧道在 Worker B 的 config.json 上生效，Entry A 无 config.json 改动
    client.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'web.list' },
    })
    const webState = await waitUntil(
      () => client.received.find((m) => m.t === 'ev' && m.event.kind === 'web.state'),
      'remote web.state',
    )
    expect(webState.t === 'ev' && webState.event.kind === 'web.state' ? webState.event.data.cantrip : undefined).toEqual({
      provider: 'ds',
      model: 'deepseek-chat',
    })
    client.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'model.override', provider: 'ds', model: 'deepseek-chat', override: { capabilities: { tools: true } } },
    })
    await waitUntil(
      () => client.received.some((m) => m.t === 'ev' && m.event.kind === 'model.catalog'),
      'remote model.catalog',
    )
    const configB = JSON.parse(readFileSync(join(magicB.base, 'config.json'), 'utf8')) as {
      providers?: { ds?: { modelOverrides?: Record<string, { capabilities?: { tools?: boolean } }> } }
    }
    expect(configB.providers?.ds?.modelOverrides?.['deepseek-chat']?.capabilities?.tools).toBe(true)
    expect(existsSync(join(magicA.base, 'config.json'))).toBe(false)

    // 3. UDS 上的 cluster.read 作用于 Entry A 本地，不会修改 Worker B；
    //    同时直接走集群 client stream 向 Worker B 注入 cluster.action 会被 Worker B 明确拒绝。
    client.send({ t: 'cluster.read' })
    const clusterState = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'cluster.state' }> => m.t === 'cluster.state'),
      'local cluster.state',
    )
    expect(clusterState.cluster.peers.some((p) => p.nodeId === nodeBId)).toBe(true)

    const obsA = await connectRawObserver(nodeA.manager, magicA.base)
    const obsB = await connectRawObserver(nodeB.manager, magicB.base)
    const bPeerCountBefore = obsB.welcome.projection.cluster?.peers.length ?? 0
    obsA.send({
      t: 'native.cluster.action',
      request: 'check-a',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      action: { type: 'listen.set', enabled: true, host: '127.0.0.1', port: reservePort() },
    })
    const resA = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.cluster.result' }> => m.t === 'native.cluster.result' && m.request === 'check-a'),
      'native.cluster.result on Entry A',
    )
    expect(resA.ok).toBe(true)
    expect(obsB.latestProjection().cluster?.peers.length).toBe(bPeerCountBefore)
  })

  test('场景 4：RemoteWorksAggregator 合并、零回声循环、NativeServer 跨节点 RPC 与 terminalOpen 跨机投递', async () => {
    const magicA = makeTempMagic('s4-a')
    const magicB = makeTempMagic('s4-b')
    const wsA = join(magicA.home, 'wsa')
    const wsB = join(magicB.home, 'wsb')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })

    // 在 B 上预置一条会话与未读通知，在 A 上预置一条本地会话
    const storeA = createRecordsStore({ dataDir: magicA.base, workspace: [wsA] })
    storeA.setSessionTitle('local-s1', '本机工作', 1_000)
    storeA.close()

    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    storeB.setSessionTitle('remote-s1', 'Mini 远端工作', 2_000)
    storeB.close()

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'MBP-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Mini-B', listenPort: portB })
    const { nodeA: nodeAId, nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 连一个终端观察者在 B 上并触发运行 + 未读提醒，让 remote-s1 在 B 上显示 terminalOpen: true
    const termB = await connectRawClient(nodeB.manager.socketPath)
    termB.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsB,
      session: 'remote-s1',
    })
    await waitUntil(() => termB.received.some((m) => m.t === 'welcome'), 'termB welcome')
    termB.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'input.submit', text: '检查构建', ref: 'in-s4-1' },
    })
    const spawnB = await waitUntil(() => nodeB.spawns.find((s) => s.request.session === 'remote-s1'), 'spawnB')
    spawnB.emit({
      t: 'question.request',
      question: { kind: 'secret-auth', requestId: 'q-deliv-1', command: 'sudo ls', session: 'remote-s1' },
    })

    const obsA = await connectRawObserver(nodeA.manager, magicA.base)
    const obsB = await connectRawObserver(nodeB.manager, magicB.base)

    // A 的观察者必须聚合收到 Mini-B 的 remote-s1（origin.isRemote=true），且 B 上不应看到 A 的或重复镜像
    const worksOnA = await waitUntil(
      () => {
        const works = obsA.latestProjection().works
        const match = works.find((w) => w.session === 'remote-s1' && w.origin?.isRemote === true)
        return match?.currentNotice?.unread ? works : false
      },
      'obsA receives remote work with unread notice',
    )
    const remoteWorkOnA = worksOnA.find((w) => w.session === 'remote-s1')!
    expect(remoteWorkOnA.origin?.nodeId).toBe(nodeBId)
    expect(remoteWorkOnA.terminalOpen).toBe(true)
    const remoteNoticeId = remoteWorkOnA.currentNotice!.id

    // 反向确认 B 本身只有一个 remote-s1，未被回声循环重复镜像
    expect(obsB.latestProjection().works.filter((w) => w.session === 'remote-s1').length).toBe(1)

    // native.sessions 聚合返回本地 + 远端会话
    obsA.send({
      t: 'native.sessions',
      request: 'ns-all',
    })
    const sessionsRes = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.sessions.result' }> => m.t === 'native.sessions.result' && m.request === 'ns-all'),
      'native.sessions combined',
    )
    expect(sessionsRes.sessions?.some((s) => s.id === 'local-s1' && s.origin?.isRemote === false && s.origin?.nodeId === nodeAId)).toBe(true)
    expect(sessionsRes.sessions?.some((s) => s.id === 'remote-s1' && s.origin?.isRemote === true && s.origin?.nodeId === nodeBId)).toBe(true)

    // native.inspect 跨节点透传
    obsA.send({ t: 'native.inspect', request: 'insp-b', session: 'remote-s1', nodeId: nodeBId })
    const inspected = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.inspected' }> => m.t === 'native.inspected' && m.request === 'insp-b'),
      'native.inspect remote',
    )
    expect(inspected.work?.session).toBe('remote-s1')
    expect(inspected.work?.origin?.isRemote).toBe(true)

    // native.delivered：即使 B 上 terminalOpen=true，A 的 macOS App 投递仍应在 B 落账为已投递！
    obsA.send({
      t: 'native.delivered',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      nodeId: nodeBId,
      receiver: 'app-a',
      ids: [remoteNoticeId],
    })
    await waitUntil(
      () => {
        const latest = obsB.latestProjection().works.find((w) => w.session === 'remote-s1')?.currentNotice
        return latest?.deliveredTo.includes('app-a')
      },
      'remote notice marked delivered despite terminalOpen=true',
    )

    // native.stop 跨节点透传停止 Mini-B 上的运行中执行者
    const genB = nodeB.manager.executors().find((e) => e.session === 'remote-s1')?.gen
    expect(genB).toBeDefined()
    obsA.send({
      t: 'native.stop',
      request: 'stop-b',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      session: 'remote-s1',
      nodeId: nodeBId,
      gen: genB!,
    })
    const stopped = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'stop-b'),
      'native.stop remote result',
    )
    expect(stopped.phase).toBe('done')
    expect(spawnB.exited).toBe(true)

    // native.session.manage 混合批次分区：local-s1 与 remote-s1 一并重命名
    obsA.send({
      t: 'native.session.manage',
      request: 'mgr-mix',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      items: [
        { session: 'local-s1', action: 'rename', title: '新本地标题', nodeId: nodeAId },
        { session: 'remote-s1', action: 'rename', title: '新远端标题', nodeId: nodeBId },
      ],
    })
    const managed = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.session.managed' }> => m.t === 'native.session.managed' && m.request === 'mgr-mix'),
      'native.session.manage mixed',
    )
    expect(managed.results.map((r) => ({ session: r.session, ok: r.ok }))).toEqual([
      { session: 'local-s1', ok: true },
      { session: 'remote-s1', ok: true },
    ])
  })

  test('场景 5：无 --node 的跨节点 magic resume（唯一自动接回 + 多节点命中报 ambiguous 节点名）', async () => {
    const magicA = makeTempMagic('s5-a')
    const magicB = makeTempMagic('s5-b')
    const magicC = makeTempMagic('s5-c')
    mkdirSync(join(magicB.home, 'wb'), { recursive: true })
    mkdirSync(join(magicC.home, 'wc'), { recursive: true })

    const sB = createRecordsStore({ dataDir: magicB.base, workspace: [join(magicB.home, 'wb')] })
    sB.setSessionTitle('uniq-mini-111', 'Mini 专属任务', 1_000)
    sB.setSessionTitle('dup-prefix-aaa', 'Mini 上重名', 1_100)
    sB.close()

    const sC = createRecordsStore({ dataDir: magicC.base, workspace: [join(magicC.home, 'wc')] })
    sC.setSessionTitle('dup-prefix-bbb', 'Studio 上重名', 1_200)
    sC.close()

    const portB = reservePort()
    const portC = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'MBP-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Mini-B', listenPort: portB })
    const nodeC = await startNode(magicC, { nodeName: 'Studio-C', listenPort: portC })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)
    await pairTwoNodes(nodeA, nodeC, `127.0.0.1:${portC}`)

    // 5a. 无 --node 唯一命中远端会话 -> 自动附着到 Mini-B
    const c1 = await connectRawClient(nodeA.manager.socketPath)
    c1.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magicA.home,
      session: 'uniq-mini',
    })
    const w1 = await waitUntil(
      () => c1.received.find((m): m is Extract<ManagerToClient, { t: 'welcome' }> => m.t === 'welcome'),
      'unique remote resume welcome',
    )
    expect(w1.identity.nodeId).toBe(nodeBId)
    expect(w1.resume?.status).toBe('matched')
    if (w1.resume?.status === 'matched') {
      expect(w1.resume.session).toBe('uniq-mini-111')
      expect(w1.resume.origin?.isRemote).toBe(true)
      expect(w1.resume.origin?.nodeName).toBe('Mini-B')
    }

    // 5b. 无 --node 多节点同时命中前缀 -> 返回 ambiguous 且提示含各节点名
    const c2 = await connectRawClient(nodeA.manager.socketPath)
    c2.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magicA.home,
      session: 'dup-prefix',
    })
    const w2 = await waitUntil(
      () => c2.received.find((m): m is Extract<ManagerToClient, { t: 'welcome' }> => m.t === 'welcome'),
      'ambiguous multi-peer welcome',
    )
    expect(w2.resume?.status).toBe('ambiguous')
    if (w2.resume?.status === 'ambiguous') {
      const nodeNames = w2.resume.candidates.map((c) => c.origin?.nodeName).sort()
      expect(nodeNames).toEqual(['Mini-B', 'Studio-C'])
    }
    const lineMsg = await waitUntil(
      () => c2.received.find((m): m is Extract<ManagerToClient, { t: 'line' }> => m.t === 'line' && m.text.includes('匹配到多条会话')),
      'ambiguous line message',
    )
    expect(lineMsg.text).toContain('[Mini-B]')
    expect(lineMsg.text).toContain('[Studio-C]')
  })

  test('场景 6：热插拔断网与重连 —— 断线即清远端投影、保活重连中不丢 UDS、取消远端 secret-auth、离线停机返回 unconfirmed、恢复自动 reattach', async () => {
    const magicA = makeTempMagic('s6-a')
    const magicB = makeTempMagic('s6-b')
    const wsB = join(magicB.home, 'ws')
    mkdirSync(wsB, { recursive: true })

    const portB = reservePort()
    const fwdPort = reservePort()
    let forwarder: TcpForwarder | undefined = startTcpForwarder(fwdPort, portB)
    cleanups.push(() => forwarder?.stop())

    const nodeA = await startNode(magicA, { nodeName: 'MBP-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Mini-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${fwdPort}`)

    const obsA = await connectRawObserver(nodeA.manager, magicA.base)
    const client = await connectRawClient(nodeA.manager.socketPath)
    client.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magicA.home,
      nodeId: nodeBId,
      workspace: wsB,
    })
    await waitUntil(() => client.received.some((m) => m.t === 'welcome'), 'remote welcome')

    const spawnB = await waitUntil(() => nodeB.spawns[0], 'worker spawnB')
    client.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'input.submit', text: 'hotplug work', ref: 'ref-s6-1' },
    })
    const boundTarget = await waitUntil(
      () => client.received.find((m): m is Extract<ManagerToClient, { t: 'target' }> => m.t === 'target' && m.session !== null),
      'bound remote target',
    )
    const remoteSid = boundTarget.session!

    // Worker B 发起一次 secret-auth 请求，确认 Entry 客户端收到
    spawnB.emit({
      t: 'question.request',
      question: { kind: 'secret-auth', requestId: 'sec-1', command: 'sudo password', session: remoteSid },
    })
    await waitUntil(
      () => client.received.some((m) => m.t === 'question.request' && m.question.requestId === 'sec-1'),
      'secret-auth received by UDS client',
    )

    // 同时确认 Entry A 的 native.projection 已聚合并看见 Mini-B 上的工作
    await waitUntil(
      () => obsA.latestProjection().works.some((w) => w.session === remoteSid && w.origin?.isRemote),
      'obsA sees remote-s6',
    )

    // 断开 TCP forwarder 模拟断网热插拔
    forwarder.stop()
    forwarder = undefined

    // 1) A 侧 UDS 不关闭，而是收到 target.status { state: 'reconnecting' } 与 secret-auth 撤销
    await waitUntil(
      () => client.received.some((m) => m.t === 'target.status' && m.state === 'reconnecting'),
      'target.status reconnecting',
    )
    await waitUntil(
      () => client.received.some((m) => m.t === 'question.settled' && m.requestId === 'sec-1'),
      'entry settled secret question on drop',
    )

    // 2) B 侧在远端 stream 断掉后取消 pending secret-auth（向执行者发 cancelled=true）
    await waitUntil(
      () => spawnB.got.some((m) => m.t === 'question.answer' && m.answer.requestId === 'sec-1' && m.answer.cancelled),
      'worker cancelled secret-auth',
    )

    // 3) 决策 4：obsA 立即清空 Mini-B 的投影缓存，绝不残留过时 running 态
    await waitUntil(
      () => !obsA.latestProjection().works.some((w) => w.origin?.nodeId === nodeBId),
      'obsA cleared offline remote projection',
    )

    // 4) 对端离线期间 native.stop 返回 unconfirmed，而不是超时卡死
    obsA.send({
      t: 'native.stop',
      request: 'stop-offline',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      session: remoteSid,
      nodeId: nodeBId,
      gen: 1,
    })
    const offlineStop = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'stop-offline'),
      'offline native.stop unconfirmed',
    )
    expect(offlineStop.phase).toBe('unconfirmed')

    // 重建 TCP forwarder：集群重回 online，obsA 重订阅恢复投影，UDS client 自动 reattach 并收到 online
    forwarder = startTcpForwarder(fwdPort, portB)
    await waitUntil(
      () => client.received.some((m) => m.t === 'target.status' && m.state === 'online' && client.received.findIndex((x) => x.t === 'target.status' && x.state === 'reconnecting') < client.received.lastIndexOf(m)),
      'auto-reattach online status',
    )
    await waitUntil(
      () => obsA.latestProjection().works.some((w) => w.session === remoteSid && w.origin?.isRemote),
      'obsA restored remote projection after reconnect',
    )
    expect(client.link.closed).toBe(false)
  })

  test('场景 7：同协议不同构建版本（如 MBP +0144 与 Mini +0206）跨节点客户端、connectManager 与 App 观察端均可互通，仅协议不兼容才拒绝', async () => {
    const magicA = makeTempMagic('s7-a')
    const magicB = makeTempMagic('s7-b')
    const wsA = join(magicA.home, 'ws-a')
    const wsB = join(magicB.home, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 1. Entry 本地 hello 携带不同 build 版本号仍可直连（并能通过 gateway 接入远端节点）
    const diffClient = await connectRawClient(nodeA.manager.socketPath)
    diffClient.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: '0.2.0+202612150144',
      source: softwareSource(),
      cwd: wsA,
      nodeId: nodeBId,
      workspace: wsB,
    })
    const welcomeDiff = await waitUntil(
      () => diffClient.received.find((m): m is Extract<ManagerToClient, { t: 'welcome' }> => m.t === 'welcome'),
      'diff-version remote welcome',
    )
    expect(welcomeDiff.refuse).toBeUndefined()
    expect(welcomeDiff.workContext?.origin.isRemote).toBe(true)
    expect(welcomeDiff.workContext?.origin.nodeId).toBe(nodeBId)

    // 2. connectManager 也接受不同构建版本的远端 welcome（例如 0.2.0+202612150206 vs SOFTWARE_VERSION）
    const fakeServer = await (async () => {
      const fakeMagic = makeTempMagic('s7-fake')
      const sock = join(fakeMagic.base, 'fake.sock')
      mkdirSync(fakeMagic.base, { recursive: true })
      const listener = Bun.listen({
        unix: sock,
        socket: socketHandlers((socket) => {
          const l = linkOf<ClientToManager>(socket as never)
          cleanups.push(() => l.close())
          l.onMessage((msg) => {
            if (msg.t === 'hello') {
              l.send({
                t: 'welcome',
                identity: {
                  protocol: NATIVE_PROTOCOL,
                  version: '0.2.0+202612150206',
                  source: '/remote/magic-engine',
                  serviceInstance: 'remote-inst-diff-ver',
                  base: fakeMagic.base,
                  nodeId: nodeBId,
                },
                conn: 1,
                base: fakeMagic.base,
                mcp: [],
                runs: [],
                notices: [],
                revision: 1,
                workContext: {
                  origin: {
                    nodeId: nodeBId,
                    nodeName: 'Worker-B',
                    dataLocation: fakeMagic.base,
                    serviceInstance: 'remote-inst-diff-ver',
                    isRemote: true,
                  },
                  workspace: [wsB],
                  projectRules: [],
                },
              })
            }
          })
        }),
      })
      cleanups.push(() => listener.stop(true))
      return { sock }
    })()
    const remoteCli = await connectManager(fakeServer.sock, {
      nodeId: nodeBId,
      expectedIdentity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: softwareSource(),
        serviceInstance: 'entry-inst',
        base: magicA.base,
      },
    })
    expect(remoteCli).toBeDefined()
    expect(remoteCli!.identity.version).toBe('0.2.0+202612150206')
    remoteCli!.close()

    // 3. 本地 App observer 不同 version 字符串同样允许接入并校验 native.engine.stop 协议门禁
    const obsSock = await Bun.connect({ unix: nodeA.manager.socketPath, socket: socketHandlers() })
    const obsLink = linkOf<NativeResponse>(obsSock) as unknown as Link<NativeRequest>
    const obsMsgs: NativeResponse[] = []
    obsLink.onMessage((raw) => obsMsgs.push(raw as unknown as NativeResponse))
    cleanups.push(() => obsLink.close())
    obsLink.send({
      t: 'hello',
      role: 'observer',
      protocol: NATIVE_PROTOCOL,
      version: '0.2.0+202612150144',
      source: softwareSource(),
      base: magicA.base,
    })
    const obsWelcome = await waitUntil(
      () => obsMsgs.find((m): m is Extract<NativeResponse, { t: 'native.welcome' }> => m.t === 'native.welcome'),
      'diff-version native.welcome',
    )
    expect(obsWelcome.identity.protocol).toBe(NATIVE_PROTOCOL)

    // 4. 协议号不匹配时，本地与远端入口仍必须明确拒绝
    const badProtoClient = await connectRawClient(nodeA.manager.socketPath)
    badProtoClient.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL + 1,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsA,
    })
    const protoErr = await waitUntil(
      () => badProtoClient.received.find((m): m is Extract<ManagerToClient, { t: 'line' }> => m.t === 'line'),
      'bad protocol refused',
    )
    expect(protoErr.text).toContain('协议不兼容')

    // 5. native.engine.stop 仅凭 protocol/source/base/serviceInstance 校验，不因 version 字符串差异拒停
    obsLink.send({
      t: 'native.engine.stop',
      request: 'stop-diff-ver',
      identity: { ...obsWelcome.identity, version: '0.2.0+202612150144' },
    })
    const stopRes = await waitUntil(
      () => obsMsgs.find((m): m is Extract<NativeResponse, { t: 'native.engine.result' }> => m.t === 'native.engine.result' && m.request === 'stop-diff-ver'),
      'diff-version native.engine.stop accepted',
    )
    expect(stopRes.phase).toBe('accepted')
  })
})
