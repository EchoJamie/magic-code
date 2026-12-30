/**
 * 对端热插拔五态状态机、心跳保活、指数退避重连、同对端双拨去重与已认证业务帧分发。
 */

import { randomUUID } from 'node:crypto'
import type {
  ClusterNodeId,
  ClusterNodeSummary,
  ClusterPeerRecord,
  ClusterWireMessage,
} from '@magic/protocol'
import {
  FATAL_CLUSTER_ERRORS,
  type ActiveConnection,
  type ClusterLogFn,
  type ClusterPeerFsm,
  type ClusterProjectionHub,
  type ClusterResolvedTimings,
  type ClusterSharedState,
  type OutboundAttempt,
  type PeerRuntime,
} from './types.ts'

export type PeerFsmDeps = {
  readonly state: ClusterSharedState
  readonly timings: ClusterResolvedTimings
  readonly log: ClusterLogFn
  readonly buildSelfSummary: () => ClusterNodeSummary
  readonly projection: Pick<ClusterProjectionHub, 'emitProjection' | 'dispatchPeerMessage'>
  readonly dialPeer: (peer: PeerRuntime, isRetry?: boolean) => Promise<void>
}

export function createPeerFsm(deps: PeerFsmDeps): ClusterPeerFsm {
  const { state, timings, log, buildSelfSummary, projection } = deps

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

  const sendHeartbeatPing = (peer: PeerRuntime, conn: ActiveConnection): void => {
    if (state.closed || conn.closed || peer.activeConn !== conn) return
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
      log('warn', 'cluster.pong.timeout', { nodeId: peer.nodeId, direction: conn.direction })
      conn.close(1001, 'pong-timeout')
    }, timings.pongTimeoutMs)
  }

  const startHeartbeat = (peer: PeerRuntime, conn: ActiveConnection): void => {
    stopHeartbeat(conn)
    if (state.closed || conn.closed || timings.pingIntervalMs <= 0) return

    conn.pingTimer = setInterval(() => {
      if (state.closed || conn.closed || peer.activeConn !== conn) {
        stopHeartbeat(conn)
        return
      }
      sendHeartbeatPing(peer, conn)
    }, timings.pingIntervalMs)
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
    if (state.closed) return
    if (state.peers.get(peer.nodeId) !== peer) return
    if (peer.record.target?.enabled !== true) return
    if (peer.state === 'attention') return
    if (peer.activeConn !== undefined || peer.outboundAttempt !== undefined) return

    clearReconnectTimer(peer)
    const base = timings.backoffMs[Math.min(peer.backoffIndex, timings.backoffMs.length - 1)] ?? 30_000
    const delay = Math.max(1, Math.round(base * (1 - Math.random() * timings.jitterRatio)))
    peer.backoffIndex = Math.min(peer.backoffIndex + 1, timings.backoffMs.length - 1)
    peer.state = 'reconnecting'
    projection.emitProjection()

    peer.reconnectTimer = setTimeout(() => {
      peer.reconnectTimer = undefined
      if (state.closed) return
      void deps.dialPeer(peer, true)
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

    if (state.closed) {
      peer.state = 'offline'
      projection.emitProjection()
      return
    }
    if (reason !== undefined && peer.lastError === undefined) {
      peer.lastError = reason
    }
    if (peer.state === 'attention') {
      projection.emitProjection()
      return
    }
    if (peer.record.target?.enabled === true) {
      scheduleReconnect(peer)
    } else {
      peer.state = 'offline'
      projection.emitProjection()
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
    if (state.closed || state.selfNodeId === undefined) {
      incoming.close(1000, 'service-closed')
      return
    }

    const existing = peer.activeConn
    if (existing !== undefined && !existing.closed) {
      const preferredInitiator =
        state.selfNodeId.localeCompare(peer.nodeId) < 0 ? state.selfNodeId : peer.nodeId

      const incomingPreferred =
        existing.initiatorNodeId === incoming.initiatorNodeId
          ? true // 同向新连接替换旧连接
          : incoming.initiatorNodeId === preferredInitiator

      if (!incomingPreferred) {
        log('info', 'cluster.duplicate.rejected', {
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

      log('info', 'cluster.duplicate.replaced', {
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
      peer.nodeId.localeCompare(state.selfNodeId) < 0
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
    projection.emitProjection()
  }

  const ensurePeerRuntime = (nodeId: ClusterNodeId, record: ClusterPeerRecord): PeerRuntime => {
    let runtime = state.peers.get(nodeId)
    if (runtime === undefined) {
      runtime = {
        nodeId,
        record,
        state: 'offline',
        backoffIndex: 0,
        connEpoch: 0,
      }
      state.peers.set(nodeId, runtime)
    } else {
      runtime.record = record
    }
    return runtime
  }

  const handleAuthenticatedWireMessage = (
    peer: PeerRuntime,
    conn: ActiveConnection,
    msg: ClusterWireMessage,
    onDuplicateConnection?: () => void,
  ): void => {
    switch (msg.t) {
      case 'summary':
        if (msg.summary.nodeId !== peer.nodeId) {
          peer.state = 'attention'
          peer.lastError = 'PROTOCOL_ERROR'
          conn.send({ t: 'error', code: 'PROTOCOL_ERROR' })
          conn.close(1008, 'summary-nodeid-mismatch')
          return
        }
        peer.summary = msg.summary
        peer.record = { ...peer.record, name: msg.summary.name }
        projection.emitProjection()
        return
      case 'ping':
        conn.send({ t: 'pong', id: msg.id })
        return
      case 'pong':
        if (conn.pendingPingId === msg.id) {
          if (conn.pongTimer !== undefined) {
            clearTimeout(conn.pongTimer)
            conn.pongTimer = undefined
          }
          conn.pendingPingId = undefined
        }
        return
      case 'error':
        if (msg.code === 'DUPLICATE_CONNECTION') {
          onDuplicateConnection?.()
          conn.close(1000, 'duplicate-connection')
          return
        }
        peer.lastError = msg.code
        if (FATAL_CLUSTER_ERRORS.has(msg.code)) {
          peer.state = 'attention'
        }
        conn.close(1008, msg.code)
        return
      case 'challenge':
      case 'hello':
      case 'welcome':
        peer.state = 'attention'
        peer.lastError = 'PROTOCOL_ERROR'
        conn.send({ t: 'error', code: 'PROTOCOL_ERROR' })
        conn.close(1008, 'unexpected-handshake-frame')
        return
      case 'rpc.req':
      case 'rpc.res':
      case 'rpc.chunk':
      case 'stream.open':
      case 'stream.opened':
      case 'stream.frame':
      case 'stream.chunk':
      case 'stream.close':
        projection.dispatchPeerMessage(peer.nodeId, msg)
        return
    }
  }

  return {
    ensurePeerRuntime,
    clearReconnectTimer,
    stopHeartbeat,
    sendHeartbeatPing,
    startHeartbeat,
    closeOutboundAttempt,
    closeActiveConn,
    closeAllPeerConns,
    scheduleReconnect,
    handleActiveDisconnect,
    attachAuthenticatedConnection,
    handleAuthenticatedWireMessage,
  }
}
