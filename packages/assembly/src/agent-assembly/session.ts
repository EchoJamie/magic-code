import type {
  AgentModelConfig,
  AgentRoleConfig,
  BackgroundChange,
  CollaborationReply,
  CollaborationRequest,
  EventSink,
  EventStamper,
  GitContext,
  MagicHome,
  Materials,
  ModelGateway,
  ProjectRule,
  ProjectRules,
  RecordsService,
  Sandbox,
  SessionId,
  Skills,
  SudoAuth,
  Timestamp,
  ToolRuntime,
  WebSource,
  WorkspaceService,
} from '@magic/contracts'
import type { ContextPolicy, ConversationSession, PromptVars } from '@magic/conversation'
import { createConversationSession, createPlanReader } from '@magic/conversation'
import { createProjectRules, createWorkingNotes, readGitContext, type BackgroundRegistry } from '@magic/resources'
import type { ModelRegistry } from '@magic/model'
import { createPageDistiller } from '@magic/model'
import { createPermissionGate } from '@magic/tools'
import type { RecordsStore } from '@magic/data'
import type { ToolDefinition } from '@magic/tools'
import {
  AGENT_TOOL_NAMES,
  createToolRuntime,
  defineAgentTools,
  defineBackgroundTools,
  definePlanTools,
  defineSkillTool,
  defineWebFetchTool,
  defineWebSearchTool,
  defineWorktreeTools,
  type WorktreeToolHost,
} from '@magic/tools'
import type { WebServiceRef } from '@magic/tools'
import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import type { bindModelChoice } from '@magic/host'
import { createBackgroundSession } from '../background-session.ts'
import { createCollaborationBoundary } from '../work-coordination-boundary.ts'
import type { LoadedConfig } from '@magic/state'
import { noModelRefusal } from '@magic/host'
import type { WorkEnvironment } from '@magic/host'
import { createStamper } from './events.ts'
import { resolveAgentProfile } from './factory.ts'

/** 提示词注入项的环境来源——只放**环境**；`cwd` 是工作区默认根，两处必须同一个值。 */
export type EnvironmentVars = {
  /** 平台（注入项 `platform`）——缺省 `process.platform`。 */
  readonly platform?: string
  /** 日期（注入项 `date`）——缺省取 `now()` 的本地日期（`YYYY-MM-DD`）。 */
  readonly date?: string
  /** 执行命令的 shell（注入项 `shell`）——装配入口从登录 shell 采集后传入；缺省 `sh`。 */
  readonly shell?: string
}

/** 每个会话独占可变模型选择、闸门、工具、对话与后台收件。 */
export type AgentSession = {
  models: ModelRegistry | undefined
  readonly session: SessionId
  readonly records: RecordsService
  readonly gate: ReturnType<typeof createPermissionGate>
  readonly tools: ToolRuntime
  readonly service: ConversationSession
  /** /goal 命令的写面（持久面在会话侧的记录域）。 */
  readonly setGoal: ConversationSession['setGoal']
  readonly roleRules: ProjectRules
  readonly stamper: EventStamper
  readonly background: ReturnType<typeof createBackgroundSession> | undefined
}

/** 只接构造依赖；不持有当前展示目标、客户端目录或其他会话的可变状态。 */
export function createAgentSession(input: {
  session: SessionId
  magic: MagicHome
  context: Partial<ContextPolicy> | undefined
  prompt: EnvironmentVars | undefined
  webSource: WebSource | undefined
  modelGateway: ((stamper: EventStamper) => ModelGateway) | undefined
  collaboration: ((session: SessionId, request: CollaborationRequest) => Promise<CollaborationReply>) | undefined
  collaborationChanged: (() => void) | undefined
  loaded: LoadedConfig
  recordsStore: RecordsStore
  workspace: WorkspaceService
  sudoAuth: SudoAuth | undefined
  sink: EventSink
  now: () => Timestamp
  signal: AbortSignal
  network: WorkEnvironment
  executionId: string
  backgroundRuns: BackgroundRegistry | undefined
  sandbox: Sandbox
  projectRules: ProjectRules
  skills: Skills
  /** 工作树工具宿主机桥接（按会话接入；仅协调者/普通会话注册）。 */
  worktree?: WorktreeToolHost | undefined
  /** AI 标题写面（可选）——生产入口接 `recordsStore.setSessionTitle`；不接＝不做（既有用例不受影响）。 */
  setTitle: ((session: SessionId, title: string, at: Timestamp) => void) | undefined
  /** /goal 持久面（可选）——生产入口接 `recordsStore.goal`；不接＝这条会话不做 /goal。 */
  goal: import('@magic/contracts').GoalStore | undefined
  materials: Materials
  mcpTools: () => readonly ToolDefinition[]
  model: {
    create: (selection: AgentModelConfig | undefined, stamper: EventStamper) => ModelRegistry | undefined
    cantrip: (stamper: EventStamper) => ReturnType<typeof bindModelChoice>
    canDistill: () => boolean
    connections: () => number
    /** 网页服务读数（U94）——每次工具调用现取；未配置 / 缺凭据给一句可处置的话。 */
    webSource: () => WebServiceRef
  }
}): AgentSession {
  const {
    session, context, prompt, webSource, modelGateway,
    collaboration, collaborationChanged, loaded, recordsStore, workspace,
    sudoAuth, sink, now,
    signal, network, executionId, backgroundRuns,
    sandbox, projectRules, skills, materials, mcpTools, model, goal,
  } = input
  const identity = recordsStore.collaboration.getMemberBySession(session)
  const isWorker = identity !== undefined && identity.name !== 'coordinator'
  const isReadonlyWorker = isWorker && identity.readonly
  const records = recordsStore.serviceFor(session)
  const notes = createWorkingNotes(input.magic.base, session)
  const noteToolNames = ['read', 'write', 'edit', 'ls', 'grep', 'glob']
  const ownNoteCall = (call: import('@magic/contracts').ToolCall) => call.external === undefined && noteToolNames.includes(call.name) && typeof call.args.path === 'string' && notes.resolve(call.args.path) !== undefined
  const stamper = createStamper({ records, session, now })
  const sessionModels = model.create(identity?.model, stamper)
  const currentAcceptsImages = (): boolean | undefined => {
    const registry = opened.models
    const selected = registry?.current()
    return selected === undefined ? undefined : registry?.capabilityOf(selected.provider, selected.model)?.image
  }
  /**
   * 两项网页工具共用这一份读数：装配注入的替身（测试）优先；否则按当前配置现取。
   * 注入替身也给出与真实服务相同的「已配置」形状，便于整条装配用例。
   */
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
      }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { distill: async () => ({ ok: false as const, kind: 'failed' as const, reason }) }
      }
    },
  })
  const webSearchTool = defineWebSearchTool({ web: webService })
  const gate = createPermissionGate({ sink, stamper, now })

  const planReader = createPlanReader({
    records,
    session,
  })
  const planTools = definePlanTools(planReader, { writable: !isReadonlyWorker })
  const currentRole = (): AgentRoleConfig | undefined => {
    const actor = recordsStore.collaboration.getMemberBySession(session)
    if (!actor?.role) return undefined
    const role = Object.hasOwn(loaded.config.agentRoles ?? {}, actor.role) ? loaded.config.agentRoles?.[actor.role] : undefined
    if (role === undefined) throw new Error(`未知角色「${actor.role}」`)
    return role
  }
  const initialProfile = resolveAgentProfile({ member: identity })
  const profileOf = () => {
    const member = recordsStore.collaboration.getMemberBySession(session)
    const role = member?.role && Object.hasOwn(loaded.config.agentRoles ?? {}, member.role)
      ? loaded.config.agentRoles?.[member.role]
      : undefined
    return resolveAgentProfile({ member, roleTools: role?.tools })
  }
  const coordination = collaboration === undefined ? undefined : createCollaborationBoundary({
    records: recordsStore.collaboration,
    session,
    ownNoteCall,
    model: () => opened.models?.current() as AgentModelConfig | undefined,
    now,
    changed: () => collaborationChanged?.(),
  })
  const background = !initialProfile.enableBackground || backgroundRuns === undefined ? undefined : createBackgroundSession({
    runs: backgroundRuns, session, execution: executionId,
    begin: () => coordination?.begin({ id: crypto.randomUUID(), name: 'exec', args: { background: true } }) ?? (() => undefined),
    stopped: () => signal.aborted || coordination?.boundary.admit() !== undefined,
    changed: view => sink.emit(stamper.stamp('background.state', view)),
    deliver(finish, ref) {
      const input = { ref, text: backgroundNoticeText(finish), notice: true as const, background: finish }
      if (signal.aborted || coordination?.boundary.admit() !== undefined) {
        records.inputs.accept(input, now())
        records.inputs.hold(ref, '执行范围已停止；后台终态仅记录')
      } else {
        service.submit(input)
      }
      const accepted = records.inputs.get(ref) !== undefined
      if (accepted && !('state' in finish)) sink.emit(stamper.stamp('exec.background.done', finish))
      return accepted
    },
  })
  const agentTools = collaboration === undefined
    ? []
    : defineAgentTools(
        { request: request => collaboration(session, request) },
        { isCoordinator: !isWorker },
      )

  const isAgentTool = (name: string) => (AGENT_TOOL_NAMES as readonly string[]).includes(name)
    && agentTools.some(tool => tool.spec.name === name)
  const businessToolVisible = (name: string): boolean => profileOf().toolVisible(name, {
    isAgentTool: isAgentTool(name),
    isNoteTool: false,
  })
  const toolVisible = (name: string) => (isReadonlyWorker ? false : noteToolNames.includes(name)) || businessToolVisible(name)
  const businessAllowed = (call: import('@magic/contracts').ToolCall) => {
    if (ownNoteCall(call)) return true
    if (!businessToolVisible(call.name)) return false
    if (isWorker && call.name === 'worktree') {
      return typeof call.args?.['action'] === 'string' && call.args['action'].trim() === 'list'
    }
    return true
  }
  const skillTool = defineSkillTool(skills)
  const worktreeTools = input.worktree === undefined ? [] : defineWorktreeTools(input.worktree, { readOnly: isWorker })
  const refLabelOf = (git: GitContext): string =>
    git.branch ?? (git.shortSha === undefined ? 'detached' : `@${git.shortSha}`)

  const crossTreeHint = (hintInput: import('@magic/contracts').CrossTreeHint): string | undefined => {
    const primaryRoot = workspace.defaultRoot()
    const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
    if (activeRoot === primaryRoot) return undefined
    const activeGit = readGitContext(activeRoot)
    if (activeGit === null) return undefined
    const probeDir = hintInput.tool === 'exec'
      ? hintInput.execCwd
      : hintInput.targetPath === undefined
        ? undefined
        : dirname(hintInput.targetPath)
    if (probeDir === undefined) return undefined
    const targetGit = readGitContext(probeDir)
    if (targetGit === null || targetGit.commonDir !== activeGit.commonDir || targetGit.worktreeRoot === activeGit.worktreeRoot) {
      return undefined
    }
    const prefix = hintInput.tool === 'exec' ? '本次命令工作目录位于' : '本次写入落在'
    return `[提示：${prefix}同仓另一工作树「${refLabelOf(targetGit)}」（${targetGit.worktreeRoot}），当前活跃 worktree 为「${refLabelOf(activeGit)}」。]`
  }

  const rawTools = createToolRuntime({
    beginExecution: (call) => {
      signal.throwIfAborted()
      if (!businessAllowed(call) || (!initialProfile.canInvokeExternal && call.external !== undefined)) throw new Error(`当前执行者没有开放工具 ${call.name}`)
      return coordination?.begin(call) ?? (() => undefined)
    },
    sandbox,
    notes,
    workspace,
    crossTreeHint,
    gate: {
      ...gate,
      decide: (call, context, ref, callSignal) => businessAllowed(call) && (initialProfile.canInvokeExternal || call.external === undefined)
        ? gate.decide(call, context, ref, callSignal === undefined ? signal : AbortSignal.any([signal, callSignal])) : Promise.resolve('reject'),
    },
    sink,
    stamper,
    // 大块转存经记录域公开面（blob 写权唯一归它）
    blobs: records.blobs,
    tools: () => {
      return isReadonlyWorker
        ? [skillTool, ...planTools, webFetchTool, webSearchTool, ...worktreeTools, ...agentTools]
        : [skillTool, ...planTools, webFetchTool, webSearchTool, ...worktreeTools, ...mcpTools(), ...agentTools, ...(initialProfile.enableBackground ? defineBackgroundTools() : [])]
    },

    trashAvailable: commandOnPath('trash', network.env),

    ...(background === undefined ? {} : { background: background.port }),
    ...(sudoAuth === undefined ? {} : { sudoAuth }),
  })
  const validateRoleTools = (): void => {
    const known = new Set(rawTools.definitions().map(tool => tool.name))
    // 保留 agentRoles 校验：接受新工具名（agent / board / plan / background / worktree / web_* / skill / history_read），
    // 并明确剔除已退役旧工具名（work_graph / deliver_work / respond_task / consult_arcane / create_agent / stop_agent / send_message / agent_list / agent_output / knowledge_* / source_read / plan_read / plan_update / background_stop / background_wait / worktree_list / worktree_create / worktree_switch / worktree_leave / worktree_remove）。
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
      return rawTools.definitions().filter(tool => toolVisible(tool.name))
    },
  }
  // 复用规约读取与送达预查：每次请求、工具批次都读取当前材料，不建立内容快照。
  const roleRules: ProjectRules = {
    async load(targets, operationSignal) {
      validateRoleTools()
      const role = currentRole()
      const actor = recordsStore.collaboration.getMemberBySession(session)
      const base = role?.guidanceFiles === undefined ? (await projectRules.load(targets, operationSignal)) : (await createProjectRules({
        workspace,
        sources: [...(loaded.config.rules?.sources ?? []), ...role.guidanceFiles],
        linkSources: loaded.config.rules?.linkSources ?? [],
      }).load(targets, operationSignal))
      if (role?.guidanceFiles?.length && (base.truncated || base.problems.some(problem => problem.kind === 'error'))) {
        throw new Error(`角色指导文件未完整加载：${base.problems.map(problem => `${problem.path}：${problem.message}`).join('；')}`)
      }
      const documents: ProjectRule[] = []
      const add = (path: string, name: string, text: string) => documents.push({
        kind: 'source', path, name, text, root: null, scope: null, paths: [],
      })
      if (role !== undefined && actor?.role) add(`${loaded.path}#agentRoles.${actor.role}`, `角色：${role.name}`, role.instructions)
      const catalog = role?.skills?.length ? (await skills.discover(operationSignal)).skills : []
      for (const reference of role?.skills ?? []) {
        const matches = catalog.filter(skill => skill.path === reference || skill.name === reference)
        if (matches.length !== 1) throw new Error(`角色技能「${reference}」${matches.length === 0 ? '未知或不可达' : '有多个来源，请使用明确路径'}`)
        const skill = matches[0]!
        const read = (await skills.readMain(skill.name, skill.path, operationSignal))
        if (!read.ok) throw new Error(`角色技能「${reference}」不可读：${read.reason}`)
        add(join(skill.path, 'SKILL.md'), `角色技能：${skill.name}（${skill.label}）`, read.material.text)
      }
      return { ...base, documents: [...base.documents, ...documents] }
    },
  }
  // 替身网关每条会话只构造一次；真实网关由本会话的显式换模更新。
  const fixed = sessionModels ?? modelGateway?.(stamper) ?? missingGateway()
  const gateway: ModelGateway = {
    stream: (request, streamOptions) => {
      // 检查最终请求，确保带入材料与成员模型能力一致。
      if (currentAcceptsImages() === false && request.messages.some(message => message.role === 'user'
        && typeof message.content !== 'string' && message.content.some(part => part.type === 'image'))) {
        throw new Error('当前成员模型明确不支持图片；请切换支持图片的模型或移除图片')
      }
      const finish = coordination?.begin()
      const actor = recordsStore.collaboration.getMemberBySession(session)
      try {
        const stream = (opened.models ?? fixed).stream(request, streamOptions)
        const events = (async function*() {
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
      } catch (error) { finish?.(); throw error }
    },
  }

  const service = createConversationSession({
    onInput: () => background?.cancelWait(),
    collaboration: coordination?.boundary,
    session,
    notes,
    continuationGateway: { stream: (request, options) => (opened.models ?? fixed).stream(request, options) },
    stepIdentity: () => {
      const selected = opened.models?.current()
      return selected === undefined ? undefined : { provider: selected.provider, model: selected.model }
    },
    capacity: () => {
      const selected = opened.models?.current()
      return selected === undefined ? {} : { ...opened.models?.capacityOf(selected.provider, selected.model), identity: JSON.stringify(selected) }
    },
    prompt: promptVarsOf(workspace, prompt, now),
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
      // ⚠️ **这一条被拦下时稿子不还回输入行**：下一步要敲的是 `/model connect`
      // 那条命令，稿子挡在输入行上它就会接在稿子尾巴上（见 `SubmitRefusal`）。
      return reason === undefined ? undefined : { reason, keepDraft: false }
    },
    acceptsImages: currentAcceptsImages,
    ...(background === undefined ? {} : { background: () => background.port.running() }),
    worktree: () => {
      const primaryRoot = workspace.defaultRoot()
      const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
      return { primaryRoot, activeRoot, git: readGitContext(activeRoot) }
    },
    // AI 标题写面——与改名同一份落点（docs/会话标题方案.md）；入口不接＝不做，见 ConversationDeps
    ...(input.setTitle === undefined ? {} : { setTitle: input.setTitle }),
    // /goal 持久面（外部观测监工，动态 hook）——仅 coordinator / 普通会话接入（扁平两层下 worker 不弹用户确认）
    ...(initialProfile.enableGoal && goal !== undefined ? { goal } : {}),
  })

  const opened: AgentSession = { background, session, records, gate, tools, service, stamper, roleRules, models: sessionModels, setGoal: service.setGoal }
  return opened
}

function backgroundNoticeText(finish: BackgroundChange): string {
  if ('state' in finish) return `〔后台命令停止未确认〕${finish.id} · ${finish.command}\n${finish.reason}\n完整输出在 ${finish.outputPath}\n命令仍需确认，不得另起等效命令。`
  const how =
    finish.stopped === true
      ? '后台命令已停掉'
      : finish.ok
        ? '后台命令跑完了'
        : '后台命令结束了（非正常退出）'
  const code = finish.exit === null ? '退出码读不到' : `exit ${finish.exit}`
  const first = finish.command.split('\n', 1)[0]?.trim() ?? ''
  const shown = first.length > 80 ? `${first.slice(0, 80)}…` : first

  return [
    `〔${how}〕${finish.id}（${code}）· ${shown}`,
    `完整输出在 ${finish.outputPath}`,
    ...(finish.reason ? [finish.reason] : []),
    ...(finish.stoppedBy === 'user' ? ['用户主动停止；不得将此当作普通失败立即重启等效命令。'] : []),
  ].join('\n')
}

/** 本地日期（`YYYY-MM-DD`）——提示词的注入项 `date` 取它（用户的一天，不是 UTC 的一天）。 */
function localDate(at: Timestamp): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function commandOnPath(name: string, environment = process.env): boolean {
  const path = environment['PATH']
  if (path === undefined) return false

  for (const dir of path.split(':')) {
    if (dir === '') continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {
      // 这个目录里没有它 / 它不可执行——看下一个
    }
  }

  return false
}

function promptVarsOf(
  workspace: WorkspaceService,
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

function workspaceLineOf(workspace: WorkspaceService): string {
  const roots = workspace.roots()
  const first = roots[0] as string // 注册面保证 ≥ 1 条（空列表在执行域已被拒）
  const rest = roots.slice(1)

  return rest.length === 0
    ? first
    : `${first}（默认根——相对路径与新文件落它） · 另注册：${rest.join(' · ')}`
}

/** 装配期就该定好的事——走到这儿＝`modelGateway` 给了却是空的（类型上的不可能）。 */
function missingGateway(): never {
  throw new Error('模型网关没造出来——`AssembleOptions.modelGateway` 给了空值')
}
