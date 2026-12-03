import { describe, expect, test } from 'bun:test'
import { createShell } from '../src/shell.ts'
import { resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { event } from './events.ts'
import { createSpyTransport } from './fakes.ts'
import { createStage } from './screen.ts'

describe('/wt 与 /wt leave 命令', () => {
  test('/wt 发送 worktree.list 并打开 WorktreeOverlay（Enter 复制路径）；/wt leave 发送 worktree.leave', async () => {
    const spy = createSpyTransport()
    const copied: string[] = []
    const shell = createShell(spy.transport, {
      magicBase: '/test/.magic',
      copyText: async (text) => { copied.push(text) },
    })
    spy.emit(event('session.state', {
      active: 's1',
      sessions: [{ id: 's1', title: '测试', at: 1, archived: false }],
    }))

    shell.key({ kind: 'paste', text: '/wt' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(cmd => cmd.type === 'worktree.list')).toBe(true)
    expect(resolveActiveOverlay(shell.getView())?.kind).toBe('loading')

    spy.emit(event('worktree.catalog', {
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
    }))

    const active = resolveActiveOverlay(shell.getView())
    expect(active?.kind).toBe('worktree')
    if (active?.kind === 'worktree') {
      expect(active.worktrees.map((one) => one.name)).toEqual(['magic-code/feat-a', 'magic-code/ext-fix'])
      expect(active.selectedIndex).toBe(0)
    }

    shell.key({ kind: 'enter' })
    await Promise.resolve()
    expect(copied).toEqual(['/magic/worktrees/magic-123/feat-a'])

    shell.key({ kind: 'escape' })
    expect(shell.getView().dock.kind).toBe('input')

    shell.key({ kind: 'paste', text: '/wt leave' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(cmd => cmd.type === 'worktree.leave' && cmd.session === 's1')).toBe(true)

    spy.emit(event('worktree.catalog', {
      primaryRoot: '/ws/magic',
      activeRoot: '/ws/magic',
      projectName: 'magic',
      multiRepo: false,
      repos: [],
      worktrees: [],
      note: '已退出 worktree，当前活跃目录已回到主工作区：/ws/magic',
    }))
    const receipt = shell.getView().settled.at(-1)
    expect(receipt?.kind).toBe('receipt')
    if (receipt?.kind === 'receipt') {
      expect(receipt.text).toContain('已退出 worktree')
    }
    shell.dispose()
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
