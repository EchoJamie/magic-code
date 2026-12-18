import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorktreePort, inspectRepo, readGitContext } from '@magic/coding'
import {
  createRecordsStore,
  runPathsOf,
  startManager,
  type ExecutorSpawn,
  type Link,
} from '@magic/engine'
import { resolveMagicHome, type ExecutorToManager, type KernelEvent, type ManagerToExecutor } from '@magic/protocol'
import { connectHeadlessManager, localLinks } from './support/runtime.ts'
import { DEFAULT_CODING_INJECTION } from './support/stage.ts'

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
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
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${stderr || stdout}`)
  return stdout.trim()
}

async function initRepo(dir: string, files: Record<string, string> = { 'README.md': 'main\n' }, branch = 'main'): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await runGit(dir, ['init', '-b', branch])
  await runGit(dir, ['config', 'user.email', 'test@magic.local'])
  await runGit(dir, ['config', 'user.name', 'Magic Test'])
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, content)
  }
  await runGit(dir, ['add', '-A'])
  await runGit(dir, ['commit', '-m', 'init'])
}

async function waitUntil(probe: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !probe()) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if (!probe()) throw new Error('等待事件超时')
}

describe('WorktreePort 真实 Git 仓闭环', () => {
  test('单仓：create → switch → leave → 脏检拒绝 → remove → reconcile 回落', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'magic-wt-single-'))
    const repoDir = join(sandbox, 'magic-code')
    const magicBase = join(sandbox, 'magic-home')
    const extWt = join(sandbox, 'ext-hotfix')
    try {
      await initRepo(repoDir)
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

        const created = await port.create({ session: 's1', primaryRoot: realRepo, workRoot: 's1', branch: 'feat/work-graph-goal' })
        expect(created.ok).toBe(true)
        const wtPath = created.activeRoot!
        expect(wtPath).toContain(join(realpathSync(magicBase), 'worktrees'))
        expect(wtPath).toMatch(/feat-work-graph-goal$/)
        expect(created.git?.isWorktree).toBe(true)
        expect(created.git?.branch).toBe('feat/work-graph-goal')
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBe(created.worktree!.id)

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
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBeNull()

        const s2Switched = await port.switchTo({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat/work-graph-goal' })
        expect(s2Switched.ok).toBe(true)

        writeFileSync(join(wtPath, 'dirty.txt'), 'uncommitted')
        const dirtyRm = await port.remove({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat-work-graph-goal' })
        expect(dirtyRm.ok).toBe(false)
        expect(dirtyRm.error).toContain('dirty.txt')

        rmSync(join(wtPath, 'dirty.txt'))
        const cleanRm = await port.remove({ session: 's2', primaryRoot: realRepo, workRoot: 's2', target: 'feat-work-graph-goal' })
        expect(cleanRm.ok).toBe(true)
        expect(cleanRm.activeRoot).toBe(realRepo)
        expect(existsSync(wtPath)).toBe(false)
        expect(store.worktrees.getSessionActiveWorktree('s2')).toBeNull()

        await runGit(realRepo, ['worktree', 'add', '-b', 'hotfix/ext', extWt, 'HEAD'])
        const listed = await port.list({ session: 's1', primaryRoot: realRepo, activeRoot: realRepo })
        const extView = listed.worktrees.find(w => w.branch === 'hotfix/ext')
        expect(extView?.managed).toBe(false)

        const swExt = await port.switchTo({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })
        expect(swExt.ok).toBe(true)

        const denyExtRm = await port.remove({ session: 's1', primaryRoot: realRepo, workRoot: 's1', target: extView!.alias })
        expect(denyExtRm.ok).toBe(false)
        expect(denyExtRm.error).toContain('forceExternal')

        rmSync(extWt, { recursive: true, force: true })
        await runGit(realRepo, ['worktree', 'prune'])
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

  test('多仓父目录与含本地 file:// Submodule 仓闭环', async () => {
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
      await initRepo(mainRepo, { 'index.ts': 'export const app = 1\n' })
      await runGit(mainRepo, ['submodule', 'add', `file://${realpathSync(subInitSrc)}`, 'vendor/sub-init'])
      await runGit(mainRepo, ['submodule', 'add', `file://${realpathSync(subUninitSrc)}`, 'vendor/sub-uninit'])
      await runGit(mainRepo, ['commit', '-m', 'add submodules'])
      await runGit(mainRepo, ['submodule', 'deinit', '-f', 'vendor/sub-uninit'])

      const realParent = realpathSync(parentRoot)
      const store = createRecordsStore({ dataDir: magicBase, workspace: [realParent] })
      try {
        store.createSession('s-multi', 100)
        store.anchorSessionWorkspace('s-multi', [realParent])
        const port = createWorktreePort({ magicBase, store: store.worktrees })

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

        await runGit(wtSubDir, ['config', 'user.email', 'test@magic.local'])
        await runGit(wtSubDir, ['config', 'user.name', 'Magic Test'])
        await runGit(wtSubDir, ['add', 'uncommitted-sub.txt'])
        await runGit(wtSubDir, ['commit', '-m', 'advance sub commit'])

        const cleanWithGitlinkDiffRm = await port.remove({ session: 's-multi', primaryRoot: realParent, workRoot: 's-multi', target: created.worktree!.alias })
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

  test('Manager 控制面在 connect / git.refresh / session.open / worktree.leave / session.new 时推 git.state', async () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'magic-work-git-')))
    const home = join(sandbox, 'home')
    const base = join(sandbox, 'magic-home')
    const repo = join(sandbox, 'repo')
    mkdirSync(home, { recursive: true })
    mkdirSync(base, { recursive: true })
    writeFileSync(join(base, 'config.json'), JSON.stringify({ providers: {} }))

    const magic = resolveMagicHome({ HOME: home, MAGIC_HOME: base }, home)
    const paths = runPathsOf(magic, tmpdir())
    const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []

    try {
      await initRepo(repo)
      const store = createRecordsStore({ dataDir: magic.base, workspace: [repo] })
      let wtPath = ''
      try {
        store.createSession('s-wt', 100)
        store.anchorSessionWorkspace('s-wt', [repo])
        const wtPort = createWorktreePort({ magicBase: magic.base, store: store.worktrees })
        const created = await wtPort.create({ session: 's-wt', primaryRoot: repo, workRoot: 's-wt', branch: 'feat/wt-active' })
        expect(created.ok).toBe(true)
        wtPath = created.activeRoot!
      } finally {
        store.close()
      }

      const started = await startManager({
        paths,
        magic,
        coding: DEFAULT_CODING_INJECTION,
        stopGraceMs: 20,
        stopKillMs: 20,
        launch: {
          spawn(request) {
            const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
            launches.push({ request, link: agentLink })
            let end = (_reason: string) => {}
            return {
              link: managerLink,
              onExit(callback) { end = callback },
              cancel() { end('测试结束') },
            }
          },
        },
      })
      if (started.role !== 'manager') throw new Error('Manager 启动失败')
      const manager = started.manager
      const client = await connectHeadlessManager(paths.socket, { cwd: repo, label: 'headless' })
      const events: KernelEvent[] = []
      const off = client.onEvent(event => events.push(event))
      const gitEvents = () => events.filter((e): e is Extract<KernelEvent, { kind: 'git.state' }> => e.kind === 'git.state')

      try {
        await waitUntil(() => gitEvents().length >= 1)
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: repo,
          primaryIsGit: true,
          git: { branch: 'main', isWorktree: false },
        })

        await runGit(repo, ['checkout', '-b', 'feat/control-plane'])
        const countBeforeRefresh = gitEvents().length
        client.send({ type: 'git.refresh' })
        await waitUntil(() => gitEvents().length > countBeforeRefresh)
        expect(gitEvents().at(-1)?.data.git?.branch).toBe('feat/control-plane')

        const countBeforeOpen = gitEvents().length
        client.send({ type: 'session.open', session: 's-wt' })
        await waitUntil(() => gitEvents().length > countBeforeOpen && gitEvents().at(-1)?.session === 's-wt')
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: wtPath,
          git: { branch: 'feat/wt-active', isWorktree: true },
        })

        const countBeforeLeave = gitEvents().length
        client.send({ type: 'worktree.leave', session: 's-wt' })
        await waitUntil(() => gitEvents().length > countBeforeLeave)
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: repo,
          git: { branch: 'feat/control-plane', isWorktree: false },
        })

        const countBeforeNew = gitEvents().length
        client.send({ type: 'session.new' })
        await waitUntil(() => gitEvents().length > countBeforeNew && gitEvents().at(-1)?.session === '')
        expect(gitEvents().at(-1)?.data.git?.branch).toBe('feat/control-plane')
        expect(launches.every(item => item.request.session === null)).toBe(true)
      } finally {
        off()
        client.close()
        manager.stop('测试结束')
        await manager.waitUntilExit()
      }
    } finally {
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
