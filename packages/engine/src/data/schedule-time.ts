/**
 * 定时任务时间计算与恢复判定（零外部依赖）。
 *
 * 覆盖：
 * - 标准 5 字段 cron 解析（含月份/星期名称、步进、区间、列表与 Vixie DOM/DOW 语义）
 * - 基于 `Intl.DateTimeFormat` 的 IANA 时区感知下一次触发计算（兼容夏令时跳变与闰年）
 * - `once` / `interval` 触发规则校验与下一次触发计算
 * - 单定时器 32 位安全分段上限（默认 24 小时）
 * - 重启 / 休眠恢复纯函数（周期任务不补发积压；单次任务宽限窗内补跑一次、超时显式过期）
 */

import type { ScheduleTrigger } from '@magic/protocol'

/** 避免 Node/Bun `setTimeout` 有符号 32 位溢出（~24.85 天），单次定时等待最多分片 24 小时。 */
export const MAX_TIMER_CHUNK_MS = 24 * 60 * 60 * 1000
const MAX_32BIT_TIMEOUT_MS = 2_147_483_647

/** `once` 任务错过触发时间后的默认宽限窗口：15 分钟内补跑一次，超过后标记过期并写入收件箱报告。 */
export const DEFAULT_ONCE_GRACE_MS = 15 * 60 * 1000

/** 周期任务重启/休眠恢复时合并触发的短抖动窗口：仅在该窗口内合并为一次触发，超过则跳过积压直接推进到未来。 */
export const DEFAULT_PERIODIC_JITTER_MS = 2 * 60 * 1000

/** `interval` 任务允许的最小间隔，防止误配 sub-second 造成事件循环空转。 */
export const MIN_INTERVAL_MS = 1_000

const MINUTE_MS = 60_000
/** 覆盖现代夏令时正/负跳变（最大 2 小时）的安全回退缓冲。 */
const DST_PAD_MS = 3 * 3_600_000
/** 覆盖 `0 0 29 2 *` 跨整世纪非闰年（如 2096 → 2104）的搜索上界。 */
const MAX_CRON_SEARCH_MS = 8 * 366 * 86_400_000

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
}

const MAX_DAYS_BY_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

export type ParsedCron = {
  readonly expr: string
  readonly timezone: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
  readonly domWildcard: boolean
  readonly dowWildcard: boolean
}

type ZonedParts = {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly weekday: number
  readonly hour: number
  readonly minute: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timezone)
  if (cached !== undefined) return cached
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    throw new Error(`无效的 IANA 时区：${timezone}`)
  }
  formatterCache.set(timezone, formatter)
  return formatter
}

export function validateTimezone(timezone: string): string {
  const trimmed = timezone.trim()
  if (trimmed === '') throw new Error('cron 时区不能为空')
  getFormatter(trimmed)
  return trimmed
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  names: Readonly<Record<string, number>> | undefined,
  allowSevenAsZero: boolean,
  label: string,
  preserveSeven = false,
): number {
  const upper = raw.toUpperCase()
  let value: number
  if (names !== undefined && upper in names) {
    value = names[upper]!
  } else if (/^\d+$/.test(raw)) {
    value = Number.parseInt(raw, 10)
  } else {
    throw new Error(`cron 字段 ${label} 包含非法值：${raw}`)
  }
  if (allowSevenAsZero && value === 7) return preserveSeven ? 7 : 0
  if (value < min || value > max) {
    throw new Error(`cron 字段 ${label} 越界（允许 ${min}..${max}）：${raw}`)
  }
  return value
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  label: string,
  options?: {
    readonly names?: Readonly<Record<string, number>>
    readonly allowSevenAsZero?: boolean
  },
): { readonly values: Set<number>; readonly wildcard: boolean } {
  if (token === '') throw new Error(`cron 字段 ${label} 不能为空`)
  const names = options?.names
  const allowSevenAsZero = options?.allowSevenAsZero === true
  // 仅裸 `*` 视作通配符；`*/n` 按受限步进集合处理，避免与星期字段同时指定时意外退化为 AND 语义。
  const wildcard = token === '*'
  const values = new Set<number>()

  for (const part of token.split(',')) {
    if (part === '') throw new Error(`cron 字段 ${label} 存在空列表项：${token}`)
    const slashParts = part.split('/')
    if (slashParts.length > 2) throw new Error(`cron 字段 ${label} 步进语法非法：${part}`)
    const rangeRaw = slashParts[0]!
    const stepRaw = slashParts[1]
    let step = 1
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) throw new Error(`cron 字段 ${label} 步进值非法：${part}`)
      step = Number.parseInt(stepRaw, 10)
      if (step <= 0) throw new Error(`cron 字段 ${label} 步进值必须为正整数：${part}`)
    }

    let start: number
    let end: number
    if (rangeRaw === '*') {
      start = min
      end = max
    } else if (rangeRaw.includes('-')) {
      const bounds = rangeRaw.split('-')
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new Error(`cron 字段 ${label} 区间语法非法：${part}`)
      }
      // 区间边界保留 7 以维持 5-7 / 1-7 / 7-7 的递增含义，落入集合时再归一为 0（周日）。
      start = parseFieldAtom(bounds[0], min, max, names, allowSevenAsZero, label, true)
      end = parseFieldAtom(bounds[1], min, max, names, allowSevenAsZero, label, true)
      if (start > end) {
        throw new Error(`cron 字段 ${label} 区间起点大于终点：${part}`)
      }
    } else {
      start = parseFieldAtom(rangeRaw, min, max, names, allowSevenAsZero, label)
      end = stepRaw === undefined ? start : max
    }

    for (let value = start; value <= end; value += step) {
      values.add(allowSevenAsZero && value === 7 ? 0 : value)
    }
  }

  if (values.size === 0) throw new Error(`cron 字段 ${label} 未匹配任何取值：${token}`)
  return { values, wildcard }
}

export function parseCronExpression(expr: string, timezone: string): ParsedCron {
  const tz = validateTimezone(timezone)
  const trimmed = expr.trim()
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`cron 表达式必须是标准 5 字段（分 时 日 月 周）：${expr}`)
  }
  const minute = parseCronField(fields[0]!, 0, 59, 'minute')
  const hour = parseCronField(fields[1]!, 0, 23, 'hour')
  const dom = parseCronField(fields[2]!, 1, 31, 'day-of-month')
  const month = parseCronField(fields[3]!, 1, 12, 'month', { names: MONTH_NAMES })
  const dow = parseCronField(fields[4]!, 0, 6, 'day-of-week', { names: DOW_NAMES, allowSevenAsZero: true })

  // 仅当 dow 为通配符时才校验 (月, 日) 是否存在合法日期；Vixie OR 语义下受限 dow 仍可命中。
  if (dow.wildcard) {
    let possible = false
    for (const m of month.values) {
      const maxDay = MAX_DAYS_BY_MONTH[m]!
      for (const d of dom.values) {
        if (d <= maxDay) {
          possible = true
          break
        }
      }
      if (possible) break
    }
    if (!possible) {
      throw new Error(`cron 日期组合在公历中永远不会出现：${expr}`)
    }
  }

  return {
    expr: trimmed,
    timezone: tz,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  }
}

export function validateScheduleTrigger(trigger: ScheduleTrigger): void {
  if (trigger.kind === 'once') {
    if (!Number.isSafeInteger(trigger.runAt) || trigger.runAt <= 0) {
      throw new Error('once 触发器 runAt 必须为正整数 epoch 毫秒时间戳')
    }
    return
  }
  if (trigger.kind === 'interval') {
    if (!Number.isSafeInteger(trigger.everyMs) || trigger.everyMs < MIN_INTERVAL_MS) {
      throw new Error(`interval 触发器 everyMs 必须为不小于 ${MIN_INTERVAL_MS}ms 的整数`)
    }
    return
  }
  parseCronExpression(trigger.expr, trigger.timezone)
}

function zonedPartsAt(formatter: Intl.DateTimeFormat, epochMs: number): ZonedParts {
  const parts = formatter.formatToParts(epochMs)
  let year = 0
  let month = 0
  let day = 0
  let weekday = 0
  let hour = 0
  let minute = 0
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10)
    else if (part.type === 'month') month = Number.parseInt(part.value, 10)
    else if (part.type === 'day') day = Number.parseInt(part.value, 10)
    else if (part.type === 'weekday') weekday = WEEKDAY_INDEX[part.value] ?? 0
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10)
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10)
  }
  if (hour === 24) hour = 0
  return { year, month, day, weekday, hour, minute }
}

function dayMatchesCron(parsed: ParsedCron, day: number, weekday: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day)
  const dowMatch = parsed.daysOfWeek.has(weekday)
  if (!parsed.domWildcard && !parsed.dowWildcard) return domMatch || dowMatch
  return domMatch && dowMatch
}

function nextMatchingMonth(months: ReadonlySet<number>, year: number, month: number): { year: number; month: number } {
  for (let m = month + 1; m <= 12; m += 1) {
    if (months.has(m)) return { year, month: m }
  }
  for (let m = 1; m <= 12; m += 1) {
    if (months.has(m)) return { year: year + 1, month: m }
  }
  return { year: year + 1, month: 1 }
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function nextMatchingDom(days: ReadonlySet<number>, year: number, month: number, day: number): number {
  const limit = daysInMonth(year, month)
  for (let d = day + 1; d <= limit; d += 1) {
    if (days.has(d)) return d
  }
  return limit + 1
}

function nextCronRunAt(parsed: ParsedCron, afterMs: number): number | null {
  const formatter = getFormatter(parsed.timezone)
  // cron 以分钟对齐，恒取严格大于 afterMs 的下一整分；夏令时回拨导致同一本地时刻出现两次时按真实时间顺序命中。
  let candidate = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  const horizon = candidate + MAX_CRON_SEARCH_MS

  while (candidate <= horizon) {
    const parts = zonedPartsAt(formatter, candidate)
    const localEpoch = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)

    if (!parsed.months.has(parts.month)) {
      const target = nextMatchingMonth(parsed.months, parts.year, parts.month)
      const targetLocal = Date.UTC(target.year, target.month - 1, 1, 0, 0)
      const jump = Math.floor(((targetLocal - localEpoch) - DST_PAD_MS) / MINUTE_MS) * MINUTE_MS
      candidate += jump > MINUTE_MS ? jump : MINUTE_MS
      continue
    }

    if (!dayMatchesCron(parsed, parts.day, parts.weekday)) {
      const targetDay = parsed.dowWildcard
        ? nextMatchingDom(parsed.daysOfMonth, parts.year, parts.month, parts.day)
        : parts.day + 1
      const targetLocal = Date.UTC(parts.year, parts.month - 1, targetDay, 0, 0)
      const jump = Math.floor(((targetLocal - localEpoch) - DST_PAD_MS) / MINUTE_MS) * MINUTE_MS
      candidate += jump > MINUTE_MS ? jump : MINUTE_MS
      continue
    }

    if (!parsed.hours.has(parts.hour) || !parsed.minutes.has(parts.minute)) {
      candidate += MINUTE_MS
      continue
    }

    return candidate
  }

  return null
}

/** 计算严格晚于 `afterMs` 的下一次触发时间；单次任务已过触发时间则返回 `null`。 */
export function computeNextRunAt(trigger: ScheduleTrigger, afterMs: number): number | null {
  validateScheduleTrigger(trigger)
  if (trigger.kind === 'once') {
    return trigger.runAt > afterMs ? trigger.runAt : null
  }
  if (trigger.kind === 'interval') {
    return afterMs + trigger.everyMs
  }
  return nextCronRunAt(parseCronExpression(trigger.expr, trigger.timezone), afterMs)
}

/** 计算单定时器下一跳延迟（毫秒），按 `maxChunkMs` 分片防止有符号 32 位超时溢出。 */
export function nextTimerDelayMs(
  nextRunAt: number | null,
  nowMs: number,
  maxChunkMs = MAX_TIMER_CHUNK_MS,
): number | null {
  if (nextRunAt === null) return null
  const remaining = nextRunAt - nowMs
  if (remaining <= 0) return 0
  const cap = Math.max(1, Math.min(maxChunkMs, MAX_32BIT_TIMEOUT_MS))
  return Math.min(remaining, cap)
}

export type TriggerRecoveryDecision =
  | { readonly kind: 'idle'; readonly nextRunAt: number }
  | { readonly kind: 'run'; readonly scheduledFor: number; readonly nextRunAt: number | null }
  | { readonly kind: 'expired'; readonly scheduledFor: number }
  | { readonly kind: 'uncomputable'; readonly scheduledFor: number; readonly reason: string }

/**
 * 重启或系统休眠唤醒后的触发判定：
 * - 尚未到期：保持 `idle`；
 * - `once`：逾期在宽限窗（默认 15m）内补跑一次，超时返回 `expired` 由上层记入收件箱（绝不静默丢弃）；
 * - `interval` / `cron`：短抖动窗内合并为一次触发并从 `nowMs` 推进下一次；长逾期跳过积压直接推进到未来；
 *   无法在搜索窗口内计算下一次触发时返回 `uncomputable`，绝不混同为单次任务过期。
 */
export function evaluateTriggerRecovery(
  trigger: ScheduleTrigger,
  scheduledNextRunAt: number | null,
  nowMs: number,
  options?: {
    readonly onceGraceMs?: number
    readonly periodicJitterMs?: number
  },
): TriggerRecoveryDecision {
  validateScheduleTrigger(trigger)

  if (scheduledNextRunAt === null) {
    if (trigger.kind === 'once') {
      return { kind: 'expired', scheduledFor: trigger.runAt }
    }
    const nextRunAt = computeNextRunAt(trigger, nowMs)
    if (nextRunAt === null) {
      return {
        kind: 'uncomputable',
        scheduledFor: nowMs,
        reason: '未能计算出周期任务的下一次触发时间（超出搜索窗口）',
      }
    }
    return { kind: 'idle', nextRunAt }
  }

  if (scheduledNextRunAt > nowMs) {
    return { kind: 'idle', nextRunAt: scheduledNextRunAt }
  }

  const lagMs = nowMs - scheduledNextRunAt
  if (trigger.kind === 'once') {
    const graceMs = options?.onceGraceMs ?? DEFAULT_ONCE_GRACE_MS
    return lagMs <= graceMs
      ? { kind: 'run', scheduledFor: scheduledNextRunAt, nextRunAt: null }
      : { kind: 'expired', scheduledFor: scheduledNextRunAt }
  }

  const jitterMs = options?.periodicJitterMs ?? DEFAULT_PERIODIC_JITTER_MS
  const nextRunAt = computeNextRunAt(trigger, nowMs)
  if (lagMs <= jitterMs) {
    return { kind: 'run', scheduledFor: scheduledNextRunAt, nextRunAt }
  }
  if (nextRunAt === null) {
    return {
      kind: 'uncomputable',
      scheduledFor: scheduledNextRunAt,
      reason: '未能计算出周期任务的下一次触发时间（超出搜索窗口）',
    }
  }
  return { kind: 'idle', nextRunAt }
}

/** 人类可读的触发频率描述（供确认卡与 `/schedule` 列表展示）。 */
export function formatScheduleCadence(trigger: ScheduleTrigger): string {
  if (trigger.kind === 'once') {
    const formatted = new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(trigger.runAt)
    return `单次 · ${formatted}`
  }
  if (trigger.kind === 'interval') {
    const ms = trigger.everyMs
    if (ms % 86_400_000 === 0) return `每 ${ms / 86_400_000} 天`
    if (ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`
    if (ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`
    if (ms % 1_000 === 0) return `每 ${ms / 1_000} 秒`
    return `每 ${ms} 毫秒`
  }
  return `cron ${trigger.expr.trim()} (${trigger.timezone})`
}
