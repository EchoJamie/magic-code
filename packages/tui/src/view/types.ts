import type {
  AgentId,
  BackgroundCommand,
  BackgroundView,
  BoardMessage,
  BlobRef,
  ClusterAction,
  ClusterNodeId,
  ClusterProjection,
  CollaborationView,
  EventDataOf,
  GitStateEventData,
  InputMode,
  InputPurpose,
  MagicConfig,
  ModelCatalogRow,
  ModelRef,
  ModelSelectionRef,
  ModelSwitchRequest,
  PendingInputView,
  PlanSnapshot,
  ReasoningSetting,
  RecordId,
  RunNotice,
  RunRow,
  ScheduleRecord,
  ScheduleRunRecord,
  SessionId,
  SessionSummary,
  SpinnerStyle,
  StatusLineConfig,
  UsedSkill,
  VendorInfo,
  VoicePublicConfig,
  WorkContextSnapshot,
  WorkspaceCandidate,
} from '@magic/protocol'
import type { RoundTiming } from '../boards/conversation/round.ts'
import type { McpCatalog } from '../boards/capabilities/mcp.ts'
import type { DraftRef } from '../components/inline.ts'
import type { WorktreeEntry } from '../store/overlaySlice.ts'
import type { ThemeMode, ThemePreset } from '../theme/tokens.ts'

export type ToolRunState = 'running' | 'ok' | 'failed' | 'rejected' | 'unexecuted' | 'interrupted'

export const INTERRUPTED_TEXT = '已停止 · 结果未确认'

/** 用户附加图片在视图与记录行上的展示投影。 */
export type UserImage = {
  readonly marker: string
  readonly name: string
  readonly mime: string
  readonly blob: BlobRef
  readonly source: string
  readonly label: string
}

/** 记录区的一行：`session` 相关条目是会话内容，其余是屏上痕迹。 */
export type LogRow =
  | { readonly kind: 'round'; readonly key: string; readonly timing: RoundTiming }
  | {
      readonly kind: 'user'
      readonly key: string
      readonly text: string
      readonly inputRef?: string
      readonly entry?: RecordId
      readonly inputState?: string
      readonly echoed: boolean
      readonly images?: readonly UserImage[]
      readonly skills?: readonly UsedSkill[]
    }
  | { readonly kind: 'assistant'; readonly key: string; readonly text: string; readonly entry?: RecordId }
  | {
      readonly kind: 'thinking'
      readonly key: string
      readonly text: string
      readonly startedAt: number | null
      readonly lastAt: number | null
      readonly flowing: boolean
    }
  | {
      readonly kind: 'tool'
      readonly key: string
      readonly call: RecordId | null
      readonly name: string
      readonly argsText: string
      readonly args: Readonly<Record<string, unknown>> | null
      readonly state: ToolRunState
      readonly elapsedMs: number | null
      readonly startedAt: number | null
      readonly output: readonly string[]
      readonly bulk?: true
      readonly quiet?: true
    }
  | { readonly kind: 'toolgroup'; readonly key: string; readonly names: readonly string[] }
  | { readonly kind: 'banner'; readonly key: string }
  | { readonly kind: 'output'; readonly key: string; readonly lines: readonly string[] }
  | { readonly kind: 'receipt'; readonly key: string; readonly text: string; readonly source?: RunNotice['source']; readonly tone?: 'info' | 'warn' }

export type PlanProjection = PlanSnapshot

export type ClusterActionResult = {
  readonly ok: boolean
  readonly projection: ClusterProjection
  readonly encodedInvite?: string
  readonly nodeId?: string
  readonly error?: string
}

export type ClusterPort = {
  readonly current: () => ClusterProjection | undefined
  readonly subscribe: (listener: (projection: ClusterProjection) => void) => () => void
  readonly refresh: () => Promise<ClusterProjection>
  readonly applyAction: (action: ClusterAction) => Promise<ClusterActionResult>
  readonly running: () => boolean
}

export type TargetStatusView = {
  readonly nodeId: ClusterNodeId
  readonly nodeName: string
  readonly state: 'online' | 'reconnecting' | 'offline'
  readonly message?: string
}

export type TargetContextMeta = {
  readonly switched?: boolean
}

export type TargetPort = {
  readonly currentContext: () => WorkContextSnapshot | undefined
  readonly currentStatus: () => TargetStatusView | undefined
  readonly subscribeContext: (listener: (context: WorkContextSnapshot, meta?: TargetContextMeta) => void) => () => void
  readonly subscribeStatus: (listener: (status: TargetStatusView) => void) => () => void
  readonly listWorkspaces: (nodeId?: ClusterNodeId) => Promise<
    | { readonly ok: true; readonly workspaces: readonly WorkspaceCandidate[] }
    | { readonly ok: false; readonly error: string }
  >
  readonly validateWorkspace: (path: string, nodeId?: ClusterNodeId) => Promise<
    | { readonly ok: true; readonly resolvedPath: string; readonly gitRepo?: string }
    | { readonly ok: false; readonly error: string }
  >
  readonly switchTarget: (input: {
    readonly nodeId?: ClusterNodeId
    readonly workspace?: string
    readonly session?: SessionId
    readonly mode?: 'new' | 'resume'
  }) => Promise<
    | { readonly ok: true; readonly context: WorkContextSnapshot }
    | { readonly ok: false; readonly error: string }
  >
}

export type PickerRow = {
  readonly detail?: readonly string[]
  readonly label: string
  readonly meta: string
  readonly current: boolean
  readonly value: string
  readonly group?: string
  readonly pick?: ModelRef
  readonly reasoning?: ReasoningSetting
  readonly pinned?: boolean
  readonly faint?: boolean
  readonly oneLine?: boolean
  readonly tone?: 'run' | 'wait' | 'danger' | 'idle'
  readonly mark?: string
  readonly keep?: string
}

export type PsConfirmStop =
  | { readonly kind: 'member'; readonly name: string; readonly hasWorktree: boolean }
  | { readonly kind: 'background'; readonly key: string; readonly id: string; readonly command: string; readonly isTool?: boolean }

export type PsPanelState = {
  readonly boardFilter?: 'all' | 'key' | undefined
  readonly confirmStop?: PsConfirmStop | null | undefined
  readonly loading?: boolean | undefined
  readonly backgroundDetail?: {
    readonly command: BackgroundCommand
    readonly result?: BackgroundView['result']
  } | undefined
}

export type Picker = {
  readonly source:
    | 'background'
    | 'background-detail'
    | 'collaboration'
    | 'collaboration-board'
    | 'collaboration-records'
    | 'session'
    | 'session-actions'
    | 'session-history'
    | 'model'
    | 'input-purpose'
    | 'compact-status'
    | 'memory'
    | 'input-pending'
    | 'input-detail'
    | 'paths-info'
    | 'skills'
    | 'paths'
    | 'mcp'
    | 'web'
    | 'vendor'
    | 'provider'
    | 'provider-detail'
    | 'model-editor'
    | 'model-manual'
    | 'model-choice'
    | 'model-detail'
    | 'model-reasoning'
    | 'models-dev'
    | 'config'
    | 'voice-config'
    | 'task'
    | 'status'
    | 'statusline'
    | 'worktree'
    | 'cluster'
    | 'cluster-peer'
    | 'target-node'
    | 'target-workspace'
    | 'schedule-inbox'
    | 'schedule-list'
    | 'schedule-runs'
  readonly memory?: import('../boards/records/memory-picker.ts').MemoryPage
  readonly worktree?: {
    readonly entries: readonly WorktreeEntry[]
    readonly note?: string | undefined
  }
  readonly title?: string
  readonly tabs?: readonly { readonly label: string; readonly active: boolean }[]
  readonly rows: readonly PickerRow[]
  readonly selected: number
  readonly reader?: { readonly key: string; readonly title: string; readonly rows: readonly LogRow[]; readonly top: number }
  readonly hint?: string
  readonly detail?: readonly string[]
  readonly detailTop?: number
  readonly filterCaret?: number
  readonly filter?: string
  readonly anchor?: { readonly start: number; readonly end: number }
  readonly ps?: PsPanelState | undefined
}

export type PromptState = {
  readonly label: string
  readonly display: string
  readonly caret: number
  readonly placeholder: string
  readonly note?: string
}

export type Dock =
  | { readonly kind: 'input' }
  | { readonly kind: 'picker'; readonly picker: Picker }
  | { readonly kind: 'prompt'; readonly prompt: PromptState }

export type CommandSpec = {
  readonly name: string
  readonly summary: string
  readonly argHint?: string
}

export const COMMANDS: readonly CommandSpec[] = [
  { name: '/connect', summary: '重连当前会话并刷新，保留草稿' },
  { name: '/clear', summary: '新建会话并清屏，保留历史记录' },
  { name: '/btw', summary: '打开独立旁路只读快问视窗（不打断当前任务、退出即焚）', argHint: '[问题 · 支持 @文件 与贴图]' },
  { name: '/goal', summary: '设定全局目标（外部观测监工；pause 暂停 / stop 解除）', argHint: '[<condition> | pause | stop]' },
  { name: '/ps', summary: '查看协作、看板与后台命令' },
  { name: '/schedule', summary: '查看收件箱报告与管理定时任务' },
  { name: '/memory', summary: '查看工作笔记与会话引用' },
  { name: '/compact', summary: '压缩当前会话，可附本次重点' },
  { name: '/resume', summary: '查看记录或接回工作' },
  { name: '/rename', summary: '修改当前会话名称' },
  { name: '/exit', summary: '退出界面（在跑时先给三选）' },
  { name: '/status', summary: '查看会话信息面板（会话名 / id / 工作区 / 最后一次压缩）' },
  { name: '/wt', summary: '查看当前项目工作区与 worktree 列表', argHint: '[leave]' },
  { name: '/config', summary: '调整终端、模型与工具设置' },
  { name: '/model', summary: '切换模型档位（Cantrip / Spell / Arcane）' },
  { name: '/effort', summary: '设置思考等级（默认 / off / 档位 / token 预算）' },
  { name: '/skills', summary: '浏览或搜索技能，选定后加入草稿' },
  { name: '/mcp', summary: '查看外部工具服务器和工具' },
  { name: '/web', summary: '选择网页查询与搜索使用的连接' },
  { name: '/cluster', summary: '查看与管理引擎集群互联（监听、邀请、对端状态）', argHint: '[status|enable|disable|port|export|add|edit|pause|resume|remove|reconnect|reset-pairing]' },
  { name: '/target', summary: '查看或切换工作节点与远端工作区', argHint: '[节点名|local] [路径]' },
  { name: '/help', summary: '显示帮助' },
]

export type CompletionState = {
  readonly candidates: readonly CommandSpec[]
  readonly selected: number
}

export type ActiveWord = {
  readonly start: number
  readonly end: number
  readonly word: string
  readonly atStart: boolean
}

export type StatusState = 'background' | 'idle' | 'working' | 'waiting' | 'retrying' | 'error' | 'lost'

export const HINT_IDLE = '/ commands   Ctrl+O log   Ctrl+C quit'
export const HINT_LOST = '/connect reconnect   Ctrl+R refresh   Ctrl+C quit'
export const HINT_WORKING = 'Esc stop current   Ctrl+C task menu'
export const HINT_RETRYING_TAIL = 'retry pending'
export const HINT_BOOTING = '启动中 · 正在预热执行环境……'
export const HINT_PICKER = '↑↓ select   Enter confirm   Esc back'
export const HINT_PICKER_READ = '↑↓ select   ← / Esc back'
export const HINT_PICKER_SESSION = '↑↓ select   Type filter   Ctrl+G actions   Esc back'
export const HINT_PICKER_CONFIG = '↑↓ select   Type filter   Esc back'
export const HINT_PICKER_TASK = '↑↓ select   Enter confirm   Esc back'
export const STOP_KEYS_HINT = 'Ctrl+X stop   Ctrl+W stop turn'
export const HINT_COMPLETION = '↑↓ select   Tab complete   Esc close'
export const HINT_PROMPT = 'Enter confirm   Esc cancel'
export const HINT_EXIT_ARMED = 'Press Ctrl+C again to exit'
export const MAX_CANDIDATES = 9

export type ShellStatus = {
  readonly state: StatusState
  readonly amount: string | null
  readonly session: string | null
  readonly model: string | null
  readonly usage: number | null
  readonly window: number | null
  readonly reasoning: string | null
  readonly hint: string
}

export type Stashed = {
  readonly draft: string
  readonly caret: number
  readonly refs: readonly DraftRef[]
}

export type QuestionPrompt =
  | {
      readonly kind: 'secret-auth'
      readonly requestId: string
      readonly command: string
      readonly masked: number
      readonly busy?: true
      readonly error?: string
    }
  | {
      readonly kind: 'choice-input'
      readonly requestId: string
      readonly session: SessionId
      readonly title: string
      readonly summary: readonly string[]
      readonly approveLabel: string
      readonly feedbackLabel: string
      readonly selected: 0 | 1
      readonly feedback: string
      readonly note?: string
    }

export type ToastState = {
  readonly message: string
  readonly tone: 'ok' | 'warn' | 'danger' | 'info'
}

export type OverlayLoading = {
  readonly command: string
  readonly label: string
}

export type QueuedInputView = {
  readonly ref: string
  readonly text: string
  readonly ack?: true
  readonly refs?: readonly DraftRef[]
  readonly images?: readonly UserImage[]
}

export type UnresolvedUserPart = {
  readonly text: string
  readonly images?: readonly UserImage[]
}

/** 尚未在 `pendingInputs` 齐备正文的 `message.user` 记录，待后续 `input.pending` 补全上屏。 */
export type UnresolvedUserMessage = {
  readonly entry: RecordId
  readonly refs?: readonly string[]
  readonly anchorKey?: string
  readonly resolvedParts?: Readonly<Record<string, UnresolvedUserPart>>
  readonly partial?: true
}

export type SkillsCatalog = EventDataOf['skills.catalog']

export type PathsCatalog = EventDataOf['paths.catalog']

export type PageTurn = 'new' | 'open'

export type ShellView = {
  readonly toast?: ToastState | null
  readonly loading?: OverlayLoading | null
  readonly notice?: RunNotice | undefined
  readonly escapes?: readonly RunNotice[]
  readonly question?: QuestionPrompt | null
  readonly round: RoundTiming | null
  readonly pendingInputs: readonly PendingInputView[]
  readonly unresolvedUserMessages: readonly UnresolvedUserMessage[]
  readonly queued: readonly QueuedInputView[]
  readonly inputPurpose: InputPurpose
  readonly goal?: import('@magic/protocol').GoalObject | null
  readonly collaboration?: CollaborationView
  readonly background?: import('@magic/protocol').BackgroundView
  readonly inputMember?: AgentId
  readonly rows: readonly LogRow[]
  readonly settled: readonly LogRow[]
  readonly page: number
  readonly completion: CompletionState | null
  readonly status: ShellStatus
  readonly dock: Dock
  readonly draft: string
  readonly caret: number
  readonly stashed: Stashed | null
  readonly refs: readonly DraftRef[]
  readonly flash: string | null
  readonly voice?: { readonly state: 'recording' | 'transcribing'; readonly reason?: string } | null
  readonly exitArmed: boolean
  readonly leaving: boolean
  readonly archived: boolean
  readonly compactions: readonly { session: SessionId; at: number; state: import('@magic/protocol').CompactState }[]
  readonly sessionId: SessionId | null
  readonly catalog: readonly SessionSummary[]
  readonly schedules?: readonly ScheduleRecord[]
  readonly scheduleRuns?: readonly ScheduleRunRecord[]
  readonly scheduleUnreadCount?: number
  readonly messages?: readonly BoardMessage[]
  readonly runs: readonly RunRow[]
  readonly skills: SkillsCatalog | null
  readonly paths: PathsCatalog | null
  readonly mcp: McpCatalog | null
  readonly models: readonly ModelCatalogRow[]
  readonly vendors: readonly VendorInfo[]
  readonly modelCurrent: ModelSelectionRef | null
  readonly modelChoice: ModelSwitchRequest | null
  readonly configuredModels: NonNullable<MagicConfig['models']>
  readonly web: EventDataOf['web.state'] | null
  readonly turnTools: number
  readonly plan: PlanProjection
  readonly planCollapsed: boolean
  readonly echoes: number
  readonly taskEntry: RecordId | null
  readonly statusLine: StatusLineConfig | undefined
  readonly themePreset: ThemePreset
  readonly themeMode: ThemeMode
  readonly spinnerStyle: SpinnerStyle
  readonly turnDuration: 'elapsed' | 'active'
  readonly inputMode: InputMode
  readonly voiceEnabled: boolean
  readonly voiceConfig?: VoicePublicConfig | undefined
  readonly workspace: string | null
  readonly gitState: GitStateEventData | null
  readonly targetContext?: WorkContextSnapshot | undefined
  readonly targetStatus?: TargetStatusView | null | undefined
}

export type CreateViewInput = {
  readonly statusLine?: StatusLineConfig | undefined
  readonly themePreset?: ThemePreset | undefined
  readonly themeMode?: ThemeMode | undefined
  readonly spinnerStyle?: SpinnerStyle | undefined
  readonly turnDuration?: 'elapsed' | 'active' | undefined
  readonly inputMode?: InputMode | undefined
  readonly voiceEnabled?: boolean | undefined
  readonly voiceConfig?: VoicePublicConfig | undefined
  readonly workspace?: string | null | undefined
  readonly gitState?: GitStateEventData | null | undefined
  readonly targetContext?: WorkContextSnapshot | undefined
  readonly targetStatus?: TargetStatusView | null | undefined
}

/** 构造空壳初始视图。 */
export function createView(input: CreateViewInput = {}): ShellView {
  return {
    round: null,
    rows: [],
    settled: [],
    page: 0,
    completion: null,
    status: {
      state: 'idle',
      amount: null,
      session: null,
      model: null,
      usage: null,
      window: null,
      reasoning: null,
      hint: HINT_IDLE,
    },
    dock: { kind: 'input' },
    pendingInputs: [],
    unresolvedUserMessages: [],
    queued: [],
    inputPurpose: 'current',
    draft: '',
    caret: 0,
    refs: [],
    stashed: null,
    flash: null,
    toast: null,
    loading: null,
    question: null,
    exitArmed: false,
    leaving: false,
    archived: false,
    compactions: [],
    sessionId: null,
    catalog: [],
    runs: [],
    skills: null,
    paths: null,
    mcp: null,
    models: [],
    vendors: [],
    modelCurrent: null,
    modelChoice: null,
    configuredModels: {},
    web: null,
    turnTools: 0,
    plan: { entry: null, plan: null },
    planCollapsed: false,
    echoes: 0,
    taskEntry: null,
    statusLine: input.statusLine,
    themePreset: input.themePreset ?? 'crisp-obsidian',
    themeMode: input.themeMode ?? 'auto',
    spinnerStyle: input.spinnerStyle ?? 'starburst',
    turnDuration: input.turnDuration ?? 'elapsed',
    inputMode: input.inputMode ?? 'queue',
    voiceEnabled: input.voiceEnabled === true,
    voiceConfig: input.voiceConfig,
    workspace: input.workspace ?? null,
    gitState: input.gitState ?? null,
    targetContext: input.targetContext,
    targetStatus: input.targetStatus ?? null,
  }
}
