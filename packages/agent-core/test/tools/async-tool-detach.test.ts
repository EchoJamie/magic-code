import { describe, expect, test } from 'bun:test'
import type { KernelEvent, PageFetch, SessionId, WebSearchOutcome } from '@magic/protocol'
import {
  DEFAULT_YIELD_GRACE_MS,
  createAgentHooks,
  createConversationSession,
  createToolRuntime,
  defineMcpTools,
  defineTool,
  defineWebFetchTool,
  defineWebSearchTool,
  type AsyncToolBackgroundHost,
  type DetachedToolTaskRequest,
  type McpConnection,
  type WaitYieldTrigger,
} from '../../src/index.ts'
import { createFauxGateway, makeFauxRecords, makeFauxSink, makeTestStamper } from '../support/faux/index.ts'

function makeTrigger(initial = false) {
  let pending = initial
  let notified = 0
  const listeners = new Set<() => void>()
  const trigger: WaitYieldTrigger = {
    pending: () => pending,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notifyYielded() {
      notified += 1
    },
  }
  return {
    trigger,
    listenerCount: () => listeners.size,
    notified: () => notified,
    setPending(next: boolean, notify = true) {
      pending = next
      if (notify) for (const fn of [...listeners]) fn()
    },
  }
}

describe('backgroundable label sanitization', () => {
  test('web_fetch strips credentials/query/hash and clips to 80 code points', () => {
    const tool = defineWebFetchTool({
      web: () => ({ ok: false, reason: 'disabled' }),
    })
    expect(tool.backgroundable?.detachOnInsert).toBe(true)
    const longPath = `/docs/${'a'.repeat(100)}`
    const label = tool.backgroundable!.describe!({
      url: `https://user:secret@example.com${longPath}?token=topsecret#frag`,
    })
    expect(label).not.toContain('secret')
    expect(label).not.toContain('token=')
    expect(label).not.toContain('#frag')
    expect(label.endsWith('…')).toBe(true)
    expect([...label].length).toBe(80)
  })

  test('web_search collapses whitespace and clips to 60 code points safely with emoji', () => {
    const tool = defineWebSearchTool({
      web: () => ({ ok: false, reason: 'disabled' }),
    })
    expect(tool.backgroundable?.detachOnInsert).toBe(true)
    const label = tool.backgroundable!.describe!({
      query: `  hello\n\t${'😀'.repeat(70)}  world  `,
    })
    expect(label).not.toContain('\n')
    expect(label).not.toContain('\t')
    expect(label.endsWith('…')).toBe(true)
    expect([...label].length).toBe(60)
  })

  test('mcp tools expose only server/tool without raw args', () => {
    const conn: McpConnection = {
      server: 'github',
      transport: 'stdio',
      state: { status: 'available' },
      rejected: [],
      tools: () => [
        {
          name: 'search_issues',
          description: 'search',
          parameters: { type: 'object' },
          validate: () => undefined,
        },
      ],
      call: async () => ({ kind: 'result', ok: true, parts: [] }),
      close: async () => {},
      reconnect: async () => {},
    }
    const [tool] = defineMcpTools(conn)
    expect(tool!.backgroundable?.detachOnInsert).toBe(true)
    expect(tool!.backgroundable!.describe!({ secret: 'hunter2' })).toBe('github/search_issues')
  })
})

describe('dispatch.ts async tool detach state machine', () => {
  test('detaches without cancelling, unbinds next-turn signal, mutes late onOutput, pairs afterToolCall once in foreground, omits background field', async () => {
    const trigger = makeTrigger(false)
    let resolveTask!: (res: { ok: true; output: string }) => void
    const taskPromise = new Promise<{ ok: true; output: string }>((resolve) => { resolveTask = resolve })
    let taskSignalAborted = false
    let lateOutput!: () => void
    const adoptedRequests: DetachedToolTaskRequest[] = []
    const hookOrder: string[] = []
    const outputsSeen: string[] = []

    const tool = defineTool({
      spec: {
        name: 'slow_async',
        summary: 'slow',
        parameters: { type: 'object' },
        danger: { level: 'light' },
      },
      backgroundable: {
        detachOnInsert: true,
        describe: () => 'slow_async-label',
      },
      prepare: (args) => args,
      run: async (_args, ctx) => {
        ctx.signal?.addEventListener('abort', () => { taskSignalAborted = true }, { once: true })
        ctx.onOutput?.({ channel: 'stdout', text: 'before-detach' })
        lateOutput = () => ctx.onOutput?.({ channel: 'stdout', text: 'after-detach' })
        return taskPromise
      },
    })

    const hooks = createAgentHooks()
    hooks.register('beforeToolCall', {
      id: 't.before',
      tier: 'builtin',
      run(ctx) {
        hookOrder.push('before')
        ctx.onFinally(() => { hookOrder.push('before.finally') })
        return { action: 'continue' }
      },
    })
    hooks.register('afterToolCall', {
      id: 't.after',
      tier: 'builtin',
      run(ctx) {
        hookOrder.push(`after:${ctx.result.output.split('\n').at(-1)}`)
        ctx.onFinally(() => { hookOrder.push('after.finally') })
        return { action: 'continue' }
      },
    })

    const host: AsyncToolBackgroundHost = {
      async adoptToolTask(req) {
        adoptedRequests.push(req)
        return { ok: true, id: 'bg-42', outputPath: '/tmp/bg-42.log' }
      },
    }

    const runtime = createToolRuntime({
      hooks,
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [tool],
      insertWake: trigger.trigger,
      asyncToolBackground: host,
      yieldGraceMs: 0,
    })

    const turnController = new AbortController()
    const invokePromise = runtime.invoke(
      { id: 'c1', name: 'slow_async', args: {} },
      { signal: turnController.signal, onOutput: (d) => { outputsSeen.push(d.text) } },
    )
    trigger.setPending(true, true)
    const result = await invokePromise

    expect(result.ok).toBe(true)
    expect('background' in result).toBe(false)
    expect(result.output.trimEnd().split('\n').at(-1)).toBe('[已转后台 bg-42 · slow_async]')
    expect(trigger.notified()).toBe(1)
    expect(trigger.listenerCount()).toBe(0)
    expect(adoptedRequests).toHaveLength(1)
    expect(adoptedRequests[0]!.label).toBe('slow_async-label')
    expect(hookOrder).toEqual(['before', 'after:[已转后台 bg-42 · slow_async]', 'after.finally', 'before.finally'])

    // Next-turn Ctrl+C must NOT cancel the detached task.
    turnController.abort()
    expect(taskSignalAborted).toBe(false)

    // Late onOutput after detach must be muted.
    lateOutput()
    expect(outputsSeen).toEqual(['before-detach'])

    // Background completion must NOT re-fire afterToolCall.
    resolveTask({ ok: true, output: 'full-background-answer' })
    expect(await adoptedRequests[0]!.promise).toEqual({ ok: true, output: 'full-background-answer' })
    expect(hookOrder).toHaveLength(4)
  })

  test('skips detach when prepared.release is defined or when adoptToolTask fails', async () => {
    const trigger = makeTrigger(true)
    let cancelled = false
    const tool = defineTool({
      spec: { name: 'slow_async', summary: 'slow', parameters: { type: 'object' }, danger: { level: 'light' } },
      backgroundable: { detachOnInsert: true },
      prepare: (args) => args,
      run: async (_args, ctx) => {
        ctx.signal?.addEventListener('abort', () => { cancelled = true }, { once: true })
        await new Promise((resolve) => setTimeout(resolve, 15))
        return { ok: true, output: 'finished-foreground' }
      },
    })

    // 1) prepared.release !== undefined skips detach entirely.
    let adoptCalls = 0
    const host: AsyncToolBackgroundHost = {
      async adoptToolTask() {
        adoptCalls += 1
        return { ok: false, reason: 'disk-full' }
      },
    }
    const rtWithRelease = createToolRuntime({
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [tool],
      extension: { prepare: () => ({ release: () => {} }) },
      insertWake: trigger.trigger,
      asyncToolBackground: host,
      yieldGraceMs: 0,
    })
    const res1 = await rtWithRelease.invoke({ id: 'c1', name: 'slow_async', args: {} }, {})
    expect(res1.output).toBe('finished-foreground')
    expect(adoptCalls).toBe(0)

    // 2) adoptToolTask failure degrades to foreground wait without cancelling.
    const rtFailAdopt = createToolRuntime({
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [tool],
      insertWake: trigger.trigger,
      asyncToolBackground: host,
      yieldGraceMs: 0,
    })
    const res2 = await rtFailAdopt.invoke({ id: 'c2', name: 'slow_async', args: {} }, {})
    expect(res2.output).toBe('finished-foreground')
    expect(adoptCalls).toBe(1)
    expect(cancelled).toBe(false)
    expect(trigger.listenerCount()).toBe(0)
  })

  test('Ctrl+C during in-flight adoptToolTask that succeeds does not abort the adopted background task', async () => {
    const trigger = makeTrigger(true)
    let taskAborted = false
    let resolveAdopt!: (res: { readonly ok: true; readonly id: string; readonly outputPath: string }) => void
    const adoptEntered = Promise.withResolvers<void>()
    const adoptDeferred = new Promise<{ readonly ok: true; readonly id: string; readonly outputPath: string }>((resolve) => {
      resolveAdopt = resolve
    })
    const tool = defineTool({
      spec: { name: 'slow_async', summary: 'slow', parameters: { type: 'object' }, danger: { level: 'light' } },
      backgroundable: { detachOnInsert: true },
      prepare: (args) => args,
      run: async (_args, ctx) => {
        ctx.signal?.addEventListener('abort', () => { taskAborted = true }, { once: true })
        return new Promise(() => {})
      },
    })
    const runtime = createToolRuntime({
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [tool],
      insertWake: trigger.trigger,
      asyncToolBackground: {
        async adoptToolTask() {
          adoptEntered.resolve()
          return adoptDeferred
        },
      },
      yieldGraceMs: 0,
    })

    const turnCtrl = new AbortController()
    const invokePromise = runtime.invoke({ id: 'race-ok', name: 'slow_async', args: {} }, { signal: turnCtrl.signal })
    await adoptEntered.promise
    turnCtrl.abort()
    resolveAdopt({ ok: true, id: 'bg-race', outputPath: '/tmp/bg-race.log' })

    const res = await invokePromise
    expect(res.ok).toBe(true)
    expect(taskAborted).toBe(false)
    expect(res.output.trimEnd().split('\n').at(-1)).toBe('[已转后台 bg-race · slow_async]')
  })

  test('Ctrl+C during in-flight adoptToolTask that fails delivers deferred abort to foreground task', async () => {
    const trigger = makeTrigger(true)
    let taskAborted = false
    let resolveTask!: () => void
    const taskDone = new Promise<void>((resolve) => { resolveTask = resolve })
    let resolveAdopt!: (res: { readonly ok: false; readonly reason: string }) => void
    const adoptEntered = Promise.withResolvers<void>()
    const adoptDeferred = new Promise<{ readonly ok: false; readonly reason: string }>((resolve) => {
      resolveAdopt = resolve
    })
    const tool = defineTool({
      spec: { name: 'slow_async', summary: 'slow', parameters: { type: 'object' }, danger: { level: 'light' } },
      backgroundable: { detachOnInsert: true },
      prepare: (args) => args,
      run: async (_args, ctx) => {
        ctx.signal?.addEventListener('abort', () => {
          taskAborted = true
          resolveTask()
        }, { once: true })
        await taskDone
        return { ok: false, output: 'aborted-foreground' }
      },
    })
    const runtime = createToolRuntime({
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [tool],
      insertWake: trigger.trigger,
      asyncToolBackground: {
        async adoptToolTask() {
          adoptEntered.resolve()
          return adoptDeferred
        },
      },
      yieldGraceMs: 0,
    })

    const turnCtrl = new AbortController()
    const invokePromise = runtime.invoke({ id: 'race-fail', name: 'slow_async', args: {} }, { signal: turnCtrl.signal })
    await adoptEntered.promise
    turnCtrl.abort()
    expect(taskAborted).toBe(false)
    resolveAdopt({ ok: false, reason: 'disk-full' })

    const res = await invokePromise
    expect(taskAborted).toBe(true)
    expect(res.ok).toBe(false)
    expect(res.output).toBe('aborted-foreground')
  })

  test('parallel readOnly [web_fetch, web_search] batch detaches both without abort, preserves initiation order, and absorbs insert', async () => {
    const fetchStarted = Promise.withResolvers<void>()
    const searchStarted = Promise.withResolvers<void>()
    const fetchDeferred = Promise.withResolvers<PageFetch>()
    const searchDeferred = Promise.withResolvers<WebSearchOutcome>()
    let fetchAborted = false
    let searchAborted = false

    const webFetchTool = defineWebFetchTool({
      web: () => ({
        ok: true,
        provider: 'mock',
        scope: 's1',
        web: {
          fetchPage: (_url, opts) => {
            opts?.signal?.addEventListener('abort', () => { fetchAborted = true }, { once: true })
            fetchStarted.resolve()
            return fetchDeferred.promise
          },
          search: async () => ({ ok: true, results: [] }),
        },
      }),
      distiller: () => ({
        distill: async (input) => ({
          ok: true,
          answer: `distilled:${input.prompt}`,
          model: 'cantrip-mock',
        }),
      }),
    })

    const webSearchTool = defineWebSearchTool({
      web: () => ({
        ok: true,
        provider: 'mock',
        scope: 's1',
        web: {
          fetchPage: async () => ({ ok: false, reason: 'unused' }),
          search: (_input, opts) => {
            opts?.signal?.addEventListener('abort', () => { searchAborted = true }, { once: true })
            searchStarted.resolve()
            return searchDeferred.promise
          },
        },
      }),
    })

    const session = 's-par-web' as SessionId
    const records = makeFauxRecords()
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session })
    const adopted: Array<{ readonly id: string; readonly req: DetachedToolTaskRequest }> = []
    let seq = 0
    const host: AsyncToolBackgroundHost = {
      async adoptToolTask(req) {
        const id = `bg-${(seq += 1)}`
        adopted.push({ id, req })
        return { ok: true, id, outputPath: `/tmp/${id}.log` }
      },
    }

    let liveWake: WaitYieldTrigger | undefined
    const earlyListeners = new Set<() => void>()
    const earlyUnsubs = new Map<() => void, () => void>()
    const insertWakeProxy: WaitYieldTrigger = {
      pending: () => liveWake?.pending() ?? false,
      subscribe(listener) {
        if (liveWake !== undefined) return liveWake.subscribe(listener)
        earlyListeners.add(listener)
        return () => {
          earlyListeners.delete(listener)
          earlyUnsubs.get(listener)?.()
          earlyUnsubs.delete(listener)
        }
      },
      graceMs: () => liveWake?.graceMs?.() ?? DEFAULT_YIELD_GRACE_MS,
      notifyYielded: () => liveWake?.notifyYielded?.(),
    }

    const tools = createToolRuntime({
      hooks: createAgentHooks(),
      sink,
      stamper,
      blobs: records.blobs,
      tools: [webFetchTool, webSearchTool],
      insertWake: insertWakeProxy,
      asyncToolBackground: host,
      yieldGraceMs: 0,
    })
    const gateway = createFauxGateway({
      stamper,
      turns: [
        {
          toolCalls: [
            { name: 'web_fetch', args: { url: 'https://example.com/guide', prompt: 'summarize' } },
            { name: 'web_search', args: { query: 'magic code insert yield' } },
          ],
        },
        { text: 'parallel-done' },
      ],
    })
    const svc = createConversationSession({
      session,
      prompt: { cwd: '/tmp', shell: 'sh', platform: process.platform, date: '2026-12-25' },
      gateway,
      tools,
      records,
      sink,
      stamper,
      now: () => Date.now(),
    })
    liveWake = svc.insertWake
    for (const listener of earlyListeners) {
      earlyUnsubs.set(listener, liveWake.subscribe(listener))
    }
    earlyListeners.clear()

    svc.submit({ text: 'run parallel web', ref: 'u-par-1' })
    await Promise.all([fetchStarted.promise, searchStarted.promise])
    svc.submit({ text: 'insert-parallel-web', ref: 'ins-par', insert: true })

    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && !sink.events.some((e) => e.kind === 'agent.state' && e.data.state === 'waiting')) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    expect(fetchAborted).toBe(false)
    expect(searchAborted).toBe(false)
    expect(adopted).toHaveLength(2)
    expect(new Set(adopted.map((item) => item.id))).toEqual(new Set(['bg-1', 'bg-2']))

    const fetchAdopted = adopted.find((item) => item.req.tool === 'web_fetch')!
    const searchAdopted = adopted.find((item) => item.req.tool === 'web_search')!
    expect(fetchAdopted).toBeDefined()
    expect(searchAdopted).toBeDefined()

    const results = sink.byKind('tool.result') as Extract<KernelEvent, { kind: 'tool.result' }>[]
    expect(results).toHaveLength(2)
    expect(results.every((r) => r.data.ok && r.data.notExecuted !== true)).toBe(true)
    const texts = results.map((r) => ('text' in r.data.output ? r.data.output.text : ''))
    expect(texts[0]!.trimEnd().split('\n').at(-1)).toBe(`[已转后台 ${fetchAdopted.id} · web_fetch]`)
    expect(texts[1]!.trimEnd().split('\n').at(-1)).toBe(`[已转后台 ${searchAdopted.id} · web_search]`)

    expect(gateway.requests).toHaveLength(2)
    const req2 = JSON.stringify(gateway.requests[1]!.messages)
    expect(req2).toContain('insert-parallel-web')
    expect(req2).toContain(`[已转后台 ${fetchAdopted.id} · web_fetch]`)
    expect(req2).toContain(`[已转后台 ${searchAdopted.id} · web_search]`)

    fetchDeferred.resolve({ ok: true, url: 'https://example.com/guide', title: 'Guide', markdown: '# Guide' })
    searchDeferred.resolve({ ok: true, results: [{ title: 'Hit', url: 'https://example.com/hit', summary: 'Found' }] })
    const [fetchOutcome, searchOutcome] = await Promise.all([fetchAdopted.req.promise, searchAdopted.req.promise])
    expect(fetchOutcome.ok).toBe(true)
    expect(fetchOutcome.output).toContain('distilled:summarize')
    expect(searchOutcome.ok).toBe(true)
    expect(searchOutcome.output).toContain('Found')

    await svc.shutdown()
  })

  test('async tools degrade to foreground wait when asyncToolBackground is undefined', async () => {
    const webFetchTool = defineWebFetchTool({
      web: () => ({
        ok: true,
        provider: 'mock',
        scope: 's1',
        web: {
          fetchPage: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15))
            return { ok: true, url: 'https://example.com/a', title: 'A', markdown: 'body' }
          },
          search: async () => ({ ok: true, results: [] }),
        },
      }),
      distiller: () => ({ distill: async () => ({ ok: true, answer: 'fetch-fg', model: 'm' }) }),
    })
    const webSearchTool = defineWebSearchTool({
      web: () => ({
        ok: true,
        provider: 'mock',
        scope: 's1',
        web: {
          fetchPage: async () => ({ ok: false, reason: 'unused' }),
          search: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15))
            return { ok: true, results: [{ title: 'S', url: 'https://example.com/s', summary: 'search-fg' }] }
          },
        },
      }),
    })
    const mcpToolInfos = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' as const }, validate: () => undefined }]
    const [mcpTool] = defineMcpTools({
      server: 'docs',
      transport: 'stdio',
      state: { status: 'available' },
      rejected: [],
      tools: () => mcpToolInfos,
      call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
        return { kind: 'result', ok: true, parts: [{ kind: 'text', text: 'mcp-fg' }] }
      },
      close: async () => {},
      reconnect: async () => {},
    })

    const runtime = createToolRuntime({
      sink: makeFauxSink(),
      stamper: makeTestStamper(),
      blobs: makeFauxRecords().blobs,
      tools: [webFetchTool, webSearchTool, mcpTool!],
      insertWake: makeTrigger(true).trigger,
      yieldGraceMs: 0,
    })

    const r1 = await runtime.invoke({ id: 'w1', name: 'web_fetch', args: { url: 'https://example.com/a', prompt: 'p' } }, {})
    const r2 = await runtime.invoke({ id: 'w2', name: 'web_search', args: { query: 'q' } }, {})
    const r3 = await runtime.invoke({ id: 'w3', name: mcpTool!.spec.name, args: {} }, {})
    expect(r1.ok).toBe(true)
    expect(r1.output).toContain('fetch-fg')
    expect(r1.output).not.toContain('[已转后台')
    expect(r2.ok).toBe(true)
    expect(r2.output).toContain('search-fg')
    expect(r2.output).not.toContain('[已转后台')
    expect(r3.ok).toBe(true)
    expect(r3.output).toContain('mcp-fg')
    expect(r3.output).not.toContain('[已转后台')
  })
})
