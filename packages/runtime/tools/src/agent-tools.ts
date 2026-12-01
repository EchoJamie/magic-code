import type { CollaborationClient, CollaborationRequest, MessagePart } from '@magic/contracts'
import { receivedKeysOf } from './args.ts'
import { defineTool, type ToolDefinition, type ToolRunContext } from './registry.ts'
import { agentFailedOutput } from './messages.ts'

export const AGENT_TOOL_NAMES = [
  'agent_list',
  'agent_output',
  'create_agent',
  'send_message',
  'deliver_work',
  'respond_task',
  'stop_agent',
  'consult_arcane',
  'work_graph',
] as const
export type AgentToolsOptions = {
  readonly graphReadOnly?: boolean
  readonly consultUnavailable?: () => string | undefined
}
const text = { type: 'string', minLength: 1 } as const
const operationIdSchema = { ...text, description: '可选幂等键；省略时自动生成，仅重试同一笔结果不明的调用时传入上次的 operationId' } as const
const strings = { type: 'array', items: text } as const
const bodySchema = { type: 'array', minItems: 1, items: {
  type: 'object', properties: { kind: { enum: ['text', 'entry'] }, text,
    ref: { type: 'object', properties: { sessionId: text, entryId: { type: 'integer', minimum: 1 } }, required: ['sessionId', 'entryId'], additionalProperties: false }, label: text },
  required: ['kind'], additionalProperties: false,
} } as const
const modelSchema = { type: 'object', properties: { choice: { enum: ['cantrip', 'spell', 'arcane'] },
  reasoning: { type: 'object', properties: { mode: { enum: ['default', 'off', 'level', 'budget'] }, level: text, budgetTokens: { type: 'integer', minimum: 1 } }, required: ['mode'], additionalProperties: false },
}, additionalProperties: false } as const

/** 工具只呈现模型入口；sender、工作区、授权与当前委派由宿主绑定。 */
export function defineAgentTools(client: CollaborationClient, options?: AgentToolsOptions): readonly ToolDefinition[] {
  const consultTool = tool('consult_arcane', '就具体问题请 Arcane 在后台只读查证并给建议。仅提交相关材料或原始引用；立即返回受理标识，可继续独立步骤；顾问的交付会作为消息送达并自动唤醒你，无需等待工具。撤回复用 stop_agent。重试可传原 operationId。',
    { operationId: operationIdSchema, question: text, body: bodySchema, reasoning: modelSchema.properties.reasoning }, ['question'], args => ({
      action: 'consult', operationId: optional(args, 'operationId') ?? '', question: required(args, 'question'),
      ...(args.body === undefined ? {} : { body: body(args.body) }),
      ...(args.reasoning === undefined ? {} : { reasoning: reasoning(args.reasoning) }),
    }))
  const consultWithAvailability: ToolDefinition = options?.consultUnavailable === undefined
    ? consultTool
    : {
        ...consultTool,
        get unavailable() {
          return options.consultUnavailable!()
        },
      }

  const graphTool = options?.graphReadOnly === true
    ? tool('work_graph', '只读查看当前工作图结构、各节点状态与预检结果。',
        { op: { enum: ['read'], description: '只读查图（可省略）' } }, [], args => {
          if (args.op !== undefined && args.op !== 'read') throw new Error('worker 仅可只读查看工作图（op 只能为 read 或省略）')
          return { action: 'graph.read' }
        })
    : tool('work_graph', '工作图编辑（仅协调者）：立骨架（批量建节点，含验收标准 expects、上游依赖 dependsOn、声明读写范围 readPaths/writePaths 与可选验证命令 verify）、编辑节点、pass 翻转（验收）、重开、清空（仅未授权画图阶段可用）、读图。节点两态 working/pass；pass 冻结（重开是显式动作，不级联下游）。读图（read）与建/改回执均自带 validation 预检结果，并行节点存在写-写或读-写重叠时请补 dependsOn 或拆清路径。下游就绪后机制按节点规格自动实例化 worker，不需要你再用 create_agent 分派——你只画图、验收（pass）。节点 tools 省略时继承常规 worker 工具集（自动屏蔽 background 类与造/控权工具）。',
        { op: { enum: ['create', 'edit', 'pass', 'reopen', 'clear', 'read'] },
          operationId: operationIdSchema,
          nodes: { type: 'array', items: { type: 'object', properties: {
            nodeId: text, scope: text, expects: { ...text, description: '验收标准——派发门票：无它不实例化' }, dependsOn: strings,
            tools: { ...strings, description: '节点级工具清单' },
            verify: { ...strings, description: '可选机械验证命令清单（deliver 后由宿主自动执行并喂给独立核验器）' },
            readPaths: { ...strings, description: '可选声明读取路径清单（用于并行读-写冲突检测与开轮提示）' },
            writePaths: { ...strings, description: '可选声明写入路径清单（用于并行写-写/读-写冲突检测与开轮提示）' } },
            required: ['nodeId', 'scope', 'expects'], additionalProperties: false } },
          nodeId: text, scope: text, expects: text, dependsOn: strings, tools: strings, verify: strings, readPaths: strings, writePaths: strings },
        ['op'], args => graphRequest(args))

  return [
    consultWithAvailability,
    tool('agent_list', '查看本次协作的成员名册、角色、委派与工作图节点轻量状态索引；不创建成员、不读取会话正文。', {}, [], () => ({ action: 'list' })),
    tool('agent_output', '按需单点读取指定成员的最近输出（裁剪思考与工具执行过程，不广播、不启动成员）。已 pass/退役成员的结论已在交付与验收记录中，无需重复读取。',
      { member: text, mode: { enum: ['lastRun', 'recent'] }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
      ['member'], args => ({
        action: 'output',
        member: required(args, 'member'),
        ...(args.mode === undefined ? {} : { mode: args.mode === 'recent' ? 'recent' as const : 'lastRun' as const }),
        ...(args.limit === undefined ? {} : { limit: number(args, 'limit') }),
      })),
    tool('create_agent', '主会话就单件事务委托一个独立子智能体（与工作图 DAG 无关，可与工作图并存）。有依赖关系的多步复杂任务请用 work_graph。说明职责、修改范围、结果和约束；成员继承本工作区，先接受再执行。重试可传原 operationId。',
      { operationId: operationIdSchema, name: text, role: { ...text, description: '可选：仅填系统已配置的预定义角色名；无匹配角色请省略，勿将任务描述填在此处' }, responsibility: text, scope: text, body: bodySchema, model: modelSchema, modelReason: text },
      ['name', 'responsibility', 'scope', 'body'], args => {
        const model = args.model
        if (model !== undefined && (!object(model) || Object.keys(model).some(key => !['choice', 'reasoning'].includes(key)) || (model.choice !== undefined && !['cantrip', 'spell', 'arcane'].includes(String(model.choice))))) throw new Error('model 只接受模型档位（cantrip / spell / arcane）与独立思考设置')
        if (object(model) && model.choice !== undefined && optional(args, 'modelReason') === undefined) throw new Error('选择模型档位须说明与任务相关的 modelReason')
        return { action: 'spawn', operationId: optional(args, 'operationId') ?? '', name: required(args, 'name'), responsibility: required(args, 'responsibility'), scope: required(args, 'scope'), body: body(args.body),
          ...(optional(args, 'role') === undefined ? {} : { role: optional(args, 'role')! }),
          ...(optional(args, 'modelReason') === undefined ? {} : { modelReason: optional(args, 'modelReason') }),
          ...(model === undefined ? {} : { model: { ...(model.choice === undefined ? {} : { choice: model.choice }),
            ...(model.reasoning === undefined ? {} : { reasoning: reasoning(model.reasoning) }) } }),
        } as CollaborationRequest
      }),
    tool('send_message', '向同工作成员发消息或发起讨论（纯通信，不触发交付或验收）：已有 discussionRoot 可省 recipients，默认送该讨论参与者；新问题明确点名，不广播全体。',
      { operationId: operationIdSchema, recipients: strings, purpose: { enum: ['inform', 'question', 'reply', 'decision'] }, body: bodySchema,
        replyTo: { type: 'integer' }, discussionRoot: { type: 'integer' }, startDiscussion: { type: 'boolean' } },
      ['purpose', 'body'], args => {
        const purpose = args.purpose
        if (purpose !== 'inform' && purpose !== 'question' && purpose !== 'reply' && purpose !== 'decision') throw new Error('通信 purpose 无效')
        return { action: 'send', operationId: optional(args, 'operationId') ?? '', recipients: args.recipients === undefined && args.discussionRoot !== undefined ? [] : list(args, 'recipients'), purpose, body: body(args.body),
          ...(args.replyTo === undefined ? {} : { replyTo: number(args, 'replyTo') }),
          ...(args.discussionRoot === undefined ? {} : { discussionRoot: number(args, 'discussionRoot') }),
          ...(args.startDiscussion === true ? { startDiscussion: true } : {}),
        }
      }),
    tool('deliver_work', '正式提交当前委派/节点的最终交付结果（含结论、产物引用、已核验项与未决项），触发独立核验并唤醒协调者验收。',
      { operationId: operationIdSchema, delegation: { type: 'integer' }, conclusion: text, artifacts: strings, verified: strings, unresolved: strings },
      ['delegation', 'conclusion', 'artifacts', 'verified', 'unresolved'], args => ({
        action: 'deliver',
        operationId: optional(args, 'operationId') ?? '',
        delegation: number(args, 'delegation'),
        conclusion: required(args, 'conclusion'),
        artifacts: list(args, 'artifacts'),
        verified: list(args, 'verified'),
        unresolved: list(args, 'unresolved'),
      })),
    tool('respond_task', '回应分派给自己的任务（accept 接受 / reject 拒绝 / clarify 澄清）。',
      { operationId: operationIdSchema, delegation: { type: 'integer' }, response: { enum: ['accept', 'reject', 'clarify'] }, reason: text },
      ['delegation', 'response'], args => {
        const response = args.response
        if (response !== 'accept' && response !== 'reject' && response !== 'clarify') throw new Error('response 须是 accept/reject/clarify')
        return {
          action: 'respond',
          operationId: optional(args, 'operationId') ?? '',
          delegation: number(args, 'delegation'),
          response,
          ...(optional(args, 'reason') === undefined ? {} : { reason: optional(args, 'reason')! }),
        }
      }),
    tool('stop_agent', '停止或撤回正在执行的指定委派、子智能体或咨询（consult_arcane）；省略 delegation 时由协调者整体停止全部执行中成员。仅非 DAG 单件委托全部完成后可传 mode="close" 结束协作。',
      { delegation: { type: 'integer', description: '可选：要停止的委派或咨询编号；省略时整体停止' },
        reason: { ...text, description: '停止原因（mode="stop" 时必填）' },
        mode: { enum: ['stop', 'close'], description: '默认 stop；仅非 DAG 单件委托全部完成后用 close 触发收尾' } },
      [], args => {
        const mode = args.mode ?? 'stop'
        if (mode === 'close') return { action: 'close' }
        if (mode !== 'stop') throw new Error('mode 须是 stop 或 close')
        return { action: 'stop', reason: required(args, 'reason'), ...(args.delegation === undefined ? {} : { delegation: number(args, 'delegation') }) }
      }),
    graphTool,
  ]

  function tool(name: string, summary: string, properties: Record<string, unknown>, requiredFields: readonly string[], parse: (args: Readonly<Record<string, unknown>>) => CollaborationRequest): ToolDefinition {
    return defineTool({ spec: { name, summary, parameters: { type: 'object', properties, required: requiredFields, additionalProperties: false }, danger: { level: 'light' } },
      prepare(args) {
        const unknown = Object.keys(args).filter(key => !Object.hasOwn(properties, key))
        if (unknown.length > 0) {
          const allowed = Object.keys(properties)
          throw new Error(`参数错误（${name}）：包含未声明参数 ${unknown.join('、')}（身份、授权和工作区不能由消息指定）；可用字段：${allowed.length === 0 ? '无' : allowed.join('、')}`)
        }
        for (const key of ['startDiscussion', 'discussion']) {
          if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(`${key} 须是布尔值`)
        }
        return parse(args)
      },
      async run(request, context) {
        const resolved = withOperationId(request, context.entry)
        try {
          const reply = await client.request({ ...resolved, ...(context.entry === undefined ? {} : { generatedFrom: context.entry }) })
          return reply.ok ? { ok: true, output: (resolved.action === 'consult' ? '咨询受理回执（不表示顾问已完成）：\n' : '') + JSON.stringify(reply.value),
            ...(reply.knowledge === undefined ? {} : { knowledge: reply.knowledge }),
          } : { ok: false, output: agentFailedOutput(reply.reason) }
        } catch (error) { return { ok: false, output: agentFailedOutput(error instanceof Error ? error.message : String(error)) } }
      },
    })
  }
}

function graphRequest(args: Readonly<Record<string, unknown>>): CollaborationRequest {
  const op = args.op
  const operationId = optional(args, 'operationId') ?? ''
  switch (op) {
    case 'create': {
      const nodes = args.nodes
      if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('create 须给出非空 nodes 数组')
      return { action: 'graph.create', operationId, nodes: nodes.map(raw => {
        if (!object(raw)) throw new Error('节点项须是对象')
        const dependsOn = raw.dependsOn === undefined ? [] : list(raw, 'dependsOn')
        return { nodeId: required(raw, 'nodeId'), scope: required(raw, 'scope'), expects: required(raw, 'expects'),
          dependsOn, ...(raw.tools === undefined ? { tools: [] } : { tools: list(raw, 'tools') }),
          ...(raw.verify === undefined ? {} : { verify: list(raw, 'verify') }),
          ...(raw.readPaths === undefined ? {} : { readPaths: list(raw, 'readPaths') }),
          ...(raw.writePaths === undefined ? {} : { writePaths: list(raw, 'writePaths') }) }
      }) }
    }
    case 'edit': {
      const fields: { scope?: string; expects?: string; dependsOn?: readonly string[]; tools?: readonly string[]; verify?: readonly string[]; readPaths?: readonly string[]; writePaths?: readonly string[] } = {}
      if (args.scope !== undefined) fields.scope = required(args, 'scope')
      if (args.expects !== undefined) fields.expects = required(args, 'expects')
      if (args.dependsOn !== undefined) fields.dependsOn = list(args, 'dependsOn')
      if (args.tools !== undefined) fields.tools = list(args, 'tools')
      if (args.verify !== undefined) fields.verify = list(args, 'verify')
      if (args.readPaths !== undefined) fields.readPaths = list(args, 'readPaths')
      if (args.writePaths !== undefined) fields.writePaths = list(args, 'writePaths')
      if (Object.keys(fields).length === 0) throw new Error('edit 至少给出 scope/expects/dependsOn/tools/verify/readPaths/writePaths 之一')
      return { action: 'graph.edit', operationId, nodeId: required(args, 'nodeId'), ...fields }
    }
    case 'pass': return { action: 'graph.pass', operationId, nodeId: required(args, 'nodeId') }
    case 'reopen': return { action: 'graph.reopen', operationId, nodeId: required(args, 'nodeId') }
    case 'clear': return { action: 'graph.clear', operationId }
    case 'read': return { action: 'graph.read' }
    default: throw new Error('op 须是 create/edit/pass/reopen/clear/read')
  }
}

function withOperationId(request: CollaborationRequest, entry: ToolRunContext['entry']): CollaborationRequest {
  if (!('operationId' in request) || request.operationId !== '') return request
  const generated = entry === undefined ? crypto.randomUUID() : `entry-${entry.sessionId}-${entry.entryId}`
  return { ...request, operationId: generated }
}

function object(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function required(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key]
  if (value === undefined) {
    const received = receivedKeysOf(args)
    const hint = received.length === 0 ? '本次没有收到任何参数' : `本次收到的键：${received.join('、')}`
    throw new Error(`${key} 须是非空文本（缺少必填字段 ${key}；${hint}）`)
  }
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} 须是非空文本`)
  return value
}
function optional(args: Readonly<Record<string, unknown>>, key: string): string | undefined { return args[key] === undefined ? undefined : required(args, key) }
function number(args: Readonly<Record<string, unknown>>, key: string): number {
  const value = args[key]
  if (value === undefined) {
    const received = receivedKeysOf(args)
    const hint = received.length === 0 ? '本次没有收到任何参数' : `本次收到的键：${received.join('、')}`
    throw new Error(`${key} 须是正整数（缺少必填字段 ${key}；${hint}）`)
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} 须是正整数`)
  return value
}
function list(args: Readonly<Record<string, unknown>>, key: string): readonly string[] {
  const value = args[key]
  if (value === undefined) {
    const received = receivedKeysOf(args)
    const hint = received.length === 0 ? '本次没有收到任何参数' : `本次收到的键：${received.join('、')}`
    throw new Error(`${key} 须是文本数组（缺少必填字段 ${key}；${hint}）`)
  }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim() === '')) throw new Error(`${key} 须是文本数组`)
  return value as string[]
}
function body(value: unknown): readonly MessagePart[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('body 须是有序正文数组')
  return value.map(part => {
    if (!object(part)) throw new Error('正文项须是对象')
    if (Object.keys(part).some(key => !['kind', 'text', 'ref', 'label'].includes(key))) throw new Error('正文项包含未声明字段')
    if (part.kind === 'text') return { kind: 'text', text: required(part, 'text') }
    if (part.kind === 'entry' && object(part.ref)) {
      if (Object.keys(part.ref).some(key => !['sessionId', 'entryId'].includes(key))) throw new Error('记录引用包含未声明字段')
      return { kind: 'entry', ref: { sessionId: required(part.ref, 'sessionId'), entryId: number(part.ref, 'entryId') },
        ...(optional(part, 'label') === undefined ? {} : { label: optional(part, 'label')! }),
      }
    }
    throw new Error('正文项只接受 text 或可回查记录引用 entry')
  })
}

function reasoning(value: unknown): NonNullable<Extract<CollaborationRequest, { action: 'consult' }>['reasoning']> {
  if (!object(value) || Object.keys(value).some(key => !['mode', 'level', 'budgetTokens'].includes(key))) throw new Error('reasoning 只接受独立思考设置')
  switch (value.mode) {
    case 'default': case 'off': return { mode: value.mode }
    case 'level': return { mode: 'level', level: required(value, 'level') }
    case 'budget': return { mode: 'budget', budgetTokens: number(value, 'budgetTokens') }
    default: throw new Error('reasoning.mode 无效')
  }
}
