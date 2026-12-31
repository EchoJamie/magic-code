/**
 * 会话级压缩构造与刷写协调 —— 维护 `compactPending` / `compactFlight` 串行边界。
 *
 * 边界不变量：
 * - 同时最多挂起一条显式压缩请求；
 * - 未取消且队列尚有待消费输入时不抢跑刷写（待 drain 或协作边界到达后执行）；
 * - 刷写完成后若会话未关闭、空闲且期间有新输入到达，主动拉起排空。
 */
import type { CompactState } from '@magic/protocol'
import { createCompactor, type Compactor } from './compact.ts'
import { assembleContext } from './context.ts'
import { messageOf } from './input-intake.ts'
import type { QueueItem, SupplementItem } from './input-ledger.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import { preparationReserve } from './organize.ts'
import type { ContextPolicy } from './policy.ts'
import type { CompactRequest, ConversationDeps, SessionRunState } from './service-types.ts'
import { buildStaticSystemPrompt } from './turn-cycle.ts'

type PendingCompactOperation = {
  readonly request: CompactRequest
  readonly controller: AbortController
  readonly signal: AbortSignal
  started: () => void
  readonly finish: (state: CompactState) => void
}

export type CompactCoordinator = {
  readonly compactor: Compactor
  request(request: CompactRequest, signal: AbortSignal, started: () => void): Promise<CompactState>
  flush(): Promise<void>
  abort(): void
  flight(): Promise<void> | undefined
  isPending(): boolean
}

export function createSessionCompactor(
  deps: ConversationDeps,
  policy: ContextPolicy,
  getRuntime: () => LoopRuntime,
): Compactor {
  return createCompactor({
    records: deps.records,
    session: deps.session,
    gateway: deps.continuationGateway ?? deps.gateway,
    ...(deps.capacity ? { capacity: deps.capacity } : {}),
    preparePrefix: async (signal) => {
      const runtime = getRuntime()
      const systemPrompt = await buildStaticSystemPrompt(runtime, signal)
      const budget = deps.capacity?.().inputBudget
      const pruneRoom = budget === undefined ? undefined : Math.max(0, budget - preparationReserve(budget))
      const messages = await assembleContext({
        records: deps.records,
        session: deps.session,
        systemPrompt,
        pruneRoom,
      })
      return { messages, tools: runtime.tools.definitions() }
    },
    sink: deps.sink,
    stamper: deps.stamper,
    now: deps.now ?? Date.now,
    ...(policy.nearTokens === undefined ? {} : { keepTailTokens: policy.nearTokens }),
    compactAtFraction: policy.compactAtFraction,
    compactAtTokens: policy.compactAtTokens,
  })
}

async function executeCompactOperation(
  compactor: Compactor,
  operation: PendingCompactOperation,
  clearPending: () => void,
  onFinally: () => void,
): Promise<void> {
  const base = {
    requestId: operation.request.requestId,
    ...(operation.request.focus === undefined ? {} : { focus: operation.request.focus }),
    accepted: true as const,
  }
  try {
    operation.signal.throwIfAborted()
    operation.started()
    operation.started = () => {}
    const outcome = await compactor.run({
      trigger: 'threshold',
      signal: operation.signal,
      compact: operation.request,
    })
    operation.finish(
      outcome.ok
        ? { ...base, state: 'completed', summary: outcome.summary }
        : {
            ...base,
            state:
              outcome.kind === 'canceled'
                ? 'cancelled'
                : outcome.kind === 'no-material'
                  ? 'no-material'
                  : 'failed',
            reason: outcome.reason,
          },
    )
    clearPending()
  } catch (error) {
    operation.finish({
      ...base,
      state: operation.signal.aborted ? 'cancelled' : 'failed',
      reason: messageOf(error),
    })
    clearPending()
  } finally {
    onFinally()
  }
}

export function createCompactCoordinator(ctx: {
  readonly deps: ConversationDeps
  readonly policy: ContextPolicy
  readonly state: SessionRunState
  readonly queues: {
    readonly pending: readonly QueueItem[]
    readonly supplements: readonly SupplementItem[]
    readonly inserts: readonly SupplementItem[]
  }
  readonly getRuntime: () => LoopRuntime
  readonly startDrain: () => void
}): CompactCoordinator {
  const { deps, policy, state, queues, getRuntime, startDrain } = ctx
  const compactor = createSessionCompactor(deps, policy, getRuntime)
  let compactPending: PendingCompactOperation | undefined
  let compactFlight: Promise<void> | undefined

  const hasQueuedWork = (): boolean =>
    queues.supplements.length > 0 || queues.inserts.length > 0 || queues.pending.length > 0

  function flush(): Promise<void> {
    if (compactFlight !== undefined) return compactFlight
    const operation = compactPending
    if (operation === undefined) return Promise.resolve()
    if (!operation.signal.aborted && hasQueuedWork()) return Promise.resolve()
    compactFlight = Promise.resolve().then(() =>
      executeCompactOperation(
        compactor,
        operation,
        () => {
          if (compactPending === operation) compactPending = undefined
        },
        () => {
          compactFlight = undefined
          if (!state.closed && !state.running && hasQueuedWork()) startDrain()
        },
      ),
    )
    return compactFlight
  }

  return {
    compactor,
    request(request, signal, started) {
      if (state.closed || compactPending !== undefined) {
        return Promise.resolve({
          requestId: request.requestId,
          state: 'failed',
          reason: state.closed ? '执行实例已关闭' : '已有压缩请求',
        })
      }
      return new Promise((resolve) => {
        const controller = new AbortController()
        const combined = AbortSignal.any([
          signal,
          controller.signal,
          ...(state.current === undefined ? [] : [state.current.signal]),
        ])
        const onAbort = () => {
          if (compactFlight === undefined) void flush()
        }
        compactPending = {
          request,
          controller,
          signal: combined,
          started,
          finish: (result) => {
            combined.removeEventListener('abort', onAbort)
            resolve(result)
          },
        }
        combined.addEventListener('abort', onAbort, { once: true })
        if (!state.running || combined.aborted) void flush()
      })
    },
    flush,
    abort() {
      compactPending?.controller.abort()
    },
    flight() {
      return compactFlight
    },
    isPending() {
      return compactPending !== undefined
    },
  }
}
