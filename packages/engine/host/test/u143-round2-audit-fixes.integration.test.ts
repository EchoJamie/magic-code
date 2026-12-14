import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import {
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  CONTROL_FRAME_BUDGET_BYTES,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClientToManager,
  type ClusterNodeId,
  type ClusterPeerConnectionState,
  type ClusterPeerStatus,
  type ClusterProjection,
  type ClusterWireMessage,
  type ExecutorToManager,
  type MagicHome,
  type ManagerToClient,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
  type Wire,
  type WorkContextSnapshot,
} from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import {
  certificatePemOf,
  ensureClusterIdentity,
  loadNetworkFile,
  privateKeyPemOf,
  signClusterHandshake,
} from '@magic/state'
import {
  connectManager,
  createClientConnections,
  createClusterGateway,
  createClusterRouter,
  createClusterService,
  createRemoteWorksAggregator,
  linkOf,
  readNativeHistory,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  type ClusterSendPriority,
  type ClusterService,
  type ClusterServiceTimings,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Link,
  type Manager,
} from '@magic/host'
import type { ManagerContext } from '../src/manager/context.ts'

const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 30_000,
  pongTimeoutMs: 10_000,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-r2-${label}-`))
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
    await Bun.sleep(15)
  }
  throw new Error(`等待超时：${label}`)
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

async function startTcpForwarder(listenPort: number, targetPort: number): Promise<{
  killConnections(): void
  stop(): void
}> {
  type ClientSlot = {
    upstream?: Socket<unknown>
    pending: Uint8Array[]
    closed: boolean
  }
  const clientSockets = new Set<Socket<ClientSlot>>()
  const upstreamSockets = new Set<Socket<unknown>>()
  const listener: TCPSocketListener<ClientSlot> = Bun.listen<ClientSlot>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        const clientData: ClientSlot = { pending: [], closed: false }
        client.data = clientData
        clientSockets.add(client)
        void Bun.connect({
          hostname: '127.0.0.1',
          port: targetPort,
          socket: {
            open(upstream) {
              if (clientData.closed) {
                upstream.terminate()
                return
              }
              upstreamSockets.add(upstream)
              clientData.upstream = upstream
              for (const chunk of clientData.pending) upstream.write(chunk)
              clientData.pending = []
            },
            data(_u, bytes) {
              if (!clientData.closed) client.write(bytes)
            },
            close(upstream) {
              upstreamSockets.delete(upstream)
              if (!clientData.closed) {
                clientData.closed = true
                client.end()
              }
            },
            error(upstream) {
              upstreamSockets.delete(upstream)
              if (!clientData.closed) {
                clientData.closed = true
                client.terminate()
              }
            },
          },
        }).catch(() => {
          if (!clientData.closed) {
            clientData.closed = true
            client.terminate()
          }
        })
      },
      data(client, bytes) {
        const clientData = client.data
        if (clientData.closed) return
        if (clientData.upstream !== undefined) clientData.upstream.write(bytes)
        else clientData.pending.push(new Uint8Array(bytes))
      },
      close(client) {
        clientSockets.delete(client)
        client.data.closed = true
        client.data.upstream?.end()
      },
      error(client) {
        clientSockets.delete(client)
        client.data.closed = true
        client.data.upstream?.terminate()
      },
    },
  })
  return {
    killConnections() {
      for (const s of [...clientSockets]) {
        s.data.closed = true
        try { s.terminate() } catch {}
      }
      for (const u of [...upstreamSockets]) {
        try { u.terminate() } catch {}
      }
      clientSockets.clear()
      upstreamSockets.clear()
    },
    stop() {
      for (const s of [...clientSockets]) {
        s.data.closed = true
        try { s.terminate() } catch {}
      }
      for (const u of [...upstreamSockets]) {
        try { u.terminate() } catch {}
      }
      clientSockets.clear()
      upstreamSockets.clear()
      listener.stop(true)
    },
  }
}

async function createOnlineClusterPair(label: string, timings: ClusterServiceTimings = FAST_TIMINGS) {
  const magicA = makeTempMagic(`${label}-a`)
  const magicB = makeTempMagic(`${label}-b`)
  const portA = reservePort()
  const portB = reservePort()
  const clusterA = createClusterService({ magic: magicA, name: `${label}-a`, softwareVersion: SOFTWARE_VERSION, timings })
  const clusterB = createClusterService({ magic: magicB, name: `${label}-b`, softwareVersion: SOFTWARE_VERSION, timings })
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
  const nodeAId = clusterA.getSelfNodeId()!
  await waitUntil(() => clusterA.getPeer(nodeBId)?.state === 'online', `${label} A->B online`)
  await waitUntil(() => clusterB.getPeer(nodeAId)?.state === 'online', `${label} B<-A online`)
  return { magicA, magicB, portA, portB, clusterA, clusterB, nodeAId, nodeBId }
}

type FakeExecutorHandle = {
  readonly request: ExecutorSpawn
  readonly executorLink: Link<ManagerToExecutor>
  readonly received: ManagerToExecutor[]
  session: string | null
  cancelled: boolean
  killed: boolean
  exited: boolean
  emitReady(): void
  emitExit(reason?: string): void
}

function createControllableLauncher(opts?: {
  readonly deferReady?: boolean
  readonly unattachedBeforeReady?: boolean
  readonly exitOnBye?: boolean
  readonly exitOnCancel?: boolean
}): {
  readonly launcher: ExecutorLauncher
  readonly spawns: FakeExecutorHandle[]
} {
  const spawns: FakeExecutorHandle[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinkPair<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: ((reason: string) => void)[] = []
      const received: ManagerToExecutor[] = []
      let attached = !(opts?.unattachedBeforeReady === true)
      const handle: FakeExecutorHandle = {
        request,
        executorLink,
        received,
        session: request.session,
        cancelled: false,
        killed: false,
        exited: false,
        emitReady() {
          attached = true
          executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
          executorLink.send({ t: 'ready' })
        },
        emitExit(reason = 'stopped') {
          if (handle.exited) return
          handle.exited = true
          managerLink.close()
          for (const listener of [...exitListeners]) listener(reason)
        },
      }
      spawns.push(handle)

      const wrappedManagerLink: Link<ExecutorToManager> = {
        get closed() { return managerLink.closed },
        send(msg) {
          if (!attached) return false
          return managerLink.send(msg)
        },
        onMessage(h) { managerLink.onMessage(h) },
        onClose(h) { managerLink.onClose(h) },
        close() { managerLink.close() },
      }

      executorLink.onMessage((msg) => {
        received.push(msg)
        if (msg.t === 'snapshot') {
          executorLink.send({
            t: 'snapshot',
            seq: msg.seq,
            snapshot: {
              watermark: 0,
              turnOpen: false,
              tools: [],
            },
          })
          return
        }
        if (msg.t === 'cmd') {
          if (msg.cmd.type === 'session.open') {
            handle.session = msg.cmd.session
            executorLink.send({ t: 'bound', session: msg.cmd.session })
          }
          if (msg.cmd.type === 'input.submit') {
            const sid = handle.session ?? 'anon'
            executorLink.send({
              t: 'ev',
              event: {
                id: 1,
                session: sid,
                turn: 1,
                at: Date.now(),
                kind: 'input.settled',
                data: { ok: true, ...(msg.cmd.ref === undefined ? {} : { ref: msg.cmd.ref }) },
              },
            })
          }
          return
        }
        if (msg.t === 'bye' && opts?.exitOnBye !== false) {
          handle.emitExit('bye')
        }
      })

      if (opts?.deferReady !== true) {
        queueMicrotask(() => {
          if (!handle.exited) handle.emitReady()
        })
      }

      return {
        link: wrappedManagerLink,
        onExit(listener) { exitListeners.push(listener) },
        cancel() {
          handle.cancelled = true
          if (opts?.exitOnCancel === true) handle.emitExit('cancelled')
        },
        kill() {
          handle.killed = true
          handle.emitExit('killed')
        },
      }
    },
  }
  return { launcher, spawns }
}

async function connectRawObserver(socketPath: string, magic: MagicHome, identity: Manager['identity']) {
  const socket = (await Bun.connect({ unix: socketPath, socket: socketHandlers() })) as Socket<unknown>
  const link = linkOf<NativeResponse>(socket)
  const received: NativeResponse[] = []
  link.onMessage((m) => received.push(m))
  link.send({
    t: 'hello',
    role: 'observer',
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_VERSION,
    source: identity.source,
    base: magic.base,
  } as NativeRequest)
  await waitUntil(() => received.some((m) => m.t === 'native.welcome'), 'observer welcome')
  return { link, received, close: () => link.close() }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* ignore */ }
  }
})

describe('U143 Round 2 盲审全量修复回归测试（6 P0 + 8 P1）', () => {
  test('E-P0-1：socket 关闭与 stopListener 时 waitForPeerCapacity 立即返回 false（不卡 30s、不驻留 16 MiB）', async () => {
    const magicA = makeTempMagic('p0-1-a')
    const magicB = makeTempMagic('p0-1-b')
    const proxyPort = reservePort()
    const realPortB = reservePort()
    const forwarder = await startTcpForwarder(proxyPort, realPortB)
    cleanups.push(() => forwarder.stop())

    const slowTimings: ClusterServiceTimings = {
      ...FAST_TIMINGS,
      slowConsumerGraceMs: 30_000,
    }
    const clusterA = createClusterService({ magic: magicA, name: 'p0-1-a', softwareVersion: SOFTWARE_VERSION, timings: slowTimings })
    const clusterB = createClusterService({ magic: magicB, name: 'p0-1-b', softwareVersion: SOFTWARE_VERSION, timings: slowTimings })
    cleanups.push(() => clusterA.close(), () => clusterB.close())

    await clusterA.start()
    await clusterB.start()
    await clusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: realPortB })
    const invite = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${proxyPort}` })
    if (!invite.ok || !invite.encodedInvite) throw new Error('invite.export failed')
    const imported = await clusterA.applyAction({ type: 'invite.import', invite: invite.encodedInvite })
    if (!imported.ok || !imported.nodeId) throw new Error('invite.import failed')
    const nodeBId = imported.nodeId
    const nodeAId = clusterA.getSelfNodeId()!
    await waitUntil(() => clusterA.getPeer(nodeBId)?.state === 'online', 'A->B online via forwarder')
    await waitUntil(() => clusterB.getPeer(nodeAId)?.state === 'online', 'B<-A online via forwarder')

    // 1) 出站方向：灌满 16 MiB 发送队列，挂起 waitForPeerCapacity(30s)，立刻硬断远端 TCP socket → 必须立即唤醒返回 false
    const bigFrame: ClusterWireMessage = {
      t: 'stream.frame',
      streamId: 'sat-out',
      payload: { t: 'line', text: 'X'.repeat(600_000) },
    }
    let saturated = false
    for (let i = 0; i < 60; i += 1) {
      if (!clusterA.sendToPeer(nodeBId, bigFrame, 'normal')) {
        saturated = true
        break
      }
    }
    expect(saturated).toBe(true)
    const outStart = Date.now()
    const outWait = clusterA.waitForPeerCapacity(nodeBId, 600_000, 'normal', 30_000)
    forwarder.killConnections()
    const outRes = await outWait
    expect(outRes).toBe(false)
    expect(Date.now() - outStart).toBeLessThan(2_500)

    // 等待自动重连恢复，再测入站方向 stopListener() 立即唤醒 waitForPeerCapacity(30s)
    await waitUntil(() => clusterB.getPeer(nodeAId)?.state === 'online', 'reconnected for inbound test')
    let inSaturated = false
    for (let i = 0; i < 60; i += 1) {
      if (!clusterB.sendToPeer(nodeAId, bigFrame, 'normal')) {
        inSaturated = true
        break
      }
    }
    expect(inSaturated).toBe(true)
    const inStart = Date.now()
    const inWait = clusterB.waitForPeerCapacity(nodeAId, 600_000, 'normal', 30_000)
    const stopPromise = clusterB.applyAction({ type: 'listen.set', enabled: false })
    const inRes = await inWait
    await stopPromise
    expect(inRes).toBe(false)
    expect(Date.now() - inStart).toBeLessThan(2_500)
  })

  test('E-P0-2：高并发分块积压下 welcome(refuse)/native.error/bye 绝不被 stream.close 超车，且高优 stop 仍可插队', async () => {
    // 1) 确定性背压优先级队列测试：精确验证 high vs normal 队列调度语义
    const peerAId = '1'.repeat(64)
    const peerBId = '2'.repeat(64)
    const highQueue: ClusterWireMessage[] = []
    const normalQueue: ClusterWireMessage[] = []
    let normalBacklogged = false
    const drainWaiters: (() => void)[] = []
    const sentWireOrder: { readonly msg: ClusterWireMessage; readonly priority: ClusterSendPriority }[] = []
    const bMsgListeners = new Set<(nodeId: ClusterNodeId, msg: ClusterWireMessage) => void>()
    const aMsgListeners = new Set<(nodeId: ClusterNodeId, msg: ClusterWireMessage) => void>()

    const makePeer = (nodeId: ClusterNodeId): ClusterPeerStatus => ({
      nodeId,
      name: nodeId.slice(0, 8),
      paired: true,
      state: 'online',
      enabled: true,
    })

    const flushMockWire = () => {
      normalBacklogged = false
      while (drainWaiters.length > 0) drainWaiters.shift()!()
      while (highQueue.length > 0 || normalQueue.length > 0) {
        const next = highQueue.length > 0 ? highQueue.shift()! : normalQueue.shift()!
        for (const l of bMsgListeners) l(peerAId, next)
      }
    }

    const mockClusterA: ClusterService = {
      async start() {},
      async reload() {},
      getProjection: () => ({ nodeId: peerAId, listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [makePeer(peerBId)] }),
      getSelfNodeId: () => peerAId,
      getPeer: (id) => (id === peerBId ? makePeer(peerBId) : undefined),
      getPeerConnEpoch: () => 1,
      subscribe: () => () => {},
      sendToPeer(_id, msg, priority) {
        const resolvedPriority: ClusterSendPriority =
          priority ?? (msg.t === 'ping' || msg.t === 'pong' || msg.t === 'stream.opened' || msg.t === 'rpc.res' ? 'high' : 'normal')
        sentWireOrder.push({ msg, priority: resolvedPriority })
        if (resolvedPriority === 'high') {
          highQueue.push(msg)
          return true
        }
        if (normalBacklogged) return false
        normalQueue.push(msg)
        return true
      },
      waitForPeerCapacity() {
        if (!normalBacklogged) return Promise.resolve(true)
        return new Promise<boolean>((resolve) => drainWaiters.push(() => resolve(true)))
      },
      onPeerMessage(l) { aMsgListeners.add(l); return () => aMsgListeners.delete(l) },
      onPeerState: () => () => {},
      onPeerConnectionReplaced: () => () => {},
      applyAction: async () => ({ ok: false, error: 'noop', projection: mockClusterA.getProjection() }),
      async reconnectNow() {},
      async close() {},
    }
    const mockClusterB: ClusterService = {
      ...mockClusterA,
      getSelfNodeId: () => peerBId,
      getPeer: (id) => (id === peerAId ? makePeer(peerAId) : undefined),
      sendToPeer(_id, msg) {
        queueMicrotask(() => { for (const l of aMsgListeners) l(peerBId, msg) })
        return true
      },
      onPeerMessage(l) { bMsgListeners.add(l); return () => bMsgListeners.delete(l) },
    }

    const routerA = createClusterRouter({ cluster: mockClusterA })
    const routerB = createClusterRouter({ cluster: mockClusterB })
    cleanups.push(() => routerA.close(), () => routerB.close())

    const eventsByStream = new Map<string, string[]>()
    routerB.registerStreamHandler('client', (_peer, streamId, link) => {
      const log: string[] = []
      eventsByStream.set(streamId, log)
      link.onMessage((m) => log.push(`msg:${m.t}`))
      link.onClose(() => log.push('close'))
      return { ok: true }
    })

    const openP1 = routerA.openStream(peerBId, 'client')
    const openP2 = routerA.openStream(peerBId, 'client')
    const openP3 = routerA.openStream(peerBId, 'client')
    flushMockWire()
    const [s1, s2, s3] = await Promise.all([openP1, openP2, openP3])
    if (!s1.ok || !s2.ok || !s3.ok) throw new Error('openStream failed')

    // 模拟 normalQueue 饱和积压，同时在 s1 发大分块 + bye + close，在 s2 发 welcome(refuse)+close，在 s3 发 native.error+close
    normalBacklogged = true
    expect(s1.link.send({ t: 'line', text: 'B'.repeat(500_000) })).toBe(true)
    expect(s1.link.send({ t: 'bye', why: 'ordered-bye' } as unknown as Wire)).toBe(true)
    expect(s1.link.send({ t: 'stop', session: 'urgent', scope: 'run' } as unknown as Wire)).toBe(true)
    s1.link.close()

    expect(s2.link.send({
      t: 'welcome',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: 'test', serviceInstance: 's', base: '/tmp' },
      conn: 0,
      base: '/tmp',
      mcp: [],
      revision: 1,
      runs: [],
      notices: [],
      refuse: '拒绝原因必达',
    } as unknown as Wire)).toBe(true)
    s2.link.close()

    expect(s3.link.send({ t: 'native.error', reason: '原生错误必达' } as unknown as Wire)).toBe(true)
    s3.link.close()

    // 验证 stop 仍走 high 优先级立刻入高优队列，而 stream.close / bye 绝不走 high 优先级！
    expect(highQueue.some((m) => m.t === 'stream.frame' && m.payload['t'] === 'stop')).toBe(true)
    expect(highQueue.some((m) => m.t === 'stream.close')).toBe(false)
    expect(highQueue.some((m) => m.t === 'stream.frame' && m.payload['t'] === 'bye')).toBe(false)

    // 释放背压，周期性 flush 直到所有流正常完成
    for (let i = 0; i < 20; i += 1) {
      flushMockWire()
      await Bun.sleep(10)
    }

    expect(eventsByStream.get(s2.streamId)).toEqual(['msg:welcome', 'close'])
    expect(eventsByStream.get(s3.streamId)).toEqual(['msg:native.error', 'close'])
    const s1Events = eventsByStream.get(s1.streamId) ?? []
    expect(s1Events.indexOf('msg:line')).toBeGreaterThan(-1)
    expect(s1Events.indexOf('msg:bye')).toBeGreaterThan(s1Events.indexOf('msg:line'))
    expect(s1Events.indexOf('close')).toBeGreaterThan(s1Events.indexOf('msg:bye'))
    expect(s1Events[0]).toBe('msg:stop')

    // 2) 真实双节点 WSS 端到端验证：并发 3 MiB 分块积压下 welcome(refuse)+close 严格有序
    const { clusterA, clusterB, nodeBId } = await createOnlineClusterPair('p0-2-real')
    const realRouterA = createClusterRouter({ cluster: clusterA })
    const realRouterB = createClusterRouter({ cluster: clusterB })
    cleanups.push(() => realRouterA.close(), () => realRouterB.close())

    const receivedOnStream2: string[] = []
    realRouterB.registerStreamHandler('client', (_peer, _sid, link, init) => {
      if (init?.['role'] === 'refuse-target') {
        link.onMessage((m) => receivedOnStream2.push(`msg:${m.t}`))
        link.onClose(() => receivedOnStream2.push('close'))
      }
      return { ok: true }
    })
    const rs1 = await realRouterA.openStream(nodeBId, 'client', { role: 'bulk' })
    const rs2 = await realRouterA.openStream(nodeBId, 'client', { role: 'refuse-target' })
    if (!rs1.ok || !rs2.ok) throw new Error('real openStream failed')

    rs1.link.send({ t: 'line', text: 'Z'.repeat(3 * 1024 * 1024) })
    rs2.link.send({
      t: 'welcome',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: 'test', serviceInstance: 's', base: '/tmp' },
      conn: 0,
      base: '/tmp',
      mcp: [],
      revision: 1,
      runs: [],
      notices: [],
      refuse: '真实通道拒绝',
    } as unknown as Wire)
    rs2.link.close()
    await waitUntil(() => receivedOnStream2.includes('close'), 'stream2 closed on B')
    expect(receivedOnStream2).toEqual(['msg:welcome', 'close'])
  })

  test('E-P0-3：readNativeHistory 临近页预算时不压碎正常条目（完整顺延下一页），且超大 source.event 被裁剪不返回空页无游标', async () => {
    const magic = makeTempMagic('p0-3')
    const store = createRecordsStore({ dataDir: magic.base, workspace: [magic.home] })
    cleanups.push(() => store.close())

    // 场景 A：4 条 235 KiB 填满 ~940 KiB，第 5 条为正常 25 KiB 消息
    store.createSession('hist-p03-a', 1000)
    const svcA = store.serviceFor('hist-p03-a')
    for (let i = 0; i < 4; i += 1) {
      svcA.appendEntry({ kind: 'assistant', at: 1001 + i, content: { text: `P${i}-` + 'A'.repeat(235 * 1024) } })
    }
    const intact25k = 'INTACT-TAIL-' + 'N'.repeat(25 * 1024)
    svcA.appendEntry({ kind: 'assistant', at: 1010, content: { text: intact25k } })

    const page1 = await readNativeHistory(store, 'svc-1', {
      t: 'native.history',
      request: 'r1',
      session: 'hist-p03-a',
    })
    expect(page1.done).toBe(false)
    expect(page1.truncated).toBe(true)
    expect(page1.entries?.length).toBe(4)
    expect(page1.next).toBeDefined()
    const p1Bytes = Buffer.byteLength(JSON.stringify({ t: 'native.history.result', request: 'r1', serviceInstance: 'svc-1', session: 'hist-p03-a', ...page1 }), 'utf8')
    expect(p1Bytes).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)

    const page2 = await readNativeHistory(store, 'svc-1', {
      t: 'native.history',
      request: 'r2',
      session: 'hist-p03-a',
      after: page1.next,
    })
    expect(page2.done).toBe(true)
    expect(page2.entries?.length).toBe(1)
    const text2 = page2.entries?.[0]?.content && 'text' in page2.entries[0].content ? page2.entries[0].content.text : ''
    expect(text2).toBe(intact25k)
    expect(text2).not.toContain('记录过大')

    // 场景 B：1.5 MiB 超大 source.event 不导致 entries:[], done:false, next:undefined
    store.createSession('hist-p03-b', 2000)
    const svcB = store.serviceFor('hist-p03-b')
    const hugeEventId = svcB.nextId()
    svcB.appendEvent({
      id: hugeEventId,
      session: 'hist-p03-b',
      turn: null,
      at: 2001,
      kind: 'error',
      data: { message: 'H'.repeat(1_500_000) },
    })
    svcB.appendEntry({ kind: 'assistant', at: 2002, content: { text: 'M1-' + 'B'.repeat(300 * 1024) } })
    svcB.appendEntry({ kind: 'assistant', at: 2003, content: { text: 'M2-' + 'C'.repeat(300 * 1024) } })

    const pageB = await readNativeHistory(store, 'svc-1', {
      t: 'native.history',
      request: 'r3',
      session: 'hist-p03-b',
      source: { session: 'hist-p03-b', event: hugeEventId },
    })
    expect(pageB.events?.length).toBe(1)
    expect((pageB.entries?.length ?? 0)).toBeGreaterThanOrEqual(1)
    if (!pageB.done) expect(pageB.next).toBeDefined()
    const pBBytes = Buffer.byteLength(JSON.stringify({ t: 'native.history.result', request: 'r3', serviceInstance: 'svc-1', session: 'hist-p03-b', ...pageB }), 'utf8')
    expect(pBBytes).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)
  })

  test('E-P0-4 & E-P1-2 & E-P1-3：reattach 发送失败与 welcome 超时恢复、reconnecting 态不 0ms 中止、共享 switch 截止时间与 resolveAcrossPeers 慢节点超时', async () => {
    const magic = makeTempMagic('p0-4-gateway')
    const store = createRecordsStore({ dataDir: magic.base, workspace: [magic.home] })
    cleanups.push(() => store.close())

    const selfId = 'a'.repeat(64)
    const peer1Id = 'b'.repeat(64)
    const peer2Id = 'c'.repeat(64)
    const peerStates = new Map<ClusterNodeId, ClusterPeerStatus>([
      [peer1Id, { nodeId: peer1Id, name: 'peer-1', paired: true, state: 'online', enabled: true }],
      [peer2Id, { nodeId: peer2Id, name: 'peer-2', paired: true, state: 'online', enabled: true }],
    ])
    const stateListeners = new Set<(id: ClusterNodeId, state: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void>()

    let openStreamImpl: (nodeId: ClusterNodeId, kind: string, init?: Record<string, unknown>, timeoutMs?: number) => Promise<
      | { readonly ok: true; readonly streamId: string; readonly link: Link<Wire> }
      | { readonly ok: false; readonly code: 'TIMEOUT' | 'PEER_OFFLINE'; readonly error: string }
    > = async () => ({ ok: false, code: 'PEER_OFFLINE', error: 'unconfigured' })

    let callRpcImpl: (nodeId: ClusterNodeId, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly code: 'TIMEOUT' | 'PEER_OFFLINE'; readonly error: string }
    > = async () => ({ ok: false, code: 'PEER_OFFLINE', error: 'unconfigured' })

    const connections = createClientConnections(() => {})
    const mockCtx = {
      options: { magic },
      now: Date.now,
      stopped: false,
      store,
      connections,
      nodeName: 'entry-local',
      identity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: softwareSource(),
        serviceInstance: 'entry-inst',
        base: magic.base,
        nodeId: selfId,
      },
      diagnosticLog: { write() {} },
      currentRevision: () => 1,
      runsView: () => [],
      detachForSwitch: () => {},
      switchLocalTarget: async () => ({ ok: false as const, error: 'unused' }),
      cluster: {
        getSelfNodeId: () => selfId,
        getPeer: (id: ClusterNodeId) => peerStates.get(id),
        getProjection: (): ClusterProjection => ({
          nodeId: selfId,
          listen: { enabled: false, host: '127.0.0.1', port: 0 },
          listening: false,
          peers: [...peerStates.values()],
        }),
        onPeerState(l: (id: ClusterNodeId, state: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void) {
          stateListeners.add(l)
          return () => stateListeners.delete(l)
        },
        onPeerConnectionReplaced: () => () => {},
        async reconnectNow() {
          // 模拟活跃重连拨号已在途：不立即切到 connecting，状态保持 reconnecting
        },
      },
      router: {
        openStream: (nodeId: ClusterNodeId, kind: string, init?: Record<string, unknown>, timeoutMs?: number) =>
          openStreamImpl(nodeId, kind, init, timeoutMs),
        callRpc: (nodeId: ClusterNodeId, method: string, params: Record<string, unknown>, timeoutMs?: number) =>
          callRpcImpl(nodeId, method, params, timeoutMs),
      },
    } as unknown as ManagerContext

    const gateway = createClusterGateway(mockCtx, {
      switchTimeoutMs: 240,
      reattachWelcomeTimeoutMs: 110,
      resolvePeerTimeoutMs: 120,
      coldStartPeerWaitMs: 600,
    })
    cleanups.push(() => gateway.close())

    const makeWelcome = (nodeId: ClusterNodeId, svc: string): Extract<ManagerToClient, { t: 'welcome' }> => ({
      t: 'welcome',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: svc, base: '/remote/.magic', nodeId },
      conn: 1,
      base: '/remote/.magic',
      mcp: [],
      revision: 2,
      runs: [],
      notices: [],
      workContext: {
        origin: { nodeId, nodeName: 'peer-1', dataLocation: '/remote/.magic', serviceInstance: svc, isRemote: true },
        workspace: ['/remote/ws'],
        projectRules: [],
      },
    })

    // 1) E-P0-4: reattach 时第一次 send(hello) 返回 false，第二次挂起无 welcome 触发超时，第三次成功恢复 online！
    let reattachOpenCount = 0
    let firstStreamRemote!: Link<Wire>
    let failedSendClosed = false
    let timedOutLinkClosed = false

    openStreamImpl = async () => {
      reattachOpenCount += 1
      if (reattachOpenCount === 1) {
        const [a, b] = localLinkPair<Wire, Wire>()
        firstStreamRemote = b
        b.onMessage((m) => { if (m.t === 'hello') b.send(makeWelcome(peer1Id, 'svc-p1')) })
        return { ok: true, streamId: 'st-1', link: a }
      }
      if (reattachOpenCount === 2) {
        // send(hello) 失败的链接
        let closed = false
        const closeHooks: ((err?: Error) => void)[] = []
        const badLink: Link<Wire> = {
          get closed() { return closed },
          send: () => false,
          onMessage: () => {},
          onClose(h) { closeHooks.push(h) },
          close() {
            if (closed) return
            closed = true
            failedSendClosed = true
            for (const h of closeHooks) h()
          },
        }
        return { ok: true, streamId: 'st-2', link: badLink }
      }
      if (reattachOpenCount === 3) {
        // send(hello) 成功但永不回 welcome → 触发 110ms welcome 超时
        const [a, b] = localLinkPair<Wire, Wire>()
        b.onClose(() => { timedOutLinkClosed = true })
        return { ok: true, streamId: 'st-3', link: a }
      }
      // 第 4 次正常恢复
      const [a, b] = localLinkPair<Wire, Wire>()
      b.onMessage((m) => { if (m.t === 'hello') b.send(makeWelcome(peer1Id, 'svc-p1')) })
      return { ok: true, streamId: `st-${reattachOpenCount}`, link: a }
    }

    const [clientEnd, gatewayEnd] = localLinkPair<ManagerToClient, ClientToManager>()
    const clientReceived: ManagerToClient[] = []
    clientEnd.onMessage((m) => clientReceived.push(m))

    const pre = await gateway.handlePreClientHello(gatewayEnd as unknown as Link<Wire>, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magic.home,
      nodeId: peer1Id,
    })
    expect(pre.action).toBe('remote-attached')

    // 主动断掉首条远端流 → 触发 reattach 链：attempt 1 send-fail → attempt 2 welcome-timeout → attempt 3 online!
    clientReceived.length = 0
    firstStreamRemote.close()
    await waitUntil(
      () => clientReceived.some((m) => m.t === 'target.status' && m.state === 'online'),
      'reattach recovered after send-fail and welcome-timeout',
      5_000,
    )
    expect(failedSendClosed).toBe(true)
    expect(timedOutLinkClosed).toBe(true)
    expect(reattachOpenCount).toBe(4)

    // 2) E-P1-2: peer 处于 reconnecting 且 enabled=true（在途重连拨号）→ waitForPeerOnline 等待进入 online，不 0ms 中止
    peerStates.set(peer2Id, { nodeId: peer2Id, name: 'peer-2', paired: true, state: 'reconnecting', enabled: true })
    openStreamImpl = async (nodeId) => {
      const [a, b] = localLinkPair<Wire, Wire>()
      b.onMessage((m) => { if (m.t === 'hello') b.send(makeWelcome(nodeId, 'svc-p2')) })
      return { ok: true, streamId: `st-p2-${crypto.randomUUID()}`, link: a }
    }
    setTimeout(() => {
      const onlinePeer: ClusterPeerStatus = { nodeId: peer2Id, name: 'peer-2', paired: true, state: 'online', enabled: true }
      peerStates.set(peer2Id, onlinePeer)
      for (const l of stateListeners) l(peer2Id, 'online', onlinePeer)
    }, 100)

    const [c2End, g2End] = localLinkPair<ManagerToClient, ClientToManager>()
    const c2Received: ManagerToClient[] = []
    c2End.onMessage((m) => c2Received.push(m))
    const pre2 = await gateway.handlePreClientHello(g2End as unknown as Link<Wire>, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magic.home,
      nodeId: peer2Id,
    })
    expect(pre2.action).toBe('remote-attached')
    expect(c2Received.some((m) => m.t === 'welcome' && m.refuse === undefined)).toBe(true)

    // 3) E-P1-3a: executeTargetSwitch 共享总截止时间（240ms）：validate(140ms) + openStream(140ms) 累加超限必中止且不提交
    if (pre2.action !== 'remote-attached') throw new Error('expected remote-attached')
    callRpcImpl = async (_nodeId, method, _params, timeoutMs) => {
      if (method === 'workspace.validate') {
        await Bun.sleep(140)
        return { ok: true, result: { ok: true, resolvedPath: '/remote/slow' } }
      }
      return { ok: false, code: 'TIMEOUT', error: `timeout:${timeoutMs}` }
    }
    let openedLinkClosedOnDeadline = false
    openStreamImpl = async (_nodeId, _kind, _init, timeoutMs) => {
      const wait = Math.min(140, timeoutMs ?? 140)
      await Bun.sleep(wait)
      if ((timeoutMs ?? 1000) <= 130) {
        return { ok: false, code: 'TIMEOUT', error: 'openStream timeout' }
      }
      const [a, b] = localLinkPair<Wire, Wire>()
      b.onClose(() => { openedLinkClosedOnDeadline = true })
      return { ok: true, streamId: 'st-late', link: a }
    }
    const swStart = Date.now()
    c2Received.length = 0
    await gateway.handleClientMessage(pre2.conn, {
      t: 'target.switch',
      requestId: 'sw-deadline',
      nodeId: peer1Id,
      workspace: '/remote/slow',
    })
    const swElapsed = Date.now() - swStart
    expect(swElapsed).toBeLessThan(600)
    const swReply = await waitUntil(
      () => c2Received.find((m): m is Extract<ManagerToClient, { t: 'target.switched' }> => m.t === 'target.switched' && m.requestId === 'sw-deadline'),
      'switch deadline reply',
    )
    expect(swReply.ok).toBe(false)
    expect(swReply.error).toContain('超时')
    void openedLinkClosedOnDeadline

    // 4) E-P1-3b: resolveAcrossPeers 单节点假死受 120ms 有界超时限制，不饿死健康节点
    callRpcImpl = async (nodeId, method, _params, timeoutMs) => {
      if (method !== 'session.resolve') return { ok: false, code: 'PEER_OFFLINE', error: 'no' }
      if (nodeId === peer1Id) {
        // 假死节点：按传入 timeoutMs 触发超时（验证 gateway 传入的是 ~120ms 而非 15s）
        expect(timeoutMs).toBeLessThanOrEqual(200)
        await Bun.sleep(timeoutMs ?? 120)
        return { ok: false, code: 'TIMEOUT', error: 'stalled peer' }
      }
      return {
        ok: true,
        result: {
          resolution: { status: 'matched', query: 'fast-sid', session: 'fast-sid', archived: false },
          at: 9999,
        },
      }
    }
    openStreamImpl = async (nodeId) => {
      const [a, b] = localLinkPair<Wire, Wire>()
      b.onMessage((m) => { if (m.t === 'hello') b.send(makeWelcome(nodeId, 'svc-fast')) })
      return { ok: true, streamId: 'st-fast', link: a }
    }
    const [c3End, g3End] = localLinkPair<ManagerToClient, ClientToManager>()
    const resolveStart = Date.now()
    const pre3 = await gateway.handlePreClientHello(g3End as unknown as Link<Wire>, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magic.home,
      session: 'fast-sid',
    })
    expect(Date.now() - resolveStart).toBeLessThan(1_000)
    expect(pre3.action).toBe('remote-attached')
    c3End.close()
    clientEnd.close()
    c2End.close()
  })

  test('E-P0-5：Remote→Local 切回零远端帧交错与严格因果帧序 + client.ts 忽略旧目标 target 帧并重置 runs/gen', async () => {
    // 1) Gateway 侧验证 Remote→Local 切换时，prevRemote 在本地 target(gen) 发出前已关闭静音，且帧序严格为 target.switched → target.context → target → runs
    const magic = makeTempMagic('p0-5-gw')
    const store = createRecordsStore({ dataDir: magic.base, workspace: [magic.home] })
    cleanups.push(() => store.close())

    const selfId = 'd'.repeat(64)
    const peerId = 'e'.repeat(64)
    let remoteServerLink!: Link<Wire>
    const connections = createClientConnections(() => {})
    const localContext: WorkContextSnapshot = {
      origin: { nodeId: selfId, nodeName: 'local', dataLocation: magic.base, serviceInstance: 'local-svc', isRemote: false },
      workspace: [magic.home],
      projectRules: [],
    }

    const mockCtx = {
      options: { magic },
      now: Date.now,
      stopped: false,
      store,
      connections,
      nodeName: 'local',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'local-svc', base: magic.base, nodeId: selfId },
      diagnosticLog: { write() {} },
      currentRevision: () => 5,
      runsView: () => [],
      detachForSwitch: () => {},
      async switchLocalTarget(
        conn: { readonly link: Link<Wire> },
        input: { readonly onBeforeAttach?: (ctx: WorkContextSnapshot) => void; readonly onAfterAttach?: (ctx: WorkContextSnapshot) => void },
      ) {
        // 模拟 buildWorkContextSnapshot 异步读取期间：prevRemote 仍存活，随后提交前才关闭 prevRemote
        await Bun.sleep(20)
        input.onBeforeAttach?.(localContext)
        // 在本地发出 target(gen) 前故意向已关闭的 prevRemote 注入远端帧，必须被彻底吞掉！
        remoteServerLink.send({ t: 'target', gen: 999, session: 'stale-remote-session' })
        remoteServerLink.send({ t: 'question.request', question: { kind: 'secret-auth', requestId: 'stale-q', command: 'sudo ls' } })
        conn.link.send({ t: 'target', gen: 7, session: null })
        input.onAfterAttach?.(localContext)
        return { ok: true as const, context: localContext }
      },
      cluster: {
        getSelfNodeId: () => selfId,
        getPeer: (id: ClusterNodeId) => id === peerId ? { nodeId: peerId, name: 'peer', paired: true, state: 'online' as const, enabled: true } : undefined,
        getProjection: () => ({ nodeId: selfId, listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [] }),
        onPeerState: () => () => {},
        onPeerConnectionReplaced: () => () => {},
        reconnectNow: async () => {},
      },
      router: {
        openStream: async () => {
          const [a, b] = localLinkPair<Wire, Wire>()
          remoteServerLink = b
          b.onMessage((m) => {
            if (m.t === 'hello') {
              b.send({
                t: 'welcome',
                identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'remote-svc', base: '/r/.magic', nodeId: peerId },
                conn: 1,
                base: '/r/.magic',
                mcp: [],
                revision: 9,
                runs: [],
                notices: [],
                workContext: {
                  origin: { nodeId: peerId, nodeName: 'peer', dataLocation: '/r/.magic', serviceInstance: 'remote-svc', isRemote: true },
                  workspace: ['/r/ws'],
                  projectRules: [],
                },
              })
            }
          })
          return { ok: true as const, streamId: 'st-p05', link: a }
        },
        callRpc: async () => ({ ok: false as const, code: 'PEER_OFFLINE' as const, error: 'unused' }),
      },
    } as unknown as ManagerContext

    const gateway = createClusterGateway(mockCtx)
    cleanups.push(() => gateway.close())

    const [clientEnd, gatewayEnd] = localLinkPair<ManagerToClient, ClientToManager>()
    const frames: ManagerToClient[] = []
    clientEnd.onMessage((m) => frames.push(m))

    const attached = await gateway.handlePreClientHello(gatewayEnd as unknown as Link<Wire>, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magic.home,
      nodeId: peerId,
    })
    if (attached.action !== 'remote-attached') throw new Error('expected remote-attached')

    frames.length = 0
    await gateway.handleClientMessage(attached.conn, { t: 'target.switch', requestId: 'r-local-1' })
    await Bun.sleep(20)

    const types = frames.map((f) => f.t)
    expect(types).toEqual(['target.switched', 'target.context', 'target', 'runs'])
    expect(frames.some((f) => f.t === 'question.request')).toBe(false)
    expect(frames.some((f) => f.t === 'target' && f.gen === 999)).toBe(false)
    clientEnd.close()

    // 2) client.ts 侧：在途旧目标 target 帧与流水线切换下，target.switched 仍正确清空 runRows/runRevision/gen/target 并通知 targetListeners
    const sockDir = mkdtempSync(join(tmpdir(), 'u143-p05-client-'))
    cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }))
    const sockPath = join(sockDir, 'mgr.sock')
    const localIdentity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'mock-entry',
      base: magic.base,
      nodeId: selfId,
    }
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: peerId, nodeName: 'peer', dataLocation: '/r/.magic', serviceInstance: 'r-svc', isRemote: true },
      workspace: ['/r/ws'],
      projectRules: [],
    }
    const server = Bun.listen({
      unix: sockPath,
      socket: socketHandlers((socket) => {
        const link = linkOf<ClientToManager>(socket)
        link.onMessage((msg) => {
          if (msg.t === 'hello') {
            link.send({
              t: 'welcome',
              identity: localIdentity,
              conn: 1,
              base: magic.base,
              mcp: [],
              revision: 10,
              runs: [{
                session: 'old-local-s',
                state: 'idle',
                since: 1,
                startedAt: 1,
                holds: false,
                workspace: [magic.home],
              }],
              notices: [],
              workContext: localContext,
            })
            link.send({ t: 'target', gen: 7, session: 'old-local-s' })
            return
          }
          if (msg.t === 'target.switch') {
            if (msg.nodeId === peerId) {
              // 模拟旧目标在途 target 帧抢先于 target.switched 到达
              link.send({ t: 'target', gen: 8, session: 'old-local-s' })
              link.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: remoteContext })
              link.send({ t: 'target.context', context: remoteContext })
              link.send({
                t: 'runs',
                revision: 1,
                rows: [{
                  session: 'remote-s',
                  state: 'running',
                  since: 2,
                  startedAt: 2,
                  holds: true,
                  workspace: ['/r/ws'],
                }],
              })
              return
            }
            link.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: localContext })
            link.send({ t: 'target.context', context: localContext })
            link.send({ t: 'target', gen: 11, session: null })
            link.send({ t: 'runs', revision: 12, rows: [] })
          }
        })
      }),
    })
    cleanups.push(() => server.stop(true))

    const client = (await connectManager(sockPath, { expectedIdentity: localIdentity }))!
    cleanups.push(() => client.close())
    await waitUntil(() => client.gen() === 7, 'initial target gen 7')
    expect(client.runs().map((r) => r.session)).toEqual(['old-local-s'])

    const targetNotifs: (string | null)[] = []
    client.onTarget((s) => targetNotifs.push(s))
    const runRevs: number[] = []
    client.onRuns((_rows, rev) => runRevs.push(rev))
    await Bun.sleep(10)
    targetNotifs.length = 0
    runRevs.length = 0

    // 切往远端：即便在途旧 target(gen=8) 到达，target.switched 仍重置 gen=null/target=null 并接收新目标 revision=1 的 runs！
    const sw1 = await client.switchTarget({ nodeId: peerId })
    expect(sw1.ok).toBe(true)
    expect(client.gen()).toBeNull()
    expect(targetNotifs).toContain(null)
    expect(client.runs().map((r) => r.session)).toEqual(['remote-s'])
    expect(runRevs).toContain(1)

    // 流水线并发两次切换：最终一致落在最后一次本地目标（gen=11, runs=[]）
    const [pA, pB] = await Promise.all([
      client.switchTarget({ nodeId: peerId }),
      client.switchTarget({}),
    ])
    expect(pA.ok).toBe(true)
    expect(pB.ok).toBe(true)
    expect(client.workContext?.origin.isRemote).toBe(false)
    expect(client.gen()).toBe(11)
    expect(client.runs()).toEqual([])
  })

  test('E-P0-6：>4 并发流分块与 >8 并发 RPC 分块排队无丢帧，且 >16 MiB 单重组与 >32 MiB 单对端累计内存上限立即拒收释放', async () => {
    const { clusterA, clusterB, nodeBId } = await createOnlineClusterPair('p0-6')
    const routerA = createClusterRouter({ cluster: clusterA, chunkTimeoutMs: 5_000 })
    const routerB = createClusterRouter({ cluster: clusterB, chunkTimeoutMs: 5_000 })
    cleanups.push(() => routerA.close(), () => routerB.close())

    // 1) 6 路并发 >256 KiB 流分块（超过接收上限 4）通过发送端信号量自动排队，全部完整送达零丢帧
    const receivedStreams = new Map<string, string>()
    routerB.registerStreamHandler('client', (_peer, streamId, link) => {
      link.onMessage((m) => {
        if (m.t === 'line') receivedStreams.set(streamId, m.text)
      })
      return { ok: true }
    })

    const streams = await Promise.all(Array.from({ length: 6 }, () => routerA.openStream(nodeBId, 'client')))
    for (const s of streams) expect(s.ok).toBe(true)
    const openedStreams = streams.filter((s): s is Extract<typeof s, { ok: true }> => s.ok)

    for (let i = 0; i < openedStreams.length; i += 1) {
      const payload = `STREAM-${i}-` + 'S'.repeat(420 * 1024)
      expect(openedStreams[i]!.link.send({ t: 'line', text: payload })).toBe(true)
    }
    await waitUntil(() => receivedStreams.size === 6, 'all 6 concurrent chunked streams delivered', 10_000)
    for (let i = 0; i < openedStreams.length; i += 1) {
      expect(receivedStreams.get(openedStreams[i]!.streamId)).toBe(`STREAM-${i}-` + 'S'.repeat(420 * 1024))
    }

    // 2) 10 路并发 >256 KiB RPC 响应（超过接收上限 8）排队全部成功
    routerB.registerRpcHandler('native.history', (_peer, params) => ({
      done: true,
      entries: [{ id: 1, kind: 'assistant', at: 1, content: { text: `RPC-${String(params['session'])}-` + 'R'.repeat(350 * 1024) } }],
      events: [],
    }))
    const rpcResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        routerA.callRpc<{ readonly entries: readonly { content: { text: string } }[] }>(
          nodeBId,
          'native.history',
          { session: `s-${idx}` },
        ),
      ),
    )
    for (let i = 0; i < 10; i += 1) {
      const res = rpcResults[i]!
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.result.entries[0]?.content.text).toBe(`RPC-s-${i}-` + 'R'.repeat(350 * 1024))
      }
    }

    // 3) 单条分块重组超过 16 MiB 立即拒收释放，且同流后续合法分块立即恢复交付
    const targetStream = openedStreams[0]!
    receivedStreams.delete(targetStream.streamId)
    const halfMbChunk = 'A'.repeat(512 * 1024)
    for (let i = 0; i < 34; i += 1) {
      clusterA.sendToPeer(nodeBId, {
        t: 'stream.chunk',
        streamId: targetStream.streamId,
        chunkId: 'oversized-stream-chunk',
        index: i,
        total: 34,
        data: halfMbChunk,
      })
    }
    await Bun.sleep(100)
    expect(receivedStreams.has(targetStream.streamId)).toBe(false)

    // 释放后立即可正常交付新消息（无残留占位）
    const okChunkJson = JSON.stringify({ t: 'line', text: 'recovered-after-oversize' })
    expect(clusterA.sendToPeer(nodeBId, {
      t: 'stream.chunk',
      streamId: targetStream.streamId,
      chunkId: 'ok-after-oversize',
      index: 0,
      total: 1,
      data: okChunkJson,
    })).toBe(true)
    await waitUntil(() => receivedStreams.get(targetStream.streamId) === 'recovered-after-oversize', 'stream recovered after oversize reject')

    // 4) 单对端累计分块缓冲超过 32 MiB（3 条流各塞 ~11.5 MiB）立即拒收释放
    const sA = openedStreams[1]!
    const sB = openedStreams[2]!
    const sC = openedStreams[3]!
    receivedStreams.delete(sC.streamId)
    for (let i = 0; i < 23; i += 1) {
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sA.streamId, chunkId: 'cap-a', index: i, total: 24, data: halfMbChunk })
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sB.streamId, chunkId: 'cap-b', index: i, total: 24, data: halfMbChunk })
    }
    for (let i = 0; i < 23; i += 1) {
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sC.streamId, chunkId: 'cap-c', index: i, total: 23, data: halfMbChunk })
    }
    await Bun.sleep(100)
    expect(receivedStreams.has(sC.streamId)).toBe(false)

    // 5) 超大 rpc.chunk（> 16 MiB）立即拒收释放并立刻以 INTERNAL 结束在途 RPC（不卡 15s 超时）
    let pendingRpcId: string | undefined
    const unsubB = clusterB.onPeerMessage((_peer, msg) => {
      if (msg.t === 'rpc.req' && msg.method === 'workspace.list' && msg.params['tag'] === 'oversized-rpc') {
        pendingRpcId = msg.id
      }
    })
    cleanups.push(unsubB)
    routerB.registerRpcHandler('workspace.list', async (_peer, params) => {
      if (params['tag'] === 'oversized-rpc') {
        await Bun.sleep(5_000)
      }
      return { workspaces: [] }
    })
    const rpcStart = Date.now()
    const oversizedRpcPromise = routerA.callRpc(nodeBId, 'workspace.list', { tag: 'oversized-rpc' }, 10_000)
    const capturedRpcId = await waitUntil(() => pendingRpcId, 'captured oversized rpc id')
    const nodeAId = clusterA.getSelfNodeId()!
    for (let i = 0; i < 34; i += 1) {
      clusterB.sendToPeer(nodeAId, {
        t: 'rpc.chunk',
        id: capturedRpcId,
        chunkId: 'oversized-rpc-chunk',
        index: i,
        total: 34,
        data: halfMbChunk,
      })
    }
    const oversizedRpcRes = await oversizedRpcPromise
    expect(oversizedRpcRes.ok).toBe(false)
    if (!oversizedRpcRes.ok) {
      expect(oversizedRpcRes.code).toBe('INTERNAL')
    }
    expect(Date.now() - rpcStart).toBeLessThan(3_000)
  })

  test('E-P1-1：DUPLICATE_CONNECTION 关闭唯一活跃出站连接时离开 online、通知投影并调度重连（不留僵尸 online）', async () => {
    const magicClient = makeTempMagic('p1-1-client')
    const magicServer = makeTempMagic('p1-1-server')
    const ensuredServer = await ensureClusterIdentity(magicServer)
    if (!ensuredServer.ok) throw new Error('ensureClusterIdentity failed')
    const serverIdentity = ensuredServer.network.identity!
    const serverNodeId = ensuredServer.nodeId

    const serverPort = reservePort()
    let connectionCount = 0
    const mockServer = Bun.serve<{ nonce: string }>({
      hostname: '127.0.0.1',
      port: serverPort,
      tls: {
        cert: certificatePemOf(serverIdentity.certificate),
        key: privateKeyPemOf(serverIdentity.privateKey),
      },
      fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname !== CLUSTER_PATH) return new Response('Not Found', { status: 404 })
        const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce } })) return undefined
        return new Response('Bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          connectionCount += 1
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t === 'hello') {
            const clientNodeId = (() => {
              const net = loadNetworkFile(magicClient)
              return net.ok ? net.nodeId! : ''
            })()
            const sig = signClusterHandshake(
              {
                direction: 'welcome',
                nonce: ws.data.nonce,
                expectedNodeId: clientNodeId,
                role: 'peer',
                publicKey: serverIdentity.publicKey,
                name: 'fake-peer',
                softwareVersion: SOFTWARE_VERSION,
                accessKey: null,
              },
              serverIdentity.privateKey,
            )
            ws.send(JSON.stringify({
              t: 'welcome',
              protocol: CLUSTER_PROTOCOL,
              nodeId: serverNodeId,
              publicKey: serverIdentity.publicKey,
              certificate: serverIdentity.certificate,
              name: 'fake-peer',
              softwareVersion: SOFTWARE_VERSION,
              signature: sig,
            }))
            if (connectionCount === 1) {
              // 首条认证连接刚进入 online 后即收到 DUPLICATE_CONNECTION，且无替代连接！
              setTimeout(() => {
                try {
                  ws.send(JSON.stringify({ t: 'error', code: 'DUPLICATE_CONNECTION' }))
                  ws.close(1000, 'duplicate-connection')
                } catch {}
              }, 30)
            }
          }
        },
      },
    })
    cleanups.push(() => mockServer.stop(true))

    const cluster = createClusterService({
      magic: magicClient,
      name: 'client-node',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => cluster.close())
    await cluster.start()

    const stateTrace: ClusterPeerConnectionState[] = []
    cluster.onPeerState((nodeId, state) => {
      if (nodeId === serverNodeId) stateTrace.push(state)
    })

    const importRes = await cluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: serverNodeId,
        publicKey: serverIdentity.publicKey,
        certificate: serverIdentity.certificate,
        accessKey: serverIdentity.accessKey,
        suggestedEndpoint: `127.0.0.1:${serverPort}`,
      },
    })
    expect(importRes.ok).toBe(true)

    // 验证经历 online → reconnecting（离开僵尸 online）→ 触发重连并再次 online！
    await waitUntil(() => connectionCount >= 2 && cluster.getPeer(serverNodeId)?.state === 'online', 'reconnected after DUPLICATE_CONNECTION')
    const firstOnlineIdx = stateTrace.indexOf('online')
    expect(firstOnlineIdx).toBeGreaterThanOrEqual(0)
    expect(stateTrace.slice(firstOnlineIdx + 1)).toContain('reconnecting')
  })

  test('E-P1-4 & E-P1-6：detachForSwitch 撤销本地问题并终结 !run.ready 预热件；resume<missing> 不复用空环境预热件；input.manage 保留 explicitWorkspace 与 localEnvironment', async () => {
    const magic = makeTempMagic('p1-4-6')
    const ws1 = join(magic.home, 'ws-1')
    const ws2 = join(magic.home, 'ws-2')
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })

    // 1) E-P1-4a: !run.ready 未就绪预热件在切换目标时必须被 cancel + kill（不丢弃 bye 泄漏子进程）
    const deferredLauncher = createControllableLauncher({ deferReady: true, unattachedBeforeReady: true })
    const paths1 = runPathsOf(magic, tmpdir())
    const started1 = await startManager({
      paths: paths1,
      launch: deferredLauncher.launcher,
      magic,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started1.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => { started1.manager.stop('test'); await started1.manager.waitUntilExit() })

    const c1 = (await connectManager(started1.manager.socketPath, {
      cwd: ws1,
      expectedIdentity: started1.manager.identity,
    }))!
    cleanups.push(() => c1.close())
    const prewarm = await waitUntil(() => deferredLauncher.spawns[0], 'prewarm spawned')
    expect(prewarm.cancelled).toBe(false)
    expect(prewarm.killed).toBe(false)

    // 未 ready 时直接 /target 切换本地工作区 → 触发 detachForSwitch 立即终止未就绪预热件
    const sw = await c1.switchTarget({ workspace: ws2 })
    expect(sw.ok).toBe(true)
    expect(prewarm.cancelled).toBe(true)
    expect(prewarm.killed).toBe(true)

    // 2) E-P1-4b: 存在挂起本地 secret-auth + choice-input 问题时，target.switch 必须向旧连接发 question.settled 且取消无人看管的 secret-auth
    const readyLauncher = createControllableLauncher()
    const magic2 = makeTempMagic('p1-4-q')
    const wsQ1 = join(magic2.home, 'ws-q1')
    const wsQ2 = join(magic2.home, 'ws-q2')
    mkdirSync(wsQ1, { recursive: true })
    mkdirSync(wsQ2, { recursive: true })
    const paths2 = runPathsOf(magic2, tmpdir())
    const started2 = await startManager({
      paths: paths2,
      launch: readyLauncher.launcher,
      magic: magic2,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started2.role !== 'manager') throw new Error('startManager 2 failed')
    cleanups.push(async () => { started2.manager.stop('test'); await started2.manager.waitUntilExit() })

    const c2 = (await connectManager(started2.manager.socketPath, {
      cwd: wsQ1,
      environment: { LOCAL_AUTH_ENV: 'present' },
      expectedIdentity: started2.manager.identity,
    }))!
    cleanups.push(() => c2.close())

    const questionEvents: { kind: string; id: string }[] = []
    c2.onQuestion((ev) => {
      questionEvents.push(ev.kind === 'request' ? { kind: 'request', id: ev.question.requestId } : { kind: 'settled', id: ev.requestId })
    })

    // 建立真实会话并在执行器上触发一个挂起 secret-auth 问题
    c2.send({ type: 'input.submit', text: 'start session', ref: 'q-1' })
    const exec1 = await waitUntil(() => readyLauncher.spawns[0], 'exec1 spawned')
    await waitUntil(() => exec1.session !== null, 'exec1 bound to session')
    exec1.executorLink.send({
      t: 'question.request',
      question: { kind: 'secret-auth', requestId: 'sudo-req-1', command: 'sudo whoami', session: exec1.session! },
    })
    await waitUntil(() => questionEvents.some((e) => e.kind === 'request' && e.id === 'sudo-req-1'), 'secret-auth received')

    // 同时在该会话上登记一个 pending choice-input（通过真实协作工作图待确认开工），验证切换目标时一并下发 question.settled
    const storeForChoice = createRecordsStore({ dataDir: magic2.base, workspace: [wsQ1] })
    cleanups.push(() => storeForChoice.close())
    const graphSession = exec1.session!
    const e1 = storeForChoice.serviceFor(graphSession).appendEntry({ kind: 'user', content: { text: 'plan' }, at: Date.now() })
    const coord = storeForChoice.collaboration.registerAgent({
      operationId: 'op-reg-choice',
      sessionId: graphSession,
      name: '协调者',
      role: 'origin',
      model: { choice: 'spell', provider: 'openai', model: 'gpt-5', protocol: 'responses', endpoint: 'https://example.invalid/v1' },
      at: Date.now(),
    })
    const createdCollab = storeForChoice.collaboration.openCollaboration(coord.agentId, {
      operationId: 'op-open-choice',
      origin: { sessionId: graphSession, entryId: e1 },
      at: Date.now(),
    })
    storeForChoice.workGraph.addNodes(createdCollab.collaborationId, [
      {
        nodeId: 'n1',
        scope: '验证任务',
        expects: '通过',
        dependsOn: [],
        tools: ['read'],
      },
    ])
    // 触发一次会话重选让 Manager 为该会话发出 choice-input 问题
    c2.send({ type: 'session.open', session: graphSession })
    const choiceReq = await waitUntil(
      () => questionEvents.find((e) => e.kind === 'request' && e.id.startsWith('graph-confirm:')),
      'choice-input received',
    )

    const swQ = await c2.switchTarget({ workspace: wsQ2 })
    expect(swQ.ok).toBe(true)
    await waitUntil(() => questionEvents.some((e) => e.kind === 'settled' && e.id === 'sudo-req-1'), 'secret-auth settled on switch')
    await waitUntil(() => questionEvents.some((e) => e.kind === 'settled' && e.id === choiceReq.id), 'choice-input settled on switch')
    await waitUntil(
      () => exec1.received.some((m) => m.t === 'question.answer' && m.answer.kind === 'secret-auth' && m.answer.requestId === 'sudo-req-1' && m.answer.cancelled === true),
      'unwatched secret-auth cancelled on executor',
    )

    // 3) E-P1-6a: resume <missing> 预热件以 {} 环境启动，首条 input.submit 带非空调用方 env 时不得复用 {} 预热件
    const cResume = (await connectManager(started2.manager.socketPath, {
      cwd: wsQ1,
      session: 'nonexistent-session-id',
      environment: { CALLER_ONLY_SECRET: 'from-cli-input' },
      expectedIdentity: started2.manager.identity,
    }))!
    cleanups.push(() => cResume.close())

    const spawnBefore = readyLauncher.spawns.length
    const emptyPrewarm = await waitUntil(
      () => readyLauncher.spawns.find((s, idx) => idx >= spawnBefore - 1 && s.session === null && Object.keys(s.request.environment).length === 0),
      'empty-env prewarm for missing resume',
    )
    expect(emptyPrewarm.request.environment['CALLER_ONLY_SECRET']).toBeUndefined()

    const countBeforeSubmit = readyLauncher.spawns.length
    cResume.send({ type: 'input.submit', text: 'first work after missing resume', ref: 'r-env-1' })
    const freshWithEnv = await waitUntil(
      () => readyLauncher.spawns.slice(countBeforeSubmit).find((s) => s.request.environment['CALLER_ONLY_SECRET'] === 'from-cli-input'),
      'fresh executor spawned with caller environment',
    )
    expect(freshWithEnv).toBeDefined()
    expect(emptyPrewarm.cancelled || emptyPrewarm.received.some((m) => m.t === 'bye')).toBe(true)

    // 4) E-P1-6b: input.manage(consume) 在无活执行器时保留 conn.explicitWorkspace 与 conn.localEnvironment
    const cManage = (await connectManager(started2.manager.socketPath, {
      cwd: wsQ1,
      workspace: wsQ2,
      environment: { RETRY_LOCAL_ENV: 'keep-me' },
      expectedIdentity: started2.manager.identity,
    }))!
    cleanups.push(() => cManage.close())

    const storeCheck = createRecordsStore({ dataDir: magic2.base, workspace: [wsQ2] })
    cleanups.push(() => storeCheck.close())
    storeCheck.createSession('retry-sess-1', Date.now())
    storeCheck.serviceFor('retry-sess-1').inputs.accept({ text: 'pending item', ref: 'ref-p1' }, Date.now())
    const row = storeCheck.serviceFor('retry-sess-1').inputs.get('ref-p1')!

    cManage.send({ type: 'session.open', session: 'retry-sess-1' })
    await Bun.sleep(40)
    const countBeforeManage = readyLauncher.spawns.length
    cManage.send({ type: 'input.manage', action: 'consume', ref: 'ref-p1', revision: row.revision })
    const retrySpawn = await waitUntil(
      () => readyLauncher.spawns.slice(countBeforeManage).find((s) => s.request.session === 'retry-sess-1'),
      'retry spawn from input.manage',
    )
    expect(retrySpawn.request.explicitWorkspace).toBe(realpathSync(wsQ2))
    expect(retrySpawn.request.environment['RETRY_LOCAL_ENV']).toBe('keep-me')
  })

  test('E-P1-5：remote-works 过期 token 结算不得清除新在途请求的 opening 锁', async () => {
    const peerId = 'f'.repeat(64)
    const peerOnline: ClusterPeerStatus = { nodeId: peerId, name: 'peer-f', paired: true, state: 'online', enabled: true }
    const stateListeners = new Set<(id: ClusterNodeId, s: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void>()
    const replacedListeners = new Set<(id: ClusterNodeId, peer: ClusterPeerStatus, epoch: number) => void>()

    const deferreds: Array<{ resolve: (v: { ok: true; streamId: string; link: Link<Wire> }) => void }> = []
    let openCalls = 0

    const mockCluster = {
      getProjection: () => ({ listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [] }),
      getPeer: (id: ClusterNodeId) => (id === peerId ? peerOnline : undefined),
      onPeerState(l: (id: ClusterNodeId, s: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void) {
        stateListeners.add(l)
        return () => stateListeners.delete(l)
      },
      onPeerConnectionReplaced(l: (id: ClusterNodeId, peer: ClusterPeerStatus, epoch: number) => void) {
        replacedListeners.add(l)
        return () => replacedListeners.delete(l)
      },
    } as unknown as ClusterService

    const mockRouter = {
      openStream: () => {
        openCalls += 1
        return new Promise<{ ok: true; streamId: string; link: Link<Wire> }>((resolve) => {
          deferreds.push({ resolve })
        })
      },
    } as unknown as ReturnType<typeof createClusterRouter>

    const agg = createRemoteWorksAggregator({
      cluster: mockCluster,
      router: mockRouter,
      onChanged: () => {},
    })
    cleanups.push(() => agg.close())

    // 1) online 触发 openStream #1
    for (const l of stateListeners) l(peerId, 'online', peerOnline)
    expect(openCalls).toBe(1)

    // 2) 连接同态替换触发 clearPeer + openStream #2
    for (const l of replacedListeners) l(peerId, peerOnline, 2)
    expect(openCalls).toBe(2)

    // 3) 过期的 openStream #1 晚到结算：必须关闭旧 link 且不得清空 opening 锁
    const [staleA, staleB] = localLinkPair<Wire, Wire>()
    let staleClosed = false
    staleB.onClose(() => { staleClosed = true })
    deferreds[0]!.resolve({ ok: true, streamId: 'old-1', link: staleA })
    await Bun.sleep(20)
    expect(staleClosed).toBe(true)

    // 4) 在 #2 仍在途时再次收到 online 通知：不得开启第 3 条重复流！
    for (const l of stateListeners) l(peerId, 'online', peerOnline)
    expect(openCalls).toBe(2)

    // 5) #2 结算后正常接入并接收投影
    const [freshA, freshB] = localLinkPair<Wire, Wire>()
    deferreds[1]!.resolve({ ok: true, streamId: 'new-2', link: freshA })
    await Bun.sleep(20)
    freshB.send({
      t: 'native.welcome',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: 'test', serviceInstance: 'svc-f2', base: '/f/.magic', nodeId: peerId },
      projection: { serviceInstance: 'svc-f2', revision: 1, accepting: true, works: [] },
    } as unknown as Wire)
    await waitUntil(() => agg.getPeerServiceInstance(peerId) === 'svc-f2', 'fresh observer stream attached')
  })

  test('E-P1-8：native.stop 校验 targetServiceInstance 不匹配直接返回 unconfirmed，匹配时转发给 Worker B', async () => {
    const magicA = makeTempMagic('p1-8-a')
    const magicB = makeTempMagic('p1-8-b')
    const wsB = join(magicB.home, 'ws-b')
    mkdirSync(wsB, { recursive: true })
    const portB = reservePort()

    const launcherA = createControllableLauncher()
    const launcherB = createControllableLauncher()
    const startedA = await startManager({
      paths: runPathsOf(magicA, tmpdir()),
      launch: launcherA.launcher,
      magic: magicA,
      nodeName: 'entry-a',
      stopGraceMs: 300,
      stopKillMs: 300,
      clusterTimings: FAST_TIMINGS,
    })
    const startedB = await startManager({
      paths: runPathsOf(magicB, tmpdir()),
      launch: launcherB.launcher,
      magic: magicB,
      nodeName: 'worker-b',
      stopGraceMs: 300,
      stopKillMs: 300,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedA.role !== 'manager' || startedB.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(
      async () => { startedA.manager.stop('test'); await startedA.manager.waitUntilExit() },
      async () => { startedB.manager.stop('test'); await startedB.manager.waitUntilExit() },
    )

    const obsB = await connectRawObserver(startedB.manager.socketPath, magicB, startedB.manager.identity)
    const obsA = await connectRawObserver(startedA.manager.socketPath, magicA, startedA.manager.identity)
    cleanups.push(() => obsA.close(), () => obsB.close())

    obsB.link.send({
      t: 'native.cluster.action',
      request: 'b-listen',
      serviceInstance: startedB.manager.identity.serviceInstance,
      action: { type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB },
    })
    await waitUntil(() => obsB.received.some((m) => m.t === 'native.cluster.result' && m.request === 'b-listen' && m.ok), 'B listen')

    obsB.link.send({
      t: 'native.cluster.action',
      request: 'b-inv',
      serviceInstance: startedB.manager.identity.serviceInstance,
      action: { type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` },
    })
    const invRes = await waitUntil(
      () => obsB.received.find((m): m is Extract<NativeResponse, { t: 'native.cluster.result' }> => m.t === 'native.cluster.result' && m.request === 'b-inv' && m.ok),
      'B invite',
    )

    obsA.link.send({
      t: 'native.cluster.action',
      request: 'a-imp',
      serviceInstance: startedA.manager.identity.serviceInstance,
      action: { type: 'invite.import', invite: invRes.encodedInvite! },
    })
    const impRes = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.cluster.result' }> => m.t === 'native.cluster.result' && m.request === 'a-imp' && m.ok),
      'A import',
    )
    const nodeBId = impRes.nodeId!

    // 在 Worker B 上创建一条运行中的会话并等 Entry A 聚合器同步其 serviceInstance
    const clientB = (await connectManager(startedB.manager.socketPath, {
      cwd: wsB,
      expectedIdentity: startedB.manager.identity,
    }))!
    cleanups.push(() => clientB.close())
    clientB.send({ type: 'input.submit', text: 'remote work for stop test', ref: 'stop-1' })
    const bExec = await waitUntil(() => launcherB.spawns.find((s) => s.session !== null), 'B work spawned')
    const remoteSid = bExec.session!

    const remoteWork = await waitUntil(() => {
      for (let i = obsA.received.length - 1; i >= 0; i -= 1) {
        const msg = obsA.received[i]!
        if (msg.t === 'native.projection' || msg.t === 'native.welcome') {
          const found = msg.projection.works.find((w) => w.session === remoteSid && w.origin?.nodeId === nodeBId && w.gen !== null)
          if (found) return found
        }
      }
      return undefined
    }, 'Entry A observed Worker B work')

    // 1) targetServiceInstance 不匹配 → 立即返回 unconfirmed，不终止 Worker B 的执行器！
    obsA.link.send({
      t: 'native.stop',
      request: 'stop-mismatch',
      serviceInstance: startedA.manager.identity.serviceInstance,
      targetServiceInstance: 'stale-worker-instance-id',
      nodeId: nodeBId,
      session: remoteSid,
      gen: remoteWork.gen!,
    })
    const mismatchRes = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'stop-mismatch'),
      'stop mismatch response',
    )
    expect(mismatchRes.phase).toBe('unconfirmed')
    expect(mismatchRes.note).toBe('远端工作所属 Engine 实例已变更，请刷新当前状态')
    expect(bExec.exited).toBe(false)

    // 2) targetServiceInstance 匹配 Worker B 真实 serviceInstance → 转发并成功停止
    obsA.link.send({
      t: 'native.stop',
      request: 'stop-match',
      serviceInstance: startedA.manager.identity.serviceInstance,
      targetServiceInstance: startedB.manager.identity.serviceInstance,
      nodeId: nodeBId,
      session: remoteSid,
      gen: remoteWork.gen!,
    })
    const matchRes = await waitUntil(
      () => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'stop-match' && m.phase !== 'accepted'),
      'stop match response',
    )
    expect(matchRes.phase).toBe('done')
    expect(bExec.exited).toBe(true)
  })
})
