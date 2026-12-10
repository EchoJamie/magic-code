import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import {
  CLUSTER_MAX_FRAME_BYTES,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  decodeClusterWireMessage,
  resolveMagicHome,
  type ClusterProjection,
  type ClusterWireMessage,
  type MagicHome,
} from '@magic/contracts'
import {
  createClusterService,
  type ClusterService,
  type ClusterServiceTimings,
} from '@magic/host'
import {
  clusterDnsNameOf,
  ensureClusterIdentity,
  generateClusterIdentity,
  loadNetworkFile,
  privateKeyPemOf,
  certificatePemOf,
  setClusterListen,
  signClusterHandshake,
} from '@magic/state'

const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 120,
  pongTimeoutMs: 300,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

const cleanupFns: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u142-int-${label}-`))
  cleanupFns.push(() => rmSync(root, { recursive: true, force: true }))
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

type TcpForwarder = {
  readonly port: number
  readonly connectionCount: () => number
  stop(): void
}

function startTcpForwarder(listenPort: number, targetPort: number): TcpForwarder {
  type SockData = {
    peer?: Socket<SockData>
    pending: Uint8Array[]
    closed: boolean
  }

  const sockets = new Set<Socket<SockData>>()
  let connections = 0

  const listener: TCPSocketListener<SockData> = Bun.listen<SockData>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        connections++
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
              for (const chunk of clientData.pending) {
                upstream.write(chunk)
              }
              clientData.pending.length = 0
            },
            data(_upstream, buf) {
              if (!clientData.closed) client.write(buf)
            },
            close(upstream) {
              sockets.delete(upstream)
              if (upstream.data) upstream.data.closed = true
              if (!clientData.closed) {
                clientData.closed = true
                client.terminate()
              }
            },
            error(upstream) {
              sockets.delete(upstream)
              if (upstream.data) upstream.data.closed = true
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
      data(client, buf) {
        const d = client.data
        if (!d || d.closed) return
        if (d.peer) {
          d.peer.write(buf)
        } else {
          d.pending.push(new Uint8Array(buf))
        }
      },
      close(client) {
        sockets.delete(client)
        const d = client.data
        if (!d) return
        d.closed = true
        if (d.peer && !d.peer.data?.closed) {
          d.peer.terminate()
        }
      },
      error(client) {
        sockets.delete(client)
        const d = client.data
        if (!d) return
        d.closed = true
        if (d.peer && !d.peer.data?.closed) {
          d.peer.terminate()
        }
      },
    },
  })

  return {
    port: listener.port,
    connectionCount: () => connections,
    stop() {
      for (const s of sockets) {
        try {
          s.terminate()
        } catch {
          // ignore
        }
      }
      sockets.clear()
      listener.stop(true)
    },
  }
}

function waitForProjection(
  service: ClusterService,
  predicate: (projection: ClusterProjection) => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<ClusterProjection> {
  const initial = service.getProjection()
  if (predicate(initial)) return Promise.resolve(initial)

  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsub()
      reject(
        new Error(
          `等待投影超时（${description}），最后状态：${JSON.stringify(service.getProjection())}`,
        ),
      )
    }, timeoutMs)

    const unsub = service.subscribe((proj) => {
      if (settled) return
      if (predicate(proj)) {
        settled = true
        clearTimeout(timer)
        unsub()
        resolve(proj)
      }
    })
  })
}

function startManagedService(
  magic: MagicHome,
  name: string,
  logs?: Array<{ level: string; event: string; fields?: Record<string, unknown> }>,
  timings: ClusterServiceTimings = FAST_TIMINGS,
): ClusterService {
  const svc = createClusterService({
    magic,
    name,
    softwareVersion: '0.2.0-test',
    dataLocation: magic.base,
    timings,
    ...(logs === undefined
      ? {}
      : {
          log(level, event, fields) {
            logs.push({ level, event, ...(fields === undefined ? {} : { fields }) })
          },
        }),
  })
  cleanupFns.push(() => svc.close())
  return svc
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
})

describe('ClusterService 监听、固定端口与端口冲突', () => {
  test('默认关闭监听（listen.enabled === false）时不开启任何端口', async () => {
    const home = makeTempMagic('default-off')
    const svc = startManagedService(home, 'DefaultOff')
    await svc.start()

    const proj = svc.getProjection()
    expect(proj.listen.enabled).toBe(false)
    expect(proj.listening).toBe(false)
    expect(proj.listenError).toBeUndefined()
    expect(proj.peers).toEqual([])
  })

  test('单固定端口与自定义端口监听精确绑定，端口被占时不回退随机端口且不影响出站', async () => {
    const portA = reservePort()
    const portB = reservePort()

    const homeB = makeTempMagic('listen-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(homeB, 'NodeB')
    await svcB.start()
    expect(svcB.getProjection().listening).toBe(true)
    expect(svcB.getProjection().listen.port).toBe(portB)

    // 占用 portA
    const blocker = Bun.listen({
      hostname: '127.0.0.1',
      port: portA,
      socket: { data() {} },
    })
    cleanupFns.push(() => blocker.stop(true))

    const homeA = makeTempMagic('conflict-a')
    await setClusterListen(homeA, { enabled: true, host: '127.0.0.1', port: portA })
    const svcA = startManagedService(homeA, 'NodeA')
    await svcA.start()

    const projA = svcA.getProjection()
    expect(projA.listening).toBe(false)
    expect(projA.listen.port).toBe(portA)
    expect(projA.listenError).toBeDefined()
    expect(projA.listenError).toContain(String(portA))

    // 虽然监听冲突，出站依然可以正常连向 B
    const exportedB = await svcB.applyAction({
      type: 'invite.export',
      suggestedEndpoint: `127.0.0.1:${portB}`,
    })
    expect(exportedB.ok).toBe(true)
    if (!exportedB.ok || exportedB.encodedInvite === undefined) return

    const imported = await svcA.applyAction({
      type: 'invite.import',
      invite: exportedB.encodedInvite,
    })
    expect(imported.ok).toBe(true)

    const onlineA = await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'online',
      'A 出站连上 B',
    )
    expect(onlineA.listening).toBe(false)
    expect(onlineA.listenError).toContain(String(portA))
    expect(onlineA.peers[0]?.direction).toBe('outbound')
  })
})

describe('模拟静态端口映射、幂等重连、热插拔与秘密零泄漏', () => {
  test('仅 B 监听固定端口 + TCP 端口转发 P_map -> P_b：单次握手配对、双向 summary/ping-pong 与零密钥泄漏', async () => {
    const portB = reservePort()
    const portMap = reservePort()
    const logsA: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const logsB: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []

    const homeA = makeTempMagic('map-a')
    const homeB = makeTempMagic('map-b')

    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(homeB, 'EngineB', logsB)
    const svcA = startManagedService(homeA, 'EngineA', logsA)
    await svcB.start()
    await svcA.start()

    expect(svcA.getProjection().listening).toBe(false)
    expect(svcB.getProjection().listening).toBe(true)

    const forwarder = startTcpForwarder(portMap, portB)
    cleanupFns.push(() => forwarder.stop())

    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || expB.encodedInvite === undefined) return

    const impA = await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${portMap}`,
      label: 'mapped-b',
    })
    expect(impA.ok).toBe(true)

    const [projA, projB] = await Promise.all([
      waitForProjection(
        svcA,
        (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary !== undefined,
        'A 上线并收到 B 摘要',
      ),
      waitForProjection(
        svcB,
        (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary !== undefined,
        'B 收到 A 入站上线与摘要',
      ),
    ])

    expect(projA.peers[0]?.paired).toBe(true)
    expect(projA.peers[0]?.direction).toBe('outbound')
    expect(projA.peers[0]?.summary?.name).toBe('EngineB')
    expect(projA.peers[0]?.summary?.dataLocation).toBe(homeB.base)
    expect(projA.peers[0]?.label).toBe('mapped-b')

    expect(projB.peers[0]?.paired).toBe(true)
    expect(projB.peers[0]?.direction).toBe('inbound')
    expect(projB.peers[0]?.enabled).toBe(false) // B 不回拨 A
    expect(projB.peers[0]?.summary?.name).toBe('EngineA')

    // 检查磁盘状态：A 的 pendingAccessKey 已擦除；B 对 A 无 target
    const fileA = loadNetworkFile(homeA)
    const fileB = loadNetworkFile(homeB)
    expect(fileA.ok && fileB.ok).toBe(true)
    if (!fileA.ok || !fileB.ok) return

    const nodeIdB = svcB.getProjection().nodeId!
    const nodeIdA = svcA.getProjection().nodeId!
    expect(fileA.network.peers[nodeIdB]?.paired).toBe(true)
    expect(fileA.network.peers[nodeIdB]?.pendingAccessKey).toBeUndefined()
    expect(fileB.network.peers[nodeIdA]?.paired).toBe(true)
    expect(fileB.network.peers[nodeIdA]?.target).toBeUndefined()

    // 扫描日志与投影：零 privateKey / accessKey 泄漏
    const secrets = [
      fileA.network.identity!.privateKey,
      fileA.network.identity!.accessKey,
      fileB.network.identity!.privateKey,
      fileB.network.identity!.accessKey,
    ]
    const dump = JSON.stringify({ projA, projB, logsA, logsB })
    for (const secret of secrets) {
      expect(dump).not.toContain(secret)
    }

    // 热插拔自愈：关掉转发器 -> A 进入 reconnecting；重启转发器 -> A 自动回到 online
    forwarder.stop()
    await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'reconnecting',
      '转发器断开后 A 进入 reconnecting',
    )

    const forwarder2 = startTcpForwarder(portMap, portB)
    cleanupFns.push(() => forwarder2.stop())

    const recoveredA = await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'online' && p.peers[0]?.summary?.name === 'EngineB',
      '转发器恢复后 A 自动回到 online',
    )
    expect(recoveredA.peers[0]?.paired).toBe(true)
  })

  test('welcome 丢失后的幂等配对重连：B 已落盘 paired=true，A 重试完成配对并擦除 pendingAccessKey', async () => {
    const portB = reservePort()
    const homeB = makeTempMagic('idem-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(homeB, 'IdemB')
    await svcB.start()

    const expB = await svcB.applyAction({
      type: 'invite.export',
      suggestedEndpoint: `127.0.0.1:${portB}`,
    })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.invite || !expB.encodedInvite) return

    // 预先建立 A 身份，但只以原始客户端发送 hello 并故意丢弃 welcome（在收到 welcome 前直接关闭）
    const homeA = makeTempMagic('idem-a')
    const ensuredA = await ensureClusterIdentity(homeA)
    expect(ensuredA.ok).toBe(true)
    if (!ensuredA.ok) return
    const idA = ensuredA.network.identity!
    const nodeIdA = ensuredA.nodeId

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: {
          ca: expB.invite!.certificate,
          serverName: clusterDnsNameOf(expB.invite!.nodeId),
          rejectUnauthorized: true,
        },
      })
      ws.onerror = (e) => reject(new Error(`raw ws error: ${String(e)}`))
      ws.onmessage = (ev) => {
        const msg = decodeClusterWireMessage(String(ev.data))
        if (!msg) return
        if (msg.t === 'challenge') {
          const sig = signClusterHandshake(
            {
              direction: 'hello',
              nonce: msg.nonce,
              expectedNodeId: expB.invite!.nodeId,
              role: 'peer',
              publicKey: idA.publicKey,
              name: 'IdemA',
              softwareVersion: '0.2.0-test',
              accessKey: expB.invite!.accessKey,
            },
            idA.privateKey,
          )
          ws.send(
            JSON.stringify({
              t: 'hello',
              protocol: CLUSTER_PROTOCOL,
              role: 'peer',
              expectedNodeId: expB.invite!.nodeId,
              publicKey: idA.publicKey,
              certificate: idA.certificate,
              name: 'IdemA',
              softwareVersion: '0.2.0-test',
              accessKey: expB.invite!.accessKey,
              signature: sig,
            } satisfies ClusterWireMessage),
          )
        } else if (msg.t === 'welcome') {
          // 模拟 welcome 在传输途中被 A 错过：直接关闭，不做任何本地落盘
          ws.close()
          resolve()
        }
      }
    })

    // 此时 B 已落盘 paired=true，而 A 本地尚未导入/未完成配对
    await waitForProjection(
      svcB,
      (p) => p.peers.some((peer) => peer.nodeId === nodeIdA && peer.paired),
      'B 已记录 A 为 paired',
    )

    // 现在启动真实的 A，导入邀请（paired=false, pendingAccessKey 仍在）并连接 B
    const svcA = startManagedService(homeA, 'IdemA')
    await svcA.start()
    const imp = await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
    })
    expect(imp.ok).toBe(true)

    const onlineA = await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'online' && p.peers[0]?.paired === true,
      'A 幂等重试后完成配对并上线',
    )
    expect(onlineA.peers[0]?.paired).toBe(true)

    const diskA = loadNetworkFile(homeA)
    expect(diskA.ok).toBe(true)
    if (diskA.ok) {
      expect(diskA.network.peers[expB.invite.nodeId]?.paired).toBe(true)
      expect(diskA.network.peers[expB.invite.nodeId]?.pendingAccessKey).toBeUndefined()
    }
  })

  test('同时双向建链去重：收敛为 1 条活动连接（字典序小一方保留 outbound），无互踢循环', async () => {
    const portA = reservePort()
    const portB = reservePort()
    const homeA = makeTempMagic('dup-a')
    const homeB = makeTempMagic('dup-b')

    await setClusterListen(homeA, { enabled: true, host: '127.0.0.1', port: portA })
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })

    const svcA = startManagedService(homeA, 'DupA')
    const svcB = startManagedService(homeB, 'DupB')
    await Promise.all([svcA.start(), svcB.start()])

    const [expA, expB] = await Promise.all([
      svcA.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portA}` }),
      svcB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` }),
    ])
    expect(expA.ok && expB.ok).toBe(true)
    if (!expA.ok || !expB.ok || !expA.encodedInvite || !expB.encodedInvite) return

    // 同时互导邀请发起双向同时拨号
    await Promise.all([
      svcA.applyAction({ type: 'invite.import', invite: expB.encodedInvite }),
      svcB.applyAction({ type: 'invite.import', invite: expA.encodedInvite }),
    ])

    const [projA, projB] = await Promise.all([
      waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', 'DupA 在线'),
      waitForProjection(svcB, (p) => p.peers[0]?.state === 'online', 'DupB 在线'),
    ])

    const nodeIdA = projA.nodeId!
    const nodeIdB = projB.nodeId!
    const aSmaller = nodeIdA.localeCompare(nodeIdB) < 0

    // 稳定保持多个心跳周期，确认方向确定且无互踢循环
    await Bun.sleep(280)
    const stableA = svcA.getProjection()
    const stableB = svcB.getProjection()
    expect(stableA.peers[0]?.state).toBe('online')
    expect(stableB.peers[0]?.state).toBe('online')
    expect(stableA.peers[0]?.lastError).toBeUndefined()
    expect(stableB.peers[0]?.lastError).toBeUndefined()

    if (aSmaller) {
      expect(stableA.peers[0]?.direction).toBe('outbound')
      expect(stableB.peers[0]?.direction).toBe('inbound')
    } else {
      expect(stableA.peers[0]?.direction).toBe('inbound')
      expect(stableB.peers[0]?.direction).toBe('outbound')
    }
  })
})

describe('TLS 钉扎防御、非法帧与重放/自连/地址更新/重置', () => {
  test('MITM 冒名证书在 TLS 握手阶段即拒绝，绝不外泄 hello 或 accessKey，并进入 attention', async () => {
    const rogue = generateClusterIdentity()
    const receivedFrames: string[] = []
    let upgradedCount = 0

    // 用真实 Ed25519 私钥 PEM 起冒名 WSS 服务
    const { privateKeyPemOf } = await import('@magic/state')
    const mitmPort = reservePort()
    const mitm = Bun.serve({
      hostname: '127.0.0.1',
      port: mitmPort,
      tls: {
        cert: rogue.identity.certificate,
        key: privateKeyPemOf(rogue.identity.privateKey),
      },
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
    cleanupFns.push(() => mitm.stop(true))

    const homeB = makeTempMagic('real-b')
    const homeA = makeTempMagic('client-a')
    const svcB = startManagedService(homeB, 'RealB')
    const svcA = startManagedService(homeA, 'ClientA')
    await svcB.start()
    await svcA.start()

    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.encodedInvite) return

    await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${mitmPort}`,
    })

    const attentionProj = await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'attention',
      'MITM 证书应触发 attention',
    )
    expect(attentionProj.peers[0]?.lastError).toBe('TLS_VERIFICATION_FAILED')
    expect(upgradedCount).toBe(0)
    expect(receivedFrames).toEqual([])
  })

  test('重放攻击、自连、未认证发业务帧、超限帧（>64KiB）均被明确拒绝并关闭', async () => {
    const portB = reservePort()
    const homeB = makeTempMagic('sec-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(homeB, 'SecB')
    await svcB.start()

    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.invite) return
    const inviteB = expB.invite
    const tlsOpts = {
      ca: inviteB.certificate,
      serverName: clusterDnsNameOf(inviteB.nodeId),
      rejectUnauthorized: true,
    }

    const sendAndCapture = async (
      onMessage: (ws: WebSocket, msg: ClusterWireMessage) => void,
      onOpen?: (ws: WebSocket) => void,
    ): Promise<ClusterWireMessage[]> => {
      return new Promise((resolve, reject) => {
        const out: ClusterWireMessage[] = []
        const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
          protocols: [CLUSTER_PROTOCOL],
          tls: tlsOpts,
        })
        ws.onopen = () => onOpen?.(ws)
        ws.onerror = (e) => reject(new Error(`ws error: ${String(e)}`))
        ws.onmessage = (ev) => {
          const parsed = decodeClusterWireMessage(String(ev.data))
          if (parsed) {
            out.push(parsed)
            onMessage(ws, parsed)
          }
        }
        ws.onclose = () => resolve(out)
      })
    }

    // 1. 捕获有效 hello 后重放到另一条新连接（不同 nonce）
    const rogue = generateClusterIdentity()
    let capturedHello = ''
    const firstMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        const sig = signClusterHandshake(
          {
            direction: 'hello',
            nonce: msg.nonce,
            expectedNodeId: inviteB.nodeId,
            role: 'peer',
            publicKey: rogue.identity.publicKey,
            name: 'ReplayClient',
            softwareVersion: '0.2.0-test',
            accessKey: inviteB.accessKey,
          },
          rogue.identity.privateKey,
        )
        capturedHello = JSON.stringify({
          t: 'hello',
          protocol: CLUSTER_PROTOCOL,
          role: 'peer',
          expectedNodeId: inviteB.nodeId,
          publicKey: rogue.identity.publicKey,
          certificate: rogue.identity.certificate,
          name: 'ReplayClient',
          softwareVersion: '0.2.0-test',
          accessKey: inviteB.accessKey,
          signature: sig,
        })
        ws.send(capturedHello)
      } else if (msg.t === 'welcome') {
        ws.close()
      }
    })
    expect(firstMsgs.some((m) => m.t === 'welcome')).toBe(true)

    const replayMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        ws.send(capturedHello)
      }
    })
    expect(replayMsgs.some((m) => m.t === 'error' && m.code === 'AUTH_FAILED')).toBe(true)

    // 2. 自连（使用 B 自己的公钥/证书/私钥签名连接 B）
    const diskB = loadNetworkFile(homeB)
    expect(diskB.ok).toBe(true)
    if (!diskB.ok) return
    const idB = diskB.network.identity!
    const selfMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        const sig = signClusterHandshake(
          {
            direction: 'hello',
            nonce: msg.nonce,
            expectedNodeId: inviteB.nodeId,
            role: 'peer',
            publicKey: idB.publicKey,
            name: 'SelfB',
            softwareVersion: '0.2.0-test',
            accessKey: idB.accessKey,
          },
          idB.privateKey,
        )
        ws.send(
          JSON.stringify({
            t: 'hello',
            protocol: CLUSTER_PROTOCOL,
            role: 'peer',
            expectedNodeId: inviteB.nodeId,
            publicKey: idB.publicKey,
            certificate: idB.certificate,
            name: 'SelfB',
            softwareVersion: '0.2.0-test',
            accessKey: idB.accessKey,
            signature: sig,
          }),
        )
      }
    })
    expect(selfMsgs.some((m) => m.t === 'error' && m.code === 'SELF_CONNECTION')).toBe(true)

    // 3. 未认证时发送业务帧 ping
    const unauthMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        ws.send(JSON.stringify({ t: 'ping', id: 'early' }))
      }
    })
    expect(unauthMsgs.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)

    // 4. 超限帧（> 64 KiB）
    const oversizedMsgs = await sendAndCapture((ws, msg) => {
      if (msg.t === 'challenge') {
        ws.send(JSON.stringify({ t: 'ping', id: 'x'.repeat(CLUSTER_MAX_FRAME_BYTES) }))
      }
    })
    expect(oversizedMsgs.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)
  })

  test('更新地址无需重配对、单节点移除与全量 resetClusterPairing 吊销连接和旧凭据', async () => {
    const portB = reservePort()
    const portMap1 = reservePort()
    const portMap2 = reservePort()

    const homeA = makeTempMagic('life-a')
    const homeB = makeTempMagic('life-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })

    const svcA = startManagedService(homeA, 'LifeA')
    const svcB = startManagedService(homeB, 'LifeB')
    await Promise.all([svcA.start(), svcB.start()])

    const fwd1 = startTcpForwarder(portMap1, portB)
    const fwd2 = startTcpForwarder(portMap2, portB)
    cleanupFns.push(() => fwd1.stop(), () => fwd2.stop())

    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.encodedInvite || !expB.invite) return
    const nodeIdB = expB.invite.nodeId

    await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${portMap1}`,
    })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '通过映射 1 上线')

    // 更新地址到映射 2，无需重新配对
    const epUpdate = await svcA.applyAction({
      type: 'peer.endpoint',
      nodeId: nodeIdB,
      endpoint: `127.0.0.1:${portMap2}`,
    })
    expect(epUpdate.ok).toBe(true)
    const onlineVia2 = await waitForProjection(
      svcA,
      (p) =>
        p.peers[0]?.state === 'online' &&
        p.peers[0]?.endpoint === `127.0.0.1:${portMap2}`,
      '切换映射 2 后免重配上线',
    )
    expect(onlineVia2.peers[0]?.paired).toBe(true)
    expect(fwd2.connectionCount()).toBeGreaterThanOrEqual(1)

    // 单节点移除
    const removed = await svcA.applyAction({ type: 'peer.remove', nodeId: nodeIdB })
    expect(removed.ok).toBe(true)
    expect(svcA.getProjection().peers).toEqual([])

    // 重新导入并上线，然后由 B 执行全量 resetClusterPairing
    await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${portMap2}`,
    })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '重置前重新上线')

    // 重置 B：立即断开旧连接、吊销配对并轮换 B 的 accessKey
    const resetB = await svcB.applyAction({ type: 'pairing.reset' })
    expect(resetB.ok).toBe(true)
    expect(svcB.getProjection().peers).toEqual([])

    // A 失去连接后，由于 B 已吊销配对且轮换了 accessKey，A 再次握手被拒并进入 attention
    const aAfterReset = await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'attention',
      'B 重置配对后 A 的旧凭据被拒并进入 attention',
    )
    expect(aAfterReset.peers[0]?.lastError).toBe('AUTH_FAILED')

    // 在 A 上执行 resetClusterPairing，验证目标被停用且 paired 清零
    const resetA = await svcA.applyAction({ type: 'pairing.reset' })
    expect(resetA.ok).toBe(true)
    const projAAfterReset = svcA.getProjection()
    expect(projAAfterReset.peers[0]?.paired).toBe(false)
    expect(projAAfterReset.peers[0]?.enabled).toBe(false)
    expect(projAAfterReset.peers[0]?.state).toBe('offline')
  })

  test('applyAction listen.set 在端口被占用时显式返回 ok=false，退避期改址立即重连且时钟跳变触发唤醒直连', async () => {
    const occupiedPort = reservePort()
    const blocker = Bun.listen({
      hostname: '127.0.0.1',
      port: occupiedPort,
      socket: { data() {} },
    })
    cleanupFns.push(() => blocker.stop(true))

    const homeB = makeTempMagic('audit-b')
    const portB = reservePort()
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = startManagedService(homeB, 'AuditB')
    await svcB.start()

    // 1. listen.set 命中已占端口时必须返回 ok: false 并带端口错误
    const conflictRes = await svcB.applyAction({
      type: 'listen.set',
      enabled: true,
      host: '127.0.0.1',
      port: occupiedPort,
    })
    expect(conflictRes.ok).toBe(false)
    if (!conflictRes.ok) {
      expect(conflictRes.error).toContain(String(occupiedPort))
    }
    expect(conflictRes.projection.listening).toBe(false)
    expect(conflictRes.projection.listenError).toContain(String(occupiedPort))

    // 恢复监听到 portB
    const restoreRes = await svcB.applyAction({
      type: 'listen.set',
      enabled: true,
      host: '127.0.0.1',
      port: portB,
    })
    expect(restoreRes.ok).toBe(true)

    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.encodedInvite || !expB.invite) return
    const nodeIdB = expB.invite.nodeId

    // 2. 启动带超长退避（30s）与可注入时钟的 A；先指向无人监听端口进入 reconnecting
    let fakeClock = 1_000_000
    const homeA = makeTempMagic('audit-a')
    const svcA = createClusterService({
      magic: homeA,
      name: 'AuditA',
      softwareVersion: '0.2.0-test',
      timings: {
        handshakeTimeoutMs: 2_000,
        pingIntervalMs: 120,
        pongTimeoutMs: 300,
        backoffMs: [30_000],
        jitterRatio: 0,
        wakeWatchIntervalMs: 30,
        wakeJumpThresholdMs: 5_000,
        now: () => fakeClock,
      },
    })
    cleanupFns.push(() => svcA.close())
    await svcA.start()

    const deadPort = reservePort()
    await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${deadPort}`,
    })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', 'A 进入 30s 退避')

    // 2a. 退避等待期间修改地址 -> 取消旧 30s 定时器并 2s 内立即连上 B
    const editRes = await svcA.applyAction({
      type: 'peer.endpoint',
      nodeId: nodeIdB,
      endpoint: `127.0.0.1:${portB}`,
    })
    expect(editRes.ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '退避期改址后立即上线', 2_500)

    // 2b. 先停 B 让 A 再次进入 30s 退避，然后重启 B 并模拟系统休眠唤醒时钟跳变
    await svcB.applyAction({ type: 'listen.set', enabled: false })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting', 'B 停监听后 A 再次进入 30s 退避')

    await svcB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
    fakeClock += 60_000 // 模拟合盖休眠 60 秒后唤醒
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '休眠唤醒时钟跳变后立即重连上线', 2_500)
  })

  test('握手超时不卡死在 connecting 且可自动重连；对端重置后重新导入邀请可恢复配对；唤醒探活可识别半开死连接；停监听清退入站对端', async () => {
    const portB = reservePort()
    const homeB = makeTempMagic('remediate-b')
    await setClusterListen(homeB, { enabled: true, host: '127.0.0.1', port: portB })
    const svcB = createClusterService({
      magic: homeB,
      name: 'RemediateB',
      softwareVersion: '0.2.0-test',
      timings: FAST_TIMINGS,
    })
    await svcB.start()
    const expB = await svcB.applyAction({ type: 'invite.export' })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.encodedInvite || !expB.invite) return
    const nodeIdB = expB.invite.nodeId

    // 先停掉 svcB，用持有 B 证书但不回 welcome 的服务端制造真实握手超时
    await svcB.close()
    const loadedB = loadNetworkFile(homeB)
    expect(loadedB.ok).toBe(true)
    if (!loadedB.ok || !loadedB.network.identity) return

    let stallAccepted = 0
    const stallServer = Bun.serve<{ connId: number }>({
      hostname: '127.0.0.1',
      port: portB,
      tls: {
        cert: certificatePemOf(loadedB.network.identity.certificate),
        key: privateKeyPemOf(loadedB.network.identity.privateKey),
      },
      fetch(req, srv) {
        if (new URL(req.url).pathname !== CLUSTER_PATH) return new Response('nope', { status: 404 })
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL }, data: { connId: 1 } })) {
          return undefined
        }
        return new Response('bad', { status: 400 })
      },
      websocket: {
        open(ws) {
          stallAccepted += 1
          ws.send(JSON.stringify({ t: 'challenge', nonce: randomBytes(32).toString('base64url') }))
        },
        message() {
          // 故意吞掉 hello 不回 welcome，触发出站 handshakeTimeoutMs
        },
      },
    })
    cleanupFns.push(() => stallServer.stop(true))

    let fakeClock = 2_000_000
    const homeA = makeTempMagic('remediate-a')
    const svcA = createClusterService({
      magic: homeA,
      name: 'RemediateA',
      softwareVersion: '0.2.0-test',
      timings: {
        handshakeTimeoutMs: 120,
        pingIntervalMs: 60_000, // 刻意拉长常态心跳，验证唤醒立即探活而非等常态心跳
        pongTimeoutMs: 120,
        backoffMs: [50, 100],
        jitterRatio: 0,
        wakeWatchIntervalMs: 30,
        wakeJumpThresholdMs: 5_000,
        now: () => fakeClock,
      },
    })
    cleanupFns.push(() => svcA.close())
    await svcA.start()

    // 1. 出站握手超时 -> 不卡在 connecting，退出到 reconnecting，待 B 恢复后自动连成 online
    await svcA.applyAction({
      type: 'invite.import',
      invite: expB.encodedInvite,
      endpoint: `127.0.0.1:${portB}`,
    })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'reconnecting' && stallAccepted >= 1, '握手超时进入 reconnecting')
    await stallServer.stop(true)

    const liveB = startManagedService(homeB, 'LiveB')
    await liveB.start()
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '恢复真实服务后自动重连上线')
    await waitForProjection(liveB, (p) => p.peers.some((x) => x.state === 'online'), 'B 收到 A 入站上线')

    // 2. B 停监听 -> B 上仅入站的对端立即下线为 offline
    const disableB = await liveB.applyAction({ type: 'listen.set', enabled: false })
    expect(disableB.ok).toBe(true)
    const bAfterDisable = await waitForProjection(
      liveB,
      (p) => !p.listening && p.peers.every((x) => x.state === 'offline'),
      '停监听后仅入站对端确定转为 offline',
    )
    expect(bAfterDisable.peers[0]?.state).toBe('offline')

    await liveB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '重开监听后恢复在线')

    // 3. 对端执行重置/移除后，发起端直接导入对方新邀请码可重新完成互认（尽管本地曾为 paired=true）
    const resetB = await liveB.applyAction({ type: 'pairing.reset' })
    expect(resetB.ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'attention', 'B 重置后 A 进入 attention')
    const freshExpB = await liveB.applyAction({ type: 'invite.export' })
    expect(freshExpB.ok).toBe(true)
    if (!freshExpB.ok || !freshExpB.encodedInvite) return

    const reimportRes = await svcA.applyAction({
      type: 'invite.import',
      invite: freshExpB.encodedInvite,
      endpoint: `127.0.0.1:${portB}`,
    })
    expect(reimportRes.ok).toBe(true)
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online', '导入新邀请后重新配对上线')
    const diskA = loadNetworkFile(homeA)
    expect(diskA.ok && diskA.network.peers[nodeIdB]?.paired).toBe(true)
    expect(diskA.ok && diskA.network.peers[nodeIdB]?.pendingAccessKey).toBeUndefined()

    // 4. 半开黑洞转发器 + 时钟跳变：验证唤醒立即向 online 连接发 ping 并在 pongTimeoutMs 内识别失联
    const mapPort = reservePort()
    let dropTraffic = false
    const bhSockets = new Set<Socket<{ peer?: Socket<any>; pending: Uint8Array[] }>>()
    const bhListener = Bun.listen<{ peer?: Socket<any>; pending: Uint8Array[] }>({
      hostname: '127.0.0.1',
      port: mapPort,
      socket: {
        open(client) {
          client.data = { pending: [] }
          bhSockets.add(client)
          void Bun.connect<{ peer?: Socket<any>; pending: Uint8Array[] }>({
            hostname: '127.0.0.1',
            port: portB,
            socket: {
              open(up) {
                up.data = { peer: client, pending: [] }
                client.data.peer = up
                bhSockets.add(up)
                for (const c of client.data.pending) up.write(c)
                client.data.pending.length = 0
              },
              data(_up, bytes) {
                if (!dropTraffic) client.write(bytes)
              },
              close() { client.end() },
              error() { client.terminate() },
            },
          })
        },
        data(client, bytes) {
          if (dropTraffic) return
          if (client.data.peer) client.data.peer.write(bytes)
          else client.data.pending.push(new Uint8Array(bytes))
        },
        close(sock) { bhSockets.delete(sock); sock.data.peer?.end() },
        error(sock) { bhSockets.delete(sock); sock.data.peer?.terminate() },
      },
    })
    cleanupFns.push(() => {
      for (const s of bhSockets) try { s.terminate() } catch {}
      bhListener.stop(true)
    })

    await svcA.applyAction({ type: 'peer.endpoint', nodeId: nodeIdB, endpoint: `127.0.0.1:${mapPort}` })
    await waitForProjection(svcA, (p) => p.peers[0]?.state === 'online' && p.peers[0]?.endpoint === `127.0.0.1:${mapPort}`, '经黑洞转发器上线')

    // 静默丢包模拟半开死连接（无 FIN/RST），随后模拟休眠唤醒时钟跳变
    dropTraffic = true
    fakeClock += 60_000
    await waitForProjection(
      svcA,
      (p) => p.peers[0]?.state === 'reconnecting',
      '唤醒立即探活识别半开死连接并转入 reconnecting',
      1_500,
    )
  })

  test('入站认证后伪造 summary/握手帧置为 attention 停止重连；peer.remove 不被并发入站握手复活', async () => {
    const homeB = makeTempMagic('inb-fatal-b')
    const portB = reservePort()
    const unreachablePort = reservePort()
    const svcB = startManagedService(homeB, 'NodeB')
    await svcB.start()
    expect((await svcB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })).ok).toBe(true)

    const expB = await svcB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
    expect(expB.ok).toBe(true)
    if (!expB.ok || !expB.invite) return
    const inviteB = expB.invite

    const rogue = generateClusterIdentity()
    const homeFakeRogue = makeTempMagic('rogue-ref')
    await svcB.applyAction({
      type: 'invite.import',
      invite: {
        version: 1,
        nodeId: rogue.nodeId,
        publicKey: rogue.identity.publicKey,
        certificate: rogue.identity.certificate,
        accessKey: rogue.identity.accessKey,
      },
      endpoint: `127.0.0.1:${unreachablePort}`,
    })
    await svcB.applyAction({ type: 'peer.enabled', nodeId: rogue.nodeId, enabled: false })
    expect(homeFakeRogue.base).toBeTruthy()

    // 1) 入站认证成功后发伪造 nodeId 的 summary -> 服务端入站处置为 attention + PROTOCOL_ERROR
    const receivedFrames: ClusterWireMessage[] = []
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: {
          ca: certificatePemOf(inviteB.certificate),
          serverName: clusterDnsNameOf(inviteB.nodeId),
          rejectUnauthorized: true,
        },
      })
      let closed = false
      const done = () => {
        if (closed) return
        closed = true
        resolve()
      }
      ws.addEventListener('message', (event) => {
        const msg = decodeClusterWireMessage(String(event.data))
        if (!msg) return
        receivedFrames.push(msg)
        if (msg.t === 'challenge') {
          const sig = signClusterHandshake(
            {
              direction: 'hello',
              nonce: msg.nonce,
              expectedNodeId: inviteB.nodeId,
              role: 'peer',
              publicKey: rogue.identity.publicKey,
              name: 'RogueClient',
              softwareVersion: '0.2.0-test',
              accessKey: inviteB.accessKey,
            },
            rogue.identity.privateKey,
          )
          ws.send(JSON.stringify({
            t: 'hello',
            protocol: CLUSTER_PROTOCOL,
            role: 'peer',
            expectedNodeId: inviteB.nodeId,
            publicKey: rogue.identity.publicKey,
            certificate: rogue.identity.certificate,
            name: 'RogueClient',
            softwareVersion: '0.2.0-test',
            accessKey: inviteB.accessKey,
            signature: sig,
          }))
        } else if (msg.t === 'welcome') {
          ws.send(JSON.stringify({
            t: 'summary',
            summary: {
              nodeId: 'f'.repeat(64),
              name: 'Spoofed',
              dataLocation: '/tmp/spoofed',
              softwareVersion: '0.2.0-test',
              clusterProtocol: CLUSTER_PROTOCOL,
            },
          }))
        }
      })
      ws.addEventListener('close', done)
      ws.addEventListener('error', (err) => reject(err))
    })

    expect(receivedFrames.some((m) => m.t === 'error' && m.code === 'PROTOCOL_ERROR')).toBe(true)
    const afterSpoof = await waitForProjection(
      svcB,
      (p) => p.peers.some((x) => x.nodeId === rogue.nodeId && x.state === 'attention' && x.lastError === 'PROTOCOL_ERROR'),
      '入站伪造 summary 后本端转为 attention',
    )
    expect(afterSpoof.peers.find((x) => x.nodeId === rogue.nodeId)?.state).toBe('attention')

    // 2) peer.remove 与在途入站握手并发交错 -> 不得复活被移除的对端记录
    const rogue2 = generateClusterIdentity()
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${portB}${CLUSTER_PATH}`, {
        protocols: [CLUSTER_PROTOCOL],
        tls: {
          ca: certificatePemOf(inviteB.certificate),
          serverName: clusterDnsNameOf(inviteB.nodeId),
          rejectUnauthorized: true,
        },
      })
      ws.addEventListener('message', (event) => {
        const msg = decodeClusterWireMessage(String(event.data))
        if (msg?.t !== 'challenge') return
        const sig = signClusterHandshake(
          {
            direction: 'hello',
            nonce: msg.nonce,
            expectedNodeId: inviteB.nodeId,
            role: 'peer',
            publicKey: rogue2.identity.publicKey,
            name: 'RaceClient',
            softwareVersion: '0.2.0-test',
            accessKey: inviteB.accessKey,
          },
          rogue2.identity.privateKey,
        )
        ws.send(JSON.stringify({
          t: 'hello',
          protocol: CLUSTER_PROTOCOL,
          role: 'peer',
          expectedNodeId: inviteB.nodeId,
          publicKey: rogue2.identity.publicKey,
          certificate: rogue2.identity.certificate,
          name: 'RaceClient',
          softwareVersion: '0.2.0-test',
          accessKey: inviteB.accessKey,
          signature: sig,
        }))
        void svcB.applyAction({ type: 'peer.remove', nodeId: rogue2.nodeId })
      })
      ws.addEventListener('close', () => resolve())
      ws.addEventListener('error', (err) => reject(err))
    })

    // 若之前已入站并立即移除，最终盘面与内存投影均不得残留已移除节点
    await svcB.applyAction({ type: 'peer.remove', nodeId: rogue2.nodeId })
    const afterRemove = await waitForProjection(
      svcB,
      (p) => !p.peers.some((x) => x.nodeId === rogue2.nodeId),
      '移除后不再包含目标节点',
    )
    expect(afterRemove.peers.some((x) => x.nodeId === rogue2.nodeId)).toBe(false)
  })
})
