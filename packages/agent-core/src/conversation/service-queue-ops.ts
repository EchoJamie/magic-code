/**
 * 队列重排与中断判定 —— 收拢协作补充消费、插入式消息消费、中断暂留与纯文本合并。
 *
 * 语义不变量：
 * - `collaboration.consume` 与 `consumeInserts` 均在 `isCurrentAborted` 或 `AbortError` 下
 *   对仍为 `pending` 的账本行回队首并延后 `done()`，避免在途取消吞掉未消费输入或制造幽灵状态；
 * - 已并发撤回/非 `pending` 的行不回队，及时兑现 `done()` 并安静退出；
 * - `holdQueued` 撤销本次消费意图，把未消费行交回账本标为 hold（保留正文，不丢稿）。
 */
import { pendingViews } from '@magic/protocol'
import type { RecordId, UserInput } from '@magic/protocol'
import { resolveTurnOrigin } from '../hooks/chain.ts'
import { isAbortError } from '../model/errors.ts'
import type { EventSink, EventStamper, RecordsService } from '../ports.ts'
import { isMergeableTextInput, prepareInput } from './input-intake.ts'
import type { QueueItem, SupplementItem } from './input-ledger.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import type { CompactCoordinator } from './service-compact.ts'
import type { InsertBus } from './service-insert-bus.ts'
import type { ConversationDeps, SessionRunState } from './service-types.ts'
import type { CollaborationBoundary } from './work-coordination.ts'

export type MergedTextExtra = {
  readonly item: QueueItem
  readonly ref: string
  readonly revision: number
}

export type AfterUserEntryCallback = (
  entry: RecordId,
  committedInput: UserInput,
  committedText: string,
  committedRefs: readonly string[] | undefined,
) => Promise<void>

export function isCurrentAborted(state: Pick<SessionRunState, 'current'>): boolean {
  return state.current?.signal.aborted === true
}

export function shouldRequeuePending(records: RecordsService, item: SupplementItem): boolean {
  if (item.input.ref === undefined) return true
  try {
    return records.inputs.get(item.input.ref)?.state === 'pending'
  } catch {
    return false
  }
}

/** 停止只撤销本次消费意图；未消费正文与停点继续由记录域保存。 */
export function holdQueued(ctx: {
  readonly queues: {
    readonly pending: QueueItem[]
    readonly supplements: SupplementItem[]
    readonly inserts: SupplementItem[]
  }
  readonly records: RecordsService
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly insertBus: Pick<InsertBus, 'resetYielded'>
}): void {
  const { queues, records, sink, stamper, insertBus } = ctx
  insertBus.resetYielded()
  const stopped = queues.pending.splice(0)
  for (const next of queues.supplements.splice(0)) {
    stopped.push({ input: next.input, shared: next.shared })
    next.done()
  }
  for (const next of queues.inserts.splice(0)) {
    stopped.push({ input: next.input, shared: next.shared })
    next.done()
  }
  if (stopped.length === 0) return

  for (const { input, done } of stopped) {
    done?.()
    if (input?.ref === undefined) continue
    records.inputs.hold(input.ref, '未执行，等待明确继续')
    sink.emit(
      stamper.stamp('input.settled', {
        ref: input.ref,
        ok: false,
        reason: '停下了——这一条还没轮到，标着「未执行」留着（没有接着跑）',
      }),
    )
  }
  sink.emit(stamper.stamp('input.pending', { inputs: pendingViews(records.inputs.list()) }))
}

/**
 * 合并紧随其后的可并入纯文本排队项，减少交互轮次；
 * 带材料、插入位、协作位、共享位或已变更不可并入的条目各自按序处理。
 */
export function collectMergedTextExtras(
  records: RecordsService,
  pending: QueueItem[],
  initialInput: UserInput | undefined,
): {
  readonly input: UserInput | undefined
  readonly mergedExtras: readonly MergedTextExtra[]
} {
  let input = initialInput
  const mergedExtras: MergedTextExtra[] = []
  if (input !== undefined && isMergeableTextInput(input)) {
    for (;;) {
      const next = pending[0]
      if (next === undefined || next.shared || next.input === undefined) break
      const row = next.input.ref === undefined ? undefined : records.inputs.get(next.input.ref)
      if (row === undefined || (row.state !== 'pending' && row.state !== 'executing')) break
      if (!isMergeableTextInput(row.input)) break
      pending.shift()
      mergedExtras.push({ item: next, ref: row.ref, revision: row.revision })
      input = {
        ...input,
        text: `${input.text}\n\n${row.input.text}`,
        mergedRefs: [...(input.mergedRefs ?? []), row.ref],
      }
    }
  }
  return { input, mergedExtras }
}

export function createCollaborationBridge(ctx: {
  readonly deps: Pick<ConversationDeps, 'collaboration' | 'records'>
  readonly state: Pick<SessionRunState, 'current'>
  readonly supplements: SupplementItem[]
  readonly compact: Pick<CompactCoordinator, 'flush'>
  readonly getRuntime: () => LoopRuntime
}): CollaborationBoundary {
  const { deps, state, supplements, compact, getRuntime } = ctx
  return {
    context: () => Promise.resolve(undefined),
    requested: () => {},
    ...deps.collaboration,
    admit: (call) =>
      state.current?.signal.aborted === true ? '已停止，未消费输入' : deps.collaboration?.admit(call),
    async consume() {
      if (isCurrentAborted(state)) return false
      await compact.flush()
      if (isCurrentAborted(state)) return false
      let changed = false
      while (supplements.length > 0) {
        if (isCurrentAborted(state)) return false
        const next = supplements.shift()!
        let requeued = false
        try {
          const prepared = await prepareInput(
            getRuntime(),
            next.input,
            (entry) => deps.collaboration?.userInput?.(entry),
            state.current?.signal,
          )
          if (prepared === undefined && isCurrentAborted(state) && shouldRequeuePending(deps.records, next)) {
            supplements.unshift(next)
            requeued = true
            return false
          }
          changed ||= prepared !== undefined
        } catch (error) {
          if (isCurrentAborted(state) || isAbortError(error)) {
            if (shouldRequeuePending(deps.records, next)) {
              supplements.unshift(next)
              requeued = true
            }
            return false
          }
          throw error
        } finally {
          if (!requeued) next.done()
        }
        if (isCurrentAborted(state)) return false
      }
      if (isCurrentAborted(state)) return false
      return (await deps.collaboration?.consume()) || changed
    },
  }
}

/**
 * 打断插入式输入的唯一消费点：只在下一请求装配前与收束判定处调用，绝不在工具批内调用。
 */
export async function consumeInserts(ctx: {
  readonly deps: Pick<ConversationDeps, 'collaboration' | 'records'>
  readonly state: Pick<SessionRunState, 'current'>
  readonly inserts: SupplementItem[]
  readonly insertBus: Pick<InsertBus, 'resetYielded'>
  readonly getRuntime: () => LoopRuntime
  readonly runAfterUserEntry: AfterUserEntryCallback
}): Promise<boolean> {
  const { deps, state, inserts, insertBus, getRuntime, runAfterUserEntry } = ctx
  insertBus.resetYielded()
  let changed = false
  while (inserts.length > 0) {
    const next = inserts.shift()!
    if (isCurrentAborted(state)) {
      if (shouldRequeuePending(deps.records, next)) {
        inserts.unshift(next)
      } else {
        next.done()
      }
      break
    }
    let requeued = false
    try {
      const runtime = getRuntime()
      const prepared = await prepareInput(
        runtime,
        next.input,
        async (entry, committedText, committedRefs) => {
          await deps.collaboration?.userInput?.(entry)
          await runAfterUserEntry(entry, next.input, committedText ?? next.input.text, committedRefs)
        },
        state.current?.signal,
      )
      if (prepared !== undefined) {
        changed = true
        // 真实用户插队进入当前循环后，本轮后续权限与空闲门禁按 user 语义升级。
        if (resolveTurnOrigin(next.input) === 'user') {
          runtime.origin = 'user'
          runtime.originId = next.input.originId
        }
      } else if (isCurrentAborted(state) && shouldRequeuePending(deps.records, next)) {
        inserts.unshift(next)
        requeued = true
        break
      }
    } catch (error) {
      if (isCurrentAborted(state) || isAbortError(error)) {
        if (shouldRequeuePending(deps.records, next)) {
          inserts.unshift(next)
          requeued = true
        }
        break
      }
      throw error
    } finally {
      if (!requeued) next.done()
    }
    if (isCurrentAborted(state)) break
  }
  return changed
}
