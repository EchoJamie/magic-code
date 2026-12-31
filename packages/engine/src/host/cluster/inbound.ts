/**
 * 集群入站 WSS 监听器（`/magic/cluster` 与 `/magic/companion`）、
 * 未认证连接限额、双向质询签名握手与 Bonjour 服务广播。
 */

import { randomBytes } from 'node:crypto'
import type { Server, ServerWebSocket } from 'bun'
import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_MAX_SEND_BACKLOG_BYTES,
  CLUSTER_MAX_UNAUTH_INBOUND,
  CLUSTER_PATH,
  CLUSTER_PROTOCOL,
  COMPANION_PATH,
  NATIVE_PROTOCOL,
  NEARBY_PAIR_PATH,
  decodeClusterWireMessage,
  type ClusterErrorCode,
  type ClusterNodeId,
  type ClusterWireMessage,
} from '@magic/protocol'
import {
  certificatePemOf,
  clusterNodeIdOfPublicKeyB64u,
  commitInboundPairing,
  companionDeviceId,
  ensureClusterIdentity,
  privateKeyPemOf,
  signClusterHandshake,
  verifyClusterCertificate,
  verifyClusterHandshake,
} from '../../state/index.ts'
import { createCompanionSocket, type CompanionSocketHandle } from './companion.ts'
import { createFrameSender } from './frame-sender.ts'
import { NEARBY_PAIRING_SERVICE_TYPE, type NearbyPairingController } from './nearby-pairing.ts'
import {
  formatListenError,
  rawByteLength,
  rawToText,
  type ActiveConnection,
  type ClusterInboundListener,
  type ClusterLogFn,
  type ClusterPeerFsm,
  type ClusterResolvedTimings,
  type ClusterServiceOptions,
  type ClusterSharedState,
  type InboundConnection,
  type InboundSocketData,
} from './types.ts'

export type InboundListenerDeps = {
  readonly state: ClusterSharedState
  readonly options: ClusterServiceOptions
  readonly timings: ClusterResolvedTimings
  readonly log: ClusterLogFn
  readonly fsm: ClusterPeerFsm
  readonly nearbyPairing?: NearbyPairingController
}

export function buildBonjourAdvertisementArgs(
  name: string,
  port: number,
  nodeId?: string,
): string[] {
  return [
    '/usr/bin/dns-sd',
    '-R',
    name,
    '_magiccode._tcp',
    'local',
    String(port),
    ...(nodeId ? [`node=${nodeId}`] : []),
    `v=${NATIVE_PROTOCOL}`,
  ]
}

export function buildNearbyBonjourAdvertisementArgs(
  name: string,
  port: number,
  nodeId: string,
): string[] {
  return [
    '/usr/bin/dns-sd',
    '-R',
    name,
    NEARBY_PAIRING_SERVICE_TYPE,
    'local',
    String(port),
    `node=${nodeId}`,
    `name=${name}`,
    'v=2',
    `port=${port}`,
  ]
}

function createInboundActiveConnection(
  ws: ServerWebSocket<InboundSocketData>,
  conn: InboundConnection,
  peerNodeId: ClusterNodeId,
  timings: ClusterResolvedTimings,
  log: ClusterLogFn,
): ActiveConnection {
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
    now: timings.now,
    slowConsumerGraceMs: timings.slowConsumerGraceMs,
    log,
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
  return wrapper
}

export function createInboundListener(deps: InboundListenerDeps): ClusterInboundListener {
  const { state, options, timings, log, fsm, nearbyPairing } = deps

  let server: Server<InboundSocketData> | undefined
  let advertisement: Bun.Subprocess | undefined
  let nearbyAdvertisement: Bun.Subprocess | undefined
  let nearbyAdvertisementKey: string | undefined
  let activeListenSignature: string | undefined
  let nextInboundConnId = 1

  const inboundConns = new Map<number, InboundConnection>()
  const inboundWrappers = new Map<number, ActiveConnection>()
  const companions = new Map<ServerWebSocket<InboundSocketData>, CompanionSocketHandle>()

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

  const dropAllInbound = (code: number, reason: string): void => {
    for (const conn of inboundConns.values()) {
      if (conn.handshakeTimer !== undefined) {
        clearTimeout(conn.handshakeTimer)
        conn.handshakeTimer = undefined
      }
      conn.closed = true
      try {
        conn.ws.close(code, reason)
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

  const revokeMissingCompanions = (): void => {
    for (const ws of companions.keys()) {
      if (!state.network.companions?.some((device) => device.id === ws.data.deviceId)) {
        ws.close(1008, 'revoked')
      }
    }
  }

  const handleHttpUpgrade = (req: Request, srv: Server<InboundSocketData>): Response | undefined => {
    const url = new URL(req.url)
    if (url.pathname === NEARBY_PAIR_PATH && options.acceptCompanion && nearbyPairing) {
      if (!nearbyPairing.isEnabled()) {
        return new Response('Nearby Pairing Disabled', { status: 403 })
      }
      if (srv.upgrade(req, { data: { connId: nextInboundConnId++, kind: 'nearby-pair' } })) return undefined
      return new Response('Upgrade Failed', { status: 400 })
    }
    if (url.pathname === COMPANION_PATH && options.acceptCompanion) {
      const token = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]
      const deviceId = token && companionDeviceId(token)
      if (!deviceId || !state.network.companions?.some((device) => device.id === deviceId)) {
        return new Response('Unauthorized', { status: 401 })
      }
      if (srv.upgrade(req, { data: { connId: nextInboundConnId++, deviceId } })) return undefined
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
  }

  const handleUnauthenticatedHello = (
    ws: ServerWebSocket<InboundSocketData>,
    conn: InboundConnection,
    msg: ClusterWireMessage,
  ): void => {
    if (conn.authenticating || conn.nonceUsed || msg.t !== 'hello') {
      sendInboundErrorAndClose(ws, conn, 'PROTOCOL_ERROR')
      return
    }
    conn.nonceUsed = true

    if (state.network.identity === undefined || state.selfNodeId === undefined) {
      sendInboundErrorAndClose(ws, conn, 'STORE_UNAVAILABLE')
      return
    }
    if (msg.expectedNodeId !== state.selfNodeId) {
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

    if (peerNodeId === state.selfNodeId) {
      sendInboundErrorAndClose(ws, conn, 'SELF_CONNECTION')
      return
    }

    const certCheck = verifyClusterCertificate(msg.certificate, msg.publicKey, peerNodeId)
    if (!certCheck.ok) {
      sendInboundErrorAndClose(ws, conn, 'IDENTITY_MISMATCH')
      return
    }

    const sigOk = verifyClusterHandshake(
      {
        direction: 'hello',
        nonce: conn.nonce,
        expectedNodeId: state.selfNodeId,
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
    const capturedSelfId = state.selfNodeId
    const capturedAccessKey = state.network.identity.accessKey
    const capturedEpoch = state.mutationEpoch
    const capturedPairingResetEpoch = state.pairingResetEpoch
    void commitInboundPairing(options.magic, {
      nodeId: peerNodeId,
      publicKey: msg.publicKey,
      certificate: certCheck.certificatePem,
      name: msg.name,
      expectedAccessKey: msg.accessKey,
    }).then((committed) => {
      conn.authenticating = false
      if (conn.closed || state.closed) return

      if (state.pairingResetEpoch !== capturedPairingResetEpoch) {
        sendInboundErrorAndClose(ws, conn, 'AUTH_FAILED')
        return
      }

      if (state.mutationEpoch !== capturedEpoch) {
        const thisPeerRemoved = (state.removedPeerEpochs.get(peerNodeId) ?? 0) > capturedEpoch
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
        state.network.identity === undefined ||
        state.selfNodeId !== capturedSelfId ||
        state.network.identity.accessKey !== capturedAccessKey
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
          publicKey: state.network.identity.publicKey,
          name: options.name,
          softwareVersion: options.softwareVersion,
          accessKey: null,
        },
        state.network.identity.privateKey,
      )

      const welcome: ClusterWireMessage = {
        t: 'welcome',
        protocol: CLUSTER_PROTOCOL,
        nodeId: capturedSelfId,
        publicKey: state.network.identity.publicKey,
        certificate: state.network.identity.certificate,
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

      state.network = {
        ...state.network,
        peers: {
          ...state.network.peers,
          [peerNodeId]: committed.peer,
        },
      }
      const peerRuntime = fsm.ensurePeerRuntime(peerNodeId, committed.peer)
      const wrapper = createInboundActiveConnection(ws, conn, peerNodeId, timings, log)
      inboundWrappers.set(conn.connId, wrapper)
      fsm.attachAuthenticatedConnection(peerRuntime, wrapper)
    })
  }

  const stopNearbyAdvertisement = async (): Promise<void> => {
    if (nearbyAdvertisement) {
      const child = nearbyAdvertisement
      nearbyAdvertisement = undefined
      child.kill()
      await child.exited
    }
    nearbyAdvertisementKey = undefined
    state.nearbyListening = false
  }

  const syncNearbyAdvertisement = async (): Promise<void> => {
    const listen = state.network.listen
    const canPair =
      !state.closed &&
      state.listening &&
      options.acceptCompanion !== undefined &&
      nearbyPairing !== undefined &&
      nearbyPairing.isEnabled() &&
      state.selfNodeId !== undefined
    if (!canPair) {
      await stopNearbyAdvertisement()
      return
    }
    const hostName = nearbyPairing.getHostName()
    const shouldAdvertise =
      process.platform === 'darwin' && !['localhost', '127.0.0.1', '::1'].includes(listen.host)
    if (!shouldAdvertise) {
      await stopNearbyAdvertisement()
      state.nearbyListening = true
      return
    }
    const nextKey = `${hostName}:${listen.port}:${state.selfNodeId}`
    if (nearbyAdvertisement !== undefined && nearbyAdvertisementKey === nextKey) {
      state.nearbyListening = true
      return
    }
    await stopNearbyAdvertisement()
    nearbyAdvertisement = Bun.spawn(
      buildNearbyBonjourAdvertisementArgs(hostName, listen.port, state.selfNodeId!),
      {
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )
    nearbyAdvertisementKey = nextKey
    state.nearbyListening = true
  }

  const stop = async (): Promise<void> => {
    await stopNearbyAdvertisement()
    nearbyPairing?.closeAll('listener-stopped')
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
        const peerRuntime = conn.peerNodeId !== undefined ? state.peers.get(conn.peerNodeId) : undefined
        if (peerRuntime !== undefined) {
          fsm.handleActiveDisconnect(peerRuntime, wrapper)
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
      state.listening = false
      await current.stop(true)
    } else {
      state.listening = false
    }
  }

  const sync = async (): Promise<void> => {
    if (state.closed) return
    const listen = state.network.listen
    if (!listen.enabled) {
      await stop()
      state.listenError = undefined
      return
    }

    if (state.network.identity === undefined || state.selfNodeId === undefined) {
      const ensured = await ensureClusterIdentity(options.magic)
      if (!ensured.ok) {
        await stop()
        state.listenError = ensured.error
        return
      }
      state.network = ensured.network
      state.selfNodeId = ensured.nodeId
    }

    const identity = state.network.identity
    if (identity === undefined || state.selfNodeId === undefined) {
      await stop()
      state.listenError = '本机集群身份尚未初始化'
      return
    }

    const signature = `${listen.host}:${listen.port}:${identity.certificate}`
    if (server !== undefined && activeListenSignature === signature && state.listening) {
      await syncNearbyAdvertisement()
      return
    }

    await stop()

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
        fetch: handleHttpUpgrade,
        websocket: {
          maxPayloadLength: CLUSTER_BUSINESS_MAX_FRAME_BYTES,
          backpressureLimit: CLUSTER_MAX_SEND_BACKLOG_BYTES,
          closeOnBackpressureLimit: false,
          drain(ws) {
            inboundWrappers.get(ws.data.connId)?.drain()
          },
          open(ws) {
            if (state.closed) {
              ws.close(1001, 'service-closed')
              return
            }
            if (ws.data.kind === 'nearby-pair') {
              nearbyPairing?.onOpen(ws)
              return
            }
            if (ws.data.deviceId !== undefined) {
              const socket = createCompanionSocket(options.magic, ws)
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
              log('warn', 'cluster.inbound.handshake_timeout', { connId: conn.connId })
              conn.closed = true
              try {
                ws.close(1008, 'handshake-timeout')
              } catch {
                // ignore
              }
            }, timings.handshakeTimeoutMs)

            try {
              ws.send(JSON.stringify({ t: 'challenge', nonce }))
            } catch {
              conn.closed = true
              ws.close(1011, 'challenge-send-failed')
            }
          },
          message(ws, raw) {
            if (ws.data.kind === 'nearby-pair') {
              const text = rawToText(raw)
              nearbyPairing?.onMessage(ws, text ?? '')
              return
            }
            if (ws.data.deviceId !== undefined) {
              companions.get(ws)?.receive(raw.toString())
              return
            }
            const conn = inboundConns.get(ws.data.connId)
            if (conn === undefined || conn.closed) return

            if (
              rawByteLength(raw) >
              (conn.authenticated ? CLUSTER_BUSINESS_MAX_FRAME_BYTES : CLUSTER_HANDSHAKE_MAX_FRAME_BYTES)
            ) {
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
              handleUnauthenticatedHello(ws, conn, msg)
              return
            }

            // 已认证入站连接
            const wrapper = inboundWrappers.get(conn.connId)
            const peerRuntime = conn.peerNodeId !== undefined ? state.peers.get(conn.peerNodeId) : undefined
            if (
              wrapper === undefined ||
              peerRuntime === undefined ||
              wrapper.closed ||
              wrapper.superseded ||
              peerRuntime.activeConn !== wrapper
            ) {
              return
            }

            fsm.handleAuthenticatedWireMessage(peerRuntime, wrapper, msg)
          },
          close(ws) {
            if (ws.data.kind === 'nearby-pair') {
              nearbyPairing?.onClose(ws)
              return
            }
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
                conn.peerNodeId !== undefined ? state.peers.get(conn.peerNodeId) : undefined
              if (peerRuntime !== undefined) {
                fsm.handleActiveDisconnect(peerRuntime, wrapper)
              }
            }
          },
        },
      })

      if (
        process.platform === 'darwin' &&
        options.acceptCompanion &&
        !['localhost', '127.0.0.1', '::1'].includes(listen.host)
      ) {
        advertisement = Bun.spawn(
          buildBonjourAdvertisementArgs(options.name, listen.port, state.selfNodeId),
          {
            stdout: 'ignore',
            stderr: 'ignore',
          },
        )
      }
      state.listening = true
      state.listenError = undefined
      activeListenSignature = signature
      await syncNearbyAdvertisement()
      log('info', 'cluster.listener.started', {
        host: listen.host,
        port: listen.port,
        nodeId: state.selfNodeId,
      })
    } catch (err) {
      server = undefined
      state.listening = false
      activeListenSignature = undefined
      state.listenError = formatListenError(err, listen)
      log('error', 'cluster.listener.failed', {
        host: listen.host,
        port: listen.port,
        error: state.listenError,
      })
    }
  }

  return {
    sync,
    syncNearbyAdvertisement,
    stop,
    revokeMissingCompanions,
    dropAllInbound,
  }
}
