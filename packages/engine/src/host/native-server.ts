import type { ClusterPush, CompanionRPC, CompanionResult, ScheduleSummary } from '@magic/protocol'
import {
  memoryWorkspace,
  readNotes,
  readMemorySource,
} from './memory.ts'
import { readSessionDisplayHistory } from '@magic/agent-core'
import { normalizeDataDir } from '../state/paths.ts'
import { CLUSTER_DEFAULT_HOST, CLUSTER_DEFAULT_PORT, CONTROL_FRAME_BUDGET_BYTES } from '@magic/protocol'
import { fitEntryToWire, fitEventToWire, wireBytesOf } from './wire-view.ts'
import type { ClusterAction, ClusterNodeId, ClusterProjection, NativeProjection, NativeRequest, NativeResponse, NativeWork, NativeSession, QuestionAnswer, SessionManagement, SessionManagementResult, Entry, KernelEvent, ServiceIdentity, StopPhase, Wire } from '@magic/protocol'
import type { ClusterActionOutcome } from './cluster.ts'
import type { RecordsStore } from '../data/index.ts'
import type { Link } from './wire.ts'

export type NativeRemoteRouter = {
  memory(nodeId: ClusterNodeId, msg: Extract<NativeRequest, { t: 'native.memory' | 'native.memory.source' }>): Promise<Omit<Extract<NativeResponse, { t: 'native.memory.result' }>, 't' | 'request' | 'serviceInstance' | 'session'>>
  sessions(nodeId: ClusterNodeId, query: { readonly archived?: boolean; readonly workspace?: readonly string[]; readonly search?: string }): Promise<{ readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }>
  history(nodeId: ClusterNodeId, msg: Extract<NativeRequest, { t: 'native.history' }>): Promise<Omit<Extract<NativeResponse, { t: 'native.history.result' }>, 't' | 'request' | 'serviceInstance' | 'session'>>
  manage(nodeId: ClusterNodeId, items: readonly SessionManagement[]): Promise<readonly SessionManagementResult[]>
  inspect(nodeId: ClusterNodeId, session: string): Promise<{ readonly work?: NativeWork; readonly error?: string }>
  stop(nodeId: ClusterNodeId, session: string, gen: number, targetServiceInstance?: string): Promise<{ readonly phase: StopPhase; readonly note?: string }>
  read(nodeId: ClusterNodeId, ids: readonly string[]): Promise<void>
  delivered(nodeId: ClusterNodeId, receiver: string, ids: readonly string[]): Promise<void>
  answerQuestion(nodeId: ClusterNodeId, answer: QuestionAnswer): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  toggleGoal(nodeId: ClusterNodeId, input: { readonly session: string; readonly action: 'set' | 'pause' | 'resume' | 'stop'; readonly text?: string }): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
}

export async function readNativeMemory(
  store: RecordsStore,
  message: Extract<NativeRequest, { t: 'native.memory' | 'native.memory.source' }>,
): Promise<{
  readonly notes?: Extract<NativeResponse, { t: 'native.memory.result' }>['notes']
  readonly material?: Extract<NativeResponse, { t: 'native.memory.result' }>['material']
  readonly error?: string
}> {
  try {
    const workspace = await memoryWorkspace(store, message.session, [])
    const records = store.forWorkspace(workspace)
    if (message.t === 'native.memory.source') return { material: await readMemorySource(records, message) }
    return { notes: await readNotes(records, message.session, message) }
  } catch (error) {
    return { error: String(error) }
  }
}

export async function readNativeHistory(
  store: RecordsStore,
  serviceInstance: string,
  message: Extract<NativeRequest, { t: 'native.history' }>,
): Promise<Omit<Extract<NativeResponse, { t: 'native.history.result' }>, 't' | 'request' | 'serviceInstance' | 'session'>> {
  const targetHeader = { t: 'native.history.result' as const, request: message.request, serviceInstance, session: message.session }
  try {
    const session = message.source?.session ?? message.session
    const root = (id: string) => store.collaboration.collabForSession(id)?.collabId ?? id
    if (!store.hasSession(session) || root(session) !== root(message.session)) throw new Error('来源不属于该会话或已不可达')
    const anchor = message.source?.entry ?? message.source?.event
    const before = message.after === undefined && anchor !== undefined ? await store.readEntriesBack(session, anchor, 25) : []
    const from = message.after === undefined ? before[0]?.id ?? anchor ?? 0 : message.after + 1
    const budget = CONTROL_FRAME_BUDGET_BYTES - 64 * 1024
    const perEntryBudget = Math.floor(budget / 2)
    const eventBudget = Math.max(1024, Math.floor(budget / 2) - 32 * 1024)
    const events: KernelEvent[] = []
    if (message.source?.event !== undefined) {
      const event = store.readEvent(session, message.source.event)
      if (event !== undefined) events.push(fitEventToWire(event, eventBudget).event)
      if (events.length === 0) throw new Error('原事件暂不可达，请重新读取')
    }
    const entries: Entry[] = []
    let used = wireBytesOf({ ...targetHeader, entries: [], events })
    let done = true
    for await (const raw of readSessionDisplayHistory(store, session, { from })) {
      const fitted = fitEntryToWire(raw, perEntryBudget)
      if (entries.length > 0 && used + fitted.bytes + 1 > budget) { done = false; break }
      entries.push(fitted.entry)
      used += fitted.bytes + 1
      if (entries.length === 50) { done = false; break }
    }
    return {
      entries,
      events,
      done,
      ...(done ? {} : { truncated: true as const }),
      ...(!done && entries.length > 0 ? { next: entries.at(-1)!.id } : {}),
    }
  } catch (error) {
    return { done: true, error: error instanceof Error ? error.message : String(error) }
  }
}

export type NativeServerOptions = {
  readonly companion?: (message: CompanionRPC) => Promise<Omit<CompanionResult, 'request' | 't'>>
  readonly scheduleSummary?: (scope: 'all' | 'local') => ScheduleSummary
  readonly record?: (level: 'debug' | 'warn', event: string, request: string) => void
  readonly identity: ServiceIdentity
  readonly store: RecordsStore
  readonly accepting: () => boolean
  readonly inspect: (session: string) => Promise<NativeWork | undefined>
  readonly works: () => Promise<readonly NativeWork[]>
  /** 仅本机工作（集群 observer 专用，防跨节点互相镜像回声）。缺省回退 `works`。 */
  readonly localWorks?: () => Promise<readonly NativeWork[]>
  readonly sessions: (query: Extract<NativeRequest, { t: 'native.sessions' }>) => ReturnType<NativeRemoteRouter['sessions']>
  readonly manage: (item: SessionManagement) => SessionManagementResult
  readonly configuration?: () => NativeProjection['configuration']
  readonly mcpRevision?: () => number
  /** 证据目录路径列表（仅路径不含正文）——设置页「复制路径/Finder 打开」的取材。 */
  readonly evidencePaths?: () => readonly string[]
  readonly engineStop?: (request: string, idleOnly: boolean) => Promise<void>
  readonly stop: (session: string, gen: number, report: (phase: StopPhase, note?: string) => void) => void
  readonly runtime?: { read(): Promise<Pick<Extract<NativeResponse, { t: 'native.runtime.result' }>, 'mcp' | 'canChangeData'>> }
  readonly answerQuestion?: (answer: QuestionAnswer) => Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  readonly toggleGoal?: (input: { readonly session: string; readonly action: 'set' | 'pause' | 'resume' | 'stop'; readonly text?: string }) => Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  readonly cluster?: () => ClusterProjection
  readonly applyClusterAction?: (action: ClusterAction) => Promise<ClusterActionOutcome>
  readonly remote?: NativeRemoteRouter
  readonly log?: (message: string) => void
}

/** 工作观察与 Engine 控制共用已核验身份的连接。 */
export function createNativeServer(options: NativeServerOptions) {
  const localObservers = new Set<Link>()
  const clusterObservers = new Set<Link>()
  // 同样订阅全量投影的只读客户端和 WSS 伴侣不能代答本机密码。
  let desktopObservers = 0
  let revision = 0
  let pending: Promise<void> | undefined
  let localDirty = false
  let clusterDirty = false
  let closed = false
  let snapshots: Promise<unknown> = Promise.resolve()
  // 按作用域缓存上次向全部订阅者广播的投影正文（不含 revision），避免定时推送空转涨版本。
  const lastBroadcast: { all?: string; local?: string } = {}
  const refreshLinks = new Set<Link>()
  const runtimeRequests = new Map<Link, Map<string, Promise<NativeResponse>>>()
  const engineStops = new Map<string, { signature: string; result: Promise<NativeResponse> }>()
  const stops = new Map<string, {
    readonly session: string; readonly gen: number; readonly service: string; readonly nodeId?: ClusterNodeId; readonly targetServiceInstance?: string; readonly links: Set<Link>
    response?: Extract<NativeResponse, { t: 'native.stopped' }>
  }>()
  type ProjectionBody = Omit<NativeProjection, 'revision'>
  const buildProjectionBody = async (scope: 'all' | 'local'): Promise<ProjectionBody> => {
    const readWorks = scope === 'local' ? (options.localWorks ?? options.works) : options.works
    return {
      serviceInstance: options.identity.serviceInstance,
      accepting: options.accepting(),
      works: await readWorks(),
      scheduleSummary: options.scheduleSummary?.(scope),
      ...(options.configuration ? { configuration: options.configuration() } : {}),
      ...(options.mcpRevision ? { mcpRevision: options.mcpRevision() } : {}),
      ...(options.evidencePaths ? { evidencePaths: options.evidencePaths() } : {}),
      ...(scope === 'all' && options.cluster ? { cluster: options.cluster() } : {}),
    }
  }
  // 所有完整投影共用一条读取序列，晚完成的旧查询不能带着更高版本覆盖新事实。
  const snapshotBody = (scope: 'all' | 'local' = 'all'): Promise<{ readonly body: ProjectionBody; readonly serialized: string }> => {
    const next = snapshots.then(async () => {
      const body = await buildProjectionBody(scope)
      return { body, serialized: JSON.stringify(body) }
    })
    snapshots = next.catch(() => {})
    return next
  }
  const broadcastScope = async (scope: 'all' | 'local', observers: Set<Link>, forceLinks?: Set<Link>): Promise<void> => {
    const requested = forceLinks && forceLinks.size > 0 ? new Set(forceLinks) : undefined
    requested?.forEach(link => forceLinks!.delete(link))
    const { body, serialized } = await snapshotBody(scope)
    if (closed || observers.size === 0) return
    if (serialized !== lastBroadcast[scope]) {
      const projection: NativeProjection = { ...body, revision: ++revision }
      lastBroadcast[scope] = serialized
      for (const link of observers) {
        if (!link.closed) link.send({ t: 'native.projection', projection })
      }
      return
    }
    if (requested && requested.size > 0) {
      const activeRequested = [...requested].filter(link => !link.closed && observers.has(link))
      if (activeRequested.length > 0) {
        const projection: NativeProjection = { ...body, revision: ++revision }
        for (const link of activeRequested) link.send({ t: 'native.projection', projection })
      }
    }
  }
  const flush = (): void => {
    if (closed || pending !== undefined) return
    if (!localDirty && !clusterDirty) return
    pending = (async () => {
      while ((localDirty || clusterDirty) && !closed) {
        const pushLocal = localDirty && localObservers.size > 0
        const pushCluster = clusterDirty && clusterObservers.size > 0
        localDirty = false
        clusterDirty = false
        if (pushLocal) await broadcastScope('all', localObservers, refreshLinks)
        if (pushCluster) await broadcastScope('local', clusterObservers)
      }
    })().catch((error) => {
      options.log?.(`状态读取失败：${String(error)}`)
      for (const link of [...localObservers, ...clusterObservers]) link.send({ t: 'native.error', reason: '无法读取当前工作状态' })
    }).finally(() => {
      pending = undefined
      if (closed) return
      if (localObservers.size === 0) { localDirty = false; refreshLinks.clear() }
      if (clusterObservers.size === 0) clusterDirty = false
      if (localDirty || clusterDirty) flush()
    })
  }
  const changed = (scope: 'all' | 'local-only' = 'all'): void => {
    if (closed) return
    if (localObservers.size > 0) localDirty = true
    if (scope === 'all' && clusterObservers.size > 0) clusterDirty = true
    if (!localDirty && !clusterDirty) return
    flush()
  }
  const idsOf = (ids: readonly string[]) => ids.filter((id) => typeof id === 'string')
  const isRemoteNode = (nodeId: ClusterNodeId | undefined): nodeId is ClusterNodeId =>
    nodeId !== undefined && nodeId !== options.identity.nodeId
  const observe = (link: Link, scope: 'local' | 'all'): void => {
    if (closed) { link.close(); return }
    const observers = scope === 'local' ? clusterObservers : localObservers
    observers.add(link)
    link.onClose(() => {
      observers.delete(link)
      refreshLinks.delete(link)
      if (observers.size === 0) delete lastBroadcast[scope]
      runtimeRequests.delete(link)
      for (const stop of stops.values()) stop.links.delete(link)
    })
    void snapshotBody(scope).then(({ body, serialized }) => {
      if (link.closed || closed) return
      const projection: NativeProjection = { ...body, revision: ++revision }
      // 仅当新连接是该作用域唯一观察者时同步基线，避免跳过其他已有观察者尚未收到的变化。
      if (observers.size === 1 && observers.has(link)) lastBroadcast[scope] = serialized
      link.send({ t: 'native.welcome', identity: options.identity, projection })
    }).catch(() => {
      link.send({ t: 'native.error', reason: '无法读取工作记录' })
      link.close()
    })
  }

  return {
    changed,
    get hasDesktopObserver() { return desktopObservers > 0 },
    pushToPeers(message: ClusterPush): void {
      for (const link of clusterObservers) link.send(message)
    },
    acceptCompanion(link: Link): void {
      observe(link, 'all')
      link.onMessage(message => this.receive(link, message))
    },
    acceptClusterObserver(link: Link): void {
      observe(link, 'local')
    },
    close(): void {
      closed = true
      for (const link of [...localObservers, ...clusterObservers]) link.close()
      localObservers.clear()
      clusterObservers.clear()
      refreshLinks.clear()
      delete lastBroadcast.all
      delete lastBroadcast.local
      stops.clear()
    },
    receive(link: Link, raw: Wire, onDesktopClose?: () => void): boolean {
      if (raw.t === 'hello' && raw.role === 'observer') {
        if (localObservers.has(link)) return true
        const identity = options.identity
        if (raw.protocol !== identity.protocol || raw.source !== identity.source || normalizeDataDir(raw.base) !== normalizeDataDir(identity.base)) {
          link.send({ t: 'native.error', reason: 'App 与服务的协议、来源或数据位置不兼容，请退出原 App 后重试' })
          link.close()
          return true
        }
        observe(link, 'all')
        if (raw.answersQuestions) {
          desktopObservers++
          link.onClose(() => {
            desktopObservers--
            onDesktopClose?.()
          })
        }
        return true
      }
      if (!localObservers.has(link)) return false
      const message = raw as NativeRequest
      if (message.t.startsWith('companion.') && options.companion) {
        const rpc = message as CompanionRPC
        const reply = (result: Omit<CompanionResult, 'request' | 't'>) => link.send({ ...result, t: 'companion.result', request: rpc.request })
        void options.companion(rpc).then(reply, error => reply({ error: error instanceof Error ? error.message : String(error) }))
        return true
      }
      switch (message.t) {
        case 'native.engine.stop': {
          const failed = (error: string): NativeResponse => ({ t: 'native.engine.result', request: message.request, phase: 'failed', error })
          const signature = JSON.stringify(message)
          const previous = engineStops.get(message.request)
          if (previous) {
            if (previous.signature !== signature) link.send(failed('请求标识已用于另一动作'))
            else void previous.result.then(result => link.send(result))
            break
          }
          const target = message.identity, current = options.identity
          if (target.protocol !== current.protocol || target.source !== current.source || target.base !== current.base || target.serviceInstance !== current.serviceInstance || !options.engineStop) {
            link.send(failed('Engine 身份已改变，未停止当前服务')); break
          }
          // 动作的生命周期属于 Engine，不随本连接关闭取消。
          const result = options.engineStop(message.request, message.idleOnly === true).then(
            (): NativeResponse => ({ t: 'native.engine.result', request: message.request, phase: 'done' }),
            (error: unknown): NativeResponse => failed(String(error)),
          )
          engineStops.set(message.request, { signature, result })
          link.send({ t: 'native.engine.result', request: message.request, phase: 'accepted' })
          void result.then(response => link.send(response))
          // **落定即摘除**：去重只服务在途窗口（同 id 重放回执）；
          // 落定后重发的同名请求走新流程——engineStop 幂等（beginStop 有 in-flight 闸），
          // 不摘除则 Map 按停止请求数无界增长。
          void result.finally(() => { engineStops.delete(message.request) })
          break
        }
        case 'native.runtime.read': {
          const target = { t: 'native.runtime.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance }
          const failure = (error: string): NativeResponse => ({ ...target, error })
          if (closed || !options.accepting()) {
            link.send(failure('Engine 已重启或正在停止，请刷新状态')); break
          }
          const owned = runtimeRequests.get(link) ?? new Map<string, Promise<NativeResponse>>()
          runtimeRequests.set(link, owned)
          const previous = owned.get(message.request)
          if (previous !== undefined) {
            void previous.then(result => { if (!link.closed) link.send(result) })
            break
          }
          const result = (async (): Promise<NativeResponse> => {
            try {
              if (!options.runtime) return failure('运行状态不可用')
              return { ...target, ...await options.runtime.read() }
            } catch (error) { return failure(error instanceof Error ? error.message : String(error)) }
          })()
          owned.set(message.request, result)
          void result.then(response => { if (!link.closed) link.send(response) })
          // 落定即摘除：去重只服务在途窗口，避免长驻连接下按请求数无界增长。
          void result.finally(() => {
            if (owned.get(message.request) === result) {
              owned.delete(message.request)
              if (owned.size === 0 && runtimeRequests.get(link) === owned) runtimeRequests.delete(link)
            }
          })
          break
        }
        case 'native.memory':
        case 'native.memory.source': {
          const target = { t: 'native.memory.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance, session: message.session }
          if (isRemoteNode(message.nodeId)) {
            if (!options.remote) { link.send({ ...target, error: '当前服务不支持跨节点查询' }); break }
            void options.remote.memory(message.nodeId, message)
              .then(res => { if (!link.closed) link.send({ ...target, ...res }) }, err => { if (!link.closed) link.send({ ...target, error: String(err) }) })
            break
          }
          void readNativeMemory(options.store, message)
            .then(result => { if (!link.closed) link.send({ ...target, ...result }) })
          break
        }
        case 'native.sessions': {
          const target = { t: 'native.sessions.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance }
          const page = isRemoteNode(message.nodeId)
            ? options.remote?.sessions(message.nodeId, message)
            : options.sessions(message)
          if (!page) { link.send({ ...target, error: '当前服务不支持跨节点查询' }); break }
          void page.then(
            result => { if (!link.closed) link.send({ ...target, ...result }) },
            error => { if (!link.closed) link.send({ ...target, error: String(error) }) },
          )
          break
        }
        case 'native.session.manage': {
          const valid = !closed && options.accepting() && message.serviceInstance === options.identity.serviceInstance
          if (!valid) {
            const results = message.items.map(item => ({ ...item, ok: false, error: 'Engine 已重启或正在停止，请刷新状态' }))
            link.send({ t: 'native.session.managed', request: message.request, serviceInstance: options.identity.serviceInstance, results })
            break
          }
          const hasRemoteItems = message.items.some(item => isRemoteNode(item.nodeId))
          if (!hasRemoteItems) {
            const results = message.items.map(item => options.manage(item))
            link.send({ t: 'native.session.managed', request: message.request, serviceInstance: options.identity.serviceInstance, results })
            changed()
            break
          }
          void (async () => {
            const indexed = message.items.map((item, idx) => ({ item, idx }))
            const results: SessionManagementResult[] = new Array(message.items.length)
            const remoteByNode = new Map<ClusterNodeId, { item: SessionManagement; idx: number }[]>()
            for (const entry of indexed) {
              if (isRemoteNode(entry.item.nodeId)) {
                const list = remoteByNode.get(entry.item.nodeId) ?? []
                list.push(entry)
                remoteByNode.set(entry.item.nodeId, list)
              } else {
                results[entry.idx] = options.manage(entry.item)
              }
            }
            await Promise.all([...remoteByNode.entries()].map(async ([nodeId, group]) => {
              if (!options.remote) {
                for (const entry of group) results[entry.idx] = { ...entry.item, ok: false, error: '当前服务不支持跨节点管理' }
                return
              }
              try {
                const remoteRes = await options.remote.manage(nodeId, group.map(e => e.item))
                group.forEach((entry, i) => {
                  results[entry.idx] = remoteRes[i] ?? { ...entry.item, ok: false, error: '远端返回结果缺失' }
                })
              } catch (err) {
                const error = err instanceof Error ? err.message : String(err)
                for (const entry of group) results[entry.idx] = { ...entry.item, ok: false, error }
              }
            }))
            if (!link.closed) {
              link.send({ t: 'native.session.managed', request: message.request, serviceInstance: options.identity.serviceInstance, results })
            }
            changed()
          })()
          break
        }
        case 'native.history': {
          const target = { t: 'native.history.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance, session: message.session }
          if (isRemoteNode(message.nodeId)) {
            if (!options.remote) { link.send({ ...target, done: true, error: '当前服务不支持跨节点读取' }); break }
            void options.remote.history(message.nodeId, message)
              .then(res => { if (!link.closed) link.send({ ...target, ...res }) }, err => { if (!link.closed) link.send({ ...target, done: true, error: String(err) }) })
            break
          }
          void readNativeHistory(options.store, options.identity.serviceInstance, message)
            .then(res => { if (!link.closed) link.send({ ...target, ...res }) })
          break
        }
        case 'native.refresh':
          refreshLinks.add(link)
          changed()
          break
        case 'native.read':
          if (message.serviceInstance !== options.identity.serviceInstance) { link.send({ t: 'native.error', reason: 'Engine 身份已改变，未记录呈现' }); break }
          if (isRemoteNode(message.nodeId)) {
            if (options.remote && Array.isArray(message.ids)) {
              void options.remote.read(message.nodeId, idsOf(message.ids)).finally(() => changed())
            }
            break
          }
          if (Array.isArray(message.ids)) options.store.attention.markRead(idsOf(message.ids))
          changed()
          break
        case 'native.delivered':
          if (message.serviceInstance !== options.identity.serviceInstance) { link.send({ t: 'native.error', reason: 'Engine 身份已改变，未记录投递' }); break }
          if (Array.isArray(message.ids)) {
            const receiver = typeof message.receiver === 'string' && message.receiver.trim() !== '' ? message.receiver : 'local'
            if (isRemoteNode(message.nodeId)) {
              if (options.remote) {
                void options.remote.delivered(message.nodeId, receiver, idsOf(message.ids)).finally(() => changed())
              }
              break
            }
            void (options.localWorks ? options.localWorks() : options.works()).then(works => {
              if (closed) return
              const valid = new Set(works.filter(work => !work.archived && work.currentNotice?.unread).map(work => work.currentNotice!.id))
              options.store.attention.markDelivered(idsOf(message.ids).filter(id => valid.has(id)), receiver)
              changed()
            }).catch(() => { if (!closed) changed() })
          }
          break
        case 'native.inspect':
          if (typeof message.session !== 'string' || typeof message.request !== 'string') break
          if (isRemoteNode(message.nodeId)) {
            if (!options.remote) {
              link.send({ t: 'native.inspected', request: message.request, error: '当前服务不支持跨节点查询' })
              break
            }
            void options.remote.inspect(message.nodeId, message.session).then(
              res => {
                if (!link.closed) {
                  link.send(res.work !== undefined
                    ? { t: 'native.inspected', request: message.request, work: res.work }
                    : { t: 'native.inspected', request: message.request, error: res.error ?? '该会话已不可达' })
                }
              },
              () => { if (!link.closed) link.send({ t: 'native.inspected', request: message.request, error: '读取远端记录失败' }) },
            )
            break
          }
          void options.inspect(message.session).then(work => {
            link.send(work !== undefined
              ? { t: 'native.inspected', request: message.request, work }
              : { t: 'native.inspected', request: message.request, error: '该会话已不可达' })
          }).catch(() => link.send({ t: 'native.inspected', request: message.request, error: '读取记录失败' }))
          break
        case 'native.stop': {
          const previous = stops.get(message.request)
          if (previous !== undefined) {
            if (
              previous.session !== message.session
              || previous.gen !== message.gen
              || previous.service !== message.serviceInstance
              || previous.nodeId !== message.nodeId
              || previous.targetServiceInstance !== message.targetServiceInstance
            ) {
              link.send({ t: 'native.error', reason: '停止请求标识已用于另一目标，请刷新后重试' })
            } else {
              previous.links.add(link)
              if (previous.response !== undefined) link.send(previous.response)
            }
            break
          }
          if (message.serviceInstance !== options.identity.serviceInstance || !options.accepting()) {
            link.send({ t: 'native.stopped', request: message.request, session: message.session, phase: 'unconfirmed', note: '服务已重启或正在退出，请刷新当前状态' })
            changed()
            break
          }
          if (isRemoteNode(message.nodeId)) {
            if (!options.remote) {
              link.send({ t: 'native.stopped', request: message.request, session: message.session, phase: 'unconfirmed', note: '当前服务不支持跨节点停止' })
              break
            }
            const remoteStop: NonNullable<ReturnType<typeof stops.get>> = {
              session: message.session,
              gen: message.gen,
              service: message.serviceInstance,
              nodeId: message.nodeId,
              ...(message.targetServiceInstance === undefined ? {} : { targetServiceInstance: message.targetServiceInstance }),
              links: new Set([link]),
            }
            stops.set(message.request, remoteStop)
            void options.remote.stop(message.nodeId, message.session, message.gen, message.targetServiceInstance).then(
              res => {
                remoteStop.response = {
                  t: 'native.stopped',
                  request: message.request,
                  session: message.session,
                  phase: res.phase,
                  ...(res.note === undefined ? {} : { note: res.note }),
                }
                for (const observer of remoteStop.links) {
                  if (!observer.closed) observer.send(remoteStop.response)
                }
                stops.delete(message.request)
                changed()
              },
              () => {
                remoteStop.response = {
                  t: 'native.stopped',
                  request: message.request,
                  session: message.session,
                  phase: 'unconfirmed',
                  note: '远端停止请求发送失败',
                }
                for (const observer of remoteStop.links) {
                  if (!observer.closed) observer.send(remoteStop.response)
                }
                stops.delete(message.request)
              },
            )
            break
          }
          if (
            message.targetServiceInstance !== undefined
            && message.targetServiceInstance !== options.identity.serviceInstance
          ) {
            link.send({
              t: 'native.stopped',
              request: message.request,
              session: message.session,
              phase: 'unconfirmed',
              note: '目标 Engine 实例已重启或变更，请刷新当前状态',
            })
            changed()
            break
          }
          const stop: NonNullable<ReturnType<typeof stops.get>> = {
            session: message.session,
            gen: message.gen,
            service: message.serviceInstance,
            ...(message.nodeId === undefined ? {} : { nodeId: message.nodeId }),
            ...(message.targetServiceInstance === undefined ? {} : { targetServiceInstance: message.targetServiceInstance }),
            links: new Set([link]),
          }
          stops.set(message.request, stop)
          options.stop(message.session, message.gen, (phase, note) => {
            stop.response = { t: 'native.stopped', request: message.request, session: message.session, phase, ...(note === undefined ? {} : { note }) }
            for (const observer of stop.links) observer.send(stop.response)
            if (phase !== 'accepted') stops.delete(message.request)
          })
          break
        }
        case 'native.question.answer':
        case 'native.goal.toggle': {
          const reply = (res: { readonly ok: boolean; readonly note?: string; readonly error?: string }) => {
            if (!link.closed) {
              link.send({
                t: 'native.action.result',
                request: message.request,
                serviceInstance: options.identity.serviceInstance,
                ok: res.ok,
                ...(res.note === undefined ? {} : { note: res.note }),
                ...(res.error === undefined ? {} : { error: res.error }),
              })
            }
          }
          if (closed || !options.accepting() || message.serviceInstance !== options.identity.serviceInstance) {
            reply({ ok: false, error: 'Engine 已重启或正在停止，请刷新状态' })
            break
          }
          if (isRemoteNode(message.nodeId)) {
            if (!options.remote) { reply({ ok: false, error: '当前服务不支持跨节点交互' }); break }
            if (message.t === 'native.question.answer') {
              if (message.answer.kind === 'secret-auth') { reply({ ok: false, error: '请在引擎所在的 Mac 上完成认证' }); break }
              void options.remote.answerQuestion(message.nodeId, message.answer).then(reply, () => reply({ ok: false, error: '处理远端挂起问题失败' }))
              break
            }
            void options.remote.toggleGoal(message.nodeId, {
              session: message.session, action: message.action, ...(message.text === undefined ? {} : { text: message.text }),
            }).then(reply, err => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }))
            break
          }
          if (message.t === 'native.question.answer') {
            if (!options.answerQuestion) { reply({ ok: false, error: '当前服务不支持回答挂起问题' }); break }
            // 秘文隔离：绝不写入任何诊断日志，处理失败也不回显原始 answer/secret。
            void options.answerQuestion(message.answer)
              .then(reply, () => reply({ ok: false, error: '处理挂起问题失败' }))
            break
          }
          if (!options.toggleGoal) { reply({ ok: false, error: '当前服务不支持切换 /goal' }); break }
          void options.toggleGoal({
            session: message.session,
            action: message.action,
            ...(message.text === undefined ? {} : { text: message.text }),
          }).then(reply, err => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }))
          break
        }
        case 'native.cluster.action': {
          const fallbackProjection = (): ClusterProjection =>
            options.cluster ? options.cluster() : { listen: { enabled: false, host: CLUSTER_DEFAULT_HOST, port: CLUSTER_DEFAULT_PORT }, listening: false, peers: [] }
          const replyError = (error: string) => {
            if (!link.closed) {
              link.send({
                t: 'native.cluster.result',
                request: message.request,
                serviceInstance: options.identity.serviceInstance,
                ok: false,
                projection: fallbackProjection(),
                error,
              })
            }
          }
          if (closed || !options.accepting() || message.serviceInstance !== options.identity.serviceInstance) {
            replyError('Engine 已重启或正在停止，请刷新状态')
            break
          }
          if (!options.applyClusterAction) {
            replyError('当前服务不支持集群管理')
            break
          }
          void options.applyClusterAction(message.action).then(
            (res) => {
              if (!link.closed) {
                link.send({
                  t: 'native.cluster.result',
                  request: message.request,
                  serviceInstance: options.identity.serviceInstance,
                  ok: res.ok,
                  projection: res.projection,
                  ...(res.ok && res.encodedInvite !== undefined ? { encodedInvite: res.encodedInvite } : {}),
                  ...(res.ok && res.nodeId !== undefined ? { nodeId: res.nodeId } : {}),
                  ...(res.ok ? {} : { error: res.error }),
                })
              }
              changed('local-only')
            },
            err => replyError(err instanceof Error ? err.message : String(err)),
          )
          break
        }
      }
      return true
    },
  }
}
