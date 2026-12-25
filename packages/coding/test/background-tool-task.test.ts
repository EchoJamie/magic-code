import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentHooks } from '@magic/agent-core'
import type { BackgroundChange, BackgroundFinish } from '@magic/protocol'
import { createBackgroundSession } from '../src/background-session.ts'
import { createCodingExtension } from '../src/coding-extension.ts'
import { renderBackgroundBlock } from '../src/prompt/background.ts'
import { createBackgroundRuns, MAX_BG_TOOL_OUTPUT_BYTES } from '../src/resources/background.ts'
import { createWorkspaceService } from '../src/resources/workspace.ts'
import { CODING_EXTENSION_KEYS } from '../src/tools/context.ts'
import type { BackgroundRuns } from '../src/ports.ts'
import { makeFauxSink, makeTestStamper } from './support/faux/index.ts'

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'magic-bg-tool-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const out = fn(dir)
    if (out instanceof Promise) return out.finally(cleanup)
    cleanup()
  } catch (error) {
    cleanup()
    throw error
  }
}

describe('BackgroundRegistry unified ToolRun support (Layer 1)', () => {
  test('omits cwd, writes 0600 placeholder then bounded output, and supports wait/stop', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const runs = createBackgroundRuns({ dir: join(dir, 'bg'), workspace: ws, stopTimeoutMs: 40 })
      const finishes: BackgroundFinish[] = []
      let resolveTask!: (val: { ok: boolean; output: string }) => void
      const task = new Promise<{ ok: boolean; output: string }>((resolve) => { resolveTask = resolve })

      const adopted = await runs.adoptToolTask!({
        tool: 'web_fetch',
        label: 'https://example.com/docs',
        startedAt: 100,
        promise: task,
        cancel: () => resolveTask({ ok: false, output: 'cancelled' }),
        onFinish: (done) => finishes.push(done),
      })
      expect(adopted.ok).toBe(true)
      if (!adopted.ok) return

      const live = runs.running()
      expect(live).toHaveLength(1)
      expect(live[0]).toMatchObject({ kind: 'tool', tool: 'web_fetch', id: adopted.id, state: 'running' })
      expect(live[0]!.cwd).toBeUndefined()
      expect(statSync(adopted.outputPath).mode & 0o777).toBe(0o600)
      expect(readFileSync(adopted.outputPath, 'utf8')).toContain('仍在运行中')

      // Stop cancels and waits boundedly.
      const stopped = await runs.stop(adopted.id)
      expect(stopped.ok).toBe(true)
      expect(finishes).toHaveLength(1)
      expect(finishes[0]).toMatchObject({ kind: 'tool', tool: 'web_fetch', stopped: true, ok: false, exit: null })
      expect(readFileSync(adopted.outputPath, 'utf8')).toBe('cancelled')

      // Oversized > 16 MiB tool output is bounded cleanly.
      const huge = 'x'.repeat(MAX_BG_TOOL_OUTPUT_BYTES + 200)
      const adopted2 = await runs.adoptToolTask!({
        tool: 'web_search',
        label: 'huge',
        startedAt: 200,
        promise: Promise.resolve({ ok: true, output: huge }),
        cancel: () => {},
        onFinish: (done) => finishes.push(done),
      })
      expect(adopted2.ok).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (adopted2.ok) {
        const bytes = statSync(adopted2.outputPath).size
        expect(bytes).toBeLessThanOrEqual(MAX_BG_TOOL_OUTPUT_BYTES)
        expect(readFileSync(adopted2.outputPath, 'utf8')).toContain('已截断')
      }
      await runs.close?.()
    }))

  test('ensureDir error returns ok:false without calling cancel', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const blockingFile = join(dir, 'not-a-dir')
      writeFileSync(blockingFile, 'x')
      const runs = createBackgroundRuns({ dir: blockingFile, workspace: ws })
      let cancelled = false
      const res = await runs.adoptToolTask!({
        tool: 'web_fetch',
        label: 'x',
        startedAt: 0,
        promise: Promise.resolve({ ok: true, output: 'ok' }),
        cancel: () => { cancelled = true },
      })
      expect(res.ok).toBe(false)
      expect(cancelled).toBe(false)
    }))

  test('stopTimeoutMs timeout marks unconfirmed and preserves kind/tool in BackgroundSession delivery', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const runs = createBackgroundRuns({ dir: join(dir, 'bg'), workspace: ws, stopTimeoutMs: 25 })
      const delivered: BackgroundChange[] = []
      const bgSession = createBackgroundSession({
        runs,
        session: 's1',
        execution: 'exec-1',
        begin: () => () => {},
        deliver: (change) => { delivered.push(change); return true },
        changed: () => {},
        stopped: () => false,
      })

      let releaseNever!: () => void
      const stuck = new Promise<{ ok: boolean; output: string }>((resolve) => {
        releaseNever = () => resolve({ ok: true, output: 'finally-done' })
      })
      const adopted = await bgSession.asyncTools.adoptToolTask({
        tool: 'mcp__gh__slow',
        label: 'gh/slow',
        startedAt: 100,
        promise: stuck,
        cancel: () => {},
      })
      expect(adopted.ok).toBe(true)
      if (!adopted.ok) return

      expect(bgSession.port.wait!([adopted.id])).toMatchObject({ ok: true, state: 'waiting' })
      const stopRes = await bgSession.stop(adopted.id)
      expect(stopRes.ok).toBe(false)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toMatchObject({ state: 'unconfirmed', kind: 'tool', tool: 'mcp__gh__slow', id: adopted.id })
      expect(runs.running()[0]?.state).toBe('unconfirmed')

      releaseNever()
      await bgSession.close()
    }))

  test('handles early completion race and shared idempotent close() across onSessionClose and plugin.close()', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const delivered: BackgroundChange[] = []
      const ext = createCodingExtension({ backgroundDir: join(dir, 'bg') })
      const plugin = ext.createSession({
        session: 's-close',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-close' }),
        enableBackground: true,
        deliverBackground: (change) => { delivered.push(change); return true },
      })
      const hooks = createAgentHooks()
      plugin.registerHooks?.(hooks)

      let cancelled = false
      let resolveTask!: (v: { ok: boolean; output: string }) => void
      const task = new Promise<{ ok: boolean; output: string }>((resolve) => { resolveTask = resolve })
      const adopted = await plugin.asyncToolBackground!.adoptToolTask({
        tool: 'web_fetch',
        label: 'https://example.com',
        startedAt: 10,
        promise: task,
        cancel: () => {
          cancelled = true
          resolveTask({ ok: false, output: 'aborted-on-close' })
        },
      })
      expect(adopted.ok).toBe(true)

      const closeHookRun = hooks.run('onSessionClose', { sessionId: 's-close', input: { session: 's-close' } })
      const directClose = plugin.close?.()
      await Promise.all([closeHookRun.then((ctx) => ctx.runFinallies()), directClose])
      expect(cancelled).toBe(true)
      expect(delivered.some((d) => !('state' in d) && d.stoppedBy === 'scope')).toBe(true)
    }))

  test('adoptToolTask rejects after close() or scope abort and adopt() fails cleanly when ensureDir fails', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const bgDir = join(dir, 'bg-closed')
      const runs = createBackgroundRuns({ dir: bgDir, workspace: ws, stopTimeoutMs: 20 })
      await runs.close!()
      const afterClose = await runs.adoptToolTask!({
        tool: 'web_fetch',
        label: 'https://example.com',
        startedAt: 1,
        promise: Promise.resolve({ ok: true, output: 'done' }),
        cancel: () => {},
      })
      expect(afterClose.ok).toBe(false)
      const adoptAfterClose = await runs.adopt({
        command: 'echo after-close',
        cwd: dir,
        proc: { pid: 1, exited: new Promise(() => {}) },
        startedAt: 1,
        prefix: '',
      })
      expect(adoptAfterClose.ok).toBe(false)
      expect((await runs.start('echo after-close')).ok).toBe(false)
      expect(runs.running()).toHaveLength(0)
      expect(existsSync(bgDir)).toBe(false)

      const abortCtl = new AbortController()
      abortCtl.abort()
      const bgAborted = join(dir, 'bg-aborted')
      const abortedRuns = createBackgroundRuns({ dir: bgAborted, workspace: ws, signal: abortCtl.signal })
      const onAborted = await abortedRuns.adoptToolTask!({
        tool: 'web_search',
        label: 'q',
        startedAt: 1,
        promise: Promise.resolve({ ok: true, output: 'done' }),
        cancel: () => {},
      })
      expect(onAborted.ok).toBe(false)
      const adoptOnAborted = await abortedRuns.adopt({
        command: 'echo aborted',
        cwd: dir,
        proc: { pid: 1, exited: new Promise(() => {}) },
        startedAt: 1,
        prefix: '',
      })
      expect(adoptOnAborted.ok).toBe(false)
      expect((await abortedRuns.start('echo aborted')).ok).toBe(false)
      expect(existsSync(bgAborted)).toBe(false)

      // File occupying backgroundDir makes ensureDir() fail on adopt() without creating logs or registering runs.
      const blockingFile = join(dir, 'not-a-dir')
      writeFileSync(blockingFile, 'blocker')
      const blockedRuns = createBackgroundRuns({ dir: blockingFile, workspace: ws })
      const adoptRes = await blockedRuns.adopt({
        command: 'echo hi',
        cwd: dir,
        proc: { pid: 1, exited: new Promise(() => {}) },
        startedAt: 1,
        prefix: '',
      })
      expect(adoptRes.ok).toBe(false)
      expect(blockedRuns.running()).toHaveLength(0)
    }))

  test('createBackgroundSession asyncTools.adoptToolTask rejects immediately when stopped() is true', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const runs = createBackgroundRuns({ dir: join(dir, 'bg-stopped'), workspace: ws })
      let began = 0
      const bgSession = createBackgroundSession({
        runs,
        session: 's-stopped',
        execution: 'e-stopped',
        begin: () => {
          began += 1
          return () => {}
        },
        deliver: () => true,
        changed: () => {},
        stopped: () => true,
      })
      const res = await bgSession.asyncTools.adoptToolTask({
        tool: 'web_fetch',
        label: 'https://example.com',
        startedAt: 1,
        promise: Promise.resolve({ ok: true, output: 'x' }),
        cancel: () => {},
      })
      expect(res.ok).toBe(false)
      const cmdRes = await bgSession.port.adopt({
        command: 'echo blocked',
        cwd: dir,
        proc: { pid: 1, exited: new Promise(() => {}) },
        startedAt: 1,
        prefix: '',
      })
      expect(cmdRes.ok).toBe(false)
      const startRes = await bgSession.port.start('echo blocked')
      expect(startRes.ok).toBe(false)
      expect(began).toBe(0)
      expect(runs.running()).toHaveLength(0)
    }))

  test('enableBackground:false skips creating BackgroundRegistry and leaking signal listeners; enableBackground:true forwards input.now and unbinds on close', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const controller = new AbortController()
      let addCalls = 0
      let removeCalls = 0
      const origAdd = controller.signal.addEventListener.bind(controller.signal)
      const origRemove = controller.signal.removeEventListener.bind(controller.signal)
      controller.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
        if (args[0] === 'abort') addCalls += 1
        return origAdd(...args)
      }) as AbortSignal['addEventListener']
      controller.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
        if (args[0] === 'abort') removeCalls += 1
        return origRemove(...args)
      }) as AbortSignal['removeEventListener']

      const bgDir = join(dir, 'bg-gated')
      const ext = createCodingExtension({ backgroundDir: bgDir, signal: controller.signal })

      const workerPlugin = ext.createSession({
        session: 's-worker',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-worker' }),
        enableBackground: false,
      })
      expect(addCalls).toBe(0)
      expect(removeCalls).toBe(0)
      expect(workerPlugin.asyncToolBackground).toBeUndefined()
      expect(workerPlugin.hasBackgroundWait).toBeUndefined()
      await workerPlugin.close?.()
      expect(addCalls).toBe(0)
      expect(removeCalls).toBe(0)

      const coordPlugin = ext.createSession({
        session: 's-coord',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-coord' }),
        enableBackground: true,
        now: () => 987_654_321,
      })
      expect(addCalls).toBe(1)
      expect(removeCalls).toBe(0)
      expect(coordPlugin.asyncToolBackground).toBeDefined()

      const execDef = coordPlugin.tools.find((t) => t.spec.name === 'exec')!
      const prepared = await coordPlugin.toolExtension.prepare?.({
        call: { id: 'c-now', name: 'exec', args: { command: 'echo now', description: 'now' } },
        definition: execDef,
        callRef: 1,
        opts: {},
      })
      const bg = prepared?.context?.[CODING_EXTENSION_KEYS.background] as BackgroundRuns | undefined
      expect(bg?.adopt).toBeDefined()
      const adopted = await bg!.adopt!({
        command: 'echo now',
        cwd: dir,
        proc: { pid: 1, exited: new Promise(() => {}) },
        startedAt: 1,
        prefix: '',
      })
      expect(adopted.ok).toBe(true)
      expect(bg!.running()[0]?.startedAt).toBe(987_654_321)

      await coordPlugin.close?.()
      expect(removeCalls).toBe(1)
    }))

  test('closing one session on an injected shared BackgroundRegistry cancels only its owned ToolRuns without closing sibling sessions', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })
      const sharedRuns = createBackgroundRuns({ dir: join(dir, 'bg-shared'), workspace: ws, stopTimeoutMs: 100 })
      const ext = createCodingExtension({ backgroundRuns: sharedRuns })
      const deliveredA: BackgroundChange[] = []
      const deliveredB: BackgroundChange[] = []

      const pluginA = ext.createSession({
        session: 's-a',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-a' }),
        enableBackground: true,
        deliverBackground: (change) => { deliveredA.push(change); return true },
      })
      const pluginB = ext.createSession({
        session: 's-b',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-b' }),
        enableBackground: true,
        deliverBackground: (change) => { deliveredB.push(change); return true },
      })

      let a1Cancelled = false
      let resolveA1!: (v: { ok: boolean; output: string }) => void
      const a1 = new Promise<{ ok: boolean; output: string }>((resolve) => { resolveA1 = resolve })
      let b1Cancelled = false
      let resolveB1!: (v: { ok: boolean; output: string }) => void
      const b1 = new Promise<{ ok: boolean; output: string }>((resolve) => { resolveB1 = resolve })
      let resolveB2!: (v: { ok: boolean; output: string }) => void
      const b2 = new Promise<{ ok: boolean; output: string }>((resolve) => { resolveB2 = resolve })

      try {
        const adoptedA1 = await pluginA.asyncToolBackground!.adoptToolTask({
          tool: 'web_fetch',
          label: 'https://example.com/a1',
          startedAt: 1,
          promise: a1,
          cancel: () => {
            a1Cancelled = true
            resolveA1({ ok: false, output: 'a1-cancelled' })
          },
        })
        const adoptedB1 = await pluginB.asyncToolBackground!.adoptToolTask({
          tool: 'web_search',
          label: 'b1-query',
          startedAt: 2,
          promise: b1,
          cancel: () => {
            b1Cancelled = true
            resolveB1({ ok: false, output: 'b1-cancelled' })
          },
        })
        expect(adoptedA1.ok).toBe(true)
        expect(adoptedB1.ok).toBe(true)
        if (!adoptedA1.ok || !adoptedB1.ok) return

        await pluginA.close?.()
        expect(a1Cancelled).toBe(true)
        expect(deliveredA.some((d) => !('state' in d) && d.stoppedBy === 'scope' && d.id === adoptedA1.id)).toBe(true)
        expect(b1Cancelled).toBe(false)
        expect(sharedRuns.running().map((r) => r.id)).toEqual([adoptedB1.id])

        const rejectA2 = await pluginA.asyncToolBackground!.adoptToolTask({
          tool: 'web_fetch',
          label: 'https://example.com/a2',
          startedAt: 3,
          promise: Promise.resolve({ ok: true, output: 'no' }),
          cancel: () => {},
        })
        expect(rejectA2.ok).toBe(false)

        const adoptedB2 = await pluginB.asyncToolBackground!.adoptToolTask({
          tool: 'web_fetch',
          label: 'https://example.com/b2',
          startedAt: 4,
          promise: b2,
          cancel: () => resolveB2({ ok: false, output: 'b2-cancelled' }),
        })
        expect(adoptedB2.ok).toBe(true)
        expect(deliveredB).toHaveLength(0)

        resolveB1({ ok: true, output: 'b1-done' })
        resolveB2({ ok: true, output: 'b2-done' })
      } finally {
        resolveA1({ ok: false, output: 'cleanup' })
        resolveB1({ ok: false, output: 'cleanup' })
        resolveB2({ ok: false, output: 'cleanup' })
        await pluginB.close?.()
        await sharedRuns.close?.()
      }
    }))

  test('ownsRuns close cancels a stuck ToolRun only once within a single stopTimeoutMs budget', () =>
    withTempDir(async (dir) => {
      const ws = createWorkspaceService({ roots: [dir] })

      // Part A: tight stopTimeoutMs budget via close({ closeRegistry: true }).
      const controller = new AbortController()
      let addCalls = 0
      let removeCalls = 0
      const origAdd = controller.signal.addEventListener.bind(controller.signal)
      const origRemove = controller.signal.removeEventListener.bind(controller.signal)
      controller.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
        if (args[0] === 'abort') addCalls += 1
        return origAdd(...args)
      }) as AbortSignal['addEventListener']
      controller.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
        if (args[0] === 'abort') removeCalls += 1
        return origRemove(...args)
      }) as AbortSignal['removeEventListener']

      const runs = createBackgroundRuns({
        dir: join(dir, 'bg-a'),
        workspace: ws,
        stopTimeoutMs: 40,
        signal: controller.signal,
      })
      expect(addCalls).toBe(1)
      const bgSession = createBackgroundSession({
        runs,
        session: 's-single-close',
        execution: 'e-single-close',
        begin: () => () => {},
        deliver: () => true,
        changed: () => {},
        stopped: () => false,
      })
      let cancelCalls = 0
      let releaseA!: (v: { ok: boolean; output: string }) => void
      const stuckA = new Promise<{ ok: boolean; output: string }>((resolve) => { releaseA = resolve })
      const adoptedA = await bgSession.asyncTools.adoptToolTask({
        tool: 'web_fetch',
        label: 'https://example.com/stuck-a',
        startedAt: 1,
        promise: stuckA,
        cancel: () => { cancelCalls += 1 },
      })
      expect(adoptedA.ok).toBe(true)

      const tA = Date.now()
      await bgSession.close({ closeRegistry: true })
      const elapsedA = Date.now() - tA
      expect(cancelCalls).toBe(1)
      expect(elapsedA).toBeGreaterThanOrEqual(25)
      expect(elapsedA).toBeLessThan(300)
      expect(removeCalls).toBe(1)
      const afterClosed = await runs.adoptToolTask!({
        tool: 'web_fetch',
        label: 'https://example.com/after',
        startedAt: 2,
        promise: Promise.resolve({ ok: true, output: 'x' }),
        cancel: () => {},
      })
      expect(afterClosed.ok).toBe(false)
      releaseA({ ok: false, output: 'cleanup' })

      // Part B: production ownsRuns === true path via createCodingExtension({ backgroundDir, stopTimeoutMs }).
      const ext = createCodingExtension({ backgroundDir: join(dir, 'bg-b'), stopTimeoutMs: 40 })
      const plugin = ext.createSession({
        session: 's-owned-ext',
        workspace: ws,
        sink: makeFauxSink(),
        stamper: makeTestStamper({ session: 's-owned-ext' }),
        enableBackground: true,
        deliverBackground: () => true,
      })
      let extCancelCalls = 0
      let releaseB!: (v: { ok: boolean; output: string }) => void
      const stuckB = new Promise<{ ok: boolean; output: string }>((resolve) => { releaseB = resolve })
      const adoptedB = await plugin.asyncToolBackground!.adoptToolTask({
        tool: 'web_search',
        label: 'stuck-b',
        startedAt: 3,
        promise: stuckB,
        cancel: () => { extCancelCalls += 1 },
      })
      expect(adoptedB.ok).toBe(true)

      const tB = Date.now()
      await plugin.close?.()
      const elapsedB = Date.now() - tB
      expect(extCancelCalls).toBe(1)
      expect(elapsedB).toBeGreaterThanOrEqual(25)
      expect(elapsedB).toBeLessThan(300)
      releaseB({ ok: false, output: 'cleanup' })
    }))
})

describe('renderBackgroundBlock preserves legacy command wording and renders tool wording', () => {
  test('renders exact legacy line for commands and [工具 ...] line for tools', () => {
    const block = renderBackgroundBlock([
      { id: 'bg-1', command: 'bun test', outputPath: '/tmp/bg-1.log' },
      { id: 'bg-2', kind: 'tool', tool: 'web_fetch', command: 'https://example.com/a', outputPath: '/tmp/bg-2.log' },
    ])
    expect(block?.body.split('\n')).toEqual([
      '- 〔bg-1〕bun test（还在跑 · 输出文件 /tmp/bg-1.log）',
      '- 〔bg-2〕[工具 web_fetch] https://example.com/a（还在跑 · 结果文件 /tmp/bg-2.log）',
    ])
  })
})
