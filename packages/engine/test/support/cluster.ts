import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClientToManager,
  type ClusterProjection,
  type ExecutorToManager,
  type MagicHome,
  type ManagerToClient,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
} from '@magic/protocol'
import {
  connectClusterObserver,
  createClusterService,
  linkOf,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  type ClusterService,
  type ClusterServiceTimings,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Link,
  type Manager,
} from '../../src/index.ts'
import { ensureClusterIdentity, setClusterListen } from '../../src/state/index.ts'
import { localLinks, reservePort, waitUntil } from './runtime.ts'

export const FAST_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 30_000,
  pongTimeoutMs: 10_000,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

export const FAST_PING_TIMINGS: ClusterServiceTimings = {
  handshakeTimeoutMs: 2_000,
  pingIntervalMs: 120,
  pongTimeoutMs: 300,
  backoffMs: [40, 80, 120],
  jitterRatio: 0.1,
}

export type CleanupStack = Array<() => Promise<void> | void>

export function createTempMagic(cleanups: CleanupStack, prefix: string, label: string): MagicHome {
  const root = mkdtempSync(join('/tmp', `${prefix}-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

export async function runCleanups(cleanups: CleanupStack): Promise<void> {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // 清理阶段忽略对端已提前断开导致的尾部异常
    }
  }
}

export function startManagedService(
  cleanups: CleanupStack,
  magic: MagicHome,
  name: string,
  options: {
    readonly logs?: Array<{ level: string; event: string; fields?: Record<string, unknown> }>
    readonly timings?: ClusterServiceTimings
  } = {},
): ClusterService {
  const svc = createClusterService({
    magic,
    name,
    softwareVersion: SOFTWARE_VERSION,
    dataLocation: magic.base,
    timings: options.timings ?? FAST_PING_TIMINGS,
    ...(options.logs === undefined
      ? {}
      : {
          log(level, event, fields) {
            options.logs!.push({ level, event, ...(fields === undefined ? {} : { fields }) })
          },
        }),
  })
  cleanups.push(() => svc.close())
  return svc
}

export function waitForProjection(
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
      reject(new Error(`等待投影超时（${description}），最后状态：${JSON.stringify(service.getProjection())}`))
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

export async function createOnlineClusterPair(
  cleanups: CleanupStack,
  label: string,
  timings: ClusterServiceTimings = FAST_TIMINGS,
) {
  const portA = reservePort()
  const portB = reservePort()
  const magicA = createTempMagic(cleanups, 'cl', `${label}-a`)
  const magicB = createTempMagic(cleanups, 'cl', `${label}-b`)
  const clusterA = startManagedService(cleanups, magicA, `${label}-a`, { timings })
  const clusterB = startManagedService(cleanups, magicB, `${label}-b`, { timings })
  await Promise.all([clusterA.start(), clusterB.start()])
  await clusterA.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portA })
  await clusterB.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port: portB })
  const exported = await clusterB.applyAction({ type: 'invite.export', suggestedEndpoint: `127.0.0.1:${portB}` })
  if (!exported.ok || !exported.encodedInvite || !exported.invite) {
    throw new Error(`invite.export failed: ${exported.ok ? 'missing fields' : exported.error}`)
  }
  const imported = await clusterA.applyAction({ type: 'invite.import', invite: exported.encodedInvite })
  if (!imported.ok || !imported.nodeId) {
    throw new Error(`invite.import failed: ${imported.ok ? 'missing nodeId' : imported.error}`)
  }
  const nodeAId = clusterA.getSelfNodeId()!
  const nodeBId = exported.invite.nodeId
  await waitUntil(
    () => clusterA.getPeer(nodeBId)?.state === 'online' && clusterB.getPeer(nodeAId)?.state === 'online',
    `cluster pair online (${label})`,
  )
  return { magicA, magicB, clusterA, clusterB, nodeAId, nodeBId, portA, portB }
}

export async function createOrderedIdentities(cleanups: CleanupStack, label: string) {
  const magic1 = createTempMagic(cleanups, 'cl-id', `${label}-1`)
  const magic2 = createTempMagic(cleanups, 'cl-id', `${label}-2`)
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

export type FakeExecutorHandle = {
  readonly request: ExecutorSpawn
  readonly executorLink: Link<ManagerToExecutor>
  readonly got: ManagerToExecutor[]
  readonly received: ManagerToExecutor[]
  session: string | null
  cancelled: boolean
  killed: boolean
  exited: boolean
  emit(msg: ExecutorToManager): void
  emitReady(): void
  emitBound(session: string): void
  emitExit(reason?: string): void
  exit(reason?: string): void
}

export function createControllableLauncher(opts?: {
  readonly consume?: (session: string, ref: string, text: string) => number
  readonly deferReady?: boolean
  readonly deferBound?: boolean
  readonly exitOnBye?: boolean
  readonly exitOnCancel?: boolean
  readonly autoRespondSnapshot?: boolean
}): {
  readonly launcher: ExecutorLauncher
  readonly spawns: FakeExecutorHandle[]
} {
  const spawns: FakeExecutorHandle[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: ((reason: string) => void)[] = []
      const received: ManagerToExecutor[] = []
      const handle: FakeExecutorHandle = {
        request,
        executorLink,
        got: received,
        received,
        session: request.session,
        cancelled: false,
        killed: false,
        exited: false,
        emit(msg) {
          executorLink.send(msg)
        },
        emitReady() {
          executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
          executorLink.send({ t: 'ready' })
        },
        emitBound(session) {
          handle.session = session
          executorLink.send({ t: 'bound', session })
        },
        emitExit(reason = 'stopped') {
          if (handle.exited) return
          handle.exited = true
          managerLink.close()
          for (const listener of [...exitListeners]) listener(reason)
        },
        exit(reason = 'exit') {
          handle.emitExit(reason)
        },
      }
      spawns.push(handle)

      executorLink.onMessage((msg) => {
        received.push(msg)
        if (msg.t === 'snapshot' && opts?.autoRespondSnapshot !== false) {
          executorLink.send({
            t: 'snapshot',
            seq: msg.seq,
            snapshot: { watermark: 0, turnOpen: false, tools: [] },
          })
          return
        }
        if (msg.t === 'diagnostics.sync' || msg.t === 'settings.sync') {
          executorLink.send({ t: 'settings.synced', request: msg.request, mcp: [] })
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
            const { ref, text } = msg.cmd
            if (opts?.consume && ref) {
              const entry = opts.consume(sid, ref, text)
              executorLink.send({ t: 'ev', event: { id: entry, session: sid, turn: null, at: Date.now(),
                kind: 'message.user', data: { entry, refs: [ref] } } })
              return
            }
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
          executorLink.send({ t: 'stopping', why: msg.why })
          queueMicrotask(() => handle.emitExit(msg.why))
        }
      })

      if (opts?.deferReady !== true) {
        queueMicrotask(() => {
          if (!handle.exited) handle.emitReady()
        })
      }

      return {
        link: managerLink,
        onExit(listener) {
          exitListeners.push(listener)
        },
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

export type ManagedNode = {
  readonly magic: MagicHome
  readonly manager: Manager
  readonly spawns: FakeExecutorHandle[]
  stop(): Promise<void>
}

export async function startNode(
  cleanups: CleanupStack,
  magic: MagicHome,
  opts: {
    readonly nodeName: string
    readonly listenPort?: number
    readonly autoRespondSnapshot?: boolean
    readonly timings?: ClusterServiceTimings
  },
): Promise<ManagedNode> {
  if (opts.listenPort !== undefined) {
    await setClusterListen(magic, { enabled: true, host: '127.0.0.1', port: opts.listenPort })
  }
  const controlled = createControllableLauncher({ autoRespondSnapshot: opts.autoRespondSnapshot })
  const paths = runPathsOf(magic, tmpdir())
  cleanups.push(() => rmSync(paths.dir, { recursive: true, force: true }))
  const started = await startManager({
    paths,
    magic,
    nodeName: opts.nodeName,
    clusterTimings: opts.timings ?? FAST_TIMINGS,
    stopGraceMs: 250,
    stopKillMs: 200,
    probeIntervalMs: 60,
    launch: controlled.launcher,
  })
  if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
  let exited = false
  const stop = async () => {
    if (exited) return
    exited = true
    started.manager.stop('test-cleanup')
    await started.manager.waitUntilExit()
  }
  cleanups.push(stop)
  return { magic, manager: started.manager, spawns: controlled.spawns, stop }
}

export async function pairTwoNodes(
  cleanups: CleanupStack,
  entry: { readonly magic: MagicHome },
  worker: { readonly magic: MagicHome },
  connectEndpoint: string,
  label?: string,
): Promise<{ readonly nodeA: string; readonly nodeB: string }> {
  const obsA = await connectClusterObserver(entry.magic)
  const obsB = await connectClusterObserver(worker.magic)
  if (!obsA || !obsB) throw new Error('cluster observer unavailable')
  cleanups.push(() => obsA.close(), () => obsB.close())

  const exported = await obsB.applyAction({ type: 'invite.export' })
  if (!exported.ok || !exported.encodedInvite) throw new Error('invite.export failed')
  const nodeB = obsB.current().nodeId ?? exported.nodeId!
  const imported = await obsA.applyAction({
    type: 'invite.import',
    invite: exported.encodedInvite,
    endpoint: connectEndpoint,
    ...(label === undefined ? {} : { label }),
  })
  if (!imported.ok) throw new Error(`invite.import failed: ${imported.error}`)

  await waitUntil(
    () => obsA.current().peers.find((p) => p.nodeId === nodeB)?.state === 'online'
      && obsB.current().peers.find((p) => p.state === 'online'),
    'pairTwoNodes online',
  )
  return { nodeA: obsA.current().nodeId!, nodeB }
}

export type ClientHarness = {
  readonly link: Link<ClientToManager>
  readonly received: ManagerToClient[]
  send(msg: ClientToManager): void
  close(): void
}

export async function connectRawClient(cleanups: CleanupStack, socketPath: string): Promise<ClientHarness> {
  const socket = await Bun.connect({ unix: socketPath, socket: socketHandlers() })
  const rawLink = linkOf<ManagerToClient>(socket)
  const link = rawLink as unknown as Link<ClientToManager>
  const received: ManagerToClient[] = []
  rawLink.onMessage((msg) => {
    received.push(msg)
  })
  cleanups.push(() => link.close())
  return {
    link,
    received,
    send: (msg) => {
      link.send(msg)
    },
    close: () => {
      link.close()
    },
  }
}

export type ObserverHarness = {
  readonly link: Link<NativeRequest>
  readonly received: NativeResponse[]
  readonly welcome: Extract<NativeResponse, { t: 'native.welcome' }>
  latestProjection(): Extract<NativeResponse, { t: 'native.welcome' }>['projection']
  send(msg: NativeRequest): void
  close(): void
}

export async function connectRawObserver(cleanups: CleanupStack, manager: Manager, base: string): Promise<ObserverHarness> {
  const socket = await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })
  const rawLink = linkOf<NativeResponse>(socket)
  const link = rawLink as unknown as Link<NativeRequest>
  const received: NativeResponse[] = []
  let welcome: Extract<NativeResponse, { t: 'native.welcome' }> | undefined
  let latest: Extract<NativeResponse, { t: 'native.welcome' }>['projection'] | undefined
  rawLink.onMessage((msg) => {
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
    send: (msg) => {
      link.send(msg)
    },
    close: () => {
      link.close()
    },
  }
}

/** 支持「只冻结旧连接不发 FIN」的代理：复现心跳窗内的半开同态连接替换。 */
export function startBlackholeProxy(listenPort: number, targetPort: number) {
  type SockData = {
    peer?: Socket<SockData>
    pending: Uint8Array[]
    closed: boolean
    gen: number
  }
  let connections = 0
  let freezeGen = 0
  const active = new Set<Socket<SockData>>()
  const listener: TCPSocketListener<SockData> = Bun.listen<SockData>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        connections += 1
        const gen = freezeGen
        const clientData: SockData = { pending: [], closed: false, gen }
        client.data = clientData
        active.add(client)
        void Bun.connect<SockData>({
          hostname: '127.0.0.1',
          port: targetPort,
          socket: {
            open(upstream) {
              const upData: SockData = { peer: client, pending: [], closed: false, gen }
              upstream.data = upData
              clientData.peer = upstream
              active.add(upstream)
              if (clientData.closed) {
                upstream.terminate()
                return
              }
              for (const chunk of clientData.pending) upstream.write(chunk)
              clientData.pending = []
            },
            data(upstream, data) {
              if (freezeGen > (upstream.data?.gen ?? 0)) return
              const peer = upstream.data?.peer
              if (peer !== undefined && !upstream.data!.closed) peer.write(new Uint8Array(data))
            },
            close(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              if (freezeGen === (upstream.data?.gen ?? 0) || !suppressClose) upstream.data?.peer?.terminate()
            },
            error(upstream) {
              if (upstream.data !== undefined) upstream.data.closed = true
              if (freezeGen === (upstream.data?.gen ?? 0) || !suppressClose) upstream.data?.peer?.terminate()
            },
          },
        }).catch(() => {
          clientData.closed = true
          client.terminate()
        })
      },
      data(client, data) {
        if (freezeGen > (client.data?.gen ?? 0)) return
        const copy = new Uint8Array(data)
        const state = client.data!
        if (state.peer !== undefined) state.peer.write(copy)
        else state.pending.push(copy)
      },
      close(client) {
        if (client.data !== undefined) client.data.closed = true
        if (freezeGen === (client.data?.gen ?? 0) || !suppressClose) client.data?.peer?.terminate()
      },
      error(client) {
        if (client.data !== undefined) client.data.closed = true
        if (freezeGen === (client.data?.gen ?? 0) || !suppressClose) client.data?.peer?.terminate()
      },
    },
  })

  let suppressClose = true
  return {
    connectionCount: () => connections,
    freezeCurrent(options?: { readonly suppressClose?: boolean }): void {
      suppressClose = options?.suppressClose ?? true
      freezeGen += 1
      active.clear()
    },
    stop(): void {
      listener.stop(true)
      for (const s of active) {
        try {
          s.terminate()
        } catch {}
      }
      active.clear()
    },
  }
}

export function mkWorkspaceDir(root: string, name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
