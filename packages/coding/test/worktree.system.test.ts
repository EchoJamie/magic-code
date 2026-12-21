/**
 * WorktreePort + Git CLI + Submodule 真实 Git 仓系统边界测试。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectRecord, SessionId, WorktreeRecord } from '@magic/protocol'
import {
  createBackgroundRuns,
  createSandbox,
  createWorktreePort,
  createWorkspaceService,
  inspectRepo,
  readGitContext,
  type WorktreeStore,
} from '@magic/coding'
import { gitCreateWorktree } from '../src/resources/worktree/git-cli.ts'

function createMemoryWorktreeStore(): WorktreeStore {
  const projects = new Map<string, ProjectRecord>()
  const worktrees = new Map<string, WorktreeRecord>()
  const sessionActive = new Map<SessionId, string | null>()

  return {
    ensureProject({ id, primaryRoot, name, now }) {
      const existing = projects.get(id)
      if (existing) return existing
      const created: ProjectRecord = { id, primaryRoot, name, createdAt: now, updatedAt: now }
      projects.set(id, created)
      return created
    },
    getProject: (id) => projects.get(id),
    getProjectByRoot: (primaryRoot) => [...projects.values()].find((p) => p.primaryRoot === primaryRoot),
    listWorktrees: (projectId, opts) =>
      [...worktrees.values()].filter((w) => w.projectId === projectId && (opts?.includeRemoved ? true : w.state !== 'removed')),
    getWorktree: (id) => worktrees.get(id),
    getWorktreeByPath: (path) => [...worktrees.values()].find((w) => w.path === path),
    getWorktreeByAlias: (projectId, alias) =>
      [...worktrees.values()].find((w) => w.projectId === projectId && w.alias === alias && w.state !== 'removed'),
    upsertWorktree: (record) => {
      worktrees.set(record.id, record)
      return record
    },
    updateWorktreeBranch: (id, branch, updatedAt) => {
      const cur = worktrees.get(id)
      if (cur) worktrees.set(id, { ...cur, branch, updatedAt })
    },
    setWorktreeOwner: (id, ownerWorkRoot, updatedAt) => {
      const cur = worktrees.get(id)
      if (cur) worktrees.set(id, { ...cur, ownerWorkRoot, updatedAt })
    },
    markWorktreeRemoved: (id, updatedAt) => {
      const cur = worktrees.get(id)
      if (cur) worktrees.set(id, { ...cur, state: 'removed', ownerWorkRoot: null, updatedAt })
    },
    getSessionActiveWorktree: (session) => sessionActive.get(session) ?? null,
    setSessionActiveWorktree: (session, worktreeId) => { sessionActive.set(session, worktreeId) },
    listSessionsUsingWorktree: (worktreeId) =>
      [...sessionActive.entries()].filter(([, id]) => id === worktreeId).map(([sid]) => sid),
    transaction: (fn) => fn(),
  }
}

async function runGitCmd(cwd: string, args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runGitCmd(cwd, args)
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${res.stderr || res.stdout}`)
  }
  return res.stdout.trim()
}

async function initRepo(dir: string, files: Record<string, string>, branch = 'main'): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', branch])
  await git(dir, ['config', 'user.email', 'test@magic.local'])
  await git(dir, ['config', 'user.name', 'Magic Test'])
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, content)
  }
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'init'])
}

describe('WorktreePort 真实 Git 仓系统边界', () => {
  test('单仓：create → 冲突拒绝 → 协作占坑拦 leave → leave → switch → 脏检拒绝 remove → 外部删后 reconcile 回落', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'magic-wt-single-'))
    const repoDir = join(sandbox, 'magic-code')
    const magicBase = join(sandbox, 'magic-home')
    const extWt = join(sandbox, 'ext-hotfix')
    try {
      await initRepo(repoDir, { 'README.md': 'main\n' })
      const realRepo = realpathSync(repoDir)
      const store = createMemoryWorktreeStore()
      let clock = 1_000
      let busyCollabs: readonly string[] = []
      let bgCheckRuns: readonly { readonly id: string; readonly command: string }[] = []

      const port = createWorktreePort({
        magicBase,
        store,
        now: () => (clock += 10),
        activeCollaboratorCheck: workRoot => (workRoot === 's1' ? busyCollabs : []),
        runningBackgroundCheck: () => bgCheckRuns,
      })

      const created = await port.create({ session: 's1', primaryRoot: realRepo, workRoot: 's1', branch: 'feat/work-graph-goal' })
      expect(created.ok).toBe(true)
      const wtPath = created.activeRoot!
      expect(wtPath).toContain(join(realpathSync(magicBase), 'worktrees'))
      expect(wtPath).toMatch(/feat-work-graph-goal$/)
      expect(created.git?.isWorktree).toBe(true)
      expect(created.git?.branch).toBe('feat/work-graph-goal')
      expect(store.getSessionActiveWorktree('s1')).toBe(created.worktree!.id)

      const dupCreate = await port.create({ session: 's2', primaryRoot: realRepo, workRoot: 's2', branch: 'feat/work-graph-goal' })
      expect(dupCreate.ok).toBe(false)
      expect(dupCreate.error).toContain('worktree(action: "switch")')

      const missSwitch = await port.switchTo({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: 'nonexistent-branch' })
      expect(missSwitch.ok).toBe(false)
      expect(missSwitch.error).toContain('worktree(action: "create")')

      const conflictSwitch = await port.switchTo({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat-work-graph-goal' })
      expect(conflictSwitch.ok).toBe(false)
      expect(conflictSwitch.error).toContain('占用')

      busyCollabs = ['worker-1']
      const guardedLeave = await port.leave({ session: 's1', primaryRoot: realRepo, workRoot: 's1' })
      expect(guardedLeave.ok).toBe(false)
      expect(guardedLeave.error).toContain('worker-1')
      busyCollabs = []

      const left = await port.leave({ session: 's1', primaryRoot: realRepo, workRoot: 's1' })
      expect(left.ok).toBe(true)
      expect(left.activeRoot).toBe(realRepo)
      expect(store.getSessionActiveWorktree('s1')).toBeNull()

      const s2Switched = await port.switchTo({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat/work-graph-goal' })
      expect(s2Switched.ok).toBe(true)

      writeFileSync(join(wtPath, 'dirty.txt'), 'uncommitted')
      const dirtyRm = await port.remove({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat-work-graph-goal' })
      expect(dirtyRm.ok).toBe(false)
      expect(dirtyRm.error).toContain('dirty.txt')

      rmSync(join(wtPath, 'dirty.txt'))
      bgCheckRuns = [{ id: 'bg-dup', command: 'tail -f app.log' }]
      const bgBlockedRm = await port.remove({
        session: 's2',
        primaryRoot: realRepo,
        workRoot: 's2',
        target: 'feat-work-graph-goal',
        runningBackgrounds: [
          { id: 'bg-other', command: 'sleep 30', cwd: realRepo },
          { id: 'bg-sibling', command: 'sleep 30', cwd: `${wtPath}-sibling` },
          { id: 'bg-dup', command: 'tail -f dup.log', cwd: wtPath },
          { id: 'bg-sub', command: 'bun run watch', cwd: join(wtPath, 'packages/app') },
        ],
      })
      expect(bgBlockedRm.ok).toBe(false)
      expect(bgBlockedRm.error).toContain('bg-dup: tail -f app.log')
      expect(bgBlockedRm.error).toContain('bg-sub: bun run watch')
      expect(bgBlockedRm.error).not.toContain('bg-other')
      expect(bgBlockedRm.error).not.toContain('bg-sibling')
      expect(bgBlockedRm.error).not.toContain('dup.log')
      bgCheckRuns = []

      const bgDir = mkdtempSync(join(tmpdir(), 'magic-wt-bg-'))
      try {
        const workspace = createWorkspaceService({ roots: [realRepo] })
        const sandbox = createSandbox({ workspace })
        const runs = createBackgroundRuns({ dir: bgDir, workspace })
        sandbox.setActiveRoot?.(wtPath)

        const adopted = await sandbox.exec('sleep 30', {
          timeoutMs: 80,
          onTimeout: 'background',
          adopt: (run) => runs.adopt(run),
        })
        if (adopted.ok || adopted.reason !== 'timeout' || !('background' in adopted) || !adopted.background) {
          throw new Error('应当超时转后台')
        }
        try {
          const running = runs.running()
          expect(running).toHaveLength(1)
          expect(running[0]?.cwd).toBe(wtPath)

          const liveAdoptBlocked = await port.remove({
            session: 's2',
            primaryRoot: realRepo,
            workRoot: 's2',
            target: 'feat-work-graph-goal',
            runningBackgrounds: running.flatMap((one) =>
              one.cwd === undefined ? [] : [{ id: one.id, command: one.command, cwd: one.cwd }],
            ),
          })
          expect(liveAdoptBlocked.ok).toBe(false)
          expect(liveAdoptBlocked.error).toContain(`${adopted.background.id}: sleep 30`)
        } finally {
          await runs.stop(adopted.background.id)
        }
      } finally {
        rmSync(bgDir, { recursive: true, force: true })
      }

      const cleanRm = await port.remove({
        session: 's2',
        primaryRoot: realRepo,
        workRoot: 's2',
        target: 'feat-work-graph-goal',
        runningBackgrounds: [
          { id: 'bg-other', command: 'sleep 30', cwd: realRepo },
          { id: 'bg-sibling', command: 'sleep 30', cwd: `${wtPath}-sibling` },
        ],
      })
      expect(cleanRm.ok).toBe(true)
      expect(cleanRm.activeRoot).toBe(realRepo)
      expect(existsSync(wtPath)).toBe(false)
      expect(store.getSessionActiveWorktree('s2')).toBeNull()

      await git(realRepo, ['worktree', 'add', '-b', 'hotfix/ext', extWt, 'HEAD'])
      const listed = await port.list({ session: 's1', primaryRoot: realRepo, activeRoot: realRepo })
      const extView = listed.worktrees.find(w => w.branch === 'hotfix/ext')
      expect(extView?.managed).toBe(false)
      expect((await port.switchTo({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })).ok).toBe(true)

      const denyExtRm = await port.remove({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })
      expect(denyExtRm.ok).toBe(false)
      expect(denyExtRm.error).toContain('forceExternal')

      rmSync(extWt, { recursive: true, force: true })
      await git(realRepo, ['worktree', 'prune'])
      const reconciled = await port.reconcileSession({ session: 's1', primaryRoot: realRepo })
      expect(reconciled.activeRoot).toBe(realRepo)
      expect(reconciled.worktreeId).toBeNull()
      expect(reconciled.fallbackReason).toContain('已自动回到主工作区')
      expect(store.getSessionActiveWorktree('s1')).toBeNull()
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  test('多仓父目录与含本地 file:// Submodule 仓全生命周期闭环', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'magic-wt-sub-'))
    const parentRoot = join(sandbox, 'workspace')
    const subInitSrc = join(sandbox, 'sub-init-src')
    const subUninitSrc = join(sandbox, 'sub-uninit-src')
    const mainRepo = join(parentRoot, 'app-repo')
    const otherRepo = join(parentRoot, 'docs-repo')
    const magicBase = join(sandbox, 'magic-home')

    const prevHome = process.env['HOME']
    const prevGlobal = process.env['GIT_CONFIG_GLOBAL']
    const fakeHome = join(sandbox, 'git-home')
    mkdirSync(fakeHome, { recursive: true })
    const gitConfig = join(fakeHome, '.gitconfig')
    writeFileSync(gitConfig, '[protocol "file"]\n\tallow = always\n')
    process.env['GIT_CONFIG_GLOBAL'] = gitConfig
    process.env['HOME'] = fakeHome

    try {
      await initRepo(subInitSrc, { 'lib.txt': 'v1\n' })
      await initRepo(subUninitSrc, { 'opt.txt': 'opt\n' })
      await initRepo(otherRepo, { 'doc.md': '# doc\n' })

      mkdirSync(mainRepo, { recursive: true })
      await git(mainRepo, ['init', '-b', 'main'])
      await git(mainRepo, ['config', 'user.email', 'test@magic.local'])
      await git(mainRepo, ['config', 'user.name', 'Magic Test'])
      writeFileSync(join(mainRepo, 'index.ts'), 'export const app = 1\n')
      await git(mainRepo, ['add', 'index.ts'])
      await git(mainRepo, ['commit', '-m', 'init main'])
      await git(mainRepo, ['submodule', 'add', `file://${realpathSync(subInitSrc)}`, 'vendor/sub-init'])
      await git(mainRepo, ['submodule', 'add', `file://${realpathSync(subUninitSrc)}`, 'vendor/sub-uninit'])
      await git(mainRepo, ['commit', '-m', 'add submodules'])
      await git(mainRepo, ['submodule', 'deinit', '-f', 'vendor/sub-uninit'])

      const realParent = realpathSync(parentRoot)
      const port = createWorktreePort({ magicBase, store: createMemoryWorktreeStore() })

      const listed = await port.list({ session: 's-multi', primaryRoot: realParent, activeRoot: realParent })
      expect(listed.multiRepo).toBe(true)
      expect(listed.repos.map(r => r.repoName)).toEqual(['app-repo', 'docs-repo'])

      const noRepo = await port.create({ session: 's-multi', primaryRoot: realParent, workRoot: 's-multi', branch: 'feat/sub' })
      expect(noRepo.ok).toBe(false)
      expect(noRepo.error).toContain('app-repo')
      expect(noRepo.error).toContain('docs-repo')

      const created = await port.create({ session: 's-multi', primaryRoot: realParent, workRoot: 's-multi', repo: 'app-repo', branch: 'feat/sub' })
      expect(created.ok).toBe(true)
      const wtPath = created.activeRoot!
      expect(wtPath).toMatch(/app-repo-feat-sub$/)
      expect(created.submodules?.initialized).toEqual(['vendor/sub-init'])
      expect(created.submodules?.failed).toEqual([])
      expect(existsSync(join(wtPath, 'vendor/sub-init/lib.txt'))).toBe(true)
      expect(existsSync(join(wtPath, 'vendor/sub-uninit/opt.txt'))).toBe(false)

      const subGit = readGitContext(join(wtPath, 'vendor/sub-init'))
      expect(subGit?.isSubmodule).toBe(true)
      expect(subGit?.isWorktree).toBe(false)
      const inspectedSub = await inspectRepo(join(wtPath, 'vendor/sub-init'))
      expect(existsSync(join(inspectedSub.commonDir, 'objects/info/alternates'))).toBe(false)

      const wtSubDir = join(wtPath, 'vendor/sub-init')
      writeFileSync(join(wtSubDir, 'uncommitted-sub.txt'), 'dirty\n')
      const dirtySubRm = await port.remove({ session: 's-multi', primaryRoot: realParent, workRoot: 's-multi', target: created.worktree!.alias })
      expect(dirtySubRm.ok).toBe(false)
      expect(dirtySubRm.error).toContain('vendor/sub-init')

      await git(wtSubDir, ['config', 'user.email', 'test@magic.local'])
      await git(wtSubDir, ['config', 'user.name', 'Magic Test'])
      await git(wtSubDir, ['add', 'uncommitted-sub.txt'])
      await git(wtSubDir, ['commit', '-m', 'advance sub commit'])

      const cleanWithGitlinkDiffRm = await port.remove({ session: 's-multi', primaryRoot: realParent, workRoot: 's-multi', target: created.worktree!.alias })
      if (!cleanWithGitlinkDiffRm.ok) throw new Error(cleanWithGitlinkDiffRm.error)
      expect(cleanWithGitlinkDiffRm.ok).toBe(true)
      expect(existsSync(wtPath)).toBe(false)
      expect(cleanWithGitlinkDiffRm.activeRoot).toBe(realParent)
    } finally {
      if (prevHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = prevHome
      if (prevGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL']
      else process.env['GIT_CONFIG_GLOBAL'] = prevGlobal
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  test('gitCreateWorktree 拒绝前导 - 分支/基线；create() 在 DB 事务失败时回滚删掉新建磁盘 worktree', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'magic-wt-rb-'))
    const repoDir = join(sandbox, 'repo')
    const magicBase = join(sandbox, 'magic-home')
    try {
      await initRepo(repoDir, { 'README.md': 'init\n' })
      const realRepo = realpathSync(repoDir)

      const badBranch = await gitCreateWorktree({
        mainRoot: realRepo,
        targetPath: join(sandbox, 'wt-bad-branch'),
        branch: '--detach',
      })
      expect(badBranch.ok).toBe(false)
      expect(badBranch.error).toContain('不能以 "-" 开头')

      const badBase = await gitCreateWorktree({
        mainRoot: realRepo,
        targetPath: join(sandbox, 'wt-bad-base'),
        branch: 'feat/ok',
        base: '--orphan',
      })
      expect(badBase.ok).toBe(false)
      expect(badBase.error).toContain('不能以 "-" 开头')

      const backing = createMemoryWorktreeStore()
      let failUpsert = false
      const flakyStore: WorktreeStore = {
        ...backing,
        upsertWorktree(record) {
          if (failUpsert) throw new Error('simulated sqlite failure')
          return backing.upsertWorktree(record)
        },
      }
      const port = createWorktreePort({ magicBase, store: flakyStore })
      failUpsert = true
      await expect(
        port.create({ session: 's-rb', primaryRoot: realRepo, workRoot: 's-rb', branch: 'feat/rollback', alias: 'rb' }),
      ).rejects.toThrow('simulated sqlite failure')
      const wtList = await git(realRepo, ['worktree', 'list', '--porcelain'])
      expect(wtList).not.toContain('feat/rollback')
      expect(wtList).not.toContain('/rb')
      expect(backing.getWorktreeByAlias(backing.getProjectByRoot(realRepo)!.id, 'rb')).toBeUndefined()
      expect(existsSync(join(realpathSync(magicBase), 'worktrees', backing.getProjectByRoot(realRepo)!.id, 'rb'))).toBe(false)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
