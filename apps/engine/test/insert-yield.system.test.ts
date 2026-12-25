import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_YIELD_GRACE_MS,
  createAgentHooks,
  createConversationSession,
  createModelGateway,
  createPageDistiller,
  createToolRuntime,
  defineMcpTools,
  defineWebFetchTool,
  defineWebSearchTool,
  type McpConnection,
  type ModelGateway,
  type WaitYieldTrigger,
} from '@magic/agent-core'
import {
  createBackgroundRuns,
  createBackgroundSession,
  createCodingExtension,
  createWorkspaceService,
  runCommand,
} from '@magic/coding'
import { createRecordsStore } from '@magic/engine'
import { createFauxGateway, makeFauxRecords, makeFauxSink, makeTestStamper } from '@magic/faux'
import type { BackgroundChange, BackgroundView, KernelEvent, McpCallOutcome, PageFetch, SessionId, WebSearchOutcome } from '@magic/protocol'

const BUN = JSON.stringify(process.execPath)
const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

describe('insert yield system integration (Layer 2)', () => {
  test('long-running foreground exec (>8 KiB streaming output) yields cleanly to insert message without killing command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-exec-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    try {
      const ws = createWorkspaceService({ roots: [dir] })
      const bgRuns = createBackgroundRuns({ dir: join(dir, 'bg'), workspace: ws, stopTimeoutMs: 500 })
      const session = 's-exec-yield' as SessionId
      const records = store.serviceFor(session)
      const sink = makeFauxSink()
      const stamper = makeTestStamper({ session })
      let finished!: () => void
      const bgDone = new Promise<void>((resolve) => { finished = resolve })

      const gateway = createFauxGateway({ stamper, turns: [{ text: 'unused' }] })
      const svc = createConversationSession({
        session,
        prompt: { cwd: dir, shell: 'sh', platform: process.platform, date: '2026-12-25' },
        gateway,
        tools: { definitions: () => [], invoke: async () => ({ ok: true, output: '', callRef: 1, content: { text: '' } }) },
        records,
        sink,
        stamper,
        now: () => Date.now(),
      })

      // Without an active drain running, insertWake.pending() is false so command completes naturally.
      const resNatural = await runCommand(
        `${BUN} -e "process.stdout.write('X'.repeat(10000)); process.exit(0)"`,
        {
          cwd: dir,
          timeoutMs: null,
          maxOutputBytes: 64 * 1024,
          yieldToBackground: svc.insertWake,
          yieldGraceMs: 0,
          adopt: (run) => bgRuns.adopt({ ...run, onFinish: () => finished() }),
        },
      )
      expect(resNatural.ok).toBe(true)

      // With a live insert trigger arriving during output streaming, command hands over losslessly.
      let wakeListener: (() => void) | undefined
      let pending = false
      const resYielded = await runCommand(
        `${BUN} -e "process.stdout.write('Y'.repeat(10000)); setTimeout(() => { process.stdout.write('TAIL-OK\\n'); process.exit(0) }, 120)"`,
        {
          cwd: dir,
          timeoutMs: null,
          maxOutputBytes: 64 * 1024,
          yieldToBackground: {
            pending: () => pending,
            subscribe: (fn) => { wakeListener = fn; return () => { wakeListener = undefined } },
          },
          yieldGraceMs: 0,
          adopt: (run) => bgRuns.adopt({ ...run, onFinish: () => finished() }),
          onOutput: () => {
            if (!pending) {
              pending = true
              wakeListener?.()
            }
          },
        },
      )
      expect(resYielded.ok).toBe(false)
      if (!resYielded.ok && resYielded.reason === 'backgrounded') {
        await bgDone
        const full = readFileSync(resYielded.background.outputPath, 'utf8')
        expect(full.length).toBeGreaterThanOrEqual(10_000 + 'TAIL-OK'.length)
        expect(full).toContain('TAIL-OK')
      } else {
        throw new Error(`expected backgrounded, got ${JSON.stringify(resYielded)}`)
      }
      await bgRuns.close?.()
      await svc.shutdown()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('slow MCP detaches on insert, ignores next-turn Ctrl+C, omits cwd for worktree safety, and settles stoppedBy:scope on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-mcp-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    try {
      const session = 's-mcp-detach' as SessionId
      const ws = createWorkspaceService({ roots: [dir] })
      const deliveries: BackgroundChange[] = []
      let releaseMcp!: (outcome: McpCallOutcome) => void
      let mcpCalled = false
      let mcpAborted = false
      const mcpToolInfos = [{
        name: 'slow_query',
        description: 'slow remote query',
        parameters: { type: 'object' as const },
        validate: () => undefined,
      }]
      const mcpConn: McpConnection = {
        server: 'docs',
        transport: 'stdio',
        state: { status: 'available' },
        rejected: [],
        tools: () => mcpToolInfos,
        call: (_tool, _args, opts) => new Promise((resolve, reject) => {
          mcpCalled = true
          releaseMcp = resolve
          opts?.signal?.addEventListener('abort', () => {
            mcpAborted = true
            reject(new Error('mcp aborted'))
          }, { once: true })
        }),
        close: async () => {},
        reconnect: async () => {},
      }
      const [mcpTool] = defineMcpTools(mcpConn)

      const bgRuns = createBackgroundRuns({ dir: join(dir, 'bg'), workspace: ws, stopTimeoutMs: 500 })
      let closedFlag = false
      const bgSession = createBackgroundSession({
        runs: bgRuns,
        session,
        execution: 'e-sys',
        begin: () => () => {},
        deliver: (finish, ref) => {
          deliveries.push(finish)
          store.serviceFor(session).inputs.accept({ ref, text: 'bg', notice: true, background: finish }, Date.now())
          return true
        },
        changed: () => {},
        stopped: () => closedFlag,
      })

      const runtime = createToolRuntime({
        hooks: createAgentHooks(),
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session }),
        blobs: makeFauxRecords().blobs,
        tools: [mcpTool!],
        insertWake: {
          pending: () => true,
          subscribe: () => () => {},
        },
        asyncToolBackground: bgSession.asyncTools,
        yieldGraceMs: 0,
      })
      const turnCtrl = new AbortController()
      const inv = await runtime.invoke({ id: 'm1', name: mcpTool!.spec.name, args: {} }, { signal: turnCtrl.signal })
      expect(inv.ok).toBe(true)
      expect(inv.output.trimEnd().split('\n').at(-1)).toMatch(/^\[已转后台 bg-\d+ · mcp__docs__slow_query\]$/)
      expect(bgSession.port.running()[0]?.cwd).toBeUndefined()

      // Next-turn Ctrl+C must NOT abort the detached MCP call.
      expect(mcpCalled).toBe(true)
      turnCtrl.abort()
      expect(mcpAborted).toBe(false)

      // Shutdown closes cleanly and records stoppedBy: 'scope'.
      closedFlag = true
      await bgSession.close()
      expect(mcpAborted).toBe(true)
      expect(deliveries.some((d) => !('state' in d) && d.stoppedBy === 'scope' && d.kind === 'tool')).toBe(true)
      void releaseMcp
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('simulated 429 transient backoff wakes on insert up to cap of 2 and falls back on 3rd transient error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-429-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    try {
      const session = 's-429' as SessionId
      const records = store.serviceFor(session)
      const sink = makeFauxSink()
      const stamper = makeTestStamper({ session })
      const wakeFlags: boolean[] = []
      let callIndex = 0
      const gateway: ModelGateway = {
        stream(_req, opts) {
          callIndex += 1
          wakeFlags.push(opts?.backoffWake !== undefined)
          const idx = callIndex
          if (idx <= 2) {
            return {
              events: (async function* () {
                yield stamper.stamp('model.call.start', { model: 'm', provider: 'p' })
              })(),
              result: Promise.resolve({
                model: 'm',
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
              yield stamper.stamp('model.call.start', { model: 'm', provider: 'p' })
              yield stamper.stamp('model.error', { tier: 'transient', message: 'HTTP 429' })
            })(),
            result: Promise.resolve({
              model: 'm',
              text: '',
              thinking: '',
              error: { tier: 'transient' as const, message: 'HTTP 429' },
              aborted: false,
              complete: true,
            }),
          }
        },
      }
      const svc = createConversationSession({
        session,
        prompt: { cwd: dir, shell: 'sh', platform: process.platform, date: '2026-12-25' },
        gateway,
        tools: { definitions: () => [], invoke: async () => ({ ok: true, output: '', callRef: 1, content: { text: '' } }) },
        records,
        sink,
        stamper,
        now: () => Date.now(),
      })
      svc.submit({ text: 'hello', ref: 'u1' })
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && !sink.byKind('turn.end').length) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(wakeFlags).toEqual([true, true, false])
      expect(sink.byKind('turn.end').at(-1)?.data.reason).toBe('error')
      await svc.shutdown()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('real createModelGateway 429 backoff wakes on live insert and includes insert in resent HTTP body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-gw429-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    try {
      const session = 's-gw-429' as SessionId
      const records = store.serviceFor(session)
      const sink = makeFauxSink()
      const stamper = makeTestStamper({ session })
      const capturedBodies: string[] = []
      let svcRef!: ReturnType<typeof createConversationSession>
      let fetchCount = 0

      const gateway = createModelGateway({
        providerId: 'local',
        model: 'exact',
        config: { baseURL: 'http://127.0.0.1:4321/v1/', protocol: 'chat-completions', auth: 'none' },
        stamper,
        retry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 1_000 },
        sleep: async (_ms, signal) => {
          svcRef.submit({ text: 'insert-during-429', ref: 'ins-sys-429', insert: true })
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
              return
            }
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }, { once: true })
          })
        },
        fetch: async (_url, init) => {
          fetchCount += 1
          capturedBodies.push(String(init?.body ?? ''))
          if (fetchCount === 1) {
            return new Response(
              JSON.stringify({ error: { message: 'rate limit', type: 'rate_limit_error' } }),
              { status: 429, headers: { 'content-type': 'application/json' } },
            )
          }
          const sseChunks = [
            { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'exact', choices: [{ index: 0, delta: { content: 'ok-after-429' } }] },
            { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'exact', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } },
          ]
          return new Response(
            sseChunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })

      const svc = createConversationSession({
        session,
        prompt: { cwd: dir, shell: 'sh', platform: process.platform, date: '2026-12-25' },
        gateway,
        tools: { definitions: () => [], invoke: async () => ({ ok: true, output: '', callRef: 1, content: { text: '' } }) },
        records,
        sink,
        stamper,
        now: () => Date.now(),
      })
      svcRef = svc

      svc.submit({ text: 'initial-prompt', ref: 'u-gw-1' })
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && !sink.byKind('turn.end').length) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }

      expect(capturedBodies).toHaveLength(2)
      expect(capturedBodies[0]).not.toContain('insert-during-429')
      expect(capturedBodies[1]).toContain('insert-during-429')
      expect(sink.byKind('model.error')).toHaveLength(0)
      expect(sink.byKind('turn.end').at(-1)?.data.reason).toBe('settled')
      await svc.shutdown()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('full batch loop: read + slow exec (1.5s) + slow MCP (250ms) yields cleanly with zero notExecuted and absorbs insert on next request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-batch-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const doneFile = join(dir, 'exec-done')
    let releaseMcp!: (outcome: McpCallOutcome) => void
    let codingClose: (() => Promise<void> | void) | undefined
    try {
      writeFileSync(join(dir, 'sample.txt'), 'HELLO_READ\n')
      const session = 's-batch-yield' as SessionId
      const records = store.serviceFor(session)
      const stamper = makeTestStamper({ session })
      const events: KernelEvent[] = []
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
      let insertSubmitted = false
      let mcpCalledAt = 0
      let mcpResultAt = 0
      let latestView: BackgroundView = { commands: [], waiting: [] }
      let svcRef!: ReturnType<typeof createConversationSession>
      const sink = {
        emit(event: KernelEvent) {
          events.push(event)
          if (event.kind === 'tool.output.delta' && !insertSubmitted && event.data.text.includes('EXEC_STARTED')) {
            insertSubmitted = true
            svcRef.submit({ text: 'insert-in-batch', ref: 'ins-batch', insert: true })
          }
          if (event.kind === 'tool.call' && event.data.name === 'mcp__docs__slow_query') {
            mcpCalledAt = Date.now()
          }
          if (event.kind === 'tool.result' && mcpCalledAt > 0 && mcpResultAt === 0 && event.data.output && 'text' in event.data.output && event.data.output.text.includes('mcp__docs__slow_query')) {
            mcpResultAt = Date.now()
          }
        },
      }

      const mcpToolInfos = [{
        name: 'slow_query',
        description: 'slow remote query',
        parameters: { type: 'object' as const },
        validate: () => undefined,
      }]
      const mcpConn: McpConnection = {
        server: 'docs',
        transport: 'stdio',
        state: { status: 'available' },
        rejected: [],
        tools: () => mcpToolInfos,
        call: (_tool, _args, opts) => new Promise((resolve, reject) => {
          releaseMcp = resolve
          opts?.signal?.addEventListener('abort', () => reject(new Error('mcp aborted')), { once: true })
        }),
        close: async () => {},
        reconnect: async () => {},
      }
      const [mcpTool] = defineMcpTools(mcpConn)

      const coding = createCodingExtension({ backgroundDir: join(dir, 'bg') })
      const ws = coding.workspace.create({ roots: [dir] })
      const codingPlugin = coding.createSession({
        session,
        workspace: ws,
        sink,
        stamper,
        enableBackground: true,
        insertWake: insertWakeProxy,
        backgroundStateChanged: (view) => { latestView = view },
        deliverBackground: () => true,
        now: () => Date.now(),
      })
      codingClose = () => codingPlugin.close?.()
      const hooks = createAgentHooks()
      codingPlugin.registerHooks?.(hooks)

      const tools = createToolRuntime({
        hooks,
        sink,
        stamper,
        blobs: records.blobs,
        tools: [...codingPlugin.tools, mcpTool!],
        extension: codingPlugin.toolExtension,
        insertWake: insertWakeProxy,
        asyncToolBackground: codingPlugin.asyncToolBackground,
        now: () => Date.now(),
      })

      const execScript = `
const fs = require('node:fs');
process.stdout.write('EXEC_STARTED\\n');
const dl = Date.now() + 8000;
const iv = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(doneFile)}) || Date.now() >= dl) {
    clearInterval(iv);
    process.exit(0);
  }
}, 20);
`
      const gateway = createFauxGateway({
        stamper,
        turns: [
          {
            toolCalls: [
              { name: 'read', args: { path: 'sample.txt' } },
              { name: 'exec', args: { command: `${BUN} -e ${shQuote(execScript)}`, description: 'slow wait', timeoutMs: null } },
              { name: 'mcp__docs__slow_query', args: {} },
            ],
          },
          { text: 'batch-complete' },
        ],
      })

      const svc = createConversationSession({
        hooks,
        session,
        prompt: { cwd: dir, shell: 'sh', platform: process.platform, date: '2026-12-25' },
        gateway,
        tools,
        records,
        sink,
        stamper,
        now: () => Date.now(),
      })
      svcRef = svc
      liveWake = svc.insertWake
      for (const listener of earlyListeners) {
        earlyUnsubs.set(listener, liveWake.subscribe(listener))
      }
      earlyListeners.clear()

      svc.submit({ text: 'run batch', ref: 'u-batch-1' })
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline && !events.some((e) => e.kind === 'agent.state' && e.data.state === 'waiting')) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      const toolResults = events.filter((e): e is Extract<KernelEvent, { kind: 'tool.result' }> => e.kind === 'tool.result')
      expect(toolResults).toHaveLength(3)
      expect(toolResults.every((r) => r.data.notExecuted !== true)).toBe(true)
      expect(toolResults.every((r) => r.data.ok)).toBe(true)
      const texts = toolResults.map((r) => ('text' in r.data.output ? r.data.output.text : ''))
      expect(texts[0]).toContain('HELLO_READ')
      expect(texts[1]).toMatch(/\[已转后台 bg-1 · .+\]/)
      expect(texts[2]).toContain('[已转后台 bg-2 · mcp__docs__slow_query]')
      expect(mcpCalledAt).toBeGreaterThan(0)
      expect(mcpResultAt - mcpCalledAt).toBeLessThan(1_200)
      expect(latestView.commands.find((c) => c.id === 'bg-2')?.cwd).toBeUndefined()

      expect(gateway.requests).toHaveLength(2)
      const req2 = JSON.stringify(gateway.requests[1]!.messages)
      expect(req2).toContain('insert-in-batch')
      expect(req2).toContain('[已转后台 bg-1')
      expect(req2).toContain('[已转后台 bg-2 · mcp__docs__slow_query]')
      expect(req2).toContain('[工具 mcp__docs__slow_query]')

      writeFileSync(doneFile, '')
      releaseMcp({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'mcp-done' }] })
      await codingPlugin.close?.()
      await svc.shutdown()
    } finally {
      try { writeFileSync(doneFile, '') } catch { /* ignore cleanup errors */ }
      try { releaseMcp?.({ kind: 'result', ok: true, parts: [] }) } catch { /* ignore cleanup errors */ }
      try { await codingClose?.() } catch { /* ignore cleanup errors */ }
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  test('parallel web_fetch (with real createPageDistiller + pure-memory cantripStamper) and web_search detach, persist 0600 results, and degrade when enableBackground is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-sys-webpar-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const fetchDeferred = Promise.withResolvers<PageFetch>()
    const searchDeferred = Promise.withResolvers<WebSearchOutcome>()
    const fetchStarted = Promise.withResolvers<void>()
    const searchStarted = Promise.withResolvers<void>()
    let codingClose: (() => Promise<void> | void) | undefined
    try {
      const session = 's-web-par' as SessionId
      const records = store.serviceFor(session)
      const stamper = makeTestStamper({ session })
      const events: KernelEvent[] = []
      const deliveries: BackgroundChange[] = []
      let latestView: BackgroundView = { commands: [], waiting: [] }
      let cantripLocalId = 0
      const cantripStamper = {
        stamp: (kind: string, data: unknown) =>
          ({ id: (cantripLocalId += 1), session, turn: null, step: null, at: Date.now(), kind, data }) as KernelEvent,
        beginTurn: () => undefined,
      }
      const cantripGateway = createFauxGateway({
        stamper: cantripStamper,
        turns: [{ text: 'DISTILLED_VIA_CANTRIP_OK' }],
      })

      const webFetchTool = defineWebFetchTool({
        web: () => ({
          ok: true,
          provider: 'mock',
          scope: 'sys-web',
          web: {
            fetchPage: () => {
              fetchStarted.resolve()
              return fetchDeferred.promise
            },
            search: async () => ({ ok: true, results: [] }),
          },
        }),
        distiller: () => createPageDistiller({ gateway: cantripGateway }),
      })
      const webSearchTool = defineWebSearchTool({
        web: () => ({
          ok: true,
          provider: 'mock',
          scope: 'sys-web',
          web: {
            fetchPage: async () => ({ ok: false, reason: 'unused' }),
            search: () => {
              searchStarted.resolve()
              return searchDeferred.promise
            },
          },
        }),
      })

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
      const sink = { emit: (event: KernelEvent) => { events.push(event) } }
      const coding = createCodingExtension({ backgroundDir: join(dir, 'bg') })
      const ws = coding.workspace.create({ roots: [dir] })
      const codingPlugin = coding.createSession({
        session,
        workspace: ws,
        sink,
        stamper,
        enableBackground: true,
        insertWake: insertWakeProxy,
        backgroundStateChanged: (view) => { latestView = view },
        deliverBackground: (change) => { deliveries.push(change); return true },
        now: () => Date.now(),
      })
      codingClose = () => codingPlugin.close?.()
      const hooks = createAgentHooks()
      codingPlugin.registerHooks?.(hooks)

      const tools = createToolRuntime({
        hooks,
        sink,
        stamper,
        blobs: records.blobs,
        tools: [...codingPlugin.tools, webFetchTool, webSearchTool],
        extension: codingPlugin.toolExtension,
        insertWake: insertWakeProxy,
        asyncToolBackground: codingPlugin.asyncToolBackground,
        yieldGraceMs: 0,
        now: () => Date.now(),
      })
      const gateway = createFauxGateway({
        stamper,
        turns: [
          {
            toolCalls: [
              { name: 'web_fetch', args: { url: 'https://example.com/spec', prompt: 'extract result' } },
              { name: 'web_search', args: { query: 'magic parallel detach' } },
            ],
          },
          { text: 'web-batch-complete' },
        ],
      })
      const svc = createConversationSession({
        hooks,
        session,
        prompt: { cwd: dir, shell: 'sh', platform: process.platform, date: '2026-12-25' },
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

      svc.submit({ text: 'run web batch', ref: 'u-web-1' })
      await Promise.all([fetchStarted.promise, searchStarted.promise])
      svc.submit({ text: 'insert-web-batch', ref: 'ins-web', insert: true })

      const waitDeadline = Date.now() + 5_000
      while (Date.now() < waitDeadline && !events.some((e) => e.kind === 'agent.state' && e.data.state === 'waiting')) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }

      const toolResults = events.filter((e): e is Extract<KernelEvent, { kind: 'tool.result' }> => e.kind === 'tool.result')
      expect(toolResults).toHaveLength(2)
      expect(toolResults.every((r) => r.data.ok && r.data.notExecuted !== true)).toBe(true)
      expect(latestView.commands).toHaveLength(2)
      expect(latestView.commands.every((cmd) => cmd.cwd === undefined && cmd.kind === 'tool')).toBe(true)
      const fetchCmd = latestView.commands.find((cmd) => cmd.tool === 'web_fetch')!
      const searchCmd = latestView.commands.find((cmd) => cmd.tool === 'web_search')!
      expect(new Set([fetchCmd.id, searchCmd.id])).toEqual(new Set(['bg-1', 'bg-2']))
      expect(statSync(fetchCmd.outputPath).mode & 0o777).toBe(0o600)
      expect(statSync(searchCmd.outputPath).mode & 0o777).toBe(0o600)

      expect(gateway.requests).toHaveLength(2)
      const req2 = JSON.stringify(gateway.requests[1]!.messages)
      expect(req2).toContain('insert-web-batch')
      expect(req2).toContain('[工具 web_fetch]')
      expect(req2).toContain('[工具 web_search]')

      fetchDeferred.resolve({ ok: true, url: 'https://example.com/spec', title: 'Spec', markdown: '# Spec body' })
      searchDeferred.resolve({ ok: true, results: [{ title: 'Result', url: 'https://example.com/r', summary: 'SEARCH_PERSISTED_OK' }] })
      const finishDeadline = Date.now() + 5_000
      while (Date.now() < finishDeadline && deliveries.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(deliveries).toHaveLength(2)
      expect(deliveries.every((d) => !('state' in d) && d.kind === 'tool' && d.ok)).toBe(true)
      expect(readFileSync(fetchCmd.outputPath, 'utf8')).toContain('DISTILLED_VIA_CANTRIP_OK')
      expect(readFileSync(searchCmd.outputPath, 'utf8')).toContain('SEARCH_PERSISTED_OK')

      // Worker session on the same coding extension with enableBackground: false degrades cleanly to foreground.
      const workerSession = 's-web-worker' as SessionId
      const workerPlugin = coding.createSession({
        session: workerSession,
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: workerSession }),
        enableBackground: false,
      })
      expect(workerPlugin.asyncToolBackground).toBeUndefined()
      const workerFetch = defineWebFetchTool({
        web: () => ({
          ok: true,
          provider: 'mock',
          scope: 'sys-worker',
          web: {
            fetchPage: async () => {
              await new Promise((resolve) => setTimeout(resolve, 15))
              return { ok: true, url: 'https://example.com/w', title: 'W', markdown: '# W' }
            },
            search: async () => ({ ok: true, results: [] }),
          },
        }),
        distiller: () => ({ distill: async () => ({ ok: true, answer: 'WORKER_FG_OK', model: 'm' }) }),
      })
      const workerRuntime = createToolRuntime({
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: workerSession }),
        blobs: records.blobs,
        tools: [workerFetch],
        insertWake: { pending: () => true, subscribe: () => () => {} },
        yieldGraceMs: 0,
      })
      const workerRes = await workerRuntime.invoke(
        { id: 'wf-1', name: 'web_fetch', args: { url: 'https://example.com/w', prompt: 'p' } },
        {},
      )
      expect(workerRes.ok).toBe(true)
      expect(workerRes.output).toContain('WORKER_FG_OK')
      expect(workerRes.output).not.toContain('[已转后台')

      await workerPlugin.close?.()
      await codingPlugin.close?.()
      await svc.shutdown()
    } finally {
      try { fetchDeferred.resolve({ ok: false, reason: 'cleanup' }) } catch { /* ignore */ }
      try { searchDeferred.resolve({ ok: false, reason: 'cleanup' }) } catch { /* ignore */ }
      try { await codingClose?.() } catch { /* ignore */ }
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
