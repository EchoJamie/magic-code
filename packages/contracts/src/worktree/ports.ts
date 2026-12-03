/**
 * Worktree 存储与操作端口契约（纯类型；零运行时依赖）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §4.3 · §7 · §8。
 */
import type { SessionId } from '../shared/ids.ts'
import type {
  GitContext,
  ProjectRecord,
  WorktreeCandidateRepo,
  WorktreeCreateInput,
  WorktreeLeaveInput,
  WorktreeRecord,
  WorktreeRemoveInput,
  WorktreeSubmoduleResult,
  WorktreeSwitchInput,
  WorktreeView,
} from './types.ts'

/** `@magic/data` 实现的 Worktree 与最小项目锚点持久端口。 */
export interface WorktreeStore {
  ensureProject(input: {
    readonly id: string
    readonly primaryRoot: string
    readonly name: string
    readonly now: number
  }): ProjectRecord
  getProject(id: string): ProjectRecord | undefined
  getProjectByRoot(primaryRoot: string): ProjectRecord | undefined
  listWorktrees(projectId: string, opts?: { readonly includeRemoved?: boolean }): readonly WorktreeRecord[]
  getWorktree(id: string): WorktreeRecord | undefined
  getWorktreeByPath(path: string): WorktreeRecord | undefined
  getWorktreeByAlias(projectId: string, alias: string): WorktreeRecord | undefined
  upsertWorktree(record: WorktreeRecord): WorktreeRecord
  updateWorktreeBranch(id: string, branch: string | null, updatedAt: number): void
  setWorktreeOwner(id: string, ownerWorkRoot: string | null, updatedAt: number): void
  markWorktreeRemoved(id: string, updatedAt: number): void
  getSessionActiveWorktree(session: SessionId): string | null
  setSessionActiveWorktree(session: SessionId, worktreeId: string | null): void
  listSessionsUsingWorktree(worktreeId: string): readonly SessionId[]
  transaction<T>(fn: () => T): T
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

/** `@magic/resources/src/worktree` 实现的服务端口。 */
export interface WorktreePort {
  list(input: { readonly session: SessionId; readonly primaryRoot: string; readonly activeRoot: string }): Promise<WorktreeListResult>
  create(input: WorktreeCreateInput): Promise<WorktreeMutationResult>
  switchTo(input: WorktreeSwitchInput): Promise<WorktreeMutationResult>
  leave(input: WorktreeLeaveInput): Promise<WorktreeMutationResult>
  remove(input: WorktreeRemoveInput): Promise<WorktreeMutationResult>
  reconcileSession(input: { readonly session: SessionId; readonly primaryRoot: string }): Promise<{
    readonly activeRoot: string
    readonly worktreeId: string | null
    readonly fallbackReason?: string
    readonly git: GitContext | null
  }>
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

/** Worktree 事务仲裁端口（Manager 唯一写者或同进程直调）。 */
export type WorktreeArbitrator = (session: SessionId, request: WorktreeOperation) => Promise<WorktreeOperationReply>

