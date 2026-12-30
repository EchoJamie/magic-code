/**
 * 2 件正交协作工具（MAGIC-19）：
 * - `agent`（仅 coordinator）：spawn / status / model / stop
 * - `board`（全员）：post / read / tasks（tasks 写操作仅限 coordinator）
 */
import {
  type AgentRequest,
  type BoardRequest,
  type BoardTask,
  type BoardTaskInput,
  type BoardTaskPatch,
  type BoardTaskStatus,
  type CollaborationClient,
  type CollabMember,
  type CollabModelInput,
  type CollaborationRequest,
  type EntryReference,
  type ModelChoice,
  type ReasoningSetting,
} from '@magic/protocol'
import { isValidMemberSlug } from '../collaboration/helpers.ts'
import { defineTool, type ToolDefinition } from './registry.ts'
import { agentFailedOutput } from './messages.ts'

export const AGENT_TOOL_NAMES = ['agent', 'board'] as const

export type AgentToolsOptions = {
  /** 是否注册 coordinator 专属的 `agent` 工具与 `board.tasks` 写权限；worker 必须为 false。 */
  readonly includeAgent?: boolean
  /** 兼容测试/配置：等同 `includeAgent === true`（默认 true）。 */
  readonly isCoordinator?: boolean
}

const VALID_CHOICES: readonly ModelChoice[] = ['cantrip', 'spell', 'arcane']
const VALID_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] as const
const VALID_TASK_STATUSES: readonly BoardTaskStatus[] = ['pending', 'in_progress', 'done']

function rejectUnknownKeys(args: Readonly<Record<string, unknown>>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(args).filter(k => !allowed.includes(k))
  if (unknown.length > 0) {
    throw new Error(`${label} 包含不支持的参数键：${unknown.join(', ')}（可用字段：${allowed.join(', ')}）`)
  }
}

function requiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`参数 ${key} 须为非空字符串`)
  }
  return value.trim()
}

function optionalString(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`参数 ${key} 须为非空字符串`)
  }
  return value.trim()
}

function optionalNullableString(args: Readonly<Record<string, unknown>>, key: string): string | null | undefined {
  const value = args[key]
  if (value === undefined || value === null) return value
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`参数 ${key} 须为非空字符串或 null`)
  }
  return value.trim()
}

function optionalBoolean(args: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 须为布尔值`)
  return value
}

function optionalNonNegativeInt(args: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`参数 ${key} 须为非负整数`)
  }
  return value
}

function optionalStringArray(args: Readonly<Record<string, unknown>>, key: string): readonly string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim() !== '')) {
    throw new Error(`参数 ${key} 须为非空字符串数组`)
  }
  return value.map(item => item.trim())
}

function parseReasoning(raw: unknown): ReasoningSetting {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('model.reasoning 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  rejectUnknownKeys(obj, ['mode', 'level', 'budgetTokens'], 'model.reasoning')
  if (obj.mode === 'default') {
    if (obj.level !== undefined || obj.budgetTokens !== undefined) throw new Error('model.reasoning mode=default 时不接受 level/budgetTokens')
    return { mode: 'default' }
  }
  if (obj.mode === 'off') {
    if (obj.level !== undefined || obj.budgetTokens !== undefined) throw new Error('model.reasoning mode=off 时不接受 level/budgetTokens')
    return { mode: 'off' }
  }
  if (obj.mode === 'level') {
    if (typeof obj.level !== 'string' || !(VALID_REASONING_LEVELS as readonly string[]).includes(obj.level)) {
      throw new Error(`model.reasoning.level 须为 ${VALID_REASONING_LEVELS.join(' / ')}`)
    }
    return { mode: 'level', level: obj.level as (typeof VALID_REASONING_LEVELS)[number] }
  }
  if (obj.mode === 'budget') {
    if (typeof obj.budgetTokens !== 'number' || !Number.isSafeInteger(obj.budgetTokens) || obj.budgetTokens <= 0) {
      throw new Error('model.reasoning.budgetTokens 须为正整数')
    }
    return { mode: 'budget', budgetTokens: obj.budgetTokens }
  }
  throw new Error('model.reasoning.mode 须为 default / off / level / budget')
}

function parseModelInput(raw: unknown, requireAtLeastOne = false): CollabModelInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('model 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  rejectUnknownKeys(obj, ['choice', 'reasoning'], 'model')
  let choice: ModelChoice | undefined
  if (obj.choice !== undefined) {
    if (typeof obj.choice !== 'string' || !(VALID_CHOICES as readonly string[]).includes(obj.choice)) {
      throw new Error('model.choice 须为 cantrip / spell / arcane')
    }
    choice = obj.choice as ModelChoice
  }
  const reasoning = obj.reasoning === undefined ? undefined : parseReasoning(obj.reasoning)
  if (requireAtLeastOne && choice === undefined && reasoning === undefined) {
    throw new Error('model 至少需指定 choice 或 reasoning')
  }
  return {
    ...(choice === undefined ? {} : { choice }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

function parseTaskStatus(raw: unknown): BoardTaskStatus {
  if (typeof raw !== 'string' || !(VALID_TASK_STATUSES as readonly string[]).includes(raw)) {
    throw new Error('任务 status 须为 pending / in_progress / done')
  }
  return raw as BoardTaskStatus
}

function parseTaskCreateItem(raw: unknown): BoardTaskInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('tasks 元素须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  rejectUnknownKeys(obj, ['id', 'title', 'dependsOn', 'owner', 'status', 'note'], 'tasks[]')
  const id = requiredString(obj, 'id')
  const title = requiredString(obj, 'title')
  const dependsOn = optionalStringArray(obj, 'dependsOn')
  const owner = optionalString(obj, 'owner')
  const status = obj.status === undefined ? undefined : parseTaskStatus(obj.status)
  const note = optionalString(obj, 'note')
  return {
    id,
    title,
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(owner === undefined ? {} : { owner }),
    ...(status === undefined ? {} : { status }),
    ...(note === undefined ? {} : { note }),
  }
}

function parseTaskUpdateItem(raw: unknown): BoardTaskPatch {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('task 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  rejectUnknownKeys(obj, ['id', 'title', 'dependsOn', 'owner', 'status', 'note'], 'task')
  const id = requiredString(obj, 'id')
  const title = optionalString(obj, 'title')
  const dependsOn = optionalStringArray(obj, 'dependsOn')
  const owner = optionalNullableString(obj, 'owner')
  const status = obj.status === undefined ? undefined : parseTaskStatus(obj.status)
  const note = optionalNullableString(obj, 'note')
  return {
    id,
    ...(title === undefined ? {} : { title }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(owner === undefined ? {} : { owner }),
    ...(status === undefined ? {} : { status }),
    ...(note === undefined ? {} : { note }),
  }
}

function parseAgentArgs(args: Readonly<Record<string, unknown>>): AgentRequest {
  const action = requiredString(args, 'action')
  if (action === 'spawn') {
    rejectUnknownKeys(args, ['action', 'name', 'brief', 'role', 'workspace', 'model', 'readonly', 'taskId'], 'agent(spawn)')
    const name = requiredString(args, 'name')
    if (!isValidMemberSlug(name)) {
      throw new Error(`成员 name「${name}」无效：需为小写字母或数字开头的短 slug（a-z0-9_-），且不能为 all 或 coordinator`)
    }
    const brief = requiredString(args, 'brief')
    const role = optionalString(args, 'role')
    const workspaceRaw = optionalString(args, 'workspace')
    if (workspaceRaw !== undefined && workspaceRaw !== 'inherit' && workspaceRaw !== 'worktree') {
      throw new Error('workspace 须为 inherit 或 worktree')
    }
    const workspace = workspaceRaw as 'inherit' | 'worktree' | undefined
    const model = args.model === undefined ? undefined : parseModelInput(args.model, false)
    const readonly = optionalBoolean(args, 'readonly')
    const taskId = optionalString(args, 'taskId')
    return {
      action: 'spawn',
      name,
      brief,
      ...(role === undefined ? {} : { role }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(model === undefined ? {} : { model }),
      ...(readonly === undefined ? {} : { readonly }),
      ...(taskId === undefined ? {} : { taskId }),
    }
  }
  if (action === 'status') {
    rejectUnknownKeys(args, ['action'], 'agent(status)')
    return { action: 'status' }
  }
  if (action === 'model') {
    rejectUnknownKeys(args, ['action', 'name', 'model'], 'agent(model)')
    const name = requiredString(args, 'name')
    if (name === 'all' || name === 'coordinator') {
      throw new Error('不能通过 agent(model) 切换 all 或 coordinator；只能切换 waiting 状态的 worker')
    }
    return {
      action: 'model',
      name,
      model: parseModelInput(args.model, true),
    }
  }
  if (action === 'stop') {
    rejectUnknownKeys(args, ['action', 'name'], 'agent(stop)')
    const name = optionalString(args, 'name')
    if (name === 'all' || name === 'coordinator') {
      throw new Error('停止全部运行中 worker 请省略 name；不能直接指定 all 或 coordinator')
    }
    return {
      action: 'stop',
      ...(name === undefined ? {} : { name }),
    }
  }
  throw new Error(`不支持的 agent action「${action}」：可用值为 spawn / status / model / stop`)
}

function parseBoardArgs(args: Readonly<Record<string, unknown>>, canWriteTasks: boolean): BoardRequest {
  const action = requiredString(args, 'action')
  if (action === 'post') {
    rejectUnknownKeys(args, ['action', 'content'], 'board(post)')
    return { action: 'post', content: requiredString(args, 'content') }
  }
  if (action === 'read') {
    rejectUnknownKeys(args, ['action', 'since'], 'board(read)')
    const since = optionalNonNegativeInt(args, 'since')
    return { action: 'read', ...(since === undefined ? {} : { since }) }
  }
  if (action === 'tasks') {
    if (!canWriteTasks) {
      throw new Error('仅协调者可修改 board_tasks；worker 请通过 board(action: "read") 读取当前任务快照')
    }
    rejectUnknownKeys(args, ['action', 'op', 'tasks', 'task'], 'board(tasks)')
    const op = requiredString(args, 'op')
    if (op === 'create') {
      rejectUnknownKeys(args, ['action', 'op', 'tasks'], 'board(tasks.create)')
      if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
        throw new Error('tasks.create 须提供非空 tasks 数组')
      }
      return { action: 'tasks', op: 'create', tasks: args.tasks.map(parseTaskCreateItem) }
    }
    if (op === 'update') {
      rejectUnknownKeys(args, ['action', 'op', 'task'], 'board(tasks.update)')
      return { action: 'tasks', op: 'update', task: parseTaskUpdateItem(args.task) }
    }
    if (op === 'clear') {
      rejectUnknownKeys(args, ['action', 'op'], 'board(tasks.clear)')
      return { action: 'tasks', op: 'clear' }
    }
    throw new Error(`不支持的 board tasks op「${op}」：可用值为 create / update / clear`)
  }
  throw new Error(`不支持的 board action「${action}」：可用值为 post / read / tasks`)
}

function formatRoster(members: readonly CollabMember[]): string {
  if (members.length === 0) return '名册为空。'
  return members.map(m => {
    const bits = [
      `@${m.name} (${m.state})`,
      ...(m.role ? [`role=${m.role}`] : []),
      ...(m.readonly ? ['readonly'] : []),
      ...(m.workspaceMode === 'worktree' ? [`worktree=${m.worktreePath ?? 'pending'}`] : []),
      ...(m.model ? [`model=${m.model.choice}:${m.model.provider}/${m.model.model}`] : []),
      ...(m.taskId ? [`task=${m.taskId}`] : []),
      `read=#${m.readSeq}`,
      `post=#${m.lastPostSeq}`,
      ...(m.lastError ? [`last_error=${m.lastError}`] : []),
    ]
    return `- ${bits.join(' · ')}`
  }).join('\n')
}

function formatTasks(tasks: readonly BoardTask[]): string {
  if (tasks.length === 0) return '（无任务）'
  const doneIds = new Set(tasks.filter(t => t.status === 'done').map(t => t.id))
  return tasks.map(t => {
    const blocked = t.status === 'pending' && t.dependsOn.some(d => !doneIds.has(d))
    const deps = t.dependsOn.length === 0 ? '' : ` deps=[${t.dependsOn.join(',')}]`
    const owner = t.owner ? ` @${t.owner}` : ''
    const note = t.note ? ` — ${t.note}` : ''
    const tag = blocked ? 'blocked' : t.status
    return `- [${tag}] ${t.id}: ${t.title}${owner}${deps}${note}`
  }).join('\n')
}

function formatResult(req: CollaborationRequest, value: unknown): string {
  if (req.domain === 'agent') {
    const v = value as Record<string, unknown> | undefined
    if (req.action === 'status' && v && Array.isArray(v.members)) {
      const members = v.members as readonly CollabMember[]
      const tasks = Array.isArray(v.tasks) ? v.tasks as readonly BoardTask[] : []
      return `成员名册（${members.length}）：\n${formatRoster(members)}\n\n看板任务：\n${formatTasks(tasks)}`
    }
    if (req.action === 'spawn' && v && typeof v === 'object') {
      const member = v.member as CollabMember | undefined
      const msg = v.message as { readonly seq?: number } | undefined
      const seq = (v.seq as number | undefined) ?? msg?.seq
      if (member) {
        return `已启动 @${member.name}（session=${member.sessionId}，${member.workspaceMode}${member.worktreePath ? `:${member.worktreePath}` : ''}${member.readonly ? '，readonly' : ''}），首帖已自动发布到 Board #${seq ?? '?'}。`
      }
    }
    if (req.action === 'model' && v && typeof v === 'object') {
      const member = v.member as CollabMember | undefined
      if (member?.model) {
        return `已将 @${member.name}（waiting）在位切换模型为 ${member.model.choice}:${member.model.provider}/${member.model.model}，保留完整会话上下文。`
      }
    }
    if (req.action === 'stop' && v && typeof v === 'object') {
      const stopped = Array.isArray(v.stopped) ? (v.stopped as readonly CollabMember[]) : []
      const worktrees = stopped.filter(m => m.worktreePath).map(m => `@${m.name}: ${m.worktreePath}`)
      const wtNote = worktrees.length === 0 ? '' : `\n保留的 worktree（未隐式删除）：${worktrees.join('；')}`
      return `已停止 ${stopped.length} 个 worker（${stopped.map(m => `@${m.name}`).join(', ') || '无运行中 worker'}）。${wtNote}`
    }
  }
  if (req.domain === 'board') {
    const v = value as Record<string, unknown> | undefined
    if (req.action === 'post' && v && typeof v === 'object') {
      const msg = v.message as { readonly seq?: number; readonly mentions?: readonly string[] } | undefined
      const delivered = Array.isArray(v.woken) ? (v.woken as readonly string[]) : []
      return `已发布 Board #${msg?.seq ?? '?'}` +
        (msg?.mentions && msg.mentions.length > 0 ? `（@mention: ${msg.mentions.map(m => `@${m}`).join(', ')}）` : '（未 @ 特定成员，不唤醒休眠成员）') +
        (delivered.length > 0 ? `；已投递/唤醒：${delivered.map(n => `@${n}`).join(', ')}` : '')
    }
    if (req.action === 'read' && v && typeof v === 'object') {
      const messages = Array.isArray(v.messages) ? (v.messages as readonly { seq: number; sender: string; content: string }[]) : []
      const tasks = Array.isArray(v.tasks) ? (v.tasks as readonly BoardTask[]) : []
      const msgText = messages.length === 0
        ? '（无新消息）'
        : messages.map(m => `#${m.seq} @${m.sender}: ${m.content}`).join('\n')
      return `Board 消息（${messages.length} 条）：\n${msgText}\n\n当前任务快照：\n${formatTasks(tasks)}`
    }
    if (req.action === 'tasks' && v && Array.isArray(v.tasks)) {
      return `任务看板已更新（${v.tasks.length} 项）：\n${formatTasks(v.tasks as readonly BoardTask[])}`
    }
  }
  return JSON.stringify(value ?? null)
}

export function defineAgentTools(
  client: CollaborationClient,
  options?: AgentToolsOptions,
): readonly ToolDefinition[] {
  const canCoord = options?.isCoordinator ?? options?.includeAgent ?? true

  const invoke = async (req: CollaborationRequest, entry?: EntryReference) => {
    const payload: CollaborationRequest = entry === undefined ? req : { ...req, generatedFrom: entry }
    const reply = await client.request(payload)
    if (!reply.ok) {
      return { ok: false as const, output: agentFailedOutput(reply.reason) }
    }
    return { ok: true as const, output: formatResult(req, reply.value) }
  }

  const boardTool = defineTool({
    spec: {
      name: 'board',
      summary: canCoord
        ? '共享协作留言板与轻量 DAG 任务看板：post 发帖（支持 @name/@coordinator/@all 唤醒与 #seq 引用，按 [checkpoint]/[done] 约定同步进度）；read 按 since:seq 增量读取消息并附带当前任务快照；tasks（仅协调者可写）创建/更新/清空轻量任务。'
        : '共享协作留言板（只读看板＋发帖）：post 向协调者或成员发帖（支持 @coordinator/@name/@all 唤醒与 #seq 引用，推荐 [checkpoint] 与 [done] 标识）；read 按 since:seq 增量读取消息并获取当前任务快照。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['post', 'read', 'tasks'] },
          content: { type: 'string', description: 'action=post 时的正文；系统错误请勿发帖，由运行时独立状态上报' },
          since: { type: 'integer', description: 'action=read 时的起始 seq（仅返回 seq > since；缺省读未读游标）' },
          ...(canCoord ? {
            op: { type: 'string', enum: ['create', 'update', 'clear'] },
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  dependsOn: { type: 'array', items: { type: 'string' } },
                  owner: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
                  note: { type: 'string' },
                },
                required: ['id', 'title'],
                additionalProperties: false,
              },
            },
            task: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                dependsOn: { type: 'array', items: { type: 'string' } },
                owner: { type: ['string', 'null'] },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
                note: { type: ['string', 'null'] },
              },
              required: ['id'],
              additionalProperties: false,
            },
          } : {}),
        },
        required: ['action'],
        additionalProperties: false,
      },
      danger: { level: 'light' },
    },
    access: { readonlyWorker: true },
    prepare: args => parseBoardArgs(args, canCoord),
    run: (parsed, options) => invoke({ domain: 'board', ...parsed }, options.entry),
  })

  if (!canCoord) return [boardTool]

  const agentTool = defineTool({
    spec: {
      name: 'agent',
      summary:
        '管理协作 worker（仅协调者可用，两层扁平结构）：spawn 创建唯一短 slug 成员（自动发 @<name> <brief> 上板，可绑定配置 agentRoles 的 role、workspace:inherit|worktree 隔离工作树、model 档位、readonly 只读与 taskId；省略 model 时默认继承协调者当前模型，也可按任务需要显式指定 cantrip/spell/arcane）；status 查名册/游标/worktree 与系统 last_error；model 为 waiting 成员在位切模型保留上下文；stop 停止指定或全部运行中 worker（不隐式删未合入 worktree）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['spawn', 'status', 'model', 'stop'] },
          name: { type: 'string', description: 'worker 短 slug（不得为 all 或 coordinator）；stop 缺省表示停止全部运行中 worker' },
          brief: { type: 'string', description: 'action=spawn 时必传的自包含任务交代，自动作为 @<name> <brief> 发布到 Board' },
          role: { type: 'string', description: '可选，复用用户配置的 agentRoles 名称' },
          workspace: { type: 'string', enum: ['inherit', 'worktree'], description: 'inherit 共享工作区（只读或低冲突），worktree 分配独立 git worktree' },
          model: {
            type: 'object',
            description: '可选；省略时按 role.model → 协调者当前模型继承，也可按任务复杂度显式指定 cantrip / spell / arcane 及 reasoning',
            properties: {
              choice: { type: 'string', enum: ['cantrip', 'spell', 'arcane'] },
              reasoning: {
                type: 'object',
                properties: {
                  mode: { type: 'string', enum: ['default', 'off', 'level', 'budget'] },
                  level: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] },
                  budgetTokens: { type: 'integer' },
                },
                required: ['mode'],
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
          readonly: { type: 'boolean', description: 'true 时仅授予只读工具 + board（覆盖调研与独立核验）' },
          taskId: { type: 'string', description: '可选，绑定到看板任务 id 作为 owner' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      danger: { level: 'light' },
    },
    access: { coordinatorOnly: true },
    prepare: parseAgentArgs,
    run: (parsed, options) => invoke({ domain: 'agent', ...parsed }, options.entry),
  })

  return [agentTool, boardTool]
}
