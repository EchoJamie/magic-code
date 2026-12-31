/**
 * 定时任务运行跟踪、落定结算、持久化最终回复条目读取与执行者回收。
 *
 * 收件箱持久化不变量：
 * - 运行在收到最终 `message.assistant` 时记录 `lastAssistantEntry`，结算时将之写入 `schedule_runs.final_entry_id`，
 *   保证战报只锚定当次落定回复，不被晋升后的后续对话覆盖；
 * - 摘要优先读取落盘条目正文（若无则回退流式文本缓冲），避免异步落盘未完结时丢失收件箱摘要。
 */

import type { KernelEvent, ScheduleRunFinalOutcome } from '@magic/protocol'
import { canAutoConsume } from '../../data/index.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import type {
  ManagerClusterSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type SchedulerSettlementContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'storeClosed'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster' | 'mobilePush'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
import type { SchedulerBroadcaster } from './scheduler-broadcast.ts'
import { clipText } from './scheduler-prompt.ts'
import type { ActiveScheduleRun, SchedulerConfig, SchedulerRuntimeState } from './scheduler-types.ts'

const SUMMARY_MAX_CHARS = 240
const STREAMED_TEXT_MAX_CHARS = 2_000

export type ScheduleSettlement = {
  readonly stopExecutor: (executor: Executor, why: string) => void
  readonly stopExecutorIfUnwatched: (executor: Executor | undefined, why: string) => void
  readonly commitRunSettlement: (
    active: ActiveScheduleRun,
    outcome: ScheduleRunFinalOutcome,
    summary: string | null,
    error: string | null,
  ) => void
  readonly finalizeActiveRun: (
    active: ActiveScheduleRun,
    outcome: ScheduleRunFinalOutcome,
    fallbackError?: string,
  ) => void
  readonly hasActiveScheduleRun: (executor: Executor) => boolean
  readonly isScheduleTurn: (executor: Executor) => boolean
  readonly isScheduleSessionRunning: (sessionId: string) => boolean
  readonly handleExecutorRetired: (executor: Executor, reason: string) => boolean
  readonly handleActiveRunEvent: (executor: Executor, event: KernelEvent) => boolean
  readonly flush: () => Promise<void>
}

export function createScheduleSettlement(
  ctx: SchedulerSettlementContext,
  state: SchedulerRuntimeState,
  config: SchedulerConfig,
  broadcaster: SchedulerBroadcaster,
  onSettled: () => void,
): ScheduleSettlement {
  const { now, store, connections } = ctx
  const {
    runningBySchedule,
    runningBySession,
    retiringScheduleExecutors,
    purgedSessionByExecutor,
    inFlightTasks,
  } = state

  function defaultStopExecutor(executor: Executor, why: string): void {
    if (executor.run.ended !== undefined || executor.run.stopping) return
    executor.run.stopping = true
    send(executor, { t: 'bye', why })
    void ctx.runStops?.escalateStop?.(executor)
  }

  function stopExecutor(executor: Executor, why: string): void {
    if (executor.run.ended !== undefined || executor.run.stopping) return
    const stop = config.stopExecutor ?? defaultStopExecutor
    stop(executor, why)
  }

  function stopExecutorIfUnwatched(executor: Executor | undefined, why: string): void {
    if (executor === undefined || executor.run.ended !== undefined || executor.run.stopping) return
    if (connections.watching(executor).length > 0) return
    stopExecutor(executor, why)
  }

  function commitRunSettlement(
    active: ActiveScheduleRun,
    outcome: ScheduleRunFinalOutcome,
    summary: string | null,
    error: string | null,
  ): void {
    runningBySchedule.delete(active.scheduleId)
    runningBySession.delete(active.sessionId)
    if (ctx.storeClosed) return

    const endedAt = now()
    const isOnceNonManual = active.triggerKind === 'once' && !active.manual
    const result = store.schedules.finishRun({
      runId: active.runId,
      outcome,
      endedAt,
      summary,
      error,
      finalEntryId: active.lastAssistantEntry ?? null,
      faultThreshold: config.faultThreshold,
      ...(isOnceNonManual ? { nextStatus: 'completed' as const, nextRunAt: null } : {}),
    })
    if (result !== undefined) {
      if (result.becameFaulted) {
        broadcaster.broadcastChanged('faulted', active.scheduleId, result.schedule, undefined, error ?? '连续失败 3 次已自动暂停')
      } else if (isOnceNonManual && result.schedule !== undefined) {
        broadcaster.broadcastChanged('completed', active.scheduleId, result.schedule)
      }
      if (result.run.outcome === 'failed') {
        ctx.mobilePush?.(result.becameFaulted ? 'faulted' : 'failed', result.run.id, ctx.cluster.getSelfNodeId())
      } else if (result.run.outcome === 'succeeded' && result.run.inboxStatus === 'unread') {
        ctx.mobilePush?.('report', result.run.id, ctx.cluster.getSelfNodeId())
      }
      broadcaster.broadcastInboxChanged(result.run)
    }
    const queuedReply = store.serviceFor(active.sessionId).inputs.list().some(row =>
      row.input.origin === 'user' && (canAutoConsume(row) || row.state === 'executing'))
    if (result?.run.inboxStatus !== 'promoted' && !queuedReply) {
      stopExecutorIfUnwatched(active.executor, '定时任务执行完毕')
    }
    onSettled()
  }

  async function readPersistedEntryText(sessionId: string, entryId: number): Promise<string | null> {
    for await (const entry of store.readEntries(sessionId, { from: entryId, to: entryId })) {
      if ('text' in entry.content && typeof entry.content.text === 'string') {
        const clipped = clipText(entry.content.text, SUMMARY_MAX_CHARS)
        return clipped === '' ? null : clipped
      }
    }
    return null
  }

  function finalizeActiveRun(
    active: ActiveScheduleRun,
    outcome: ScheduleRunFinalOutcome,
    fallbackError?: string,
  ): void {
    if (active.finalizing) return
    active.finalizing = true
    const error = outcome === 'succeeded'
      ? null
      : (fallbackError ?? active.error ?? (outcome === 'interrupted' ? '运行已中断' : '任务执行失败'))

    const apply = (extracted: string | null): void => {
      const streamed = clipText(active.streamedText, SUMMARY_MAX_CHARS)
      const summary = extracted ?? (streamed === '' ? null : streamed)
      commitRunSettlement(active, outcome, summary, error)
    }

    if (config.extractSummary !== undefined) {
      const res = config.extractSummary(active.sessionId, active.lastAssistantEntry)
      if (res instanceof Promise) {
        const task = res
          .then((text) => apply(text === null ? null : clipText(text, SUMMARY_MAX_CHARS) || null))
          .catch(() => apply(null))
          .finally(() => { inFlightTasks.delete(task) })
        inFlightTasks.add(task)
        return
      }
      apply(res === null ? null : clipText(res, SUMMARY_MAX_CHARS) || null)
      return
    }

    if (active.lastAssistantEntry === undefined || ctx.storeClosed) {
      apply(null)
      return
    }

    const task = readPersistedEntryText(active.sessionId, active.lastAssistantEntry)
      .then(apply, () => apply(null))
      .finally(() => { inFlightTasks.delete(task) })
    inFlightTasks.add(task)
  }

  function hasActiveScheduleRun(executor: Executor): boolean {
    if (executor.run.session !== null && runningBySession.has(executor.run.session)) {
      return true
    }
    for (const active of runningBySchedule.values()) {
      if (active.executor === executor) return true
    }
    return false
  }

  function isScheduleTurn(executor: Executor): boolean {
    if (hasActiveScheduleRun(executor)) return true
    if (retiringScheduleExecutors.has(executor)) return true
    if (executor.run.session !== null && !ctx.storeClosed) {
      const run = store.schedules.getRunBySession(executor.run.session)
      if (run !== undefined && run.inboxStatus !== 'promoted') return true
    }
    return false
  }

  function isScheduleSessionRunning(sessionId: string): boolean {
    return runningBySession.has(sessionId)
  }

  function handleExecutorRetired(executor: Executor, reason: string): boolean {
    retiringScheduleExecutors.delete(executor)
    const purgedSession = purgedSessionByExecutor.get(executor)
    if (purgedSession !== undefined) {
      purgedSessionByExecutor.delete(executor)
      if (!ctx.storeClosed) {
        store.schedules.purgeUnpromotedSession(purgedSession)
      }
    }
    const active = [...runningBySchedule.values()].find(
      (entry) => entry.executor === executor || (executor.run.session !== null && entry.sessionId === executor.run.session),
    )
    if (active !== undefined && !active.finalizing) {
      finalizeActiveRun(active, 'interrupted', `执行进程提前退出：${reason}`)
      return true
    }
    return false
  }

  function handleActiveRunEvent(executor: Executor, event: KernelEvent): boolean {
    const session = executor.run.session
    const active = session === null ? undefined : runningBySession.get(session)
    if (active === undefined || active.finalizing) return false

    if (active.executor === undefined) active.executor = executor
    if (event.kind === 'input.settled') {
      const matchesRun = active.inputRef !== undefined ? event.data.ref === active.inputRef : !active.turnStarted
      if (event.data.ok === false && matchesRun) {
        finalizeActiveRun(active, 'failed', event.data.reason ?? '定时任务输入被拒绝')
        return true
      }
    } else if (event.kind === 'turn.start') {
      active.turnStarted = true
    } else if (event.kind === 'model.call.start') {
      active.streamedText = ''
    } else if (event.kind === 'model.delta' && event.data.channel === 'text') {
      if (active.streamedText.length < STREAMED_TEXT_MAX_CHARS) {
        active.streamedText = `${active.streamedText}${event.data.text}`.slice(0, STREAMED_TEXT_MAX_CHARS)
      }
    } else if (event.kind === 'message.assistant') {
      active.lastAssistantEntry = event.data.entry
    } else if (event.kind === 'error') {
      active.error = event.data.message
    } else if (event.kind === 'model.error') {
      const tier = event.data.tier === 'transient' ? '瞬时' : event.data.tier === 'context-limit' ? '超限' : '终态'
      const provider = event.data.provider?.trim() || undefined
      const model = event.data.model?.trim() || undefined
      const target = provider && model ? `${provider}/${model}` : (model ?? provider)
      const head = target === undefined ? `模型错误（${tier}）` : `模型错误（${tier} · ${target}）`
      active.error = `${head}：${event.data.message}`
    } else if (event.kind === 'turn.end' && !event.data.continues) {
      const outcome: ScheduleRunFinalOutcome =
        event.data.reason === 'settled'
          ? 'succeeded'
          : event.data.reason === 'aborted'
            ? 'interrupted'
            : 'failed'
      finalizeActiveRun(active, outcome)
      return true
    }
    return false
  }

  async function flush(): Promise<void> {
    while (inFlightTasks.size > 0) {
      await Promise.allSettled([...inFlightTasks])
    }
  }

  return {
    stopExecutor,
    stopExecutorIfUnwatched,
    commitRunSettlement,
    finalizeActiveRun,
    hasActiveScheduleRun,
    isScheduleTurn,
    isScheduleSessionRunning,
    handleExecutorRetired,
    handleActiveRunEvent,
    flush,
  }
}
