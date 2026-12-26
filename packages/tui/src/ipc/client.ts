import { isAbsolute } from 'node:path'
import type { Socket } from 'bun'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_FULL_VERSION,
  type ClientToManager,
  type ClusterAction,
  type ClusterNodeId,
  type ClusterProjection,
  type Command,
  type DiagnosticsChange,
  type KernelEvent,
  type ManagerToClient,
  type McpProbeRow,
  type ModelSwitchRequest,
  type QuestionAnswer,
  type QuestionRequest,
  type ResumeResolution,
  type RunNotice,
  type RunRow,
  type RunSnapshot,
  type ServiceIdentity,
  type SessionId,
  type StopPhase,
  type StopScope,
  type UserPreferences,
  type WorkContextSnapshot,
  type WorkspaceCandidate,
} from '@magic/protocol'
import { assertHostIdentity, normalizeDataDir, softwareSource } from './discovery.ts'
import { linkOf, socketHandlers, type Link } from './link.ts'

export class ManagerRefused extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'ManagerRefused'
  }
}

export type StopReport = {
  readonly session: SessionId
  readonly scope: StopScope
  readonly phase: StopPhase
  readonly note?: string
}

export type ClusterResultMessage = Extract<ManagerToClient, { t: 'cluster.result' }>

export type TargetStatusEvent = {
  readonly nodeId: ClusterNodeId
  readonly nodeName: string
  readonly state: 'online' | 'reconnecting' | 'offline'
  readonly message?: string
}

export type SwitchTargetInput = {
  readonly nodeId?: ClusterNodeId
  readonly workspace?: string
  readonly session?: SessionId
  readonly mode?: 'new' | 'resume'
}

export type SwitchTargetResult =
  | { readonly ok: true; readonly context: WorkContextSnapshot }
  | { readonly ok: false; readonly error: string }

export type WorkspaceListResult =
  | { readonly ok: true; readonly workspaces: readonly WorkspaceCandidate[] }
  | { readonly ok: false; readonly error: string }

export type WorkspaceValidateResult =
  | { readonly ok: true; readonly resolvedPath: string; readonly gitRepo?: string }
  | { readonly ok: false; readonly error: string }

export type ManagerClient = {
  readonly conn: number
  readonly base: string
  readonly identity: ServiceIdentity
  readonly mcp: readonly McpProbeRow[]
  readonly evidencePaths: readonly string[]
  readonly resume: ResumeResolution | undefined
  readonly preferences: UserPreferences | undefined
  readonly workContext: WorkContextSnapshot | undefined
  readonly targetStatus: TargetStatusEvent | undefined
  onWorkContext(listener: (context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void): () => void
  onTargetStatus(listener: (status: TargetStatusEvent) => void): () => void
  switchTarget(input: SwitchTargetInput): Promise<SwitchTargetResult>
  listWorkspaces(nodeId?: ClusterNodeId): Promise<WorkspaceListResult>
  validateWorkspace(path: string, nodeId?: ClusterNodeId): Promise<WorkspaceValidateResult>
  gen(): number | null
  runs(): readonly RunRow[]
  onRuns(listener: (rows: readonly RunRow[], revision: number) => void): void
  onResumed(listener: (gen: number, snapshot: RunSnapshot) => void): void
  onTarget(listener: (session: string | null) => void): void
  onDetached(listener: (why: string) => void): void
  onEvent(listener: (event: KernelEvent, gen: number | null) => void): void
  stop(session: SessionId, scope: StopScope): void
  confirmStop(session: SessionId): void
  onStopped(listener: (report: StopReport) => void): void
  readonly unread: readonly RunNotice[]
  onNotice(listener: (notice: RunNotice) => void): void
  onLine(listener: (text: string) => void): void
  onQuestion(
    listener: (
      event:
        | { readonly kind: 'request'; readonly question: QuestionRequest }
        | { readonly kind: 'settled'; readonly requestId: string },
    ) => void,
  ): void
  answerQuestion(answer: QuestionAnswer): void
  readCluster(): void
  clusterAction(action: ClusterAction, requestId?: string): string
  onClusterState(listener: (cluster: ClusterProjection) => void): () => void
  onClusterResult(listener: (result: ClusterResultMessage) => void): () => void
  onClose(listener: (error?: Error) => void): void
  send(command: Command): void
  markRead(ids: readonly string[]): void
  close(): void
  readonly closed: boolean
}

export type ConnectOptions = {
  readonly reattach?: boolean
  readonly expectedIdentity?: ServiceIdentity
  readonly diagnostics?: DiagnosticsChange | undefined
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly session?: string | undefined
  readonly switch?: ModelSwitchRequest | undefined
  readonly cwd?: string | undefined
  readonly nodeId?: ClusterNodeId | undefined
  readonly workspace?: string | undefined
  readonly label?: string | undefined
  readonly timeoutMs?: number | undefined
}

export function executionEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
  )
}

function establishesWork(cmd: Command): boolean {
  return (
    (cmd.type === 'input.submit' && cmd.local !== true) ||
    (cmd.type === 'collaboration.input' && cmd.input.local !== true) ||
    (cmd.type === 'input.manage' && (cmd.action === 'continue' || cmd.action === 'consume' || cmd.action === 'retry')) ||
    cmd.type === 'btw.ask'
  )
}

/** 连接 Engine Unix Socket 并完成 hello/welcome 握手；无监听返回 undefined，拒绝或身份不符抛错。 */
export async function connectManager(
  socketPath: string,
  options: ConnectOptions = {},
): Promise<ManagerClient | undefined> {
  const environment = executionEnvironment(options.environment ?? process.env)
  let socket: Socket<unknown>
  try {
    socket = (await Bun.connect({ unix: socketPath, socket: socketHandlers() })) as Socket<unknown>
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return undefined
    throw new Error(`无法连接 Magic Code 服务 ${socketPath}：${error instanceof Error ? error.message : String(error)}`)
  }

  const link = linkOf<ManagerToClient>(socket)
  let gen: number | null = null
  let target: string | null | undefined
  let targetRevision = 0
  let runRows: readonly RunRow[] = []
  let runRevision = 0
  let evidencePaths: readonly string[] = []
  let preferences: UserPreferences | undefined
  let closeError: Error | undefined
  let pendingEvents: { event: KernelEvent; gen: number | null }[] = []
  let pendingNotices: RunNotice[] | undefined = []
  let eventsReady = false
  const eventListeners: ((event: KernelEvent, gen: number | null) => void)[] = []
  const targetListeners: ((session: string | null) => void)[] = []
  const runListeners: ((rows: readonly RunRow[], revision: number) => void)[] = []
  const resumedListeners: ((gen: number, snapshot: RunSnapshot) => void)[] = []
  const noticeListeners: ((notice: RunNotice) => void)[] = []
  const stoppedListeners: ((report: StopReport) => void)[] = []
  const detachedListeners: ((why: string) => void)[] = []
  let lateDetached: string | undefined
  const lineListeners: ((text: string) => void)[] = []
  let pendingLines: string[] = []
  const questionListeners: ((
    event:
      | { readonly kind: 'request'; readonly question: QuestionRequest }
      | { readonly kind: 'settled'; readonly requestId: string },
  ) => void)[] = []
  let latestCluster: ClusterProjection | undefined
  let clusterRevision = 0
  const clusterStateListeners: ((cluster: ClusterProjection) => void)[] = []
  const clusterResultListeners: ((result: ClusterResultMessage) => void)[] = []
  let latestWorkContext: WorkContextSnapshot | undefined
  let workContextRevision = 0
  let latestTargetStatus: TargetStatusEvent | undefined
  let targetStatusRevision = 0
  const workContextListeners: ((context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void)[] = []
  const targetStatusListeners: ((status: TargetStatusEvent) => void)[] = []
  const pendingSwitches = new Map<
    string,
    { readonly resolve: (res: SwitchTargetResult) => void; readonly timer: ReturnType<typeof setTimeout> }
  >()
  const pendingWorkspaceLists = new Map<
    string,
    { readonly resolve: (res: WorkspaceListResult) => void; readonly timer: ReturnType<typeof setTimeout> }
  >()
  const pendingWorkspaceValidates = new Map<
    string,
    { readonly resolve: (res: WorkspaceValidateResult) => void; readonly timer: ReturnType<typeof setTimeout> }
  >()
  let lateResumed: { gen: number; snapshot: RunSnapshot } | undefined

  link.onMessage((message) => {
    switch (message.t) {
      case 'welcome':
        runRows = message.runs
        runRevision = message.revision
        evidencePaths = message.evidencePaths ?? []
        preferences = message.preferences
        latestWorkContext = message.workContext
        if (message.workContext !== undefined) workContextRevision += 1
        return
      case 'target.context':
        latestWorkContext = message.context
        workContextRevision += 1
        if (latestTargetStatus !== undefined && latestTargetStatus.nodeId !== message.context.origin.nodeId) {
          latestTargetStatus = undefined
          targetStatusRevision += 1
        }
        for (const listener of [...workContextListeners]) listener(message.context)
        return
      case 'target.status':
        latestTargetStatus = {
          nodeId: message.nodeId,
          nodeName: message.nodeName,
          state: message.state,
          ...(message.message === undefined ? {} : { message: message.message }),
        }
        targetStatusRevision += 1
        for (const listener of [...targetStatusListeners]) listener(latestTargetStatus)
        return
      case 'target.switched': {
        const pending = pendingSwitches.get(message.requestId)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingSwitches.delete(message.requestId)
        }
        if (message.ok && message.context !== undefined) {
          gen = message.target?.gen ?? null
          target = message.target?.session ?? null
          targetRevision += 1
          runRows = []
          runRevision = -1
          lateDetached = undefined
          lateResumed = undefined
          for (const listener of [...targetListeners]) listener(target)
          latestWorkContext = message.context
          workContextRevision += 1
          if (latestTargetStatus !== undefined && latestTargetStatus.nodeId !== message.context.origin.nodeId) {
            latestTargetStatus = undefined
            targetStatusRevision += 1
          }
          for (const listener of [...workContextListeners]) listener(message.context, { switched: true })
          pending?.resolve({ ok: true, context: message.context })
        } else {
          pending?.resolve({ ok: false, error: message.error ?? '目标切换失败' })
        }
        return
      }
      case 'workspace.list.result': {
        const pending = pendingWorkspaceLists.get(message.requestId)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingWorkspaceLists.delete(message.requestId)
          pending.resolve(
            message.ok
              ? { ok: true, workspaces: message.workspaces ?? [] }
              : { ok: false, error: message.error ?? '读取工作区列表失败' },
          )
        }
        return
      }
      case 'workspace.validate.result': {
        const pending = pendingWorkspaceValidates.get(message.requestId)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingWorkspaceValidates.delete(message.requestId)
          pending.resolve(
            message.ok && message.resolvedPath !== undefined
              ? {
                  ok: true,
                  resolvedPath: message.resolvedPath,
                  ...(message.gitRepo === undefined ? {} : { gitRepo: message.gitRepo }),
                }
              : { ok: false, error: message.error ?? '工作区校验失败' },
          )
        }
        return
      }
      case 'runs':
        runRows = message.rows
        runRevision = message.revision
        for (const listener of [...runListeners]) listener(runRows, message.revision)
        return
      case 'target':
        gen = message.gen
        target = message.session
        targetRevision += 1
        lateDetached = undefined
        if (lateResumed?.gen !== gen) lateResumed = undefined
        for (const listener of [...targetListeners]) listener(target)
        return
      case 'detached':
        gen = null
        lateResumed = undefined
        lateDetached = message.why
        for (const listener of [...detachedListeners]) listener(message.why)
        return
      case 'ev':
        if (!eventsReady) pendingEvents.push({ event: message.event, gen: message.gen })
        else for (const listener of [...eventListeners]) listener(message.event, message.gen)
        return
      case 'resumed':
        lateResumed = { gen: message.gen, snapshot: message.snapshot }
        for (const listener of [...resumedListeners]) listener(message.gen, message.snapshot)
        return
      case 'notice':
        if (pendingNotices !== undefined) pendingNotices.push(message.notice)
        else for (const listener of [...noticeListeners]) listener(message.notice)
        return
      case 'stopped':
        for (const listener of [...stoppedListeners]) {
          listener({
            session: message.session,
            scope: message.scope,
            phase: message.phase,
            ...(message.note === undefined ? {} : { note: message.note }),
          })
        }
        return
      case 'line':
        if (lineListeners.length === 0) pendingLines.push(message.text)
        else for (const listener of [...lineListeners]) listener(message.text)
        return
      case 'question.request':
        for (const listener of [...questionListeners]) listener({ kind: 'request', question: message.question })
        return
      case 'question.settled':
        for (const listener of [...questionListeners]) listener({ kind: 'settled', requestId: message.requestId })
        return
      case 'cluster.state':
        latestCluster = message.cluster
        clusterRevision += 1
        for (const listener of [...clusterStateListeners]) listener(message.cluster)
        return
      case 'cluster.result':
        latestCluster = message.projection
        clusterRevision += 1
        for (const listener of [...clusterResultListeners]) listener(message)
        return
    }
  })

  link.onClose((error) => {
    closeError = error
    const errMsg = error?.message ?? 'Magic Code 连接已断开'
    for (const [id, pending] of pendingSwitches) {
      clearTimeout(pending.timer)
      pendingSwitches.delete(id)
      pending.resolve({ ok: false, error: errMsg })
    }
    for (const [id, pending] of pendingWorkspaceLists) {
      clearTimeout(pending.timer)
      pendingWorkspaceLists.delete(id)
      pending.resolve({ ok: false, error: errMsg })
    }
    for (const [id, pending] of pendingWorkspaceValidates) {
      clearTimeout(pending.timer)
      pendingWorkspaceValidates.delete(id)
      pending.resolve({ ok: false, error: errMsg })
    }
  })

  const expected = options.expectedIdentity ?? { source: softwareSource() }
  let welcome: Welcome
  try {
    welcome = await greet(
      link,
      {
        t: 'hello',
        role: 'client',
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_FULL_VERSION,
        source: expected.source,
        cwd: options.cwd ?? process.cwd(),
        ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
        ...(options.nodeId === undefined ? {} : { nodeId: options.nodeId }),
        ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
        ...(options.label === undefined ? {} : { label: options.label }),
        ...(options.session === undefined ? {} : { session: options.session }),
        ...(options.nodeId === undefined && options.session === undefined && options.environment !== undefined
          ? { environment }
          : {}),
        ...(options.reattach === true ? { reattach: true } : {}),
        ...(options.switch === undefined ? {} : { switch: options.switch }),
      },
      options.timeoutMs ?? 30_000,
    )
    if (welcome.workContext?.origin.isRemote === true) {
      if (welcome.identity.protocol !== NATIVE_PROTOCOL) {
        throw new Error('远端 Magic Engine 协议不兼容；请升级两端版本后重试')
      }
      if (!isAbsolute(welcome.identity.base) || welcome.identity.serviceInstance === '') {
        throw new Error('远端 Magic Engine 服务信息不完整：缺少数据目录或实例标识')
      }
    } else {
      assertHostIdentity(welcome.identity, expected)
    }
    if (normalizeDataDir(welcome.base) !== normalizeDataDir(welcome.identity.base)) {
      throw new Error('Magic Code welcome 的数据目录与服务身份不一致')
    }
    if (welcome.refuse !== undefined) throw new ManagerRefused(welcome.refuse)
  } catch (error) {
    link.close()
    throw error
  }

  return {
    conn: welcome.conn,
    base: welcome.base,
    identity: welcome.identity,
    mcp: welcome.mcp,
    unread: welcome.notices,
    evidencePaths,
    resume: welcome.resume,
    preferences,
    get workContext() {
      return latestWorkContext
    },
    get targetStatus() {
      return latestTargetStatus
    },
    onWorkContext(listener) {
      workContextListeners.push(listener)
      const snapshot = latestWorkContext
      const rev = workContextRevision
      if (snapshot !== undefined) {
        queueMicrotask(() => {
          if (!link.closed && rev === workContextRevision) listener(snapshot)
        })
      }
      return () => {
        const idx = workContextListeners.indexOf(listener)
        if (idx >= 0) workContextListeners.splice(idx, 1)
      }
    },
    onTargetStatus(listener) {
      targetStatusListeners.push(listener)
      const snapshot = latestTargetStatus
      const rev = targetStatusRevision
      if (snapshot !== undefined) {
        queueMicrotask(() => {
          if (!link.closed && rev === targetStatusRevision) listener(snapshot)
        })
      }
      return () => {
        const idx = targetStatusListeners.indexOf(listener)
        if (idx >= 0) targetStatusListeners.splice(idx, 1)
      }
    },
    switchTarget(input) {
      if (link.closed) return Promise.resolve({ ok: false, error: 'Magic Engine 未连接' })
      return new Promise<SwitchTargetResult>((resolve) => {
        const requestId = crypto.randomUUID()
        const timer = setTimeout(() => {
          pendingSwitches.delete(requestId)
          resolve({ ok: false, error: '切换工作目标超时' })
        }, 15_000)
        pendingSwitches.set(requestId, { resolve, timer })
        link.send({
          t: 'target.switch',
          requestId,
          ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
          ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
          ...(input.session === undefined ? {} : { session: input.session }),
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(input.nodeId === undefined && options.environment !== undefined ? { environment } : {}),
        })
      })
    },
    listWorkspaces(nodeId) {
      if (link.closed) return Promise.resolve({ ok: false, error: 'Magic Engine 未连接' })
      return new Promise<WorkspaceListResult>((resolve) => {
        const requestId = crypto.randomUUID()
        const timer = setTimeout(() => {
          pendingWorkspaceLists.delete(requestId)
          resolve({ ok: false, error: '读取工作区列表超时' })
        }, 15_000)
        pendingWorkspaceLists.set(requestId, { resolve, timer })
        link.send({ t: 'workspace.list', requestId, ...(nodeId === undefined ? {} : { nodeId }) })
      })
    },
    validateWorkspace(path, nodeId) {
      if (link.closed) return Promise.resolve({ ok: false, error: 'Magic Engine 未连接' })
      return new Promise<WorkspaceValidateResult>((resolve) => {
        const requestId = crypto.randomUUID()
        const timer = setTimeout(() => {
          pendingWorkspaceValidates.delete(requestId)
          resolve({ ok: false, error: '校验工作区路径超时' })
        }, 15_000)
        pendingWorkspaceValidates.set(requestId, { resolve, timer })
        link.send({ t: 'workspace.validate', requestId, path, ...(nodeId === undefined ? {} : { nodeId }) })
      })
    },
    gen: () => gen,
    runs: () => runRows,
    onRuns(listener) {
      runListeners.push(listener)
      const revision = runRevision
      queueMicrotask(() => {
        if (revision === runRevision) listener(runRows, runRevision)
      })
    },
    onResumed(listener) {
      resumedListeners.push(listener)
      const snapshot = lateResumed
      if (snapshot !== undefined) {
        queueMicrotask(() => {
          if (!link.closed && lateResumed === snapshot) listener(snapshot.gen, snapshot.snapshot)
        })
      }
    },
    onTarget(listener) {
      targetListeners.push(listener)
      const revision = targetRevision
      queueMicrotask(() => {
        if (revision === targetRevision && target !== undefined) listener(target)
      })
    },
    onDetached(listener) {
      detachedListeners.push(listener)
      const why = lateDetached
      if (why !== undefined) {
        queueMicrotask(() => {
          if (!link.closed && lateDetached === why) listener(why)
        })
      }
    },
    onEvent(listener) {
      eventListeners.push(listener)
      if (eventListeners.length !== 1) return
      queueMicrotask(() => {
        eventsReady = true
        const queued = pendingEvents
        pendingEvents = []
        for (const value of queued) {
          for (const receive of [...eventListeners]) receive(value.event, value.gen)
        }
      })
    },
    onNotice(listener) {
      noticeListeners.push(listener)
      if (noticeListeners.length !== 1) return
      queueMicrotask(() => {
        const queued = pendingNotices ?? []
        pendingNotices = undefined
        if (!link.closed) {
          for (const notice of queued) {
            for (const receive of [...noticeListeners]) receive(notice)
          }
        }
      })
    },
    onStopped: (listener) => {
      stoppedListeners.push(listener)
    },
    onLine: (listener) => {
      lineListeners.push(listener)
      if (pendingLines.length === 0) return
      const queued = pendingLines
      pendingLines = []
      queueMicrotask(() => {
        for (const text of queued) {
          for (const receive of [...lineListeners]) receive(text)
        }
      })
    },
    onQuestion: (listener) => {
      questionListeners.push(listener)
    },
    answerQuestion: (answer) => {
      link.send({ t: 'question.answer', answer })
    },
    readCluster: () => {
      link.send({ t: 'cluster.read' })
    },
    clusterAction: (action, requestId = crypto.randomUUID()) => {
      link.send({ t: 'cluster.action', requestId, action })
      return requestId
    },
    onClusterState(listener) {
      clusterStateListeners.push(listener)
      const snapshot = latestCluster
      const revision = clusterRevision
      if (snapshot !== undefined) {
        queueMicrotask(() => {
          if (!link.closed && revision === clusterRevision) listener(snapshot)
        })
      }
      return () => {
        const idx = clusterStateListeners.indexOf(listener)
        if (idx >= 0) clusterStateListeners.splice(idx, 1)
      }
    },
    onClusterResult(listener) {
      clusterResultListeners.push(listener)
      return () => {
        const idx = clusterResultListeners.indexOf(listener)
        if (idx >= 0) clusterResultListeners.splice(idx, 1)
      }
    },
    onClose: (listener) => {
      link.onClose((error) => listener(error ?? closeError))
    },
    send: (cmd) => {
      const remote = latestWorkContext?.origin.isRemote === true
      const sent = link.send({
        t: 'cmd',
        gen,
        cmd,
        ...(!remote && options.environment !== undefined && establishesWork(cmd) ? { environment } : {}),
      })
      if (!sent && cmd.type === 'btw.ask') {
        const failureEvent: KernelEvent = {
          id: 0,
          turn: null,
          at: Date.now(),
          session: cmd.session,
          kind: 'btw.state',
          data: {
            forkId: cmd.forkId,
            requestId: cmd.requestId,
            state: 'failed',
            beforeFirstToken: true,
            reason: '控制通道发送失败（消息含环境开销超出帧上限或连接背压），原提问已保留',
          },
        }
        queueMicrotask(() => {
          if (eventsReady) {
            for (const listener of [...eventListeners]) listener(failureEvent, gen)
          } else {
            pendingEvents.push({ event: failureEvent, gen })
          }
        })
      } else if (!sent && (cmd.type === 'input.submit' || cmd.type === 'collaboration.input')) {
        const input = cmd.type === 'input.submit' ? cmd : cmd.input
        const failureEvent: KernelEvent = {
          id: 0,
          turn: null,
          at: Date.now(),
          session: target ?? '',
          kind: 'input.settled',
          data: {
            ok: false,
            ...(input.ref === undefined ? {} : { ref: input.ref }),
            keepDraft: true,
            reason: '控制通道发送失败（消息含环境开销超出帧上限或连接背压），原稿已保留',
          },
        }
        queueMicrotask(() => {
          if (eventsReady) {
            for (const listener of [...eventListeners]) listener(failureEvent, gen)
          } else {
            pendingEvents.push({ event: failureEvent, gen })
          }
        })
      }
    },
    stop: (session, scope) => {
      link.send({ t: 'stop', session, scope })
    },
    confirmStop: (session) => {
      link.send({ t: 'stop.confirm', session })
    },
    markRead(ids) {
      if (ids.length > 0) link.send({ t: 'read', ids })
    },
    close() {
      link.send({ t: 'bye', why: '窗口已关闭' })
      link.close()
    },
    get closed() {
      return link.closed
    },
  }
}

type Welcome = Extract<ManagerToClient, { t: 'welcome' }>

function greet(
  link: Link<ManagerToClient>,
  hello: Extract<ClientToManager, { t: 'hello' }>,
  timeoutMs: number,
): Promise<Welcome> {
  return new Promise((resolve, reject) => {
    let done = false
    let reason: string | undefined
    const finish = (value: Welcome | Error): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (value instanceof Error) reject(value)
      else resolve(value)
    }
    const timer = setTimeout(
      () => finish(new ManagerRefused(reason ?? `等待 Magic Code 握手超时（${timeoutMs}ms）`)),
      timeoutMs,
    )
    link.onMessage((message) => {
      if (message.t === 'line' && reason === undefined) reason = message.text
      if (message.t === 'welcome') finish(message)
    })
    link.onClose((error) =>
      finish(new ManagerRefused(reason ?? error?.message ?? 'Magic Code 在握手完成前关闭了连接')),
    )
    link.send(hello)
  })
}
