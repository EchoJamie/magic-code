/**
 * 会话内置钩子注册与轮次边界钩子派发（beforeInput / afterUserEntry / beforeModelCall / beforeToolBatch / beforeIdle）。
 */
import type { RecordId, SessionId, TurnOrigin, UserInput } from '@magic/protocol'
import {
  BUSINESS_ALLOWED_HOOK_ORDER,
  MECHANISM_WAIT_HOOK_ORDER,
  RULES_PREFLIGHT_HOOK_ORDER,
  type AgentHookRegistry,
} from '../hooks/agent-points.ts'
import { resolveTurnOrigin } from '../hooks/chain.ts'
import type { HookHandle } from '../hooks/types.ts'
import type { EventSink, EventStamper } from '../ports.ts'
import type { GoalGate } from './goal.ts'
import { imageRefusalReasonFromInputRefs } from './input-intake.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import { needsReviewText, overflowText, type RulesDelivery } from './rules.ts'
import type { SessionTitleService } from './session-title.ts'
import type { ConversationDeps, SessionRunState } from './service-types.ts'
import { renderPlanBlock } from './turn-cycle.ts'
import { collaborationPrompt, type CollaborationBoundary } from './work-coordination.ts'

export type SessionHookRegistrationCtx = {
  readonly deps: ConversationDeps
  readonly hooks: AgentHookRegistry
  readonly state: Pick<SessionRunState, 'closed'>
  readonly runtime: LoopRuntime
  readonly collaboration: CollaborationBoundary
  readonly titles: SessionTitleService | undefined
  readonly rules: RulesDelivery | undefined
  readonly goalGate: GoalGate | undefined
  readonly sink: EventSink
  readonly stamper: EventStamper
}

function registerInputAndModelHooks(ctx: SessionHookRegistrationCtx): HookHandle | undefined {
  const { deps, hooks, runtime, collaboration, titles } = ctx
  let titleHandle: HookHandle | undefined

  if (deps.acceptsImages !== undefined) {
    hooks.register('beforeInput', {
      id: 'agent.image-refusal',
      tier: 'builtin',
      order: -200,
      run(hookCtx) {
        const reason = imageRefusalReasonFromInputRefs(deps.acceptsImages, hookCtx.input.input?.refs ?? [])
        return reason === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason }
      },
    })
  }

  hooks.register('beforeInput', {
    id: 'agent.collaboration-admit',
    tier: 'builtin',
    order: -100,
    run(hookCtx) {
      if (hookCtx.input.input === undefined) return { action: 'continue' }
      const refusal = collaboration.admit()
      return refusal === undefined
        ? { action: 'continue' }
        : { action: 'stop', status: 'rejected', reason: refusal }
    },
  })

  if (titles !== undefined) {
    titleHandle = hooks.register('afterUserEntry', {
      id: 'agent.session-title',
      tier: 'builtin',
      order: 0,
      run(hookCtx) {
        if (hookCtx.origin !== 'user') return { action: 'continue' }
        if (titles.isDone()) return { action: 'continue', unregister: true }
        titles.onUserEntry(hookCtx.input.committedText)
        return { action: 'continue' }
      },
    })
  }

  hooks.register('beforeModelCall', {
    id: 'agent.collaboration-tail',
    tier: 'builtin',
    order: 0,
    async run(hookCtx) {
      const text = (await collaborationPrompt('', collaboration)).trim()
      return text === ''
        ? { action: 'continue' }
        : { action: 'continue', result: [...hookCtx.result, text] }
    },
  })

  hooks.register('beforeModelCall', {
    id: 'agent.plan-tail',
    tier: 'builtin',
    order: 10,
    run(hookCtx) {
      const plan = renderPlanBlock(runtime)
      return plan === undefined
        ? { action: 'continue' }
        : { action: 'continue', result: [...hookCtx.result, plan] }
    },
  })

  return titleHandle
}

function registerToolAndIdleHooks(ctx: SessionHookRegistrationCtx): void {
  const { deps, hooks, state, collaboration, rules, goalGate, sink, stamper } = ctx

  hooks.register('beforeToolBatch', {
    id: 'agent.collaboration-batch',
    tier: 'builtin',
    order: BUSINESS_ALLOWED_HOOK_ORDER,
    run() {
      const refusal = collaboration.admit()
      return refusal === undefined
        ? { action: 'continue' }
        : { action: 'stop', status: 'rejected', reason: refusal, meta: { scope: 'all' } }
    },
  })

  if (rules !== undefined) {
    hooks.register('beforeToolBatch', {
      id: 'agent.rules-preflight',
      tier: 'builtin',
      order: RULES_PREFLIGHT_HOOK_ORDER,
      async run(hookCtx) {
        if (hookCtx.input.validCalls.length === 0) return { action: 'continue' }
        const check = await rules.preflight(hookCtx.input.validCalls, hookCtx.signal)
        const heldText =
          check.kind === 'review'
            ? needsReviewText(check.blocking)
            : check.kind === 'overflow'
              ? overflowText()
              : undefined
        return heldText === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason: heldText, meta: { scope: 'valid-only' } }
      },
    })
  }

  hooks.register('beforeIdle', {
    id: 'agent.collaboration-wait',
    tier: 'builtin',
    order: MECHANISM_WAIT_HOOK_ORDER,
    run() {
      const collab = deps.records.collaboration.collabForSession(deps.session)
      if (collab === undefined || collab.self.name !== 'coordinator') return { action: 'continue' }
      const hasWorking = deps.records.collaboration
        .listMembers(collab.collabId)
        .some((member) => member.name !== 'coordinator' && member.state === 'working')
      return hasWorking
        ? { action: 'stop', status: 'rejected', reason: 'collaboration-wait' }
        : { action: 'continue' }
    },
  })

  if (goalGate !== undefined) {
    hooks.register('beforeIdle', {
      id: 'agent.goal-gate',
      tier: 'builtin',
      order: 0,
      async run(hookCtx) {
        if (hookCtx.origin === 'schedule' || goalGate.current()?.status !== 'active') {
          return { action: 'continue' }
        }
        const verdict = await goalGate.onTurnSettled(hookCtx.signal)
        if (hookCtx.signal?.aborted || state.closed) return { action: 'continue' }
        if (verdict !== undefined && verdict.verdict === 'continue' && goalGate.current()?.status === 'active') {
          return {
            action: 'stop',
            status: 'handled',
            result: {
              text: `（/goal 判决：继续——${verdict.reason}）`,
              notice: true as const,
              origin: 'goal' as const,
            },
          }
        }
        if (verdict !== undefined) {
          sink.emit(stamper.stamp('goal.changed', { goal: goalGate.current(), lastVerdict: verdict }))
        }
        return { action: 'continue' }
      },
    })
  }
}

/** 按固定次序挂载会话全部内置钩子，并返回 AI 标题钩子句柄供完成时自摘除。 */
export function registerSessionHooks(ctx: SessionHookRegistrationCtx): HookHandle | undefined {
  const titleHandle = registerInputAndModelHooks(ctx)
  registerToolAndIdleHooks(ctx)
  return titleHandle
}

export async function runAfterUserEntry(ctx: {
  readonly session: SessionId
  readonly hooks: AgentHookRegistry
  readonly state: Pick<SessionRunState, 'current'>
  readonly goalGate: GoalGate | undefined
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly entry: RecordId
  readonly committedInput: UserInput
  readonly committedText: string
  readonly committedRefs: readonly string[] | undefined
}): Promise<void> {
  const { session, hooks, state, goalGate, sink, stamper, entry, committedInput, committedText, committedRefs } = ctx
  if (committedInput.goal && goalGate) {
    sink.emit(stamper.stamp('goal.changed', { goal: goalGate.current() }))
  }
  if (!hooks.has('afterUserEntry')) return
  const entryOrigin = resolveTurnOrigin(committedInput)
  const entryOriginId = committedInput.originId
  const hookCtx = await hooks.run('afterUserEntry', {
    sessionId: session,
    origin: entryOrigin,
    ...(entryOriginId === undefined ? {} : { originId: entryOriginId }),
    ...(state.current?.signal === undefined ? {} : { signal: state.current.signal }),
    input: {
      entry,
      input: committedInput,
      committedText,
      ...(committedRefs === undefined ? {} : { committedRefs }),
    },
  })
  await hookCtx.runFinallies()
}

export async function runBeforeIdleHook(ctx: {
  readonly session: SessionId
  readonly hooks: AgentHookRegistry
  readonly runtime: Pick<LoopRuntime, 'origin' | 'originId'>
  readonly origin: TurnOrigin
  readonly originId: string | undefined
  readonly signal: AbortSignal
}) {
  const { session, hooks, runtime, origin, originId, signal } = ctx
  const idleOrigin = runtime.origin ?? origin
  const idleOriginId = runtime.origin !== undefined ? runtime.originId : originId
  const idleCtx = await hooks.run('beforeIdle', {
    sessionId: session,
    origin: idleOrigin,
    ...(idleOriginId === undefined ? {} : { originId: idleOriginId }),
    signal,
    input: { session },
    result: undefined,
  })
  await idleCtx.runFinallies()
  return idleCtx
}
