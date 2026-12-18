import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandbox } from '../../src/resources/sandbox.ts'
import { createWorkspaceService } from '../../src/resources/workspace.ts'

describe('Sandbox.setActiveRoot 活跃执行基准联动', () => {
  test('切换 activeRoot 原子同步 read/write/list/match/exec；cd 不反向污染 activeRoot；根外路径不拦截', async () => {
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
      const realSubdir = realpathSync(subdir)
      const workspace = createWorkspaceService({ roots: [primary] })
      const sandbox = createSandbox({ workspace })

      expect(sandbox.activeRoot?.()).toBe(realPrimary)
      expect(sandbox.sessionCwd?.()).toBe(realPrimary)
      expect((await sandbox.read('hello.txt')).content).toBe('from-primary')

      // 切入 worktree：所有原语相对基准原子切过去
      sandbox.setActiveRoot?.(worktree)
      expect(sandbox.activeRoot?.()).toBe(realWorktree)
      expect(sandbox.sessionCwd?.()).toBe(realWorktree)
      expect((await sandbox.read('hello.txt')).content).toBe('from-worktree')

      await sandbox.write('created.txt', { text: 'wt-file' })
      expect((await sandbox.list('.')).map(e => e.name)).toContain('created.txt')
      expect(await sandbox.match('wt-file', { mode: 'grep' })).toHaveLength(1)

      // exec 内 cd 只改 sessionCwd，不改变 activeRoot，也不破坏相对文件基准
      const cdRes = await sandbox.exec('cd sub && pwd', {})
      expect(cdRes.ok).toBe(true)
      expect(sandbox.sessionCwd?.()).toBe(realSubdir)
      expect(sandbox.activeRoot?.()).toBe(realWorktree)
      expect((await sandbox.read('hello.txt')).content).toBe('from-worktree')

      // 绝对路径读写 Primary 与根外文件零拦截
      expect((await sandbox.read(join(external, 'outside.txt'))).content).toBe('from-external')
      await sandbox.write(join(external, 'written.txt'), { text: 'ok' })
      expect((await sandbox.read(join(external, 'written.txt'))).content).toBe('ok')

      // 离开 worktree（null）回到 Primary
      sandbox.setActiveRoot?.(null)
      expect(sandbox.activeRoot?.()).toBe(realPrimary)
      expect(sandbox.sessionCwd?.()).toBe(realPrimary)
      expect((await sandbox.read('hello.txt')).content).toBe('from-primary')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('普通 cd 目标被删后 exec 回落 activeRoot 而非丢失 worktree 挂载', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-sandbox-wt-fallback-'))
    const primary = join(root, 'primary')
    const worktree = join(root, 'worktree')
    const ephemeral = join(worktree, 'temp-dir')
    try {
      mkdirSync(primary)
      mkdirSync(ephemeral, { recursive: true })
      const realWorktree = realpathSync(worktree)
      const sandbox = createSandbox({ workspace: createWorkspaceService({ roots: [primary] }) })
      sandbox.setActiveRoot?.(worktree)
      await sandbox.exec('cd temp-dir', {})
      rmSync(ephemeral, { recursive: true, force: true })

      const res = await sandbox.exec('pwd', {})
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.stdout.trim()).toBe(realWorktree)
      expect(sandbox.sessionCwd?.()).toBe(realWorktree)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
