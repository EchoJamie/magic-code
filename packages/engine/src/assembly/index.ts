/** 装配入口：构造共享资源，按会话建立执行链，绑定控制与恢复端口。 */
import type {
  AgentModelConfig,
  BackgroundView,
  CollaborationReply,
  CollaborationRequest,
  CompactState,
  ControlTransport,
  EventDataOf,
  EventKind,
  GitStateEventData,
  KernelEvent,
  MagicHome,
  McpConnectionState,
  McpToolRejection,
  ModelSwitchRequest,
  RulesLoad,
  ScheduleExecutorReply,
  ScheduleExecutorRequest,
  SessionId,
  SkillCatalog,
  Timestamp,
  UserInput,
  WorktreeOperation,
  WorktreeOperationReply,
} from '@magic/protocol'
import { pendingViews } from '@magic/protocol'
import {
  createConversationService,
  createPlanReader,
  materializeInputImages,
  reapOwned,
  selectModel,
  type AgentHookRegistry,
  type BtwAskRequest,
  type ContextPolicy,
  type EventStamper,
  type FetchLike,
  type HookDiagnostic,
  type McpServers,
  type ModelGateway,
  type ModelInfoService,
  type ModelRegistry,
  type ModelSwitchResult,
  type ProcessLedger,
  type SessionInstance,
  type SudoValidator,
  type WebSource,
  type WorkspaceIsolation,
} from '@magic/agent-core'
import { existsSync } from 'node:fs'
import { basename, sep } from 'node:path'
import {
  FALLBACK_WORKSPACE_ISOLATION,
  normalizeCodingInjection,
  type CodingOrInjection,
} from '../coding-defaults.ts'
import { canAutoConsume, createRecordsStore, type RecordsStore } from '../data/index.ts'
import { configStamp as configStampOf, loadConfig, type LoadedConfig } from '../state/index.ts'
import { createInProcessTransportPair } from '../transport/index.ts'
import { createActions, type SessionPorts } from '../actions/index.ts'
import { mcpCatalog, noticesOf, pathsCatalog, skillsCatalog, workspaceOf } from '../state/observation.ts'
import type { WorkEnvironment } from '../state/work-environment.ts'
import type { EngineEventStamper } from './agent-assembly/events.ts'
import { createAgentSession, type AgentSession, type EnvironmentVars } from './agent-assembly/session.ts'
import { createModelDomain } from './model-registry.ts'
import { createSharedResources } from './shared-resources.ts'

export type { EnvironmentVars } from './agent-assembly/session.ts'
export { createStamper } from './agent-assembly/events.ts'
export { workspaceOf } from '../state/observation.ts'
export * from './work-coordination-boundary.ts'

export type WorktreeArbitrator = (session: SessionId, request: WorktreeOperation) => Promise<WorktreeOperationReply>

export type AssembleOptions = {
  readonly coding?: CodingOrInjection | undefined
  readonly ledger?: ProcessLedger
  readonly environment?: Readonly<Record<string, string>>
  readonly network?: WorkEnvironment
  readonly signal?: AbortSignal

  readonly records?: RecordsStore

  readonly collaboration?: ((session: SessionId, request: CollaborationRequest) => Promise<CollaborationReply>) | undefined
  readonly collaborationChanged?: (() => void) | undefined
  readonly executionId?: string | undefined
  readonly cwd: string
  readonly explicitWorkspace?: string | undefined
  readonly config?: LoadedConfig | undefined

  readonly modelGateway?: ((stamper: EventStamper) => ModelGateway) | undefined
  readonly modelFetch?: FetchLike | undefined
  readonly webSource?: WebSource | undefined
  readonly session?: SessionId | undefined
  readonly now?: (() => Timestamp) | undefined

  readonly context?: Partial<ContextPolicy> | undefined
  readonly prompt?: EnvironmentVars | undefined
  readonly magic: MagicHome

  readonly mcp?: McpServers | undefined
  readonly mcpTimeouts?:
    | {
        readonly connectTimeoutMs?: number
        readonly callTimeoutMs?: number
        readonly idleTimeoutMs?: number
        readonly catalogTtlMs?: number
        readonly backoffBaseMs?: number
        readonly backoffMaxMs?: number
      }
    | undefined

  readonly sudoAuth?: SudoValidator | undefined
  readonly aiTitle?: true | undefined

  readonly worktreeArbitrator?: WorktreeArbitrator | undefined
  readonly scheduleMutate?: ((request: ScheduleExecutorRequest) => Promise<ScheduleExecutorReply>) | undefined
  readonly activeWorktreeRoot?: string | undefined
  /** 冷会话只读旁路唤醒模式：严格禁止任何 SQLite 持久事件/序列号/模型配置落盘。 */
  readonly readonlyWake?: true | undefined
  readonly onHookDiagnostic?: ((diagnostic: HookDiagnostic) => void) | undefined
  readonly registerSessionHooks?:
    | ((hooks: AgentHookRegistry, context: { readonly session: SessionId }) => void)
    | undefined
}

export type McpServerView = {
  readonly server: string
  readonly transport: 'stdio' | 'http'
  readonly state: McpConnectionState
  readonly tools: readonly string[]
  readonly rejected: readonly McpToolRejection[]
}

export type Assembly = {
  compact(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal, started: () => void): Promise<CompactState>
  tidyMemory(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal): Promise<EventDataOf['memory.tidy.state']>
  setGoal(session: string, request: { action: 'set'; text: string } | { action: 'pause' | 'resume' | 'stop' }): void
  askBtw(session: string, request: BtwAskRequest): Promise<void>
  cancelBtw(session: string, forkId: string, requestId?: string): void
  closeBtw(session: string, forkId: string): void
  refreshSettings(): Promise<void>
  hasPendingInput(): boolean
  hasPendingLedgerInput(): boolean
  wakeCollaboration(): void
  supplementCollaboration(input: UserInput, shared: boolean): Promise<void>
  consumeLedgerInputs(shared?: boolean): Promise<void>
  readonly applyModel: (selection: AgentModelConfig) => ModelSwitchResult
  readonly switchModel: (request: ModelSwitchRequest) => ModelSwitchResult
  readonly modelInfo: ModelInfoService
  readonly shell: ControlTransport
  readonly session: SessionId | undefined
  readonly config: LoadedConfig
  readonly magic: MagicHome
  readonly models: ModelRegistry | undefined
  readonly records: RecordsStore
  readonly paths: { readonly database: string; readonly blobs: string }
  notices(): Promise<readonly string[]>
  readonly mcpServers: () => readonly McpServerView[]
  /** 外部注入代理收到更新时，同步最新 `mcp.catalog` 投影。 */
  readonly emitMcpCatalogIfChanged?: () => void
  ready(): Promise<void>
  shutdown(): Promise<void>
  readonly contextWindow: number | null
  readonly readRules: (targets?: readonly string[]) => Promise<RulesLoad>
  readonly readSkills: () => Promise<SkillCatalog>
  readonly workspaceRoots: readonly string[]
  boot(): Promise<void>
  close(): void
  readonly ledger: ProcessLedger
}

export function assemble(options: AssembleOptions): Assembly {
  const magic = options.magic
  const loaded = options.config ?? loadConfig({ magic })
  const now = options.now ?? Date.now
  const startup = options.session
  const codingInjection = normalizeCodingInjection(options.coding)

  const savedMeta = (() => {
    if (startup === undefined) return { member: undefined, workspace: undefined as readonly string[] | undefined }
    const lookup = options.records ?? createRecordsStore({ dataDir: magic.base, workspace: [options.cwd], busyTimeoutMs: 5_000 })
    try {
      const member = lookup.collaboration.getMemberBySession(startup)
      if (member === undefined) return { member: undefined, workspace: undefined as readonly string[] | undefined }
      let persistedWorkspace: readonly string[] | undefined
      try {
        persistedWorkspace = lookup.readSessionSummary(startup)?.workspace
          ?? (member.collabId !== startup ? lookup.readSessionSummary(member.collabId)?.workspace : undefined)
      } catch {
        persistedWorkspace = undefined
      }
      return { member, workspace: persistedWorkspace }
    } finally {
      if (!options.records) lookup.close()
    }
  })()
  const savedAgent = savedMeta.member

  const workspace = savedMeta.workspace !== undefined && savedMeta.workspace.length > 0
    ? codingInjection.workspaceResolver?.create({ roots: savedMeta.workspace })
      ?? codingInjection.coding?.workspace.create({ roots: savedMeta.workspace })
      ?? workspaceOf({ ...loaded, config: { ...loaded.config, workspaceRoots: [...savedMeta.workspace] } }, options.cwd, undefined, codingInjection)
    : workspaceOf(loaded, options.cwd, options.explicitWorkspace, codingInjection)

  let chain: AgentSession | undefined
  let emitGitStateRef: ((force?: boolean) => void) | undefined
  const activeRoots = new Map<SessionId, string | null>()
  const currentActiveRoot = (sid: SessionId | undefined = chain?.session): string | undefined => {
    if (sid !== undefined) {
      const tracked = activeRoots.get(sid)
      if (tracked !== undefined) return tracked ?? undefined
    }
    const candidate = options.activeWorktreeRoot ?? (sid === undefined || sid === startup ? savedAgent?.worktreePath : undefined)
    return candidate !== undefined && existsSync(candidate) ? candidate : undefined
  }

  let lastGitKey: string | undefined
  let gitSensitiveTool: ((toolName: string) => boolean) | undefined
  let emitMcpCatalogRef: (() => void) | undefined
  let refreshMcpIfStaleRef: (() => void) | undefined
  const execCallIds = new Set<number>()
  const handleAfterEmit = (event: KernelEvent): void => {
    if (event.kind === 'tool.call' && gitSensitiveTool?.(event.data.name) === true) execCallIds.add(event.id)
    if (event.kind === 'turn.start') {
      refreshMcpIfStaleRef?.()
      emitGitStateRef?.(false)
      return
    }
    if (event.kind === 'turn.end') {
      emitGitStateRef?.(false)
      return
    }
    if (event.kind === 'tool.result' && (execCallIds.delete(event.data.call) || event.data.cwd !== undefined)) {
      emitGitStateRef?.(false)
    }
  }

  let handleHubError: ((error: unknown) => void) | undefined
  const resources = createSharedResources({
    options: {
      ledger: options.ledger,
      environment: options.environment,
      network: options.network,
      signal: options.signal,
      records: options.records,
      modelFetch: options.modelFetch,
      executionId: options.executionId,
      mcp: options.mcp,
      mcpTimeouts: options.mcpTimeouts,
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
    },
    coding: codingInjection,
    magic,
    loaded,
    workspace,
    getActiveRoot: currentActiveRoot,
    savedAgent,
    onHubError: (error) => {
      if (handleHubError === undefined) throw error
      handleHubError(error)
    },
    onAfterEmit: handleAfterEmit,
    onMcpChange: () => {
      emitMcpCatalogRef?.()
    },
  })
  const { coding, network, fetch, lifetime, ledger, mcp, ownsMcp, mcpTools, projectRules, rulesSources, rulesLinkSources, skills, syncSources, materials, recordsStore, hub, sink } = resources
  try {
  gitSensitiveTool = coding.mayAffectGitState

  const executionId = options.executionId ?? crypto.randomUUID()
  const baseIsolation: WorkspaceIsolation =
    codingInjection.workspaceIsolation ??
    codingInjection.createWorkspaceIsolation?.({
      magicBase: magic.base,
      store: recordsStore.worktrees,
      now,
    }) ??
    FALLBACK_WORKSPACE_ISOLATION

  const runWorktreeOp = async (session: SessionId, request: WorktreeOperation): Promise<WorktreeOperationReply> => {
    if (options.worktreeArbitrator !== undefined) return options.worktreeArbitrator(session, request)
    try {
      switch (request.action) {
        case 'list':
          return { ok: true, list: await baseIsolation.list(request) }
        case 'create':
          return baseIsolation.create
            ? { ok: true, mutation: await baseIsolation.create(request.input) }
            : { ok: false, reason: '当前运行环境不支持新建 worktree' }
        case 'switch':
          return baseIsolation.switchTo
            ? { ok: true, mutation: await baseIsolation.switchTo(request.input) }
            : { ok: false, reason: '当前运行环境不支持切换 worktree' }
        case 'leave':
          return baseIsolation.leave
            ? { ok: true, mutation: await baseIsolation.leave(request.input) }
            : { ok: false, reason: '当前运行环境不支持离开 worktree' }
        case 'remove':
          return baseIsolation.remove
            ? { ok: true, mutation: await baseIsolation.remove(request.input) }
            : { ok: false, reason: '当前运行环境不支持移除 worktree' }
        case 'reconcile':
          return { ok: true, reconcile: await baseIsolation.reconcileSession(request) }
      }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  const backgroundViews = new Map<SessionId, BackgroundView>()
  const bgRunningInside = (dir: string) => {
    const prefix = dir.endsWith(sep) ? dir : dir + sep
    return [...backgroundViews.values()].flatMap(view =>
      view.commands.filter(r => r.cwd !== undefined && (r.cwd === dir || r.cwd.startsWith(prefix))),
    )
  }

  const stampOrEphemeral = <K extends EventKind>(
    kind: K,
    data: EventDataOf[K],
  ): KernelEvent => chain !== undefined
    ? chain.stamper.stamp(kind, data)
    : ({ id: 0, session: '', turn: null, at: now(), kind, data } as KernelEvent)

  const readCurrentGitState = (): GitStateEventData => {
    const primaryRoot = workspace.defaultRoot()
    const activeRoot = currentActiveRoot() ?? primaryRoot
    const git = coding.git.readContext(activeRoot)
    const primaryIsGit = activeRoot === primaryRoot ? git !== null : coding.git.readContext(primaryRoot) !== null
    return { primaryRoot, activeRoot, git, primaryIsGit }
  }

  const emitGitState = (force = false): void => {
    if (chain === undefined) return
    const data = readCurrentGitState()
    const key = JSON.stringify(data)
    if (!force) {
      if (lastGitKey === undefined && data.git === null) {
        lastGitKey = key
        return
      }
      if (key === lastGitKey) return
    }
    lastGitKey = key
    sink.emit(chain.stamper.stamp('git.state', data))
  }
  emitGitStateRef = emitGitState

  const emitGitStateForConnection = (force = false): void => {
    if (chain === undefined) {
      const data = readCurrentGitState()
      const key = JSON.stringify(data)
      if (!force && key === lastGitKey) return
      lastGitKey = key
      sink.emit(stampOrEphemeral('git.state', data))
      return
    }
    emitGitState(force)
  }

  const forwardStamper: EngineEventStamper = {
    stamp: (kind, data) => requireActiveStamper().stamp(kind, data),
    beginTurn: (turn) => requireActiveStamper().beginTurn(turn),
    beginStep: (step) => requireActiveStamper().beginStep?.(step),
    setGeneration: (generation) => requireActiveStamper().setGeneration?.(generation),
  }

  const requireActiveStamper = (): EngineEventStamper => {
    if (chain === undefined) {
      throw new Error('信封铸造器还没就位——装配次序错了（会话链要先开一条）')
    }
    return chain.stamper
  }

  const chains = new Map<SessionId, AgentSession>()
  handleHubError = (error) => {
    if (chain === undefined) throw error
    sink.emit(chain.stamper.stamp('error', { message: `控制操作失败：${error instanceof Error ? error.message : String(error)}` }))
  }
  let pendingWake = false

  const modelDomain = createModelDomain({
    loaded,
    magic,
    environment: network.env,
    fetch,
    now,
    coding: codingInjection,
    sink,
    forwardStamper,
    chain: () => chain,
    recordsStore,
    collaborationChanged: options.collaborationChanged,
    ensureSession: () => ensureSession(),
    requireActiveStamper: () => requireActiveStamper(),
    modelGateway: options.modelGateway,
    startup,
    savedAgent,
    ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
  })
  const modelInfo = modelDomain.info

  const createSessionIsolation = (session: SessionId): WorkspaceIsolation => ({
    promptInfo: (info) => baseIsolation.promptInfo(info),
    async reconcileSession(req) {
      const reply = await runWorktreeOp(session, { action: 'reconcile', ...req })
      if (!reply.ok || reply.reconcile === undefined) {
        return { activeRoot: req.primaryRoot, worktreeId: null, git: null }
      }
      activeRoots.set(session, reply.reconcile.activeRoot === req.primaryRoot ? null : reply.reconcile.activeRoot)
      return reply.reconcile
    },
    async list(req) {
      const reply = await runWorktreeOp(session, { action: 'list', ...req })
      if (!reply.ok || reply.list === undefined) throw new Error(reply.ok ? 'worktree.list 应答缺数据' : reply.reason)
      return reply.list
    },
    async create(req) {
      const reply = await runWorktreeOp(session, { action: 'create', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? req.primaryRoot
        activeRoots.set(session, next === req.primaryRoot ? null : next)
        emitGitState(true)
      }
      return reply.mutation
    },
    async switchTo(req) {
      const prevRoot = currentActiveRoot() ?? req.primaryRoot
      const reply = await runWorktreeOp(session, { action: 'switch', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? req.primaryRoot
        activeRoots.set(session, next === req.primaryRoot ? null : next)
        emitGitState(true)
        if (prevRoot !== req.primaryRoot && next !== prevRoot && !reply.mutation.warning) {
          const bgs = bgRunningInside(prevRoot)
          if (bgs.length > 0) {
            return {
              ...reply.mutation,
              warning: `提醒：旧工作树 ${prevRoot} 尚有后台命令运行中（${bgs.map(b => b.id).join('、')}），未强行终止`,
            }
          }
        }
      }
      return reply.mutation
    },
    async leave(req) {
      const prevRoot = currentActiveRoot() ?? req.primaryRoot
      const reply = await runWorktreeOp(session, { action: 'leave', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        activeRoots.set(session, null)
        emitGitState(true)
        if (prevRoot !== req.primaryRoot && !reply.mutation.warning) {
          const bgs = bgRunningInside(prevRoot)
          if (bgs.length > 0) {
            return {
              ...reply.mutation,
              warning: `提醒：已退回主工作区，工作树 ${prevRoot} 尚有后台命令运行中（${bgs.map(b => b.id).join('、')}）`,
            }
          }
        }
      }
      return reply.mutation
    },
    async remove(req) {
      const primaryRoot = req.primaryRoot
      const activeRoot = currentActiveRoot() ?? primaryRoot
      const target = req.target ?? activeRoot
      const runningBackgrounds = [...backgroundViews.values()].flatMap(view =>
        view.commands
          .filter((r): r is typeof r & { readonly cwd: string } => r.cwd !== undefined)
          .map(r => ({ id: r.id, command: r.command, cwd: r.cwd })),
      )
      const reply = await runWorktreeOp(session, {
        action: 'remove',
        input: {
          ...req,
          target,
          ...(runningBackgrounds.length > 0 ? { runningBackgrounds } : {}),
        },
      })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? primaryRoot
        activeRoots.set(session, next === primaryRoot ? null : next)
        emitGitState(true)
      }
      return reply.mutation
    },
  })

  const open = (session: SessionId): SessionInstance => {
    const previous = chains.get(session)
    if (previous !== undefined) {
      chain = previous
      return previous
    }
    const initialActiveRoot = currentActiveRoot(session)
    const opened = createAgentSession({
      session,
      magic,
      coding,
      context: options.context,
      prompt: options.prompt,
      webSource: options.webSource,
      modelGateway: options.modelGateway,
      collaboration: options.collaboration,
      collaborationChanged: options.collaborationChanged,
      loaded,
      recordsStore,
      workspace,
      isolation: createSessionIsolation(session),
      ...(initialActiveRoot === undefined ? {} : { activeWorktreeRoot: initialActiveRoot }),
      sudoAuth: options.sudoAuth,
      scheduleMutate: options.scheduleMutate,
      sink,
      now,
      signal: resources.signal,
      network,
      projectRules,
      rulesSources,
      rulesLinkSources,
      skills,
      materials,
      mcpTools,
      goal: recordsStore.goal,
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
      onBackgroundChanged: (view) => {
        backgroundViews.set(session, view)
      },
      ...(options.onHookDiagnostic === undefined ? {} : { onHookDiagnostic: options.onHookDiagnostic }),
      ...(options.registerSessionHooks === undefined ? {} : { registerSessionHooks: options.registerSessionHooks }),
      setTitle: options.aiTitle === true
        ? (targetSession, title, at) => {
            recordsStore.setSessionTitle(targetSession, title, at)
            void conversation.announceTitleWritten()
          }
        : undefined,
      model: {
        create: (selection, stamper) => {
          const current = modelDomain.modelsOf()
          return current === undefined ? undefined : modelDomain.source.registry(selection ?? current.current(), stamper)
        },
        cantrip: modelDomain.source.cantrip,
        canDistill: () => { modelDomain.source.sync(); return modelDomain.source.configured?.cantrip !== undefined },
        connections: () => Object.keys(modelDomain.source.providers).length,
        webSource: modelDomain.source.webSource,
      },
    })
    chains.set(session, opened)
    chain = opened
    lastGitKey = undefined
    if (pendingWake) { pendingWake = false; opened.service.wake() }
    if (options.readonlyWake !== true) {
      sink.emit(opened.stamper.stamp('background.state', opened.backgroundView()))
    }
    return opened
  }

  const actionPorts = (): SessionPorts => {
    const current = active()
    return {
      session: current.session,
      records: current.records,
      tools: current.tools,
      stamper: current.stamper,
    }
  }

  const active = (): AgentSession => {
    if (chain === undefined) throw new Error('会话链还没开——装配次序错了')
    return chain
  }

  const conversation = createConversationService({
    session: startup,
    open,
    records: {
      listSessions: async query => {
        const hiddenScheduleSessions = query?.ids === undefined
          ? new Set(recordsStore.schedules.unpromotedScheduleSessionIds())
          : undefined
        return (await recordsStore.listSessions(query)).filter(row => {
          if (hiddenScheduleSessions?.has(row.id)) return false
          const member = recordsStore.collaboration.getMemberBySession(row.id)
          return member === undefined || member.name === 'coordinator'
        })
      },
      readEntries: recordsStore.readEntries,
      readEntriesBack: recordsStore.readEntriesBack,
      readEvents: session => recordsStore.serviceFor(session).readEvents(session),
      blobs: recordsStore.blobs,
    },
    readPlan: session => createPlanReader({ records: recordsStore.serviceFor(session), session }).readPlan(),
    setTitle: (session, title, at) => recordsStore.setSessionTitle(session, title, at),
    sink,
    now,
  })

  const actions = createActions({ conversation, sink, now, coding })

  const ensureSession = async (): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })
  }

  const stampTransient = <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
    ({
      id: 0,
      session: conversation.active() ?? chain?.session ?? '',
      turn: null,
      at: now(),
      kind,
      data,
    }) as KernelEvent

  const listSkills = async (): Promise<void> => {
    sink.emit(stampTransient('skills.catalog', await skillCatalogOf()))
  }

  const listPaths = async (query: string): Promise<void> => {
    sink.emit(stampTransient('paths.catalog', await pathsCatalog(materials, query)))
  }

  const identifyPath = async (path: string, external?: true): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })

    let image: EventDataOf['paths.identified']['image']
    try {
      const found = await materials.load([
        { kind: 'file', source: path, ...(external === true ? { external: true as const } : {}) },
      ])
      const material = found.ok ? found.materials[0] : undefined

      image =
        material === undefined || material.kind !== 'image'
          ? undefined
          : {
              mime: material.mime,
              name: material.name,
              bytes: material.bytes.length,
              blob: await recordsStore.blobs.put(material.bytes),
              label: material.label,
            }
    } catch {
      image = undefined
    }

    sink.emit(
      requireActiveStamper().stamp('paths.identified', {
        path,
        ...(image === undefined ? {} : { image }),
      }),
    )
  }

  const skillCatalogOf = async (): Promise<EventDataOf['skills.catalog']> => skillsCatalog(await skills.discover())

  const mcpServers = (): readonly McpServerView[] =>
    mcp.connections.map((connection) => ({
      server: connection.server,
      transport: connection.transport,
      state: connection.state,
      tools: connection.tools().map((tool) => tool.name),
      rejected: connection.rejected,
    }))

  let lastMcpSignature = JSON.stringify(mcpServers())
  let lastSkillsSourcesSignature = JSON.stringify(loaded.config.skills?.sources ?? [])

  const mcpCatalogOf = (note?: string): EventDataOf['mcp.catalog'] => {
    const servers = mcpServers()
    lastMcpSignature = JSON.stringify(servers)
    return mcpCatalog(servers, note)
  }

  const emitMcpCatalogIfChanged = (): void => {
    const servers = mcpServers()
    const nextSignature = JSON.stringify(servers)
    if (nextSignature === lastMcpSignature) return
    lastMcpSignature = nextSignature
    if (chain !== undefined) {
      sink.emit(stampTransient('mcp.catalog', mcpCatalog(servers)))
    }
  }
  emitMcpCatalogRef = emitMcpCatalogIfChanged
  refreshMcpIfStaleRef = () => mcp.refreshIfStale()

  const readLatestConfig = (): LoadedConfig => {
    const stamp = configStampOf(loaded.path)
    if (stamp === null && loaded.stamp === undefined) return loaded
    return loadConfig({ path: loaded.path, magic })
  }

  // 配置热加载串行合并：并发触发时先同步读盘校验，再交由 mcp.sync 增量合并建连/退连，避免旧配置反超覆盖。
  const refreshSettings = async (): Promise<void> => {
    await modelDomain.refreshSettings()
    const latest = readLatestConfig()
    const nextSkillsSourcesSignature = JSON.stringify(latest.config.skills?.sources ?? [])
    const skillsSourcesChanged = nextSkillsSourcesSignature !== lastSkillsSourcesSignature
    syncSources(latest)
    if (skillsSourcesChanged) {
      lastSkillsSourcesSignature = nextSkillsSourcesSignature
    }
    if (ownsMcp) {
      const nextMcp = savedAgent?.readonly === true ? {} : (latest.config.mcp?.servers ?? {})
      await mcp.sync(nextMcp)
      if (lifetime.signal.aborted) return
    }
    emitMcpCatalogIfChanged()
    if (skillsSourcesChanged && chain !== undefined) {
      const catalog = await skillCatalogOf()
      if (!lifetime.signal.aborted && chain !== undefined) {
        sink.emit(stampTransient('skills.catalog', catalog))
      }
    }
  }

  const listMcp = async (note?: string): Promise<void> => {
    mcp.refreshIfStale()
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })
    sink.emit(stampTransient('mcp.catalog', mcpCatalogOf(note)))
  }

  const readRules = async (targets: readonly string[] = []): Promise<RulesLoad> => (await (chain?.roleRules ?? projectRules).load(targets))
  const readSkills = async (): Promise<SkillCatalog> => (await skills.discover())

  hub.bind({
    onBackground: async command => {
      if (command.type === 'background.list') {
        if (chain) sink.emit(chain.stamper.stamp('background.state', chain.backgroundView()))
      } else {
        const outcome = command.target.execution !== executionId
          ? { ok: false as const, reason: '执行实例已重启或切换' }
          : await chains.get(command.target.session)?.stopBackground(command.target.id) ?? { ok: false as const, reason: '目标会话不存在' }
        if (chain) sink.emit(chain.stamper.stamp('background.state', { ...chain.backgroundView(), result: { target: command.target, outcome } }))
      }
    },
    onInputManage: (command) => {
      if (command.action === 'edit' && command.input.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
        return (async () => {
          const materialized = await materializeInputImages(command.input, recordsStore.blobs)
          if (!materialized.ok) {
            const activeSession = conversation.active()
            const inputs = activeSession === undefined ? [] : pendingViews(recordsStore.serviceFor(activeSession).inputs.list())
            sink.emit(stampOrEphemeral('input.pending', { inputs, note: `未修改输入：${materialized.reason}` }))
            return
          }
          conversation.manage({ ...command, input: materialized.input })
        })()
      }
      conversation.manage(command)
    },
    onInput: (input) => {
      modelDomain.source.sync()
      mcp.refreshIfStale()
      if (input.local !== true && input.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
        return (async () => {
          const materialized = await materializeInputImages(input, recordsStore.blobs)
          if (!materialized.ok) {
            const activeSession = conversation.active()
            sink.emit(
              activeSession !== undefined && chain !== undefined
                ? chain.stamper.stamp('input.settled', { ...(input.ref === undefined ? {} : { ref: input.ref }), ok: false, reason: materialized.reason })
                : { id: 0, session: activeSession ?? '', turn: null, at: now(), kind: 'input.settled', data: { ...(input.ref === undefined ? {} : { ref: input.ref }), ok: false, reason: materialized.reason } },
            )
            return
          }
          conversation.submit(materialized.input)
        })()
      }
      conversation.submit(input)
    },
    onInterrupt: () => conversation.interrupt(),
    onModelSwitch: (request) => modelDomain.switchModel(request),
    onSession: (command) => conversation.handle(command),
    onGoal: (command) => conversation.goal(command),
    onHistoryRead: (session) => conversation.readHistory(session),
    onPlanRead: (session, requestId) => conversation.readPlanSnapshot(session, requestId),
    onModelList: () => modelDomain.listModels(),
    onModelRefresh: (provider) => modelDomain.refreshModels(provider),
    onModelConfigure: (request) => modelDomain.saveModelSettings({ ...request, type: 'model.configure' }),
    onModelOverride: (request) => modelDomain.saveModelSettings(request),
    onWebList: () => modelDomain.listWeb(),
    onWebConfigure: (provider) => modelDomain.configureWebCommand(provider),
    onProviderList: () => modelDomain.listProviders(),
    onProviderSave: (request) => modelDomain.saveModelSettings({ ...request, type: 'provider.save' }),
    onProviderRemove: (provider) => modelDomain.removeProviderCommand(provider),
    onSkillList: () => listSkills(),
    onPathList: (query) => listPaths(query),
    onPathIdentify: (path, external) => identifyPath(path, external),
    onImageExport: (blob, name, mime, session) => conversation.exportImage(blob, name, mime, session),
    onMcpList: () => listMcp(),
    onGitRefresh: () => emitGitStateForConnection(true),
    onWorktreeList: async (requestId) => {
      const primaryRoot = workspace.defaultRoot()
      const activeRoot = currentActiveRoot() ?? primaryRoot
      const sid = chain?.session
      const reply = sid === undefined
        ? { ok: true as const, list: await baseIsolation.list({ session: '', primaryRoot, activeRoot }) }
        : await runWorktreeOp(sid, { action: 'list', session: sid, primaryRoot, activeRoot })
      if (!reply.ok || reply.list === undefined) {
        sink.emit(stampOrEphemeral('worktree.catalog', {
          ...(requestId === undefined ? {} : { requestId }),
          primaryRoot,
          activeRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          error: reply.ok ? '读取 worktree 清单失败' : reply.reason,
        }))
        return
      }
      sink.emit(stampOrEphemeral('worktree.catalog', {
        ...(requestId === undefined ? {} : { requestId }),
        primaryRoot: reply.list.primaryRoot,
        activeRoot: reply.list.activeRoot,
        projectName: basename(reply.list.primaryRoot) || reply.list.primaryRoot,
        multiRepo: reply.list.multiRepo,
        repos: reply.list.repos,
        worktrees: reply.list.worktrees,
      }))
    },
    onWorktreeLeave: async (targetSession) => {
      const primaryRoot = workspace.defaultRoot()
      const sid = targetSession ?? chain?.session ?? ''
      if (sid === '') {
        chain?.setActiveRoot(null)
        emitGitState(true)
        sink.emit(stampOrEphemeral('worktree.catalog', {
          primaryRoot,
          activeRoot: primaryRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          note: `当前未在会话中，活跃目录位于主工作区：${primaryRoot}`,
        }))
        return
      }
      const prevRoot = currentActiveRoot() ?? primaryRoot
      const reply = await runWorktreeOp(sid, {
        action: 'leave',
        input: { session: sid, primaryRoot, workRoot: sid },
      })
      if (!reply.ok || reply.mutation === undefined || !reply.mutation.ok) {
        const err = !reply.ok ? reply.reason : (reply.mutation?.error ?? '离开 worktree 失败')
        sink.emit(stampOrEphemeral('worktree.catalog', {
          primaryRoot,
          activeRoot: prevRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          error: err,
        }))
        return
      }
      activeRoots.set(sid, null)
      chains.get(sid)?.setActiveRoot(null)
      emitGitState(true)
      const bgs = prevRoot !== primaryRoot ? bgRunningInside(prevRoot) : []
      const note = bgs.length > 0
        ? `已退出 worktree 并回到主工作区：${primaryRoot}（提醒：旧树 ${prevRoot} 尚有后台命令 ${bgs.map(b => b.id).join('、')} 在运行）`
        : reply.mutation.warning
          ? `已退出 worktree 并回到主工作区：${primaryRoot}（${reply.mutation.warning}）`
          : `已退出 worktree，当前活跃目录已回到主工作区：${primaryRoot}`
      sink.emit(stampOrEphemeral('worktree.catalog', {
        primaryRoot,
        activeRoot: primaryRoot,
        projectName: basename(primaryRoot) || primaryRoot,
        multiRepo: false,
        repos: [],
        worktrees: [],
        note,
      }))
    },
  })

  const { kernel, shell } = createInProcessTransportPair()
  hub.attach(kernel)

  return {
    refreshSettings,
    compact: (session, request, signal, started) => {
      const target = chains.get(session)
      if (target === undefined) return Promise.resolve({ requestId: request.requestId, state: 'failed', reason: '目标会话未装配，未执行压缩' })
      return target.service.compact(request, signal, started)
    },
    tidyMemory: (session, request, signal) => {
      const target = chains.get(session)
      if (target === undefined) return Promise.resolve({ requestId: request.requestId, ...(request.focus === undefined ? {} : { focus: request.focus }), state: 'failed', reason: '目标会话未装配，未整理笔记' })
      return target.service.tidyMemory(request, signal)
    },
    setGoal: (session, request) => {
      const target = chains.get(session)
      if (target === undefined) return
      target.service.setGoal(request)
    },
    askBtw: (session, request) => {
      const target = chains.get(session)
      if (target === undefined) {
        request.onState({
          forkId: request.forkId,
          requestId: request.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '目标会话尚未在当前执行进程中装配',
        })
        return Promise.resolve()
      }
      return target.askBtw(request)
    },
    cancelBtw: (session, forkId, requestId) => {
      chains.get(session)?.cancelBtw(forkId, requestId)
    },
    closeBtw: (session, forkId) => {
      chains.get(session)?.closeBtw(forkId)
    },
    hasPendingInput: () => [...chains.values()].some(one => one.service.busy()),
    hasPendingLedgerInput: () => [...chains.values()].some(one => one.records.inputs.list().some(canAutoConsume)),
    wakeCollaboration: () => { if (chain === undefined) { pendingWake = true; return } chain.service.wake() },
    consumeLedgerInputs: async () => {
      const activeChain = chain
      if (activeChain === undefined) { pendingWake = true; return }
      const pending = activeChain.records.inputs.list().filter(canAutoConsume)
      if (pending.length === 0) { activeChain.service.wake(); return }
      for (const row of pending) {
        conversation.submit(row.input)
      }
      activeChain.service.wake()
    },
    supplementCollaboration: async (input) => {
      if (chain === undefined) return
      await chain.service.supplement(input, false)
    },
    shell,
    get session(): SessionId | undefined {
      return conversation.active()
    },
    config: loaded,
    magic,
    get models() { return modelDomain.modelsOf() },
    modelInfo,
    switchModel: modelDomain.switchModel,
    applyModel: modelDomain.applyModel,
    records: recordsStore,
    paths: recordsStore.paths,
    readRules,
    readSkills,
    async notices(): Promise<readonly string[]> {
      return noticesOf(
        (await readRules()).problems,
        mcp.connections,
      )
    },
    mcpServers,
    emitMcpCatalogIfChanged,
    ready: async () => {
      await modelInfo.warmup()
      const models = modelDomain.modelsOf()
      const selection = models?.current()
      if (models !== undefined && selection !== undefined) {
        const checked = selectModel({ providers: modelDomain.source.providers, modelInfoOf: modelDomain.source.knownModel }, selection)
        if (!checked.ok) throw new Error(`成员模型配置不可用：${checked.reason}`)
      }
      await mcp.ready()
      lastMcpSignature = JSON.stringify(mcpServers())
    },
    shutdown: async () => {
      const startsClosed = ledger.close?.()
      lifetime.abort()
      const reap = async () => {
        const reclaim = async () => {
          const results = await Promise.all(ledger.list().map(owned => reapOwned(owned)))
          for (const result of results) if (result.kind !== 'gone' && result.kind !== 'reaped' && result.kind !== 'stranger') throw new Error(result.note)
        }
        await reclaim()
        await startsClosed
        await reclaim()
      }
      const results = await Promise.allSettled([
        reap(),
        hub.shutdown(),
        ...Array.from(chains.values(), value => value.service.shutdown().finally(() => value.close())),
        ...(ownsMcp ? [mcp.shutdown()] : []),
      ])
      if (options.network === undefined) await network.close()
      const failures = results.filter((one): one is PromiseRejectedResult => one.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(one => one.reason), '执行实例未完成收尾')
    },
    ledger,
    get contextWindow(): number | null {
      return modelDomain.contextWindowOf(modelDomain.modelsOf())
    },
    workspaceRoots: workspace.roots(),
    boot: async () => {
      if (options.readonlyWake === true) return
      let fallbackNotice: string | undefined
      if (startup !== undefined && options.activeWorktreeRoot === undefined) {
        const primaryRoot = workspace.defaultRoot()
        const rec = await runWorktreeOp(startup, { action: 'reconcile', session: startup, primaryRoot })
        if (rec.ok && rec.reconcile !== undefined) {
          const next = rec.reconcile.activeRoot
          if (next !== primaryRoot) {
            activeRoots.set(startup, next)
            const target = chains.get(startup)
            if (target !== undefined) {
              try {
                target.setActiveRoot(next)
              } catch {
                target.setActiveRoot(null)
                activeRoots.set(startup, null)
              }
            }
          }
          fallbackNotice = rec.reconcile.fallbackReason
        }
      }
      if (startup !== undefined) await actions.recover(actionPorts())
      emitGitState(fallbackNotice !== undefined)
      if (fallbackNotice !== undefined && chain !== undefined) {
        sink.emit(chain.stamper.stamp('worktree.catalog', {
          primaryRoot: workspace.defaultRoot(),
          activeRoot: currentActiveRoot() ?? workspace.defaultRoot(),
          projectName: basename(workspace.defaultRoot()) || workspace.defaultRoot(),
          multiRepo: false,
          repos: [],
          worktrees: [],
          note: fallbackNotice,
        }))
      }
    },
    close: () => {
      modelDomain.suspend()
      chain = undefined
      recordsStore.close()
    },
  }
  } catch (error) {
    lifetime.abort()
    void mcp.shutdown().catch(() => {})
    if (options.records === undefined) {
      try { recordsStore.close() } catch { /* ignore cleanup failure */ }
    }
    if (options.network === undefined) {
      try { void network.close().catch(() => {}) } catch { /* ignore cleanup failure */ }
    }
    throw error
  }
}
