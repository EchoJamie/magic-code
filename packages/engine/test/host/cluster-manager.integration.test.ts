import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION, resolveMagicHome, type ClusterProjection, type MagicHome, type NativeResponse } from '@magic/protocol'
import { connectClusterObserver, createStandaloneClusterPort, linkOf, readOfflineClusterProjection, runPathsOf, socketHandlers, softwareSource, startManager, wireOf, type Manager } from '../../src/index.ts'
import { connectManager } from './support/test-client.ts'
import { exportClusterInvite, setClusterListen } from '../../src/state/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u142-mgr-${label}-`))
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
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined && value !== false) return value
    await Bun.sleep(25)
  }
  throw new Error(`等待超时：${label}`)
}

async function startIsolatedManager(magic: MagicHome, onSpawn?: () => void): Promise<Manager> {
  const paths = runPathsOf(magic, tmpdir())
  const started = await startManager({
    paths,
    magic,
    stopGraceMs: 500,
    stopKillMs: 300,
    launch: {
      spawn() {
        onSpawn?.()
        throw new Error('集群操作不得启动执行者')
      },
    },
  })
  if (started.role !== 'manager') {
    throw new Error(`startManager failed: ${started.role}`)
  }
  cleanups.push(async () => {
    started.manager.stop('test-cleanup')
    await started.manager.waitUntilExit()
  })
  return started.manager
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('U142 Manager + NativeServer + Wire 集群集成', () => {
  test('wireOf 严格编解码 cluster.read / cluster.action / cluster.state / cluster.result', () => {
    const validProjection: ClusterProjection = {
      nodeId: 'a'.repeat(64),
      listen: { enabled: true, host: '127.0.0.1', port: 47471 },
      listening: true,
      peers: [],
    }
    expect(wireOf(JSON.stringify({ t: 'cluster.read' }))).toEqual({ t: 'cluster.read' })
    expect(wireOf(JSON.stringify({ t: 'cluster.read', extra: 1 }))).toBeUndefined()
    expect(
      wireOf(
        JSON.stringify({
          t: 'cluster.action',
          requestId: 'r1',
          action: { type: 'listen.set', enabled: true, port: 47471 },
        }),
      ),
    ).toBeDefined()
    expect(
      wireOf(
        JSON.stringify({
          t: 'cluster.action',
          requestId: 'r1',
          action: { type: 'peer.remove', nodeId: 'bad' },
        }),
      ),
    ).toBeUndefined()
    expect(wireOf(JSON.stringify({ t: 'cluster.state', cluster: validProjection }))).toBeDefined()
    expect(
      wireOf(
        JSON.stringify({
          t: 'cluster.result',
          requestId: 'r1',
          ok: true,
          projection: validProjection,
          nodeId: 'b'.repeat(64),
        }),
      ),
    ).toBeDefined()
  })

  test('Manager 启动 ClusterService（端口被占不阻塞启动）、响应 NativeServer 与 ManagerClient 并优雅释放端口', async () => {
    const magicA = makeTempMagic('node-a')
    const magicB = makeTempMagic('node-b')
    const portA = reservePort()
    const portB = reservePort()

    // 1. 占用 portA 测试监听失败不阻塞 Manager 启动
    const blocker = Bun.listen({ hostname: '127.0.0.1', port: portA, socket: { data() {} } })
    await setClusterListen(magicA, { enabled: true, host: '127.0.0.1', port: portA })
    await setClusterListen(magicB, { enabled: true, host: '127.0.0.1', port: portB })

    const managerA = await startIsolatedManager(magicA)
    const observerA = await connectClusterObserver(magicA)
    expect(observerA).toBeDefined()
    cleanups.push(() => observerA!.close())

    await waitUntil(
      () => observerA!.current().listenError !== undefined && observerA!.current().nodeId !== undefined,
      'nodeA 记录 listenError',
    )
    expect(observerA!.current().listening).toBe(false)
    expect(observerA!.current().listenError).toBeDefined()

    // 释放占位端口并通过 NativeServer 动作重开监听
    blocker.stop(true)
    const enableRes = await observerA!.applyAction({
      type: 'listen.set',
      enabled: true,
      host: '127.0.0.1',
      port: portA,
    })
    expect(enableRes.ok).toBe(true)
    expect(enableRes.projection.listening).toBe(true)
    expect(enableRes.projection.listenError).toBeUndefined()

    // NativeServer 应拒绝不匹配的 serviceInstance
    const rawSocket = await Bun.connect({ unix: managerA.socketPath, socket: socketHandlers() })
    const rawLink = linkOf(rawSocket)
    cleanups.push(() => rawLink.close())
    const mismatchResult = await new Promise<Extract<NativeResponse, { t: 'native.cluster.result' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 3_000)
      rawLink.onMessage((raw) => {
        const msg = raw as NativeResponse
        if (msg.t === 'native.welcome') {
          rawLink.send({
            t: 'native.cluster.action',
            request: 'mismatch-1',
            serviceInstance: 'wrong-instance',
            action: { type: 'reconnect' },
          })
        } else if (msg.t === 'native.cluster.result' && msg.request === 'mismatch-1') {
          clearTimeout(timer)
          resolve(msg)
        }
      })
      rawLink.send({
        t: 'hello',
        role: 'observer',
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: softwareSource(),
        base: magicA.base,
      })
    })
    expect(mismatchResult.ok).toBe(false)
    expect(mismatchResult.serviceInstance).toBe(managerA.identity.serviceInstance)
    expect(mismatchResult.error).toContain('Engine')

    // 畸形邀请码/地址经 NativeServer 必须立即返回 ok=false，不得在线层静默丢包导致超时
    const badInviteRes = await observerA!.applyAction({
      type: 'invite.import',
      invite: 'not-a-valid-invite',
      endpoint: 'bad-endpoint',
    })
    expect(badInviteRes.ok).toBe(false)
    expect(badInviteRes.error).toBeDefined()

    // 2. 启动 nodeB，并通过 ManagerClient (TUI 通道) 导入 nodeA 邀请并连成 online
    const managerB = await startIsolatedManager(magicB)
    const clientB = await connectManager(managerB.socketPath, {
      expectedIdentity: managerB.identity,
      cwd: magicB.home,
      label: 'test-client',
    })
    expect(clientB).toBeDefined()
    cleanups.push(() => clientB!.close())

    let latestStateFromClient: ClusterProjection | undefined
    clientB!.onClusterState((state) => {
      latestStateFromClient = state
    })
    clientB!.readCluster()
    await waitUntil(() => latestStateFromClient?.nodeId !== undefined, 'clientB 收到初始 cluster.state')

    const exportedA = await observerA!.applyAction({
      type: 'invite.export',
      suggestedEndpoint: `127.0.0.1:${portA}`,
    })
    expect(exportedA.ok).toBe(true)
    expect(exportedA.encodedInvite).toBeDefined()
    expect(managerA.identity.nodeId).toBe(observerA!.current().nodeId)

    const importReqId = clientB!.clusterAction({
      type: 'invite.import',
      invite: exportedA.encodedInvite!,
      endpoint: `127.0.0.1:${portA}`,
      label: 'node-a',
    })
    const importResult = await new Promise<{ ok: boolean; nodeId?: string }>((resolve) => {
      const off = clientB!.onClusterResult((res) => {
        if (res.requestId === importReqId) {
          off()
          resolve({ ok: res.ok, nodeId: res.nodeId })
        }
      })
    })
    expect(importResult.ok).toBe(true)
    expect(importResult.nodeId).toBe(observerA!.current().nodeId)

    await waitUntil(
      () => latestStateFromClient?.peers.some((p) => p.nodeId === observerA!.current().nodeId && p.state === 'online'),
      'nodeB 连接到 nodeA 并进入 online',
    )
    await waitUntil(
      () => observerA!.current().peers.some((p) => p.nodeId === latestStateFromClient?.nodeId && p.state === 'online'),
      'nodeA 接受入站配对并进入 online',
    )

    // 3. 外部直接修改 nodeB 的 network.json，watchNetwork 应自动热加载
    await exportClusterInvite(magicB) // 确保身份存在
    await setClusterListen(magicB, { enabled: false, host: '127.0.0.1', port: portB })
    await waitUntil(() => latestStateFromClient?.listen.enabled === false && latestStateFromClient?.listening === false, 'watchNetwork 热加载关闭监听')

    // 4. 停止 nodeA 后其固定端口立即释放，可被重新绑定
    managerA.stop('test-stop')
    await managerA.waitUntilExit()
    const rebound = Bun.listen({ hostname: '127.0.0.1', port: portA, socket: { data() {} } })
    rebound.stop(true)
  })

  test('createStandaloneClusterPort 连接运行中 Engine 时不启动任何执行者，且离线不启动 Engine', async () => {
    const magic = makeTempMagic('standalone')
    const offlinePort = await createStandaloneClusterPort(magic, { timeoutMs: 200 })
    expect(offlinePort.running()).toBe(false)
    const exp = await offlinePort.applyAction({ type: 'invite.export' })
    expect(exp.ok).toBe(true)
    expect(exp.encodedInvite).toBeDefined()
    offlinePort.close()

    let spawns = 0
    const manager = await startIsolatedManager(magic, () => {
      spawns += 1
    })
    const onlinePort = await createStandaloneClusterPort(magic, { timeoutMs: 1_500 })
    cleanups.push(() => onlinePort.close())
    expect(onlinePort.running()).toBe(true)
    const refreshed = await onlinePort.refresh()
    expect(refreshed.nodeId).toBeDefined()
    expect(spawns).toBe(0)
    expect(manager.executors()).toHaveLength(0)
  })

  test('readOfflineClusterProjection 在 network.json 损坏时于 projection.listenError 暴露错误原因', () => {
    const magic = makeTempMagic('corrupt-offline')
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(join(magic.base, 'network.json'), '{not-valid-json')
    const res = readOfflineClusterProjection(magic)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.projection.listenError).toBe(res.error)
      expect(res.error).toContain('JSON')
    }
  })
})
