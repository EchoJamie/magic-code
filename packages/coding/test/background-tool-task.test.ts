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
      expect(began).toBe(0)
      expect(runs.running()).toHaveLength(0)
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
