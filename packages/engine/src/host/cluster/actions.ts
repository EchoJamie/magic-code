/**
 * 集群管理动作（`ClusterAction`）的持久化、竞态代次推进与对账派发。
 */

import type { ClusterAction } from '@magic/protocol'
import {
  exportClusterInvite,
  importClusterInvite,
  removeClusterPeer,
  resetClusterPairing,
  setClusterListen,
  setClusterPeerEnabled,
  updateClusterPeerEndpoint,
  updateCompanionPairing,
} from '../../state/index.ts'
import type { NearbyPairingController } from './nearby-pairing.ts'
import type {
  ClusterActionOutcome,
  ClusterInboundListener,
  ClusterPeerFsm,
  ClusterProjectionHub,
  ClusterReconciler,
  ClusterServiceOptions,
  ClusterSharedState,
} from './types.ts'

export type ClusterActionHandlerDeps = {
  readonly state: ClusterSharedState
  readonly options: ClusterServiceOptions
  readonly fsm: ClusterPeerFsm
  readonly inbound: ClusterInboundListener
  readonly reconciler: ClusterReconciler
  readonly projection: Pick<ClusterProjectionHub, 'buildProjection'>
  readonly nearbyPairing?: NearbyPairingController
}

export function createClusterActionHandler(deps: ClusterActionHandlerDeps): {
  applyAction(action: ClusterAction): Promise<ClusterActionOutcome>
} {
  const { state, options, fsm, inbound, reconciler, projection, nearbyPairing } = deps

  return {
    async applyAction(action) {
      switch (action.type) {
        case 'companion.issue':
        case 'companion.revoke': {
          const res = await updateCompanionPairing(options.magic, action)
          if (res.ok && state.started) await reconciler.reconcile()
          return { ...res, projection: projection.buildProjection() }
        }
        case 'nearby.configure': {
          if (!nearbyPairing) {
            return { ok: false, error: '当前服务不支持近场配对', projection: projection.buildProjection() }
          }
          nearbyPairing.configure(action.enabled, action.hostName)
          await inbound.syncNearbyAdvertisement()
          return { ok: true, projection: projection.buildProjection() }
        }
        case 'nearby.approve': {
          if (!nearbyPairing) {
            return { ok: false, error: '当前服务不支持近场配对', projection: projection.buildProjection() }
          }
          const res = await nearbyPairing.approve(action.requestId, action.endpoints)
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile()
          return { ok: true, encodedInvite: res.encodedInvite, projection: projection.buildProjection() }
        }
        case 'nearby.reject': {
          if (!nearbyPairing) {
            return { ok: false, error: '当前服务不支持近场配对', projection: projection.buildProjection() }
          }
          const res = nearbyPairing.reject(action.requestId, action.reason)
          return res.ok
            ? { ok: true, projection: projection.buildProjection() }
            : { ok: false, error: res.error, projection: projection.buildProjection() }
        }
        case 'listen.set': {
          const res = await setClusterListen(options.magic, {
            enabled: action.enabled,
            ...(action.host === undefined ? {} : { host: action.host }),
            ...(action.port === undefined ? {} : { port: action.port }),
          })
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile()
          if (action.enabled && state.started && state.listenError !== undefined) {
            return { ok: false, error: state.listenError, projection: projection.buildProjection() }
          }
          return {
            ok: true,
            projection: projection.buildProjection(),
          }
        }
        case 'invite.export': {
          const res = await exportClusterInvite(options.magic, action.suggestedEndpoint)
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile()
          return {
            ok: true,
            invite: res.invite,
            encodedInvite: res.encoded,
            projection: projection.buildProjection(),
          }
        }
        case 'invite.import': {
          const res = await importClusterInvite(options.magic, {
            invite: action.invite,
            ...(action.endpoint === undefined ? {} : { endpoint: action.endpoint }),
            ...(action.label === undefined ? {} : { label: action.label }),
          })
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile({ clearAttentionFor: res.nodeId })
          return {
            ok: true,
            nodeId: res.nodeId,
            projection: projection.buildProjection(),
          }
        }
        case 'peer.endpoint': {
          const res = await updateClusterPeerEndpoint(options.magic, {
            nodeId: action.nodeId,
            endpoint: action.endpoint,
            ...(action.label === undefined ? {} : { label: action.label }),
          })
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile({ clearAttentionFor: action.nodeId })
          return { ok: true, projection: projection.buildProjection() }
        }
        case 'peer.enabled': {
          const res = await setClusterPeerEnabled(options.magic, {
            nodeId: action.nodeId,
            enabled: action.enabled,
          })
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile({ clearAttentionFor: action.nodeId })
          return { ok: true, projection: projection.buildProjection() }
        }
        case 'peer.remove': {
          state.mutationEpoch += 1
          state.removedPeerEpochs.set(action.nodeId, state.mutationEpoch)
          const res = await removeClusterPeer(options.magic, action.nodeId)
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile()
          return { ok: true, projection: projection.buildProjection() }
        }
        case 'pairing.reset': {
          state.mutationEpoch += 1
          state.pairingResetEpoch += 1
          for (const peer of state.peers.values()) {
            fsm.closeAllPeerConns(peer, 'pairing-reset')
            peer.summary = undefined
            peer.state = 'offline'
            peer.lastError = undefined
          }
          inbound.dropAllInbound(1000, 'pairing-reset')

          const res = await resetClusterPairing(options.magic)
          if (!res.ok) {
            return { ok: false, error: res.error, projection: projection.buildProjection() }
          }
          if (state.started) await reconciler.reconcile()
          return { ok: true, projection: projection.buildProjection() }
        }
        case 'reconnect': {
          const { found } = await reconciler.reconnectPeers(action.nodeId)
          if (!found) {
            return {
              ok: false,
              error: '未找到指定节点',
              projection: projection.buildProjection(),
            }
          }
          return { ok: true, projection: projection.buildProjection() }
        }
      }
    },
  }
}
