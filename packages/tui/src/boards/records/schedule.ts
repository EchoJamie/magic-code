/**
 * `/schedule` 双视图（收件箱 / 定时任务 / 单任务运行历史）的纯格式化与面板行构建器。
 */
import type {
  ModelChoice,
  ModelSwitchRequest,
  ScheduleRecord,
  ScheduleRunOutcome,
  ScheduleRunRecord,
  ScheduleStatus,
  ScheduleTrigger,
} from '@magic/protocol'
import { sanitizeForDisplay } from '@magic/protocol'
import type { Picker, PickerRow } from '../../view.ts'

export type ScheduleTab = 'inbox' | 'schedules'
export type ScheduleInboxFilter = 'unread' | 'archived'

const SUMMARY_PREVIEW_MAX = 64

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地紧凑时间戳（`YYYY-MM-DD HH:mm`）；`null` 时显示占位符 `—`。 */
export function formatScheduleTime(at: number | null): string {
  if (at === null || !Number.isFinite(at)) return '—'
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function truncateCodePoints(text: string, maxLen: number): string {
  const points = [...text]
  if (points.length <= maxLen) return text
  return `${points.slice(0, Math.max(0, maxLen - 1)).join('')}…`
}

/** 将触发规则格式化为可读频率描述。 */
export function formatScheduleCadence(trigger: ScheduleTrigger): string {
  if (trigger.kind === 'once') {
    return `单次 ${formatScheduleTime(trigger.runAt)}`
  }
  if (trigger.kind === 'interval') {
    const ms = trigger.everyMs
    if (ms % 86_400_000 === 0) return `每 ${ms / 86_400_000} 天`
    if (ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`
    if (ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`
    if (ms % 1_000 === 0) return `每 ${ms / 1_000} 秒`
    return `每 ${ms}ms`
  }
  return `Cron ${sanitizeForDisplay(trigger.expr)} (${sanitizeForDisplay(trigger.timezone)})`
}

export function workspaceBaseName(workspace: string): string {
  const trimmed = workspace.replace(/\/+$/u, '')
  const base = trimmed.split('/').filter(Boolean).at(-1)
  return sanitizeForDisplay(base ?? workspace)
}

function previewText(text: string | null | undefined, maxLen = SUMMARY_PREVIEW_MAX): string {
  if (!text) return ''
  const oneLine = sanitizeForDisplay(text).replace(/\s+/gu, ' ').trim()
  return truncateCodePoints(oneLine, maxLen)
}

export function scheduleStatusMeta(status: ScheduleStatus): {
  readonly label: string
  readonly mark: string
  readonly tone: NonNullable<PickerRow['tone']>
} {
  switch (status) {
    case 'active':
      return { label: 'active', mark: '●', tone: 'run' }
    case 'paused':
      return { label: 'paused', mark: '◐', tone: 'wait' }
    case 'completed':
      return { label: 'completed', mark: '✓', tone: 'idle' }
    case 'faulted':
      return { label: 'faulted', mark: '!', tone: 'danger' }
  }
}

export function scheduleOutcomeMeta(outcome: ScheduleRunOutcome): {
  readonly label: string
  readonly mark: string
  readonly tone: NonNullable<PickerRow['tone']>
} {
  switch (outcome) {
    case 'running':
      return { label: '运行中', mark: '●', tone: 'run' }
    case 'succeeded':
      return { label: '成功', mark: '✓', tone: 'idle' }
    case 'failed':
      return { label: '失败', mark: '!', tone: 'danger' }
    case 'interrupted':
      return { label: '中断', mark: '◐', tone: 'wait' }
  }
}

export function scheduleTabs(active: ScheduleTab, unreadCount: number): NonNullable<Picker['tabs']> {
  const inboxLabel = unreadCount > 0 ? `收件箱 (${unreadCount})` : '收件箱'
  return [
    { label: inboxLabel, active: active === 'inbox' },
    { label: '定时任务', active: active === 'schedules' },
  ]
}

function scheduleTitleOf(schedules: readonly ScheduleRecord[], scheduleId: string): string {
  return schedules.find((one) => one.id === scheduleId)?.title ?? scheduleId
}

function formatTierLabel(choice: ModelChoice): string {
  return choice[0]!.toUpperCase() + choice.slice(1)
}

function formatScheduleModel(model: ModelSwitchRequest | undefined): string {
  if (model === undefined || model.choice === undefined) return '跟随默认档位'
  const base = formatTierLabel(model.choice)
  const r = model.reasoning
  if (r === undefined || r.mode === 'default') return base
  if (r.mode === 'off') return `${base} · off`
  if (r.mode === 'level') return `${base} · ${sanitizeForDisplay(r.level)}`
  return `${base} · budget:${r.budgetTokens}`
}

function formatRunModel(run: ScheduleRunRecord): string | undefined {
  const tier = run.modelChoice === undefined ? undefined : formatTierLabel(run.modelChoice)
  const name = run.modelName ? sanitizeForDisplay(run.modelName) : undefined
  if (tier && name) return `${tier} · ${name}`
  return tier ?? name
}

function runRowOf(
  run: ScheduleRunRecord,
  title: string,
  includeInboxStatus = false,
): PickerRow {
  const outcome = scheduleOutcomeMeta(run.outcome)
  const shortSummary = previewText(run.error ?? run.summary)
  const inboxTag = includeInboxStatus
    ? run.inboxStatus === 'unread' ? '未读' : run.inboxStatus === 'archived' ? '已归档' : '已接管'
    : ''
  const metaParts = [
    formatScheduleTime(run.scheduledFor),
    outcome.label,
    ...(inboxTag ? [inboxTag] : []),
    ...(shortSummary ? [shortSummary] : []),
  ]
  const safeTitle = sanitizeForDisplay(title)
  const runModel = formatRunModel(run)
  const detailLines = [
    `${safeTitle} · ${outcome.label}${inboxTag ? ` · ${inboxTag}` : ''}`,
    `触发：${formatScheduleTime(run.scheduledFor)} · 开始：${formatScheduleTime(run.startedAt)}${run.endedAt !== null ? ` · 结束：${formatScheduleTime(run.endedAt)}` : ''}`,
    ...(runModel === undefined ? [] : [`模型：${runModel}`]),
    ...(run.summary && run.summary !== run.error ? [`摘要：${sanitizeForDisplay(run.summary)}`] : []),
    ...(run.error ? [`错误：${sanitizeForDisplay(run.error)}`] : []),
  ]
  return {
    value: run.id,
    label: safeTitle,
    meta: metaParts.join(' · '),
    current: false,
    mark: outcome.mark,
    tone: outcome.tone,
    oneLine: true,
    detail: detailLines,
  }
}

function selectIndexOf(rows: readonly PickerRow[], keepValue: string | undefined, fallbackIndex = 0): number {
  if (rows.length === 0) return 0
  if (keepValue !== undefined) {
    const found = rows.findIndex((row) => row.value === keepValue)
    if (found !== -1) return found
  }
  return Math.max(0, Math.min(fallbackIndex, rows.length - 1))
}

export function buildScheduleInboxPicker(input: {
  readonly runs: readonly ScheduleRunRecord[]
  readonly schedules: readonly ScheduleRecord[]
  readonly filter: ScheduleInboxFilter
  readonly unreadCount: number
  readonly loading?: boolean
  readonly selectedValue?: string
  readonly fallbackIndex?: number
}): Picker {
  const rows = input.runs.map((run) => runRowOf(run, scheduleTitleOf(input.schedules, run.scheduleId)))
  const filterLabel = input.filter === 'unread' ? '未读报告' : '已归档报告'
  const note = input.loading && rows.length === 0
    ? '正在读取…'
    : rows.length === 0
      ? input.filter === 'unread'
        ? '定时任务完成后报告会落在这里，按 f 切到已归档'
        : '按 f 返回未读报告'
      : 'Enter 只读打开会话（发送首条回复后自动晋升为普通会话）'
  return {
    source: 'schedule-inbox',
    title: filterLabel,
    tabs: scheduleTabs('inbox', input.unreadCount),
    rows,
    selected: selectIndexOf(rows, input.selectedValue, input.fallbackIndex),
    hint: note,
  }
}

export function buildScheduleListPicker(input: {
  readonly schedules: readonly ScheduleRecord[]
  readonly unreadCount: number
  readonly loading?: boolean
  readonly selectedValue?: string
  readonly fallbackIndex?: number
}): Picker {
  const rows: PickerRow[] = input.schedules.map((schedule) => {
    const status = scheduleStatusMeta(schedule.status)
    const workspace = workspaceBaseName(schedule.workspace)
    const cadence = formatScheduleCadence(schedule.trigger)
    const nextRun = formatScheduleTime(schedule.nextRunAt)
    const meta = `${workspace} · ${cadence} · 下次 ${nextRun}`
    const detail = [
      `${sanitizeForDisplay(schedule.title)} · ${status.label}${schedule.consecutiveFailures > 0 ? ` · 连续失败 ${schedule.consecutiveFailures}` : ''}`,
      `工作区：${sanitizeForDisplay(schedule.workspace)}`,
      `规则：${cadence} · 下次触发：${nextRun}`,
      `模型：${formatScheduleModel(schedule.model)}`,
      ...(schedule.lastRunAt !== null
        ? [`上次运行：${formatScheduleTime(schedule.lastRunAt)} · ${schedule.lastRunOutcome ?? '—'}${schedule.lastRunSummary ? ` · ${previewText(schedule.lastRunSummary, 96)}` : ''}`]
        : []),
      `提示词：${previewText(schedule.prompt, 120)}`,
    ]
    return {
      value: schedule.id,
      label: sanitizeForDisplay(schedule.title),
      meta,
      current: schedule.status === 'active',
      mark: status.mark,
      tone: status.tone,
      keep: status.label,
      oneLine: true,
      detail,
    }
  })
  const note = input.loading && rows.length === 0
    ? '正在读取…'
    : rows.length === 0
      ? '在主会话中委托创建，确认卡批准后生效'
      : undefined
  return {
    source: 'schedule-list',
    title: `共 ${input.schedules.length} 个`,
    tabs: scheduleTabs('schedules', input.unreadCount),
    rows,
    selected: selectIndexOf(rows, input.selectedValue, input.fallbackIndex),
    ...(note === undefined ? {} : { hint: note }),
  }
}

export function buildScheduleRunsPicker(input: {
  readonly schedule: ScheduleRecord | undefined
  readonly scheduleId: string
  readonly runs: readonly ScheduleRunRecord[]
  readonly unreadCount: number
  readonly loading?: boolean
  readonly selectedValue?: string
  readonly fallbackIndex?: number
}): Picker {
  const title = input.schedule?.title ?? input.scheduleId
  const rows = input.runs.map((run) => runRowOf(run, formatScheduleTime(run.scheduledFor), true))
  const note = input.loading && rows.length === 0
    ? '正在读取…'
    : input.schedule !== undefined
      ? `${formatScheduleCadence(input.schedule.trigger)} · ${scheduleStatusMeta(input.schedule.status).label}`
      : undefined
  return {
    source: 'schedule-runs',
    title: `${sanitizeForDisplay(title)} · 历史`,
    tabs: scheduleTabs('schedules', input.unreadCount),
    rows,
    selected: selectIndexOf(rows, input.selectedValue, input.fallbackIndex),
    ...(note === undefined ? {} : { hint: note }),
  }
}
