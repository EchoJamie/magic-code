import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WaitYieldTrigger } from '@magic/agent-core'
import { createBackgroundRuns } from '../src/resources/background.ts'
import { runCommand } from '../src/resources/exec.ts'
import { createWorkspaceService } from '../src/resources/workspace.ts'

const BUN = JSON.stringify(process.execPath)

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
    try {
      const mock = makeTrigger(true)
      let adoptCalls = 0
      const received: Uint8Array[] = []
      let prefixSeen = ''

      const result = await runCommand(
        `${BUN} -e "process.stdout.write(Buffer.alloc(600 * 1024, 65)); setTimeout(() => { process.stdout.write('END\\n'); process.exit(0) }, 300)"`,
        {
          cwd: dir,
          timeoutMs: 120,
          onTimeout: 'background',
          maxOutputBytes: 64 * 1024,
          yieldToBackground: mock.trigger,
          yieldGraceMs: 0,
          adopt: async (run) => {
            adoptCalls += 1
            if (adoptCalls === 1) {
              // Yield attempt fails after >512 KiB output arrives.
              return { ok: false, reason: 'disk-full' }
            }
            prefixSeen = run.prefix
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
      expect(mock.listenerCount()).toBe(0)
    } finally {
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
      const res2 = await runCommand(
        `${BUN} -e "setTimeout(() => { process.stdout.write('step1\\n'); setTimeout(() => { process.stdout.write('step2\\n'); process.exit(0) }, 150) }, 20)"`,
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
          adopt: async () => {
            calls2 += 1
            return { ok: true, id: `bg-r-${calls2}`, outputPath: join(dir, `bg-r-${calls2}.log`), write: () => {} }
          },
        },
      )
      expect(res2.ok).toBe(false)
      if (!res2.ok) expect(res2.reason).toBe('backgrounded')
      expect(calls2).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
