import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentHooks, type WaitYieldTrigger } from '@magic/agent-core'
import type { KernelEvent } from '@magic/protocol'
import { createCodingExtension } from '../src/coding-extension.ts'
import { createBackgroundRuns } from '../src/resources/background.ts'
import { runCommand } from '../src/resources/exec.ts'
import { createWorkspaceService } from '../src/resources/workspace.ts'
import { CODING_EXTENSION_KEYS } from '../src/tools/context.ts'

const BUN = JSON.stringify(process.execPath)
const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

function makeTrigger(initial = false) {
  let pending = initial
  let notifiedYielded = 0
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
      notifiedYielded += 1
    },
  }
  return {
    trigger,
    listenerCount: () => listeners.size,
    notifiedYielded: () => notifiedYielded,
    setPending(next: boolean, notify = true) {
      pending = next
      if (notify) for (const fn of [...listeners]) fn()
    },
  }
}

describe('runCommand non-destructive insert yield (Layer 2 system)', () => {
  test('finishes normally when command completes before grace window expires', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-exec-fast-'))
    try {
      const mock = makeTrigger(true)
      const result = await runCommand('echo quick', {
        cwd: dir,
        timeoutMs: 5_000,
        maxOutputBytes: 64 * 1024,
        yieldToBackground: mock.trigger,
        yieldGraceMs: 1_500,
        adopt: async () => ({ ok: true, id: 'bg-1', outputPath: join(dir, 'bg-1.log'), write: () => {} }),
      })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.stdout.trim()).toBe('quick')
      expect(mock.notifiedYielded()).toBe(0)
      expect(mock.listenerCount()).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('hands over immediately at 0ms when elapsed >= graceMs, including timeoutMs: null and >8 KiB lossless output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-exec-yield-'))
    try {
      const workspace = createWorkspaceService({ roots: [dir] })
      const bg = createBackgroundRuns({ dir: join(dir, 'bg'), workspace })
      const mock = makeTrigger(false)
      let finished!: () => void
      const done = new Promise<void>((resolve) => { finished = resolve })

      const result = await runCommand(
        `${BUN} -e "process.stdout.write('A'.repeat(12000)); setTimeout(() => { process.stdout.write('TAIL-DONE\\n'); process.exit(0) }, 120)"`,
        {
          cwd: dir,
          timeoutMs: null,
          maxOutputBytes: 64 * 1024,
          yieldToBackground: mock.trigger,
          yieldGraceMs: 0,
          adopt: (run) => bg.adopt({ ...run, onFinish: () => finished() }),
          onOutput: () => {
            if (!mock.trigger.pending()) mock.setPending(true, true)
          },
        },
      )
      expect(result.ok).toBe(false)
      if (!result.ok && result.reason === 'backgrounded') {
        expect(result.trigger).toBe('insert')
        await done
        const saved = readFileSync(result.background.outputPath, 'utf8')
        expect(saved.length).toBeGreaterThanOrEqual(12_000 + 'TAIL-DONE'.length)
        expect(saved).toContain('TAIL-DONE')
      } else {
        throw new Error(`expected backgrounded, got ${JSON.stringify(result)}`)
      }
      expect(mock.notifiedYielded()).toBe(1)
      expect(mock.listenerCount()).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rolls back >512 KiB chunks cleanly on insert adopt failure and succeeds on later timeout handover without RangeError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-exec-rollback-'))
    const stage2File = join(dir, 'stage2')
    const doneFile = join(dir, 'done')
    let settledPromise: Promise<unknown> | undefined
    try {
      const mock = makeTrigger(false)
      let adoptCalls = 0
      const received: Uint8Array[] = []
      let prefixSeen = ''
      let bytesReceived = 0
      let triggered = false
      let resolveStage2!: () => void
      const stage2Drained = new Promise<void>((resolve) => { resolveStage2 = resolve })
      const childScript = `
const fs = require('node:fs');
process.stdout.write(Buffer.alloc(350 * 1024, 65));
const waitFor = (path, next) => {
  const deadline = Date.now() + 5000;
  const iv = setInterval(() => {
    if (fs.existsSync(path) || Date.now() >= deadline) {
      clearInterval(iv);
      next();
    }
  }, 10);
};
waitFor(${JSON.stringify(stage2File)}, () => {
  process.stdout.write(Buffer.alloc(350 * 1024, 66));
  waitFor(${JSON.stringify(doneFile)}, () => process.exit(0));
});
`

      const result = await runCommand(
        `${BUN} -e ${shQuote(childScript)}`,
        {
          cwd: dir,
          timeoutMs: 1_500,
          onTimeout: 'background',
          // drain() streams onOutput only up to ceil(maxOutputBytes / 2), so use 2 MiB to observe all 700 KiB live.
          maxOutputBytes: 2 * 1024 * 1024,
          yieldToBackground: mock.trigger,
          yieldGraceMs: 0,
          onOutput: (delta) => {
            bytesReceived += Buffer.byteLength(delta.text)
            if (bytesReceived >= 350 * 1024 && !triggered) {
              triggered = true
              mock.setPending(true, true)
            }
            if (bytesReceived >= 700 * 1024) {
              resolveStage2()
            }
          },
          adopt: async (run) => {
            adoptCalls += 1
            if (adoptCalls === 1) {
              writeFileSync(stage2File, '')
              await stage2Drained
              return { ok: false, reason: 'disk-full' }
            }
            prefixSeen = run.prefix
            settledPromise = run.outputSettled
            writeFileSync(doneFile, '')
            return {
              ok: true,
              id: 'bg-timeout',
              outputPath: join(dir, 'bg-timeout.log'),
              write: (chunk) => { received.push(chunk) },
            }
          },
        },
      )
      expect(adoptCalls).toBe(2)
      expect(result.ok).toBe(false)
      if (!result.ok && result.reason === 'timeout') {
        expect(result.background?.id).toBe('bg-timeout')
      } else {
        throw new Error(`expected timeout handover, got ${JSON.stringify(result)}`)
      }
      expect(prefixSeen.length).toBeGreaterThan(0)
      expect(prefixSeen).toContain('B')
      expect(mock.listenerCount()).toBe(0)
      await settledPromise
    } finally {
      try { writeFileSync(doneFile, '') } catch { /* ignore cleanup errors */ }
      try { await settledPromise } catch { /* ignore cleanup errors */ }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('adopted.write throwing does not stall drain() or background handover', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-exec-write-throw-'))
    try {
      const mock = makeTrigger(true)
      let finished!: () => void
      const done = new Promise<void>((resolve) => { finished = resolve })

      const result = await runCommand(
        `${BUN} -e "setTimeout(() => { process.stdout.write('chunk-1\\n'); setTimeout(() => { process.stdout.write('chunk-2\\n'); process.exit(0) }, 30) }, 30)"`,
        {
          cwd: dir,
          timeoutMs: null,
          maxOutputBytes: 64 * 1024,
          yieldToBackground: mock.trigger,
          yieldGraceMs: 0,
          adopt: async (run) => {
            void run.outputSettled?.finally(() => finished())
            return {
              ok: true,
              id: 'bg-throw',
              outputPath: join(dir, 'bg-throw.log'),
              write: () => { throw new Error('broken-pipe-write') },
            }
          },
        },
      )
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe('backgrounded')
      await done
      expect(mock.listenerCount()).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('withdrawn insert before handover does not yield and rebuilds waiter for subsequent insert', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-exec-withdraw-'))
    try {
      const mock = makeTrigger(false)
      let adoptCalls = 0
      const result = await runCommand(
        `${BUN} -e "setTimeout(() => { process.stdout.write('ok\\n'); process.exit(0) }, 220)"`,
        {
          cwd: dir,
          timeoutMs: null,
          maxOutputBytes: 64 * 1024,
          yieldToBackground: mock.trigger,
          yieldGraceMs: 40,
          adopt: async () => {
            adoptCalls += 1
            return { ok: true, id: `bg-${adoptCalls}`, outputPath: join(dir, `bg-${adoptCalls}.log`), write: () => {} }
          },
        },
      )
      expect(result.ok).toBe(true)
      expect(adoptCalls).toBe(0)
      expect(mock.listenerCount()).toBe(0)

      // Now verify a trigger that flips false before yield resolves cleanly and later accepts a second insert.
      const mock2 = makeTrigger(false)
      let calls2 = 0
      const done2File = join(dir, 'done2')
      let settled2: Promise<unknown> | undefined
      const child2Script = `
const fs = require('node:fs');
process.stdout.write('step1\\n');
const deadline = Date.now() + 5000;
const iv = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(done2File)}) || Date.now() >= deadline) {
    clearInterval(iv);
    process.stdout.write('step2\\n');
    process.exit(0);
  }
}, 10);
`
      try {
        const res2 = await runCommand(
          `${BUN} -e ${shQuote(child2Script)}`,
          {
            cwd: dir,
            timeoutMs: null,
            maxOutputBytes: 64 * 1024,
            yieldToBackground: mock2.trigger,
            yieldGraceMs: 30,
            onOutput: (delta) => {
              if (delta.text.includes('step1')) {
                mock2.setPending(true, true)
                mock2.setPending(false, false)
                setTimeout(() => mock2.setPending(true, true), 50)
              }
            },
            adopt: async (run) => {
              calls2 += 1
              settled2 = run.outputSettled
              writeFileSync(done2File, '')
              return { ok: true, id: `bg-r-${calls2}`, outputPath: join(dir, `bg-r-${calls2}.log`), write: () => {} }
            },
          },
        )
        expect(res2.ok).toBe(false)
        if (!res2.ok) expect(res2.reason).toBe('backgrounded')
        expect(calls2).toBe(1)
        await settled2
      } finally {
        try { writeFileSync(done2File, '') } catch { /* ignore cleanup errors */ }
        try { await settled2 } catch { /* ignore cleanup errors */ }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('coding.cross-tree-hint handles call.name === "exec" using live sandbox.sessionCwd()', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-exec-hint-'))
    const repoDir = join(base, 'repo')
    const wtDir = join(base, 'wt-feat-b')
    const wtGitDir = join(repoDir, '.git', 'worktrees', 'feat-b')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    mkdirSync(wtGitDir, { recursive: true })
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/b\n')
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
    const realRepoDir = realpathSync(repoDir)
    let idSeq = 0
    try {
      const workspace = createWorkspaceService({ roots: [repoDir] })
      const extension = createCodingExtension()
      const plugin = extension.createSession({
        session: 's-exec-hint',
        workspace,
        sink: { emit: () => {} },
        stamper: {
          stamp: (kind, data) =>
            ({ id: ++idSeq, session: 's-exec-hint', turn: null, step: null, at: Date.now(), kind, data }) as KernelEvent,
          beginTurn: () => {},
        },
        activeWorktreeRoot: wtDir,
      })
      const hooks = createAgentHooks()
      plugin.registerHooks?.(hooks)
      const execDef = plugin.tools.find((t) => t.spec.name === 'exec')!
      const prepared = await plugin.toolExtension.prepare?.({
        call: { id: 'c-cd', name: 'exec', args: { command: `cd ${shQuote(realRepoDir)}`, description: 'cd repo' } },
        definition: execDef,
        callRef: 1,
        opts: {},
      })
      const cdRes = await execDef.run(
        { command: `cd ${shQuote(realRepoDir)}`, description: 'cd repo' },
        { signal: undefined, onOutput: undefined, extensions: prepared?.context ?? {} },
      )
      expect(cdRes.ok).toBe(true)

      const bgCtx = await hooks.run('afterToolCall', {
        sessionId: 's-exec-hint',
        input: {
          call: { id: 'c-bg', name: 'exec', args: { command: 'sleep 5', description: 'bg' } },
          definition: execDef,
          callRef: 2,
          ownNote: false,
        },
        result: { ok: true, output: `运行中\n[已转后台 bg-1 · ${realRepoDir}]` },
      })
      const bgLines = bgCtx.result.output.split('\n')
      expect(bgLines[0]).toBe('运行中')
      expect(bgLines[1]).toContain('[提示：本次命令工作目录位于同仓另一工作树')
      expect(bgLines.at(-1)).toBe(`[已转后台 bg-1 · ${realRepoDir}]`)

      const normalCtx = await hooks.run('afterToolCall', {
        sessionId: 's-exec-hint',
        input: {
          call: { id: 'c-ok', name: 'exec', args: { command: 'pwd', description: 'pwd' } },
          definition: execDef,
          callRef: 3,
          ownNote: false,
        },
        result: { ok: true, output: `[退出 0 · ${realRepoDir}]\nok` },
      })
      const normalLines = normalCtx.result.output.split('\n')
      expect(normalLines[0]).toBe(`[退出 0 · ${realRepoDir}]`)
      expect(normalLines[1]).toBe('ok')
      expect(normalLines.at(-1)).toContain('[提示：本次命令工作目录位于同仓另一工作树')
      expect(prepared?.context?.[CODING_EXTENSION_KEYS.sandbox]).toBeDefined()
      await plugin.close?.()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
