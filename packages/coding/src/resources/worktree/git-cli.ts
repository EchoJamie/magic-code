/**
 * Git CLI 低频写适配与 Submodule 全生命周期闭环。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §5.3 · §9：
 * - 所有 Git 命令均使用参数数组（`Bun.spawn`），禁止 shell 字符串拼接；
 * - 多仓发现仅扫描 Primary 自身或其一层直接子目录，不把内部 submodule 拆成独立工作区仓库；
 * - 建树同步初始化主树原本已初始化的 submodule（优先 `--reference --dissociate` 本地复用），
 *   个别失败不回滚删树，如实汇报；
 * - 删树递归脏检忽略主树 submodule 索引（gitlink）状态（`--ignore-submodules=all`），
 *   先 `submodule deinit --all` 再 `git worktree remove` + `prune`。
 */
import type { WorktreeSubmoduleResult } from '@magic/protocol'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { readGitContext } from './git-read.ts'

export type DiskWorktreeEntry = {
  readonly path: string
  readonly head?: string
  readonly branch: string | null
  readonly shortSha?: string
  readonly detached: boolean
  readonly locked: boolean
  readonly prunable: boolean
  readonly bare: boolean
  readonly isMain: boolean
}

export type InspectedRepo = {
  readonly repoName: string
  readonly mainRoot: string
  readonly commonDir: string
  readonly branch: string | null
  readonly shortSha?: string
  readonly worktrees: readonly DiskWorktreeEntry[]
}

export type DirtyCheckResult = {
  readonly dirty: boolean
  readonly mainLines: readonly string[]
  readonly dirtySubmodules: readonly { readonly path: string; readonly lines: readonly string[] }[]
}

type GitRunResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const CLEAN_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const

/** 生成隔离宿主 Git 环境变量的干净 env（避免 pre-commit 等宿主环境串扰目标仓库查询）。 */
export function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const key of CLEAN_GIT_ENV_KEYS) delete env[key]
  env['GIT_TERMINAL_PROMPT'] = '0'
  return env
}

export async function runGit(cwd: string, args: readonly string[]): Promise<GitRunResult> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: cleanGitEnv(),
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolvePath(path)
  }
}

/** 解析单仓库主根、共享 `.git` 公共目录与全量 `worktree list --porcelain`。 */
export async function inspectRepo(dir: string): Promise<InspectedRepo> {
  const targetDir = safeRealpath(dir)
  const rev = await runGit(targetDir, ['rev-parse', '--show-toplevel', '--git-common-dir'])
  if (rev.exitCode !== 0) {
    throw new Error(`不是有效 Git 仓库（${dir}）：${rev.stderr.trim() || rev.stdout.trim()}`)
  }
  const lines = rev.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const topLevel = safeRealpath(lines[0] ?? targetDir)
  const commonDirRaw = lines[1] ?? '.git'
  const commonDir = safeRealpath(resolvePath(targetDir, commonDirRaw))

  const listed = await runGit(topLevel, ['worktree', 'list', '--porcelain'])
  if (listed.exitCode !== 0) {
    throw new Error(`读取 worktree 列表失败（${topLevel}）：${listed.stderr.trim() || listed.stdout.trim()}`)
  }

  const rawBlocks = listed.stdout.trim() === '' ? [] : listed.stdout.trim().split(/\r?\n\r?\n/)
  const worktrees: DiskWorktreeEntry[] = []
  for (let idx = 0; idx < rawBlocks.length; idx += 1) {
    const block = rawBlocks[idx]!
    let wtPath = ''
    let head: string | undefined
    let branch: string | null = null
    let detached = false
    let locked = false
    let prunable = false
    let bare = false

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (line.startsWith('worktree ')) wtPath = safeRealpath(line.slice('worktree '.length))
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length).trim()
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim()
      else if (line === 'detached') detached = true
      else if (line === 'bare') bare = true
      else if (line === 'locked' || line.startsWith('locked ')) locked = true
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true
    }
    if (wtPath === '') continue
    const shortSha = head && /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7) : undefined
    worktrees.push({
      path: wtPath,
      ...(head === undefined ? {} : { head }),
      branch,
      ...(shortSha === undefined ? {} : { shortSha }),
      detached,
      locked,
      prunable,
      bare,
      isMain: idx === 0 && !bare,
    })
  }

  const mainEntry = worktrees.find(w => w.isMain) ?? worktrees.find(w => !w.bare)
  const mainRoot = mainEntry?.path ?? topLevel
  const mainGit = readGitContext(mainRoot)
  return {
    repoName: basename(mainRoot),
    mainRoot,
    commonDir,
    branch: mainEntry?.branch ?? mainGit?.branch ?? null,
    ...((mainEntry?.shortSha ?? mainGit?.shortSha) === undefined ? {} : { shortSha: mainEntry?.shortSha ?? mainGit?.shortSha }),
    worktrees,
  }
}

/** 发现当前工作区仓库：单仓（含带 submodule 的仓）直取自身；多仓父目录仅扫一层直接子目录。 */
export async function discoverWorkspaceRepos(primaryRoot: string): Promise<{
  readonly multiRepo: boolean
  readonly repos: readonly InspectedRepo[]
}> {
  const realPrimary = safeRealpath(primaryRoot)
  const rootGit = readGitContext(realPrimary)
  if (rootGit !== null) {
    return { multiRepo: false, repos: [await inspectRepo(rootGit.worktreeRoot)] }
  }

  if (!existsSync(realPrimary)) return { multiRepo: true, repos: [] }
  const entries = readdirSync(realPrimary, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const seenCommon = new Set<string>()
  const repos: InspectedRepo[] = []
  for (const entry of entries) {
    const childPath = safeRealpath(join(realPrimary, entry.name))
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = statSync(childPath).isDirectory() } catch { isDir = false }
    }
    if (!isDir) continue
    const childGit = readGitContext(childPath)
    if (childGit === null || childGit.isSubmodule || childGit.worktreeRoot !== childPath) continue
    if (seenCommon.has(childGit.commonDir)) continue
    try {
      const inspected = await inspectRepo(childPath)
      if (!seenCommon.has(inspected.commonDir)) {
        seenCommon.add(inspected.commonDir)
        repos.push(inspected)
      }
    } catch {
      // 损坏或不完整子目录跳过，不拖垮其他仓库发现
    }
  }
  return { multiRepo: true, repos }
}

/** 识别仓库内已初始化的 submodule 路径列表（跳过未初始化的 `-` 前缀项）。 */
export async function listInitializedSubmodules(
  repoRoot: string,
  opts?: { readonly recursive?: boolean },
): Promise<readonly string[]> {
  if (!existsSync(join(repoRoot, '.gitmodules'))) return []
  const args = opts?.recursive ? ['submodule', 'status', '--recursive'] : ['submodule', 'status']
  const res = await runGit(repoRoot, args)
  if (res.exitCode !== 0) return []

  const paths: string[] = []
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line === '' || line.startsWith('-')) continue
    const match = /^[ +U][0-9a-f]+\s+(.+?)(?:\s+\([^)]*\))?$/i.exec(line)
    if (match?.[1]) paths.push(match[1].trim())
  }
  return paths
}

/** 创建 Git worktree 并同步初始化主树原本已初始化的 submodule（`--reference --dissociate` 本地复用）。 */
export async function gitCreateWorktree(opts: {
  readonly mainRoot: string
  readonly targetPath: string
  readonly branch: string
  readonly base?: string
  readonly createBranch?: boolean
}): Promise<{
  readonly ok: boolean
  readonly submodules?: WorktreeSubmoduleResult
  readonly error?: string
}> {
  const inspected = await inspectRepo(opts.mainRoot)
  const conflict = inspected.worktrees.find(w => w.branch === opts.branch)
  if (conflict !== undefined) {
    return {
      ok: false,
      error: `分支「${opts.branch}」已检出在 ${conflict.path}，请改用 worktree(action: "switch") 切入或更换分支名`,
    }
  }
  if (existsSync(opts.targetPath)) {
    return {
      ok: false,
      error: `目标路径已存在：${opts.targetPath}；不静默复用已有目录，请改用 worktree(action: "switch") 或指定新的 alias`,
    }
  }

  if (opts.branch.startsWith('-')) {
    return {
      ok: false,
      error: `分支名「${opts.branch}」不能以 "-" 开头`,
    }
  }
  if (opts.base !== undefined && opts.base.startsWith('-')) {
    return {
      ok: false,
      error: `基线引用「${opts.base}」不能以 "-" 开头`,
    }
  }

  const branchRef = await runGit(inspected.mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${opts.branch}`])
  const branchExists = branchRef.exitCode === 0
  if (opts.createBranch === true && branchExists) {
    return {
      ok: false,
      error: `分支「${opts.branch}」已存在，请省略 createBranch 以直接基于该分支建树，或指定新分支名`,
    }
  }

  mkdirSync(dirname(opts.targetPath), { recursive: true })
  const addArgs = !branchExists || opts.createBranch === true
    ? ['worktree', 'add', '-b', opts.branch, '--', opts.targetPath, opts.base ?? 'HEAD']
    : ['worktree', 'add', '--', opts.targetPath, opts.branch]
  const added = await runGit(inspected.mainRoot, addArgs)
  if (added.exitCode !== 0) {
    return { ok: false, error: `创建 worktree 失败：${added.stderr.trim() || added.stdout.trim()}` }
  }

  if (!existsSync(join(opts.targetPath, '.gitmodules'))) {
    return { ok: true }
  }

  // 仅初始化主树原本已初始化的 submodule，跳过 `-` 前缀未初始化项
  const mainSubmodules = await listInitializedSubmodules(inspected.mainRoot)
  if (mainSubmodules.length === 0) {
    return { ok: true, submodules: { initialized: [], failed: [] } }
  }

  const initialized: string[] = []
  const failed: { readonly path: string; readonly reason: string }[] = []

  for (const subPath of mainSubmodules) {
    const mainSubDir = join(inspected.mainRoot, subPath)
    let res: GitRunResult
    if (existsSync(join(mainSubDir, '.git'))) {
      res = await runGit(opts.targetPath, [
        'submodule', 'update', '--init', '--recursive',
        '--reference', mainSubDir, '--dissociate',
        '--', subPath,
      ])
      if (res.exitCode !== 0) {
        res = await runGit(opts.targetPath, ['submodule', 'update', '--init', '--recursive', '--', subPath])
      }
    } else {
      res = await runGit(opts.targetPath, ['submodule', 'update', '--init', '--recursive', '--', subPath])
    }
    if (res.exitCode === 0) initialized.push(subPath)
    else failed.push({ path: subPath, reason: res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}` })
  }

  return { ok: true, submodules: { initialized, failed } }
}

/** 递归检查工作树脏状态：主树忽略 submodule gitlink 索引变化，仅检查主树自身与各已初始化 submodule 内部。 */
export async function checkWorktreeDirty(targetPath: string): Promise<DirtyCheckResult> {
  const mainStatus = await runGit(targetPath, ['status', '--porcelain', '--ignore-submodules=all'])
  const mainLines = mainStatus.exitCode === 0
    ? mainStatus.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean)
    : [`git status 失败：${mainStatus.stderr.trim()}`]

  const dirtySubmodules: { readonly path: string; readonly lines: readonly string[] }[] = []
  const subPaths = await listInitializedSubmodules(targetPath, { recursive: true })
  for (const subPath of subPaths) {
    const subDir = join(targetPath, subPath)
    if (!existsSync(subDir)) continue
    const subStatus = await runGit(subDir, ['status', '--porcelain', '--ignore-submodules=all'])
    const subLines = subStatus.exitCode === 0
      ? subStatus.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean)
      : [`git status 失败：${subStatus.stderr.trim()}`]
    if (subLines.length > 0) dirtySubmodules.push({ path: subPath, lines: subLines })
  }

  return {
    dirty: mainLines.length > 0 || dirtySubmodules.length > 0,
    mainLines,
    dirtySubmodules,
  }
}

/** 清理 Git worktree：非 force 时递归脏检；含已初始化 submodule 时先 `deinit --all` 再 remove + prune。 */
export async function gitRemoveWorktree(opts: {
  readonly mainRoot: string
  readonly targetPath: string
  readonly force?: boolean
}): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const realMain = safeRealpath(opts.mainRoot)
  const realTarget = safeRealpath(opts.targetPath)
  if (realTarget === realMain) {
    return { ok: false, error: '禁止移除主工作树（Primary Worktree）' }
  }

  if (existsSync(realTarget)) {
    if (opts.force !== true) {
      const dirty = await checkWorktreeDirty(realTarget)
      if (dirty.dirty) {
        const parts: string[] = []
        if (dirty.mainLines.length > 0) {
          parts.push(`主工作树未提交修改/未跟踪文件：\n${dirty.mainLines.slice(0, 10).join('\n')}`)
        }
        for (const sub of dirty.dirtySubmodules) {
          parts.push(`submodule「${sub.path}」存在未提交修改/未跟踪文件：\n${sub.lines.slice(0, 10).join('\n')}`)
        }
        return {
          ok: false,
          error: `工作树存在未提交修改或未跟踪文件，已拒绝移除（如需强制删除请传 force: true）：\n${parts.join('\n')}`,
        }
      }
    }

    const subs = await listInitializedSubmodules(realTarget)
    if (subs.length > 0) {
      // 前置已完成主树与 submodule 内部递归脏检（或显式 force）；此处加 --force 防止因主树 gitlink 指向变化导致 git submodule deinit 拒卸
      const deinit = await runGit(realTarget, ['submodule', 'deinit', '--all', '--force'])
      if (deinit.exitCode !== 0) {
        return { ok: false, error: `卸载 worktree submodule 失败：${deinit.stderr.trim() || deinit.stdout.trim()}` }
      }
    }

    const removeArgs = opts.force === true || subs.length > 0 ? ['worktree', 'remove', '--force', realTarget] : ['worktree', 'remove', realTarget]
    const removed = await runGit(realMain, removeArgs)
    if (removed.exitCode !== 0) {
      return { ok: false, error: `移除 worktree 失败：${removed.stderr.trim() || removed.stdout.trim()}` }
    }
  }

  await runGit(realMain, ['worktree', 'prune'])
  return { ok: true }
}
