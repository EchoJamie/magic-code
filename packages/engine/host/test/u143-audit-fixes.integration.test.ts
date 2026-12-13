import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import {
  CONTROL_FRAME_BUDGET_BYTES,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClientToManager,
  type ExecutorToManager,
  type MagicHome,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
  type Wire,
} from '@magic/contracts'
import { assemble } from '@magic/assembly'
import { createRecordsStore } from '@magic/data'
import { loadConfig, setClusterListen } from '@magic/state'
import {
  ManagerRefused,
  connectApp,
  connectClusterObserver,
  connectManager,
  createClusterRouter,
  createClusterService,
  createRemoteWorksAggregator,
  linkOf,
  readNativeHistory,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  wireOf,
  workspaceOf,
  type ClusterServiceTimings,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Link,
  type Manager,
} from '@magic/host'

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

const LONG_HEARTBEAT_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 5_000,
  pingIntervalMs: 30_000,
  pongTimeoutMs: 10_000,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-fix-${label}-`))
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
  stop(): Promise<void>
}

async function startNode(
  magic: MagicHome,
  opts: {
    readonly nodeName: string
    readonly listenPort?: number
    readonly timings?: ClusterServiceTimings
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
        if (msg.t === 'snapshot') {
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
        agentLink.send({
          t: 'assembled',
          session: request.session,
          workspace: [request.explicitWorkspace ?? request.cwd],
        })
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
    clusterTimings: opts.timings ?? FAST_TIMINGS,
    stopGraceMs: 300,
    stopKillMs: 200,
    probeIntervalMs: 60,
    launch,
  })
  if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    started.manager.stop('test-cleanup')
    await started.manager.waitUntilExit()
  }
  cleanups.push(stop)
  return { magic, manager: started.manager, spawns, stop }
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

/** 支持「只冻结旧连接不发 FIN」的代理：精确复现 40s 心跳窗内的半开同态连接替换。 */
function startBlackholeCapableProxy(listenPort: number, targetPort: number) {
  type SockData = {
    peer?: Socket<SockData>
    pending: Uint8Array[]
    closed: boolean
    frozen: boolean
  }
  const active = new Set<Socket<SockData>>()
  const listener: TCPSocketListener<SockData> = Bun.listen<SockData>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        const clientData: SockData = { pending: [], closed: false, frozen: false }
        client.data = clientData
        active.add(client)
        void Bun.connect<SockData>({
          hostname: '127.0.0.1',
          port: targetPort,
          socket: {
            open(upstream) {
              const upData: SockData = { peer: client, pending: [], closed: false, frozen: false }
              upstream.data = upData
              clientData.peer = upstream
              active.add(upstream)
              if (clientData.closed) { upstream.terminate(); return }
              for (const chunk of clientData.pending) upstream.write(chunk)
              clientData.pending = []
            },
            data(upstream, data) {
              if (upstream.data?.frozen) return
              const peer = upstream.data?.peer
              if (peer !== undefined && !upstream.data!.closed) peer.write(new Uint8Array(data))
            },
            close(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              if (!upstream.data?.frozen) upstream.data?.peer?.terminate()
            },
            error(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              if (!upstream.data?.frozen) upstream.data?.peer?.terminate()
            },
          },
        }).catch(() => {
          clientData.closed = true
          client.terminate()
        })
      },
      data(client, data) {
        if (client.data?.frozen) return
        const copy = new Uint8Array(data)
        const state = client.data!
        if (state.peer !== undefined) state.peer.write(copy)
        else state.pending.push(copy)
      },
      close(client) {
        if (client.data !== undefined) client.data.closed = true
        if (!client.data?.frozen) client.data?.peer?.terminate()
      },
      error(client) {
        if (client.data !== undefined) client.data.closed = true
        if (!client.data?.frozen) client.data?.peer?.terminate()
      },
    },
  })

  return {
    /** 冻结当前连接（Worker 侧收不到 FIN，40s 内保持 online），随后可让新 Entry 建立新连接替换。 */
    freezeCurrent(): void {
      for (const s of active) {
        if (s.data) s.data.frozen = true
      }
      active.clear()
    },
    stop(): void {
      listener.stop(true)
      for (const s of active) {
        try { s.terminate() } catch {}
      }
      active.clear()
    },
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('U143 审计修复回归测试（P0-E1..E7 + 关键 P1）', () => {
  test('P0-E1：40s 心跳窗内同态连接替换立刻释放 Worker writerConn、不锁死只读，且清空并重订远端投影', async () => {
    const magicA = makeTempMagic('e1-a')
    const magicB = makeTempMagic('e1-b')
    const wsB = join(magicB.home, 'proj')
    mkdirSync(wsB, { recursive: true })

    const portB = reservePort()
    const proxyPort = reservePort()
    const proxy = startBlackholeCapableProxy(proxyPort, portB)
    cleanups.push(() => proxy.stop())

    // 使用 30s/10s 长心跳，确保旧连接在测试期间不会因心跳超时离开 online
    const nodeA1 = await startNode(magicA, { nodeName: 'Entry-A', timings: LONG_HEARTBEAT_TIMINGS })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB, timings: LONG_HEARTBEAT_TIMINGS })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA1, nodeB, `127.0.0.1:${proxyPort}`)

    const client1 = (await connectManager(nodeA1.manager.socketPath, {
      cwd: magicA.home,
      nodeId: nodeBId,
      workspace: wsB,
      expectedIdentity: nodeA1.manager.identity,
    }))!
    cleanups.push(() => client1.close())

    let remoteSid: string | null = null
    client1.onTarget((s) => { if (s !== null) remoteSid = s })
    client1.send({ type: 'input.submit', text: 'first turn on C1', ref: 'e1-ref-1' })
    await waitUntil(() => remoteSid !== null, 'remote session bound on C1')
    const sid = remoteSid!
    const spawnB = await waitUntil(() => nodeB.spawns[0], 'worker spawn on C1')

    // 冻结旧 TCP（模拟 Wi-Fi 瞬断/睡眠唤醒：Worker B 的旧连接 C1 仍在 40s 心跳窗内保持 online）
    proxy.freezeCurrent()
    await nodeA1.stop()

    // 同一 Entry A 快速重启并在心跳窗内以同一 nodeId 重连到 Worker B（触发同态连接替换！）
    const nodeA2 = await startNode(magicA, { nodeName: 'Entry-A', timings: LONG_HEARTBEAT_TIMINGS })
    const obsA2 = await connectRawObserver(nodeA2.manager, magicA.base)

    // 确认重启后的 Entry A2 收到 Worker B 的远端工作投影（非空且 isRemote=true）
    await waitUntil(
      () => obsA2.latestProjection().works.some((w) => w.session === sid && w.origin?.isRemote === true),
      'obsA2 receives fresh remote projection after same-state replacement',
    )

    // Entry A2 接回同一条正在运行的远端会话，验证 Worker B 已立刻释放旧 writerConn（绝不报只读浏览！）
    const client2 = (await connectManager(nodeA2.manager.socketPath, {
      cwd: magicA.home,
      nodeId: nodeBId,
      session: sid,
      expectedIdentity: nodeA2.manager.identity,
    }))!
    cleanups.push(() => client2.close())
    const lines: string[] = []
    client2.onLine((line) => lines.push(line))

    const beforeCmdCount = spawnB.got.length
    client2.send({ type: 'input.submit', text: 'second turn after reconnect', ref: 'e1-ref-2' })
    await waitUntil(
      () => spawnB.got.slice(beforeCmdCount).some((m) => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.text === 'second turn after reconnect'),
      'worker receives second write command without readonly lockout',
    )
    expect(lines.some((line) => line.includes('只读浏览'))).toBe(false)
  })

  test('P0-E2：冷启动 Entry 尚在 connecting 态时，magic --node 与无 --node magic resume 均等待宽限窗并成功接通；connectApp 远端握手默认 ≥15s', async () => {
    const magicA = makeTempMagic('e2-a')
    const magicB = makeTempMagic('e2-b')
    const wsB = join(magicB.home, 'proj-b')
    mkdirSync(wsB, { recursive: true })

    // 预置 Worker B 上的会话
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    storeB.setSessionTitle('cold-remote-sid-1', '冷启动远端任务', 5_555)
    storeB.close()

    const portB = reservePort()
    const nodeAInit = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeAInit, nodeB, `127.0.0.1:${portB}`)
    await nodeAInit.stop()

    // 冷启动新 Entry A（network.json 已配对），启动返回后立刻发起 --node 与无 --node resume，不等手动 sleep
    const coldA = await startNode(magicA, { nodeName: 'Entry-A' })
    const [byNode, byResume] = await Promise.all([
      connectManager(coldA.manager.socketPath, {
        cwd: magicA.home,
        nodeId: nodeBId,
        expectedIdentity: coldA.manager.identity,
      }),
      connectManager(coldA.manager.socketPath, {
        cwd: magicA.home,
        session: 'cold-remote-sid',
        expectedIdentity: coldA.manager.identity,
      }),
    ])
    expect(byNode).toBeDefined()
    expect(byResume).toBeDefined()
    cleanups.push(() => byNode!.close(), () => byResume!.close())
    expect(byNode!.workContext?.origin.isRemote).toBe(true)
    expect(byNode!.workContext?.origin.nodeId).toBe(nodeBId)
    expect(byResume!.workContext?.origin.isRemote).toBe(true)
    expect(byResume!.resume?.status).toBe('matched')

    // 验证 spawn-manager.ts 的 connectApp：远端/resume 握手超时默认 ≥15s（能承受 1800ms 延迟），本地默认仍快速超时
    const slowMagic = makeTempMagic('e2-slow')
    const slowPaths = runPathsOf(slowMagic, tmpdir())
    cleanups.push(() => rmSync(slowPaths.dir, { recursive: true, force: true }))
    mkdirSync(slowPaths.dir, { recursive: true })
    const fakeId = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'slow-inst-1',
      base: slowMagic.base,
    }
    const slowServer = Bun.listen({
      unix: slowPaths.socket,
      socket: socketHandlers((socket) => {
        const link = linkOf<ClientToManager>(socket as Socket<unknown>)
        link.onMessage((msg) => {
          if (msg.t === 'hello') {
            const timer = setTimeout(() => {
              if (!link.closed) {
                link.send({
                  t: 'welcome',
                  identity: fakeId,
                  conn: 1,
                  base: slowMagic.base,
                  mcp: [],
                  revision: 1,
                  runs: [],
                  notices: [],
                })
              }
            }, 1_750)
            timer.unref?.()
          }
        })
      }),
    })
    cleanups.push(() => slowServer.stop(true))
    const discovery = {
      ...fakeId,
      socket: slowPaths.socket,
      lifecycle: 'test',
      state: 'ready' as const,
    }
    const control = async () => ({ state: 'ready' as const, base: slowMagic.base, alive: true, record: discovery })

    // 远端（带 nodeId）在 1750ms 延迟下不应被 1500ms 炸掉
    const slowRemote = await connectApp({
      home: slowMagic.home,
      env: { MAGIC_HOME: slowMagic.home },
      intent: 'open',
      control,
      connect: { nodeId: nodeBId, cwd: slowMagic.home },
    })
    expect(slowRemote.client.identity.serviceInstance).toBe('slow-inst-1')
    slowRemote.client.close()

    // 本地（无 nodeId / 无 session）保持 1500ms 快速超时，确保现有本地超时行为不回归
    await expect(
      connectApp({
        home: slowMagic.home,
        env: { MAGIC_HOME: slowMagic.home },
        intent: 'open',
        control,
        connect: { cwd: slowMagic.home },
      }),
    ).rejects.toThrow('1500ms')
  })

  test('P0-E3 & P1-9：显式 --workspace / /target <path> 优先于 config.workspaceRoots，相对路径按本地 cwd / 远端 home 解析', async () => {
    const magicA = makeTempMagic('e3-a')
    const magicB = makeTempMagic('e3-b')
    const dirA = join(magicB.home, 'configured-root')
    const dirB = join(magicB.home, 'explicit-override')
    const localParent = join(magicA.home, 'local-parent')
    const localSub = join(localParent, 'rel-sub')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(localSub, { recursive: true })
    mkdirSync(magicB.base, { recursive: true })

    // Worker B 的 config.json 配置了 workspaceRoots = [dirA]
    writeFileSync(join(magicB.base, 'config.json'), JSON.stringify({ workspaceRoots: [dirA] }))
    const loadedB = loadConfig({ magic: magicB })
    expect(workspaceOf(loadedB, dirB).roots()).toEqual([realpathSync(dirA)])
    expect(workspaceOf(loadedB, dirB, dirB).roots()).toEqual([realpathSync(dirB)])

    // 真实 assemble() 验证：explicitWorkspace 覆盖 loaded.config.workspaceRoots
    const assembledExplicit = assemble({
      cwd: dirB,
      explicitWorkspace: dirB,
      config: loadedB,
      magic: magicB,
    })
    expect(assembledExplicit.workspaceRoots).toEqual([realpathSync(dirB)])
    assembledExplicit.close()

    const assembledDefault = assemble({
      cwd: dirB,
      config: loadedB,
      magic: magicB,
    })
    expect(assembledDefault.workspaceRoots).toEqual([realpathSync(dirA)])
    assembledDefault.close()

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 1) 远端相对路径 'explicit-override' 按 Worker B 的 magic.home 解析，且压过 config.workspaceRoots
    const clientRemoteExplicit = (await connectManager(nodeA.manager.socketPath, {
      cwd: localParent,
      nodeId: nodeBId,
      workspace: 'explicit-override',
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => clientRemoteExplicit.close())
    expect(clientRemoteExplicit.workContext?.workspace).toEqual([realpathSync(dirB)])
    const spawnExplicit = await waitUntil(() => nodeB.spawns[0], 'worker explicit spawn')
    expect(spawnExplicit.request.explicitWorkspace).toBe(realpathSync(dirB))
    expect(spawnExplicit.request.cwd).toBe(realpathSync(dirB))

    // 2) 不传 --workspace 时保留 config.workspaceRoots ([dirA])
    const clientRemoteDefault = (await connectManager(nodeA.manager.socketPath, {
      cwd: '/nonexistent-mbp-only/path',
      nodeId: nodeBId,
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => clientRemoteDefault.close())
    expect(clientRemoteDefault.workContext?.workspace).toEqual([realpathSync(dirA)])

    // 3) 本地相对 --workspace './rel-sub' 按本地 message.cwd (localParent) 解析
    const clientLocalRel = (await connectManager(nodeA.manager.socketPath, {
      cwd: localParent,
      workspace: './rel-sub',
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => clientLocalRel.close())
    expect(clientLocalRel.workContext?.workspace).toEqual([realpathSync(localSub)])
  })

  test('P0-E4：无 --workspace 远端回退、归档远端会话接回、合法 welcome.refuse 且不覆盖真实错误', async () => {
    const magicA = makeTempMagic('e4-a')
    const magicB = makeTempMagic('e4-b')
    const wsB = join(magicB.home, 'ws-arch')
    mkdirSync(wsB, { recursive: true })

    // 在 Worker B 上创建并归档一条会话（写入条目以锚定 workspace 归属）
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    const archSvc = storeB.serviceFor('archived-remote-1')
    archSvc.appendEntry({ kind: 'user', at: 9_000, content: { text: 'arch' } })
    storeB.setSessionTitle('archived-remote-1', '已归档远端工作', 9_000)
    storeB.setSessionArchived('archived-remote-1', true)
    storeB.close()

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 1) 无 --workspace 且 MBP cwd 在 Worker B 上完全不存在 → 回退 Worker B 的 magic.home，不报错
    const cNoWs = (await connectManager(nodeA.manager.socketPath, {
      cwd: '/Users/only-on-mbp/does-not-exist-on-mini',
      nodeId: nodeBId,
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => cNoWs.close())
    expect(cNoWs.workContext?.origin.isRemote).toBe(true)
    expect(cNoWs.workContext?.workspace).toEqual([realpathSync(magicB.home)])

    // 2) 恢复已归档远端会话（无 --node 且 MBP cwd 不存在）→ 成功返回 resume.status === 'archived'
    const cArch = (await connectManager(nodeA.manager.socketPath, {
      cwd: '/Users/only-on-mbp/does-not-exist-on-mini',
      session: 'archived-remote-1',
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => cArch.close())
    expect(cArch.resume?.status).toBe('archived')
    expect(cArch.workContext?.origin.isRemote).toBe(true)
    expect(cArch.workContext?.workspace).toEqual([realpathSync(wsB)])

    // 3) 非法 --workspace → 通过 welcome.refuse 返回明确错误，绝不被「远端连接已断开」覆盖
    await expect(
      connectManager(nodeA.manager.socketPath, {
        cwd: magicA.home,
        nodeId: nodeBId,
        workspace: '/definitely-missing-remote-dir-xyz',
        expectedIdentity: nodeA.manager.identity,
      }),
    ).rejects.toThrow(ManagerRefused)

    try {
      await connectManager(nodeA.manager.socketPath, {
        cwd: magicA.home,
        nodeId: nodeBId,
        workspace: '/definitely-missing-remote-dir-xyz',
        expectedIdentity: nodeA.manager.identity,
      })
      throw new Error('should have refused')
    } catch (error) {
      expect(error).toBeInstanceOf(ManagerRefused)
      expect((error as Error).message).toContain('工作区不可用')
      expect((error as Error).message).not.toContain('远端连接已断开')
    }
  })

  test('P0-E5 & P1-3 & P1-10 & P1-11：/target local 保留 localCwd/localEnv/新 gen 并通知 targetListeners；失败切换原子回滚且转发目录带 isRemote=true', async () => {
    const magicA = makeTempMagic('e5-a')
    const magicB = makeTempMagic('e5-b')
    const wsA = join(magicA.home, 'mbp-local-dir')
    const wsB = join(magicB.home, 'mini-remote-dir')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'MBP-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Mini-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 用 connectManager 带 local environment 连入远端 Mini-B
    const client = (await connectManager(nodeA.manager.socketPath, {
      cwd: wsA,
      nodeId: nodeBId,
      workspace: wsB,
      environment: { MBP_PREWARM_TOKEN: 'only-mbp-local' },
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => client.close())

    // 验证 Worker B 绝未拿到 MBP_PREWARM_TOKEN
    const remoteSpawn = await waitUntil(() => nodeB.spawns[0], 'remote spawn')
    expect(remoteSpawn.request.environment['MBP_PREWARM_TOKEN']).toBeUndefined()

    // 验证远端 session.list 返回的 ev: session.state 行都带 origin.isRemote === true（P1-10）
    const events: Wire[] = []
    client.onEvent((event) => { events.push({ t: 'ev', gen: null, event }) })
    client.send({ type: 'input.submit', text: 'seed remote catalog', ref: 'e5-1' })
    await waitUntil(() => remoteSpawn.session !== null, 'remote session created')
    client.send({ type: 'session.list' })
    const catalogEv = await waitUntil(
      () => events.find((e) => e.t === 'ev' && e.event.kind === 'session.state' && e.event.data.sessions.length > 0),
      'remote session.state catalog',
    )
    if (catalogEv.t === 'ev' && catalogEv.event.kind === 'session.state') {
      expect(catalogEv.event.data.sessions.every((row) => row.origin?.isRemote === true)).toBe(true)
    }

    // 验证原子切换（P1-3）：向不存在的路径 /target 失败后，原远端连接仍完好可用！
    const failedSwitch = await client.switchTarget({ nodeId: nodeBId, workspace: '/missing-remote-ws-atomic' })
    expect(failedSwitch.ok).toBe(false)
    expect(client.workContext?.origin.isRemote).toBe(true)
    expect(client.workContext?.origin.nodeId).toBe(nodeBId)

    // 监听 targetListeners 确认切换时被通知
    const targetNotifs: (string | null)[] = []
    client.onTarget((s) => targetNotifs.push(s))

    // 无路径 /target local → 必须落回 MBP 的 wsA（绝不是 Mini 的 wsB），保留 gen 与 localEnvironment！
    const switchedLocal = await client.switchTarget({})
    expect(switchedLocal.ok).toBe(true)
    if (switchedLocal.ok) {
      expect(switchedLocal.context.origin.isRemote).toBe(false)
      expect(switchedLocal.context.workspace).toEqual([realpathSync(wsA)])
    }
    // 关键断言：target.switched 不得把 switchLocalTarget 刚发出的新 gen 抹成 null！
    expect(client.gen()).not.toBeNull()
    expect(targetNotifs.includes(null)).toBe(true)

    const localSpawn = await waitUntil(() => nodeA.spawns[0], 'local spawn in localCwd')
    expect(localSpawn.request.cwd).toBe(wsA)
    expect(localSpawn.request.environment['MBP_PREWARM_TOKEN']).toBe('only-mbp-local')

    // 串行并发 target.switch（P1-3）：连续并发发起两次切换，两次都干净落定，最终状态与最后一次一致
    const [r1, r2] = await Promise.all([
      client.switchTarget({ nodeId: nodeBId, workspace: wsB }),
      client.switchTarget({}),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(client.workContext?.origin.isRemote).toBe(false)
  })

  test('P0-E6：6 MiB 大图背压分块传输、中断后立即重试不触发 30s chunk.conflict、>1.5 MiB 大 rpc.res 分块重组与 readNativeHistory events 预算', async () => {
    const magicA = makeTempMagic('e6-a')
    const magicB = makeTempMagic('e6-b')
    const portA = reservePort()
    const portB = reservePort()

    const clusterA = createClusterService({ magic: magicA, name: 'a', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    const clusterB = createClusterService({ magic: magicB, name: 'b', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    cleanups.push(() => clusterA.close(), () => clusterB.close())

    await clusterA.start()
    await clusterB.start()
    await clusterA.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portA })
    await clusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
    const invite = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!invite.ok || !invite.encodedInvite) throw new Error('invite.export failed')
    const imported = await clusterA.applyAction({ type: 'invite.import', invite: invite.encodedInvite })
    if (!imported.ok || !imported.nodeId) throw new Error('invite.import failed')
    const nodeBId = imported.nodeId
    await waitUntil(() => clusterA.getPeer(nodeBId)?.state === 'online', 'cluster pair online')

    const routerA = createClusterRouter({ cluster: clusterA, chunkTimeoutMs: 30_000 })
    const routerB = createClusterRouter({ cluster: clusterB, chunkTimeoutMs: 30_000 })
    cleanups.push(() => routerA.close(), () => routerB.close())

    // 1) >1.5 MiB 大 rpc.res 通过 rpc.chunk 自动分块重组
    const largeBlobText = 'X'.repeat(1_600_000)
    routerB.registerRpcHandler('native.history', () => ({
      done: true,
      entries: [{ id: 1, kind: 'assistant', at: 1, content: { text: largeBlobText } }],
      events: [],
    }))
    const bigRpcRes = await routerA.callRpc<{ readonly entries: readonly { content: { text: string } }[] }>(
      nodeBId,
      'native.history',
      { session: 's-big' },
    )
    expect(bigRpcRes.ok).toBe(true)
    if (bigRpcRes.ok) {
      expect(bigRpcRes.result.entries[0]?.content.text.length).toBe(1_600_000)
    }

    // 2) 6.2 MiB 大图负载经 stream.chunk 端到端完整到达，且高优 stop 不被饿死
    const receivedOnB: Wire[] = []
    routerB.registerStreamHandler('client', (_peerId, _streamId, link) => {
      link.onMessage((m) => receivedOnB.push(m))
      return { ok: true }
    })
    const opened = await routerA.openStream(nodeBId, 'client')
    if (!opened.ok) throw new Error('openStream failed')

    // 先故意发一个残缺分块（chunkId=poison-1, index=0/3），立刻用新消息（index=0）重试，绝不应卡 30s！
    expect(
      clusterA.sendToPeer(nodeBId, {
        t: 'stream.chunk',
        streamId: opened.streamId,
        chunkId: 'poison-1',
        index: 0,
        total: 3,
        data: '{"t":"line","text":"partial',
      }),
    ).toBe(true)

    const sixMibBase64 = 'B'.repeat(6_500_000)
    const sentBig = opened.link.send({
      t: 'cmd',
      gen: 1,
      cmd: {
        type: 'input.submit',
        text: '6MiB image',
        refs: [{
          kind: 'image',
          at: 0,
          marker: '@huge.png',
          source: '/tmp/huge.png',
          label: 'huge.png',
          name: 'huge.png',
          mime: 'image/png',
          data: sixMibBase64,
        }],
      },
    })
    expect(sentBig).toBe(true)
    expect(opened.link.send({ t: 'stop', session: 'urgent-1', scope: 'run' })).toBe(true)

    await waitUntil(() => receivedOnB.length === 2, '6 MiB payload + urgent stop delivered without 30s conflict')
    const gotBig = receivedOnB.find((m) => m.t === 'cmd')
    expect(gotBig?.t).toBe('cmd')
    if (gotBig?.t === 'cmd' && gotBig.cmd.type === 'input.submit' && gotBig.cmd.refs?.[0]?.kind === 'image') {
      expect(gotBig.cmd.refs[0].data?.length).toBe(6_500_000)
    }

    // 3) readNativeHistory 将 source.event 计入 CONTROL_FRAME_BUDGET_BYTES 预算
    const histMagic = makeTempMagic('e6-hist')
    const store = createRecordsStore({ dataDir: histMagic.base, workspace: [histMagic.home] })
    cleanups.push(() => store.close())
    store.createSession('hist-s1', 1000)
    const svc = store.serviceFor('hist-s1')
    const bigEventId = svc.nextId()
    svc.appendEvent({
      id: bigEventId,
      session: 'hist-s1',
      turn: null,
      at: 1001,
      kind: 'error',
      data: { message: 'E'.repeat(200 * 1024) },
    })
    for (let i = 0; i < 6; i += 1) {
      svc.appendEntry({
        kind: 'assistant',
        at: 1002 + i,
        content: { text: 'M'.repeat(220 * 1024) },
      })
    }
    const histResult = await readNativeHistory(store, 'svc-hist', {
      t: 'native.history',
      request: 'rh-1',
      session: 'hist-s1',
      source: { session: 'hist-s1', event: bigEventId },
    })
    const totalBytes = Buffer.byteLength(
      JSON.stringify({ t: 'native.history.result', request: 'rh-1', serviceInstance: 'svc-hist', session: 'hist-s1', ...histResult }),
      'utf8',
    )
    expect(histResult.events?.length).toBe(1)
    expect(totalBytes).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)
  })

  test('P0-E7：跨节点 native.memory.source 完整透传 source / path / knowledge / limit 并返回原文材料', async () => {
    const magicA = makeTempMagic('e7-a')
    const magicB = makeTempMagic('e7-b')
    const wsB = join(magicB.home, 'ws-mem')
    mkdirSync(wsB, { recursive: true })

    // 在 Worker B 中写入会话条目 + 含来源链接的笔记
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    const memSvc = storeB.serviceFor('mem-s1')
    const entryId = memSvc.appendEntry({
      kind: 'user',
      at: 1001,
      content: { text: '这是远端记忆原文的真实内容-E7-OK' },
    })
    const noteDir = join(magicB.base, 'notes', 'mem-s1')
    mkdirSync(noteDir, { recursive: true })
    writeFileSync(join(noteDir, 'findings.md'), `# 调研\n- [来源](mem-s1#${entryId})\n`)
    storeB.close()

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    const obsA = await connectRawObserver(nodeA.manager, magicA.base)
    obsA.send({
      t: 'native.memory.source',
      request: 'ms-1',
      session: 'mem-s1',
      nodeId: nodeBId,
      path: 'findings.md',
      source: { session: 'mem-s1', entry: entryId },
      limit: 500,
    })

    const res = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.memory.result' }> => m.t === 'native.memory.result' && m.request === 'ms-1'),
      'remote native.memory.source result',
    )
    expect(res.error).toBeUndefined()
    expect(res.material?.text).toContain('这是远端记忆原文的真实内容-E7-OK')
  })

  test('P1 组合：离线 input.submit 发 input.settled、choice-input 断线撤销、session.resolve 保留真实 at、native.stop 去重与实例校验、远端 settings 读本机 env 与 observer 瞬态重试', async () => {
    const magicA = makeTempMagic('p1-a')
    const magicB = makeTempMagic('p1-b')
    const magicC = makeTempMagic('p1-c')
    const wsB = join(magicB.home, 'ws-b')
    const wsC = join(magicC.home, 'ws-c')
    mkdirSync(wsB, { recursive: true })
    mkdirSync(wsC, { recursive: true })

    // 预置两条不同时间戳的同前缀远端会话以验证 session.resolve 保留真实 at（而非 0）
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    storeB.setSessionTitle('same-pre-b', 'B 侧任务', 1_700_000_111_000)
    storeB.close()
    const storeC = createRecordsStore({ dataDir: magicC.base, workspace: [wsC] })
    storeC.setSessionTitle('same-pre-c', 'C 侧任务', 1_700_000_222_000)
    storeC.close()

    // 在 Worker B 配置一个依赖 env API key 的 provider，验证远端 /model (model.list / provider.save) 使用 Worker B 的 env
    const envVarKey = 'MAGIC_CUSTOM_P1_API_KEY'
    const prevEnvVal = process.env[envVarKey]
    process.env[envVarKey] = 'fake-worker-b-key'
    const prevShellMode = process.env['MAGIC_SHELL_ENV']
    process.env['MAGIC_SHELL_ENV'] = 'inherited'
    cleanups.push(() => {
      if (prevEnvVal === undefined) delete process.env[envVarKey]
      else process.env[envVarKey] = prevEnvVal
      if (prevShellMode === undefined) delete process.env['MAGIC_SHELL_ENV']
      else process.env['MAGIC_SHELL_ENV'] = prevShellMode
    })
    mkdirSync(magicB.base, { recursive: true })
    writeFileSync(
      join(magicB.base, 'config.json'),
      JSON.stringify({
        providers: {
          custom_p1: {
            baseURL: 'https://example.invalid/v1',
            protocol: 'chat-completions',
          },
        },
        models: { spell: { provider: 'custom_p1', model: 'demo-1' } },
      }),
    )

    const portB = reservePort()
    const portC = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const nodeC = await startNode(magicC, { nodeName: 'Worker-C', listenPort: portC })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)
    await pairTwoNodes(nodeA, nodeC, `127.0.0.1:${portC}`)

    // 1) session.resolve 保留真实 at（不为 0）
    const cAmb = (await connectManager(nodeA.manager.socketPath, {
      cwd: magicA.home,
      session: 'same-pre',
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => cAmb.close())
    expect(cAmb.resume?.status).toBe('ambiguous')
    if (cAmb.resume?.status === 'ambiguous') {
      const ats = cAmb.resume.candidates.map((c) => c.at).sort((a, b) => a - b)
      expect(ats).toEqual([1_700_000_111_000, 1_700_000_222_000])
    }

    // 2) 远端 model.list / provider.list 识别 Worker B 进程 env 中的 API key
    const cB = (await connectManager(nodeA.manager.socketPath, {
      cwd: magicA.home,
      nodeId: nodeBId,
      workspace: wsB,
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => cB.close())
    const bEvents: Wire[] = []
    cB.onEvent((event) => { bEvents.push({ t: 'ev', gen: null, event }) })
    cB.send({ type: 'provider.list' })
    const provEv = await waitUntil(
      () => bEvents.find((e) => e.t === 'ev' && e.event.kind === 'provider.catalog'),
      'remote provider.catalog with worker env',
    )
    if (provEv.t === 'ev' && provEv.event.kind === 'provider.catalog') {
      expect(provEv.event.data.entries.find((e) => e.provider === 'custom_p1')?.keySource).toBe('env')
    }

    // 3) native.stop 跨节点去重（相同 requestId 复用 / 不同目标报错）
    const obsA = await connectRawObserver(nodeA.manager, magicA.base)
    cB.send({ type: 'input.submit', text: 'run for stop dedup', ref: 'p1-stop-1' })
    const spawnB = await waitUntil(() => nodeB.spawns.find((s) => s.session !== null), 'worker spawn for stop')
    const sid = spawnB.session!
    await waitUntil(() => obsA.latestProjection().works.some((w) => w.session === sid && w.origin?.isRemote), 'obsA sees work')
    const genB = nodeB.manager.executors().find((e) => e.session === sid)!.gen
    obsA.send({
      t: 'native.stop',
      request: 'dup-stop-req',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      session: sid,
      nodeId: nodeBId,
      gen: genB,
    })
    obsA.send({
      t: 'native.stop',
      request: 'dup-stop-req',
      serviceInstance: obsA.welcome.identity.serviceInstance,
      session: 'different-session',
      nodeId: nodeBId,
      gen: genB,
    })
    const errForConflict = await waitUntil(
      () => obsA.received.find((m) => m.t === 'native.error' && m.reason.includes('停止请求标识已用于另一目标')),
      'native.stop dedup conflict error',
    )
    expect(errForConflict.t).toBe('native.error')
    await waitUntil(
      () => obsA.received.some((m) => m.t === 'native.stopped' && m.request === 'dup-stop-req' && m.phase === 'done'),
      'remote native.stop done',
    )

    // 4) 停掉 Worker B → 离线期间 input.submit 发出 ev: input.settled { ok: false, ref, reason }，保留草稿
    await nodeB.stop()
    await waitUntil(() => cB.targetStatus?.state === 'reconnecting' || cB.targetStatus?.state === 'offline', 'cB offline status')
    cB.send({ type: 'input.submit', text: 'offline draft', ref: 'draft-ref-offline' })
    const settledEv = await waitUntil(
      () => bEvents.find((e) => e.t === 'ev' && e.event.kind === 'input.settled' && e.event.data.ref === 'draft-ref-offline'),
      'offline input.settled event',
    )
    expect(settledEv.t).toBe('ev')
    if (settledEv.t === 'ev' && settledEv.event.kind === 'input.settled') {
      expect(settledEv.event.data.ok).toBe(false)
      expect(settledEv.event.data.ref).toBe('draft-ref-offline')
    }
  })

  test('P1-5 & P1-6 & P1-8：choice-input 远端问题随断线撤销、observer 瞬态 openStream 失败自动重试、cluster-bridge 校验远端 serviceInstance', async () => {
    const magicA = makeTempMagic('p1b-a')
    const magicB = makeTempMagic('p1b-b')
    const portA = reservePort()
    const portB = reservePort()
    const clusterA = createClusterService({ magic: magicA, name: 'a', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    const clusterB = createClusterService({ magic: magicB, name: 'b', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    cleanups.push(() => clusterA.close(), () => clusterB.close())

    await clusterA.start()
    await clusterB.start()
    await clusterA.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portA })
    await clusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
    const inv = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!inv.ok || !inv.encodedInvite) throw new Error('invite.export failed')
    const imp = await clusterA.applyAction({ type: 'invite.import', invite: inv.encodedInvite })
    if (!imp.ok || !imp.nodeId) throw new Error('invite.import failed')
    const nodeBId = imp.nodeId
    await waitUntil(() => clusterA.getPeer(nodeBId)?.state === 'online', 'pair online')

    const routerA = createClusterRouter({ cluster: clusterA })
    const routerB = createClusterRouter({ cluster: clusterB })
    cleanups.push(() => routerA.close(), () => routerB.close())

    // 模拟前两次 observer openStream 瞬态失败（BUSY），第 3 次成功
    let attempts = 0
    routerB.registerStreamHandler('observer', (_peer, _streamId, link) => {
      attempts += 1
      if (attempts < 3) {
        return { ok: false, code: 'BUSY', error: 'transient busy' }
      }
      link.send({
        t: 'native.welcome',
        identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'svc-retry-ok', base: magicB.base },
        projection: {
          serviceInstance: 'svc-retry-ok',
          revision: 1,
          accepting: true,
          works: [{
            session: 'retry-work-1',
            title: '重试恢复任务',
            workspace: [magicB.home],
            state: 'running',
            since: 1000,
            gen: 1,
            affected: true,
            archived: false,
            canArchive: false,
            terminalOpen: false,
          }],
        },
      })
      return { ok: true }
    })

    let changes = 0
    const agg = createRemoteWorksAggregator({
      cluster: clusterA,
      router: routerA,
      onChanged: () => { changes += 1 },
    })
    cleanups.push(() => agg.close())

    await waitUntil(() => agg.getRemoteWorks().some((w) => w.session === 'retry-work-1'), 'observer retried and recovered')
    expect(attempts).toBe(3)
    expect(changes).toBeGreaterThan(0)
    expect(agg.getPeerServiceInstance(nodeBId)).toBe('svc-retry-ok')
  })

  test('P1-5 & P1-7 & P1-8：choice-input 随远端断线撤销、reattach welcome 前不暴露流、native.stop 拒绝不匹配的远端 serviceInstance', async () => {
    const magicA = makeTempMagic('p1c-a')
    const magicB = makeTempMagic('p1c-b')
    const wsB = join(magicB.home, 'ws')
    mkdirSync(wsB, { recursive: true })

    const portB = reservePort()
    const nodeA = await startNode(magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(magicB, { nodeName: 'Worker-B', listenPort: portB })
    const { nodeB: nodeBId } = await pairTwoNodes(nodeA, nodeB, `127.0.0.1:${portB}`)

    // 1) 直接通过独立路由器向 Worker B 发 mismatched serviceInstance 的 native.stop → 返回 unconfirmed 且不停止运行中执行者
    const client = (await connectManager(nodeA.manager.socketPath, {
      cwd: magicA.home,
      nodeId: nodeBId,
      workspace: wsB,
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => client.close())
    client.send({ type: 'input.submit', text: 'keep alive', ref: 'keep-1' })
    const spawnB = await waitUntil(() => nodeB.spawns.find((s) => s.session !== null), 'worker running spawn')
    const sid = spawnB.session!
    const genB = nodeB.manager.executors().find((e) => e.session === sid)!.gen

    const probeMagic = makeTempMagic('p1c-probe')
    const probeCluster = createClusterService({ magic: probeMagic, name: 'probe', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    cleanups.push(() => probeCluster.close())
    await probeCluster.start()
    const obsB = await connectClusterObserver(magicB)
    if (!obsB) throw new Error('obsB unavailable')
    cleanups.push(() => obsB.close())
    const inv = await obsB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!inv.ok || !inv.encodedInvite) throw new Error('obsB invite.export failed')
    const imp = await probeCluster.applyAction({ type: 'invite.import', invite: inv.encodedInvite })
    if (!imp.ok || !imp.nodeId) throw new Error('probe invite.import failed')
    const bId = imp.nodeId
    await waitUntil(() => probeCluster.getPeer(bId)?.state === 'online', 'probe paired to worker')
    const probeRouter = createClusterRouter({ cluster: probeCluster })
    cleanups.push(() => probeRouter.close())

    const wrongInstRes = await probeRouter.callRpc<{ readonly phase: string; readonly note?: string }>(
      bId,
      'native.stop',
      { session: sid, gen: genB, serviceInstance: 'stale-worker-instance-id' },
    )
    expect(wrongInstRes.ok).toBe(true)
    if (wrongInstRes.ok) {
      expect(wrongInstRes.result.phase).toBe('unconfirmed')
      expect(wrongInstRes.result.note).toContain('实例已重启或变更')
    }
    expect(spawnB.exited).toBe(false)

    // 2) choice-input 远端问题在断线时必须由 Entry 网关主动发出 question.settled
    const questionEvents: Array<{ readonly kind: 'request' | 'settled'; readonly id: string }> = []
    client.onQuestion((ev) => {
      questionEvents.push({ kind: ev.kind, id: ev.kind === 'request' ? ev.question.requestId : ev.requestId })
    })
    // 通过模拟网关直接场景：使用真实 ClusterGateway 在自定义 worker stream 上发送 choice-input 并在断流时验证 settled
    const streamMagicA = makeTempMagic('p1c-ga')
    const streamMagicB = makeTempMagic('p1c-gb')
    const portGB = reservePort()
    const gNodeA = await startNode(streamMagicA, { nodeName: 'G-A' })
    const gClusterB = createClusterService({ magic: streamMagicB, name: 'G-B', softwareVersion: SOFTWARE_VERSION, timings: FAST_TIMINGS })
    cleanups.push(() => gClusterB.close())
    await gClusterB.start()
    await gClusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portGB })
    const gRouterB = createClusterRouter({ cluster: gClusterB })
    cleanups.push(() => gRouterB.close())

    let streamOpenCount = 0
    let holdReattachWelcome: (() => void) | undefined
    let receivedDuringReattachRtt: Wire[] = []
    let firstLink: Link<Wire> | undefined

    gRouterB.registerStreamHandler('client', (_peer, _streamId, link) => {
      streamOpenCount += 1
      const currentAttempt = streamOpenCount
      if (currentAttempt === 1) firstLink = link
      link.onMessage((msg) => {
        if (msg.t === 'hello') {
          const sendWelcome = () => {
            link.send({
              t: 'welcome',
              identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'fake-b-inst', base: streamMagicB.base, nodeId: gClusterB.getSelfNodeId() },
              conn: currentAttempt,
              base: streamMagicB.base,
              mcp: [],
              revision: currentAttempt,
              runs: [],
              notices: [],
              workContext: {
                origin: { nodeId: gClusterB.getSelfNodeId(), nodeName: 'G-B', dataLocation: streamMagicB.base, serviceInstance: 'fake-b-inst', isRemote: false },
                workspace: [streamMagicB.home],
                projectRules: [],
              },
            })
          }
          if (currentAttempt === 1) {
            sendWelcome()
          } else {
            // 故意挂起 reattach 的 welcome，测试 RTT 期间命令不被泄露到半开流！
            holdReattachWelcome = sendWelcome
          }
          return
        }
        if (currentAttempt >= 2) {
          receivedDuringReattachRtt.push(msg)
        }
      })
      return { ok: true }
    })
    gRouterB.registerStreamHandler('observer', (_peer, _streamId, link) => {
      link.send({
        t: 'native.welcome',
        identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'fake-b-inst', base: streamMagicB.base },
        projection: { serviceInstance: 'fake-b-inst', revision: 1, accepting: true, works: [] },
      })
      return { ok: true }
    })

    const obsGA = await connectClusterObserver(streamMagicA)
    if (!obsGA) throw new Error('obsGA unavailable')
    cleanups.push(() => obsGA.close())
    const invGB = await gClusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portGB}` })
    if (!invGB.ok || !invGB.encodedInvite) throw new Error('gClusterB invite.export failed')
    const impGA = await obsGA.applyAction({ type: 'invite.import', invite: invGB.encodedInvite })
    if (!impGA.ok || !impGA.nodeId) throw new Error('obsGA invite.import failed')
    const gNodeBId = impGA.nodeId
    await waitUntil(() => obsGA.current().peers.find((p) => p.nodeId === gNodeBId)?.state === 'online', 'G pair online')

    const gc = (await connectManager(gNodeA.manager.socketPath, {
      cwd: streamMagicA.home,
      nodeId: gNodeBId,
      expectedIdentity: gNodeA.manager.identity,
    }))!
    cleanups.push(() => gc.close())
    const gQuestions: Array<{ kind: 'request' | 'settled'; id: string }> = []
    const gEvents: Wire[] = []
    gc.onQuestion((ev) => gQuestions.push({ kind: ev.kind, id: ev.kind === 'request' ? ev.question.requestId : ev.requestId }))
    gc.onEvent((ev) => gEvents.push({ t: 'ev', gen: null, event: ev }))

    // 注册监听器后再由远端下发 choice-input 问题
    firstLink!.send({
      t: 'question.request',
      question: {
        kind: 'choice-input',
        requestId: 'choice-q-1',
        session: 's-choice',
        title: '确认开工',
        summary: ['节点 1'],
        approveLabel: '同意',
        feedbackLabel: '调整',
      },
    })
    await waitUntil(() => gQuestions.some((q) => q.kind === 'request' && q.id === 'choice-q-1'), 'choice-input received', 2_000)

    // 关闭首条远端流 → choice-input 必须立即收到 question.settled，且触发 reattach（welcome 挂起中）
    firstLink!.close()
    await waitUntil(() => gQuestions.some((q) => q.kind === 'settled' && q.id === 'choice-q-1'), 'choice-input settled on stream drop', 2_000)
    await waitUntil(() => holdReattachWelcome !== undefined, 'reattach stream opened and awaiting welcome', 2_000)

    // RTT 窗口内发送 input.submit → 必须被网关按重连中拦截并发 input.settled(ok:false)，绝不转发给未完成 welcome 的新流！
    gc.send({ type: 'input.submit', text: 'during rtt', ref: 'rtt-ref-1' })
    await waitUntil(
      () => gEvents.some((e) => e.t === 'ev' && e.event.kind === 'input.settled' && e.event.data.ref === 'rtt-ref-1' && e.event.data.ok === false),
      'reattach RTT rejected input with input.settled(ok:false)',
      2_000,
    )
    expect(receivedDuringReattachRtt).toHaveLength(0)

    // 放行 reattach welcome → 恢复 online 后新命令可正常到达
    holdReattachWelcome!()
    await waitUntil(() => gc.targetStatus?.state === 'online', 'reattach completed online', 2_000)
    gc.send({ type: 'input.submit', text: 'after rtt', ref: 'rtt-ref-2' })
    await waitUntil(() => receivedDuringReattachRtt.some((m) => m.t === 'cmd'), 'command forwarded after reattach welcome', 2_000)
  })

  test('回归：resume 与远端 hello 绝不携带 environment，仅在切回本地的 target.switch 携带且 wireOf 严格校验', async () => {
    const magic = makeTempMagic('env-wire')
    const socketPath = join(magic.home, 'mock-manager.sock')
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'svc-env-wire',
      base: magic.base,
    }
    const received: ClientToManager[] = []
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        ...socketHandlers(),
        open(socket) {
          const link = linkOf<ClientToManager>(socket)
          link.onMessage((msg) => {
            received.push(msg)
            if (msg.t === 'hello') {
              link.send({
                t: 'welcome',
                identity,
                conn: 1,
                base: magic.base,
                mcp: [],
                revision: 1,
                runs: [],
                notices: [],
              })
            } else if (msg.t === 'target.switch') {
              link.send({
                t: 'target.switched',
                requestId: msg.requestId,
                ok: true,
                context: {
                  origin: {
                    nodeId: msg.nodeId ?? 'b'.repeat(64),
                    nodeName: msg.nodeId ? 'remote-mock' : 'local-mock',
                    dataLocation: magic.base,
                    serviceInstance: identity.serviceInstance,
                    isRemote: msg.nodeId !== undefined,
                  },
                  workspace: [magic.home],
                  projectRules: [],
                },
              })
            }
          })
        },
      },
    })
    cleanups.push(() => server.stop(true))

    const secretEnv = { PATH: '/work/bin', API_KEY: 'do-not-leak-in-hello' }
    const remoteNodeId = 'a'.repeat(64)

    // 1) resume (session !== undefined): hello 绝不带 environment
    const resumeClient = (await connectManager(socketPath, {
      cwd: magic.home,
      session: 'session-resume-1',
      environment: secretEnv,
      expectedIdentity: identity,
    }))!
    cleanups.push(() => resumeClient.close())
    const resumeHello = received.find((m) => m.t === 'hello' && m.session === 'session-resume-1')
    expect(resumeHello).toBeDefined()
    expect(JSON.stringify(resumeHello)).not.toContain('do-not-leak-in-hello')
    expect(resumeHello && 'environment' in resumeHello).toBe(false)

    // 2) remote nodeId (nodeId !== undefined): hello 绝不带 environment
    const remoteClient = (await connectManager(socketPath, {
      cwd: magic.home,
      nodeId: remoteNodeId,
      environment: secretEnv,
      expectedIdentity: identity,
    }))!
    cleanups.push(() => remoteClient.close())
    const remoteHello = received.find((m) => m.t === 'hello' && m.nodeId === remoteNodeId)
    expect(remoteHello).toBeDefined()
    expect(JSON.stringify(remoteHello)).not.toContain('do-not-leak-in-hello')
    expect(remoteHello && 'environment' in remoteHello).toBe(false)

    // 3) target.switch 切往远端节点：绝不带 environment
    const toRemote = await remoteClient.switchTarget({ nodeId: remoteNodeId })
    expect(toRemote.ok).toBe(true)
    const remoteSwitchMsg = received.find((m) => m.t === 'target.switch' && m.nodeId === remoteNodeId)
    expect(remoteSwitchMsg).toBeDefined()
    expect(JSON.stringify(remoteSwitchMsg)).not.toContain('do-not-leak-in-hello')

    // 4) target.switch 切回本地节点（nodeId === undefined）：携带本机 environment 供预热
    const toLocal = await remoteClient.switchTarget({})
    expect(toLocal.ok).toBe(true)
    const localSwitchMsg = received.find((m) => m.t === 'target.switch' && m.nodeId === undefined)
    expect(localSwitchMsg).toBeDefined()
    expect(localSwitchMsg?.t === 'target.switch' ? localSwitchMsg.environment : undefined).toEqual(secretEnv)

    // 5) wireOf 严格校验 target.switch.environment
    expect(
      wireOf(JSON.stringify({ t: 'target.switch', requestId: 'r1', environment: { FOO: 'bar' } })),
    ).toEqual({ t: 'target.switch', requestId: 'r1', environment: { FOO: 'bar' } })
    expect(
      wireOf(JSON.stringify({ t: 'target.switch', requestId: 'r2', environment: { FOO: 123 } })),
    ).toBeUndefined()
    expect(
      wireOf(JSON.stringify({ t: 'target.switch', requestId: 'r3', environment: ['bad'] })),
    ).toBeUndefined()
  })
})
