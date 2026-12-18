import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import { CLUSTER_PATH, CLUSTER_PROTOCOL, NATIVE_PROTOCOL, SOFTWARE_VERSION, resolveMagicHome, type ClientToManager, type ClusterNodeId, type ClusterPeerConnectionState, type ClusterPeerStatus, type ClusterWireMessage, type ExecutorToManager, type KernelEvent, type MagicHome, type ManagerToClient, type ManagerToExecutor, type NativeResponse, type StopPhase, type Wire, type WorkContextSnapshot } from '@magic/protocol'
import { createRecordsStore } from '../../src/data/index.ts'
import {
  certificatePemOf,
  clusterDnsNameOf,
  ensureClusterIdentity,
  loadNetworkFile,
  privateKeyPemOf,
  signClusterHandshake,
} from '../../src/state/index.ts'
import { createClientConnections, createClusterGateway, createClusterRouter, createClusterService, createNativeServer, linkOf, runPathsOf, socketHandlers, softwareSource, startManager, wireOf, type ClusterSendPriority, type ClusterService, type ClusterServiceTimings, type Executor, type ExecutorLauncher, type ExecutorSpawn, type ExecutorSpawned, type Link } from '../../src/index.ts'
import { connectManager } from './support/test-client.ts'
import { installSettingsCommands } from '../../src/host/manager/commands-settings.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'

const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 30_000,
  pongTimeoutMs: 10_000,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-r3-${label}-`))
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

type FakeExecutorHandle = {
  readonly request: ExecutorSpawn
  readonly executorLink: Link<ManagerToExecutor>
  readonly received: ManagerToExecutor[]
  session: string | null
  cancelled: boolean
  killed: boolean
  exited: boolean
  emitReady(): void
  emitBound(session: string): void
  emitExit(reason?: string): void
}

function createControllableLauncher(opts?: {
  readonly deferReady?: boolean
  readonly deferBound?: boolean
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
      const handle: FakeExecutorHandle = {
        request,
        executorLink,
        received,
        session: request.session,
        cancelled: false,
        killed: false,
        exited: false,
        emitReady() {
          executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
          executorLink.send({ t: 'ready' })
        },
        emitBound(session: string) {
          handle.session = session
          executorLink.send({ t: 'bound', session })
        },
        emitExit(reason = 'stopped') {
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
          executorLink.send({
            t: 'snapshot',
            seq: msg.seq,
            snapshot: { watermark: 0, turnOpen: false, tools: [] },
          })
          return
        }
        if (msg.t === 'cmd') {
          if (msg.cmd.type === 'session.open') {
            handle.session = msg.cmd.session
            if (opts?.deferBound !== true) {
              executorLink.send({ t: 'bound', session: msg.cmd.session })
            }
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
        link: managerLink,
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

/** 构造两组身份并按字典序排序返回 [smaller, larger]，便于确定性测试双拨优选方向。 */
async function createOrderedIdentities(label: string) {
  const magic1 = makeTempMagic(`${label}-id1`)
  const magic2 = makeTempMagic(`${label}-id2`)
  const e1 = await ensureClusterIdentity(magic1)
  const e2 = await ensureClusterIdentity(magic2)
  if (!e1.ok || !e2.ok) throw new Error('ensureClusterIdentity failed')
  if (e1.nodeId.localeCompare(e2.nodeId) < 0) {
    return {
      smaller: { magic: magic1, nodeId: e1.nodeId, identity: e1.network.identity! },
      larger: { magic: magic2, nodeId: e2.nodeId, identity: e2.network.identity! },
    }
  }
  return {
    smaller: { magic: magic2, nodeId: e2.nodeId, identity: e2.network.identity! },
    larger: { magic: magic1, nodeId: e1.nodeId, identity: e1.network.identity! },
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // ignore test teardown noise
    }
  }
})

describe('U143 Round 3 盲审全量修复回归测试（3 P0 + 5 P1 + onWorkContext 元数据）', () => {
  test('R3-E-P0-1：认证前 DUPLICATE_CONNECTION 与 superseded-by-preferred-inbound 断线后均正常调度重连（不被 aborted=true 吞掉）', async () => {
    // 1) Pre-auth DUPLICATE_CONNECTION: 服务端收到 hello 后直接回 DUPLICATE_CONNECTION（不发 welcome）
    const magicClient = makeTempMagic('p0-1-client')
    const magicServer = makeTempMagic('p0-1-server')
    const ensuredServer = await ensureClusterIdentity(magicServer)
    if (!ensuredServer.ok) throw new Error('ensureClusterIdentity failed')
    const serverIdentity = ensuredServer.network.identity!
    const serverNodeId = ensuredServer.nodeId

    const serverPort = reservePort()
    let connectionCount = 0
    const mockServer = Bun.serve<{ nonce: string; connNo: number }>({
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
        connectionCount += 1
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce, connNo: connectionCount } })) {
          return undefined
        }
        return new Response('Bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t !== 'hello') return
          if (ws.data.connNo === 1) {
            // 认证前直接回 DUPLICATE_CONNECTION 并断开（无活跃连接）
            ws.send(JSON.stringify({ t: 'error', code: 'DUPLICATE_CONNECTION' }))
            ws.close(1000, 'duplicate-connection')
            return
          }
          const loaded = loadNetworkFile(magicClient)
          const clientNodeId = loaded.ok ? loaded.nodeId! : ''
          const sig = signClusterHandshake(
            {
              direction: 'welcome',
              nonce: ws.data.nonce,
              expectedNodeId: clientNodeId,
              role: 'peer',
              publicKey: serverIdentity.publicKey,
              name: 'server-peer',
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
            name: 'server-peer',
            softwareVersion: SOFTWARE_VERSION,
            signature: sig,
          }))
        },
      },
    })
    cleanups.push(() => mockServer.stop(true))

    const cluster = createClusterService({
      magic: magicClient,
      name: 'client-p0-1',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => cluster.close())
    await cluster.start()

    const stateTrace: ClusterPeerConnectionState[] = []
    cluster.onPeerState((nodeId, state) => {
      if (nodeId === serverNodeId) stateTrace.push(state)
    })

    const imported = await cluster.applyAction({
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
    expect(imported.ok).toBe(true)

    await waitUntil(
      () => connectionCount >= 2 && cluster.getPeer(serverNodeId)?.state === 'online',
      'pre-auth DUPLICATE_CONNECTION must schedule reconnect and come online',
    )
    expect(stateTrace).toContain('reconnecting')
    expect(stateTrace).not.toContain('attention')

    // 2) superseded-by-preferred-inbound：首选入站附着取消未认证出站拨号后若入站立刻断开，客户端仍能正常重连上线
    const { smaller, larger } = await createOrderedIdentities('p0-1-sup')
    const largerListenPort = reservePort()
    const smallerListenPort = reservePort()
    let smallerConnNo = 0
    let holdFirstOutbound = true
    let firstOutboundCloseReason: string | undefined
    let inboundWelcomed = false

    const smallerMock = Bun.serve<{ nonce: string; connNo: number }>({
      hostname: '127.0.0.1',
      port: smallerListenPort,
      tls: {
        cert: certificatePemOf(smaller.identity.certificate),
        key: privateKeyPemOf(smaller.identity.privateKey),
      },
      fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname !== CLUSTER_PATH) return new Response('Not Found', { status: 404 })
        const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
        smallerConnNo += 1
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce, connNo: smallerConnNo } })) {
          return undefined
        }
        return new Response('Bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        close(ws, _code, reason) {
          if (ws.data.connNo === 1) firstOutboundCloseReason = reason
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t !== 'hello') return
          if (holdFirstOutbound && ws.data.connNo === 1) {
            // 挂住第一次出站握手，等待 smaller 主动入站并立即断线
            return
          }
          const sig = signClusterHandshake(
            {
              direction: 'welcome',
              nonce: ws.data.nonce,
              expectedNodeId: larger.nodeId,
              role: 'peer',
              publicKey: smaller.identity.publicKey,
              name: 'smaller-peer',
              softwareVersion: SOFTWARE_VERSION,
              accessKey: null,
            },
            smaller.identity.privateKey,
          )
          ws.send(JSON.stringify({
            t: 'welcome',
            protocol: CLUSTER_PROTOCOL,
            nodeId: smaller.nodeId,
            publicKey: smaller.identity.publicKey,
            certificate: smaller.identity.certificate,
            name: 'smaller-peer',
            softwareVersion: SOFTWARE_VERSION,
            signature: sig,
          }))
        },
      },
    })
    cleanups.push(() => smallerMock.stop(true))

    const largerCluster = createClusterService({
      magic: larger.magic,
      name: 'larger-node',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => largerCluster.close())
    await largerCluster.start()
    await largerCluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: largerListenPort })
    const largerInvite = await largerCluster.applyAction({
      type: 'invite.export',
      suggestedEndpoint: `127.0.0.1:${largerListenPort}`,
    })
    if (!largerInvite.ok || !largerInvite.invite) throw new Error('export larger invite failed')

    // larger 主动拨号 smallerMock（第一次握手被挂住，处于未认证 outboundAttempt 状态）
    await largerCluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: smaller.nodeId,
        publicKey: smaller.identity.publicKey,
        certificate: smaller.identity.certificate,
        accessKey: smaller.identity.accessKey,
        suggestedEndpoint: `127.0.0.1:${smallerListenPort}`,
      },
    })
    await waitUntil(() => smallerConnNo >= 1, 'larger outbound attempt reached smallerMock')

    // smaller 主动入站拨号 larger（smaller.nodeId < larger.nodeId，将触发 superseded-by-preferred-inbound），收到 welcome 后立刻关闭
    const startedSupAt = Date.now()
    const inboundWs = new WebSocket(`wss://127.0.0.1:${largerListenPort}${CLUSTER_PATH}`, {
      protocols: [CLUSTER_PROTOCOL],
      tls: {
        ca: certificatePemOf(larger.identity.certificate),
        serverName: clusterDnsNameOf(larger.nodeId),
        rejectUnauthorized: true,
      },
    })
    cleanups.push(() => { try { inboundWs.close() } catch {} })
    inboundWs.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as ClusterWireMessage
      if (msg.t === 'challenge') {
        const sig = signClusterHandshake(
          {
            direction: 'hello',
            nonce: msg.nonce,
            expectedNodeId: larger.nodeId,
            role: 'peer',
            publicKey: smaller.identity.publicKey,
            name: 'smaller-peer',
            softwareVersion: SOFTWARE_VERSION,
            accessKey: largerInvite.invite!.accessKey,
          },
          smaller.identity.privateKey,
        )
        inboundWs.send(JSON.stringify({
          t: 'hello',
          protocol: CLUSTER_PROTOCOL,
          role: 'peer',
          expectedNodeId: larger.nodeId,
          publicKey: smaller.identity.publicKey,
          certificate: smaller.identity.certificate,
          name: 'smaller-peer',
          softwareVersion: SOFTWARE_VERSION,
          accessKey: largerInvite.invite!.accessKey,
          signature: sig,
        }))
      } else if (msg.t === 'welcome') {
        inboundWelcomed = true
        holdFirstOutbound = false
        inboundWs.close(1000, 'drop-after-welcome')
      }
    })

    await waitUntil(
      () => smallerConnNo >= 2 && largerCluster.getPeer(smaller.nodeId)?.state === 'online',
      'larger recovers via reconnect after superseded outbound + inbound drop',
    )
    expect(inboundWelcomed).toBe(true)
    expect(firstOutboundCloseReason).toBe('superseded-by-preferred-inbound')
    expect(Date.now() - startedSupAt).toBeLessThan(1_500)
    expect(largerCluster.getPeer(smaller.nodeId)?.state).toBe('online')
  })

  test('R3-E-P0-2a：commitOutboundPairing 异步落盘期间紧随 welcome 到达的 summary、业务帧（>64KiB）与 DUPLICATE_CONNECTION 均不触发 PROTOCOL_ERROR', async () => {
    // 1) welcome 后同 tick 立即推送 summary + stream.open + >64KiB stream.frame（确保按序回放且零 PROTOCOL_ERROR）
    const magicClient = makeTempMagic('p0-2a-client')
    const magicServer = makeTempMagic('p0-2a-server')
    const ensuredServer = await ensureClusterIdentity(magicServer)
    if (!ensuredServer.ok) throw new Error('ensureClusterIdentity failed')
    const serverIdentity = ensuredServer.network.identity!
    const serverNodeId = ensuredServer.nodeId

    const serverPort = reservePort()
    const clientErrorsReceived: ClusterWireMessage[] = []
    const largePayloadText = 'L'.repeat(80 * 1024) // > 64 KiB handshake frame cap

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
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t === 'error') {
            clientErrorsReceived.push(msg)
            return
          }
          if (msg.t !== 'hello') return
          const loaded = loadNetworkFile(magicClient)
          const clientNodeId = loaded.ok ? loaded.nodeId! : ''
          const sig = signClusterHandshake(
            {
              direction: 'welcome',
              nonce: ws.data.nonce,
              expectedNodeId: clientNodeId,
              role: 'peer',
              publicKey: serverIdentity.publicKey,
              name: 'fast-server',
              softwareVersion: SOFTWARE_VERSION,
              accessKey: null,
            },
            serverIdentity.privateKey,
          )
          // 同一个事件循环 tick 紧随 welcome 发出 summary、stream.open 与 >64KiB 业务帧！
          ws.send(JSON.stringify({
            t: 'welcome',
            protocol: CLUSTER_PROTOCOL,
            nodeId: serverNodeId,
            publicKey: serverIdentity.publicKey,
            certificate: serverIdentity.certificate,
            name: 'fast-server',
            softwareVersion: SOFTWARE_VERSION,
            signature: sig,
          }))
          ws.send(JSON.stringify({
            t: 'summary',
            summary: {
              nodeId: serverNodeId,
              name: 'fast-server-summary',
              dataLocation: '/remote/data',
              softwareVersion: SOFTWARE_VERSION,
              clusterProtocol: CLUSTER_PROTOCOL,
            },
          }))
          ws.send(JSON.stringify({
            t: 'stream.open',
            streamId: 'early-stream-1',
            kind: 'observer',
          }))
          ws.send(JSON.stringify({
            t: 'stream.frame',
            streamId: 'early-stream-1',
            payload: { t: 'line', text: largePayloadText },
          }))
        },
      },
    })
    cleanups.push(() => mockServer.stop(true))

    const cluster = createClusterService({
      magic: magicClient,
      name: 'client-p0-2a',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => cluster.close())
    await cluster.start()

    const receivedOrder: string[] = []
    cluster.onPeerMessage((nodeId, msg) => {
      if (nodeId !== serverNodeId) return
      if (msg.t === 'stream.open') receivedOrder.push(`open:${msg.streamId}`)
      if (msg.t === 'stream.frame') receivedOrder.push(`frame:${String((msg.payload as { text?: string }).text?.length)}`)
    })

    const imported = await cluster.applyAction({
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
    expect(imported.ok).toBe(true)

    await waitUntil(
      () =>
        cluster.getPeer(serverNodeId)?.state === 'online'
        && cluster.getPeer(serverNodeId)?.summary?.name === 'fast-server-summary'
        && receivedOrder.length === 2,
      'post-welcome buffered frames replayed cleanly after commitOutboundPairing',
    )
    expect(receivedOrder).toEqual(['open:early-stream-1', `frame:${largePayloadText.length}`])
    expect(clientErrorsReceived).toEqual([])
    expect(cluster.getPeer(serverNodeId)?.state).toBe('online')

    // 2) welcome 后同 tick 紧跟 DUPLICATE_CONNECTION：不报 PROTOCOL_ERROR，不锁 attention，自动重连上线
    const magicClient2 = makeTempMagic('p0-2a-dup-client')
    const magicServer2 = makeTempMagic('p0-2a-dup-server')
    const ensuredServer2 = await ensureClusterIdentity(magicServer2)
    if (!ensuredServer2.ok) throw new Error('ensureClusterIdentity 2 failed')
    const srvId2 = ensuredServer2.nodeId
    const srvIdent2 = ensuredServer2.network.identity!
    const port2 = reservePort()
    let conn2Count = 0
    const dupErrorsReceived: ClusterWireMessage[] = []

    const mockServer2 = Bun.serve<{ nonce: string; connNo: number }>({
      hostname: '127.0.0.1',
      port: port2,
      tls: {
        cert: certificatePemOf(srvIdent2.certificate),
        key: privateKeyPemOf(srvIdent2.privateKey),
      },
      fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname !== CLUSTER_PATH) return new Response('Not Found', { status: 404 })
        const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
        conn2Count += 1
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce, connNo: conn2Count } })) {
          return undefined
        }
        return new Response('Bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t === 'error') {
            dupErrorsReceived.push(msg)
            return
          }
          if (msg.t !== 'hello') return
          const loaded = loadNetworkFile(magicClient2)
          const clientNodeId = loaded.ok ? loaded.nodeId! : ''
          const sig = signClusterHandshake(
            {
              direction: 'welcome',
              nonce: ws.data.nonce,
              expectedNodeId: clientNodeId,
              role: 'peer',
              publicKey: srvIdent2.publicKey,
              name: 'dup-server',
              softwareVersion: SOFTWARE_VERSION,
              accessKey: null,
            },
            srvIdent2.privateKey,
          )
          ws.send(JSON.stringify({
            t: 'welcome',
            protocol: CLUSTER_PROTOCOL,
            nodeId: srvId2,
            publicKey: srvIdent2.publicKey,
            certificate: srvIdent2.certificate,
            name: 'dup-server',
            softwareVersion: SOFTWARE_VERSION,
            signature: sig,
          }))
          if (ws.data.connNo === 1) {
            ws.send(JSON.stringify({ t: 'error', code: 'DUPLICATE_CONNECTION' }))
            ws.close(1000, 'duplicate-connection')
          }
        },
      },
    })
    cleanups.push(() => mockServer2.stop(true))

    const cluster2 = createClusterService({
      magic: magicClient2,
      name: 'client-p0-2a-dup',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => cluster2.close())
    await cluster2.start()

    await cluster2.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: srvId2,
        publicKey: srvIdent2.publicKey,
        certificate: srvIdent2.certificate,
        accessKey: srvIdent2.accessKey,
        suggestedEndpoint: `127.0.0.1:${port2}`,
      },
    })

    await waitUntil(
      () => conn2Count >= 2 && cluster2.getPeer(srvId2)?.state === 'online',
      'post-welcome DUPLICATE_CONNECTION recovers via reconnect without PROTOCOL_ERROR',
    )
    expect(dupErrorsReceived).toEqual([])
    expect(cluster2.getPeer(srvId2)?.state).toBe('online')
  })

  test('R3-E-P0-2b：失败的出站拨号（致命 AUTH_FAILED 或 TLS 失败）绝不覆盖已在线入站 peer.activeConn 的 online 状态', async () => {
    // smaller 主动拨号到 roguePort（被挂起），同时 larger 主动入站到 smaller 使 smaller.peers[larger] 先进入 online（入站）。
    // 因 smaller.nodeId < larger.nodeId，入站附着不会取消 smaller 的未认证出站拨号；随后 roguePort 发送 AUTH_FAILED 关闭出站连接。
    // smaller 的 peer 状态必须保持 online（绝不被覆写成 attention / offline / reconnecting）！
    const { smaller, larger } = await createOrderedIdentities('p0-2b')
    const smallerPort = reservePort()
    const roguePort = reservePort()
    let failOutboundNow: (() => void) | undefined

    const rogueServer = Bun.serve<{ nonce: string }>({
      hostname: '127.0.0.1',
      port: roguePort,
      tls: {
        cert: certificatePemOf(larger.identity.certificate),
        key: privateKeyPemOf(larger.identity.privateKey),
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
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t === 'hello') {
            failOutboundNow = () => {
              ws.send(JSON.stringify({ t: 'error', code: 'AUTH_FAILED' }))
              ws.close(1008, 'AUTH_FAILED')
            }
          }
        },
      },
    })
    cleanups.push(() => rogueServer.stop(true))

    const smallerCluster = createClusterService({
      magic: smaller.magic,
      name: 'smaller-entry',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    const largerCluster = createClusterService({
      magic: larger.magic,
      name: 'larger-peer',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => smallerCluster.close(), () => largerCluster.close())
    await smallerCluster.start()
    await largerCluster.start()
    await smallerCluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: smallerPort })
    const inviteFromSmaller = await smallerCluster.applyAction({
      type: 'invite.export',
      suggestedEndpoint: `127.0.0.1:${smallerPort}`,
    })
    if (!inviteFromSmaller.ok || !inviteFromSmaller.encodedInvite) throw new Error('export smaller invite failed')

    // smaller 先拨号 roguePort（拿到 hello 后挂起不回）
    await smallerCluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: larger.nodeId,
        publicKey: larger.identity.publicKey,
        certificate: larger.identity.certificate,
        accessKey: larger.identity.accessKey,
        suggestedEndpoint: `127.0.0.1:${roguePort}`,
      },
    })
    await waitUntil(() => failOutboundNow !== undefined, 'smaller outbound hello arrived at rogueServer')

    // larger 反向入站连接到 smaller → smaller 侧 peer.activeConn 成为在线入站连接
    await largerCluster.applyAction({ type: 'invite.import', invite: inviteFromSmaller.encodedInvite })
    await waitUntil(() => smallerCluster.getPeer(larger.nodeId)?.state === 'online', 'inbound activeConn online on smaller')
    expect(smallerCluster.getPeer(larger.nodeId)?.direction).toBe('inbound')

    // 现在让挂起的出站拨号以致命 AUTH_FAILED 关闭
    failOutboundNow!()
    await Bun.sleep(100)

    const peerAfter = smallerCluster.getPeer(larger.nodeId)
    expect(peerAfter?.state).toBe('online')
    expect(peerAfter?.direction).toBe('inbound')
    expect(peerAfter?.lastError).toBeUndefined()

    // 2) TLS 失败版本：通过可控 TCP 转发器在入站上线后再放通到错误证书服务端，TLS 失败绝不覆写已在线入站连接
    const { smaller: s2, larger: l2 } = await createOrderedIdentities('p0-2b-tls')
    const wrongCertMagic = makeTempMagic('p0-2b-wrong-cert')
    const wrongCert = await ensureClusterIdentity(wrongCertMagic)
    if (!wrongCert.ok) throw new Error('wrongCert identity failed')
    const s2Port = reservePort()
    const wrongTlsPort = reservePort()
    const gatePort = reservePort()

    const wrongTlsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: wrongTlsPort,
      tls: {
        cert: certificatePemOf(wrongCert.network.identity!.certificate),
        key: privateKeyPemOf(wrongCert.network.identity!.privateKey),
      },
      fetch() {
        return new Response('wrong-cert', { status: 400 })
      },
    })
    cleanups.push(() => wrongTlsServer.stop(true))

    let releaseTlsGate: (() => void) | undefined
    const pendingClientSockets = new Set<Socket<{ upstream?: Socket<unknown>; chunks: Uint8Array[]; closed: boolean }>>()
    const gateListener: TCPSocketListener<{ upstream?: Socket<unknown>; chunks: Uint8Array[]; closed: boolean }> = Bun.listen({
      hostname: '127.0.0.1',
      port: gatePort,
      socket: {
        open(client) {
          client.data = { chunks: [], closed: false }
          pendingClientSockets.add(client)
          if (releaseTlsGate === undefined) {
            releaseTlsGate = () => {
              for (const sock of [...pendingClientSockets]) {
                if (sock.data.closed) continue
                void Bun.connect({
                  hostname: '127.0.0.1',
                  port: wrongTlsPort,
                  socket: {
                    open(up) {
                      if (sock.data.closed) { up.terminate(); return }
                      sock.data.upstream = up
                      for (const c of sock.data.chunks) up.write(c)
                      sock.data.chunks = []
                    },
                    data(_u, bytes) { if (!sock.data.closed) sock.write(bytes) },
                    close() { if (!sock.data.closed) { sock.data.closed = true; sock.end() } },
                    error() { if (!sock.data.closed) { sock.data.closed = true; sock.terminate() } },
                  },
                })
              }
            }
          }
        },
        data(client, bytes) {
          if (client.data.closed) return
          if (client.data.upstream !== undefined) client.data.upstream.write(bytes)
          else client.data.chunks.push(new Uint8Array(bytes))
        },
        close(client) {
          client.data.closed = true
          pendingClientSockets.delete(client)
          client.data.upstream?.end()
        },
        error(client) {
          client.data.closed = true
          pendingClientSockets.delete(client)
          client.data.upstream?.terminate()
        },
      },
    })
    cleanups.push(() => {
      for (const s of [...pendingClientSockets]) { try { s.terminate() } catch {} }
      gateListener.stop(true)
    })

    const s2Cluster = createClusterService({
      magic: s2.magic,
      name: 's2-tls',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    const l2Cluster = createClusterService({
      magic: l2.magic,
      name: 'l2-tls',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => s2Cluster.close(), () => l2Cluster.close())
    await s2Cluster.start()
    await l2Cluster.start()
    await s2Cluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: s2Port })
    const s2Invite = await s2Cluster.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${s2Port}` })
    if (!s2Invite.ok || !s2Invite.encodedInvite) throw new Error('s2 invite failed')

    // s2 出站连接被 gatePort 暂扣，等待 l2 反向入站上线后再放行到错误证书 TLS 服务
    await s2Cluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: l2.nodeId,
        publicKey: l2.identity.publicKey,
        certificate: l2.identity.certificate,
        accessKey: l2.identity.accessKey,
        suggestedEndpoint: `127.0.0.1:${gatePort}`,
      },
    })
    await waitUntil(() => releaseTlsGate !== undefined, 's2 outbound TCP reached TLS gate')

    await l2Cluster.applyAction({ type: 'invite.import', invite: s2Invite.encodedInvite })
    await waitUntil(() => s2Cluster.getPeer(l2.nodeId)?.state === 'online', 'l2 inbound activeConn online on s2')

    // 放行被暂扣的出站连接到错误证书服务端触发 TLS 钉扎失败
    releaseTlsGate!()
    await Bun.sleep(150)

    const s2PeerAfter = s2Cluster.getPeer(l2.nodeId)
    expect(s2PeerAfter?.state).toBe('online')
    expect(s2PeerAfter?.direction).toBe('inbound')
    expect(s2PeerAfter?.lastError).toBeUndefined()
  })

  test('R3-E-P0-3：await waitUntilReady(warm) 期间切换本地/远端目标，fallthrough spawn 使用原工作区/环境且绝不劫持连接；无切换崩溃时仍正常绑定', async () => {
    // 1) 本地 /target 切换期间 warm 死亡触发 fallthrough spawn
    const magicLocal = makeTempMagic('p0-3-local')
    const wsA = join(magicLocal.home, 'ws-a')
    const wsB = join(magicLocal.home, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    const realWsA = realpathSync(wsA)
    const realWsB = realpathSync(wsB)

    const launcherLocal = createControllableLauncher({ deferReady: true, exitOnCancel: true })
    const startedLocal = await startManager({
      paths: runPathsOf(magicLocal, tmpdir()),
      launch: launcherLocal.launcher,
      magic: magicLocal,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedLocal.role !== 'manager') throw new Error('startManager local failed')
    cleanups.push(async () => { startedLocal.manager.stop('test'); await startedLocal.manager.waitUntilExit() })

    const client = (await connectManager(startedLocal.manager.socketPath, {
      cwd: wsA,
      workspace: wsA,
      environment: { R3_ORIGIN_MARKER: 'from-wsA' },
      expectedIdentity: startedLocal.manager.identity,
    }))!
    cleanups.push(() => client.close())
    const receivedEvents: KernelEvent[] = []
    client.onEvent((ev) => receivedEvents.push(ev))

    const warmA = await waitUntil(() => launcherLocal.spawns[0], 'warmA spawned')
    expect(warmA.request.session).toBeNull()

    // 在 warmA 尚未 ready 时发出 input.submit（进入 await waitUntilReady(warmA)）
    client.send({ type: 'input.submit', text: 'run in wsA', ref: 'r3-p0-3-a' })
    await Bun.sleep(20)

    // 紧接着切换本地工作区到 wsB（detachForSwitch 会 cancel+exit warmA 并起新预热件 warmB）
    const swLocal = await client.switchTarget({ workspace: wsB })
    expect(swLocal.ok).toBe(true)

    const fallthrough = await waitUntil(
      () => launcherLocal.spawns.find((s) => s.request.session !== null),
      'fallthrough spawn created for wsA session',
    )
    const warmB = await waitUntil(
      () => launcherLocal.spawns.find((s) => s !== warmA && s.request.session === null),
      'warmB prewarm created for wsB',
    )

    // fallthrough 必须使用捕获的原 wsA 与原环境，而不是被切后的 wsB！
    expect(realpathSync(fallthrough.request.cwd)).toBe(realWsA)
    expect(fallthrough.request.explicitWorkspace ? realpathSync(fallthrough.request.explicitWorkspace) : undefined).toBe(realWsA)
    expect(fallthrough.request.environment['R3_ORIGIN_MARKER']).toBe('from-wsA')

    // 客户端仍稳稳留在 wsB（绑定的是 warmB，而非 fallthrough）
    expect(client.workContext?.workspace[0]).toBe(realWsB)
    expect(client.gen()).toBe(warmB.request.gen)
    expect(client.gen()).not.toBe(fallthrough.request.gen)

    // 让 fallthrough 就绪并发一条事件，验证不会泄露/劫持到已切至 wsB 的客户端
    fallthrough.emitReady()
    fallthrough.executorLink.send({
      t: 'ev',
      event: {
        id: 99,
        session: fallthrough.request.session!,
        turn: 1,
        at: Date.now(),
        kind: 'line' as never,
        data: {} as never,
      },
    })
    await Bun.sleep(40)
    expect(client.gen()).toBe(warmB.request.gen)
    expect(receivedEvents.some((e) => e.session === fallthrough.request.session)).toBe(false)

    // 2) 远端 /target 切换期间 warm 死亡触发 fallthrough spawn：绝不把远端连接劫持回本地
    const magicEntry = makeTempMagic('p0-3-entry')
    const magicWorker = makeTempMagic('p0-3-worker')
    const entryWs = join(magicEntry.home, 'entry-ws')
    const workerWs = join(magicWorker.home, 'worker-ws')
    mkdirSync(entryWs, { recursive: true })
    mkdirSync(workerWs, { recursive: true })
    const realEntryWs = realpathSync(entryWs)
    const realWorkerWs = realpathSync(workerWs)

    const entryLauncher = createControllableLauncher({ deferReady: true, exitOnCancel: true })
    const workerLauncher = createControllableLauncher()
    const workerPort = reservePort()
    const startedEntry = await startManager({
      paths: runPathsOf(magicEntry, tmpdir()),
      launch: entryLauncher.launcher,
      magic: magicEntry,
      nodeName: 'Entry-P03',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    const startedWorker = await startManager({
      paths: runPathsOf(magicWorker, tmpdir()),
      launch: workerLauncher.launcher,
      magic: magicWorker,
      nodeName: 'Worker-P03',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedEntry.role !== 'manager' || startedWorker.role !== 'manager') throw new Error('startManager pair failed')
    cleanups.push(
      async () => { startedEntry.manager.stop('test'); await startedEntry.manager.waitUntilExit() },
      async () => { startedWorker.manager.stop('test'); await startedWorker.manager.waitUntilExit() },
    )

    // 通过 UDS client 完成两节点配对
    const adminW = (await connectManager(startedWorker.manager.socketPath, {
      cwd: workerWs,
      expectedIdentity: startedWorker.manager.identity,
    }))!
    const adminE = (await connectManager(startedEntry.manager.socketPath, {
      cwd: entryWs,
      expectedIdentity: startedEntry.manager.identity,
    }))!
    cleanups.push(() => adminW.close(), () => adminE.close())
    const wResults: { requestId: string; ok: boolean; encodedInvite?: string }[] = []
    adminW.onClusterResult((r) => wResults.push(r))
    const eResults: { requestId: string; ok: boolean; nodeId?: string }[] = []
    adminE.onClusterResult((r) => eResults.push(r))
    const listenReq = adminW.clusterAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: workerPort })
    await waitUntil(() => wResults.find((r) => r.requestId === listenReq)?.ok, 'worker listening')
    const expReq = adminW.clusterAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${workerPort}` })
    const expRes = await waitUntil(() => wResults.find((r) => r.requestId === expReq), 'worker invite exported')
    const impReq = adminE.clusterAction({ type: 'invite.import', invite: expRes.encodedInvite! })
    const impRes = await waitUntil(() => eResults.find((r) => r.requestId === impReq), 'entry imported invite')
    const workerNodeId = impRes.nodeId!
    await waitUntil(
      () => {
        adminE.readCluster()
        return startedEntry.manager.identity.nodeId !== undefined
      },
      'entry ready',
    )
    let workerOnline = false
    adminE.onClusterState((c) => {
      if (c.peers.some((p) => p.nodeId === workerNodeId && p.state === 'online')) workerOnline = true
    })
    adminE.readCluster()
    await waitUntil(() => workerOnline, 'entry->worker online')

    const cRemoteTest = (await connectManager(startedEntry.manager.socketPath, {
      cwd: entryWs,
      workspace: entryWs,
      environment: { R3_REMOTE_TEST_ENV: 'local-only' },
      expectedIdentity: startedEntry.manager.identity,
    }))!
    cleanups.push(() => cRemoteTest.close())
    const entryWarm = await waitUntil(() => entryLauncher.spawns.at(-1), 'entry warm spawned')
    expect(entryWarm.request.session).toBeNull()

    cRemoteTest.send({ type: 'input.submit', text: 'local prompt before remote switch', ref: 'r3-p0-3-r' })
    await Bun.sleep(20)
    const swRemote = await cRemoteTest.switchTarget({ nodeId: workerNodeId, workspace: workerWs })
    expect(swRemote.ok).toBe(true)

    const localFallthrough = await waitUntil(
      () => entryLauncher.spawns.find((s) => s.request.session !== null),
      'local fallthrough spawn after remote switch',
    )
    expect(realpathSync(localFallthrough.request.cwd)).toBe(realEntryWs)
    expect(localFallthrough.request.environment['R3_REMOTE_TEST_ENV']).toBe('local-only')
    expect(cRemoteTest.workContext?.origin.isRemote).toBe(true)
    expect(cRemoteTest.workContext?.origin.nodeId).toBe(workerNodeId)
    expect(cRemoteTest.workContext?.workspace[0]).toBe(realWorkerWs)

    // 3) 对照组：没有切换目标，仅 warm 自身在启动期崩溃 → fallthrough spawn 仍正常绑定到客户端
    const magicCrash = makeTempMagic('p0-3-crash')
    const wsCrash = join(magicCrash.home, 'ws-crash')
    mkdirSync(wsCrash, { recursive: true })
    const crashLauncher = createControllableLauncher({ deferReady: true })
    const startedCrash = await startManager({
      paths: runPathsOf(magicCrash, tmpdir()),
      launch: crashLauncher.launcher,
      magic: magicCrash,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedCrash.role !== 'manager') throw new Error('startManager crash failed')
    cleanups.push(async () => { startedCrash.manager.stop('test'); await startedCrash.manager.waitUntilExit() })
    const cCrash = (await connectManager(startedCrash.manager.socketPath, {
      cwd: wsCrash,
      expectedIdentity: startedCrash.manager.identity,
    }))!
    cleanups.push(() => cCrash.close())
    const crashingWarm = await waitUntil(() => crashLauncher.spawns[0], 'crashingWarm spawned')
    cCrash.send({ type: 'input.submit', text: 'recover on warm crash', ref: 'r3-p0-3-crash' })
    await Bun.sleep(20)
    crashingWarm.emitExit('startup-crash')

    const recovered = await waitUntil(
      () => crashLauncher.spawns.find((s) => s !== crashingWarm && s.request.session !== null),
      'recovered spawn after warm crash',
    )
    await waitUntil(() => cCrash.gen() === recovered.request.gen, 'client bound to recovered spawn on normal crash')
    expect(cCrash.gen()).toBe(recovered.request.gen)
  })

  test('R3-E-P1-1：enqueueNormalFrame（最多 6 次重试）与 enqueueStreamClose（剩余截止时间窗口重试）在多等待者竞争下不静默丢帧', async () => {
    const peerId = 'peer-p1-1'
    const sentFrames: ClusterWireMessage[] = []
    let frameFailRemaining = 5 // 1 次同步快路径 + 1 次入队首试 + 3 次 drain 唤醒被抢占，第 4 次 waitForPeerCapacity 后成功
    let closeFailRemaining = 4 // 1 次同步快路径 + 1 次入队首试 + 2 次 drain 唤醒被抢占，第 3 次 waitForPeerCapacity 后成功
    let frameWaitCalls = 0
    const closeWaitTimeouts: number[] = []
    let onMsgListener: ((nodeId: ClusterNodeId, msg: ClusterWireMessage) => void) | undefined

    const peerStatus: ClusterPeerStatus = {
      nodeId: peerId,
      name: 'peer',
      paired: true,
      state: 'online',
      enabled: true,
    }
    const mockCluster: ClusterService = {
      async start() {},
      async reload() {},
      getProjection: () => ({ listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [peerStatus] }),
      getSelfNodeId: () => 'self-p1-1',
      getPeer: (id) => (id === peerId ? peerStatus : undefined),
      getPeerConnEpoch: () => 1,
      subscribe: () => () => {},
      sendToPeer(_nodeId, msg) {
        if (msg.t === 'stream.open') {
          queueMicrotask(() => {
            onMsgListener?.(peerId, { t: 'stream.opened', streamId: msg.streamId, ok: true })
          })
          return true
        }
        if (msg.t === 'stream.frame') {
          if (frameFailRemaining > 0) {
            frameFailRemaining -= 1
            return false
          }
          sentFrames.push(msg)
          return true
        }
        if (msg.t === 'stream.close') {
          if (closeFailRemaining > 0) {
            closeFailRemaining -= 1
            return false
          }
          sentFrames.push(msg)
          return true
        }
        sentFrames.push(msg)
        return true
      },
      async waitForPeerCapacity(_nodeId, _neededBytes, _priority?: ClusterSendPriority, timeoutMs?: number) {
        if (timeoutMs !== undefined) {
          closeWaitTimeouts.push(timeoutMs)
        } else {
          frameWaitCalls += 1
        }
        await Bun.sleep(10)
        return true
      },
      onPeerMessage(listener) {
        onMsgListener = listener
        return () => { onMsgListener = undefined }
      },
      onPeerState: () => () => {},
      onPeerConnectionReplaced: () => () => {},
      applyAction: async () => ({ ok: false, error: 'unused', projection: { listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [] } }),
      reconnectNow: async () => {},
      close: async () => {},
    }

    const router = createClusterRouter({ cluster: mockCluster })
    cleanups.push(() => router.close())

    const opened = await router.openStream(peerId, 'client')
    if (!opened.ok) throw new Error('openStream failed')

    expect(opened.link.send({ t: 'line', text: 'must-not-drop' })).toBe(true)
    await waitUntil(
      () => sentFrames.some((f) => f.t === 'stream.frame' && (f.payload as { text?: string }).text === 'must-not-drop'),
      'stream.frame retried across multiple drain wakeups',
    )
    expect(frameWaitCalls).toBe(4)

    // 关闭流：stream.close 也经过多轮剩余截止时间重试并成功发出
    opened.link.close()
    await waitUntil(
      () => sentFrames.some((f) => f.t === 'stream.close' && f.streamId === opened.streamId),
      'stream.close retried across multiple drain wakeups',
    )
    expect(closeWaitTimeouts.length).toBe(3)
    expect(closeWaitTimeouts[0]!).toBeLessThanOrEqual(10_000)
    expect(closeWaitTimeouts[1]!).toBeLessThanOrEqual(closeWaitTimeouts[0]!)
    expect(closeWaitTimeouts[2]!).toBeLessThanOrEqual(closeWaitTimeouts[1]!)
  })

  test('R3-E-P1-2：本地 native.stop 携带 nodeId/targetServiceInstance 时幂等重试成功且本地 targetServiceInstance 不匹配直接返回 unconfirmed', async () => {
    const magic = makeTempMagic('p1-2-native')
    const store = createRecordsStore({ dataDir: magic.base, workspace: [magic.home] })
    cleanups.push(() => store.close())

    let stopInvocations = 0
    let finishStop: ((phase: StopPhase, note?: string) => void) | undefined
    const localNodeId = 'node-local-p1-2'
    const currentInstance = 'svc-current-p1-2'
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: currentInstance,
      base: magic.base,
      nodeId: localNodeId,
    }

    const native = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [],
      sessions: async () => [],
      manage: (item) => ({ ok: true, session: item.session, action: item.action }),
      stop(_session, _gen, report) {
        stopInvocations += 1
        report('accepted')
        finishStop = report
      },
    })
    cleanups.push(() => native.close())

    const [clientLink, serverLink] = localLinkPair<NativeResponse, Wire>()
    const received: NativeResponse[] = []
    clientLink.onMessage((m) => received.push(m))
    serverLink.onMessage((m) => { native.receive(serverLink, m) })

    // 完成 observer 握手
    clientLink.send({
      t: 'hello',
      role: 'observer',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: identity.source,
      base: magic.base,
    } as unknown as Wire)
    await waitUntil(() => received.some((m) => m.t === 'native.welcome'), 'observer welcomed')

    // 1) 本地分支 targetServiceInstance 不匹配（带本机 nodeId 与不带 nodeId 两种场景）均直接返回 unconfirmed 且不调用 options.stop
    clientLink.send({
      t: 'native.stop',
      request: 'stop-mismatch-with-node',
      serviceInstance: currentInstance,
      session: 's-local-1',
      gen: 1,
      nodeId: localNodeId,
      targetServiceInstance: 'svc-stale-old',
    } as unknown as Wire)
    clientLink.send({
      t: 'native.stop',
      request: 'stop-mismatch-no-node',
      serviceInstance: currentInstance,
      session: 's-local-1',
      gen: 1,
      targetServiceInstance: 'svc-stale-old',
    } as unknown as Wire)

    const r1 = await waitUntil(
      () => received.find((m) => m.t === 'native.stopped' && m.request === 'stop-mismatch-with-node'),
      'mismatch with local nodeId returns unconfirmed',
    )
    const r2 = await waitUntil(
      () => received.find((m) => m.t === 'native.stopped' && m.request === 'stop-mismatch-no-node'),
      'mismatch without nodeId returns unconfirmed',
    )
    expect(r1.t === 'native.stopped' && r1.phase).toBe('unconfirmed')
    expect(r2.t === 'native.stopped' && r2.phase).toBe('unconfirmed')
    expect(stopInvocations).toBe(0)

    // 2) 本地分支携带 nodeId 与 targetServiceInstance 的幂等重试必须通过（不报 native.error 冲突）
    received.length = 0
    const validStop = {
      t: 'native.stop',
      request: 'stop-local-idem',
      serviceInstance: currentInstance,
      session: 's-local-2',
      gen: 2,
      nodeId: localNodeId,
      targetServiceInstance: currentInstance,
    } as unknown as Wire
    clientLink.send(validStop)
    await waitUntil(
      () => received.filter((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'accepted').length === 1,
      'first accepted',
    )

    // 在途幂等重发同一请求
    clientLink.send(validStop)
    await waitUntil(
      () => received.filter((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'accepted').length === 2,
      'idempotent retry replayed accepted',
    )
    expect(received.some((m) => m.t === 'native.error')).toBe(false)
    expect(stopInvocations).toBe(1)

    // 同 requestId 但 targetServiceInstance 不同 → 应报冲突错误
    clientLink.send({
      t: 'native.stop',
      request: 'stop-local-idem',
      serviceInstance: currentInstance,
      session: 's-local-2',
      gen: 2,
      nodeId: localNodeId,
      targetServiceInstance: 'svc-other',
    } as unknown as Wire)
    const conflict = await waitUntil(
      () => received.find((m) => m.t === 'native.error'),
      'conflicting targetServiceInstance rejected',
    )
    expect(conflict.t).toBe('native.error')

    finishStop?.('done')
    await waitUntil(
      () => received.some((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'done'),
      'stop completed with done',
    )
    clientLink.close()
  })

  test('R3-E-P1-3：刚采纳首条输入（run.busy=true 等待异步 bound IPC）的预热件，在 /target、/resume（bind / selectSession）与 /new 时绝不被误杀', async () => {
    // 1) connections.ts 单元测试：bind / selectSession(other) / selectSession(null) 尊重 run.busy 与 run.turnActive
    const retired: string[] = []
    const connections = createClientConnections(
      () => {},
      undefined,
      undefined,
      (exec, why) => {
        exec.run.stopping = true
        retired.push(`${exec.gen}:${why}`)
      },
    )
    const makeFakeExec = (gen: number, overrides: Partial<Executor['run']> = {}): Executor => {
      const [linkA] = localLinkPair<ExecutorToManager, ManagerToExecutor>()
      return {
        gen,
        executionId: `exec-${gen}`,
        exited: false,
        link: linkA,
        ledger: {} as Executor['ledger'],
        network: { env: {}, fetch: globalThis.fetch, close: async () => {} },
        spawned: { link: linkA, onExit() {}, cancel() {}, kill() {} },
        diagnostic() {},
        run: {
          gen,
          executionId: `exec-${gen}`,
          session: null,
          startedAt: Date.now(),
          explicit: false,
          ready: true,
          busy: false,
          turnActive: false,
          stopping: false,
          connected: true,
          everConnected: true,
          workspace: [],
          owned: [],
          reclaimPending: false,
          ...overrides,
        } as Executor['run'],
      }
    }

    const [cLinkA] = localLinkPair<ClientToManager, ManagerToClient>()
    const conn = connections.create({
      link: cLinkA,
      cwd: '/tmp',
      switch: undefined,
      selectedSession: null,
      source: 'test',
    })
    connections.accept(conn)

    // 刚采纳的预热件（session 仍为 null，但 busy=true）在 bind 到另一执行者时不得被请退
    const adoptedBusy = makeFakeExec(1, { session: null, busy: true })
    const otherExec = makeFakeExec(2, { session: 's-other' })
    connections.bind(conn, adoptedBusy)
    connections.bind(conn, otherExec)
    expect(retired).toEqual([])
    expect(adoptedBusy.run.stopping).toBe(false)

    // 刚采纳的预热件（turnActive=true）在 selectSession('s-another') 时不得被请退
    const adoptedTurn = makeFakeExec(3, { session: null, turnActive: true })
    connections.bind(conn, adoptedTurn)
    connections.selectSession(conn, 's-another')
    expect(retired).toEqual([])
    expect(adoptedTurn.run.stopping).toBe(false)

    // 刚采纳的预热件（busy=true）在 /new (selectSession(null)) 时只解绑不保留也不误杀
    const adoptedForNew = makeFakeExec(4, { session: null, busy: true })
    connections.bind(conn, adoptedForNew)
    connections.selectSession(conn, null)
    expect(conn.target).toBeUndefined()
    expect(retired).toEqual([])
    expect(adoptedForNew.run.stopping).toBe(false)

    // 对照：真正未使用的空白预热件（session=null, !busy, !turnActive）在换绑/切会话时仍正常请退
    const idleWarm = makeFakeExec(5, { session: null, busy: false, turnActive: false })
    connections.bind(conn, idleWarm)
    connections.selectSession(conn, 's-third')
    expect(retired.length).toBe(1)
    expect(idleWarm.run.stopping).toBe(true)

    // 2) Manager 端到端集成测试：input.submit 采纳预热件后，在异步 bound IPC 返回前立即 /target，预热件绝不被 detachForSwitch 误杀
    const magic = makeTempMagic('p1-3-e2e')
    const ws1 = join(magic.home, 'ws-1')
    const ws2 = join(magic.home, 'ws-2')
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })

    const deferBoundLauncher = createControllableLauncher({ deferBound: true })
    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      launch: deferBoundLauncher.launcher,
      magic,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started.role !== 'manager') throw new Error('startManager p1-3 failed')
    cleanups.push(async () => { started.manager.stop('test'); await started.manager.waitUntilExit() })

    const client = (await connectManager(started.manager.socketPath, {
      cwd: ws1,
      environment: { R3_PREWARM_ENV: 'present' },
      expectedIdentity: started.manager.identity,
    }))!
    cleanups.push(() => client.close())
    const warm = await waitUntil(() => deferBoundLauncher.spawns[0], 'ready warm spawned')
    await waitUntil(() => client.gen() === warm.request.gen, 'client bound to warm')

    // 发出首条消息 → manager 同步 deliver(session.open + input.submit) 置 warm.run.busy=true，
    // 但 fake executor 故意暂不回 bound（模拟异步 bound IPC 在途）
    client.send({ type: 'input.submit', text: 'do not kill me on target switch', ref: 'r3-p1-3-ref' })
    await waitUntil(
      () => warm.received.some((m) => m.t === 'cmd' && m.cmd.type === 'input.submit'),
      'warm received adopted input.submit',
    )

    // 立即 /target 切到 ws2（触发 detachForSwitch）
    const sw = await client.switchTarget({ workspace: ws2 })
    expect(sw.ok).toBe(true)
    await Bun.sleep(40)

    // 已采纳的 warm 绝不能收到 bye 或被 cancel/kill！
    expect(warm.received.some((m) => m.t === 'bye')).toBe(false)
    expect(warm.cancelled).toBe(false)
    expect(warm.killed).toBe(false)
    expect(warm.exited).toBe(false)
  })

  test('R3-E-P1-4：scheduleReattachRetry 耗尽全部 5 次退避重试后发出 target.status = offline，客户端 UI 干净退出 reconnecting', async () => {
    const magic = makeTempMagic('p1-4-reattach')
    const peerId = 'peer-p1-4'
    const selfId = 'self-p1-4'
    const connections = createClientConnections(() => {})
    let openCalls = 0
    let firstServerLink: Link<Wire> | undefined

    const peerStatus: ClusterPeerStatus = {
      nodeId: peerId,
      name: 'Peer-P1-4',
      paired: true,
      state: 'online',
      enabled: true,
    }
    const mockCtx = {
      stopped: false,
      identity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: softwareSource(),
        serviceInstance: 'entry-p1-4',
        base: magic.base,
        nodeId: selfId,
      },
      options: { magic },
      nodeName: 'Entry-P1-4',
      now: () => Date.now(),
      connections,
      diagnosticLog: { write() {} },
      currentRevision: () => 1,
      runsView: () => [],
      store: { resolveSession: () => ({ status: 'missing' as const, query: '' }) },
      detachForSwitch: (conn: Parameters<typeof connections.detachSelection>[0]) => connections.detachSelection(conn),
      cluster: {
        getSelfNodeId: () => selfId,
        getPeer: (id: string) => (id === peerId ? peerStatus : undefined),
        getProjection: () => ({ listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [peerStatus] }),
        onPeerState: () => () => {},
        onPeerConnectionReplaced: () => () => {},
        reconnectNow: async () => {},
      },
      router: {
        async openStream() {
          openCalls += 1
          if (openCalls === 1) {
            const [entrySide, workerSide] = localLinkPair<Wire, Wire>()
            firstServerLink = workerSide
            workerSide.onMessage((m) => {
              if (m.t === 'hello') {
                workerSide.send({
                  t: 'welcome',
                  identity: {
                    protocol: NATIVE_PROTOCOL,
                    version: SOFTWARE_VERSION,
                    source: softwareSource(),
                    serviceInstance: 'worker-p1-4',
                    base: '/r/.magic',
                    nodeId: peerId,
                  },
                  conn: 1,
                  base: '/r/.magic',
                  mcp: [],
                  revision: 1,
                  runs: [],
                  notices: [],
                  workContext: {
                    origin: { nodeId: peerId, nodeName: 'Peer-P1-4', dataLocation: '/r/.magic', serviceInstance: 'worker-p1-4', isRemote: true },
                    workspace: ['/r/ws'],
                    projectRules: [],
                  },
                })
              }
            })
            return { ok: true as const, streamId: 'st-initial', link: entrySide }
          }
          // 后续全部 5 次重连重试均失败
          return { ok: false as const, code: 'INTERNAL' as const, error: 'remote stream open rejected' }
        },
        callRpc: async () => ({ ok: false as const, code: 'PEER_OFFLINE' as const, error: 'unused' }),
      },
    } as unknown as ManagerContext

    const gateway = createClusterGateway(mockCtx, {
      reattachRetryBackoffMs: [10, 10, 10, 10, 10],
    })
    cleanups.push(() => gateway.close())

    const [clientEnd, gatewayEnd] = localLinkPair<ManagerToClient, ClientToManager>()
    const statusEvents: Extract<ManagerToClient, { t: 'target.status' }>[] = []
    clientEnd.onMessage((m) => {
      if (m.t === 'target.status') statusEvents.push(m)
    })

    const attached = await gateway.handlePreClientHello(gatewayEnd as unknown as Link<Wire>, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: magic.home,
      nodeId: peerId,
    })
    expect(attached.action).toBe('remote-attached')

    // 主动关闭远端逻辑流（但 peer 保持 online），触发 5 次 reattach 退避重试并最终耗尽
    firstServerLink!.close()

    await waitUntil(
      () => openCalls === 6 && statusEvents.at(-1)?.state === 'offline',
      'reattach exhausted all 5 retries and emitted offline target.status',
    )
    expect(statusEvents.map((s) => s.state)).toEqual(['online', 'reconnecting', 'offline'])
    expect(statusEvents.at(-1)?.message).toContain('Peer-P1-4')
    clientEnd.close()
  })

  test('R3-E-P1-5 + R3-C-P1-3 helper：input.manage(consume/retry) 仅在本地携带 environment；本地空环境 settings 回退 localEnvironment/workerEnv；onWorkContext 透传 switched 元数据', async () => {
    // 1) client.ts: input.manage(consume / retry) 在本地携带 environment、远端绝不携带 + onWorkContext { switched: true }
    const magic = makeTempMagic('p1-5-client')
    const sockDir = mkdtempSync(join(tmpdir(), 'u143-r3-client-'))
    cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }))
    const sockPath = join(sockDir, 'mgr.sock')
    const selfNodeId = 'a'.repeat(64)
    const remoteNodeId = 'b'.repeat(64)
    const localIdentity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'mock-r3',
      base: magic.base,
      nodeId: selfNodeId,
    }
    const localContext: WorkContextSnapshot = {
      origin: { nodeId: selfNodeId, nodeName: 'Local', dataLocation: magic.base, serviceInstance: 'mock-r3', isRemote: false },
      workspace: [magic.home],
      projectRules: [],
    }
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: remoteNodeId, nodeName: 'Remote', dataLocation: '/r/.magic', serviceInstance: 'r-svc', isRemote: true },
      workspace: ['/r/ws'],
      projectRules: [],
    }
    const receivedFromClient: ClientToManager[] = []
    let serverLinkRef: Link<ClientToManager> | undefined

    const server = Bun.listen({
      unix: sockPath,
      socket: socketHandlers((socket) => {
        const link = linkOf<ClientToManager>(socket)
        serverLinkRef = link
        link.onMessage((msg) => {
          receivedFromClient.push(msg)
          if (msg.t === 'hello') {
            link.send({
              t: 'welcome',
              identity: localIdentity,
              conn: 1,
              base: magic.base,
              mcp: [],
              revision: 1,
              runs: [],
              notices: [],
              workContext: localContext,
            })
            return
          }
          if (msg.t === 'target.switch') {
            const nextCtx = msg.nodeId === remoteNodeId ? remoteContext : localContext
            link.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: nextCtx })
            link.send({ t: 'target.context', context: nextCtx })
          }
        })
      }),
    })
    cleanups.push(() => server.stop(true))

    const client = (await connectManager(sockPath, {
      session: 'resumed-session-1',
      environment: { R3_CALLER_SECRET: 'local-only-token' },
      expectedIdentity: localIdentity,
    }))!
    cleanups.push(() => client.close())

    const workContextEvents: { readonly ctx: WorkContextSnapshot; readonly meta?: { readonly switched?: boolean } }[] = []
    client.onWorkContext((ctx, meta) => {
      workContextEvents.push({ ctx, ...(meta === undefined ? {} : { meta }) })
    })
    await waitUntil(() => workContextEvents.length === 1, 'initial workContext replay')
    expect(workContextEvents[0]!.meta).toBeUndefined()

    // resume hello 不携带 environment
    const helloMsg = receivedFromClient.find((m) => m.t === 'hello')
    expect(helloMsg?.t === 'hello' ? helloMsg.environment : undefined).toBeUndefined()

    // 本地 input.manage consume 与 retry 必须携带 caller environment！
    client.send({ type: 'input.manage', action: 'consume', ref: 'ref-c', revision: 1 })
    client.send({ type: 'input.manage', action: 'retry', ref: 'ref-r', revision: 2 })
    await waitUntil(
      () => receivedFromClient.filter((m) => m.t === 'cmd').length === 2,
      'received local consume and retry commands',
    )
    const localCmds = receivedFromClient.filter((m): m is Extract<ClientToManager, { t: 'cmd' }> => m.t === 'cmd')
    expect(localCmds[0]!.environment?.['R3_CALLER_SECRET']).toBe('local-only-token')
    expect(localCmds[1]!.environment?.['R3_CALLER_SECRET']).toBe('local-only-token')

    // 切同目标（local -> local）：target.switched 必须传 { switched: true }，紧随的 target.context 不传 switched
    workContextEvents.length = 0
    const sameTargetSw = await client.switchTarget({})
    expect(sameTargetSw.ok).toBe(true)
    await waitUntil(() => workContextEvents.length >= 2, 'received switched + context events')
    expect(workContextEvents[0]!.meta).toEqual({ switched: true })
    expect(workContextEvents[1]!.meta).toBeUndefined()

    // 迟到的 target.switched（模拟 15s 客户端超时后才到达的无 pendingSwitches 帧）同样传 { switched: true }
    workContextEvents.length = 0
    serverLinkRef!.send({
      t: 'target.switched',
      requestId: 'late-timed-out-req',
      ok: true,
      context: localContext,
    } as unknown as Wire)
    await waitUntil(() => workContextEvents.length === 1, 'late target.switched delivered')
    expect(workContextEvents[0]!.meta).toEqual({ switched: true })

    // 切往远端后，input.manage consume / retry 绝不携带本地 environment！
    const swRemote = await client.switchTarget({ nodeId: remoteNodeId })
    expect(swRemote.ok).toBe(true)
    client.send({ type: 'input.manage', action: 'consume', ref: 'ref-rc', revision: 1 })
    client.send({ type: 'input.manage', action: 'retry', ref: 'ref-rr', revision: 2 })
    await waitUntil(
      () => receivedFromClient.filter((m) => m.t === 'cmd').length === 4,
      'received remote consume and retry commands',
    )
    const remoteCmds = receivedFromClient.filter((m): m is Extract<ClientToManager, { t: 'cmd' }> => m.t === 'cmd').slice(2)
    expect(remoteCmds[0]!.environment).toBeUndefined()
    expect(remoteCmds[1]!.environment).toBeUndefined()

    // 2) commands-settings.ts: 本地连接 conn.environment 为空时，优先回退 localEnvironment，再回退 workerEnv()
    const magicSettings = makeTempMagic('p1-5-settings')
    mkdirSync(magicSettings.base, { recursive: true })
    writeFileSync(
      join(magicSettings.base, 'config.json'),
      JSON.stringify({
        providers: {
          custom_r3: {
            baseURL: 'https://example.invalid/v1',
            protocol: 'chat-completions',
          },
        },
        models: { spell: { provider: 'custom_r3', model: 'demo-r3' } },
      }),
    )

    const envKey = 'MAGIC_CUSTOM_R3_API_KEY'
    const prevKey = process.env[envKey]
    const prevShell = process.env['MAGIC_SHELL_ENV']
    process.env['MAGIC_SHELL_ENV'] = 'inherited'
    process.env[envKey] = 'sk-from-worker-env'
    cleanups.push(() => {
      if (prevKey === undefined) delete process.env[envKey]
      else process.env[envKey] = prevKey
      if (prevShell === undefined) delete process.env['MAGIC_SHELL_ENV']
      else process.env['MAGIC_SHELL_ENV'] = prevShell
    })

    // 2a) 端到端 resume 本地连接（hello 不含 env，conn.environment 与 conn.localEnvironment 均为空）→ 回退 workerEnv()
    const preStore = createRecordsStore({ dataDir: magicSettings.base, workspace: [magicSettings.home] })
    preStore.createSession('r3-resumed-local', Date.now())
    preStore.close()

    const settingsLauncher = createControllableLauncher()
    const startedSettings = await startManager({
      paths: runPathsOf(magicSettings, tmpdir()),
      launch: settingsLauncher.launcher,
      magic: magicSettings,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedSettings.role !== 'manager') throw new Error('startManager settings failed')
    cleanups.push(async () => { startedSettings.manager.stop('test'); await startedSettings.manager.waitUntilExit() })

    const cResumed = (await connectManager(startedSettings.manager.socketPath, {
      cwd: magicSettings.home,
      session: 'r3-resumed-local',
      expectedIdentity: startedSettings.manager.identity,
    }))!
    cleanups.push(() => cResumed.close())

    const settingsEvents: KernelEvent[] = []
    cResumed.onEvent((ev) => settingsEvents.push(ev))
    cResumed.send({
      type: 'provider.save',
      provider: 'custom_r3',
      baseURL: 'https://example.invalid/v1',
      protocol: 'chat-completions',
    })
    const provCatalog = await waitUntil(
      () => settingsEvents.find((e) => e.kind === 'provider.catalog'),
      'resumed local provider.save catalog using workerEnv fallback',
    )
    if (provCatalog.kind !== 'provider.catalog') throw new Error('unexpected event kind')
    expect(provCatalog.data.entries.find((e) => e.provider === 'custom_r3')?.keySource).toBe('env')

    // 2b) 单元测试：本地连接 conn.environment={} 但 conn.localEnvironment 有 key 时优先使用 localEnvironment（即使 workerEnv 没有该 key）
    delete process.env[envKey]
    const unitStore = createRecordsStore({ dataDir: magicSettings.base, workspace: [magicSettings.home] })
    cleanups.push(() => unitStore.close())
    const unitCtx = {
      options: { magic: magicSettings },
      now: () => Date.now(),
      store: unitStore,
      workerEnvironment: () => ({}),
    } as unknown as ManagerContext
    const settingsCmd = installSettingsCommands(unitCtx)
    const [unitClientLink, unitServerLink] = localLinkPair<ManagerToClient, ClientToManager>()
    const unitEvents: KernelEvent[] = []
    unitClientLink.onMessage((m) => { if (m.t === 'ev') unitEvents.push(m.event) })
    const localConnWithFallbackEnv = {
      id: 1,
      link: unitServerLink,
      cwd: magicSettings.home,
      localCwd: magicSettings.home,
      switch: undefined,
      environment: {},
      localEnvironment: { [envKey]: 'sk-from-local-environment' },
      collaborationMember: undefined,
      target: undefined,
      selectedSession: null,
    }
    expect(
      settingsCmd.handleSettingsCommand(localConnWithFallbackEnv, {
        type: 'provider.save',
        provider: 'custom_r3',
        baseURL: 'https://example.invalid/v1',
        protocol: 'chat-completions',
      }),
    ).toBe(true)
    const unitCatalog = await waitUntil(
      () => unitEvents.find((e) => e.kind === 'provider.catalog'),
      'localEnvironment fallback provider.catalog',
    )
    if (unitCatalog.kind !== 'provider.catalog') throw new Error('unexpected event kind')
    expect(unitCatalog.data.entries.find((e) => e.provider === 'custom_r3')?.keySource).toBe('env')
    unitClientLink.close()
  })
})

describe('U143 Round 4 盲审全量修复回归测试（1 P0 + 3 P1）', () => {
  test('R4-E-P0-1：input.manage { action: retry } 必须拉起执行者并送达重试输入（同时保留成功 note）', async () => {
    const magic = makeTempMagic('r4-p0-1-retry')
    const ws = join(magic.home, 'ws')
    mkdirSync(ws, { recursive: true })
    const sid = 'r4-retry-session'

    const preStore = createRecordsStore({ dataDir: magic.base, workspace: [ws] })
    preStore.createSession(sid, Date.now())
    const inputs = preStore.serviceFor(sid).inputs
    inputs.accept({ text: 'retry this failed input', ref: 'failed-ref-1' }, Date.now())
    inputs.fail('failed-ref-1', '上一代执行中断')
    const failedRow = inputs.get('failed-ref-1')!
    expect(failedRow.state).toBe('failed')
    preStore.close()

    const launcher = createControllableLauncher()
    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      launch: launcher.launcher,
      magic,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started.role !== 'manager') throw new Error('startManager r4-p0-1 failed')
    cleanups.push(async () => { started.manager.stop('test'); await started.manager.waitUntilExit() })

    const client = (await connectManager(started.manager.socketPath, {
      cwd: ws,
      session: sid,
      environment: { R4_RETRY_TOKEN: 'from-local-retry' },
      expectedIdentity: started.manager.identity,
    }))!
    cleanups.push(() => client.close())
    const events: KernelEvent[] = []
    client.onEvent((ev) => events.push(ev))

    // 确认仅 resume 时未启动执行者
    await Bun.sleep(40)
    expect(launcher.spawns.length).toBe(0)

    client.send({
      type: 'input.manage',
      action: 'retry',
      ref: failedRow.ref,
      revision: failedRow.revision,
    })

    const spawned = await waitUntil(
      () => launcher.spawns.find((s) => s.request.session === sid),
      'retry spawned executor for session',
    )
    expect(spawned.request.environment['R4_RETRY_TOKEN']).toBe('from-local-retry')

    // 账本行已从 failed 转回 pending，且新拉起的执行者 ready 后收到 collaboration.wake 消费该待办
    await waitUntil(
      () => spawned.received.some((m) => m.t === 'collaboration.wake'),
      'retry spawned executor received wake on ready',
    )
    const pendingEv = await waitUntil(
      () => events.find((e) => e.kind === 'input.pending' && e.data.note !== undefined),
      'input.pending emitted with retry success note',
    )
    if (pendingEv.kind !== 'input.pending') throw new Error('unexpected event kind')
    expect(pendingEv.data.note).toContain('已重试')
    expect(pendingEv.data.inputs.some((one) => one.ref === failedRow.ref && one.state === 'pending')).toBe(true)
    await waitUntil(() => client.gen() === spawned.request.gen, 'client bound to retry-spawned executor')

    // 若执行者已就绪在线，retry 还会直接送出 { type: 'input.manage', action: 'consume' } 命令帧
    const liveStore = createRecordsStore({ dataDir: magic.base, workspace: [ws] })
    cleanups.push(() => liveStore.close())
    const liveInputs = liveStore.serviceFor(sid).inputs
    liveInputs.accept({ text: 'retry while live', ref: 'failed-ref-live' }, Date.now())
    liveInputs.fail('failed-ref-live', '失败待重试')
    const liveFailedRow = liveInputs.get('failed-ref-live')!
    client.send({
      type: 'input.manage',
      action: 'retry',
      ref: liveFailedRow.ref,
      revision: liveFailedRow.revision,
    })
    const deliveredConsume = await waitUntil(
      () => spawned.received.find(
        (m) => m.t === 'cmd' && m.cmd.type === 'input.manage' && m.cmd.action === 'consume' && m.cmd.ref === liveFailedRow.ref,
      ),
      'retry delivered consume command to live executor',
    )
    expect(deliveredConsume.t).toBe('cmd')
  })

  test('R4-E-P1-1：warm 装配期间提交 M1 → /new → 提交 M2，M1 唤醒后不得 unbind 窃取 warm 或孤立 M2', async () => {
    const magic = makeTempMagic('r4-p1-1-m1m2')
    const ws = join(magic.home, 'ws')
    mkdirSync(ws, { recursive: true })

    const launcher = createControllableLauncher({ deferReady: true })
    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      launch: launcher.launcher,
      magic,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started.role !== 'manager') throw new Error('startManager r4-p1-1 failed')
    cleanups.push(async () => { started.manager.stop('test'); await started.manager.waitUntilExit() })

    const client = (await connectManager(started.manager.socketPath, {
      cwd: ws,
      environment: { R4_WARM_ENV: 'present' },
      expectedIdentity: started.manager.identity,
    }))!
    cleanups.push(() => client.close())

    const warm = await waitUntil(() => launcher.spawns[0], 'initial unready warm spawned')
    expect(warm.request.session).toBeNull()

    // 1) M1 进入 await waitUntilReady(warm)
    client.send({ type: 'input.submit', text: 'M1 stale prompt', ref: 'r4-m1-ref' })
    await Bun.sleep(20)
    // 2) /new 递增 selectionRevision 但保留 warm 配对
    client.send({ type: 'session.new' })
    await Bun.sleep(20)
    // 3) M2 进入 await waitUntilReady(warm)
    client.send({ type: 'input.submit', text: 'M2 active prompt', ref: 'r4-m2-ref' })
    await Bun.sleep(20)

    // 4) warm 就绪 → M1 应让出 warm 走后台 spawn（不 unbind conn），M2 正常采纳 warm 并保持 conn 绑定！
    warm.emitReady()

    await waitUntil(
      () => warm.received.some((m) => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.ref === 'r4-m2-ref'),
      'warm adopted M2 instead of being stolen by stale M1',
    )
    expect(warm.received.some((m) => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.ref === 'r4-m1-ref')).toBe(false)

    const bgForM1 = await waitUntil(
      () => launcher.spawns.find((s) => s !== warm && s.request.session !== null),
      'stale M1 fell through to background spawn',
    )
    expect(bgForM1.request.session).not.toBe(warm.session)
    bgForM1.emitReady()
    await waitUntil(
      () => bgForM1.received.some((m) => m.t === 'collaboration.wake'),
      'background spawn for M1 received wake on ready',
    )
    const verifyStore = createRecordsStore({ dataDir: magic.base, workspace: [ws] })
    cleanups.push(() => verifyStore.close())
    expect(verifyStore.serviceFor(bgForM1.request.session!).inputs.get('r4-m1-ref')?.state).toBe('pending')

    // 客户端必须仍然绑定在 warm（服务 M2），绝不被孤立或劫持到 M1
    expect(client.gen()).toBe(warm.request.gen)
  })

  test('R4-E-P1-2：无关节点 peer.remove 与存活节点出站/入站 commitPairing 并发时，存活节点不滞留 connecting 也不被毒化进 attention', async () => {
    // 1) 出站侧：存活节点 peerA 正处于 commitOutboundPairing 时，移除无关节点 peerB → peerA 必须重连上线而非滞留 connecting
    const magicClient = makeTempMagic('r4-p1-2-out-client')
    const magicPeerA = makeTempMagic('r4-p1-2-out-peerA')
    const magicPeerB = makeTempMagic('r4-p1-2-out-peerB')
    const ensA = await ensureClusterIdentity(magicPeerA)
    const ensB = await ensureClusterIdentity(magicPeerB)
    if (!ensA.ok || !ensB.ok) throw new Error('ensureClusterIdentity failed')
    const peerAId = ensA.nodeId
    const peerBId = ensB.nodeId
    const identA = ensA.network.identity!
    const identB = ensB.network.identity!
    const portA = reservePort()
    const deadPortB = reservePort()

    const clientCluster = createClusterService({
      magic: magicClient,
      name: 'client-r4-out',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => clientCluster.close())
    await clientCluster.start()

    // 先导入无关离线节点 peerB
    await clientCluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: peerBId,
        publicKey: identB.publicKey,
        certificate: identB.certificate,
        accessKey: identB.accessKey,
        suggestedEndpoint: `127.0.0.1:${deadPortB}`,
      },
    })

    let connACount = 0
    let removedBTriggered = false
    const serverA = Bun.serve<{ nonce: string; connNo: number }>({
      hostname: '127.0.0.1',
      port: portA,
      tls: {
        cert: certificatePemOf(identA.certificate),
        key: privateKeyPemOf(identA.privateKey),
      },
      fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname !== CLUSTER_PATH) return new Response('Not Found', { status: 404 })
        const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
        connACount += 1
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce, connNo: connACount } })) {
          return undefined
        }
        return new Response('Bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ t: 'challenge', nonce: ws.data.nonce }))
        },
        message(ws, raw) {
          const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8')) as ClusterWireMessage
          if (msg.t !== 'hello') return
          const loaded = loadNetworkFile(magicClient)
          const clientNodeId = loaded.ok ? loaded.nodeId! : ''
          const sig = signClusterHandshake(
            {
              direction: 'welcome',
              nonce: ws.data.nonce,
              expectedNodeId: clientNodeId,
              role: 'peer',
              publicKey: identA.publicKey,
              name: 'peerA',
              softwareVersion: SOFTWARE_VERSION,
              accessKey: null,
            },
            identA.privateKey,
          )
          ws.send(JSON.stringify({
            t: 'welcome',
            protocol: CLUSTER_PROTOCOL,
            nodeId: peerAId,
            publicKey: identA.publicKey,
            certificate: identA.certificate,
            name: 'peerA',
            softwareVersion: SOFTWARE_VERSION,
            signature: sig,
          }))
          if (ws.data.connNo === 1 && !removedBTriggered) {
            removedBTriggered = true
            // 在 peerA 刚发出 welcome 的瞬间移除无关节点 peerB，撞上客户端的 commitOutboundPairing
            void clientCluster.applyAction({ type: 'peer.remove', nodeId: peerBId })
          }
        },
      },
    })
    cleanups.push(() => serverA.stop(true))

    await clientCluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: peerAId,
        publicKey: identA.publicKey,
        certificate: identA.certificate,
        accessKey: identA.accessKey,
        suggestedEndpoint: `127.0.0.1:${portA}`,
      },
    })

    await waitUntil(
      () => clientCluster.getPeer(peerBId) === undefined && clientCluster.getPeer(peerAId)?.state === 'online',
      'peerA stays/recovers online after unrelated peerB removal during outbound handshake',
    )
    expect(clientCluster.getPeer(peerAId)?.state).toBe('online')
    expect(clientCluster.getPeer(peerBId)).toBeUndefined()

    // 2) 入站侧：存活节点 peerC 入站握手期间移除无关节点 peerD，服务端绝不向 peerC 发送致命 AUTH_FAILED
    const magicSrv = makeTempMagic('r4-p1-2-in-srv')
    const magicPeerC = makeTempMagic('r4-p1-2-in-peerC')
    const magicPeerD = makeTempMagic('r4-p1-2-in-peerD')
    const ensC = await ensureClusterIdentity(magicPeerC)
    const ensD = await ensureClusterIdentity(magicPeerD)
    if (!ensC.ok || !ensD.ok) throw new Error('ensureClusterIdentity C/D failed')
    const srvPort = reservePort()
    const deadPortD = reservePort()

    const srvCluster = createClusterService({
      magic: magicSrv,
      name: 'srv-r4-in',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => srvCluster.close())
    await srvCluster.start()
    await srvCluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: srvPort })
    const srvInvite = await srvCluster.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${srvPort}` })
    if (!srvInvite.ok || !srvInvite.invite || !srvInvite.encodedInvite) throw new Error('export srv invite failed')
    const srvId = srvInvite.invite.nodeId

    // 导入无关节点 peerD
    await srvCluster.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: ensD.nodeId,
        publicKey: ensD.network.identity!.publicKey,
        certificate: ensD.network.identity!.certificate,
        accessKey: ensD.network.identity!.accessKey,
        suggestedEndpoint: `127.0.0.1:${deadPortD}`,
      },
    })

    // 用真实 raw WebSocket 以 peerC 身份发 hello 并在同 tick 移除无关节点 peerD，断言绝不收到 AUTH_FAILED
    const receivedErrors: string[] = []
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${srvPort}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: {
          ca: certificatePemOf(srvInvite.invite!.certificate),
          serverName: clusterDnsNameOf(srvId),
          rejectUnauthorized: true,
        },
      })
      cleanups.push(() => { try { ws.close() } catch {} })
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as ClusterWireMessage
        if (msg.t === 'challenge') {
          const sig = signClusterHandshake(
            {
              direction: 'hello',
              nonce: msg.nonce,
              expectedNodeId: srvId,
              role: 'peer',
              publicKey: ensC.network.identity!.publicKey,
              name: 'peerC',
              softwareVersion: SOFTWARE_VERSION,
              accessKey: srvInvite.invite!.accessKey,
            },
            ensC.network.identity!.privateKey,
          )
          ws.send(JSON.stringify({
            t: 'hello',
            protocol: CLUSTER_PROTOCOL,
            role: 'peer',
            expectedNodeId: srvId,
            publicKey: ensC.network.identity!.publicKey,
            certificate: ensC.network.identity!.certificate,
            name: 'peerC',
            softwareVersion: SOFTWARE_VERSION,
            accessKey: srvInvite.invite!.accessKey,
            signature: sig,
          }))
          void srvCluster.applyAction({ type: 'peer.remove', nodeId: ensD.nodeId })
        } else if (msg.t === 'error') {
          receivedErrors.push(msg.code)
        } else if (msg.t === 'welcome') {
          ws.close(1000, 'done')
        }
      })
      ws.addEventListener('close', () => resolve())
      ws.addEventListener('error', (err) => reject(err))
    })
    expect(receivedErrors).not.toContain('AUTH_FAILED')

    // 真实 ClusterService 客户端随后建连上线，绝无 attention 毒化
    const peerCCluster = createClusterService({
      magic: magicPeerC,
      name: 'peerC-real',
      softwareVersion: SOFTWARE_VERSION,
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => peerCCluster.close())
    await peerCCluster.start()
    await peerCCluster.applyAction({ type: 'invite.import', invite: srvInvite.encodedInvite })
    await waitUntil(() => peerCCluster.getPeer(srvId)?.state === 'online', 'peerC came online cleanly')
    expect(peerCCluster.getPeer(srvId)?.state).toBe('online')
  })

  test('R4-E-P1-3：本地在途 settings HTTP 请求在 /target remote-B 切换后完成时必须丢弃响应，绝不覆盖远端目录', async () => {
    const magicEntry = makeTempMagic('r4-p1-3-entry')
    const magicWorker = makeTempMagic('r4-p1-3-worker')
    const entryWs = join(magicEntry.home, 'entry-ws')
    const workerWs = join(magicWorker.home, 'worker-ws')
    mkdirSync(entryWs, { recursive: true })
    mkdirSync(workerWs, { recursive: true })

    // 可控本地模拟上游 /models HTTP 服务：第一次请求挂起到切换远端后再放行
    let holdNextHttp = true
    let httpRequests = 0
    let releaseFirstHttp: (() => void) | undefined
    const mockModelsPort = reservePort()
    const mockModelsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: mockModelsPort,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname.endsWith('/models')) {
          httpRequests += 1
          if (holdNextHttp) {
            holdNextHttp = false
            await new Promise<void>((resolve) => {
              releaseFirstHttp = resolve
            })
          }
          return Response.json({
            data: [{ id: 'local-stale-model-r4' }],
          })
        }
        return new Response('Not Found', { status: 404 })
      },
    })
    cleanups.push(() => {
      releaseFirstHttp?.()
      mockModelsServer.stop(true)
    })

    mkdirSync(join(magicEntry.base, 'cache'), { recursive: true })
    // 预置新鲜的 models.dev.json 缓存，避免任何外部网络访问，使测试 100% 确定性地命中本地 mockModelsServer
    writeFileSync(
      join(magicEntry.base, 'cache', 'models.dev.json'),
      JSON.stringify({ fetchedAt: Date.now(), data: {} }),
    )
    writeFileSync(
      join(magicEntry.base, 'config.json'),
      JSON.stringify({
        providers: {
          custom_r4: {
            baseURL: `http://127.0.0.1:${mockModelsPort}/v1`,
            protocol: 'chat-completions',
          },
        },
        models: { spell: { provider: 'custom_r4', model: 'local-stale-model-r4' } },
      }),
    )

    const envKey = 'MAGIC_CUSTOM_R4_API_KEY'
    const deadHttpsProxyPort = reservePort()
    const prevKey = process.env[envKey]
    const prevShell = process.env['MAGIC_SHELL_ENV']
    process.env['MAGIC_SHELL_ENV'] = 'inherited'
    process.env[envKey] = 'sk-r4-local-http'
    cleanups.push(() => {
      if (prevKey === undefined) delete process.env[envKey]
      else process.env[envKey] = prevKey
      if (prevShell === undefined) delete process.env['MAGIC_SHELL_ENV']
      else process.env['MAGIC_SHELL_ENV'] = prevShell
    })

    const workerPort = reservePort()
    const startedEntry = await startManager({
      paths: runPathsOf(magicEntry, tmpdir()),
      launch: createControllableLauncher().launcher,
      magic: magicEntry,
      nodeName: 'Entry-R4-P13',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    const startedWorker = await startManager({
      paths: runPathsOf(magicWorker, tmpdir()),
      launch: createControllableLauncher().launcher,
      magic: magicWorker,
      nodeName: 'Worker-R4-P13',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedEntry.role !== 'manager' || startedWorker.role !== 'manager') throw new Error('startManager pair failed')
    cleanups.push(
      async () => { startedEntry.manager.stop('test'); await startedEntry.manager.waitUntilExit() },
      async () => { startedWorker.manager.stop('test'); await startedWorker.manager.waitUntilExit() },
    )

    // 配对 Entry <-> Worker
    const adminW = (await connectManager(startedWorker.manager.socketPath, {
      cwd: workerWs,
      expectedIdentity: startedWorker.manager.identity,
    }))!
    const adminE = (await connectManager(startedEntry.manager.socketPath, {
      cwd: entryWs,
      expectedIdentity: startedEntry.manager.identity,
    }))!
    cleanups.push(() => adminW.close(), () => adminE.close())
    const wRes: { requestId: string; ok: boolean; encodedInvite?: string }[] = []
    adminW.onClusterResult((r) => wRes.push(r))
    const eRes: { requestId: string; ok: boolean; nodeId?: string }[] = []
    adminE.onClusterResult((r) => eRes.push(r))
    const lReq = adminW.clusterAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: workerPort })
    await waitUntil(() => wRes.find((r) => r.requestId === lReq)?.ok, 'worker listening')
    const xReq = adminW.clusterAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${workerPort}` })
    const xOut = await waitUntil(() => wRes.find((r) => r.requestId === xReq), 'worker invite exported')
    const iReq = adminE.clusterAction({ type: 'invite.import', invite: xOut.encodedInvite! })
    const iOut = await waitUntil(() => eRes.find((r) => r.requestId === iReq), 'entry imported worker')
    const workerNodeId = iOut.nodeId!
    let online = false
    adminE.onClusterState((c) => {
      if (c.peers.some((p) => p.nodeId === workerNodeId && p.state === 'online')) online = true
    })
    adminE.readCluster()
    await waitUntil(() => online, 'entry->worker online')

    const client = (await connectManager(startedEntry.manager.socketPath, {
      cwd: entryWs,
      // 仅对 https://models.dev 走本地死代理快速失败（0 外部网络访问），http://127.0.0.1 直连本地 mockModelsServer
      environment: {
        [envKey]: 'sk-r4-local-http',
        HTTPS_PROXY: `http://127.0.0.1:${deadHttpsProxyPort}`,
        NO_PROXY: '127.0.0.1,localhost',
      },
      expectedIdentity: startedEntry.manager.identity,
    }))!
    cleanups.push(() => client.close())
    const received: KernelEvent[] = []
    client.onEvent((ev) => received.push(ev))

    // 1) 在本地发起 model.refresh（命中本地 mockModelsServer /v1/models），等待 HTTP 请求挂起
    client.send({ type: 'model.refresh', provider: 'custom_r4' })
    await waitUntil(() => httpRequests === 1 && releaseFirstHttp !== undefined, 'local model.refresh HTTP in-flight')

    // 2) 在途期间 /target 切到 Worker B
    const sw = await client.switchTarget({ nodeId: workerNodeId, workspace: workerWs })
    expect(sw.ok).toBe(true)
    received.length = 0

    // 3) 放行迟到的本地 HTTP 响应 → 必须被 emitTo 丢弃，绝不向已切到 Worker B 的客户端发出本地 model.catalog！
    releaseFirstHttp!()
    await Bun.sleep(120)
    expect(received.some((e) => e.kind === 'model.catalog' || e.kind === 'provider.catalog')).toBe(false)

    // 4) 对照：切回本地后再次发起 model.refresh（不切换目标）→ 正常收到本地 model.catalog
    const swBack = await client.switchTarget({ workspace: entryWs })
    expect(swBack.ok).toBe(true)
    received.length = 0
    client.send({ type: 'model.refresh', provider: 'custom_r4' })
    const freshCatalog = await waitUntil(
      () => received.find((e) => e.kind === 'model.catalog'),
      'local model.refresh delivers catalog when not switched away',
    )
    expect(freshCatalog.kind).toBe('model.catalog')
  })

  test('Gate-1 回归：未显式传 options.environment 时 hello/cmd/switch 对称省略且复用预热件；显式传入时空白本地带环境、resume/远端 hello 仍不带', async () => {
    const magic = makeTempMagic('gate1-default-env')
    const ws = join(magic.home, 'ws')
    mkdirSync(ws, { recursive: true })

    const launcher = createControllableLauncher()
    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      launch: launcher.launcher,
      magic,
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (started.role !== 'manager') throw new Error('startManager gate1 failed')
    cleanups.push(async () => { started.manager.stop('test'); await started.manager.waitUntilExit() })

    // 1) 未显式传 options.environment 的本地连接：hello 与 cmd 对称不带 environment，首条 input.submit 直接复用预热件 spawns[0]（不触发 warmEnvStale）
    const client = (await connectManager(started.manager.socketPath, {
      cwd: ws,
      expectedIdentity: started.manager.identity,
    }))!
    cleanups.push(() => client.close())

    const warm = await waitUntil(() => launcher.spawns[0], 'passive/omitted-env warm spawned')
    expect(Object.keys(warm.request.environment).length).toBe(0)
    await waitUntil(() => client.gen() === warm.request.gen, 'client bound to warm')

    client.send({ type: 'input.submit', text: 'reuse omitted-env prewarm', ref: 'gate1-ref' })
    await waitUntil(
      () => warm.received.some((m) => m.t === 'cmd' && m.cmd.type === 'session.open'),
      'omitted-env warm adopted via session.open without warmEnvStale kill',
    )
    expect(launcher.spawns.length).toBe(1)
    expect(warm.cancelled).toBe(false)
    expect(warm.killed).toBe(false)
    expect(warm.exited).toBe(false)

    // 2) Wire 层对称性校验（无 options.environment vs 显式 options.environment）
    const sockDir = mkdtempSync(join(tmpdir(), 'u143-gate1-mock-'))
    cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }))
    const mockSock = join(sockDir, 'mgr.sock')
    const selfNodeId = 'c'.repeat(64)
    const remoteNodeId = 'd'.repeat(64)
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'mock-gate1',
      base: magic.base,
      nodeId: selfNodeId,
    }
    const localCtx: WorkContextSnapshot = {
      origin: { nodeId: selfNodeId, nodeName: 'Local', dataLocation: magic.base, serviceInstance: 'mock-gate1', isRemote: false },
      workspace: [ws],
      projectRules: [],
    }
    const remoteCtx: WorkContextSnapshot = {
      origin: { nodeId: remoteNodeId, nodeName: 'Remote', dataLocation: '/r/.magic', serviceInstance: 'r-svc', isRemote: true },
      workspace: ['/r/ws'],
      projectRules: [],
    }
    const seen: ClientToManager[] = []
    const srv = Bun.listen({
      unix: mockSock,
      socket: socketHandlers((socket) => {
        const link = linkOf<ClientToManager>(socket)
        link.onMessage((msg) => {
          seen.push(msg)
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
              workContext: msg.nodeId === remoteNodeId ? remoteCtx : localCtx,
            })
          } else if (msg.t === 'target.switch') {
            const nextCtx = msg.nodeId === remoteNodeId ? remoteCtx : localCtx
            link.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: nextCtx })
          }
        })
      }),
    })
    cleanups.push(() => srv.stop(true))

    // 2a) 未传 options.environment：hello、cmd、local switch 全部对称省略 environment
    const cOmitted = (await connectManager(mockSock, { cwd: ws, expectedIdentity: identity }))!
    cleanups.push(() => cOmitted.close())
    cOmitted.send({ type: 'input.submit', text: 'omitted-env cmd' })
    await cOmitted.switchTarget({})
    await waitUntil(() => seen.some((m) => m.t === 'cmd'), 'omitted-env cmd seen')
    const omittedHello = seen.find((m) => m.t === 'hello')
    const omittedCmd = seen.find((m) => m.t === 'cmd')
    const omittedSwitch = seen.find((m) => m.t === 'target.switch')
    expect(omittedHello?.t === 'hello' ? omittedHello.environment : 'unexpected').toBeUndefined()
    expect(omittedCmd?.t === 'cmd' ? omittedCmd.environment : 'unexpected').toBeUndefined()
    expect(omittedSwitch?.t === 'target.switch' ? omittedSwitch.environment : 'unexpected').toBeUndefined()

    // 2b) 显式传 options.environment：空白本地 hello & cmd 带环境；resume / remote hello 不带；远端切回本地 switch 带、切远端不带
    seen.length = 0
    const explicitEnv = { GATE1_EXPLICIT_TOKEN: 'explicit-only' }
    const cBlankExplicit = (await connectManager(mockSock, { cwd: ws, environment: explicitEnv, expectedIdentity: identity }))!
    cleanups.push(() => cBlankExplicit.close())
    cBlankExplicit.send({ type: 'input.submit', text: 'explicit-env cmd' })
    await waitUntil(() => seen.some((m) => m.t === 'cmd'), 'explicit-env cmd seen')
    const blankHello = seen.find((m) => m.t === 'hello')
    const blankCmd = seen.find((m) => m.t === 'cmd')
    expect(blankHello?.t === 'hello' ? blankHello.environment?.['GATE1_EXPLICIT_TOKEN'] : undefined).toBe('explicit-only')
    expect(blankCmd?.t === 'cmd' ? blankCmd.environment?.['GATE1_EXPLICIT_TOKEN'] : undefined).toBe('explicit-only')

    const cResume = (await connectManager(mockSock, { cwd: ws, session: 'existing-s', environment: explicitEnv, expectedIdentity: identity }))!
    cleanups.push(() => cResume.close())
    const resumeHello = seen.find((m) => m.t === 'hello' && m.session === 'existing-s')
    expect(resumeHello?.t === 'hello' ? resumeHello.environment : 'unexpected').toBeUndefined()

    const cRemote = (await connectManager(mockSock, { cwd: ws, nodeId: remoteNodeId, environment: explicitEnv, expectedIdentity: identity }))!
    cleanups.push(() => cRemote.close())
    const remoteHello = seen.find((m) => m.t === 'hello' && m.nodeId === remoteNodeId)
    expect(remoteHello?.t === 'hello' ? remoteHello.environment : 'unexpected').toBeUndefined()

    await cRemote.switchTarget({ nodeId: remoteNodeId })
    await cRemote.switchTarget({})
    const switches = seen.filter((m): m is Extract<ClientToManager, { t: 'target.switch' }> => m.t === 'target.switch')
    expect(switches.length).toBe(2)
    expect(switches[0]!.environment).toBeUndefined()
    expect(switches[1]!.environment?.['GATE1_EXPLICIT_TOKEN']).toBe('explicit-only')
  })

  test('Gate-3 回归：target.switched 原子携带绑定 target(gen, session)，跨进程分包到达时 switchTarget() 解析瞬间 client.gen() 即非空', async () => {
    const magic = makeTempMagic('gate3-target-switched')
    const ws = join(magic.home, 'ws')
    mkdirSync(ws, { recursive: true })
    const selfNodeId = 'e'.repeat(64)
    const remoteNodeId = 'f'.repeat(64)
    const localCtx: WorkContextSnapshot = {
      origin: { nodeId: selfNodeId, nodeName: 'Local', dataLocation: magic.base, serviceInstance: 'mock-gate3', isRemote: false },
      workspace: [ws],
      projectRules: [],
    }

    // 1) wireOf 严格校验 target.switched 的可选 target 字段
    expect(
      wireOf(JSON.stringify({ t: 'target.switched', requestId: 'r1', ok: true, context: localCtx, target: { gen: 42, session: 's-42' } })),
    ).toBeDefined()
    expect(
      wireOf(JSON.stringify({ t: 'target.switched', requestId: 'r2', ok: true, context: localCtx, target: { gen: null, session: null } })),
    ).toBeDefined()
    expect(
      wireOf(JSON.stringify({ t: 'target.switched', requestId: 'r3', ok: true, context: localCtx, target: { gen: 'bad', session: null } })),
    ).toBeUndefined()

    // 2) 仅收到 target.switched（无尾随 target 帧，模拟跨进程 UDS 读包拆分）：switchTarget() 解析瞬间 gen/target 已落定
    const sockDir = mkdtempSync(join(tmpdir(), 'u143-gate3-mock-'))
    cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }))
    const mockSock = join(sockDir, 'mgr.sock')
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: 'mock-gate3',
      base: magic.base,
      nodeId: selfNodeId,
    }
    const mockSrv = Bun.listen({
      unix: mockSock,
      socket: socketHandlers((socket) => {
        const link = linkOf<ClientToManager>(socket)
        link.onMessage((msg) => {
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
              workContext: localCtx,
            })
          } else if (msg.t === 'target.switch') {
            // 故意只发 target.switched（不发尾随 target 帧），验证原子同步
            link.send({
              t: 'target.switched',
              requestId: msg.requestId,
              ok: true,
              context: localCtx,
              target: { gen: 42, session: msg.session ?? null },
            })
          }
        })
      }),
    })
    cleanups.push(() => mockSrv.stop(true))

    const mockClient = (await connectManager(mockSock, { cwd: ws, expectedIdentity: identity }))!
    cleanups.push(() => mockClient.close())
    const seenTargets: (string | null)[] = []
    mockClient.onTarget((s) => seenTargets.push(s))
    await Bun.sleep(10)
    seenTargets.length = 0

    const swMock = await mockClient.switchTarget({ session: 'live-session-42', mode: 'resume' })
    expect(swMock.ok).toBe(true)
    expect(mockClient.gen()).toBe(42)
    expect(seenTargets).toEqual(['live-session-42'])

    // 3) 真实双节点端到端：从远端切回本地活跃会话（mode: 'resume'）与切本地空白工作区，解析瞬间 client.gen() 即为精确代次
    const magicEntry = makeTempMagic('gate3-entry')
    const magicWorker = makeTempMagic('gate3-worker')
    const entryWs = join(magicEntry.home, 'entry-ws')
    const workerWs = join(magicWorker.home, 'worker-ws')
    mkdirSync(entryWs, { recursive: true })
    mkdirSync(workerWs, { recursive: true })
    const entryLauncher = createControllableLauncher()
    const workerLauncher = createControllableLauncher()
    const workerPort = reservePort()

    const startedEntry = await startManager({
      paths: runPathsOf(magicEntry, tmpdir()),
      launch: entryLauncher.launcher,
      magic: magicEntry,
      nodeName: 'Entry-G3',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    const startedWorker = await startManager({
      paths: runPathsOf(magicWorker, tmpdir()),
      launch: workerLauncher.launcher,
      magic: magicWorker,
      nodeName: 'Worker-G3',
      stopGraceMs: 200,
      stopKillMs: 200,
      clusterTimings: FAST_TIMINGS,
    })
    if (startedEntry.role !== 'manager' || startedWorker.role !== 'manager') throw new Error('startManager pair failed')
    cleanups.push(
      async () => { startedEntry.manager.stop('test'); await startedEntry.manager.waitUntilExit() },
      async () => { startedWorker.manager.stop('test'); await startedWorker.manager.waitUntilExit() },
    )

    const adminW = (await connectManager(startedWorker.manager.socketPath, { cwd: workerWs, expectedIdentity: startedWorker.manager.identity }))!
    const adminE = (await connectManager(startedEntry.manager.socketPath, { cwd: entryWs, expectedIdentity: startedEntry.manager.identity }))!
    cleanups.push(() => adminW.close(), () => adminE.close())
    const wRes: { requestId: string; ok: boolean; encodedInvite?: string }[] = []
    adminW.onClusterResult((r) => wRes.push(r))
    const eRes: { requestId: string; ok: boolean; nodeId?: string }[] = []
    adminE.onClusterResult((r) => eRes.push(r))
    const lReq = adminW.clusterAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: workerPort })
    await waitUntil(() => wRes.find((r) => r.requestId === lReq)?.ok, 'worker listening')
    const xReq = adminW.clusterAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${workerPort}` })
    const xOut = await waitUntil(() => wRes.find((r) => r.requestId === xReq), 'worker invite exported')
    const iReq = adminE.clusterAction({ type: 'invite.import', invite: xOut.encodedInvite! })
    const iOut = await waitUntil(() => eRes.find((r) => r.requestId === iReq), 'entry imported worker')
    const wNodeId = iOut.nodeId!
    let online = false
    adminE.onClusterState((c) => {
      if (c.peers.some((p) => p.nodeId === wNodeId && p.state === 'online')) online = true
    })
    adminE.readCluster()
    await waitUntil(() => online, 'entry->worker online')

    // 先在 Entry 本地建立一个活跃会话
    const e2eClient = (await connectManager(startedEntry.manager.socketPath, {
      cwd: entryWs,
      expectedIdentity: startedEntry.manager.identity,
    }))!
    cleanups.push(() => e2eClient.close())
    e2eClient.send({ type: 'input.submit', text: 'establish active local session', ref: 'g3-local-1' })
    const liveLocal = await waitUntil(
      () => entryLauncher.spawns.find((s) => s.session !== null),
      'local session established and live',
    )
    const liveLocalSid = liveLocal.session!
    const liveLocalGen = liveLocal.request.gen

    // 切往 Worker B，再切回本地活跃会话（mode: 'resume'）
    expect((await e2eClient.switchTarget({ nodeId: wNodeId, workspace: workerWs })).ok).toBe(true)
    const swBackResume = await e2eClient.switchTarget({ session: liveLocalSid, mode: 'resume' })
    expect(swBackResume.ok).toBe(true)
    // 关键断言：无需等待尾随 target 帧，switchTarget() 解析瞬间 client.gen() 即为 liveLocalGen！
    expect(e2eClient.gen()).toBe(liveLocalGen)

    // 再切到空白本地目标：解析瞬间 client.gen() 也立即可用（指向新预热件 gen，绝不为 null）
    const swBlank = await e2eClient.switchTarget({ workspace: entryWs })
    expect(swBlank.ok).toBe(true)
    expect(e2eClient.gen()).not.toBeNull()
    expect(e2eClient.gen()).not.toBe(liveLocalGen)
    expect(remoteNodeId.length).toBe(64)
  })
})
