/**
 * 工作区占用判定、按归一化工作区组织的 FIFO 触发队列与冷启动执行器分发。
 *
 * 调度不变量：
 * - 同计划同时最多在运行或排队中出现一次；
 * - 同归一化工作区内串行执行，前台有活跃 turn/busy 执行者时自动让位并在空闲后唤醒；
 * - 运行启动时解析模型并同时落账 `sessions` 模型列与 `schedule_runs` 实际模型审计列。
 */

import { resolve } from 'node:path'
import type { Executor } from '../executor-control.ts'
import type {
  ManagerExecutorsSlice,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type SchedulerQueueContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'storeClosed'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'spawn'>>
import type { SchedulerBroadcaster } from './scheduler-broadcast.ts'
import type { ScheduleModelResolver } from './scheduler-model.ts'
import { buildScheduledPrompt, normalizeScheduleWorkspace } from './scheduler-prompt.ts'
import type { ScheduleSettlement } from './scheduler-settlement.ts'
import type {
  ActiveScheduleRun,
  QueuedTrigger,
  ScheduleLaunchOutcome,
  ScheduleLaunchRequest,
  SchedulerConfig,
  SchedulerRuntimeState,
} from './scheduler-types.ts'

export type ScheduleQueue = {
  readonly enqueue: (trigger: QueuedTrigger) => boolean
  readonly findQueued: (scheduleId: string) => { readonly workspaceKey: string; readonly item: QueuedTrigger } | undefined
  readonly removeFromQueue: (scheduleId: string) => QueuedTrigger | undefined
  readonly drainQueues: (justEndedExecutor?: Executor) => void
}

function normalizeWorkspaceRoots(roots: readonly string[]): readonly string[] {
  return roots.map((root) => {
    try {
      return normalizeScheduleWorkspace(root)
    } catch {
      return resolve(root)
    }
  })
}

export function createScheduleQueue(
  ctx: SchedulerQueueContext,
  state: SchedulerRuntimeState,
  config: SchedulerConfig,
  modelResolver: ScheduleModelResolver,
  broadcaster: SchedulerBroadcaster,
  settlement: ScheduleSettlement,
): ScheduleQueue {
  const { now, store, executors } = ctx
  const { runningBySchedule, runningBySession, queuedBySchedule, workspaceQueues } = state

  function executorWorkspaces(executor: Executor): readonly string[] {
    if (executor.run.workspace.length > 0) {
      return normalizeWorkspaceRoots(executor.run.workspace)
    }
    if (executor.run.session !== null && !ctx.storeClosed) {
      try {
        const saved = store.readSessionSummary(executor.run.session)?.workspace
        if (saved !== undefined && saved.length > 0) {
          return normalizeWorkspaceRoots(saved)
        }
      } catch {
        return []
      }
    }
    return []
  }

  function hasRunningScheduleInWorkspace(workspaceKey: string): boolean {
    for (const active of runningBySchedule.values()) {
      if (active.workspaceKey === workspaceKey) return true
    }
    return false
  }

  function hasActiveForeground(workspaceKey: string, justEndedExecutor?: Executor): boolean {
    for (const executor of executors) {
      if (executor === justEndedExecutor) continue
      if (executor.run.ended !== undefined || executor.run.stopping) continue
      if (executor.run.session !== null && runningBySession.has(executor.run.session)) continue
      if (!executor.run.turnActive && !executor.run.busy) continue
      if (executorWorkspaces(executor).includes(workspaceKey)) return true
    }
    return false
  }

  function enqueue(trigger: QueuedTrigger): boolean {
    if (runningBySchedule.has(trigger.scheduleId) || queuedBySchedule.has(trigger.scheduleId)) {
      return false
    }
    queuedBySchedule.add(trigger.scheduleId)
    const queue = workspaceQueues.get(trigger.workspaceKey)
    if (queue === undefined) {
      workspaceQueues.set(trigger.workspaceKey, [trigger])
    } else {
      queue.push(trigger)
    }
    return true
  }

  function findQueued(scheduleId: string): { readonly workspaceKey: string; readonly item: QueuedTrigger } | undefined {
    if (!queuedBySchedule.has(scheduleId)) return undefined
    for (const [workspaceKey, queue] of workspaceQueues) {
      const item = queue.find((entry) => entry.scheduleId === scheduleId)
      if (item !== undefined) return { workspaceKey, item }
    }
    return undefined
  }

  function removeFromQueue(scheduleId: string): QueuedTrigger | undefined {
    if (!queuedBySchedule.delete(scheduleId)) return undefined
    let removed: QueuedTrigger | undefined
    for (const [workspaceKey, queue] of workspaceQueues) {
      const idx = queue.findIndex((item) => item.scheduleId === scheduleId)
      if (idx >= 0) {
        removed = queue.splice(idx, 1)[0]
      }
      if (queue.length === 0) workspaceQueues.delete(workspaceKey)
    }
    return removed
  }

  function defaultLaunchRun(request: ScheduleLaunchRequest): ScheduleLaunchOutcome {
    const inputCmd = {
      type: 'input.submit' as const,
      text: request.promptText,
      ref: crypto.randomUUID(),
      origin: 'schedule' as const,
      originId: request.run.id,
    }
    request.onInputRef?.(inputCmd.ref)
    store.serviceFor(request.run.sessionId).inputs.accept(inputCmd, request.run.startedAt)
    let executor: Executor | undefined
    try {
      executor = ctx.spawn({
        session: request.run.sessionId,
        explicit: false,
        cwd: request.schedule.workspace,
        explicitWorkspace: request.schedule.workspace,
        // 仅在需要覆盖思考等级时透传 reasoning，不带 choice 避免覆盖全局 defaultTier（档位/模型已由 setSessionModel 落账）。
        ...(request.resolvedModel?.reasoning === undefined
          ? {}
          : { switch: { reasoning: request.resolvedModel.reasoning } }),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      try { store.serviceFor(request.run.sessionId).inputs.rejectPending(inputCmd.ref, reason, 'closing') } catch { /* 账本收尾尽力而为 */ }
      return { ok: false, error: reason }
    }
    if (executor === undefined) {
      const reason = '无法启动定时任务执行进程'
      try { store.serviceFor(request.run.sessionId).inputs.rejectPending(inputCmd.ref, reason, 'closing') } catch { /* 账本收尾尽力而为 */ }
      return { ok: false, error: reason }
    }
    ctx.deliver(executor, inputCmd)
    return { ok: true, executor }
  }

  function launchQueued(item: QueuedTrigger): void {
    if (state.stopped || ctx.storeClosed) return
    const schedule = store.schedules.get(item.scheduleId)
    if (schedule === undefined) return
    if (runningBySchedule.has(schedule.id)) return

    const at = now()
    const sessionId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    store.createSession(sessionId, at, 'schedule')
    store.anchorSessionWorkspace(sessionId, [schedule.workspace])
    store.setSessionTitle(sessionId, schedule.title, at)

    const resolvedModelOutcome = modelResolver.resolveScheduleModel(schedule.model)
    const resolvedModel = resolvedModelOutcome.ok ? resolvedModelOutcome.selection : undefined
    if (resolvedModel !== undefined) {
      store.setSessionModel(sessionId, resolvedModel.model, resolvedModel.provider, resolvedModel.choice)
    }

    const run = store.schedules.recordRunStart({
      id: runId,
      scheduleId: schedule.id,
      sessionId,
      scheduledFor: item.scheduledFor,
      startedAt: at,
      inboxStatus: 'unread',
      ...(resolvedModel === undefined
        ? {}
        : {
            modelChoice: resolvedModel.choice,
            modelProvider: resolvedModel.provider,
            modelName: resolvedModel.model,
          }),
    })
    const active: ActiveScheduleRun = {
      scheduleId: schedule.id,
      runId,
      sessionId,
      scheduledFor: item.scheduledFor,
      workspaceKey: item.workspaceKey,
      triggerKind: schedule.trigger.kind,
      manual: item.manual,
      turnStarted: false,
      streamedText: '',
      finalizing: false,
    }
    runningBySchedule.set(schedule.id, active)
    runningBySession.set(sessionId, active)

    if (!resolvedModelOutcome.ok && !resolvedModelOutcome.emptyProviders) {
      settlement.commitRunSettlement(active, 'failed', null, resolvedModelOutcome.reason)
      return
    }

    const launch = config.launchRun ?? defaultLaunchRun
    let outcome: ScheduleLaunchOutcome
    try {
      outcome = launch({
        schedule,
        run,
        promptText: buildScheduledPrompt(schedule),
        workspaceKey: item.workspaceKey,
        manual: item.manual,
        ...(resolvedModel === undefined ? {} : { resolvedModel }),
        onInputRef: (ref) => { active.inputRef = ref },
      })
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (!outcome.ok) {
      settlement.commitRunSettlement(active, 'failed', null, outcome.error)
      return
    }
    active.executor = outcome.executor
    broadcaster.broadcastChanged('triggered', schedule.id, schedule)
  }

  function drainQueues(justEndedExecutor?: Executor): void {
    if (state.stopped || ctx.storeClosed) return
    for (const [workspaceKey, queue] of [...workspaceQueues.entries()]) {
      if (queue.length === 0) {
        workspaceQueues.delete(workspaceKey)
        continue
      }
      if (hasRunningScheduleInWorkspace(workspaceKey)) continue
      if (hasActiveForeground(workspaceKey, justEndedExecutor)) continue
      const next = queue.shift()!
      if (queue.length === 0) workspaceQueues.delete(workspaceKey)
      queuedBySchedule.delete(next.scheduleId)
      launchQueued(next)
    }
  }

  return {
    enqueue,
    findQueued,
    removeFromQueue,
    drainQueues,
  }
}
