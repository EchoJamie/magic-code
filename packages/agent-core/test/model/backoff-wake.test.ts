import { describe, expect, test } from 'bun:test'
import { APICallError } from 'ai'
import { makeTestStamper } from '../support/faux/index.ts'
import type { ModelGateway, WaitYieldTrigger } from '../../src/ports.ts'
import { toKernelEvents, type VendorStreamPart } from '../../src/model/normalize.ts'
import { withTransientRetry } from '../../src/model/retry.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import { makeLoopRuntime, makeStage, waitUntilIdle } from '../conversation/support/harness.ts'

function transient429() {
  return new APICallError({
    message: 'rate limit',
    url: 'https://example.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 429,
    isRetryable: true,
  })
}

function makeTrigger(initial = false) {
  let pending = initial
  const listeners = new Set<() => void>()
  const trigger: WaitYieldTrigger = {
    pending: () => pending,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    trigger,
    listenerCount: () => listeners.size,
    setPending(next: boolean, notify = true) {
      pending = next
      if (notify) for (const fn of [...listeners]) fn()
    },
  }
}

async function collectParts(iter: AsyncIterable<VendorStreamPart>): Promise<VendorStreamPart[]> {
  const out: VendorStreamPart[] = []
  for await (const part of iter) out.push(part)
  return out
}

describe('withTransientRetry backoffWake', () => {
  test('skips model.retry and sleep when insert is already pending before sleep', async () => {
    const trigger = makeTrigger(true)
    let sleepCalls = 0
    const retrying = withTransientRetry(
      async function* () {
        yield { type: 'error', error: transient429() }
      },
      {
        policy: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 5_000 },
        sleep: async () => {
          sleepCalls += 1
        },
      },
    )
    const parts = await collectParts(
      retrying({ model: 'm', messages: [] }, { backoffWake: trigger.trigger }, 1024),
    )
    expect(sleepCalls).toBe(0)
    expect(parts).toEqual([{ type: 'backoff-wake' }])

    const normalized = toKernelEvents(
      (async function* () {
        for (const p of parts) yield p
      })(),
      { model: 'm', stamper: makeTestStamper() },
    )
    const events = []
    for await (const e of normalized.events) events.push(e)
    const result = await normalized.result
    expect(events.map((e) => e.kind)).toEqual(['model.call.start'])
    expect(result.backoffWoken).toBe(true)
    expect(result.aborted).toBe(false)
    expect(result.error).toBeUndefined()
  })

  test('wakes mid-sleep only when pending() is still true; withdrawn insert keeps sleeping', async () => {
    const trigger = makeTrigger(false)
    let attempt = 0
    const retrying = withTransientRetry(
      async function* () {
        attempt += 1
        if (attempt === 1) {
          yield { type: 'error', error: transient429() }
          return
        }
        yield { type: 'text-delta', id: 't1', text: 'ok' } as VendorStreamPart
        yield { type: 'finish', finishReason: 'stop', totalUsage: {} } as VendorStreamPart
      },
      {
        policy: { maxAttempts: 3, baseDelayMs: 5_000, maxDelayMs: 5_000 },
        sleep: (_ms, signal) =>
          new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            // First notify with pending=false (withdrawn) must NOT abort sleep.
            queueMicrotask(() => {
              trigger.setPending(false, true)
              expect(signal?.aborted).toBe(false)
              // Second notify with pending=true MUST abort sleep.
              trigger.setPending(true, true)
            })
          }),
      },
    )
    const parts = await collectParts(
      retrying({ model: 'm', messages: [] }, { backoffWake: trigger.trigger }, 1024),
    )
    expect(parts.map((p) => p.type)).toEqual(['retry', 'backoff-wake'])
    expect(trigger.listenerCount()).toBe(0)
  })

  test('Ctrl+C signal takes priority over insert wake and committed streams never wake', async () => {
    const trigger = makeTrigger(true)
    const controller = new AbortController()
    controller.abort()
    const abortedRetrying = withTransientRetry(
      async function* () {
        yield { type: 'error', error: transient429() }
      },
      { policy: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 } },
    )
    await expect(
      collectParts(
        abortedRetrying(
          { model: 'm', messages: [] },
          { signal: controller.signal, backoffWake: trigger.trigger },
          1024,
        ),
      ),
    ).rejects.toThrow()

    const committedRetrying = withTransientRetry(
      async function* () {
        yield { type: 'text-delta', id: 't1', text: 'partial' } as VendorStreamPart
        yield { type: 'error', error: transient429() }
      },
      { policy: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 } },
    )
    const committedParts = await collectParts(
      committedRetrying({ model: 'm', messages: [] }, { backoffWake: trigger.trigger }, 1024),
    )
    expect(committedParts.map((p) => p.type)).toEqual(['text-delta', 'error'])
  })

  test('unsubscribes backoffWake before yielding backoff-wake and handles same-tick sleep resolution', async () => {
    const trace: string[] = []
    let pending = false
    const trigger: WaitYieldTrigger = {
      pending: () => pending,
      subscribe(listener) {
        trace.push('subscribe')
        // Fire wake synchronously on a microtask right as sleep resolves normally.
        queueMicrotask(() => {
          pending = true
          listener()
        })
        return () => {
          trace.push('unsubscribe')
        }
      },
    }
    let calls = 0
    const retrying = withTransientRetry(
      async function* () {
        calls += 1
        yield { type: 'error', error: transient429() }
      },
      {
        policy: { maxAttempts: 3, baseDelayMs: 50, maxDelayMs: 100 },
        sleep: async () => {
          // Resolve normally on the next microtask after listener flips pending + wokeForInsert.
          await Promise.resolve()
        },
      },
    )
    const events: string[] = []
    for await (const part of retrying({ model: 'm', messages: [] }, { backoffWake: trigger }, 1024)) {
      if (part.type === 'backoff-wake') trace.push('yield:backoff-wake')
      events.push(part.type)
    }
    expect(calls).toBe(1)
    expect(events).toEqual(['retry', 'backoff-wake'])
    expect(trace.indexOf('unsubscribe')).toBeGreaterThan(-1)
    expect(trace.indexOf('unsubscribe')).toBeLessThan(trace.indexOf('yield:backoff-wake'))
  })
})

describe('agentLoop backoffWake gating (max 2 wakes per turn)', () => {
  test('first 2 transient errors wake with backoffWake; 3rd omits backoffWake and errors cleanly', async () => {
    const stage = makeStage({ turns: [{ text: 'unused' }] })
    const runtime = makeLoopRuntime(stage)
    const passedBackoffWake: boolean[] = []
    let serviceRef!: ReturnType<typeof createConversationSession>
    let reqCount = 0

    const gateway: ModelGateway = {
      stream(_request, opts) {
        reqCount += 1
        passedBackoffWake.push(opts?.backoffWake !== undefined)
        const current = reqCount
        if (current <= 2) {
          return {
            events: (async function* () {
              yield stage.stamper.stamp('model.call.start', { model: 'fake', provider: 'fake' })
            })(),
            result: Promise.resolve({
              model: 'fake',
              text: '',
              thinking: '',
              error: undefined,
              aborted: false,
              complete: true,
              backoffWoken: true as const,
            }),
          }
        }
        return {
          events: (async function* () {
            yield stage.stamper.stamp('model.call.start', { model: 'fake', provider: 'fake' })
            yield stage.stamper.stamp('model.error', { tier: 'transient', message: '429 exhausted' })
          })(),
          result: Promise.resolve({
            model: 'fake',
            text: '',
            thinking: '',
            error: { tier: 'transient' as const, message: '429 exhausted' },
            aborted: false,
            complete: true,
          }),
        }
      },
    }

    const service = createConversationSession({
      session: runtime.session,
      prompt: stage.promptVars,
      gateway,
      continuationGateway: {
        stream(request, opts) {
          expect(opts?.backoffWake).toBeUndefined()
          return stage.gateway.stream(request, opts)
        },
      },
      tools: stage.toolDomain,
      records: stage.records,
      sink: stage.sink,
      stamper: stage.stamper,
      now: runtime.now,
    })
    serviceRef = service

    // Verify bypass continuationGateway never receives backoffWake.
    void serviceRef.tidyMemory({ requestId: 't1' }, new AbortController().signal).catch(() => {})

    service.submit({ text: 'hello', ref: 'u1' })
    await waitUntilIdle(stage.sink)

    expect(passedBackoffWake).toEqual([true, true, false])
    expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('error')
    expect(stage.sink.byKind('input.settled').filter((e) => e.data.ref === 'u1' && e.data.stage === 'included')).toHaveLength(0)
  })
})
