import type {
  Command,
  GoalCommand,
  ModelConfigureRequest,
  ModelSwitchRequest,
  PrefsSetRequest,
  ProviderSaveRequest,
  SessionCommand,
  UserInput,
} from '../conversation/control.ts'
import type { Content, EntryKind, PlanNote, ReasoningState, UsedSkill } from '../conversation/entries.ts'
import type { Decider, Decision, KernelEvent } from '../conversation/events.ts'
import type { InputManage } from '../conversation/input.ts'
import type { NotePage } from '../conversation/notes.ts'
import type { BlobRef, RecordId, SessionId, TurnId } from './ids.ts'
import type { ExternalToolRef } from './mcp.ts'

export type RefusalKind = 'irreversible' | 'su' | 'sudo-unsupported'

export type SudoPlan = {
  readonly command: string
  readonly run: string
  readonly program: string
}

export type SudoAuthResult =
  | {
      readonly ok: true
      readonly env?: Readonly<Record<string, string>>
      readonly dispose?: () => void
    }
  | {
      readonly ok: false
      readonly reason: 'cancelled' | 'failed'
      readonly detail?: string
    }

export type TurnStatus = 'running' | 'completed' | 'aborted' | 'failed'

export type StepStatus = 'running' | 'completed' | 'aborted' | 'failed'

export type StepIdentity = {
  readonly provider?: string
  readonly model?: string
}

export type InFlightCall = {
  readonly call: RecordId | null
  readonly entry: RecordId | null
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly turn: TurnId | null
  readonly requested: boolean
  readonly decision: Decision | null
  readonly decider: Decider | null
}

export type RecoveryScan = {
  readonly session: SessionId
  readonly openTurn: TurnId | null
  readonly lastTurn: TurnId | null
  readonly calls: readonly InFlightCall[]
}

export type BackgroundFinish = {
  readonly kind?: 'command' | 'tool'
  readonly tool?: string
  readonly reason?: string
  readonly stoppedBy?: 'model' | 'user' | 'scope'
  readonly id: string
  readonly command: string
  readonly outputPath: string
  readonly ok: boolean
  readonly exit: number | null
  readonly stopped?: true
}

export type BackgroundRunning = {
  readonly kind?: 'command' | 'tool'
  readonly tool?: string
  readonly state?: 'running' | 'stopping' | 'unconfirmed'
  readonly reason?: string
  readonly startedAt?: number
  readonly cwd?: string
  readonly worktree?: string
  readonly id: string
  readonly command: string
  readonly outputPath: string
}

export type BackgroundStart =
  | {
      readonly ok: true
      readonly id: string
      readonly outputPath: string
    }
  | { readonly ok: false; readonly reason: string }

export type BackgroundWait =
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly state: 'waiting'; readonly ids: readonly string[] }
  | { readonly ok: true; readonly state: 'changed'; readonly results: readonly BackgroundFinish[] }

export type BackgroundStop =
  | { readonly ok: true; readonly note: string; readonly already?: true; readonly finish?: BackgroundFinish }
  | { readonly ok: false; readonly reason: string }

export type ProjectRule = {
  readonly kind: 'agents' | 'claude-md' | 'magic-rules' | 'claude-rules' | 'source'
  readonly path: string
  readonly root: string | null
  readonly scope: string | null
  readonly name: string
  readonly paths: readonly string[]
  readonly text: string
}

export type RulesProblem = {
  readonly path: string
  readonly message: string
  readonly kind: 'error' | 'choice'
}

export type RulesLoad = {
  readonly documents: readonly ProjectRule[]
  readonly problems: readonly RulesProblem[]
  readonly truncated: boolean
}

export type SkillOrigin = 'magic' | 'agents'

export type SkillSource = 'project' | 'user' | 'configured'

export type Skill = {
  readonly name: string
  readonly description: string
  readonly path: string
  readonly source: SkillSource
  readonly origin: SkillOrigin
  readonly label: string
  readonly disableModelInvocation?: boolean
}

export type SkillProblem = {
  readonly path: string
  readonly message: string
  readonly kind: 'error' | 'choice'
}

export type SkillCatalog = {
  readonly skills: readonly Skill[]
  readonly problems: readonly SkillProblem[]
}

export type SkillMaterial = {
  readonly skill: Skill
  readonly text: string
}

export type SkillRead =
  | { readonly ok: true; readonly material: SkillMaterial }
  | { readonly ok: false; readonly reason: string }

export type MaterialRequest = {
  readonly kind: 'file' | 'dir'
  readonly source: string
  readonly external?: true
}

export type Material =
  | {
      readonly kind: 'file'
      readonly path: string
      readonly label: string
      readonly text: string
      readonly truncated?: true
    }
  | {
      readonly kind: 'dir'
      readonly path: string
      readonly label: string
      readonly text: string
      readonly omitted?: number
    }
  | {
      readonly kind: 'image'
      readonly path: string
      readonly label: string
      readonly name: string
      readonly mime: string
      readonly bytes: Uint8Array
    }

export type MaterialRead =
  | { readonly ok: true; readonly material: Material }
  | { readonly ok: false; readonly reason: string }

export type MaterialLoad =
  | { readonly ok: true; readonly materials: readonly Material[] }
  | { readonly ok: false; readonly reason: string }

export type PathCandidates = {
  readonly rows: readonly PathCandidate[]
  readonly note?: string
}

export type PathCandidate = {
  readonly path: string
  readonly display: string
  readonly kind: 'file' | 'directory'
  readonly external: boolean
}

export type PageFetch = PageFetchOk | PageFetchFailure

export type PageFetchOk = {
  readonly ok: true
  readonly url: string
  readonly title: string
  readonly markdown: string
}

export type PageFetchFailure = {
  readonly ok: false
  readonly reason: string
}

export type WebSearchItem = {
  readonly title: string
  readonly url: string
  readonly date?: string
  readonly summary?: string
}

export type WebSearchOutcome =
  | { readonly ok: true; readonly results: readonly WebSearchItem[] }
  | { readonly ok: false; readonly reason: string }

export type DistillOutcome =
  | {
      readonly ok: true
      readonly answer: string
      readonly model: string
    }
  | { readonly ok: false; readonly kind: 'failed'; readonly reason: string }

export type HistoryQuery = {
  readonly before?: RecordId
  readonly entry?: RecordId
  readonly offset?: number
}

export type HistoryEntry = {
  readonly id: RecordId
  readonly kind: EntryKind
  readonly text: string
  readonly truncated?: true
  readonly nextOffset?: number
}

export type HistoryPage = {
  readonly entries: readonly HistoryEntry[]
  readonly nextBefore?: RecordId
  readonly note?: string
}

export type UserContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mime: string
      readonly data: Uint8Array
    }

export type UserMessageContent = string | readonly UserContentPart[]

export type ModelMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: UserMessageContent }
  | {
      readonly role: 'assistant'
      readonly content: string
      readonly toolCalls?: readonly ToolCall[]
      readonly reasoning?: string
      readonly reasoningState?: ReasoningState
    }
  | {
      readonly role: 'tool'
      readonly callId: string
      readonly name: string
      readonly ok: boolean
      readonly output: string
    }

export type ModelFinishReason =
  | 'stop'
  | 'tool-calls'
  | 'length'
  | 'content-filter'
  | 'error'
  | 'other'

export type ModelTraits = {
  readonly inlineThinking?: { readonly tag: string }
}

export type ModelUsage = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

export type ToolCall = {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly invalid?: boolean
  readonly rawArgs?: string
  readonly external?: ExternalToolRef
  readonly via?: string
}

export type ToolResult = {
  readonly ok: boolean
  readonly output: string
  readonly content: Content
  readonly callRef: RecordId
  readonly call?: string
  readonly cwd?: string
  readonly skill?: UsedSkill
  readonly plan?: PlanNote | null
  readonly read?: {
    readonly path: string
    readonly covers: 'exact' | 'subtree'
  }
  readonly halt?: true
  readonly notExecuted?: true
  readonly background?: BackgroundWait | BackgroundFinish
}

export type PermissionContext = {
  readonly roots: readonly string[]
  readonly declaredRoots: readonly string[]
  readonly defaultRoot: string
}

export type ExecResult =
  | {
      readonly ok: true
      readonly exit: number
      readonly stdout: string
      readonly stderr: string
      readonly truncated?: boolean
      readonly cwd?: string
    }
  | {
      readonly ok: false
      readonly reason: 'timeout'
      readonly cleanup?: { readonly confirmed: boolean; readonly note?: string }
      readonly outputIncomplete?: boolean
      readonly message: string
      readonly background?: { readonly id: string; readonly outputPath: string }
      readonly timeoutMs: number
      readonly stdout: string
      readonly stderr: string
      readonly truncated?: boolean
    }
  | {
      readonly ok: false
      readonly reason: 'backgrounded'
      readonly trigger: 'insert'
      readonly message: string
      readonly background: { readonly id: string; readonly outputPath: string }
      readonly stdout: string
      readonly stderr: string
      readonly truncated?: boolean
    }
  | {
      readonly ok: false
      readonly reason: 'canceled' | 'cleanup'
      readonly message: string
      readonly stdout: string
      readonly stderr: string
      readonly truncated?: boolean
      readonly outputIncomplete?: boolean
      readonly cleanup: { readonly confirmed: boolean; readonly note?: string }
    }
  | {
      readonly ok: false
      readonly reason: 'spawn'
      readonly message: string
    }

export type ExecFailureReason = 'timeout' | 'spawn' | 'canceled' | 'cleanup'

export type ReadResult = {
  readonly note?: Omit<NotePage, 'cursor' | 'links'>
  readonly content: string
  readonly truncated?: boolean
  readonly window?: ReadWindow
}

export type ReadWindow = {
  readonly from: number
  readonly through: number
  readonly totalLines?: number
  readonly totalBytes: number
  readonly next?: number
  readonly oversizedLine?: number
}

export type WriteData = { readonly text: string } | { readonly bytes: Uint8Array }

export type ListEntry = {
  readonly name: string
  readonly kind?: 'file' | 'directory' | 'other'
  readonly size?: number
}

export type MatchHit = {
  readonly path: string
  readonly line?: number
  readonly column?: number
  readonly text?: string
  readonly context?: true
}

export type MatchMode = 'grep' | 'glob'

export type MatchOptions = {
  readonly mode: MatchMode
  readonly path?: string
  readonly maxResults?: number
  readonly include?: string
  readonly context?: number
  readonly signal?: AbortSignal
}

export type ResolvedPath = {
  readonly absolute: string
  readonly root?: string
  readonly identity?: FileIdentity | null
  readonly parentIdentity?: FileIdentity
}

export type FileIdentity = { readonly dev: string; readonly ino: string }

export type CommandRoutes = {
  onInput(input: UserInput): void
  onInputManage?(command: InputManage): void
  onInterrupt(): void
  onModelSwitch(request: ModelSwitchRequest): void
  onSession(command: SessionCommand): void
  onHistoryRead(session?: SessionId): void
  onPlanRead?(session?: SessionId, requestId?: string): void
  onGoal?(command: GoalCommand): void
  onGitRefresh?(): void | Promise<void>
  onWorktreeList?(requestId?: string): void | Promise<void>
  onWorktreeLeave?(session?: SessionId): void | Promise<void>
  onModelList(): void
  onModelRefresh(provider?: string): void
  onModelConfigure(request: ModelConfigureRequest): void
  onProviderList(): void
  onModelOverride(request: Extract<Command, { type: 'model.override' }>): void | Promise<void>
  onProviderSave(request: ProviderSaveRequest): void
  onProviderRemove(provider: string): void
  onSkillList(): void
  onPathList(query: string): void
  onPathIdentify(path: string, external?: true): void
  onImageExport(blob: BlobRef, name: string, mime: string, session?: SessionId): void
  onMcpList(): void
  onMcpReconnect(server: string): void
  onPrefsSet(request: PrefsSetRequest): void
  onWebList(): void
  onWebConfigure(provider: string | null): void
}

export type ControlTransport = {
  send(command: Command): void
  subscribe(listener: (event: KernelEvent) => void): () => void
}

export type KernelTransport = {
  send(event: KernelEvent): void
  subscribe(handler: (command: Command) => void): () => void
}

export type DangerReason =
  | 'external'
  | 'irreversible'
  | 'out-of-bounds'
  | 'system'
  | 'outbound'
  | 'unknown'

export type DangerClass =
  | { readonly level: 'light' }
  | { readonly level: 'gated'; readonly reason?: DangerReason }
  | { readonly level: 'by-call'; readonly note: string }

export type JsonSchema = Readonly<Record<string, unknown>>

export type ToolSpec = {
  readonly name: string
  readonly summary: string
  readonly parameters: JsonSchema
  readonly danger: DangerClass
  readonly readOnly?: boolean
}

export type ToolSetRow = Omit<ToolSpec, 'parameters'>
