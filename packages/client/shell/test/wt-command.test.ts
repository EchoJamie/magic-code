import { describe, expect, test } from 'bun:test'
import { event } from './events.ts'
import { createStage } from './screen.ts'

describe('/wt 与 /wt leave 命令', () => {
  test('/wt 发送 worktree.list 并渲染工作区与 worktree 清单；/wt leave 发送 worktree.leave', () => {
    const stage = createStage()
    stage.feed([event('session.state', {
      active: 's1',
      sessions: [{ id: 's1', title: '测试', at: 1, archived: false }],
    })])

    stage.type('/wt')
    stage.press({ kind: 'enter' })
    expect(stage.commands().some(cmd => cmd.type === 'worktree.list')).toBe(true)

    stage.feed([event('worktree.catalog', {
      requestId: 'wt-1',
      primaryRoot: '/ws/magic',
      activeRoot: '/magic/worktrees/magic-123/feat-a',
      projectName: 'magic',
      multiRepo: true,
      repos: [{ repoName: 'magic-code', mainRoot: '/ws/magic/magic-code', commonDir: '/ws/magic/magic-code/.git', branch: 'main' }],
      worktrees: [
        {
          id: 'wt-1', projectId: 'magic-123', repoCommonDir: '/ws/magic/magic-code/.git',
          repoName: 'magic-code', alias: 'feat-a', path: '/magic/worktrees/magic-123/feat-a',
          branch: 'feat/a', managed: true, ownerWorkRoot: 's1', isMain: false, isCurrent: true,
        },
        {
          id: 'wt-2', projectId: 'magic-123', repoCommonDir: '/ws/magic/magic-code/.git',
          repoName: 'magic-code', alias: 'ext-fix', path: '/ws/ext-fix',
          branch: 'fix/ext', managed: false, ownerWorkRoot: 's2', isMain: false, isCurrent: false,
        },
      ],
    })])

    const row = stage.shell.getView().settled.at(-1)
    expect(row?.kind).toBe('output')
    if (row?.kind === 'output') {
      const joined = row.lines.join('\n')
      expect(joined).toContain('项目：magic')
      expect(joined).toContain('[当前] · feat-a · feat/a')
      expect(joined).toContain('[占用: s2] · ext-fix · fix/ext')
      expect(joined).toContain('(外部)')
    }

    stage.type('/wt leave')
    stage.press({ kind: 'enter' })
    expect(stage.commands().some(cmd => cmd.type === 'worktree.leave' && cmd.session === 's1')).toBe(true)

    stage.feed([event('worktree.catalog', {
      primaryRoot: '/ws/magic',
      activeRoot: '/ws/magic',
      projectName: 'magic',
      multiRepo: false,
      repos: [],
      worktrees: [],
      note: '已退出 worktree，当前活跃目录已回到主工作区：/ws/magic',
    })])
    const receipt = stage.shell.getView().settled.at(-1)
    expect(receipt?.kind).toBe('receipt')
    if (receipt?.kind === 'receipt') {
      expect(receipt.text).toContain('已退出 worktree')
    }
  })

  test('/wt 参数错误返回用法提示', () => {
    const stage = createStage()
    stage.feed([event('session.state', {
      active: 's1',
      sessions: [{ id: 's1', title: '测试', at: 1, archived: false }],
    })])
    stage.type('/wt unknown')
    stage.press({ kind: 'enter' })
    expect(stage.commands().some(cmd => cmd.type === 'worktree.list' || cmd.type === 'worktree.leave')).toBe(false)
    const row = stage.shell.getView().settled.at(-1)
    expect(row?.kind).toBe('receipt')
    if (row?.kind === 'receipt') {
      expect(row.text).toContain('认得的用法：/wt · /wt leave')
    }
  })
})
