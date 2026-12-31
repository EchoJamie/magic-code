/**
 * 引擎集群互联与热插拔运行时服务入口。
 *
 * - 单固定端口 `Bun.serve` WSS 监听器（路径 `/magic/cluster`，子协议 `magic-cluster.v1`），
 *   监听失败不回退到随机端口，记录 `listenError` 且保持出站连接可用；
 * - 出站 `new WebSocket` 强制 TLS 证书钉扎（`ca` + `serverName` + `rejectUnauthorized: true`），
 *   证书不匹配在 TLS 握手阶段即拒绝，绝不外泄 `hello` 或 `accessKey`；
 * - 双向质询签名握手 + 幂等配对 + 五态热插拔状态机 + 同对端双拨确定性去重。
 *
 * 子模块按职责拆分在 `./cluster/` 下，本文件仅负责状态装配与公开服务门面。
 */

import { CLUSTER_PROTOCOL, type ClusterNodeSummary } from '@magic/protocol'
import { defaultClusterNetworkFile } from '../state/index.ts'
import { createClusterActionHandler } from './cluster/actions.ts'
import { createInboundListener } from './cluster/inbound.ts'
import { createNearbyPairingController } from './cluster/nearby-pairing.ts'
import { createOutboundDialer } from './cluster/outbound.ts'
import { createPeerFsm } from './cluster/peer-fsm.ts'
import { createProjectionHub } from './cluster/projection.ts'
import { createClusterReconciler } from './cluster/reconcile.ts'
import {
  resolveClusterTimings,
  type ClusterLogFn,
  type ClusterService,
  type ClusterServiceOptions,
  type ClusterSharedState,
} from './cluster/types.ts'

export type {
  ClusterActionOutcome,
  ClusterSendPriority,
  ClusterService,
  ClusterServiceOptions,
  ClusterServiceTimings,
} from './cluster/types.ts'

export function createClusterService(options: ClusterServiceOptions): ClusterService {
  const timings = resolveClusterTimings(options.timings)
  const dataLocation = options.dataLocation ?? options.magic.base

  const state: ClusterSharedState = {
    network: defaultClusterNetworkFile(),
    selfNodeId: undefined,
    lastReconciledStamp: undefined,
    listening: false,
    listenError: undefined,
    nearbyEnabled: false,
    nearbyHostName: options.name,
    nearbyListening: false,
    nearbyRequest: undefined,
    started: false,
    closed: false,
    mutationEpoch: 0,
    pairingResetEpoch: 0,
    removedPeerEpochs: new Map(),
    peers: new Map(),
  }

  let opQueue: Promise<void> = Promise.resolve()
  let wakeWatchTimer: ReturnType<typeof setInterval> | undefined
  let lastWakeTickAt = timings.now()

  const log: ClusterLogFn = (level, event, fields) => {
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
    if (state.selfNodeId === undefined) {
      throw new Error('本机节点身份尚未初始化')
    }
    return {
      nodeId: state.selfNodeId,
      name: options.name,
      dataLocation,
      softwareVersion: options.softwareVersion,
      clusterProtocol: CLUSTER_PROTOCOL,
    }
  }

  const projection = createProjectionHub(state)

  // peer-fsm 仅在重连定时器回调中触发 outbound.dialPeer，通过延迟间接引用保持模块零环依赖。
  const fsm = createPeerFsm({
    state,
    timings,
    log,
    buildSelfSummary,
    projection,
    dialPeer: (peer, isRetry) => outbound.dialPeer(peer, isRetry),
  })

  const outbound = createOutboundDialer({
    state,
    options,
    timings,
    log,
    fsm,
    projection,
  })

  const nearbyPairing = createNearbyPairingController({
    magic: options.magic,
    defaultHostName: options.name,
    getNodeId: () => state.selfNodeId,
    getListenPort: () => state.network.listen.port,
    isEnabled: () => state.nearbyEnabled,
    setEnabled: (enabled, hostName) => {
      state.nearbyEnabled = enabled
      state.nearbyHostName = hostName
    },
    getHostName: () => state.nearbyHostName,
    setRequest: (request) => {
      state.nearbyRequest = request
    },
    onStateChanged: () => projection.emitProjection(),
  })

  const inbound = createInboundListener({
    state,
    options,
    timings,
    log,
    fsm,
    nearbyPairing,
  })

  const reconciler = createClusterReconciler({
    state,
    options,
    fsm,
    outbound,
    inbound,
    projection,
  })

  const actions = createClusterActionHandler({
    state,
    options,
    fsm,
    inbound,
    reconciler,
    projection,
    nearbyPairing,
  })

  const triggerWakeReconnect = (): void => {
    if (state.closed) return
    void enqueueOp(() => reconciler.wakeReconnect())
  }

  return {
    async start() {
      if (state.closed) return
      state.started = true
      lastWakeTickAt = timings.now()
      if (
        wakeWatchTimer === undefined &&
        timings.wakeWatchIntervalMs > 0 &&
        timings.wakeJumpThresholdMs > 0
      ) {
        wakeWatchTimer = setInterval(() => {
          if (state.closed) return
          const current = timings.now()
          const delta = current - lastWakeTickAt
          lastWakeTickAt = current
          if (delta > timings.wakeJumpThresholdMs) {
            log('info', 'cluster.wake.detected', { jumpMs: delta })
            triggerWakeReconnect()
          }
        }, timings.wakeWatchIntervalMs)
        wakeWatchTimer.unref?.()
      }
      await enqueueOp(() => reconciler.reconcile())
    },

    async reload() {
      if (state.closed) return
      await enqueueOp(() => reconciler.reconcile({ skipIfUnchanged: true }))
    },

    getProjection() {
      return projection.buildProjection()
    },

    getSelfNodeId() {
      return state.selfNodeId
    },

    getPeer(nodeId) {
      return projection.buildProjection().peers.find((p) => p.nodeId === nodeId)
    },

    getPeerConnEpoch(nodeId) {
      return state.peers.get(nodeId)?.connEpoch ?? 0
    },

    subscribe(listener) {
      return projection.subscribe(listener)
    },

    sendToPeer(nodeId, msg, priority) {
      if (state.closed) return false
      const peer = state.peers.get(nodeId)
      if (
        peer === undefined ||
        peer.state !== 'online' ||
        peer.activeConn === undefined ||
        peer.activeConn.closed
      ) {
        return false
      }
      return peer.activeConn.send(msg, priority)
    },

    waitForPeerCapacity(nodeId, neededBytes, priority, timeoutMs) {
      if (state.closed) return Promise.resolve(false)
      const peer = state.peers.get(nodeId)
      if (
        peer === undefined ||
        peer.state !== 'online' ||
        peer.activeConn === undefined ||
        peer.activeConn.closed
      ) {
        return Promise.resolve(false)
      }
      return peer.activeConn.waitCapacity(neededBytes, priority, timeoutMs)
    },

    onPeerMessage(listener) {
      return projection.onPeerMessage(listener)
    },

    onPeerState(listener) {
      return projection.onPeerState(listener)
    },

    onPeerConnectionReplaced(listener) {
      return projection.onPeerConnectionReplaced(listener)
    },

    async reconnectNow(nodeId) {
      if (state.closed) return
      await enqueueOp(async () => {
        await reconciler.reconnectPeers(nodeId)
      })
    },

    async applyAction(action) {
      if (state.closed) {
        return { ok: false, error: '集群服务已关闭', projection: projection.buildProjection() }
      }
      return enqueueOp(() => actions.applyAction(action))
    },

    async close() {
      if (state.closed) return
      state.closed = true
      if (wakeWatchTimer !== undefined) {
        clearInterval(wakeWatchTimer)
        wakeWatchTimer = undefined
      }

      for (const peer of state.peers.values()) {
        fsm.closeAllPeerConns(peer, 'service-closed')
      }
      projection.emitOfflineAndReset()
      state.removedPeerEpochs.clear()
      state.peers.clear()

      inbound.dropAllInbound(1001, 'service-closed')
      await inbound.stop()
      projection.clearListeners()
    },
  }
}
