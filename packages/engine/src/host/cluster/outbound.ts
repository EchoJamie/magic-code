/**
 * 集群出站 TLS 证书钉扎拨号与双向质询签名握手。
 *
 * 强制 `ca` + `serverName` + `rejectUnauthorized: true`，
 * 证书不匹配在 TLS 握手阶段即拒绝，绝不外泄 `hello` 或 `accessKey`。
 */

import { randomUUID } from 'node:crypto'
import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  decodeClusterWireMessage,
  parseClusterEndpoint,
  type ClusterErrorCode,
  type ClusterNodeId,
  type ClusterPeerConnectionState,
  type ClusterWireMessage,
} from '@magic/protocol'
import {
  clusterDnsNameOf,
  clusterNodeIdOfPublicKeyB64u,
  commitOutboundPairing,
  ensureClusterIdentity,
  signClusterHandshake,
  verifyClusterCertificate,
  verifyClusterHandshake,
} from '../../state/index.ts'
import { createFrameSender } from './frame-sender.ts'
import {
  FATAL_CLUSTER_ERRORS,
  MAX_PENDING_POST_WELCOME_FRAMES,
  isTlsFailure,
  rawByteLength,
  rawToText,
  type ActiveConnection,
  type ClusterLogFn,
  type ClusterOutboundDialer,
  type ClusterPeerFsm,
  type ClusterProjectionHub,
  type ClusterResolvedTimings,
  type ClusterServiceOptions,
  type ClusterSharedState,
  type OutboundAttempt,
  type PeerRuntime,
} from './types.ts'

export type OutboundDialerDeps = {
  readonly state: ClusterSharedState
  readonly options: ClusterServiceOptions
  readonly timings: ClusterResolvedTimings
  readonly log: ClusterLogFn
  readonly fsm: ClusterPeerFsm
  readonly projection: Pick<ClusterProjectionHub, 'emitProjection'>
}

function createOutboundActiveConnection(
  ws: WebSocket,
  connId: string,
  initiatorNodeId: ClusterNodeId,
  timings: ClusterResolvedTimings,
  log: ClusterLogFn,
): ActiveConnection {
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
    now: timings.now,
    slowConsumerGraceMs: timings.slowConsumerGraceMs,
    log,
    schedulePoll: true,
  })
  const conn: ActiveConnection = {
    connId,
    direction: 'outbound',
    initiatorNodeId,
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
  return conn
}

export function createOutboundDialer(deps: OutboundDialerDeps): ClusterOutboundDialer {
  const { state, options, timings, log, fsm, projection } = deps

  const dialPeer = async (peer: PeerRuntime, isRetry = false): Promise<void> => {
    if (state.closed) return
    if (peer.record.target?.enabled !== true) return
    if (peer.state === 'attention') return
    if (peer.activeConn !== undefined || peer.outboundAttempt !== undefined) return

    const parsed = parseClusterEndpoint(peer.record.target.endpoint)
    if (parsed === undefined) {
      peer.state = 'attention'
      peer.lastError = 'INVALID_ENDPOINT'
      projection.emitProjection()
      return
    }

    if (state.network.identity === undefined || state.selfNodeId === undefined) {
      const ensured = await ensureClusterIdentity(options.magic)
      if (!ensured.ok) {
        peer.state = 'attention'
        peer.lastError = 'STORE_UNAVAILABLE'
        projection.emitProjection()
        return
      }
      state.network = ensured.network
      state.selfNodeId = ensured.nodeId
    }

    if (peer.nodeId === state.selfNodeId) {
      peer.state = 'attention'
      peer.lastError = 'SELF_CONNECTION'
      projection.emitProjection()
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
      projection.emitProjection()
      return
    }

    // 二次检查避免 await 期间状态改变
    if (
      state.closed ||
      peer.record.target?.enabled !== true ||
      (peer.state as ClusterPeerConnectionState) === 'attention' ||
      peer.activeConn !== undefined ||
      peer.outboundAttempt !== undefined
    ) {
      return
    }

    fsm.clearReconnectTimer(peer)
    peer.state = isRetry ? 'reconnecting' : 'connecting'
    projection.emitProjection()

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
      log('warn', 'cluster.dial.construct_failed', {
        nodeId: peer.nodeId,
        endpoint: parsed.endpoint,
        reason: err instanceof Error ? err.message : String(err),
      })
      fsm.scheduleReconnect(peer)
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
      log('warn', 'cluster.outbound.handshake_timeout', { nodeId: peer.nodeId })
      fsm.closeOutboundAttempt(attempt, 1008, 'handshake-timeout', false)
    }, timings.handshakeTimeoutMs)

    const failOutboundFatal = (code: ClusterErrorCode, sendError = true): void => {
      fatalErrorCode = code
      if (sendError && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ t: 'error', code }))
        } catch {
          // ignore
        }
      }
      fsm.closeOutboundAttempt(attempt, 1008, code)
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
      fsm.handleAuthenticatedWireMessage(peer, activeWrapper, msg, () => {
        attempt.superseded = true
      })
    }

    const handleChallenge = (msg: ClusterWireMessage): void => {
      if (msg.t !== 'challenge') {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }
      if (Buffer.from(msg.nonce, 'base64url').byteLength !== 32) {
        failOutboundFatal('PROTOCOL_ERROR')
        return
      }
      if (state.network.identity === undefined || state.selfNodeId === undefined) {
        fsm.closeOutboundAttempt(attempt, 1011, 'store-unavailable', false)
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
          publicKey: state.network.identity.publicKey,
          name: options.name,
          softwareVersion: options.softwareVersion,
          accessKey: attempt.expectedAccessKey,
        },
        state.network.identity.privateKey,
      )
      const hello: ClusterWireMessage = {
        t: 'hello',
        protocol: CLUSTER_PROTOCOL,
        role: 'peer',
        expectedNodeId: peer.nodeId,
        publicKey: state.network.identity.publicKey,
        certificate: state.network.identity.certificate,
        name: options.name,
        softwareVersion: options.softwareVersion,
        accessKey: attempt.expectedAccessKey,
        signature,
      }
      try {
        ws.send(JSON.stringify(hello))
      } catch {
        fsm.closeOutboundAttempt(attempt, 1011, 'hello-send-failed', false)
      }
    }

    const handleWelcomeOrError = (msg: ClusterWireMessage): void => {
      if (msg.t === 'error') {
        if (msg.code === 'DUPLICATE_CONNECTION') {
          attempt.superseded = true
          fsm.closeOutboundAttempt(attempt, 1000, 'duplicate-connection', false)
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
        fsm.closeOutboundAttempt(attempt, 1011, msg.code, false)
        return
      }

      if (msg.t !== 'welcome' || attempt.nonce === undefined || state.selfNodeId === undefined) {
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
          expectedNodeId: state.selfNodeId,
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
      const capturedSelfId = state.selfNodeId
      const capturedEpoch = state.mutationEpoch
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
          state.closed ||
          state.mutationEpoch !== capturedEpoch ||
          ws.readyState !== WebSocket.OPEN
        ) {
          attempt.pendingPostWelcome.length = 0
          if (state.mutationEpoch !== capturedEpoch && !attempt.aborted) {
            const thisPeerRemoved = (state.removedPeerEpochs.get(peer.nodeId) ?? 0) > capturedEpoch
            fsm.closeOutboundAttempt(attempt, 1000, 'mutation-superseded', thisPeerRemoved)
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
            fsm.closeOutboundAttempt(attempt, 1011, 'commit-failed', false)
          }
          return
        }

        if (!state.peers.has(peer.nodeId)) {
          attempt.pendingPostWelcome.length = 0
          fsm.closeOutboundAttempt(attempt, 1000, 'peer-removed')
          return
        }

        if (attempt.handshakeTimer !== undefined) {
          clearTimeout(attempt.handshakeTimer)
          attempt.handshakeTimer = undefined
        }
        attempt.authenticated = true
        peer.record = committed.peer
        state.network = {
          ...state.network,
          peers: {
            ...state.network.peers,
            [peer.nodeId]: committed.peer,
          },
        }
        if (peer.outboundAttempt === attempt) {
          peer.outboundAttempt = undefined
        }

        const conn = createOutboundActiveConnection(ws, attempt.connId, capturedSelfId, timings, log)
        activeWrapper = conn
        fsm.attachAuthenticatedConnection(peer, conn)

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
    }

    ws.addEventListener('error', (event) => {
      if (attempt.aborted || attempt.superseded || attempt.transientClose) return
      if (isTlsFailure(event)) {
        tlsFailed = true
        log('warn', 'cluster.outbound.tls_failed', {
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
          fsm.closeOutboundAttempt(attempt, 1000, 'duplicate-connection', false)
          return
        }
        if (attempt.pendingPostWelcome.length >= MAX_PENDING_POST_WELCOME_FRAMES) {
          fsm.closeOutboundAttempt(attempt, 1011, 'post-welcome-buffer-overflow', false)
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
        handleChallenge(msg)
        return
      }
      handleWelcomeOrError(msg)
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
          fsm.stopHeartbeat(activeWrapper)
          return
        }
        fsm.handleActiveDisconnect(peer, activeWrapper)
        return
      }

      if (state.closed || state.peers.get(peer.nodeId) !== peer || peer.activeConn !== undefined) {
        return
      }

      if (tlsFailed) {
        peer.state = 'attention'
        peer.lastError = 'TLS_VERIFICATION_FAILED'
        projection.emitProjection()
        return
      }

      if (fatalErrorCode !== undefined) {
        peer.state = 'attention'
        peer.lastError = fatalErrorCode
        projection.emitProjection()
        return
      }

      if (attempt.aborted && !attempt.superseded) {
        if (peer.record.target?.enabled !== true) {
          peer.state = 'offline'
          projection.emitProjection()
        }
        return
      }

      if (peer.record.target?.enabled === true) {
        if (!attempt.superseded || peer.reconnectTimer === undefined) {
          fsm.scheduleReconnect(peer)
        }
      } else {
        peer.state = 'offline'
        projection.emitProjection()
      }
    })
  }

  return { dialPeer }
}
