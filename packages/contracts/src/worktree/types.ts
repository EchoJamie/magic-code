/**
 * Worktree 与 Git 上下文共享契约（只放纯类型；零运行时依赖）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §3.2 · §5.1 · §7.1。
 */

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
