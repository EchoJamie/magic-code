import { describe, expect, test } from 'bun:test'
import {
  WORKTREE_TOOL_NAME,
  WORKTREE_TOOL_NAMES,
  defineWorktreeTool,
  defineWorktreeTools,
  type WorktreeToolHost,
} from '../../src/tools/worktree-tools.ts'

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

const dummyCtx = {} as Parameters<ReturnType<typeof defineWorktreeTool>['run']>[1]

describe('worktree-tools · 单工具收口与动作校检', () => {
  test('收口为单个 worktree 工具且默认归为 light（非 readOnly）', () => {
    const defs = defineWorktreeTools(fakeHost())
    expect(defs.map(d => d.spec.name)).toEqual([...WORKTREE_TOOL_NAMES])
    expect(defs[0]?.spec.name).toBe(WORKTREE_TOOL_NAME)
    expect(defs[0]?.spec.danger).toEqual({ level: 'light' })
    expect(defs[0]?.spec.readOnly).toBeUndefined()
  })

  test('action=list 标注 active/busy/free 与托管来源，并按真实 workRoot 区分本组占用与他组占用', async () => {
    const def = defineWorktreeTool(fakeHost())
    const res = await def.run(def.prepare({ action: 'list' }), dummyCtx)
    expect(res.ok).toBe(true)
    expect(res.output).toContain('active(当前)')
    expect(res.output).toContain('busy(占用:s2)')
    expect(res.output).toContain('free(空闲)')

    const groupDef = defineWorktreeTool(fakeHost({
      currentSession: () => 'worker-session',
      currentWorkRoot: () => 'collab-root',
      list: async () => ({
        primaryRoot: '/ws/proj',
        activeRoot: '/ws/proj',
        activeWorktreeId: null,
        multiRepo: false,
        repos: [{ repoName: 'proj', mainRoot: '/ws/proj', commonDir: '/ws/proj/.git', branch: 'main' }],
        worktrees: [
          {
            id: 'wt-own',
            projectId: 'proj-123',
            repoCommonDir: '/ws/proj/.git',
            repoName: 'proj',
            alias: 'own-tree',
            path: '/magic/worktrees/proj-123/own-tree',
            branch: 'feat/own',
            managed: true,
            ownerWorkRoot: 'collab-root',
            isMain: false,
            isCurrent: false,
          },
          {
            id: 'wt-other',
            projectId: 'proj-123',
            repoCommonDir: '/ws/proj/.git',
            repoName: 'proj',
            alias: 'other-tree',
            path: '/magic/worktrees/proj-123/other-tree',
            branch: 'feat/other',
            managed: true,
            ownerWorkRoot: 'other-collab',
            isMain: false,
            isCurrent: false,
          },
        ],
      }),
    }))
    const groupRes = await groupDef.run(groupDef.prepare({ action: 'list' }), dummyCtx)
    expect(groupRes.ok).toBe(true)
    expect(groupRes.output).toContain('busy(本组占用)')
    expect(groupRes.output).toContain('busy(占用:other-collab)')
    expect(groupRes.output).not.toContain('free(空闲)')
  })

  test('action=create 参数校验与 submodule 部分失败透明汇报', async () => {
    const def = defineWorktreeTool(fakeHost())
    expect(() => def.prepare({ action: 'create', branch: '   ' })).toThrow()
    expect(() => def.prepare({ action: 'create' })).toThrow()
    const res = await def.run(def.prepare({ action: 'create', branch: 'feat/new' }), dummyCtx)
    expect(res.ok).toBe(true)
    expect(res.output).toContain('已新建并切入 worktree')
    expect(res.output).toContain('submodule 已同步初始化：deps/a')
    expect(res.output).toContain('deps/b: offline')
  })

  test('switch / leave / remove 错误透传与跨动作参数严格校验', async () => {
    const def = defineWorktreeTool(fakeHost({
      switchTo: async () => ({ ok: false, error: '未找到对应 worktree；请改用 worktree(action: "create")' }),
    }))
    for (const bad of [
      {},
      { action: 'bogus' },
      { action: 'list', branch: 'feat/x' },
      { action: 'create', branch: 'feat/x', target: 'x' },
      { action: 'switch' },
      { action: 'switch', target: 'feat-a', force: true },
      { action: 'leave', repo: 'proj' },
      { action: 'remove', branch: 'feat/x' },
      { action: 'remove', force: 'yes' },
    ]) {
      expect(() => def.prepare(bad)).toThrow()
    }

    const swRes = await def.run(def.prepare({ action: 'switch', target: 'nope' }), dummyCtx)
    expect(swRes.ok).toBe(false)
    expect(swRes.output).toContain('worktree(action: "create")')

    expect((await def.run(def.prepare({ action: 'leave' }), dummyCtx)).ok).toBe(true)
    expect((await def.run(def.prepare({ action: 'remove', target: 'feat-a' }), dummyCtx)).ok).toBe(true)
  })

  test('readOnly 模式仅暴露 list，并在 prepare 与 run 双重拦截写动作', async () => {
    const ro = defineWorktreeTool(fakeHost(), { readOnly: true })
    expect(ro.spec.readOnly).toBe(true)
    const actionSchema = (ro.spec.parameters.properties as { action?: { enum?: string[] } }).action
    expect(actionSchema?.enum).toEqual(['list'])

    const listRes = await ro.run(ro.prepare({ action: 'list' }), dummyCtx)
    expect(listRes.ok).toBe(true)
    expect(listRes.output).toContain('feat-a')

    for (const blocked of ['create', 'switch', 'leave', 'remove'] as const) {
      expect(() => ro.prepare({ action: blocked, branch: 'b', target: 't' })).toThrow(/只读模式/)
      const direct = await ro.run({ action: blocked } as Record<string, unknown>, dummyCtx)
      expect(direct.ok).toBe(false)
      expect(direct.output).toContain('只读模式')
    }
  })
})
