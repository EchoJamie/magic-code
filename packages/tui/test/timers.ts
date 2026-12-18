type TimerEntry = {
  readonly id: number
  readonly runAt: number
  readonly fn: (...args: unknown[]) => void
  readonly args: unknown[]
}

export type FakeClock = {
  advance(ms: number): Promise<void>
}

/**
 * 确定性假定时器，仅拦截 `globalThis.setTimeout` / `clearTimeout`。
 * 用毕立刻在 `finally` 还原宿主定时器，避免干扰 Ink 异步渲染循环。
 */
export async function withFakeTimers<T>(body: (clock: FakeClock) => Promise<T> | T): Promise<T> {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  let now = 0
  let nextId = 1
  const queue = new Map<number, TimerEntry>()

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
    const ms = Number(delay) || 0
    if (ms <= 0) return realSetTimeout(fn, 0, ...args)
    const id = nextId++
    queue.set(id, { id, runAt: now + ms, fn, args })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) {
      queue.delete(id as unknown as number)
      realClearTimeout(id)
    }
  }) as typeof clearTimeout

  const clock: FakeClock = {
    async advance(ms: number) {
      const target = now + Math.max(0, ms)
      for (;;) {
        let next: TimerEntry | undefined
        for (const entry of queue.values()) {
          if (entry.runAt <= target && (next === undefined || entry.runAt < next.runAt || (entry.runAt === next.runAt && entry.id < next.id))) {
            next = entry
          }
        }
        if (next === undefined) break
        now = next.runAt
        queue.delete(next.id)
        next.fn(...next.args)
        await Promise.resolve()
      }
      now = target
    },
  }

  try {
    return await body(clock)
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
}
