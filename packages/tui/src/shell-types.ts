import type {
  GitStateEventData,
  ModelChoice,
  RunNotice,
  RunRow,
  RunSnapshot,
  SessionId,
  StatusLineConfig,
  StopPhase,
  StopScope,
  PreparedClipboardImage,
  SavedImage,
} from '@magic/protocol'
import type { BtwKey, BtwSessionState } from './boards/conversation/btw.ts'
import type { ShellKey } from './input.ts'
import type { SessionTitleTab } from './session-title-tab.ts'
import type { ShellView, UserImage } from './view.ts'

export const EXIT_ARM_MS = 1_000

export type ShellEffect = { readonly exit: boolean; readonly screen?: boolean; readonly btw?: boolean }

export const NONE: ShellEffect = { exit: false }
export const EXIT: ShellEffect = { exit: true }
export const OPEN_SCREEN: ShellEffect = { exit: false, screen: true }
export const OPEN_BTW_SCREEN: ShellEffect = { exit: false, btw: true }

export type Shell = {
  getView(): ShellView
  getBtw(): BtwSessionState | null
  btwKey(key: BtwKey, viewport: { readonly columns: number; readonly screenRows: number }): 'stay' | 'close'
  closeBtw(): void
  exitNote(): string | null
  subscribe(listener: () => void): () => void
  key(key: ShellKey): ShellEffect
  releaseInput(): void
  hostGone(): void
  readHistory(session?: SessionId): void
  presented(ids: readonly string[]): boolean
  disconnected(why?: string): void
  attachMaterial(material: UserImage): void
  exportMaterial(material: UserImage): void
  openCluster(): void
  dispose(): void
}

/** 启动首屏显性提示条（与 `receipts` 一样落入页头，但可带语义高亮）。 */
export type StartupNote = { readonly text: string; readonly tone?: 'info' | 'warn' }

/** 建壳的入参（都可省——省了按拿不到处理）。 */
export type ShellOptions = {
  readonly settingsOnly?: boolean
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly detached?: ((listener: (why: string) => void) => void) | undefined
  readonly reopen?: (() => Promise<void>) | undefined
  readonly contextWindow?: number | null | undefined
  readonly modelChoice?: ModelChoice | undefined
  readonly workspaceRoots?: readonly string[] | undefined
  readonly gitState?: GitStateEventData | null | undefined
  readonly dataDir?: string | undefined
  readonly home?: string | undefined
  readonly magicBase: string
  readonly statusLine?: StatusLineConfig | undefined
  readonly turnDuration?: 'elapsed' | 'active' | undefined
  readonly themePreset?: import('@magic/protocol').ThemePresetChoice | undefined
  readonly themeMode?: import('@magic/protocol').ThemeModeChoice | undefined
  readonly spinnerStyle?: import('@magic/protocol').SpinnerStyle | undefined
  readonly voiceEnabled?: boolean | undefined
  readonly voiceConfig?: import('@magic/protocol').VoicePublicConfig | undefined
  readonly cluster?: import('./view.ts').ClusterPort | undefined
  readonly initialOverlay?: 'cluster' | undefined
  readonly target?: import('./view.ts').TargetPort | undefined
  readonly targetContext?: import('@magic/protocol').WorkContextSnapshot | undefined
  readonly targetStatus?: import('./view.ts').TargetStatusView | null | undefined
  readonly inputReady?: boolean | undefined
  readonly receipts?: readonly string[] | undefined
  readonly startupNotes?: readonly StartupNote[] | undefined
  readonly sessionTitleTab?: SessionTitleTab | undefined
  readonly runs?: RunFeed | undefined
  readonly resumed?: ResumeFeed | undefined
  readonly openingSession?: string | undefined
  readonly stop?: ((session: SessionId, scope: StopScope) => void) | undefined
  readonly confirmStop?: ((session: SessionId) => void) | undefined
  readonly evidencePaths?: readonly string[] | undefined
  readonly stopped?: ((listener: (report: StopReport) => void) => void) | undefined
  readonly lines?: ((listener: (text: string) => void) => void) | undefined
  readonly markRead?: ((ids: readonly string[]) => void) | undefined
  readonly notices?: ((listener: (notice: RunNotice) => void) => void) | undefined
  readonly question?: QuestionFeed | undefined
  readonly inputMode?: import('@magic/protocol').InputMode | undefined
  readonly preferences?: import('./preferences-store.ts').PreferencesPort | undefined
  readonly voice?: VoiceInput | undefined
  readonly pasteClipboardImage?: (() => Promise<PreparedClipboardImage>) | undefined
  readonly saveExportedImage?:
    | ((file: { readonly name: string; readonly mime: string; readonly bytes: Uint8Array }) => Promise<SavedImage>)
    | undefined
}

export type VoiceInput = {
  start(handlers: import('./voice.ts').VoiceHandlers): import('./voice.ts').VoiceSession
  listen(onTap: (phase: 'down' | 'up') => void): () => void
}

export type QuestionFeed = {
  subscribe(listener: (event: QuestionFeedEvent) => void): void
  answer(answer: import('@magic/protocol').QuestionAnswer): void
}

export type QuestionFeedEvent =
  | { readonly kind: 'request'; readonly question: import('@magic/protocol').QuestionRequest }
  | { readonly kind: 'settled'; readonly requestId: string }

export type StopReport = {
  readonly session: SessionId
  readonly scope: StopScope
  readonly phase: StopPhase
  readonly note?: string
}

export type RunFeed = {
  readonly current: () => readonly RunRow[]
  readonly subscribe: (listener: (rows: readonly RunRow[], revision?: number) => void) => void
}

export type ResumeFeed = {
  readonly subscribe: (listener: (gen: number, snapshot: RunSnapshot) => void) => void
}
