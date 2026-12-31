/**
 * 定时任务计划的 CRUD、立即运行、删除收尾与收件箱状态变更。
 */

import type {
  ModelSwitchRequest,
  ScheduleInboxStatus,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTrigger,
} from '@magic/protocol'
import { computeNextRunAt, validateScheduleTrigger } from '../../data/index.ts'
import type { Executor } from '../executor-control.ts'
import type { ManagerExecutorsSlice, ManagerRuntimeDepsSlice } from './context.ts'

export type SchedulerCrudContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
import type { SchedulerBroadcaster } from './scheduler-broadcast.ts'
import type { ScheduleModelResolver } from './scheduler-model.ts'
import { normalizeScheduleWorkspace } from './scheduler-prompt.ts'
import type { ScheduleQueue } from './scheduler-queue.ts'
import type { ScheduleSettlement } from './scheduler-settlement.ts'
import type { ScheduleTimer } from './scheduler-timer.ts'
import type { SchedulerRuntimeState } from './scheduler-types.ts'

export type ScheduleCreateInput = {
  readonly title: string
  readonly workspace: string
  readonly prompt: string
  readonly trigger: ScheduleTrigger
  readonly model?: ModelSwitchRequest
}

export type ScheduleUpdateInput = {
  readonly id: string
  readonly title?: string
  readonly workspace?: string
  readonly prompt?: string
  readonly trigger?: ScheduleTrigger
  readonly model?: ModelSwitchRequest
}

export type ScheduleCrud = {
  readonly list: (query?: { readonly workspace?: string }) => readonly ScheduleRecord[]
  readonly runs: (query?: {
    readonly scheduleId?: string
    readonly inboxStatus?: ScheduleInboxStatus
    readonly limit?: number
  }) => readonly ScheduleRunRecord[]
  readonly create: (input: ScheduleCreateInput, requestId?: string) => ScheduleRecord
  readonly update: (input: ScheduleUpdateInput, requestId?: string) => ScheduleRecord | undefined
  readonly pause: (id: string, requestId?: string) => ScheduleRecord | undefined
  readonly resume: (id: string, requestId?: string) => ScheduleRecord | undefined
  readonly remove: (id: string, requestId?: string) => boolean
  readonly runNow: (
    id: string,
    requestId?: string,
  ) => { readonly ok: boolean; readonly note?: string; readonly schedule?: ScheduleRecord }
  readonly setInboxStatus: (
    runId: string,
    status: Exclude<ScheduleInboxStatus, 'promoted'>,
    requestId?: string,
  ) => ScheduleRunRecord | undefined
}

export function createScheduleCrud(
  ctx: SchedulerCrudContext,
  state: SchedulerRuntimeState,
  modelResolver: ScheduleModelResolver,
  broadcaster: SchedulerBroadcaster,
  settlement: ScheduleSettlement,
  queue: ScheduleQueue,
  timer: ScheduleTimer,
): ScheduleCrud {
  const { now, store } = ctx
  const {
    runningBySchedule,
    runningBySession,
    retiringScheduleExecutors,
    purgedSessionByExecutor,
  } = state

  function list(query?: { readonly workspace?: string }): readonly ScheduleRecord[] {
    return store.schedules.list(
      query?.workspace === undefined ? undefined : { workspace: normalizeScheduleWorkspace(query.workspace) },
    )
  }

  function runs(query?: {
    readonly scheduleId?: string
    readonly inboxStatus?: ScheduleInboxStatus
    readonly limit?: number
  }): readonly ScheduleRunRecord[] {
    return store.schedules.listRuns(query)
  }

  function create(input: ScheduleCreateInput, requestId?: string): ScheduleRecord {
    const title = input.title.trim()
    const prompt = input.prompt.trim()
    if (title === '') throw new Error('定时任务标题不能为空')
    if (prompt === '') throw new Error('定时任务内容不能为空')
    const workspace = normalizeScheduleWorkspace(input.workspace)
    validateScheduleTrigger(input.trigger)
    const at = now()
    const nextRunAt = computeNextRunAt(input.trigger, at)
    if (input.trigger.kind === 'once' && nextRunAt === null) {
      throw new Error('单次定时任务的触发时间必须晚于当前时间')
    }
    // 直建/UI 省略 model 时存 NULL，保留运行期按当前 defaultTier 动态解析的语义。
    const normalizedModel = input.model === undefined
      ? null
      : modelResolver.normalizeExplicitModel(input.model)
    const created = store.schedules.create({
      id: crypto.randomUUID(),
      title,
      workspace,
      prompt,
      trigger: input.trigger,
      model: normalizedModel,
      status: 'active',
      nextRunAt,
      now: at,
    })
    broadcaster.broadcastChanged('created', created.id, created, requestId)
    timer.rearm()
    return created
  }

  function update(input: ScheduleUpdateInput, requestId?: string): ScheduleRecord | undefined {
    const existing = store.schedules.get(input.id)
    if (existing === undefined) return undefined
    const title = input.title === undefined ? undefined : input.title.trim()
    const prompt = input.prompt === undefined ? undefined : input.prompt.trim()
    if (title !== undefined && title === '') throw new Error('定时任务标题不能为空')
    if (prompt !== undefined && prompt === '') throw new Error('定时任务内容不能为空')
    const workspace = input.workspace === undefined ? undefined : normalizeScheduleWorkspace(input.workspace)
    if (input.trigger !== undefined) validateScheduleTrigger(input.trigger)
    const at = now()
    let nextRunAt: number | null | undefined
    if (input.trigger !== undefined) {
      if (existing.status === 'active') {
        const computed = computeNextRunAt(input.trigger, at)
        if (input.trigger.kind === 'once' && computed === null) {
          throw new Error('单次定时任务的触发时间必须晚于当前时间')
        }
        nextRunAt = computed
      } else {
        nextRunAt = null
      }
    }
    const normalizedModel = input.model === undefined
      ? undefined
      : modelResolver.normalizeExplicitModel(input.model, () => existing.model?.choice)
    const updated = store.schedules.update({
      id: input.id,
      ...(title === undefined ? {} : { title }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
      ...(normalizedModel === undefined ? {} : { model: normalizedModel }),
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      now: at,
    })
    if (updated !== undefined) {
      const queued = queue.findQueued(updated.id)
      if (queued !== undefined) {
        if (input.trigger !== undefined && !queued.item.manual) {
          queue.removeFromQueue(updated.id)
        } else if (workspace !== undefined && workspace !== queued.workspaceKey) {
          const removedQueued = queue.removeFromQueue(updated.id)
          if (removedQueued !== undefined) {
            queue.enqueue({ ...removedQueued, workspaceKey: workspace })
          }
        }
      }
      broadcaster.broadcastChanged('updated', updated.id, updated, requestId)
      timer.rearm()
      queue.drainQueues()
    }
    return updated
  }

  function pause(id: string, requestId?: string): ScheduleRecord | undefined {
    queue.removeFromQueue(id)
    const updated = store.schedules.setStatus(id, 'paused', null, now())
    if (updated !== undefined) {
      broadcaster.broadcastChanged('paused', updated.id, updated, requestId)
      timer.rearm()
    }
    return updated
  }

  function resume(id: string, requestId?: string): ScheduleRecord | undefined {
    const existing = store.schedules.get(id)
    if (existing === undefined) return undefined
    const at = now()
    const nextRunAt = computeNextRunAt(existing.trigger, at)
    if (existing.trigger.kind === 'once' && nextRunAt === null) {
      throw new Error('单次定时任务触发时间已过，请先更新触发时间后再恢复')
    }
    const updated = store.schedules.setStatus(id, 'active', nextRunAt, at, true)
    if (updated !== undefined) {
      broadcaster.broadcastChanged('resumed', updated.id, updated, requestId)
      timer.rearm()
    }
    return updated
  }

  function remove(id: string, requestId?: string): boolean {
    queue.removeFromQueue(id)
    const unpromotedIds = new Set(
      store.schedules.listRuns({ scheduleId: id })
        .filter((run) => run.inboxStatus !== 'promoted')
        .map((run) => run.sessionId),
    )
    const active = runningBySchedule.get(id)
    const executorsToStop = new Set<Executor>()
    if (active !== undefined) {
      active.finalizing = true
      runningBySchedule.delete(id)
      runningBySession.delete(active.sessionId)
      if (active.executor !== undefined) {
        executorsToStop.add(active.executor)
      }
    }
    for (const executor of ctx.executors) {
      if (executor.run.session !== null && unpromotedIds.has(executor.run.session)) {
        executorsToStop.add(executor)
      }
    }
    const removed = store.schedules.remove(id)
    if (removed) {
      for (const executor of executorsToStop) {
        retiringScheduleExecutors.add(executor)
        if (executor.run.session !== null && unpromotedIds.has(executor.run.session)) {
          purgedSessionByExecutor.set(executor, executor.run.session)
        }
        settlement.stopExecutor(executor, '定时任务已删除')
      }
      broadcaster.broadcastChanged('deleted', id, undefined, requestId)
      // 删除调度会连带移除其收件箱运行记录，广播一次 catalog 同步最新 unreadCount。
      broadcaster.broadcastCatalog(undefined, requestId)
      queue.drainQueues()
      timer.rearm()
    }
    return removed
  }

  function runNow(
    id: string,
    requestId?: string,
  ): { readonly ok: boolean; readonly note?: string; readonly schedule?: ScheduleRecord } {
    const schedule = store.schedules.get(id)
    if (schedule === undefined) return { ok: false, note: `未找到定时任务：${id}` }
    const queued = queue.enqueue({
      scheduleId: schedule.id,
      scheduledFor: now(),
      workspaceKey: normalizeScheduleWorkspace(schedule.workspace),
      manual: true,
    })
    if (!queued) {
      return { ok: false, note: '该定时任务已在运行或排队中，已跳过重复触发', schedule }
    }
    broadcaster.broadcastChanged('triggered', schedule.id, schedule, requestId, '已加入执行队列')
    queue.drainQueues()
    return { ok: true, schedule }
  }

  function setInboxStatus(
    runId: string,
    status: Exclude<ScheduleInboxStatus, 'promoted'>,
    requestId?: string,
  ): ScheduleRunRecord | undefined {
    const updated = store.schedules.setInboxStatus(runId, status)
    if (updated !== undefined) {
      broadcaster.broadcastInboxChanged(updated, requestId)
    }
    return updated
  }

  return {
    list,
    runs,
    create,
    update,
    pause,
    resume,
    remove,
    runNow,
    setInboxStatus,
  }
}
