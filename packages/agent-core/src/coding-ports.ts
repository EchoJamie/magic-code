import type {
  BackgroundChange,
  BackgroundStop,
  BackgroundView,
  GitContext,
  ResolvedPath,
  RulesLoad,
  SessionId,
  SudoAuthResult,
  ToolCall,
  WorktreeCreateInput,
  WorktreeLeaveInput,
  WorktreeListResult,
  WorktreeMutationResult,
  WorktreePromptInfo,
  WorktreeRemoveInput,
  WorktreeSwitchInput,
} from '@magic/protocol'
import type { AsyncToolBackgroundHost, EventSink, EventStamper, Materials, PermissionGate, ProjectRules, WaitYieldTrigger, WorkingNotes } from './ports.ts'
import type { AgentHookRegistry } from './hooks/agent-points.ts'
import type { PromptSection } from './conversation/prompt/sections.ts'
import type { ToolDefinition } from './tools/registry.ts'
import type { ToolRuntimeExtension } from './tools/runtime.ts'

/** 工作区路径解析契约（供 coding/engine 注入，避免 agent-core 与 engine 强绑具体实现）。 */
export interface WorkspaceResolver {
  roots(): readonly string[]
  declaredRoots(): readonly string[]
  defaultRoot(): string
  resolve(path: string): ResolvedPath
}

/** Git 上下文只读观测契约。 */
export interface GitObserver {
  readContext(dir: string, alias?: string): GitContext | null
}

/** 项目规约来源提供者契约。 */
export interface RulesProvider {
  create(options: {
    readonly workspace: WorkspaceResolver
    readonly sources?: readonly string[]
    readonly signal?: AbortSignal
  }): ProjectRules
}

/** 文件/目录/图片材料提供者契约。 */
export interface MaterialsProvider {
  create(options: {
    readonly workspace: WorkspaceResolver
    readonly home: string
    readonly sources?: readonly string[]
  }): Materials
}

/** sudo 密码认证契约。 */
export interface SudoValidator {
  authenticate(request: {
    readonly command: string
    readonly cwd?: string
    readonly signal?: AbortSignal
  }): Promise<SudoAuthResult>
}

/** Worktree / 隔离工作区契约。 */
export interface WorkspaceIsolation {
  reconcileSession(input: { readonly session: SessionId; readonly primaryRoot: string }): Promise<{
    readonly activeRoot: string
    readonly worktreeId: string | null
    readonly fallbackReason?: string
    readonly git: GitContext | null
  }>
  promptInfo(input: {
    readonly primaryRoot: string
    readonly activeRoot: string
    readonly git: GitContext | null
    readonly alias?: string
    readonly managed?: boolean
  }): WorktreePromptInfo
  list(input: { readonly session: SessionId; readonly primaryRoot: string; readonly activeRoot: string }): Promise<WorktreeListResult>
  create?(input: WorktreeCreateInput): Promise<WorktreeMutationResult>
  switchTo?(input: WorktreeSwitchInput): Promise<WorktreeMutationResult>
  leave?(input: WorktreeLeaveInput): Promise<WorktreeMutationResult>
  remove?(input: WorktreeRemoveInput): Promise<WorktreeMutationResult>
}

/** 会话级编程能力插件（由 @magic/coding 实现并注入会话与工具运行时）。 */
export interface CodingSessionPlugin {
  readonly tools: readonly ToolDefinition[]
  readonly gate: PermissionGate
  readonly toolExtension: ToolRuntimeExtension
  readonly ownNoteCall: (call: ToolCall) => boolean
  readonly isNoteTool?: (name: string) => boolean
  readonly promptSections: () => readonly PromptSection[]
  readonly formatRules: (base: string, load: RulesLoad) => string
  readonly tailBlocks: readonly (() => string | undefined)[]
  readonly hasBackgroundWait?: () => boolean
  readonly cancelBackgroundWait?: () => void
  readonly stopBackground?: (id: string) => Promise<BackgroundStop>
  readonly asyncToolBackground?: AsyncToolBackgroundHost | undefined
  readonly setActiveRoot?: (root: string | null) => void
  readonly registerHooks?: (hooks: AgentHookRegistry) => void
  readonly close?: () => Promise<void> | void
}

/** Engine 注入的完整编程扩展契约（engine 只依赖本接口，由 apps/engine 装配注入 createCodingExtension()）。 */
export interface EngineCodingExtension {
  readonly workspace: {
    create(options: { readonly roots: readonly string[] }): WorkspaceResolver
  }
  readonly git: GitObserver
  readonly rules: RulesProvider
  readonly materials: MaterialsProvider
  readonly knownToolNames?: readonly string[]
  readonly mayAffectGitState?: (toolName: string) => boolean
  createSession(input: {
    readonly session: SessionId
    readonly workspace: WorkspaceResolver
    readonly notes?: WorkingNotes
    readonly sink: EventSink
    readonly stamper: EventStamper
    readonly env?: Readonly<Record<string, string>>
    readonly readonlyWorker?: boolean
    readonly worktreeReadOnly?: boolean
    readonly activeWorktreeRoot?: string | undefined
    readonly enableBackground?: boolean
    readonly sudo?: SudoValidator
    readonly isolation?: WorkspaceIsolation
    readonly backgroundStateChanged?: (view: BackgroundView) => void
    readonly deliverBackground?: (finish: BackgroundChange, ref: string) => boolean
    readonly insertWake?: WaitYieldTrigger | undefined
    readonly now?: () => number
  }): CodingSessionPlugin
}
