/**
 * Engine Manager 侧定时任务调度器与收件箱隔离协调件入口。
 *
 * 装配各内聚子模块并接入 EngineHookRegistry：
 * - `scheduler-prompt.ts`：提示词摘要注入、确认问句组装与工作区路径归一化；
 * - `scheduler-model.ts`：模型校验、主会话模型继承与运行时档位解析；
 * - `scheduler-broadcast.ts`：目录/运行/变更/收件箱广播与战报晋升；
 * - `scheduler-settlement.ts`：运行事件跟踪、落定结算、`final_entry_id` 持久化与执行者回收；
 * - `scheduler-queue.ts`：工作区占用判定、FIFO 触发队列与冷启动分发；
 * - `scheduler-timer.ts`：唯一单定时器（24h 分片）、到期重排与启动/休眠恢复；
 * - `scheduler-crud.ts` / `scheduler-mutation.ts`：计划 CRUD 与对话委派确认协议。
 */

import type { ScheduleCommand } from '@magic/protocol'
import {
  DEFAULT_ONCE_GRACE_MS,
  DEFAULT_PERIODIC_JITTER_MS,
  DEFAULT_SCHEDULE_FAULT_THRESHOLD,
  MAX_TIMER_CHUNK_MS,
} from '../../data/index.ts'
import type { ManagerRuntimeDepsSlice } from './context.ts'
import { createSchedulerBroadcaster, type SchedulerBroadcastContext } from './scheduler-broadcast.ts'
import { createScheduleCrud, type SchedulerCrudContext } from './scheduler-crud.ts'
import { createScheduleModelResolver, type SchedulerModelContext } from './scheduler-model.ts'
import { createExecutorMutationHandler, type SchedulerMutationContext } from './scheduler-mutation.ts'
import { createScheduleQueue, type SchedulerQueueContext } from './scheduler-queue.ts'
import { createScheduleSettlement, type SchedulerSettlementContext } from './scheduler-settlement.ts'
import { createScheduleTimer, type SchedulerTimerContext } from './scheduler-timer.ts'
import type {
  ManagerScheduler,
  SchedulerConfig,
  SchedulerOptions,
  SchedulerRuntimeState,
} from './scheduler-types.ts'

export {
  SCHEDULE_CONFIRM_TITLE_PREFIX,
  buildScheduledPrompt,
  normalizeScheduleWorkspace,
} from './scheduler-prompt.ts'
export type {
  ManagerScheduler,
  ScheduleLaunchOutcome,
  ScheduleLaunchRequest,
  ScheduleMutationOutcome,
  ScheduleMutationPayload,
  SchedulerOptions,
  SchedulerTimerPort,
} from './scheduler-types.ts'

function createSchedulerState(): SchedulerRuntimeState {
  return {
    timer: undefined,
    timerTarget: null,
    revision: 0,
    ready: false,
    stopped: false,
    runningBySchedule: new Map(),
    runningBySession: new Map(),
    retiringScheduleExecutors: new WeakSet(),
    purgedSessionByExecutor: new WeakMap(),
    queuedBySchedule: new Set(),
    workspaceQueues: new Map(),
    inFlightTasks: new Set(),
  }
}

function resolveSchedulerConfig(options: SchedulerOptions): SchedulerConfig {
  return {
    timers: options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
    },
    maxTimerChunkMs: options.maxTimerChunkMs ?? MAX_TIMER_CHUNK_MS,
    onceGraceMs: options.onceGraceMs ?? DEFAULT_ONCE_GRACE_MS,
    periodicJitterMs: options.periodicJitterMs ?? DEFAULT_PERIODIC_JITTER_MS,
    faultThreshold: options.faultThreshold ?? DEFAULT_SCHEDULE_FAULT_THRESHOLD,
    ...(options.launchRun === undefined ? {} : { launchRun: options.launchRun }),
    ...(options.extractSummary === undefined ? {} : { extractSummary: options.extractSummary }),
    ...(options.stopExecutor === undefined ? {} : { stopExecutor: options.stopExecutor }),
  }
}

export type SchedulerContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'hooks'>>
  & SchedulerBroadcastContext
  & SchedulerCrudContext
  & SchedulerModelContext
  & SchedulerMutationContext
  & SchedulerQueueContext
  & SchedulerSettlementContext
  & SchedulerTimerContext

export function installScheduler(ctx: SchedulerContext, options: SchedulerOptions = {}): ManagerScheduler {
  const { hooks } = ctx
  const state = createSchedulerState()
  const config = resolveSchedulerConfig(options)

  const broadcaster = createSchedulerBroadcaster(ctx, state)
  const modelResolver = createScheduleModelResolver(ctx)
  const settlement = createScheduleSettlement(ctx, state, config, broadcaster, () => {
    queue.drainQueues()
    timer.rearm()
  })
  const queue = createScheduleQueue(ctx, state, config, modelResolver, broadcaster, settlement)
  const timer = createScheduleTimer(ctx, state, config, broadcaster, queue)
  const crud = createScheduleCrud(ctx, state, modelResolver, broadcaster, settlement, queue, timer)
  const handleExecutorMutation = createExecutorMutationHandler(ctx, state, modelResolver, settlement, crud)

  // —— 接入 EngineHookRegistry ——
  hooks.register('onEngineReady', {
    id: 'engine.scheduler-recover',
    tier: 'builtin',
    order: 0,
    run: () => {
      timer.recoverOnReady()
    },
  })

  hooks.register('onEngineStopping', {
    id: 'engine.scheduler-stop',
    tier: 'builtin',
    order: -250,
    run: () => {
      timer.dispose()
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.schedule-run',
    tier: 'builtin',
    order: -50,
    run({ input: { executor } }) {
      return settlement.hasActiveScheduleRun(executor)
        ? { action: 'stop', status: 'handled', reason: 'schedule-run-active' }
        : { action: 'continue' }
    },
  })

  hooks.register('guardSessionArchive', {
    id: 'archive.schedule-run',
    tier: 'builtin',
    order: -50,
    run({ input: { members } }) {
      for (const member of members) {
        if (state.runningBySession.has(member)) {
          return { action: 'stop', status: 'rejected', reason: '定时任务正在执行中，暂不能归档' }
        }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('onExecutorRetired', {
    id: 'scheduler.executor-retired',
    tier: 'builtin',
    order: -50,
    run({ input: { executor, reason } }) {
      if (!settlement.handleExecutorRetired(executor, reason)) {
        queue.drainQueues()
      }
    },
  })

  hooks.onKernelEvent(['input.settled', 'turn.start', 'model.call.start', 'model.delta', 'message.assistant', 'error', 'model.error', 'turn.end', 'agent.state'], {
    id: 'scheduler.kernel-events',
    tier: 'builtin',
    order: -50,
    run({ input: { executor, event } }) {
      if (settlement.handleActiveRunEvent(executor, event)) {
        return
      }
      if (event.kind === 'turn.end' && !event.data.continues) {
        queue.drainQueues(executor)
      } else if (event.kind === 'agent.state' && event.data.state === 'waiting') {
        queue.drainQueues()
      }
    },
  })

  return {
    timerTargetAt: () => state.timerTarget,
    get revision() { return state.revision },
    hasActiveTimer: () => state.timer !== undefined,
    isScheduleTurn: settlement.isScheduleTurn,
    isScheduleSessionRunning: settlement.isScheduleSessionRunning,
    promoteIfNeeded: broadcaster.promoteIfNeeded,
    broadcastPromotion: broadcaster.broadcastPromotion,
    list: crud.list,
    runs: crud.runs,
    create: crud.create,
    update: crud.update,
    pause: crud.pause,
    resume: crud.resume,
    remove: crud.remove,
    runNow: crud.runNow,
    setInboxStatus: crud.setInboxStatus,
    handleExecutorMutation,
    broadcastCatalog: broadcaster.broadcastCatalog,
    broadcastRuns: broadcaster.broadcastRuns,
    broadcastChanged: broadcaster.broadcastChanged,
    broadcastInboxChanged: broadcaster.broadcastInboxChanged,
    rearm: timer.rearm,
    tick: timer.tick,
    flush: settlement.flush,
    dispose: timer.dispose,
  }
}

export function mutateSchedule(
  scheduler: ManagerScheduler,
  command: Exclude<ScheduleCommand, { type: 'schedule.list' | 'schedule.runs' }>,
): string | undefined {
  const { requestId } = command
  switch (command.type) {
    case 'schedule.create':
      scheduler.create(command, requestId)
      return
    case 'schedule.runNow': {
      const result = scheduler.runNow(command.id, requestId)
      return result.ok ? undefined : result.note
    }
    case 'schedule.inbox.setStatus':
      return scheduler.setInboxStatus(command.runId, command.status, requestId) ? undefined : `未找到运行记录：${command.runId}`
    case 'schedule.update': if (scheduler.update(command, requestId)) return; break
    case 'schedule.pause': if (scheduler.pause(command.id, requestId)) return; break
    case 'schedule.resume': if (scheduler.resume(command.id, requestId)) return; break
    case 'schedule.delete': if (scheduler.remove(command.id, requestId)) return; break
    default: throw new Error('未知定时任务操作')
  }
  return `未找到定时任务：${command.id}`
}
