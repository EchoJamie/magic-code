/**
 * 远端节点工作状态聚合器（U143）。
 *
 * 订阅 `ClusterService.onPeerState`：
 * - 对端进入 `online` 时自动开启只读 `observer` 流，实时接收其本地工作投影，
 *   为每件工作打标 `origin: { nodeId, nodeName, dataLocation, serviceInstance, isRemote: true }`
 *   与 `pendingQuestion.{nodeId, nodeName}`；
 * - 对端离开 `online` 或流断开时（已定决策 4）立即清空内存缓存并通知本地投影刷新，
 *   绝不把失联节点的历史 `running` 态保留为现况。
 */

import type {
  ClusterNodeId,
  NativeResponse,
  NativeWork,
  QuestionRequest,
  WorkOrigin,
  Wire,
} from '@magic/contracts'
import type { ClusterService } from './cluster.ts'
import type { ClusterRouter } from './cluster-router.ts'
import type { Link } from './wire.ts'

export type RemoteWorksAggregator = {
  getRemoteWorks(): readonly NativeWork[]
  getPeerServiceInstance(nodeId: ClusterNodeId): string | undefined
  close(): void
}

export function createRemoteWorksAggregator(options: {
  readonly cluster: ClusterService
  readonly router: ClusterRouter
  readonly onChanged: () => void
}): RemoteWorksAggregator {
  const { cluster, router, onChanged } = options
  let closed = false

  type PeerCache = {
    readonly nodeName: string
    serviceInstance?: string
    dataLocation: string
    works: readonly NativeWork[]
  }

  const byPeer = new Map<ClusterNodeId, PeerCache>()
  const activeStreams = new Map<ClusterNodeId, Link<Wire>>()
  const tokens = new Map<ClusterNodeId, number>()
  const opening = new Set<ClusterNodeId>()

  const nextToken = (nodeId: ClusterNodeId): number => {
    const next = (tokens.get(nodeId) ?? 0) + 1
    tokens.set(nodeId, next)
    return next
  }

  const stampWorks = (
    nodeId: ClusterNodeId,
    cache: PeerCache,
    rawWorks: readonly NativeWork[],
  ): readonly NativeWork[] => {
    const fallbackInstance = cache.serviceInstance ?? `remote-${nodeId.slice(0, 12)}`
    const fallbackLocation = cache.dataLocation || `~/.magic`
    return rawWorks.map((work) => {
      const origin: WorkOrigin = {
        nodeId,
        nodeName: cache.nodeName,
        dataLocation: work.origin?.dataLocation ?? fallbackLocation,
        serviceInstance: work.origin?.serviceInstance ?? fallbackInstance,
        isRemote: true,
      }
      const pendingQuestion: QuestionRequest | undefined =
        work.pendingQuestion === undefined
          ? undefined
          : {
              ...work.pendingQuestion,
              nodeId,
              nodeName: cache.nodeName,
            }
      return {
        ...work,
        origin,
        ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
      }
    })
  }

  const clearPeer = (nodeId: ClusterNodeId): void => {
    nextToken(nodeId)
    opening.delete(nodeId)
    const link = activeStreams.get(nodeId)
    if (link !== undefined) {
      activeStreams.delete(nodeId)
      link.close()
    }
    if (byPeer.delete(nodeId)) {
      onChanged()
    }
  }

  const ensureSubscribed = (nodeId: ClusterNodeId, nodeName: string, dataLocation?: string): void => {
    if (closed || activeStreams.has(nodeId) || opening.has(nodeId)) return
    const token = nextToken(nodeId)
    opening.add(nodeId)
    const peerSummary = cluster.getPeer(nodeId)?.summary
    const cache: PeerCache = {
      nodeName,
      dataLocation: dataLocation ?? peerSummary?.dataLocation ?? '~/.magic',
      works: [],
    }

    void router.openStream(nodeId, 'observer').then((opened) => {
      opening.delete(nodeId)
      if (!opened.ok) return
      if (closed || tokens.get(nodeId) !== token || cluster.getPeer(nodeId)?.state !== 'online') {
        opened.link.close()
        return
      }
      activeStreams.set(nodeId, opened.link)
      byPeer.set(nodeId, cache)

      opened.link.onMessage((raw) => {
        if (closed || tokens.get(nodeId) !== token) return
        const msg = raw as NativeResponse
        if (msg.t === 'native.welcome') {
          cache.serviceInstance = msg.identity.serviceInstance
          cache.dataLocation = msg.identity.base || cache.dataLocation
          const peerInfo = cluster.getPeer(nodeId)
          const updatedCache: PeerCache = {
            nodeName: peerInfo?.label ?? peerInfo?.name ?? cache.nodeName,
            serviceInstance: msg.identity.serviceInstance,
            dataLocation: cache.dataLocation,
            works: [],
          }
          updatedCache.works = stampWorks(nodeId, updatedCache, msg.projection.works)
          byPeer.set(nodeId, updatedCache)
          onChanged()
          return
        }
        if (msg.t === 'native.projection') {
          const peerInfo = cluster.getPeer(nodeId)
          const updatedCache: PeerCache = {
            nodeName: peerInfo?.label ?? peerInfo?.name ?? cache.nodeName,
            serviceInstance: cache.serviceInstance ?? msg.projection.serviceInstance,
            dataLocation: peerInfo?.summary?.dataLocation ?? cache.dataLocation,
            works: [],
          }
          updatedCache.works = stampWorks(nodeId, updatedCache, msg.projection.works)
          byPeer.set(nodeId, updatedCache)
          onChanged()
        }
      })

      opened.link.onClose(() => {
        if (activeStreams.get(nodeId) === opened.link) {
          activeStreams.delete(nodeId)
          if (byPeer.delete(nodeId)) {
            onChanged()
          }
        }
      })
    })
  }

  const unsubState = cluster.onPeerState((nodeId, state, peer) => {
    if (closed) return
    if (state === 'online') {
      ensureSubscribed(nodeId, peer.label ?? peer.name, peer.summary?.dataLocation)
    } else {
      clearPeer(nodeId)
    }
  })

  for (const peer of cluster.getProjection().peers) {
    if (peer.state === 'online') {
      ensureSubscribed(peer.nodeId, peer.label ?? peer.name, peer.summary?.dataLocation)
    }
  }

  return {
    getRemoteWorks() {
      if (closed || byPeer.size === 0) return []
      const all: NativeWork[] = []
      for (const cache of byPeer.values()) {
        for (const work of cache.works) all.push(work)
      }
      return all
    },
    getPeerServiceInstance(nodeId) {
      return byPeer.get(nodeId)?.serviceInstance
    },
    close() {
      if (closed) return
      closed = true
      unsubState()
      for (const link of activeStreams.values()) {
        link.close()
      }
      activeStreams.clear()
      opening.clear()
      byPeer.clear()
    },
  }
}
