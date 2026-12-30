/**
 * `schedules` / `schedule_runs` 持久层（`ScheduleStore`）。
 *
 * 纪律：
 * - 不自取时钟——时间戳一律由调用方传入；
 * - 连续失败熔断（默认阈值 3）仅对 `failed` 计数，`succeeded` 清零，`interrupted` 不计入故障次数；
 * - `promoted` 是不可逆晋升状态（原子绑定首条真实用户回复），`setInboxStatus` 绝不将其降级回收件箱。
 */

import type { Database } from 'bun:sqlite'
import type {
  ModelChoice,
  ModelSwitchRequest,
  ReasoningSetting,
  ScheduleInboxStatus,
  ScheduleRecord,
  ScheduleRunFinalOutcome,
  ScheduleRunOutcome,
  ScheduleRunRecord,
  ScheduleStatus,
  ScheduleTrigger,
  SessionId,
  SessionKind,
} from '@magic/protocol'
import {
  ATTENTION_DELIVERIES_TABLE,
  ATTENTION_TABLE,
  ENTRIES_TABLE,
  EVENTS_TABLE,
  GOAL_TABLE,
  GOAL_VERDICTS_TABLE,
  INPUTS_TABLE,
  SCHEDULES_TABLE,
  SCHEDULE_RUNS_TABLE,
  SESSIONS_TABLE,
  STEPS_TABLE,
  TURNS_TABLE,
} from './schema.ts'

export const DEFAULT_SCHEDULE_FAULT_THRESHOLD = 3

export type CreateScheduleInput = {
  readonly id: string
  readonly title: string
  readonly workspace: string
  readonly prompt: string
  readonly trigger: ScheduleTrigger
  readonly model?: ModelSwitchRequest | null
  readonly status?: ScheduleStatus
  readonly nextRunAt: number | null
  readonly now: number
}

export type UpdateScheduleInput = {
  readonly id: string
  readonly title?: string
  readonly workspace?: string
  readonly prompt?: string
  readonly trigger?: ScheduleTrigger
  readonly model?: ModelSwitchRequest | null
  readonly status?: ScheduleStatus
  readonly nextRunAt?: number | null
  readonly consecutiveFailures?: number
  readonly now: number
}

export type RecordRunStartInput = {
  readonly id: string
  readonly scheduleId: string
  readonly sessionId: SessionId
  readonly scheduledFor: number
  readonly startedAt: number
  readonly inboxStatus?: ScheduleInboxStatus
  readonly modelChoice?: ModelChoice | null
  readonly modelProvider?: string | null
  readonly modelName?: string | null
}

export type RecordTerminalRunInput = {
  readonly id: string
  readonly scheduleId: string
  readonly sessionId: SessionId
  readonly scheduledFor: number
  readonly at: number
  readonly outcome: ScheduleRunFinalOutcome
  readonly summary?: string | null
  readonly error?: string | null
  readonly finalEntryId?: number | null
  readonly nextStatus?: ScheduleStatus
  readonly nextRunAt?: number | null
  readonly inboxStatus?: ScheduleInboxStatus
  readonly modelChoice?: ModelChoice | null
  readonly modelProvider?: string | null
  readonly modelName?: string | null
  /** 连续失败自动熔断阈值，默认 `DEFAULT_SCHEDULE_FAULT_THRESHOLD`（3）。 */
  readonly faultThreshold?: number
}

export type FinishRunInput = {
  readonly runId: string
  readonly outcome: ScheduleRunFinalOutcome
  readonly endedAt: number
  readonly summary?: string | null
  readonly error?: string | null
  readonly finalEntryId?: number | null
  /** 缺省保留原 `nextRunAt`；传入 `null` 可清空（如单次完成或暂停）。 */
  readonly nextRunAt?: number | null
  /** 缺省保留原状态（除非触发连续失败熔断转为 `faulted`）。 */
  readonly nextStatus?: ScheduleStatus
  /** 连续失败自动熔断阈值，默认 `DEFAULT_SCHEDULE_FAULT_THRESHOLD`（3）。 */
  readonly faultThreshold?: number
}

export type ScheduleListQuery = {
  readonly workspace?: string
  readonly status?: ScheduleStatus
}

export type ScheduleRunsQuery = {
  readonly after?: { readonly startedAt: number; readonly id: string; readonly includeId: boolean }
  readonly finished?: boolean
  readonly scheduleId?: string
  readonly inboxStatus?: ScheduleInboxStatus
  readonly limit?: number
}

export type ScheduleStore = {
  create(input: CreateScheduleInput): ScheduleRecord
  get(id: string): ScheduleRecord | undefined
  list(query?: ScheduleListQuery): readonly ScheduleRecord[]
  update(input: UpdateScheduleInput): ScheduleRecord | undefined
  remove(id: string): boolean
  listDue(now: number): readonly ScheduleRecord[]
  nextScheduledAt(excludeIds?: readonly string[] | ReadonlySet<string>): number | null
  setStatus(
    id: string,
    status: ScheduleStatus,
    nextRunAt: number | null,
    now: number,
    resetFailures?: boolean,
  ): ScheduleRecord | undefined
  recordRunStart(input: RecordRunStartInput): ScheduleRunRecord
  recordTerminalRun(input: RecordTerminalRunInput): {
    readonly run: ScheduleRunRecord
    readonly schedule: ScheduleRecord | undefined
  }
  finishRun(input: FinishRunInput): {
    readonly run: ScheduleRunRecord
    readonly schedule: ScheduleRecord | undefined
    readonly becameFaulted: boolean
  } | undefined
  getRun(runId: string): ScheduleRunRecord | undefined
  getRunBySession(sessionId: SessionId): ScheduleRunRecord | undefined
  listRuns(query?: ScheduleRunsQuery): readonly ScheduleRunRecord[]
  running(): readonly ScheduleRunRecord[]
  countUnread(): number
  setInboxStatus(
    runId: string,
    status: Exclude<ScheduleInboxStatus, 'promoted'>,
  ): ScheduleRunRecord | undefined
  promoteSessionRun(
    sessionId: SessionId,
    now: number,
  ): { readonly promoted: boolean; readonly run?: ScheduleRunRecord }
  unpromotedScheduleSessionIds(): readonly SessionId[]
  recoverInterruptedRuns(now: number, reason?: string): readonly ScheduleRunRecord[]
  /** 仅在 `schedule_runs` 中已无对应记录时清理残留会话数据（防止删除运行中任务后迟到写库复活幽灵会话）。 */
  purgeUnpromotedSession(sessionId: SessionId): boolean
}

type ScheduleRow = {
  readonly id: string
  readonly title: string
  readonly workspace: string
  readonly prompt: string
  readonly trigger_json: string
  readonly model_json: string | null
  readonly status: string
  readonly consecutive_failures: number
  readonly next_run_at: number | null
  readonly last_run_at: number | null
  readonly last_run_outcome: string | null
  readonly last_run_summary: string | null
  readonly created_at: number
  readonly updated_at: number
}

type ScheduleRunRow = {
  readonly id: string
  readonly schedule_id: string
  readonly session_id: string
  readonly scheduled_for: number
  readonly started_at: number
  readonly ended_at: number | null
  readonly outcome: string
  readonly summary: string | null
  readonly error: string | null
  readonly inbox_status: string
  readonly promoted_at: number | null
  readonly final_entry_id: number | null
  readonly model_choice: string | null
  readonly model_provider: string | null
  readonly model_name: string | null
}

const VALID_MODEL_CHOICES: readonly ModelChoice[] = ['cantrip', 'spell', 'arcane']
const VALID_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] as const

function parseStoredReasoning(raw: unknown): ReasoningSetting | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'mode' && key !== 'level' && key !== 'budgetTokens') return undefined
  }
  if (obj.mode === 'default' || obj.mode === 'off') {
    if (obj.level !== undefined || obj.budgetTokens !== undefined) return undefined
    return { mode: obj.mode }
  }
  if (obj.mode === 'level') {
    if (obj.budgetTokens !== undefined) return undefined
    if (typeof obj.level !== 'string' || !(VALID_REASONING_LEVELS as readonly string[]).includes(obj.level)) return undefined
    return { mode: 'level', level: obj.level as (typeof VALID_REASONING_LEVELS)[number] }
  }
  if (obj.mode === 'budget') {
    if (obj.level !== undefined) return undefined
    if (typeof obj.budgetTokens !== 'number' || !Number.isSafeInteger(obj.budgetTokens) || obj.budgetTokens <= 0) return undefined
    return { mode: 'budget', budgetTokens: obj.budgetTokens }
  }
  return undefined
}

function parseStoredModel(raw: string | null): ModelSwitchRequest | undefined {
  if (raw === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'choice' && key !== 'reasoning') return undefined
  }
  let choice: ModelChoice | undefined
  if (obj.choice !== undefined) {
    if (typeof obj.choice !== 'string' || !(VALID_MODEL_CHOICES as readonly string[]).includes(obj.choice)) return undefined
    choice = obj.choice as ModelChoice
  }
  let reasoning: ReasoningSetting | undefined
  if (obj.reasoning !== undefined) {
    reasoning = parseStoredReasoning(obj.reasoning)
    if (reasoning === undefined) return undefined
  }
  if (choice === undefined && reasoning === undefined) return undefined
  return {
    ...(choice === undefined ? {} : { choice }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

function parseStoredChoice(raw: string | null): ModelChoice | undefined {
  if (raw === null || !(VALID_MODEL_CHOICES as readonly string[]).includes(raw)) return undefined
  return raw as ModelChoice
}

function scheduleOfRow(row: ScheduleRow): ScheduleRecord {
  const model = parseStoredModel(row.model_json)
  return {
    id: row.id,
    title: row.title,
    workspace: row.workspace,
    prompt: row.prompt,
    trigger: JSON.parse(row.trigger_json) as ScheduleTrigger,
    ...(model === undefined ? {} : { model }),
    status: row.status as ScheduleStatus,
    consecutiveFailures: row.consecutive_failures,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastRunOutcome: row.last_run_outcome as ScheduleRunFinalOutcome | null,
    lastRunSummary: row.last_run_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function runOfRow(row: ScheduleRunRow): ScheduleRunRecord {
  const modelChoice = parseStoredChoice(row.model_choice)
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    sessionId: row.session_id,
    scheduledFor: row.scheduled_for,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome as ScheduleRunOutcome,
    summary: row.summary,
    error: row.error,
    inboxStatus: row.inbox_status as ScheduleInboxStatus,
    promotedAt: row.promoted_at,
    ...(row.final_entry_id === null ? {} : { finalEntryId: row.final_entry_id }),
    ...(modelChoice === undefined ? {} : { modelChoice }),
    ...(row.model_provider === null ? {} : { modelProvider: row.model_provider }),
    ...(row.model_name === null ? {} : { modelName: row.model_name }),
  }
}

const SCHEDULE_COLUMNS =
  'id, title, workspace, prompt, trigger_json, model_json, status, consecutive_failures, next_run_at, last_run_at, last_run_outcome, last_run_summary, created_at, updated_at'

const RUN_COLUMNS =
  'id, schedule_id, session_id, scheduled_for, started_at, ended_at, outcome, summary, error, inbox_status, promoted_at, final_entry_id, model_choice, model_provider, model_name'

function computePostRunScheduleState(
  scheduleRow: ScheduleRow,
  outcome: ScheduleRunFinalOutcome,
  overrides: {
    readonly nextStatus?: ScheduleStatus
    readonly nextRunAt?: number | null
    readonly faultThreshold?: number
  },
): {
  readonly status: ScheduleStatus
  readonly consecutiveFailures: number
  readonly nextRunAt: number | null
} {
  const threshold = overrides.faultThreshold ?? DEFAULT_SCHEDULE_FAULT_THRESHOLD
  const consecutiveFailures =
    outcome === 'succeeded'
      ? 0
      : outcome === 'failed'
        ? scheduleRow.consecutive_failures + 1
        : scheduleRow.consecutive_failures
  let status = (overrides.nextStatus ?? scheduleRow.status) as ScheduleStatus
  let nextRunAt = overrides.nextRunAt === undefined ? scheduleRow.next_run_at : overrides.nextRunAt
  if (outcome === 'failed' && status === 'active' && threshold > 0 && consecutiveFailures >= threshold) {
    status = 'faulted'
    nextRunAt = null
  }
  return { status, consecutiveFailures, nextRunAt }
}

export function createScheduleStore(db: Database): ScheduleStore {
  const selectById = db.query<ScheduleRow, [string]>(
    `SELECT ${SCHEDULE_COLUMNS} FROM ${SCHEDULES_TABLE} WHERE id = ?`,
  )
  const insertSchedule = db.query<never, {
    $id: string
    $title: string
    $workspace: string
    $prompt: string
    $triggerJson: string
    $modelJson: string | null
    $status: string
    $nextRunAt: number | null
    $createdAt: number
    $updatedAt: number
  }>(
    `INSERT INTO ${SCHEDULES_TABLE}
       (id, title, workspace, prompt, trigger_json, model_json, status, consecutive_failures, next_run_at, created_at, updated_at)
     VALUES ($id, $title, $workspace, $prompt, $triggerJson, $modelJson, $status, 0, $nextRunAt, $createdAt, $updatedAt)`,
  )
  const updateScheduleStmt = db.query<never, {
    $id: string
    $title: string
    $workspace: string
    $prompt: string
    $triggerJson: string
    $modelJson: string | null
    $status: string
    $consecutiveFailures: number
    $nextRunAt: number | null
    $updatedAt: number
  }>(
    `UPDATE ${SCHEDULES_TABLE}
        SET title = $title,
            workspace = $workspace,
            prompt = $prompt,
            trigger_json = $triggerJson,
            model_json = $modelJson,
            status = $status,
            consecutive_failures = $consecutiveFailures,
            next_run_at = $nextRunAt,
            updated_at = $updatedAt
      WHERE id = $id`,
  )
  const selectUnpromotedSessionsBySchedule = db.query<{ session_id: string }, [string]>(
    `SELECT session_id FROM ${SCHEDULE_RUNS_TABLE} WHERE schedule_id = ? AND inbox_status != 'promoted'`,
  )
  const deleteRunsBySchedule = db.query<never, [string]>(
    `DELETE FROM ${SCHEDULE_RUNS_TABLE} WHERE schedule_id = ?`,
  )
  const deleteAttentionDeliveriesBySession = db.query<never, [string]>(
    `DELETE FROM ${ATTENTION_DELIVERIES_TABLE} WHERE notice_id IN (SELECT id FROM ${ATTENTION_TABLE} WHERE session = ?)`,
  )
  const deleteAttentionBySession = db.query<never, [string]>(
    `DELETE FROM ${ATTENTION_TABLE} WHERE session = ?`,
  )
  const deleteGoalVerdictsBySession = db.query<never, [string]>(
    `DELETE FROM ${GOAL_VERDICTS_TABLE} WHERE session = ?`,
  )
  const deleteGoalBySession = db.query<never, [string]>(
    `DELETE FROM ${GOAL_TABLE} WHERE session = ?`,
  )
  const deleteInputsBySession = db.query<never, [string]>(
    `DELETE FROM ${INPUTS_TABLE} WHERE session = ?`,
  )
  const deleteStepsBySession = db.query<never, [string]>(
    `DELETE FROM ${STEPS_TABLE} WHERE session = ?`,
  )
  const deleteTurnsBySession = db.query<never, [string]>(
    `DELETE FROM ${TURNS_TABLE} WHERE session = ?`,
  )
  const deleteEntriesBySession = db.query<never, [string]>(
    `DELETE FROM ${ENTRIES_TABLE} WHERE session = ?`,
  )
  const deleteEventsBySession = db.query<never, [string]>(
    `DELETE FROM ${EVENTS_TABLE} WHERE session = ?`,
  )
  const deleteSessionById = db.query<never, [string]>(
    `DELETE FROM ${SESSIONS_TABLE} WHERE id = ?`,
  )
  function purgeSessionData(sessionId: string): void {
    deleteAttentionDeliveriesBySession.run(sessionId)
    deleteAttentionBySession.run(sessionId)
    deleteGoalVerdictsBySession.run(sessionId)
    deleteGoalBySession.run(sessionId)
    deleteInputsBySession.run(sessionId)
    deleteStepsBySession.run(sessionId)
    deleteTurnsBySession.run(sessionId)
    deleteEntriesBySession.run(sessionId)
    deleteEventsBySession.run(sessionId)
    deleteSessionById.run(sessionId)
  }
  const deleteSchedule = db.query<{ changes?: number }, [string]>(
    `DELETE FROM ${SCHEDULES_TABLE} WHERE id = ?`,
  )
  const selectDue = db.query<ScheduleRow, [number]>(
    `SELECT ${SCHEDULE_COLUMNS} FROM ${SCHEDULES_TABLE}
      WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at ASC, id ASC`,
  )
  const selectNextAt = db.query<{ next_run_at: number | null }, []>(
    `SELECT MIN(next_run_at) AS next_run_at FROM ${SCHEDULES_TABLE}
      WHERE status = 'active' AND next_run_at IS NOT NULL`,
  )
  const selectActiveNextRows = db.query<{ id: string; next_run_at: number }, []>(
    `SELECT id, next_run_at FROM ${SCHEDULES_TABLE}
      WHERE status = 'active' AND next_run_at IS NOT NULL
      ORDER BY next_run_at ASC, id ASC`,
  )
  const updateStatusStmt = db.query<never, [string, number | null, number, number, string]>(
    `UPDATE ${SCHEDULES_TABLE}
        SET status = ?, next_run_at = ?, consecutive_failures = ?, updated_at = ?
      WHERE id = ?`,
  )
  const updateScheduleAfterRunStmt = db.query<never, {
    $id: string
    $status: string
    $consecutiveFailures: number
    $nextRunAt: number | null
    $lastRunAt: number
    $lastRunOutcome: string
    $lastRunSummary: string | null
    $updatedAt: number
  }>(
    `UPDATE ${SCHEDULES_TABLE}
        SET status = $status,
            consecutive_failures = $consecutiveFailures,
            next_run_at = $nextRunAt,
            last_run_at = $lastRunAt,
            last_run_outcome = $lastRunOutcome,
            last_run_summary = $lastRunSummary,
            updated_at = $updatedAt
      WHERE id = $id`,
  )

  const insertRun = db.query<never, {
    $id: string
    $scheduleId: string
    $sessionId: string
    $scheduledFor: number
    $startedAt: number
    $endedAt: number | null
    $outcome: string
    $summary: string | null
    $error: string | null
    $inboxStatus: string
    $finalEntryId: number | null
    $modelChoice: string | null
    $modelProvider: string | null
    $modelName: string | null
  }>(
    `INSERT INTO ${SCHEDULE_RUNS_TABLE}
       (id, schedule_id, session_id, scheduled_for, started_at, ended_at, outcome, summary, error, inbox_status, promoted_at, final_entry_id, model_choice, model_provider, model_name)
     VALUES ($id, $scheduleId, $sessionId, $scheduledFor, $startedAt, $endedAt, $outcome, $summary, $error, $inboxStatus, NULL, $finalEntryId, $modelChoice, $modelProvider, $modelName)`,
  )
  const finishRunStmt = db.query<never, [string, number, string | null, string | null, number | null, string]>(
    `UPDATE ${SCHEDULE_RUNS_TABLE}
        SET outcome = ?, ended_at = ?, summary = ?, error = ?, final_entry_id = ?
      WHERE id = ? AND outcome = 'running'`,
  )
  const selectRunById = db.query<ScheduleRunRow, [string]>(
    `SELECT ${RUN_COLUMNS} FROM ${SCHEDULE_RUNS_TABLE} WHERE id = ?`,
  )
  const selectRunBySession = db.query<ScheduleRunRow, [string]>(
    `SELECT ${RUN_COLUMNS} FROM ${SCHEDULE_RUNS_TABLE} WHERE session_id = ?`,
  )
  const selectRunningRuns = db.query<ScheduleRunRow, []>(
    `SELECT ${RUN_COLUMNS} FROM ${SCHEDULE_RUNS_TABLE} WHERE outcome = 'running' ORDER BY started_at ASC, id ASC`,
  )
  const selectUnreadCount = db.query<{ total: number }, []>(
    `SELECT COUNT(*) AS total FROM ${SCHEDULE_RUNS_TABLE} WHERE inbox_status = 'unread'`,
  )
  const updateInboxStatusStmt = db.query<never, [string, string]>(
    `UPDATE ${SCHEDULE_RUNS_TABLE} SET inbox_status = ? WHERE id = ? AND inbox_status != 'promoted'`,
  )
  const promoteRunStmt = db.query<never, [number, string]>(
    `UPDATE ${SCHEDULE_RUNS_TABLE} SET inbox_status = 'promoted', promoted_at = ?
      WHERE id = ? AND inbox_status != 'promoted'`,
  )
  const setSessionKindStmt = db.query<never, [SessionKind, string]>(
    `UPDATE ${SESSIONS_TABLE} SET kind = ? WHERE id = ?`,
  )
  const selectUnpromotedSessions = db.query<{ session_id: string }, []>(
    `SELECT session_id FROM ${SCHEDULE_RUNS_TABLE} WHERE inbox_status != 'promoted' ORDER BY started_at DESC, id ASC`,
  )

  return {
    create(input) {
      const status = input.status ?? 'active'
      insertSchedule.run({
        $id: input.id,
        $title: input.title,
        $workspace: input.workspace,
        $prompt: input.prompt,
        $triggerJson: JSON.stringify(input.trigger),
        $modelJson: input.model == null ? null : JSON.stringify(input.model),
        $status: status,
        $nextRunAt: input.nextRunAt,
        $createdAt: input.now,
        $updatedAt: input.now,
      })
      return scheduleOfRow(selectById.get(input.id)!)
    },

    get(id) {
      const row = selectById.get(id)
      return row === null ? undefined : scheduleOfRow(row)
    },

    list(query = {}) {
      const clauses: string[] = []
      const params: string[] = []
      if (query.workspace !== undefined) {
        clauses.push('workspace = ?')
        params.push(query.workspace)
      }
      if (query.status !== undefined) {
        clauses.push('status = ?')
        params.push(query.status)
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
      return db
        .query<ScheduleRow, string[]>(
          `SELECT ${SCHEDULE_COLUMNS} FROM ${SCHEDULES_TABLE} ${where} ORDER BY created_at DESC, id ASC`,
        )
        .all(...params)
        .map(scheduleOfRow)
    },

    update(input) {
      return db.transaction(() => {
        const existing = selectById.get(input.id)
        if (existing === null) return undefined
        updateScheduleStmt.run({
          $id: input.id,
          $title: input.title ?? existing.title,
          $workspace: input.workspace ?? existing.workspace,
          $prompt: input.prompt ?? existing.prompt,
          $triggerJson: input.trigger === undefined ? existing.trigger_json : JSON.stringify(input.trigger),
          $modelJson: input.model === undefined ? existing.model_json : input.model === null ? null : JSON.stringify(input.model),
          $status: input.status ?? existing.status,
          $consecutiveFailures: input.consecutiveFailures ?? existing.consecutive_failures,
          $nextRunAt: input.nextRunAt === undefined ? existing.next_run_at : input.nextRunAt,
          $updatedAt: input.now,
        })
        return scheduleOfRow(selectById.get(input.id)!)
      }).immediate()
    },

    remove(id) {
      return db.transaction(() => {
        const existing = selectById.get(id)
        if (existing === null) return false
        // 删除未晋升运行的会话与关联记录，防止删除 schedule_runs 后这些无人值守会话漏入 /resume 与通知列表。
        const unpromotedSessions = selectUnpromotedSessionsBySchedule.all(id)
        deleteRunsBySchedule.run(id)
        for (const { session_id: sessionId } of unpromotedSessions) {
          purgeSessionData(sessionId)
        }
        deleteSchedule.run(id)
        return true
      }).immediate()
    },

    purgeUnpromotedSession(sessionId) {
      return db.transaction(() => {
        if (selectRunBySession.get(sessionId) !== null) return false
        purgeSessionData(sessionId)
        return true
      }).immediate()
    },

    listDue(now) {
      return selectDue.all(now).map(scheduleOfRow)
    },

    nextScheduledAt(excludeIds) {
      if (excludeIds === undefined) {
        return selectNextAt.get()?.next_run_at ?? null
      }
      const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds)
      if (excluded.size === 0) {
        return selectNextAt.get()?.next_run_at ?? null
      }
      for (const row of selectActiveNextRows.all()) {
        if (!excluded.has(row.id)) return row.next_run_at
      }
      return null
    },

    setStatus(id, status, nextRunAt, now, resetFailures = false) {
      return db.transaction(() => {
        const existing = selectById.get(id)
        if (existing === null) return undefined
        const failures =
          resetFailures || (existing.status === 'faulted' && status === 'active')
            ? 0
            : existing.consecutive_failures
        updateStatusStmt.run(status, nextRunAt, failures, now, id)
        return scheduleOfRow(selectById.get(id)!)
      }).immediate()
    },

    recordRunStart(input) {
      const inboxStatus = input.inboxStatus ?? 'unread'
      return db.transaction(() => {
        insertRun.run({
          $id: input.id,
          $scheduleId: input.scheduleId,
          $sessionId: input.sessionId,
          $scheduledFor: input.scheduledFor,
          $startedAt: input.startedAt,
          $endedAt: null,
          $outcome: 'running',
          $summary: null,
          $error: null,
          $inboxStatus: inboxStatus,
          $finalEntryId: null,
          $modelChoice: input.modelChoice ?? null,
          $modelProvider: input.modelProvider ?? null,
          $modelName: input.modelName ?? null,
        })
        if (inboxStatus !== 'promoted') {
          setSessionKindStmt.run('schedule', input.sessionId)
        }
        return runOfRow(selectRunById.get(input.id)!)
      }).immediate()
    },

    recordTerminalRun(input) {
      const inboxStatus = input.inboxStatus ?? 'unread'
      return db.transaction(() => {
        insertRun.run({
          $id: input.id,
          $scheduleId: input.scheduleId,
          $sessionId: input.sessionId,
          $scheduledFor: input.scheduledFor,
          $startedAt: input.at,
          $endedAt: input.at,
          $outcome: input.outcome,
          $summary: input.summary ?? null,
          $error: input.error ?? null,
          $inboxStatus: inboxStatus,
          $finalEntryId: input.finalEntryId ?? null,
          $modelChoice: input.modelChoice ?? null,
          $modelProvider: input.modelProvider ?? null,
          $modelName: input.modelName ?? null,
        })
        if (inboxStatus !== 'promoted') {
          setSessionKindStmt.run('schedule', input.sessionId)
        }
        const scheduleRow = selectById.get(input.scheduleId)
        let updatedSchedule: ScheduleRecord | undefined
        if (scheduleRow !== null) {
          const next = computePostRunScheduleState(scheduleRow, input.outcome, input)
          updateScheduleAfterRunStmt.run({
            $id: scheduleRow.id,
            $status: next.status,
            $consecutiveFailures: next.consecutiveFailures,
            $nextRunAt: next.nextRunAt,
            $lastRunAt: input.at,
            $lastRunOutcome: input.outcome,
            $lastRunSummary: input.summary ?? input.error ?? null,
            $updatedAt: input.at,
          })
          updatedSchedule = scheduleOfRow(selectById.get(scheduleRow.id)!)
        }
        return {
          run: runOfRow(selectRunById.get(input.id)!),
          schedule: updatedSchedule,
        }
      }).immediate()
    },

    finishRun(input) {
      return db.transaction(() => {
        const existingRun = selectRunById.get(input.runId)
        if (existingRun === null) return undefined
        if (existingRun.outcome !== 'running') {
          const existingSchedule = selectById.get(existingRun.schedule_id)
          return {
            run: runOfRow(existingRun),
            schedule: existingSchedule === null ? undefined : scheduleOfRow(existingSchedule),
            becameFaulted: false,
          }
        }

        const summary = input.summary ?? null
        const error = input.error ?? null
        finishRunStmt.run(input.outcome, input.endedAt, summary, error, input.finalEntryId ?? null, input.runId)

        const scheduleRow = selectById.get(existingRun.schedule_id)
        let updatedSchedule: ScheduleRecord | undefined
        if (scheduleRow !== null) {
          const next = computePostRunScheduleState(scheduleRow, input.outcome, input)
          updateScheduleAfterRunStmt.run({
            $id: scheduleRow.id,
            $status: next.status,
            $consecutiveFailures: next.consecutiveFailures,
            $nextRunAt: next.nextRunAt,
            $lastRunAt: input.endedAt,
            $lastRunOutcome: input.outcome,
            $lastRunSummary: summary ?? error,
            $updatedAt: input.endedAt,
          })
          updatedSchedule = scheduleOfRow(selectById.get(scheduleRow.id)!)
        }

        return {
          run: runOfRow(selectRunById.get(input.runId)!),
          schedule: updatedSchedule,
          becameFaulted: scheduleRow?.status !== 'faulted' && updatedSchedule?.status === 'faulted',
        }
      }).immediate()
    },

    getRun(runId) {
      const row = selectRunById.get(runId)
      return row === null ? undefined : runOfRow(row)
    },

    getRunBySession(sessionId) {
      const row = selectRunBySession.get(sessionId)
      return row === null ? undefined : runOfRow(row)
    },

    running: () => selectRunningRuns.all().map(runOfRow),

    listRuns(query = {}) {
      const clauses: string[] = query.finished ? ["outcome != 'running'"] : []
      const params: (string | number)[] = []
      if (query.after) {
        const { startedAt, id, includeId } = query.after
        clauses.push(`(started_at < ? OR (started_at = ? AND id ${includeId ? '>=' : '>'} ?))`)
        params.push(startedAt, startedAt, id)
      }
      if (query.scheduleId !== undefined) {
        clauses.push('schedule_id = ?')
        params.push(query.scheduleId)
      }
      if (query.inboxStatus !== undefined) {
        clauses.push('inbox_status = ?')
        params.push(query.inboxStatus)
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
      const limitClause = query.limit === undefined ? '' : ' LIMIT ?'
      if (query.limit !== undefined) {
        if (query.limit <= 0) return []
        params.push(query.limit)
      }
      return db
        .query<ScheduleRunRow, (string | number)[]>(
          `SELECT ${RUN_COLUMNS} FROM ${SCHEDULE_RUNS_TABLE} ${where} ORDER BY started_at DESC, id ASC${limitClause}`,
        )
        .all(...params)
        .map(runOfRow)
    },

    countUnread() {
      return selectUnreadCount.get()?.total ?? 0
    },

    setInboxStatus(runId, status) {
      return db.transaction(() => {
        const existing = selectRunById.get(runId)
        if (existing === null) return undefined
        if (existing.inbox_status === 'promoted') return runOfRow(existing)
        updateInboxStatusStmt.run(status, runId)
        return runOfRow(selectRunById.get(runId)!)
      }).immediate()
    },

    promoteSessionRun(sessionId, now) {
      return db.transaction(() => {
        const existing = selectRunBySession.get(sessionId)
        if (existing === null) return { promoted: false }
        if (existing.inbox_status === 'promoted') {
          return { promoted: false, run: runOfRow(existing) }
        }
        promoteRunStmt.run(now, existing.id)
        setSessionKindStmt.run('user', sessionId)
        return { promoted: true, run: runOfRow(selectRunById.get(existing.id)!) }
      }).immediate()
    },

    unpromotedScheduleSessionIds() {
      return selectUnpromotedSessions.all().map((row) => row.session_id)
    },

    recoverInterruptedRuns(now, reason = '引擎重启，运行中断') {
      return db.transaction(() => {
        const running = selectRunningRuns.all()
        const recovered: ScheduleRunRecord[] = []
        for (const row of running) {
          finishRunStmt.run('interrupted', now, row.summary, reason, row.final_entry_id, row.id)
          const scheduleRow = selectById.get(row.schedule_id)
          if (scheduleRow !== null) {
            updateScheduleAfterRunStmt.run({
              $id: scheduleRow.id,
              $status: scheduleRow.status,
              $consecutiveFailures: scheduleRow.consecutive_failures,
              $nextRunAt: scheduleRow.next_run_at,
              $lastRunAt: now,
              $lastRunOutcome: 'interrupted',
              $lastRunSummary: row.summary ?? reason,
              $updatedAt: now,
            })
          }
          recovered.push(runOfRow(selectRunById.get(row.id)!))
        }
        return recovered
      }).immediate()
    },
  }
}
