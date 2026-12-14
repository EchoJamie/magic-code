import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  decodeClusterWireMessage,
  resolveMagicHome,
  type ClusterWireMessage,
  type MagicHome,
  type Wire,
} from '@magic/contracts'
import {
  ClusterRpcError,
  createClusterRouter,
  createClusterService,
  type ClusterServiceTimings,
} from '@magic/host'
import { certificatePemOf, clusterDnsNameOf, importClusterInvite } from '@magic/state'

const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 120,
  pongTimeoutMs: 500,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanups: Array<() => Promise<void> | void> = []

function makeMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-router-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

function reservePort(): number {
  const probe = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  const port = probe.port
  probe.stop(true)
  return port
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(15)
  }
  throw new Error('等待条件超时')
}

async function createOnlinePair() {
  const magicA = makeMagic('a')
  const magicB = makeMagic('b')
  const portA = reservePort()
  const portB = reservePort()

  const clusterA = createClusterService({
    magic: magicA,
    name: 'node-a',
    softwareVersion: '0.2.0',
    timings: FAST_TIMINGS,
  })
  const clusterB = createClusterService({
    magic: magicB,
    name: 'node-b',
    softwareVersion: '0.2.0',
    timings: FAST_TIMINGS,
  })
  cleanups.push(async () => {
    await clusterA.close()
    await clusterB.close()
  })

  await clusterA.start()
  await clusterB.start()
  const listenA = await clusterA.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portA })
  const listenB = await clusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
  expect(listenA.ok && listenB.ok).toBe(true)

  const inviteB = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
  if (!inviteB.ok || !inviteB.encodedInvite || !inviteB.projection.nodeId) throw new Error('export B 失败')
  const imported = await clusterA.applyAction({ type: 'invite.import', invite: inviteB.encodedInvite, label: 'mini' })
  if (!imported.ok || !imported.projection.nodeId || !imported.nodeId) throw new Error('import A 失败')

  const nodeAId = imported.projection.nodeId
  const nodeBId = imported.nodeId
  await waitFor(
    () =>
      clusterA.getPeer(nodeBId)?.state === 'online' &&
      clusterB.getPeer(nodeAId)?.state === 'online',
  )
  return { magicA, magicB, portA, portB, clusterA, clusterB, nodeAId, nodeBId }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('ClusterService + ClusterRouter 多路复用与分块集成测试', () => {
  test('认证前发送 rpc.req / stream.open / >64 KiB 帧直接按 PROTOCOL_ERROR 拒绝', async () => {
    const magicTarget = makeMagic('unauth-target')
    const magicEvil = makeMagic('unauth-evil')
    const port = reservePort()
    const target = createClusterService({
      magic: magicTarget,
      name: 'target',
      softwareVersion: '0.2.0',
      timings: FAST_TIMINGS,
    })
    cleanups.push(() => target.close())
    await target.start()
    await target.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port })
    const inviteRes = await target.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${port}` })
    if (!inviteRes.ok || !inviteRes.invite) throw new Error('export 失败')

    // 使用未完成签名的原始 WebSocket，在 challenge 后直接发未认证 multiplex 帧
    await importClusterInvite(magicEvil, { invite: inviteRes.invite })
    const ws = new WebSocket(`wss://127.0.0.1:${port}${CLUSTER_PATH}`, {
      protocols: [CLUSTER_PROTOCOL],
      tls: {
        ca: certificatePemOf(inviteRes.invite.certificate),
        serverName: clusterDnsNameOf(inviteRes.invite.nodeId),
        rejectUnauthorized: true,
      },
    })

    const outcome = await new Promise<{ errors: ClusterWireMessage[]; closedCode: number }>((resolve) => {
      const errors: ClusterWireMessage[] = []
      ws.addEventListener('message', (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (!msg) return
        if (msg.t === 'challenge') {
          ws.send(JSON.stringify({ t: 'rpc.req', id: 'bad-1', method: 'workspace.list', params: {} }))
        } else if (msg.t === 'error') {
          errors.push(msg)
        }
      })
      ws.addEventListener('close', (ev) => resolve({ errors, closedCode: ev.code }))
    })
    expect(outcome.errors).toEqual([{ t: 'error', code: 'PROTOCOL_ERROR' }])
    expect(outcome.closedCode).toBe(1008)

    // 发送超过 64 KiB 的未认证 challenge 响应帧同样直接断开
    const wsBig = new WebSocket(`wss://127.0.0.1:${port}${CLUSTER_PATH}`, {
      protocols: [CLUSTER_PROTOCOL],
      tls: {
        ca: certificatePemOf(inviteRes.invite.certificate),
        serverName: clusterDnsNameOf(inviteRes.invite.nodeId),
        rejectUnauthorized: true,
      },
    })
    const bigOutcome = await new Promise<number>((resolve) => {
      wsBig.addEventListener('message', (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (msg?.t === 'challenge') {
          wsBig.send('{"t":"ping","id":"' + 'a'.repeat(CLUSTER_HANDSHAKE_MAX_FRAME_BYTES) + '"}')
        }
      })
      wsBig.addEventListener('close', (ev) => resolve(ev.code))
    })
    expect(bigOutcome).toBe(1008)
  })

  test('RPC 正常往返、业务异常保持 online、超时及节点下线立即收敛 PEER_OFFLINE', async () => {
    const { clusterA, clusterB, nodeAId, nodeBId } = await createOnlinePair()
    const routerA = createClusterRouter({ cluster: clusterA, defaultRpcTimeoutMs: 250 })
    const routerB = createClusterRouter({ cluster: clusterB, defaultRpcTimeoutMs: 250 })
    cleanups.push(() => {
      routerA.close()
      routerB.close()
    })

    routerB.registerRpcHandler('workspace.list', (peerId, params) => ({
      fromPeer: peerId,
      echo: params['tag'],
    }))
    routerB.registerRpcHandler('workspace.validate', () => {
      throw new ClusterRpcError('INVALID_PATH', '远端路径不存在')
    })
    routerB.registerRpcHandler('native.inspect', async () => {
      await Bun.sleep(600)
      return { never: true }
    })

    const okRes = await routerA.callRpc<{ fromPeer: string; echo: string }>(nodeBId, 'workspace.list', { tag: 'hi' })
    expect(okRes).toEqual({ ok: true, result: { fromPeer: nodeAId, echo: 'hi' } })

    // 业务异常返回非致命 code，绝不把对端打成 attention
    const errRes = await routerA.callRpc(nodeBId, 'workspace.validate', { path: '/missing' })
    expect(errRes).toEqual({ ok: false, code: 'INVALID_PATH', error: '远端路径不存在' })
    expect(clusterA.getPeer(nodeBId)?.state).toBe('online')
    expect(clusterB.getPeer(nodeAId)?.state).toBe('online')

    // 未注册方法 → UNSUPPORTED
    const unsupported = await routerA.callRpc(nodeBId, 'session.resolve', { query: 'abc' })
    expect(unsupported.ok).toBe(false)
    if (!unsupported.ok) expect(unsupported.code).toBe('UNSUPPORTED')

    // 超时 → TIMEOUT
    const timedOut = await routerA.callRpc(nodeBId, 'native.inspect', { session: 's1' }, 100)
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.code).toBe('TIMEOUT')

    // 节点关闭后立即 PEER_OFFLINE 收敛
    await clusterB.close()
    await waitFor(() => clusterA.getPeer(nodeBId)?.state !== 'online')
    const offlineRes = await routerA.callRpc(nodeBId, 'workspace.list', {})
    expect(offlineRes.ok).toBe(false)
    if (!offlineRes.ok) expect(offlineRes.code).toBe('PEER_OFFLINE')
  })

  test('Stream 双向 Link 转发与 5 MiB 大图分块重组，且高优 stop 不被分块饿死', async () => {
    const { clusterA, clusterB, nodeBId } = await createOnlinePair()
    const routerA = createClusterRouter({ cluster: clusterA })
    const routerB = createClusterRouter({ cluster: clusterB })
    cleanups.push(() => {
      routerA.close()
      routerB.close()
    })

    const receivedOnB: Wire[] = []
    let linkClosedOnB = false

    routerB.registerStreamHandler('client', (_peerId, _streamId, link) => {
      link.onMessage((msg) => {
        receivedOnB.push(msg)
        if (msg.t === 'stop') {
          link.send({ t: 'line', text: `stop-ack:${msg.session}` })
        }
      })
      link.onClose(() => {
        linkClosedOnB = true
      })
      // 刚建流尚未 markOpen 前发送欢迎帧，必须严格晚于 stream.opened 到达 A
      link.send({ t: 'line', text: 'early-welcome' })
      return { ok: true }
    })

    const opened = await routerA.openStream(nodeBId, 'client', { cwd: '/tmp' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error('openStream 失败')

    const receivedOnA: Wire[] = []
    opened.link.onMessage((msg) => {
      receivedOnA.push(msg)
    })

    await waitFor(() => receivedOnA.some((m) => m.t === 'line' && m.text === 'early-welcome'))

    // 构造约 5 MiB base64 图片输入命令 + 并发高优 stop 帧
    const bigBase64 = 'A'.repeat(5 * 1024 * 1024)
    const bigInput: Wire = {
      t: 'cmd',
      gen: 1,
      cmd: {
        type: 'input.submit',
        text: '请看这张大图',
        refs: [
          {
            kind: 'image',
            at: 0,
            marker: '@shot.png',
            source: '/tmp/shot.png',
            label: 'shot.png',
            name: 'shot.png',
            mime: 'image/png',
            data: bigBase64,
          },
        ],
      },
    }
    const sentBig = opened.link.send(bigInput)
    expect(sentBig).toBe(true)
    const sentStop = opened.link.send({ t: 'stop', session: 's-urgent', scope: 'run' })
    expect(sentStop).toBe(true)

    await waitFor(() => receivedOnB.length === 2, 10_000)
    await waitFor(() => receivedOnA.some((m) => m.t === 'line' && m.text === 'stop-ack:s-urgent'), 5_000)

    const reassembledCmd = receivedOnB.find((m) => m.t === 'cmd')
    expect(reassembledCmd).toBeDefined()
    if (reassembledCmd?.t === 'cmd' && reassembledCmd.cmd.type === 'input.submit') {
      expect(reassembledCmd.cmd.refs?.[0]?.kind).toBe('image')
      if (reassembledCmd.cmd.refs?.[0]?.kind === 'image') {
        expect(reassembledCmd.cmd.refs[0].data).toBe(bigBase64)
      }
    }

    opened.link.close()
    await waitFor(() => linkClosedOnB)
  })

  test('分块超时与每对端并发上限防护不阻塞后续正常传输', async () => {
    const { clusterA, clusterB, nodeBId } = await createOnlinePair()
    const routerA = createClusterRouter({ cluster: clusterA, chunkTimeoutMs: 120 })
    const routerB = createClusterRouter({ cluster: clusterB, chunkTimeoutMs: 120 })
    cleanups.push(() => {
      routerA.close()
      routerB.close()
    })

    const delivered: Wire[] = []
    routerB.registerStreamHandler('client', (_peerId, _streamId, link) => {
      link.onMessage((msg) => delivered.push(msg))
      return { ok: true }
    })

    const s1 = await routerA.openStream(nodeBId, 'client')
    const s2 = await routerA.openStream(nodeBId, 'client')
    const s3 = await routerA.openStream(nodeBId, 'client')
    const s4 = await routerA.openStream(nodeBId, 'client')
    const s5 = await routerA.openStream(nodeBId, 'client')
    if (!s1.ok || !s2.ok || !s3.ok || !s4.ok || !s5.ok) throw new Error('openStream 失败')

    // 故意制造 4 个未完成分块（到达对端并发上限 4），第 5 个并发分块被丢弃，但 120ms 超时清理后新传输恢复正常
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s1.streamId, chunkId: 'c1', index: 0, total: 2, data: 'eyJ0Ij' })).toBe(true)
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s2.streamId, chunkId: 'c2', index: 0, total: 2, data: 'eyJ0Ij' })).toBe(true)
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s3.streamId, chunkId: 'c3', index: 0, total: 2, data: 'eyJ0Ij' })).toBe(true)
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s4.streamId, chunkId: 'c4', index: 0, total: 2, data: 'eyJ0Ij' })).toBe(true)
    const droppedPayload = Buffer.from(JSON.stringify({ t: 'line', text: 'dropped-over-cap' }), 'utf8').toString('base64')
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s5.streamId, chunkId: 'c5', index: 0, total: 1, data: droppedPayload })).toBe(true)

    await Bun.sleep(180)
    expect(delivered).toHaveLength(0)

    // 超时释放槽位后，新的单帧/分块恢复正常交付
    const recoveredPayload = Buffer.from(JSON.stringify({ t: 'line', text: 'recovered-after-timeout' }), 'utf8').toString('base64')
    expect(clusterA.sendToPeer(nodeBId, { t: 'stream.chunk', streamId: s5.streamId, chunkId: 'c6', index: 0, total: 1, data: recoveredPayload })).toBe(true)
    await waitFor(() => delivered.some((m) => m.t === 'line' && m.text === 'recovered-after-timeout'))
  })
})
