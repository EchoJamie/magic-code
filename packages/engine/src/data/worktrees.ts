/**
 * `projects` / `worktrees` / `sessions.active_worktree` 持久实现（`WorktreeStore`）。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §4.3：
 * - `ensureProject` 按 `primary_root` 幂等懒登记；
 * - `worktrees` 维护托管/外部工作树台账与 `owner_work_root` 占用状态；
 * - `sessions.active_worktree` 只记录会话当前挂载的 `worktrees.id`（NULL = Primary），
 *   永不改写 `sessions.workspace`。
 */
import type { Database } from 'bun:sqlite'
import type { ProjectRecord, SessionId, WorktreeRecord, WorktreeState } from '@magic/protocol'
import { PROJECTS_TABLE, SESSIONS_TABLE, WORKTREES_TABLE } from './schema.ts'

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

type ProjectRow = {
  readonly id: string
  readonly primary_root: string
  readonly name: string
  readonly created_at: number
  readonly updated_at: number
}

type WorktreeRow = {
  readonly id: string
  readonly project_id: string
  readonly repo_common_dir: string
  readonly repo_name: string
  readonly alias: string
  readonly path: string
  readonly branch: string | null
  readonly managed: number
  readonly owner_work_root: string | null
  readonly state: string
  readonly created_at: number
  readonly updated_at: number
}

function projectOfRow(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    primaryRoot: row.primary_root,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function worktreeOfRow(row: WorktreeRow): WorktreeRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    repoCommonDir: row.repo_common_dir,
    repoName: row.repo_name,
    alias: row.alias,
    path: row.path,
    branch: row.branch,
    managed: row.managed === 1,
    ownerWorkRoot: row.owner_work_root,
    state: row.state as WorktreeState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createWorktreeStore(db: Database): WorktreeStore {
  const selectProjectById = db.query<ProjectRow, [string]>(
    `SELECT id, primary_root, name, created_at, updated_at FROM ${PROJECTS_TABLE} WHERE id = ?`,
  )
  const selectProjectByRoot = db.query<ProjectRow, [string]>(
    `SELECT id, primary_root, name, created_at, updated_at FROM ${PROJECTS_TABLE} WHERE primary_root = ?`,
  )
  const insertProject = db.query<never, [string, string, string, number, number]>(
    `INSERT INTO ${PROJECTS_TABLE} (id, primary_root, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT(primary_root) DO NOTHING`,
  )

  const selectWorktreesActive = db.query<WorktreeRow, [string]>(
    `SELECT id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at
     FROM ${WORKTREES_TABLE} WHERE project_id = ? AND state = 'active' ORDER BY created_at ASC, alias ASC`,
  )
  const selectWorktreesAll = db.query<WorktreeRow, [string]>(
    `SELECT id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at
     FROM ${WORKTREES_TABLE} WHERE project_id = ? ORDER BY created_at ASC, alias ASC`,
  )
  const selectWorktreeById = db.query<WorktreeRow, [string]>(
    `SELECT id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at
     FROM ${WORKTREES_TABLE} WHERE id = ?`,
  )
  const selectWorktreeByPath = db.query<WorktreeRow, [string]>(
    `SELECT id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at
     FROM ${WORKTREES_TABLE} WHERE path = ?`,
  )
  const selectWorktreeByAlias = db.query<WorktreeRow, [string, string]>(
    `SELECT id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at
     FROM ${WORKTREES_TABLE} WHERE project_id = ? AND alias = ?`,
  )
  const deleteRemovedConflictsStmt = db.query<never, {
    $id: string
    $projectId: string
    $alias: string
    $path: string
  }>(
    `DELETE FROM ${WORKTREES_TABLE}
     WHERE state = 'removed' AND id != $id AND (path = $path OR (project_id = $projectId AND alias = $alias))`,
  )
  const upsertWorktreeStmt = db.query<never, {
    $id: string
    $projectId: string
    $repoCommonDir: string
    $repoName: string
    $alias: string
    $path: string
    $branch: string | null
    $managed: number
    $ownerWorkRoot: string | null
    $state: string
    $createdAt: number
    $updatedAt: number
  }>(
    `INSERT INTO ${WORKTREES_TABLE}
       (id, project_id, repo_common_dir, repo_name, alias, path, branch, managed, owner_work_root, state, created_at, updated_at)
     VALUES ($id, $projectId, $repoCommonDir, $repoName, $alias, $path, $branch, $managed, $ownerWorkRoot, $state, $createdAt, $updatedAt)
     ON CONFLICT(id) DO UPDATE SET
       project_id = excluded.project_id,
       repo_common_dir = excluded.repo_common_dir,
       repo_name = excluded.repo_name,
       alias = excluded.alias,
       path = excluded.path,
       branch = excluded.branch,
       managed = excluded.managed,
       owner_work_root = excluded.owner_work_root,
       state = excluded.state,
       updated_at = excluded.updated_at`,
  )
  const updateBranchStmt = db.query<never, [string | null, number, string]>(
    `UPDATE ${WORKTREES_TABLE} SET branch = ?, updated_at = ? WHERE id = ?`,
  )
  const updateOwnerStmt = db.query<never, [string | null, number, string]>(
    `UPDATE ${WORKTREES_TABLE} SET owner_work_root = ?, updated_at = ? WHERE id = ?`,
  )
  const markRemovedStmt = db.query<never, [number, string]>(
    `UPDATE ${WORKTREES_TABLE} SET state = 'removed', owner_work_root = NULL, updated_at = ? WHERE id = ?`,
  )
  const selectSessionWorktree = db.query<{ active_worktree: string | null }, [string]>(
    `SELECT active_worktree FROM ${SESSIONS_TABLE} WHERE id = ?`,
  )
  const updateSessionWorktree = db.query<never, [string | null, string]>(
    `UPDATE ${SESSIONS_TABLE} SET active_worktree = ? WHERE id = ?`,
  )
  const selectSessionsByWorktree = db.query<{ id: string }, [string]>(
    `SELECT id FROM ${SESSIONS_TABLE} WHERE active_worktree = ?`,
  )

  return {
    ensureProject(input) {
      const existing = selectProjectByRoot.get(input.primaryRoot)
      if (existing !== null) return projectOfRow(existing)
      insertProject.run(input.id, input.primaryRoot, input.name, input.now, input.now)
      const created = selectProjectByRoot.get(input.primaryRoot)
      if (created === null) throw new Error(`项目锚点写入失败：${input.primaryRoot}`)
      return projectOfRow(created)
    },
    getProject(id) {
      const row = selectProjectById.get(id)
      return row === null ? undefined : projectOfRow(row)
    },
    getProjectByRoot(primaryRoot) {
      const row = selectProjectByRoot.get(primaryRoot)
      return row === null ? undefined : projectOfRow(row)
    },
    listWorktrees(projectId, opts) {
      const rows = opts?.includeRemoved === true
        ? selectWorktreesAll.all(projectId)
        : selectWorktreesActive.all(projectId)
      return rows.map(worktreeOfRow)
    },
    getWorktree(id) {
      const row = selectWorktreeById.get(id)
      return row === null ? undefined : worktreeOfRow(row)
    },
    getWorktreeByPath(path) {
      const row = selectWorktreeByPath.get(path)
      return row === null ? undefined : worktreeOfRow(row)
    },
    getWorktreeByAlias(projectId, alias) {
      const row = selectWorktreeByAlias.get(projectId, alias)
      return row === null ? undefined : worktreeOfRow(row)
    },
    upsertWorktree(record) {
      return db.transaction(() => {
        if (record.state === 'active') {
          deleteRemovedConflictsStmt.run({
            $id: record.id,
            $projectId: record.projectId,
            $alias: record.alias,
            $path: record.path,
          })
        }
        upsertWorktreeStmt.run({
          $id: record.id,
          $projectId: record.projectId,
          $repoCommonDir: record.repoCommonDir,
          $repoName: record.repoName,
          $alias: record.alias,
          $path: record.path,
          $branch: record.branch,
          $managed: record.managed ? 1 : 0,
          $ownerWorkRoot: record.ownerWorkRoot,
          $state: record.state,
          $createdAt: record.createdAt,
          $updatedAt: record.updatedAt,
        })
        return worktreeOfRow(selectWorktreeById.get(record.id)!)
      })()
    },
    updateWorktreeBranch(id, branch, updatedAt) {
      updateBranchStmt.run(branch, updatedAt, id)
    },
    setWorktreeOwner(id, ownerWorkRoot, updatedAt) {
      updateOwnerStmt.run(ownerWorkRoot, updatedAt, id)
    },
    markWorktreeRemoved(id, updatedAt) {
      markRemovedStmt.run(updatedAt, id)
    },
    getSessionActiveWorktree(session) {
      return selectSessionWorktree.get(session)?.active_worktree ?? null
    },
    setSessionActiveWorktree(session, worktreeId) {
      updateSessionWorktree.run(worktreeId, session)
    },
    listSessionsUsingWorktree(worktreeId) {
      return selectSessionsByWorktree.all(worktreeId).map(row => row.id as SessionId)
    },
    transaction<T>(fn: () => T): T {
      return db.transaction(fn).immediate()
    },
  }
}
