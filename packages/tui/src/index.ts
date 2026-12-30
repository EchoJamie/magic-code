/** TUI 公开契约：控制协议接线、启动与显示组件。内部功能模块由包内直接引用。 */

// —— 启动 ——

export { runTui } from './run.ts'
export type { RunFeed, ResumeFeed } from './shell.ts'
export type { RunTuiOptions, TuiHandle } from './run.ts'

// —— 会话壳（控制面接线 ＋ 键位语义）——

export { createShell, EXIT_ARM_MS } from './shell.ts'
export type { Shell, ShellEffect, ShellKey, ShellOptions, StartupNote } from './shell.ts'

// —— diff（工具输出渲染）——

export { diffRowsOf, looksLikeDiff, replaceDiff } from './boards/conversation/diff.ts'
export type { DiffKind, DiffRow } from './boards/conversation/diff.ts'

// —— 启动字标（品牌视觉 · TUI Banner）——
//
// 三份文本资源 ＋ 按列数选版的规则。**默认用块字版**；ASCII 那份留着、**没有路径切过去**
// （「块字符不自动检测」——终端不告诉你字体信息，见 `banner.ts` 头注）。

export {
  BANNER_ASCII,
  BANNER_COMPACT,
  BANNER_COMPACT_MIN,
  BANNER_MAGIC_WIDTH,
  BANNER_WIDE,
  BANNER_WIDE_MIN,
  bannerOf,
} from './banner.ts'

// —— 视图与归约 ——

export {
  COMMANDS,
  HINT_EXIT_ARMED,
  STOP_KEYS_HINT,
  HINT_IDLE,
  appendEcho,
  appendOutput,
  appendReceipt,
  canUseBtw,
  closePicker,
  commandsForView,
  createView,
  hasRunningTool,
  isSessionRow,
  isTargetOffline,
  matchCommands,
  movePicker,
  openPicker,
  picked,
  rebuild,
  reduce,
  settle,
  stateLabel,
  textOfLines,
  unreadSummaryOf,
  withBanner,
  withContextWindow,
} from './view.ts'
export type {
  ClusterActionResult,
  ClusterPort,
  CommandSpec,
  CompletionState,
  Dock,
  LogRow,
  Picker,
  PickerRow,
  ShellStatus,
  ShellView,
  Stashed,
  StatusState,
  TargetContextMeta,
  TargetPort,
  TargetStatusView,
  ToolRunState,
} from './view.ts'

// —— 一屏（`AppView` 纯呈现 · `TuiApp` 活壳）——

export { AppView, TuiApp, breathingOf, dockHeightOf, liveLayoutOf, toShellKeys } from './components/app.ts'
export type { AppViewProps, TuiAppProps } from './components/app.ts'

// —— 步骤清单（排版、视口与呼吸计算）——
//
// 排版那一层是**纯函数**（预算 · 折行 · 行视口 · 呼吸的数学）：账与屏同取一处，
// 外壳与渲染都只认它（见 `plan.ts` 头注）。

export {
  planBlockOf,
  planBudgetOf,
  PLAN_INDENT,
  PLAN_KEEP_LINES,
  planSlice,
} from './boards/conversation/plan.ts'
export type { PlanBlock, PlanBlockRow, PlanStepRow } from './boards/conversation/plan.ts'

// —— 显示部件（快照与自持组件用）——

export {
  LogRowView,
  logLines,
  needsSpacer,
  needsSpacerAfter,
  rowDrawn,
  rowLines,
  spacerEnd,
  spacerWalk,
} from './components/log.ts'
export type { LogLine, LogRowProps, Segment, SpacerWalk } from './components/log.ts'
export { Composer, placeholderOf } from './components/composer.ts'
export type { ComposerTone } from './components/composer.ts'
export { StatusLine, statusLinePreview } from './components/status.ts'
export { OverlayHost } from './ui/overlays/OverlayHost.tsx'
export { createShellStore, useShellSlice } from './store/shellStore.ts'
export { isLightOverlay, resolveActiveOverlay } from './store/overlaySlice.ts'
export { routeOverlayKey, routeGlobalShortcut } from './store/keymap.ts'
export {
  PALETTE,
  displayWidth,
  durationLabel,
  tokenLabel,
  truncate,
  usageLabel,
  windowLabel,
  wrap,
} from './components/lines.ts'

// —— 本地能力（剪贴板 / 导出图片 / 语音助手）——

export { prepareClipboardImage, readClipboardImage, writeClipboardText } from './clipboard.ts'
export type { ClipboardImage } from './clipboard.ts'
export type { PreparedClipboardImage, SavedImage } from '@magic/protocol'
export { IMAGE_DIR, saveImageFile } from './image-file.ts'
export { startVoice, startVoiceHotkey } from './voice.ts'
export type { VoiceHandlers, VoiceSession } from './voice.ts'
export { acquirePreferencesLock, createPreferencesStore, preferencesStamp } from './preferences-store.ts'
export type { PreferencesPort, PreferencesReadResult, PreferencesUpdateResult } from './preferences-store.ts'

// —— 客户端 ↔ Engine IPC（只读发现 / 连接 / 控制）——

export { linkOf, socketHandlers } from './ipc/link.ts'
export type { Link, LinkHooks } from './ipc/link.ts'
export {
  SocketPathTooLong,
  assertHostIdentity,
  componentDirectory,
  componentSource,
  fingerprintOf,
  hostDiscoveryPath,
  locateHost,
  normalizeDataDir,
  readComponents,
  readEngineDiscoveryRecord,
  readHostDiscovery,
  runPathsOf,
  runtimeLaunch,
  selectedHostMagic,
  selectedParent,
  softwareSource,
} from './ipc/discovery.ts'
export type { Components, HostLocation, HostLocationOptions, RunPaths } from './ipc/discovery.ts'
export { ManagerRefused, connectManager, executionEnvironment } from './ipc/client.ts'
export type {
  ClusterResultMessage,
  ConnectOptions,
  ManagerClient,
  StopReport,
  SwitchTargetInput,
  SwitchTargetResult,
  TargetStatusEvent,
  WorkspaceListResult,
  WorkspaceValidateResult,
} from './ipc/client.ts'
export {
  connectApp,
  connectClusterObserver,
  controlEngine,
  createStandaloneClusterPort,
  reopenApp,
  resolveClusterMagicHome,
  runEngineDoctor,
  runEngineInsights,
} from './ipc/connect.ts'
export type {
  AppConnection,
  AppConnectionOptions,
  ClusterActionOutcomeView,
  ClusterClientPort,
  ClusterObserverHandle,
  EngineDoctorOptions,
  EngineInsightsOptions,
  StandaloneClusterOptions,
} from './ipc/connect.ts'
