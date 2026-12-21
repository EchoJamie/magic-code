/**
 * Worktree 领域服务（`WorktreePort` 实现）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §4 · §5 · §7 · §8 · §9：
 * - 磁盘与 SQLite 对账（`ensureProject`、纳管外部 worktree、同步外部分支切换、清理失效记录）；
 * - 按 `workRoot` 单写者事务仲裁占用（异 `workRoot` 拒同写；同 `workRoot` 成员共享与安全阀拦截）；
 * - `create` 不静默复用、`switch` 不静默新建、`leave` 允许切回并发后台提醒、`remove` 拦截运行中后台/脏工作树/主树/未授权外部目录。
 */
import type {
  GitContext,
  ProjectRecord,
  SessionId,
  WorktreeCandidateRepo,
  WorktreeCreateInput,
  WorktreeLeaveInput,
  WorktreeListResult,
  WorktreeMutationResult,
  WorktreeRecord,
  WorktreeRemoveInput,
  WorktreeSwitchInput,
  WorktreeView,
} from '@magic/protocol'
import type { WorktreePort, WorktreeStore } from '../../ports.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, resolve as resolvePath } from 'node:path'
import { isInside } from '../workspace.ts'
import { discoverWorkspaceRepos, gitCreateWorktree, gitRemoveWorktree, type DiskWorktreeEntry, type InspectedRepo } from './git-cli.ts'
import { readGitContext } from './git-read.ts'
import { deriveDefaultAlias, managedWorktreePath, projectIdOf, resolveUniqueAlias, sanitizeWorktreeAlias } from './paths.ts'

export type WorktreePortDeps = {
  readonly magicBase: string
  readonly store: WorktreeStore
  readonly now?: (() => number) | undefined
  readonly activeCollaboratorCheck?: ((workRoot: string) => readonly string[]) | undefined
  readonly runningBackgroundCheck?: ((targetPath: string) => readonly { readonly id: string; readonly command: string }[]) | undefined
}

function safeReal(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolvePath(path)
  }
}

export function createWorktreePort(deps: WorktreePortDeps): WorktreePort {
  const now = deps.now ?? Date.now
  const managedBaseDir = safeReal(deps.magicBase)

  /** 异步发现仓 + 事务内对账台账（确保无磁盘死锁，SQLite 写入集中同一事务）。 */
  async function syncProject(primaryRootRaw: string): Promise<{
    readonly primaryRoot: string
    readonly project: ProjectRecord
    readonly multiRepo: boolean
    readonly repos: readonly InspectedRepo[]
    readonly records: readonly WorktreeRecord[]
    readonly diskByPath: ReadonlyMap<string, { readonly repo: InspectedRepo; readonly entry: DiskWorktreeEntry }>
  }> {
    const primaryRoot = safeReal(primaryRootRaw)
    const discovered = await discoverWorkspaceRepos(primaryRoot)
    const diskByPath = new Map<string, { readonly repo: InspectedRepo; readonly entry: DiskWorktreeEntry }>()
    for (const repo of discovered.repos) {
      for (const entry of repo.worktrees) {
        if (!entry.bare) diskByPath.set(entry.path, { repo, entry })
      }
    }

    const ts = now()
    const { project, records } = deps.store.transaction(() => {
      const proj = deps.store.ensureProject({
        id: projectIdOf(primaryRoot),
        primaryRoot,
        name: basename(primaryRoot) || primaryRoot,
        now: ts,
      })
      const existing = deps.store.listWorktrees(proj.id, { includeRemoved: true })
      const takenAliases = new Set(existing.map(one => one.alias))
      const projectWorktreeRoot = managedWorktreePath(managedBaseDir, proj.id, 'probe').replace(/\/probe$/, '')

      // 1. 清理磁盘上已消失或已 prune 的工作树台账（并同步清回落会话）
      for (const rec of existing) {
        if (rec.state !== 'active') continue
        const onDisk = diskByPath.get(rec.path)
        const stillValid = existsSync(rec.path) && (onDisk !== undefined ? onDisk.repo.commonDir === rec.repoCommonDir : readGitContext(rec.path)?.commonDir === rec.repoCommonDir)
        if (!stillValid) {
          deps.store.markWorktreeRemoved(rec.id, ts)
          for (const holder of deps.store.listSessionsUsingWorktree(rec.id)) {
            deps.store.setSessionActiveWorktree(holder, null)
          }
          continue
        }
        if (onDisk !== undefined && onDisk.entry.branch !== rec.branch) {
          deps.store.updateWorktreeBranch(rec.id, onDisk.entry.branch, ts)
        }
      }

      // 2. 纳管磁盘上有但台账尚未登记的非主 worktree（外部手工创建的 tree 一并纳入）
      for (const repo of discovered.repos) {
        for (const entry of repo.worktrees) {
          if (entry.bare || entry.isMain || !existsSync(entry.path)) continue
          const byPath = deps.store.getWorktreeByPath(entry.path)
          const managed = isInside(entry.path, projectWorktreeRoot)
          if (byPath === undefined) {
            const baseAlias = deriveDefaultAlias({
              repoName: repo.repoName,
              branch: entry.branch ?? (entry.shortSha ? `detached-${entry.shortSha}` : basename(entry.path)),
              multiRepo: discovered.multiRepo,
            })
            const alias = resolveUniqueAlias(baseAlias, takenAliases)
            takenAliases.add(alias)
            deps.store.upsertWorktree({
              id: `wt-${randomUUID().slice(0, 8)}`,
              projectId: proj.id,
              repoCommonDir: repo.commonDir,
              repoName: repo.repoName,
              alias,
              path: entry.path,
              branch: entry.branch,
              managed,
              ownerWorkRoot: null,
              state: 'active',
              createdAt: ts,
              updatedAt: ts,
            })
          } else if (byPath.state === 'removed') {
            deps.store.upsertWorktree({
              ...byPath,
              projectId: proj.id,
              repoCommonDir: repo.commonDir,
              repoName: repo.repoName,
              branch: entry.branch,
              managed,
              ownerWorkRoot: null,
              state: 'active',
              updatedAt: ts,
            })
          }
        }
      }

      return {
        project: proj,
        records: deps.store.listWorktrees(proj.id),
      }
    })

    return { primaryRoot, project, multiRepo: discovered.multiRepo, repos: discovered.repos, records, diskByPath }
  }

  function toViews(
    synced: Awaited<ReturnType<typeof syncProject>>,
    activeWorktreeId: string | null,
    activeRoot: string,
  ): readonly WorktreeView[] {
    const byPath = new Map(synced.records.map(r => [r.path, r]))
    const views: WorktreeView[] = []
    const realActive = safeReal(activeRoot)

    // 先纳入磁盘各仓库主工作树与 Linked Worktree
    for (const repo of synced.repos) {
      for (const entry of repo.worktrees) {
        if (entry.bare) continue
        const rec = byPath.get(entry.path)
        const id = rec?.id ?? `main:${repo.commonDir}`
        const isCurrent = rec !== undefined
          ? rec.id === activeWorktreeId || realActive === entry.path
          : activeWorktreeId === null && realActive === entry.path
        views.push({
          id,
          projectId: synced.project.id,
          repoCommonDir: repo.commonDir,
          repoName: repo.repoName,
          alias: rec?.alias ?? (entry.isMain ? (synced.multiRepo ? `${repo.repoName}:main` : 'main') : basename(entry.path)),
          path: entry.path,
          branch: entry.branch,
          ...(entry.shortSha === undefined ? {} : { shortSha: entry.shortSha }),
          managed: rec?.managed ?? false,
          ownerWorkRoot: rec?.ownerWorkRoot ?? null,
          isMain: entry.isMain,
          isCurrent,
          ...(entry.locked ? { locked: true } : {}),
          ...(entry.prunable ? { prunable: true } : {}),
        })
      }
    }

    return views
  }

  function candidateReposOf(repos: readonly InspectedRepo[]): readonly WorktreeCandidateRepo[] {
    return repos.map(repo => ({
      repoName: repo.repoName,
      mainRoot: repo.mainRoot,
      commonDir: repo.commonDir,
      branch: repo.branch,
      ...(repo.shortSha === undefined ? {} : { shortSha: repo.shortSha }),
    }))
  }

  function selectRepo(
    repos: readonly InspectedRepo[],
    multiRepo: boolean,
    repoArg?: string,
  ): { readonly ok: true; readonly repo: InspectedRepo } | { readonly ok: false; readonly error: string } {
    if (repos.length === 0) {
      return { ok: false, error: '当前工作区及一层子目录均未发现 Git 仓库' }
    }
    if (repoArg !== undefined) {
      const matched = repos.find(r =>
        r.repoName === repoArg || safeReal(repoArg) === r.mainRoot || r.commonDir === safeReal(repoArg),
      )
      if (matched === undefined) {
        return { ok: false, error: `未找到仓库「${repoArg}」（候选：${repos.map(r => r.repoName).join('、')}）` }
      }
      return { ok: true, repo: matched }
    }
    if (repos.length === 1 && !multiRepo) return { ok: true, repo: repos[0]! }
    if (repos.length === 1 && multiRepo) return { ok: true, repo: repos[0]! }
    return {
      ok: false,
      error: `当前工作区包含多个 Git 仓库，请通过 repo 参数指定目标仓库（候选：${repos.map(r => r.repoName).join('、')}）`,
    }
  }

  function collaboratorGuardError(workRoot: SessionId): string | undefined {
    const busy = deps.activeCollaboratorCheck?.(workRoot) ?? []
    if (busy.length === 0) return undefined
    return `当前存在运行中/未交付的协作成员（${busy.join('、')}），请等待交付或停止后再切换/移除工作树`
  }

  function matchTargetView(
    views: readonly WorktreeView[],
    target: string,
    repoFilter?: InspectedRepo,
  ): { readonly ok: true; readonly view: WorktreeView } | { readonly ok: false; readonly error: string } {
    const scoped = repoFilter === undefined ? views : views.filter(v => v.repoCommonDir === repoFilter.commonDir)
    const normalizedPath = isAbsolute(target) ? safeReal(target) : undefined
    const exactIdOrAlias = scoped.find(v => v.id === target || v.alias === target)
    if (exactIdOrAlias !== undefined) return { ok: true, view: exactIdOrAlias }

    if (normalizedPath !== undefined) {
      const byPath = scoped.find(v => v.path === normalizedPath)
      if (byPath !== undefined) return { ok: true, view: byPath }
    }

    const byBranch = scoped.filter(v => v.branch === target)
    if (byBranch.length === 1) return { ok: true, view: byBranch[0]! }
    if (byBranch.length > 1) {
      return {
        ok: false,
        error: `分支「${target}」在多个仓库或工作树中命中，请通过 repo 或 alias 消歧（${byBranch.map(v => `${v.repoName}:${v.alias}`).join('、')}）`,
      }
    }
    return { ok: false, error: `未找到对应 worktree「${target}」；如需新建请调用 worktree(action: "create")` }
  }

  return {
    async list({ session, primaryRoot, activeRoot }): Promise<WorktreeListResult> {
      const synced = await syncProject(primaryRoot)
      const activeId = deps.store.getSessionActiveWorktree(session)
      const views = toViews(synced, activeId, activeRoot)
      return {
        primaryRoot: synced.primaryRoot,
        activeRoot: safeReal(activeRoot),
        activeWorktreeId: activeId,
        multiRepo: synced.multiRepo,
        repos: candidateReposOf(synced.repos),
        worktrees: views,
      }
    },

    async create(input: WorktreeCreateInput): Promise<WorktreeMutationResult> {
      const guard = collaboratorGuardError(input.workRoot)
      if (guard !== undefined) return { ok: false, error: guard }

      const synced = await syncProject(input.primaryRoot)
      const repoPick = selectRepo(synced.repos, synced.multiRepo, input.repo)
      if (!repoPick.ok) return { ok: false, error: repoPick.error }
      const repo = repoPick.repo

      // 检查 alias 与目标路径
      const allRecords = deps.store.listWorktrees(synced.project.id, { includeRemoved: true })
      const activeTaken = new Set(synced.records.map(r => r.alias))
      let chosenAlias: string
      try {
        if (input.alias !== undefined) {
          chosenAlias = sanitizeWorktreeAlias(input.alias)
          const conflict = synced.records.find(r => r.alias === chosenAlias)
          if (conflict !== undefined) {
            return { ok: false, error: `别名「${chosenAlias}」已被已有 worktree（${conflict.path}）占用；不静默复用` }
          }
        } else {
          const baseAlias = deriveDefaultAlias({
            repoName: repo.repoName,
            branch: input.branch,
            multiRepo: synced.multiRepo,
          })
          chosenAlias = resolveUniqueAlias(
            baseAlias,
            new Set(allRecords.map(r => r.alias)),
            candidate => existsSync(managedWorktreePath(deps.magicBase, synced.project.id, candidate)),
          )
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }

      if (activeTaken.has(chosenAlias)) {
        return { ok: false, error: `别名「${chosenAlias}」已被占用` }
      }

      const targetPath = managedWorktreePath(deps.magicBase, synced.project.id, chosenAlias)
      const gitResult = await gitCreateWorktree({
        mainRoot: repo.mainRoot,
        targetPath,
        branch: input.branch,
        ...(input.base === undefined ? {} : { base: input.base }),
        ...(input.createBranch === undefined ? {} : { createBranch: input.createBranch }),
      })
      if (!gitResult.ok) return { ok: false, error: gitResult.error }

      const realTarget = safeReal(targetPath)
      const switchTo = input.switchTo !== false
      const ts = now()

      let record: WorktreeRecord
      try {
        record = deps.store.transaction(() => {
          // 若此前在另一棵 worktree 上，且无同 workRoot 其他会话持有它，释放旧 owner
          const prevId = switchTo ? deps.store.getSessionActiveWorktree(input.session) : null
          const id = `wt-${randomUUID().slice(0, 8)}`
          const created = deps.store.upsertWorktree({
            id,
            projectId: synced.project.id,
            repoCommonDir: repo.commonDir,
            repoName: repo.repoName,
            alias: chosenAlias,
            path: realTarget,
            branch: input.branch,
            managed: true,
            ownerWorkRoot: switchTo ? input.workRoot : null,
            state: 'active',
            createdAt: ts,
            updatedAt: ts,
          })
          if (switchTo) {
            deps.store.setSessionActiveWorktree(input.session, created.id)
            if (prevId !== null && prevId !== created.id) {
              const stillUsed = deps.store.listSessionsUsingWorktree(prevId)
              if (stillUsed.length === 0) deps.store.setWorktreeOwner(prevId, null, ts)
            }
          }
          return created
        })
      } catch (error) {
        await gitRemoveWorktree({
          mainRoot: repo.mainRoot,
          targetPath: realTarget,
          force: true,
        }).catch(() => {})
        throw error
      }

      const git = readGitContext(realTarget, chosenAlias)
      return {
        ok: true,
        worktree: {
          id: record.id,
          projectId: record.projectId,
          repoCommonDir: record.repoCommonDir,
          repoName: record.repoName,
          alias: record.alias,
          path: record.path,
          branch: git?.branch ?? record.branch,
          ...(git?.shortSha === undefined ? {} : { shortSha: git.shortSha }),
          managed: true,
          ownerWorkRoot: record.ownerWorkRoot,
          isMain: false,
          isCurrent: switchTo,
        },
        activeRoot: switchTo ? realTarget : synced.primaryRoot,
        git,
        ...(gitResult.submodules === undefined ? {} : { submodules: gitResult.submodules }),
      }
    },

    async switchTo(input: WorktreeSwitchInput): Promise<WorktreeMutationResult> {
      const guard = collaboratorGuardError(input.workRoot)
      if (guard !== undefined) return { ok: false, error: guard }

      const synced = await syncProject(input.primaryRoot)
      let repoFilter: InspectedRepo | undefined
      if (input.repo !== undefined) {
        const picked = selectRepo(synced.repos, synced.multiRepo, input.repo)
        if (!picked.ok) return { ok: false, error: picked.error }
        repoFilter = picked.repo
      }

      const currentId = deps.store.getSessionActiveWorktree(input.session)
      const currentWt = currentId === null ? undefined : deps.store.getWorktree(currentId)
      const views = toViews(synced, currentId, currentWt?.path ?? synced.primaryRoot)
      const matched = matchTargetView(views, input.target, repoFilter)
      if (!matched.ok) return { ok: false, error: matched.error }
      const targetView = matched.view

      if (targetView.isMain) {
        return {
          ok: false,
          error: `「${input.target}」为主工作树（${targetView.path}）；如需退出 worktree 回到主工作区请使用 worktree(action: "leave")`,
        }
      }

      const ts = now()
      const txResult = deps.store.transaction((): { readonly ok: true; readonly record: WorktreeRecord } | { readonly ok: false; readonly error: string } => {
        const record = deps.store.getWorktree(targetView.id)
        if (record === undefined || record.state !== 'active') {
          return { ok: false, error: `worktree「${input.target}」已不在活跃台账中` }
        }
        if (record.ownerWorkRoot !== null && record.ownerWorkRoot !== input.workRoot) {
          return {
            ok: false,
            error: `worktree「${record.alias}」（${record.path}）正被另一会话「${record.ownerWorkRoot}」占用，同一 worktree 不允许并发写入`,
          }
        }
        const prevId = deps.store.getSessionActiveWorktree(input.session)
        deps.store.setWorktreeOwner(record.id, input.workRoot, ts)
        deps.store.setSessionActiveWorktree(input.session, record.id)
        if (prevId !== null && prevId !== record.id) {
          const stillUsed = deps.store.listSessionsUsingWorktree(prevId)
          if (stillUsed.length === 0) deps.store.setWorktreeOwner(prevId, null, ts)
        }
        return { ok: true, record: deps.store.getWorktree(record.id)! }
      })

      if (!txResult.ok) return { ok: false, error: txResult.error }

      const warningRuns = currentWt !== undefined && currentWt.id !== txResult.record.id
        ? (deps.runningBackgroundCheck?.(currentWt.path) ?? [])
        : []
      const warning = warningRuns.length > 0
        ? `提醒：旧工作树 ${currentWt!.path} 尚有后台命令在运行（${warningRuns.map(r => r.id).join('、')}），未强行终止`
        : undefined
      const git = readGitContext(txResult.record.path, txResult.record.alias)

      return {
        ok: true,
        worktree: {
          ...targetView,
          ownerWorkRoot: input.workRoot,
          isCurrent: true,
          branch: git?.branch ?? txResult.record.branch,
        },
        activeRoot: txResult.record.path,
        git,
        ...(warning === undefined ? {} : { warning }),
      }
    },

    async leave(input: WorktreeLeaveInput): Promise<WorktreeMutationResult> {
      const guard = collaboratorGuardError(input.workRoot)
      if (guard !== undefined) return { ok: false, error: guard }

      const primaryRoot = safeReal(input.primaryRoot)
      const ts = now()
      const leftFrom = deps.store.transaction(() => {
        const currentId = deps.store.getSessionActiveWorktree(input.session)
        if (currentId === null) return undefined
        const wt = deps.store.getWorktree(currentId)
        deps.store.setSessionActiveWorktree(input.session, null)
        if (wt !== undefined && deps.store.listSessionsUsingWorktree(wt.id).length === 0) {
          deps.store.setWorktreeOwner(wt.id, null, ts)
        }
        return wt
      })

      const warningRuns = leftFrom === undefined ? [] : (deps.runningBackgroundCheck?.(leftFrom.path) ?? [])
      const warning = warningRuns.length > 0
        ? `提醒：已退回主工作区，但工作树 ${leftFrom!.path} 尚有后台命令运行中（${warningRuns.map(r => r.id).join('、')}）`
        : undefined
      const git = readGitContext(primaryRoot)

      return {
        ok: true,
        activeRoot: primaryRoot,
        git,
        ...(warning === undefined ? {} : { warning }),
      }
    },

    async remove(input: WorktreeRemoveInput): Promise<WorktreeMutationResult> {
      const guard = collaboratorGuardError(input.workRoot)
      if (guard !== undefined) return { ok: false, error: guard }

      const synced = await syncProject(input.primaryRoot)
      let repoFilter: InspectedRepo | undefined
      if (input.repo !== undefined) {
        const picked = selectRepo(synced.repos, synced.multiRepo, input.repo)
        if (!picked.ok) return { ok: false, error: picked.error }
        repoFilter = picked.repo
      }

      const currentId = deps.store.getSessionActiveWorktree(input.session)
      const currentWt = currentId === null ? undefined : deps.store.getWorktree(currentId)
      const views = toViews(synced, currentId, currentWt?.path ?? synced.primaryRoot)
      const matched = matchTargetView(views, input.target, repoFilter)
      if (!matched.ok) return { ok: false, error: matched.error }
      const targetView = matched.view

      if (targetView.isMain) {
        return { ok: false, error: `禁止移除主工作树（${targetView.path}）` }
      }

      const record = deps.store.getWorktree(targetView.id)
      if (record === undefined) {
        return { ok: false, error: `未在台账中找到 worktree「${input.target}」` }
      }
      if (record.ownerWorkRoot !== null && record.ownerWorkRoot !== input.workRoot) {
        return { ok: false, error: `worktree「${record.alias}」正被另一会话「${record.ownerWorkRoot}」占用，不能移除` }
      }
      if (!record.managed && input.forceExternal !== true) {
        return {
          ok: false,
          error: `worktree「${record.alias}」（${record.path}）为用户手工创建的外部工作树（非 Magic 托管），默认禁止删除；如确认删除请显式传 forceExternal: true`,
        }
      }

      const recordPath = safeReal(record.path)
      const bgMap = new Map<string, { readonly id: string; readonly command: string }>()
      for (const run of deps.runningBackgroundCheck?.(record.path) ?? []) {
        bgMap.set(run.id, run)
      }
      for (const run of input.runningBackgrounds ?? []) {
        if (!isInside(safeReal(run.cwd), recordPath)) continue
        if (!bgMap.has(run.id)) bgMap.set(run.id, { id: run.id, command: run.command })
      }
      const bgRuns = [...bgMap.values()]
      if (bgRuns.length > 0) {
        return {
          ok: false,
          error: `worktree「${record.alias}」（${record.path}）尚有运行中的后台命令（${bgRuns.map(r => `${r.id}: ${r.command}`).join('；')}），请先等待结束或使用 background(action: "stop") 停止后再移除`,
        }
      }

      const repo = synced.repos.find(r => r.commonDir === record.repoCommonDir)
      if (repo === undefined) {
        return { ok: false, error: `未找到对应主仓库（${record.repoName}）` }
      }

      const gitRm = await gitRemoveWorktree({
        mainRoot: repo.mainRoot,
        targetPath: record.path,
        ...(input.force === undefined ? {} : { force: input.force }),
      })
      if (!gitRm.ok) return { ok: false, error: gitRm.error }

      const ts = now()
      const nextActiveRoot = deps.store.transaction(() => {
        deps.store.markWorktreeRemoved(record.id, ts)
        for (const holder of deps.store.listSessionsUsingWorktree(record.id)) {
          deps.store.setSessionActiveWorktree(holder, null)
        }
        const afterId = deps.store.getSessionActiveWorktree(input.session)
        return afterId === null ? synced.primaryRoot : (deps.store.getWorktree(afterId)?.path ?? synced.primaryRoot)
      })

      const activeAfter = safeReal(nextActiveRoot)
      const activeAfterRec = activeAfter === synced.primaryRoot ? undefined : deps.store.getWorktreeByPath(activeAfter)
      const git = readGitContext(activeAfter, activeAfterRec?.alias)
      return {
        ok: true,
        worktree: { ...targetView, isCurrent: false },
        activeRoot: activeAfter,
        git,
      }
    },

    async reconcileSession({ session, primaryRoot }): Promise<{
      readonly activeRoot: string
      readonly worktreeId: string | null
      readonly fallbackReason?: string
      readonly git: GitContext | null
    }> {
      const realPrimary = safeReal(primaryRoot)
      const ts = now()

      const preId = deps.store.getSessionActiveWorktree(session)
      if (preId === null) {
        return { activeRoot: realPrimary, worktreeId: null, git: readGitContext(realPrimary) }
      }

      const rec = deps.store.getWorktree(preId)
      if (rec === undefined || rec.state !== 'active') {
        deps.store.transaction(() => {
          deps.store.setSessionActiveWorktree(session, null)
        })
        return {
          activeRoot: realPrimary,
          worktreeId: null,
          fallbackReason: '原工作树记录已移除，已自动回到主工作区',
          git: readGitContext(realPrimary),
        }
      }

      const diskGit = existsSync(rec.path) ? readGitContext(rec.path, rec.alias) : null
      if (diskGit === null || diskGit.commonDir !== rec.repoCommonDir) {
        deps.store.transaction(() => {
          deps.store.markWorktreeRemoved(rec.id, ts)
          for (const holder of deps.store.listSessionsUsingWorktree(rec.id)) {
            deps.store.setSessionActiveWorktree(holder, null)
          }
        })
        return {
          activeRoot: realPrimary,
          worktreeId: null,
          fallbackReason: `原工作树已不存在（${rec.path}），已自动回到主工作区`,
          git: readGitContext(realPrimary),
        }
      }

      if (diskGit.branch !== rec.branch) {
        deps.store.updateWorktreeBranch(rec.id, diskGit.branch, ts)
      }
      return {
        activeRoot: rec.path,
        worktreeId: rec.id,
        git: diskGit,
      }
    },
  }
}
