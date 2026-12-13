/**
 * Worker 侧集群入站桥接器（U143）。
 *
 * 将 `ClusterRouter` 收到的 RPC 请求与多路逻辑流（`'client'` / `'observer'`）
 * 映射到本机 `ManagerContext` 与 `NativeServer`，从而让远端节点通过集群通道
 * 与本地客户端保持完全对等的业务与原生投影能力。
 */

import {
  CONTROL_DIRECTORY_LIMIT,
  type AttentionItem,
  type ClusterNodeId,
  type KnowledgeQuery,
  type MemorySource,
  type NoteReadQuery,
  type QuestionAnswer,
  type ResumeResolution,
  type SessionManagement,
  type StopPhase,
} from '@magic/contracts'
import { ClusterRpcError } from './cluster-router.ts'
import type { ManagerContext, NativeSessionsQuery } from './manager/context.ts'
import { readNativeHistory, readNativeKnowledge, readNativeMemory } from './native-server.ts'
import { localWorkOriginOf, listNodeWorkspaces, validateTargetWorkspace } from './work-context.ts'

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value === '') {
    throw new ClusterRpcError('INVALID_PARAMS', `缺少或非法的字符串参数：${key}`)
  }
  return value
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ClusterRpcError('INVALID_PARAMS', `非法字符串参数：${key}`)
  return value
}

function optionalStringArray(params: Record<string, unknown>, key: string): readonly string[] | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new ClusterRpcError('INVALID_PARAMS', `非法字符串数组参数：${key}`)
  }
  return value as readonly string[]
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function installClusterBridge(ctx: ManagerContext): () => void {
  const identityWithNode = () => ({
    ...ctx.identity,
    nodeId: ctx.identity.nodeId ?? ctx.cluster.getSelfNodeId(),
  })

  const localOrigin = () =>
    localWorkOriginOf({
      identity: identityWithNode(),
      nodeName: ctx.nodeName,
      base: ctx.options.magic.base,
      isRemote: false,
    })

  const stampResumeOrigin = (resolution: ResumeResolution): ResumeResolution => {
    const origin = localOrigin()
    switch (resolution.status) {
      case 'matched':
      case 'archived':
        return { ...resolution, origin }
      case 'ambiguous':
        return {
          ...resolution,
          candidates: resolution.candidates.map((candidate) => ({ ...candidate, origin })),
        }
      case 'missing':
        return resolution
    }
  }

  const peerNameOf = (nodeId: ClusterNodeId): string => {
    const peer = ctx.cluster.getPeer(nodeId)
    return peer?.name ?? peer?.summary?.name ?? nodeId.slice(0, 8)
  }

  const unsubs: (() => void)[] = [
    ctx.router.registerRpcHandler('workspace.list', () => ({
      workspaces: listNodeWorkspaces(ctx.options.magic, ctx.store),
    })),

    ctx.router.registerRpcHandler('workspace.validate', (_peer, params) => {
      const path = requireString(params, 'path')
      const result = validateTargetWorkspace(ctx.options.magic, path)
      if (!result.ok) throw new ClusterRpcError('INVALID_PATH', result.error)
      return {
        ok: true,
        resolvedPath: result.resolvedPath,
        ...(result.gitRepo === undefined ? {} : { gitRepo: result.gitRepo }),
      }
    }),

    ctx.router.registerRpcHandler('session.resolve', async (_peer, params) => {
      const query = requireString(params, 'query')
      const raw = ctx.store.resolveSession(query)
      const resolution = stampResumeOrigin(raw)
      if (resolution.status === 'matched' || resolution.status === 'archived') {
        const [summary] = await ctx.store.listSessions({ ids: [resolution.session] })
        return { resolution, ...(summary === undefined ? {} : { at: summary.at }) }
      }
      return { resolution }
    }),

    ctx.router.registerRpcHandler('native.knowledge', (_peer, params) => {
      const session = requireString(params, 'session')
      const query = isPlainObject(params['query']) ? (params['query'] as KnowledgeQuery) : undefined
      return readNativeKnowledge(ctx.store, session, query)
    }),

    ctx.router.registerRpcHandler('native.memory', (_peer, params) => {
      const session = requireString(params, 'session')
      const rest = { ...params }
      delete rest['session']
      delete rest['t']
      delete rest['request']
      delete rest['nodeId']
      return readNativeMemory(ctx.store, {
        t: 'native.memory',
        request: '',
        session,
        ...(rest as Omit<NoteReadQuery, 't' | 'request' | 'session'>),
      })
    }),

    ctx.router.registerRpcHandler('native.memory.source', (_peer, params) => {
      const session = requireString(params, 'session')
      const rawSource = params['source']
      if (
        !isPlainObject(rawSource)
        || typeof rawSource['session'] !== 'string'
        || rawSource['session'] === ''
        || typeof rawSource['entry'] !== 'number'
        || !Number.isSafeInteger(rawSource['entry'])
        || rawSource['entry'] < 0
        || (rawSource['part'] !== undefined && (typeof rawSource['part'] !== 'number' || !Number.isSafeInteger(rawSource['part']) || rawSource['part'] < -1))
        || (rawSource['offset'] !== undefined && (typeof rawSource['offset'] !== 'number' || !Number.isSafeInteger(rawSource['offset']) || rawSource['offset'] < 0))
      ) {
        throw new ClusterRpcError('INVALID_PARAMS', '缺少或非法的 source 参数')
      }
      const source: MemorySource = {
        session: rawSource['session'],
        entry: rawSource['entry'],
        ...(typeof rawSource['part'] === 'number' ? { part: rawSource['part'] } : {}),
        ...(typeof rawSource['offset'] === 'number' ? { offset: rawSource['offset'] } : {}),
      }
      const path = optionalString(params, 'path')
      const knowledge = optionalString(params, 'knowledge')
      const inputRef = optionalString(params, 'inputRef')
      const item = optionalString(params, 'item')
      const rawLimit = params['limit']
      if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 0)) {
        throw new ClusterRpcError('INVALID_PARAMS', '非法的 limit 参数')
      }
      return readNativeMemory(ctx.store, {
        t: 'native.memory.source',
        request: '',
        session,
        source,
        ...(path === undefined ? {} : { path }),
        ...(knowledge === undefined ? {} : { knowledge }),
        ...(inputRef === undefined ? {} : { inputRef }),
        ...(item === undefined ? {} : { item }),
        ...(rawLimit === undefined ? {} : { limit: rawLimit }),
      })
    }),

    ctx.router.registerRpcHandler('native.history', (_peer, params) => {
      const session = requireString(params, 'session')
      const after = typeof params['after'] === 'number' ? params['after'] : undefined
      const source = isPlainObject(params['source'])
        ? (params['source'] as AttentionItem['source'])
        : undefined
      return readNativeHistory(ctx.store, ctx.identity.serviceInstance, {
        t: 'native.history',
        request: '',
        session,
        ...(after === undefined ? {} : { after }),
        ...(source === undefined ? {} : { source }),
      })
    }),

    ctx.router.registerRpcHandler('native.sessions', async (_peer, params) => {
      const query: NativeSessionsQuery = {
        ...(typeof params['archived'] === 'boolean' ? { archived: params['archived'] } : {}),
        ...(optionalStringArray(params, 'workspace') === undefined
          ? {}
          : { workspace: optionalStringArray(params, 'workspace')! }),
        ...(optionalString(params, 'search') === undefined ? {} : { search: optionalString(params, 'search')! }),
        ...(optionalStringArray(params, 'ids') === undefined ? {} : { ids: optionalStringArray(params, 'ids')! }),
      }
      const sessions = await ctx.nativeSessions(query)
      const page = sessions.slice(0, CONTROL_DIRECTORY_LIMIT)
      return {
        sessions: page,
        ...(sessions.length > page.length ? { total: sessions.length, truncated: true as const } : {}),
      }
    }),

    ctx.router.registerRpcHandler('native.session.manage', (_peer, params) => {
      if (ctx.stopped || ctx.storeClosed) {
        throw new ClusterRpcError('UNSUPPORTED', '远端 Engine 正在退出')
      }
      const rawItems = params['items']
      if (!Array.isArray(rawItems)) throw new ClusterRpcError('INVALID_PARAMS', '缺少 items 列表')
      const items: SessionManagement[] = []
      for (const item of rawItems) {
        if (
          !isPlainObject(item)
          || typeof item['session'] !== 'string'
          || (item['action'] !== 'archive' && item['action'] !== 'restore' && item['action'] !== 'rename')
        ) {
          throw new ClusterRpcError('INVALID_PARAMS', '存在非法的会话管理条目')
        }
        items.push({
          session: item['session'],
          action: item['action'],
          ...(typeof item['title'] === 'string' ? { title: item['title'] } : {}),
          ...(typeof item['nodeId'] === 'string' ? { nodeId: item['nodeId'] } : {}),
        })
      }
      const results = items.map((item) => ctx.sessions.manageSession(item))
      return { results }
    }),

    ctx.router.registerRpcHandler('native.inspect', async (_peer, params) => {
      const session = requireString(params, 'session')
      const work = await ctx.inspectWork(session)
      return work === undefined ? { error: '该会话已不可达' } : { work }
    }),

    ctx.router.registerRpcHandler('native.stop', (_peer, params) => {
      if (ctx.stopped || !ctx.available) {
        return { phase: 'unconfirmed' as const, note: '远端 Engine 正在退出，请刷新当前状态' }
      }
      const session = requireString(params, 'session')
      const gen = params['gen']
      if (typeof gen !== 'number' || !Number.isInteger(gen)) {
        throw new ClusterRpcError('INVALID_PARAMS', '缺少或非法的 gen 参数')
      }
      const expectedServiceInstance = optionalString(params, 'serviceInstance')
      if (expectedServiceInstance !== undefined && expectedServiceInstance !== ctx.identity.serviceInstance) {
        return { phase: 'unconfirmed' as const, note: '远端 Engine 实例已重启或变更，请刷新当前状态' }
      }
      return new Promise<{ readonly phase: StopPhase; readonly note?: string }>((resolve) => {
        let settled = false
        ctx.stopWorkForNative(session, gen, (phase, note) => {
          if (settled || phase === 'accepted') return
          settled = true
          resolve({ phase, ...(note === undefined ? {} : { note }) })
        })
      })
    }),

    ctx.router.registerRpcHandler('native.read', (_peer, params) => {
      const ids = optionalStringArray(params, 'ids')
      if (ids === undefined) throw new ClusterRpcError('INVALID_PARAMS', '缺少 ids 参数')
      ctx.store.attention.markRead([...ids])
      ctx.native.changed()
      return { ok: true }
    }),

    ctx.router.registerRpcHandler('native.delivered', async (_peer, params) => {
      const ids = optionalStringArray(params, 'ids')
      if (ids === undefined) throw new ClusterRpcError('INVALID_PARAMS', '缺少 ids 参数')
      const receiver = optionalString(params, 'receiver')
      const resolvedReceiver = receiver !== undefined && receiver.trim() !== '' ? receiver : 'remote'
      // 跨节点投递不以 worker 本机 terminalOpen 抑制远端 Mac 通知送达。
      const works = await ctx.localNativeWorks()
      const valid = new Set(
        works
          .filter((work) => !work.archived && work.currentNotice?.unread)
          .map((work) => work.currentNotice!.id),
      )
      ctx.store.attention.markDelivered(
        ids.filter((id) => valid.has(id)),
        resolvedReceiver,
      )
      ctx.native.changed()
      return { ok: true }
    }),

    ctx.router.registerRpcHandler('native.question.answer', async (_peer, params) => {
      if (ctx.stopped || !ctx.available) {
        return { ok: false, error: '远端 Engine 正在退出，请刷新状态' }
      }
      const raw = params['answer']
      if (!isPlainObject(raw) || typeof raw['requestId'] !== 'string' || (raw['kind'] !== 'secret-auth' && raw['kind'] !== 'choice-input')) {
        throw new ClusterRpcError('INVALID_PARAMS', '非法的 question.answer 参数')
      }
      try {
        return await ctx.answerNativeQuestion(raw as QuestionAnswer)
      } catch {
        return { ok: false, error: '处理挂起问题失败' }
      }
    }),

    ctx.router.registerRpcHandler('native.goal.toggle', async (_peer, params) => {
      if (ctx.stopped || !ctx.available) {
        return { ok: false, error: '远端 Engine 正在退出，请刷新状态' }
      }
      const session = requireString(params, 'session')
      const action = params['action']
      if (action !== 'set' && action !== 'clear') {
        throw new ClusterRpcError('INVALID_PARAMS', '非法的 goal action 参数')
      }
      const text = optionalString(params, 'text')
      return ctx.toggleNativeGoal({
        session,
        action,
        ...(text === undefined ? {} : { text }),
      })
    }),

    ctx.router.registerRpcHandler('native.collaboration.resolve', async (_peer, params) => {
      if (ctx.stopped || !ctx.available) {
        return { ok: false, error: '远端 Engine 正在退出，请刷新状态' }
      }
      const session = requireString(params, 'session')
      const delegation = params['delegation']
      const action = params['action']
      if (typeof delegation !== 'number' || !Number.isInteger(delegation) || (action !== 'receive' && action !== 'abandon')) {
        throw new ClusterRpcError('INVALID_PARAMS', '非法的 collaboration.resolve 参数')
      }
      return ctx.resolveNativeCollaboration({ session, delegation, action })
    }),

    ctx.router.registerRpcHandler('native.runtime.read', () => ctx.runtime.read()),

    ctx.router.registerRpcHandler('native.runtime.reconnect', async (_peer, params) => {
      if (ctx.stopped || !ctx.available) {
        throw new ClusterRpcError('UNSUPPORTED', '远端 Engine 正在退出')
      }
      const session = requireString(params, 'session')
      const gen = params['gen']
      const name = requireString(params, 'name')
      if (typeof gen !== 'number' || !Number.isInteger(gen)) {
        throw new ClusterRpcError('INVALID_PARAMS', '非法的 gen 参数')
      }
      const note = await ctx.runtime.reconnect(session, gen, name)
      return { ...await ctx.runtime.read(), note }
    }),

    ctx.router.registerStreamHandler('client', (peerNodeId, _streamId, link) => {
      if (ctx.stopped || !ctx.available) {
        return { ok: false, code: 'UNSUPPORTED', error: '远端 Engine 正在退出，暂不可接入' }
      }
      ctx.acceptLink(link, { remotePeer: { nodeId: peerNodeId, name: peerNameOf(peerNodeId) } })
      return { ok: true }
    }),

    ctx.router.registerStreamHandler('observer', (_peerNodeId, _streamId, link) => {
      if (ctx.stopped || !ctx.available) {
        return { ok: false, code: 'UNSUPPORTED', error: '远端 Engine 正在退出，暂不可订阅' }
      }
      ctx.native.acceptClusterObserver(link)
      return { ok: true }
    }),
  ]

  return () => {
    for (const unsub of unsubs) unsub()
  }
}
