import { memoryWorkspace, readMemory, readMemorySource } from '@magic/host'
import { readSessionDisplayHistory } from '@magic/conversation'
import { normalizeDataDir } from '@magic/host'
import { CLUSTER_DEFAULT_HOST, CLUSTER_DEFAULT_PORT, CONTROL_DIRECTORY_LIMIT, CONTROL_FRAME_BUDGET_BYTES } from '@magic/contracts'
import { fitEntryToWire, wireBytesOf } from './wire-view.ts'
import type { ClusterAction, ClusterProjection, NativeProjection, NativeRequest, NativeResponse, NativeWork, NativeSession, QuestionAnswer, SessionManagement, SessionManagementResult, Entry, KernelEvent, ServiceIdentity, StopPhase, Wire } from '@magic/contracts'
import type { ClusterActionOutcome } from './cluster.ts'
import type { RecordsStore } from '@magic/data'
import type { Link } from '@magic/host'

export type NativeServerOptions = {
  readonly record?: (level: 'debug' | 'warn', event: string, request: string) => void
  readonly identity: ServiceIdentity
  readonly store: RecordsStore
  readonly accepting: () => boolean
  readonly inspect: (session: string) => Promise<NativeWork | undefined>
  readonly works: () => Promise<readonly NativeWork[]>
  readonly sessions: (query: { archived?: boolean; workspace?: readonly string[]; search?: string }) => Promise<readonly NativeSession[]>
  readonly manage: (item: SessionManagement) => SessionManagementResult
  readonly configuration?: () => NativeProjection['configuration']
  /** 证据目录路径列表（§3.1：仅路径不含正文）——设置页「复制路径/Finder 打开」的取材。 */
  readonly evidencePaths?: () => readonly string[]
  readonly engineStop?: (request: string, idleOnly: boolean) => Promise<void>
  readonly stop: (session: string, gen: number, report: (phase: StopPhase, note?: string) => void) => void
  readonly runtime?: { read(): Promise<Pick<Extract<NativeResponse, { t: 'native.runtime.result' }>, 'mcp' | 'canChangeData'>>; reconnect(session: string, gen: number, name: string): Promise<string> }
  readonly answerQuestion?: (answer: QuestionAnswer) => Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  readonly toggleGoal?: (input: { readonly session: string; readonly action: 'set' | 'clear'; readonly text?: string }) => Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  readonly resolveCollaboration?: (input: { readonly session: string; readonly delegation: number; readonly action: 'receive' | 'abandon' }) => Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }>
  readonly cluster?: () => ClusterProjection
  readonly applyClusterAction?: (action: ClusterAction) => Promise<ClusterActionOutcome>
  readonly log?: (message: string) => void
}

/** 工作观察与 Engine 控制共用已核验身份的连接。 */
export function createNativeServer(options: NativeServerOptions) {
  const observers = new Set<Link>()
  let revision = 0
  let pending: Promise<void> | undefined
  let dirty = false
  let closed = false
  let snapshots: Promise<unknown> = Promise.resolve()
  const runtimeRequests = new Map<Link, Map<string, { signature: string; result: Promise<NativeResponse> }>>()
  const engineStops = new Map<string, { signature: string; result: Promise<NativeResponse> }>()
  const stops = new Map<string, {
    readonly session: string; readonly gen: number; readonly service: string; readonly links: Set<Link>
    response?: Extract<NativeResponse, { t: 'native.stopped' }>
  }>()
  // 所有完整投影共用一条读取序列，晚完成的旧查询不能带着更高版本覆盖新事实。
  const snapshot = (): Promise<NativeProjection> => {
    const next = snapshots.then(async () => ({
      serviceInstance: options.identity.serviceInstance,
      revision: ++revision,
      accepting: options.accepting(),
      works: await options.works(),
      ...(options.configuration ? { configuration: options.configuration() } : {}),
      ...(options.evidencePaths ? { evidencePaths: options.evidencePaths() } : {}),
      ...(options.cluster ? { cluster: options.cluster() } : {}),
    }))
    snapshots = next.catch(() => {})
    return next
  }
  const changed = (): void => {
    if (closed || observers.size === 0) return
    dirty = true
    if (pending !== undefined) return
    pending = (async () => {
      while (dirty && !closed) {
        dirty = false
        const projection = await snapshot()
        for (const link of observers) link.send({ t: 'native.projection', projection })
      }
    })().catch((error) => {
      options.log?.(`状态读取失败：${String(error)}`)
      for (const link of observers) link.send({ t: 'native.error', reason: '无法读取当前工作状态' })
    }).finally(() => { pending = undefined })
  }
  const idsOf = (ids: readonly string[]) => ids.filter((id) => typeof id === 'string')

  return {
    changed,
    attached(request: string, session: string | null): void {
      for (const link of observers) link.send({ t: 'native.attached', request, session })
    },
    close(): void {
      closed = true
      for (const link of observers) link.close()
      observers.clear()
      stops.clear()
    },
    receive(link: Link, raw: Wire): boolean {
      if (raw.t === 'hello' && raw.role === 'observer') {
        if (observers.has(link)) return true
        const identity = options.identity
        if (raw.protocol !== identity.protocol || raw.version !== identity.version || raw.source !== identity.source || normalizeDataDir(raw.base) !== normalizeDataDir(identity.base)) {
          link.send({ t: 'native.error', reason: 'App 与服务的版本、来源或数据位置不同，请退出原 App 后重试' })
          link.close()
          return true
        }
        observers.add(link)
        link.onClose(() => {
          observers.delete(link); runtimeRequests.delete(link)
          for (const stop of stops.values()) stop.links.delete(link)
        })
        void snapshot().then((projection) => {
          if (!link.closed) link.send({ t: 'native.welcome', identity, projection })
        }).catch(() => { link.send({ t: 'native.error', reason: '无法读取工作记录' }); link.close() })
        return true
      }
      if (!observers.has(link)) return false
      const message = raw as NativeRequest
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
          if (target.protocol !== current.protocol || target.version !== current.version || target.source !== current.source || target.base !== current.base || target.serviceInstance !== current.serviceInstance || !options.engineStop) {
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
          // **落定即摘除**（P1 修复）：去重只服务在途窗口（同 id 重放回执）；
          // 落定后重发的同名请求走新流程——engineStop 幂等（beginStop 有 in-flight 闸），
          // 不摘除则 Map 按停止请求数无界增长。
          void result.finally(() => { engineStops.delete(message.request) })
          break
        }
        case 'native.runtime.read': case 'native.runtime.reconnect': {
          const target = { t: 'native.runtime.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance }
          const failure = (error: string): NativeResponse => ({ ...target, error })
          if (closed || !options.accepting() || (message.t === 'native.runtime.reconnect' && message.serviceInstance !== options.identity.serviceInstance)) {
            link.send(failure('Engine 已重启或正在停止，请刷新状态')); break
          }
          const owned = runtimeRequests.get(link) ?? new Map<string, { signature: string; result: Promise<NativeResponse> }>()
          runtimeRequests.set(link, owned)
          const signature = JSON.stringify(message)
          const previous = owned.get(message.request)
          if (previous !== undefined) {
            if (previous.signature !== signature) link.send(failure('请求标识已用于另一动作'))
            else void previous.result.then(result => { if (!link.closed) link.send(result) })
            break
          }
          const result = (async (): Promise<NativeResponse> => {
            try {
              if (!options.runtime) return failure('运行状态不可用')
              const note = message.t === 'native.runtime.reconnect' ? await options.runtime.reconnect(message.session, message.gen, message.name) : undefined
              return { ...target, ...await options.runtime.read(), ...(note === undefined ? {} : { note }) }
            } catch (error) { return failure(error instanceof Error ? error.message : String(error)) }
          })()
          owned.set(message.request, { signature, result })
          void result.then(response => { if (!link.closed) link.send(response) })
          break
        }
        case 'native.knowledge': {
          const target = { t: 'native.knowledge.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance, session: message.session }
          void (async () => {
            const workspace = await memoryWorkspace(options.store, message.session, [])
            return { ...target, knowledge: options.store.forWorkspace(workspace).knowledge.search(message.query ?? {}) }
          })().catch(error => ({ ...target, error: String(error) })).then(response => { if (!link.closed) link.send(response) })
          break
        }
        case 'native.memory':
        case 'native.memory.source': {
          const target = { t: 'native.memory.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance, session: message.session }
          void (async () => {
            const workspace = await memoryWorkspace(options.store, message.session, [])
            const records = options.store.forWorkspace(workspace)
            if (message.t === 'native.memory.source') return { ...target, material: await readMemorySource(records, message) }
            const data = await readMemory(records, message.session, workspace, message)
            return { ...target, notes: data.notes }
          })().then(result => { if (!link.closed) link.send(result) }, error => { if (!link.closed) link.send({ ...target, error: String(error) }) })
          break
        }
        case 'native.sessions': {
          const target = { t: 'native.sessions.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance }
          void options.sessions(message).then(
            sessions => {
              const page = sessions.slice(0, CONTROL_DIRECTORY_LIMIT)
              link.send({
                ...target, sessions: page,
                ...(sessions.length > page.length ? { total: sessions.length, truncated: true as const } : {}),
              })
            },
            error => link.send({ ...target, error: String(error) }),
          )
          break
        }
        case 'native.session.manage': {
          const valid = !closed && options.accepting() && message.serviceInstance === options.identity.serviceInstance
          const results = message.items.map(item => valid ? options.manage(item) : { ...item, ok: false, error: 'Engine 已重启或正在停止，请刷新状态' })
          link.send({ t: 'native.session.managed', request: message.request, serviceInstance: options.identity.serviceInstance, results })
          changed()
          break
        }
        case 'native.history': {
          const target = { t: 'native.history.result' as const, request: message.request, serviceInstance: options.identity.serviceInstance, session: message.session }
          void (async () => {
            try {
              const session = message.source?.session ?? message.session
              const root = (id: string) => options.store.collaboration.collaborationForSession(id)?.originSessionId ?? id
              if (!options.store.hasSession(session) || root(session) !== root(message.session)) throw new Error('来源不属于该会话或已不可达')
              const anchor = message.source?.entry ?? message.source?.event
              const before = message.after === undefined && anchor !== undefined ? await options.store.readEntriesBack(session, anchor, 25) : []
              const from = message.after === undefined ? before[0]?.id ?? anchor ?? 0 : message.after + 1
              /**
               * 按**字节**装，不按条数——App 的 `JSONLines` 残留超过 8MiB 会抛错，
               * 一条 9MB 的旧记录就能让整条观察连接掉线（2026-11-21 审计）。
               * 单条先压到半帧预算；装不下下一帧就 `done:false + next`，续读不丢条。
               */
              const budget = CONTROL_FRAME_BUDGET_BYTES - 64 * 1024
              const entries: Entry[] = []
              let used = wireBytesOf({ ...target, entries: [], events: [] })
              let done = true
              for await (const raw of readSessionDisplayHistory(options.store, session, { from })) {
                const fitted = fitEntryToWire(raw, Math.floor(budget / 2))
                if (entries.length > 0 && used + fitted.bytes > budget) { done = false; break }
                entries.push(fitted.entry)
                used += fitted.bytes
                if (entries.length === 50) { done = false; break }
              }
              const events: KernelEvent[] = []
              if (message.source?.event !== undefined) {
                const event = options.store.readEvent(session, message.source.event)
                if (event !== undefined) events.push(event)
                if (events.length === 0) throw new Error('原事件暂不可达，请重新读取')
              }
              link.send({ ...target, entries, events, done, ...(done ? {} : { truncated: true as const }), ...(!done && entries.length > 0 ? { next: entries.at(-1)!.id } : {}) })
            } catch (error) { link.send({ ...target, done: true, error: error instanceof Error ? error.message : String(error) }) }
          })()
          break
        }
        case 'native.refresh': changed(); break
        case 'native.read':
          if (message.serviceInstance !== options.identity.serviceInstance) { link.send({ t: 'native.error', reason: 'Engine 身份已改变，未记录呈现' }); break }
          if (Array.isArray(message.ids)) options.store.attention.markRead(idsOf(message.ids))
          changed()
          break
        case 'native.delivered':
          if (message.serviceInstance !== options.identity.serviceInstance) { link.send({ t: 'native.error', reason: 'Engine 身份已改变，未记录投递' }); break }
          if (Array.isArray(message.ids)) {
            const receiver = typeof message.receiver === 'string' && message.receiver.trim() !== '' ? message.receiver : 'local'
            void options.works().then(works => {
              if (closed) return
              const valid = new Set(works.filter(work => !work.archived && !work.terminalOpen && work.currentNotice?.unread).map(work => work.currentNotice!.id))
              options.store.attention.markDelivered(idsOf(message.ids).filter(id => valid.has(id)), receiver)
              // 只在**送达落账之后**推投影（P1 修复：此前在等待读数前就同步推了一次旧状态）；
              // 读数失败也要推一次——否则「已读」事实丢失且无人知情。
              changed()
            }).catch(() => { if (!closed) changed() })
          }
          break
        case 'native.inspect':
          if (typeof message.session !== 'string' || typeof message.request !== 'string') break
          void options.inspect(message.session).then(work => {
            link.send(work !== undefined
              ? { t: 'native.inspected', request: message.request, work }
              : { t: 'native.inspected', request: message.request, error: '该会话已不可达' })
          }).catch(() => link.send({ t: 'native.inspected', request: message.request, error: '读取记录失败' }))
          break
        case 'native.stop': {
          const previous = stops.get(message.request)
          if (previous !== undefined) {
            if (previous.session !== message.session || previous.gen !== message.gen || previous.service !== message.serviceInstance) {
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
          const stop: NonNullable<ReturnType<typeof stops.get>> = {
            session: message.session, gen: message.gen, service: message.serviceInstance, links: new Set([link]),
          }
          stops.set(message.request, stop)
          options.stop(message.session, message.gen, (phase, note) => {
            stop.response = { t: 'native.stopped', request: message.request, session: message.session, phase, ...(note === undefined ? {} : { note }) }
            for (const observer of stop.links) observer.send(stop.response)
            // **终局即摘除**（P1 修复）：去重与回执重放只服务在途窗口；终局后重发的同名
            // 请求走新流程——停止幂等（重复停止照收），不摘除则 Map 无界增长。
            if (phase !== 'accepted') stops.delete(message.request)
          })
          break
        }
        case 'native.question.answer':
        case 'native.goal.toggle':
        case 'native.collaboration.resolve': {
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
          if (message.t === 'native.question.answer') {
            if (!options.answerQuestion) { reply({ ok: false, error: '当前服务不支持回答挂起问题' }); break }
            // 秘文隔离：绝不写入任何诊断日志，处理失败也不回显原始 answer/secret。
            void options.answerQuestion(message.answer)
              .then(reply, () => reply({ ok: false, error: '处理挂起问题失败' }))
            break
          }
          if (message.t === 'native.goal.toggle') {
            if (!options.toggleGoal) { reply({ ok: false, error: '当前服务不支持切换 /goal' }); break }
            void options.toggleGoal({
              session: message.session,
              action: message.action,
              ...(message.text === undefined ? {} : { text: message.text }),
            }).then(reply, err => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }))
            break
          }
          if (!options.resolveCollaboration) { reply({ ok: false, error: '当前服务不支持处理交付认收' }); break }
          void options.resolveCollaboration({
            session: message.session,
            delegation: message.delegation,
            action: message.action,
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
              changed()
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
