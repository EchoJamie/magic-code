import {
  parseMcpToolName,
  type AgentModelConfig,
  type AgentRoleConfig,
  type BackgroundChange,
  type BackgroundStop,
  type BackgroundView,
  type CollaborationReply,
  type CollaborationRequest,
  type MagicHome,
  type ProjectRule,
  type ScheduleExecutorReply,
  type ScheduleExecutorRequest,
  type SessionId,
  type Timestamp,
  type ToolCall,
  type TurnOrigin,
} from '@magic/protocol'
import {
  AGENT_TOOL_NAMES,
  BUSINESS_ALLOWED_HOOK_ORDER,
  COORDINATION_TOOL_HOOK_ORDER,
  DEFAULT_YIELD_GRACE_MS,
  MECHANISM_WAIT_HOOK_ORDER,
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  createAgentHooks,
  createConversationSession,
  createPageDistiller,
  createPlanReader,
  createToolRuntime,
  createWorkingNotes,
  defineAgentTools,
  definePlanTools,
  defineScheduleTool,
  defineSkillTool,
  defineWebFetchTool,
  defineWebSearchTool,
  type AgentHookRegistry,
  type BtwAskRequest,
  type ContextPolicy,
  type ConversationSession,
  type EngineCodingExtension,
  type EventSink,
  type EventStamper,
  type GoalStore,
  type HookDiagnostic,
  type Materials,
  type ModelGateway,
  type ModelRegistry,
  type PermissionGate,
  type ProjectRules,
  type PromptVars,
  type ScheduleToolHost,
  type Skills,
  type SudoValidator,
  type ToolDefinition,
  type ToolRuntime,
  type WaitYieldTrigger,
  type WebServiceRef,
  type WebSource,
  type WorkspaceIsolation,
  type WorkspaceResolver,
} from '@magic/agent-core'
import { join } from 'node:path'
import { createRulesWithOptionalLinks } from '../../coding-defaults.ts'
import type { RecordsStore } from '../../data/index.ts'
import type { LoadedConfig } from '../../state/index.ts'
import { bindModelChoice } from '../../state/agent-models.ts'
import { noModelRefusal } from '../../state/observation.ts'
import type { WorkEnvironment } from '../../state/work-environment.ts'
import { createCollaborationBoundary } from '../work-coordination-boundary.ts'
import { backgroundNoticeText, createStamper, type EngineEventStamper } from './events.ts'
import { resolveAgentProfile } from './factory.ts'

export type EnvironmentVars = {
  readonly platform?: string
  readonly date?: string
  readonly shell?: string
}

export type AgentSession = {
  models: ModelRegistry | undefined
  readonly session: SessionId
  readonly records: RecordsStore['serviceFor'] extends (s: SessionId) => infer R ? R : never
  readonly gate: PermissionGate
  readonly tools: ToolRuntime
  readonly service: ConversationSession
  readonly setGoal: ConversationSession['setGoal']
  readonly roleRules: ProjectRules
  readonly stamper: EngineEventStamper
  readonly backgroundView: () => BackgroundView
  readonly stopBackground: (id: string) => Promise<BackgroundStop>
  readonly setActiveRoot: (root: string | null) => void
  readonly askBtw: (request: BtwAskRequest) => Promise<void>
  readonly cancelBtw: ConversationSession['cancelBtw']
  readonly closeBtw: ConversationSession['closeBtw']
  readonly close: () => Promise<void> | void
}

export function createAgentSession(input: {
  readonly session: SessionId
  readonly magic: MagicHome
  readonly coding: EngineCodingExtension
  readonly context: Partial<ContextPolicy> | undefined
  readonly prompt: EnvironmentVars | undefined
  readonly webSource: WebSource | undefined
  readonly modelGateway: ((stamper: EventStamper) => ModelGateway) | undefined
  readonly collaboration: ((session: SessionId, request: CollaborationRequest) => Promise<CollaborationReply>) | undefined
  readonly collaborationChanged: (() => void) | undefined
  readonly loaded: LoadedConfig
  readonly recordsStore: RecordsStore
  readonly workspace: WorkspaceResolver
  readonly isolation: WorkspaceIsolation | undefined
  readonly activeWorktreeRoot?: string | undefined
  readonly sudoAuth: SudoValidator | undefined
  readonly scheduleMutate?: ((request: ScheduleExecutorRequest) => Promise<ScheduleExecutorReply>) | undefined
  readonly sink: EventSink
  readonly now: () => Timestamp
  readonly signal: AbortSignal
  readonly network: WorkEnvironment
  readonly projectRules: ProjectRules
  readonly rulesSources?: (() => readonly string[]) | undefined
  readonly rulesLinkSources?: (() => readonly string[]) | undefined
  readonly skills: Skills
  readonly materials: Materials
  readonly mcpTools: () => readonly ToolDefinition[]
  readonly setTitle: ((session: SessionId, title: string, at: Timestamp) => void) | undefined
  readonly goal: GoalStore | undefined
  readonly readonlyWake?: true | undefined
  readonly onBackgroundChanged?: ((view: BackgroundView) => void) | undefined
  readonly onHookDiagnostic?: ((diagnostic: HookDiagnostic) => void) | undefined
  readonly registerSessionHooks?:
    | ((hooks: AgentHookRegistry, context: { readonly session: SessionId }) => void)
    | undefined
  readonly model: {
    readonly create: (selection: AgentModelConfig | undefined, stamper: EventStamper) => ModelRegistry | undefined
    readonly cantrip: (stamper: EventStamper) => ReturnType<typeof bindModelChoice>
    readonly canDistill: () => boolean
    readonly connections: () => number
    readonly webSource: () => WebServiceRef
  }
}): AgentSession {
  const {
    session,
    coding,
    context,
    prompt,
    webSource,
    modelGateway,
    collaboration,
    collaborationChanged,
    loaded,
    recordsStore,
    workspace,
    isolation,
    sudoAuth,
    sink,
    now,
    signal,
    network,
    projectRules,
    rulesSources,
    rulesLinkSources,
    skills,
    materials,
    mcpTools,
    model,
    goal,
  } = input

  const identity = recordsStore.collaboration.getMemberBySession(session)
  const isWorker = identity !== undefined && identity.name !== 'coordinator'
  const isReadonlyWorker = isWorker && identity.readonly
  const records = recordsStore.serviceFor(session)
  const notes = createWorkingNotes(input.magic.base, session)
  const stamper = createStamper({
    records: input.readonlyWake === true ? { nextId: () => 0 } : records,
    session,
    now,
  })
  const sessionModels = model.create(identity?.model, stamper)

  const currentAcceptsImages = (): boolean | undefined => {
    const registry = opened.models
    const selected = registry?.current()
    return selected === undefined ? undefined : registry?.capabilityOf(selected.provider, selected.model)?.image
  }

  const webService = (): WebServiceRef => webSource === undefined
    ? model.webSource()
    : { ok: true, web: webSource, provider: 'injected', scope: 'injected' }

  let cantripLocalId = 0
  const cantripStamper: EventStamper = {
    stamp: (kind, data) =>
      ({
        id: (cantripLocalId += 1),
        session,
        turn: null,
        step: null,
        at: now(),
        kind,
        data,
      }) as ReturnType<EventStamper['stamp']>,
    beginTurn: () => undefined,
  }

  const webFetchTool = defineWebFetchTool({
    web: webService,
    distiller: () => {
      if (!model.canDistill()) return undefined
      try {
        const selected = model.cantrip(cantripStamper)
        if ('failure' in selected) throw new Error(selected.failure)
        return createPageDistiller(selected)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { distill: async () => ({ ok: false as const, kind: 'failed' as const, reason }) }
      }
    },
  })
  const webSearchTool = defineWebSearchTool({ web: webService })

  const planReader = createPlanReader({ records, session })
  const planTools = definePlanTools(planReader, { writable: !isReadonlyWorker })

  const currentRole = (): AgentRoleConfig | undefined => {
    const actor = recordsStore.collaboration.getMemberBySession(session)
    if (!actor?.role) return undefined
    const role = Object.hasOwn(loaded.config.agentRoles ?? {}, actor.role) ? loaded.config.agentRoles?.[actor.role] : undefined
    if (role === undefined) throw new Error(`未知角色「${actor.role}」`)
    return role
  }

  const closeState: { dispatched: boolean; flight: Promise<void> | undefined } = {
    dispatched: false,
    flight: undefined,
  }
  let sessionClosed = false

  let latestBackgroundView: BackgroundView = { commands: [], waiting: [] }
  let attachedService: ConversationSession | undefined
  let coordination: ReturnType<typeof createCollaborationBoundary> | undefined

  const earlyInsertListeners = new Set<() => void>()
  const earlyUnsubByListener = new Map<() => void, () => void>()
  let liveInsertWake: WaitYieldTrigger | undefined
  const bindInsertWake = (target: WaitYieldTrigger): void => {
    liveInsertWake = target
    for (const listener of earlyInsertListeners) {
      earlyUnsubByListener.set(listener, target.subscribe(listener))
    }
    earlyInsertListeners.clear()
  }
  const insertWakeProxy: WaitYieldTrigger = {
    pending: () => liveInsertWake?.pending() ?? false,
    subscribe(listener) {
      if (liveInsertWake !== undefined) return liveInsertWake.subscribe(listener)
      earlyInsertListeners.add(listener)
      return () => {
        earlyInsertListeners.delete(listener)
        const unsub = earlyUnsubByListener.get(listener)
        if (unsub !== undefined) {
          earlyUnsubByListener.delete(listener)
          unsub()
        }
      }
    },
    graceMs: () => liveInsertWake?.graceMs?.() ?? DEFAULT_YIELD_GRACE_MS,
    notifyYielded: () => liveInsertWake?.notifyYielded?.(),
  }

  const deliverBackground = (finish: BackgroundChange, ref: string): boolean => {
    // ToolRun 由 onSessionClose 有界收尾；CommandRun 由并行的 ProcessLedger/reap() 在 recordsStore.close() 前落账，
    // 仅拦截关后迟到的 ToolRun，CommandRun 仍走 closeState.dispatched 分支落盘并在外层 try/catch 兜底关库竞态。
    if (sessionClosed && finish.kind === 'tool') return false
    try {
      const item = { ref, text: backgroundNoticeText(finish), notice: true as const, background: finish, origin: 'background' as const }
      if (signal.aborted || closeState.dispatched || coordination?.boundary.admit() !== undefined || attachedService === undefined) {
        records.inputs.accept(item, now())
        records.inputs.hold(ref, '执行范围已停止；后台终态仅记录')
      } else {
        attachedService.submit(item)
      }
      const accepted = records.inputs.get(ref) !== undefined
      if (accepted && !('state' in finish)) sink.emit(stamper.stamp('exec.background.done', finish))
      return accepted
    } catch {
      return false
    }
  }

  const initialProfile = resolveAgentProfile({ member: identity })

  const isUnpromotedScheduleSession = (): boolean => {
    const run = recordsStore.schedules.getRunBySession(session)
    return run !== undefined && run.inboxStatus !== 'promoted'
  }
  let activeTurnOrigin: TurnOrigin | undefined = isUnpromotedScheduleSession() ? 'schedule' : undefined
  // 只要会话仍未晋升（即便收到 background 等非 user 唤醒），或当前轮本身来自 schedule，一律保持无人值守护栏。
  const isUnattendedContext = (): boolean => isUnpromotedScheduleSession() || activeTurnOrigin === 'schedule'

  const guardedSudoAuth: SudoValidator | undefined = sudoAuth === undefined
    ? undefined
    : {
        authenticate: (request) => {
          if (isUnattendedContext()) {
            return Promise.resolve({
              ok: false as const,
              reason: 'failed' as const,
              detail: '无人值守定时任务不支持等待交互式 sudo 认证；请在最终报告中说明阻塞原因或改用免密权限。',
            })
          }
          return sudoAuth.authenticate(request)
        },
      }

  const codingPlugin = coding.createSession({
    session,
    workspace,
    notes,
    sink,
    stamper,
    env: network.env,
    readonlyWorker: isReadonlyWorker,
    worktreeReadOnly: isWorker,
    ...(input.activeWorktreeRoot === undefined ? {} : { activeWorktreeRoot: input.activeWorktreeRoot }),
    enableBackground: initialProfile.enableBackground,
    ...(guardedSudoAuth === undefined ? {} : { sudo: guardedSudoAuth }),
    ...(isolation === undefined ? {} : { isolation }),
    backgroundStateChanged: (view) => {
      if (sessionClosed) return
      try {
        latestBackgroundView = view
        input.onBackgroundChanged?.(view)
        sink.emit(stamper.stamp('background.state', view))
      } catch {
        // 关库后的迟到状态快照不向外抛异常。
      }
    },
    deliverBackground,
    insertWake: insertWakeProxy,
    now,
  })

  const agentTools = collaboration === undefined
    ? []
    : defineAgentTools(
        { request: request => collaboration(session, request) },
        { isCoordinator: !isWorker },
      )
  const scheduleHost: ScheduleToolHost = {
    list: (query) => recordsStore.schedules.list(query),
    inspect: (id) => {
      const schedule = recordsStore.schedules.get(id)
      if (schedule === undefined) return undefined
      return {
        schedule,
        runs: recordsStore.schedules.listRuns({ scheduleId: id, limit: 20 }),
      }
    },
    mutate: async (request) => {
      if (isUnattendedContext()) {
        return {
          ok: false,
          reason: '定时任务无人值守执行中禁止创建、修改、暂停、恢复或删除定时任务（防止递归自调度），仅允许 list / inspect。',
        }
      }
      if (input.scheduleMutate === undefined) {
        return { ok: false, reason: '当前运行环境未接入定时任务确认通道，无法执行变更。' }
      }
      return input.scheduleMutate(request)
    },
  }
  const scheduleTool = isWorker
    ? undefined
    : defineScheduleTool(scheduleHost, {
        // 统一暴露可写 schema，由 isUnattendedContext() 在 mutate 与 beforeToolCall 动态硬拦，
        // 避免活执行者内首条用户回复晋升后工具永久锁死在只读模式。
        writable: true,
        defaultWorkspace: workspace.defaultRoot(),
      })
  const skillTool = defineSkillTool(skills)

  const allToolDefs = (): readonly ToolDefinition[] => [
    ...codingPlugin.tools,
    skillTool,
    ...planTools,
    webFetchTool,
    webSearchTool,
    ...(scheduleTool === undefined ? [] : [scheduleTool]),
    ...(isReadonlyWorker ? [] : mcpTools()),
    ...agentTools,
  ]

  const profileOf = () => {
    const member = recordsStore.collaboration.getMemberBySession(session)
    const role = member?.role && Object.hasOwn(loaded.config.agentRoles ?? {}, member.role)
      ? loaded.config.agentRoles?.[member.role]
      : undefined
    return resolveAgentProfile({ member, roleTools: role?.tools, tools: allToolDefs })
  }

  coordination = collaboration === undefined ? undefined : createCollaborationBoundary({
    records: recordsStore.collaboration,
    session,
    tools: allToolDefs,
    ownNoteCall: codingPlugin.ownNoteCall,
    model: () => opened.models?.current() as AgentModelConfig | undefined,
    now,
    changed: () => collaborationChanged?.(),
  })

  const isAgentTool = (name: string) =>
    (AGENT_TOOL_NAMES as readonly string[]).includes(name) &&
    agentTools.some(tool => tool.spec.name === name)

  const businessToolVisible = (name: string, def?: ToolDefinition): boolean =>
    profileOf().toolVisible(name, {
      isAgentTool: isAgentTool(name),
      isNoteTool: false,
      ...(def === undefined ? {} : { access: def.access, external: def.external !== undefined }),
    })

  const businessAllowed = (call: ToolCall): boolean => {
    if (codingPlugin.ownNoteCall(call)) return true
    const def = allToolDefs().find(d => d.spec.name === call.name)
    return businessToolVisible(call.name, def)
  }

  const hooks = createAgentHooks({
    onDiagnostic(diagnostic) {
      input.onHookDiagnostic?.(diagnostic)
      if (diagnostic.level !== 'error') return
      const target = `${diagnostic.point}:${diagnostic.hookId}`.replace(/[^a-zA-Z0-9:._-]/g, '_').slice(0, 64)
      sink.emit(stamper.stamp('error', {
        message: `钩子异常 [${diagnostic.code}] ${target} (${diagnostic.tier})`,
      }))
    },
  })

  if (codingPlugin.registerHooks !== undefined) {
    codingPlugin.registerHooks(hooks)
  } else {
    // 兼容未实现 registerHooks 的自定义 CodingSessionPlugin 测试桩，保持权限、尾块、后台等待与收尾语义。
    hooks.register('beforeToolCall', {
      id: 'coding.permission-gate',
      tier: 'builtin',
      order: PERMISSION_GATE_HOOK_ORDER,
      async run(ctx) {
        const combined = combineSignals(signal, ctx.signal)
        const isAborted = (): boolean => combined?.aborted === true
        if (isAborted()) {
          return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
        }
        const decision = await raceAbort(
          codingPlugin.gate.decide(ctx.input.call, ctx.input.permissionContext, ctx.input.callRef, combined),
          combined,
        )
        if (decision === ABORTED || isAborted()) {
          return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
        }
        if (decision === 'reject') {
          return {
            action: 'stop',
            status: 'rejected',
            reason: codingPlugin.toolExtension.formatRefusal?.(ctx.input.call, ctx.input.permissionContext) ?? OUTPUT_REJECTED,
          }
        }
        return { action: 'continue' }
      },
    })
    if (codingPlugin.tailBlocks.length > 0) {
      hooks.register('beforeModelCall', {
        id: 'coding.tail-blocks',
        tier: 'builtin',
        order: -100,
        run(ctx) {
          const extra: string[] = []
          for (const render of codingPlugin.tailBlocks) {
            const block = render()
            if (block !== undefined && block !== '') extra.push(block)
          }
          if (extra.length === 0) return { action: 'continue' }
          return { action: 'continue', result: [...ctx.result, ...extra] }
        },
      })
    }
    if (codingPlugin.hasBackgroundWait !== undefined) {
      const hasBackgroundWait = codingPlugin.hasBackgroundWait
      hooks.register('beforeIdle', {
        id: 'coding.background-wait',
        tier: 'builtin',
        order: MECHANISM_WAIT_HOOK_ORDER,
        run() {
          return hasBackgroundWait()
            ? { action: 'stop', status: 'rejected', reason: 'background-wait' }
            : { action: 'continue' }
        },
      })
    }
    if (codingPlugin.close !== undefined) {
      const closePlugin = codingPlugin.close
      hooks.register('onSessionClose', {
        id: 'coding.session-close',
        tier: 'builtin',
        once: true,
        run() {
          const res = closePlugin()
          if (res !== undefined) return res.then(() => undefined)
        },
      })
    }
  }

  hooks.register('onSessionClose', {
    id: 'session.mark-closed',
    tier: 'builtin',
    order: -1000,
    run(ctx) {
      ctx.onFinally(() => {
        sessionClosed = true
      })
    },
  })

  hooks.register('beforeInput', {
    id: 'session.no-model-refusal',
    tier: 'builtin',
    order: -500,
    run() {
      const reason = noModelRefusal({
        connections: model.connections(),
        hasModel: opened.models === undefined || opened.models.current() !== undefined,
      })
      return reason === undefined
        ? { action: 'continue' }
        : { action: 'stop', status: 'rejected', reason, meta: { keepDraft: false } }
    },
  })

  hooks.register('afterUserEntry', {
    id: 'session.track-entry-origin',
    tier: 'builtin',
    order: -200,
    run(ctx) {
      if (ctx.origin !== undefined) activeTurnOrigin = ctx.origin
    },
  })

  hooks.register('afterUserEntry', {
    id: 'session.clear-background-wait',
    tier: 'builtin',
    order: -100,
    run() {
      codingPlugin.cancelBackgroundWait?.()
      if (latestBackgroundView.waiting.length > 0) {
        latestBackgroundView = { ...latestBackgroundView, waiting: [] }
        sink.emit(stamper.stamp('background.state', latestBackgroundView))
      }
    },
  })

  hooks.register('beforeToolCall', {
    id: 'session.schedule-origin-guard',
    tier: 'builtin',
    order: -1000,
    run(ctx) {
      if (ctx.origin !== undefined) activeTurnOrigin = ctx.origin
      if (isUnattendedContext() && ctx.input.call.name === 'schedule') {
        const action = (ctx.input.call.args as { action?: unknown } | undefined)?.action
        if (typeof action === 'string' && ['create', 'update', 'pause', 'resume', 'delete'].includes(action)) {
          return {
            action: 'stop',
            status: 'rejected',
            reason: '定时任务无人值守执行中禁止创建、修改、暂停、恢复或删除定时任务（防止递归自调度），仅允许 list / inspect。',
          }
        }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('beforeToolCall', {
    id: 'session.business-allowed',
    tier: 'builtin',
    order: BUSINESS_ALLOWED_HOOK_ORDER,
    run(ctx) {
      if (signal.aborted || ctx.signal?.aborted === true) {
        return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
      }
      const allowed =
        (ctx.input.ownNote || businessAllowed(ctx.input.call)) &&
        (initialProfile.canInvokeExternal || ctx.input.call.external === undefined)
      if (!allowed) {
        return { action: 'stop', status: 'rejected', reason: `当前执行者没有开放工具 ${ctx.input.call.name}` }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('beforeToolCall', {
    id: 'session.coordination-begin',
    tier: 'builtin',
    order: COORDINATION_TOOL_HOOK_ORDER,
    run(ctx) {
      if (signal.aborted || ctx.signal?.aborted === true) {
        return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
      }
      let finish: (() => void) | undefined
      try {
        finish = coordination?.begin(ctx.input.call)
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)) || OUTPUT_REJECTED
        return { action: 'stop', status: 'rejected', reason }
      }
      if (finish !== undefined) {
        ctx.onFinally(() => finish?.())
      }
      return { action: 'continue' }
    },
  })

  const rawTools = createToolRuntime({
    hooks,
    sink,
    stamper,
    blobs: records.blobs,
    tools: allToolDefs,
    extension: codingPlugin.toolExtension,
    insertWake: insertWakeProxy,
    ...(codingPlugin.asyncToolBackground === undefined ? {} : { asyncToolBackground: codingPlugin.asyncToolBackground }),
    now,
  })

  const validateRoleTools = (): void => {
    const known = new Set(rawTools.definitions().map(tool => tool.name))
    for (const builtin of [
      'agent',
      'board',
      'plan',
      'history_read',
      'skill',
      'web_fetch',
      'web_search',
    ]) {
      known.add(builtin)
    }
    for (const name of coding.knownToolNames ?? []) {
      known.add(name)
    }
    for (const tool of codingPlugin.tools) {
      known.add(tool.spec.name)
    }
    for (const name of currentRole()?.tools ?? []) {
      // 外部 MCP 工具随 config.json 热加载或重连可能暂不可用或被移除，不能让运行中的 Worker 崩溃；
      // 名称合法的 mcp__* 条目在此放行，实际可见性仍由当前已发现的 tools.definitions() 与白名单交集决定。
      if (parseMcpToolName(name) !== undefined) continue
      if (!known.has(name)) throw new Error(`角色引用未知或不可用工具「${name}」`)
    }
  }

  const tools: ToolRuntime = {
    ...rawTools,
    definitions: () => {
      validateRoleTools()
      const defs = allToolDefs()
      return rawTools.definitions().filter((spec) => {
        const def = defs.find(d => d.spec.name === spec.name)
        return (!isReadonlyWorker && (codingPlugin.isNoteTool?.(spec.name) ?? false)) ||
          businessToolVisible(spec.name, def)
      })
    },
  }

  const roleRules: ProjectRules = {
    async load(targets, operationSignal) {
      validateRoleTools()
      const role = currentRole()
      const actor = recordsStore.collaboration.getMemberBySession(session)
      const base = role?.guidanceFiles === undefined
        ? (await projectRules.load(targets, operationSignal))
        : (await createRulesWithOptionalLinks(coding.rules, {
            workspace,
            sources: [...(rulesSources?.() ?? loaded.config.rules?.sources ?? []), ...role.guidanceFiles],
            linkSources: rulesLinkSources?.() ?? loaded.config.rules?.linkSources ?? [],
            ...(operationSignal === undefined ? {} : { signal: operationSignal }),
          }).load(targets, operationSignal))
      if (role?.guidanceFiles?.length && (base.truncated || base.problems.some(problem => problem.kind === 'error'))) {
        throw new Error(`角色指导文件未完整加载：${base.problems.map(problem => `${problem.path}：${problem.message}`).join('；')}`)
      }
      const documents: ProjectRule[] = []
      const add = (path: string, name: string, text: string) => documents.push({
        kind: 'source', path, name, text, root: null, scope: null, paths: [],
      })
      if (role !== undefined && actor?.role) {
        add(`${loaded.path}#agentRoles.${actor.role}`, `角色：${role.name}`, role.instructions)
      }
      const catalog = role?.skills?.length ? (await skills.discover(operationSignal)).skills : []
      for (const reference of role?.skills ?? []) {
        const matches = catalog.filter(skill => skill.path === reference || skill.name === reference)
        if (matches.length !== 1) {
          throw new Error(`角色技能「${reference}」${matches.length === 0 ? '未知或不可达' : '有多个来源，请使用明确路径'}`)
        }
        const skill = matches[0]!
        const read = await skills.readMain(skill.name, skill.path, operationSignal)
        if (!read.ok) throw new Error(`角色技能「${reference}」不可读：${read.reason}`)
        add(join(skill.path, 'SKILL.md'), `角色技能：${skill.name}（${skill.label}）`, read.material.text)
      }
      return { ...base, documents: [...base.documents, ...documents] }
    },
  }

  const fixed = sessionModels ?? modelGateway?.(stamper) ?? missingGateway()
  const gateway: ModelGateway = {
    stream: (request, streamOptions) => {
      if (
        currentAcceptsImages() === false &&
        request.messages.some(message =>
          message.role === 'user' &&
          typeof message.content !== 'string' &&
          message.content.some(part => part.type === 'image'),
        )
      ) {
        throw new Error('当前成员模型明确不支持图片；请切换支持图片的模型或移除图片')
      }
      const finish = coordination?.begin()
      const actor = recordsStore.collaboration.getMemberBySession(session)
      try {
        const stream = (opened.models ?? fixed).stream(request, streamOptions)
        const events = (async function* () {
          for await (const event of stream.events) {
            yield event.kind === 'model.usage' && actor !== undefined
              ? {
                  ...event,
                  data: {
                    ...event.data,
                    member: actor.name,
                    ...(actor.taskId === undefined ? {} : { taskId: actor.taskId }),
                  },
                }
              : event
          }
        })()
        const result = stream.result.finally(() => finish?.())
        return { ...stream, events, result }
      } catch (error) {
        finish?.()
        throw error
      }
    },
  }

  const sections = codingPlugin.promptSections()
  const service = createConversationSession({
    hooks,
    closeState,
    collaboration: coordination?.boundary,
    session,
    notes,
    continuationGateway: { stream: (request, opts) => (opened.models ?? fixed).stream(request, opts) },
    stepIdentity: () => {
      const selected = opened.models?.current()
      return selected === undefined ? undefined : { provider: selected.provider, model: selected.model }
    },
    capacity: () => {
      const selected = opened.models?.current()
      return selected === undefined ? {} : { ...opened.models?.capacityOf(selected.provider, selected.model), identity: JSON.stringify(selected) }
    },
    prompt: promptVarsOf(workspace, prompt, now),
    ...(sections.length === 0 ? {} : { promptSections: codingPlugin.promptSections }),
    formatRules: codingPlugin.formatRules,
    gateway,
    tools,
    records,
    sink,
    stamper,
    now,
    rules: roleRules,
    skills,
    materials,
    context,
    acceptsImages: currentAcceptsImages,
    ...(input.setTitle === undefined ? {} : { setTitle: input.setTitle }),
    ...(initialProfile.enableGoal && goal !== undefined ? { goal } : {}),
  })
  attachedService = service
  bindInsertWake(service.insertWake)
  // 在全部 coding.* / session.* / agent.* 内置钩子注册完毕后再开放外部会话钩子挂载。
  input.registerSessionHooks?.(hooks, { session })

  const stopBackground = async (id: string): Promise<BackgroundStop> => {
    if (codingPlugin.stopBackground === undefined) {
      return { ok: false, reason: '当前运行环境未启用后台命令控制' }
    }
    return codingPlugin.stopBackground(id)
  }

  const runSessionClose = (): Promise<void> | undefined => {
    if (sessionClosed || closeState.dispatched) {
      return closeState.flight
    }
    closeState.dispatched = true
    if (!hooks.has('onSessionClose')) {
      sessionClosed = true
      return undefined
    }
    closeState.flight = hooks.run('onSessionClose', {
      sessionId: session,
      input: { session },
    })
      .then((closeCtx) => closeCtx.runFinallies())
      .finally(() => {
        sessionClosed = true
      })
    return closeState.flight
  }

  const renderDynamicTailBlocks = (): string | undefined => {
    const blocks: string[] = []
    for (const render of codingPlugin.tailBlocks) {
      const rendered = render()
      if (rendered !== undefined && rendered.trim() !== '') blocks.push(rendered.trim())
    }
    return blocks.length === 0 ? undefined : blocks.join('\n\n')
  }

  const opened: AgentSession = {
    models: sessionModels,
    session,
    records,
    gate: codingPlugin.gate,
    tools,
    service,
    setGoal: service.setGoal,
    roleRules,
    stamper,
    backgroundView: () => latestBackgroundView,
    stopBackground,
    setActiveRoot: (root) => codingPlugin.setActiveRoot?.(root),
    askBtw: (request) => {
      if (sessionClosed || closeState.dispatched) {
        request.onState({
          forkId: request.forkId,
          requestId: request.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '会话已关闭',
        })
        return Promise.resolve()
      }
      const noModel = noModelRefusal({
        connections: model.connections(),
        hasModel: opened.models === undefined || opened.models.current() !== undefined,
      })
      if (noModel !== undefined) {
        request.onState({
          forkId: request.forkId,
          requestId: request.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: noModel,
        })
        return Promise.resolve()
      }
      const tailState = renderDynamicTailBlocks()
      const mergedDynamic = [request.liveSnapshot?.dynamicState, tailState]
        .filter((part): part is string => part !== undefined && part.trim() !== '')
        .join('\n\n')
      return service.askBtw({
        ...request,
        liveSnapshot: {
          turnOpen: request.liveSnapshot?.turnOpen ?? false,
          ...(request.liveSnapshot?.streamingTextTail === undefined
            ? {}
            : { streamingTextTail: request.liveSnapshot.streamingTextTail }),
          ...(request.liveSnapshot?.runningTools === undefined
            ? {}
            : { runningTools: request.liveSnapshot.runningTools }),
          ...(mergedDynamic === '' ? {} : { dynamicState: mergedDynamic }),
        },
      })
    },
    cancelBtw: service.cancelBtw,
    closeBtw: service.closeBtw,
    close: runSessionClose,
  }
  return opened
}

const ABORTED = Symbol('aborted')

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return AbortSignal.any([a, b])
}

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof ABORTED> {
  if (signal === undefined) return promise
  if (signal.aborted) return ABORTED

  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED)
    signal.addEventListener('abort', onAbort, { once: true })

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function localDate(at: Timestamp): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function promptVarsOf(
  workspace: WorkspaceResolver,
  prompt: EnvironmentVars | undefined,
  now: () => Timestamp,
): PromptVars {
  return {
    cwd: workspaceLineOf(workspace),
    shell: prompt?.shell ?? 'sh',
    platform: prompt?.platform ?? process.platform,
    date: prompt?.date ?? localDate(now()),
  }
}

function workspaceLineOf(workspace: WorkspaceResolver): string {
  const roots = workspace.roots()
  const first = roots[0] as string
  const rest = roots.slice(1)
  return rest.length === 0
    ? first
    : `${first}（默认根——相对路径与新文件落它） · 另注册：${rest.join(' · ')}`
}

function missingGateway(): never {
  throw new Error('模型网关没造出来——`AssembleOptions.modelGateway` 给了空值')
}
