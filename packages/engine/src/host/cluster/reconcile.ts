/**
 * 磁盘 `network.json` 状态对账、休眠唤醒恢复与手动重连协调。
 */

import type { ClusterNodeId } from '@magic/protocol'
import { loadNetworkFile } from '../../state/index.ts'
import type {
  ClusterInboundListener,
  ClusterOutboundDialer,
  ClusterPeerFsm,
  ClusterProjectionHub,
  ClusterReconciler,
  ClusterServiceOptions,
  ClusterSharedState,
} from './types.ts'

export type ClusterReconcilerDeps = {
  readonly state: ClusterSharedState
  readonly options: ClusterServiceOptions
  readonly fsm: ClusterPeerFsm
  readonly outbound: ClusterOutboundDialer
  readonly inbound: ClusterInboundListener
  readonly projection: Pick<ClusterProjectionHub, 'emitProjection'>
}

export function createClusterReconciler(deps: ClusterReconcilerDeps): ClusterReconciler {
  const { state, options, fsm, outbound, inbound, projection } = deps

  const reconcile = async (opts?: {
    readonly clearAttentionFor?: ClusterNodeId
    readonly skipIfUnchanged?: boolean
  }): Promise<void> => {
    if (state.closed) return
    const loaded = loadNetworkFile(options.magic)
    if (!loaded.ok) {
      state.lastReconciledStamp = undefined
      await inbound.stop()
      state.listenError = loaded.error
      for (const peer of state.peers.values()) {
        fsm.closeAllPeerConns(peer, 'store-corrupted')
        peer.state = 'attention'
        peer.lastError = 'STORE_UNAVAILABLE'
      }
      projection.emitProjection()
      return
    }

    if (
      opts?.skipIfUnchanged === true &&
      state.lastReconciledStamp !== undefined &&
      loaded.stamp === state.lastReconciledStamp
    ) {
      return
    }
    state.lastReconciledStamp = loaded.stamp
    const previousAccessKey = state.network.identity?.accessKey
    state.network = loaded.network
    state.selfNodeId = loaded.nodeId
    inbound.revokeMissingCompanions()

    // 若本机 accessKey 被轮换（如外部或内部触发了 pairing.reset），立刻断掉所有历史连接（含在途入站握手）
    const accessKeyRotated =
      previousAccessKey !== undefined &&
      state.network.identity?.accessKey !== undefined &&
      previousAccessKey !== state.network.identity.accessKey

    if (accessKeyRotated) {
      state.mutationEpoch += 1
      state.pairingResetEpoch += 1
      inbound.dropAllInbound(1000, 'pairing-reset')
    }

    await inbound.sync()

    const nextIds = new Set(Object.keys(state.network.peers))
    for (const [nodeId, existing] of state.peers.entries()) {
      if (!nextIds.has(nodeId)) {
        state.mutationEpoch += 1
        state.removedPeerEpochs.set(nodeId, state.mutationEpoch)
        fsm.closeAllPeerConns(existing, 'peer-removed')
        state.peers.delete(nodeId)
      }
    }

    for (const [nodeId, record] of Object.entries(state.network.peers)) {
      const prevRecord = state.peers.get(nodeId)?.record
      const runtime = fsm.ensurePeerRuntime(nodeId, record)

      const endpointChanged =
        prevRecord !== undefined && prevRecord.target?.endpoint !== record.target?.endpoint
      const inviteChanged =
        prevRecord !== undefined && prevRecord.pendingAccessKey !== record.pendingAccessKey
      const pairingRevoked =
        (prevRecord !== undefined && prevRecord.paired && !record.paired) || accessKeyRotated

      if (pairingRevoked) {
        fsm.closeAllPeerConns(runtime, 'pairing-reset')
        runtime.summary = undefined
        runtime.state = 'offline'
        runtime.lastError = undefined
        runtime.backoffIndex = 0
      }

      if (opts?.clearAttentionFor === nodeId || endpointChanged || inviteChanged) {
        fsm.clearReconnectTimer(runtime)
        if (runtime.state === 'attention') {
          runtime.state = 'offline'
          runtime.lastError = undefined
        }
        runtime.backoffIndex = 0
        if (endpointChanged) {
          if (runtime.outboundAttempt !== undefined) {
            const attempt = runtime.outboundAttempt
            runtime.outboundAttempt = undefined
            fsm.closeOutboundAttempt(attempt, 1000, 'endpoint-updated')
          }
          if (runtime.activeConn?.direction === 'outbound') {
            fsm.closeActiveConn(runtime, 1000, 'endpoint-updated')
          }
          if (runtime.activeConn === undefined) {
            runtime.state = 'offline'
          }
        }
      }

      if (record.target?.enabled !== true) {
        fsm.clearReconnectTimer(runtime)
        if (runtime.outboundAttempt !== undefined) {
          const attempt = runtime.outboundAttempt
          runtime.outboundAttempt = undefined
          fsm.closeOutboundAttempt(attempt, 1000, 'target-disabled')
        }
        if (runtime.activeConn?.direction === 'outbound') {
          fsm.closeActiveConn(runtime, 1000, 'target-disabled')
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
        void outbound.dialPeer(runtime, false)
      }
    }

    projection.emitProjection()
  }

  const reconnectPeers = async (nodeId?: ClusterNodeId): Promise<{ readonly found: boolean }> => {
    const targets =
      nodeId !== undefined
        ? (() => {
            const p = state.peers.get(nodeId)
            return p === undefined ? [] : [p]
          })()
        : Array.from(state.peers.values())

    if (nodeId !== undefined && targets.length === 0) {
      return { found: false }
    }

    for (const peer of targets) {
      if (peer.activeConn !== undefined && !peer.activeConn.closed) {
        fsm.sendHeartbeatPing(peer, peer.activeConn)
        continue
      }
      if (peer.record.target?.enabled !== true) continue
      fsm.clearReconnectTimer(peer)
      peer.backoffIndex = 0
      if (peer.state === 'attention') {
        peer.state = 'offline'
        peer.lastError = undefined
      }
      await outbound.dialPeer(peer, false)
    }

    return { found: true }
  }

  const wakeReconnect = async (): Promise<void> => {
    if (state.closed) return
    for (const peer of state.peers.values()) {
      if (peer.activeConn !== undefined && !peer.activeConn.closed) {
        fsm.sendHeartbeatPing(peer, peer.activeConn)
        continue
      }
      if (peer.record.target?.enabled !== true) continue
      if (peer.outboundAttempt !== undefined) continue
      if (peer.state === 'attention') continue
      if (peer.reconnectTimer === undefined && peer.state !== 'reconnecting') continue
      fsm.clearReconnectTimer(peer)
      peer.backoffIndex = 0
      await outbound.dialPeer(peer, false)
    }
  }

  return {
    reconcile,
    reconnectPeers,
    wakeReconnect,
  }
}
