import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutorToManager, KernelEvent, ManagerToExecutor } from '@magic/protocol'
import { resolveMagicHome } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { DEFAULT_CODING_INJECTION } from './support.ts'
import { connectApp, connectManager, runPathsOf, type Link } from '@magic/tui'
import { startManager, type ExecutorSpawn } from '@magic/engine'
import { createWorktreePort } from '@magic/coding'
import { createShell } from '@magic/tui'
import { clientTransport, terminalOptions } from '../src/run/terminal.ts'
import { localLinks } from './executor-test-channel.ts'
import { cliGround, fakeApp, waitFor } from './resident-cli-fixture.ts'

async function git(cwd: string, args: readonly string[]): Promise<string> {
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
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${stderr || stdout}`)
  }
  return stdout.trim()
}

async function initRepo(dir: string, branch = 'main'): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', branch])
  await git(dir, ['config', 'user.email', 'test@magic.local'])
  await git(dir, ['config', 'user.name', 'Magic Test'])
  writeFileSync(join(dir, 'README.md'), `${branch}\n`)
  await git(dir, ['add', 'README.md'])
  await git(dir, ['commit', '-m', 'init'])
}

describe('U141 · Git 状态与工作区元信息收归工作侧控制面读面', () => {
  test('客户端 terminalOptions 不触盘读取 Git，Shell 仅接收工作侧推来的 git.state', async () => {
    const g = cliGround()
    const repo = join(g.root, 'repo')
    await initRepo(repo, 'feat/client-blind')
    const server = fakeApp(g)
    g.publish()
    try {
      const connected = await connectApp({ home: g.home, env: {} })
      const options = await terminalOptions({
        client: connected.client,
        magic: connected.magic,
      })

      expect(options.gitState).toBeUndefined()
      expect('readGit' in options).toBe(false)

      const shell = createShell(options.transport, options)
      expect(shell.getView().gitState).toBeNull()

      server.links[0]!.send({
        t: 'ev',
        gen: null,
        event: {
          id: 0,
          turn: null,
          at: Date.now(),
          session: '',
          kind: 'git.state',
          data: {
            primaryRoot: repo,
            activeRoot: repo,
            primaryIsGit: true,
            git: {
              root: repo,
              worktreeRoot: repo,
              commonDir: join(repo, '.git'),
              repoName: 'repo',
              branch: 'feat/client-blind',
              isWorktree: false,
              isSubmodule: false,
            },
          },
        },
      })
      await waitFor(() => shell.getView().gitState?.git?.branch === 'feat/client-blind')
      expect(shell.getView().gitState?.primaryRoot).toBe(repo)

      shell.dispose()
      connected.client.close()
    } finally {
      server.close()
      g.close()
    }
  })

  test('工作侧在 connect / session.open / session.new / git.refresh / worktree.leave 时推 git.state', async () => {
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
      await initRepo(repo, 'main')

      // 预建一个带 worktree 的历史会话 s-wt，供 session.open 与 worktree.leave 验收
      const store = createRecordsStore({ dataDir: magic.base, workspace: [repo] })
      let wtPath = ''
      try {
        store.createSession('s-wt', 100)
        store.anchorSessionWorkspace('s-wt', [repo])
        const wtPort = createWorktreePort({ magicBase: magic.base, store: store.worktrees })
        const created = await wtPort.create({
          session: 's-wt',
          primaryRoot: repo,
          workRoot: 's-wt',
          branch: 'feat/wt-active',
        })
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
              onExit(callback) {
                end = callback
              },
              cancel() {
                end('测试结束')
              },
            }
          },
        },
      })
      if (started.role !== 'manager') throw new Error('Manager 启动失败')
      const manager = started.manager

      const client = await connectManager(paths.socket, { cwd: repo, label: 'tui' })
      if (client === undefined) throw new Error('连接 Manager 失败')

      const events: KernelEvent[] = []
      const shell = createShell(clientTransport(client), { magicBase: magic.base })
      const off = clientTransport(client).subscribe(ev => events.push(ev))
      const gitEvents = () => events.filter((e): e is Extract<KernelEvent, { kind: 'git.state' }> => e.kind === 'git.state')

      try {
        // 1) 刚连接 hello 即由工作侧推初始 git.state（main）
        await waitFor(() => gitEvents().length >= 1)
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: repo,
          primaryIsGit: true,
          git: { branch: 'main', isWorktree: false },
        })
        await waitFor(() => shell.getView().gitState?.git?.branch === 'main')

        // 2) 未绑定执行者时，切分支 + git.refresh 由工作侧现读推新分支
        await git(repo, ['checkout', '-b', 'feat/control-plane'])
        const countBeforeRefresh = gitEvents().length
        client.send({ type: 'git.refresh' })
        await waitFor(() => gitEvents().length > countBeforeRefresh)
        expect(gitEvents().at(-1)?.data.git?.branch).toBe('feat/control-plane')
        await waitFor(() => shell.getView().gitState?.git?.branch === 'feat/control-plane')

        // 3) session.open 切换到带 worktree 的历史会话：推该会话 activeRoot=worktree 分支
        const countBeforeOpen = gitEvents().length
        client.send({ type: 'session.open', session: 's-wt' })
        await waitFor(() => gitEvents().length > countBeforeOpen && gitEvents().at(-1)?.session === 's-wt')
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: wtPath,
          git: { branch: 'feat/wt-active', isWorktree: true },
        })

        // 4) worktree.leave 退回主工作区：推送回退后的主工作区 git.state
        const countBeforeLeave = gitEvents().length
        client.send({ type: 'worktree.leave', session: 's-wt' })
        await waitFor(() => gitEvents().length > countBeforeLeave)
        expect(gitEvents().at(-1)?.data).toMatchObject({
          primaryRoot: repo,
          activeRoot: repo,
          git: { branch: 'feat/control-plane', isWorktree: false },
        })

        // 5) session.new 回到空白态：再推当前工作区 git.state
        const countBeforeNew = gitEvents().length
        client.send({ type: 'session.new' })
        await waitFor(() => gitEvents().length > countBeforeNew && gitEvents().at(-1)?.session === '')
        expect(gitEvents().at(-1)?.data.git?.branch).toBe('feat/control-plane')
      } finally {
        off()
        shell.dispose()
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
