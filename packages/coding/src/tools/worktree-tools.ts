/**
 * Worktree 单一内置工具（`worktree`，支持 `action: 'list' | 'create' | 'switch' | 'leave' | 'remove'`）。
 *
 * - 全部归为常规安全工具（`danger: 'light'`，默认放行）；
 * - `create` 与 `switch` 语义单一（不静默复用、不静默新建）；
 * - `readOnly: true` 时（worker 成员）仅暴露 `action: 'list'`，且 `prepare`/`run` 双重拦截写操作；
 * - 自身仅做参数校验与结果格式化，实际 Git 与事务仲裁全部经 `WorktreeToolHost` 转发给 `WorktreePort`/仲裁器。
 */
import type { WorktreeListResult, WorktreeMutationResult, WorktreeView } from '@magic/protocol'
import { defineTool, type ToolDefinition, type ToolRunResult } from '@magic/agent-core'
import { refused, reasonOf } from './toolkit.ts'

export const WORKTREE_TOOL_NAME = 'worktree' as const
export const WORKTREE_TOOL_NAMES = [WORKTREE_TOOL_NAME] as const

export type WorktreeToolsOptions = {
  readonly readOnly?: boolean
}

export type WorktreeToolHost = {
  readonly currentSession: () => string
  readonly currentWorkRoot?: () => string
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

type WorktreeAction = 'list' | 'create' | 'switch' | 'leave' | 'remove'

type WorktreeArgs =
  | { readonly action: 'list'; readonly repo: string | undefined }
  | {
      readonly action: 'create'
      readonly branch: string
      readonly repo: string | undefined
      readonly base: string | undefined
      readonly alias: string | undefined
      readonly createBranch: boolean | undefined
    }
  | { readonly action: 'switch'; readonly target: string; readonly repo: string | undefined }
  | { readonly action: 'leave' }
  | {
      readonly action: 'remove'
      readonly target: string | undefined
      readonly repo: string | undefined
      readonly force: boolean | undefined
      readonly forceExternal: boolean | undefined
    }

const ALL_WORKTREE_FIELDS = [
  'repo',
  'branch',
  'base',
  'alias',
  'createBranch',
  'target',
  'force',
  'forceExternal',
] as const

const ACTION_ALLOWED_FIELDS: Readonly<Record<WorktreeAction, readonly string[]>> = {
  list: ['repo'],
  create: ['branch', 'repo', 'base', 'alias', 'createBranch'],
  switch: ['target', 'repo'],
  leave: [],
  remove: ['target', 'repo', 'force', 'forceExternal'],
}

const VALID_ACTIONS = new Set<string>(['list', 'create', 'switch', 'leave', 'remove'])

const WORKTREE_PARAMETERS = {
  type: 'object',
  description:
    '管理工作树（Git worktree）。list 查看当前项目下的仓库与 worktree 列表及占用状态；' +
    'create 从基线新建托管 worktree 并切入（分支已检出或工作树已存在时不静默复用，改用 switch）；' +
    'switch 按别名、路径或分支名切入已有 worktree（目标不存在时不静默新建，改用 create）；' +
    'leave 卸下当前挂载的 worktree 回到 Primary Workspace（保留工作树）；' +
    'remove 在安全检查通过后移除 worktree 目录并更新台账。',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'create', 'switch', 'leave', 'remove'],
      description: '操作类型：list / create / switch / leave / remove',
    },
    repo: { type: 'string', minLength: 1, description: '仓库名（list/switch/remove 可选消歧；多仓 create 时必填）' },
    branch: { type: 'string', minLength: 1, description: 'action="create" 必填：目标分支名' },
    base: { type: 'string', minLength: 1, description: 'action="create" 可选：新分支起算基线（缺省 HEAD）' },
    alias: { type: 'string', minLength: 1, description: 'action="create" 可选：自定义扁平目录别名' },
    createBranch: {
      type: 'boolean',
      description: 'action="create" 可选：明确要求新建分支（分支已存在时报错；省略则分支不存在自动新建、存在则直接检出）',
    },
    target: {
      type: 'string',
      minLength: 1,
      description: '目标 worktree 的 alias、绝对路径或分支名（action="switch" 必填；action="remove" 可选，缺省为当前挂载）',
    },
    force: { type: 'boolean', description: 'action="remove" 可选：强制移除含未提交改动或未跟踪文件的工作树（默认 false）' },
    forceExternal: { type: 'boolean', description: 'action="remove" 可选：允许移除非 Magic 托管的外部手工 worktree（默认 false）' },
  },
  required: ['action'],
  additionalProperties: false,
} as const

const WORKTREE_READONLY_PARAMETERS = {
  type: 'object',
  description: '只读列出现有 Git 仓库及各自 worktree（标注当前/占用/空闲与托管来源）。',
  properties: {
    action: { type: 'string', enum: ['list'], description: '只读动作：list' },
    repo: { type: 'string', minLength: 1, description: '可选：多仓工作区中只查看指定仓库名' },
  },
  required: ['action'],
  additionalProperties: false,
} as const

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
  if (view.ownerWorkRoot === null) return 'free(空闲)'
  if (view.ownerWorkRoot === currentWorkRoot) return 'busy(本组占用)'
  return `busy(占用:${view.ownerWorkRoot})`
}

function formatListResult(data: WorktreeListResult, currentWorkRoot: string, repoFilter?: string): string {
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
        stateBadgeOf(wt, currentWorkRoot),
        originTag,
        ...(wt.locked ? ['locked'] : []),
        ...(wt.prunable ? ['prunable'] : []),
      ].join(' · ')
      lines.push(`  - ${wt.alias} · ${refOfView(wt)} · ${wt.path} [${flags}]`)
    }
  }
  return lines.join('\n')
}

export function defineWorktreeTool(host: WorktreeToolHost, options?: WorktreeToolsOptions): ToolDefinition {
  const readOnly = options?.readOnly === true
  return defineTool<WorktreeArgs>({
    access: {
      readonlyWorker: true,
      admitWorker(call) {
        const action = typeof call.args?.['action'] === 'string' ? call.args['action'].trim() : undefined
        return action === 'list'
          ? undefined
          : `扁平两层协作约束：worker 仅允许 worktree(action: "list")，不允许「worktree(${action ?? '未指定'})」`
      },
    },
    spec: {
      name: WORKTREE_TOOL_NAME,
      summary: readOnly
        ? '只读查看当前项目下的 Git 仓库与全部 worktree 列表及占用状态（仅支持 action: "list"）'
        : '管理当前项目的 Git worktree：list 查看清单；create 新建并切入；switch 切入已有；leave 退回主工作区；remove 安全移除',
      danger: { level: 'light' },
      ...(readOnly ? { readOnly: true } : {}),
      parameters: readOnly ? WORKTREE_READONLY_PARAMETERS : WORKTREE_PARAMETERS,
    },
    prepare(args) {
      const rawAction = args['action']
      if (typeof rawAction !== 'string' || !VALID_ACTIONS.has(rawAction.trim())) {
        throw new Error('参数错误：action 须为 list / create / switch / leave / remove')
      }
      const action = rawAction.trim() as WorktreeAction
      if (readOnly && action !== 'list') {
        throw new Error(`只读模式仅允许 worktree(action: "list")，禁止 ${action}`)
      }
      const allowed = ACTION_ALLOWED_FIELDS[action]
      for (const field of ALL_WORKTREE_FIELDS) {
        if (!allowed.includes(field) && args[field] !== undefined) {
          throw new Error(`参数错误：action="${action}" 不接受 ${field}`)
        }
      }
      switch (action) {
        case 'list':
          return { action: 'list', repo: optionalString(args, 'repo') }
        case 'create': {
          const branch = optionalString(args, 'branch')
          if (branch === undefined) throw new Error('参数错误：action="create" 时 branch 不能为空')
          return {
            action: 'create',
            branch,
            repo: optionalString(args, 'repo'),
            base: optionalString(args, 'base'),
            alias: optionalString(args, 'alias'),
            createBranch: optionalBoolean(args, 'createBranch'),
          }
        }
        case 'switch': {
          const target = optionalString(args, 'target')
          if (target === undefined) throw new Error('参数错误：action="switch" 时 target 不能为空')
          return { action: 'switch', target, repo: optionalString(args, 'repo') }
        }
        case 'leave':
          return { action: 'leave' }
        case 'remove':
          return {
            action: 'remove',
            target: optionalString(args, 'target'),
            repo: optionalString(args, 'repo'),
            force: optionalBoolean(args, 'force'),
            forceExternal: optionalBoolean(args, 'forceExternal'),
          }
      }
    },
    async run(args): Promise<ToolRunResult> {
      if (readOnly && args.action !== 'list') {
        return refused(`只读模式仅允许 worktree(action: "list")，禁止 ${args.action}`)
      }
      switch (args.action) {
        case 'list': {
          try {
            const res = await host.list()
            return { ok: true, output: formatListResult(res, host.currentWorkRoot?.() ?? host.currentSession(), args.repo) }
          } catch (error) {
            return refused(`读取 worktree 列表失败：${reasonOf(error)}`)
          }
        }
        case 'create': {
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
        }
        case 'switch': {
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
        }
        case 'leave': {
          try {
            const res = await host.leave()
            if (!res.ok) return refused(res.error ?? '离开 worktree 失败')
            const lines = [`已退出 worktree，当前活跃目录已回到主工作区（Primary）：${res.activeRoot}`]
            if (res.warning) lines.push(res.warning)
            return { ok: true, output: lines.join('\n') }
          } catch (error) {
            return refused(`离开 worktree 失败：${reasonOf(error)}`)
          }
        }
        case 'remove': {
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
        }
      }
    },
  })
}

export function defineWorktreeTools(host: WorktreeToolHost, options?: WorktreeToolsOptions): readonly ToolDefinition[] {
  return [defineWorktreeTool(host, options)]
}
