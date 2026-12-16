/**
 * Worktree 5 件内置工具（`worktree_list` / `worktree_create` / `worktree_switch` / `worktree_leave` / `worktree_remove`）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §8.1：
 * - 全部归为常规安全工具（`danger: 'safe'`，默认放行）；
 * - `worktree_create` 与 `worktree_switch` 语义单一（不静默复用、不静默新建）；
 * - 自身仅做参数校验与结果格式化，实际 Git 与事务仲裁全部经 `WorktreeToolHost` 转发给 `WorktreePort`/仲裁器。
 */
import type { WorktreeListResult, WorktreeMutationResult, WorktreeView } from '@magic/contracts'
import { defineTool } from './registry.ts'
import type { ToolDefinition, ToolRunResult } from './registry.ts'
import { refused, reasonOf } from './toolkit.ts'

export const WORKTREE_TOOL_NAMES = [
  'worktree_list',
  'worktree_create',
  'worktree_switch',
  'worktree_leave',
  'worktree_remove',
] as const

export type WorktreeToolHost = {
  readonly currentSession: () => string
  readonly list: () => Promise<WorktreeListResult>
  readonly create: (input: {
    readonly branch: string
    readonly repo?: string
    readonly base?: string
    readonly alias?: string
    readonly createBranch?: boolean
  }) => Promise<WorktreeMutationResult>
  readonly switchTo: (input: { readonly target: string; readonly repo?: string }) => Promise<WorktreeMutationResult>
  readonly leave: () => Promise<WorktreeMutationResult>
  readonly remove: (input: {
    readonly target?: string
    readonly repo?: string
    readonly force?: boolean
    readonly forceExternal?: boolean
  }) => Promise<WorktreeMutationResult>
}

function optionalString(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`参数错误：${key} 须为非空字符串`)
  }
  return value.trim()
}

function optionalBoolean(args: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`参数错误：${key} 须为布尔值`)
  return value
}

function refOfView(view: WorktreeView): string {
  return view.branch ?? (view.shortSha ? `@${view.shortSha}` : 'detached')
}

function stateBadgeOf(view: WorktreeView, currentWorkRoot: string): string {
  if (view.isCurrent) return 'active(当前)'
  if (view.ownerWorkRoot !== null && view.ownerWorkRoot !== currentWorkRoot) return `busy(占用:${view.ownerWorkRoot})`
  return 'free(空闲)'
}

function formatListResult(data: WorktreeListResult, currentSession: string, repoFilter?: string): string {
  const repos = repoFilter === undefined ? data.repos : data.repos.filter(r => r.repoName === repoFilter)
  if (repos.length === 0) {
    return repoFilter === undefined
      ? `Primary Workspace：${data.primaryRoot}\n未发现 Git 仓库。`
      : `Primary Workspace：${data.primaryRoot}\n未找到仓库「${repoFilter}」（候选：${data.repos.map(r => r.repoName).join('、') || '无'}）。`
  }

  const lines: string[] = [
    `Primary Workspace：${data.primaryRoot}`,
    `当前活跃根目录：${data.activeRoot}`,
    `仓库布局：${data.multiRepo ? '多仓工作区' : '单仓工作区'}`,
  ]
  for (const repo of repos) {
    lines.push(`\n[${repo.repoName}] 主树 ${repo.mainRoot}（${repo.branch ?? (repo.shortSha ? `@${repo.shortSha}` : 'detached')}）`)
    const items = data.worktrees.filter(w => w.repoCommonDir === repo.commonDir)
    if (items.length === 0) {
      lines.push('  （无 worktree 记录）')
      continue
    }
    for (const wt of items) {
      const originTag = wt.isMain ? '主树' : wt.managed ? '托管' : '外部'
      const flags = [
        stateBadgeOf(wt, currentSession),
        originTag,
        ...(wt.locked ? ['locked'] : []),
        ...(wt.prunable ? ['prunable'] : []),
      ].join(' · ')
      lines.push(`  - ${wt.alias} · ${refOfView(wt)} · ${wt.path} [${flags}]`)
    }
  }
  return lines.join('\n')
}

export function defineWorktreeTools(host: WorktreeToolHost): readonly ToolDefinition[] {
  const worktreeList = defineTool<{ readonly repo: string | undefined }>({
    spec: {
      name: 'worktree_list',
      summary: '发现当前项目下的 Git 仓库与全部 worktree 列表及占用状态',
      danger: { level: 'light' },
      readOnly: true,
      parameters: {
        type: 'object',
        description: '列出现有 Git 仓库及各自 worktree（标注当前/占用/空闲与托管来源）。',
        properties: {
          repo: { type: 'string', minLength: 1, description: '可选：多仓工作区中只查看指定仓库名' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    prepare(args) {
      return { repo: optionalString(args, 'repo') }
    },
    async run(args): Promise<ToolRunResult> {
      try {
        const res = await host.list()
        return { ok: true, output: formatListResult(res, host.currentSession(), args.repo) }
      } catch (error) {
        return refused(`读取 worktree 列表失败：${reasonOf(error)}`)
      }
    },
  })

  const worktreeCreate = defineTool<{
    readonly branch: string
    readonly repo: string | undefined
    readonly base: string | undefined
    readonly alias: string | undefined
    readonly createBranch: boolean | undefined
  }>({
    spec: {
      name: 'worktree_create',
      summary: '从基线新建一个托管 worktree 并立即切入，同时同步初始化主树已启用的 submodule',
      danger: { level: 'light' },
      parameters: {
        type: 'object',
        description:
          '新建托管 worktree 并切入。若目标分支已检出或工作树已存在，不静默复用（请改用 worktree_switch）。',
        properties: {
          branch: { type: 'string', minLength: 1, description: '目标分支名（必填）' },
          repo: { type: 'string', minLength: 1, description: '多仓工作区中的目标仓库名（多仓时必填）' },
          base: { type: 'string', minLength: 1, description: '新分支起算基线（缺省 HEAD）' },
          alias: { type: 'string', minLength: 1, description: '可选：自定义扁平目录别名' },
          createBranch: { type: 'boolean', description: '明确要求新建分支（分支已存在时报错；省略则分支不存在自动新建、存在则直接检出）' },
        },
        required: ['branch'],
        additionalProperties: false,
      },
    },
    prepare(args) {
      const branch = optionalString(args, 'branch')
      if (branch === undefined) throw new Error('参数错误：branch 不能为空')
      return {
        branch,
        repo: optionalString(args, 'repo'),
        base: optionalString(args, 'base'),
        alias: optionalString(args, 'alias'),
        createBranch: optionalBoolean(args, 'createBranch'),
      }
    },
    async run(args): Promise<ToolRunResult> {
      try {
        const res = await host.create({
          branch: args.branch,
          ...(args.repo === undefined ? {} : { repo: args.repo }),
          ...(args.base === undefined ? {} : { base: args.base }),
          ...(args.alias === undefined ? {} : { alias: args.alias }),
          ...(args.createBranch === undefined ? {} : { createBranch: args.createBranch }),
        })
        if (!res.ok) return refused(res.error ?? '创建 worktree 失败')
        const lines = [
          `已新建并切入 worktree「${res.worktree?.alias ?? args.branch}」（仓库 ${res.worktree?.repoName ?? '-'} · 分支 ${res.worktree?.branch ?? args.branch}）：${res.activeRoot}`,
          '文件工具（read/write/edit/ls/grep/glob）与 exec 默认相对工作目录已切换至此根目录；如需安装项目依赖请按项目需要自行执行。',
        ]
        if (res.submodules !== undefined) {
          if (res.submodules.initialized.length > 0) {
            lines.push(`submodule 已同步初始化：${res.submodules.initialized.join('、')}`)
          }
          if (res.submodules.failed.length > 0) {
            lines.push(
              `注意：以下 submodule 初始化失败（worktree 已保留，可稍后手动处理）：\n` +
              res.submodules.failed.map(f => `- ${f.path}: ${f.reason}`).join('\n'),
            )
          }
        }
        return { ok: true, output: lines.join('\n') }
      } catch (error) {
        return refused(`创建 worktree 失败：${reasonOf(error)}`)
      }
    },
  })

  const worktreeSwitch = defineTool<{ readonly target: string; readonly repo: string | undefined }>({
    spec: {
      name: 'worktree_switch',
      summary: '切入一个已存在的托管或外部 worktree（不静默新建）',
      danger: { level: 'light' },
      parameters: {
        type: 'object',
        description: '按别名、路径或已检出分支名切入已有 worktree；目标不存在时请改用 worktree_create。',
        properties: {
          target: { type: 'string', minLength: 1, description: '目标 worktree 的 alias、绝对路径或分支名' },
          repo: { type: 'string', minLength: 1, description: '可选：多仓同名分支时用于消歧的仓库名' },
        },
        required: ['target'],
        additionalProperties: false,
      },
    },
    prepare(args) {
      const target = optionalString(args, 'target')
      if (target === undefined) throw new Error('参数错误：target 不能为空')
      return { target, repo: optionalString(args, 'repo') }
    },
    async run(args): Promise<ToolRunResult> {
      try {
        const res = await host.switchTo({
          target: args.target,
          ...(args.repo === undefined ? {} : { repo: args.repo }),
        })
        if (!res.ok) return refused(res.error ?? '切换 worktree 失败')
        const lines = [
          `已切入 worktree「${res.worktree?.alias ?? args.target}」（分支 ${res.worktree?.branch ?? '-'}）：${res.activeRoot}`,
          '后续文件工具与 exec 默认相对工作目录均基于此路径。',
        ]
        if (res.warning) lines.push(res.warning)
        return { ok: true, output: lines.join('\n') }
      } catch (error) {
        return refused(`切换 worktree 失败：${reasonOf(error)}`)
      }
    },
  })

  const worktreeLeave = defineTool<Record<string, never>>({
    spec: {
      name: 'worktree_leave',
      summary: '退出当前挂载的 worktree 并原子回到 Primary Workspace（保留工作树）',
      danger: { level: 'light' },
      parameters: {
        type: 'object',
        description: '卸下当前会话挂载的 worktree，回到 Primary Workspace；磁盘与台账上的 worktree 保留。',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    prepare() {
      return {}
    },
    async run(): Promise<ToolRunResult> {
      try {
        const res = await host.leave()
        if (!res.ok) return refused(res.error ?? '离开 worktree 失败')
        const lines = [`已退出 worktree，当前活跃目录已回到主工作区（Primary）：${res.activeRoot}`]
        if (res.warning) lines.push(res.warning)
        return { ok: true, output: lines.join('\n') }
      } catch (error) {
        return refused(`离开 worktree 失败：${reasonOf(error)}`)
      }
    },
  })

  const worktreeRemove = defineTool<{
    readonly target: string | undefined
    readonly repo: string | undefined
    readonly force: boolean | undefined
    readonly forceExternal: boolean | undefined
  }>({
    spec: {
      name: 'worktree_remove',
      summary: '在安全检查通过后移除已不再使用的 worktree（先 deinit submodule 再清理）',
      danger: { level: 'light' },
      parameters: {
        type: 'object',
        description:
          '移除 worktree 目录并更新台账。默认校验后台命令、协作成员、主树自身及已初始化 submodule 内部脏状态。',
        properties: {
          target: { type: 'string', minLength: 1, description: '目标 worktree 的 alias、绝对路径或分支名；缺省为当前挂载的 worktree' },
          repo: { type: 'string', minLength: 1, description: '可选：多仓场景消歧仓库名' },
          force: { type: 'boolean', description: '强制移除含未提交改动或未跟踪文件的工作树（默认 false）' },
          forceExternal: { type: 'boolean', description: '允许移除非 Magic 托管的外部手工 worktree（默认 false）' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    prepare(args) {
      return {
        target: optionalString(args, 'target'),
        repo: optionalString(args, 'repo'),
        force: optionalBoolean(args, 'force'),
        forceExternal: optionalBoolean(args, 'forceExternal'),
      }
    },
    async run(args): Promise<ToolRunResult> {
      try {
        const res = await host.remove({
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.repo === undefined ? {} : { repo: args.repo }),
          ...(args.force === undefined ? {} : { force: args.force }),
          ...(args.forceExternal === undefined ? {} : { forceExternal: args.forceExternal }),
        })
        if (!res.ok) return refused(res.error ?? '移除 worktree 失败')
        return {
          ok: true,
          output: `已移除 worktree「${res.worktree?.alias ?? args.target ?? '-'}」，当前活跃工作目录：${res.activeRoot}`,
        }
      } catch (error) {
        return refused(`移除 worktree 失败：${reasonOf(error)}`)
      }
    },
  })

  return [worktreeList, worktreeCreate, worktreeSwitch, worktreeLeave, worktreeRemove]
}
