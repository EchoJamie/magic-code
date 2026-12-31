/**
 * 集群服务的公开/内部类型、默认时序常量与纯传输辅助函数。
 */

import type { ServerWebSocket } from 'bun'
import {
  CLUSTER_SLOW_CONSUMER_GRACE_MS,
  type ClusterAction,
  type ClusterErrorCode,
  type ClusterInvite,
  type ClusterListenConfig,
  type ClusterNearbyRequest,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterNodeSummary,
  type ClusterPeerConnectionState,
  type ClusterPeerRecord,
  type ClusterPeerStatus,
  type ClusterProjection,
  type ClusterWireMessage,
  type MagicHome,
} from '@magic/protocol'

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
export const DEFAULT_PING_INTERVAL_MS = 30_000
export const DEFAULT_PONG_TIMEOUT_MS = 10_000
export const DEFAULT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
export const DEFAULT_JITTER_RATIO = 0.2
export const DEFAULT_WAKE_WATCH_INTERVAL_MS = 2_000
export const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 10_000
export const MAX_PENDING_POST_WELCOME_FRAMES = 64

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

export type ClusterLogFn = (
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  fields?: Record<string, unknown>,
) => void

export type ClusterServiceOptions = {
  readonly magic: MagicHome
  readonly acceptCompanion?: (link: import('../wire.ts').Link) => void
  readonly name: string
  readonly softwareVersion: string
  readonly dataLocation?: string
  readonly log?: ClusterLogFn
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

export type ClusterResolvedTimings = {
  readonly handshakeTimeoutMs: number
  readonly pingIntervalMs: number
  readonly pongTimeoutMs: number
  readonly backoffMs: readonly number[]
  readonly jitterRatio: number
  readonly wakeWatchIntervalMs: number
  readonly wakeJumpThresholdMs: number
  readonly slowConsumerGraceMs: number
  readonly now: () => number
}

export type InboundSocketData = {
  readonly connId: number
  readonly deviceId?: string
  readonly kind?: 'nearby-pair'
}

export type ActiveConnection = {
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

export type OutboundAttempt = {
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

export type InboundConnection = {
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

export type PeerRuntime = {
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

export type ClusterSharedState = {
  network: ClusterNetworkFile
  selfNodeId: ClusterNodeId | undefined
  lastReconciledStamp: string | null | undefined
  listening: boolean
  listenError: string | undefined
  nearbyEnabled: boolean
  nearbyHostName: string
  nearbyListening: boolean
  nearbyRequest: ClusterNearbyRequest | undefined
  started: boolean
  closed: boolean
  mutationEpoch: number
  pairingResetEpoch: number
  readonly removedPeerEpochs: Map<ClusterNodeId, number>
  readonly peers: Map<ClusterNodeId, PeerRuntime>
}

export type ClusterProjectionHub = {
  buildProjection(): ClusterProjection
  emitProjection(): void
  dispatchPeerMessage(nodeId: ClusterNodeId, msg: ClusterWireMessage): void
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  onPeerMessage(listener: (nodeId: ClusterNodeId, msg: ClusterWireMessage) => void): () => void
  onPeerState(
    listener: (nodeId: ClusterNodeId, state: ClusterPeerConnectionState, peer: ClusterPeerStatus) => void,
  ): () => void
  onPeerConnectionReplaced(
    listener: (nodeId: ClusterNodeId, peer: ClusterPeerStatus, epoch: number) => void,
  ): () => void
  emitOfflineAndReset(): void
  clearListeners(): void
}

export type ClusterPeerFsm = {
  ensurePeerRuntime(nodeId: ClusterNodeId, record: ClusterPeerRecord): PeerRuntime
  clearReconnectTimer(peer: PeerRuntime): void
  stopHeartbeat(conn: ActiveConnection): void
  sendHeartbeatPing(peer: PeerRuntime, conn: ActiveConnection): void
  startHeartbeat(peer: PeerRuntime, conn: ActiveConnection): void
  closeOutboundAttempt(attempt: OutboundAttempt, code?: number, reason?: string, abort?: boolean): void
  closeActiveConn(peer: PeerRuntime, code?: number, reason?: string): void
  closeAllPeerConns(peer: PeerRuntime, reason?: string): void
  scheduleReconnect(peer: PeerRuntime): void
  handleActiveDisconnect(peer: PeerRuntime, conn: ActiveConnection, reason?: string): void
  attachAuthenticatedConnection(peer: PeerRuntime, incoming: ActiveConnection): void
  handleAuthenticatedWireMessage(
    peer: PeerRuntime,
    conn: ActiveConnection,
    msg: ClusterWireMessage,
    onDuplicateConnection?: () => void,
  ): void
}

export type ClusterOutboundDialer = {
  dialPeer(peer: PeerRuntime, isRetry?: boolean): Promise<void>
}

export type ClusterInboundListener = {
  sync(): Promise<void>
  syncNearbyAdvertisement(): Promise<void>
  stop(): Promise<void>
  revokeMissingCompanions(): void
  dropAllInbound(code: number, reason: string): void
}

export type ClusterReconciler = {
  reconcile(opts?: {
    readonly clearAttentionFor?: ClusterNodeId
    readonly skipIfUnchanged?: boolean
  }): Promise<void>
  reconnectPeers(nodeId?: ClusterNodeId): Promise<{ readonly found: boolean }>
  wakeReconnect(): Promise<void>
}

export const FATAL_CLUSTER_ERRORS: ReadonlySet<ClusterErrorCode> = new Set([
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

export function resolveClusterTimings(timings?: ClusterServiceTimings): ClusterResolvedTimings {
  return {
    handshakeTimeoutMs: timings?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    pingIntervalMs: timings?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
    pongTimeoutMs: timings?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS,
    backoffMs: timings?.backoffMs ?? DEFAULT_BACKOFF_MS,
    jitterRatio: Math.min(0.2, Math.max(0, timings?.jitterRatio ?? DEFAULT_JITTER_RATIO)),
    wakeWatchIntervalMs: timings?.wakeWatchIntervalMs ?? DEFAULT_WAKE_WATCH_INTERVAL_MS,
    wakeJumpThresholdMs: timings?.wakeJumpThresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS,
    slowConsumerGraceMs: timings?.slowConsumerGraceMs ?? CLUSTER_SLOW_CONSUMER_GRACE_MS,
    now: timings?.now ?? Date.now,
  }
}

export function isTlsFailure(event: unknown): boolean {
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

export function formatListenError(err: unknown, listen: ClusterListenConfig): string {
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

export function rawByteLength(raw: string | ArrayBuffer | ArrayBufferView): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8')
  return raw.byteLength
}

export function rawToText(raw: string | ArrayBuffer | ArrayBufferView): string | undefined {
  if (typeof raw === 'string') return raw
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  }
  return undefined
}
