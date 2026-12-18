import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetRgProbeCacheForTest, setMatchBackendOverrideForTest } from '../../src/resources/match.ts'
import { createSandbox } from '../../src/resources/sandbox.ts'
import { createWorkspaceService } from '../../src/resources/workspace.ts'

beforeEach(() => {
  setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
})

afterEach(() => {
  setMatchBackendOverrideForTest(undefined)
  resetRgProbeCacheForTest()
})

describe('Sandbox.setActiveRoot 活跃执行基准联动', () => {
  test('切换 activeRoot 原子同步 read/write/list/match 与 sessionCwd；根外路径不拦截', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-sandbox-wt-'))
    const primary = join(root, 'primary')
    const worktree = join(root, 'worktree')
    const subdir = join(worktree, 'sub')
    const external = join(root, 'external')
    try {
      mkdirSync(primary)
      mkdirSync(subdir, { recursive: true })
      mkdirSync(external)
      writeFileSync(join(primary, 'hello.txt'), 'from-primary')
      writeFileSync(join(worktree, 'hello.txt'), 'from-worktree')
      writeFileSync(join(external, 'outside.txt'), 'from-external')

      const realPrimary = realpathSync(primary)
      const realWorktree = realpathSync(worktree)
      const workspace = createWorkspaceService({ roots: [primary] })
      const sandbox = createSandbox({ workspace })

      expect(sandbox.activeRoot?.()).toBe(realPrimary)
      expect(sandbox.sessionCwd?.()).toBe(realPrimary)
      expect((await sandbox.read('hello.txt')).content).toBe('from-primary')

      sandbox.setActiveRoot?.(worktree)
      expect(sandbox.activeRoot?.()).toBe(realWorktree)
      expect(sandbox.sessionCwd?.()).toBe(realWorktree)
      expect((await sandbox.read('hello.txt')).content).toBe('from-worktree')

      await sandbox.write('created.txt', { text: 'wt-file' })
      expect((await sandbox.list('.')).map(e => e.name)).toContain('created.txt')
      expect(await sandbox.match('wt-file', { mode: 'grep' })).toHaveLength(1)

      expect((await sandbox.read(join(external, 'outside.txt'))).content).toBe('from-external')
      await sandbox.write(join(external, 'written.txt'), { text: 'ok' })
      expect((await sandbox.read(join(external, 'written.txt'))).content).toBe('ok')

      sandbox.setActiveRoot?.(null)
      expect(sandbox.activeRoot?.()).toBe(realPrimary)
      expect(sandbox.sessionCwd?.()).toBe(realPrimary)
      expect((await sandbox.read('hello.txt')).content).toBe('from-primary')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
