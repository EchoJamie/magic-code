/**
 * 集群投影构建、差异派发与事件订阅中心。
 */

import type {
  ClusterNodeId,
  ClusterPeerConnectionState,
  ClusterPeerStatus,
  ClusterProjection,
  ClusterWireMessage,
} from '@magic/protocol'
import type { ClusterProjectionHub, ClusterSharedState } from './types.ts'

export function createProjectionHub(state: ClusterSharedState): ClusterProjectionHub {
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
  let lastProjectionJson = ''

  const buildProjection = (): ClusterProjection => {
    const peerList: ClusterPeerStatus[] = Array.from(state.peers.values())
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
      ...(state.selfNodeId === undefined ? {} : { nodeId: state.selfNodeId }),
      listen: state.network.listen,
      listening: state.listening,
      ...(state.listenError === undefined ? {} : { listenError: state.listenError }),
      ...(state.nearbyListening ? { nearbyListening: true } : {}),
      ...(state.nearbyRequest === undefined ? {} : { nearbyRequest: state.nearbyRequest }),
      peers: peerList,
      companions: state.network.companions?.map(({ id, name }) => ({ id, name })),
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

  const emitProjection = (): void => {
    if (state.closed) return
    const projection = buildProjection()
    const currentById = new Map(projection.peers.map((p) => [p.nodeId, p]))
    const changedPeers: {
      nodeId: ClusterNodeId
      state: ClusterPeerConnectionState
      peer: ClusterPeerStatus
    }[] = []
    const replacedPeers: {
      nodeId: ClusterNodeId
      peer: ClusterPeerStatus
      epoch: number
    }[] = []

    for (const [prevId, prevStatus] of lastEmittedPeers) {
      if (!currentById.has(prevId)) {
        lastEmittedPeers.delete(prevId)
        lastEmittedEpochs.delete(prevId)
        if (prevStatus.state !== 'offline') {
          changedPeers.push({
            nodeId: prevId,
            state: 'offline',
            peer: { ...prevStatus, state: 'offline' },
          })
        }
      }
    }
    for (const status of projection.peers) {
      const prev = lastEmittedPeers.get(status.nodeId)
      const prevEpoch = lastEmittedEpochs.get(status.nodeId) ?? 0
      const currentEpoch = state.peers.get(status.nodeId)?.connEpoch ?? 0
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

  return {
    buildProjection,
    emitProjection,
    dispatchPeerMessage,
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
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
    emitOfflineAndReset() {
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
    },
    clearListeners() {
      subscribers.clear()
      peerMessageListeners.clear()
      peerStateListeners.clear()
      peerConnectionReplacedListeners.clear()
    },
  }
}
