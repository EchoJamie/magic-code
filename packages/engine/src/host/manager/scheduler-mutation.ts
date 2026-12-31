/**
 * 对话工具委派的定时任务变更协议（校验、模型继承、人工确认卡与原子落盘）。
 *
 * 护栏不变量：
 * - 无人值守 `schedule` 执行期严禁发起变更（防止递归自调度）；
 * - 工具 `create` 省略 `model` 时继承调用方当前会话模型并在确认卡上显式标明，批准后落盘；
 * - 用户取消或返回反馈时零副作用。
 */

import type {
  ChoiceInputAnswer,
  ChoiceInputQuestion,
  ModelSwitchRequest,
  ScheduleRecord,
} from '@magic/protocol'
import { computeNextRunAt, validateScheduleTrigger } from '../../data/index.ts'
import type { Executor } from '../executor-control.ts'
import type {
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type SchedulerMutationContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'storeClosed'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'questionRequests'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'environmentFor'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'notify'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns'>>
import type { ScheduleCrud } from './scheduler-crud.ts'
import type { ScheduleModelResolver } from './scheduler-model.ts'
import { buildConfirmationQuestion, normalizeScheduleWorkspace } from './scheduler-prompt.ts'
import type { ScheduleSettlement } from './scheduler-settlement.ts'
import type {
  ConfirmModelNote,
  ScheduleMutationOutcome,
  ScheduleMutationPayload,
  SchedulerRuntimeState,
} from './scheduler-types.ts'

type PreparedMutation =
  | {
      readonly ok: true
      readonly effectiveRequest: ScheduleMutationPayload
      readonly modelNote?: ConfirmModelNote
    }
  | {
      readonly ok: false
      readonly reason: string
    }

export function createExecutorMutationHandler(
  ctx: SchedulerMutationContext,
  state: SchedulerRuntimeState,
  modelResolver: ScheduleModelResolver,
  settlement: ScheduleSettlement,
  crud: ScheduleCrud,
): (executor: Executor, request: ScheduleMutationPayload) => Promise<ScheduleMutationOutcome> {
  const { now, store, connections, questionRequests } = ctx

  function applyMutation(request: ScheduleMutationPayload): ScheduleMutationOutcome {
    if (request.action === 'create') {
      const schedule = crud.create(request)
      return { ok: true, schedule }
    }
    if (request.action === 'update') {
      const schedule = crud.update(request)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    if (request.action === 'pause') {
      const schedule = crud.pause(request.id)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    if (request.action === 'resume') {
      const schedule = crud.resume(request.id)
      return schedule === undefined
        ? { ok: false, reason: `未找到定时任务：${request.id}` }
        : { ok: true, schedule }
    }
    const deleted = crud.remove(request.id)
    return deleted
      ? { ok: true, deletedId: request.id }
      : { ok: false, reason: `未找到定时任务：${request.id}` }
  }

  function prepareCreateMutation(
    executor: Executor,
    session: string,
    request: Extract<ScheduleMutationPayload, { readonly action: 'create' }>,
  ): PreparedMutation {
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
    const env = ctx.environmentFor?.(session)?.env
    const callerModel = modelResolver.resolveCallerModel(executor)
    let effectiveModel: ModelSwitchRequest
    let origin: 'inherited' | 'explicit' | 'default'
    if (request.model === undefined) {
      if (callerModel !== undefined) {
        effectiveModel = callerModel
        origin = 'inherited'
      } else {
        effectiveModel = { choice: modelResolver.defaultTier() }
        origin = 'default'
      }
      const validated = modelResolver.resolveScheduleModel(effectiveModel, env)
      if (!validated.ok && !validated.emptyProviders) {
        return { ok: false, reason: validated.reason }
      }
    } else {
      try {
        effectiveModel = modelResolver.normalizeExplicitModel(request.model, () => callerModel?.choice, env)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      origin = 'explicit'
    }
    return {
      ok: true,
      effectiveRequest: { ...request, model: effectiveModel },
      modelNote: { model: effectiveModel, origin },
    }
  }

  function prepareUpdateMutation(
    executor: Executor,
    session: string,
    request: Extract<ScheduleMutationPayload, { readonly action: 'update' }>,
    existing: ScheduleRecord | undefined,
  ): PreparedMutation {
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
    if (request.model === undefined) {
      return {
        ok: true,
        effectiveRequest: request,
        modelNote: { model: existing?.model, origin: 'unchanged' },
      }
    }
    const env = ctx.environmentFor?.(session)?.env
    let effectiveModel: ModelSwitchRequest
    try {
      effectiveModel = modelResolver.normalizeExplicitModel(
        request.model,
        () => existing?.model?.choice ?? modelResolver.resolveCallerModel(executor)?.choice,
        env,
      )
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    return {
      ok: true,
      effectiveRequest: { ...request, model: effectiveModel },
      modelNote: { model: effectiveModel, origin: 'explicit' },
    }
  }

  function prepareMutation(
    executor: Executor,
    session: string,
    request: ScheduleMutationPayload,
    existing: ScheduleRecord | undefined,
  ): PreparedMutation {
    if (request.action === 'create') {
      return prepareCreateMutation(executor, session, request)
    }
    if (request.action === 'update') {
      return prepareUpdateMutation(executor, session, request, existing)
    }
    if (request.action === 'resume' && existing !== undefined) {
      try {
        if (existing.trigger.kind === 'once' && computeNextRunAt(existing.trigger, now()) === null) {
          return { ok: false, reason: '单次定时任务触发时间已过，请先更新触发时间后再恢复' }
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }
    return { ok: true, effectiveRequest: request }
  }

  function requestConfirmation(
    executor: Executor,
    session: string,
    question: ChoiceInputQuestion,
    effectiveRequest: ScheduleMutationPayload,
  ): Promise<ScheduleMutationOutcome> {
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

      questionRequests.set(question.requestId, {
        kind: 'choice-input',
        executor,
        question,
        resolve: onAnswer,
      })
      for (const conn of connections.watching(executor)) {
        conn.link.send({ t: 'question.request', question })
      }
      ctx.notify(session, 'needs-you', `question:${question.requestId}`, `等待确认定时任务：${question.title}`, { session }, now())
      ctx.pushRuns(true)
    })
  }

  return async function handleExecutorMutation(
    executor: Executor,
    request: ScheduleMutationPayload,
  ): Promise<ScheduleMutationOutcome> {
    if (state.stopped || ctx.storeClosed) {
      return { ok: false, reason: 'Engine 正在停止，未执行定时任务变更' }
    }
    if (settlement.isScheduleTurn(executor)) {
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
    const prepared = prepareMutation(executor, session, request, existing)
    if (!prepared.ok) {
      return prepared
    }
    const requestId = crypto.randomUUID()
    let question: ChoiceInputQuestion
    try {
      question = buildConfirmationQuestion(requestId, session, prepared.effectiveRequest, existing, now(), prepared.modelNote)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    return requestConfirmation(executor, session, question, prepared.effectiveRequest)
  }
}
