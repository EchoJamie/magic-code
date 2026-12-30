import type {
  AgentModelConfig,
  BlobRef,
  BoardMessage,
  BoardTask,
  BoardTasksMutation,
  CollabMember,
  CollabMemberState,
  CollabWorkspaceMode,
  CollaborationId,
  ConsumeBoardResult,
  ContextCoverage,
  Decision,
  Entry,
  EntryRange,
  EventDataOf,
  EventKind,
  GoalInput,
  GoalObject,
  GoalVerdict,
  HistoryPage,
  HistoryQuery,
  KernelEvent,
  MaterialLoad,
  MaterialRead,
  McpCallOutcome,
  McpConnectionState,
  McpToolInfo,
  McpToolRejection,
  ModelCacheAccess,
  ModelFinishReason,
  ModelInfoSnapshot,
  ModelMessage,
  ModelUsage,
  NewEntry,
  NoteReadQuery,
  NoteState,
  OutputDelta,
  OwnedProcess,
  PageFetch,
  PathCandidates,
  PermissionContext,
  PlanSnapshot,
  ReadResult,
  RecordId,
  RecoveryScan,
  RefusalKind,
  ResolvedPath,
  RulesLoad,
  SessionCommand,
  SessionId,
  SessionQuery,
  SessionSummary,
  SkillCatalog,
  SkillRead,
  StepId,
  StepIdentity,
  StepStatus,
  StoredInput,
  SudoPlan,
  Timestamp,
  ToolCall,
  ToolResult,
  ToolSpec,
  TurnId,
  TurnOrigin,
  TurnStatus,
  UserInput,
  WebSearchOutcome,
  DistillOutcome,
  WriteData,
} from '@magic/protocol'
import type { ReasoningState } from '@magic/protocol'

export const DEFAULT_YIELD_GRACE_MS = 1_500
export const POST_YIELD_GRACE_MS = 250

export type WaitYieldTrigger = {
  /** 只读交集探测（异常时安全返回 false）。 */
  pending(): boolean
  /** 订阅新插入消息入队事件；返回幂等取消函数。 */
  subscribe(listener: () => void): () => void
  /** 返回当前工具应使用的目标宽限窗毫秒数。 */
  graceMs?(): number
  /** 标记本批次已实际发生过一次工具转后台。 */
  notifyYielded?(): void
}

export type DetachedToolTaskOutcome = {
  readonly ok: boolean
  readonly output: string
}

export type DetachedToolTaskRequest = {
  readonly tool: string
  readonly label: string
  readonly startedAt: number
  readonly promise: Promise<DetachedToolTaskOutcome>
  readonly cancel: () => void
  readonly onSettle?: (outcome: DetachedToolTaskOutcome) => void
}

export type DetachedToolTaskResult =
  | { readonly ok: true; readonly id: string; readonly outputPath: string }
  | { readonly ok: false; readonly reason: string }

export interface AsyncToolBackgroundHost {
  adoptToolTask(request: DetachedToolTaskRequest): Promise<DetachedToolTaskResult>
}

export type EventSink = {
  emit(event: KernelEvent): void
}

export type EventStamper = {
  stamp<K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent
  beginTurn(turn: TurnId | undefined): void
  beginStep?(step: StepId | undefined): void
}

export type BlobStore = {
  put(data: Uint8Array | string): Promise<BlobRef>
  get(ref: BlobRef): Promise<Uint8Array>
}

export type RebuildHandoff = {
  readonly lastTurn: TurnId | null
  readonly announced: boolean
}

export interface ConversationService {
  submit(input: UserInput): void
  interrupt(): void
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  newSession(): Promise<SessionId>
  openSession(session: SessionId): Promise<void>
  renameSession(session: SessionId, title: string): Promise<void>
  rebuild(session: SessionId, handoff: RebuildHandoff): Promise<unknown>
  sessionCommand?(command: SessionCommand): Promise<void>
}

export type ModelRequest = {
  readonly messages: readonly ModelMessage[]
  readonly tools?: readonly ToolSpec[]
}

export type ModelResult = {
  readonly finishReason?: ModelFinishReason
  readonly usage?: ModelUsage
  readonly complete: boolean
  readonly reasoningState?: ReasoningState
  readonly toolCalls?: readonly ToolCall[]
  readonly backoffWoken?: true
}

export type ModelStream = {
  readonly events: AsyncIterable<KernelEvent>
  readonly result: Promise<ModelResult>
}

export interface ModelGateway {
  stream(
    request: ModelRequest,
    opts: { readonly signal?: AbortSignal; readonly backoffWake?: WaitYieldTrigger; readonly stamper?: EventStamper },
  ): ModelStream
}

export interface ModelInfoCache {
  read(provider: string, access?: ModelCacheAccess): ModelInfoSnapshot | undefined
  replace(snapshot: ModelInfoSnapshot, access?: ModelCacheAccess): Promise<void>
  drop(provider: string, access?: ModelCacheAccess): Promise<void>
}

export type CompressionModel = {
  readonly identity?: string
  readonly gateway: ModelGateway
  readonly inputBudget?: number
  readonly location?: string
}

export type CompressionPreparation = CompressionModel | { readonly failure: string; readonly identity: string }

export interface McpConnection {
  readonly server: string
  readonly transport: 'stdio' | 'http'
  readonly state: McpConnectionState
  tools(): readonly McpToolInfo[]
  readonly rejected: readonly McpToolRejection[]
  call(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<McpCallOutcome>
  close(): Promise<void>
  reconnect(): Promise<void>
}

export type ProcessHandle = {
  readonly pid: number
  readonly startedAt?: number
  readonly stdin: {
    write(data: string | Uint8Array): unknown
    flush(): number | Promise<number>
    end(): void
  } | null
  readonly stdout: ReadableStream<Uint8Array> | null
  readonly exited: Promise<number>
}

export type ProcessSpawnOptions = {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly ledger?: ProcessLedger
  readonly keepStdin?: boolean
  readonly kind: 'exec' | 'background' | 'mcp'
  readonly what: string
}

export type ProcessPort = {
  spawn(argv: readonly string[], options: ProcessSpawnOptions): Promise<ProcessHandle>
}

export interface ProcessLedger {
  beginSpawn?(): () => void
  close?(): Promise<void>
  add(input: { readonly pgid: number; readonly startedAt?: number; readonly kind: OwnedProcess['kind']; readonly what: string }): Promise<void>
  remove?(pgid: number, startedAt?: number): void
  list(): readonly OwnedProcess[]
  onChange(listener: () => void): void
}

export interface ToolRuntime {
  definitions(): readonly ToolSpec[]
  validate?(call: ToolCall): string | undefined
  invoke(
    call: ToolCall,
    opts: {
      readonly entry?: import('@magic/protocol').EntryReference
      readonly origin?: TurnOrigin
      readonly originId?: string
      readonly signal?: AbortSignal
      readonly onOutput?: (delta: OutputDelta) => void
    },
  ): Promise<ToolResult>
}

export interface PermissionGate {
  decide(
    call: ToolCall,
    ctx: PermissionContext,
    callRef: RecordId,
    signal?: AbortSignal,
  ): Promise<Decision>
  refusalOf?(call: ToolCall, ctx: PermissionContext): RefusalKind | undefined
  refusalDetail?(call: ToolCall, ctx: PermissionContext): string | undefined
  sudoPlan?(call: ToolCall, ctx: PermissionContext): SudoPlan | undefined
}

export interface CoverageRecords {
  read(): ContextCoverage
  readPrunedThrough?(): number | null
  advancePrunedThrough?(through: number): void
  publish(input: {
    readonly previousSummary: number | null
    readonly from: number
    readonly through: number
    readonly at: number
    readonly compact?: { readonly requestId: string; readonly focus?: string }
    readonly notesSaved?: boolean
    readonly format?: 'compaction-v2'
    readonly retainedUsers?: readonly number[]
    readonly text?: string
  }): number
}

export interface InputRecords {
  accept(input: UserInput & { ref: string }, at: number): StoredInput
  reject(input: UserInput & { ref: string }, reason: string, at: number, kind: 'capacity' | 'closing' | 'archived'): StoredInput
  get(ref: string): StoredInput | undefined
  list(): readonly StoredInput[]
  edit(ref: string, revision: number, input: UserInput): boolean
  withdraw(ref: string, revision: number): boolean
  rejectPending(ref: string, reason: string, kind: 'closing' | 'archived'): boolean
  dequeue(ref: string, revision: number): boolean
  consume(
    ref: string,
    revision: number,
    entry: NewEntry,
    extras?: readonly { readonly ref: string; readonly revision: number }[],
  ): RecordId | undefined
  attach(ref: string, revision: number, entry: RecordId, turn: TurnId | null): boolean
  hold(ref: string, reason: string | undefined): void
  fail(ref: string, reason: string): void
  retry(ref: string, revision: number): boolean
  included(entries: readonly RecordId[]): readonly StoredInput[]
}

export interface CollaborationRecords {
  collabForSession(sessionId: SessionId): { readonly collabId: CollaborationId; readonly self: CollabMember } | undefined
  ensureCoordinator(input: {
    readonly collabId: CollaborationId
    readonly sessionId: SessionId
    readonly model?: AgentModelConfig
    readonly at: Timestamp
  }): CollabMember
  listMembers(collabId: CollaborationId): readonly CollabMember[]
  getMember(collabId: CollaborationId, name: string): CollabMember | undefined
  getMemberBySession(sessionId: SessionId): CollabMember | undefined
  registerWorker(input: {
    readonly collabId: CollaborationId
    readonly name: string
    readonly sessionId: SessionId
    readonly role?: string
    readonly workspaceMode?: CollabWorkspaceMode
    readonly worktreePath?: string
    readonly model?: AgentModelConfig
    readonly readonly?: boolean
    readonly taskId?: string
    readonly at: Timestamp
  }): CollabMember
  updateMemberState(
    sessionId: SessionId,
    input: { readonly state: CollabMemberState; readonly at: Timestamp; readonly lastError?: string | null },
  ): CollabMember | undefined
  updateMemberModel(collabId: CollaborationId, name: string, model: AgentModelConfig, at: Timestamp): CollabMember
  updateMemberWorktree(collabId: CollaborationId, name: string, worktreePath: string | null, at: Timestamp): CollabMember | undefined
  bindMemberTask(collabId: CollaborationId, name: string, taskId: string | null, at: Timestamp): CollabMember | undefined
  postMessage(input: {
    readonly collabId: CollaborationId
    readonly sender: string
    readonly content: string
    readonly at: Timestamp
  }): BoardMessage
  getMessage(collabId: CollaborationId, seq: number): BoardMessage | undefined
  readMessages(collabId: CollaborationId, opts?: { readonly since?: number; readonly limit?: number }): readonly BoardMessage[]
  unreadMessages(sessionId: SessionId): { readonly messages: readonly BoardMessage[]; readonly hasMention: boolean }
  markRead(sessionId: SessionId, seq: number): CollabMember | undefined
  consumeBoard(sessionId: SessionId, opts: { readonly at: Timestamp; readonly includeUnmentioned?: boolean }): ConsumeBoardResult
  listTasks(collabId: CollaborationId): readonly BoardTask[]
  mutateTasks(collabId: CollaborationId, mutation: BoardTasksMutation, at: Timestamp): readonly BoardTask[]
}

export type GoalStore = {
  getGoal(session: SessionId): GoalObject | null
  setGoal(session: SessionId, goal: GoalInput): void
  pauseGoal(session: SessionId, at: number): GoalObject | null
  resumeGoal(session: SessionId, at: number): GoalObject | null
  finishGoal(session: SessionId, at: number): GoalObject | null
  clearGoal(session: SessionId): void
  appendVerdict(session: SessionId, verdict: GoalVerdict): void
  verdictsSince(session: SessionId, sinceAt: number): readonly GoalVerdict[]
}

export interface RecordsService {
  readonly coverage: CoverageRecords
  readonly inputs: InputRecords
  readonly collaboration: CollaborationRecords
  nextId(): RecordId
  allocateTurn(at: Timestamp, floor?: TurnId): TurnId
  endTurn(turn: TurnId, status: TurnStatus, at: Timestamp): void
  beginStep(turn: TurnId, at: Timestamp, identity?: StepIdentity): StepId
  endStep(turn: TurnId, step: StepId, status: StepStatus, at: Timestamp, identity?: StepIdentity): void
  appendEntry(entry: NewEntry): RecordId
  appendEvent(event: KernelEvent): void
  readEntries(session: SessionId, range?: EntryRange): AsyncIterable<Entry>
  readEntriesBack(session: SessionId, before?: RecordId, limit?: number): readonly Entry[]
  readEvents(session: SessionId, after?: RecordId): AsyncIterable<KernelEvent>
  scanInFlight(session: SessionId): Promise<RecoveryScan>
  readPlan(session?: SessionId): PlanSnapshot
  writePlan(session: SessionId, plan: PlanSnapshot): void
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  setSessionTitle?(session: SessionId, title: string, at: Timestamp): void
  readonly blobs: BlobStore
}

export type PlanReader = {
  readPlan(): Promise<PlanSnapshot>
  readHistory(query: HistoryQuery): Promise<HistoryPage>
}

export interface WorkingNotes {
  readonly directory: string
  readonly pageLimit?: number
  read(query?: NoteReadQuery): Promise<NoteState>
  snapshot(): Promise<Readonly<Record<string, string>>>
  writes(): Readonly<Record<string, string>>
  resolve(path: string): ResolvedPath | undefined
  saved(): number
  fork(pageLimit?: number): WorkingNotes
  overwrite?(path: string, text: string): Promise<void>
  checkTarget?(target: ResolvedPath): Promise<void>
  readTarget?(target: ResolvedPath, opts?: { readonly from?: number; readonly lines?: number; readonly pageLimit?: number }): Promise<ReadResult>
  writeTarget?(target: ResolvedPath, data: WriteData, opts?: { readonly expectedContent?: string; readonly signal?: AbortSignal }): Promise<void>
  editTarget?(target: ResolvedPath, old: string, replacement: string, opts?: { readonly signal?: AbortSignal }): Promise<number>
}

export interface ProjectRules {
  load(targets: readonly string[], signal?: AbortSignal): Promise<RulesLoad>
}

export interface Skills {
  discover(signal?: AbortSignal): Promise<SkillCatalog>
  readMain(name: string, path: string, signal?: AbortSignal): Promise<SkillRead>
  readReference(name: string, path: string, relative: string, signal?: AbortSignal): Promise<SkillRead>
}

export interface Materials {
  candidates(query: string, limit: number): Promise<PathCandidates>
  load(requests: readonly import('@magic/protocol').MaterialRequest[], signal?: AbortSignal): Promise<MaterialLoad>
  identify?(path: string, external?: true, signal?: AbortSignal): Promise<MaterialRead>
}

export interface WebSource {
  fetchPage(url: string, opts?: { readonly signal?: AbortSignal }): Promise<PageFetch>
  search(input: { readonly query: string }, opts?: { readonly signal?: AbortSignal }): Promise<WebSearchOutcome>
}

export interface PageDistiller {
  distill(
    input: {
      readonly url: string
      readonly page: string
      readonly prompt: string
    },
    opts?: { readonly signal?: AbortSignal },
  ): Promise<DistillOutcome>
}
