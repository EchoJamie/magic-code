export { readGitContext } from './git-read.ts'
export {
  checkWorktreeDirty,
  discoverWorkspaceRepos,
  gitCreateWorktree,
  gitRemoveWorktree,
  inspectRepo,
  listInitializedSubmodules,
  type DirtyCheckResult,
  type DiskWorktreeEntry,
  type InspectedRepo,
} from './git-cli.ts'
export {
  deriveDefaultAlias,
  managedWorktreePath,
  projectIdOf,
  resolveUniqueAlias,
  sanitizeWorktreeAlias,
} from './paths.ts'
export { createWorktreePort, type WorktreePortDeps } from './service.ts'
