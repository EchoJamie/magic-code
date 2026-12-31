import { tmpdir, homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  NATIVE_PROTOCOL,
  SOFTWARE_FULL_VERSION,
  assertHostIdentity,
  resolveMagicHome,
  type ClusterAction,
  type ClusterProjection,
  type MagicHome,
  type NativeResponse,
  type ServiceIdentity,
} from '@magic/protocol'
import {
  buildOfflineClusterProjection,
  exportClusterInvite,
  importClusterInvite,
  loadNetworkFile,
  removeClusterPeer,
  resetClusterPairing,
  setClusterListen,
  setClusterPeerEnabled,
  updateClusterPeerEndpoint,
  updateCompanionPairing,
} from '../state/index.ts'
import { readEngineState } from './engine-state.ts'
import { componentDirectory, componentSource, readComponents, selectedParent } from './components.ts'
import { normalizeDataDir, runPathsOf } from '../state/paths.ts'
import { softwareSource } from './runtime-launch.ts'
import { linkOf, socketHandlers, type Link } from './wire.ts'

export type ClusterActionOutcomeView = {
  readonly ok: boolean
  readonly projection: ClusterProjection
  readonly encodedInvite?: string
  readonly nodeId?: string
  readonly error?: string
}

export type ClusterObserverHandle = {
  readonly identity: ServiceIdentity
  current(): ClusterProjection
  refresh(): Promise<ClusterProjection>
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  applyAction(action: ClusterAction): Promise<ClusterActionOutcomeView>
  onClose(listener: () => void): () => void
  close(): void
}

export type ClusterClientPort = {
  current(): ClusterProjection | undefined
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  refresh(): Promise<ClusterProjection>
  applyAction(action: ClusterAction): Promise<ClusterActionOutcomeView>
  running(): boolean
  close(): void
}

const DEFAULT_CLUSTER_PROJECTION: ClusterProjection = {
  listen: {
    enabled: false,
    host: CLUSTER_DEFAULT_HOST,
    port: CLUSTER_DEFAULT_PORT,
  },
  listening: false,
  peers: [],
}

/** 按与 `service` 相同的规则解析集群操作的目标 `MagicHome`。 */
export function resolveClusterMagicHome(options: {
  readonly home?: string
  readonly parent?: string
  readonly env?: Readonly<Record<string, string | undefined>>
} = {}): MagicHome {
  const rawHome = options.home ?? homedir()
  if (!isAbsolute(rawHome)) throw new Error('Engine --home 必须是绝对路径')
  const home = normalizeDataDir(rawHome)
  let parent: string
  if (options.parent !== undefined) {
    if (!isAbsolute(options.parent)) throw new Error('Engine --parent 必须是绝对路径')
    parent = normalizeDataDir(options.parent)
  } else {
    const envParent = options.env?.MAGIC_HOME?.trim()
    parent = envParent ? normalizeDataDir(envParent) : selectedParent(home)
  }
  const resolved = resolveMagicHome({ MAGIC_HOME: parent }, home)
  return { home: resolved.home, base: normalizeDataDir(resolved.base) }
}

function observerTargetOf(magic: MagicHome): { readonly socket: string; readonly source: string } {
  const discovery = join(componentDirectory(magic.home), 'runtime', 'host.json')
  try {
    const found = readEngineState(discovery)
    if (found && normalizeDataDir(found.base) === normalizeDataDir(magic.base)) {
      return { socket: found.socket, source: found.source }
    }
  } catch {
    // host.json 不可读时退回引擎定位或默认运行路径探测
  }
  let source: string
  try {
    const installed = readComponents(magic.home)?.engine
    source = installed !== undefined ? componentSource(installed) : softwareSource()
  } catch {
    source = softwareSource()
  }
  return {
    socket: runPathsOf(magic, tmpdir()).socket,
    source,
  }
}

/** 仅连接到已运行的本地 Engine 观察通道；不启动已停止的 Engine，也不创建会话或执行者。 */
export async function connectClusterObserver(
  magic: MagicHome,
  options: { readonly timeoutMs?: number } = {},
): Promise<ClusterObserverHandle | undefined> {
  const timeoutMs = options.timeoutMs ?? 1500
  const target = observerTargetOf(magic)
  let socket: Awaited<ReturnType<typeof Bun.connect>>
  try {
    socket = await Bun.connect({ unix: target.socket, socket: socketHandlers() })
  } catch {
    return undefined
  }
  const link: Link = linkOf(socket)
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  const closeListeners = new Set<() => void>()
  const pendingActions = new Map<
    string,
    {
      readonly resolve: (value: ClusterActionOutcomeView) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  const pendingRefreshes = new Set<(projection: ClusterProjection) => void>()

  let latestProjection: ClusterProjection = DEFAULT_CLUSTER_PROJECTION
  let welcomeTimer: ReturnType<typeof setTimeout> | undefined

  const welcomed = await new Promise<{ readonly identity: ServiceIdentity } | undefined>((resolve) => {
    let settled = false
    const finish = (value: { readonly identity: ServiceIdentity } | undefined) => {
      if (settled) return
      settled = true
      if (welcomeTimer !== undefined) {
        clearTimeout(welcomeTimer)
        welcomeTimer = undefined
      }
      resolve(value)
    }

    welcomeTimer = setTimeout(() => {
      link.close()
      finish(undefined)
    }, timeoutMs)

    link.onClose(() => {
      finish(undefined)
      for (const [reqId, pending] of pendingActions) {
        clearTimeout(pending.timer)
        pendingActions.delete(reqId)
        pending.resolve({
          ok: false,
          projection: latestProjection,
          error: 'Magic Engine 连接已断开',
        })
      }
      for (const resolveRefresh of pendingRefreshes) {
        resolveRefresh(latestProjection)
      }
      pendingRefreshes.clear()
      for (const listener of [...closeListeners]) listener()
    })

    link.onMessage((raw) => {
      const msg = raw as NativeResponse
      if (msg.t === 'native.welcome') {
        try {
          assertHostIdentity(msg.identity, { source: target.source, base: magic.base }, normalizeDataDir)
        } catch {
          link.close()
          finish(undefined)
          return
        }
        latestProjection = msg.projection.cluster ?? DEFAULT_CLUSTER_PROJECTION
        finish({ identity: msg.identity })
        return
      }
      if (msg.t === 'native.error') {
        if (!settled) {
          link.close()
          finish(undefined)
        }
        return
      }
      if (msg.t === 'native.projection') {
        if (msg.projection.cluster !== undefined) {
          latestProjection = msg.projection.cluster
          for (const listener of [...subscribers]) listener(latestProjection)
          for (const resolveRefresh of [...pendingRefreshes]) {
            pendingRefreshes.delete(resolveRefresh)
            resolveRefresh(latestProjection)
          }
        }
        return
      }
      if (msg.t === 'native.cluster.result') {
        latestProjection = msg.projection
        const pending = pendingActions.get(msg.request)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingActions.delete(msg.request)
          pending.resolve({
            ok: msg.ok,
            projection: msg.projection,
            ...(msg.encodedInvite === undefined ? {} : { encodedInvite: msg.encodedInvite }),
            ...(msg.nodeId === undefined ? {} : { nodeId: msg.nodeId }),
            ...(msg.error === undefined ? {} : { error: msg.error }),
          })
        }
        for (const listener of [...subscribers]) listener(latestProjection)
      }
    })

    link.send({
      t: 'hello',
      role: 'observer',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: target.source,
      base: magic.base,
    })
  })

  if (welcomed === undefined) {
    return undefined
  }

  return {
    identity: welcomed.identity,
    current: () => latestProjection,
    refresh: () => {
      if (link.closed) return Promise.resolve(latestProjection)
      return new Promise<ClusterProjection>((resolve) => {
        const timer = setTimeout(() => {
          pendingRefreshes.delete(onResolve)
          resolve(latestProjection)
        }, 1500)
        const onResolve = (projection: ClusterProjection) => {
          clearTimeout(timer)
          resolve(projection)
        }
        pendingRefreshes.add(onResolve)
        link.send({ t: 'native.refresh' })
      })
    },
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    applyAction(action) {
      if (link.closed) {
        return Promise.resolve({
          ok: false,
          projection: latestProjection,
          error: 'Magic Engine 连接已断开',
        })
      }
      const request = crypto.randomUUID()
      return new Promise<ClusterActionOutcomeView>((resolve) => {
        const timer = setTimeout(() => {
          pendingActions.delete(request)
          resolve({
            ok: false,
            projection: latestProjection,
            error: '集群操作超时',
          })
        }, 15_000)
        pendingActions.set(request, { resolve, timer })
        link.send({
          t: 'native.cluster.action',
          request,
          serviceInstance: welcomed.identity.serviceInstance,
          action,
        })
      })
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      link.close()
    },
  }
}

export function readOfflineClusterProjection(magic: MagicHome): {
  readonly ok: true
  readonly projection: ClusterProjection
} | {
  readonly ok: false
  readonly error: string
  readonly projection: ClusterProjection
} {
  const loaded = loadNetworkFile(magic)
  if (!loaded.ok) {
    return {
      ok: false,
      error: loaded.error,
      projection: { ...DEFAULT_CLUSTER_PROJECTION, listenError: loaded.error },
    }
  }
  return {
    ok: true,
    projection: buildOfflineClusterProjection(loaded),
  }
}

/** 离线状态下直接读写 `<magic.base>/network.json`，不启动 Engine。 */
export async function applyOfflineClusterAction(
  magic: MagicHome,
  action: ClusterAction,
): Promise<ClusterActionOutcomeView> {
  const current = () => readOfflineClusterProjection(magic).projection

  switch (action.type) {
    case 'companion.issue':
    case 'companion.revoke':
      return { ...await updateCompanionPairing(magic, action), projection: current() }
    case 'nearby.configure':
    case 'nearby.approve':
    case 'nearby.reject':
      return {
        ok: false,
        error: 'Magic Engine 未运行，无法管理近场配对',
        projection: current(),
      }
    case 'listen.set': {
      const res = await setClusterListen(magic, {
        enabled: action.enabled,
        ...(action.host === undefined ? {} : { host: action.host }),
        ...(action.port === undefined ? {} : { port: action.port }),
      })
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'invite.export': {
      const res = await exportClusterInvite(magic, action.suggestedEndpoint)
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? {
            ok: true,
            projection: proj.projection,
            encodedInvite: res.encoded,
            nodeId: res.invite.nodeId,
          }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'invite.import': {
      const res = await importClusterInvite(magic, {
        invite: action.invite,
        ...(action.endpoint === undefined ? {} : { endpoint: action.endpoint }),
        ...(action.label === undefined ? {} : { label: action.label }),
      })
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection, nodeId: res.nodeId }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'peer.endpoint': {
      const res = await updateClusterPeerEndpoint(magic, {
        nodeId: action.nodeId,
        endpoint: action.endpoint,
        ...(action.label === undefined ? {} : { label: action.label }),
      })
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'peer.enabled': {
      const res = await setClusterPeerEnabled(magic, {
        nodeId: action.nodeId,
        enabled: action.enabled,
      })
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'peer.remove': {
      const res = await removeClusterPeer(magic, action.nodeId)
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'pairing.reset': {
      const res = await resetClusterPairing(magic)
      const proj = readOfflineClusterProjection(magic)
      return res.ok
        ? { ok: true, projection: proj.projection }
        : { ok: false, error: res.error, projection: proj.projection }
    }
    case 'reconnect': {
      return {
        ok: false,
        error: 'Magic Engine 未运行，无法立即重连；启动后将自动连接已启用节点',
        projection: current(),
      }
    }
  }
}

/** 构造独立集群端口（`magic cluster`）：优先连接已在运行的 Engine 观察者，否则退回离线 `network.json`。 */
export async function createStandaloneClusterPort(
  magic: MagicHome,
  options: { readonly timeoutMs?: number } = {},
): Promise<ClusterClientPort> {
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  let observer = await connectClusterObserver(magic, options)
  let latest: ClusterProjection | undefined =
    observer !== undefined ? observer.current() : readOfflineClusterProjection(magic).projection

  const emit = (projection: ClusterProjection) => {
    latest = projection
    for (const listener of [...subscribers]) listener(projection)
  }

  let unsubscribeObserver: (() => void) | undefined
  let unsubscribeClose: (() => void) | undefined

  if (observer !== undefined) {
    unsubscribeObserver = observer.subscribe(emit)
    unsubscribeClose = observer.onClose(() => {
      observer = undefined
      unsubscribeObserver?.()
      unsubscribeClose?.()
      emit(readOfflineClusterProjection(magic).projection)
    })
  }

  return {
    current: () => latest,
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    async refresh() {
      if (observer !== undefined) {
        const next = await observer.refresh()
        emit(next)
        return next
      }
      const next = readOfflineClusterProjection(magic).projection
      emit(next)
      return next
    },
    async applyAction(action) {
      if (observer !== undefined) {
        const res = await observer.applyAction(action)
        emit(res.projection)
        return res
      }
      const res = await applyOfflineClusterAction(magic, action)
      emit(res.projection)
      return res
    },
    running: () => observer !== undefined,
    close() {
      unsubscribeObserver?.()
      unsubscribeClose?.()
      observer?.close()
      observer = undefined
      subscribers.clear()
    },
  }
}
