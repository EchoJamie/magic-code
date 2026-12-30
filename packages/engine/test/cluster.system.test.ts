/**
 * 集群系统边界测试（真实 WSS/TLS 钉扎、多路复用分块背压、Manager/NativeServer 集成、跨节点工作流与热插拔重连）。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLUSTER_MAX_FRAME_BYTES,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  decodeClusterWireMessage,
  type ClientToManager,
  type ClusterNodeId,
  type ClusterPeerConnectionState,
  type ClusterPeerStatus,
  type ClusterProjection,
  type ClusterWireMessage,
  type KernelEvent,
  type ManagerToClient,
  type NativeResponse,
  type Wire,
  type WorkContextSnapshot,
} from '@magic/protocol'
import {
  ClusterRpcError,
  assemble,
  connectClusterObserver,
  createClientConnections,
  createClusterGateway,
  createClusterRouter,
  createClusterService,
  createRecordsStore,
  createRemoteWorksAggregator,
  createStandaloneClusterPort,
  linkOf,
  loadConfig,
  socketHandlers,
  softwareSource,
  workspaceOf,
  type ClusterSendPriority,
  type ClusterService,
  type ClusterServiceTimings,
  type Link,
} from '../src/index.ts'
import type { ManagerContext } from '../src/host/manager/context.ts'
import {
  certificatePemOf,
  clusterDnsNameOf,
  ensureClusterIdentity,
  exportClusterInvite,
  generateClusterIdentity,
  loadNetworkFile,
  privateKeyPemOf,
  setClusterListen,
  signClusterHandshake,
} from '../src/state/index.ts'
import { connectManager, ManagerRefused, localLinks, reservePort, startTcpForwarder, waitUntil } from './support/runtime.ts'
import {
  FAST_TIMINGS,
  connectRawClient,
  connectRawObserver,
  createOnlineClusterPair,
  createOrderedIdentities,
  createTempMagic,
  mkWorkspaceDir,
  pairTwoNodes,
  runCleanups,
  startBlackholeProxy,
  startManagedService,
  startNode,
  waitForProjection,
  type CleanupStack,
} from './support/cluster.ts'

const cleanups: CleanupStack = []

afterEach(async () => {
  await runCleanups(cleanups)
})

function sendRawClusterHello(
  ws: WebSocket,
  params: {
    readonly nonce: string
    readonly expectedNodeId: string
    readonly publicKey: string
    readonly certificate: string
    readonly privateKey: string
    readonly name: string
    readonly accessKey: string
  },
) {
  const signature = signClusterHandshake(
    {
      direction: 'hello',
      nonce: params.nonce,
      expectedNodeId: params.expectedNodeId,
      role: 'peer',
      publicKey: params.publicKey,
      name: params.name,
      softwareVersion: SOFTWARE_VERSION,
      accessKey: params.accessKey,
    },
    params.privateKey,
  )
  ws.send(
    JSON.stringify({
      t: 'hello',
      protocol: CLUSTER_PROTOCOL,
      role: 'peer',
      expectedNodeId: params.expectedNodeId,
      publicKey: params.publicKey,
      certificate: params.certificate,
      name: params.name,
      softwareVersion: SOFTWARE_VERSION,
      accessKey: params.accessKey,
      signature,
    } satisfies ClusterWireMessage),
  )
}

function startScriptedTlsServer(
  identity: { readonly nodeId: string; readonly certificate: string; readonly privateKey: string; readonly publicKey: string; readonly name: string },
  port: number,
  onHello: (
    ws: { send: (data: string) => void; close: (code?: number, reason?: string) => void; readonly nonce: string; readonly connNo: number },
    msg: Extract<ClusterWireMessage, { t: 'hello' }>,
  ) => void,
  onErrorMsg?: (msg: Extract<ClusterWireMessage, { t: 'error' }>) => void,
) {
  let connCount = 0
  const srv = Bun.serve<{ nonce: string; connNo: number }>({
    hostname: '127.0.0.1',
    port,
    tls: {
      cert: certificatePemOf(identity.certificate),
      key: privateKeyPemOf(identity.privateKey),
    },
    fetch(req, server) {
      if (new URL(req.url).pathname !== CLUSTER_PATH) return new Response('Not Found', { status: 404 })
      const nonce = randomBytes(32).toString('base64url')
      connCount += 1
      if (server.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { nonce, connNo: connCount } })) {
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
          onErrorMsg?.(msg)
          return
        }
        if (msg.t !== 'hello') return
        onHello(
          { send: (d) => ws.send(d), close: (c, r) => ws.close(c, r), nonce: ws.data.nonce, connNo: ws.data.connNo },
          msg,
        )
      },
    },
  })
  cleanups.push(() => srv.stop(true))
  return { server: srv, connCount: () => connCount }
}

function makeSignedWelcome(
  server: { readonly nodeId: string; readonly certificate: string; readonly privateKey: string; readonly publicKey: string; readonly name: string },
  nonce: string,
  clientNodeId: string,
): string {
  const sig = signClusterHandshake(
    {
      direction: 'welcome',
      nonce,
      expectedNodeId: clientNodeId,
      role: 'peer',
      publicKey: server.publicKey,
      name: server.name,
      softwareVersion: SOFTWARE_VERSION,
      accessKey: null,
    },
    server.privateKey,
  )
  return JSON.stringify({
    t: 'welcome',
    protocol: CLUSTER_PROTOCOL,
    nodeId: server.nodeId,
    publicKey: server.publicKey,
    certificate: server.certificate,
    name: server.name,
    softwareVersion: SOFTWARE_VERSION,
    signature: sig,
  })
}

describe('ClusterService 监听、配对、重连、TLS 钉扎与协议安全边界', () => {
  test('默认关闭监听、固定端口冲突不回退随机端口且不阻塞出站', async () => {
    const offHome = createTempMagic(cleanups, 'cl', 'off')
    const svcOff = startManagedService(cleanups, offHome, 'DefaultOff')
    await svcOff.start()
    expect(svcOff.getProjection()).toMatchObject({ listen: { enabled: false }, listening: false, peers: [] })
    expect(svcOff.getProjection().listenError).toBeUndefined()

    const portA = reservePort()
    const portB = reservePort()
    const homeB = createTempMagic(cleanups, 'cl', 'listen-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(cleanups, homeB, 'NodeB')
    await svcB.start()
    expect(svcB.getProjection().listening).toBe(true)
    expect(svcB.getProjection().listen.port).toBe(portB)

    const blocker = Bun.listen({ hostname: '127.0.0.1', port: portA, socket: { data() {} } })
    cleanups.push(() => blocker.stop(true))

    const homeA = createTempMagic(cleanups, 'cl', 'conflict-a')
    await setClusterListen(homeA, { enabled: true, host: '127.0.0.1', port: portA })
    const svcA = startManagedService(cleanups, homeA, 'NodeA')
    await svcA.start()
    expect(svcA.getProjection().listening).toBe(false)
    expect(svcA.getProjection().listen.port).toBe(portA)
    expect(svcA.getProjection().listenError).toContain(String(portA))

    const expB = await svcB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!expB.ok || !expB.encodedInvite) throw new Error('export failed')
    expect((await svcA.applyAction({ type: 'invite.import', invite: expB.encodedInvite })).ok).toBe(true)
    const onlineA = await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '冲突端口下出站上线')
    expect(onlineA.listening).toBe(false)
    expect(onlineA.peers[0]?.direction).toBe('outbound')
  })

  test('静态端口转发单次配对、welcome 丢失幂等重试、零密钥泄漏、热插拔自愈与双向建链字典序去重', async () => {
    const portB = reservePort()
    const portMap = reservePort()
    const logsA: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const logsB: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const homeA = createTempMagic(cleanups, 'cl', 'map-a')
    const homeB = createTempMagic(cleanups, 'cl', 'map-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(cleanups, homeB, 'EngineB', { logs: logsB })
    const svcA = startManagedService(cleanups, homeA, 'EngineA', { logs: logsA })
    await Promise.all([svcB.start(), svcA.start()])

    const fwd1 = startTcpForwarder(portMap, portB)
    cleanups.push(() => fwd1.stop())
    const expB = await svcB.applyAction({ type: 'invite.export' })
    if (!expB.ok || !expB.encodedInvite || !expB.invite) throw new Error('export failed')

    expect((await svcA.applyAction({ type: 'invite.import', invite: expB.encodedInvite, endpoint: `127.0.0.1:${portMap}`, label: 'mapped-b' })).ok).toBe(true)
    const [projA, projB] = await Promise.all([
      waitForProjection(svcA, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary !== undefined, 'A 上线'),
      waitForProjection(svcB, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary !== undefined, 'B 入站上线'),
    ])
    expect(projA.peers[0]).toMatchObject({ paired: true, direction: 'outbound', label: 'mapped-b' })
    expect(projA.peers[0]?.summary?.name).toBe('EngineB')
    expect(projA.peers[0]?.summary?.dataLocation).toBe(homeB.base)
    expect(projB.peers[0]).toMatchObject({ paired: true, direction: 'inbound', enabled: false })

    const diskA = loadNetworkFile(homeA)
    const diskB = loadNetworkFile(homeB)
    if (!diskA.ok || !diskB.ok) throw new Error('disk load failed')
    expect(diskA.network.peers[svcB.getProjection().nodeId!]?.pendingAccessKey).toBeUndefined()
    expect(diskB.network.peers[svcA.getProjection().nodeId!]?.target).toBeUndefined()
    const dump = JSON.stringify({ projA, projB, logsA, logsB })
    for (const secret of [
      diskA.network.identity!.privateKey,
      diskA.network.identity!.accessKey,
      diskB.network.identity!.privateKey,
      diskB.network.identity!.accessKey,
    ]) {
      expect(dump).not.toContain(secret)
    }

    fwd1.stop()
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', '转发器断开进入 reconnecting')
    const fwd2 = startTcpForwarder(portMap, portB)
    cleanups.push(() => fwd2.stop())
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary?.name === 'EngineB', '转发器恢复回到 online')

    // welcome 丢失后的幂等重试
    const idemHomeA = createTempMagic(cleanups, 'cl', 'idem-a')
    const ensuredIdemA = await ensureClusterIdentity(idemHomeA)
    if (!ensuredIdemA.ok) throw new Error('identity failed')
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: { ca: expB.invite!.certificate, serverName: clusterDnsNameOf(expB.invite!.nodeId), rejectUnauthorized: true },
      })
      ws.onerror = (e) => reject(new Error(String(e)))
      ws.onmessage = (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (msg?.t === 'challenge') {
          sendRawClusterHello(ws, {
            nonce: msg.nonce,
            expectedNodeId: expB.invite!.nodeId,
            publicKey: ensuredIdemA.network.identity!.publicKey,
            certificate: ensuredIdemA.network.identity!.certificate,
            privateKey: ensuredIdemA.network.identity!.privateKey,
            name: 'IdemA',
            accessKey: expB.invite!.accessKey,
          })
        } else if (msg?.t === 'welcome') {
          ws.close()
          resolve()
        }
      }
    })
    await waitForProjection(svcB, (p) => p.peers.some((peer) => peer.nodeId === ensuredIdemA.nodeId && peer.paired), 'B 落盘 paired')
    const idemSvcA = startManagedService(cleanups, idemHomeA, 'IdemA')
    await idemSvcA.start()
    const expDirectB = await svcB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!expDirectB.ok || !expDirectB.encodedInvite) throw new Error('export failed')
    expect((await idemSvcA.applyAction({ type: 'invite.import', invite: expDirectB.encodedInvite })).ok).toBe(true)
    await waitForProjection(idemSvcA, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.paired === true, '幂等重试完成配对')
    const idemDisk = loadNetworkFile(idemHomeA)
    expect(idemDisk.ok && idemDisk.network.peers[expB.invite.nodeId]?.pendingAccessKey).toBeUndefined()

    // 双向同时拨号按字典序去重
    const portD1 = reservePort()
    const portD2 = reservePort()
    const homeD1 = createTempMagic(cleanups, 'cl', 'dup1')
    const homeD2 = createTempMagic(cleanups, 'cl', 'dup2')
    await setClusterListen(homeD1, { enabled: true, host: '127.0.0.1', port: portD1 })
    await setClusterListen(homeD2, { enabled: true, host: '127.0.0.1', port: portD2 })
    const svcD1 = startManagedService(cleanups, homeD1, 'Dup1')
    const svcD2 = startManagedService(cleanups, homeD2, 'Dup2')
    await Promise.all([svcD1.start(), svcD2.start()])
    const [expD1, expD2] = await Promise.all([
      svcD1.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portD1}` }),
      svcD2.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portD2}` }),
    ])
    if (!expD1.ok || !expD2.ok || !expD1.encodedInvite || !expD2.encodedInvite) throw new Error('export failed')
    await Promise.all([
      svcD1.applyAction({ type: 'invite.import', invite: expD2.encodedInvite }),
      svcD2.applyAction({ type: 'invite.import', invite: expD1.encodedInvite }),
    ])
    const [pD1, pD2] = await Promise.all([
      waitForProjection(svcD1, (p) => p.peers[0]?.state === 'online', 'Dup1 online'),
      waitForProjection(svcD2, (p) => p.peers[0]?.state === 'online', 'Dup2 online'),
    ])
    await Bun.sleep(240)
    const d1Smaller = pD1.nodeId!.localeCompare(pD2.nodeId!) < 0
    expect(svcD1.getProjection().peers[0]?.direction).toBe(d1Smaller ? 'outbound' : 'inbound')
    expect(svcD2.getProjection().peers[0]?.direction).toBe(d1Smaller ? 'inbound' : 'outbound')
    expect(svcD1.getProjection().peers[0]?.lastError).toBeUndefined()
  })

  test('TLS 钉扎 MITM 防御、重放/自连/未认证/超限/伪造帧拒收与 peer.remove 并发防复活', async () => {
    const rogue = generateClusterIdentity()
    const mitmPort = reservePort()
    let upgradedCount = 0
    const receivedFrames: string[] = []
    const mitm = Bun.serve({
      hostname: '127.0.0.1',
      port: mitmPort,
      tls: { cert: rogue.identity.certificate, key: privateKeyPemOf(rogue.identity.privateKey) },
      fetch(req, srv) {
        if (srv.upgrade(req)) {
          upgradedCount++
          return undefined
        }
        return new Response('no', { status: 400 })
      },
      websocket: {
        message(_ws, msg) {
          receivedFrames.push(String(msg))
        },
      },
    })
    cleanups.push(() => mitm.stop(true))

    const portB = reservePort()
    const homeB = createTempMagic(cleanups, 'cl', 'sec-b')
    const homeA = createTempMagic(cleanups, 'cl', 'sec-a')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(cleanups, homeB, 'SecB')
    const svcA = startManagedService(cleanups, homeA, 'SecA')
    await Promise.all([svcB.start(), svcA.start()])
    const expB = await svcB.applyAction({ type: 'invite.export' })
    if (!expB.ok || !expB.encodedInvite || !expB.invite) throw new Error('export failed')
    const inviteB = expB.invite

    await svcA.applyAction({ type: 'invite.import', invite: expB.encodedInvite, endpoint: `127.0.0.1:${mitmPort}` })
    const attA = await waitForProjection(svcA, (p) => p.peers[0]?.state === 'attention', 'MITM attention')
    expect(attA.peers[0]?.lastError).toBe('TLS_VERIFICATION_FAILED')
    expect(upgradedCount).toBe(0)
    expect(receivedFrames).toEqual([])

    const tlsOpts = { ca: certificatePemOf(inviteB.certificate), serverName: clusterDnsNameOf(inviteB.nodeId), rejectUnauthorized: true }
    const sendAndCapture = (onMessage: (ws: WebSocket, msg: ClusterWireMessage) => void) =>
      new Promise<ClusterWireMessage[]>((resolve, reject) => {
        const out: ClusterWireMessage[] = []
        const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, { protocols: [CLUSTER_PROTOCOL], tls: tlsOpts })
        ws.onerror = (e) => reject(new Error(String(e)))
        ws.onmessage = (ev) => {
          const parsed = decodeClusterWireMessage(String(ev.data))
          if (parsed) {
            out.push(parsed)
            onMessage(ws, parsed)
          }
        }
        ws.onclose = () => resolve(out)
      })

    // 1) 重放 hello 帧
    const client1 = generateClusterIdentity()
    let capturedHello = ''
    const firstMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        const sig = signClusterHandshake(
          { direction: 'hello', nonce: msg.nonce, expectedNodeId: inviteB.nodeId, role: 'peer', publicKey: client1.identity.publicKey, name: 'ReplayClient', softwareVersion: SOFTWARE_VERSION, accessKey: inviteB.accessKey },
          client1.identity.privateKey,
        )
        capturedHello = JSON.stringify({ t: 'hello', protocol: CLUSTER_PROTOCOL, role: 'peer', expectedNodeId: inviteB.nodeId, publicKey: client1.identity.publicKey, certificate: client1.identity.certificate, name: 'ReplayClient', softwareVersion: SOFTWARE_VERSION, accessKey: inviteB.accessKey, signature: sig })
        ws.send(capturedHello)
      } else if (msg.t === 'welcome') {
        ws.close()
      }
    })
    expect(firstMsgs.some((m) => m.t === 'welcome')).toBe(true)
    const replayMsgs = await sendAndCapture((ws, msg) => { if (msg.t === 'challenge') ws.send(capturedHello) })
    expect(replayMsgs.some((m) => m.t === 'error' && m.code === 'AUTH_FAILED')).toBe(true)

    // 2) 自连 / 未认证发 ping / 超限帧
    const diskB = loadNetworkFile(homeB)
    if (!diskB.ok) throw new Error('load failed')
    const idB = diskB.network.identity!
    const selfMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        sendRawClusterHello(ws, { nonce: msg.nonce, expectedNodeId: inviteB.nodeId, publicKey: idB.publicKey, certificate: idB.certificate, privateKey: idB.privateKey, name: 'SelfB', accessKey: idB.accessKey })
      }
    })
    expect(selfMsgs.some((m) => m.t === 'error' && m.code === 'SELF_CONNECTION')).toBe(true)
    const unauthMsgs = await sendAndCapture((ws, msg) => { if (msg.t === 'challenge') ws.send(JSON.stringify({ t: 'ping', id: 'early' })) })
    expect(unauthMsgs.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)
    const overMsgs = await sendAndCapture((ws, msg) => { if (msg.t === 'challenge') ws.send(JSON.stringify({ t: 'ping', id: 'x'.repeat(CLUSTER_MAX_FRAME_BYTES) })) })
    expect(overMsgs.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)

    // 3) 认证后伪造 summary nodeId → attention + PROTOCOL_ERROR
    await svcB.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: rogue.nodeId, publicKey: rogue.identity.publicKey, certificate: rogue.identity.certificate, accessKey: rogue.identity.accessKey },
      endpoint: `127.0.0.1:${reservePort()}`,
    })
    await svcB.applyAction({ type: 'peer.enabled', nodeId: rogue.nodeId, enabled: false })
    const spoofMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        sendRawClusterHello(ws, { nonce: msg.nonce, expectedNodeId: inviteB.nodeId, publicKey: rogue.identity.publicKey, certificate: rogue.identity.certificate, privateKey: rogue.identity.privateKey, name: 'RogueClient', accessKey: inviteB.accessKey })
      } else if (msg.t === 'welcome') {
        ws.send(JSON.stringify({ t: 'summary', summary: { nodeId: 'f'.repeat(64), name: 'Spoof', dataLocation: '/tmp/spoof', softwareVersion: SOFTWARE_VERSION, clusterProtocol: CLUSTER_PROTOCOL } }))
      }
    })
    expect(spoofMsgs.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)
    await waitForProjection(svcB, (p) => p.peers.some((x) => x.nodeId === rogue.nodeId && x.state === 'attention' && x.lastError === 'PROTOCOL_ERROR'), '伪造 summary 进 attention')

    // 4) peer.remove 与入站握手并发不复活
    const raceClient = generateClusterIdentity()
    await sendAndCapture((ws, msg) => {
      if (msg.t !== 'challenge') return
      sendRawClusterHello(ws, { nonce: msg.nonce, expectedNodeId: inviteB.nodeId, publicKey: raceClient.identity.publicKey, certificate: raceClient.identity.certificate, privateKey: raceClient.identity.privateKey, name: 'Race', accessKey: inviteB.accessKey })
      void svcB.applyAction({ type: 'peer.remove', nodeId: raceClient.nodeId })
    })
    await svcB.applyAction({ type: 'peer.remove', nodeId: raceClient.nodeId })
    const afterRemove = await waitForProjection(svcB, (p) => !p.peers.some((x) => x.nodeId === raceClient.nodeId), 'remove 不复活')
    expect(afterRemove.peers.some((x) => x.nodeId === raceClient.nodeId)).toBe(false)
  })

  test('地址修改免重配、全量重置吊销、退避改址/时钟唤醒与半开黑洞探活、握手工超时与停监听清退', async () => {
    const busyPort = reservePort()
    const blocker = Bun.listen({ hostname: '127.0.0.1', port: busyPort, socket: { data() {} } })
    cleanups.push(() => blocker.stop(true))

    const portB = reservePort()
    const portMap1 = reservePort()
    const portMap2 = reservePort()
    const homeB = createTempMagic(cleanups, 'cl', 'ops-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(cleanups, homeB, 'OpsB')
    await svcB.start()

    const busyRes = await svcB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: busyPort })
    expect(busyRes.ok).toBe(false)
    expect(busyRes.projection.listening).toBe(false)
    expect(busyRes.projection.listenError).toContain(String(busyPort))

    expect((await svcB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })).ok).toBe(true)
    const expB = await svcB.applyAction({ type: 'invite.export' })
    if (!expB.ok || !expB.encodedInvite || !expB.invite) throw new Error('export failed')
    const nodeIdB = expB.invite.nodeId

    const fwd1 = startTcpForwarder(portMap1, portB)
    const fwd2 = startTcpForwarder(portMap2, portB)
    cleanups.push(() => fwd1.stop(), () => fwd2.stop())

    let fakeClock = 1_000_000
    const homeA = createTempMagic(cleanups, 'cl', 'ops-a')
    const svcA = createClusterService({
      magic: homeA,
      name: 'OpsA',
      softwareVersion: SOFTWARE_VERSION,
      timings: { handshakeTimeoutMs: 140, pingIntervalMs: 60_000, pongTimeoutMs: 140, backoffMs: [30_000], jitterRatio: 0, wakeWatchIntervalMs: 30, wakeJumpThresholdMs: 5_000, now: () => fakeClock },
    })
    cleanups.push(() => svcA.close())
    await svcA.start()

    // 退避期改址立即重连
    await svcA.applyAction({ type: 'invite.import', invite: expB.encodedInvite, endpoint: `127.0.0.1:${reservePort()}` })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', '进入 30s 退避')
    expect((await svcA.applyAction({ type: 'peer.endpoint', nodeId: nodeIdB, endpoint: `127.0.0.1:${portMap1}` })).ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '退避期改址立即上线', 2_500)

    // 免重配更新地址到 fwd2 + 停监听退避由时钟跳变立即唤醒 + 入站停监听变 offline
    expect((await svcA.applyAction({ type: 'peer.endpoint', nodeId: nodeIdB, endpoint: `127.0.0.1:${portMap2}` })).ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.endpoint === `127.0.0.1:${portMap2}`, '切到 fwd2')
    expect(fwd2.connectionCount()).toBeGreaterThanOrEqual(1)

    expect((await svcB.applyAction({ type: 'listen.set', enabled: false })).ok).toBe(true)
    await waitForProjection(svcB, (p) => !p.listening && p.peers.every((x) => x.state === 'offline'), '停监听仅入站转 offline')
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', 'B 停监听后 A 进退避')
    expect((await svcB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })).ok).toBe(true)
    fakeClock += 60_000
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '休眠唤醒立即重连', 2_500)

    // 黑洞半开死连接 + 时钟跳变立即 ping 探活
    const bhPort = reservePort()
    const bh = startBlackholeProxy(bhPort, portB)
    cleanups.push(() => bh.stop())
    await svcA.applyAction({ type: 'peer.endpoint', nodeId: nodeIdB, endpoint: `127.0.0.1:${bhPort}` })
    await waitUntil(() => bh.connectionCount() >= 1 && svcA.getProjection().peers[0]?.state === 'online' && svcA.getProjection().peers[0]?.endpoint === `127.0.0.1:${bhPort}`, '经黑洞代理上线')
    bh.freezeCurrent({ suppressClose: false })
    fakeClock += 60_000
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', '唤醒探活识别黑洞死连接', 1_500)

    // 切回直连端口后，全量 reset 吊销旧凭据 → attention(AUTH_FAILED)，再导入新邀请恢复 + 移除重置
    expect((await svcA.applyAction({ type: 'peer.endpoint', nodeId: nodeIdB, endpoint: `127.0.0.1:${portB}` })).ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '切回直连上限', 2_500)
    expect((await svcB.applyAction({ type: 'peer.endpoint', nodeId: svcA.getSelfNodeId()!, endpoint: '' })).ok).toBe(false)
    expect((await svcB.applyAction({ type: 'pairing.reset' })).ok).toBe(true)
    expect(svcB.getProjection().peers).toEqual([])
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting' || p.peers[0]?.state === 'attention', 'reset 断开后 A 离开 online')
    fakeClock += 60_000
    const attAfterReset = await waitForProjection(svcA, (p) => p.peers[0]?.state === 'attention', 'reset 后 A 进 attention')
    expect(attAfterReset.peers[0]?.lastError).toBe('AUTH_FAILED')

    const freshExp = await svcB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!freshExp.ok || !freshExp.encodedInvite) throw new Error('fresh export failed')
    expect((await svcA.applyAction({ type: 'invite.import', invite: freshExp.encodedInvite })).ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '导入新邀请恢复')
    expect((await svcA.applyAction({ type: 'pairing.reset' })).ok).toBe(true)
    expect(svcA.getProjection().peers[0]).toMatchObject({ paired: false, enabled: false, state: 'offline' })

    // 握手超时不卡 connecting 并自动恢复
    const stallPort = reservePort()
    const stallHome = createTempMagic(cleanups, 'cl', 'stall-s')
    const ensStall = await ensureClusterIdentity(stallHome)
    if (!ensStall.ok) throw new Error('identity failed')
    let stallAttempts = 0
    const stallSrv = startScriptedTlsServer(
      { nodeId: ensStall.nodeId, ...ensStall.network.identity!, name: 'StallS' },
      stallPort,
      (ws, msg) => {
        stallAttempts += 1
        if (stallAttempts >= 2) {
          ws.send(makeSignedWelcome({ nodeId: ensStall.nodeId, ...ensStall.network.identity!, name: 'StallS' }, ws.nonce, msg.publicKey ? ensStall.nodeId : ''))
        }
      },
    )
    void stallSrv
    const clientStallHome = createTempMagic(cleanups, 'cl', 'stall-c')
    const stallClient = startManagedService(cleanups, clientStallHome, 'StallC', {
      timings: { handshakeTimeoutMs: 110, pingIntervalMs: 5_000, pongTimeoutMs: 110, backoffMs: [30, 60], jitterRatio: 0 },
    })
    await stallClient.start()
    await stallClient.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: ensStall.nodeId, publicKey: ensStall.network.identity!.publicKey, certificate: ensStall.network.identity!.certificate, accessKey: ensStall.network.identity!.accessKey, suggestedEndpoint: `127.0.0.1:${stallPort}` },
    })
    await waitForProjection(stallClient, (p) => p.peers[0]?.state === 'reconnecting' && stallAttempts >= 1, '握手超时进入 reconnecting')
  })

  test('DUPLICATE_CONNECTION 与 commitOutboundPairing 异步竞态：认证前/仅活跃出站均重连、同 tick 紧随帧回放且失败拨号不覆写在线入站、并发 remove 不毒化', async () => {
    // 1) 认证前 DUPLICATE_CONNECTION & post-auth DUPLICATE_CONNECTION & welcome 同 tick 紧随帧/DUPLICATE_CONNECTION
    const magicSrv = createTempMagic(cleanups, 'cl', 'race-srv')
    const ensSrv = await ensureClusterIdentity(magicSrv)
    if (!ensSrv.ok) throw new Error('identity failed')
    const srvIdent = { nodeId: ensSrv.nodeId, ...ensSrv.network.identity!, name: 'RaceSrv' }

    const magicClient = createTempMagic(cleanups, 'cl', 'race-cli')
    const clientErrors: ClusterWireMessage[] = []
    const srvPort = reservePort()
    const hugeText = 'L'.repeat(80 * 1024)
    const scripted = startScriptedTlsServer(
      srvIdent,
      srvPort,
      (ws) => {
        const net = loadNetworkFile(magicClient)
        const cId = net.ok ? net.nodeId! : ''
        if (ws.connNo === 1) {
          // 认证前直接 DUPLICATE_CONNECTION → 仍调度重连
          ws.send(JSON.stringify({ t: 'error', code: 'DUPLICATE_CONNECTION' }))
          ws.close(1000, 'pre-auth-dup')
          return
        }
        ws.send(makeSignedWelcome(srvIdent, ws.nonce, cId))
        if (ws.connNo === 2) {
          // 同 tick 紧随 welcome 发送 summary + stream.open + >64 KiB stream.frame
          ws.send(JSON.stringify({ t: 'summary', summary: { nodeId: srvIdent.nodeId, name: 'fast-srv-sum', dataLocation: '/remote/d', softwareVersion: SOFTWARE_VERSION, clusterProtocol: CLUSTER_PROTOCOL } }))
          ws.send(JSON.stringify({ t: 'stream.open', streamId: 'early-s1', kind: 'observer' }))
          ws.send(JSON.stringify({ t: 'stream.frame', streamId: 'early-s1', payload: { t: 'line', text: hugeText } }))
          // 仅活跃出站进入 online 后再收 DUPLICATE_CONNECTION → 离开 online 并重连
          setTimeout(() => {
            try {
              ws.send(JSON.stringify({ t: 'error', code: 'DUPLICATE_CONNECTION' }))
              ws.close(1000, 'post-auth-dup')
            } catch {}
          }, 40)
        }
      },
      (err) => clientErrors.push(err),
    )

    const raceCluster = startManagedService(cleanups, magicClient, 'RaceCli', { timings: FAST_TIMINGS })
    await raceCluster.start()
    const trace: ClusterPeerConnectionState[] = []
    const replayOrder: string[] = []
    raceCluster.onPeerState((id, st) => { if (id === srvIdent.nodeId) trace.push(st) })
    raceCluster.onPeerMessage((id, msg) => {
      if (id !== srvIdent.nodeId) return
      if (msg.t === 'stream.open') replayOrder.push(`open:${msg.streamId}`)
      if (msg.t === 'stream.frame') replayOrder.push(`frame:${String((msg.payload as { text?: string }).text?.length)}`)
    })
    await raceCluster.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: srvIdent.nodeId, publicKey: srvIdent.publicKey, certificate: srvIdent.certificate, accessKey: srvIdent.accessKey, suggestedEndpoint: `127.0.0.1:${srvPort}` },
    })
    await waitUntil(() => scripted.connCount() >= 3 && raceCluster.getPeer(srvIdent.nodeId)?.state === 'online' && replayOrder.length === 2, '竞态重连与同 tick 回放恢复 online')
    expect(replayOrder).toEqual(['open:early-s1', `frame:${hugeText.length}`])
    expect(clientErrors).toEqual([])
    const firstOnline = trace.indexOf('online')
    expect(firstOnline).toBeGreaterThanOrEqual(0)
    expect(trace.slice(firstOnline + 1)).toContain('reconnecting')

    // 2) superseded-by-preferred-inbound 恢复 + 并发 peer.remove 不阻断或毒化存活节点
    const { smaller, larger } = await createOrderedIdentities(cleanups, 'sup')
    const smallerPort = reservePort()
    const largerPort = reservePort()
    let smallerConn = 0
    let holdFirst = true
    const supMock = startScriptedTlsServer(
      { nodeId: smaller.nodeId, ...smaller.identity, name: 'SmallerMock' },
      smallerPort,
      (ws) => {
        smallerConn += 1
        const cNo = ws.connNo
        const net = loadNetworkFile(larger.magic)
        const lId = net.ok ? net.nodeId! : ''
        if (cNo === 1) {
          const check = setInterval(() => {
            if (!holdFirst) {
              clearInterval(check)
              try { ws.close(1000, 'release-hold') } catch {}
            }
          }, 10)
          return
        }
        ws.send(makeSignedWelcome({ nodeId: smaller.nodeId, ...smaller.identity, name: 'SmallerMock' }, ws.nonce, lId))
      },
    )
    void supMock
    const largerCluster = startManagedService(cleanups, larger.magic, 'LargerSup', { timings: FAST_TIMINGS })
    await largerCluster.start()
    await largerCluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: largerPort })
    const lExp = await largerCluster.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${largerPort}` })
    if (!lExp.ok || !lExp.invite) throw new Error('export failed')

    // 提前种一个无关节点，并在 commitPairing 瞬时移除
    const stray = generateClusterIdentity()
    await largerCluster.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: stray.nodeId, publicKey: stray.identity.publicKey, certificate: stray.identity.certificate, accessKey: stray.identity.accessKey, suggestedEndpoint: `127.0.0.1:${reservePort()}` },
    })

    await largerCluster.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: smaller.nodeId, publicKey: smaller.identity.publicKey, certificate: smaller.identity.certificate, accessKey: smaller.identity.accessKey, suggestedEndpoint: `127.0.0.1:${smallerPort}` },
    })
    await waitUntil(() => smallerConn >= 1, 'larger outbound hit smallerMock')
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${largerPort}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: { ca: certificatePemOf(larger.identity.certificate), serverName: clusterDnsNameOf(larger.nodeId), rejectUnauthorized: true },
      })
      ws.onerror = (e) => reject(new Error(String(e)))
      ws.onmessage = (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (msg?.t === 'challenge') {
          sendRawClusterHello(ws, { nonce: msg.nonce, expectedNodeId: larger.nodeId, publicKey: smaller.identity.publicKey, certificate: smaller.identity.certificate, privateKey: smaller.identity.privateKey, name: 'SmallerMock', accessKey: lExp.invite!.accessKey })
          void largerCluster.applyAction({ type: 'peer.remove', nodeId: stray.nodeId })
        } else if (msg?.t === 'welcome') {
          holdFirst = false
          ws.close(1000, 'drop-after-welcome')
          resolve()
        }
      }
    })
    await waitUntil(() => smallerConn >= 2 && largerCluster.getPeer(smaller.nodeId)?.state === 'online', 'superseded + remove 并发后恢复 online')

    // 3) 失败出站 AUTH_FAILED / TLS 错证绝不覆写已在线入站连接
    const { smaller: s2, larger: l2 } = await createOrderedIdentities(cleanups, 'inb-keep')
    const s2Port = reservePort()
    const rogueOutPort = reservePort()
    let failOut: (() => void) | undefined
    startScriptedTlsServer(
      { nodeId: l2.nodeId, ...l2.identity, name: 'RogueOut' },
      rogueOutPort,
      (ws) => { failOut = () => { ws.send(JSON.stringify({ t: 'error', code: 'AUTH_FAILED' })); ws.close(1008, 'AUTH_FAILED') } },
    )
    const s2Cluster = startManagedService(cleanups, s2.magic, 'S2InbKeep', { timings: FAST_TIMINGS })
    const l2Cluster = startManagedService(cleanups, l2.magic, 'L2InbKeep', { timings: FAST_TIMINGS })
    await Promise.all([s2Cluster.start(), l2Cluster.start()])
    await s2Cluster.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: s2Port })
    const s2Exp = await s2Cluster.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${s2Port}` })
    if (!s2Exp.ok || !s2Exp.encodedInvite) throw new Error('export failed')
    await s2Cluster.applyAction({
      type: 'invite.import',
      invite: { version: 1, nodeId: l2.nodeId, publicKey: l2.identity.publicKey, certificate: l2.identity.certificate, accessKey: l2.identity.accessKey, suggestedEndpoint: `127.0.0.1:${rogueOutPort}` },
    })
    await waitUntil(() => failOut !== undefined, 's2 outbound reached rogueOut')
    await l2Cluster.applyAction({ type: 'invite.import', invite: s2Exp.encodedInvite })
    await waitForProjection(s2Cluster, (p) => p.peers.some((x) => x.nodeId === l2.nodeId && x.state === 'online' && x.direction === 'inbound'), '入站 online')
    failOut!()
    await Bun.sleep(80)
    expect(s2Cluster.getPeer(l2.nodeId)).toMatchObject({ state: 'online', direction: 'inbound' })
    expect(s2Cluster.getPeer(l2.nodeId)?.lastError).toBeUndefined()
  })
})

describe('ClusterRouter 多路复用、5–6.5 MiB 分块重组与背压优先级', () => {
  test('未认证帧拒收、RPC 往返/异常/超时/下线、并发流与分块上限及 16/32 MiB 内存超限拒收', async () => {
    const { clusterA, clusterB, nodeAId, nodeBId, portB, magicB } = await createOnlineClusterPair(cleanups, 'rtr')
    const routerA = createClusterRouter({ cluster: clusterA, defaultRpcTimeoutMs: 250, chunkTimeoutMs: 5_000 })
    const routerB = createClusterRouter({ cluster: clusterB, defaultRpcTimeoutMs: 250, chunkTimeoutMs: 5_000 })
    cleanups.push(() => routerA.close(), () => routerB.close())

    // 未认证直接发 rpc.req 与 >64 KiB 帧 → 1008 PROTOCOL_ERROR
    const inv = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    if (!inv.ok || !inv.invite) throw new Error('export failed')
    const unauthWs = await new Promise<{ errors: ClusterWireMessage[]; code: number }>((resolve) => {
      const errors: ClusterWireMessage[] = []
      const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: { ca: certificatePemOf(inv.invite!.certificate), serverName: clusterDnsNameOf(inv.invite!.nodeId), rejectUnauthorized: true },
      })
      ws.onmessage = (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (msg?.t === 'challenge') ws.send(JSON.stringify({ t: 'rpc.req', id: 'bad-1', method: 'workspace.list', params: {} }))
        else if (msg?.t === 'error') errors.push(msg)
      }
      ws.onclose = (ev) => resolve({ errors, code: ev.code })
    })
    expect(unauthWs).toEqual({ errors: [{ t: 'error', code: 'PROTOCOL_ERROR' }], code: 1008 })
    void magicB

    // RPC 正常、业务异常、UNSUPPORTED、TIMEOUT 与 >16 MiB rpc.chunk 立即 INTERNAL
    let slowRpcId: string | undefined
    cleanups.push(clusterB.onPeerMessage((_peer, msg) => {
      if (msg.t === 'rpc.req' && msg.method === 'workspace.list' && msg.params['tag'] === 'oversized-rpc') slowRpcId = msg.id
    }))
    routerB.registerRpcHandler('workspace.list', async (peerId, params) => {
      if (params['tag'] === 'oversized-rpc') await Bun.sleep(4_000)
      return { fromPeer: peerId, echo: params['tag'] }
    })
    routerB.registerRpcHandler('workspace.validate', () => { throw new ClusterRpcError('INVALID_PATH', '远端路径不存在') })
    routerB.registerRpcHandler('native.inspect', async () => { await Bun.sleep(500); return { never: true } })
    routerB.registerRpcHandler('native.history', (_peer, params) => ({
      done: true,
      entries: [{ id: 1, kind: 'assistant', at: 1, content: { text: `RPC-${String(params['session'])}-` + 'R'.repeat(350 * 1024) } }],
      events: [],
    }))

    expect(await routerA.callRpc(nodeBId, 'workspace.list', { tag: 'hi' })).toEqual({ ok: true, result: { fromPeer: nodeAId, echo: 'hi' } })
    expect(await routerA.callRpc(nodeBId, 'workspace.validate', {})).toEqual({ ok: false, code: 'INVALID_PATH', error: '远端路径不存在' })
    expect(clusterA.getPeer(nodeBId)?.state).toBe('online')
    expect((await routerA.callRpc(nodeBId, 'session.resolve', { query: 'x' }))).toMatchObject({ ok: false, code: 'UNSUPPORTED' })
    expect((await routerA.callRpc(nodeBId, 'native.inspect', { session: 's1' }, 100))).toMatchObject({ ok: false, code: 'TIMEOUT' })

    // 10 路并发 >256 KiB RPC 排队全部成功
    const rpcBatch = await Promise.all(Array.from({ length: 10 }, (_, i) => routerA.callRpc<{ entries: { content: { text: string } }[] }>(nodeBId, 'native.history', { session: `s-${i}` })))
    expect(rpcBatch.every((r, i) => r.ok && r.result.entries[0]?.content.text.startsWith(`RPC-s-${i}-`))).toBe(true)

    // >16 MiB rpc.chunk 立即拒收并返回 INTERNAL
    const overRpcP = routerA.callRpc(nodeBId, 'workspace.list', { tag: 'oversized-rpc' }, 10_000)
    const capturedRpcId = await waitUntil(() => slowRpcId, 'captured oversized rpc')
    const halfMb = 'A'.repeat(512 * 1024)
    for (let i = 0; i < 34; i += 1) {
      clusterB.sendToPeer(nodeAId, { t: 'rpc.chunk', id: capturedRpcId, chunkId: 'over-rpc', index: i, total: 34, data: halfMb })
    }
    const overRpcRes = await overRpcP
    expect(overRpcRes).toMatchObject({ ok: false, code: 'INTERNAL' })

    // 6 路并发流分块、毒化分块不阻塞 6.5 MiB 重组与高优 stop 插队、单流 >16 MiB 与对端 >32 MiB 拒收释放
    const gotByStream = new Map<string, Wire[]>()
    let streamClosed = false
    routerB.registerStreamHandler('client', (_peer, streamId, link) => {
      const list: Wire[] = []
      gotByStream.set(streamId, list)
      link.onMessage((m) => {
        list.push(m)
        if (m.t === 'stop') link.send({ t: 'line', text: `stop-ack:${m.session}` })
      })
      link.onClose(() => { if (streamId === streams[0]?.streamId) streamClosed = true })
      link.send({ t: 'line', text: `early:${streamId}` })
      return { ok: true }
    })

    const openResults = await Promise.all(Array.from({ length: 6 }, () => routerA.openStream(nodeBId, 'client')))
    const streams = openResults.filter((s): s is Extract<typeof s, { ok: true }> => s.ok)
    expect(streams).toHaveLength(6)
    const earlyOn0: Wire[] = []
    streams[0]!.link.onMessage((m) => earlyOn0.push(m))
    await waitUntil(() => earlyOn0.some((m) => m.t === 'line' && m.text === `early:${streams[0]!.streamId}`), 'early-welcome 顺序到达')

    // 毒化残缺分块后立刻发 6.5 MiB 大图 + stop，不触发 30s chunk.conflict
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[0]!.streamId, chunkId: 'poison', index: 0, total: 3, data: '{"t":"line' })).toBe(true)
    const hugeImg = 'B'.repeat(6_500_000)
    expect(streams[0]!.link.send({
      t: 'cmd', gen: 1, cmd: { type: 'input.submit', text: '6.5M', refs: [{ kind: 'image', at: 0, marker: '@h.png', source: '/tmp/h.png', label: 'h.png', name: 'h.png', mime: 'image/png', data: hugeImg }] },
    })).toBe(true)
    expect(streams[0]!.link.send({ t: 'stop', session: 'urgent-s', scope: 'run' })).toBe(true)
    await waitUntil(() => (gotByStream.get(streams[0]!.streamId)?.length ?? 0) === 2, '6.5 MiB + stop 到达')
    await waitUntil(() => earlyOn0.some((m) => m.t === 'line' && m.text === 'stop-ack:urgent-s'), 'stop-ack 回传')

    // 6 路并发 420 KiB 流分块排队全送达
    for (let i = 1; i < 6; i += 1) expect(streams[i]!.link.send({ t: 'line', text: `S${i}-` + 'S'.repeat(420 * 1024) })).toBe(true)
    await waitUntil(() => streams.slice(1).every((s, idx) => gotByStream.get(s.streamId)?.some((m) => m.t === 'line' && m.text.startsWith(`S${idx + 1}-`))), '6 路流排队全到达', 10_000)

    // 单重组 >16 MiB 拒收后立刻恢复，且对端累计 >32 MiB 拒收
    const s0List = gotByStream.get(streams[0]!.streamId)!
    s0List.length = 0
    for (let i = 0; i < 34; i += 1) clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[0]!.streamId, chunkId: 'over-s', index: i, total: 34, data: halfMb })
    await Bun.sleep(60)
    expect(s0List).toHaveLength(0)
    clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[0]!.streamId, chunkId: 'ok-s', index: 0, total: 1, data: JSON.stringify({ t: 'line', text: 'ok-after-over' }) })
    await waitUntil(() => s0List.some((m) => m.t === 'line' && m.text === 'ok-after-over'), '超限清理后立即恢复')

    const sCList = gotByStream.get(streams[3]!.streamId)!
    sCList.length = 0
    for (let i = 0; i < 23; i += 1) {
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[1]!.streamId, chunkId: 'ca', index: i, total: 24, data: halfMb })
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[2]!.streamId, chunkId: 'cb', index: i, total: 24, data: halfMb })
      clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: streams[3]!.streamId, chunkId: 'cc', index: i, total: 23, data: halfMb })
    }
    await Bun.sleep(60)
    expect(sCList).toHaveLength(0)

    streams[0]!.link.close()
    await waitUntil(() => streamClosed, '对端感知流关闭')

    // 关闭 B → PEER_OFFLINE
    await clusterB.close()
    await waitUntil(() => clusterA.getPeer(nodeBId)?.state !== 'online', 'peer offline')
    expect((await routerA.callRpc(nodeBId, 'workspace.list', {}))).toMatchObject({ ok: false, code: 'PEER_OFFLINE' })
  })

  test('分块超时与并发槽位恢复、socket 关闭/停监听立即退出等待及背压严格帧序重试', async () => {
    // 1) 分块超时 (120ms) 与并发槽位上限 (4)
    const { clusterA, clusterB, nodeBId } = await createOnlineClusterPair(cleanups, 'rtr-to')
    const rA = createClusterRouter({ cluster: clusterA, chunkTimeoutMs: 120 })
    const rB = createClusterRouter({ cluster: clusterB, chunkTimeoutMs: 120 })
    cleanups.push(() => rA.close(), () => rB.close())
    const delivered: Wire[] = []
    rB.registerStreamHandler('client', (_p, _s, link) => { link.onMessage((m) => delivered.push(m)); return { ok: true } })
    const opened5 = await Promise.all(Array.from({ length: 5 }, () => rA.openStream(nodeBId, 'client')))
    const sIds = opened5.map((s) => { if (!s.ok) throw new Error('open failed'); return s.streamId })
    for (let i = 0; i < 4; i += 1) clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sIds[i]!, chunkId: `c${i}`, index: 0, total: 2, data: 'eyJ0Ij' })
    clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sIds[4]!, chunkId: 'c4', index: 0, total: 1, data: Buffer.from(JSON.stringify({ t: 'line', text: 'drop' })).toString('base64') })
    await Bun.sleep(170)
    expect(delivered).toHaveLength(0)
    clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: sIds[4]!, chunkId: 'c5', index: 0, total: 1, data: Buffer.from(JSON.stringify({ t: 'line', text: 'ok' })).toString('base64') })
    await waitUntil(() => delivered.some((m) => m.t === 'line' && m.text === 'ok'), '分块超时释放槽位后恢复')

    // 2) waitForPeerCapacity 在 socket 硬断与 stopListener 时立即返回 false（不卡 30s）
    const pReal = reservePort()
    const pProxy = reservePort()
    const fwd = startTcpForwarder(pProxy, pReal)
    cleanups.push(() => fwd.stop())
    const mA = createTempMagic(cleanups, 'cl', 'cap-a')
    const mB = createTempMagic(cleanups, 'cl', 'cap-b')
    const slowTimings: ClusterServiceTimings = { ...FAST_TIMINGS, slowConsumerGraceMs: 30_000 }
    const cA = startManagedService(cleanups, mA, 'cap-a', { timings: slowTimings })
    const cB = startManagedService(cleanups, mB, 'cap-b', { timings: slowTimings })
    await Promise.all([cA.start(), cB.start()])
    await cB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: pReal })
    const cInv = await cB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${pProxy}` })
    if (!cInv.ok || !cInv.encodedInvite) throw new Error('export failed')
    const cImp = await cA.applyAction({ type: 'invite.import', invite: cInv.encodedInvite })
    const idB = cImp.ok ? cImp.nodeId! : ''
    const idA = cA.getSelfNodeId()!
    await waitUntil(() => cA.getPeer(idB)?.state === 'online' && cB.getPeer(idA)?.state === 'online', 'cap pair online')
    const bigFrame: ClusterWireMessage = { t: 'stream.frame', streamId: 'sat', payload: { t: 'line', text: 'X'.repeat(600_000) } }
    let satOut = false
    for (let i = 0; i < 60; i += 1) if (!cA.sendToPeer(idB, bigFrame, 'normal')) { satOut = true; break }
    expect(satOut).toBe(true)
    const outStart = Date.now()
    const outP = cA.waitForPeerCapacity(idB, 600_000, 'normal', 30_000)
    fwd.dropActive()
    expect(await outP).toBe(false)
    expect(Date.now() - outStart).toBeLessThan(2_500)

    await waitUntil(() => cB.getPeer(idA)?.state === 'online', 'reconnected for inbound drop')
    let satIn = false
    for (let i = 0; i < 60; i += 1) if (!cB.sendToPeer(idA, bigFrame, 'normal')) { satIn = true; break }
    expect(satIn).toBe(true)
    const inStart = Date.now()
    const inP = cB.waitForPeerCapacity(idA, 600_000, 'normal', 30_000)
    const stopP = cB.applyAction({ type: 'listen.set', enabled: false })
    expect(await inP).toBe(false)
    await stopP
    expect(Date.now() - inStart).toBeLessThan(2_500)

    // 3) 背压下 welcome/native.error/bye 不被 stream.close 超车，且多轮 drain 竞争下 enqueueNormalFrame / enqueueStreamClose 不丢帧
    const peer1 = '1'.repeat(64)
    const peer2 = '2'.repeat(64)
    const highQ: ClusterWireMessage[] = []
    const normalQ: ClusterWireMessage[] = []
    const waiters: (() => void)[] = []
    const aListeners = new Set<(id: ClusterNodeId, m: ClusterWireMessage) => void>()
    const bListeners = new Set<(id: ClusterNodeId, m: ClusterWireMessage) => void>()
    let backlogged = false
    let failFrame = 5
    let failClose = 4
    let frameWaits = 0
    const closeTimeouts: number[] = []
    const sentPriorityOrder: Wire[] = []
    const makePeer = (id: string): ClusterPeerStatus => ({ nodeId: id, name: id.slice(0, 4), paired: true, state: 'online', enabled: true })
    const flushMock = () => {
      backlogged = false
      while (waiters.length > 0) waiters.shift()!()
      while (highQ.length > 0 || normalQ.length > 0) {
        const next = highQ.length > 0 ? highQ.shift()! : normalQ.shift()!
        for (const l of bListeners) l(peer1, next)
      }
    }
    const mockA: ClusterService = {
      async start() {}, async reload() {}, async reconnectNow() {}, async close() {},
      getProjection: () => ({ nodeId: peer1, listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [makePeer(peer2)] }),
      getSelfNodeId: () => peer1,
      getPeer: (id) => (id === peer2 ? makePeer(peer2) : undefined),
      getPeerConnEpoch: () => 1,
      subscribe: () => () => {},
      sendToPeer(_id, msg, priority) {
        const p: ClusterSendPriority = priority ?? (msg.t === 'ping' || msg.t === 'pong' || msg.t === 'stream.opened' || msg.t === 'rpc.res' ? 'high' : 'normal')
        if (p === 'high') {
          if (backlogged) highQ.push(msg)
          else queueMicrotask(() => { for (const l of bListeners) l(peer1, msg) })
          return true
        }
        if (backlogged) return false
        if (msg.t === 'stream.frame' && failFrame > 0) { failFrame -= 1; return false }
        if (msg.t === 'stream.close' && failClose > 0) { failClose -= 1; return false }
        queueMicrotask(() => { for (const l of bListeners) l(peer1, msg) })
        return true
      },
      async waitForPeerCapacity(_id, _bytes, _p, timeoutMs) {
        if (timeoutMs !== undefined) closeTimeouts.push(timeoutMs)
        else frameWaits += 1
        if (backlogged) return new Promise<boolean>((r) => waiters.push(() => r(true)))
        await Bun.sleep(10)
        return true
      },
      onPeerMessage(l) { aListeners.add(l); return () => aListeners.delete(l) },
      onPeerState: () => () => {},
      onPeerConnectionReplaced: () => () => {},
      applyAction: async () => ({ ok: false, error: 'noop', projection: mockA.getProjection() }),
    }
    const mockB: ClusterService = {
      ...mockA,
      getSelfNodeId: () => peer2,
      getPeer: (id) => (id === peer1 ? makePeer(peer1) : undefined),
      sendToPeer(_id, msg) { queueMicrotask(() => { for (const l of aListeners) l(peer2, msg) }); return true },
      onPeerMessage(l) { bListeners.add(l); return () => bListeners.delete(l) },
    }
    const mrA = createClusterRouter({ cluster: mockA })
    const mrB = createClusterRouter({ cluster: mockB })
    cleanups.push(() => mrA.close(), () => mrB.close())
    const evByStream = new Map<string, string[]>()
    let targetStreamId: string | undefined
    mrB.registerStreamHandler('client', (_p, streamId, link) => {
      const log: string[] = []
      evByStream.set(streamId, log)
      link.onMessage((m) => { log.push(`msg:${m.t}`); if (targetStreamId !== undefined && streamId === targetStreamId) sentPriorityOrder.push(m) })
      link.onClose(() => log.push('close'))
      return { ok: true }
    })
    const openPs = [mrA.openStream(peer2, 'client'), mrA.openStream(peer2, 'client'), mrA.openStream(peer2, 'client'), mrA.openStream(peer2, 'client')]
    flushMock()
    const [ms1, ms2, ms3, ms4] = await Promise.all(openPs)
    if (!ms1?.ok || !ms2?.ok || !ms3?.ok || !ms4?.ok) throw new Error('open failed')
    targetStreamId = ms4.streamId

    // 先验证多轮竞争重试（4 次 frame wait, 3 次 close wait）
    ms4.link.send({ t: 'line', text: 'must-not-drop' })
    await waitUntil(() => sentPriorityOrder.some((m) => m.t === 'line' && m.text === 'must-not-drop'), 'stream.frame 重试成功')
    expect(frameWaits).toBe(4)
    ms4.link.close()
    await waitUntil(() => evByStream.get(ms4.streamId)?.includes('close'), 'stream.close 重试成功')
    expect(closeTimeouts.length).toBe(3)
    expect(closeTimeouts[0]!).toBeLessThanOrEqual(10_000)
    expect(closeTimeouts[2]!).toBeLessThanOrEqual(closeTimeouts[0]!)

    // 再验证背压下 welcome(refuse) / native.error / bye 严禁被 stream.close 超车
    backlogged = true
    ms1.link.send({ t: 'line', text: 'B'.repeat(500_000) })
    ms1.link.send({ t: 'bye', why: 'ordered-bye' } as unknown as Wire)
    ms1.link.send({ t: 'stop', session: 'urgent', scope: 'run' } as unknown as Wire)
    ms1.link.close()
    ms2.link.send({ t: 'welcome', identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: 't', serviceInstance: 's', base: '/tmp' }, conn: 0, base: '/tmp', mcp: [], revision: 1, runs: [], notices: [], refuse: '拒绝必达' } as unknown as Wire)
    ms2.link.close()
    ms3.link.send({ t: 'native.error', reason: '错误必达' } as unknown as Wire)
    ms3.link.close()
    expect(highQ.some((m) => m.t === 'stream.frame' && m.payload['t'] === 'stop')).toBe(true)
    expect(highQ.some((m) => m.t === 'stream.close')).toBe(false)
    expect(highQ.some((m) => m.t === 'stream.frame' && m.payload['t'] === 'bye')).toBe(false)
    for (let i = 0; i < 20; i += 1) { flushMock(); await Bun.sleep(10) }
    expect(evByStream.get(ms2.streamId)).toEqual(['msg:welcome', 'close'])
    expect(evByStream.get(ms3.streamId)).toEqual(['msg:native.error', 'close'])
    const s1Ev = evByStream.get(ms1.streamId) ?? []
    expect(s1Ev.indexOf('msg:bye')).toBeGreaterThan(s1Ev.indexOf('msg:line'))
  })
})

describe('Manager ClusterService 装配、NativeServer 集群桥接与跨节点工作流', () => {
  test('Manager 启停集群监听、NativeServer 实例校验与 malformed 邀请拒收、ManagerClient/watchNetwork/standalonePort', async () => {
    const magicA = createTempMagic(cleanups, 'cl', 'mgr-a')
    const magicB = createTempMagic(cleanups, 'cl', 'mgr-b')
    const portA = reservePort()
    const portB = reservePort()

    const blocker = Bun.listen({ hostname: '127.0.0.1', port: portA, socket: { data() {} } })
    cleanups.push(() => blocker.stop(true))
    await setClusterListen(magicA, { enabled: true, host: '127.0.0.1', port: portA })
    await setClusterListen(magicB, { enabled: true, host: '127.0.0.1', port: portB })

    const nodeA = await startNode(cleanups, magicA, { nodeName: 'MgrA' })
    const obsA = await connectClusterObserver(magicA)
    if (!obsA) throw new Error('observer unavailable')
    cleanups.push(() => obsA.close())
    await waitUntil(() => obsA.current().listenError !== undefined && obsA.current().nodeId !== undefined, 'MgrA listenError')
    expect(obsA.current().listening).toBe(false)

    blocker.stop(true)
    const enableRes = await obsA.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portA })
    expect(enableRes.ok && enableRes.projection.listening).toBe(true)

    const rawObsA = await connectRawObserver(cleanups, nodeA.manager, magicA.base)
    rawObsA.send({ t: 'native.cluster.action', request: 'mismatch-1', serviceInstance: 'wrong-inst', action: { type: 'reconnect' } })
    const mismatch = await waitUntil(
      () => rawObsA.received.find((m): m is Extract<NativeResponse, { t: 'native.cluster.result' }> => m.t === 'native.cluster.result' && m.request === 'mismatch-1'),
      'mismatch result',
    )
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error).toContain('Engine')
    expect((await obsA.applyAction({ type: 'invite.import', invite: 'bad', endpoint: 'bad' })).ok).toBe(false)

    const nodeB = await startNode(cleanups, magicB, { nodeName: 'MgrB' })
    const clientB = (await connectManager(nodeB.manager.socketPath, { expectedIdentity: nodeB.manager.identity, cwd: magicB.home, label: 'cB' }))!
    cleanups.push(() => clientB.close())
    let latestState: ClusterProjection | undefined
    clientB.onClusterState((s) => { latestState = s })
    clientB.readCluster()
    await waitUntil(() => latestState?.nodeId !== undefined, 'clientB cluster.state')

    const expA = await obsA.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portA}` })
    const reqId = clientB.clusterAction({ type: 'invite.import', invite: expA.encodedInvite!, endpoint: `127.0.0.1:${portA}`, label: 'node-a' })
    const impRes = await new Promise<{ ok: boolean; nodeId?: string }>((r) => {
      const off = clientB.onClusterResult((res) => { if (res.requestId === reqId) { off(); r(res) } })
    })
    expect(impRes).toMatchObject({ ok: true, nodeId: nodeA.manager.identity.nodeId })
    await waitUntil(() => latestState?.peers.some((p) => p.nodeId === nodeA.manager.identity.nodeId && p.state === 'online'), 'B->A online')

    await exportClusterInvite(magicB)
    await setClusterListen(magicB, { enabled: false, host: '127.0.0.1', port: portB })
    await waitUntil(() => latestState?.listen.enabled === false && latestState?.listening === false, 'watchNetwork 热加载关闭监听')

    // standaloneClusterPort 离线可导出且在线不启动任何执行者
    const standaloneHome = createTempMagic(cleanups, 'cl', 'standalone')
    const offPort = await createStandaloneClusterPort(standaloneHome, { timeoutMs: 200 })
    expect(offPort.running()).toBe(false)
    expect((await offPort.applyAction({ type: 'invite.export' })).ok).toBe(true)
    offPort.close()
    const stNode = await startNode(cleanups, standaloneHome, { nodeName: 'StandaloneNode' })
    const onPort = await createStandaloneClusterPort(standaloneHome, { timeoutMs: 1_500 })
    cleanups.push(() => onPort.close())
    expect(onPort.running()).toBe(true)
    expect((await onPort.refresh()).nodeId).toBeDefined()
    expect(stNode.spawns).toHaveLength(0)

    await nodeA.stop()
    const rebound = Bun.listen({ hostname: '127.0.0.1', port: portA, socket: { data() {} } })
    rebound.stop(true)
  })

  test('跨节点 workspace 解析优先级、零 env 泄漏、config/prefs 分域、RemoteWorksAggregator 聚合与跨节点 resume/RPC/版本兼容', async () => {
    const magicA = createTempMagic(cleanups, 'cl', 'xn-a')
    const magicB = createTempMagic(cleanups, 'cl', 'xn-b')
    const magicC = createTempMagic(cleanups, 'cl', 'xn-c')
    const wsA = mkWorkspaceDir(magicA.home, 'proj-a')
    const wsB = mkWorkspaceDir(magicB.home, 'proj-b')
    const wsBOverride = mkWorkspaceDir(magicB.home, 'explicit-override')
    const wsBSym = join(magicB.home, 'proj-b-link')
    symlinkSync(wsB, wsBSym)
    const wsC = mkWorkspaceDir(magicC.home, 'proj-c')
    mkdirSync(magicB.base, { recursive: true })
    mkdirSync(join(magicA.home, 'local-sub'), { recursive: true })

    // assemble explicitWorkspace 优先验证 + Worker B config.json（含 env provider 与 workspaceRoots）
    const envVarKey = 'MAGIC_CUSTOM_XN_API_KEY'
    const prevEnv = process.env[envVarKey]
    const prevShell = process.env['MAGIC_SHELL_ENV']
    process.env[envVarKey] = 'fake-worker-b-key'
    process.env['MAGIC_SHELL_ENV'] = 'inherited'
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env[envVarKey]
      else process.env[envVarKey] = prevEnv
      if (prevShell === undefined) delete process.env['MAGIC_SHELL_ENV']
      else process.env['MAGIC_SHELL_ENV'] = prevShell
    })
    writeFileSync(
      join(magicB.base, 'config.json'),
      JSON.stringify({
        workspaceRoots: [wsB],
        providers: { custom_xn: { baseURL: 'https://example.invalid/v1', protocol: 'chat-completions' } },
        models: { cantrip: { provider: 'custom_xn', model: 'demo-1' } },
      }),
    )
    const loadedB = loadConfig({ magic: magicB })
    expect(workspaceOf(loadedB, wsBOverride).roots()).toEqual([realpathSync(wsB)])
    expect(workspaceOf(loadedB, wsBOverride, wsBOverride).roots()).toEqual([realpathSync(wsBOverride)])
    const asmEx = assemble({ cwd: wsBOverride, explicitWorkspace: wsBOverride, config: loadedB, magic: magicB })
    expect(asmEx.workspaceRoots).toEqual([realpathSync(wsBOverride)])
    asmEx.close()

    // 预置本地与远端会话、已归档会话、重名会话、记忆笔记与原文条目
    const storeA = createRecordsStore({ dataDir: magicA.base, workspace: [wsA] })
    storeA.setSessionTitle('local-s1', '本机工作', 1_000)
    storeA.close()
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    storeB.setSessionTitle('remote-s1', 'Mini 远端工作', 1_700_000_111_000)
    storeB.setSessionTitle('uniq-mini-111', 'Mini 专属', 2_000)
    storeB.setSessionTitle('dup-prefix-b', '重名 B', 1_700_000_111_000)
    const archSvc = storeB.serviceFor('archived-remote-1')
    archSvc.appendEntry({ kind: 'user', at: 3_000, content: { text: 'archived' } })
    storeB.setSessionTitle('archived-remote-1', '已归档远端', 3_000)
    storeB.setSessionArchived('archived-remote-1', true)
    const memEntry = storeB.serviceFor('mem-s1').appendEntry({ kind: 'user', at: 4_000, content: { text: '远端记忆原文-XN-OK' } })
    mkdirSync(join(magicB.base, 'notes', 'mem-s1'), { recursive: true })
    writeFileSync(join(magicB.base, 'notes', 'mem-s1', 'findings.md'), `# 调研\n- [来源](mem-s1#${memEntry})\n`)
    storeB.close()
    const storeC = createRecordsStore({ dataDir: magicC.base, workspace: [wsC] })
    storeC.setSessionTitle('dup-prefix-c', '重名 C', 1_700_000_222_000)
    storeC.close()

    const portB = reservePort()
    const portC = reservePort()
    const nodeA = await startNode(cleanups, magicA, { nodeName: 'Entry-A' })
    const nodeB = await startNode(cleanups, magicB, { nodeName: 'Worker-B', listenPort: portB })
    const nodeC = await startNode(cleanups, magicC, { nodeName: 'Worker-C', listenPort: portC })
    const { nodeA: nodeAId, nodeB: nodeBId } = await pairTwoNodes(cleanups, nodeA, nodeB, `127.0.0.1:${portB}`)
    await pairTwoNodes(cleanups, nodeA, nodeC, `127.0.0.1:${portC}`)

    // 远端 Worker B 存在损坏的 preferences.json 也不影响 Entry A 连接或偏好隔离
    writeFileSync(join(magicA.base, 'preferences.json'), JSON.stringify({ motion: { style: 'dots' } }))
    writeFileSync(join(magicB.base, 'preferences.json'), '{bad json')

    // 1) 不同 build 版本号与 symlink 工作区接入、零 env 泄漏、session.list isRemote=true、原子切换与本地 env 保留
    const cRemote = (await connectManager(nodeA.manager.socketPath, {
      cwd: wsA,
      nodeId: nodeBId,
      workspace: '~/proj-b-link',
      environment: { ONLY_ON_A: 'secret-leak-marker' },
      expectedIdentity: nodeA.manager.identity,
    }))!
    cleanups.push(() => cRemote.close())
    expect(cRemote.workContext?.origin.isRemote).toBe(true)
    expect(cRemote.workContext?.workspace).toEqual([realpathSync(wsB)])
    const spawnB = await waitUntil(() => nodeB.spawns[0], 'worker spawnB')
    expect(spawnB.request.environment['ONLY_ON_A']).toBeUndefined()

    const remoteEvs: KernelEvent[] = []
    cRemote.onEvent((e) => remoteEvs.push(e))

    // provider.list / model.override 生效在 Worker B（无活跃工作前由 Manager 观测面直答）
    cRemote.send({ type: 'provider.list' })
    const provEv = await waitUntil(() => remoteEvs.find((e) => e.kind === 'provider.catalog'), 'remote provider.catalog')
    if (provEv.kind === 'provider.catalog') expect(provEv.data.entries.find((e) => e.provider === 'custom_xn')?.keySource).toBe('env')

    cRemote.send({ type: 'model.override', provider: 'custom_xn', model: 'demo-1', override: { capabilities: { tools: true } } })
    await waitUntil(() => remoteEvs.some((e) => e.kind === 'model.catalog'), 'remote model.catalog')
    expect(existsSync(join(magicA.base, 'config.json'))).toBe(false)

    cRemote.send({ type: 'input.submit', text: 'start remote work', ref: 'xn-1' })
    await waitUntil(() => spawnB.session !== null, 'remote session bound')
    const remoteCreatedSid = spawnB.session!

    cRemote.send({ type: 'session.list' })
    const remoteCatalog = await waitUntil(() => remoteEvs.find((e) => e.kind === 'session.state' && e.data.sessions.length > 0), 'remote catalog')
    if (remoteCatalog.kind === 'session.state') expect(remoteCatalog.data.sessions.every((r) => r.origin?.isRemote === true)).toBe(true)

    // 失败切换不破坏原远端会话；切回本地保留 localEnvironment 与 wsA，再切回远端会话
    expect((await cRemote.switchTarget({ nodeId: nodeBId, workspace: '/missing-remote-ws-atomic' })).ok).toBe(false)
    expect(cRemote.workContext?.origin.isRemote).toBe(true)
    const targetNotifs: (string | null)[] = []
    cRemote.onTarget((s) => targetNotifs.push(s))
    const swLocal = await cRemote.switchTarget({})
    expect(swLocal.ok && !swLocal.context.origin.isRemote && swLocal.context.workspace[0] === realpathSync(wsA)).toBe(true)
    expect(cRemote.gen()).not.toBeNull()
    expect(targetNotifs).toContain(null)
    const spawnLocal = await waitUntil(() => nodeA.spawns[0], 'local spawn after switch')
    expect(spawnLocal.request.environment['ONLY_ON_A']).toBe('secret-leak-marker')
    expect(spawnB.exited).toBe(false)
    const swBack = await cRemote.switchTarget({ nodeId: nodeBId, session: remoteCreatedSid, mode: 'resume' })
    expect(swBack.ok && swBack.context.origin.isRemote).toBe(true)

    // 2) workspace.list/validate + 相对路径 / 缺省 workspace + archived 接回 + welcome.refuse 错误不覆盖
    const rawC = await connectRawClient(cleanups, nodeA.manager.socketPath)
    rawC.send({ t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: '0.2.0+202612150144', source: softwareSource(), cwd: magicA.home, nodeId: nodeBId, workspace: 'explicit-override' })
    const rawW = await waitUntil(() => rawC.received.find((m): m is Extract<ManagerToClient, { t: 'welcome' }> => m.t === 'welcome'), 'raw diff-build welcome')
    expect(rawW.workContext?.workspace).toEqual([realpathSync(wsBOverride)])
    rawC.send({ t: 'workspace.list', requestId: 'wl-b', nodeId: nodeBId })
    rawC.send({ t: 'workspace.validate', requestId: 'wv-bad', nodeId: nodeBId, path: '~/missing' })
    expect((await waitUntil(() => rawC.received.find((m): m is Extract<ManagerToClient, { t: 'workspace.list.result' }> => m.t === 'workspace.list.result' && m.requestId === 'wl-b'), 'wl')).ok).toBe(true)
    expect((await waitUntil(() => rawC.received.find((m): m is Extract<ManagerToClient, { t: 'workspace.validate.result' }> => m.t === 'workspace.validate.result' && m.requestId === 'wv-bad'), 'wv')).ok).toBe(false)

    const cDefault = (await connectManager(nodeA.manager.socketPath, { cwd: '/only-on-entry/missing', nodeId: nodeBId, expectedIdentity: nodeA.manager.identity }))!
    cleanups.push(() => cDefault.close())
    expect(cDefault.workContext?.workspace).toEqual([realpathSync(wsB)])
    const cArch = (await connectManager(nodeA.manager.socketPath, { cwd: '/only-on-entry/missing', session: 'archived-remote-1', expectedIdentity: nodeA.manager.identity }))!
    cleanups.push(() => cArch.close())
    expect(cArch.resume?.status).toBe('archived')
    try {
      await connectManager(nodeA.manager.socketPath, { cwd: magicA.home, nodeId: nodeBId, workspace: '/missing-abs-dir-xyz', expectedIdentity: nodeA.manager.identity })
      throw new Error('should have refused')
    } catch (e) {
      expect(e).toBeInstanceOf(ManagerRefused)
      expect((e as Error).message).toContain('工作区不可用')
    }
    try {
      await connectManager(nodeA.manager.socketPath, { cwd: magicA.home, nodeId: nodeBId, switch: { choice: 'arcane' }, expectedIdentity: nodeA.manager.identity })
      throw new Error('should have refused remote model switch')
    } catch (e) {
      expect(e).toBeInstanceOf(ManagerRefused)
      expect((e as Error).message).toContain('换模型不成功')
    }
    const cRemoteSwitchOk = (await connectManager(nodeA.manager.socketPath, { cwd: magicA.home, nodeId: nodeBId, switch: { choice: 'cantrip' }, expectedIdentity: nodeA.manager.identity }))!
    cleanups.push(() => cRemoteSwitchOk.close())
    expect(cRemoteSwitchOk.workContext?.origin.isRemote).toBe(true)

    // 3) 无 --node resume 唯一命中与多节点歧义（保留真实 at）
    const cUniq = (await connectManager(nodeA.manager.socketPath, { cwd: magicA.home, session: 'uniq-mini', expectedIdentity: nodeA.manager.identity }))!
    const cAmb = (await connectManager(nodeA.manager.socketPath, { cwd: magicA.home, session: 'dup-prefix', expectedIdentity: nodeA.manager.identity }))!
    cleanups.push(() => cUniq.close(), () => cAmb.close())
    expect(cUniq.resume).toMatchObject({ status: 'matched', session: 'uniq-mini-111' })
    expect(cAmb.resume?.status).toBe('ambiguous')
    if (cAmb.resume?.status === 'ambiguous') expect(cAmb.resume.candidates.map((c) => c.at).sort((a, b) => a - b)).toEqual([1_700_000_111_000, 1_700_000_222_000])

    // 4) RemoteWorksAggregator、零回声循环、terminalOpen 投递、native.memory.source/sessions/inspect/stop/manage
    const termB = await connectRawClient(cleanups, nodeB.manager.socketPath)
    termB.send({ t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), cwd: wsB, session: 'remote-s1' })
    await waitUntil(() => termB.received.some((m) => m.t === 'welcome'), 'termB welcome')
    termB.send({ t: 'cmd', gen: null, cmd: { type: 'input.submit', text: 'check', ref: 'termB-1' } })
    const spawnS1 = await waitUntil(() => nodeB.spawns.find((s) => s.session === 'remote-s1'), 'spawn remote-s1')
    spawnS1.emit({ t: 'question.request', question: { kind: 'secret-auth', requestId: 'q-auth-1', command: 'sudo ls', session: 'remote-s1' } })

    const obsA = await connectRawObserver(cleanups, nodeA.manager, magicA.base)
    const obsB = await connectRawObserver(cleanups, nodeB.manager, magicB.base)
    const worksOnA = await waitUntil(
      () => {
        const match = obsA.latestProjection().works.find((w) => w.session === 'remote-s1' && w.origin?.isRemote === true)
        return match?.currentNotice?.unread ? obsA.latestProjection().works : false
      },
      'obsA sees remote-s1 unread',
    )
    expect(obsB.latestProjection().works.filter((w) => w.session === 'remote-s1')).toHaveLength(1)
    const remoteWork = worksOnA.find((w) => w.session === 'remote-s1')!
    expect(remoteWork.terminalOpen).toBe(true)

    obsA.send({ t: 'native.delivered', serviceInstance: obsA.welcome.identity.serviceInstance, nodeId: nodeBId, receiver: 'app-a', ids: [remoteWork.currentNotice!.id] })
    await waitUntil(() => obsB.latestProjection().works.find((w) => w.session === 'remote-s1')?.currentNotice?.deliveredTo.includes('app-a'), 'delivered across terminalOpen')
    obsB.send({ t: 'native.delivered', serviceInstance: obsB.welcome.identity.serviceInstance, receiver: 'app-b', ids: [remoteWork.currentNotice!.id] })
    await waitUntil(() => obsB.latestProjection().works.find(w => w.session === 'remote-s1')?.currentNotice?.deliveredTo.includes('app-b'), '关闭终端静默后仍记录本机投递')

    obsA.send({ t: 'native.sessions', request: 'ns-1' })
    const nsRes = await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.sessions.result' }> => m.t === 'native.sessions.result' && m.request === 'ns-1'), 'native.sessions')
    expect(nsRes.sessions?.some((s) => s.id === 'local-s1' && !s.origin?.isRemote)).toBe(true)
    expect(nsRes.sessions?.some((s) => s.id === 'remote-s1' && s.origin?.isRemote)).toBe(true)

    obsA.send({ t: 'native.inspect', request: 'insp-1', session: 'remote-s1', nodeId: nodeBId })
    expect((await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.inspected' }> => m.t === 'native.inspected' && m.request === 'insp-1'), 'native.inspect')).work?.origin?.isRemote).toBe(true)

    obsA.send({ t: 'native.memory.source', request: 'ms-1', session: 'mem-s1', nodeId: nodeBId, path: 'findings.md', source: { session: 'mem-s1', entry: memEntry }, limit: 500 })
    const msRes = await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.memory.result' }> => m.t === 'native.memory.result' && m.request === 'ms-1'), 'remote native.memory.source')
    expect(msRes.material?.text).toContain('远端记忆原文-XN-OK')

    obsA.send({ t: 'native.session.manage', request: 'mgr-1', serviceInstance: obsA.welcome.identity.serviceInstance, items: [{ session: 'local-s1', action: 'rename', title: '新本地', nodeId: nodeAId }, { session: 'remote-s1', action: 'rename', title: '新远端', nodeId: nodeBId }] })
    expect((await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.session.managed' }> => m.t === 'native.session.managed' && m.request === 'mgr-1'), 'manage')).results.every((r) => r.ok)).toBe(true)

    // native.stop targetServiceInstance 不匹配返 unconfirmed；匹配＋去重冲突校验
    obsA.send({ t: 'native.stop', request: 'st-stale', serviceInstance: obsA.welcome.identity.serviceInstance, targetServiceInstance: 'stale-inst', nodeId: nodeBId, session: 'remote-s1', gen: remoteWork.gen! })
    expect((await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'st-stale'), 'stale stop')).phase).toBe('unconfirmed')
    expect(spawnS1.exited).toBe(false)

    obsA.send({ t: 'native.stop', request: 'st-ok', serviceInstance: obsA.welcome.identity.serviceInstance, targetServiceInstance: nodeB.manager.identity.serviceInstance, nodeId: nodeBId, session: 'remote-s1', gen: remoteWork.gen! })
    obsA.send({ t: 'native.stop', request: 'st-ok', serviceInstance: obsA.welcome.identity.serviceInstance, session: 'other-s', nodeId: nodeBId, gen: remoteWork.gen! })
    await waitUntil(() => obsA.received.some((m) => m.t === 'native.error' && m.reason.includes('停止请求标识')), 'stop dedup error')
    expect((await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'st-ok' && m.phase !== 'accepted'), 'stop ok')).phase).toBe('done')

    // 5) 协议不兼容拒接 + native.engine.stop 不同 build 版本仍可停
    const badProto = await connectRawClient(cleanups, nodeA.manager.socketPath)
    badProto.send({ t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL + 1, version: SOFTWARE_VERSION, source: softwareSource(), cwd: wsA })
    expect((await waitUntil(() => badProto.received.find((m): m is Extract<ManagerToClient, { t: 'line' }> => m.t === 'line'), 'bad proto')).text).toContain('协议不兼容')
    obsA.send({ t: 'native.engine.stop', request: 'stop-eng', identity: { ...obsA.welcome.identity, version: '0.2.0+202612150144' } })
    expect((await waitUntil(() => obsA.received.find((m): m is Extract<NativeResponse, { t: 'native.engine.result' }> => m.t === 'native.engine.result' && m.request === 'stop-eng'), 'stop engine')).phase).toBe('accepted')
  }, 15_000)
})

describe('跨节点热插拔重连、同态连接替换与 Gateway/Client 状态机边界', () => {
  test('双节点热插拔重连、同态连接替换释放 writerConn、冷启动 connecting 宽限接入、在途本地 settings 请求切走即丢弃', async () => {
    const magicA = createTempMagic(cleanups, 'cl', 'hp-a')
    const magicB = createTempMagic(cleanups, 'cl', 'hp-b')
    const wsA = mkWorkspaceDir(magicA.home, 'wsa')
    const wsB = mkWorkspaceDir(magicB.home, 'wsb')
    const storeB = createRecordsStore({ dataDir: magicB.base, workspace: [wsB] })
    storeB.setSessionTitle('cold-sid-1', '冷启动任务', 1_000)
    storeB.close()

    // 本地可控 /models 服务：验证在途本地 settings 请求在 /target remote-B 后完成被丢弃
    let holdModels = true
    let releaseModels: (() => void) | undefined
    const modelsPort = reservePort()
    const modelsSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: modelsPort,
      async fetch(req) {
        if (new URL(req.url).pathname.endsWith('/models')) {
          if (holdModels) { holdModels = false; await new Promise<void>((r) => { releaseModels = r }) }
          return Response.json({ data: [{ id: 'local-stale-model' }] })
        }
        return new Response('no', { status: 404 })
      },
    })
    cleanups.push(() => { releaseModels?.(); modelsSrv.stop(true) })
    mkdirSync(join(magicA.base, 'cache'), { recursive: true })
    writeFileSync(join(magicA.base, 'cache', 'models.dev.json'), JSON.stringify({ fetchedAt: Date.now(), data: {} }))
    writeFileSync(join(magicA.base, 'config.json'), JSON.stringify({ providers: { custom_hp: { baseURL: `http://127.0.0.1:${modelsPort}/v1`, protocol: 'chat-completions' } } }))

    const envKey = 'MAGIC_CUSTOM_HP_API_KEY'
    const prevKey = process.env[envKey]
    process.env[envKey] = 'sk-hp-local'
    cleanups.push(() => { if (prevKey === undefined) delete process.env[envKey]; else process.env[envKey] = prevKey })

    const portB = reservePort()
    const proxyPort = reservePort()
    const proxy = startBlackholeProxy(proxyPort, portB)
    cleanups.push(() => proxy.stop())

    const nodeA1 = await startNode(cleanups, magicA, { nodeName: 'Entry-HP', timings: FAST_TIMINGS })
    const nodeB = await startNode(cleanups, magicB, { nodeName: 'Worker-HP', listenPort: portB, timings: FAST_TIMINGS })
    const { nodeB: nodeBId } = await pairTwoNodes(cleanups, nodeA1, nodeB, `127.0.0.1:${proxyPort}`)

    // 1) 在途本地 settings 请求切往 Worker B 后响应被丢弃
    const swCli = (await connectManager(nodeA1.manager.socketPath, {
      cwd: wsA,
      environment: { [envKey]: 'sk-hp-local', HTTPS_PROXY: `http://127.0.0.1:${reservePort()}`, NO_PROXY: '127.0.0.1,localhost' },
      expectedIdentity: nodeA1.manager.identity,
    }))!
    cleanups.push(() => swCli.close())
    const swEvents: KernelEvent[] = []
    swCli.onEvent((e) => swEvents.push(e))
    swCli.send({ type: 'model.refresh', provider: 'custom_hp' })
    await waitUntil(() => releaseModels !== undefined, 'local model.refresh in-flight')
    expect((await swCli.switchTarget({ nodeId: nodeBId, workspace: wsB })).ok).toBe(true)
    swEvents.length = 0
    releaseModels!()
    await Bun.sleep(80)
    expect(swEvents.some((e) => e.kind === 'model.catalog' || e.kind === 'provider.catalog')).toBe(false)

    // 2) 建立写连接 + 冻结旧连接重启 Entry A2（同态连接替换不锁死只读）+ 冷启动 connecting 宽限窗直连
    swCli.send({ type: 'input.submit', text: 'first turn on C1', ref: 'hp-1' })
    const spawnB = await waitUntil(() => nodeB.spawns.find((s) => s.session !== null), 'worker spawnB')
    const liveSid = spawnB.session!
    proxy.freezeCurrent()
    await nodeA1.stop()

    const nodeA2 = await startNode(cleanups, magicA, { nodeName: 'Entry-HP', timings: FAST_TIMINGS })
    const [byNode, byResume] = await Promise.all([
      connectManager(nodeA2.manager.socketPath, { cwd: wsA, nodeId: nodeBId, session: liveSid, expectedIdentity: nodeA2.manager.identity }),
      connectManager(nodeA2.manager.socketPath, { cwd: wsA, session: 'cold-sid', expectedIdentity: nodeA2.manager.identity }),
    ])
    expect(byNode).toBeDefined()
    expect(byResume?.resume?.status).toBe('matched')
    cleanups.push(() => byNode!.close(), () => byResume!.close())
    const lines: string[] = []
    byNode!.onLine((l) => lines.push(l))
    byNode!.send({ type: 'input.submit', text: 'second turn after replace', ref: 'hp-2' })
    await waitUntil(() => spawnB.got.some((m) => m.t === 'cmd' && m.cmd.type === 'input.submit' && m.cmd.text === 'second turn after replace'), '同态替换释放写锁')
    expect(lines.some((l) => l.includes('只读浏览'))).toBe(false)

    // 3) 真实 TCP 断网热插拔：reconnecting 状态保持 UDS 不关、撤销 secret-auth、清空投影、离线 submit/stop 安全收敛、恢复 auto-reattach
    const fwdPort = reservePort()
    let fwd = startTcpForwarder(fwdPort, portB)
    cleanups.push(() => fwd.stop())
    const obsA2 = await connectRawObserver(cleanups, nodeA2.manager, magicA.base)
    const cObsB = await connectClusterObserver(magicB)
    const expRe = await cObsB?.applyAction({ type: 'invite.export' })
    const cObsA2 = await connectClusterObserver(magicA)
    if (cObsB) cleanups.push(() => cObsB.close())
    if (!cObsA2 || !expRe || !expRe.ok) throw new Error('cluster observer failed')
    cleanups.push(() => cObsA2.close())
    await cObsA2.applyAction({ type: 'peer.endpoint', nodeId: nodeBId, endpoint: `127.0.0.1:${fwdPort}` })
    await waitUntil(() => cObsA2.current().peers.find((p) => p.nodeId === nodeBId)?.state === 'online', '经 fwdPort 上线')

    const hotCli = (await connectManager(nodeA2.manager.socketPath, { cwd: wsA, nodeId: nodeBId, session: liveSid, expectedIdentity: nodeA2.manager.identity }))!
    cleanups.push(() => hotCli.close())
    const qEvs: Array<{ kind: string; id: string }> = []
    const hotEvs: KernelEvent[] = []
    hotCli.onQuestion((q) => qEvs.push({ kind: q.kind, id: q.kind === 'request' ? q.question.requestId : q.requestId }))
    hotCli.onEvent((e) => hotEvs.push(e))
    spawnB.emit({ t: 'question.request', question: { kind: 'secret-auth', requestId: 'sec-hp', command: 'sudo ls', session: liveSid } })
    await waitUntil(() => qEvs.some((q) => q.kind === 'request' && q.id === 'sec-hp'), 'secret-auth 到达')

    fwd.stop()
    await waitUntil(() => hotCli.targetStatus?.state === 'reconnecting', 'target.status reconnecting')
    await waitUntil(() => qEvs.some((q) => q.kind === 'settled' && q.id === 'sec-hp'), 'entry 撤销 secret-auth')
    await waitUntil(() => spawnB.got.some((m) => m.t === 'question.answer' && m.answer.requestId === 'sec-hp' && m.answer.cancelled), 'worker 撤销 secret-auth')
    await waitUntil(() => !obsA2.latestProjection().works.some((w) => w.origin?.nodeId === nodeBId), '离线清空远端投影')

    obsA2.send({ t: 'native.stop', request: 'stop-off', serviceInstance: obsA2.welcome.identity.serviceInstance, session: liveSid, nodeId: nodeBId, gen: 1 })
    expect((await waitUntil(() => obsA2.received.find((m): m is Extract<NativeResponse, { t: 'native.stopped' }> => m.t === 'native.stopped' && m.request === 'stop-off'), 'offline stop')).phase).toBe('unconfirmed')
    hotCli.send({ type: 'input.submit', text: 'offline draft', ref: 'draft-off' })
    expect((await waitUntil(() => hotEvs.find((e) => e.kind === 'input.settled' && e.data.ref === 'draft-off'), 'offline settled')).data).toMatchObject({ ok: false })

    fwd = startTcpForwarder(fwdPort, portB)
    await waitUntil(() => hotCli.targetStatus?.state === 'online', '恢复 auto-reattach online')
    await waitUntil(() => obsA2.latestProjection().works.some((w) => w.session === liveSid && w.origin?.isRemote), '恢复投影')
  })

  test('ClusterGateway & Client 重连/RTT 隔离/限流/切换帧序/target.switched 原子 gen 同步及聚合器重试锁', async () => {
    // 1) RemoteWorksAggregator 瞬态 BUSY 重试 + 过期 openStream token 不清空 opening 锁
    const peerF = 'f'.repeat(64)
    const onlineF: ClusterPeerStatus = { nodeId: peerF, name: 'peer-f', paired: true, state: 'online', enabled: true }
    const stListeners = new Set<(id: ClusterNodeId, s: ClusterPeerConnectionState, p: ClusterPeerStatus) => void>()
    const repListeners = new Set<(id: ClusterNodeId, p: ClusterPeerStatus, e: number) => void>()
    const deferredOpens: Array<(v: { ok: true; streamId: string; link: Link<Wire> } | { ok: false; code: 'BUSY'; error: string }) => void> = []
    let opens = 0
    const mockAgg = createRemoteWorksAggregator({
      cluster: {
        getProjection: () => ({ listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [] }),
        getPeer: (id: ClusterNodeId) => (id === peerF ? onlineF : undefined),
        onPeerState(l: (id: ClusterNodeId, s: ClusterPeerConnectionState, p: ClusterPeerStatus) => void) { stListeners.add(l); return () => stListeners.delete(l) },
        onPeerConnectionReplaced(l: (id: ClusterNodeId, p: ClusterPeerStatus, e: number) => void) { repListeners.add(l); return () => repListeners.delete(l) },
      } as unknown as ClusterService,
      router: { openStream: () => { opens += 1; return new Promise((r) => deferredOpens.push(r)) } } as unknown as ReturnType<typeof createClusterRouter>,
      onChanged: () => {},
    })
    cleanups.push(() => mockAgg.close())
    for (const l of stListeners) l(peerF, 'online', onlineF)
    for (const l of repListeners) l(peerF, onlineF, 2)
    expect(opens).toBe(2)
    const [staleA, staleB] = localLinks<Wire, Wire>()
    let staleClosed = false
    staleB.onClose(() => { staleClosed = true })
    deferredOpens[0]!({ ok: true, streamId: 'old', link: staleA })
    await Bun.sleep(15)
    expect(staleClosed).toBe(true)
    for (const l of stListeners) l(peerF, 'online', onlineF)
    expect(opens).toBe(2)
    deferredOpens[1]!({ ok: false, code: 'BUSY', error: 'busy-1' })
    await waitUntil(() => opens === 3, 'BUSY 重试开流')
    const [okA, okB] = localLinks<Wire, Wire>()
    deferredOpens[2]!({ ok: true, streamId: 'ok-3', link: okA })
    okB.send({ t: 'native.welcome', identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: 't', serviceInstance: 'svc-f3', base: '/f/.magic', nodeId: peerF }, projection: { serviceInstance: 'svc-f3', revision: 1, accepting: true, works: [{ session: 'w-f3', title: 'W', workspace: ['/f'], state: 'running', since: 1, gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false }] } } as unknown as Wire)
    await waitUntil(() => mockAgg.getPeerServiceInstance(peerF) === 'svc-f3' && mockAgg.getRemoteWorks().some((w) => w.session === 'w-f3'), '聚合器恢复投影')

    // 2) Gateway：reattach send 失败与 welcome 超时恢复 vs 5 次耗尽 offline、choice-input 断流结算 + RTT 拦截、共享 switch 超时、慢节点隔离、Remote->Local 严格帧序
    const gwMagic = createTempMagic(cleanups, 'cl', 'gw-m')
    const store = createRecordsStore({ dataDir: gwMagic.base, workspace: [gwMagic.home] })
    cleanups.push(() => store.close())
    const selfId = 'a'.repeat(64)
    const peer1Id = 'b'.repeat(64)
    const peer2Id = 'c'.repeat(64)
    const peerStates = new Map<ClusterNodeId, ClusterPeerStatus>([
      [peer1Id, { nodeId: peer1Id, name: 'p1', paired: true, state: 'online', enabled: true }],
      [peer2Id, { nodeId: peer2Id, name: 'p2', paired: true, state: 'online', enabled: true }],
    ])
    const gwStateListeners = new Set<(id: ClusterNodeId, s: ClusterPeerConnectionState, p: ClusterPeerStatus) => void>()
    let openImpl: (nodeId: ClusterNodeId, kind: string, init?: Record<string, unknown>, timeoutMs?: number) => Promise<any> = async () => ({ ok: false, code: 'PEER_OFFLINE', error: 'no' })
    let rpcImpl: (nodeId: ClusterNodeId, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<any> = async () => ({ ok: false, code: 'PEER_OFFLINE', error: 'no' })
    let prevRemoteServer!: Link<Wire>
    const localCtx: WorkContextSnapshot = { origin: { nodeId: selfId, nodeName: 'local', dataLocation: gwMagic.base, serviceInstance: 'lsvc', isRemote: false }, workspace: [gwMagic.home], projectRules: [] }
    const conns = createClientConnections(() => {})
    const gw = createClusterGateway({
      options: { magic: gwMagic },
      now: Date.now,
      stopped: false,
      store,
      connections: conns,
      nodeName: 'local',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'lsvc', base: gwMagic.base, nodeId: selfId },
      diagnosticLog: { write() {} },
      currentRevision: () => 1,
      runsView: () => [],
      detachForSwitch: () => {},
      async switchLocalTarget(conn: { readonly link: Link<ManagerToClient> }, hooks: { onBeforeAttach?: (ctx: WorkContextSnapshot) => void; onAfterAttach?: (ctx: WorkContextSnapshot) => void }) {
        await Bun.sleep(15)
        hooks.onBeforeAttach?.(localCtx)
        prevRemoteServer.send({ t: 'target', gen: 999, session: 'stale' })
        conn.link.send({ t: 'target', gen: 7, session: null })
        hooks.onAfterAttach?.(localCtx)
        return { ok: true as const, context: localCtx }
      },
      cluster: {
        getSelfNodeId: () => selfId,
        getPeer: (id: ClusterNodeId) => peerStates.get(id),
        getProjection: () => ({ nodeId: selfId, listen: { enabled: false, host: '127.0.0.1', port: 0 }, listening: false, peers: [...peerStates.values()] }),
        onPeerState(l: any) { gwStateListeners.add(l); return () => gwStateListeners.delete(l) },
        onPeerConnectionReplaced: () => () => {},
        reconnectNow: async () => {},
      },
      router: { openStream: (n: any, k: any, i: any, t: any) => openImpl(n, k, i, t), callRpc: (n: any, m: any, p: any, t: any) => rpcImpl(n, m, p, t) },
    } as unknown as ManagerContext, { switchTimeoutMs: 220, reattachWelcomeTimeoutMs: 90, resolvePeerTimeoutMs: 110, coldStartPeerWaitMs: 600, reattachRetryBackoffMs: [10, 10, 10, 10, 10] })
    cleanups.push(() => gw.close())

    const makeWel = (nodeId: string, svc: string): Extract<ManagerToClient, { t: 'welcome' }> => ({
      t: 'welcome', identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: svc, base: '/r/.magic', nodeId }, conn: 1, base: '/r/.magic', mcp: [], revision: 1, runs: [], notices: [],
      workContext: { origin: { nodeId, nodeName: 'p', dataLocation: '/r/.magic', serviceInstance: svc, isRemote: true }, workspace: ['/r/ws'], projectRules: [] },
    })

    let openAttempts = 0
    let firstRemote!: Link<Wire>
    let holdFourthWelcome: (() => void) | undefined
    const receivedAfterReattach: Wire[] = []
    openImpl = async () => {
      openAttempts += 1
      if (openAttempts === 1) {
        const [a, b] = localLinks<Wire, Wire>()
        firstRemote = b
        b.onMessage((m) => { if (m.t === 'hello') b.send(makeWel(peer1Id, 'svc1')) })
        return { ok: true, streamId: 'st-1', link: a }
      }
      if (openAttempts === 2) {
        let closed = false
        const hooks: (() => void)[] = []
        return { ok: true, streamId: 'st-2', link: { get closed() { return closed }, send: () => false, onMessage() {}, onClose(h: () => void) { hooks.push(h) }, close() { closed = true; hooks.forEach((f) => f()) } } }
      }
      if (openAttempts === 3) {
        const [a, _b] = localLinks<Wire, Wire>()
        return { ok: true, streamId: 'st-3', link: a }
      }
      const [a, b] = localLinks<Wire, Wire>()
      b.onMessage((m) => {
        if (m.t === 'hello') holdFourthWelcome = () => b.send(makeWel(peer1Id, 'svc1'))
        else receivedAfterReattach.push(m)
      })
      return { ok: true, streamId: 'st-4', link: a }
    }
    const [cEnd, gEnd] = localLinks<ManagerToClient, ClientToManager>()
    const cGot: ManagerToClient[] = []
    cEnd.onMessage((m) => cGot.push(m))
    const pre1 = await gw.handlePreClientHello(gEnd as unknown as Link<Wire>, { t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), cwd: gwMagic.home, nodeId: peer1Id })
    if (pre1.action !== 'remote-attached') throw new Error('expected remote-attached')
    firstRemote.send({ t: 'question.request', question: { kind: 'choice-input', requestId: 'ch-1', session: 's', title: '确认', summary: [], approveLabel: '是', feedbackLabel: '否' } })
    await waitUntil(() => cGot.some((m) => m.t === 'question.request' && m.question.requestId === 'ch-1'), 'choice-input 收到')
    cGot.length = 0
    firstRemote.close()
    await waitUntil(() => cGot.some((m) => m.t === 'question.settled' && m.requestId === 'ch-1'), '断流撤销 choice-input')
    await waitUntil(() => holdFourthWelcome !== undefined, 'reattach 经历 send-fail 与 welcome-timeout 到达第 4 次')
    await gw.handleClientMessage(pre1.conn, { t: 'cmd', gen: null, cmd: { type: 'input.submit', text: 'during-rtt', ref: 'rtt-1' } })
    await waitUntil(() => cGot.some((m) => m.t === 'ev' && m.event.kind === 'input.settled' && m.event.data.ref === 'rtt-1' && !m.event.data.ok), 'RTT 窗口拒收 input')
    expect(receivedAfterReattach).toHaveLength(0)
    holdFourthWelcome!()
    await waitUntil(() => cGot.some((m) => m.t === 'target.status' && m.state === 'online'), 'reattach online')

    // reattach 5 次全失败耗尽后发 target.status = offline
    openImpl = async () => ({ ok: false, code: 'INTERNAL', error: 'down' })
    cGot.length = 0
    const fourthRemote = (() => { prevRemoteServer = firstRemote; return firstRemote })()
    void fourthRemote
    // 重置一条新连接测耗尽 5 次
    let exhaustSrv!: Link<Wire>
    let exCount = 0
    openImpl = async () => {
      exCount += 1
      if (exCount === 1) {
        const [a, b] = localLinks<Wire, Wire>()
        exhaustSrv = b
        b.onMessage((m) => { if (m.t === 'hello') b.send(makeWel(peer1Id, 'svc-ex')) })
        return { ok: true, streamId: 'ex-1', link: a }
      }
      return { ok: false, code: 'INTERNAL', error: 'down' }
    }
    const [exEnd, exGw] = localLinks<ManagerToClient, ClientToManager>()
    const exGot: ManagerToClient[] = []
    exEnd.onMessage((m) => exGot.push(m))
    await gw.handlePreClientHello(exGw as unknown as Link<Wire>, { t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), cwd: gwMagic.home, nodeId: peer1Id })
    exhaustSrv.close()
    await waitUntil(() => exGot.some((m) => m.t === 'target.status' && m.state === 'offline'), '5 次退避耗尽发 offline')
    expect(exCount).toBe(6)
    exEnd.close()

    // reconnecting 等待上线 + 共享切换截止时间 + 慢节点 session.resolve 不饿死 + Remote->Local 严序帧序
    peerStates.set(peer2Id, { nodeId: peer2Id, name: 'p2', paired: true, state: 'reconnecting', enabled: true })
    openImpl = async (n) => {
      const [a, b] = localLinks<Wire, Wire>()
      prevRemoteServer = b
      b.onMessage((m) => { if (m.t === 'hello') b.send(makeWel(n, 'svc2')) })
      return { ok: true, streamId: `st-${crypto.randomUUID()}`, link: a }
    }
    setTimeout(() => {
      const p: ClusterPeerStatus = { nodeId: peer2Id, name: 'p2', paired: true, state: 'online', enabled: true }
      peerStates.set(peer2Id, p)
      for (const l of gwStateListeners) l(peer2Id, 'online', p)
    }, 60)
    const [c2End, g2End] = localLinks<ManagerToClient, ClientToManager>()
    const c2Got: ManagerToClient[] = []
    c2End.onMessage((m) => c2Got.push(m))
    const pre2 = await gw.handlePreClientHello(g2End as unknown as Link<Wire>, { t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), cwd: gwMagic.home, nodeId: peer2Id })
    if (pre2.action !== 'remote-attached') throw new Error('expected attached')

    rpcImpl = async () => { await Bun.sleep(130); return { ok: true, result: { ok: true, resolvedPath: '/s' } } }
    openImpl = async (_n, _k, _i, t) => { await Bun.sleep(Math.min(130, t ?? 130)); return { ok: false, code: 'TIMEOUT', error: 't' } }
    c2Got.length = 0
    await gw.handleClientMessage(pre2.conn, { t: 'target.switch', requestId: 'sw-dead', nodeId: peer1Id, workspace: '/s' })
    const deadReply = await waitUntil(() => c2Got.find((m): m is Extract<ManagerToClient, { t: 'target.switched' }> => m.t === 'target.switched' && m.requestId === 'sw-dead'), 'deadline')
    expect(deadReply.ok).toBe(false)

    c2Got.length = 0
    await gw.handleClientMessage(pre2.conn, { t: 'target.switch', requestId: 'r-loc' })
    await Bun.sleep(20)
    expect(c2Got.map((m) => m.t)).toEqual(['target.switched', 'target.context', 'target', 'runs'])
    expect(c2Got.some((m) => m.t === 'target' && m.gen === 999)).toBe(false)

    // resolveAcrossPeers 慢节点有界超时不饿死健康节点
    peerStates.set(peer1Id, { nodeId: peer1Id, name: 'p1', paired: true, state: 'online', enabled: true })
    rpcImpl = async (n, m, _p, t) => {
      if (m !== 'session.resolve') return { ok: false, code: 'PEER_OFFLINE', error: 'no' }
      if (n === peer1Id) { expect(t).toBeLessThanOrEqual(200); await Bun.sleep(t ?? 110); return { ok: false, code: 'TIMEOUT', error: 'slow' } }
      return { ok: true, result: { resolution: { status: 'matched', query: 'fast', session: 'fast', archived: false }, at: 99 } }
    }
    openImpl = async (n) => { const [a, b] = localLinks<Wire, Wire>(); b.onMessage((m) => { if (m.t === 'hello') b.send(makeWel(n, 'fast')) }); return { ok: true, streamId: 'sf', link: a } }
    const [c3End, g3End] = localLinks<ManagerToClient, ClientToManager>()
    const resStart = Date.now()
    const pre3 = await gw.handlePreClientHello(g3End as unknown as Link<Wire>, { t: 'hello', role: 'client', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), cwd: gwMagic.home, session: 'fast' })
    expect(pre3.action).toBe('remote-attached')
    expect(Date.now() - resStart).toBeLessThan(1_000)
    cEnd.close(); c2End.close(); c3End.close()

    // 3) target.switched 原子 target(gen, session)（分包到达时 client.gen() 即非空，流水线切换忽略旧目标 target 帧）
    const sockDir = createTempMagic(cleanups, 'cl', 'g3mock').base
    mkdirSync(sockDir, { recursive: true })
    const mockSock = join(sockDir, 'mgr.sock')
    const mockId = { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'mock-g3', base: gwMagic.base, nodeId: selfId }
    const remCtx: WorkContextSnapshot = { origin: { nodeId: peer1Id, nodeName: 'p1', dataLocation: '/r/.magic', serviceInstance: 'r', isRemote: true }, workspace: ['/r/ws'], projectRules: [] }
    const mockSrv = Bun.listen({
      unix: mockSock,
      socket: socketHandlers((socket) => {
        const l = linkOf<ClientToManager>(socket)
        l.onMessage((msg) => {
          if (msg.t === 'hello') {
            l.send({ t: 'welcome', identity: mockId, conn: 1, base: gwMagic.base, mcp: [], revision: 10, runs: [{ session: 'old', state: 'idle', since: 1, startedAt: 1, holds: false, workspace: [gwMagic.home] }], notices: [], workContext: localCtx })
            l.send({ t: 'target', gen: 7, session: 'old' })
          } else if (msg.t === 'target.switch') {
            if (msg.nodeId === peer1Id) {
              l.send({ t: 'target', gen: 8, session: 'old' })
              l.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: remCtx })
              l.send({ t: 'target.context', context: remCtx })
              l.send({ t: 'runs', revision: 1, rows: [{ session: 'rem', state: 'running', since: 2, startedAt: 2, holds: true, workspace: ['/r/ws'] }] })
            } else {
              l.send({ t: 'target.switched', requestId: msg.requestId, ok: true, context: localCtx, target: { gen: 42, session: msg.session ?? null } })
            }
          }
        })
      }),
    })
    cleanups.push(() => mockSrv.stop(true))
    const mc = (await connectManager(mockSock, { cwd: gwMagic.home, expectedIdentity: mockId }))!
    cleanups.push(() => mc.close())
    await waitUntil(() => mc.gen() === 7, 'gen 7')
    const [pA, pB] = await Promise.all([mc.switchTarget({ nodeId: peer1Id }), mc.switchTarget({ session: 'live-42', mode: 'resume' })])
    expect(pA.ok && pB.ok).toBe(true)
    expect(mc.gen()).toBe(42)
  })
})
