/**
 * Manager 定时任务调度器的公开契约与内部共享状态类型。
 * 纯类型定义模块，不产生任何运行时依赖，保证 `scheduler-*.ts` 子模块构成严格单向 DAG。
 */

import type {
  AgentModelConfig,
  ModelSwitchRequest,
  ScheduleChangedAction,
  ScheduleExecutorRequest,
  ScheduleInboxStatus,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTrigger,
  TurnOrigin,
} from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import type { Executor } from '../executor-control.ts'

export type TimerHandle = ReturnType<typeof setTimeout>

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

export type SchedulerConfig = {
  readonly timers: SchedulerTimerPort
  readonly maxTimerChunkMs: number
  readonly onceGraceMs: number
  readonly periodicJitterMs: number
  readonly faultThreshold: number
  readonly launchRun?: (request: ScheduleLaunchRequest) => ScheduleLaunchOutcome
  readonly extractSummary?: (sessionId: string, entryId?: number) => string | null | Promise<string | null>
  readonly stopExecutor?: (executor: Executor, why: string) => void
}

export type QueuedTrigger = {
  readonly scheduleId: string
  readonly scheduledFor: number
  readonly workspaceKey: string
  readonly manual: boolean
}

export type ActiveScheduleRun = {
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

export type ConfirmModelNote = {
  readonly model?: ModelSwitchRequest
  readonly origin?: 'inherited' | 'explicit' | 'default' | 'unchanged'
}

export type ScheduleModelResolution =
  | { readonly ok: true; readonly selection: AgentModelConfig }
  | { readonly ok: false; readonly reason: string; readonly emptyProviders: boolean }

export type SchedulerRuntimeState = {
  timer: TimerHandle | undefined
  timerTarget: number | null
  revision: number
  ready: boolean
  stopped: boolean
  readonly runningBySchedule: Map<string, ActiveScheduleRun>
  readonly runningBySession: Map<string, ActiveScheduleRun>
  readonly retiringScheduleExecutors: WeakSet<Executor>
  readonly purgedSessionByExecutor: WeakMap<Executor, string>
  readonly queuedBySchedule: Set<string>
  readonly workspaceQueues: Map<string, QueuedTrigger[]>
  readonly inFlightTasks: Set<Promise<void>>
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
