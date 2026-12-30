import {
  CONFIG_FILE_NAME,
  PENDING_INPUT_LIMIT,
  validDiagnosticsChange,
  type ClientToManager,
  type CollaborationCommand,
  type Command,
  type ResumeResolution,
  type StopScope,
  type UserPreferences,
  type Wire,
} from '@magic/protocol'
import { configStamp, loadConfig, loadPreferences, setPreferences } from '../../state/index.ts'
import { ARCHIVED_NOTE, resumeLineText } from '../session-management.ts'
import { controlLink } from '../control-plane.ts'
import { createCachedLoginEnvironment } from '../login-environment.ts'
import { createWorkEnvironment } from '../../state/work-environment.ts'
import { linkOf, type Link } from '../wire.ts'
import { memoryWorkspace, readMemory } from '../memory.ts'
import { query as observe, workspaceOf } from '../../state/observation.ts'
import { refresh } from '../facts.ts'
import { resolveGitObserver } from '../../coding-defaults.ts'
import { resolveModelChoice } from '../../state/agent-models.ts'
import { cacheAccessFor } from '../../state/cache-access.ts'
import { saveDiagnostics } from '../../state/diagnostics.ts'
import { createFileModelInfoCache } from '../../state/model-cache.ts'
import { createModelsDevResource } from '../../state/models-dev-resource.ts'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import {
  bindSessionReferences,
  createModelInfoService,
  materializeInputImages,
  resolveConnection,
  stripInputImageData,
} from '@magic/agent-core'
import { installInputCommands } from './commands-input.ts'
import type { Socket } from 'bun'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import { installReadCommands, READONLY_COMMANDS, welcomeNotices } from './commands-read.ts'
import { installSettingsCommands } from './commands-settings.ts'
import { buildWorkContextSnapshot, localWorkOriginOf, validateTargetWorkspace } from '../work-context.ts'
import type { ClientConn } from '../connections.ts'
import type { ManagerContext } from './context.ts'

/** 客户端命令的受理、路由与回执。 */
export function installCommands(ctx: ManagerContext): void {
  const { options, now, store, lastRuns, connections, sessions, compactions, control, collaboration, environments, collaborationInputs, questionRequests, diagnosticLog, identity } = ctx
  const { clients } = connections
  const { workRoot, isArchived, manageSession } = sessions
  const workerObservationEnv = (ctx.workerEnvironment ??= createCachedLoginEnvironment())
  const read = installReadCommands(ctx)
  const settingsCommands = installSettingsCommands(ctx)
  const inputCommands = installInputCommands(ctx)

  const identityWithNode = () => ({
    ...identity,
    nodeId: identity.nodeId ?? ctx.cluster.getSelfNodeId(),
  })

  const sendWelcomeRefusal = (link: Link<Wire>, refuse: string): void => {
    if (link.closed) return
    link.send({
      t: 'welcome',
      identity: identityWithNode(),
      conn: 0,
      base: options.magic.base,
      mcp: [],
      revision: ctx.currentRevision(),
      runs: [],
      notices: [],
      refuse,
    })
    link.close()
  }

  const stampLocalResumeOrigin = (resolution: ResumeResolution): ResumeResolution => {
    const origin = localWorkOriginOf({
      identity: identityWithNode(),
      nodeName: ctx.nodeName,
      base: options.magic.base,
      isRemote: false,
    })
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

  const isUnusedPrewarm = (executor: Executor): boolean =>
    executor.run.session === null
    && !executor.run.busy
    && !executor.run.turnActive
    && !executor.run.stopping

  function stopPrewarmed(executor: Executor, why: string): void {
    if (executor.run.stopping || executor.run.ended !== undefined) return
    executor.run.stopping = true
    if (executor.run.ready) {
      send(executor, { t: 'bye', why })
    } else {
      const sent = executor.link.send({ t: 'bye', why })
      executor.spawned.cancel()
      if (!sent) executor.spawned.kill?.()
    }
    void ctx.runStops.escalateStop(executor)
  }

  function detachForSwitch(conn: ClientConn): void {
    ctx.btw?.dropConn(conn.id)
    const prevTarget = conn.target
    if (prevTarget !== undefined && isUnusedPrewarm(prevTarget)) {
      stopPrewarmed(prevTarget, '切换目标，预热件让位')
    }
    if (!conn.link.closed) {
      for (const [requestId, pending] of questionRequests) {
        if (prevTarget !== undefined && pending.executor === prevTarget) {
          conn.link.send({ t: 'question.settled', requestId })
        }
      }
    }
    connections.detachSelection(conn)
    for (const [requestId, pending] of questionRequests) {
      if (connections.watching(pending.executor).length === 0) {
        cancelQuestion(requestId, pending.executor)
      }
    }
  }

  async function switchLocalTarget(
    conn: ClientConn,
    input: {
      readonly workspace?: string
      readonly session?: string
      readonly environment?: Readonly<Record<string, string>>
      readonly onBeforeAttach?: (context: import('@magic/protocol').WorkContextSnapshot) => void
      readonly onAfterAttach?: (context: import('@magic/protocol').WorkContextSnapshot) => void
    },
  ): Promise<{ readonly ok: true; readonly context: import('@magic/protocol').WorkContextSnapshot } | { readonly ok: false; readonly error: string }> {
    let nextCwd = conn.localCwd
    let nextExplicitWorkspace: string | undefined
    if (input.workspace !== undefined) {
      const check = validateTargetWorkspace(options.magic, input.workspace, conn.cwd, options.coding)
      if (!check.ok) return { ok: false, error: check.error }
      nextCwd = check.resolvedPath
      nextExplicitWorkspace = check.resolvedPath
    }

    const context = await buildWorkContextSnapshot({
      magic: options.magic,
      identity: identityWithNode(),
      nodeName: ctx.nodeName,
      cwd: nextCwd,
      ...(nextExplicitWorkspace === undefined ? {} : { explicitWorkspace: nextExplicitWorkspace }),
      ...(conn.switch === undefined ? {} : { switch: conn.switch }),
      isRemote: false,
      environment: input.environment ?? (Object.keys(conn.environment).length > 0 ? conn.environment : conn.localEnvironment),
      ...(options.coding === undefined ? {} : { coding: options.coding }),
    })
    if (conn.link.closed) return { ok: false, error: '客户端已断开' }
    if (ctx.stopped) return { ok: false, error: 'Magic Code 正在退出' }

    if (input.onBeforeAttach !== undefined) {
      input.onBeforeAttach(context)
    } else {
      connections.markTargetSwitched(conn)
      detachForSwitch(conn)
    }
    connections.updateCwd(conn, nextCwd, nextExplicitWorkspace)
    if (input.environment !== undefined) {
      connections.updateEnvironment(conn, input.environment)
    } else if (Object.keys(conn.environment).length === 0 && Object.keys(conn.localEnvironment).length > 0) {
      connections.updateEnvironment(conn, conn.localEnvironment)
    }

    if (input.session !== undefined) {
      const raw = stampLocalResumeOrigin(store.resolveSession(input.session))
      if (raw.status === 'matched') {
        if (raw.archived) {
          connections.selectSession(conn, raw.session)
          void ctx.catalog(conn).then(() => ctx.readHistory(conn, raw.session)).then(() => read.pushGitState(conn, raw.session))
        } else {
          ctx.retarget(conn, raw.session)
        }
      } else {
        connections.selectSession(conn, null)
        const line = resumeLineText(raw)
        if (line !== undefined) conn.link.send({ t: 'line', text: line })
        void ctx.catalog(conn)
        void read.pushGitState(conn, null)
        if (conn.target === undefined && !ctx.stopped) ctx.spawnFresh(conn)
      }
    } else {
      connections.selectSession(conn, null)
      void read.pushGitState(conn, null)
      if (conn.target === undefined && !ctx.stopped) ctx.spawnFresh(conn)
    }

    input.onAfterAttach?.(context)
    return { ok: true, context }
  }

  function resolveActiveWorktreeRoot(session: string): string | undefined {
    const rootSession = workRoot(session)
    const member = store.collaboration.getMemberBySession(session)
    const wtSession = member?.workspaceMode === 'worktree' ? session : rootSession
    const wtId = store.worktrees.getSessionActiveWorktree(wtSession)
    const activeWt = wtId === null ? undefined : store.worktrees.getWorktree(wtId)
    if (activeWt !== undefined && activeWt.state === 'active' && existsSync(activeWt.path)) {
      return activeWt.path
    }
    if (
      member?.workspaceMode === 'worktree' &&
      member.worktreePath !== undefined &&
      existsSync(member.worktreePath)
    ) {
      return member.worktreePath
    }
    return undefined
  }

  function findReadonlyBtwExecutor(
    session: string,
    switchReq: import('@magic/protocol').ModelSwitchRequest | undefined,
    activeWorktreeRoot: string | undefined,
  ): Executor | undefined {
    const desiredKey = JSON.stringify(switchReq ?? null)
    const desiredWorktreeKey = activeWorktreeRoot ?? ''
    let matched: Executor | undefined
    for (const one of ctx.executors) {
      if (
        one.readonlyWake === true &&
        one.run.session === session &&
        one.run.ended === undefined &&
        !one.run.stopping &&
        !one.exited
      ) {
        if (
          matched === undefined &&
          (one.readonlySwitchKey ?? 'null') === desiredKey &&
          (one.readonlyWorktreeKey ?? '') === desiredWorktreeKey
        ) {
          matched = one
          continue
        }
        if (ctx.btw?.hasActiveForks(one) !== true) {
          one.run.stopping = true
          send(one, { t: 'bye', why: '只读旁路上下文（模型或工作树）变更，旧空闲实例让位' })
          void ctx.runStops?.escalateStop(one)
        }
      }
    }
    return matched
  }

  function retireIdleReadonlyBtwExecutors(session: string): void {
    const targetRoot = workRoot(session)
    for (const one of ctx.executors) {
      if (
        one.readonlyWake === true &&
        (one.run.session === session || (one.run.session !== null && workRoot(one.run.session) === targetRoot)) &&
        one.run.ended === undefined &&
        !one.run.stopping &&
        !one.exited &&
        ctx.btw?.hasActiveForks(one) !== true
      ) {
        one.run.stopping = true
        send(one, { t: 'bye', why: '主会话已启动，空闲只读旁路实例让位' })
        void ctx.runStops?.escalateStop(one)
      }
    }
  }

  function accept(socket: Socket<unknown>): void {
    /**
     * **这条连接上的坏事要留痕**：`terminate` 那一路对端只看到「没原因」，
     * 而这一层原先是**一处都不写**——「连不上却查不到」正是这么来的。
     */
    const rawLink = linkOf<Wire>(socket, {
      fault: (event, data) => diagnosticLog.write('error', event, {
        ...identity,
        ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
        ...(typeof data['bytes'] === 'number' ? { bytes: data['bytes'] } : {}),
        ...(typeof data['kind'] === 'string' ? { kind: data['kind'] } : {}),
        ...(typeof data['dropped'] === 'number' ? { dropped: data['dropped'] } : {}),
        ...(typeof data['backlog'] === 'number' ? { backlog: data['backlog'] } : {}),
      }),
      closed: (detail) => diagnosticLog.write(
        // 对端先断且没给原因：**warn**——这就是「连不上」最常见的那一形
        detail.by === 'peer' && detail.reason === undefined ? 'warn' : 'info',
        detail.by === 'peer' && detail.reason === undefined ? 'link.closed.silent' : 'link.closed',
        { ...identity, by: detail.by, ...(detail.reason === undefined ? {} : { reason: detail.reason }) },
      ),
    })
    /**
     * **唯一出口**（2026-11-21）：所有写给客户端/观察者的帧都经这道门面。
     * 超预算时按类型降级（目录/历史/输入/投影减半、welcome 先剥提醒），
     * 降不动就拒发这一帧——**连接保持**。没有这道门面，任何漏改的产生点
     * 都会再次把「连接」变成「一条消息的人质」。
     */
    const link = controlLink(rawLink, (event, data) => diagnosticLog.write('warn', event, {
      ...identity,
      ...(typeof data['kind'] === 'string' ? { kind: data['kind'] } : {}),
      ...(typeof data['bytes'] === 'number' ? { bytes: data['bytes'] } : {}),
    }))
    acceptLink(link)
  }

  function acceptLink(
    link: Link<Wire>,
    opts?: { readonly remotePeer?: { readonly nodeId: string; readonly name: string } },
  ): void {
    if (!ctx.available) { link.close(); return }
    const isRemotePeer = opts?.remotePeer !== undefined
    /** 这条连接立起来的时候是谁的——`hello` 那一刻定下，之后不再变。 */
    let greeted = false
    let pendingHello = false
    let client: ClientConn | undefined
    const preReadyQueue: Wire[] = []

    const resolveRemoteCwd = async (
      message: Extract<ClientToManager, { t: 'hello' }>,
      resumeSessionId: string | null,
    ): Promise<{ readonly cwd: string; readonly explicitWorkspace?: string } | undefined> => {
      if (message.workspace !== undefined) {
        const wsCheck = validateTargetWorkspace(
          options.magic,
          message.workspace,
          isRemotePeer ? undefined : message.cwd,
          options.coding,
        )
        if (!wsCheck.ok) {
          sendWelcomeRefusal(link, `工作区不可用：${wsCheck.error}`)
          return undefined
        }
        return { cwd: wsCheck.resolvedPath, explicitWorkspace: wsCheck.resolvedPath }
      }
      if (isRemotePeer) {
        const candidates: string[] = []
        if (resumeSessionId !== null) {
          const [saved] = await store.listSessions({ ids: [workRoot(resumeSessionId)] })
          if (saved?.workspace !== undefined) candidates.push(...saved.workspace)
        }
        try {
          const loaded = loadConfig({ magic: options.magic })
          if (loaded.config.workspaceRoots !== undefined) candidates.push(...loaded.config.workspaceRoots)
        } catch {
          // 远端 config.json 不可读时继续回退到 magic.home
        }
        if (message.cwd.trim() !== '') candidates.push(message.cwd)
        candidates.push(options.magic.home)
        for (const candidate of candidates) {
          const check = validateTargetWorkspace(options.magic, candidate, undefined, options.coding)
          if (check.ok) return { cwd: check.resolvedPath }
        }
        sendWelcomeRefusal(link, `目标节点默认工作区不可用：${options.magic.home}；请使用 --workspace 指定目标路径`)
        return undefined
      }
      return { cwd: message.cwd }
    }

    const completeLocalOrWorkerHello = async (
      message: Extract<ClientToManager, { t: 'hello' }>,
      overrideResume?: ResumeResolution,
    ): Promise<void> => {
      if (ctx.stopped) { link.send({ t: 'line', text: 'Magic Code 正在退出' }); link.close(); return }
      if (
        message.protocol !== identity.protocol
        || (!isRemotePeer && message.source !== identity.source)
      ) {
        diagnosticLog.write('warn', 'client.refused', { ...identity, reason: 'identity-mismatch' })
        link.send({
          t: 'line',
          text: message.protocol !== identity.protocol
            ? 'App 与终端协议不兼容，请升级组件后重试'
            : 'App 与终端来源不同，请退出原版后重试',
        })
        link.close()
        return
      }

      let resume: ResumeResolution | undefined = overrideResume
      if (resume === undefined && message.session !== undefined) {
        const raw = store.resolveSession(message.session)
        const normalized = raw.status === 'matched' && raw.archived && !message.reattach
          ? {
              status: 'archived' as const,
              query: raw.query,
              session: raw.session,
              ...(raw.title === undefined ? {} : { title: raw.title }),
            }
          : raw
        resume = stampLocalResumeOrigin(normalized)
      }
      const resolvedSession = resume?.status === 'matched' ? resume.session : null
      const resumeSessionId = resume?.status === 'matched' || resume?.status === 'archived' ? resume.session : null
      const resolvedWorkspace = await resolveRemoteCwd(message, resumeSessionId)
      if (resolvedWorkspace === undefined || link.closed) return
      const effectiveCwd = resolvedWorkspace.cwd
      const explicitWorkspace = resolvedWorkspace.explicitWorkspace

      if (!isRemotePeer && message.diagnostics !== undefined) {
        if (!validDiagnosticsChange(message.diagnostics)) {
          sendWelcomeRefusal(link, '诊断参数无效')
          return
        }
        try {
          const configPath = `${options.magic.base}/${CONFIG_FILE_NAME}`
          const diagnostics = await saveDiagnostics(options.magic, message.diagnostics, configStamp(configPath))
          diagnosticLog.setLevel(diagnostics.logLevel)
          const liveExecutors = [...ctx.executors].filter(executor => !executor.exited && !executor.run.stopping)
          await Promise.all(liveExecutors.map(executor => control.settings(executor, undefined, false, diagnostics)))
          if (link.closed) return
        } catch (error) {
          sendWelcomeRefusal(link, `诊断配置保存失败：${error instanceof Error ? error.message : String(error)}`)
          return
        }
      }

      if (message.switch !== undefined) {
        try {
          const loaded = loadConfig({ magic: options.magic })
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
            cache: createFileModelInfoCache(options.magic.base),
            now,
            metadata: createModelsDevResource(options.magic.base, offlineFetch, now),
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
            sendWelcomeRefusal(link, `换模型不成功：${picked.reason}`)
            return
          }
        } catch (error) {
          sendWelcomeRefusal(link, `换模型不成功：${error instanceof Error ? error.message : String(error)}`)
          return
        }
      }

      let preferences: UserPreferences
      try {
        preferences = loadPreferences({ magic: options.magic }).preferences
      } catch (error) {
        sendWelcomeRefusal(link, error instanceof Error ? error.message : String(error))
        return
      }

      const workContext = await buildWorkContextSnapshot({
        magic: options.magic,
        identity: identityWithNode(),
        nodeName: ctx.nodeName,
        cwd: effectiveCwd,
        ...(explicitWorkspace === undefined ? {} : { explicitWorkspace }),
        ...(message.switch === undefined ? {} : { switch: message.switch }),
        isRemote: false,
        ...(message.environment === undefined ? {} : { environment: message.environment }),
        ...(options.coding === undefined ? {} : { coding: options.coding }),
      })
      if (link.closed) return

      const conn = connections.create({
        link: link as unknown as Link<ClientToManager>,
        selectedSession: resolvedSession,
        cwd: effectiveCwd,
        localCwd: message.cwd,
        ...(explicitWorkspace === undefined ? {} : { explicitWorkspace }),
        switch: message.switch,
        source: message.source,
        ...(opts?.remotePeer === undefined ? {} : { remotePeer: opts.remotePeer }),
      })
      client = conn
      if (!isRemotePeer && message.environment !== undefined) {
        connections.updateEnvironment(conn, message.environment)
      }

      connections.accept(conn)
      diagnosticLog.write('info', 'client.connected', {
        ...identity,
        conn: conn.id,
        ...(message.session === undefined ? {} : { session: resolvedSession ?? message.session }),
      })

      ctx.syncMcpCatalogFromDisk?.()
      link.send({
        t: 'welcome',
        identity: identityWithNode(),
        conn: conn.id,
        base: options.magic.base,
        mcp: ctx.probed,
        revision: ctx.currentRevision(),
        evidencePaths: ctx.evidencePaths(),
        ...(resume === undefined ? {} : { resume }),
        // 开屏那张摘要据它说「这一摊有几项在跑」——接上就读得到，不必先问一次
        runs: ctx.runsView(),
        // 汇总只读；具体事项另行确认已读。条数与正文都要有上限——
        // welcome 是握手帧，不能等 wire 的绝对上限来兜。
        notices: welcomeNotices(
          (() => {
            const hiddenScheduleSessions = new Set(store.schedules.unpromotedScheduleSessionIds())
            return store.attention.list()
              .filter((one) => one.unread && !hiddenScheduleSessions.has(one.session))
              .map((one) => one.kind === 'failed' && one.source !== undefined && one.source.session !== one.session
                ? ctx.reconcileNotice(one.session)
                : one)
              .filter((one): one is NonNullable<typeof one> => one !== undefined)
          })(),
        ),
        workContext,
        preferences,
      })

      if (resume !== undefined && resume.status !== 'matched') {
        link.send({ t: 'target', gen: null, session: null })
        const line = resumeLineText(resume)
        if (line !== undefined) link.send({ t: 'line', text: line })
        if (resume.status === 'ambiguous') {
          diagnosticLog.write('info', 'client.ambiguous-session', { ...identity, session: resume.query, count: resume.candidates.length })
        } else {
          diagnosticLog.write('info', 'client.missing-session', { ...identity, session: resume.query })
        }
        void ctx.catalog(conn)
        // **归档是只读浏览态**（无论 reattach 与否）——不是空白窗口，不预热（起执行者
        // 会破坏「归档只读重连不起执行者」的既定语义）。ambiguous/missing 才是真空白：
        // 不在此返回，落入下方「连接即预热」获得预热件配对。
        if (resume.status === 'archived') {
          void read.pushGitState(conn, null)
          return
        }
      }

      // 已在运行则接回；完成的会话只读历史，直到下一次明确输入。
      if (resolvedSession !== null) {
        if (message.reattach && resume?.status === 'matched' && resume.archived === true) {
          conn.link.send({ t: 'target', gen: null, session: resolvedSession })
          void ctx.catalog(conn).then(() => ctx.readHistory(conn, resolvedSession)).then(() => read.pushGitState(conn, resolvedSession))
          ctx.native.changed()
        } else ctx.retarget(conn, resolvedSession)
        return
      }

      // 建连即推送工作侧现读的工作区与 Git 状态，客户端启动期不再自行探测本地工作区磁盘。
      void read.pushGitState(conn, null)
      // **连接即预热**（三期 · docker 化）：连接上没有会话也要有执行者配对——
      // 空白执行者（session=null）先起好，首条消息由它接手（会话由 engine 建好后
      // 通过 session.open 配给它）。已在运行的会话不受影响；预热件空闲由保活规则收。
      if (conn.target === undefined && !ctx.stopped) {
        const warmed = ctx.spawnFresh(conn)
        if (warmed !== undefined) diagnosticLog.write('info', 'executor.prewarm', { ...identity, conn: conn.id })
      }
    }

    const processMessage = async (message: Wire): Promise<void> => {
      if (message.t === 'executor.hello') {
        // 子进程执行者的报到——按发车令牌认领；不认识（对不上号/已认过/正在收摊）就关。
        const claimed = !isRemotePeer ? (options.launch?.claim?.(message.executionId, link) ?? false) : false
        if (!claimed) link.close()
        return
      }
      if (message.t === 'hello') {
        if (greeted) { link.close(); return }
        greeted = true
      }
      if (!isRemotePeer && ctx.native.receive(link, message)) return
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
              diagnosticLog.write('info', 'client.connected', { ...identity, conn: pre.conn.id, kind: 'remote' })
              return
            }
            await completeLocalOrWorkerHello(message, pre.overrideResume)
            return
          }
          await completeLocalOrWorkerHello(message)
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
        if (message.t === 'read') { store.attention.markRead(message.ids); ctx.native.changed() }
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
            for (const conn of clients.values()) {
              if (!conn.link.closed) conn.link.send(stateMsg)
            }
            ctx.native.changed('local-only')
          })
        }
        if (message.t === 'cmd' && 'gen' in message) {
          if (client.remotePeer === undefined && message.environment !== undefined) {
            connections.updateEnvironment(client, message.environment)
          }
          void ctx.onCommand(client, message.gen, message.cmd)
        }
        if (message.t === 'stop') ctx.stopRun(client, message.session, message.scope)
        if (message.t === 'stop.confirm') ctx.confirmStop(client, message.session)
        if (message.t === 'question.answer') ctx.answerQuestion(client, message)
        if (message.t === 'bye') ctx.dropConnection(client.id)
      }
    }

    link.onMessage((message) => {
      if (pendingHello) {
        preReadyQueue.push(message)
        return
      }
      void processMessage(message).catch((error) => {
        link.send({ t: 'line', text: `操作未完成：${String(error)}` })
        diagnosticLog.write('error', 'client.operation.failed', identity)
      })
    })
    link.onClose((error) => {
      if (client === undefined) return
      diagnosticLog.write(error === undefined ? 'warn' : 'info', error === undefined ? 'client.closed.silent' : 'client.closed', {
        ...identity, conn: client.id, ...(error === undefined ? {} : { reason: error.message.slice(0, 120) }),
      })
      ctx.dropConnection(client.id)
    })
  }

  async function onCommand(conn: ClientConn, gen: number | null, command: Command): Promise<void> {
    // **第二读者只读**：这条会话的执行器被另一窗口占为写者——本连接
    // 明示占用方且写类命令一律拒（读面照常；不能静默变成「以为在操作实则被忽略」）。
    if (conn.readonlyObserver === true && !READONLY_COMMANDS.has(command.type)
      && !(command.type === 'input.manage' && command.action === 'list')) {
      const occupant = clients.get(conn.target?.writerConn ?? -1)
      const reason = `这条会话已在别处运行（占用方：${occupant?.source ?? '另一窗口'}）——此处为只读浏览，这条操作没有发出；要接管请先停掉那一处的运行`
      conn.link.send({ t: 'line', text: reason })
      if (command.type === 'input.submit' || command.type === 'collaboration.input') {
        const ref = command.type === 'input.submit' ? command.ref : command.input.ref
        conn.link.send({
          t: 'ev',
          gen: conn.target?.gen ?? null,
          event: {
            id: 0,
            turn: null,
            at: now(),
            session: conn.selectedSession ?? '',
            kind: 'input.settled',
            data: { ok: false, ...(ref === undefined ? {} : { ref }), reason, keepDraft: true },
          },
        })
      }
      return
    }
    const session = conn.selectedSession
    const execution = command.type === 'input.submit' || command.type === 'collaboration.input' || (command.type === 'input.manage' && command.action !== 'list')
    if (session !== null && execution && isArchived(session)) {
      const input = command.type === 'input.submit' ? command : command.type === 'collaboration.input' ? command.input : undefined
      if (input !== undefined) {
        if (command.type === 'input.submit') {
          // **拒收落账**：不经 pending 直接落 rejected 行，原稿留账可 retry；回执 (session,ref)。
          const ref = command.ref ?? crypto.randomUUID()
          store.serviceFor(session).inputs.reject(stripInputImageData({ ...command, ref }), ARCHIVED_NOTE, now(), 'archived')
          conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session, kind: 'input.settled', data: { ok: false, ref, reason: ARCHIVED_NOTE, rejectedKind: 'archived' } } })
        } else {
          conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session, kind: 'input.settled', data: { ok: false, ref: input.ref, reason: ARCHIVED_NOTE } } })
        }
      }
      else conn.link.send({ t: 'line', text: ARCHIVED_NOTE })
      return
    }
    const root = session !== null && execution ? workRoot(session) : undefined
    const release = root === undefined ? undefined : sessions.admit(root)
    try {
      const input = command.type === 'input.submit' ? command : command.type === 'collaboration.input' ? command.input : undefined
      const needsImageMaterialize = input?.local !== true && input?.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))
      const needsRefBind = input?.local !== true && input?.refs?.some(ref => ref.kind === 'session' || ref.kind === 'note')
      if (input !== undefined && (needsRefBind || needsImageMaterialize)) {
        const target = command.type === 'collaboration.input' && command.member !== undefined
          ? store.collaboration.getMemberBySession(command.member)?.sessionId : session
        try {
          for (const ref of input.refs ?? []) {
            if (ref.kind !== 'note') continue
            if (ref.session !== target || target == null) throw new Error('纠正对象与发送目标不一致；请回到原目标交代')
            const latest = await readMemory(store, target, [], { path: ref.source })
            if (!latest.notes?.page) throw new Error('所选笔记已不可读取；草稿保留，请重新查看')
          }
          const existing = target == null || input.ref === undefined ? undefined : store.serviceFor(target).inputs.get(input.ref)
          const atCapacity = existing === undefined && target != null
            && store.serviceFor(target).inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT
          let bound = existing?.input ?? (needsRefBind ? await bindSessionReferences(input, store) : input)
          if (conn.selectedSession !== session) throw new Error('输入目标已改变，未受理；原稿保留')
          if (existing === undefined && needsImageMaterialize) {
            if (atCapacity) {
              bound = stripInputImageData(bound)
            } else {
              const materialized = await materializeInputImages(bound, store.blobs)
              if (!materialized.ok) throw new Error(materialized.reason)
              bound = materialized.input
            }
          }
          command = command.type === 'collaboration.input' ? { ...command, input: bound } : { ...bound, type: 'input.submit' }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: target ?? session ?? '', kind: 'input.settled', data: { ref: input.ref, ok: false, reason } } })
          return
        }
      }
      await acceptCommand(conn, gen, command)
    }
    finally { release?.() }
  }

  async function acceptCommand(conn: ClientConn, gen: number | null, command: Command): Promise<void> {
    // **读面先走**：纯读分发/目录/历史在 commands-read.ts——归不了读面才进写面。
    if (await read.handleReadCommand(conn, command)) return
    if (settingsCommands.handleSettingsCommand(conn, command)) return
    if ((command.type === 'git.refresh' || command.type === 'worktree.list') && conn.target !== undefined && conn.target.run.session !== null) {
      // **连接级查询归执行者**——已绑定会话时转发给执行者（预热件未绑定会话，走管理者读面）。
      send(conn.target, { t: 'cmd', cmd: command })
      return
    }
    if (command.type === 'worktree.leave') {
      if (conn.target !== undefined && conn.target.run.session !== null) {
        send(conn.target, { t: 'cmd', cmd: command })
        return
      }
      const sid = command.session ?? conn.selectedSession
      let primaryRoot = workspaceOf(loadConfig({ magic: options.magic }), conn.cwd, conn.explicitWorkspace, options.coding).roots()[0] ?? conn.cwd
      if (sid !== null) {
        const [row] = await store.listSessions({ ids: [sid] })
        if (row?.workspace !== undefined && row.workspace.length > 0) primaryRoot = row.workspace[0]!
      }
      if (sid === null) {
        if (!conn.link.closed) {
          conn.link.send({
            t: 'ev', gen: null, event: {
              id: 0, turn: null, at: now(), session: '', kind: 'worktree.catalog',
              data: {
                primaryRoot, activeRoot: primaryRoot, projectName: basename(primaryRoot) || primaryRoot,
                multiRepo: false, repos: [], worktrees: [],
                note: `当前未在会话中，活跃目录位于主工作区：${primaryRoot}`,
              },
            },
          })
        }
        return
      }
      const res = ctx.worktree.leave === undefined
        ? { ok: false as const, error: '当前运行环境不支持离开 worktree' }
        : await ctx.worktree.leave({ session: sid, primaryRoot, workRoot: workRoot(sid) })
      if (res.ok) {
        retireIdleReadonlyBtwExecutors(sid)
      }
      if (!conn.link.closed) {
        conn.link.send({
          t: 'ev', gen: null, event: {
            id: 0, turn: null, at: now(), session: sid, kind: 'worktree.catalog',
            data: res.ok
              ? {
                  primaryRoot,
                  activeRoot: res.activeRoot ?? primaryRoot,
                  projectName: basename(primaryRoot) || primaryRoot,
                  multiRepo: false, repos: [], worktrees: [],
                  note: res.warning
                    ? `已退出 worktree 并回到主工作区：${primaryRoot}（${res.warning}）`
                    : `已退出 worktree，当前活跃目录已回到主工作区：${primaryRoot}`,
                }
              : {
                  primaryRoot, activeRoot: primaryRoot, projectName: basename(primaryRoot) || primaryRoot,
                  multiRepo: false, repos: [], worktrees: [],
                  error: res.error ?? '离开 worktree 失败',
                },
          },
        })
        if (res.ok) {
          const git = resolveGitObserver(options.coding).readContext(primaryRoot)
          conn.link.send({
            t: 'ev', gen: null, event: {
              id: 0, turn: null, at: now(), session: sid, kind: 'git.state',
              data: { primaryRoot, activeRoot: primaryRoot, git, primaryIsGit: git !== null },
            },
          })
        }
      }
      ctx.native.changed()
      return
    }
    if (command.type === 'btw.ask' || command.type === 'btw.cancel' || command.type === 'btw.close') {
      if (command.type === 'btw.close') {
        ctx.btw?.closeFork(command.forkId, conn.id)
        return
      }
      if (command.type === 'btw.cancel') {
        if (ctx.btw?.cancelPendingWake(conn.id, command.forkId, command.requestId) === true) {
          return
        }
        const route = ctx.btw?.getForConn(conn.id, command.forkId)
        if (route !== undefined) {
          const targetReqId = command.requestId ?? route.activeRequestId ?? ''
          const removedPreReady = control.btwCancel(route.executor, {
            t: 'btw.cancel',
            session: route.session,
            forkId: command.forkId,
            ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
          })
          if (removedPreReady) {
            ctx.btw?.deliverState(route.executor, {
              forkId: command.forkId,
              requestId: targetReqId,
              state: 'cancelled',
              beforeFirstToken: true,
            })
          }
        }
        return
      }

      const failBtw = (reason: string) => {
        if (!conn.link.closed) {
          conn.link.send({
            t: 'ev',
            gen: null,
            event: {
              id: 0,
              turn: null,
              at: now(),
              session: command.session,
              kind: 'btw.state',
              data: {
                forkId: command.forkId,
                requestId: command.requestId,
                state: 'failed',
                beforeFirstToken: true,
                reason,
              },
            },
          })
        }
      }

      if (ctx.stopped) {
        failBtw('Engine 正在停止')
        return
      }
      if (!store.hasSession(command.session)) {
        failBtw('当前会话尚未建立或已不可达')
        return
      }
      if (store.isSessionArchived(command.session)) {
        failBtw('当前会话已归档，请先恢复会话后再使用 /btw')
        return
      }

      const existingRoute = ctx.btw?.getForConn(conn.id, command.forkId)
      const routeExecutor =
        existingRoute !== undefined &&
        existingRoute.session === command.session &&
        !existingRoute.executor.exited &&
        !existingRoute.executor.run.stopping &&
        existingRoute.executor.run.ended === undefined
          ? existingRoute.executor
          : undefined

      const activeWorktreeRoot = resolveActiveWorktreeRoot(command.session)
      let executor =
        routeExecutor ??
        ctx.liveOf(command.session) ??
        findReadonlyBtwExecutor(command.session, conn.switch, activeWorktreeRoot)
      const previous = lastRuns.get(command.session)
      if (
        executor?.run.stopping ||
        (executor === undefined &&
          previous !== undefined &&
          (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined))
      ) {
        failBtw('该会话上一次执行正在收尾中，请稍后重试')
        return
      }

      if (executor === undefined) {
        const capturedSelectionRev = connections.selectionRevision(conn)
        const capturedSelectedSession = conn.selectedSession
        const capturedTargetSwitchRev = connections.targetSwitchRevision(conn)
        const capturedSwitch = conn.switch
        const wakeResult = ctx.btw?.beginPendingWake({
          forkId: command.forkId,
          connId: conn.id,
          session: command.session,
          requestId: command.requestId,
        })
        if (wakeResult !== undefined && !wakeResult.ok) {
          failBtw(wakeResult.reason)
          return
        }
        const wakeToken = wakeResult?.token
        let workspace: readonly string[]
        try {
          workspace = await memoryWorkspace(store, command.session, [])
        } catch (error) {
          const validOnErr = wakeToken === undefined || ctx.btw?.consumePendingWake(command.forkId, wakeToken) === true
          if (validOnErr && !conn.link.closed) {
            failBtw(`读取会话工作区失败：${error instanceof Error ? error.message : String(error)}`)
          }
          return
        }
        const stillValidWake = wakeToken === undefined || ctx.btw?.consumePendingWake(command.forkId, wakeToken) === true
        const targetChanged =
          (connections.selectionRevision(conn) !== capturedSelectionRev &&
            conn.selectedSession !== capturedSelectedSession) ||
          connections.targetSwitchRevision(conn) !== capturedTargetSwitchRev ||
          ctx.gateway?.isRemoteTargeted(conn.id) === true
        if (!stillValidWake || conn.link.closed || ctx.stopped || targetChanged) {
          if (stillValidWake && !conn.link.closed) {
            failBtw(ctx.stopped ? 'Engine 正在停止' : '当前目标会话已切换，已取消本次旁路快问')
          }
          return
        }
        if (store.isSessionArchived(command.session)) {
          failBtw('当前会话已归档，请先恢复会话后再使用 /btw')
          return
        }
        const postLive = ctx.liveOf(command.session)
        const postPrev = lastRuns.get(command.session)
        if (
          postLive?.run.stopping ||
          (postLive === undefined &&
            postPrev !== undefined &&
            (postPrev.ended === undefined || postPrev.reclaimPending || postPrev.reclaimNote !== undefined))
        ) {
          failBtw('该会话上一次执行正在收尾中，请稍后重试')
          return
        }
        const resolvedWorktreeRoot = resolveActiveWorktreeRoot(command.session)
        executor =
          postLive ??
          findReadonlyBtwExecutor(command.session, capturedSwitch, resolvedWorktreeRoot) ??
          ctx.spawn({
            session: command.session,
            explicit: false,
            readonlyWake: true,
            cwd: workspace[0] ?? conn.cwd,
            ...(workspace.length === 0 && conn.explicitWorkspace !== undefined
              ? { explicitWorkspace: conn.explicitWorkspace }
              : {}),
            ...(capturedSwitch === undefined ? {} : { switch: capturedSwitch }),
            ...(resolvedWorktreeRoot === undefined ? {} : { activeWorktreeRoot: resolvedWorktreeRoot }),
            environment:
              conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
                ? conn.localEnvironment
                : conn.environment,
          }) ??
          ctx.liveOf(command.session) ??
          findReadonlyBtwExecutor(command.session, capturedSwitch, resolvedWorktreeRoot)
        if (executor === undefined) {
          failBtw('无法启动执行进程以处理旁路快问')
          return
        }
      }

      if (ctx.btw !== undefined) {
        const bound = ctx.btw.bindFork({
          forkId: command.forkId,
          connId: conn.id,
          session: command.session,
          executor,
          requestId: command.requestId,
        })
        if (!bound.ok) {
          failBtw(bound.reason)
          return
        }
      }
      control.btwAsk(executor, {
        t: 'btw.ask',
        session: command.session,
        forkId: command.forkId,
        requestId: command.requestId,
        text: command.text,
        ...(command.refs === undefined ? {} : { refs: command.refs }),
      })
      return
    }
    if (command.type === 'compact.request' || command.type === 'compact.query' || command.type === 'compact.cancel') {
      const request = command
      const state = request.type === 'compact.query' ? await compactions.query(request.session, request.requestId)
        : request.type === 'compact.cancel' ? await compactions.cancel(request.session, request.requestId)
        : await compactions.request(request, async (signal, started) => {
          const release = sessions.admit(workRoot(request.session))
          try {
            signal.throwIfAborted()
            if (ctx.stopped) throw new Error('Engine 正在停止')
            const entries = await store.readEntriesBack(request.session, undefined, 1)
            if (entries.length === 0) return { requestId: request.requestId, state: 'no-material', reason: '没有可压缩材料' }
            const workspace = await memoryWorkspace(store, request.session, [])
            signal.throwIfAborted()
            const previous = lastRuns.get(request.session)
            let executor = ctx.liveOf(request.session)
            if (executor?.run.stopping || executor === undefined && previous !== undefined && (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined)) throw new Error('上一次执行尚未完全结束，暂未执行压缩')
            executor ??= ctx.spawn({
              session: request.session,
              explicit: true,
              cwd: workspace[0] ?? conn.cwd,
              ...(workspace.length === 0 && conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
              environment: conn.environment,
            })
            if (executor === undefined) throw new Error('无法启动执行进程以完成压缩')
            for (const watcher of clients.values()) if (watcher.selectedSession === request.session && watcher.target !== executor) connections.bind(watcher, executor)
            return await control.compact(executor, request, signal, started)
          } finally { release() }
        })
      if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: request.session, kind: 'compact.state', data: state } })
      return
    }
    if (command.type === 'memory.tidy') {
      const base = { requestId: command.requestId, ...(command.focus === undefined ? {} : { focus: command.focus }) }
      const sendTidy = (state: import('@magic/protocol').EventDataOf['memory.tidy.state']) => {
        if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: command.session, kind: 'memory.tidy.state', data: state } })
      }
      if (!store.hasSession(command.session)) { sendTidy({ ...base, state: 'no-material', reason: '没有可整理笔记的会话；未建立新会话' }); return }
      if (store.isSessionArchived(command.session)) { sendTidy({ ...base, state: 'failed', reason: '会话已归档，请先明确恢复后再整理笔记' }); return }
      const release = sessions.admit(workRoot(command.session))
      try {
        if (ctx.stopped) throw new Error('Engine 正在停止')
        const workspace = await memoryWorkspace(store, command.session, [])
        const previous = lastRuns.get(command.session)
        let executor = ctx.liveOf(command.session)
        if (executor?.run.stopping || executor === undefined && previous !== undefined && (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined)) {
          throw new Error('上一次执行尚未完全结束，暂未整理笔记')
        }
        executor ??= ctx.spawn({
          session: command.session,
          explicit: true,
          cwd: workspace[0] ?? conn.cwd,
          ...(workspace.length === 0 && conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
          environment: conn.environment,
        })
        if (executor === undefined) throw new Error('无法启动执行进程以整理笔记')
        for (const watcher of clients.values()) if (watcher.selectedSession === command.session && watcher.target !== executor) connections.bind(watcher, executor)
        sendTidy({ ...base, state: 'running' })
        const state = await control.tidyMemory(executor, base, new AbortController().signal)
        sendTidy(state)
      } catch (error) {
        sendTidy({ ...base, state: 'failed', reason: error instanceof Error ? error.message : String(error) })
      } finally { release() }
      return
    }
    if (command.type === 'background.list' || command.type === 'background.stop') { ctx.backgroundCommand(conn, command); return }
    // **/goal 外部观测监工**——目标设定 / 暂停 / 恢复 / 停止（engine 直写 goal 持久面，
    // 目标不注入执行者上下文，判决器轮末由 runtime 读 goal 持久面）。
    // pause / stop 仅作用于外层监工与计时，绝不中断正在运行中的轮次；
    // set / resume 若当前处于空闲（Ready）则立即投递输入触发执行，若运行中则静默生效。
    if (command.type === 'goal.set' || command.type === 'goal.pause' || command.type === 'goal.resume' || command.type === 'goal.stop') {
      const broadcastGoal = (goalSession: string, goal: import('@magic/protocol').GoalObject | null, at: number) => {
        const sent = new Set<number>()
        if (!conn.link.closed) {
          conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at, session: goalSession, kind: 'goal.changed', data: { goal } } })
          sent.add(conn.id)
        }
        for (const watcher of clients.values()) {
          if (!sent.has(watcher.id) && !watcher.link.closed && watcher.selectedSession === goalSession) {
            watcher.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at, session: goalSession, kind: 'goal.changed', data: { goal } } })
          }
        }
        ctx.native.changed()
      }
      const isRunning = (goalSession: string): boolean => {
        const live = ctx.liveOf(goalSession)
        return live !== undefined && (live.run.busy || live.run.turnActive || (live.run.ended === undefined && !live.run.ready))
      }
      const submitKickoffIfIdle = async (goalSession: string, text: string, notice?: true) => {
        if (isRunning(goalSession)) return
        const kickoff: Extract<Command, { readonly type: 'input.submit' }> = {
          type: 'input.submit',
          text,
          ...(notice === undefined ? {} : { notice }),
        }
        if (conn.selectedSession === goalSession) {
          await onCommand(conn, null, kickoff)
          return
        }
        if (!store.hasSession(goalSession)) return
        const ref = crypto.randomUUID()
        const acceptedCmd = { ...kickoff, ref }
        store.serviceFor(goalSession).inputs.accept(acceptedCmd, now())
        await dispatchAcceptedSubmit(conn, { command: acceptedCmd, session: goalSession }, false)
      }
      const requested = command.session ?? conn.selectedSession
      if (requested !== null && store.hasSession(requested) && isArchived(requested)) {
        conn.link.send({ t: 'line', text: ARCHIVED_NOTE })
        return
      }
      if (command.type === 'goal.stop') {
        if (requested !== null) store.goal.clearGoal(requested)
        broadcastGoal(requested ?? '', null, now())
        return
      }
      if (command.type === 'goal.pause') {
        if (requested === null) {
          conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal' })
          return
        }
        const ts = now()
        const goal = store.goal.pauseGoal(requested, ts)
        broadcastGoal(requested, goal, ts)
        return
      }
      if (command.type === 'goal.resume') {
        if (requested === null) {
          conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal' })
          return
        }
        const current = store.goal.getGoal(requested)
        if (current === null) {
          conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal；请先执行 /goal <目标>' })
          return
        }
        if (current.status === 'done') {
          conn.link.send({ t: 'line', text: '当前 /goal 已完成；请使用 /goal <新目标> 开启新目标，或 /goal stop 清除' })
          return
        }
        if (current.status !== 'paused') {
          broadcastGoal(requested, current, now())
          return
        }
        const ts = now()
        const resumed = store.goal.resumeGoal(requested, ts)
        broadcastGoal(requested, resumed, ts)
        await submitKickoffIfIdle(requested, '（/goal 恢复执行：请继续推进当前目标）', true)
        return
      }
      const trimmed = command.text.trim()
      if (trimmed === '') {
        conn.link.send({ t: 'line', text: '目标内容不能为空' })
        return
      }
      if (requested === null) {
        const accepted = inputCommands.acceptInput(conn, { type: 'input.submit', text: trimmed })
        if (accepted === undefined) return
        const ts = now()
        store.goal.setGoal(accepted.session, { text: trimmed, setAt: ts })
        broadcastGoal(accepted.session, store.goal.getGoal(accepted.session), ts)
        await dispatchAcceptedSubmit(conn, accepted, true)
        return
      }
      const ts = now()
      store.goal.setGoal(requested, { text: trimmed, setAt: ts })
      broadcastGoal(requested, store.goal.getGoal(requested), ts)
      await submitKickoffIfIdle(requested, trimmed)
      return
    }

    if (
      command.type === 'schedule.create'
      || command.type === 'schedule.update'
      || command.type === 'schedule.pause'
      || command.type === 'schedule.resume'
      || command.type === 'schedule.delete'
      || command.type === 'schedule.runNow'
      || command.type === 'schedule.inbox.setStatus'
    ) {
      const scheduler = ctx.scheduler
      if (scheduler === undefined) {
        conn.link.send({ t: 'line', text: '调度服务不可用' })
        return
      }
      try {
        if (command.type === 'schedule.create') {
          scheduler.create({
            title: command.title,
            workspace: command.workspace,
            prompt: command.prompt,
            trigger: command.trigger,
          }, command.requestId)
        } else if (command.type === 'schedule.update') {
          const updated = scheduler.update({
            id: command.id,
            ...(command.title === undefined ? {} : { title: command.title }),
            ...(command.workspace === undefined ? {} : { workspace: command.workspace }),
            ...(command.prompt === undefined ? {} : { prompt: command.prompt }),
            ...(command.trigger === undefined ? {} : { trigger: command.trigger }),
          }, command.requestId)
          if (updated === undefined) {
            const note = `未找到定时任务：${command.id}`
            conn.link.send({ t: 'line', text: note })
            scheduler.broadcastCatalog(conn, command.requestId, note)
          }
        } else if (command.type === 'schedule.pause') {
          const updated = scheduler.pause(command.id, command.requestId)
          if (updated === undefined) {
            const note = `未找到定时任务：${command.id}`
            conn.link.send({ t: 'line', text: note })
            scheduler.broadcastCatalog(conn, command.requestId, note)
          }
        } else if (command.type === 'schedule.resume') {
          const updated = scheduler.resume(command.id, command.requestId)
          if (updated === undefined) {
            const note = `未找到定时任务：${command.id}`
            conn.link.send({ t: 'line', text: note })
            scheduler.broadcastCatalog(conn, command.requestId, note)
          }
        } else if (command.type === 'schedule.delete') {
          const removed = scheduler.remove(command.id, command.requestId)
          if (!removed) {
            const note = `未找到定时任务：${command.id}`
            conn.link.send({ t: 'line', text: note })
            scheduler.broadcastCatalog(conn, command.requestId, note)
          }
        } else if (command.type === 'schedule.runNow') {
          const result = scheduler.runNow(command.id, command.requestId)
          if (!result.ok && result.note !== undefined) {
            conn.link.send({ t: 'line', text: result.note })
            scheduler.broadcastCatalog(conn, command.requestId, result.note)
          }
        } else {
          const updated = scheduler.setInboxStatus(command.runId, command.status, command.requestId)
          if (updated === undefined) {
            const note = `未找到运行记录：${command.runId}`
            conn.link.send({ t: 'line', text: note })
            scheduler.broadcastCatalog(conn, command.requestId, note)
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!conn.link.closed) {
          conn.link.send({ t: 'line', text: `定时任务操作失败：${message}` })
          scheduler.broadcastCatalog(conn, command.requestId, message)
        }
      }
      return
    }
    if (command.type === 'session.archive' || command.type === 'session.restore' || command.type === 'session.rename') {
      const result = manageSession({ session: command.session, action: command.type === 'session.archive' ? 'archive' : command.type === 'session.restore' ? 'restore' : 'rename', ...('title' in command ? { title: command.title } : {}) })
      conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: result.session, kind: 'session.managed', data: result } })
      return
    }
    // 界面偏好只写配置，不依附一代任务执行者，也不创建会话。
    if (command.type === 'prefs.set') {
      if (conn.remotePeer !== undefined) {
        conn.link.send({
          t: 'ev', gen: null, event: {
            id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'prefs.state',
            data: { note: '个人偏好仅在入口设备本地修改' },
          },
        })
        return
      }
      try {
        const loaded = loadPreferences({ magic: options.magic })
        const outcome = await setPreferences({ path: loaded.path, expectedStamp: loaded.stamp, request: command })
        if (outcome.ok) ctx.publishPreferences(conn)
        const prefs = outcome.ok ? loadPreferences({ magic: options.magic }).preferences : loaded.preferences
        // 动效读取口径：`motion.style` 说了算（缺省星芒）。
        const spinnerStyle = prefs.motion?.style ?? 'starburst'
        const changed = [
          command.statusLine === undefined ? '' : '状态行',
          command.theme === undefined ? '' : '主题',
          command.motionStyle === undefined ? '' : '动效图标',
          command.turnDuration === undefined ? '' : '本轮耗时',
          command.inputMode === undefined ? '' : '输入方式',
          command.voice === undefined ? '' : '语音输入',
        ].filter(Boolean).join(' · ')
        conn.link.send({
          t: 'ev', gen: null, event: {
            id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'prefs.state', data: {
              ...(prefs.statusLine === undefined ? {} : { statusLine: prefs.statusLine }),
              turnDuration: prefs.turnDuration ?? 'elapsed',
              themePreset: prefs.theme?.preset ?? 'crisp-obsidian',
              themeMode: prefs.theme?.mode ?? 'auto',
              spinnerStyle,
              voice: prefs.experimental?.voice === true,
              inputMode: prefs.inputMode ?? 'queue',
              note: outcome.ok ? `已更新：${changed}` : `${changed}没改成——${outcome.reason}`,
            }
          }
        })
      } catch (error) { conn.link.send({ t: 'line', text: `界面设置没改成：${error instanceof Error ? error.message : String(error)}` }) }
      return
    }

    // 观察面在**没有活跃工作目标**时由管理者自答（不造会话）。**预热件也算没有**（三期）：
    // 它还没有会话，把这些读面命令 deliver 过去只会触发 model/skills 域的「没有会话先
    // 开一条」——凭空造出一条空白会话行，/resume 列表上排最前，接回的用户一选就是空历史。
    if ((conn.target === undefined || conn.target.run.session === null) && ['model.list', 'provider.list', 'skills.list', 'paths.list', 'mcp.list'].includes(command.type)) {
      if (command.type === 'mcp.list') ctx.syncMcpCatalogFromDisk?.()
      const session = conn.selectedSession
      void observe(command, {
        magic: options.magic,
        cwd: conn.cwd,
        ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
        store,
        session,
        mcp: ctx.mcpCatalog,
        ...(conn.remotePeer === undefined ? {} : { env: workerObservationEnv() }),
        now,
        ...(conn.switch === undefined ? {} : { switch: conn.switch }),
        ...(options.coding === undefined ? {} : { coding: options.coding }),
      }).then((event) => {
        if (event !== undefined && !conn.link.closed && conn.selectedSession === session) conn.link.send({ t: 'ev', gen: null, event })
      }).catch((error) => { if (!conn.link.closed) conn.link.send({ t: 'line', text: `读取失败：${String(error)}` }) })
      return
    }
    const originSession = conn.selectedSession
    const activeCollaboration = originSession == null ? undefined : store.collaboration.collabForSession(originSession)
    // 用户交代（新的一条交代 / 协作里的一句话 / 队列管理）**不验代次，按会话状态路由**：
    // 无目标 → 明确继续起下一代；忙 → 既有的排队；刚完成 → 收旧起新——三条正路各按
    // **会话此刻的状态**处理，本来就不需要窗口证明「它看到的是第几代」。世代视图是
    // 尽力而为的异步推进，拿它拒绝新交代，等于把结构性的切换窗口变成「用户得重敲一遍」
    // 的坑（2026-11-22 裁：输入队列归 TUI 内部，交代的投递不做世代校验）。
    //
    // 闸继续保护**其余命令**：那些是交互语境里的动作（对着某一代的提示作答、换目标、
    // 停止）——旧视图下执行才会真的误操作新运行（设计 · 状态可信度、独占与重新连接 ①）。
    // 拒绝是有回声的（一句 `line`）：静默丢弃会让窗口对着一个不动的屏发呆。
    // 闸继续保护**其余命令**：那些是交互语境里的动作（对着某一代的提示作答、换目标、
    // 停止）——旧视图下执行才会真的误操作新运行（设计 · 状态可信度、独占与重新连接 ①）。
    // **透明接管**（三期）：没有活目标时不再拒绝——重新配对让命令落到新实例上；
    // 有活目标但号旧（窗口视图落后）时，按当前实例执行——命令语义指向的就是这条工作。
    const statement = command.type === 'input.submit' || command.type === 'collaboration.input' || command.type === 'input.manage'
    const staleView = !statement && gen !== null && (conn.target === undefined || gen !== conn.target.gen)
    if (staleView && command.type === 'model.switch') {
      // 换模落在**当前这条工作**上——窗口号落后不改变用户意图，直接按活实例执行
      const live = conn.target ?? ctx.liveOf(conn.selectedSession ?? '')
      if (live !== undefined) {
        // 预热件可能还在装配——ready 闸会丢帧，等它就位再送（同首条配对的处理）。
        if (!live.run.ready) await ctx.control.waitUntilReady(live).catch(() => undefined)
        ctx.deliver(live, command)
        return
      }
    }
    if (staleView && conn.target !== undefined && gen !== conn.target.gen) {
      conn.link.send({
        t: 'line',
        text: '这条会话的执行者已更替，刚才那条操作没有生效——请基于当前界面的状态重试。',
      })
      return
    }

    const localInput = command.type === 'input.submit' && command.local === true ? command : command.type === 'collaboration.input' && command.input.local === true ? command.input : undefined
    if (localInput !== undefined) {
      const origin = conn.selectedSession
      const work = origin === null ? undefined : store.collaboration.collabForSession(origin)
      const member = command.type === 'collaboration.input' ? command.member : undefined
      const session = member === undefined ? origin : work === undefined ? undefined : store.collaboration.listMembers(work.collabId).find(one => one.sessionId === member || one.name === member)?.sessionId
      if (session != null) { const records = store.serviceFor(session); records.appendEvent({ session, id: records.nextId(), turn: null, at: now(), kind: 'input.local', data: { text: localInput.text, refs: localInput.refs ?? [], ref: localInput.ref ?? crypto.randomUUID() } }) }
      return
    }

    if (command.type.startsWith('collaboration.')) {
      await collaborationCommand(conn, command as CollaborationCommand)
      return
    }
    if (command.type === 'session.new') connections.selectMember(conn, undefined)

    // **输入账**：input.manage 各支（edit/withdraw/continue|consume/retry）在 commands-input.ts。
    if (command.type === 'input.manage') { await inputCommands.handleInputManage(conn, command); return }
    // 当前会话是子会话时，输入只发给这条子会话；入口会话默认只给入口自己（不再广播给成员）。
    const currentAgent = originSession == null ? undefined : store.collaboration.collabForSession(originSession)?.self
    const subSession = activeCollaboration === undefined || currentAgent === undefined
      || currentAgent.name === 'coordinator' ? undefined : currentAgent
    if (activeCollaboration !== undefined && command.type === 'input.submit'
      && (subSession !== undefined || store.collaboration.listMembers(activeCollaboration.collabId).length > 1 || activeCollaboration.self.state === 'stopped')) {
      if (subSession !== undefined) await collaborationCommand(conn, { type: 'collaboration.input', member: subSession.sessionId, input: command })
      else await collaborationCommand(conn, { type: 'collaboration.input', input: command })
      return
    }
    // `turn.interrupt`（轻）不在此改写协作范围：它只中断当前会话这一轮——
    // 协作里的重停只从停止请求的重档（collaboration/worker）到达（见 `stopRun`）。
    if (activeCollaboration !== undefined && subSession !== undefined && command.type === 'model.switch') {
      // 复用现有会话模型入口，但落点只在这个成员：持久写回成员身份并配置它的执行者。
      const { type: _type, ...model } = command
      await collaborationCommand(conn, { type: 'collaboration.configure', member: subSession.name, model })
      return
    }

    // **换目标的只有这两条**（见文件头注）
    if (command.type === 'session.open' || command.type === 'session.new') {
      if (command.type === 'session.open' && conn.target !== undefined && conn.target.run.busy) {
        // 同一份协作里的入口与子会话各有执行者：换的是窗口看哪一条，不停正在跑的那一代。
        const from = conn.target.run.session
        const sameWork = from !== null
          && store.collaboration.collabForSession(from)?.collabId !== undefined
          && store.collaboration.collabForSession(from)?.collabId === store.collaboration.collabForSession(command.session)?.collabId
        if (sameWork) { ctx.retarget(conn, command.session); return }
        ctx.deliver(conn.target, command)
        return
      }

      if (command.type === 'session.open') {
        ctx.retarget(conn, command.session)
        return
      }

      // 新对话只是清空连接目标；首条明确输入才启动执行者并创建持久会话。
      ctx.btw?.dropConn(conn.id)
      connections.selectSession(conn, null)
      void read.catalog(conn)
      void read.pushGitState(conn, null)
      return
    }

    if (conn.target === undefined && conn.selectedSession !== null) {
      // **用户明确继续 ⇒ 建立下一次运行**（同上面那句设计原文）——走到这一支的就是**一条真交代**：
      // 观察类命令在上面 `history.read` / `session.list` 那两处已经返回，到不了这儿。
      const session = conn.selectedSession
      const existing = ctx.liveOf(session)
      if (existing !== undefined) {
        if (existing.run.stopping) {
          conn.link.send({
            t: 'line',
            text:
              `无法恢复 ${session}：上一次执行尚未确认结束（可能仍在收尾）` +
              '——同一会话不能同时运行两个进程。/resume 中该条目标记为「状态待确认」',
          })
          return
        }
        if (existing.writerConn !== undefined && existing.writerConn !== conn.id) {
          connections.bind(conn, existing)
          if (command.type === 'input.submit' || command.type === 'collaboration.input') {
            const occupant = clients.get(existing.writerConn)
            const reason = `这条会话已在别处运行（占用方：${occupant?.source ?? `窗口 #${existing.writerConn}`}）——此处为只读浏览，发不出操作；要接管请先停掉那一处的运行`
            const ref = command.type === 'input.submit' ? command.ref : command.input.ref
            conn.link.send({
              t: 'ev',
              gen: existing.gen,
              event: {
                id: 0,
                turn: null,
                at: now(),
                session,
                kind: 'input.settled',
                data: { ok: false, ...(ref === undefined ? {} : { ref }), reason, keepDraft: true },
              },
            })
          }
          return
        }
        connections.bind(conn, existing)
        const accepted = command.type === 'input.submit' ? inputCommands.acceptInput(conn, command) : { command, session }
        if (accepted === undefined) return
        ctx.deliver(existing, accepted.command)
        ctx.deliver(existing, { type: 'session.list' })
        return
      }
      retireIdleReadonlyBtwExecutors(session)
      const held = lastRuns.get(session)
      if (held !== undefined && held.ended === undefined) {
        conn.link.send({
          t: 'line',
          text:
            `无法恢复 ${session}：上一次执行尚未确认结束（可能仍在收尾）` +
            '——同一会话不能同时运行两个进程。/resume 中该条目标记为「状态待确认」',
        })
        return
      }

      // 这一支的前提就是「没有目标」（上面那个 if），故没有可复用的当下那一代——
      // main 的 `retarget` 里有这一段是因为它那儿 `current` 可能还在。
      const carried = command.type === 'input.submit' ? command.model : undefined
      const choice = carried ?? conn.switch
      const spawned = ctx.spawn({
        session,
        explicit: true,
        cwd: conn.cwd,
        ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
        environment: conn.remotePeer === undefined && Object.keys(conn.environment).length === 0 ? conn.localEnvironment : conn.environment,
        ...(choice === undefined ? {} : { switch: choice }),
      })
      if (spawned === undefined) {
        conn.link.send({ t: 'line', text: `无法启动执行进程——未能恢复会话 ${session}` })
        return
      }
      connections.bind(conn, spawned)
      const accepted = command.type === 'input.submit' ? inputCommands.acceptInput(conn, command) : { command, session }
      if (accepted === undefined) return
      ctx.deliver(spawned, accepted.command)
      // ⚠️ **这一条不能省**（main 的 `retarget` 新起一代那一支末尾也有它）：为这条会话新起的
      // 那一代是**带着会话号装配**的，`switchTo` 判「已经在的那条 ＝ 无事」——`session.open`
      // 过去一声不响，窗口就此停在旧那一页上。`session.list` 一定会报一次状态，窗口据此重画。
      ctx.deliver(spawned, { type: 'session.list' })
      return
    }

    if (command.type === 'input.submit') {
      // 会话 id 生成由引擎承担——建会话行 → 受理落账 → 交给执行者。
      const accepted = inputCommands.acceptInput(conn, command)
      if (accepted === undefined) return
      await dispatchAcceptedSubmit(conn, accepted, true)
      return
    }
    const target = conn.target ?? ctx.spawnFresh(conn)
    if (target === undefined) {
      conn.link.send({ t: 'line', text: '无法启动执行进程——这条命令未能发送' })
      return
    }

    ctx.deliver(target, command)
  }

  async function dispatchAcceptedSubmit(
    conn: ClientConn,
    accepted: { readonly command: Command; readonly session: string },
    bindToConn: boolean,
  ): Promise<void> {
    if (conn.target?.run.session === accepted.session && !conn.target.run.stopping) {
      ctx.deliver(conn.target, accepted.command)
      return
    }
    const existingLive = ctx.liveOf(accepted.session)
    if (existingLive !== undefined && !existingLive.run.stopping && (!bindToConn || conn.target === undefined)) {
      if (!existingLive.run.ready) await ctx.control.waitUntilReady(existingLive).catch(() => undefined)
      if (ctx.stopped || existingLive.exited || existingLive.run.ended !== undefined) return
      if (bindToConn && !conn.link.closed && conn.selectedSession === accepted.session) connections.bind(conn, existingLive)
      ctx.deliver(existingLive, accepted.command)
      return
    }
    const effectiveEnv =
      conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
        ? conn.localEnvironment
        : conn.environment
    // await waitUntilReady(warm) 之前捕获本次输入所属的原工作区/环境与连接选态代次，
    // 避免等待期间发生 /target 切换、远端附着或断连后被 fallthrough 的 spawn 劫持连接或串目录。
    const capturedCwd = conn.cwd
    const capturedExplicitWorkspace = conn.explicitWorkspace
    const capturedSwitch = conn.switch
    const capturedSelectionRevision = connections.selectionRevision(conn)
    const warm = bindToConn ? conn.target : undefined
    const warmEnvStale =
      conn.remotePeer === undefined
      && warm !== undefined
      && Object.keys(warm.network.env).length === 0
      && Object.keys(effectiveEnv).length > 0
    // 注意：若仅因 warm 自身启动崩溃触发 retire -> connections.detach(warm) 清空了 conn.target，
    // selectionRevision 不变且连接仍属本地未切换，此时允许 fallthrough spawn 后正常绑定；
    // 一旦发生 /target 切换、/resume、/new、远端附着或连接关闭，selectionRevision / remote / closed / target 必变，绝不劫持连接。
    const isDetached = (): boolean =>
      !bindToConn
      || conn.link.closed
      || ctx.gateway?.isRemoteTargeted(conn.id) === true
      || connections.selectionRevision(conn) !== capturedSelectionRevision
      || (conn.target !== undefined && conn.target !== warm)
    if (warm !== undefined && isUnusedPrewarm(warm) && !warmEnvStale) {
      // 预热件可能还在装配——ready 闸会丢帧，等它就位再送（30s 启动超时兜底）。
      if (!warm.run.ready) await ctx.control.waitUntilReady(warm).catch(() => undefined)
      if (ctx.stopped) return
      const detachedAfterWait = isDetached()
      if (
        !warm.exited
        && warm.run.ended === undefined
        && isUnusedPrewarm(warm)
        && !(detachedAfterWait && conn.target === warm)
      ) {
        ctx.deliver(warm, { type: 'session.open', session: accepted.session })
        ctx.deliver(warm, accepted.command)
        ctx.deliver(warm, { type: 'session.list' })
        return
      }
    }
    if (ctx.stopped) return
    const detached = isDetached()
    if (!detached && warm !== undefined && isUnusedPrewarm(warm) && warmEnvStale) {
      stopPrewarmed(warm, '调用方已递交执行环境，空环境预热件让位')
      connections.unbind(conn)
    }
    const choice = accepted.command.type === 'input.submit' ? accepted.command.model : undefined
    const picked = choice ?? capturedSwitch
    const spawned = ctx.spawn({
      session: accepted.session,
      explicit: false,
      environment: effectiveEnv,
      cwd: capturedCwd,
      ...(capturedExplicitWorkspace === undefined ? {} : { explicitWorkspace: capturedExplicitWorkspace }),
      ...(picked === undefined ? {} : { switch: picked }),
    })
    if (spawned === undefined) {
      // duplicate（旧代活者）不是受理失败：受理的输入由活执行器继续——**立即消费信号**
      // （拒绝 spawn 的同时直接向活执行器发 wake，不等对账器的 5s 冷却）。
      const live = ctx.liveOf(accepted.session)
      if (live !== undefined) {
        // 与 deliver 的 input.submit 支同责：新输入推进停止代次（旧菜单不得误停新一轮），
        // 在途格与呈现同步——wake 只是信号，代次推进在受理侧完成。
        live.run.busy = true
        refresh(live.run, now())
        ctx.stopGenerations.set(live.run, ctx.nextStopGeneration++)
        if (live.run.session !== null) ctx.clearTurnNotice(live.run.session, { explicit: true })
        send(live, { t: 'collaboration.wake' })
        if (!detached) conn.link.send({ t: 'line', text: '会话正在运行中，新消息已接收并将继续处理' })
        return
      }
      // 非 duplicate 的真资源失败（archived/环境不可用等）：输入留账上，对账器兜底。
      if (!detached) conn.link.send({ t: 'line', text: '暂时无法启动执行进程——这条消息已记录，会在恢复后自动继续' })
      return
    }
    if (!detached) connections.bind(conn, spawned)
    ctx.deliver(spawned, accepted.command)
    ctx.deliver(spawned, { type: 'session.list' })
  }

  async function collaborationCommand(conn: ClientConn, command: CollaborationCommand): Promise<void> {
    const session = conn.selectedSession
    if (session === undefined || session === null) return
    let submitted = command
    if (command.type === 'collaboration.read') {
      // 当前会话自身不再作为「查看成员」——选择一并清掉，回执仍按这一份请求发回。
      const member = ctx.viewingSelfGuard(conn, command.member)
      connections.selectMember(conn, member)
      submitted = { type: 'collaboration.read', ...(member === undefined ? {} : { member }) }
    }
    let inputKey: string | undefined
    if (command.type === 'collaboration.input') {
      const existingEnv = ctx.environmentFor(session)
      const effectiveEnv =
        conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
          ? conn.localEnvironment
          : conn.environment
      if (
        existingEnv === undefined ||
        (Object.keys(existingEnv.env).length === 0 &&
          Object.keys(effectiveEnv).length > 0 &&
          ![...ctx.executors].some((one) => one.network === existingEnv))
      ) {
        if (existingEnv !== undefined) {
          const closing = existingEnv.close()
          ctx.closingEnvironments.add(closing)
          void closing.then(
            () => ctx.closingEnvironments.delete(closing),
            (error) => options.log?.(`工作网络连接尚未收妥：${String(error)}`),
          )
        }
        environments.set(workRoot(session), createWorkEnvironment(effectiveEnv))
      }
      inputKey = command.input.ref ?? crypto.randomUUID()
      const work = store.collaboration.collabForSession(session)
      const target = command.member === undefined
        ? work?.collabId
        : store.collaboration.listMembers(work?.collabId ?? session).find(one => one.sessionId === command.member || one.name === command.member)?.sessionId
      collaborationInputs.set(inputKey, { conn, session, target: target ?? session, ...(command.input.ref === undefined ? {} : { ref: command.input.ref }) })
      submitted = { ...command, input: { ...command.input, ref: inputKey } }
    }
    try {
      const view = await collaboration.command(session, submitted)
      if (submitted.type === 'collaboration.read' && submitted.member !== conn.collaborationMember) return
      ctx.collaborationEvent(conn, view)
    }
    catch (error) {
      if (command.type === 'collaboration.input') {
        if (inputKey !== undefined) collaborationInputs.delete(inputKey)
        conn.link.send({
          t: 'ev', gen: conn.target?.gen ?? null, event: {
            kind: 'input.settled', data: { ok: false, ...(command.input.ref === undefined ? {} : { ref: command.input.ref }), reason: String(error), ...(typeof (error as { rejectedKind?: unknown }).rejectedKind === 'string' ? { rejectedKind: (error as { rejectedKind: 'capacity' | 'closing' | 'archived' }).rejectedKind } : {}) },
            session, id: store.serviceFor(session).nextId(), at: now(), turn: null,
          }
        })
      }
      ctx.collaborationEvent(conn, await collaboration.view(session, conn.collaborationMember, String(error)))
    }
  }

  /**
   * **强制确认已停**（停止追踪语义）：unconfirmed 的退出命令——核销为已停、
   * 停止重试回收；⚠️ 不保证执行器已停（原命令的副作用可能仍在发生——确认框已明示）。
   */
  function confirmStop(conn: Pick<ClientConn, 'id' | 'link'>, session: string): void {
    const run = lastRuns.get(session)
    if (run === undefined || run.ended === undefined || (!run.reclaimPending && run.reclaimNote === undefined)) {
      conn.link.send({ t: 'line', text: '这条会话没有待确认的停止——没有要确认的事' })
      return
    }
    diagnosticLog.write('warn', 'stop.confirmed-unverified', { ...identity, session, run: String(run.gen) })
    run.reclaimPending = false
    run.reclaimNote = undefined
    run.owned = []
    refresh(run, now())
    ctx.runStops.settleStop(run, undefined)
    conn.link.send({ t: 'line', text: '已按你的确认收尾；请留意原命令是否仍在后台运行' })
    ctx.saveRuns(true)
    ctx.pushRuns()
  }

  /**
   * **停止的两路**：
   * - **轻停**（`turn`/`run`）——只停这一条会话的执行者。
   * - **重停**（`collaboration`/`worker`）——停止整组协作或指定单个 worker，不删未合入的 worktree。
   */
  function stopRun(conn: Pick<ClientConn, 'id'>, session: string, scope: StopScope): void {
    if (scope !== 'collaboration' && scope !== 'worker') {
      ctx.runStops.stopExecution(conn, session, scope)
      return
    }
    const work = store.collaboration.collabForSession(session)
    if (work === undefined) {
      ctx.runStops.stopExecution(conn, session, scope)
      return
    }
    if (scope === 'worker' && work.self.name === 'coordinator') {
      ctx.reportStop(conn.id, session, scope, 'unconfirmed', '当前目标不是协作成员，无法按单成员范围停止')
      return
    }
    store.attention.clear(workRoot(session))
    ctx.reportStop(conn.id, session, scope, 'accepted')
    void collaboration.command(work.collabId, {
      type: 'collaboration.stop',
      ...(scope === 'worker' ? { member: work.self.name } : {}),
    }).then(
      () => ctx.reportStop(conn.id, session, scope, 'done'),
      error => ctx.reportStop(conn.id, session, scope, 'unconfirmed', String(error)),
    )
  }

  /** 一个窗口走了：收掉再没人看着的 secret-auth 请求。 */
  function dropConnection(id: number): void {
    ctx.btw?.dropConn(id)
    ctx.gateway?.unregisterLocalConn(id)
    connections.dropClient(id)
    for (const [key, owner] of collaborationInputs) {
      if (owner.conn.id === id) collaborationInputs.delete(key)
    }
    for (const [requestId, pending] of questionRequests) {
      if (connections.watching(pending.executor).length === 0) {
        cancelQuestion(requestId, pending.executor)
      }
    }
  }

  /** 统一 question 答复路由：secret-auth 直转执行者；choice-input 交由对应请求回调落定。 */
  function answerQuestion(conn: ClientConn, message: Extract<ClientToManager, { t: 'question.answer' }>): void {
    const { answer } = message
    const pending = questionRequests.get(answer.requestId)
    if (pending === undefined) return
    if (pending.kind === 'secret-auth') {
      if (answer.kind !== 'secret-auth' || conn.target !== pending.executor) return
      questionRequests.delete(answer.requestId)
      const root = workRoot(pending.executor.run.session ?? '')
      if (root !== '' && store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
        store.attention.clear(root)
      }
      send(pending.executor, { t: 'question.answer', answer })
      for (const watcher of connections.watching(pending.executor)) {
        watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
      }
      ctx.native.changed()
      ctx.pushRuns(true)
      return
    }
    if (answer.kind !== 'choice-input' || conn.target !== pending.executor) return
    questionRequests.delete(answer.requestId)
    const root = workRoot(pending.executor.run.session ?? '')
    if (root !== '' && store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
      store.attention.clear(root)
    }
    pending.resolve(answer)
    for (const watcher of connections.watching(pending.executor)) {
      watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
    }
    ctx.native.changed()
    ctx.pushRuns(true)
  }

  function cancelQuestion(requestId: string, executor?: Executor): void {
    const pending = questionRequests.get(requestId)
    if (pending === undefined) return
    questionRequests.delete(requestId)
    const target = executor ?? pending.executor
    const root = workRoot(target.run.session ?? '')
    if (root !== '' && store.attention.list({ sessions: [root] })[0]?.fact === `question:${requestId}`) {
      store.attention.clear(root)
    }
    if (pending.kind === 'secret-auth') {
      send(target, { t: 'question.answer', answer: { kind: 'secret-auth', requestId, cancelled: true } })
    } else {
      pending.resolve(undefined)
    }
    for (const watcher of connections.watching(target)) {
      watcher.link.send({ t: 'question.settled', requestId })
    }
    ctx.native.changed()
    ctx.pushRuns(true)
  }

  function clearSessionQuestion(_session: string): void {}

  function replayQuestions(conn: ClientConn, _session: string | null, executor?: Executor): void {
    if (executor !== undefined) {
      for (const pending of questionRequests.values()) {
        if (pending.executor === executor) {
          conn.link.send({ t: 'question.request', question: pending.question })
        }
      }
    }
  }

  ctx.accept = accept
  ctx.acceptLink = acceptLink
  ctx.stopPrewarmed = stopPrewarmed
  ctx.detachForSwitch = detachForSwitch
  ctx.switchLocalTarget = switchLocalTarget
  ctx.catalog = read.catalog
  ctx.readHistory = read.readHistory
  ctx.onCommand = onCommand
  ctx.acceptCommand = acceptCommand
  ctx.collaborationCommand = collaborationCommand
  ctx.stopRun = stopRun
  ctx.confirmStop = confirmStop
  ctx.dropConnection = dropConnection
  ctx.answerQuestion = answerQuestion
  ctx.cancelQuestion = cancelQuestion
  ctx.clearSessionQuestion = clearSessionQuestion
  ctx.replayQuestions = replayQuestions
}
