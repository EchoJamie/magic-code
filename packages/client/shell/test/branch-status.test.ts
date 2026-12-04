import { describe, expect, test } from 'bun:test'
import type { GitStateEventData } from '@magic/contracts'
import { branchLabelOf } from '../src/view.ts'
import { event } from './events.ts'
import { createStage } from './screen.ts'

const WIDE = { columns: 200, rows: 40 } as const

function gitState(over: Partial<GitStateEventData> = {}): GitStateEventData {
  return {
    primaryRoot: '/tmp/magic-code',
    activeRoot: '/tmp/magic-code',
    primaryIsGit: true,
    git: {
      root: '/tmp/magic-code',
      worktreeRoot: '/tmp/magic-code',
      commonDir: '/tmp/magic-code/.git',
      repoName: 'magic-code',
      branch: 'main',
      isWorktree: false,
      isSubmodule: false,
    },
    ...over,
  }
}

describe('状态栏分支展示与 /status 同源刷新', () => {
  test('branchLabelOf 覆盖主仓、detached、单仓 worktree、多仓 worktree 与 null 省掉', () => {
    expect(branchLabelOf(null)).toBeNull()
    expect(branchLabelOf(gitState({ git: null, primaryIsGit: false }))).toBeNull()
    expect(branchLabelOf(gitState())).toBe('⎇ main')
    expect(
      branchLabelOf(
        gitState({
          git: {
            root: '/tmp/magic-code',
            worktreeRoot: '/tmp/magic-code',
            commonDir: '/tmp/magic-code/.git',
            repoName: 'magic-code',
            branch: null,
            shortSha: '4e493ff',
            isWorktree: false,
            isSubmodule: false,
          },
        }),
      ),
    ).toBe('⎇ @4e493ff')
    expect(
      branchLabelOf(
        gitState({
          activeRoot: '/tmp/.magic/worktrees/p1/feat-x',
          primaryIsGit: true,
          git: {
            root: '/tmp/.magic/worktrees/p1/feat-x',
            worktreeRoot: '/tmp/.magic/worktrees/p1/feat-x',
            commonDir: '/tmp/magic-code/.git',
            repoName: 'magic-code',
            branch: 'feat/x',
            isWorktree: true,
            isSubmodule: false,
          },
        }),
      ),
    ).toBe('⑂ feat/x')
    expect(
      branchLabelOf(
        gitState({
          primaryRoot: '/tmp/magic',
          activeRoot: '/tmp/.magic/worktrees/p1/magic-code-feat-x',
          primaryIsGit: false,
          git: {
            root: '/tmp/.magic/worktrees/p1/magic-code-feat-x',
            worktreeRoot: '/tmp/.magic/worktrees/p1/magic-code-feat-x',
            commonDir: '/tmp/magic/magic-code/.git',
            repoName: 'magic-code',
            branch: 'feat/x',
            isWorktree: true,
            isSubmodule: false,
          },
        }),
      ),
    ).toBe('⑂ magic-code:feat/x')
  })

  test('TUI 状态行默认摆出 branch 格（位于 session 后），非 Git 时整格省掉，窄屏按从右往左让位', async () => {
    const stage = createStage({ gitState: gitState() })
    stage.feed([
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '分支展示测试' }] }),
      event('model.call.start', { choice: 'cantrip', model: 'MiniMax-M3', provider: 'minimax' }),
      event('model.usage', { inputTokens: 3100, outputTokens: 40 }),
    ])

    const wideLine = (await stage.screen(WIDE)).statusLine
    expect(wideLine).toContain('⎇ main')
    expect(wideLine.indexOf('分支展示测试')).toBeLessThan(wideLine.indexOf('⎇ main'))
    expect(wideLine.indexOf('⎇ main')).toBeLessThan(wideLine.indexOf('3.1k'))

    // 窄屏下：从右往左省，优先保住排在前面的 session 与 branch
    const narrowLine = (await stage.screen({ columns: 58, rows: 40 })).statusLine
    expect(narrowLine).toContain('分支展示测试')
    expect(narrowLine).toContain('⎇ main')
    expect(narrowLine).not.toContain('3.1k')

    // 收到 git.state { git: null } 后整格省掉
    stage.feed([event('git.state', gitState({ git: null, primaryIsGit: false }))])
    expect((await stage.screen(WIDE)).statusLine).not.toContain('⎇')
  })

  test('/status 开面板后不再读 git、不发 git.refresh；非 Git 目录面板照开（工作区行不依赖 git）', () => {
    let readCalls = 0
    const stage = createStage({
      workspaceRoots: ['/tmp/magic-code'],
      gitState: gitState(),
      readGit: () => {
        readCalls += 1
        return gitState({
          activeRoot: '/tmp/.magic/worktrees/p1/feat-wt',
          git: {
            root: '/tmp/.magic/worktrees/p1/feat-wt',
            worktreeRoot: '/tmp/.magic/worktrees/p1/feat-wt',
            commonDir: '/tmp/magic-code/.git',
            repoName: 'magic-code',
            branch: 'feat/wt',
            isWorktree: true,
            isSubmodule: false,
          },
        })
      },
    })
    stage.type('/status')
    stage.press({ kind: 'enter' })

    // 面板是 session info 卡（2026-12-04 定稿）——仓库/分支留在状态行，这里不再读 git。
    expect(readCalls).toBe(0)
    expect(stage.commands()).not.toContainEqual({ type: 'git.refresh' })
    const dock = stage.shell.getView().dock
    expect(dock.kind === 'picker' && dock.picker.source === 'status').toBe(true)

    // 非 Git 目录面板照开（会话名/id/工作区不依赖 git）
    const nonGit = createStage({
      workspaceRoots: ['/tmp/plain'],
      gitState: gitState({ primaryRoot: '/tmp/plain', activeRoot: '/tmp/plain', git: null, primaryIsGit: false }),
    })
    nonGit.type('/status')
    nonGit.press({ kind: 'enter' })
    const nonGitDock = nonGit.shell.getView().dock
    expect(nonGitDock.kind === 'picker' && nonGitDock.picker.source === 'status').toBe(true)
  })
})
