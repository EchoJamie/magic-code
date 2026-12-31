/**
 * Drain 队列主循环与运行调度 —— 管理单会话串行消费、状态转场、收件唤起与中断收敛。
 *
 * 状态转场不变量：
 * - `agent.start` 仅在首次开工前发出一次（若恢复重建已认下 `started` 则不再重发）；
 * - `agent.state{resumed}` 在首个 `await` 之前同步发出；
 * - 无论正常收束、中止还是兜底异常，`finally` 始终复位运行位、尝试刷写挂起压缩并发出 `agent.state{waiting}`。
 */
import type { UserInput } from '@magic/protocol'
import type { AgentHookRegistry } from '../hooks/agent-points.ts'
import { resolveTurnOrigin } from '../hooks/chain.ts'
import type { EventSink, EventStamper, RecordsService } from '../ports.ts'
import { agentLoop } from './agent-loop.ts'
import { messageOf } from './input-intake.ts'
import type { QueueItem, SupplementItem } from './input-ledger.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import type { CompactCoordinator } from './service-compact.ts'
import { dispatchBeforeIdle } from './service-hooks.ts'
import type { InsertBus } from './service-insert-bus.ts'
import {
  collectMergedTextExtras,
  holdQueued,
  type AfterUserEntryCallback,
} from './service-queue-ops.ts'
import { createEntryCommitHandler, settleBeforeIdleOutcome, settleTurnOutcome } from './service-turn.ts'
import type { ConversationDeps, SessionRunState, SessionTurnProgress } from './service-types.ts'
import type { CollaborationBoundary } from './work-coordination.ts'

export type DrainScheduler = {
  startDrain(): void
  startDrainIfIdle(): void
  wake(): void
  interrupt(): void
  holdQueued(): void
  flight(): Promise<void>
  failure(): unknown
}

type DrainLoopCtx = {
  readonly deps: ConversationDeps
  readonly hooks: AgentHookRegistry
  readonly state: SessionRunState
  readonly progress: SessionTurnProgress
  readonly queues: {
    readonly pending: QueueItem[]
    readonly supplements: SupplementItem[]
    readonly inserts: SupplementItem[]
  }
  readonly runtime: LoopRuntime
  readonly collaboration: CollaborationBoundary
  readonly insertBus: Pick<InsertBus, 'resetYielded'>
  readonly compact: Pick<CompactCoordinator, 'abort' | 'flush' | 'isPending'>
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly runAfterUserEntry: AfterUserEntryCallback
}

function dequeueValidatedItem(
  records: RecordsService,
  pending: QueueItem[],
): { readonly skip: true } | { readonly skip: false; readonly queued: QueueItem; readonly input: UserInput | undefined } {
  const queued = pending.shift()!
  let input = queued.input
  if (input?.ref !== undefined) {
    const stored = records.inputs.get(input.ref)
    // executing 属于单活执行者刚出队的行，迁移为 consumed 归本轮原子落账；终态行不重放。
    if (stored?.state !== 'pending' && stored?.state !== 'executing') {
      queued.done?.()
      return { skip: true }
    }
    input = stored.input
  }
  return { skip: false, queued, input }
}

async function runDrainLoop(ctx: DrainLoopCtx, holdAllQueued: () => void): Promise<void> {
  const { deps, hooks, state, progress, queues, runtime, collaboration, insertBus, compact, sink, stamper, runAfterUserEntry } = ctx
  const controller = new AbortController()
  state.current = controller
  state.running = true

  if (!progress.started) {
    progress.started = true
    sink.emit(stamper.stamp('agent.start', {}))
  }
  sink.emit(stamper.stamp('agent.state', { state: 'resumed' }))

  try {
    for (;;) {
      if (state.closed || controller.signal.aborted) {
        holdAllQueued()
        break
      }
      // 每次消费前统一收取等待期间受理的插入与补充，插入优先于协作补充。
      queues.pending.unshift(...queues.inserts.splice(0), ...queues.supplements.splice(0))
      if (queues.pending.length === 0) break

      const next = dequeueValidatedItem(deps.records, queues.pending)
      if (next.skip) continue
      if (next.input === undefined && !(await collaboration?.consume())) continue

      const merged = collectMergedTextExtras(deps.records, queues.pending, next.input)
      const origin = resolveTurnOrigin(merged.input)
      const originId = merged.input?.originId
      const commitHandler = createEntryCommitHandler({
        deps,
        runtime,
        sink,
        stamper,
        pending: queues.pending,
        queued: next.queued,
        input: merged.input,
        mergedExtras: merged.mergedExtras,
        runAfterUserEntry,
      })
      const outcome = await agentLoop(runtime, merged.input, controller.signal, commitHandler.onCommitted)
      const nextStep = settleTurnOutcome({
        outcome,
        queued: next.queued,
        mergedExtras: merged.mergedExtras,
        extrasAttached: commitHandler.isExtrasAttached(),
        pending: queues.pending,
        records: deps.records,
        holdQueued: holdAllQueued,
      })
      if (nextStep === 'continue') continue
      if (nextStep === 'break') break

      if (
        queues.pending.length === 0 &&
        queues.inserts.length === 0 &&
        queues.supplements.length === 0 &&
        hooks.has('beforeIdle')
      ) {
        const idleCtx = await dispatchBeforeIdle({
          session: deps.session,
          hooks,
          runtime,
          origin,
          originId,
          signal: controller.signal,
        })
        await idleCtx.runFinallies()
        if (
          settleBeforeIdleOutcome({
            idleCtx,
            signal: controller.signal,
            state,
            pending: queues.pending,
            holdQueued: holdAllQueued,
          }) === 'break'
        ) {
          break
        }
      }
    }
  } catch (error) {
    // 兜底：正常路径已各自处理，落到这里通常是 sink/stamper 本身抛错。
    sink.emit(stamper.stamp('error', { message: `对话域异常：${messageOf(error)}` }))
  } finally {
    insertBus.resetYielded()
    state.running = false
    state.current = undefined
    if (compact.isPending()) void compact.flush()
    sink.emit(stamper.stamp('agent.state', { state: 'waiting' }))
  }
}

export function createDrainScheduler(ctx: DrainLoopCtx): DrainScheduler {
  const { deps, state, queues, insertBus, compact, sink, stamper } = ctx
  let flight: Promise<void> = Promise.resolve()
  let failure: unknown

  const holdAllQueued = (): void => {
    holdQueued({
      queues,
      records: deps.records,
      sink,
      stamper,
      insertBus,
    })
  }

  function startDrain(): void {
    // 保存已捕获异常的 Promise，供 shutdown 统一等待落定后再抛出。
    flight = runDrainLoop(ctx, holdAllQueued).catch((error) => {
      failure = error
    })
  }

  function startDrainIfIdle(): void {
    if (!state.running && !compact.isPending()) startDrain()
  }

  return {
    startDrain,
    startDrainIfIdle,
    wake() {
      if (
        state.closed ||
        deps.collaboration === undefined ||
        queues.pending.some((one) => one.input === undefined) ||
        state.current?.signal.aborted === true
      ) {
        return
      }
      queues.pending.push({ input: undefined, shared: false })
      startDrainIfIdle()
    },
    interrupt() {
      state.current?.abort()
      compact.abort()
      holdAllQueued()
    },
    holdQueued: holdAllQueued,
    flight: () => flight,
    failure: () => failure,
  }
}
