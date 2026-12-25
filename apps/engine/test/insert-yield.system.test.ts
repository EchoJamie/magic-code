import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAgentHooks,
  createConversationSession,
  createToolRuntime,
  defineMcpTools,
  type McpConnection,
  type ModelGateway,
} from '@magic/agent-core'
import {
  createBackgroundRuns,
  createBackgroundSession,
  createWorkspaceService,
  runCommand,
} from '@magic/coding'
import { createRecordsStore } from '@magic/engine'
import { createFauxGateway, makeFauxRecords, makeFauxSink, makeTestStamper } from '@magic/faux'
import type { BackgroundChange, McpCallOutcome, SessionId } from '@magic/protocol'

const BUN = JSON.stringify(process.execPath)

describe('MAGIC-29 system integration (Layer 2)', () => {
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
})
