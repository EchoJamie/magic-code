/** 客户端连接准入、握手校验／拒绝、欢迎帧下发与已认证控制帧分派。 */
import type { Socket } from 'bun'
import {
  CONFIG_FILE_NAME,
  validDiagnosticsChange,
  type ClientToManager,
  type DiagnosticsChange,
  type ResumeResolution,
  type Wire,
} from '@magic/protocol'
import { createModelInfoService, resolveConnection, type ModelInfoService } from '@magic/agent-core'
import { resolveModelChoice } from '../../state/agent-models.ts'
import { cacheAccessFor } from '../../state/cache-access.ts'
import { saveDiagnostics } from '../../state/diagnostics.ts'
import { configStamp, loadConfig, type LoadedConfig } from '../../state/index.ts'
import { createFileModelInfoCache } from '../../state/model-cache.ts'
import { createModelsDevResource } from '../../state/models-dev-resource.ts'
import type { ClientConn } from '../connections.ts'
import { controlLink } from '../control-plane.ts'
import { resumeLineText } from '../session-management.ts'
import { linkOf, type Link } from '../wire.ts'
import { buildWorkContextSnapshot, validateTargetWorkspace } from '../work-context.ts'
import { identityWithNode, stampLocalResumeOrigin, type LocalOriginContext } from './commands-prewarm.ts'
import { cancelUnwatchedAuth, type CommandsQuestionContext } from './commands-question.ts'
import { welcomeNotices } from './commands-read.ts'
import type {
  ManagerClusterSlice,
  ManagerCommandsCapabilities,
  ManagerExecutorsSlice,
  ManagerMcpSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type CommandsAdmissionContext =
  & LocalOriginContext
  & CommandsQuestionContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'diagnosticLog' | 'evidencePaths' | 'now'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'available' | 'control' | 'executors' | 'stopped'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost' | 'probed'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster' | 'gateway'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'currentRevision' | 'runsView'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'reconcileNotice'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'retarget' | 'spawnFresh'>>
  & Readonly<Pick<
    ManagerCommandsCapabilities,
    'answerQuestion' | 'catalog' | 'confirmStop' | 'dropConnection' | 'onCommand' | 'readHistory' | 'stopRun'
  >>

type HelloMessage = Extract<ClientToManager, { t: 'hello' }>
type RemotePeer = { readonly nodeId: string; readonly name: string }
type PushGitState = (conn: ClientConn, session?: string | null) => Promise<void>

function sendWelcomeRefusal(ctx: CommandsAdmissionContext, link: Link<Wire>, refuse: string): void {
  if (link.closed) return
  link.send({
    t: 'welcome',
    identity: identityWithNode(ctx),
    conn: 0,
    base: ctx.options.magic.base,
    mcp: [],
    revision: ctx.currentRevision(),
    runs: [],
    notices: [],
    refuse,
  })
  link.close()
}

async function resolveRemoteCwd(
  ctx: CommandsAdmissionContext,
  link: Link<Wire>,
  isRemotePeer: boolean,
  message: HelloMessage,
  resumeSessionId: string | null,
): Promise<{ readonly cwd: string; readonly explicitWorkspace?: string } | undefined> {
  if (message.workspace !== undefined) {
    const wsCheck = validateTargetWorkspace(
      ctx.options.magic,
      message.workspace,
      isRemotePeer ? undefined : message.cwd,
      ctx.options.coding,
    )
    if (!wsCheck.ok) {
      sendWelcomeRefusal(ctx, link, `工作区不可用：${wsCheck.error}`)
      return undefined
    }
    return { cwd: wsCheck.resolvedPath, explicitWorkspace: wsCheck.resolvedPath }
  }
  if (!isRemotePeer) return { cwd: message.cwd }

  const candidates: string[] = []
  if (resumeSessionId !== null) {
    const [saved] = await ctx.store.listSessions({ ids: [ctx.sessions.workRoot(resumeSessionId)] })
    if (saved?.workspace !== undefined) candidates.push(...saved.workspace)
  }
  try {
    const loaded = loadConfig({ magic: ctx.options.magic })
    if (loaded.config.workspaceRoots !== undefined) candidates.push(...loaded.config.workspaceRoots)
  } catch {
    // 远端 config.json 不可读时继续回退到 magic.home
  }
  if (message.cwd.trim() !== '') candidates.push(message.cwd)
  candidates.push(ctx.options.magic.home)
  for (const candidate of candidates) {
    const check = validateTargetWorkspace(ctx.options.magic, candidate, undefined, ctx.options.coding)
    if (check.ok) return { cwd: check.resolvedPath }
  }
  sendWelcomeRefusal(ctx, link, `目标节点默认工作区不可用：${ctx.options.magic.home}；请使用 --workspace 指定目标路径`)
  return undefined
}

async function applyHelloDiagnostics(
  ctx: CommandsAdmissionContext,
  link: Link<Wire>,
  diagnosticsChange: DiagnosticsChange,
): Promise<boolean> {
  if (!validDiagnosticsChange(diagnosticsChange)) {
    sendWelcomeRefusal(ctx, link, '诊断参数无效')
    return false
  }
  try {
    const configPath = `${ctx.options.magic.base}/${CONFIG_FILE_NAME}`
    const diagnostics = await saveDiagnostics(ctx.options.magic, diagnosticsChange, configStamp(configPath))
    ctx.diagnosticLog.setLevel(diagnostics.logLevel)
    const liveExecutors = [...ctx.executors].filter(executor => !executor.exited && !executor.run.stopping)
    await Promise.all(liveExecutors.map(executor => ctx.control.settings(executor, diagnostics)))
    return !link.closed
  } catch (error) {
    sendWelcomeRefusal(ctx, link, `诊断配置保存失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

type HelloModelValidation =
  | { readonly ok: false }
  | {
      readonly ok: true
      readonly preloaded?: {
        readonly loaded: LoadedConfig
        readonly modelInfo: ModelInfoService
      }
    }

async function validateHelloModelSwitch(
  ctx: CommandsAdmissionContext,
  link: Link<Wire>,
  message: HelloMessage,
): Promise<HelloModelValidation> {
  if (message.switch === undefined) return { ok: true }
  try {
    const loaded = loadConfig({ magic: ctx.options.magic })
    const offlineFetch = (async () => {
      throw new Error('模型切换校验不联网')
    }) as unknown as Parameters<typeof createModelsDevResource>[1]
    const info = createModelInfoService({
      connections: () => Object.entries(loaded.config.providers).map(([providerId, config]) => {
        const resolved = resolveConnection({
          providerId,
          config,
          ...(message.environment === undefined ? {} : { env: message.environment }),
        })
        return {
          ...resolved,
          access: cacheAccessFor({
            vendor: resolved.config.vendor,
            baseURL: resolved.baseURL,
            protocol: resolved.config.protocol,
          }),
        }
      }),
      cache: createFileModelInfoCache(ctx.options.magic.base),
      now: ctx.now,
      metadata: createModelsDevResource(ctx.options.magic.base, offlineFetch, ctx.now),
      fetch: offlineFetch,
    })
    try { await info.warmup() } catch { /* 缓存预热失败时按配置文件校验 */ }
    const picked = resolveModelChoice({
      providers: loaded.config.providers,
      configuredModels: loaded.config.models,
      defaultTier: loaded.config.defaultTier,
      config: message.switch,
      modelInfoOf: (provider, model) => info.model(provider, model),
    })
    if (!picked.ok) {
      sendWelcomeRefusal(ctx, link, `换模型不成功：${picked.reason}`)
      return { ok: false }
    }
    return { ok: true, preloaded: { loaded, modelInfo: info } }
  } catch (error) {
    sendWelcomeRefusal(ctx, link, `换模型不成功：${error instanceof Error ? error.message : String(error)}`)
    return { ok: false }
  }
}

function buildWelcomeNotices(ctx: CommandsAdmissionContext) {
  const hiddenScheduleSessions = new Set(ctx.store.schedules.unpromotedScheduleSessionIds())
  return welcomeNotices(
    ctx.store.attention.list()
      .filter((one) => one.unread && !hiddenScheduleSessions.has(one.session))
      .map((one) => one.kind === 'failed' && one.source !== undefined && one.source.session !== one.session
        ? ctx.reconcileNotice(one.session)
        : one)
      .filter((one): one is NonNullable<typeof one> => one !== undefined),
  )
}

function finishPostWelcomeAttach(
  ctx: CommandsAdmissionContext,
  conn: ClientConn,
  link: Link<Wire>,
  message: HelloMessage,
  resume: ResumeResolution | undefined,
  resolvedSession: string | null,
  pushGitState: PushGitState,
): void {
  if (resume !== undefined && resume.status !== 'matched') {
    link.send({ t: 'target', gen: null, session: null })
    const line = resumeLineText(resume)
    if (line !== undefined) link.send({ t: 'line', text: line })
    if (resume.status === 'ambiguous') {
      ctx.diagnosticLog.write('info', 'client.ambiguous-session', { ...ctx.identity, session: resume.query, count: resume.candidates.length })
    } else {
      ctx.diagnosticLog.write('info', 'client.missing-session', { ...ctx.identity, session: resume.query })
    }
    void ctx.catalog(conn)
    // 归档是只读浏览态（无论 reattach 与否），不预热执行者；ambiguous/missing 才是空白窗口，落入下方连接即预热。
    if (resume.status === 'archived') {
      void pushGitState(conn, null)
      return
    }
  }

  // 已在运行则接回；完成的会话只读历史，直到下一次明确输入。
  if (resolvedSession !== null) {
    if (message.reattach && resume?.status === 'matched' && resume.archived === true) {
      conn.link.send({ t: 'target', gen: null, session: resolvedSession })
      void ctx.catalog(conn).then(() => ctx.readHistory(conn, resolvedSession)).then(() => pushGitState(conn, resolvedSession))
      ctx.native.changed()
    } else {
      ctx.retarget(conn, resolvedSession)
    }
    return
  }

  // 建连即推送工作侧现读的工作区与 Git 状态，客户端启动期不再自行探测本地工作区磁盘。
  void pushGitState(conn, null)
  // 连接即预热：先起空白执行者（session=null），首条消息由它接手；空闲由保活规则收。
  if (conn.target === undefined && !ctx.stopped) {
    const warmed = ctx.spawnFresh(conn)
    if (warmed !== undefined) ctx.diagnosticLog.write('info', 'executor.prewarm', { ...ctx.identity, conn: conn.id })
  }
}

async function completeLocalOrWorkerHello(
  ctx: CommandsAdmissionContext,
  link: Link<Wire>,
  isRemotePeer: boolean,
  remotePeer: RemotePeer | undefined,
  message: HelloMessage,
  overrideResume: ResumeResolution | undefined,
  pushGitState: PushGitState,
  onClient: (conn: ClientConn) => void,
): Promise<void> {
  if (ctx.stopped) { link.send({ t: 'line', text: 'Magic Code 正在退出' }); link.close(); return }
  if (
    message.protocol !== ctx.identity.protocol
    || (!isRemotePeer && message.source !== ctx.identity.source)
  ) {
    ctx.diagnosticLog.write('warn', 'client.refused', { ...ctx.identity, reason: 'identity-mismatch' })
    link.send({
      t: 'line',
      text: message.protocol !== ctx.identity.protocol
        ? 'App 与终端协议不兼容，请升级组件后重试'
        : 'App 与终端来源不同，请退出原版后重试',
    })
    link.close()
    return
  }

  let resume: ResumeResolution | undefined = overrideResume
  if (resume === undefined && message.session !== undefined) {
    const raw = ctx.store.resolveSession(message.session)
    const normalized = raw.status === 'matched' && raw.archived && !message.reattach
      ? {
          status: 'archived' as const,
          query: raw.query,
          session: raw.session,
          ...(raw.title === undefined ? {} : { title: raw.title }),
        }
      : raw
    resume = stampLocalResumeOrigin(ctx, normalized)
  }
  const resolvedSession = resume?.status === 'matched' ? resume.session : null
  const resumeSessionId = resume?.status === 'matched' || resume?.status === 'archived' ? resume.session : null
  const resolvedWorkspace = await resolveRemoteCwd(ctx, link, isRemotePeer, message, resumeSessionId)
  if (resolvedWorkspace === undefined || link.closed) return
  const effectiveCwd = resolvedWorkspace.cwd
  const explicitWorkspace = resolvedWorkspace.explicitWorkspace

  if (!isRemotePeer && message.diagnostics !== undefined) {
    if (!(await applyHelloDiagnostics(ctx, link, message.diagnostics))) return
  }

  const switchCheck = await validateHelloModelSwitch(ctx, link, message)
  if (!switchCheck.ok) return

  const workContext = await buildWorkContextSnapshot({
    magic: ctx.options.magic,
    identity: identityWithNode(ctx),
    nodeName: ctx.nodeName,
    cwd: effectiveCwd,
    ...(explicitWorkspace === undefined ? {} : { explicitWorkspace }),
    ...(message.switch === undefined ? {} : { switch: message.switch }),
    isRemote: false,
    ...(message.environment === undefined ? {} : { environment: message.environment }),
    ...(ctx.options.coding === undefined ? {} : { coding: ctx.options.coding }),
    ...(switchCheck.preloaded === undefined ? {} : { preloaded: switchCheck.preloaded }),
  })
  if (link.closed) return

  const conn = ctx.connections.create({
    link: link as unknown as Link<ClientToManager>,
    selectedSession: resolvedSession,
    cwd: effectiveCwd,
    localCwd: message.cwd,
    ...(explicitWorkspace === undefined ? {} : { explicitWorkspace }),
    switch: message.switch,
    source: message.source,
    ...(remotePeer === undefined ? {} : { remotePeer }),
  })
  onClient(conn)
  if (!isRemotePeer && message.environment !== undefined) {
    ctx.connections.updateEnvironment(conn, message.environment)
  }

  ctx.connections.accept(conn)
  ctx.diagnosticLog.write('info', 'client.connected', {
    ...ctx.identity,
    conn: conn.id,
    ...(message.session === undefined ? {} : { session: resolvedSession ?? message.session }),
  })

  void ctx.mcpHost.syncFromDiskIfChanged()
  link.send({
    t: 'welcome',
    identity: identityWithNode(ctx),
    conn: conn.id,
    base: ctx.options.magic.base,
    mcp: ctx.probed,
    revision: ctx.currentRevision(),
    evidencePaths: ctx.evidencePaths(),
    ...(resume === undefined ? {} : { resume }),
    runs: ctx.runsView(),
    // 汇总只读；具体事项另行确认已读。条数与正文由 welcomeNotices 限幅，不依赖 wire 绝对上限兜底。
    notices: buildWelcomeNotices(ctx),
    workContext,
  })

  finishPostWelcomeAttach(ctx, conn, link, message, resume, resolvedSession, pushGitState)
}

async function dispatchAuthenticatedMessage(
  ctx: CommandsAdmissionContext,
  link: Link<Wire>,
  client: ClientConn,
  isRemotePeer: boolean,
  message: Wire,
): Promise<void> {
  if (isRemotePeer && (message.t === 'cluster.read' || message.t === 'cluster.action')) {
    client.link.send({ t: 'line', text: '不允许从远端节点读取或修改本机集群拓扑' })
    return
  }
  if (isRemotePeer && (message.t === 'target.switch' || message.t === 'workspace.list' || message.t === 'workspace.validate')) {
    return
  }
  if (!isRemotePeer && ctx.gateway !== undefined) {
    const handled = await ctx.gateway.handleClientMessage(client, message as ClientToManager)
    if (handled) return
  }
  if (ctx.stopped) { link.send({ t: 'line', text: 'Magic Code 正在退出' }); return }
  if (message.t === 'read') { ctx.store.attention.markRead(message.ids); ctx.native.changed() }
  if (message.t === 'cluster.read') {
    client.link.send({ t: 'cluster.state', cluster: ctx.cluster.getProjection() })
  }
  if (message.t === 'cluster.action') {
    const requester = client
    void ctx.cluster.applyAction(message.action).then((outcome) => {
      if (!requester.link.closed) {
        requester.link.send({
          t: 'cluster.result',
          requestId: message.requestId,
          ok: outcome.ok,
          projection: outcome.projection,
          ...(outcome.ok && outcome.encodedInvite !== undefined ? { encodedInvite: outcome.encodedInvite } : {}),
          ...(outcome.ok && outcome.nodeId !== undefined ? { nodeId: outcome.nodeId } : {}),
          ...(outcome.ok ? {} : { error: outcome.error }),
        })
      }
      const stateMsg = { t: 'cluster.state' as const, cluster: outcome.projection }
      for (const conn of ctx.connections.clients.values()) {
        if (!conn.link.closed) conn.link.send(stateMsg)
      }
      ctx.native.changed('local-only')
    })
  }
  if (message.t === 'cmd' && 'gen' in message) {
    if (client.remotePeer === undefined && message.environment !== undefined) {
      ctx.connections.updateEnvironment(client, message.environment)
    }
    await ctx.onCommand(client, message.gen, message.cmd)
  }
  if (message.t === 'stop') ctx.stopRun(client, message.session, message.scope)
  if (message.t === 'stop.confirm') ctx.confirmStop(client, message.session)
  if (message.t === 'question.answer') ctx.answerQuestion(client, message)
  if (message.t === 'bye') ctx.dropConnection(client.id)
}

function acceptLinkWith(
  ctx: CommandsAdmissionContext,
  pushGitState: PushGitState,
  link: Link<Wire>,
  opts?: { readonly remotePeer?: RemotePeer },
): void {
  if (!ctx.available) { link.close(); return }
  const isRemotePeer = opts?.remotePeer !== undefined
  let greeted = false
  let pendingHello = false
  let client: ClientConn | undefined
  const preReadyQueue: Wire[] = []

  const processMessage = async (message: Wire): Promise<void> => {
    if (message.t === 'executor.hello') {
      // 子进程执行者的报到——按发车令牌认领；不认识（对不上号/已认过/正在收摊）就关。
      const claimed = !isRemotePeer ? (ctx.options.launch?.claim?.(message.executionId, link) ?? false) : false
      if (!claimed) link.close()
      return
    }
    if (message.t === 'hello') {
      if (greeted) { link.close(); return }
      greeted = true
    }
    if (!isRemotePeer && ctx.native.receive(link, message, () => {
      cancelUnwatchedAuth(ctx)
      if (!ctx.native.hasDesktopObserver) {
        void ctx.cluster.applyAction({ type: 'nearby.configure', enabled: false })
      }
    })) return
    if (message.t === 'hello' && message.role === 'observer') {
      if (isRemotePeer) link.close()
      return
    }
    if (message.t === 'hello') {
      pendingHello = true
      try {
        if (!isRemotePeer && ctx.gateway !== undefined) {
          const pre = await ctx.gateway.handlePreClientHello(link, message)
          if (pre.action === 'intercepted') return
          if (pre.action === 'remote-attached') {
            client = pre.conn
            ctx.diagnosticLog.write('info', 'client.connected', { ...ctx.identity, conn: pre.conn.id, kind: 'remote' })
            return
          }
          await completeLocalOrWorkerHello(ctx, link, isRemotePeer, opts?.remotePeer, message, pre.overrideResume, pushGitState, (conn) => { client = conn })
          return
        }
        await completeLocalOrWorkerHello(ctx, link, isRemotePeer, opts?.remotePeer, message, undefined, pushGitState, (conn) => { client = conn })
      } finally {
        pendingHello = false
        if (link.closed && client !== undefined) {
          ctx.dropConnection(client.id)
        } else {
          while (preReadyQueue.length > 0 && !link.closed) {
            const queued = preReadyQueue.shift()!
            await processMessage(queued)
          }
        }
      }
      return
    }

    if (client !== undefined) {
      await dispatchAuthenticatedMessage(ctx, link, client, isRemotePeer, message)
    }
  }

  link.onMessage((message) => {
    if (pendingHello) {
      preReadyQueue.push(message)
      return
    }
    void processMessage(message).catch((error) => {
      link.send({ t: 'line', text: `操作未完成：${String(error)}` })
      ctx.diagnosticLog.write('error', 'client.operation.failed', ctx.identity)
    })
  })
  link.onClose((error) => {
    if (client === undefined) return
    ctx.diagnosticLog.write(error === undefined ? 'warn' : 'info', error === undefined ? 'client.closed.silent' : 'client.closed', {
      ...ctx.identity, conn: client.id, ...(error === undefined ? {} : { reason: error.message.slice(0, 120) }),
    })
    ctx.dropConnection(client.id)
  })
}

function acceptSocketWith(
  ctx: CommandsAdmissionContext,
  pushGitState: PushGitState,
  socket: Socket<unknown>,
): void {
  // 传输层故障与对端静默断开统一记入诊断日志，避免「连不上却查不到原因」。
  const rawLink = linkOf<Wire>(socket, {
    fault: (event, data) => ctx.diagnosticLog.write('error', event, {
      ...ctx.identity,
      ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
      ...(typeof data['bytes'] === 'number' ? { bytes: data['bytes'] } : {}),
      ...(typeof data['kind'] === 'string' ? { kind: data['kind'] } : {}),
      ...(typeof data['dropped'] === 'number' ? { dropped: data['dropped'] } : {}),
      ...(typeof data['backlog'] === 'number' ? { backlog: data['backlog'] } : {}),
    }),
    closed: (detail) => ctx.diagnosticLog.write(
      detail.by === 'peer' && detail.reason === undefined ? 'warn' : 'info',
      detail.by === 'peer' && detail.reason === undefined ? 'link.closed.silent' : 'link.closed',
      { ...ctx.identity, by: detail.by, ...(detail.reason === undefined ? {} : { reason: detail.reason }) },
    ),
  })
  // 唯一出口：所有写给客户端／观察者的帧都经 controlLink 预算降级或单帧拒发，保持连接不因单条超限断开。
  const link = controlLink(rawLink, (event, data) => ctx.diagnosticLog.write('warn', event, {
    ...ctx.identity,
    ...(typeof data['kind'] === 'string' ? { kind: data['kind'] } : {}),
    ...(typeof data['bytes'] === 'number' ? { bytes: data['bytes'] } : {}),
  }))
  acceptLinkWith(ctx, pushGitState, link)
}

export function installAdmission(
  ctx: CommandsAdmissionContext,
  pushGitState: PushGitState,
): {
  readonly accept: (socket: Socket<unknown>) => void
  readonly acceptLink: (link: Link<Wire>, opts?: { readonly remotePeer?: RemotePeer }) => void
} {
  return {
    accept: (socket) => acceptSocketWith(ctx, pushGitState, socket),
    acceptLink: (link, opts) => acceptLinkWith(ctx, pushGitState, link, opts),
  }
}
