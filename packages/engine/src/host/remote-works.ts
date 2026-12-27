/**
 * 远端节点工作状态聚合器。
 *
 * 订阅 `ClusterService.onPeerState` 与 `ClusterService.onPeerConnectionReplaced`：
 * - 对端进入 `online` 时自动开启只读 `observer` 流，实时接收其本地工作投影，
 *   为每件工作打标 `origin: { nodeId, nodeName, dataLocation, serviceInstance, isRemote: true }`
 *   与 `pendingQuestion.{nodeId, nodeName}`；
 * - 对端同态重建连接时立即清空旧投影与旧流并在新连接上重新订阅；
 * - 对端离开 `online` 或流断开时（已定决策 4）立即清空内存缓存并通知本地投影刷新，
 *   绝不把失联节点的历史 `running` 态保留为现况；
 * - `openStream` 瞬态失败或流异常关闭而对端仍在线时按有界退避自动重试。
 */

import type {
  ClusterNodeId,
  NativeResponse,
  ScheduleSummary,
  NativeWork,
  QuestionRequest,
  WorkOrigin,
  Wire,
} from '@magic/protocol'
import type { ClusterService } from './cluster.ts'
import type { ClusterRouter } from './cluster-router.ts'
import type { Link } from './wire.ts'

const OBSERVER_RETRY_BACKOFF_MS: readonly number[] = [200, 500, 1_000, 2_000, 4_000]

export type RemoteWorksAggregator = {
  summaries(): readonly ScheduleSummary[]
  getRemoteWorks(): readonly NativeWork[]
  getPeerServiceInstance(nodeId: ClusterNodeId): string | undefined
  close(): void
}

export function createRemoteWorksAggregator(options: {
  readonly cluster: ClusterService
  readonly router: ClusterRouter
  readonly mobilePush?: import('./mobile-push.ts').MobilePush
  readonly onChanged: () => void
}): RemoteWorksAggregator {
  const { cluster, router, onChanged } = options
  let closed = false

  type PeerCache = {
    readonly nodeName: string
    serviceInstance?: string
    dataLocation: string
    summary?: ScheduleSummary
    works: readonly NativeWork[]
  }

  const byPeer = new Map<ClusterNodeId, PeerCache>()
  const activeStreams = new Map<ClusterNodeId, Link<Wire>>()
  const tokens = new Map<ClusterNodeId, number>()
  const opening = new Set<ClusterNodeId>()
  const retryTimers = new Map<ClusterNodeId, ReturnType<typeof setTimeout>>()
  const retryCounts = new Map<ClusterNodeId, number>()

  const nextToken = (nodeId: ClusterNodeId): number => {
    const next = (tokens.get(nodeId) ?? 0) + 1
    tokens.set(nodeId, next)
    return next
  }

  const clearRetry = (nodeId: ClusterNodeId): void => {
    const timer = retryTimers.get(nodeId)
    if (timer !== undefined) {
      clearTimeout(timer)
      retryTimers.delete(nodeId)
    }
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
    clearRetry(nodeId)
    retryCounts.delete(nodeId)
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

  const scheduleRetry = (nodeId: ClusterNodeId, token: number): void => {
    if (closed || activeStreams.has(nodeId) || opening.has(nodeId)) return
    if (tokens.get(nodeId) !== token) return
    const peer = cluster.getPeer(nodeId)
    if (peer?.state !== 'online') return
    const attempt = retryCounts.get(nodeId) ?? 0
    if (attempt >= OBSERVER_RETRY_BACKOFF_MS.length) return
    retryCounts.set(nodeId, attempt + 1)
    clearRetry(nodeId)
    const delay = OBSERVER_RETRY_BACKOFF_MS[attempt]!
    const timer = setTimeout(() => {
      retryTimers.delete(nodeId)
      if (closed || tokens.get(nodeId) !== token) return
      const current = cluster.getPeer(nodeId)
      if (current?.state !== 'online') return
      ensureSubscribed(nodeId, current.label ?? current.name, current.summary?.dataLocation)
    }, delay)
    timer.unref?.()
    retryTimers.set(nodeId, timer)
  }

  const ensureSubscribed = (nodeId: ClusterNodeId, nodeName: string, dataLocation?: string): void => {
    if (closed || activeStreams.has(nodeId) || opening.has(nodeId)) return
    clearRetry(nodeId)
    const token = nextToken(nodeId)
    opening.add(nodeId)
    const peerSummary = cluster.getPeer(nodeId)?.summary
    const cache: PeerCache = {
      nodeName,
      dataLocation: dataLocation ?? peerSummary?.dataLocation ?? '~/.magic',
      works: [],
    }

    void router.openStream(nodeId, 'observer').then((opened) => {
      if (closed || tokens.get(nodeId) !== token) {
        if (opened.ok) opened.link.close()
        return
      }
      opening.delete(nodeId)
      if (!opened.ok) {
        scheduleRetry(nodeId, token)
        return
      }
      if (cluster.getPeer(nodeId)?.state !== 'online') {
        opened.link.close()
        return
      }
      retryCounts.delete(nodeId)
      activeStreams.set(nodeId, opened.link)
      byPeer.set(nodeId, cache)

      let lastReportAt = 0
      opened.link.onMessage((raw) => {
        if (closed || tokens.get(nodeId) !== token) return
        const msg = raw as NativeResponse
        if (msg.t === 'native.welcome') {
          lastReportAt = msg.projection.scheduleSummary?.latest?.endedAt ?? 0
          cache.serviceInstance = msg.identity.serviceInstance
          cache.dataLocation = msg.identity.base || cache.dataLocation
          const peerInfo = cluster.getPeer(nodeId)
          const updatedCache: PeerCache = {
            nodeName: peerInfo?.label ?? peerInfo?.name ?? cache.nodeName,
            serviceInstance: msg.identity.serviceInstance,
            dataLocation: cache.dataLocation,
            summary: msg.projection.scheduleSummary,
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
            summary: msg.projection.scheduleSummary,
            works: [],
          }
          updatedCache.works = stampWorks(nodeId, updatedCache, msg.projection.works)
          if (options.mobilePush) {
            const previous = byPeer.get(nodeId)
            for (const work of updatedCache.works) {
              const notice = work.currentNotice
              if (notice?.kind === 'needs-you' && notice.unread && !previous?.works.some(w => w.currentNotice?.id === notice.id)) {
                options.mobilePush('session', work.session, nodeId)
              }
            }
            const latest = updatedCache.summary?.latest
            // 归档或撤销会改变收件箱首项，只有新结束的战报需要推送。
            if (latest?.endedAt && latest.endedAt > lastReportAt) {
              lastReportAt = latest.endedAt
              if (latest.outcome === 'succeeded') options.mobilePush('report', latest.id, nodeId)
              if (latest.outcome === 'failed' && (updatedCache.summary?.faultedCount ?? 0) > (previous?.summary?.faultedCount ?? 0)) {
                options.mobilePush('schedule', latest.scheduleId, nodeId)
              }
            }
          }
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
          if (!closed && tokens.get(nodeId) === token && cluster.getPeer(nodeId)?.state === 'online') {
            scheduleRetry(nodeId, token)
          }
        }
      })
    })
  }

  const unsubState = cluster.onPeerState((nodeId, state, peer) => {
    if (closed) return
    if (state === 'online') {
      retryCounts.delete(nodeId)
      ensureSubscribed(nodeId, peer.label ?? peer.name, peer.summary?.dataLocation)
    } else {
      clearPeer(nodeId)
    }
  })

  const unsubReplaced = cluster.onPeerConnectionReplaced((nodeId, peer) => {
    if (closed) return
    // 同态连接替换：立即清空旧投影与旧流并在新连接上重新订阅，不留僵尸 running。
    clearPeer(nodeId)
    if (peer.state === 'online') {
      ensureSubscribed(nodeId, peer.label ?? peer.name, peer.summary?.dataLocation)
    }
  })

  for (const peer of cluster.getProjection().peers) {
    if (peer.state === 'online') {
      ensureSubscribed(peer.nodeId, peer.label ?? peer.name, peer.summary?.dataLocation)
    }
  }

  return {
    summaries: () => [...byPeer.values()].flatMap(peer => peer.summary ?? []),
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
      unsubReplaced()
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      retryCounts.clear()
      for (const link of activeStreams.values()) {
        link.close()
      }
      activeStreams.clear()
      opening.clear()
      byPeer.clear()
    },
  }
}
