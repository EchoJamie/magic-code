/**
 * 集群网络、跨节点 RPC 代理与远端原生转发器接线。
 */
import {
  NETWORK_FILE_NAME,
  SOFTWARE_FULL_VERSION,
  type ClusterNodeId,
  type NativeSession,
  type NativeWork,
  type SessionManagementResult,
  type StopPhase,
  type WorkOrigin,
} from '@magic/protocol'
import { join } from 'node:path'
import { watchNetwork } from '../../state/index.ts'
import { normalizeDataDir } from '../../state/paths.ts'
import { createClusterRouter } from '../cluster-router.ts'
import { createClusterService } from '../cluster.ts'
import { createMobilePush, type MobilePush } from '../mobile-push.ts'
import type { NativeRemoteRouter } from '../native-server.ts'
import { createRemoteWorksAggregator } from '../remote-works.ts'
import type {
  Cluster,
  ManagerClusterSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerNativeConfigSlice,
  ManagerRuntimeDepsSlice,
} from './context.ts'
import type { ManagerLateHooks, ManagerState } from './context-factory.ts'

export type ClusterServices = {
  readonly cluster: Cluster
  readonly router: ManagerClusterSlice['router']
  readonly mobilePush: MobilePush | undefined
  readonly remoteWorks: ManagerClusterSlice['remoteWorks']
}

type ClusterServicesDeps = {
  readonly state: Pick<ManagerState, 'options' | 'nodeName' | 'diagnosticLog' | 'identity'>
  readonly lateHooks: Pick<ManagerLateHooks, 'native'>
}

export function createClusterServices({ state, lateHooks }: ClusterServicesDeps): ClusterServices {
  const { options, nodeName, diagnosticLog, identity } = state
  const writeClusterLog = (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void => {
    diagnosticLog.write(level, event, {
      ...identity,
      ...(typeof fields?.['reason'] === 'string' ? { reason: fields['reason'] } : {}),
      ...(typeof fields?.['code'] === 'string' ? { kind: fields['code'] } : {}),
    })
  }

  const cluster = createClusterService({
    magic: options.magic,
    acceptCompanion: link => lateHooks.native.acceptCompanion(link),
    name: nodeName,
    softwareVersion: SOFTWARE_FULL_VERSION,
    dataLocation: normalizeDataDir(options.magic.base),
    ...(options.clusterTimings === undefined ? {} : { timings: options.clusterTimings }),
    log: writeClusterLog,
  })

  const router = createClusterRouter({
    cluster,
    log: writeClusterLog,
  })

  const mobilePush = createMobilePush(options.magic, channel => {
    diagnosticLog.write('warn', 'mobile.push.failed', { ...identity, reason: channel })
  })

  const remoteWorks = createRemoteWorksAggregator({
    mobilePush,
    cluster,
    router,
    onChanged: () => lateHooks.native.changed('local-only'),
  })

  return { cluster, router, mobilePush, remoteWorks }
}

export type ClusterSubscriptionContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'identity' | 'options'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>

/** 订阅集群投影变更：同步本机 `nodeId`、通知宿主落盘并向本机客户端广播最新拓扑。 */
export function subscribeClusterProjection(ctx: ClusterSubscriptionContext): () => void {
  return ctx.cluster.subscribe((projection) => {
    if (projection.nodeId !== undefined && ctx.identity.nodeId !== projection.nodeId) {
      ctx.identity.nodeId = projection.nodeId
      ctx.options.onIdentityChanged?.({ ...ctx.identity })
    }
    ctx.native.changed('local-only')
    for (const conn of ctx.connections.clients.values()) {
      if (!conn.link.closed) conn.link.send({ t: 'cluster.state', cluster: projection })
    }
  })
}

export type NativeRemoteRouterContext = Readonly<Pick<ManagerClusterSlice, 'cluster' | 'router' | 'remoteWorks'>>

/** 构造原生服务端使用的远端节点 RPC 路由表，并统一为远端会话/工作加注来源节点元数据。 */
export function createNativeRemoteRouter(ctx: NativeRemoteRouterContext): NativeRemoteRouter {
  const { cluster, router, remoteWorks } = ctx

  const peerNameOf = (peerNodeId: ClusterNodeId): string => {
    const peer = cluster.getPeer(peerNodeId)
    return peer?.label ?? peer?.name ?? peer?.summary?.name ?? peerNodeId.slice(0, 8)
  }

  const stampPeerOrigin = <T extends { readonly origin?: WorkOrigin }>(
    item: T,
    peerNodeId: ClusterNodeId,
  ): T => {
    const peer = cluster.getPeer(peerNodeId)
    return {
      ...item,
      origin: {
        nodeId: peerNodeId,
        nodeName: peerNameOf(peerNodeId),
        dataLocation: item.origin?.dataLocation ?? peer?.summary?.dataLocation ?? '~/.magic',
        serviceInstance: item.origin?.serviceInstance ?? remoteWorks.getPeerServiceInstance(peerNodeId) ?? `remote-${peerNodeId.slice(0, 12)}`,
        isRemote: true,
      },
    }
  }

  return {
    async memory(peerNodeId, msg) {
      if (msg.t === 'native.memory.source') {
        const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
          peerNodeId,
          'native.memory.source',
          msg as unknown as Record<string, unknown>,
        )
        return res.ok ? res.result : { error: res.error }
      }
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['memory']>>>(
        peerNodeId,
        'native.memory',
        msg as unknown as Record<string, unknown>,
      )
      return res.ok ? res.result : { error: res.error }
    },
    async sessions(peerNodeId, query) {
      const res = await router.callRpc<{ readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }>(
        peerNodeId,
        'native.sessions',
        query as Record<string, unknown>,
      )
      if (!res.ok) return { error: res.error }
      return {
        ...res.result,
        ...(res.result.sessions === undefined
          ? {}
          : { sessions: res.result.sessions.map((session) => stampPeerOrigin(session, peerNodeId)) }),
      }
    },
    async history(peerNodeId, msg) {
      const res = await router.callRpc<Awaited<ReturnType<NativeRemoteRouter['history']>>>(
        peerNodeId,
        'native.history',
        {
          session: msg.session,
          ...(msg.after === undefined ? {} : { after: msg.after }),
          ...(msg.source === undefined ? {} : { source: msg.source }),
        },
      )
      return res.ok ? res.result : { done: true, error: res.error }
    },
    async manage(peerNodeId, items) {
      const res = await router.callRpc<{ readonly results: readonly SessionManagementResult[] }>(
        peerNodeId,
        'native.session.manage',
        { items },
      )
      if (!res.ok) return items.map((item) => ({ ...item, ok: false, error: res.error }))
      return res.result.results
    },
    async inspect(peerNodeId, session) {
      const res = await router.callRpc<{ readonly work?: NativeWork; readonly error?: string }>(
        peerNodeId,
        'native.inspect',
        { session },
      )
      if (!res.ok) return { error: res.error }
      if (res.result.work === undefined) return res.result
      const stamped = stampPeerOrigin(res.result.work, peerNodeId)
      const peerName = peerNameOf(peerNodeId)
      return {
        work: stamped.pendingQuestion === undefined
          ? stamped
          : { ...stamped, pendingQuestion: { ...stamped.pendingQuestion, nodeId: peerNodeId, nodeName: peerName } },
      }
    },
    async stop(peerNodeId, session, gen, targetServiceInstance) {
      const remoteWork = remoteWorks.getRemoteWorks().find(
        (work) => work.origin?.nodeId === peerNodeId && work.session === session,
      )
      const peerInstance = remoteWorks.getPeerServiceInstance(peerNodeId)
      const workInstance = remoteWork?.origin?.serviceInstance
      if (
        (targetServiceInstance !== undefined && peerInstance !== undefined && targetServiceInstance !== peerInstance)
        || (workInstance !== undefined && peerInstance !== undefined && workInstance !== peerInstance)
      ) {
        return { phase: 'unconfirmed', note: '远端工作所属 Engine 实例已变更，请刷新当前状态' }
      }
      const expectedServiceInstance = targetServiceInstance ?? workInstance ?? peerInstance
      const res = await router.callRpc<{ readonly phase: StopPhase; readonly note?: string }>(
        peerNodeId,
        'native.stop',
        {
          session,
          gen,
          ...(expectedServiceInstance === undefined ? {} : { serviceInstance: expectedServiceInstance }),
        },
        45_000,
      )
      return res.ok ? res.result : { phase: 'unconfirmed', note: res.error }
    },
    async read(peerNodeId, ids) {
      await router.callRpc(peerNodeId, 'native.read', { ids })
    },
    async delivered(peerNodeId, receiver, ids) {
      await router.callRpc(peerNodeId, 'native.delivered', { receiver, ids })
    },
    async answerQuestion(peerNodeId, answer) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        peerNodeId,
        'native.question.answer',
        { answer },
      )
      return res.ok ? res.result : { ok: false, error: '处理远端挂起问题失败' }
    },
    async toggleGoal(peerNodeId, input) {
      const res = await router.callRpc<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>(
        peerNodeId,
        'native.goal.toggle',
        input as Record<string, unknown>,
      )
      return res.ok ? res.result : { ok: false, error: res.error }
    },
  }
}

export type ClusterNetworkStartContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'diagnosticLog' | 'identity'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'stopped'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster'>>
  & Pick<ManagerClusterSlice, 'closeNetworkWatch'>

/** 启动集群并挂载 `network.json` 文件热监听（若启动期间已进入停机则跳过监听）。 */
export async function startClusterAndWatchNetwork(ctx: ClusterNetworkStartContext): Promise<void> {
  await ctx.cluster.start()
  if (ctx.stopped) return
  ctx.closeNetworkWatch = watchNetwork(
    join(ctx.options.magic.base, NETWORK_FILE_NAME),
    () => ctx.cluster.reload(),
    error => {
      ctx.diagnosticLog.write('error', 'cluster.network.watch-failed', ctx.identity)
      ctx.options.log?.(`集群网络文件监听失败：${String(error)}`)
    },
  )
}
