// —— Coding 端口与工具集规范 ——

export * from './ports.ts'
export { createCodingExtension } from './coding-extension.ts'
export type { CodingExtensionOptions } from './coding-extension.ts'
export { createNoteSandbox, ownNoteCall } from './note-sandbox.ts'
export type { NoteSandbox } from './note-sandbox.ts'
export { createBackgroundSession } from './background-session.ts'

// —— 编程提示词四段骨架与动态块 ——

export {
  codingSectionHeading,
  renderBackgroundBlock,
  renderCodingSections,
  renderProjectRulesBlock,
  renderWorktreeBlock,
  withBackgroundRuns,
  withProjectRules,
  withWorktreeContext,
} from './prompt/index.ts'

// —— 编程执行边界（工作区 · 沙箱 · 后台 · 规约 · 材料 · sudo · worktree） ——

export { createWorkspaceService } from './resources/workspace.ts'
export type { WorkspaceOptions } from './resources/workspace.ts'

export { createSandbox, timeoutBoundOf } from './resources/sandbox.ts'
export type { SandboxOptions } from './resources/sandbox.ts'

export { DEFAULT_MAX_OUTPUT_BYTES, runCommand } from './resources/exec.ts'
export type { CommandOptions } from './resources/exec.ts'

export { DEFAULT_MAX_READ_BYTES, listDir } from './resources/files.ts'
export { matchIn } from './resources/match.ts'

export { createBackgroundRuns } from './resources/background.ts'
export type { AdoptRequest, AdoptedRun, BackgroundOptions, BackgroundRegistry } from './resources/background.ts'

export { createProjectRules } from './resources/rules.ts'
export type { RulesOptions } from './resources/rules.ts'

export { DEFAULT_CANDIDATES, createMaterials, imageBytesOf } from './resources/materials.ts'
export type { MaterialsOptions } from './resources/materials.ts'

export { validateSudoPassword } from './resources/sudo.ts'
export type { SudoValidation } from './resources/sudo.ts'

export {
  checkWorktreeDirty,
  createWorktreePort,
  deriveDefaultAlias,
  discoverWorkspaceRepos,
  gitCreateWorktree,
  gitRemoveWorktree,
  inspectRepo,
  listInitializedSubmodules,
  managedWorktreePath,
  projectIdOf,
  readGitContext,
  resolveUniqueAlias,
  sanitizeWorktreeAlias,
} from './resources/worktree/index.ts'
export type { DirtyCheckResult, DiskWorktreeEntry, InspectedRepo, WorktreePortDeps } from './resources/worktree/index.ts'

// —— 9 个编程工具 + 扩展钩子 + 权限闸门 ——

export { defineToolsetV1 } from './tools/toolset.ts'
export { EXEC_MAX_OUTPUT_BYTES, defineExecTool } from './tools/exec-tool.ts'
export { EDIT_MAX_READ_BYTES, defineEditTool, defineReadTool, defineWriteTool } from './tools/file-tools.ts'
export {
  SEARCH_MAX_OUTPUT_BYTES,
  SEARCH_MAX_RESULTS,
  defineGlobTool,
  defineGrepTool,
  defineLsTool,
} from './tools/search-tools.ts'
export {
  BACKGROUND_TOOL_NAME,
  defineBackgroundTool,
  defineBackgroundTools,
} from './tools/background-tools.ts'
export {
  WORKTREE_TOOL_NAME,
  WORKTREE_TOOL_NAMES,
  defineWorktreeTool,
  defineWorktreeTools,
} from './tools/worktree-tools.ts'
export type { WorktreeToolHost, WorktreeToolsOptions } from './tools/worktree-tools.ts'
export {
  CODING_EXTENSION_KEYS,
  codingToolContext,
  type CodingToolRuntimeContext,
} from './tools/context.ts'
export {
  createCodingToolExtension,
  type CodingToolExtensionOptions,
} from './tools/extension.ts'
export {
  analyze,
  createPermissionGate,
  decisionMade,
  refusalDetailOf,
  refusalOf,
  sudoPlanOf,
  type Analysis,
  type PermissionGate,
  type PermissionGateOptions,
} from './tools/gate/index.ts'
export { execTimedOutOutput, refusalOutput } from './tools/messages.ts'
