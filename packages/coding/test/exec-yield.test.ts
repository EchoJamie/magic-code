import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentHooks, type WaitYieldTrigger } from '@magic/agent-core'
import type { ExecResult, KernelEvent } from '@magic/protocol'
import { createCodingExtension } from '../src/coding-extension.ts'
import { HANDOVER_BUFFER_BYTES, pushHandoverChunk, rollbackInFlight, type BoundedBuffer, type Handover } from '../src/resources/exec.ts'
import { createWorkspaceService } from '../src/resources/workspace.ts'
import { CODING_EXTENSION_KEYS } from '../src/tools/context.ts'
import { defineExecTool } from '../src/tools/exec-tool.ts'
import type { BackgroundRuns, HandoverResult, HandoverRun, Sandbox } from '../src/ports.ts'

function makeStamper() {
  let id = 0
  return {
    stamp: (kind: string, data: unknown) =>
      ({ id: ++id, session: 's-test', turn: null, step: null, at: Date.now(), kind, data }) as KernelEvent,
    beginTurn: () => {},
  }
}

function makeSandbox(execImpl: Sandbox['exec'], cwd = '/work'): Sandbox {
  return {
    sessionCwd: () => cwd,
    exec: execImpl,
    read: async () => ({ content: '', truncated: false }),
    write: async () => {},
    list: async () => [],
    match: async () => [],
  }
}

function makeTrigger(): WaitYieldTrigger {
  return {
    pending: () => true,
    subscribe: () => () => {},
  }
}

describe('exec-tool non-destructive backgrounded handling (Layer 1)', () => {
  test('returns ok:true with no background property, <=4 KiB UTF-8 safe preview, and trailing fact line', async () => {
    const tool = defineExecTool()
    const longChinese = '中'.repeat(4000) // 12,000 UTF-8 bytes (> 8 KiB BLOB_THRESHOLD_BYTES)
    const sandbox = makeSandbox(async (_cmd, opts) => {
      expect(opts.yieldToBackground).toBeDefined()
      return {
        ok: false,
        reason: 'backgrounded',
        trigger: 'insert',
        message: '命令已转后台继续运行（bg-7）',
        background: { id: 'bg-7', outputPath: '/tmp/bg-7.log' },
        stdout: longChinese,
        stderr: 'stderr-tail',
        truncated: true,
      } satisfies ExecResult
    })
    const background: BackgroundRuns = {
      start: async () => ({ ok: true, id: 'bg-1', outputPath: '/tmp/bg-1.log' }),
      adopt: async () => ({ ok: true, id: 'bg-7', outputPath: '/tmp/bg-7.log', write: () => {} }),
      running: () => [],
      stop: async () => ({ ok: true, note: 'ok' }),
    }
    const result = await tool.run(
      { command: 'long', description: 'run long cmd', timeoutMs: null },
      {
        signal: undefined,
        onOutput: undefined,
        extensions: {
          [CODING_EXTENSION_KEYS.sandbox]: sandbox,
          [CODING_EXTENSION_KEYS.background]: background,
          [CODING_EXTENSION_KEYS.yieldToBackground]: makeTrigger(),
        },
      },
    )
    expect(result.ok).toBe(true)
    expect('background' in result).toBe(false)
    expect(result.cwd).toBeUndefined()
    expect(new TextEncoder().encode(result.output).length).toBeLessThan(8 * 1024)
    expect(result.output).toContain('（已截断，完整已读输出见 /tmp/bg-7.log）')
    expect(result.output).not.toContain('\uFFFD')
    const lines = result.output.trimEnd().split('\n')
    expect(lines.at(-1)).toBe('[已转后台 bg-7 · /work]')
  })

  test('defers sudoDispose until background onFinish when handover succeeds', async () => {
    const tool = defineExecTool()
    let disposeCalls = 0
    let finishCb: (() => void) | undefined
    const sandbox = makeSandbox(async (_cmd, opts) => {
      const adopted = await opts.adopt!({
        command: 'sudo long',
        cwd: '/work',
        proc: { pid: 123, exited: Promise.resolve(0) },
        startedAt: Date.now(),
        prefix: '',
      })
      expect(adopted.ok).toBe(true)
      return {
        ok: false,
        reason: 'backgrounded',
        trigger: 'insert',
        message: 'moved',
        background: { id: 'bg-9', outputPath: '/tmp/bg-9.log' },
        stdout: '',
        stderr: '',
      }
    })
    const background: BackgroundRuns = {
      start: async () => ({ ok: true, id: 'bg-1', outputPath: '/tmp/bg-1.log' }),
      adopt: async (_run: HandoverRun, opts): Promise<HandoverResult> => {
        finishCb = () => opts?.onFinish?.({
          id: 'bg-9', command: 'sudo long', outputPath: '/tmp/bg-9.log', ok: true, exit: 0,
        })
        return { ok: true, id: 'bg-9', outputPath: '/tmp/bg-9.log', write: () => {} }
      },
      running: () => [],
      stop: async () => ({ ok: true, note: 'ok' }),
    }
    const result = await tool.run(
      { command: 'sudo long', description: 'sudo cmd', timeoutMs: 5000 },
      {
        signal: undefined,
        onOutput: undefined,
        extensions: {
          [CODING_EXTENSION_KEYS.sandbox]: sandbox,
          [CODING_EXTENSION_KEYS.background]: background,
          [CODING_EXTENSION_KEYS.sudo]: { command: 'sudo long', run: 'sudo -n long', program: 'long' },
          [CODING_EXTENSION_KEYS.sudoAuth]: {
            authenticate: async () => ({ ok: true, env: { SUDO_ASKPASS: '/askpass' }, dispose: () => { disposeCalls += 1 } }),
          },
          [CODING_EXTENSION_KEYS.yieldToBackground]: makeTrigger(),
        },
      },
    )
    expect(result.ok).toBe(true)
    expect(disposeCalls).toBe(0)
    finishCb?.()
    finishCb?.()
    expect(disposeCalls).toBe(1)
  })

  test('degrades cleanly without passing yieldToBackground when enableBackground is false', async () => {
    const tool = defineExecTool()
    const sandbox = makeSandbox(async (_cmd, opts) => {
      expect(opts.yieldToBackground).toBeUndefined()
      expect(opts.onTimeout).toBe('kill')
      return { ok: true, exit: 0, stdout: 'ok', stderr: '' }
    })
    const result = await tool.run(
      { command: 'echo ok', description: 'echo', timeoutMs: 5000 },
      {
        signal: undefined,
        onOutput: undefined,
        extensions: {
          [CODING_EXTENSION_KEYS.sandbox]: sandbox,
          [CODING_EXTENSION_KEYS.yieldToBackground]: makeTrigger(),
        },
      },
    )
    expect(result.ok).toBe(true)
  })
})

describe('pushHandoverChunk sliding-window invariant', () => {
  test('enforces sum(chunks) === size <= HANDOVER_BUFFER_BYTES across partial and oversized chunks', () => {
    const handover: Handover = { chunks: [], size: 0, dropped: 0, totals: { stdout: 0, stderr: 0 } }
    pushHandoverChunk(handover, new Uint8Array(200 * 1024).fill(1))
    pushHandoverChunk(handover, new Uint8Array(400 * 1024).fill(2))
    expect(handover.size).toBe(handover.chunks.reduce((sum, c) => sum + c.length, 0))
    expect(handover.size).toBeLessThanOrEqual(HANDOVER_BUFFER_BYTES)
    expect(handover.dropped).toBe(200 * 1024)

    pushHandoverChunk(handover, new Uint8Array(HANDOVER_BUFFER_BYTES + 1234).fill(3))
    expect(handover.size).toBe(HANDOVER_BUFFER_BYTES)
    expect(handover.chunks.reduce((sum, c) => sum + c.length, 0)).toBe(HANDOVER_BUFFER_BYTES)
    expect(handover.dropped).toBe(200 * 1024 + 400 * 1024 + 1234)
  })

  test('rollbackInFlight drops stale handover when inFlight overflowed to avoid middle gaps', () => {
    const handover: Handover = { chunks: [new Uint8Array(100 * 1024).fill(65)], size: 100 * 1024, dropped: 0, totals: { stdout: 0, stderr: 0 } }
    const inFlight: BoundedBuffer = { chunks: [new Uint8Array(256 * 1024).fill(66)], size: 256 * 1024, dropped: 42 }

    rollbackInFlight(handover, inFlight)

    expect(inFlight.chunks).toHaveLength(0)
    expect(inFlight.size).toBe(0)
    expect(inFlight.dropped).toBe(0)
    expect(handover.size).toBe(256 * 1024)
    expect(handover.dropped).toBe(100 * 1024 + 42)
    expect(handover.chunks.every((c) => c.every((b) => b === 66))).toBe(true)
  })

  test('exec-tool 4 KiB inline preview clips multi-byte emoji safely on UTF-8 boundaries', async () => {
    const tool = defineExecTool()
    const res = await tool.run(
      { command: 'emoji', description: 'emoji', background: false, timeoutMs: null },
      {
        signal: undefined,
        onOutput: () => {},
        extensions: {
          [CODING_EXTENSION_KEYS.sandbox]: makeSandbox(async () => ({
            ok: false,
            reason: 'backgrounded',
            trigger: 'insert',
            message: 'moved',
            background: { id: 'bg-emoji', outputPath: '/tmp/bg-emoji.log' },
            stdout: '😀'.repeat(1500),
            stderr: '尾',
          })),
        },
      },
    )
    expect(res.ok).toBe(true)
    expect(res.output).not.toContain('\uFFFD')
    const lines = res.output.split('\n')
    expect(lines.at(-1)).toBe('[已转后台 bg-emoji · /work]')
    expect(res.output).toContain('（已截断，完整已读输出见 /tmp/bg-emoji.log）')
    // 1024 emojis = 4096 bytes exactly, leaving zero bytes for stderr header.
    expect(new TextEncoder().encode(lines[1]!).length).toBeLessThanOrEqual(4 * 1024)
  })
})

describe('coding.cross-tree-hint ordering on backgrounded vs normal tool output', () => {
  test('inserts hint before trailing [已转后台 ...] line and appends at end for normal exec', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-hint-'))
    const { mkdirSync, writeFileSync, realpathSync } = await import('node:fs')
    const repoDir = join(base, 'repo')
    const wtDir = join(base, 'wt-feat-a')
    const wtGitDir = join(repoDir, '.git', 'worktrees', 'feat-a')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    mkdirSync(wtGitDir, { recursive: true })
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/a\n')
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
    const realRepoDir = realpathSync(repoDir)
    const realWtDir = realpathSync(wtDir)
    try {
      const workspace = createWorkspaceService({ roots: [repoDir] })
      const extension = createCodingExtension()
      const plugin = extension.createSession({
        session: 's1',
        workspace,
        sink: { emit: () => {} },
        stamper: makeStamper(),
        activeWorktreeRoot: wtDir,
        insertWake: makeTrigger(),
      })
      const hooks = createAgentHooks()
      plugin.registerHooks?.(hooks)
      const execDef = plugin.tools.find((t) => t.spec.name === 'exec')!
      const prepared = await plugin.toolExtension.prepare?.({
        call: { id: 'c1', name: 'exec', args: { command: 'ls', description: 'ls' } },
        definition: execDef,
        callRef: 1,
        opts: {},
      })
      expect(prepared?.context?.[CODING_EXTENSION_KEYS.yieldToBackground]).toBeDefined()

      // Switch sessionCwd to primary repo (different worktree from activeWorktreeRoot) via setActiveRoot(null).
      plugin.setActiveRoot?.(null)
      expect(realRepoDir).not.toBe(realWtDir)
      // Re-create a plugin whose sandbox.activeRoot() is wtDir while sessionCwd() is repoDir.
      const hooks2 = createAgentHooks()
      const plugin2 = extension.createSession({
        session: 's2',
        workspace,
        sink: { emit: () => {} },
        stamper: makeStamper(),
        activeWorktreeRoot: wtDir,
      })
      plugin2.registerHooks?.(hooks2)
      const preparedWrite = await plugin2.toolExtension.prepare?.({
        call: { id: 'c2', name: 'write', args: { path: join(realRepoDir, 'src/a.ts'), content: 'x' } },
        definition: plugin2.tools.find((t) => t.spec.name === 'write')!,
        callRef: 2,
        opts: {},
      })
      expect(preparedWrite).toBeDefined()
      const writeDef = plugin2.tools.find((t) => t.spec.name === 'write')!

      const bgCtx = await hooks2.run('afterToolCall', {
        sessionId: 's2',
        input: {
          call: { id: 'c2', name: 'write', args: { path: join(realRepoDir, 'src/a.ts'), content: 'x' } },
          definition: writeDef,
          callRef: 2,
          targetPath: join(realRepoDir, 'src/a.ts'),
          ownNote: false,
        },
        result: { ok: true, output: `运行中\n[已转后台 bg-1 · ${realRepoDir}]` },
      })
      const bgLines = bgCtx.result.output.split('\n')
      expect(bgLines[0]).toBe('运行中')
      expect(bgLines[1]).toContain('[提示：')
      expect(bgLines.at(-1)).toBe(`[已转后台 bg-1 · ${realRepoDir}]`)

      const normalCtx = await hooks2.run('afterToolCall', {
        sessionId: 's2',
        input: {
          call: { id: 'c3', name: 'write', args: { path: join(realRepoDir, 'src/b.ts'), content: 'x' } },
          definition: writeDef,
          callRef: 3,
          targetPath: join(realRepoDir, 'src/b.ts'),
          ownNote: false,
        },
        result: { ok: true, output: `[退出 0 · ${realRepoDir}]\nok` },
      })
      const normalLines = normalCtx.result.output.split('\n')
      expect(normalLines[0]).toBe(`[退出 0 · ${realRepoDir}]`)
      expect(normalLines[1]).toBe('ok')
      expect(normalLines.at(-1)).toContain('[提示：')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
