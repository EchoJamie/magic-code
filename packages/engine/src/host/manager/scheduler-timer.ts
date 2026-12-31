/**
 * 全 Manager 唯一单定时器、到期巡检重排与启动/休眠恢复。
 *
 * 定时器不变量：
 * - 单跳等待上限由 `maxTimerChunkMs`（默认 24h）分片，避免 32 位 `setTimeout` 溢出；
 * - 周期任务逾期不积压补发，运行/排队期间再次逾期直接向前推进 `nextRunAt` 防空转；
 * - `once` 任务在宽限期内补跑一次，超时显式写过期报告进收件箱并转 `completed`。
 */

import type { ScheduleRecord } from '@magic/protocol'
import { computeNextRunAt, evaluateTriggerRecovery, nextTimerDelayMs } from '../../data/index.ts'
import type {
  ManagerClusterSlice,
  ManagerExecutorsSlice,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type SchedulerTimerContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'storeClosed'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster' | 'mobilePush'>>
import type { SchedulerBroadcaster } from './scheduler-broadcast.ts'
import { normalizeScheduleWorkspace } from './scheduler-prompt.ts'
import type { ScheduleQueue } from './scheduler-queue.ts'
import type { SchedulerConfig, SchedulerRuntimeState } from './scheduler-types.ts'

export type ScheduleTimer = {
  readonly rearm: () => void
  readonly tick: () => void
  readonly recoverOnReady: () => void
  readonly dispose: () => void
}

export function createScheduleTimer(
  ctx: SchedulerTimerContext,
  state: SchedulerRuntimeState,
  config: SchedulerConfig,
  broadcaster: SchedulerBroadcaster,
  queue: ScheduleQueue,
): ScheduleTimer {
  const { now, store } = ctx
  const { runningBySchedule, queuedBySchedule } = state

  function clearCurrentTimer(): void {
    if (state.timer !== undefined) {
      config.timers.clearTimeout(state.timer)
      state.timer = undefined
    }
    state.timerTarget = null
  }

  function rearm(): void {
    clearCurrentTimer()
    if (state.stopped || !state.ready || ctx.storeClosed) return
    const exclude = new Set<string>([...runningBySchedule.keys(), ...queuedBySchedule])
    const nextAt = store.schedules.nextScheduledAt(exclude)
    const delay = nextTimerDelayMs(nextAt, now(), config.maxTimerChunkMs)
    if (delay === null) return
    state.timerTarget = nextAt
    const handle = config.timers.setTimeout(() => {
      state.timer = undefined
      state.timerTarget = null
      onTimerTick()
    }, delay)
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      ;(handle as { unref: () => void }).unref()
    }
    state.timer = handle
  }

  function recordExpiredOnce(schedule: ScheduleRecord, scheduledFor: number, at: number): void {
    const sessionId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const reason = '单次定时任务已超过 15 分钟宽限期，未自动补跑'
    store.createSession(sessionId, at, 'schedule')
    store.anchorSessionWorkspace(sessionId, [schedule.workspace])
    store.setSessionTitle(sessionId, schedule.title, at)
    const { run, schedule: updated } = store.schedules.recordTerminalRun({
      id: runId,
      scheduleId: schedule.id,
      sessionId,
      scheduledFor,
      at,
      outcome: 'interrupted',
      summary: reason,
      error: reason,
      nextStatus: 'completed',
      nextRunAt: null,
      inboxStatus: 'unread',
    })
    if (updated !== undefined) broadcaster.broadcastChanged('completed', schedule.id, updated, undefined, reason)
    broadcaster.broadcastInboxChanged(run, undefined, reason)
  }

  function faultSchedule(id: string, at: number, reason: string): void {
    const updated = store.schedules.setStatus(id, 'faulted', null, at)
    if (updated === undefined) return
    broadcaster.broadcastChanged('faulted', id, updated, undefined, reason)
    ctx.mobilePush?.('schedule', id, ctx.cluster.getSelfNodeId())
  }

  function advanceBusyPeriodicSchedule(schedule: ScheduleRecord, at: number): void {
    // 运行或排队期间若周期任务的 nextRunAt 再次过期，向前推进避免完成后立即双触发或空转。
    if (schedule.trigger.kind === 'once' || schedule.nextRunAt === null || schedule.nextRunAt > at) return
    try {
      const nextRunAt = computeNextRunAt(schedule.trigger, at)
      const updated = store.schedules.update({ id: schedule.id, nextRunAt, now: at })
      if (updated !== undefined) broadcaster.broadcastChanged('updated', schedule.id, updated)
    } catch (error) {
      faultSchedule(schedule.id, at, error instanceof Error ? error.message : String(error))
    }
  }

  function reconcileDue(at: number): void {
    if (state.stopped || ctx.storeClosed) return
    const activeSchedules = store.schedules.list({ status: 'active' })
    for (const schedule of activeSchedules) {
      if (runningBySchedule.has(schedule.id) || queuedBySchedule.has(schedule.id)) {
        advanceBusyPeriodicSchedule(schedule, at)
        continue
      }
      // `once` 任务在开跑瞬间已清空 nextRunAt；若已存在运行记录（如崩溃恢复收口），只需补标 completed 防止重复写过期报告。
      if (schedule.trigger.kind === 'once' && schedule.nextRunAt === null) {
        const existingRuns = store.schedules.listRuns({ scheduleId: schedule.id, limit: 1 })
        if (existingRuns.length > 0) {
          const updated = store.schedules.setStatus(schedule.id, 'completed', null, at)
          if (updated !== undefined) broadcaster.broadcastChanged('completed', schedule.id, updated)
          continue
        }
      }
      let decision
      try {
        decision = evaluateTriggerRecovery(schedule.trigger, schedule.nextRunAt, at, {
          onceGraceMs: config.onceGraceMs,
          periodicJitterMs: config.periodicJitterMs,
        })
      } catch (error) {
        faultSchedule(schedule.id, at, error instanceof Error ? error.message : String(error))
        continue
      }
      if (decision.kind === 'idle') {
        if (decision.nextRunAt !== schedule.nextRunAt) {
          const updated = store.schedules.update({ id: schedule.id, nextRunAt: decision.nextRunAt, now: at })
          if (updated !== undefined) broadcaster.broadcastChanged('updated', schedule.id, updated)
        }
        continue
      }
      if (decision.kind === 'uncomputable') {
        faultSchedule(schedule.id, at, decision.reason)
        continue
      }
      if (decision.kind === 'expired') {
        recordExpiredOnce(schedule, decision.scheduledFor, at)
        continue
      }
      let workspaceKey: string
      try {
        workspaceKey = normalizeScheduleWorkspace(schedule.workspace)
      } catch (error) {
        faultSchedule(schedule.id, at, error instanceof Error ? error.message : String(error))
        continue
      }
      if (schedule.trigger.kind === 'once') {
        store.schedules.setStatus(schedule.id, 'active', null, at)
      } else {
        store.schedules.update({ id: schedule.id, nextRunAt: decision.nextRunAt, now: at })
      }
      queue.enqueue({
        scheduleId: schedule.id,
        scheduledFor: decision.scheduledFor,
        workspaceKey,
        manual: false,
      })
    }
  }

  function onTimerTick(): void {
    if (state.stopped || ctx.storeClosed) return
    reconcileDue(now())
    queue.drainQueues()
    rearm()
  }

  function recoverOnReady(): void {
    if (state.stopped || ctx.storeClosed) return
    state.ready = true
    const at = now()
    const recovered = store.schedules.recoverInterruptedRuns(at)
    for (const run of recovered) {
      broadcaster.broadcastInboxChanged(run)
    }
    reconcileDue(at)
    queue.drainQueues()
    rearm()
  }

  function dispose(): void {
    state.stopped = true
    clearCurrentTimer()
  }

  return {
    rearm,
    tick: onTimerTick,
    recoverOnReady,
    dispose,
  }
}
