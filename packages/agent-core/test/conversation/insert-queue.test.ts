import { expect, test } from 'bun:test'
import { DEFAULT_YIELD_GRACE_MS, POST_YIELD_GRACE_MS } from '../../src/ports.ts'
import { createAgentHooks } from '../../src/hooks/agent-points.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import { prepareInput, refuse } from '../../src/conversation/input-intake.ts'
import { settleContinuation } from '../../src/conversation/turn-cycle.ts'
import { makeLoopRuntime, makeStage, waitFor, waitUntilIdle } from './support/harness.ts'

function openSession(stage: ReturnType<typeof makeStage>, overrides: { records?: ReturnType<typeof makeStage>['records'] } = {}) {
  const records = overrides.records ?? stage.records
  const runtime = makeLoopRuntime(stage, { records })
  const service = createConversationSession({
    session: runtime.session,
    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
  })
  return { service, runtime }
}

test('insertWake intersects active inserts with pending SQLite rows and ignores withdraw/hold/notice', async () => {
  let releaseTool!: () => void
  const toolLatch = new Promise<void>((resolve) => { releaseTool = resolve })
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'after-insert' },
    ],
    handlers: {
      exec: async () => {
        await toolLatch
        return { ok: true, output: 'done' }
      },
    },
  })
  const { service } = openSession(stage)
  let wakes = 0
  const unsub = service.insertWake.subscribe(() => { wakes += 1 })

  // Pre-existing held pending row must never trigger pending().
  stage.records.inputs.accept({ text: 'old-hold', ref: 'old-hold', insert: true }, 1)
  stage.records.inputs.hold('old-hold', '未执行，等待明确继续')

  service.submit({ text: 'start', ref: 'start' })
  await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, 'tool started')

  expect(service.insertWake.pending()).toBe(false)

  // notice: true insert must not wake listeners or trigger pending().
  service.submit({ text: 'bg-notice', ref: 'notice-1', insert: true, notice: true })
  expect(wakes).toBe(0)
  expect(service.insertWake.pending()).toBe(false)

  // Real user insert wakes listeners and flips pending() to true.
  service.submit({ text: 'live-insert', ref: 'ins-1', insert: true })
  expect(wakes).toBe(1)
  expect(service.insertWake.pending()).toBe(true)

  // Duplicate ref submission is deduped across inserts queue.
  service.submit({ text: 'live-insert', ref: 'ins-1', insert: true })
  expect(wakes).toBe(1)

  // Two-tier graceMs transition & automatic reset when pending() turns false.
  expect(service.insertWake.graceMs?.()).toBe(DEFAULT_YIELD_GRACE_MS)
  service.insertWake.notifyYielded?.()
  expect(service.insertWake.graceMs?.()).toBe(POST_YIELD_GRACE_MS)

  // Alt+↑ withdraw flips pending() immediately to false and resets yieldedInPass without calling graceMs().
  const row = stage.records.inputs.get('ins-1')!
  expect(stage.records.inputs.withdraw('ins-1', row.revision)).toBe(true)
  expect(service.insertWake.pending()).toBe(false)

  // Re-submitting a fresh insert starts from DEFAULT_YIELD_GRACE_MS again.
  service.submit({ text: 'live-insert-2', ref: 'ins-2', insert: true })
  expect(wakes).toBe(2)
  expect(service.insertWake.pending()).toBe(true)
  expect(service.insertWake.graceMs?.()).toBe(DEFAULT_YIELD_GRACE_MS)

  unsub()
  releaseTool()
  await waitUntilIdle(stage.sink)
  expect(service.insertWake.pending()).toBe(false)
})

test('manageInput retry and consume route running insert:true rows into inserts queue with dedup', async () => {
  let releaseTool!: () => void
  const toolLatch = new Promise<void>((resolve) => { releaseTool = resolve })
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'after-insert' },
    ],
    handlers: {
      exec: async () => {
        await toolLatch
        return { ok: true, output: 'done' }
      },
    },
  })
  const { service } = openSession(stage)
  let wakes = 0
  service.insertWake.subscribe(() => { wakes += 1 })

  // Prepare one failed insert and one held pending insert before run starts.
  stage.records.inputs.accept({ text: 'failed-insert', ref: 'f-ins', insert: true }, 1)
  stage.records.inputs.fail('f-ins', 'boom')
  stage.records.inputs.accept({ text: 'held-insert', ref: 'h-ins', insert: true }, 2)
  stage.records.inputs.hold('h-ins', 'paused')

  service.submit({ text: 'start', ref: 'start' })
  await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, 'tool started')

  const failedRow = stage.records.inputs.get('f-ins')!
  service.manage({ type: 'input.manage', action: 'retry', ref: 'f-ins', revision: failedRow.revision })
  expect(wakes).toBe(1)
  expect(service.insertWake.pending()).toBe(true)

  const heldRow = stage.records.inputs.get('h-ins')!
  service.manage({ type: 'input.manage', action: 'consume', ref: 'h-ins', revision: heldRow.revision })
  expect(wakes).toBe(2)

  // Calling consume again with stale or fresh revision must not double-enqueue.
  const freshHeld = stage.records.inputs.get('h-ins')!
  service.manage({ type: 'input.manage', action: 'consume', ref: 'h-ins', revision: freshHeld.revision })
  expect(wakes).toBe(2)

  releaseTool()
  await waitUntilIdle(stage.sink)
  const body1 = JSON.stringify(stage.gateway.requests[1]!.messages)
  expect(body1).toContain('failed-insert')
  expect(body1).toContain('held-insert')
  expect(stage.gateway.requests).toHaveLength(2)
})

test('interrupt during settleContinuation converges to aborted and holds unconsumed inserts', async () => {
  const stage = makeStage({
    turns: [
      { text: 'first-done' },
      { text: 'should-not-run' },
    ],
  })
  const { service } = openSession(stage)

  // Inject an insert right when the first model call completes, and interrupt right before the 2nd insert is consumed.
  const origStream = stage.gateway.stream.bind(stage.gateway)
  let injected = false
  stage.gateway.stream = (req, opts) => {
    const s = origStream(req, opts)
    return {
      events: s.events,
      result: s.result.then((res) => {
        if (!injected) {
          injected = true
          service.submit({ text: 'late-1', ref: 'ins-1', insert: true })
          service.submit({ text: 'late-2', ref: 'ins-2', insert: true })
          service.interrupt()
        }
        return res
      }),
    }
  }

  service.submit({ text: 'start', ref: 'start' })
  await waitUntilIdle(stage.sink)

  const ends = stage.sink.byKind('turn.end')
  expect(ends.at(-1)?.data.reason).toBe('aborted')
  expect(stage.gateway.requests).toHaveLength(1)
  expect(stage.records.inputs.get('ins-1')?.state).toBe('pending')
  expect(stage.records.inputs.get('ins-2')?.state).toBe('pending')
  expect(stage.records.inputs.get('ins-2')?.reason).toBe('未执行，等待明确继续')
})

test('interrupt during prepareInput abort inside consumeInserts requeues and holds insert', async () => {
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'should-not-run' },
    ],
    handlers: {
      exec: async () => ({ ok: true, output: 'done' }),
    },
  })
  let serviceRef!: ReturnType<typeof createConversationSession>
  const runtime = makeLoopRuntime(stage)
  const service = createConversationSession({
    session: runtime.session,
    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records: stage.records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
    materials: {
      candidates: async () => ({ rows: [], truncated: false }),
      load: async () => {
        serviceRef.interrupt()
        return {
          ok: true as const,
          materials: [{ kind: 'file' as const, path: 'a.ts', label: 'a.ts', text: 'hello' }],
        }
      },
    },
  })
  serviceRef = service
  const origExec = stage.toolDomain.invoke.bind(stage.toolDomain)
  stage.toolDomain.invoke = async (call, opts) => {
    const res = await origExec(call, opts)
    serviceRef.submit({
      text: 'insert-mid @a.ts',
      ref: 'ins-mid',
      insert: true,
      refs: [{ kind: 'file', at: 11, marker: '@a.ts', source: 'a.ts' }],
    })
    return res
  }

  service.submit({ text: 'start', ref: 'start' })
  await waitUntilIdle(stage.sink)
  expect(stage.records.inputs.get('ins-mid')?.state).toBe('pending')
  expect(stage.records.inputs.get('ins-mid')?.reason).toBe('未执行，等待明确继续')
  expect(stage.gateway.requests).toHaveLength(1)
})

test('refuse emits input.pending after failing the ledger row', async () => {
  const stage = makeStage()
  stage.records.inputs.accept({ text: 'bad', ref: 'ref-1', insert: true }, 1)
  const runtime = makeLoopRuntime(stage)
  refuse(runtime, { text: 'bad', ref: 'ref-1', insert: true }, 'rejected reason')
  expect(stage.records.inputs.get('ref-1')?.state).toBe('failed')
  const pendingEvents = stage.sink.byKind('input.pending')
  expect(pendingEvents.length).toBe(1)
  expect(pendingEvents[0]!.data.inputs.some((one) => one.ref === 'ref-1')).toBe(false)
})

test('prepareInput throws no ghost state when called after abort', async () => {
  const stage = makeStage()
  const runtime = makeLoopRuntime(stage)
  const controller = new AbortController()
  controller.abort()
  await expect(prepareInput(runtime, { text: 'x', ref: 'x' }, undefined, controller.signal)).rejects.toThrow()
})

test('consumeInserts exits cleanly without throwing AbortError when aborted row was concurrently withdrawn', async () => {
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'should-not-run' },
    ],
    handlers: {
      exec: async () => ({ ok: true, output: 'done' }),
    },
  })
  let serviceRef!: ReturnType<typeof createConversationSession>
  const runtime = makeLoopRuntime(stage)
  const service = createConversationSession({
    session: runtime.session,
    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records: stage.records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
    materials: {
      candidates: async () => ({ rows: [], truncated: false }),
      load: async () => {
        const row = stage.records.inputs.get('ins-wd')!
        stage.records.inputs.withdraw('ins-wd', row.revision)
        serviceRef.interrupt()
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      },
    },
  })
  serviceRef = service
  const origExec = stage.toolDomain.invoke.bind(stage.toolDomain)
  stage.toolDomain.invoke = async (call, opts) => {
    const res = await origExec(call, opts)
    serviceRef.submit({
      text: 'insert-withdrawn @a.ts',
      ref: 'ins-wd',
      insert: true,
      refs: [{ kind: 'file', at: 17, marker: '@a.ts', source: 'a.ts' }],
    })
    return res
  }

  service.submit({ text: 'start', ref: 'start' })
  await waitUntilIdle(stage.sink)

  expect(stage.records.inputs.get('ins-wd')?.state).toBe('withdrawn')
  expect(stage.sink.byKind('error')).toHaveLength(0)
  expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('aborted')
})

test('manageInput consume un-holding an already-queued insert promotes from pending and notifies listeners without duplicating', async () => {
  let releaseTool!: () => void
  const toolLatch = new Promise<void>((resolve) => { releaseTool = resolve })
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'done' },
    ],
    handlers: {
      exec: async () => {
        await toolLatch
        return { ok: true, output: 'done' }
      },
    },
  })
  const { service, runtime } = openSession(stage)
  let wakes = 0
  const unsub = service.insertWake.subscribe(() => { wakes += 1 })
  try {
    service.submit({ text: 'start', ref: 'start' })
    await waitFor(() => stage.sink.byKind('tool.call').length === 1 ? true : undefined, 'tool started')

    // Submit an insert while running, edit and hold it, then trigger manage(consume) while it is still queued in inserts.
    service.submit({ text: 'held-insert', ref: 'ins-hold', insert: true })
    const row1 = stage.records.inputs.get('ins-hold')!
    expect(stage.records.inputs.edit('ins-hold', row1.revision, { text: 'held-insert-edited' })).toBe(true)
    const editedHold = stage.records.inputs.get('ins-hold')!
    stage.records.inputs.hold('ins-hold', 'paused')
    expect(service.insertWake.pending()).toBe(false)
    const wakesBefore = wakes
    service.manage({ type: 'input.manage', action: 'consume', ref: 'ins-hold', revision: editedHold.revision })
    expect(service.insertWake.pending()).toBe(true)
    expect(wakes).toBe(wakesBefore + 1)

    // Also test a plain row edited to insert: true sitting in pending, then un-held via manage(consume).
    service.submit({ text: 'was-plain', ref: 'ins-promote' })
    const plainRow = stage.records.inputs.get('ins-promote')!
    expect(stage.records.inputs.edit('ins-promote', plainRow.revision, { text: 'now-insert', insert: true })).toBe(true)
    const edited = stage.records.inputs.get('ins-promote')!
    const wakesBeforePromote = wakes
    service.manage({ type: 'input.manage', action: 'consume', ref: 'ins-promote', revision: edited.revision })
    expect(wakes).toBe(wakesBeforePromote + 1)

    releaseTool()
    await waitUntilIdle(stage.sink)

    const texts: string[] = []
    for await (const entry of stage.records.readEntries(runtime.session)) {
      if (entry.kind === 'user' && 'text' in entry.content) texts.push(entry.content.text)
    }
    expect(texts.filter((t) => t === 'held-insert-edited')).toHaveLength(1)
    expect(texts.filter((t) => t === 'now-insert')).toHaveLength(1)
  } finally {
    unsub()
  }
})

test('zero-probe SQLite withdraw resets graceMs before next insert, and row edited to notice:true stops triggering pending()', async () => {
  let releaseTool!: () => void
  const toolLatch = new Promise<void>((resolve) => { releaseTool = resolve })
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'done' },
    ],
    handlers: {
      exec: async () => {
        await toolLatch
        return { ok: true, output: 'done' }
      },
    },
  })
  const { service } = openSession(stage)
  try {
    service.submit({ text: 'start', ref: 'start' })
    await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, 'tool started')

    service.submit({ text: 'first-ins', ref: 'z-1', insert: true })
    service.insertWake.notifyYielded?.()
    expect(service.insertWake.graceMs?.()).toBe(POST_YIELD_GRACE_MS)

    // Withdraw directly in SQLite WITHOUT probing pending() or graceMs().
    const r1 = stage.records.inputs.get('z-1')!
    expect(stage.records.inputs.withdraw('z-1', r1.revision)).toBe(true)

    // Submitting a brand-new insert resets yieldedInPass via onBeforeInsertQueued.
    service.submit({ text: 'second-ins', ref: 'z-2', insert: true })
    expect(service.insertWake.graceMs?.()).toBe(DEFAULT_YIELD_GRACE_MS)

    // Editing a pending insert row to notice: true must make pending() return false.
    const r2 = stage.records.inputs.get('z-2')!
    expect(stage.records.inputs.edit('z-2', r2.revision, { text: 'bg-notice', insert: true, notice: true })).toBe(true)
    expect(service.insertWake.pending()).toBe(false)

    releaseTool()
    await waitUntilIdle(stage.sink)
  } finally {
    releaseTool()
  }
})

test('interrupt during settleContinuation consumeInserts skips collaboration.consume (preserves board cursor and emits no error even with concurrent supplement)', async () => {
  const stage = makeStage({
    turns: [
      { text: 'first-done' },
      { text: 'should-not-run' },
    ],
  })
  const runtime = makeLoopRuntime(stage)
  let trackCollab = false
  let collabConsumeCallsAfterInsert = 0
  let serviceRef!: ReturnType<typeof createConversationSession>
  const service = createConversationSession({
    session: runtime.session,
    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records: stage.records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
    collaboration: {
      consume: async () => {
        if (trackCollab) collabConsumeCallsAfterInsert += 1
        return trackCollab
      },
      context: async () => undefined,
      admit: () => undefined,
      requested: () => {},
    },
    materials: {
      candidates: async () => ({ rows: [], truncated: false }),
      load: async () => {
        serviceRef.interrupt()
        serviceRef.submit({ text: 'late-supp', ref: 'supp-1' })
        return {
          ok: true as const,
          materials: [{ kind: 'file' as const, path: 'a.ts', label: 'a.ts', text: 'hello' }],
        }
      },
    },
  })
  serviceRef = service

  const origStream = stage.gateway.stream.bind(stage.gateway)
  let injected = false
  stage.gateway.stream = (req, opts) => {
    const s = origStream(req, opts)
    return {
      events: s.events,
      result: s.result.then((res) => {
        if (!injected) {
          injected = true
          trackCollab = true
          service.submit({
            text: 'insert-settle @a.ts',
            ref: 'ins-settle',
            insert: true,
            refs: [{ kind: 'file', at: 14, marker: '@a.ts', source: 'a.ts' }],
          })
        }
        return res
      }),
    }
  }

  service.submit({ text: 'start', ref: 'start' })
  await waitUntilIdle(stage.sink)

  expect(collabConsumeCallsAfterInsert).toBe(0)
  expect(stage.sink.byKind('error')).toHaveLength(0)
  expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('aborted')
  expect(stage.gateway.requests).toHaveLength(1)
  expect(stage.records.inputs.get('ins-settle')?.state).toBe('pending')
  expect(stage.records.inputs.get('ins-settle')?.reason).toBe('未执行，等待明确继续')
  expect(stage.records.inputs.get('supp-1')?.state).toBe('pending')
  expect(stage.records.inputs.get('supp-1')?.reason).toBe('未执行，等待明确继续')

  // Direct guard check: pre-aborted signal returns false without invoking consumeInserts or collaboration.consume.
  let directInserts = 0
  let directCollab = 0
  const aborted = new AbortController()
  aborted.abort()
  const continues = await settleContinuation(
    {
      ...runtime,
      consumeInserts: async () => { directInserts += 1; return true },
      collaboration: {
        consume: async () => { directCollab += 1; return true },
        context: async () => undefined,
        admit: () => undefined,
        requested: () => {},
      },
    },
    aborted.signal,
  )
  expect(continues).toBe(false)
  expect(directInserts).toBe(0)
  expect(directCollab).toBe(0)
})

test('interrupt during appendUserEntry blob write inside consumeInserts and collaboration.consume requeues and holds rows without ghost pending state', async () => {
  // Part 1: consumeInserts (>8 KiB insert triggers blobs.put async gap)
  {
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
        { text: 'should-not-run' },
      ],
      handlers: {
        exec: async () => ({ ok: true, output: 'done' }),
      },
    })
    let serviceRef!: ReturnType<typeof createConversationSession>
    const origPut = stage.records.blobs.put.bind(stage.records.blobs)
    const bigInsert = 'X'.repeat(16 * 1024)
    let interrupted = false
    const records = {
      ...stage.records,
      blobs: {
        ...stage.records.blobs,
        put: async (data: string | Uint8Array) => {
          if (!interrupted && typeof data === 'string' && data === bigInsert) {
            interrupted = true
            serviceRef.interrupt()
          }
          return origPut(data)
        },
      },
    }
    const { service } = openSession(stage, { records })
    serviceRef = service
    const origInvoke = stage.toolDomain.invoke.bind(stage.toolDomain)
    stage.toolDomain.invoke = async (call, opts) => {
      const res = await origInvoke(call, opts)
      serviceRef.submit({ text: bigInsert, ref: 'ins-blob', insert: true })
      return res
    }

    service.submit({ text: 'start', ref: 'start' })
    await waitUntilIdle(stage.sink)

    expect(interrupted).toBe(true)
    expect(stage.sink.byKind('error')).toHaveLength(0)
    expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('aborted')
    expect(stage.records.inputs.get('ins-blob')?.state).toBe('pending')
    expect(stage.records.inputs.get('ins-blob')?.reason).toBe('未执行，等待明确继续')
    expect(stage.sink.byKind('input.settled').some((e) => e.data.ref === 'ins-blob' && e.data.ok === false)).toBe(true)
    expect(stage.gateway.requests).toHaveLength(1)
  }

  // Part 2: collaboration.consume supplements (>8 KiB non-insert triggers blobs.put async gap)
  {
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
        { text: 'should-not-run' },
      ],
      handlers: {
        exec: async () => ({ ok: true, output: 'done' }),
      },
    })
    let serviceRef!: ReturnType<typeof createConversationSession>
    const origPut = stage.records.blobs.put.bind(stage.records.blobs)
    const bigSupp = 'Y'.repeat(16 * 1024)
    let interrupted = false
    const records = {
      ...stage.records,
      blobs: {
        ...stage.records.blobs,
        put: async (data: string | Uint8Array) => {
          if (!interrupted && typeof data === 'string' && data === bigSupp) {
            interrupted = true
            serviceRef.interrupt()
          }
          return origPut(data)
        },
      },
    }
    const { service } = openSession(stage, { records })
    serviceRef = service
    let suppDone: Promise<void> | undefined
    const origInvoke = stage.toolDomain.invoke.bind(stage.toolDomain)
    stage.toolDomain.invoke = async (call, opts) => {
      const res = await origInvoke(call, opts)
      suppDone = serviceRef.supplement({ text: bigSupp, ref: 'supp-blob' }, true)
      return res
    }

    service.submit({ text: 'start', ref: 'start' })
    await waitUntilIdle(stage.sink)
    await suppDone

    expect(interrupted).toBe(true)
    expect(stage.sink.byKind('error')).toHaveLength(0)
    expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('aborted')
    expect(stage.records.inputs.get('supp-blob')?.state).toBe('pending')
    expect(stage.records.inputs.get('supp-blob')?.reason).toBe('未执行，等待明确继续')
    expect(stage.sink.byKind('input.settled').some((e) => e.data.ref === 'supp-blob' && e.data.ok === false)).toBe(true)
    expect(stage.gateway.requests).toHaveLength(1)
  }
})

test('interrupt during async beforeInput hook before agent.collaboration-admit holds insert as pending instead of marking failed', async () => {
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'wait' } }] },
      { text: 'should-not-run' },
    ],
    handlers: {
      exec: async () => ({ ok: true, output: 'done' }),
    },
  })
  const hooks = createAgentHooks()
  let serviceRef!: ReturnType<typeof createConversationSession>
  hooks.register('beforeInput', {
    id: 'test.async-abort',
    tier: 'builtin',
    order: -200,
    async run(ctx) {
      if (ctx.input.input?.ref === 'ins-hook') {
        await Promise.resolve()
        serviceRef.interrupt()
      }
      return { action: 'continue' }
    },
  })
  const runtime = makeLoopRuntime(stage)
  const service = createConversationSession({
    hooks,
    session: runtime.session,
    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records: stage.records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
  })
  serviceRef = service

  const origInvoke = stage.toolDomain.invoke.bind(stage.toolDomain)
  stage.toolDomain.invoke = async (call, opts) => {
    const res = await origInvoke(call, opts)
    serviceRef.submit({ text: 'insert-hook', ref: 'ins-hook', insert: true })
    return res
  }

  service.submit({ text: 'start', ref: 'start' })
  await waitUntilIdle(stage.sink)

  expect(stage.records.inputs.get('ins-hook')?.state).toBe('pending')
  expect(stage.records.inputs.get('ins-hook')?.reason).toBe('未执行，等待明确继续')
  expect(stage.sink.byKind('error')).toHaveLength(0)
  expect(stage.sink.byKind('input.settled').some((e) => e.data.ref === 'ins-hook' && e.data.ok === false)).toBe(true)
  expect(stage.sink.byKind('turn.end').at(-1)?.data.reason).toBe('aborted')
})
