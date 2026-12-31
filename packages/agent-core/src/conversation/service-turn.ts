/**
 * Turn 落账回调与后处理 —— 协调合并项账本对账、未附加项回队、结果分支与空闲前钩子续跑。
 */
import { pendingViews } from '@magic/protocol'
import type { RecordId, SessionId, TurnOrigin, UserInput } from '@magic/protocol'
import type { AgentHookRegistry } from '../hooks/agent-points.ts'
import type { EventSink, EventStamper, RecordsService } from '../ports.ts'
import type { QueueItem } from './input-ledger.ts'
import type { InputOutcome, LoopRuntime } from './loop-runtime.ts'
import { runBeforeIdleHook } from './service-hooks.ts'
import type { AfterUserEntryCallback, MergedTextExtra } from './service-queue-ops.ts'
import type { ConversationDeps, SessionRunState } from './service-types.ts'

export type EntryCommitHandler = {
  readonly onCommitted: (
    entry: RecordId,
    committedText?: string,
    committedRefs?: readonly string[],
  ) => Promise<void>
  readonly isExtrasAttached: () => boolean
}

export function createEntryCommitHandler(ctx: {
  readonly deps: Pick<ConversationDeps, 'collaboration' | 'records'>
  readonly runtime: Pick<LoopRuntime, 'turn'>
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly pending: QueueItem[]
  readonly queued: QueueItem
  readonly input: UserInput | undefined
  readonly mergedExtras: readonly MergedTextExtra[]
  readonly runAfterUserEntry: AfterUserEntryCallback
}): EntryCommitHandler {
  const { deps, runtime, sink, stamper, pending, queued, input, mergedExtras, runAfterUserEntry } = ctx
  let extrasAttached = false

  return {
    isExtrasAttached: () => extrasAttached,
    onCommitted: async (entry, committedText, committedRefs) => {
      const committedSet = new Set(committedRefs ?? [])
      const requeue: QueueItem[] = []
      try {
        // 仅对本次实际并入条目的 extra 做收尾或兜底 attach；未并入但仍 pending/executing 的 extra 回队首，绝不误标 consumed。
        extrasAttached = true
        for (const extra of mergedExtras) {
          const current = deps.records.inputs.get(extra.ref)
          if (committedSet.has(extra.ref)) {
            if (current?.state === 'consumed' && current.entry === entry) {
              extra.item.done?.()
            } else if (current?.state === 'pending' || current?.state === 'executing') {
              const ok = deps.records.inputs.attach(extra.ref, current.revision, entry, runtime.turn ?? null)
              if (ok) extra.item.done?.()
            } else {
              extra.item.done?.()
            }
          } else if (current?.state === 'pending' || current?.state === 'executing') {
            requeue.push(extra.item)
          } else {
            extra.item.done?.()
          }
        }
        if (requeue.length > 0) pending.unshift(...requeue)
        if (mergedExtras.length > 0) {
          sink.emit(stamper.stamp('input.pending', { inputs: pendingViews(deps.records.inputs.list()) }))
        }
        try {
          await deps.collaboration?.userInput?.(entry)
          if (input !== undefined) {
            await runAfterUserEntry(entry, input, committedText ?? input.text, committedRefs)
          }
        } finally {
          queued.done?.()
        }
      } finally {
        const requeuedSet = new Set(requeue)
        for (const extra of mergedExtras) {
          if (!requeuedSet.has(extra.item)) extra.item.done?.()
        }
      }
    },
  }
}

/**
 * 同步处理单轮 `agentLoop` 收场后的回队、收尾与队列流向判定（不引入额外微任务）。
 */
export function settleTurnOutcome(ctx: {
  readonly outcome: InputOutcome
  readonly queued: QueueItem
  readonly mergedExtras: readonly MergedTextExtra[]
  readonly extrasAttached: boolean
  readonly pending: QueueItem[]
  readonly records: RecordsService
  readonly holdQueued: () => void
}): 'continue' | 'break' | 'check-idle' {
  const { outcome, queued, mergedExtras, extrasAttached, pending, records, holdQueued } = ctx
  let queuedRequeued = false
  // 仅在首条被拒绝/中止且合并行尚未附加/消费时把后续行放回队首；已附加的不得回队以免被误标为未执行。
  if ((outcome === 'rejected' || outcome === 'aborted') && !extrasAttached && mergedExtras.length > 0) {
    pending.unshift(...mergedExtras.map((extra) => extra.item))
  }
  if (outcome === 'aborted' && !extrasAttached && queued.input?.ref !== undefined) {
    try {
      if (records.inputs.get(queued.input.ref)?.state === 'pending') {
        pending.unshift(queued)
        queuedRequeued = true
      }
    } catch {
      // 读取账本失败时保持既有收尾路径。
    }
  }
  if (!queuedRequeued) queued.done?.()
  // 单条输入未进入执行（rejected）只跳过它本身，不影响队列后续项。
  if (outcome === 'rejected') return 'continue'
  // 中止或出错即停止续跑，将未轮到的排队项交回账本标为未执行。
  if (outcome !== 'settled') {
    holdQueued()
    return 'break'
  }
  return 'check-idle'
}

export async function resolveBeforeIdleTurn(ctx: {
  readonly session: SessionId
  readonly hooks: AgentHookRegistry
  readonly runtime: Pick<LoopRuntime, 'origin' | 'originId'>
  readonly origin: TurnOrigin
  readonly originId: string | undefined
  readonly signal: AbortSignal
  readonly state: Pick<SessionRunState, 'closed'>
  readonly pending: QueueItem[]
  readonly holdQueued: () => void
}): Promise<'continue' | 'break'> {
  const idleCtx = await runBeforeIdleHook({
    session: ctx.session,
    hooks: ctx.hooks,
    runtime: ctx.runtime,
    origin: ctx.origin,
    originId: ctx.originId,
    signal: ctx.signal,
  })
  if (ctx.signal.aborted || ctx.state.closed) {
    ctx.holdQueued()
    return 'break'
  }
  if (idleCtx.status === 'handled' && idleCtx.result !== undefined) {
    ctx.pending.unshift({ input: idleCtx.result, shared: false })
  }
  return 'continue'
}
