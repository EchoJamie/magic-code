/**
 * 引擎集群互联与热插拔运行时服务。
 *
 * - 单固定端口 `Bun.serve` WSS 监听器（路径 `/magic/cluster`，子协议 `magic-cluster.v1`），
 *   监听失败不回退到随机端口，记录 `listenError` 且保持出站连接可用；
 * - 出站 `new WebSocket` 强制 TLS 证书钉扎（`ca` + `serverName` + `rejectUnauthorized: true`），
 *   证书不匹配在 TLS 握手阶段即拒绝，绝不外泄 `hello` 或 `accessKey`；
 * - 双向质询签名握手 + 幂等配对 + 五态热插拔状态机 + 同对端双拨确定性去重。
 */

import { randomBytes, randomUUID } from 'node:crypto'
import type { Server, ServerWebSocket } from 'bun'
import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_MAX_SEND_BACKLOG_BYTES,
  CLUSTER_MAX_UNAUTH_INBOUND,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  CLUSTER_SLOW_CONSUMER_GRACE_MS,
  COMPANION_PATH,
  decodeClusterWireMessage,
  decodeNativeMessage,
  parseClusterEndpoint,
  type ClusterAction,
  type ClusterErrorCode,
  type ClusterInvite,
  type ClusterListenConfig,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterNodeSummary,
  type ClusterPeerConnectionState,
  type ClusterPeerRecord,
  type ClusterPeerStatus,
  type ClusterProjection,
  type ClusterWireMessage,
  type MagicHome,
  type Wire,
} from '@magic/protocol'
import type { Link } from './wire.ts'
import {
  certificatePemOf,
  clusterDnsNameOf,
  clusterNodeIdOfPublicKeyB64u,
  commitInboundPairing,
  commitOutboundPairing,
  companionDeviceId,
  defaultClusterNetworkFile,
  ensureClusterIdentity,
  exportClusterInvite,
  importClusterInvite,
  loadNetworkFile,
  privateKeyPemOf,
  registerPushToken,
  removeClusterPeer,
  resetClusterPairing,
  setClusterListen,
  setClusterPeerEnabled,
  signClusterHandshake,
  updateClusterPeerEndpoint,
  updateCompanionPairing,
  verifyClusterCertificate,
  verifyClusterHandshake,
} from '../state/index.ts'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_PING_INTERVAL_MS = 30_000
const DEFAULT_PONG_TIMEOUT_MS = 10_000
const DEFAULT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
const DEFAULT_JITTER_RATIO = 0.2
const DEFAULT_WAKE_WATCH_INTERVAL_MS = 2_000
const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 10_000
const MAX_PENDING_POST_WELCOME_FRAMES = 64

export type ClusterSendPriority = 'high' | 'normal'

export type ClusterServiceTimings = {
  readonly handshakeTimeoutMs?: number
  readonly pingIntervalMs?: number
  readonly pongTimeoutMs?: number
  readonly backoffMs?: readonly number[]
  readonly jitterRatio?: number
  readonly wakeWatchIntervalMs?: number
  readonly wakeJumpThresholdMs?: number
  readonly slowConsumerGraceMs?: number
  readonly now?: () => number
}

export type ClusterServiceOptions = {
  readonly magic: MagicHome
  readonly acceptCompanion?: (link: Link) => void
  readonly name: string
  readonly softwareVersion: string
  readonly dataLocation?: string
  readonly log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields?: Record<string, unknown>,
  ) => void
  readonly timings?: ClusterServiceTimings
}

export type ClusterActionOutcome =
  | {
      readonly ok: true
      readonly projection: ClusterProjection
      readonly invite?: ClusterInvite
      readonly encodedInvite?: string
      readonly nodeId?: ClusterNodeId
    }
  | {
      readonly ok: false
      readonly error: string
      readonly projection: ClusterProjection
    }

export type ClusterService = {
  start(): Promise<void>
  reload(): Promise<void>
  getProjection(): ClusterProjection
  getSelfNodeId(): ClusterNodeId | undefined
  getPeer(nodeId: ClusterNodeId): ClusterPeerStatus | undefined
  getPeerConnEpoch(nodeId: ClusterNodeId): number
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  sendToPeer(nodeId: ClusterNodeId, msg: ClusterWireMessage, priority?: ClusterSendPriority): boolean
  waitForPeerCapacity(
    nodeId: ClusterNodeId,
    neededBytes: number,
    priority?: ClusterSendPriority,
    timeoutMs?: number,
  ): Promise<boolean>
  onPeerMessage(listener: (nodeId: ClusterNodeId, msg: ClusterWireMessage) => void): () => void
  onPeerState(
    listener: (nodeId: ClusterNodeId, state: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void,
  ): () => void
  onPeerConnectionReplaced(
    listener: (nodeId: ClusterNodeId, peer: ClusterPeerStatus, epoch: number) => void,
  ): () => void
  applyAction(action: ClusterAction): Promise<ClusterActionOutcome>
  reconnectNow(nodeId?: ClusterNodeId): Promise<void>
  close(): Promise<void>
}

type InboundSocketData = {
  readonly connId: number
  readonly deviceId?: string
}

/** 伴侣仅接入原生控制面，不加入节点路由，也不接收本机管理权限。 */
function companionSocket(magic: MagicHome, ws: ServerWebSocket<InboundSocketData>) {
  const receivers: Array<(message: Wire) => void> = []
  const onClose: Array<() => void> = []
  const link: Link = {
    get closed() { return ws.readyState !== WebSocket.OPEN },
    close() { ws.close() },
    send(message) { return !link.closed && ws.send(JSON.stringify(message)) !== 0 },
    onMessage(listener) { receivers.push(listener) },
    onClose(listener) { onClose.push(listener) },
  }
  return {
    link,
    disconnected() { for (const listener of onClose) listener() },
    receive(text: string) {
      let value: unknown
      try { value = JSON.parse(text) } catch { ws.close(1007, 'invalid-json'); return }
      const message = decodeNativeMessage(value)
      if (!message || message.t === 'hello' || message.t === 'native.cluster.action' || message.t === 'native.engine.stop') {
        ws.close(1008, 'companion-only')
        return
      }
      if (message.t === 'companion.push.register') {
        void registerPushToken(magic, ws.data.deviceId!, message.token).then(result => {
          link.send({ t: 'companion.result', request: message.request, error: result.ok ? undefined : result.error })
        })
        return
      }
      if (message.t === 'native.question.answer' && message.answer.kind === 'secret-auth') {
        link.send({ t: 'native.action.result', request: message.request, serviceInstance: message.serviceInstance, ok: false, error: '请在引擎所在的 Mac 上完成认证' })
        return
      }
      for (const listener of receivers) listener(message)
    },
  }
}

type ActiveConnection = {
  readonly connId: string
  readonly direction: 'outbound' | 'inbound'
  readonly initiatorNodeId: ClusterNodeId
  send(msg: ClusterWireMessage, priority?: ClusterSendPriority): boolean
  waitCapacity(neededBytes: number, priority?: ClusterSendPriority, timeoutMs?: number): Promise<boolean>
  drain(): void
  clear(): void
  close(code?: number, reason?: string): void
  closed: boolean
  superseded: boolean
  pingTimer?: ReturnType<typeof setInterval>
  pongTimer?: ReturnType<typeof setTimeout>
  pendingPingId?: string
}

type OutboundAttempt = {
  readonly connId: string
  readonly ws: WebSocket
  readonly endpoint: string
  readonly expectedAccessKey: string | null
  readonly startedAt: number
  nonce?: string
  challengeReceived: boolean
  authenticated: boolean
  authenticating: boolean
  aborted: boolean
  superseded: boolean
  transientClose?: boolean
  handshakeTimer?: ReturnType<typeof setTimeout>
  readonly pendingPostWelcome: string[]
}

type InboundConnection = {
  readonly connId: number
  readonly ws: ServerWebSocket<InboundSocketData>
  readonly nonce: string
  nonceUsed: boolean
  authenticated: boolean
  authenticating: boolean
  closed: boolean
  peerNodeId?: ClusterNodeId
  handshakeTimer?: ReturnType<typeof setTimeout>
}

type PeerRuntime = {
  readonly nodeId: ClusterNodeId
  record: ClusterPeerRecord
  state: ClusterPeerConnectionState
  direction?: 'outbound' | 'inbound'
  summary?: ClusterNodeSummary
  lastError?: string
  activeConn?: ActiveConnection
  outboundAttempt?: OutboundAttempt
  reconnectTimer?: ReturnType<typeof setTimeout>
  backoffIndex: number
  connEpoch: number
}

const FATAL_CLUSTER_ERRORS: ReadonlySet<ClusterErrorCode> = new Set([
  'AUTH_FAILED',
  'IDENTITY_MISMATCH',
  'SELF_CONNECTION',
  'PROTOCOL_ERROR',
])

const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function isTlsFailure(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false
  const record = event as { message?: unknown; error?: { code?: unknown; message?: unknown } }
  const code = typeof record.error?.code === 'string' ? record.error.code : undefined
  if (code !== undefined && (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_TLS_'))) {
    return true
  }
  const message =
    (typeof record.message === 'string' ? record.message : '') +
    ' ' +
    (typeof record.error?.message === 'string' ? record.error.message : '')
  return message.includes('TLS handshake failed') || message.includes('certificate')
}

function formatListenError(err: unknown, listen: ClusterListenConfig): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : ''
  if (code === 'EADDRINUSE') {
    return `监听端口 ${listen.host}:${listen.port} 已被占用（EADDRINUSE）`
  }
  if (code === 'EACCES') {
    return `无权限监听端口 ${listen.host}:${listen.port}（EACCES）`
  }
  const msg = err instanceof Error ? err.message : String(err)
  return `监听 ${listen.host}:${listen.port} 失败：${msg}`
}

function rawByteLength(raw: string | ArrayBuffer | ArrayBufferView): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8')
  return raw.byteLength
}

function rawToText(raw: string | ArrayBuffer | ArrayBufferView): string | undefined {
  if (typeof raw === 'string') return raw
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  }
  return undefined
}

export function createClusterService(options: ClusterServiceOptions): ClusterService {
  const handshakeTimeoutMs = options.timings?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const pingIntervalMs = options.timings?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
  const pongTimeoutMs = options.timings?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS
  const backoffMs = options.timings?.backoffMs ?? DEFAULT_BACKOFF_MS
  const jitterRatio = Math.min(0.2, Math.max(0, options.timings?.jitterRatio ?? DEFAULT_JITTER_RATIO))
  const wakeWatchIntervalMs = options.timings?.wakeWatchIntervalMs ?? DEFAULT_WAKE_WATCH_INTERVAL_MS
  const wakeJumpThresholdMs = options.timings?.wakeJumpThresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS
  const slowConsumerGraceMs = options.timings?.slowConsumerGraceMs ?? CLUSTER_SLOW_CONSUMER_GRACE_MS
  const now = options.timings?.now ?? Date.now
  const dataLocation = options.dataLocation ?? options.magic.base

  let network: ClusterNetworkFile = defaultClusterNetworkFile()
  let selfNodeId: ClusterNodeId | undefined
  let lastReconciledStamp: string | null | undefined
  let server: Server<InboundSocketData> | undefined
  let advertisement: Bun.Subprocess | undefined
  let activeListenSignature: string | undefined
  let listening = false
  let listenError: string | undefined
  let started = false
  let closed = false
  let nextInboundConnId = 1
  let mutationEpoch = 0
  let pairingResetEpoch = 0
  const removedPeerEpochs = new Map<ClusterNodeId, number>()
  let opQueue: Promise<void> = Promise.resolve()
  let wakeWatchTimer: ReturnType<typeof setInterval> | undefined
  let lastWakeTickAt = now()

  const peers = new Map<ClusterNodeId, PeerRuntime>()
  const inboundConns = new Map<number, InboundConnection>()
  const companions = new Map<ServerWebSocket<InboundSocketData>, ReturnType<typeof companionSocket>>()
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  const peerMessageListeners = new Set<(nodeId: ClusterNodeId, msg: ClusterWireMessage) => void>()
  const peerStateListeners = new Set<
    (nodeId: ClusterNodeId, state: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void
  >()
  const peerConnectionReplacedListeners = new Set<
    (nodeId: ClusterNodeId, peer: ClusterPeerStatus, epoch: number) => void
  >()
  const lastEmittedPeers = new Map<ClusterNodeId, ClusterPeerStatus>()
  const lastEmittedEpochs = new Map<ClusterNodeId, number>()

  const safeLog = (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields?: Record<string, unknown>,
  ): void => {
    options.log?.(level, event, fields)
  }

  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opQueue.then(fn)
    opQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const buildSelfSummary = (): ClusterNodeSummary => {
    if (selfNodeId === undefined) {
      throw new Error('本机节点身份尚未初始化')
    }
    return {
      nodeId: selfNodeId,
      name: options.name,
      dataLocation,
      softwareVersion: options.softwareVersion,
      clusterProtocol: CLUSTER_PROTOCOL,
    }
  }

  const buildProjection = (): ClusterProjection => {
    const peerList: ClusterPeerStatus[] = Array.from(peers.values())
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map((peer) => ({
        nodeId: peer.nodeId,
        name: peer.record.name,
        paired: peer.record.paired,
        state: peer.state,
        ...(peer.record.target?.endpoint === undefined
          ? {}
          : { endpoint: peer.record.target.endpoint }),
        enabled: peer.record.target?.enabled ?? false,
        ...(peer.record.target?.label === undefined ? {} : { label: peer.record.target.label }),
        ...(peer.direction === undefined ? {} : { direction: peer.direction }),
        ...(peer.summary === undefined ? {} : { summary: peer.summary }),
        ...(peer.lastError === undefined ? {} : { lastError: peer.lastError }),
      }))

    return {
      ...(selfNodeId === undefined ? {} : { nodeId: selfNodeId }),
      listen: network.listen,
      listening,
      ...(listenError === undefined ? {} : { listenError }),
      peers: peerList,
      companions: network.companions?.map(({ id, name }) => ({ id, name })),
    }
  }

  const dispatchPeerMessage = (nodeId: ClusterNodeId, msg: ClusterWireMessage): void => {
    for (const listener of [...peerMessageListeners]) {
      try {
        listener(nodeId, msg)
      } catch {
        // 业务订阅异常不破坏集群传输连接
      }
    }
  }

  let lastProjectionJson = ''
  const emitProjection = (): void => {
    if (closed) return
    const projection = buildProjection()
    const currentById = new Map(projection.peers.map((p) => [p.nodeId, p]))
    const changedPeers: { nodeId: ClusterNodeId; state: ClusterPeerConnectionState; peer: ClusterPeerStatus }[] = []
    const replacedPeers: { nodeId: ClusterNodeId; peer: ClusterPeerStatus; epoch: number }[] = []

    for (const [prevId, prevStatus] of lastEmittedPeers) {
      if (!currentById.has(prevId)) {
        lastEmittedPeers.delete(prevId)
        lastEmittedEpochs.delete(prevId)
        if (prevStatus.state !== 'offline') {
          changedPeers.push({ nodeId: prevId, state: 'offline', peer: { ...prevStatus, state: 'offline' } })
        }
      }
    }
    for (const status of projection.peers) {
      const prev = lastEmittedPeers.get(status.nodeId)
      const prevEpoch = lastEmittedEpochs.get(status.nodeId) ?? 0
      const currentEpoch = peers.get(status.nodeId)?.connEpoch ?? 0
      if (prev?.state !== status.state) {
        lastEmittedPeers.set(status.nodeId, status)
        lastEmittedEpochs.set(status.nodeId, currentEpoch)
        changedPeers.push({ nodeId: status.nodeId, state: status.state, peer: status })
      } else if (status.state === 'online' && currentEpoch !== prevEpoch) {
        lastEmittedPeers.set(status.nodeId, status)
        lastEmittedEpochs.set(status.nodeId, currentEpoch)
        replacedPeers.push({ nodeId: status.nodeId, peer: status, epoch: currentEpoch })
      } else {
        lastEmittedPeers.set(status.nodeId, status)
      }
    }

    const serialized = JSON.stringify(projection)
    if (serialized !== lastProjectionJson) {
      lastProjectionJson = serialized
      for (const listener of subscribers) {
        try {
          listener(projection)
        } catch {
          // 订阅方异常不破坏服务状态机
        }
      }
    }

    for (const change of changedPeers) {
      for (const listener of [...peerStateListeners]) {
        try {
          listener(change.nodeId, change.state, change.peer)
        } catch {
          // 订阅方异常不破坏服务状态机
        }
      }
    }

    for (const replacement of replacedPeers) {
      for (const listener of [...peerConnectionReplacedListeners]) {
        try {
          listener(replacement.nodeId, replacement.peer, replacement.epoch)
        } catch {
          // 订阅方异常不破坏服务状态机
        }
      }
    }
  }

  const clearReconnectTimer = (peer: PeerRuntime): void => {
    if (peer.reconnectTimer !== undefined) {
      clearTimeout(peer.reconnectTimer)
      peer.reconnectTimer = undefined
    }
  }

  const stopHeartbeat = (conn: ActiveConnection): void => {
    if (conn.pingTimer !== undefined) {
      clearInterval(conn.pingTimer)
      conn.pingTimer = undefined
    }
    if (conn.pongTimer !== undefined) {
      clearTimeout(conn.pongTimer)
      conn.pongTimer = undefined
    }
    conn.pendingPingId = undefined
  }

  const isHighPriorityMessage = (wireMsg: ClusterWireMessage): boolean => {
    switch (wireMsg.t) {
      case 'ping':
      case 'pong':
      case 'error':
      case 'summary':
      case 'rpc.res':
      case 'stream.opened':
        return true
      case 'stream.frame': {
        const innerT = wireMsg.payload['t']
        return innerT === 'stop' || innerT === 'stop.confirm' || innerT === 'question.answer'
      }
      default:
        return false
    }
  }

  const createFrameSender = (params: {
    readonly direction: 'outbound' | 'inbound'
    readonly bufferedBytes: () => number
    readonly write: (payload: string) => boolean
    readonly close: (code: number, reason: string) => void
    readonly isClosed: () => boolean
    readonly schedulePoll?: boolean
  }) => {
    type QueuedFrame = { readonly payload: string; readonly bytes: number; readonly high: boolean }
    type DrainWaiter = {
      readonly neededBytes: number
      readonly high: boolean
      readonly resolve: (ok: boolean) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
    const highQueue: QueuedFrame[] = []
    const normalQueue: QueuedFrame[] = []
    const drainWaiters: DrainWaiter[] = []
    let queuedBytes = 0
    let inBacklog = false
    let backlogWarned = false
    let lastProgressAt = now()
    let lastBuffered = 0
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setTimeout> | undefined

    const limitFor = (high: boolean): number =>
      high ? CLUSTER_MAX_SEND_BACKLOG_BYTES + 262_144 : CLUSTER_MAX_SEND_BACKLOG_BYTES

    const clearTimers = (): void => {
      if (graceTimer !== undefined) { clearTimeout(graceTimer); graceTimer = undefined }
      if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined }
    }

    const clear = (): void => {
      highQueue.length = 0
      normalQueue.length = 0
      queuedBytes = 0
      inBacklog = false
      backlogWarned = false
      lastBuffered = 0
      clearTimers()
      for (const waiter of drainWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(false)
      }
    }

    const totalBacklog = (): number => queuedBytes + params.bufferedBytes()

    const notifyDrainWaiters = (): void => {
      if (drainWaiters.length === 0) return
      const current = totalBacklog()
      for (let i = drainWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = drainWaiters[i]!
        if (current + waiter.neededBytes <= limitFor(waiter.high)) {
          drainWaiters.splice(i, 1)
          clearTimeout(waiter.timer)
          waiter.resolve(true)
        }
      }
    }

    const armGrace = (): void => {
      if (params.isClosed()) {
        clear()
        return
      }
      if (totalBacklog() === 0) {
        if (graceTimer !== undefined) { clearTimeout(graceTimer); graceTimer = undefined }
        inBacklog = false
        backlogWarned = false
        lastBuffered = 0
        return
      }
      const buffered = params.bufferedBytes()
      if (buffered < lastBuffered) lastProgressAt = now()
      lastBuffered = buffered
      if (!inBacklog) {
        inBacklog = true
        lastProgressAt = now()
      }
      if (graceTimer !== undefined) return
      const checkMs = Math.max(20, Math.min(500, Math.floor(slowConsumerGraceMs / 4)))
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        if (params.isClosed()) {
          clear()
          return
        }
        pump()
        if (params.isClosed()) {
          clear()
          return
        }
        const currentBuffered = params.bufferedBytes()
        if (currentBuffered < lastBuffered) lastProgressAt = now()
        lastBuffered = currentBuffered
        if (totalBacklog() === 0) {
          inBacklog = false
          backlogWarned = false
          return
        }
        if (now() - lastProgressAt >= slowConsumerGraceMs) {
          safeLog('warn', `cluster.${params.direction}.slow_consumer`, {
            queuedBytes,
            buffered: currentBuffered,
            graceMs: slowConsumerGraceMs,
          })
          params.close(1001, 'slow-consumer')
          clear()
          return
        }
        armGrace()
      }, checkMs)
      graceTimer.unref?.()
    }

    const armPoll = (): void => {
      if (params.isClosed()) {
        clear()
        return
      }
      if (
        drainWaiters.length === 0 && (!params.schedulePoll || (highQueue.length === 0 && normalQueue.length === 0))
      ) {
        if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined }
        return
      }
      if (pollTimer !== undefined) return
      pollTimer = setTimeout(() => {
        pollTimer = undefined
        if (params.isClosed()) {
          clear()
          return
        }
        pump()
      }, 10)
      pollTimer.unref?.()
    }

    const pump = (): void => {
      if (params.isClosed()) {
        clear()
        return
      }
      while (!params.isClosed() && (highQueue.length > 0 || normalQueue.length > 0)) {
        const buffered = params.bufferedBytes()
        if (highQueue.length === 0 && buffered >= CLUSTER_MAX_SEND_BACKLOG_BYTES) break
        if (highQueue.length > 0 && buffered >= CLUSTER_MAX_SEND_BACKLOG_BYTES + 262_144) break
        const next = highQueue.length > 0 ? highQueue.shift()! : normalQueue.shift()!
        queuedBytes -= next.bytes
        if (!params.write(next.payload)) {
          if (params.isClosed()) {
            clear()
            return
          }
          // 还原未写出项（队列顺序保持）并在对端写失败时按断连处理
          if (next.high) highQueue.unshift(next)
          else normalQueue.unshift(next)
          queuedBytes += next.bytes
          break
        }
        lastProgressAt = now()
      }
      if (params.isClosed()) {
        clear()
        return
      }
      notifyDrainWaiters()
      armGrace()
      armPoll()
    }

    return {
      send(wireMsg: ClusterWireMessage, priority?: ClusterSendPriority): boolean {
        if (params.isClosed()) {
          clear()
          return false
        }
        const payload = JSON.stringify(wireMsg)
        const bytes = Buffer.byteLength(payload, 'utf8')
        if (bytes > CLUSTER_BUSINESS_MAX_FRAME_BYTES) {
          safeLog('warn', `cluster.${params.direction}.frame_too_large`, { bytes, type: wireMsg.t })
          return false
        }
        const high = priority === 'high' || (priority !== 'normal' && isHighPriorityMessage(wireMsg))
        const limit = limitFor(high)
        if (totalBacklog() + bytes > limit) {
          if (!backlogWarned) {
            backlogWarned = true
            safeLog('warn', `cluster.${params.direction}.backlog_saturated`, {
              buffered: params.bufferedBytes(),
              queuedBytes,
              bytes,
              limit,
            })
          }
          armGrace()
          return false
        }
        if (high) highQueue.push({ payload, bytes, high: true })
        else normalQueue.push({ payload, bytes, high: false })
        queuedBytes += bytes
        pump()
        return !params.isClosed()
      },
      waitCapacity(neededBytes: number, priority?: ClusterSendPriority, timeoutMs = slowConsumerGraceMs): Promise<boolean> {
        if (params.isClosed()) {
          clear()
          return Promise.resolve(false)
        }
        const high = priority === 'high'
        const limit = limitFor(high)
        if (neededBytes > limit) return Promise.resolve(false)
        if (totalBacklog() + neededBytes <= limit) return Promise.resolve(true)
        return new Promise<boolean>((resolve) => {
          const waiter: DrainWaiter = {
            neededBytes,
            high,
            resolve,
            timer: setTimeout(() => {
              const idx = drainWaiters.indexOf(waiter)
              if (idx >= 0) drainWaiters.splice(idx, 1)
              resolve(false)
            }, timeoutMs),
          }
          waiter.timer.unref?.()
          drainWaiters.push(waiter)
          armGrace()
          armPoll()
        })
      },
      drain(): void {
        if (params.isClosed()) {
          clear()
          return
        }
        pump()
      },
      clear,
    }
  }

  const sendHeartbeatPing = (peer: PeerRuntime, conn: ActiveConnection): void => {
    if (closed || conn.closed || peer.activeConn !== conn) return
    if (conn.pendingPingId !== undefined) return
    const pingId = randomUUID()
    conn.pendingPingId = pingId
    try {
      conn.send({ t: 'ping', id: pingId })
    } catch {
      conn.close(1011, 'ping-send-failed')
      return
    }
    if (conn.closed) {
      conn.pendingPingId = undefined
      return
    }
    conn.pongTimer = setTimeout(() => {
      if (conn.closed || conn.pendingPingId !== pingId) return
      safeLog('warn', 'cluster.pong.timeout', { nodeId: peer.nodeId, direction: conn.direction })
      conn.close(1001, 'pong-timeout')
    }, pongTimeoutMs)
  }

  const startHeartbeat = (peer: PeerRuntime, conn: ActiveConnection): void => {
    stopHeartbeat(conn)
    if (closed || conn.closed || pingIntervalMs <= 0) return

    conn.pingTimer = setInterval(() => {
      if (closed || conn.closed || peer.activeConn !== conn) {
        stopHeartbeat(conn)
        return
      }
      sendHeartbeatPing(peer, conn)
    }, pingIntervalMs)
  }

  const closeOutboundAttempt = (
    attempt: OutboundAttempt,
    code = 1000,
    reason = 'aborted',
    abort = true,
  ): void => {
    if (attempt.handshakeTimer !== undefined) {
      clearTimeout(attempt.handshakeTimer)
      attempt.handshakeTimer = undefined
    }
    attempt.pendingPostWelcome.length = 0
    if (abort) {
      attempt.aborted = true
    } else {
      attempt.transientClose = true
    }
    try {
      attempt.ws.close(code, reason)
    } catch {
      // ignore
    }
  }

  const closeActiveConn = (peer: PeerRuntime, code = 1000, reason = 'closing'): void => {
    const conn = peer.activeConn
    if (conn === undefined) return
    peer.activeConn = undefined
    peer.direction = undefined
    stopHeartbeat(conn)
    conn.close(code, reason)
  }

  const closeAllPeerConns = (peer: PeerRuntime, reason = 'closing'): void => {
    clearReconnectTimer(peer)
    if (peer.outboundAttempt !== undefined) {
      const attempt = peer.outboundAttempt
      peer.outboundAttempt = undefined
      closeOutboundAttempt(attempt, 1000, reason)
    }
    closeActiveConn(peer, 1000, reason)
  }

  const scheduleReconnect = (peer: PeerRuntime): void => {
    if (closed) return
    if (peers.get(peer.nodeId) !== peer) return
    if (peer.record.target?.enabled !== true) return
    if (peer.state === 'attention') return
    if (peer.activeConn !== undefined || peer.outboundAttempt !== undefined) return

    clearReconnectTimer(peer)
    const base = backoffMs[Math.min(peer.backoffIndex, backoffMs.length - 1)] ?? 30_000
    const delay = Math.max(1, Math.round(base * (1 - Math.random() * jitterRatio)))
    peer.backoffIndex = Math.min(peer.backoffIndex + 1, backoffMs.length - 1)
    peer.state = 'reconnecting'
    emitProjection()

    peer.reconnectTimer = setTimeout(() => {
      peer.reconnectTimer = undefined
      if (closed) return
      void dialPeer(peer, true)
    }, delay)
  }

  const handleActiveDisconnect = (
    peer: PeerRuntime,
    conn: ActiveConnection,
    reason?: string,
  ): void => {
    stopHeartbeat(conn)
    conn.clear()
    if (conn.superseded || peer.activeConn !== conn) return
    peer.activeConn = undefined
    peer.direction = undefined

    if (closed) {
      peer.state = 'offline'
      emitProjection()
      return
    }
    if (reason !== undefined && peer.lastError === undefined) {
      peer.lastError = reason
    }
    if (peer.state === 'attention') {
      emitProjection()
      return
    }
    if (peer.record.target?.enabled === true) {
      scheduleReconnect(peer)
    } else {
      peer.state = 'offline'
      emitProjection()
    }
  }

  /**
   * 双向同时建链去重：同一对端若同时存在两条已认证连接，
   * 确定性保留节点标识字典序更小一方主动发起的那条连接；
   * 若发起方相同（如旧连接尚未关闭的新重连），保留新连接。
   */
  const attachAuthenticatedConnection = (
    peer: PeerRuntime,
    incoming: ActiveConnection,
  ): void => {
    if (closed || selfNodeId === undefined) {
      incoming.close(1000, 'service-closed')
      return
    }

    const existing = peer.activeConn
    if (existing !== undefined && !existing.closed) {
      const preferredInitiator =
        selfNodeId.localeCompare(peer.nodeId) < 0 ? selfNodeId : peer.nodeId

      const incomingPreferred =
        existing.initiatorNodeId === incoming.initiatorNodeId
          ? true // 同向新连接替换旧连接
          : incoming.initiatorNodeId === preferredInitiator

      if (!incomingPreferred) {
        safeLog('info', 'cluster.duplicate.rejected', {
          nodeId: peer.nodeId,
          keptDirection: existing.direction,
          droppedDirection: incoming.direction,
        })
        try {
          incoming.send({ t: 'error', code: 'DUPLICATE_CONNECTION' })
        } catch {
          // ignore
        }
        incoming.close(1000, 'duplicate-connection')
        return
      }

      safeLog('info', 'cluster.duplicate.replaced', {
        nodeId: peer.nodeId,
        keptDirection: incoming.direction,
        droppedDirection: existing.direction,
      })
      existing.superseded = true
      peer.activeConn = undefined
      stopHeartbeat(existing)
      try {
        existing.send({ t: 'error', code: 'DUPLICATE_CONNECTION' })
      } catch {
        // ignore
      }
      existing.close(1000, 'duplicate-connection')
    }

    // 若保留了字典序更小对端的入站连接，立即取消本地冗余的未认证出站拨号
    if (
      incoming.direction === 'inbound' &&
      peer.outboundAttempt !== undefined &&
      peer.nodeId.localeCompare(selfNodeId) < 0
    ) {
      const attempt = peer.outboundAttempt
      peer.outboundAttempt = undefined
      attempt.superseded = true
      closeOutboundAttempt(attempt, 1000, 'superseded-by-preferred-inbound', false)
    }

    clearReconnectTimer(peer)
    peer.backoffIndex = 0
    peer.connEpoch += 1
    peer.activeConn = incoming
    peer.direction = incoming.direction
    peer.state = 'online'
    peer.lastError = undefined

    try {
      incoming.send({ t: 'summary', summary: buildSelfSummary() })
    } catch {
      incoming.close(1011, 'summary-send-failed')
      return
    }

    startHeartbeat(peer, incoming)
    emitProjection()
  }

  const ensurePeerRuntime = (nodeId: ClusterNodeId, record: ClusterPeerRecord): PeerRuntime => {
    let runtime = peers.get(nodeId)
    if (runtime === undefined) {
      runtime = {
        nodeId,
        record,
        state: 'offline',
        backoffIndex: 0,
        connEpoch: 0,
      }
      peers.set(nodeId, runtime)
    } else {
      runtime.record = record
    }
    return runtime
  }

  const dialPeer = async (peer: PeerRuntime, isRetry = false): Promise<void> => {
    if (closed) return
    if (peer.record.target?.enabled !== true) return
    if (peer.state === 'attention') return
    if (peer.activeConn !== undefined || peer.outboundAttempt !== undefined) return

    const parsed = parseClusterEndpoint(peer.record.target.endpoint)
    if (parsed === undefined) {
      peer.state = 'attention'
      peer.lastError = 'INVALID_ENDPOINT'
      emitProjection()
      return
    }

    if (network.identity === undefined || selfNodeId === undefined) {
      const ensured = await ensureClusterIdentity(options.magic)
      if (!ensured.ok) {
        peer.state = 'attention'
        peer.lastError = 'STORE_UNAVAILABLE'
        emitProjection()
        return
      }
      network = ensured.network
      selfNodeId = ensured.nodeId
    }

    if (peer.nodeId === selfNodeId) {
      peer.state = 'attention'
      peer.lastError = 'SELF_CONNECTION'
      emitProjection()
      return
    }

    const certCheck = verifyClusterCertificate(
      peer.record.certificate,
      peer.record.publicKey,
      peer.nodeId,
    )
    if (!certCheck.ok) {
      peer.state = 'attention'
      peer.lastError = 'IDENTITY_MISMATCH'
      emitProjection()
      return
    }

    // 二次检查避免 await 期间状态改变
    if (
      closed ||
      peer.record.target?.enabled !== true ||
      (peer.state as ClusterPeerConnectionState) === 'attention' ||
      peer.activeConn !== undefined ||
      peer.outboundAttempt !== undefined
    ) {
      return
    }

    clearReconnectTimer(peer)
    peer.state = isRetry ? 'reconnecting' : 'connecting'
    emitProjection()

    const url = `wss://${parsed.endpoint}${CLUSTER_PATH}`
    const expectedAccessKey = peer.record.pendingAccessKey ?? null

    let ws: WebSocket
    try {
      ws = new WebSocket(url, {
        protocols: [CLUSTER_PROTOCOL],
        tls: {
          ca: certCheck.certificatePem,
          serverName: clusterDnsNameOf(peer.nodeId),
          rejectUnauthorized: true,
        },
      })
    } catch (err) {
      safeLog('warn', 'cluster.dial.construct_failed', {
        nodeId: peer.nodeId,
        endpoint: parsed.endpoint,
        reason: err instanceof Error ? err.message : String(err),
      })
      scheduleReconnect(peer)
      return
    }

    const attempt: OutboundAttempt = {
      connId: randomUUID(),
      ws,
      endpoint: parsed.endpoint,
      expectedAccessKey,
      startedAt: Date.now(),
      challengeReceived: false,
      authenticated: false,
      authenticating: false,
      aborted: false,
      superseded: false,
      pendingPostWelcome: [],
    }
    peer.outboundAttempt = attempt

    let activeWrapper: ActiveConnection | undefined
    let tlsFailed = false
    let fatalErrorCode: ClusterErrorCode | undefined

    attempt.handshakeTimer = setTimeout(() => {
      if (attempt.authenticated || attempt.aborted || attempt.transientClose) return
      safeLog('warn', 'cluster.outbound.handshake_timeout', { nodeId: peer.nodeId })
      closeOutboundAttempt(attempt, 1008, 'handshake-timeout', false)
    }, handshakeTimeoutMs)

    const failOutboundFatal = (code: ClusterErrorCode, sendError = true): void => {
      fatalErrorCode = code
      if (sendError && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ t: 'error', code }))
        } catch {
          // ignore
        }
      }
      closeOutboundAttempt(attempt, 1008, code)
    }

    const handleAuthenticatedOutboundText = (text: string): void => {
      if (
        activeWrapper === undefined ||
        activeWrapper.closed ||
        activeWrapper.superseded ||
        peer.activeConn !== activeWrapper
      ) {
        return
      }
      const msg = decodeClusterWireMessage(text, { authenticated: true })
      if (msg === undefined) {
        activeWrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
        peer.state = 'attention'
        peer.lastError = 'PROTOCOL_ERROR'
        activeWrapper.close(1008, 'protocol-error')
        return
      }
      switch (msg.t) {
        case 'summary':
          if (msg.summary.nodeId !== peer.nodeId) {
            activeWrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
            peer.state = 'attention'
            peer.lastError = 'PROTOCOL_ERROR'
            activeWrapper.close(1008, 'summary-nodeid-mismatch')
            return
          }
          peer.summary = msg.summary
          peer.record = { ...peer.record, name: msg.summary.name }
          emitProjection()
          return
        case 'ping':
          activeWrapper.send({ t: 'pong', id: msg.id })
          return
        case 'pong':
          if (activeWrapper.pendingPingId === msg.id) {
            if (activeWrapper.pongTimer !== undefined) {
              clearTimeout(activeWrapper.pongTimer)
              activeWrapper.pongTimer = undefined
            }
            activeWrapper.pendingPingId = undefined
          }
          return
        case 'error':
          if (msg.code === 'DUPLICATE_CONNECTION') {
            attempt.superseded = true
            activeWrapper.close(1000, 'duplicate-connection')
            return
          }
          peer.lastError = msg.code
          if (FATAL_CLUSTER_ERRORS.has(msg.code)) {
            peer.state = 'attention'
          }
          activeWrapper.close(1008, msg.code)
          return
        case 'challenge':
        case 'hello':
        case 'welcome':
          activeWrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
          peer.state = 'attention'
          peer.lastError = 'PROTOCOL_ERROR'
          activeWrapper.close(1008, 'unexpected-handshake-frame')
          return
        case 'rpc.req':
        case 'rpc.res':
        case 'rpc.chunk':
        case 'stream.open':
        case 'stream.opened':
        case 'stream.frame':
        case 'stream.chunk':
        case 'stream.close':
          dispatchPeerMessage(peer.nodeId, msg)
          return
      }
    }

    ws.addEventListener('error', (event) => {
      if (attempt.aborted || attempt.superseded || attempt.transientClose) return
      if (isTlsFailure(event)) {
        tlsFailed = true
        safeLog('warn', 'cluster.outbound.tls_failed', {
          nodeId: peer.nodeId,
          endpoint: attempt.endpoint,
        })
      }
    })

    ws.addEventListener('message', (event) => {
      if (attempt.aborted || attempt.superseded || attempt.transientClose) return
      const data = event.data
      const maxBytes =
        attempt.authenticated || attempt.authenticating
          ? CLUSTER_BUSINESS_MAX_FRAME_BYTES
          : CLUSTER_HANDSHAKE_MAX_FRAME_BYTES
      if (attempt.authenticated) {
        if (
          activeWrapper === undefined ||
          activeWrapper.closed ||
          activeWrapper.superseded ||
          peer.activeConn !== activeWrapper
        ) {
          return
        }
        if (
          (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) ||
          rawByteLength(data) > maxBytes
        ) {
          activeWrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
          peer.state = 'attention'
          peer.lastError = 'PROTOCOL_ERROR'
          activeWrapper.close(1008, 'protocol-error')
          return
        }
        const text = rawToText(data)
        if (text === undefined) {
          activeWrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
          peer.state = 'attention'
          peer.lastError = 'PROTOCOL_ERROR'
          activeWrapper.close(1008, 'protocol-error')
          return
        }
        handleAuthenticatedOutboundText(text)
        return
      }

      if (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }
      if (rawByteLength(data) > maxBytes) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }
      const text = rawToText(data)
      if (text === undefined) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }

      if (attempt.authenticating) {
        // 服务端发出 welcome 后会立即推送 summary / 业务帧或 DUPLICATE_CONNECTION；
        // 本端异步 commitOutboundPairing 尚未落盘前暂存原始帧并在建链成功后按序回放，
        // 避免误判 PROTOCOL_ERROR 导致双端锁死在 attention。
        const earlyMsg = decodeClusterWireMessage(text, { authenticated: false })
        if (earlyMsg?.t === 'error' && earlyMsg.code === 'DUPLICATE_CONNECTION') {
          attempt.superseded = true
          closeOutboundAttempt(attempt, 1000, 'duplicate-connection', false)
          return
        }
        if (attempt.pendingPostWelcome.length >= MAX_PENDING_POST_WELCOME_FRAMES) {
          closeOutboundAttempt(attempt, 1011, 'post-welcome-buffer-overflow', false)
          return
        }
        attempt.pendingPostWelcome.push(text)
        return
      }

      const msg = decodeClusterWireMessage(text, { authenticated: false })
      if (msg === undefined) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }

      if (!attempt.challengeReceived) {
        if (msg.t !== 'challenge') {
          failOutboundFatal('PROTOCOL_ERROR')
          return
        }
        if (Buffer.from(msg.nonce, 'base64url').byteLength !== 32) {
          failOutboundFatal('PROTOCOL_ERROR')
          return
        }
        if (network.identity === undefined || selfNodeId === undefined) {
          closeOutboundAttempt(attempt, 1011, 'store-unavailable', false)
          return
        }

        attempt.challengeReceived = true
        attempt.nonce = msg.nonce
        const signature = signClusterHandshake(
          {
            direction: 'hello',
            nonce: msg.nonce,
            expectedNodeId: peer.nodeId,
            role: 'peer',
            publicKey: network.identity.publicKey,
            name: options.name,
            softwareVersion: options.softwareVersion,
            accessKey: attempt.expectedAccessKey,
          },
          network.identity.privateKey,
        )
        const hello: ClusterWireMessage = {
          t: 'hello',
          protocol: CLUSTER_PROTOCOL,
          role: 'peer',
          expectedNodeId: peer.nodeId,
          publicKey: network.identity.publicKey,
          certificate: network.identity.certificate,
          name: options.name,
          softwareVersion: options.softwareVersion,
          accessKey: attempt.expectedAccessKey,
          signature,
        }
        try {
          ws.send(JSON.stringify(hello))
        } catch {
          closeOutboundAttempt(attempt, 1011, 'hello-send-failed', false)
        }
        return
      }

      // 已发 hello，等待 welcome 或 error
      if (msg.t === 'error') {
        if (msg.code === 'DUPLICATE_CONNECTION') {
          attempt.superseded = true
          closeOutboundAttempt(attempt, 1000, 'duplicate-connection', false)
          return
        }
        if (FATAL_CLUSTER_ERRORS.has(msg.code)) {
          failOutboundFatal(msg.code, false)
          return
        }
        // STORE_UNAVAILABLE 等瞬态错误
        if (peer.activeConn === undefined) {
          peer.lastError = msg.code
        }
        closeOutboundAttempt(attempt, 1011, msg.code, false)
        return
      }

      if (msg.t !== 'welcome' || attempt.nonce === undefined || selfNodeId === undefined) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }

      let derivedPeerId: ClusterNodeId
      try {
        derivedPeerId = clusterNodeIdOfPublicKeyB64u(msg.publicKey)
      } catch {
        failOutboundFatal('IDENTITY_MISMATCH')
        return
      }

      if (
        msg.nodeId !== peer.nodeId ||
        derivedPeerId !== peer.nodeId ||
        msg.publicKey !== peer.record.publicKey
      ) {
        failOutboundFatal('IDENTITY_MISMATCH')
        return
      }

      const welcomeCert = verifyClusterCertificate(msg.certificate, msg.publicKey, peer.nodeId)
      if (!welcomeCert.ok) {
        failOutboundFatal('IDENTITY_MISMATCH')
        return
      }

      const sigOk = verifyClusterHandshake(
        {
          direction: 'welcome',
          nonce: attempt.nonce,
          expectedNodeId: selfNodeId,
          role: 'peer',
          publicKey: msg.publicKey,
          name: msg.name,
          softwareVersion: msg.softwareVersion,
          accessKey: null,
        },
        msg.signature,
        msg.publicKey,
      )
      if (!sigOk) {
        failOutboundFatal('AUTH_FAILED')
        return
      }

      attempt.authenticating = true
      const capturedSelfId = selfNodeId
      const capturedEpoch = mutationEpoch
      void commitOutboundPairing(options.magic, {
        nodeId: peer.nodeId,
        publicKey: msg.publicKey,
        certificate: welcomeCert.certificatePem,
        name: msg.name,
        expectedAccessKey: attempt.expectedAccessKey,
      }).then((committed) => {
        attempt.authenticating = false
        if (
          attempt.aborted ||
          attempt.superseded ||
          attempt.transientClose ||
          closed ||
          mutationEpoch !== capturedEpoch ||
          ws.readyState !== WebSocket.OPEN
        ) {
          attempt.pendingPostWelcome.length = 0
          if (mutationEpoch !== capturedEpoch && !attempt.aborted) {
            const thisPeerRemoved = (removedPeerEpochs.get(peer.nodeId) ?? 0) > capturedEpoch
            closeOutboundAttempt(attempt, 1000, 'mutation-superseded', thisPeerRemoved)
          }
          return
        }
        if (!committed.ok) {
          attempt.pendingPostWelcome.length = 0
          if (committed.code === 'AUTH_FAILED' || committed.code === 'IDENTITY_MISMATCH') {
            failOutboundFatal(committed.code, false)
          } else {
            if (peer.activeConn === undefined) {
              peer.lastError = committed.error
            }
            closeOutboundAttempt(attempt, 1011, 'commit-failed', false)
          }
          return
        }

        if (!peers.has(peer.nodeId)) {
          attempt.pendingPostWelcome.length = 0
          closeOutboundAttempt(attempt, 1000, 'peer-removed')
          return
        }

        if (attempt.handshakeTimer !== undefined) {
          clearTimeout(attempt.handshakeTimer)
          attempt.handshakeTimer = undefined
        }
        attempt.authenticated = true
        peer.record = committed.peer
        network = {
          ...network,
          peers: {
            ...network.peers,
            [peer.nodeId]: committed.peer,
          },
        }
        if (peer.outboundAttempt === attempt) {
          peer.outboundAttempt = undefined
        }

        let outboundClosed = false
        const outboundSender = createFrameSender({
          direction: 'outbound',
          bufferedBytes: () => (ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0),
          write: (payload) => {
            if (outboundClosed || ws.readyState !== WebSocket.OPEN) {
              outboundClosed = true
              outboundSender.clear()
              return false
            }
            try {
              ws.send(payload)
              return true
            } catch {
              conn.close(1011, 'write-failed')
              return false
            }
          },
          close: (code, reason) => conn.close(code, reason),
          isClosed: () => outboundClosed || conn.closed || ws.readyState !== WebSocket.OPEN,
          schedulePoll: true,
        })
        const conn: ActiveConnection = {
          connId: attempt.connId,
          direction: 'outbound',
          initiatorNodeId: capturedSelfId,
          closed: false,
          superseded: false,
          send(wireMsg, priority) {
            if (this.closed || outboundClosed || ws.readyState !== WebSocket.OPEN) {
              this.clear()
              return false
            }
            return outboundSender.send(wireMsg, priority)
          },
          waitCapacity(neededBytes, priority, timeoutMs) {
            if (this.closed || outboundClosed || ws.readyState !== WebSocket.OPEN) {
              this.clear()
              return Promise.resolve(false)
            }
            return outboundSender.waitCapacity(neededBytes, priority, timeoutMs)
          },
          drain() {
            outboundSender.drain()
          },
          clear() {
            this.closed = true
            outboundClosed = true
            outboundSender.clear()
          },
          close(code = 1000, reason = 'closing') {
            if (this.closed) {
              outboundClosed = true
              outboundSender.clear()
              return
            }
            this.closed = true
            outboundClosed = true
            outboundSender.clear()
            try {
              ws.close(code, reason)
            } catch {
              // ignore
            }
          },
        }
        activeWrapper = conn
        attachAuthenticatedConnection(peer, conn)

        const buffered = attempt.pendingPostWelcome.splice(0)
        for (const bufferedText of buffered) {
          if (
            activeWrapper === undefined ||
            activeWrapper.closed ||
            activeWrapper.superseded ||
            peer.activeConn !== activeWrapper
          ) {
            break
          }
          handleAuthenticatedOutboundText(bufferedText)
        }
      })
    })

    ws.addEventListener('close', () => {
      if (attempt.handshakeTimer !== undefined) {
        clearTimeout(attempt.handshakeTimer)
        attempt.handshakeTimer = undefined
      }
      attempt.pendingPostWelcome.length = 0
      if (peer.outboundAttempt === attempt) {
        peer.outboundAttempt = undefined
      }

      if (activeWrapper !== undefined) {
        activeWrapper.clear()
        if (attempt.superseded && peer.activeConn !== activeWrapper) {
          stopHeartbeat(activeWrapper)
          return
        }
        handleActiveDisconnect(peer, activeWrapper)
        return
      }

      if (closed || peers.get(peer.nodeId) !== peer || peer.activeConn !== undefined) {
        return
      }

      if (tlsFailed) {
        peer.state = 'attention'
        peer.lastError = 'TLS_VERIFICATION_FAILED'
        emitProjection()
        return
      }

      if (fatalErrorCode !== undefined) {
        peer.state = 'attention'
        peer.lastError = fatalErrorCode
        emitProjection()
        return
      }

      if (attempt.aborted && !attempt.superseded) {
        if (peer.record.target?.enabled !== true) {
          peer.state = 'offline'
          emitProjection()
        }
        return
      }

      if (peer.record.target?.enabled === true) {
        if (!attempt.superseded || peer.reconnectTimer === undefined) {
          scheduleReconnect(peer)
        }
      } else {
        peer.state = 'offline'
        emitProjection()
      }
    })
  }

  const sendInboundErrorAndClose = (
    ws: ServerWebSocket<InboundSocketData>,
    conn: InboundConnection,
    code: ClusterErrorCode,
  ): void => {
    try {
      ws.send(JSON.stringify({ t: 'error', code }))
    } catch {
      // ignore
    }
    conn.closed = true
    try {
      ws.close(1008, code)
    } catch {
      // ignore
    }
  }

  const inboundWrappers = new Map<number, ActiveConnection>()

  const stopListener = async (): Promise<void> => {
    if (advertisement) {
      advertisement.kill()
      await advertisement.exited
      advertisement = undefined
    }
    for (const ws of companions.keys()) ws.close(1000, 'listener-stopped')
    for (const conn of [...inboundConns.values()]) {
      if (conn.handshakeTimer !== undefined) {
        clearTimeout(conn.handshakeTimer)
        conn.handshakeTimer = undefined
      }
      conn.closed = true
      try {
        conn.ws.close(1000, 'listener-stopped')
      } catch {
        // ignore
      }
      const wrapper = inboundWrappers.get(conn.connId)
      if (wrapper !== undefined) {
        inboundWrappers.delete(conn.connId)
        wrapper.clear()
        const peerRuntime = conn.peerNodeId !== undefined ? peers.get(conn.peerNodeId) : undefined
        if (peerRuntime !== undefined) {
          handleActiveDisconnect(peerRuntime, wrapper)
        }
      }
    }
    for (const remaining of inboundWrappers.values()) {
      remaining.clear()
    }
    inboundConns.clear()
    inboundWrappers.clear()

    if (server !== undefined) {
      const current = server
      server = undefined
      activeListenSignature = undefined
      listening = false
      await current.stop(true)
    } else {
      listening = false
    }
  }

  const syncListener = async (): Promise<void> => {
    if (closed) return
    const listen = network.listen
    if (!listen.enabled) {
      await stopListener()
      listenError = undefined
      return
    }

    if (network.identity === undefined || selfNodeId === undefined) {
      const ensured = await ensureClusterIdentity(options.magic)
      if (!ensured.ok) {
        await stopListener()
        listenError = ensured.error
        return
      }
      network = ensured.network
      selfNodeId = ensured.nodeId
    }

    const identity = network.identity
    if (identity === undefined || selfNodeId === undefined) {
      await stopListener()
      listenError = '本机集群身份尚未初始化'
      return
    }

    const signature = `${listen.host}:${listen.port}:${identity.certificate}`
    if (server !== undefined && activeListenSignature === signature && listening) {
      return
    }

    await stopListener()

    try {
      const certPem = certificatePemOf(identity.certificate)
      const keyPem = privateKeyPemOf(identity.privateKey)

      server = Bun.serve<InboundSocketData>({
        hostname: listen.host,
        port: listen.port,
        tls: {
          cert: certPem,
          key: keyPem,
        },
        fetch(req, srv) {
          const url = new URL(req.url)
          if (url.pathname === COMPANION_PATH && options.acceptCompanion) {
            const token = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]
            const deviceId = token && companionDeviceId(token)
            if (!deviceId || !network.companions?.some(device => device.id === deviceId)) {
              return new Response('Unauthorized', { status: 401 })
            }
            if (srv.upgrade(req, { data: { connId: nextInboundConnId++, deviceId } })) return
            return new Response('Upgrade Failed', { status: 400 })
          }
          if (url.pathname !== CLUSTER_PATH) {
            return new Response('Not Found', { status: 404 })
          }
          const protoHeader = req.headers.get('sec-websocket-protocol') ?? ''
          const requested = protoHeader
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
          if (!requested.includes(CLUSTER_PROTOCOL)) {
            return new Response('Unsupported Subprotocol', { status: 400 })
          }
          const upgraded = srv.upgrade(req, {
            headers: { 'Sec-WebSocket-Protocol': CLUSTER_PROTOCOL },
            data: { connId: nextInboundConnId++ },
          })
          if (upgraded) return undefined
          return new Response('Upgrade Failed', { status: 400 })
        },
        websocket: {
          maxPayloadLength: CLUSTER_BUSINESS_MAX_FRAME_BYTES,
          backpressureLimit: CLUSTER_MAX_SEND_BACKLOG_BYTES,
          closeOnBackpressureLimit: false,
          sendPings: false,
          drain(ws) {
            inboundWrappers.get(ws.data.connId)?.drain()
          },
          open(ws) {
            if (closed) {
              ws.close(1001, 'service-closed')
              return
            }
            if (ws.data.deviceId !== undefined) {
              const socket = companionSocket(options.magic, ws)
              companions.set(ws, socket)
              options.acceptCompanion!(socket.link)
              return
            }
            let unauthCount = 0
            for (const existing of inboundConns.values()) {
              if (!existing.authenticated && !existing.closed) unauthCount += 1
            }
            if (unauthCount >= CLUSTER_MAX_UNAUTH_INBOUND) {
              try {
                ws.send(JSON.stringify({ t: 'error', code: 'STORE_UNAVAILABLE' }))
              } catch {
                // ignore
              }
              ws.close(1013, 'too-many-unauthenticated-connections')
              return
            }
            const nonce = randomBytes(32).toString('base64url')
            const conn: InboundConnection = {
              connId: ws.data.connId,
              ws,
              nonce,
              nonceUsed: false,
              authenticated: false,
              authenticating: false,
              closed: false,
            }
            inboundConns.set(conn.connId, conn)
            conn.handshakeTimer = setTimeout(() => {
              if (conn.authenticated || conn.closed) return
              safeLog('warn', 'cluster.inbound.handshake_timeout', { connId: conn.connId })
              conn.closed = true
              try {
                ws.close(1008, 'handshake-timeout')
              } catch {
                // ignore
              }
            }, handshakeTimeoutMs)

            try {
              ws.send(JSON.stringify({ t: 'challenge', nonce }))
            } catch {
              conn.closed = true
              ws.close(1011, 'challenge-send-failed')
            }
          },
          message(ws, raw) {
            if (ws.data.deviceId !== undefined) {
              companions.get(ws)?.receive(raw.toString())
              return
            }
            const conn = inboundConns.get(ws.data.connId)
            if (conn === undefined || conn.closed) return

            if (rawByteLength(raw) > (conn.authenticated ? CLUSTER_BUSINESS_MAX_FRAME_BYTES : CLUSTER_HANDSHAKE_MAX_FRAME_BYTES)) {
              sendInboundErrorAndClose(ws, conn, 'PROTOCOL_ERROR')
              return
            }
            const text = rawToText(raw)
            if (text === undefined) {
              sendInboundErrorAndClose(ws, conn, 'PROTOCOL_ERROR')
              return
            }
            const msg = decodeClusterWireMessage(text, { authenticated: conn.authenticated })
            if (msg === undefined) {
              sendInboundErrorAndClose(ws, conn, 'PROTOCOL_ERROR')
              return
            }

            if (!conn.authenticated) {
              if (conn.authenticating || conn.nonceUsed || msg.t !== 'hello') {
                sendInboundErrorAndClose(ws, conn, 'PROTOCOL_ERROR')
                return
              }
              conn.nonceUsed = true

              if (network.identity === undefined || selfNodeId === undefined) {
                sendInboundErrorAndClose(ws, conn, 'STORE_UNAVAILABLE')
                return
              }
              if (msg.expectedNodeId !== selfNodeId) {
                sendInboundErrorAndClose(ws, conn, 'IDENTITY_MISMATCH')
                return
              }

              let peerNodeId: ClusterNodeId
              try {
                peerNodeId = clusterNodeIdOfPublicKeyB64u(msg.publicKey)
              } catch {
                sendInboundErrorAndClose(ws, conn, 'IDENTITY_MISMATCH')
                return
              }

              if (peerNodeId === selfNodeId) {
                sendInboundErrorAndClose(ws, conn, 'SELF_CONNECTION')
                return
              }

              const certCheck = verifyClusterCertificate(
                msg.certificate,
                msg.publicKey,
                peerNodeId,
              )
              if (!certCheck.ok) {
                sendInboundErrorAndClose(ws, conn, 'IDENTITY_MISMATCH')
                return
              }

              const sigOk = verifyClusterHandshake(
                {
                  direction: 'hello',
                  nonce: conn.nonce,
                  expectedNodeId: selfNodeId,
                  role: 'peer',
                  publicKey: msg.publicKey,
                  name: msg.name,
                  softwareVersion: msg.softwareVersion,
                  accessKey: msg.accessKey,
                },
                msg.signature,
                msg.publicKey,
              )
              if (!sigOk) {
                sendInboundErrorAndClose(ws, conn, 'AUTH_FAILED')
                return
              }

              conn.authenticating = true
              const capturedSelfId = selfNodeId
              const capturedAccessKey = network.identity.accessKey
              const capturedEpoch = mutationEpoch
              const capturedPairingResetEpoch = pairingResetEpoch
              void commitInboundPairing(options.magic, {
                nodeId: peerNodeId,
                publicKey: msg.publicKey,
                certificate: certCheck.certificatePem,
                name: msg.name,
                expectedAccessKey: msg.accessKey,
              }).then((committed) => {
                conn.authenticating = false
                if (conn.closed || closed) return

                if (pairingResetEpoch !== capturedPairingResetEpoch) {
                  sendInboundErrorAndClose(ws, conn, 'AUTH_FAILED')
                  return
                }

                if (mutationEpoch !== capturedEpoch) {
                  const thisPeerRemoved = (removedPeerEpochs.get(peerNodeId) ?? 0) > capturedEpoch
                  if (thisPeerRemoved) {
                    sendInboundErrorAndClose(ws, conn, 'AUTH_FAILED')
                    return
                  }
                  conn.closed = true
                  try {
                    ws.close(1012, 'mutation-superseded')
                  } catch {
                    // ignore
                  }
                  return
                }

                if (!committed.ok) {
                  const errCode: ClusterErrorCode =
                    committed.code === 'IDENTITY_MISMATCH'
                      ? 'IDENTITY_MISMATCH'
                      : committed.code === 'SELF_CONNECTION'
                        ? 'SELF_CONNECTION'
                        : committed.code === 'CORRUPTED' || committed.code === 'IO_ERROR'
                          ? 'STORE_UNAVAILABLE'
                          : 'AUTH_FAILED'
                  sendInboundErrorAndClose(ws, conn, errCode)
                  return
                }

                if (
                  network.identity === undefined ||
                  selfNodeId !== capturedSelfId ||
                  network.identity.accessKey !== capturedAccessKey
                ) {
                  sendInboundErrorAndClose(ws, conn, 'AUTH_FAILED')
                  return
                }

                if (conn.handshakeTimer !== undefined) {
                  clearTimeout(conn.handshakeTimer)
                  conn.handshakeTimer = undefined
                }

                const welcomeSig = signClusterHandshake(
                  {
                    direction: 'welcome',
                    nonce: conn.nonce,
                    expectedNodeId: peerNodeId,
                    role: 'peer',
                    publicKey: network.identity.publicKey,
                    name: options.name,
                    softwareVersion: options.softwareVersion,
                    accessKey: null,
                  },
                  network.identity.privateKey,
                )

                const welcome: ClusterWireMessage = {
                  t: 'welcome',
                  protocol: CLUSTER_PROTOCOL,
                  nodeId: capturedSelfId,
                  publicKey: network.identity.publicKey,
                  certificate: network.identity.certificate,
                  name: options.name,
                  softwareVersion: options.softwareVersion,
                  signature: welcomeSig,
                }
                try {
                  ws.send(JSON.stringify(welcome))
                } catch {
                  conn.closed = true
                  ws.close(1011, 'welcome-send-failed')
                  return
                }

                conn.authenticated = true
                conn.peerNodeId = peerNodeId

                network = {
                  ...network,
                  peers: {
                    ...network.peers,
                    [peerNodeId]: committed.peer,
                  },
                }
                const peerRuntime = ensurePeerRuntime(peerNodeId, committed.peer)

                const inboundSender = createFrameSender({
                  direction: 'inbound',
                  bufferedBytes: () => (conn.closed ? 0 : ws.getBufferedAmount()),
                  write: (payload) => {
                    if (conn.closed || wrapper.closed) {
                      conn.closed = true
                      inboundSender.clear()
                      return false
                    }
                    try {
                      // Bun ServerWebSocket.send: >0 已写，-1 已入队背压，0 连接已断
                      const written = ws.send(payload)
                      if (written === 0) {
                        wrapper.close(1011, 'write-closed')
                        return false
                      }
                      return true
                    } catch {
                      wrapper.close(1011, 'write-failed')
                      return false
                    }
                  },
                  close: (code, reason) => wrapper.close(code, reason),
                  isClosed: () => conn.closed || wrapper.closed,
                  schedulePoll: true,
                })
                const wrapper: ActiveConnection = {
                  connId: `in-${conn.connId}`,
                  direction: 'inbound',
                  initiatorNodeId: peerNodeId,
                  closed: false,
                  superseded: false,
                  send(wireMsg, priority) {
                    if (this.closed || conn.closed) {
                      this.clear()
                      return false
                    }
                    return inboundSender.send(wireMsg, priority)
                  },
                  waitCapacity(neededBytes, priority, timeoutMs) {
                    if (this.closed || conn.closed) {
                      this.clear()
                      return Promise.resolve(false)
                    }
                    return inboundSender.waitCapacity(neededBytes, priority, timeoutMs)
                  },
                  drain() {
                    inboundSender.drain()
                  },
                  clear() {
                    this.closed = true
                    conn.closed = true
                    inboundSender.clear()
                  },
                  close(code = 1000, reason = 'closing') {
                    if (this.closed) {
                      conn.closed = true
                      inboundSender.clear()
                      return
                    }
                    this.closed = true
                    conn.closed = true
                    inboundSender.clear()
                    try {
                      ws.close(code, reason)
                    } catch {
                      // ignore
                    }
                  },
                }
                inboundWrappers.set(conn.connId, wrapper)
                attachAuthenticatedConnection(peerRuntime, wrapper)
              })
              return
            }

            // 已认证入站连接
            const wrapper = inboundWrappers.get(conn.connId)
            const peerRuntime = conn.peerNodeId !== undefined ? peers.get(conn.peerNodeId) : undefined
            if (wrapper === undefined || peerRuntime === undefined || wrapper.closed || wrapper.superseded || peerRuntime.activeConn !== wrapper) return

            switch (msg.t) {
              case 'summary':
                if (msg.summary.nodeId !== peerRuntime.nodeId) {
                  peerRuntime.state = 'attention'
                  peerRuntime.lastError = 'PROTOCOL_ERROR'
                  wrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
                  wrapper.close(1008, 'summary-nodeid-mismatch')
                  return
                }
                peerRuntime.summary = msg.summary
                peerRuntime.record = { ...peerRuntime.record, name: msg.summary.name }
                emitProjection()
                return
              case 'ping':
                wrapper.send({ t: 'pong', id: msg.id })
                return
              case 'pong':
                if (wrapper.pendingPingId === msg.id) {
                  if (wrapper.pongTimer !== undefined) {
                    clearTimeout(wrapper.pongTimer)
                    wrapper.pongTimer = undefined
                  }
                  wrapper.pendingPingId = undefined
                }
                return
              case 'error':
                if (msg.code === 'DUPLICATE_CONNECTION') {
                  wrapper.close(1000, 'duplicate-connection')
                  return
                }
                peerRuntime.lastError = msg.code
                if (FATAL_CLUSTER_ERRORS.has(msg.code)) {
                  peerRuntime.state = 'attention'
                }
                wrapper.close(1008, msg.code)
                return
              case 'challenge':
              case 'hello':
              case 'welcome':
                peerRuntime.state = 'attention'
                peerRuntime.lastError = 'PROTOCOL_ERROR'
                wrapper.send({ t: 'error', code: 'PROTOCOL_ERROR' })
                wrapper.close(1008, 'unexpected-handshake-frame')
                return
              case 'rpc.req':
              case 'rpc.res':
              case 'rpc.chunk':
              case 'stream.open':
              case 'stream.opened':
              case 'stream.frame':
              case 'stream.chunk':
              case 'stream.close':
                dispatchPeerMessage(peerRuntime.nodeId, msg)
                return
            }
          },
          close(ws) {
            if (ws.data.deviceId !== undefined) {
              companions.get(ws)?.disconnected()
              companions.delete(ws)
              return
            }
            const conn = inboundConns.get(ws.data.connId)
            if (conn === undefined) return
            inboundConns.delete(ws.data.connId)
            if (conn.handshakeTimer !== undefined) {
              clearTimeout(conn.handshakeTimer)
              conn.handshakeTimer = undefined
            }
            conn.closed = true

            const wrapper = inboundWrappers.get(conn.connId)
            if (wrapper !== undefined) {
              inboundWrappers.delete(conn.connId)
              wrapper.clear()
              const peerRuntime =
                conn.peerNodeId !== undefined ? peers.get(conn.peerNodeId) : undefined
              if (peerRuntime !== undefined) {
                handleActiveDisconnect(peerRuntime, wrapper)
              }
            }
          },
        },
      })

      if (process.platform === 'darwin' && options.acceptCompanion && !['localhost', '127.0.0.1', '::1'].includes(listen.host)) {
        advertisement = Bun.spawn(['/usr/bin/dns-sd', '-R', options.name, '_magiccode._tcp', 'local', String(listen.port)], {
          stdout: 'ignore', stderr: 'ignore',
        })
      }
      listening = true
      listenError = undefined
      activeListenSignature = signature
      safeLog('info', 'cluster.listener.started', {
        host: listen.host,
        port: listen.port,
        nodeId: selfNodeId,
      })
    } catch (err) {
      server = undefined
      listening = false
      activeListenSignature = undefined
      listenError = formatListenError(err, listen)
      safeLog('error', 'cluster.listener.failed', {
        host: listen.host,
        port: listen.port,
        error: listenError,
      })
    }
  }

  const reconcile = async (opts?: { readonly clearAttentionFor?: ClusterNodeId; readonly skipIfUnchanged?: boolean }): Promise<void> => {
    if (closed) return
    const loaded = loadNetworkFile(options.magic)
    if (!loaded.ok) {
      lastReconciledStamp = undefined
      await stopListener()
      listenError = loaded.error
      for (const peer of peers.values()) {
        closeAllPeerConns(peer, 'store-corrupted')
        peer.state = 'attention'
        peer.lastError = 'STORE_UNAVAILABLE'
      }
      emitProjection()
      return
    }

    if (opts?.skipIfUnchanged === true && lastReconciledStamp !== undefined && loaded.stamp === lastReconciledStamp) {
      return
    }
    lastReconciledStamp = loaded.stamp
    const previousAccessKey = network.identity?.accessKey
    network = loaded.network
    selfNodeId = loaded.nodeId
    for (const ws of companions.keys()) {
      if (!network.companions?.some(device => device.id === ws.data.deviceId)) ws.close(1008, 'revoked')
    }

    // 若本机 accessKey 被轮换（如外部或内部触发了 pairing.reset），立刻断掉所有历史连接（含在途入站握手）
    const accessKeyRotated =
      previousAccessKey !== undefined &&
      network.identity?.accessKey !== undefined &&
      previousAccessKey !== network.identity.accessKey

    if (accessKeyRotated) {
      mutationEpoch += 1
      pairingResetEpoch += 1
      for (const conn of inboundConns.values()) {
        if (conn.handshakeTimer !== undefined) {
          clearTimeout(conn.handshakeTimer)
          conn.handshakeTimer = undefined
        }
        conn.closed = true
        try {
          conn.ws.close(1000, 'pairing-reset')
        } catch {
          // ignore
        }
      }
      for (const wrapper of inboundWrappers.values()) {
        wrapper.clear()
      }
      inboundConns.clear()
      inboundWrappers.clear()
    }

    await syncListener()

    const nextIds = new Set(Object.keys(network.peers))
    for (const [nodeId, existing] of peers.entries()) {
      if (!nextIds.has(nodeId)) {
        mutationEpoch += 1
        removedPeerEpochs.set(nodeId, mutationEpoch)
        closeAllPeerConns(existing, 'peer-removed')
        peers.delete(nodeId)
      }
    }

    for (const [nodeId, record] of Object.entries(network.peers)) {
      const prevRecord = peers.get(nodeId)?.record
      const runtime = ensurePeerRuntime(nodeId, record)

      const endpointChanged =
        prevRecord !== undefined && prevRecord.target?.endpoint !== record.target?.endpoint
      const inviteChanged =
        prevRecord !== undefined && prevRecord.pendingAccessKey !== record.pendingAccessKey
      const pairingRevoked =
        (prevRecord !== undefined && prevRecord.paired && !record.paired) || accessKeyRotated

      if (pairingRevoked) {
        closeAllPeerConns(runtime, 'pairing-reset')
        runtime.summary = undefined
        runtime.state = 'offline'
        runtime.lastError = undefined
        runtime.backoffIndex = 0
      }

      if (opts?.clearAttentionFor === nodeId || endpointChanged || inviteChanged) {
        clearReconnectTimer(runtime)
        if (runtime.state === 'attention') {
          runtime.state = 'offline'
          runtime.lastError = undefined
        }
        runtime.backoffIndex = 0
        if (endpointChanged) {
          if (runtime.outboundAttempt !== undefined) {
            const attempt = runtime.outboundAttempt
            runtime.outboundAttempt = undefined
            closeOutboundAttempt(attempt, 1000, 'endpoint-updated')
          }
          if (runtime.activeConn?.direction === 'outbound') {
            closeActiveConn(runtime, 1000, 'endpoint-updated')
          }
          if (runtime.activeConn === undefined) {
            runtime.state = 'offline'
          }
        }
      }

      if (record.target?.enabled !== true) {
        clearReconnectTimer(runtime)
        if (runtime.outboundAttempt !== undefined) {
          const attempt = runtime.outboundAttempt
          runtime.outboundAttempt = undefined
          closeOutboundAttempt(attempt, 1000, 'target-disabled')
        }
        if (runtime.activeConn?.direction === 'outbound') {
          closeActiveConn(runtime, 1000, 'target-disabled')
        }
        if (runtime.activeConn === undefined && runtime.state !== 'attention') {
          runtime.state = 'offline'
        }
      } else if (
        runtime.activeConn === undefined &&
        runtime.outboundAttempt === undefined &&
        runtime.reconnectTimer === undefined &&
        runtime.state !== 'attention'
      ) {
        void dialPeer(runtime, false)
      }
    }

    emitProjection()
  }

  const triggerWakeReconnect = (): void => {
    if (closed) return
    void enqueueOp(async () => {
      if (closed) return
      for (const peer of peers.values()) {
        if (peer.activeConn !== undefined && !peer.activeConn.closed) {
          sendHeartbeatPing(peer, peer.activeConn)
          continue
        }
        if (peer.record.target?.enabled !== true) continue
        if (peer.outboundAttempt !== undefined) continue
        if (peer.state === 'attention') continue
        if (peer.reconnectTimer === undefined && peer.state !== 'reconnecting') continue
        clearReconnectTimer(peer)
        peer.backoffIndex = 0
        await dialPeer(peer, false)
      }
    })
  }

  return {
    async start() {
      if (closed) return
      started = true
      lastWakeTickAt = now()
      if (wakeWatchTimer === undefined && wakeWatchIntervalMs > 0 && wakeJumpThresholdMs > 0) {
        wakeWatchTimer = setInterval(() => {
          if (closed) return
          const current = now()
          const delta = current - lastWakeTickAt
          lastWakeTickAt = current
          if (delta > wakeJumpThresholdMs) {
            safeLog('info', 'cluster.wake.detected', { jumpMs: delta })
            triggerWakeReconnect()
          }
        }, wakeWatchIntervalMs)
        wakeWatchTimer.unref?.()
      }
      await enqueueOp(() => reconcile())
    },

    async reload() {
      if (closed) return
      await enqueueOp(() => reconcile({ skipIfUnchanged: true }))
    },

    getProjection() {
      return buildProjection()
    },

    getSelfNodeId() {
      return selfNodeId
    },

    getPeer(nodeId) {
      return buildProjection().peers.find((p) => p.nodeId === nodeId)
    },

    getPeerConnEpoch(nodeId) {
      return peers.get(nodeId)?.connEpoch ?? 0
    },

    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },

    sendToPeer(nodeId, msg, priority) {
      if (closed) return false
      const peer = peers.get(nodeId)
      if (peer === undefined || peer.state !== 'online' || peer.activeConn === undefined || peer.activeConn.closed) {
        return false
      }
      return peer.activeConn.send(msg, priority)
    },

    waitForPeerCapacity(nodeId, neededBytes, priority, timeoutMs) {
      if (closed) return Promise.resolve(false)
      const peer = peers.get(nodeId)
      if (peer === undefined || peer.state !== 'online' || peer.activeConn === undefined || peer.activeConn.closed) {
        return Promise.resolve(false)
      }
      return peer.activeConn.waitCapacity(neededBytes, priority, timeoutMs)
    },

    onPeerMessage(listener) {
      peerMessageListeners.add(listener)
      return () => {
        peerMessageListeners.delete(listener)
      }
    },

    onPeerState(listener) {
      peerStateListeners.add(listener)
      return () => {
        peerStateListeners.delete(listener)
      }
    },

    onPeerConnectionReplaced(listener) {
      peerConnectionReplacedListeners.add(listener)
      return () => {
        peerConnectionReplacedListeners.delete(listener)
      }
    },

    async reconnectNow(nodeId) {
      if (closed) return
      await enqueueOp(async () => {
        const targets =
          nodeId !== undefined
            ? (() => {
                const p = peers.get(nodeId)
                return p === undefined ? [] : [p]
              })()
            : Array.from(peers.values())

        for (const peer of targets) {
          if (peer.activeConn !== undefined && !peer.activeConn.closed) {
            sendHeartbeatPing(peer, peer.activeConn)
            continue
          }
          if (peer.record.target?.enabled !== true) continue
          clearReconnectTimer(peer)
          peer.backoffIndex = 0
          if (peer.state === 'attention') {
            peer.state = 'offline'
            peer.lastError = undefined
          }
          await dialPeer(peer, false)
        }
      })
    },

    async applyAction(action) {
      if (closed) {
        return { ok: false, error: '集群服务已关闭', projection: buildProjection() }
      }

      return enqueueOp(async () => {
        switch (action.type) {
          case 'companion.issue':
          case 'companion.revoke': {
            const res = await updateCompanionPairing(options.magic, action)
            if (res.ok && started) await reconcile()
            return { ...res, projection: buildProjection() }
          }
          case 'listen.set': {
            const res = await setClusterListen(options.magic, {
              enabled: action.enabled,
              ...(action.host === undefined ? {} : { host: action.host }),
              ...(action.port === undefined ? {} : { port: action.port }),
            })
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile()
            if (action.enabled && started && listenError !== undefined) {
              return { ok: false, error: listenError, projection: buildProjection() }
            }
            return {
              ok: true,
              projection: buildProjection(),
            }
          }
          case 'invite.export': {
            const res = await exportClusterInvite(options.magic, action.suggestedEndpoint)
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile()
            return {
              ok: true,
              invite: res.invite,
              encodedInvite: res.encoded,
              projection: buildProjection(),
            }
          }
          case 'invite.import': {
            const res = await importClusterInvite(options.magic, {
              invite: action.invite,
              ...(action.endpoint === undefined ? {} : { endpoint: action.endpoint }),
              ...(action.label === undefined ? {} : { label: action.label }),
            })
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile({ clearAttentionFor: res.nodeId })
            return {
              ok: true,
              nodeId: res.nodeId,
              projection: buildProjection(),
            }
          }
          case 'peer.endpoint': {
            const res = await updateClusterPeerEndpoint(options.magic, {
              nodeId: action.nodeId,
              endpoint: action.endpoint,
              ...(action.label === undefined ? {} : { label: action.label }),
            })
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile({ clearAttentionFor: action.nodeId })
            return { ok: true, projection: buildProjection() }
          }
          case 'peer.enabled': {
            const res = await setClusterPeerEnabled(options.magic, {
              nodeId: action.nodeId,
              enabled: action.enabled,
            })
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile({ clearAttentionFor: action.nodeId })
            return { ok: true, projection: buildProjection() }
          }
          case 'peer.remove': {
            mutationEpoch += 1
            removedPeerEpochs.set(action.nodeId, mutationEpoch)
            const res = await removeClusterPeer(options.magic, action.nodeId)
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile()
            return { ok: true, projection: buildProjection() }
          }
          case 'pairing.reset': {
            mutationEpoch += 1
            pairingResetEpoch += 1
            for (const peer of peers.values()) {
              closeAllPeerConns(peer, 'pairing-reset')
              peer.summary = undefined
              peer.state = 'offline'
              peer.lastError = undefined
            }
            for (const conn of inboundConns.values()) {
              if (conn.handshakeTimer !== undefined) {
                clearTimeout(conn.handshakeTimer)
                conn.handshakeTimer = undefined
              }
              conn.closed = true
              try {
                conn.ws.close(1000, 'pairing-reset')
              } catch {
                // ignore
              }
            }
            for (const wrapper of inboundWrappers.values()) {
              wrapper.clear()
            }
            inboundConns.clear()
            inboundWrappers.clear()

            const res = await resetClusterPairing(options.magic)
            if (!res.ok) {
              return { ok: false, error: res.error, projection: buildProjection() }
            }
            if (started) await reconcile()
            return { ok: true, projection: buildProjection() }
          }
          case 'reconnect': {
            const targets =
              action.nodeId !== undefined
                ? (() => {
                    const p = peers.get(action.nodeId)
                    return p === undefined ? [] : [p]
                  })()
                : Array.from(peers.values())

            if (action.nodeId !== undefined && targets.length === 0) {
              return {
                ok: false,
                error: '未找到指定节点',
                projection: buildProjection(),
              }
            }

            for (const peer of targets) {
              if (peer.activeConn !== undefined && !peer.activeConn.closed) {
                sendHeartbeatPing(peer, peer.activeConn)
                continue
              }
              if (peer.record.target?.enabled !== true) continue
              clearReconnectTimer(peer)
              peer.backoffIndex = 0
              if (peer.state === 'attention') {
                peer.state = 'offline'
                peer.lastError = undefined
              }
              await dialPeer(peer, false)
            }
            return { ok: true, projection: buildProjection() }
          }
        }
      })
    },

    async close() {
      if (closed) return
      closed = true
      if (wakeWatchTimer !== undefined) {
        clearInterval(wakeWatchTimer)
        wakeWatchTimer = undefined
      }

      for (const peer of peers.values()) {
        closeAllPeerConns(peer, 'service-closed')
      }
      for (const [peerId, prevStatus] of lastEmittedPeers) {
        if (prevStatus.state !== 'offline') {
          const offlinePeer: ClusterPeerStatus = { ...prevStatus, state: 'offline' }
          for (const listener of [...peerStateListeners]) {
            try {
              listener(peerId, 'offline', offlinePeer)
            } catch {
              // ignore
            }
          }
        }
      }
      lastEmittedPeers.clear()
      lastEmittedEpochs.clear()
      removedPeerEpochs.clear()
      peers.clear()

      for (const conn of inboundConns.values()) {
        if (conn.handshakeTimer !== undefined) {
          clearTimeout(conn.handshakeTimer)
        }
        conn.closed = true
        try {
          conn.ws.close(1001, 'service-closed')
        } catch {
          // ignore
        }
      }
      for (const wrapper of inboundWrappers.values()) {
        wrapper.clear()
      }
      inboundConns.clear()
      inboundWrappers.clear()

      await stopListener()
      subscribers.clear()
      peerMessageListeners.clear()
      peerStateListeners.clear()
      peerConnectionReplacedListeners.clear()
    },
  }
}
