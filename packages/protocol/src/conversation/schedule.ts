/**
 * 定时任务（Scheduler）与收件箱（Inbox）的共享协议契约。
 *
 * 零运行时依赖、纯 JSON 可序列化；命令面与事件面与其它控制面消息一致：
 * 调度定义与运行历史持久化在独立 SQLite 表（`schedules` / `schedule_runs`）中，
 * 四类事件仅作读侧答复与状态变更通知，不重复落 `events` 表。
 */

import type { SessionId } from '../shared/ids.ts'
import type { ModelChoice } from '../shared/model.ts'
import type { ModelSwitchRequest } from './control.ts'

/** 触发规则：单次、固定间隔或带 IANA 时区的标准 5 字段 cron。 */
export type ScheduleTrigger =
  | { readonly kind: 'once'; readonly runAt: number }
  | { readonly kind: 'interval'; readonly everyMs: number }
  | { readonly kind: 'cron'; readonly expr: string; readonly timezone: string }

/** 调度定义状态。`faulted` 由连续失败熔断进入，须用户显式恢复（resume）后重新激活。 */
export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'faulted'

/** 单次运行结果状态。 */
export type ScheduleRunOutcome = 'running' | 'succeeded' | 'failed' | 'interrupted'

/** 单次运行的终态（不含进行中）。 */
export type ScheduleRunFinalOutcome = Exclude<ScheduleRunOutcome, 'running'>

/** 收件箱隔离态：未读 / 已归档 / 已晋升为普通会话（首条真实用户回复原子触发）。 */
export type ScheduleInboxStatus = 'unread' | 'archived' | 'promoted'

/** 调度定义记录。 */
export type ScheduleRecord = {
  readonly id: string
  readonly title: string
  readonly workspace: string
  readonly prompt: string
  readonly trigger: ScheduleTrigger
  /** 可选运行模型配置；缺省时在触发运行期按全局 `defaultTier`（兜底 `spell`）解析。 */
  readonly model?: ModelSwitchRequest
  readonly status: ScheduleStatus
  readonly consecutiveFailures: number
  readonly nextRunAt: number | null
  readonly lastRunAt: number | null
  readonly lastRunOutcome: ScheduleRunFinalOutcome | null
  readonly lastRunSummary: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** 单次调度运行记录（与隔离会话 1:1 绑定）。 */
export type ScheduleRunRecord = {
  readonly id: string
  readonly scheduleId: string
  readonly sessionId: SessionId
  readonly scheduledFor: number
  readonly startedAt: number
  readonly endedAt: number | null
  readonly outcome: ScheduleRunOutcome
  readonly summary: string | null
  readonly error: string | null
  readonly inboxStatus: ScheduleInboxStatus
  readonly promotedAt: number | null
  readonly finalEntryId?: number
  /** 实际运行生效的模型档位、连接与精确型号（审计用，历史旧行缺省）。 */
  readonly modelChoice?: ModelChoice
  readonly modelProvider?: string
  readonly modelName?: string
}

// —— 控制面命令 ——

export type ScheduleListCommand = {
  readonly type: 'schedule.list'
  readonly requestId?: string
  readonly workspace?: string
}

export type ScheduleRunsCommand = {
  readonly type: 'schedule.runs'
  readonly requestId?: string
  readonly scheduleId?: string
  readonly inboxStatus?: ScheduleInboxStatus
  readonly limit?: number
}

export type ScheduleCreateCommand = {
  readonly type: 'schedule.create'
  readonly requestId?: string
  readonly title: string
  readonly workspace: string
  readonly prompt: string
  readonly trigger: ScheduleTrigger
  readonly model?: ModelSwitchRequest
}

export type ScheduleUpdateCommand = {
  readonly type: 'schedule.update'
  readonly requestId?: string
  readonly id: string
  readonly title?: string
  readonly workspace?: string
  readonly prompt?: string
  readonly trigger?: ScheduleTrigger
  readonly model?: ModelSwitchRequest
}

export type SchedulePauseCommand = {
  readonly type: 'schedule.pause'
  readonly requestId?: string
  readonly id: string
}

export type ScheduleResumeCommand = {
  readonly type: 'schedule.resume'
  readonly requestId?: string
  readonly id: string
}

export type ScheduleDeleteCommand = {
  readonly type: 'schedule.delete'
  readonly requestId?: string
  readonly id: string
}

export type ScheduleRunNowCommand = {
  readonly type: 'schedule.runNow'
  readonly requestId?: string
  readonly id: string
}

export type ScheduleInboxSetStatusCommand = {
  readonly type: 'schedule.inbox.setStatus'
  readonly requestId?: string
  readonly runId: string
  /** 仅允许在 unread / archived 间整理；promoted 只能由首条真实用户回复原子晋升。 */
  readonly status: Exclude<ScheduleInboxStatus, 'promoted'>
}

export type ScheduleCommand =
  | ScheduleListCommand
  | ScheduleRunsCommand
  | ScheduleCreateCommand
  | ScheduleUpdateCommand
  | SchedulePauseCommand
  | ScheduleResumeCommand
  | ScheduleDeleteCommand
  | ScheduleRunNowCommand
  | ScheduleInboxSetStatusCommand

// —— 事件载荷（均不落 events 表） ——

export type ScheduleCatalogEventData = {
  readonly requestId?: string
  readonly schedules: readonly ScheduleRecord[]
  readonly unreadCount: number
  readonly note?: string
}

export type ScheduleRunsEventData = {
  readonly requestId?: string
  readonly scheduleId?: string
  readonly inboxStatus?: ScheduleInboxStatus
  readonly runs: readonly ScheduleRunRecord[]
  readonly note?: string
}

export type ScheduleChangedAction =
  | 'created'
  | 'updated'
  | 'paused'
  | 'resumed'
  | 'deleted'
  | 'triggered'
  | 'faulted'
  | 'completed'

export type ScheduleChangedEventData = {
  readonly requestId?: string
  readonly action: ScheduleChangedAction
  readonly scheduleId: string
  readonly schedule?: ScheduleRecord
  readonly note?: string
}

export type ScheduleInboxChangedEventData = {
  readonly requestId?: string
  readonly run: ScheduleRunRecord
  readonly unreadCount: number
  readonly note?: string
}

// —— 执行者 ↔ 管理者 写代理契约（与受控 schedule 工具写操作同形） ——

export type ScheduleExecutorRequest =
  | {
      readonly action: 'create'
      readonly title: string
      readonly workspace: string
      readonly prompt: string
      readonly trigger: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    }
  | {
      readonly action: 'update'
      readonly id: string
      readonly title?: string
      readonly workspace?: string
      readonly prompt?: string
      readonly trigger?: ScheduleTrigger
      readonly model?: ModelSwitchRequest
    }
  | { readonly action: 'pause'; readonly id: string }
  | { readonly action: 'resume'; readonly id: string }
  | { readonly action: 'delete'; readonly id: string }

export type ScheduleExecutorReply =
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
