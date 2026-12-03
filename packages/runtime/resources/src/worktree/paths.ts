/**
 * Worktree 路径与别名规则（纯路径归一化，无 Git 子进程）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §4.1：
 * - 托管目录固定 `<magic.base>/worktrees/<projectId>/<alias>`；
 * - `<projectId>` = `<slug>-<sha256(primaryRoot)[0..7]>`；
 * - 严禁原始 `<repo>/<branch>` nested 布局：`/` 与非法字符统一折叠为 `-`。
 */
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

const ALIAS_MAX_CHARS = 48
const PROJECT_SLUG_MAX_CHARS = 32

/** 将任意分支名或别名归一化为扁平安全路径段：仅 `[a-z0-9._-]`，≤ 48 字符，禁止 `.`/`..`/空串。 */
export function sanitizeWorktreeAlias(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, ALIAS_MAX_CHARS)
    .replace(/[-.]+$/g, '')

  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    throw new Error(`工作树别名不合法（归一化后为空或保留路径）：${raw}`)
  }
  return cleaned
}

/** 根据 Primary Workspace 规范根计算稳定 `projectId`（`<slug>-<hash8>`）。 */
export function projectIdOf(primaryRoot: string): string {
  const hash = createHash('sha256').update(primaryRoot).digest('hex').slice(0, 8)
  const baseSlug = basename(primaryRoot)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, PROJECT_SLUG_MAX_CHARS)
    .replace(/[-.]+$/g, '')
  const slug = baseSlug === '' || baseSlug === '.' || baseSlug === '..' ? 'project' : baseSlug
  return `${slug}-${hash}`
}

/** 缺省 alias 派生：单仓取 `branch`，多仓工作区取 `<repoName>-<branch>`。 */
export function deriveDefaultAlias(opts: {
  readonly repoName: string
  readonly branch: string
  readonly multiRepo: boolean
}): string {
  return sanitizeWorktreeAlias(opts.multiRepo ? `${opts.repoName}-${opts.branch}` : opts.branch)
}

/** 同一项目下 `alias` 冲突时依次尝试 `-2`、`-3`……（总长严格 ≤ 48）。 */
export function resolveUniqueAlias(
  baseAlias: string,
  taken: ReadonlySet<string>,
  existsOnDisk?: (alias: string) => boolean,
): string {
  const isBusy = (candidate: string): boolean => taken.has(candidate) || existsOnDisk?.(candidate) === true
  if (!isBusy(baseAlias)) return baseAlias

  for (let n = 2; n < 10_000; n += 1) {
    const suffix = `-${n}`
    const prefix = baseAlias
      .slice(0, Math.max(1, ALIAS_MAX_CHARS - suffix.length))
      .replace(/[-.]+$/g, '')
    const candidate = `${prefix || 'wt'}${suffix}`
    if (!isBusy(candidate)) return candidate
  }
  throw new Error(`无法为别名「${baseAlias}」分配唯一槽位`)
}

/** 计算托管 worktree 的磁盘绝对路径。 */
export function managedWorktreePath(magicBase: string, projectId: string, alias: string): string {
  return join(magicBase, 'worktrees', projectId, sanitizeWorktreeAlias(alias))
}
