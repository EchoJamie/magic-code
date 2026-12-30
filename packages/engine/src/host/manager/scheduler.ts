/**
 * Engine Manager 侧定时任务调度器与收件箱隔离协调件。
 *
 * 职责：
 * - 全 Manager 唯一 `setTimeout`，指向最早活跃任务的 `nextRunAt`，单跳最多 24h 分片防 32 位溢出；
 * - 启动与休眠恢复：`running` 残留行收口为 `interrupted`；周期任务不补发积压；`once` 15m 宽限内补跑一次，超时显式写过期报告进 Inbox；
 * - 同任务不重叠、同归一化工作区 FIFO 串行排队、前台会话活跃时自动让位并在前台 `turn.end`（或回到 `waiting`）后唤醒；
 * - 连续失败 3 次自动熔断为 `faulted`（暂停）并经 `schedule.changed` / `schedule.inbox.changed` 暴露；
 * - 冷启动独立执行者（`origin: 'schedule'`），仅在用户提示头部轻量注入上次运行摘要，保持静态系统提示前缀不变以保护提示缓存。
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  AgentModelConfig,
  ChoiceInputAnswer,
  ChoiceInputQuestion,
  EventDataOf,
  ModelChoice,
  ModelSwitchRequest,
  ReasoningSetting,
  ScheduleChangedAction,
  ScheduleCommand,
  ScheduleExecutorRequest,
  ScheduleInboxStatus,
  ScheduleRecord,
  ScheduleRunFinalOutcome,
  ScheduleRunRecord,
  ScheduleTrigger,
  TurnOrigin,
} from '@magic/protocol'
import {
  DEFAULT_ONCE_GRACE_MS,
  DEFAULT_PERIODIC_JITTER_MS,
  DEFAULT_SCHEDULE_FAULT_THRESHOLD,
  MAX_TIMER_CHUNK_MS,
  canAutoConsume,
  computeNextRunAt,
  evaluateTriggerRecovery,
  formatScheduleCadence,
  nextTimerDelayMs,
  validateScheduleTrigger,
} from '../../data/index.ts'
import { effectiveDefaultTier, loadConfig } from '../../state/index.ts'
import { resolveManagedModelSync } from '../../state/agent-models.ts'
import { tierForModel } from '../../state/observation.ts'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import type { ManagerContext } from './context.ts'

export const SCHEDULE_CONFIRM_TITLE_PREFIX = '确认定时任务：'
const SUMMARY_MAX_CHARS = 240
const PRIOR_SUMMARY_MAX_CHARS = 160
const PROMPT_PREVIEW_MAX_CHARS = 200

type TimerHandle = ReturnType<typeof setTimeout>

export type SchedulerTimerPort = {
  readonly setTimeout: (fn: () => void, ms: number) => TimerHandle
  readonly clearTimeout: (handle: TimerHandle) => void
}

export type ScheduleLaunchRequest = {
  readonly schedule: ScheduleRecord
  readonly run: ScheduleRunRecord
  readonly promptText: string
  readonly workspaceKey: string
  readonly manual: boolean
  readonly resolvedModel?: AgentModelConfig
  readonly onInputRef?: (ref: string) => void
}

export type ScheduleLaunchOutcome =
  | { readonly ok: true; readonly executor?: Executor }
  | { readonly ok: false; readonly error: string }

export type ScheduleMutationPayload = ScheduleExecutorRequest

export type ScheduleMutationOutcome =
  | {
      readonly ok: true
      readonly schedule?: ScheduleRecord
      readonly deletedId?: string
      readonly note?: string
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly cancelled?: true
    }

export type SchedulerOptions = {
  readonly timers?: SchedulerTimerPort
  readonly maxTimerChunkMs?: number
  readonly onceGraceMs?: number
  readonly periodicJitterMs?: number
  readonly faultThreshold?: number
  readonly launchRun?: (request: ScheduleLaunchRequest) => ScheduleLaunchOutcome
  readonly extractSummary?: (sessionId: string, entryId?: number) => string | null | Promise<string | null>
  readonly stopExecutor?: (executor: Executor, why: string) => void
}

type QueuedTrigger = {
  readonly scheduleId: string
  readonly scheduledFor: number
  readonly workspaceKey: string
  readonly manual: boolean
}

type ActiveScheduleRun = {
  readonly scheduleId: string
  readonly runId: string
  readonly sessionId: string
  readonly scheduledFor: number
  readonly workspaceKey: string
  readonly triggerKind: ScheduleTrigger['kind']
  readonly manual: boolean
  executor?: Executor
  inputRef?: string
  turnStarted: boolean
  lastAssistantEntry?: number
  streamedText: string
  error?: string
  finalizing: boolean
}

export type ManagerScheduler = {
  readonly revision: number
  readonly timerTargetAt: () => number | null
  readonly hasActiveTimer: () => boolean
  readonly isScheduleTurn: (executor: Executor) => boolean
  readonly isScheduleSessionRunning: (sessionId: string) => boolean
  readonly broadcastPromotion: (run: ScheduleRunRecord) => void
  readonly promoteIfNeeded: (sessionId: string, origin?: TurnOrigin, local?: boolean) => boolean
  readonly list: (query?: { readonly workspace?: string }) => readonly ScheduleRecord[]
  readonly runs: (query?: {
    readonly scheduleId?: string
    readonly inboxStatus?: ScheduleInboxStatus
    readonly limit?: number
  }) => readonly ScheduleRunRecord[]
  readonly create: (
    input: {
      readonly title: string
      readonly workspace: string
      readonly prompt: string
      readonly trigger: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    },
    requestId?: string,
  ) => ScheduleRecord
  readonly update: (
    input: {
      readonly id: string
      readonly title?: string
      readonly workspace?: string
      readonly prompt?: string
      readonly trigger?: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    },
    requestId?: string,
  ) => ScheduleRecord | undefined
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
  readonly handleExecutorMutation: (
    executor: Executor,
    request: ScheduleMutationPayload,
  ) => Promise<ScheduleMutationOutcome>
  readonly broadcastCatalog: (targetConn?: ClientConn, requestId?: string, note?: string, workspace?: string) => void
  readonly broadcastRuns: (
    targetConn?: ClientConn,
    query?: {
      readonly requestId?: string
      readonly scheduleId?: string
      readonly inboxStatus?: ScheduleInboxStatus
      readonly limit?: number
      readonly note?: string
    },
  ) => void
  readonly broadcastChanged: (
    action: ScheduleChangedAction,
    scheduleId: string,
    schedule?: ScheduleRecord,
    requestId?: string,
    note?: string,
  ) => void
  readonly broadcastInboxChanged: (run: ScheduleRunRecord, requestId?: string, note?: string) => void
  readonly rearm: () => void
  readonly tick: () => void
  readonly flush: () => Promise<void>
  readonly dispose: () => void
}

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

function clipText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (normalized === '') return ''
  const chars = [...normalized]
  if (chars.length <= maxChars) return normalized
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function formatShortTime(epochMs: number): string {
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

const VALID_MODEL_CHOICES: readonly ModelChoice[] = ['cantrip', 'spell', 'arcane']
const VALID_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] as const

function validateReasoningInput(raw: unknown): ReasoningSetting {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('model.reasoning 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'mode' && key !== 'level' && key !== 'budgetTokens') {
      throw new Error(`model.reasoning 不接受字段 ${key}`)
    }
  }
  if (obj.mode === 'default' || obj.mode === 'off') {
    if (obj.level !== undefined || obj.budgetTokens !== undefined) {
      throw new Error(`model.reasoning mode=${obj.mode} 时不接受 level/budgetTokens`)
    }
    return { mode: obj.mode }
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

function validateModelSwitchInput(model: unknown): ModelSwitchRequest {
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new Error('model 须为对象')
  }
  const obj = model as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'choice' && key !== 'reasoning') {
      throw new Error(`模型选择不接受 ${key}；请选择 Cantrip、Spell 或 Arcane`)
    }
  }
  let choice: ModelChoice | undefined
  if (obj.choice !== undefined) {
    if (typeof obj.choice !== 'string' || !(VALID_MODEL_CHOICES as readonly string[]).includes(obj.choice)) {
      throw new Error('未知模型档位；只能选择 cantrip / spell / arcane')
    }
    choice = obj.choice as ModelChoice
  }
  const reasoning = obj.reasoning === undefined ? undefined : validateReasoningInput(obj.reasoning)
  if (choice === undefined && reasoning === undefined) {
    throw new Error('请选择模型档位，或设置思考等级')
  }
  return {
    ...(choice === undefined ? {} : { choice }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

const tierLabelOf = (choice: ModelChoice): string => choice[0]!.toUpperCase() + choice.slice(1)

function formatModelSwitchLabel(model: ModelSwitchRequest | undefined): string {
  if (model === undefined || model.choice === undefined) return '跟随默认档位'
  const base = tierLabelOf(model.choice)
  const reasoning = model.reasoning
  if (reasoning === undefined || reasoning.mode === 'default') return base
  if (reasoning.mode === 'off') return `${base} · 思考 off`
  if (reasoning.mode === 'level') return `${base} · 思考 ${reasoning.level}`
  return `${base} · 思考 budget:${reasoning.budgetTokens}`
}

type ConfirmModelNote = {
  readonly model?: ModelSwitchRequest
  readonly origin?: 'inherited' | 'explicit' | 'default' | 'unchanged'
}

function buildConfirmationQuestion(
  requestId: string,
  session: string,
  request: ScheduleMutationPayload,
  existing: ScheduleRecord | undefined,
  nowMs: number,
  modelNote?: ConfirmModelNote,
): ChoiceInputQuestion {
  if (request.action === 'create') {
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
  if (request.action === 'update') {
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

export function installScheduler(ctx: ManagerContext, options: SchedulerOptions = {}): ManagerScheduler {
  const { now, store, executors, connections, hooks, questionRequests } = ctx
  const { clients } = connections
  const timers: SchedulerTimerPort = options.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  }
  const maxTimerChunkMs = options.maxTimerChunkMs ?? MAX_TIMER_CHUNK_MS
  const onceGraceMs = options.onceGraceMs ?? DEFAULT_ONCE_GRACE_MS
  const periodicJitterMs = options.periodicJitterMs ?? DEFAULT_PERIODIC_JITTER_MS
  const faultThreshold = options.faultThreshold ?? DEFAULT_SCHEDULE_FAULT_THRESHOLD

  let timer: TimerHandle | undefined
  let timerTarget: number | null = null
  let revision = 0
  let ready = false
  let stopped = false

  const runningBySchedule = new Map<string, ActiveScheduleRun>()
  const runningBySession = new Map<string, ActiveScheduleRun>()
  const retiringScheduleExecutors = new WeakSet<Executor>()
  const purgedSessionByExecutor = new WeakMap<Executor, string>()
  const queuedBySchedule = new Set<string>()
  const workspaceQueues = new Map<string, QueuedTrigger[]>()
  const inFlightTasks = new Set<Promise<void>>()

  const sendToLocalClients = <K extends 'schedule.catalog' | 'schedule.runs' | 'schedule.changed' | 'schedule.inbox.changed'>(
    kind: K,
    data: EventDataOf[K],
    targetConn?: ClientConn,
  ): void => {
    const event = { id: 0, turn: null, at: now(), session: '', kind, data } as unknown as import('@magic/protocol').KernelEvent
    const frame = { t: 'ev' as const, gen: null, event }
    if (targetConn !== undefined) {
      if (!targetConn.link.closed) targetConn.link.send(frame)
      return
    }
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      conn.link.send(frame)
    }
  }

  function broadcastCatalog(targetConn?: ClientConn, requestId?: string, note?: string, workspace?: string): void {
    if (ctx.storeClosed) return
    const query = workspace === undefined ? undefined : { workspace: normalizeScheduleWorkspace(workspace) }
    sendToLocalClients('schedule.catalog', {
      ...(requestId === undefined ? {} : { requestId }),
      schedules: store.schedules.list(query),
      unreadCount: store.schedules.countUnread(),
      ...(note === undefined ? {} : { note }),
    }, targetConn)
  }

  function broadcastRuns(
    targetConn?: ClientConn,
    query?: {
      readonly requestId?: string
      readonly scheduleId?: string
      readonly inboxStatus?: ScheduleInboxStatus
      readonly limit?: number
      readonly note?: string
    },
  ): void {
    if (ctx.storeClosed) return
    const runs = store.schedules.listRuns({
      ...(query?.scheduleId === undefined ? {} : { scheduleId: query.scheduleId }),
      ...(query?.inboxStatus === undefined ? {} : { inboxStatus: query.inboxStatus }),
      ...(query?.limit === undefined ? {} : { limit: query.limit }),
    })
    sendToLocalClients('schedule.runs', {
      ...(query?.requestId === undefined ? {} : { requestId: query.requestId }),
      ...(query?.scheduleId === undefined ? {} : { scheduleId: query.scheduleId }),
      ...(query?.inboxStatus === undefined ? {} : { inboxStatus: query.inboxStatus }),
      runs,
      ...(query?.note === undefined ? {} : { note: query.note }),
    }, targetConn)
  }

  function broadcastChanged(
    action: ScheduleChangedAction,
    scheduleId: string,
    schedule?: ScheduleRecord,
    requestId?: string,
    note?: string,
  ): void {
    if (ctx.storeClosed) return
    revision++
    ctx.native.changed()
    sendToLocalClients('schedule.changed', {
      ...(requestId === undefined ? {} : { requestId }),
      action,
      scheduleId,
      ...(schedule === undefined ? {} : { schedule }),
      ...(note === undefined ? {} : { note }),
    })
  }

  function broadcastInboxChanged(run: ScheduleRunRecord, requestId?: string, note?: string): void {
    if (ctx.storeClosed) return
    revision++
    ctx.native.changed()
    sendToLocalClients('schedule.inbox.changed', {
      ...(requestId === undefined ? {} : { requestId }),
      run,
      unreadCount: store.schedules.countUnread(),
      ...(note === undefined ? {} : { note }),
    })
  }

  function clearCurrentTimer(): void {
    if (timer !== undefined) {
      timers.clearTimeout(timer)
      timer = undefined
    }
    timerTarget = null
  }

  function rearm(): void {
    clearCurrentTimer()
    if (stopped || !ready || ctx.storeClosed) return
    const exclude = new Set<string>([...runningBySchedule.keys(), ...queuedBySchedule])
    const nextAt = store.schedules.nextScheduledAt(exclude)
    const delay = nextTimerDelayMs(nextAt, now(), maxTimerChunkMs)
    if (delay === null) return
    timerTarget = nextAt
    const handle = timers.setTimeout(() => {
      timer = undefined
      timerTarget = null
      onTimerTick()
    }, delay)
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      ;(handle as { unref: () => void }).unref()
    }
    timer = handle
  }

  function executorWorkspaces(executor: Executor): readonly string[] {
    if (executor.run.workspace.length > 0) {
      return executor.run.workspace.map((root) => {
        try {
          return normalizeScheduleWorkspace(root)
        } catch {
          return resolve(root)
        }
      })
    }
    if (executor.run.session !== null && !ctx.storeClosed) {
      try {
        const saved = store.readSessionSummary(executor.run.session)?.workspace
        if (saved !== undefined && saved.length > 0) {
          return saved.map((root) => {
            try {
              return normalizeScheduleWorkspace(root)
            } catch {
              return resolve(root)
            }
          })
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

  function defaultStopExecutor(executor: Executor, why: string): void {
    if (executor.run.ended !== undefined || executor.run.stopping) return
    executor.run.stopping = true
    send(executor, { t: 'bye', why })
    void ctx.runStops?.escalateStop?.(executor)
  }

  function stopExecutorIfUnwatched(executor: Executor | undefined, why: string): void {
    if (executor === undefined || executor.run.ended !== undefined || executor.run.stopping) return
    if (connections.watching(executor).length > 0) return
    const stop = options.stopExecutor ?? defaultStopExecutor
    stop(executor, why)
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
      faultThreshold,
      ...(isOnceNonManual ? { nextStatus: 'completed' as const, nextRunAt: null } : {}),
    })
    if (result !== undefined) {
      if (result.becameFaulted) {
        broadcastChanged('faulted', active.scheduleId, result.schedule, undefined, error ?? '连续失败 3 次已自动暂停')
      } else if (isOnceNonManual && result.schedule !== undefined) {
        broadcastChanged('completed', active.scheduleId, result.schedule)
      }
      if (result.run.outcome === 'failed') {
        ctx.mobilePush?.(result.becameFaulted ? 'faulted' : 'failed', result.run.id, ctx.cluster.getSelfNodeId())
      } else if (result.run.outcome === 'succeeded' && result.run.inboxStatus === 'unread') {
        ctx.mobilePush?.('report', result.run.id, ctx.cluster.getSelfNodeId())
      }
      broadcastInboxChanged(result.run)
    }
    const queuedReply = store.serviceFor(active.sessionId).inputs.list().some(row =>
      row.input.origin === 'user' && (canAutoConsume(row) || row.state === 'executing'))
    if (result?.run.inboxStatus !== 'promoted' && !queuedReply) stopExecutorIfUnwatched(active.executor, '定时任务执行完毕')
    drainQueues()
    rearm()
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
    const error = outcome === 'succeeded' ? null : (fallbackError ?? active.error ?? (outcome === 'interrupted' ? '运行已中断' : '任务执行失败'))

    const apply = (extracted: string | null): void => {
      const streamed = clipText(active.streamedText, SUMMARY_MAX_CHARS)
      const summary = extracted ?? (streamed === '' ? null : streamed)
      commitRunSettlement(active, outcome, summary, error)
    }

    if (options.extractSummary !== undefined) {
      const res = options.extractSummary(active.sessionId, active.lastAssistantEntry)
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

  function loadConfigSafe() {
    try {
      return loadConfig({ magic: ctx.options.magic })
    } catch {
      return undefined
    }
  }

  function resolveCallerModel(executor: Executor): ModelSwitchRequest | undefined {
    const live = executor.run.model
    if (live !== undefined) {
      return {
        choice: live.choice,
        ...(live.reasoning === undefined ? {} : { reasoning: live.reasoning }),
      }
    }
    const session = executor.run.session
    if (session === null || ctx.storeClosed) return undefined
    const effective = ctx.sessionEffectiveModel?.(session)
    if (effective !== undefined) {
      return {
        choice: effective.choice,
        ...(effective.reasoning === undefined ? {} : { reasoning: effective.reasoning }),
      }
    }
    const member = store.collaboration.getMemberBySession(session)
    const summary = store.readSessionSummary(session)
    if (summary?.modelChoice !== undefined) {
      const reasoning = member?.model !== undefined && member.model.choice === summary.modelChoice
        ? member.model.reasoning
        : undefined
      return {
        choice: summary.modelChoice,
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    }
    if (summary?.model !== undefined && summary.modelProvider !== undefined) {
      const loaded = loadConfigSafe()
      const choice = tierForModel(loaded?.config.models, summary.modelProvider, summary.model, loaded?.config.defaultTier)
      const reasoning = member?.model !== undefined
        && member.model.choice === choice
        && member.model.provider === summary.modelProvider
        && member.model.model === summary.model
        ? member.model.reasoning
        : undefined
      return { choice, ...(reasoning === undefined ? {} : { reasoning }) }
    }
    if (member?.model !== undefined) {
      return {
        choice: member.model.choice,
        ...(member.model.reasoning === undefined ? {} : { reasoning: member.model.reasoning }),
      }
    }
    return undefined
  }

  function resolveScheduleModel(
    model: ModelSwitchRequest | undefined,
    environment?: Readonly<Record<string, string>>,
  ):
    | { readonly ok: true; readonly selection: AgentModelConfig }
    | { readonly ok: false; readonly reason: string; readonly emptyProviders: boolean } {
    let emptyProviders = true
    try {
      const loaded = loadConfig({ magic: ctx.options.magic })
      emptyProviders = Object.keys(loaded.config.providers).length === 0
      const normalizedRequest = model === undefined
        ? undefined
        : {
            choice: model.choice ?? effectiveDefaultTier(loaded.config.defaultTier, loaded.config.models),
            ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
          }
      const selection = resolveManagedModelSync({
        magic: ctx.options.magic,
        environment: environment ?? ctx.workerEnvironment?.() ?? {},
        ...(normalizedRequest === undefined ? {} : { model: normalizedRequest }),
        requireApiKey: false,
      })
      return { ok: true, selection }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        emptyProviders,
      }
    }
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
    if (stopped || ctx.storeClosed) return
    const schedule = store.schedules.get(item.scheduleId)
    if (schedule === undefined) return
    if (runningBySchedule.has(schedule.id)) return

    const at = now()
    const sessionId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    store.createSession(sessionId, at, 'schedule')
    store.anchorSessionWorkspace(sessionId, [schedule.workspace])
    store.setSessionTitle(sessionId, schedule.title, at)

    const resolvedModelOutcome = resolveScheduleModel(schedule.model)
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
      commitRunSettlement(active, 'failed', null, resolvedModelOutcome.reason)
      return
    }

    const launch = options.launchRun ?? defaultLaunchRun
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
      commitRunSettlement(active, 'failed', null, outcome.error)
      return
    }
    active.executor = outcome.executor
    broadcastChanged('triggered', schedule.id, schedule)
  }

  function drainQueues(justEndedExecutor?: Executor): void {
    if (stopped || ctx.storeClosed) return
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
    if (updated !== undefined) broadcastChanged('completed', schedule.id, updated, undefined, reason)
    broadcastInboxChanged(run, undefined, reason)
  }

  function faultSchedule(id: string, at: number, reason: string): void {
    const updated = store.schedules.setStatus(id, 'faulted', null, at)
    if (updated === undefined) return
    broadcastChanged('faulted', id, updated, undefined, reason)
    ctx.mobilePush?.('schedule', id, ctx.cluster.getSelfNodeId())
  }

  function reconcileDue(at: number): void {
    if (stopped || ctx.storeClosed) return
    const activeSchedules = store.schedules.list({ status: 'active' })
    for (const schedule of activeSchedules) {
      if (runningBySchedule.has(schedule.id) || queuedBySchedule.has(schedule.id)) {
        // 运行或排队期间若周期任务的 nextRunAt 再次过期，向前推进避免完成后立即双触发或空转。
        if (schedule.trigger.kind !== 'once' && schedule.nextRunAt !== null && schedule.nextRunAt <= at) {
          try {
            const nextRunAt = computeNextRunAt(schedule.trigger, at)
            const updated = store.schedules.update({ id: schedule.id, nextRunAt, now: at })
            if (updated !== undefined) broadcastChanged('updated', schedule.id, updated)
          } catch (error) {
            faultSchedule(schedule.id, at, error instanceof Error ? error.message : String(error))
          }
        }
        continue
      }
      // `once` 任务在开跑瞬间已清空 nextRunAt；若已存在运行记录（如崩溃恢复收口），只需补标 completed 防止重复写过期报告。
      if (schedule.trigger.kind === 'once' && schedule.nextRunAt === null) {
        const existingRuns = store.schedules.listRuns({ scheduleId: schedule.id, limit: 1 })
        if (existingRuns.length > 0) {
          const updated = store.schedules.setStatus(schedule.id, 'completed', null, at)
          if (updated !== undefined) broadcastChanged('completed', schedule.id, updated)
          continue
        }
      }
      let decision
      try {
        decision = evaluateTriggerRecovery(schedule.trigger, schedule.nextRunAt, at, {
          onceGraceMs,
          periodicJitterMs,
        })
      } catch (error) {
        faultSchedule(schedule.id, at, error instanceof Error ? error.message : String(error))
        continue
      }
      if (decision.kind === 'idle') {
        if (decision.nextRunAt !== schedule.nextRunAt) {
          const updated = store.schedules.update({ id: schedule.id, nextRunAt: decision.nextRunAt, now: at })
          if (updated !== undefined) broadcastChanged('updated', schedule.id, updated)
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
      enqueue({
        scheduleId: schedule.id,
        scheduledFor: decision.scheduledFor,
        workspaceKey,
        manual: false,
      })
    }
  }

  function onTimerTick(): void {
    if (stopped || ctx.storeClosed) return
    reconcileDue(now())
    drainQueues()
    rearm()
  }

  function recoverOnReady(): void {
    if (stopped || ctx.storeClosed) return
    ready = true
    const at = now()
    const recovered = store.schedules.recoverInterruptedRuns(at)
    for (const run of recovered) {
      broadcastInboxChanged(run)
    }
    reconcileDue(at)
    drainQueues()
    rearm()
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

  function promoteIfNeeded(sessionId: string, origin?: TurnOrigin, local?: boolean): boolean {
    if (local === true) return false
    if (origin !== undefined && origin !== 'user') return false
    if (ctx.storeClosed) return false
    const result = store.schedules.promoteSessionRun(sessionId, now())
    if (!result.promoted || result.run === undefined) return false
    broadcastPromotion(result.run)
    return true
  }

  function broadcastPromotion(run: ScheduleRunRecord) {
    broadcastInboxChanged(run)
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      void ctx.catalog(conn)
    }
  }

  function create(
    input: {
      readonly title: string
      readonly workspace: string
      readonly prompt: string
      readonly trigger: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    },
    requestId?: string,
  ): ScheduleRecord {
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
    let normalizedModel: ModelSwitchRequest | null = null
    if (input.model !== undefined) {
      const sanitized = validateModelSwitchInput(input.model)
      const loaded = loadConfigSafe()
      normalizedModel = {
        choice: sanitized.choice ?? effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models),
        ...(sanitized.reasoning === undefined ? {} : { reasoning: sanitized.reasoning }),
      }
      const validated = resolveScheduleModel(normalizedModel)
      if (!validated.ok && !validated.emptyProviders) {
        throw new Error(validated.reason)
      }
    }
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
    broadcastChanged('created', created.id, created, requestId)
    rearm()
    return created
  }

  function update(
    input: {
      readonly id: string
      readonly title?: string
      readonly workspace?: string
      readonly prompt?: string
      readonly trigger?: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    },
    requestId?: string,
  ): ScheduleRecord | undefined {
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
    let normalizedModel: ModelSwitchRequest | undefined
    if (input.model !== undefined) {
      const sanitized = validateModelSwitchInput(input.model)
      const loaded = loadConfigSafe()
      normalizedModel = {
        choice: sanitized.choice ?? existing.model?.choice ?? effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models),
        ...(sanitized.reasoning === undefined ? {} : { reasoning: sanitized.reasoning }),
      }
      const validated = resolveScheduleModel(normalizedModel)
      if (!validated.ok && !validated.emptyProviders) {
        throw new Error(validated.reason)
      }
    }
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
      const queued = findQueued(updated.id)
      if (queued !== undefined) {
        if (input.trigger !== undefined && !queued.item.manual) {
          removeFromQueue(updated.id)
        } else if (workspace !== undefined && workspace !== queued.workspaceKey) {
          const removedQueued = removeFromQueue(updated.id)
          if (removedQueued !== undefined) {
            enqueue({ ...removedQueued, workspaceKey: workspace })
          }
        }
      }
      broadcastChanged('updated', updated.id, updated, requestId)
      rearm()
      drainQueues()
    }
    return updated
  }

  function pause(id: string, requestId?: string): ScheduleRecord | undefined {
    removeFromQueue(id)
    const updated = store.schedules.setStatus(id, 'paused', null, now())
    if (updated !== undefined) {
      broadcastChanged('paused', updated.id, updated, requestId)
      rearm()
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
      broadcastChanged('resumed', updated.id, updated, requestId)
      rearm()
    }
    return updated
  }

  function remove(id: string, requestId?: string): boolean {
    removeFromQueue(id)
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
      const stop = options.stopExecutor ?? defaultStopExecutor
      for (const executor of executorsToStop) {
        retiringScheduleExecutors.add(executor)
        if (executor.run.session !== null && unpromotedIds.has(executor.run.session)) {
          purgedSessionByExecutor.set(executor, executor.run.session)
        }
        if (executor.run.ended === undefined && !executor.run.stopping) {
          stop(executor, '定时任务已删除')
        }
      }
      broadcastChanged('deleted', id, undefined, requestId)
      // 删除调度会连带移除其收件箱运行记录，广播一次 catalog 同步最新 unreadCount。
      broadcastCatalog(undefined, requestId)
      drainQueues()
      rearm()
    }
    return removed
  }

  function runNow(
    id: string,
    requestId?: string,
  ): { readonly ok: boolean; readonly note?: string; readonly schedule?: ScheduleRecord } {
    const schedule = store.schedules.get(id)
    if (schedule === undefined) return { ok: false, note: `未找到定时任务：${id}` }
    const queued = enqueue({
      scheduleId: schedule.id,
      scheduledFor: now(),
      workspaceKey: normalizeScheduleWorkspace(schedule.workspace),
      manual: true,
    })
    if (!queued) {
      return { ok: false, note: '该定时任务已在运行或排队中，已跳过重复触发', schedule }
    }
    broadcastChanged('triggered', schedule.id, schedule, requestId, '已加入执行队列')
    drainQueues()
    return { ok: true, schedule }
  }

  function setInboxStatus(
    runId: string,
    status: Exclude<ScheduleInboxStatus, 'promoted'>,
    requestId?: string,
  ): ScheduleRunRecord | undefined {
    const updated = store.schedules.setInboxStatus(runId, status)
    if (updated !== undefined) {
      broadcastInboxChanged(updated, requestId)
    }
    return updated
  }

  function applyMutation(request: ScheduleMutationPayload): ScheduleMutationOutcome {
    if (request.action === 'create') {
      const schedule = create(request)
      return { ok: true, schedule }
    }
    if (request.action === 'update') {
      const schedule = update(request)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    if (request.action === 'pause') {
      const schedule = pause(request.id)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    if (request.action === 'resume') {
      const schedule = resume(request.id)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    const deleted = remove(request.id)
    return deleted
      ? { ok: true, deletedId: request.id }
      : { ok: false, reason: `未找到定时任务：${request.id}` }
  }

  async function handleExecutorMutation(
    executor: Executor,
    request: ScheduleMutationPayload,
  ): Promise<ScheduleMutationOutcome> {
    if (stopped || ctx.storeClosed) {
      return { ok: false, reason: 'Engine 正在停止，未执行定时任务变更' }
    }
    if (isScheduleTurn(executor)) {
      return { ok: false, reason: '定时任务无人值守执行中禁止变更定时任务（防止递归自调度）' }
    }
    const session = executor.run.session
    if (session === null) {
      return { ok: false, reason: '执行身份尚未绑定会话，无法发起定时任务变更确认' }
    }
    const existing = request.action === 'create' ? undefined : store.schedules.get(request.id)
    if (request.action !== 'create' && existing === undefined) {
      return { ok: false, reason: `未找到定时任务：${request.id}` }
    }
    let effectiveRequest: ScheduleMutationPayload = request
    let modelNote: ConfirmModelNote | undefined
    if (request.action === 'create') {
      if (request.title.trim() === '') return { ok: false, reason: '定时任务标题不能为空' }
      if (request.prompt.trim() === '') return { ok: false, reason: '定时任务内容不能为空' }
      try {
        validateScheduleTrigger(request.trigger)
        normalizeScheduleWorkspace(request.workspace)
        const nextRun = computeNextRunAt(request.trigger, now())
        if (request.trigger.kind === 'once' && nextRun === null) {
          return { ok: false, reason: '单次定时任务的触发时间必须晚于当前时间' }
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      const callerModel = resolveCallerModel(executor)
      let effectiveModel: ModelSwitchRequest
      let origin: 'inherited' | 'explicit' | 'default'
      if (request.model === undefined) {
        if (callerModel !== undefined) {
          effectiveModel = callerModel
          origin = 'inherited'
        } else {
          const loaded = loadConfigSafe()
          effectiveModel = { choice: effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models) }
          origin = 'default'
        }
      } else {
        let sanitized: ModelSwitchRequest
        try {
          sanitized = validateModelSwitchInput(request.model)
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
        const loaded = loadConfigSafe()
        effectiveModel = {
          choice: sanitized.choice ?? callerModel?.choice ?? effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models),
          ...(sanitized.reasoning === undefined ? {} : { reasoning: sanitized.reasoning }),
        }
        origin = 'explicit'
      }
      const validated = resolveScheduleModel(effectiveModel, ctx.environmentFor?.(session)?.env)
      if (!validated.ok && !validated.emptyProviders) {
        return { ok: false, reason: validated.reason }
      }
      effectiveRequest = { ...request, model: effectiveModel }
      modelNote = { model: effectiveModel, origin }
    } else if (request.action === 'update') {
      if (request.title !== undefined && request.title.trim() === '') return { ok: false, reason: '定时任务标题不能为空' }
      if (request.prompt !== undefined && request.prompt.trim() === '') return { ok: false, reason: '定时任务内容不能为空' }
      try {
        if (request.trigger !== undefined) {
          validateScheduleTrigger(request.trigger)
          if (existing?.status === 'active' && computeNextRunAt(request.trigger, now()) === null) {
            return { ok: false, reason: '单次定时任务的触发时间必须晚于当前时间' }
          }
        }
        if (request.workspace !== undefined) normalizeScheduleWorkspace(request.workspace)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      if (request.model !== undefined) {
        let sanitized: ModelSwitchRequest
        try {
          sanitized = validateModelSwitchInput(request.model)
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
        const callerModel = resolveCallerModel(executor)
        const loaded = loadConfigSafe()
        const effectiveModel: ModelSwitchRequest = {
          choice: sanitized.choice ?? existing?.model?.choice ?? callerModel?.choice ?? effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models),
          ...(sanitized.reasoning === undefined ? {} : { reasoning: sanitized.reasoning }),
        }
        const validated = resolveScheduleModel(effectiveModel, ctx.environmentFor?.(session)?.env)
        if (!validated.ok && !validated.emptyProviders) {
          return { ok: false, reason: validated.reason }
        }
        effectiveRequest = { ...request, model: effectiveModel }
        modelNote = { model: effectiveModel, origin: 'explicit' }
      } else {
        modelNote = { model: existing?.model, origin: 'unchanged' }
      }
    } else if (request.action === 'resume' && existing !== undefined) {
      try {
        if (existing.trigger.kind === 'once' && computeNextRunAt(existing.trigger, now()) === null) {
          return { ok: false, reason: '单次定时任务触发时间已过，请先更新触发时间后再恢复' }
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }

    const requestId = crypto.randomUUID()
    let question: ChoiceInputQuestion
    try {
      question = buildConfirmationQuestion(requestId, session, effectiveRequest, existing, now(), modelNote)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }

    return new Promise<ScheduleMutationOutcome>((resolveOutcome) => {
      let settled = false
      const settle = (outcome: ScheduleMutationOutcome): void => {
        if (settled) return
        settled = true
        resolveOutcome(outcome)
      }
      const onAnswer = (answer: ChoiceInputAnswer | undefined): void => {
        if (answer === undefined) {
          settle({ ok: false, cancelled: true, reason: '用户已取消确认' })
          return
        }
        if (answer.action === 'feedback') {
          const reason = answer.text.trim() === '' ? '用户已取消确认' : answer.text.trim()
          settle({ ok: false, cancelled: true, reason })
          return
        }
        try {
          settle(applyMutation(effectiveRequest))
        } catch (error) {
          settle({ ok: false, reason: error instanceof Error ? error.message : String(error) })
        }
      }

      questionRequests.set(requestId, {
        kind: 'choice-input',
        executor,
        question,
        resolve: onAnswer,
      })
      for (const conn of connections.watching(executor)) {
        conn.link.send({ t: 'question.request', question })
      }
      ctx.notify(session, 'needs-you', `question:${requestId}`, `等待确认定时任务：${question.title}`, { session }, now())
      ctx.pushRuns(true)
    })
  }

  function dispose(): void {
    stopped = true
    clearCurrentTimer()
  }

  // —— 接入 MAGIC-26 EngineHookRegistry ——
  hooks.register('onEngineReady', {
    id: 'engine.scheduler-recover',
    tier: 'builtin',
    order: 0,
    run: () => {
      recoverOnReady()
    },
  })

  hooks.register('onEngineStopping', {
    id: 'engine.scheduler-stop',
    tier: 'builtin',
    order: -250,
    run: () => {
      dispose()
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.schedule-run',
    tier: 'builtin',
    order: -50,
    run({ input: { executor } }) {
      return hasActiveScheduleRun(executor)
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
        if (runningBySession.has(member)) {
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
        return
      }
      drainQueues()
    },
  })

  hooks.onKernelEvent(['input.settled', 'turn.start', 'model.call.start', 'model.delta', 'message.assistant', 'error', 'model.error', 'turn.end', 'agent.state'], {
    id: 'scheduler.kernel-events',
    tier: 'builtin',
    order: -50,
    run({ input: { executor, event } }) {
      const session = executor.run.session
      const active = session === null ? undefined : runningBySession.get(session)
      if (active !== undefined && !active.finalizing) {
        if (active.executor === undefined) active.executor = executor
        if (event.kind === 'input.settled') {
          const matchesRun = active.inputRef !== undefined ? event.data.ref === active.inputRef : !active.turnStarted
          if (event.data.ok === false && matchesRun) {
            finalizeActiveRun(active, 'failed', event.data.reason ?? '定时任务输入被拒绝')
            return
          }
        } else if (event.kind === 'turn.start') {
          active.turnStarted = true
        } else if (event.kind === 'model.call.start') {
          active.streamedText = ''
        } else if (event.kind === 'model.delta' && event.data.channel === 'text') {
          if (active.streamedText.length < 2_000) {
            active.streamedText = `${active.streamedText}${event.data.text}`.slice(0, 2_000)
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
          return
        }
      }
      if (event.kind === 'turn.end' && !event.data.continues) {
        drainQueues(executor)
      } else if (event.kind === 'agent.state' && event.data.state === 'waiting') {
        drainQueues()
      }
    },
  })

  return {
    timerTargetAt: () => timerTarget,
    get revision() { return revision },
    hasActiveTimer: () => timer !== undefined,
    isScheduleTurn,
    isScheduleSessionRunning,
    promoteIfNeeded,
    broadcastPromotion,
    list: (query) => store.schedules.list(
      query?.workspace === undefined ? undefined : { workspace: normalizeScheduleWorkspace(query.workspace) },
    ),
    runs: (query) => store.schedules.listRuns(query),
    create,
    update,
    pause,
    resume,
    remove,
    runNow,
    setInboxStatus,
    handleExecutorMutation,
    broadcastCatalog,
    broadcastRuns,
    broadcastChanged,
    broadcastInboxChanged,
    rearm,
    tick: onTimerTick,
    flush: async () => {
      while (inFlightTasks.size > 0) {
        await Promise.allSettled([...inFlightTasks])
      }
    },
    dispose,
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
