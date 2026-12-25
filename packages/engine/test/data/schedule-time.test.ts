import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_ONCE_GRACE_MS,
  DEFAULT_PERIODIC_JITTER_MS,
  MAX_TIMER_CHUNK_MS,
  MIN_INTERVAL_MS,
  computeNextRunAt,
  evaluateTriggerRecovery,
  formatScheduleCadence,
  nextTimerDelayMs,
  parseCronExpression,
  validateScheduleTrigger,
  validateTimezone,
} from '../../src/data/schedule-time.ts'

describe('schedule-time · cron 解析与校验', () => {
  test('支持范围、步进、列表、月份/星期名称及 7=周日', () => {
    const parsed = parseCronExpression('*/15 9-17 1,15 JAN,DEC MON-FRI,7', 'UTC')
    expect([...parsed.minutes]).toEqual([0, 15, 30, 45])
    expect([...parsed.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...parsed.daysOfMonth]).toEqual([1, 15])
    expect([...parsed.months]).toEqual([1, 12])
    expect([...parsed.daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5])
    expect(parsed.domWildcard).toBe(false)
    expect(parsed.dowWildcard).toBe(false)

    expect([...parseCronExpression('0 9 * * 1-7', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect([...parseCronExpression('0 9 * * 5-7', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0, 5, 6])
    expect([...parseCronExpression('0 9 * * 6-7', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0, 6])
    expect([...parseCronExpression('0 9 * * 7-7', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0])
    expect([...parseCronExpression('0 9 * * 1-7/2', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 3, 5])
    expect([...parseCronExpression('0 9 * * FRI-7', 'UTC').daysOfWeek].sort((a, b) => a - b)).toEqual([0, 5, 6])
    expect(() => parseCronExpression('0 9 * * 7-1', 'UTC')).toThrow(/起点大于终点/)
  })

  test('拒绝非法字段数、越界值、步进<=0、不可能的公历日期与无效时区', () => {
    expect(() => parseCronExpression('* * * *', 'UTC')).toThrow(/5 字段/)
    expect(() => parseCronExpression('60 * * * *', 'UTC')).toThrow(/越界/)
    expect(() => parseCronExpression('*/0 * * * *', 'UTC')).toThrow(/正整数/)
    expect(() => parseCronExpression('10-5 * * * *', 'UTC')).toThrow(/起点大于终点/)
    expect(() => parseCronExpression('0 0 31 2 *', 'UTC')).toThrow(/永远不会出现/)
    expect(() => parseCronExpression('0 9 * * *', 'Mars/Phobos')).toThrow(/无效的 IANA 时区/)
    expect(() => validateTimezone('  ')).toThrow(/不能为空/)
    // Vixie OR 语义：受限 dow 时即使 dom=31 in Feb 仍可命中周日。
    expect(() => parseCronExpression('0 0 31 2 SUN', 'UTC')).not.toThrow()
  })

  test('Vixie DOM/DOW 语义：两者同时受限时取并集（OR）', () => {
    // 2026-12-01 是周二；12 月 6 日是周日、13 日是周日。0 9 15 * SUN 应先命中 12-06（周日），再命中 12-13（周日），再命中 12-15（15 号）。
    const trigger = { kind: 'cron' as const, expr: '0 9 15 * SUN', timezone: 'UTC' }
    const first = computeNextRunAt(trigger, Date.parse('2026-12-01T00:00:00Z'))
    expect(new Date(first!).toISOString()).toBe('2026-12-06T09:00:00.000Z')
    const second = computeNextRunAt(trigger, first!)
    expect(new Date(second!).toISOString()).toBe('2026-12-13T09:00:00.000Z')
    const third = computeNextRunAt(trigger, second!)
    expect(new Date(third!).toISOString()).toBe('2026-12-15T09:00:00.000Z')
  })
})

describe('schedule-time · 时区、夏令时与闰年计算', () => {
  test('Asia/Shanghai 工作日 09:00 跨周末跳过周六周日', () => {
    const trigger = { kind: 'cron' as const, expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' }
    // 2026-12-25 周五 08:00 CST (00:00Z)
    const fri = computeNextRunAt(trigger, Date.parse('2026-12-25T00:00:00Z'))
    expect(new Date(fri!).toISOString()).toBe('2026-12-25T01:00:00.000Z')
    const mon = computeNextRunAt(trigger, fri!)
    expect(new Date(mon!).toISOString()).toBe('2026-12-28T01:00:00.000Z')
  })

  test('America/New_York 夏令时春拨跳过不存在的 02:30，秋拨按真实时间顺序命中', () => {
    // 2026-03-08 02:00 EST 直接跳到 03:00 EDT。
    const spring = { kind: 'cron' as const, expr: '30 2 * * *', timezone: 'America/New_York' }
    const afterSpring = computeNextRunAt(spring, Date.parse('2026-03-08T06:00:00Z'))
    expect(new Date(afterSpring!).toISOString()).toBe('2026-03-09T06:30:00.000Z')

    // 2026-11-01 01:30 先后在 EDT(05:30Z) 与 EST(06:30Z) 出现两次。
    const fall = { kind: 'cron' as const, expr: '30 1 * * *', timezone: 'America/New_York' }
    const first = computeNextRunAt(fall, Date.parse('2026-11-01T04:00:00Z'))
    expect(new Date(first!).toISOString()).toBe('2026-11-01T05:30:00.000Z')
    const second = computeNextRunAt(fall, first!)
    expect(new Date(second!).toISOString()).toBe('2026-11-01T06:30:00.000Z')
    const third = computeNextRunAt(fall, second!)
    expect(new Date(third!).toISOString()).toBe('2026-11-02T06:30:00.000Z')
  })

  test('2 月 29 日可跨世纪非闰年（2100）定位到 2104', () => {
    const leap = { kind: 'cron' as const, expr: '0 0 29 2 *', timezone: 'UTC' }
    expect(new Date(computeNextRunAt(leap, Date.parse('2026-01-01T00:00:00Z'))!).toISOString()).toBe(
      '2028-02-29T00:00:00.000Z',
    )
    expect(new Date(computeNextRunAt(leap, Date.parse('2096-02-29T00:00:00Z'))!).toISOString()).toBe(
      '2104-02-29T00:00:00.000Z',
    )
  })
})

describe('schedule-time · once / interval / 分片与恢复', () => {
  test('once 与 interval 校验、计算与可读格式', () => {
    const now = Date.parse('2026-12-25T04:00:00Z')
    expect(() => validateScheduleTrigger({ kind: 'once', runAt: 0 })).toThrow(/runAt/)
    expect(() => validateScheduleTrigger({ kind: 'interval', everyMs: MIN_INTERVAL_MS - 1 })).toThrow(/everyMs/)

    expect(computeNextRunAt({ kind: 'once', runAt: now + 60_000 }, now)).toBe(now + 60_000)
    expect(computeNextRunAt({ kind: 'once', runAt: now }, now)).toBeNull()
    expect(computeNextRunAt({ kind: 'interval', everyMs: 60_000 }, now)).toBe(now + 60_000)

    expect(formatScheduleCadence({ kind: 'interval', everyMs: 86_400_000 })).toBe('每 1 天')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 3_600_000 * 2 })).toBe('每 2 小时')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 60_000 * 15 })).toBe('每 15 分钟')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 5_000 })).toBe('每 5 秒')
    expect(formatScheduleCadence({ kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })).toBe(
      'cron 0 9 * * 1-5 (Asia/Shanghai)',
    )
    expect(formatScheduleCadence({ kind: 'once', runAt: now })).toMatch(/^单次 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  test('nextTimerDelayMs 按 24h 分片防止 32 位 setTimeout 溢出', () => {
    const now = 1_000_000
    expect(nextTimerDelayMs(null, now)).toBeNull()
    expect(nextTimerDelayMs(now - 5, now)).toBe(0)
    expect(nextTimerDelayMs(now + 5_000, now)).toBe(5_000)
    expect(nextTimerDelayMs(now + 40 * 86_400_000, now)).toBe(MAX_TIMER_CHUNK_MS)
    expect(nextTimerDelayMs(now + 40 * 86_400_000, now, 10 * 86_400_000_000)).toBe(2_147_483_647)
  })

  test('evaluateTriggerRecovery：once 宽限窗内补跑一次、超时显式 expired', () => {
    const target = Date.parse('2026-12-25T04:00:00Z')
    const trigger = { kind: 'once' as const, runAt: target }

    expect(evaluateTriggerRecovery(trigger, target, target - 1)).toEqual({ kind: 'idle', nextRunAt: target })
    expect(evaluateTriggerRecovery(trigger, target, target + DEFAULT_ONCE_GRACE_MS)).toEqual({
      kind: 'run',
      scheduledFor: target,
      nextRunAt: null,
    })
    expect(evaluateTriggerRecovery(trigger, target, target + DEFAULT_ONCE_GRACE_MS + 1)).toEqual({
      kind: 'expired',
      scheduledFor: target,
    })
    expect(evaluateTriggerRecovery(trigger, null, target)).toEqual({
      kind: 'expired',
      scheduledFor: target,
    })
  })

  test('evaluateTriggerRecovery：周期任务短抖动窗合并触发，长休眠跳过积压绝不雪崩', () => {
    const scheduled = Date.parse('2026-12-25T04:00:00Z')
    const interval = { kind: 'interval' as const, everyMs: 60_000 }

    const jitterNow = scheduled + DEFAULT_PERIODIC_JITTER_MS
    expect(evaluateTriggerRecovery(interval, scheduled, jitterNow)).toEqual({
      kind: 'run',
      scheduledFor: scheduled,
      nextRunAt: jitterNow + 60_000,
    })

    const wokeAfterSleep = scheduled + 10 * 3_600_000
    expect(evaluateTriggerRecovery(interval, scheduled, wokeAfterSleep)).toEqual({
      kind: 'idle',
      nextRunAt: wokeAfterSleep + 60_000,
    })

    const cron = { kind: 'cron' as const, expr: '0 9 * * *', timezone: 'UTC' }
    const cronScheduled = Date.parse('2026-12-25T09:00:00Z')
    const cronWoke = Date.parse('2026-12-25T15:00:00Z')
    expect(evaluateTriggerRecovery(cron, cronScheduled, cronWoke)).toEqual({
      kind: 'idle',
      nextRunAt: Date.parse('2026-12-26T09:00:00Z'),
    })
  })
})
