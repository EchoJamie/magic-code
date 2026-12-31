/**
 * 插入式消息订阅总线 —— 维护 `insertWake` 让出探测、两档宽限期与监听器通知。
 *
 * 判据不变量：仅当会话运行中、内存 `inserts` 队列存在活跃项且与账本 `pending`（未 hold、
 * 非 notice、insert 为真）求交非空时 `pending()` 才为真；一旦回落为假即自动复位 `yieldedInPass`。
 */
import { DEFAULT_YIELD_GRACE_MS, POST_YIELD_GRACE_MS } from '../ports.ts'
import type { RecordsService, WaitYieldTrigger } from '../ports.ts'
import type { SupplementItem } from './input-ledger.ts'
import type { SessionRunState } from './service-types.ts'

export type InsertBus = {
  readonly trigger: WaitYieldTrigger
  /** 主动复核一次活跃状态（用于入队前/撤回后在零外部探测场景下复位 yieldedInPass）。 */
  refresh(): void
  /** 广播新插入式消息到达；单个监听器异常隔离。 */
  notify(): void
  /** 消费、暂留或 drain 结束时清零本趟让出标记。 */
  resetYielded(): void
}

export function createInsertBus(deps: {
  readonly state: Pick<SessionRunState, 'running'>
  readonly inserts: readonly SupplementItem[]
  readonly records: RecordsService
}): InsertBus {
  const listeners = new Set<() => void>()
  let yieldedInPass = false

  const hasPendingInsert = (): boolean => {
    try {
      const active =
        deps.state.running &&
        deps.inserts.some((item) => {
          if (item.input.notice === true) return false
          if (item.input.ref === undefined) return item.input.insert === true
          const row = deps.records.inputs.get(item.input.ref)
          return (
            row?.state === 'pending' &&
            row.reason === undefined &&
            row.input.insert === true &&
            row.input.notice !== true
          )
        })
      if (!active) yieldedInPass = false
      return active
    } catch {
      yieldedInPass = false
      return false
    }
  }

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // 单个监听器异常不得中断其余订阅者或消息入队。
      }
    }
  }

  const trigger: WaitYieldTrigger = {
    pending: hasPendingInsert,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    graceMs() {
      if (!hasPendingInsert()) {
        yieldedInPass = false
        return DEFAULT_YIELD_GRACE_MS
      }
      return yieldedInPass ? POST_YIELD_GRACE_MS : DEFAULT_YIELD_GRACE_MS
    },
    notifyYielded() {
      yieldedInPass = true
    },
  }

  return {
    trigger,
    refresh() {
      void hasPendingInsert()
    },
    notify,
    resetYielded() {
      yieldedInPass = false
    },
  }
}
