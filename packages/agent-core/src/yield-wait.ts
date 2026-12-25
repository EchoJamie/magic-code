import { DEFAULT_YIELD_GRACE_MS, type WaitYieldTrigger } from './ports.ts'

export function safePending(trigger: WaitYieldTrigger): boolean {
  try {
    return trigger.pending() === true
  } catch {
    return false
  }
}

export function safeGraceMs(trigger: WaitYieldTrigger, overrideMs?: number): number {
  if (overrideMs !== undefined) return Number.isFinite(overrideMs) ? Math.max(0, overrideMs) : DEFAULT_YIELD_GRACE_MS
  try {
    const raw = trigger.graceMs?.()
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw)
  } catch {
    // 宽限窗回调异常时回退默认宽限，不破坏前台执行。
  }
  return DEFAULT_YIELD_GRACE_MS
}

export function safeNotifyYielded(trigger: WaitYieldTrigger): void {
  try {
    trigger.notifyYielded?.()
  } catch {
    // 让出通知只用于同批宽限窗切换，失败不影响当前移交结果。
  }
}

export type YieldGraceWaiterOptions = {
  readonly trigger: WaitYieldTrigger
  readonly startedAt: number
  readonly now?: (() => number) | undefined
  readonly graceMsOverride?: number | undefined
}

export type YieldGraceWaiter = {
  readonly promise: Promise<{ readonly kind: 'yield' }>
  dispose(): void
}

export function createYieldGraceWaiter(options: YieldGraceWaiterOptions): YieldGraceWaiter {
  const { trigger, startedAt, graceMsOverride } = options
  const now = options.now ?? Date.now
  let disposed = false
  let fired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  let resolveYield!: (value: { readonly kind: 'yield' }) => void

  const promise = new Promise<{ readonly kind: 'yield' }>((resolve) => {
    resolveYield = resolve
  })

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const unsub = unsubscribe
    unsubscribe = undefined
    if (unsub !== undefined) {
      try {
        unsub()
      } catch {
        // 解绑异常不阻断清理流程。
      }
    }
  }

  const fire = (): void => {
    if (disposed || fired) return
    fired = true
    cleanup()
    resolveYield({ kind: 'yield' })
  }

  const arm = (): void => {
    // 已启动计时器时不重置，防止连发多条插入消息推迟让出。
    if (disposed || fired || timer !== undefined) return
    if (!safePending(trigger)) return
    const graceMs = safeGraceMs(trigger, graceMsOverride)
    const elapsed = Math.max(0, now() - startedAt)
    const remainingMs = Math.max(0, graceMs - elapsed)
    if (remainingMs === 0) {
      fire()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      try {
        fire()
      } catch {
        // 定时器内严禁同步抛错逃逸。
      }
    }, remainingMs)
    timer.unref?.()
  }

  try {
    unsubscribe = trigger.subscribe(() => {
      try {
        arm()
      } catch {
        // 监听器回调异常降级为继续前台等待。
      }
    })
    if (disposed || fired) cleanup()
  } catch {
    unsubscribe = undefined
  }
  try {
    arm()
  } catch {
    // 初次探测异常降级为继续前台等待。
  }

  return {
    promise,
    dispose(): void {
      if (disposed) return
      disposed = true
      cleanup()
    },
  }
}
