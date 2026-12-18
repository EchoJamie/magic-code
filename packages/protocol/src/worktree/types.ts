/**
 * Worktree 与 Git 上下文共享契约（只放纯类型；零运行时依赖）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §3.2 · §5.1 · §7.1。
 */

import type { SessionId } from '../shared/ids.ts'

/** 纯文件系统按需读取的 Git 观测模型。 */
export type GitContext = {
  /** 当前观测目录（activeRoot 或 primaryRoot） */
  readonly root: string
  /** 所在工作树根目录（realpath） */
  readonly worktreeRoot: string
  /** 共享 .git 公共目录（git-common-dir，realpath）；submodule 时为自身 gitDir */
  readonly commonDir: string
  /** 仓名（主工作树目录 basename，或 submodule 根目录 basename） */
  readonly repoName: string
  /** 分支名；detached HEAD 时为 null（由 shortSha 补充） */
  readonly branch: string | null
  /** detached HEAD 时的 7 位短 commit；正常分支时省略 */
  readonly shortSha?: string
  /** 是否为 linked worktree（.git 为文件且 `<gitDir>/commondir` 存在） */
  readonly isWorktree: boolean
  /** 是否为 submodule（.git 为文件且无 `commondir`，指向宿主 `.git/modules/...`） */
  readonly isSubmodule: boolean
  /** 托管 alias（若已登记） */
  readonly alias?: string
}

/** 瞬时事件 `git.state` 的载荷（不落持久化账）。 */
export type GitStateEventData = {
  readonly primaryRoot: string
  readonly activeRoot: string
  readonly git: GitContext | null
  /** Primary Workspace 自身是否为 Git 仓（多仓父目录工作区为 false）。 */
  readonly primaryIsGit?: boolean
}

/** `projects` 表行记录（最小项目锚点）。 */
export type ProjectRecord = {
  readonly id: string
  readonly primaryRoot: string
  readonly name: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** worktree 台账生命状态。 */
export type WorktreeState = 'active' | 'removed'

/** `worktrees` 表行记录。 */
export type WorktreeRecord = {
  readonly id: string
  readonly projectId: string
  readonly repoCommonDir: string
  readonly repoName: string
  readonly alias: string
  readonly path: string
  readonly branch: string | null
  readonly managed: boolean
  readonly ownerWorkRoot: string | null
  readonly state: WorktreeState
  readonly createdAt: number
  readonly updatedAt: number
}

/** 对话系统提示词动态块（`WORKTREE_BLOCK_ID`）的只读快照。 */
export type WorktreePromptInfo = {
  readonly primaryRoot: string
  readonly activeRoot: string
  readonly git: GitContext | null
  readonly alias?: string
  readonly managed?: boolean
}

/** 候选工作区仓库摘要（单仓或多仓父目录发现结果）。 */
export type WorktreeCandidateRepo = {
  readonly repoName: string
  readonly mainRoot: string
  readonly commonDir: string
  readonly branch: string | null
  readonly shortSha?: string
}

/** Worktree 列表视图条目（对账本地磁盘与持久化台账）。 */
export type WorktreeView = {
  readonly id: string
  readonly projectId: string
  readonly repoCommonDir: string
  readonly repoName: string
  readonly alias: string
  readonly path: string
  readonly branch: string | null
  readonly shortSha?: string
  readonly managed: boolean
  readonly ownerWorkRoot: string | null
  readonly isMain: boolean
  readonly isCurrent: boolean
  readonly prunable?: boolean
  readonly locked?: boolean
  readonly dirty?: boolean
}

/** Submodule 同步结果明细（createWorktree 汇报用）。 */
export type WorktreeSubmoduleResult = {
  readonly initialized: readonly string[]
  readonly failed: readonly { readonly path: string; readonly reason: string }[]
}

/** 跨工作树写入轻提示入参。 */
export type CrossTreeHint = {
  readonly tool: 'write' | 'edit' | 'exec'
  readonly targetPath?: string
  readonly execCwd?: string
}

/** 创建 worktree 参数。 */
export type WorktreeCreateInput = {
  readonly session: string
  readonly primaryRoot: string
  readonly workRoot: string
  readonly repo?: string
  readonly branch: string
  readonly base?: string
  readonly createBranch?: boolean
  readonly alias?: string
  readonly switchTo?: boolean
}

/** 切入已有 worktree 参数。 */
export type WorktreeSwitchInput = {
  readonly session: string
  readonly primaryRoot: string
  readonly workRoot: string
  readonly target: string
  readonly repo?: string
}

/** 离开 worktree 回到 Primary 参数。 */
export type WorktreeLeaveInput = {
  readonly session: string
  readonly primaryRoot: string
  readonly workRoot: string
}

/** 移除 worktree 参数。 */
export type WorktreeRemoveInput = {
  readonly session: string
  readonly primaryRoot: string
  readonly workRoot: string
  readonly target: string
  readonly repo?: string
  readonly force?: boolean
  readonly forceExternal?: boolean
  readonly runningBackgrounds?: readonly { readonly id: string; readonly command: string; readonly cwd: string }[]
}

/** 瞬时事件 `worktree.catalog` 的载荷（`/wt` 与 `/wt leave` 答复）。 */
export type WorktreeCatalogEventData = {
  readonly requestId?: string
  readonly primaryRoot: string
  readonly activeRoot: string
  readonly projectName: string
  readonly multiRepo: boolean
  readonly repos: readonly WorktreeCandidateRepo[]
  readonly worktrees: readonly WorktreeView[]
  readonly note?: string
  readonly error?: string
}

export type WorktreeListResult = {
  readonly primaryRoot: string
  readonly activeRoot: string
  readonly activeWorktreeId: string | null
  readonly multiRepo: boolean
  readonly repos: readonly WorktreeCandidateRepo[]
  readonly worktrees: readonly WorktreeView[]
}

export type WorktreeMutationResult = {
  readonly ok: boolean
  readonly worktree?: WorktreeView
  readonly activeRoot?: string
  readonly git?: GitContext | null
  readonly submodules?: WorktreeSubmoduleResult
  readonly warning?: string
  readonly error?: string
}

/** Executor ↔ Manager 唯一写者仲裁操作载荷。 */
export type WorktreeOperation =
  | { readonly action: 'list'; readonly session: SessionId; readonly primaryRoot: string; readonly activeRoot: string }
  | { readonly action: 'create'; readonly input: WorktreeCreateInput }
  | { readonly action: 'switch'; readonly input: WorktreeSwitchInput }
  | { readonly action: 'leave'; readonly input: WorktreeLeaveInput }
  | { readonly action: 'remove'; readonly input: WorktreeRemoveInput }
  | { readonly action: 'reconcile'; readonly session: SessionId; readonly primaryRoot: string }

/** Executor ↔ Manager 唯一写者仲裁应答。 */
export type WorktreeOperationReply =
  | {
      readonly ok: true
      readonly list?: WorktreeListResult
      readonly mutation?: WorktreeMutationResult
      readonly reconcile?: {
        readonly activeRoot: string
        readonly worktreeId: string | null
        readonly fallbackReason?: string
        readonly git: GitContext | null
      }
    }
  | { readonly ok: false; readonly reason: string }
