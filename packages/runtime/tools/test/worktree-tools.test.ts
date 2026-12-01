import { describe, expect, test } from 'bun:test'
import { WORKTREE_TOOL_NAMES, defineWorktreeTools, type WorktreeToolHost } from '../src/worktree-tools.ts'

function fakeHost(overrides: Partial<WorktreeToolHost> = {}): WorktreeToolHost {
  return {
    currentSession: () => 's1',
    list: async () => ({
      primaryRoot: '/ws/proj',
      activeRoot: '/magic/worktrees/proj-123/feat-a',
      activeWorktreeId: 'wt-1',
      multiRepo: false,
      repos: [{ repoName: 'proj', mainRoot: '/ws/proj', commonDir: '/ws/proj/.git', branch: 'main' }],
      worktrees: [
        {
          id: 'main:/ws/proj/.git',
          projectId: 'proj-123',
          repoCommonDir: '/ws/proj/.git',
          repoName: 'proj',
          alias: 'main',
          path: '/ws/proj',
          branch: 'main',
          managed: false,
          ownerWorkRoot: null,
          isMain: true,
          isCurrent: false,
        },
        {
          id: 'wt-1',
          projectId: 'proj-123',
          repoCommonDir: '/ws/proj/.git',
          repoName: 'proj',
          alias: 'feat-a',
          path: '/magic/worktrees/proj-123/feat-a',
          branch: 'feat/a',
          managed: true,
          ownerWorkRoot: 's1',
          isMain: false,
          isCurrent: true,
        },
        {
          id: 'wt-2',
          projectId: 'proj-123',
          repoCommonDir: '/ws/proj/.git',
          repoName: 'proj',
          alias: 'fix-b',
          path: '/magic/worktrees/proj-123/fix-b',
          branch: 'fix/b',
          managed: true,
          ownerWorkRoot: 's2',
          isMain: false,
          isCurrent: false,
        },
      ],
    }),
    create: async input => ({
      ok: true,
      activeRoot: '/magic/worktrees/proj-123/feat-new',
      submodules: { initialized: ['deps/a'], failed: [{ path: 'deps/b', reason: 'offline' }] },
      worktree: {
        id: 'wt-3',
        projectId: 'proj-123',
        repoCommonDir: '/ws/proj/.git',
        repoName: input.repo ?? 'proj',
        alias: input.alias ?? 'feat-new',
        path: '/magic/worktrees/proj-123/feat-new',
        branch: input.branch,
        managed: true,
        ownerWorkRoot: 's1',
        isMain: false,
        isCurrent: true,
      },
    }),
    switchTo: async () => ({
      ok: true,
      activeRoot: '/magic/worktrees/proj-123/feat-a',
      warning: '提醒：旧树有后台命令运行中',
      worktree: {
        id: 'wt-1',
        projectId: 'proj-123',
        repoCommonDir: '/ws/proj/.git',
        repoName: 'proj',
        alias: 'feat-a',
        path: '/magic/worktrees/proj-123/feat-a',
        branch: 'feat/a',
        managed: true,
        ownerWorkRoot: 's1',
        isMain: false,
        isCurrent: true,
      },
    }),
    leave: async () => ({ ok: true, activeRoot: '/ws/proj' }),
    remove: async () => ({
      ok: true,
      activeRoot: '/ws/proj',
      worktree: {
        id: 'wt-1',
        projectId: 'proj-123',
        repoCommonDir: '/ws/proj/.git',
        repoName: 'proj',
        alias: 'feat-a',
        path: '/magic/worktrees/proj-123/feat-a',
        branch: 'feat/a',
        managed: true,
        ownerWorkRoot: null,
        isMain: false,
        isCurrent: false,
      },
    }),
    ...overrides,
  }
}

const dummyCtx = {} as Parameters<ReturnType<typeof defineWorktreeTools>[number]['run']>[1]

describe('worktree-tools · 5 件内置工具', () => {
  test('全部归为 safe 且名称齐项', () => {
    const defs = defineWorktreeTools(fakeHost())
    expect(defs.map(d => d.spec.name)).toEqual([...WORKTREE_TOOL_NAMES])
    for (const def of defs) expect(def.spec.danger).toEqual({ level: 'light' })
  })

  test('worktree_list 标注 active/busy/free 与托管来源', async () => {
    const def = defineWorktreeTools(fakeHost()).find(d => d.spec.name === 'worktree_list')!
    const res = await def.run(def.prepare({}), dummyCtx)
    expect(res.ok).toBe(true)
    expect(res.output).toContain('active(当前)')
    expect(res.output).toContain('busy(占用:s2)')
    expect(res.output).toContain('free(空闲)')
  })

  test('worktree_create 参数校验与 submodule 部分失败透明汇报', async () => {
    const def = defineWorktreeTools(fakeHost()).find(d => d.spec.name === 'worktree_create')!
    expect(() => def.prepare({ branch: '   ' })).toThrow()
    const res = await def.run(def.prepare({ branch: 'feat/new' }), dummyCtx)
    expect(res.ok).toBe(true)
    expect(res.output).toContain('已新建并切入 worktree')
    expect(res.output).toContain('submodule 已同步初始化：deps/a')
    expect(res.output).toContain('deps/b: offline')
  })

  test('worktree_switch / leave / remove 错误透传与提示透传', async () => {
    const tools = defineWorktreeTools(fakeHost({
      switchTo: async () => ({ ok: false, error: '未找到对应 worktree；请改用 worktree_create' }),
    }))
    const sw = tools.find(d => d.spec.name === 'worktree_switch')!
    const swRes = await sw.run(sw.prepare({ target: 'nope' }), dummyCtx)
    expect(swRes.ok).toBe(false)
    expect(swRes.output).toContain('worktree_create')

    const lv = tools.find(d => d.spec.name === 'worktree_leave')!
    expect((await lv.run(lv.prepare({}), dummyCtx)).ok).toBe(true)

    const rm = tools.find(d => d.spec.name === 'worktree_remove')!
    expect((await rm.run(rm.prepare({ target: 'feat-a' }), dummyCtx)).ok).toBe(true)
  })
})
