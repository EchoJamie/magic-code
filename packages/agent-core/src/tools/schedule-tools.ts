/**
 * 受控 `schedule` 委派工具（单工具 · 主会话/协调者专属）。
 *
 * 读写分离：
 * - `list` / `inspect`：只读查询调度定义与最近运行记录；
 * - `create` / `update` / `pause` / `resume` / `delete`：委托给宿主 `ScheduleToolHost.mutate`，
 *   由宿主弹出显式用户确认卡；用户取消或处于只读/定时运行上下文时零副作用返回。
 */

import type {
  ModelChoice,
  ModelSwitchRequest,
  ReasoningSetting,
  ScheduleExecutorReply,
  ScheduleExecutorRequest,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTrigger,
} from '@magic/protocol'
import { defineTool, type ToolDefinition, type ToolRunResult } from './registry.ts'
import { reasonOf, refused } from './toolkit.ts'

export const SCHEDULE_TOOL_NAME = 'schedule'
export const SCHEDULE_TOOL_NAMES: readonly string[] = [SCHEDULE_TOOL_NAME]

export type ScheduleToolMutation = ScheduleExecutorRequest

export type ScheduleToolMutationResult = ScheduleExecutorReply

export type ScheduleToolInspection = {
  readonly schedule: ScheduleRecord
  readonly runs: readonly ScheduleRunRecord[]
}

/** 由宿主装配注入；写操作必须先经过用户显式确认卡。 */
export type ScheduleToolHost = {
  list(query?: { readonly workspace?: string }): Promise<readonly ScheduleRecord[]> | readonly ScheduleRecord[]
  inspect(id: string): Promise<ScheduleToolInspection | undefined> | ScheduleToolInspection | undefined
  mutate(
    request: ScheduleToolMutation,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<ScheduleToolMutationResult>
}

export type ScheduleToolOptions = {
  /** false 时禁用所有写操作（如在 `origin === 'schedule'` 的无人值守会话内防递归自调度）。 */
  readonly writable?: boolean
  /** `create` 省略 `workspace` 时采用的默认工作区路径。 */
  readonly defaultWorkspace?: string
}

type ScheduleCall =
  | { readonly action: 'list'; readonly workspace?: string }
  | { readonly action: 'inspect'; readonly id: string }
  | ScheduleToolMutation

const WRITE_ACTIONS = new Set(['create', 'update', 'pause', 'resume', 'delete'])

const MIN_INTERVAL_MS = 1_000
const VALID_CHOICES: readonly ModelChoice[] = ['cantrip', 'spell', 'arcane']
const VALID_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] as const

const MODEL_SCHEMA = {
  type: 'object',
  description:
    '可选；指定定时任务运行使用的模型档位（choice: cantrip / spell / arcane）与思考设置（reasoning）。create 省略时默认继承当前主会话模型并在确认卡上标出；update 省略时保留原模型设置。',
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
} as const

const TRIGGER_SCHEMA = {
  type: 'object',
  description:
    '触发规则：{kind:"once",runAt:epochMs} | {kind:"interval",everyMs:ms(>=1000)} | {kind:"cron",expr:"5字段cron",timezone:"IANA时区"}',
  properties: {
    kind: { type: 'string', enum: ['once', 'interval', 'cron'] },
    runAt: { type: 'integer', description: 'once 触发时间（epoch 毫秒）' },
    everyMs: { type: 'integer', description: 'interval 固定间隔（毫秒，>= 1000）' },
    expr: { type: 'string', description: 'cron 标准 5 字段表达式（分 时 日 月 周）' },
    timezone: { type: 'string', description: 'cron 使用的 IANA 时区，例如 Asia/Shanghai 或 UTC' },
  },
  required: ['kind'],
  additionalProperties: false,
} as const

const WRITABLE_PARAMETERS = {
  type: 'object',
  description:
    '查询或申请变更定时任务。list/inspect 为只读；create/update/pause/resume/delete 属于写操作，必须先经用户显式确认卡确认后才会生效，取消不会产生任何副作用。',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'inspect', 'create', 'update', 'pause', 'resume', 'delete'],
      description: '动作：list / inspect 只读；其余写操作须经用户显式确认',
    },
    id: { type: 'string', description: 'inspect/update/pause/resume/delete 目标调度 id' },
    title: { type: 'string', description: 'create/update 任务标题' },
    workspace: { type: 'string', description: '任务绑定的工作区绝对路径（list 时可作筛选条件）' },
    prompt: { type: 'string', description: 'create/update 触发时投递给独立会话的任务说明' },
    trigger: TRIGGER_SCHEMA,
    model: MODEL_SCHEMA,
  },
  required: ['action'],
  additionalProperties: false,
} as const

const READONLY_PARAMETERS = {
  type: 'object',
  description: '只读查询定时任务与最近运行记录。当前运行上下文禁止创建、修改、暂停、恢复或删除定时任务。',
  properties: {
    action: { type: 'string', enum: ['list', 'inspect'], description: '只读动作：list / inspect' },
    id: { type: 'string', description: 'inspect 目标调度 id' },
    workspace: { type: 'string', description: 'list 时可选的工作区筛选条件' },
  },
  required: ['action'],
  additionalProperties: false,
} as const

function rejectUnknownKeys(args: Readonly<Record<string, unknown>>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key))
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

function parseTrigger(raw: unknown): ScheduleTrigger {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('trigger 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  const kind = obj.kind
  if (kind === 'once') {
    rejectUnknownKeys(obj, ['kind', 'runAt'], 'trigger(once)')
    const runAt = obj.runAt
    if (typeof runAt !== 'number' || !Number.isSafeInteger(runAt) || runAt <= 0) {
      throw new Error('trigger.runAt 须为正整数 epoch 毫秒时间戳')
    }
    return { kind: 'once', runAt }
  }
  if (kind === 'interval') {
    rejectUnknownKeys(obj, ['kind', 'everyMs'], 'trigger(interval)')
    const everyMs = obj.everyMs
    if (typeof everyMs !== 'number' || !Number.isSafeInteger(everyMs) || everyMs < MIN_INTERVAL_MS) {
      throw new Error(`trigger.everyMs 须为不小于 ${MIN_INTERVAL_MS} 的整数毫秒数`)
    }
    return { kind: 'interval', everyMs }
  }
  if (kind === 'cron') {
    rejectUnknownKeys(obj, ['kind', 'expr', 'timezone'], 'trigger(cron)')
    const expr = requiredString(obj, 'expr')
    if (expr.split(/\s+/).length !== 5) {
      throw new Error('trigger.expr 须为标准 5 字段 cron 表达式（分 时 日 月 周）')
    }
    const timezone = requiredString(obj, 'timezone')
    return { kind: 'cron', expr, timezone }
  }
  throw new Error('trigger.kind 须为 once / interval / cron')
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
    if (obj.budgetTokens !== undefined) throw new Error('model.reasoning mode=level 时不接受 budgetTokens')
    if (typeof obj.level !== 'string' || !(VALID_REASONING_LEVELS as readonly string[]).includes(obj.level)) {
      throw new Error(`model.reasoning.level 须为 ${VALID_REASONING_LEVELS.join(' / ')}`)
    }
    return { mode: 'level', level: obj.level as (typeof VALID_REASONING_LEVELS)[number] }
  }
  if (obj.mode === 'budget') {
    if (obj.level !== undefined) throw new Error('model.reasoning mode=budget 时不接受 level')
    if (typeof obj.budgetTokens !== 'number' || !Number.isSafeInteger(obj.budgetTokens) || obj.budgetTokens <= 0) {
      throw new Error('model.reasoning.budgetTokens 须为正整数')
    }
    return { mode: 'budget', budgetTokens: obj.budgetTokens }
  }
  throw new Error('model.reasoning.mode 须为 default / off / level / budget')
}

function parseModelRequest(raw: unknown): ModelSwitchRequest {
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
  if (choice === undefined && reasoning === undefined) {
    throw new Error('model 至少需指定 choice 或 reasoning')
  }
  return {
    ...(choice === undefined ? {} : { choice }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

function parseScheduleArgs(
  args: Readonly<Record<string, unknown>>,
  writable: boolean,
  defaultWorkspace: string | undefined,
): ScheduleCall {
  const action = requiredString(args, 'action')
  if (action === 'list') {
    rejectUnknownKeys(args, ['action', 'workspace'], 'schedule(list)')
    const workspace = optionalString(args, 'workspace')
    return workspace === undefined ? { action: 'list' } : { action: 'list', workspace }
  }
  if (action === 'inspect') {
    rejectUnknownKeys(args, ['action', 'id'], 'schedule(inspect)')
    return { action: 'inspect', id: requiredString(args, 'id') }
  }
  if (!WRITE_ACTIONS.has(action)) {
    throw new Error(`不支持的 schedule action「${action}」：可用值为 list / inspect / create / update / pause / resume / delete`)
  }
  if (!writable) {
    throw new Error(`当前运行上下文禁止定时任务写操作（${action}），仅允许 list / inspect`)
  }
  if (action === 'create') {
    rejectUnknownKeys(args, ['action', 'title', 'workspace', 'prompt', 'trigger', 'model'], 'schedule(create)')
    const title = requiredString(args, 'title')
    const workspace = optionalString(args, 'workspace') ?? defaultWorkspace?.trim()
    if (!workspace) {
      throw new Error('schedule(create) 须提供非空 workspace 路径')
    }
    const prompt = requiredString(args, 'prompt')
    const trigger = parseTrigger(args.trigger)
    const model = args.model === undefined ? undefined : parseModelRequest(args.model)
    return {
      action: 'create',
      title,
      workspace,
      prompt,
      trigger,
      ...(model === undefined ? {} : { model }),
    }
  }
  if (action === 'update') {
    rejectUnknownKeys(args, ['action', 'id', 'title', 'workspace', 'prompt', 'trigger', 'model'], 'schedule(update)')
    const id = requiredString(args, 'id')
    const title = optionalString(args, 'title')
    const workspace = optionalString(args, 'workspace')
    const prompt = optionalString(args, 'prompt')
    const trigger = args.trigger === undefined ? undefined : parseTrigger(args.trigger)
    const model = args.model === undefined ? undefined : parseModelRequest(args.model)
    if (title === undefined && workspace === undefined && prompt === undefined && trigger === undefined && model === undefined) {
      throw new Error('schedule(update) 至少需提供 title / workspace / prompt / trigger / model 之一')
    }
    return {
      action: 'update',
      id,
      ...(title === undefined ? {} : { title }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(trigger === undefined ? {} : { trigger }),
      ...(model === undefined ? {} : { model }),
    }
  }
  rejectUnknownKeys(args, ['action', 'id'], `schedule(${action})`)
  return { action: action as 'pause' | 'resume' | 'delete', id: requiredString(args, 'id') }
}

function formatTrigger(trigger: ScheduleTrigger): string {
  if (trigger.kind === 'once') return `once@${new Date(trigger.runAt).toISOString()}`
  if (trigger.kind === 'interval') return `interval:${trigger.everyMs}ms`
  return `cron "${trigger.expr}" (${trigger.timezone})`
}

function formatTime(at: number | null): string {
  return at === null ? '无' : new Date(at).toISOString()
}

function formatModelRequest(model: ModelSwitchRequest): string {
  const parts: string[] = []
  if (model.choice !== undefined) parts.push(model.choice)
  if (model.reasoning !== undefined && model.reasoning.mode !== 'default') {
    if (model.reasoning.mode === 'off') parts.push('reasoning=off')
    else if (model.reasoning.mode === 'level') parts.push(`reasoning=${model.reasoning.level}`)
    else if (model.reasoning.mode === 'budget') parts.push(`reasoning=budget:${model.reasoning.budgetTokens}`)
  }
  return parts.join(':')
}

function formatScheduleLine(schedule: ScheduleRecord): string {
  const modelText = schedule.model === undefined ? undefined : formatModelRequest(schedule.model)
  const bits = [
    `${schedule.id} · ${schedule.title}`,
    `status=${schedule.status}`,
    `trigger=${formatTrigger(schedule.trigger)}`,
    ...(modelText ? [`model=${modelText}`] : []),
    `next=${formatTime(schedule.nextRunAt)}`,
    `workspace=${schedule.workspace}`,
    ...(schedule.consecutiveFailures > 0 ? [`failures=${schedule.consecutiveFailures}`] : []),
    ...(schedule.lastRunOutcome === null ? [] : [`last=${schedule.lastRunOutcome}@${formatTime(schedule.lastRunAt)}`]),
  ]
  return `- ${bits.join(' · ')}`
}

function formatRunLine(run: ScheduleRunRecord): string {
  const summary = run.summary ?? run.error
  const modelBits = [run.modelChoice, run.modelProvider && run.modelName ? `${run.modelProvider}/${run.modelName}` : run.modelName].filter(Boolean)
  return [
    `- ${run.id}`,
    `outcome=${run.outcome}`,
    `inbox=${run.inboxStatus}`,
    `scheduled=${formatTime(run.scheduledFor)}`,
    `session=${run.sessionId}`,
    ...(modelBits.length > 0 ? [`model=${modelBits.join(':')}`] : []),
    ...(summary ? [`summary=${summary}`] : []),
  ].join(' · ')
}

function formatMutationSuccess(call: ScheduleToolMutation, result: Extract<ScheduleToolMutationResult, { readonly ok: true }>): string {
  if (result.note) return result.note
  if (call.action === 'delete') {
    return `用户已确认并删除定时任务 ${result.deletedId ?? call.id}。`
  }
  if (result.schedule !== undefined) {
    const label =
      call.action === 'create' ? '创建'
        : call.action === 'update' ? '更新'
          : call.action === 'pause' ? '暂停'
            : '恢复'
    return `用户已确认并${label}定时任务：\n${formatScheduleLine(result.schedule)}`
  }
  return `用户已确认执行 schedule(${call.action})。`
}

export function defineScheduleTool(
  host: ScheduleToolHost,
  options?: ScheduleToolOptions,
): ToolDefinition {
  const writable = options?.writable !== false
  const defaultWorkspace = options?.defaultWorkspace

  return defineTool({
    spec: {
      name: SCHEDULE_TOOL_NAME,
      summary: writable
        ? '管理定时任务（单工具受控委派）：list/inspect 只读查询；create/update/pause/resume/delete 属于写操作，必须先经用户显式确认卡确认后才会生效（取消无副作用）。'
        : '查询定时任务与最近运行记录（只读：list/inspect）。当前上下文禁止创建、修改、暂停、恢复或删除定时任务。',
      parameters: writable ? WRITABLE_PARAMETERS : READONLY_PARAMETERS,
      danger: { level: 'light' },
      ...(writable ? {} : { readOnly: true }),
    },
    access: { coordinatorOnly: true },
    prepare: (args) => parseScheduleArgs(args, writable, defaultWorkspace),
    async run(call, ctx): Promise<ToolRunResult> {
      try {
        if (call.action === 'list') {
          const items = await host.list(call.workspace === undefined ? undefined : { workspace: call.workspace })
          if (items.length === 0) return { ok: true, output: '当前没有定时任务。' }
          return {
            ok: true,
            output: `定时任务（${items.length}）：\n${items.map(formatScheduleLine).join('\n')}`,
          }
        }
        if (call.action === 'inspect') {
          const detail = await host.inspect(call.id)
          if (detail === undefined) return refused(`未找到定时任务：${call.id}`)
          const { schedule, runs } = detail
          const runsBlock = runs.length === 0
            ? '（暂无运行记录）'
            : runs.map(formatRunLine).join('\n')
          return {
            ok: true,
            output: [
              formatScheduleLine(schedule),
              `prompt: ${schedule.prompt}`,
              ...(schedule.lastRunSummary === null ? [] : [`lastSummary: ${schedule.lastRunSummary}`]),
              `最近运行（${runs.length}）：`,
              runsBlock,
            ].join('\n'),
          }
        }
        const result = await host.mutate(call, { ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) })
        if (!result.ok) {
          return refused(result.cancelled ? `已取消定时任务变更：${result.reason}` : `定时任务变更未执行：${result.reason}`)
        }
        return { ok: true, output: formatMutationSuccess(call, result) }
      } catch (error) {
        return refused(`定时任务操作失败：${reasonOf(error)}`)
      }
    },
  })
}
