import type {
  AgentModelConfig,
  AgentRoleConfig,
  BackgroundChange,
  BackgroundStop,
  BackgroundView,
  CollaborationReply,
  CollaborationRequest,
  MagicHome,
  ProjectRule,
  SessionId,
  Timestamp,
  ToolCall,
} from '@magic/protocol'
import {
  AGENT_TOOL_NAMES,
  createConversationSession,
  createPageDistiller,
  createPlanReader,
  createToolRuntime,
  createWorkingNotes,
  defineAgentTools,
  definePlanTools,
  defineSkillTool,
  defineWebFetchTool,
  defineWebSearchTool,
  type ContextPolicy,
  type ConversationSession,
  type EngineCodingExtension,
  type EventSink,
  type EventStamper,
  type GoalStore,
  type Materials,
  type ModelGateway,
  type ModelRegistry,
  type PermissionGate,
  type ProjectRules,
  type PromptVars,
  type Skills,
  type SudoValidator,
  type ToolDefinition,
  type ToolRuntime,
  type WebServiceRef,
  type WebSource,
  type WorkspaceIsolation,
  type WorkspaceResolver,
} from '@magic/agent-core'
import { join } from 'node:path'
import { createRulesWithOptionalLinks } from '../../coding-defaults.ts'
import type { RecordsStore } from '../../data/index.ts'
import type { LoadedConfig } from '../../state/index.ts'
import { bindModelChoice } from '../../host/agent-models.ts'
import { noModelRefusal } from '../../host/observation.ts'
import type { WorkEnvironment } from '../../host/work-environment.ts'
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
  readonly sudoAuth: SudoValidator | undefined
  readonly sink: EventSink
  readonly now: () => Timestamp
  readonly signal: AbortSignal
  readonly network: WorkEnvironment
  readonly projectRules: ProjectRules
  readonly skills: Skills
  readonly materials: Materials
  readonly mcpTools: () => readonly ToolDefinition[]
  readonly setTitle: ((session: SessionId, title: string, at: Timestamp) => void) | undefined
  readonly goal: GoalStore | undefined
  readonly onBackgroundChanged?: ((view: BackgroundView) => void) | undefined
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
  const stamper = createStamper({ records, session, now })
  const sessionModels = model.create(identity?.model, stamper)

  const currentAcceptsImages = (): boolean | undefined => {
    const registry = opened.models
    const selected = registry?.current()
    return selected === undefined ? undefined : registry?.capabilityOf(selected.provider, selected.model)?.image
  }

  const webService = (): WebServiceRef => webSource === undefined
    ? model.webSource()
    : { ok: true, web: webSource, provider: 'injected', scope: 'injected' }

  const webFetchTool = defineWebFetchTool({
    web: webService,
    distiller: () => {
      if (!model.canDistill()) return undefined
      try {
        const selected = model.cantrip(stamper)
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

  let latestBackgroundView: BackgroundView = { commands: [], waiting: [] }
  let attachedService: ConversationSession | undefined
  let coordination: ReturnType<typeof createCollaborationBoundary> | undefined

  const deliverBackground = (finish: BackgroundChange, ref: string): boolean => {
    const item = { ref, text: backgroundNoticeText(finish), notice: true as const, background: finish }
    if (signal.aborted || coordination?.boundary.admit() !== undefined || attachedService === undefined) {
      records.inputs.accept(item, now())
      records.inputs.hold(ref, '执行范围已停止；后台终态仅记录')
    } else {
      attachedService.submit(item)
    }
    const accepted = records.inputs.get(ref) !== undefined
    if (accepted && !('state' in finish)) sink.emit(stamper.stamp('exec.background.done', finish))
    return accepted
  }

  const initialProfile = resolveAgentProfile({ member: identity })

  const codingPlugin = coding.createSession({
    session,
    workspace,
    notes,
    sink,
    stamper,
    env: network.env,
    readonlyWorker: isReadonlyWorker,
    enableBackground: initialProfile.enableBackground,
    ...(sudoAuth === undefined ? {} : { sudo: sudoAuth }),
    ...(isolation === undefined ? {} : { isolation }),
    backgroundStateChanged: (view) => {
      latestBackgroundView = view
      input.onBackgroundChanged?.(view)
      sink.emit(stamper.stamp('background.state', view))
    },
    deliverBackground,
    now,
  })

  const agentTools = collaboration === undefined
    ? []
    : defineAgentTools(
        { request: request => collaboration(session, request) },
        { isCoordinator: !isWorker },
      )
  const skillTool = defineSkillTool(skills)

  const allToolDefs = (): readonly ToolDefinition[] => [
    ...codingPlugin.tools,
    skillTool,
    ...planTools,
    webFetchTool,
    webSearchTool,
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
    if (!businessToolVisible(call.name, def)) return false
    if (isWorker && call.name === 'worktree') {
      return typeof call.args?.['action'] === 'string' && call.args['action'].trim() === 'list'
    }
    return true
  }

  const rawTools = createToolRuntime({
    beginExecution: (call) => {
      signal.throwIfAborted()
      if (!businessAllowed(call) || (!initialProfile.canInvokeExternal && call.external !== undefined)) {
        throw new Error(`当前执行者没有开放工具 ${call.name}`)
      }
      return coordination?.begin(call) ?? (() => undefined)
    },
    gate: {
      ...codingPlugin.gate,
      decide: (call, ctx, ref, callSignal) =>
        businessAllowed(call) && (initialProfile.canInvokeExternal || call.external === undefined)
          ? codingPlugin.gate.decide(call, ctx, ref, callSignal === undefined ? signal : AbortSignal.any([signal, callSignal]))
          : Promise.resolve('reject'),
    },
    sink,
    stamper,
    blobs: records.blobs,
    tools: allToolDefs,
    extension: codingPlugin.toolExtension,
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
      'background',
      'worktree',
    ]) {
      known.add(builtin)
    }
    for (const name of currentRole()?.tools ?? []) {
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
        return (!isReadonlyWorker && codingPlugin.tools.some(t => t.spec.name === spec.name && !t.access?.coordinatorOnly)) ||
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
            sources: [...(loaded.config.rules?.sources ?? []), ...role.guidanceFiles],
            linkSources: loaded.config.rules?.linkSources ?? [],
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
    onInput: () => {
      if (latestBackgroundView.waiting.length > 0) {
        latestBackgroundView = { ...latestBackgroundView, waiting: [] }
        sink.emit(stamper.stamp('background.state', latestBackgroundView))
      }
    },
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
    ...(codingPlugin.tailBlocks.length === 0 ? {} : { tailBlocks: codingPlugin.tailBlocks }),
    ...(codingPlugin.hasBackgroundWait === undefined ? {} : { hasMechanismWait: codingPlugin.hasBackgroundWait }),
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
    submitRefusal: () => {
      const reason = noModelRefusal({
        connections: model.connections(),
        hasModel: opened.models === undefined || opened.models.current() !== undefined,
      })
      return reason === undefined ? undefined : { reason, keepDraft: false }
    },
    acceptsImages: currentAcceptsImages,
    ...(input.setTitle === undefined ? {} : { setTitle: input.setTitle }),
    ...(initialProfile.enableGoal && goal !== undefined ? { goal } : {}),
  })
  attachedService = service

  const stopBackground = async (id: string): Promise<BackgroundStop> => {
    const bgTool = codingPlugin.tools.find(tool => tool.spec.name === 'background')
    if (bgTool === undefined) {
      return { ok: false, reason: '当前运行环境未启用后台命令控制' }
    }
    const call: ToolCall = { id: crypto.randomUUID(), name: 'background', args: { action: 'stop', id } }
    const callRef = records.nextId()
    const prepared = await codingPlugin.toolExtension.prepare?.({
      call,
      definition: bgTool,
      callRef,
      opts: { signal },
    })
    try {
      const outcome = await bgTool.run(
        { action: 'stop', id },
        {
          signal,
          onOutput: () => {},
          ...(prepared?.context === undefined ? {} : { extensions: prepared.context }),
        },
      )
      if (!outcome.ok) {
        return { ok: false, reason: typeof outcome.output === 'string' ? outcome.output : '停止后台命令失败' }
      }
      try {
        return JSON.parse(typeof outcome.output === 'string' ? outcome.output : '{}') as BackgroundStop
      } catch {
        return { ok: true, note: typeof outcome.output === 'string' ? outcome.output : `${id} 已停止` }
      }
    } finally {
      await prepared?.release?.()
    }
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
    close: () => codingPlugin.close?.(),
  }
  return opened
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
