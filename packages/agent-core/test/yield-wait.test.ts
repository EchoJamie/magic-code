import { expect, test } from 'bun:test'
import {
  DEFAULT_YIELD_GRACE_MS,
  POST_YIELD_GRACE_MS,
  createYieldGraceWaiter,
  safeGraceMs,
  safeNotifyYielded,
  safePending,
  type WaitYieldTrigger,
} from '../src/index.ts'

function makeTrigger(initial = false) {
  let pending = initial
  let grace = DEFAULT_YIELD_GRACE_MS
  let yieldedCount = 0
  const listeners = new Set<() => void>()
  const trigger: WaitYieldTrigger = {
    pending: () => pending,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    graceMs: () => grace,
    notifyYielded: () => {
      yieldedCount += 1
      grace = POST_YIELD_GRACE_MS
    },
  }
  return {
    trigger,
    listenerCount: () => listeners.size,
    yieldedCount: () => yieldedCount,
    setPending(next: boolean, notify = true) {
      pending = next
      if (notify) {
        for (const fn of [...listeners]) fn()
      }
    },
    setGrace(next: number) {
      grace = next
    },
  }
}

test('safe helpers absorb synchronous trigger throws', () => {
  const broken: WaitYieldTrigger = {
    pending() {
      throw new Error('boom-pending')
    },
    subscribe() {
      throw new Error('boom-subscribe')
    },
    graceMs() {
      throw new Error('boom-grace')
    },
    notifyYielded() {
      throw new Error('boom-notify')
    },
  }
  expect(safePending(broken)).toBe(false)
  expect(safeGraceMs(broken)).toBe(DEFAULT_YIELD_GRACE_MS)
  expect(safeGraceMs(broken, 20)).toBe(20)
  expect(() => safeNotifyYielded(broken)).not.toThrow()
})

test('createYieldGraceWaiter yields immediately when elapsed >= graceMs', async () => {
  const mock = makeTrigger(true)
  const waiter = createYieldGraceWaiter({
    trigger: mock.trigger,
    startedAt: 1_000,
    now: () => 31_000,
  })
  const outcome = await waiter.promise
  expect(outcome).toEqual({ kind: 'yield' })
  expect(mock.listenerCount()).toBe(0)
  waiter.dispose()
})

test('createYieldGraceWaiter waits only remaining time anchored to startedAt and ignores duplicate wakes', async () => {
  const mock = makeTrigger(false)
  let clock = 960
  const waiter = createYieldGraceWaiter({
    trigger: mock.trigger,
    startedAt: 0,
    now: () => clock,
    graceMsOverride: 1_000,
  })
  expect(mock.listenerCount()).toBe(1)

  const startedAtReal = Date.now()
  mock.setPending(true, true)
  // Subsequent inserts must not reset or extend the already-armed timer.
  clock = 0
  mock.setPending(true, true)

  const outcome = await waiter.promise
  const waited = Date.now() - startedAtReal
  expect(outcome).toEqual({ kind: 'yield' })
  expect(waited).toBeGreaterThanOrEqual(25)
  expect(waited).toBeLessThan(700)
  expect(mock.listenerCount()).toBe(0)
})

test('createYieldGraceWaiter dispose unsubscribes cleanly and is idempotent', () => {
  const mock = makeTrigger(false)
  const waiter = createYieldGraceWaiter({
    trigger: mock.trigger,
    startedAt: 0,
    now: () => 0,
    graceMsOverride: 5_000,
  })
  expect(mock.listenerCount()).toBe(1)
  waiter.dispose()
  waiter.dispose()
  expect(mock.listenerCount()).toBe(0)
  // Late notify after dispose must not throw.
  expect(() => mock.setPending(true, true)).not.toThrow()
})

test('createYieldGraceWaiter cleans up immediately when subscribe fires synchronously', async () => {
  let unsubscribed = 0
  const waiter = createYieldGraceWaiter({
    trigger: {
      pending: () => true,
      subscribe(listener) {
        listener()
        return () => {
          unsubscribed += 1
        }
      },
    },
    startedAt: 0,
    now: () => 2_000,
    graceMsOverride: 1_500,
  })
  expect(unsubscribed).toBe(1)
  expect(await waiter.promise).toEqual({ kind: 'yield' })
})
