/**
 * WorktreePort + Git CLI + Submodule 全生命周期真实临时 Git 仓集成测试（§10.2 切片 3 验收）。
 *
 * 全程使用独立临时目录，允许局部 `protocol.file.allow=always` 的临时 gitconfig，绝不触碰真实 `~/.magic` 或本仓库。
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRecordsStore } from '@magic/data'
import { createWorktreePort, inspectRepo, readGitContext } from '@magic/resources'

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

describe('WorktreePort 真实 Git 仓集成闭环', () => {
  test('单仓：create（/ 分支扁平路径、不静默复用）→ switch（不静默新建）→ leave → 脏检拒绝 → remove → /resume 对账回落', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'magic-wt-single-'))
    const repoDir = join(sandbox, 'magic-code')
    const magicBase = join(sandbox, 'magic-home')
    const extWt = join(sandbox, 'ext-hotfix')
    try {
      await initRepo(repoDir, { 'README.md': 'main\n' })
      const realRepo = realpathSync(repoDir)
      const store = createRecordsStore({ dataDir: magicBase, workspace: [realRepo] })
      try {
        store.createSession('s1', 100)
        store.anchorSessionWorkspace('s1', [realRepo])
        store.createSession('s2', 101)
        store.anchorSessionWorkspace('s2', [realRepo])

        let clock = 1_000
        let busyCollabs: readonly string[] = []
        const port = createWorktreePort({
          magicBase,
          store: store.worktrees,
          now: () => (clock += 10),
          activeCollaboratorCheck: workRoot => (workRoot === 's1' ? busyCollabs : []),
        })

        // 1. 新建 feat/work-graph-goal -> 扁平路径 <magicBase>/worktrees/<projectId>/feat-work-graph-goal
        const created = await port.create({
          session: 's1',
          primaryRoot: realRepo,
          workRoot: 's1',
          branch: 'feat/work-graph-goal',
        })
        expect(created.ok).toBe(true)
        const wtPath = created.activeRoot!
        expect(wtPath).toContain(join(realpathSync(magicBase), 'worktrees'))
        expect(wtPath).toMatch(/feat-work-graph-goal$/)
        expect(created.git?.isWorktree).toBe(true)
        expect(created.git?.branch).toBe('feat/work-graph-goal')
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBe(created.worktree!.id)

        // 2. create 遇已检出分支不静默复用
        const dupCreate = await port.create({
          session: 's2',
          primaryRoot: realRepo,
          workRoot: 's2',
          branch: 'feat/work-graph-goal',
        })
        expect(dupCreate.ok).toBe(false)
        expect(dupCreate.error).toContain('worktree(action: "switch")')

        // 3. switch 遇不存在目标不静默新建
        const missSwitch = await port.switchTo({
          session: 's1',
          primaryRoot: realRepo,
          workRoot: 's1',
          target: 'nonexistent-branch',
        })
        expect(missSwitch.ok).toBe(false)
        expect(missSwitch.error).toContain('worktree(action: "create")')

        // 4. s2 尝试切入被 s1 占用的 worktree 被拒
        const conflictSwitch = await port.switchTo({
          session: 's2',
          primaryRoot: realRepo,
          workRoot: 's2',
          target: 'feat-work-graph-goal',
        })
        expect(conflictSwitch.ok).toBe(false)
        expect(conflictSwitch.error).toContain('占用')

        // 5. 同 workRoot 协作安全阀：存在在途/未交付协作成员时拦截切换与离开
        busyCollabs = ['worker-1']
        const guardedLeave = await port.leave({ session: 's1', primaryRoot: realRepo, workRoot: 's1' })
        expect(guardedLeave.ok).toBe(false)
        expect(guardedLeave.error).toContain('worker-1')
        busyCollabs = []

        // 6. 离开回到 Primary 后 s2 可切入并持有占用权
        const left = await port.leave({ session: 's1', primaryRoot: realRepo, workRoot: 's1' })
        expect(left.ok).toBe(true)
        expect(left.activeRoot).toBe(realRepo)
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBeNull()

        const s2Switched = await port.switchTo({
          session: 's2',
          primaryRoot: realRepo,
          workRoot: 's2',
          target: 'feat/work-graph-goal',
        })
        expect(s2Switched.ok).toBe(true)

        // 7. 未提交文件拦截 remove；清理后成功 remove 且回到 Primary
        writeFileSync(join(wtPath, 'dirty.txt'), 'uncommitted')
        const dirtyRm = await port.remove({
          session: 's2',
          primaryRoot: realRepo,
          workRoot: 's2',
          target: 'feat-work-graph-goal',
        })
        expect(dirtyRm.ok).toBe(false)
        expect(dirtyRm.error).toContain('dirty.txt')

        rmSync(join(wtPath, 'dirty.txt'))
        const cleanRm = await port.remove({
          session: 's2',
          primaryRoot: realRepo,
          workRoot: 's2',
          target: 'feat-work-graph-goal',
        })
        expect(cleanRm.ok).toBe(true)
        expect(cleanRm.activeRoot).toBe(realRepo)
        expect(existsSync(wtPath)).toBe(false)
        expect(store.worktrees.getSessionActiveWorktree('s2')).toBeNull()

        // 8. 外部手工创建 worktree：可发现并切入，默认禁止无 forceExternal 删除；被外部手动删后 /resume 平滑回落
        await git(realRepo, ['worktree', 'add', '-b', 'hotfix/ext', extWt, 'HEAD'])
        const listed = await port.list({ session: 's1', primaryRoot: realRepo, activeRoot: realRepo })
        const extView = listed.worktrees.find(w => w.branch === 'hotfix/ext')
        expect(extView?.managed).toBe(false)

        const swExt = await port.switchTo({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })
        expect(swExt.ok).toBe(true)

        const denyExtRm = await port.remove({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })
        expect(denyExtRm.ok).toBe(false)
        expect(denyExtRm.error).toContain('forceExternal')

        rmSync(extWt, { recursive: true, force: true })
        await git(realRepo, ['worktree', 'prune'])
        const reconciled = await port.reconcileSession({ session: 's1', primaryRoot: realRepo })
        expect(reconciled.activeRoot).toBe(realRepo)
        expect(reconciled.worktreeId).toBeNull()
        expect(reconciled.fallbackReason).toContain('已自动回到主工作区')
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBeNull()
      } finally {
        store.close()
      }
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
      const store = createRecordsStore({ dataDir: magicBase, workspace: [realParent] })
      try {
        store.createSession('s-multi', 100)
        store.anchorSessionWorkspace('s-multi', [realParent])
        const port = createWorktreePort({ magicBase, store: store.worktrees })

        // 1. 多仓父目录只扫一层两个仓库，不把 submodule 拆成候选仓；未传 repo 时拒绝猜测
        const listed = await port.list({ session: 's-multi', primaryRoot: realParent, activeRoot: realParent })
        expect(listed.multiRepo).toBe(true)
        expect(listed.repos.map(r => r.repoName)).toEqual(['app-repo', 'docs-repo'])

        const noRepo = await port.create({
          session: 's-multi',
          primaryRoot: realParent,
          workRoot: 's-multi',
          branch: 'feat/sub',
        })
        expect(noRepo.ok).toBe(false)
        expect(noRepo.error).toContain('app-repo')
        expect(noRepo.error).toContain('docs-repo')

        // 2. 传 repo: 'app-repo' 创建 worktree：仅同步初始化主树已初始化的 vendor/sub-init，跳过 vendor/sub-uninit
        const created = await port.create({
          session: 's-multi',
          primaryRoot: realParent,
          workRoot: 's-multi',
          repo: 'app-repo',
          branch: 'feat/sub',
        })
        expect(created.ok).toBe(true)
        const wtPath = created.activeRoot!
        expect(wtPath).toMatch(/app-repo-feat-sub$/)
        expect(created.submodules?.initialized).toEqual(['vendor/sub-init'])
        expect(created.submodules?.failed).toEqual([])
        expect(existsSync(join(wtPath, 'vendor/sub-init/lib.txt'))).toBe(true)
        expect(existsSync(join(wtPath, 'vendor/sub-uninit/opt.txt'))).toBe(false)

        // 3. 验证 --dissociate 解除 alternates，且 readGitContext 对 submodule 严格识别为 isSubmodule: true
        const subGit = readGitContext(join(wtPath, 'vendor/sub-init'))
        expect(subGit?.isSubmodule).toBe(true)
        expect(subGit?.isWorktree).toBe(false)
        const inspectedSub = await inspectRepo(join(wtPath, 'vendor/sub-init'))
        const alternatesFile = join(inspectedSub.commonDir, 'objects/info/alternates')
        expect(existsSync(alternatesFile)).toBe(false)

        // 4. 在 submodule 内产生未提交修改 ⇒ 拒绝 remove 并点名 vendor/sub-init
        const wtSubDir = join(wtPath, 'vendor/sub-init')
        writeFileSync(join(wtSubDir, 'uncommitted-sub.txt'), 'dirty\n')
        const dirtySubRm = await port.remove({
          session: 's-multi',
          primaryRoot: realParent,
          workRoot: 's-multi',
          target: created.worktree!.alias,
        })
        expect(dirtySubRm.ok).toBe(false)
        expect(dirtySubRm.error).toContain('vendor/sub-init')

        // 5. submodule 内部提交新 commit 后保持干净（仅主树 submodule gitlink 索引差异）⇒ 不阻断 remove，先 deinit 再删树成功！
        await git(wtSubDir, ['config', 'user.email', 'test@magic.local'])
        await git(wtSubDir, ['config', 'user.name', 'Magic Test'])
        await git(wtSubDir, ['add', 'uncommitted-sub.txt'])
        await git(wtSubDir, ['commit', '-m', 'advance sub commit'])

        const cleanWithGitlinkDiffRm = await port.remove({
          session: 's-multi',
          primaryRoot: realParent,
          workRoot: 's-multi',
          target: created.worktree!.alias,
        })
        if (!cleanWithGitlinkDiffRm.ok) throw new Error(cleanWithGitlinkDiffRm.error)
        expect(cleanWithGitlinkDiffRm.ok).toBe(true)
        expect(existsSync(wtPath)).toBe(false)
        expect(cleanWithGitlinkDiffRm.activeRoot).toBe(realParent)
      } finally {
        store.close()
      }
    } finally {
      if (prevHome === undefined) delete process.env['HOME']
      else process.env['HOME'] = prevHome
      if (prevGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL']
      else process.env['GIT_CONFIG_GLOBAL'] = prevGlobal
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
