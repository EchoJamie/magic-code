/**
 * 定时任务提示词构造、变更确认问句组装与工作区/文本格式化辅助。
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  ChoiceInputQuestion,
  ModelChoice,
  ModelSwitchRequest,
  ScheduleRecord,
} from '@magic/protocol'
import { computeNextRunAt, formatScheduleCadence } from '../../data/index.ts'
import type { ConfirmModelNote, ScheduleMutationPayload } from './scheduler-types.ts'

export const SCHEDULE_CONFIRM_TITLE_PREFIX = '确认定时任务：'
const PRIOR_SUMMARY_MAX_CHARS = 160
const PROMPT_PREVIEW_MAX_CHARS = 200

/** 归一化工作区路径，保证 `/a/b`、`/a/b/` 与符号链接别名落入同一串行队列。 */
export function normalizeScheduleWorkspace(workspace: string): string {
  const trimmed = workspace.trim()
  if (trimmed === '') throw new Error('工作区路径不能为空')
  const resolved = resolve(trimmed)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function clipText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (normalized === '') return ''
  const chars = [...normalized]
  if (chars.length <= maxChars) return normalized
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export function formatShortTime(epochMs: number): string {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(epochMs)
}

/** 在用户提示头部轻量注入 3–5 行上次运行元摘要，不改静态系统提示前缀以保护缓存命中。 */
export function buildScheduledPrompt(schedule: ScheduleRecord): string {
  if (schedule.lastRunAt === null || schedule.lastRunOutcome === null) {
    return schedule.prompt
  }
  const outcomeLabel =
    schedule.lastRunOutcome === 'succeeded'
      ? '成功'
      : schedule.lastRunOutcome === 'failed'
        ? '失败'
        : '中断'
  const summaryText = schedule.lastRunSummary
    ? clipText(schedule.lastRunSummary.replace(/\s+/g, ' '), PRIOR_SUMMARY_MAX_CHARS)
    : '无'
  return [
    '[上次运行摘要]',
    `- 时间：${formatShortTime(schedule.lastRunAt)}`,
    `- 结果：${outcomeLabel}`,
    `- 摘要：${summaryText}`,
    '',
    schedule.prompt,
  ].join('\n')
}

const tierLabelOf = (choice: ModelChoice): string => choice[0]!.toUpperCase() + choice.slice(1)

export function formatModelSwitchLabel(model: ModelSwitchRequest | undefined): string {
  if (model === undefined || model.choice === undefined) return '跟随默认档位'
  const base = tierLabelOf(model.choice)
  const reasoning = model.reasoning
  if (reasoning === undefined || reasoning.mode === 'default') return base
  if (reasoning.mode === 'off') return `${base} · 思考 off`
  if (reasoning.mode === 'level') return `${base} · 思考 ${reasoning.level}`
  return `${base} · 思考 budget:${reasoning.budgetTokens}`
}

function buildCreateConfirmation(
  requestId: string,
  session: string,
  request: Extract<ScheduleMutationPayload, { readonly action: 'create' }>,
  nowMs: number,
  modelNote?: ConfirmModelNote,
): ChoiceInputQuestion {
  const nextRun = computeNextRunAt(request.trigger, nowMs)
  const originLabel = modelNote?.origin === 'inherited'
    ? '继承当前会话'
    : modelNote?.origin === 'explicit'
      ? '显式指定'
      : '默认档位'
  return {
    kind: 'choice-input',
    requestId,
    session,
    title: `${SCHEDULE_CONFIRM_TITLE_PREFIX}创建`,
    summary: [
      `标题：${request.title.trim()}`,
      `工作区：${normalizeScheduleWorkspace(request.workspace)}`,
      `模型：${formatModelSwitchLabel(modelNote?.model ?? request.model)}（${originLabel}）`,
      `频率：${formatScheduleCadence(request.trigger)}`,
      `下次触发：${nextRun === null ? '无' : formatShortTime(nextRun)}`,
      `任务内容：${clipText(request.prompt.replace(/\s+/g, ' '), PROMPT_PREVIEW_MAX_CHARS)}`,
    ],
    approveLabel: '确认执行',
    feedbackLabel: '取消 / 调整',
  }
}

function buildUpdateConfirmation(
  requestId: string,
  session: string,
  request: Extract<ScheduleMutationPayload, { readonly action: 'update' }>,
  existing: ScheduleRecord | undefined,
  nowMs: number,
  modelNote?: ConfirmModelNote,
): ChoiceInputQuestion {
  const targetTitle = request.title?.trim() ?? existing?.title ?? request.id
  const targetWorkspace = request.workspace !== undefined
    ? normalizeScheduleWorkspace(request.workspace)
    : existing?.workspace ?? '（未变更）'
  const targetTrigger = request.trigger ?? existing?.trigger
  const nextRun = targetTrigger === undefined ? null : computeNextRunAt(targetTrigger, nowMs)
  const targetPrompt = request.prompt ?? existing?.prompt ?? ''
  const modelLine = modelNote?.origin === 'explicit'
    ? `模型：${formatModelSwitchLabel(modelNote.model ?? request.model)}（显式指定）`
    : `模型：${formatModelSwitchLabel(existing?.model)}（未变更）`
  return {
    kind: 'choice-input',
    requestId,
    session,
    title: `${SCHEDULE_CONFIRM_TITLE_PREFIX}更新`,
    summary: [
      `标题：${targetTitle}`,
      `工作区：${targetWorkspace}`,
      modelLine,
      `频率：${targetTrigger === undefined ? '（未变更）' : formatScheduleCadence(targetTrigger)}`,
      `下次触发：${nextRun === null ? '无' : formatShortTime(nextRun)}`,
      `任务内容：${clipText(targetPrompt.replace(/\s+/g, ' '), PROMPT_PREVIEW_MAX_CHARS)}`,
    ],
    approveLabel: '确认执行',
    feedbackLabel: '取消 / 调整',
  }
}

function buildLifecycleConfirmation(
  requestId: string,
  session: string,
  request: Extract<ScheduleMutationPayload, { readonly action: 'pause' | 'resume' | 'delete' }>,
  existing: ScheduleRecord | undefined,
  nowMs: number,
): ChoiceInputQuestion {
  const actionLabel = request.action === 'pause' ? '暂停' : request.action === 'resume' ? '恢复' : '删除'
  const nextRun = request.action === 'resume' && existing !== undefined
    ? computeNextRunAt(existing.trigger, nowMs)
    : existing?.nextRunAt ?? null
  return {
    kind: 'choice-input',
    requestId,
    session,
    title: `${SCHEDULE_CONFIRM_TITLE_PREFIX}${actionLabel}`,
    summary: [
      `标题：${existing?.title ?? request.id}`,
      `工作区：${existing?.workspace ?? '（未知）'}`,
      ...(existing === undefined ? [] : [`模型：${formatModelSwitchLabel(existing.model)}`]),
      `频率：${existing === undefined ? '（未知）' : formatScheduleCadence(existing.trigger)}`,
      `下次触发：${request.action === 'resume' ? (nextRun === null ? '无' : formatShortTime(nextRun)) : '无'}`,
      ...(existing === undefined
        ? []
        : [`任务内容：${clipText(existing.prompt.replace(/\s+/g, ' '), PROMPT_PREVIEW_MAX_CHARS)}`]),
    ],
    approveLabel: '确认执行',
    feedbackLabel: '取消 / 调整',
  }
}

export function buildConfirmationQuestion(
  requestId: string,
  session: string,
  request: ScheduleMutationPayload,
  existing: ScheduleRecord | undefined,
  nowMs: number,
  modelNote?: ConfirmModelNote,
): ChoiceInputQuestion {
  if (request.action === 'create') {
    return buildCreateConfirmation(requestId, session, request, nowMs, modelNote)
  }
  if (request.action === 'update') {
    return buildUpdateConfirmation(requestId, session, request, existing, nowMs, modelNote)
  }
  return buildLifecycleConfirmation(requestId, session, request, existing, nowMs)
}
