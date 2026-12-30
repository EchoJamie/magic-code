import type { ClusterAction, ClusterNodeId, ClusterProjection, WorkOrigin } from '../shared/cluster.ts'
import type { GoalStatus, GoalVerdict } from './goal.ts'
import type { KernelEvent } from './events.ts'
import type { Entry, PlanStep, SessionSummary } from './entries.ts'
import type { QuestionAnswer, QuestionRequest } from './question.ts'
import type { RunNotice, RunState, StopPhase } from './runs.ts'
import type { BoardTaskStatus, CollabMemberState, CollabWorkspaceMode } from './work-coordination.ts'

/** 兼容准入以原生协议号为准（不按软件版本字符串硬绑定）；`SOFTWARE_VERSION` 仅作展示与诊断信息。 */
export const NATIVE_PROTOCOL = 5
export const SOFTWARE_VERSION = '0.3.0'
/** 打包时由 `scripts/macos/build-components.mjs` 注入的内部构建号（`YYYYMMDDHHMM`）；源码直跑态为空串。 */
export const SOFTWARE_BUILD = ''

export type ParsedSoftwareVersion = {
  readonly version: string
  readonly build?: string
}

export type SoftwareVersionStyle = 'short' | 'vshort' | 'standard' | 'vstandard' | 'semver'

/** 解析 `"0.3.0+202612210623"` 或 `"0.3.0"` 为 `{ version, build }`。 */
export function parseSoftwareVersion(raw: string): ParsedSoftwareVersion {
  const trimmed = raw.trim()
  const plus = trimmed.indexOf('+')
  if (plus < 0) return { version: trimmed }
  const version = trimmed.slice(0, plus).trim()
  const build = trimmed.slice(plus + 1).trim()
  return build.length > 0 ? { version, build } : { version }
}

/**
 * 从同一对 `(version, build)` 派生不同显示形态：
 * - `short`: `"0.3.0"`
 * - `vshort`: `"v0.3.0"`
 * - `standard`: `"0.3.0 (202612210623)"`；`build` 为空且 `devFallback` 为 true 时输出 `"0.3.0 (dev)"`，否则 `"0.3.0"`
 * - `vstandard`: `"v0.3.0 (202612210623)"`（同 `standard`，带 `v` 前缀）
 * - `semver`: `"0.3.0+202612210623"`（协议线与日志机器可读串；`build` 为空时 `"0.3.0"`）
 */
export function formatSoftwareVersion(
  input: string | ParsedSoftwareVersion,
  style: SoftwareVersionStyle = 'standard',
  options: { readonly devFallback?: boolean } = {},
): string {
  const parsed: ParsedSoftwareVersion = typeof input === 'string'
    ? parseSoftwareVersion(input)
    : input.build !== undefined && input.build.trim().length > 0
      ? { version: parseSoftwareVersion(input.version).version, build: input.build.trim() }
      : parseSoftwareVersion(input.version)
  const { version, build } = parsed
  switch (style) {
    case 'short':
      return version
    case 'vshort':
      return `v${version}`
    case 'semver':
      return build ? `${version}+${build}` : version
    case 'standard': {
      const suffix = build ?? (options.devFallback ? 'dev' : undefined)
      return suffix ? `${version} (${suffix})` : version
    }
    case 'vstandard': {
      const suffix = build ?? (options.devFallback ? 'dev' : undefined)
      return suffix ? `v${version} (${suffix})` : `v${version}`
    }
  }
}

/** 完整协议线版本串：打包态 `"0.3.0+YYYYMMDDHHMM"`，源码开发态 `"0.3.0"`。 */
export const SOFTWARE_FULL_VERSION = formatSoftwareVersion(
  { version: SOFTWARE_VERSION, build: SOFTWARE_BUILD },
  'semver',
)

export type ServiceIdentity = {
  readonly protocol: number
  readonly version: string
  readonly source: string
  readonly serviceInstance: string
  readonly base: string
  readonly nodeId?: string
}

export type AttentionItem = RunNotice & {
  readonly deliveredTo: readonly string[]
  readonly fact: string
}

/** 同拍捕获的只读成员摘要；用于跨端名册展示。 */
export type NativeMember = {
  readonly session: string
  readonly name: string
  readonly state: RunState
  readonly elapsedMs?: number
  readonly activeSince?: number
  readonly role?: string
  readonly collabState?: CollabMemberState
  readonly workspaceMode?: CollabWorkspaceMode
  readonly worktreePath?: string
  readonly model?: string
  readonly readonly?: boolean
  readonly taskId?: string
  readonly lastError?: string
  readonly action?: string
  readonly reason?: string
}

export type NativeBoardTask = {
  readonly id: string
  readonly title: string
  readonly status: BoardTaskStatus
  readonly dependsOn: readonly string[]
  readonly owner?: string
  readonly note?: string
  readonly blocked: boolean
}

export type NativeBoardMessage = {
  readonly seq: number
  readonly sender: string
  readonly content: string
  readonly mentions: readonly string[]
  readonly createdAt: number
}

export type NativeBoard = {
  readonly diagram?: import('./rich.ts').RichDiagram
  readonly collabId: string
  readonly tasks: readonly NativeBoardTask[]
  readonly messages: readonly NativeBoardMessage[]
}

export type NativeGoalSummary = {
  readonly text: string
  readonly setAt: number
  readonly status: GoalStatus
  readonly elapsedMs: number
  readonly activeSince: number | null
  readonly verdicts: readonly GoalVerdict[]
}

export type NativePlanSummary = {
  readonly goal?: string
  readonly steps: readonly PlanStep[]
  readonly notes: string
}

export type NativePendingQuestion = QuestionRequest

/** 原生状态栏展示的 Git 分支摘要（同源于 `GitContext`）。 */
export type NativeGitContext = {
  readonly branch: string | null
  readonly shortSha?: string
  readonly repoName: string
  readonly isWorktree: boolean
  readonly path: string
}

/** 服务生成完整投影；UI 只按身份呈现，不从事件重建领域状态。 */
export type NativeWork = {
  readonly thinking?: boolean
  /** 缺席表示运行快照无效，不能以零代替。 */
  readonly background?: number
  readonly session: string
  readonly title: string
  readonly workspace: readonly string[]
  readonly state: RunState
  readonly action?: string
  readonly reason?: string
  readonly since: number
  /** 当前停止目标的代次；新执行/新一轮输入使旧目标失效，与服务身份共同核对。 */
  readonly gen: number | null
  readonly affected: boolean
  readonly archived: boolean
  readonly canArchive: boolean
  readonly terminalOpen: boolean
  readonly currentNotice?: AttentionItem
  readonly members?: readonly NativeMember[]
  readonly git?: NativeGitContext
  readonly board?: NativeBoard
  readonly goal?: NativeGoalSummary
  readonly plan?: NativePlanSummary
  readonly pendingQuestion?: NativePendingQuestion
  readonly queuedInputs?: number
  readonly origin?: WorkOrigin
}

export type NativeProjection = {
  readonly serviceInstance: string
  readonly revision: number
  readonly accepting: boolean
  readonly works: readonly NativeWork[]
  readonly scheduleSummary?: import('./companion.ts').ScheduleSummary
  readonly configuration?: { readonly stamp: string | null; readonly error?: string }
  /** 证据目录（仅路径不含正文）——设置页「复制路径/Finder 打开」的取材；缺省＝没有这一摊。 */
  readonly evidencePaths?: readonly string[]
  readonly cluster?: ClusterProjection
}

export type NativeSession = SessionSummary & { readonly git?: NativeGitContext; readonly background?: number; readonly state: RunState; readonly canArchive: boolean; readonly terminalOpen: boolean; readonly reason?: string }
export type SessionManagement = { readonly session: string; readonly action: 'archive' | 'restore' | 'rename'; readonly title?: string; readonly nodeId?: ClusterNodeId }
export type SessionManagementResult = SessionManagement & { readonly ok: boolean; readonly archived?: boolean; readonly error?: string }

export type NativeRequest =
  | { readonly t: 'companion.push.register'; readonly request: string; readonly token?: string }
  | import('./companion.ts').CompanionRPC
  | ({ readonly t: 'native.memory'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId } & import('./notes.ts').NoteReadQuery)
  | ({ readonly t: 'native.memory.source'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId } & Omit<import('./control.ts').MemorySourceRead, 'type' | 'requestId' | 'session'>)
  | { readonly t: 'native.sessions'; readonly request: string; readonly nodeId?: ClusterNodeId; readonly archived?: boolean; readonly workspace?: readonly string[]; readonly search?: string }
  | { readonly t: 'native.history'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly after?: number; readonly source?: AttentionItem['source'] }
  | { readonly t: 'native.session.manage'; readonly request: string; readonly serviceInstance: string; readonly items: readonly SessionManagement[] }
  | { readonly t: 'hello'; readonly role: 'observer'; readonly answersQuestions?: true; readonly protocol: number; readonly version: string; readonly source: string; readonly base: string }
  | { readonly t: 'native.engine.stop'; readonly request: string; readonly identity: ServiceIdentity; readonly idleOnly?: boolean }
  | { readonly t: 'native.refresh' }
  | { readonly t: 'native.runtime.read'; readonly request: string }
  | { readonly t: 'native.runtime.reconnect'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly gen: number; readonly name: string }
  | { readonly t: 'native.inspect'; readonly request: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly notice?: string }
  | { readonly t: 'native.stop'; readonly request: string; readonly serviceInstance: string; readonly targetServiceInstance?: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly gen: number }
  | { readonly t: 'native.read'; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly ids: readonly string[] }
  | { readonly t: 'native.delivered'; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly receiver?: string; readonly ids: readonly string[] }
  | { readonly t: 'native.question.answer'; readonly request: string; readonly serviceInstance: string; readonly nodeId?: ClusterNodeId; readonly answer: QuestionAnswer }
  | { readonly t: 'native.goal.toggle'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly nodeId?: ClusterNodeId; readonly action: 'set' | 'pause' | 'resume' | 'stop'; readonly text?: string }
  | { readonly t: 'native.cluster.action'; readonly request: string; readonly serviceInstance: string; readonly action: ClusterAction }

export type NativeResponse =
  | import('./companion.ts').CompanionResult
  | { readonly t: 'native.memory.result'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly notes?: import('./notes.ts').NoteState; readonly material?: import('./memory.ts').MaterialPage; readonly error?: string }
  | { readonly t: 'native.sessions.result'; readonly request: string; readonly serviceInstance: string; readonly sessions?: readonly NativeSession[]; readonly total?: number; readonly truncated?: true; readonly error?: string }
  | { readonly t: 'native.history.result'; readonly request: string; readonly serviceInstance: string; readonly session: string; readonly entries?: readonly Entry[]; readonly events?: readonly KernelEvent[]; readonly next?: number; readonly done: boolean; readonly truncated?: true; readonly error?: string }
  | { readonly t: 'native.session.managed'; readonly request: string; readonly serviceInstance: string; readonly results: readonly SessionManagementResult[] }
  | { readonly t: 'native.welcome'; readonly identity: ServiceIdentity; readonly projection: NativeProjection }
  | { readonly t: 'native.projection'; readonly projection: NativeProjection }
  | { readonly t: 'native.inspected'; readonly request: string; readonly work?: NativeWork; readonly error?: string }
  | { readonly t: 'native.stopped'; readonly request: string; readonly session: string; readonly phase: StopPhase; readonly note?: string }
  | { readonly t: 'native.runtime.result'; readonly request: string; readonly serviceInstance: string; readonly mcp?: readonly { readonly session: string; readonly gen: number | null; readonly servers: readonly unknown[] }[]; readonly canChangeData?: boolean; readonly error?: string; readonly note?: string }
  | { readonly t: 'native.engine.result'; readonly request: string; readonly phase: 'accepted' | 'done' | 'failed'; readonly error?: string }
  | { readonly t: 'native.action.result'; readonly request: string; readonly serviceInstance: string; readonly ok: boolean; readonly note?: string; readonly error?: string }
  | { readonly t: 'native.cluster.result'; readonly request: string; readonly serviceInstance: string; readonly ok: boolean; readonly projection: ClusterProjection; readonly encodedInvite?: string; readonly nodeId?: string; readonly error?: string }
  | { readonly t: 'native.error'; readonly reason: string }

/** 当前 Engine 及最后一次生命周期结果；文件存在不代表在线。 */
export type EnginePhase = 'starting' | 'ready' | 'stopping' | 'stopped' | 'unreachable' | 'failed'
export type HostDiscovery = ServiceIdentity & {
  readonly socket: string
  readonly lifecycle: string
  readonly pid?: number
  readonly startedAt?: number
  readonly state: EnginePhase
  readonly request?: string
  readonly error?: string
}
