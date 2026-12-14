import { appendFileSync } from 'node:fs'
import { createModelSettings, type ModelNavigation } from './boards/capabilities/model-settings.ts'
import { modelLabel } from './boards/capabilities/models.ts'
import { createPrompt, type Ask } from './prompt.ts'
import { createMemoryPicker } from './boards/records/memory-picker.ts'
import { createSessionPicker } from './boards/records/session-picker.ts'
import { CONFIG_SPACE_TOGGLES, createConfigController } from './controllers/config-controller.ts'
import { createClusterController } from './controllers/cluster-controller.ts'
import { createTargetController } from './controllers/target-controller.ts'
import { createPathsSkillsController } from './controllers/paths-skills-controller.ts'
import { createWorkPanelController } from './controllers/work-panel-controller.ts'
import { routeGlobalShortcut, routeOverlayKey } from './store/keymap.ts'
import {
  activeOverlayRoute,
  dispatchByOverlayRoute,
  isOverlayRoute,
  overlayCapabilitiesOf,
  resolveActiveOverlay,
  type WorktreeEntry,
} from './store/overlaySlice.ts'
import { createToastController } from './store/toastSlice.ts'

import { decodeBase64Strict, IMAGE_TOTAL_MAX_BYTES, sanitizeForDisplay, WIRE_IMAGE_MESSAGE_BUDGET_BYTES, WIRE_MESSAGE_BUDGET_BYTES } from '@magic/contracts'
import { dirname } from 'node:path'
import { composerLayout } from './components/composer.ts'
import { WORKTREE_TITLE } from './shell-worktree.ts'

import type {
  AgentId,
  Command,
  ControlTransport,
  Entry,
  EventKind,
  GitStateEventData,
  KernelEvent,
  ModelChoice,
  PreparedClipboardImage,
  RecordId,
  RunNotice,
  RunRow,
  RunSnapshot,
  SavedImage,
  SessionId,
  StatusLineConfig,
  StopPhase,
  StopScope,
} from '@magic/contracts'
import {
  collaborationRow,
  currentMember,
  memberForSession,
  memberState,
} from './boards/conversation/work-graph.ts'
import { lineSpan, stepLeft, stepRight } from './components/composer.ts'
import type { DraftRef } from './components/inline.ts'
import {
  backspaceRange,
  deleteRange,
  imageIndexOf,
  insertText,
  markerOf,
  putRef,
  refStartingAt,
  removeRange,
  replaceWith,
  stepLeftOver,
  stepRightOver,
  wire,
} from './components/inline.ts'
import type { SessionTitleTab } from './session-title-tab.ts'

import type { Dock, PageTurn, Picker, PickerRow, ShellView, ToastState, UserImage } from './view.ts'
import {
  COMMANDS,
  HINT_BOOTING,
  HINT_COMPLETION,
  HINT_IDLE,
  HINT_LOST,
  HINT_WORKING,
  activeWordOf,
  appendEcho,
  appendOutput,
  appendPageNote,
  appendReceipt,
  closePicker,
  closePrompt,
  createView,
  draftRefsFromWire,
  escapeHintOf,
  hasPlan,
  hasRunningTool,
  hydrateQueuedFromPending,
  isTargetOffline,
  matchCommands,
  movePicker,
  presentedNoticeOf,
  openPicker,
  openPrompt,
  patchStatus,
  picked,
  rebuild,
  reduce,
  settle,
  stopReceiptOf,
  userImages,
  windowBudgetForModel,
  withBanner,
  withContextWindow,
  withRunFacts,
  workspaceLabelOf,
} from './view.ts'
import { resolveSkill } from './boards/capabilities/materials.ts'
import { mcpHint, mcpRows, mcpToolRows } from './boards/capabilities/mcp.ts'
import { configReasoningOf, reasoningText } from './boards/capabilities/models.ts'
import { runSummary } from './boards/records/sessions.ts'
import { CONFIG_READINGS, HELP_LINES, HELP_TITLE, createSlashRouter, shellQuote, spokenOf, submittable, type PendingPicker } from './shell-commands.ts'
import { statusRows } from './shell-status.ts'
import { createConnectionControl } from './shell-connection.ts'
import { createHistoryAccumulator, historyEntries, type HistoryEntry } from './shell-reduce.ts'

export type { ShellKey } from './input.ts'
import type { ShellKey } from './input.ts'

const EXIT_ARM_MS = 1_000
const ARG_REQUIRED_OR_DESTRUCTIVE = new Set(['/rename', '/goal', '/compact', '/clear', '/exit'])
export { EXIT_ARM_MS }

export type ShellEffect = { readonly exit: boolean; readonly screen?: boolean }

const NONE: ShellEffect = { exit: false }
const EXIT: ShellEffect = { exit: true }
/** `ctrl+o`——开那一屏（同一格还管退出：那一屏里 `ctrl+o` 也退出，见 `src/screen.ts`）。 */
const OPEN_SCREEN: ShellEffect = { exit: false, screen: true }

export type Shell = {
  /** 当前视图（引用稳定——只在事件 / 按键之后才换对象）。 */
  getView(): ShellView
  exitNote(): string | null
  /** 订阅视图变化（React 的 `useSyncExternalStore` 直接吃它）。 */
  subscribe(listener: () => void): () => void
  /** 一个按键。 */
  key(key: ShellKey): ShellEffect
  /**
   * **放开输入**——`boot` 跑完那一下（技术方案 · 装配视图第 5 步：「以 `boot` 完成为界」）。
   *
   * 这一跳之前：打字照旧进草稿（本地的事），**回车不受理**（当场说一句，草稿留着），
   * 发给内核的命令一律丢弃。之所以要有这道闸——`boot` 里的恢复**要发事件**，而
   * 恢复没跑完就提交，等于让循环与恢复抢同一条记录流（对话域会当场抛）。
   */
  releaseInput(): void
  /** 管理者断开，留屏与草稿；只有明确重开动作可恢复连接。 */
  hostGone(): void
  /** 主动读一次历史（开局接续 / 恢复之后调——重建记录区）。 */
  readHistory(session?: SessionId): void

  presented(ids: readonly string[]): boolean
  disconnected(why?: string): void

  attachMaterial(material: UserImage): void

  exportMaterial(material: UserImage): void
  openCluster(): void
  /** 收摊——退订传输、清订阅者。 */
  dispose(): void
}

type Layer = {
  readonly dock: Dock
  readonly model: ModelNavigation
  readonly asking: Ask | null
  readonly draft: string; readonly caret: number; readonly refs: readonly DraftRef[]
  readonly inputPurpose: ShellView['inputPurpose']
}

/** 启动首屏显性提示条（与 `receipts` 一样落入页头，但可带语义高亮）。 */
export type StartupNote = { readonly text: string; readonly tone?: 'info' | 'warn' }

/** 建壳的入参（都可省——省了＝按「拿不到」办）。 */
export type ShellOptions = {
  readonly settingsOnly?: boolean
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly detached?: ((listener: (why: string) => void) => void) | undefined
  readonly reopen?: (() => Promise<void>) | undefined

  readonly contextWindow?: number | null | undefined
  /**
   * **开局落地的那一档模型**（`ModelChoice`）——状态行 ③ 开机那一格。
   *
   * 由装配从**与请求解析同一个来源**递进来（`terminal.ts` 的 `startupRegistry().current()`）；
   * 不给 ＝ 这一步不知道 ⇒ 那一格整格省掉（不写「未知」——那是编一个词）。
   */
  readonly modelChoice?: ModelChoice | undefined

  readonly workspaceRoots?: readonly string[] | undefined
  /** 启动期按需现读到的 Git 分支上下文；缺省＝null。 */
  readonly gitState?: GitStateEventData | null | undefined
  /** 基础目录派生的实际数据目录，仅用于设置回显。 */
  readonly dataDir?: string | undefined
  /** 系统家目录，只用于将显示路径缩成 ~/…，不参与位置选择。 */
  readonly home?: string | undefined
  /** 入口选定的绝对 .magic 路径；保留符号链接写法，用其父目录生成接回命令。 */
  readonly magicBase: string

  readonly statusLine?: StatusLineConfig | undefined
  /** 整轮耗时的显示口径；缺省为完整经过时间。 */
  readonly turnDuration?: 'elapsed' | 'active' | undefined

  readonly themePreset?: import('@magic/contracts').ThemePresetChoice | undefined
  readonly themeMode?: import('@magic/contracts').ThemeModeChoice | undefined
  /** **动效图标风格**（2026-12-04）——缺省 `starburst`；`off` ＝ 无图标。 */
  readonly spinnerStyle?: import('@magic/contracts').SpinnerStyle | undefined

  /** 实验性 · 语音输入（D75）——缺省关；此后随 `prefs.state` 走。 */
  readonly voiceEnabled?: boolean | undefined
  readonly cluster?: import('./view.ts').ClusterPort | undefined
  readonly initialOverlay?: 'cluster' | undefined
  readonly target?: import('./view.ts').TargetPort | undefined
  readonly targetContext?: import('@magic/contracts').WorkContextSnapshot | undefined
  readonly targetStatus?: import('./view.ts').TargetStatusView | null | undefined

  readonly inputReady?: boolean | undefined

  readonly receipts?: readonly string[] | undefined
  readonly startupNotes?: readonly StartupNote[] | undefined

  /**
   * **终端页签标题的写出面**（OSC 0 · `tab-title.ts`）——把 ② 那一格的会话名同步到
   * 页签 / 窗口标题；`commit` 是视图变更唯一入口，落在这里状态行与页签**永远同源**。
   * 无标题时页签兜底产品名（`🪄 Magic Code`）。
   * 缺省＝不写（非终端流 / 旧装配），行为与加它之前一字不动。
   */
  readonly sessionTitleTab?: SessionTitleTab | undefined

  readonly runs?: RunFeed | undefined

  readonly resumed?: ResumeFeed | undefined
  /**
   * **这一趟开局就接的那条会话**（`resume <id>`）——只作开屏那张摘要的排除项
   * （设计：摘要说的是**其他**活跃工作，而这条正是用户为它来的）。
   */
  readonly openingSession?: string | undefined

  /**
   * **停一条运行**（U50；2026-12-07 起两路）——轻停（`turn`/`run`：只停这一条会话，
   * Esc 等直达入口）与重停（`collaboration`/`delegation`：整件工作／委派闭包，只从
   * Ctrl+C 三选的显式选择到达）各按档位发。
   */
  readonly stop?: ((session: SessionId, scope: StopScope) => void) | undefined

  /**
   * **强制确认已停**（N11 · T3.3）——停止走到 `unconfirmed`（等核销）后的退出动作。
   * 语义＝**停止追踪**：engine 核销为已停、不再重试回收，**不保证执行器已停**；
   * 确认框必须先把那句风险说给用户（见 `session-actions` 的确认盒），确认才发。
   */
  readonly confirmStop?: ((session: SessionId) => void) | undefined

  /**
   * **证据目录**（§六 · T3.3）——engine 的日志路径（仅路径不含正文），welcome 帧带来。
   * 呈现在设置页「数据与工作区」与失败输入的详情旁；缺席＝engine 没给（不编）。
   */
  readonly evidencePaths?: readonly string[] | undefined

  readonly stopped?: ((listener: (report: StopReport) => void) => void) | undefined

  readonly lines?: ((listener: (text: string) => void) => void) | undefined

  readonly markRead?: ((ids: readonly string[]) => void) | undefined
  readonly notices?: ((listener: (notice: RunNotice) => void) => void) | undefined
  /** **统一 question 交互组件**（D7 · 并入原 sudoAuth）——请求与答复都走 UI↔Engine 的瞬时通道。 */
  readonly question?: QuestionFeed | undefined
  /**
   * **输入提交的缺省方式**（一期）：`queue`（缺省）＝运行中的新话排队；
   * `insert`＝下一个请求边界并入。此后随 `prefs.state` 更新。
   */
  readonly inputMode?: import('@magic/contracts').InputMode | undefined
  /**
   * **语音输入**（U135）——由装配注入（本机能力在 `@magic/client` 那一侧）。
   * 不给＝这台机器上不提供语音入口（键位照旧，只是没人接）。
   */
  readonly voice?: VoiceInput | undefined
  /** 客户端本地剪贴板读图（纯内存校验与 base64 编码，不触碰工作侧）。 */
  readonly pasteClipboardImage?: (() => Promise<PreparedClipboardImage>) | undefined
  /** 客户端本地导出原图写盘（接收工作侧回传的字节后写入本地临时目录）。 */
  readonly saveExportedImage?:
    | ((file: { readonly name: string; readonly mime: string; readonly bytes: Uint8Array }) => Promise<SavedImage>)
    | undefined
}

/**
 * **语音那一条**（U135）——两件事：**开一次录音**、**听那一下按键**。
 *
 * 外壳只管：什么时候开始、什么时候收尾、文字往草稿哪儿插；采音、转写与按键监听都是
 * 注入进来的（本机的 Swift 助手，见 `@magic/client` 的 `startVoice`／`startVoiceHotkey`）。
 * 按键**不走终端**——裸修饰键要终端上报就得改键盘协议，而那个协议位会毁掉输入法。
 */
export type VoiceInput = {
  start(handlers: {
    readonly onFinal: (text: string) => void
    readonly onError: (code: string, message?: string) => void
  }): { readonly stop: () => void; readonly cancel: () => void }
  /**
   * 听「右 ⌥ 单独按一下」；返回退订（TUI 收摊时调）。
   *
   * ⚠️ **一次轻点报成两半**（D75）：`down` 是按下、`up` 是松开。配对与「哪一屏拿焦点」
   * 由外壳判（`focus.ts`）：这一侧听见的是**整台机器**，每个窗口都会收到同一下。
   */
  listen(onTap: (phase: 'down' | 'up') => void): () => void
}

/** 统一 question 交互通道（D7 · 并入原 sudoAuth）——`secret-auth` 密钥不落事件/记录。 */
export type QuestionFeed = {
  subscribe(listener: (event: QuestionFeedEvent) => void): void
  answer(answer: import('@magic/contracts').QuestionAnswer): void
}

type QuestionFeedEvent =
  | { readonly kind: 'request'; readonly question: import('@magic/contracts').QuestionRequest }
  | { readonly kind: 'settled'; readonly requestId: string }

export type StopReport = {
  readonly session: SessionId
  readonly scope: StopScope
  readonly phase: StopPhase
  readonly note?: string
}

export type RunFeed = {
  readonly current: () => readonly RunRow[]
  /**
   * 订阅运行事实——**带着投影版本**（P26/P2①）：`revision` 单调递增、允许跳号，
   * 消费方对**旧拍后到**判弃（不回写）。旧 feed 不带 revision（缺席＝不判弃，行为同前）。
   */
  readonly subscribe: (listener: (rows: readonly RunRow[], revision?: number) => void) => void
}

export type ResumeFeed = {
  readonly subscribe: (listener: (gen: number, snapshot: RunSnapshot) => void) => void
}

/**
 * **流式节流**的窗口（毫秒）——实现级常量（`对表.md`·C 组授权：频率归实现级自决）。
 *
 * ## 为什么要它
 *
 * 事件来得可以很密（一条 token 一条 `model.delta`），而**每一件**都会叫醒 React 去重画一屏。
 * 实测（`bench-stream.ts` · 优化前）：2000 条增量 **29.5 秒**——每一件都在重算整段正文。
 *
 * ## 取 16 的由头
 *
 * 一对账就定了：**Ink 自己的写档是 30fps**（`maxFps` 缺省 ⇒ 33ms 一帧，
 * `renderInteractiveFrame` 那条路）。节流窗口若比 33ms 还宽，就是**在 Ink 本就要合掉的那些
 * 帧上再加一层等待**——纯亏。16ms（60Hz 那一档）比 Ink 的写档细一半：够把爆发期的
 * 一串事件收成一两次重绘，又不会成为那笔账里更慢的那一环。
 *
 * ## 领头立即、窗口末尾补一次
 *
 * **不是**延迟节流——那样每次按键都要白等一个窗口（输入回声正是最不该等的东西）。
 * 这里第一个事件**当场放行**，其后同一个窗口里的挤到窗口末尾合一次。于是：
 * 稀疏事件（流式那种 20ms 一条）**一件一放，不加任何延迟**；爆发事件（回放 / 快供应商）
 * 被收成一窗两次。**按键与其余的**（非流式那几条）走 `flushNow`——一步都不等。
 */
const STREAM_WINDOW_MS = 16

/**
 * 按帧合批的那几件——**流式增量**，且只有它们。
 *
 * 判据是「这条事件单看**没有任何**屏上意义」：一条 token 自己能说的只是「正文长了一个字」，
 * 攒起来一起画与一件一画，**屏上最终一模一样**。别的事件不行——
 * 按键（`key` 那条路）、`turn.end`、裁决、换会话，每一件都可能把左下那一整片换掉，
 * 晚一帧就是「按了没反应」。
 */
const STREAMING: ReadonlySet<EventKind> = new Set<EventKind>(['model.delta', 'tool.output.delta'])

/** 建会话壳——**构造即订阅**（先接订阅、后放开输入）。 */
export function createShell(transport: ControlTransport, options: ShellOptions): Shell {
  const watchers = new Set<() => void>()
  const booting = options.inputReady === false

  // **印一次启动字标**（品牌视觉 · TUI Banner）——记录区最前面那一块。
  //
  // 种在这儿（而不是 `createView` 里）有两条由头：
  // ① **「启动」这件事的入口就在本函数**——`createView` 是空视图的构造子，
  //    `record.ts` 的标本与纯归约的用例都直接拿它当起点，那里没有「启动」；
  // ② 与**启动那几句回执同源**（见 `ShellOptions.receipts`）：都是「开局往记录区
  //    放一次的东西」，都得另保一手才活得过 `rebuild`（那半由 `bannerFirst` 管）。
  //
  // ⚠️ **画哪一版由渲染层按列数定**（视图这层不知道列数）——见 `LogRow` 里 `banner` 那一支。
  //
  // 这里种的是状态行**开机就说得出的那三格**：④ 的分母（`contextWindow`）与模型
  // （`modelChoice`，开局落地的那一档）由装配递进来（与请求解析**同一个来源**：
  // `terminal.ts` 的 `startupRegistry().current()`）；已用量开机就是 `0`——这一条会话
  // 一个 token 都还没用（`magic resume <id>` 那一趟是例外：那一条的账这一侧不知道，
  // 照旧省掉那一格，见 `ShellOptions.openingSession`）。
  const openedWindow = options.contextWindow ?? null
  const initialTargetContext = options.targetContext ?? options.target?.currentContext()
  const initialTargetStatus = options.targetStatus ?? options.target?.currentStatus() ?? null
  const initialModelChoice = options.modelChoice ?? initialTargetContext?.model?.choice
  let view = withBanner(
    patchStatus(
      withContextWindow(
        createView({

          statusLine: options.statusLine,
          themePreset: options.themePreset,
          themeMode: options.themeMode,
          spinnerStyle: options.spinnerStyle,
          voiceEnabled: options.voiceEnabled,
          turnDuration: options.turnDuration,
          workspace: workspaceLabelOf(initialTargetContext !== undefined && initialTargetContext.workspace.length > 0 ? initialTargetContext.workspace : options.workspaceRoots),
          gitState: options.gitState ?? null,
          targetContext: initialTargetContext,
          targetStatus: initialTargetStatus,
        }),
        openedWindow,
      ),
      {
        usage: options.openingSession === undefined ? 0 : null,
        model: initialModelChoice === undefined ? null : modelLabel(initialModelChoice),
      },
    ),
  )
  if (initialTargetContext?.origin.isRemote === true && initialTargetContext.model?.choice !== undefined) {
    view = { ...view, modelChoice: { choice: initialTargetContext.model.choice } }
  }

  const activeWorkspaceRoots = (from: ShellView = view): readonly string[] | undefined =>
    from.targetContext !== undefined && from.targetContext.workspace.length > 0
      ? from.targetContext.workspace
      : options.workspaceRoots

  const activeConfigPaths = (from: ShellView = view): import('./boards/settings/config.ts').ConfigPaths => {
    const ctx = from.targetContext
    const roots = activeWorkspaceRoots(from)
    if (ctx?.origin.isRemote === true) {
      const remoteData = ctx.origin.dataLocation
        ? `远端节点（${ctx.origin.nodeName}） · ${ctx.origin.dataLocation}`
        : `远端节点（${ctx.origin.nodeName}）`
      return {
        dataDir: remoteData,
        home: undefined,
        workspaceRoots: roots,
      }
    }
    return {
      dataDir: ctx?.origin.dataLocation ?? options.dataDir,
      home: options.home,
      workspaceRoots: roots,
    }
  }

  // 开屏说明属于这一页的页头。历史到达时保留原位置，避免 Static 跳过首条正文。
  for (const note of options.startupNotes ?? []) view = appendPageNote(view, note.text, note.tone)
  for (const text of options.receipts ?? []) view = appendPageNote(view, text)

  view = withRunFacts(view, options.runs?.current() ?? [])

  /** sudo 密码**只在闭包里**（屏上只画位数）——提交或取消即刻清空。 */
  let sudoPassword = ''

  {
    const summary = runSummary(view.runs, options.openingSession)
    if (summary !== undefined) view = appendPageNote(view, summary)
  }

  let disposed = false
  /** 「放开输入」了没有——`boot` 完成那一下翻真（见 `Shell.releaseInput`）。 */
  let ready = !booting
  let connected = options.settingsOnly !== true
  const disconnectedHint = options.settingsOnly ? '本地设置 · /model · /config · ctrl+c 退出' : HINT_LOST
  let reopening = false
  // 启动中：右位说清楚「为什么回车没反应」（不然就是「按了没反应」——最难查的那种）
  if (booting) view = { ...view, status: { ...view.status, hint: HINT_BOOTING } }
  /** **启动步骤**（三期 · 连接生命周期）：七项准备工作逐项点亮——每项有确定的完成信号
   *  （对应首帧到达），后步完成自动补齐前步（归档只读无预热等不适用的项按 max 跳过）。 */
  const STARTUP_STEPS: readonly string[] = ['连接引擎', '预热执行者', '装载会话', '读取历史', '加载模型目录', '加载技能目录', '读取 git 状态']
  let startupProgress = 1
  const advanceStartup = (step: number): void => { if (step > startupProgress) startupProgress = step }
  if (options.settingsOnly) view = { ...view, status: { ...view.status, hint: disconnectedHint } }

  /**
   * **输入历史**（`↑` 取上一条）——**整份草稿**：正文 ＋ 它里面的引用（位置与身份）。
   *
   * 设计（终端交互：「输入编辑与历史」＋「引用留在交代的位置」）：**输入历史保留文字与引用
   * 的相对位置**——翻回来的是**当时那一句**，那几处引用连同身份一起回来，**不必重新选一遍**。
   *
   * 两条分寸：
   * - **翻历史不读材料、也不发送**（这里只是把一段本地的草稿放回输入行）；
   * - **重新提交时才读当前材料**（走的是与头一次完全同一条通路——出队那一刻现读，见
   *   `agent-loop.ts`）。故历史里存的是**身份**，不是当初那份内容。
   */
  let history: HistoryEntry[] = []
  /** 翻到第几条（`-1` ＝**没在翻**，输入行里是用户自己那份草稿）。 */
  let historyAt = -1
  let clearedSequence = 0
  // 提交回执与批次独立于还稿状态；用户继续编辑不会丢失旧提交的清理归属。
  const submittedBatches = new Map<string, { history: HistoryEntry[]; through: number; replies?: Set<KernelEvent['kind']> }>()
  const acceptBatch = (ref: string | undefined, ok: boolean): void => {
    if (ref === undefined) return
    const batch = submittedBatches.get(ref)
    if (batch === undefined) return
    submittedBatches.delete(ref)
    if (!ok) return
    const kept = batch.history.filter(entry => entry.cleared === undefined || entry.cleared > batch.through)
    batch.history.splice(0, batch.history.length, ...kept)
    if (history === batch.history) { historyAt = -1; browsing = null }
    for (const [member, context] of inputContexts) {
      if (context.history === batch.history) inputContexts.set(member, { ...context, historyAt: -1, browsing: null })
    }
    for (const [session, work] of workContexts) {
      const reset = (context: InputContext): InputContext => context.history === batch.history ? { ...context, historyAt: -1, browsing: null } : context
      workContexts.set(session, { ...work, current: reset(work.current), members: new Map([...work.members].map(([member, context]) => [member, reset(context)])) })
    }
  }

  /**
   * **开始浏览前收着的那份原稿**（正文 ＋ 引用 ＋ 插入点）——设计：「开始浏览前保存完整草稿
   * （正文、技能、附件、光标/选区），**从最新历史按下返回原稿**」。
   *
   * `null` ＝ 没在翻（或翻的时候草稿本来就空着）。往回翻到最新那一条再按一下 `↓` 就还给它；
   * 用户一动草稿（打字 / 退格 / 粘贴 / `esc`）就不要了——那时**屏上这一份**才是他的原稿。
   */
  let browsing: { readonly text: string; readonly refs: readonly DraftRef[]; readonly caret: number } | null =
    null

  /** 模型之外的选择器等待意图；新的读侧入口会撤销旧模型开页意图。 */
  let waiting: PendingPicker | null = null

  /**
   * **`/config` 尚未收到的读数种类**——重复回话不提前开屏。
   *
   * 由头：那一屏四行里有三行的「当前值」**各有自己的读侧命令**（连接一览 · 授权名录 ·
   * 外部工具一屏）。要「不进去就知道现在是什么」，就得**先问全再开屏**——少问一份，
   * 那一格就只能写「还没问到」，而这一屏存在的全部理由正是**竖着扫一眼就看全**。
   *
   * ⚠️ **三份一起问、齐了才开**（不是来一份开一次）：先开再补的话，用户会看见那一格
   * 从空到有地自己变一次——而「它现在是什么」这个问题，屏上不该有第二个答案。
   * 三份都是便宜的本机读数（读注册表 / 读授权文件 / 读内存里的连接状态）。
   */
  let configPending = new Set<KernelEvent['kind']>()

  let turn: { readonly kind: PageTurn; readonly label: string | null } | null = null
  let pendingBlankAdopt = false

  const directory = createSessionPicker({
    get view() { return { catalog: view.catalog, runs: view.runs, sessionId: view.sessionId, collaboration: view.collaboration } },
    get picker() { return view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'session') ? { ...view.dock.picker, source: 'session' as const } : null },
    get workspaceRoots() { return activeWorkspaceRoots() },
    isTargetOffline: () => isTargetOffline(view),
    toast: (message, tone) => showToast(message, tone),
    present: picker => commit(openPicker(view, picker)),
    notify: flash => commit({ ...view, flash }),
    send: command => send(command),
  })

  /**
   * **还没有会话时，模型选择留在窗口自己身上**（用户 2026-11-19 定：连接是核心、会话懒建立）。
   *
   * 不发给引擎：那时没有装配、也没有会话可落这条事实。发送下一条消息时随它带过去
   * （`UserInput.model`），装配按它建注册表。返回 `false` ＝ 已有会话，调用方照旧发 `model.switch`。
   */
  const chooseInWindow = (request: import('@magic/contracts').ModelSwitchRequest): boolean => {
    if (view.sessionId !== null || view.collaboration?.collaboration !== undefined) return false
    const choice = request.choice ?? view.modelChoice?.choice
    const reasoning = request.reasoning ?? view.modelChoice?.reasoning
    const configured = choice === undefined ? undefined : view.configuredModels[choice]
    const label = request.choice === undefined ? 'reasoning updated (next message)' : `Model: ${modelLabel(request.choice)} (next message)`

    let nextModelCurrent = view.modelCurrent
    if (choice !== undefined && configured !== undefined) {
      const sameProviderAndModel =
        view.modelCurrent?.provider === configured.provider && view.modelCurrent.model === configured.model
      nextModelCurrent = {
        choice,
        provider: configured.provider,
        model: configured.model,
        protocol: sameProviderAndModel ? view.modelCurrent!.protocol : 'chat-completions',
        endpoint: sameProviderAndModel ? view.modelCurrent!.endpoint : '',
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    } else if (view.modelCurrent !== null && reasoning !== undefined) {
      nextModelCurrent = { ...view.modelCurrent, reasoning }
    }

    const nextWindow = choice !== undefined
      ? (windowBudgetForModel(view.models, configured) ?? view.status.window)
      : view.status.window
    const nextReasoningConfig = configReasoningOf(nextModelCurrent)
    const currentRow = nextModelCurrent === null ? undefined : view.models.find(one => one.provider === nextModelCurrent?.provider)
    const nextReasoningLabel = nextReasoningConfig === undefined
      ? view.status.reasoning
      : reasoningText(nextReasoningConfig, currentRow?.effectiveReasoning?.[nextModelCurrent?.model ?? ''])

    commit({
      ...view,
      modelChoice: { ...view.modelChoice, ...request },
      modelCurrent: nextModelCurrent,
      status: {
        ...view.status,
        ...(choice === undefined ? {} : { model: modelLabel(choice) }),
        window: nextWindow,
        reasoning: nextReasoningLabel,
      },
      toast: { message: label, tone: 'ok' },
    })
    return true
  }

  const compactDrafts = new Map<string, { session: string; text: string; refs: readonly DraftRef[]; caret: number }>()
  const compactLabel = (state: import('@magic/contracts').CompactState['state']) => ({ pending: '等待完整交互边界', running: '正在整理笔记', completed: '压缩完成', failed: '压缩失败', cancelled: '已取消', interrupted: '已中断', 'no-material': '没有可压材料', unknown: '受理或结果尚未确认' })[state]
  const compactNote = (state: import('@magic/contracts').CompactState) => state.notesSaved && state.state !== 'completed' ? '已保存的笔记保留，本次历史收缩未完成' : ''
  /**
   * **结果通知的去向**（2026-12-04 用户重定）：落记录区的只剩**事实与凭据**——终态
   * （成/败＋缘由）、耗时戳、导航锚；判据是「回滚翻页时这行还值得看见吗」。
   * 误操作兜底、拦截、当下确认走 `showToast`（底部状态行一带，数秒即逝）——
   * 那些信息在十秒后就没了，落历史只添噪。同一句话紧挨着重复时不重复追加。
   */
  const noteResult = (from: ShellView, text: string): ShellView => {
    const last = from.settled[from.settled.length - 1]
    return last !== undefined && last.kind === 'receipt' && last.text === text ? from : appendReceipt(from, text)
  }
  /** 无会话时的引导——把人拉回正轨，不说系统腔（「未建立新会话」用户无须了解）。 */
  const workspaceName = (from: ShellView): string => {
    const root = from.catalog.find(one => one.id === from.sessionId)?.workspace?.[0] ?? activeWorkspaceRoots(from)?.[0]
    const base = root === undefined || root === '' ? undefined : root.split('/').filter(Boolean).at(-1)
    return base ?? '这里'
  }
  const showCompactions = (): void => {
    const rows = view.compactions.filter(one => one.session === view.sessionId)
    commit(openPicker(view, { source: 'compact-status', title: '本会话压缩请求', selected: 0, rows: [
      ...rows.flatMap(one => [
        { value: `query:${one.state.requestId}`, label: `${compactLabel(one.state.state)} · 查询结果`, meta: '', current: false, detail: [`目标 ${nameOfSession(one.session)}`, `本次重点：${one.state.focus || '未指定'}`, one.state.reason ?? '', compactNote(one.state)].filter(Boolean) },
        ...(['pending', 'running', 'unknown'].includes(one.state.state) ? [{ value: `cancel:${one.state.requestId}`, label: '取消本次压缩', meta: '不停止其他工作', current: false }] : []),
      ]), { value: 'back', label: '返回', meta: '', current: false },
    ], hint: 'Enter 操作 · Esc 返回' }))
  }

  const memory = createMemoryPicker({
    get picker() { return view.dock.kind === 'picker' ? view.dock.picker : null },
    get session() { return view.sessionId },
    get archived() { return view.archived },
    get title() { return view.sessionId === null ? '尚无会话' : nameOfSession(view.sessionId) },
    present: picker => commit(openPicker(view, picker)),
    push: () => enterLayer(), back: () => popLayer(), send: command => send(command),
    correct: ref => {
      const target = view.inputMember === undefined ? view.sessionId : view.collaboration?.members.find(one => one.agent.agentId === view.inputMember)?.agent.sessionId
      if (ref.kind === 'note' && ref.session !== target) { showToast(`所选笔记属于 ${nameOfSession(ref.session)}；请回到该对象交代，原草稿与发送目标保留。`, 'warn'); return }
      while (layers.length > 0) popLayer()
      collapseDock()
      commit(withCompletion({ ...view, ...replaceWith(view.draft, view.refs, { from: view.caret, to: view.caret }, ref, view.caret) }))
    },
  })

  const models = createModelSettings({
    get view() { return { models: view.models, vendors: view.vendors, modelCurrent: view.modelCurrent, configuredModels: view.configuredModels, collaboration: view.collaboration } },
    get picker() { return view.dock.kind === 'picker' ? view.dock.picker : null },
    present: picker => commit(picker === null ? closePicker(closePrompt(view)) : openPicker(view, picker)),
    receipt: text => commit(appendReceipt(view, text)),
    toast: (message, tone) => showToast(message, tone),
    send: command => send(command),
    enterLayer: () => enterLayer(),
    popLayer: () => popLayer(),
    get prompt() { return prompt },
    isTargetOffline: () => isTargetOffline(view),
    chooseInWindow: request => chooseInWindow(request),
  })

  let collaborationQuery: { readonly member?: AgentId } | null = null
  const reading = new Map<string, number>()

  const prompt = createPrompt({
    present: state => commit(state === null ? closePrompt(view) : openPrompt(view, state)),
    send: command => send(command),
    popLayer: () => popLayer(),
    onSubmit: (command, value) => {
      if (command.type !== 'session.rename' || sessionTarget !== command.session) return false
      if (managementPending !== null) return true
      if (!connected) { showToast('Engine 未连接；按 Ctrl+R 重连', 'warn'); return true }
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        showToast(`远端节点 ${nodeName} ${stateText}，无法重命名会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return true
      }
      if (value.trim() === '') { commit(noteResult(view, '名称不能为空')); return true }
      managementPending = command.type
      commit({ ...view, flash: '正在保存…' })
      send(command)
      return true
    },
  })

  /** 临时层保存进入时的输入、目标和字段；Esc 逐层恢复。 */
  let layers: readonly Layer[] = []
  let editingPending: {ref:string;revision:number;back:Layer;purpose:ShellView['inputPurpose']}|null=null

  /** 此刻这一屏——收进栈里的那一份（见 `Layer`）。 */
  const layerNow = (): Layer => ({
    dock: view.dock,
    model: models.snapshot(),
    asking: prompt.snapshot(),
    draft:view.draft, caret:view.caret, refs:view.refs, inputPurpose:view.inputPurpose,
  })

  /**
   * **进一层**——开一屏新的：把此刻这一屏收进栈里，`←` 那一下好照原样摆回来。
   *
   * ⚠️ **只在「屏 → 屏」那一跳叫它**（`submit` 里进明细 / 接入那几步 · `→` 看详情 ·
   * 明细里那几件要问一件小事的动作）。**重铺不算**（刷新之后照旧那一屏、`@` 那个筛词
   * 一变就重开同一栏）——那些也叫它，栈里就会堆上一串「同一屏的旧快照」，
   * 用户按一次 `←` 看着像没动。
   */
  const enterLayer = (): void => {
    // 从输入行开的屏底下没有「上一屏」（栈底就是输入行）——不压，`←` 那一下便是收起
    if (view.dock.kind === 'input') return
    layers = [...layers, layerNow()]
  }

  /** 把栈里那一层照原样摆回来——**光标位置、草稿与选区照旧**（草稿那三格压根没动过）。 */
  const restoreLayer = (layer: Layer): void => {
    models.restore(layer.model)
    prompt.restore(layer.asking)
    view = {...view,draft:layer.draft,caret:layer.caret,refs:layer.refs,inputPurpose:layer.inputPurpose}
    if(layer.dock.kind==='input'){commit({...view,dock:layer.dock});return}

    if (layer.dock.kind === 'picker') {
      const restoredPicker = layer.dock.picker
      const restoredRoute = activeOverlayRoute(layer.dock)
      commit(openPicker(view, restoredPicker))
      dispatchByOverlayRoute(restoredRoute, {
        'model-editor': () => models.showEditor(),
        background: () => workPanel.openBackground(restoredPicker.rows[restoredPicker.selected]?.value),
        collaboration: () => workPanel.openCollaboration(restoredPicker.rows[restoredPicker.selected]?.value),
        session: () => directory.refresh(),
        'session-actions': () => { if (sessionTarget !== undefined) showSessionActions(sessionTarget, false) },
      })
      return
    }
    if (layer.dock.kind === 'prompt' && layer.asking !== null) {
      prompt.show()
      return
    }

  }

  /**
   * 收起此刻这一屏、回输入行——**`esc` 那一支与「`←` 弹到空」共用这一处**。
   *
   * ⚠️ 设计写的是「弹到空就收起（**与 `esc` 同效**）」——同效就得**真同效**：`esc` 在这
   * 几屏上本来就不只是「把抽屉关掉」，故那两件收尾的事一并放这儿：
   * - `@` 那一栏另把「还只是查询、没成引用」的那一段从草稿里撤回（设计：「取消归还原稿
   *   及选区」——那一段本来就不算用户说的话）。
   */
  const collapseDock = (): void => {
    collaborationQuery = null
    models.clearTarget()
    if (view.dock.kind === 'picker') {
      commit(closePicker(view))
      return
    }
    if (view.dock.kind === 'prompt') prompt.close()
  }

  /**
   * **`←` 弹一层**——有上一层就摆回去，弹到空便收起（与 `esc` 同效）。
   *
   * ⚠️ **不与输入打架**（设计明文）：「选择器开着时归选择器（那时光标不在输入行）；
   * 没开时照旧移光标」——`←` 这一支只在**接管屏**（选择器 / 本地小输入）上收，
   * 草稿那一头照旧由 `case 'left'` 移插入点。与 `↑↓` 同一分工。
   */
  const popLayer = (): void => {
    if(view.dock.kind==='picker'&&view.dock.picker.reader!==undefined)reading.set(view.dock.picker.reader.key,view.dock.picker.reader.top)
    const below = layers.at(-1)
    if (below === undefined) {
      collapseDock()
      return
    }

    layers = layers.slice(0, -1)
    restoreLayer(below)
  }

  /**
   * `/mcp <名字>` 的**预置那一台**——只在「等外部服务器一屏」那一趟有效（答复到了交给抽屉）。
   * 空串＝总览那一屏（`/mcp` 无参）。
   */
  let mcpServer = ''

  let skillSeed = ''

  /** `/exit` 与「停止并退出」正在等的那一条停止核销——记下**发的那个档位**，回执按（会话，档位）对上才放行。 */
  let exitWait: { readonly session: SessionId; readonly scope: StopScope } | null = null

  /** 会话 id 未认出时挂起的动作：`exit`/`background` 照旧；其余值是停止档位（`StopScope`），认出后照档发出。 */
  let waitsForSession: 'exit' | 'background' | StopScope | null = null

  /**
   * **输入提交的缺省方式**（一期）：`queue`（缺省）＝运行中的新话排队；
   * `insert`＝下一个请求边界并入。回车走它，option+回车走另一种；随 `prefs.state` 更新。
   */
  let inputMode: import('@magic/contracts').InputMode = options.inputMode ?? 'queue'

  /**
   * **技能名问过没有**（每个壳一次）——打 `/` 那一下问一遍（见 `askSkills`）。
   *
   * 为什么要这一位：输入行的候选要按技能名筛，而那需要一份目录；可发现面是**真的扫目录树**，
   * 逐键问一次就是逐键扫一遍盘。问一次够用：`/skills` 每次再问一次（那才是浏览面，
   * 要的是现况），而两次之间目录变了的话——直达那条路本来就会**当场失败并说清缘由**
   * （内核按身份取主文，取不到这一条不跑）。
   */
  let skillsAsked = false
  /** **已见的运行投影版本**（P26/P2①）——旧拍后到判弃；跳号合法，单调即可。切目标或重连时归 -1。 */
  let runRevisionSeen = -1
  let sessionTarget: string | undefined
  let managementPending: 'session.archive' | 'session.restore' | 'session.rename' | null = null
  let preview: { session: string; entries: Entry[] } | null = null
  let taskMenu: {
    readonly session: SessionId | null
    readonly taskEntry: RecordId | null
    readonly runStartedAt: number | null
    readonly asked: boolean
  } | null = null

  type InputContext = {
    readonly draft: string; readonly caret: number; readonly refs: readonly DraftRef[]
    readonly history: HistoryEntry[]; readonly historyAt: number; readonly browsing: { readonly text: string; readonly refs: readonly DraftRef[]; readonly caret: number } | null
    readonly lastSubmit: { readonly ref: string; readonly local?:true; readonly caret?:number; readonly text: string; readonly refs: readonly DraftRef[] } | null
  }
  const inputContexts = new Map<AgentId | undefined, InputContext>()
  const workContexts=new Map<SessionId|null,{member:AgentId|undefined;current:InputContext;members:Map<AgentId|undefined,InputContext>;purpose:ShellView['inputPurpose']}>()
  const currentInput=(from:ShellView):InputContext=>({draft:from.draft,caret:from.caret,refs:from.refs,history,historyAt,browsing,lastSubmit})

  /** 提交的**配对键**计数——每次提交一枚（`draft-1` · `draft-2`…），`input.settled` 按它认回草稿。 */
  let submits = 0

  /**
   * **刚交出去的那一份草稿**——配对键 ＋ 正文 ＋ 它里面的引用。`null` ＝ 没有等着认领的。
   *
   * 两个时机把它清掉：用户**动过草稿**（`edit` 里清——「失败不覆盖后来编辑的新稿」
   * 正落在这条）· 已经认领过一次（同一份不会被两条失败各还一遍）。
   */
  let lastSubmit: {
    readonly ref: string
    readonly local?:true
    readonly caret?:number
    readonly text: string
    readonly refs: readonly DraftRef[]
  } | null = null

  let imageNames = new Map<string, number>()

  /**
   * 把稿子里**已经在的**图片名字认下来（历史翻回来 / 提交失败把稿子还回来那两处）。
   *
   * 由头：那几处的名字**已经写在正文里**（`Image#3`），而这张表是外壳的现编账——
   * 整份换稿之后不认下来的话，接着新加一张图会**又编出一个 3**，同一段输入里就撞名了。
   * 认下来之后新号从「已有的张数 ＋ 1」往下发（`imageNumberOf`）。
   *
   * 只认得出「编号 ＋ 内容身份」都齐的那种（`Image#N` 的写法 ＋ 那一支带的 blob）：
   * 用户自己打的字、旧记录里没有编号的那种不编（见 `inline.ts` 的 `imageIndexOf`）。
   */
  const adoptImageNames = (refs: readonly DraftRef[]): void => {
    for (const ref of refs) {
      if (ref.kind !== 'image') continue
      const n = imageIndexOf(ref.marker)
      const key = ref.blob ?? ref.fingerprint
      if (n === undefined || key === undefined || imageNames.has(key)) continue

      imageNames.set(key, n)
    }
  }

  /**
   * 给一份**内容身份**取编号——已经有的照旧（同内容同名字），没有的发下一个。
   *
   * 「下一个」取**已发出的那个最大的 ＋ 1**，不是「几张 ＋ 1」：历史里翻回来的一句可能
   * 只带着 `Image#3` 那一处（另外两张删掉了），按张数发会从 2 起，而 3 已经有人用了
   * ——那就是**撞名**。按最大号往下发，撞不上。
   */
  const imageNumberOf = (blob: string, refs: readonly DraftRef[]): number => {
    adoptImageNames(refs)
    const known = imageNames.get(blob)
    if (known !== undefined) return known

    const next = Math.max(0, ...imageNames.values()) + 1
    imageNames.set(blob, next)

    return next
  }

  /** 攒着的那一次补发（`undefined` ＝ 窗口里没排着）。 */
  let pending: ReturnType<typeof setTimeout> | undefined
  const TOAST_MS = 2200
  const toasts = createToastController({
    durationMs: TOAST_MS,
    onChange: (toast) => {
      if (!disposed && view.toast !== toast) commit({ ...view, toast })
    },
  })

  const showToast = (message: string, tone: ToastState['tone'] = 'ok'): void => {
    commit({ ...view, toast: { message, tone } })
  }

  /** 立刻就通知——键盘、结构性事件、以及窗口末尾那一次补发都走它。 */
  const flushNow = (): void => {
    for (const watcher of [...watchers]) watcher()
  }

  /**
   * 合批：领头的**当场放行**，窗口里其余的挤到末尾补一次（理由见 `STREAM_WINDOW_MS`）。
   *
   * ⚠️ **视图本身一律是即时更新的**（`commit` 里先落 `view`）——节流的是**通知**
   * （「叫 React 重画」），不是状态。故 `getView()` / `key()` 拿到的永远是当下这一份，
   * 晚的只有屏。这条也是 `/model` 那次顺序修复（`2f3fc4c`）赖以成立的前提。
   */
  const notifyCoalesced = (): void => {
    if (pending !== undefined) return // 窗口里已经排着补发了——这一件跟着它走
    flushNow()
    pending = setTimeout(() => {
      pending = undefined
      flushNow()
    }, STREAM_WINDOW_MS)
  }

  const tabTitleOf = (next: ShellView): string | null =>
    next.targetContext?.origin.isRemote === true
      ? `[${next.targetContext.origin.nodeName}] ${next.status.session ?? '🪄 Magic Code'}`
      : next.status.session

  const commit = (input: ShellView, streaming = false): void => {
    // **启动中，右位提示一律按「启动中」铺**——**这个口子是唯一的**（视图的每一处改动都经
    // 这里），故不必逐条路径去堵：打字（`withCompletion` 会按状态重算提示）、退格、
    // 恢复自己发的那几条事件（`reduce` 把 `agent.state{waiting}` 翻成 `HINT_IDLE`）——
    // 任何一条都会把「启动中」抹掉，而**回车那时仍是不受理的** ⇒ 屏上就变成
    // 「看着闲着、按了却没反应」（原型 · 交互逻辑最不想要的那种）。
    const next = !connected
      ? { ...input, status: { ...input.status, hint: reopening ? '正在重新打开 Magic Code' : disconnectedHint } }
      : ready
        ? // **预热呈现**（三期 docker 化）：七项准备工作按确定信号逐项点亮（进度 n/7）。
          // 只换文案不闸输入（提交走账本受理排队）；工作/重试/逃逸口各有如实提示不覆盖。
          startupProgress >= 2 && startupProgress < STARTUP_STEPS.length
            && input.gitState === null && input.sessionId !== null && !options.settingsOnly
            && input.status.state !== 'working' && input.status.state !== 'retrying'
            && escapeHintOf(input) === undefined
            ? { ...input, status: { ...input.status, hint: `启动 ${startupProgress}/${STARTUP_STEPS.length} · ${STARTUP_STEPS[startupProgress - 1] ?? ''}` } }
            : input
        : { ...input, status: { ...input.status, hint: HINT_BOOTING } }

    if (next.dock.kind === 'input' && editingPending===null) layers = []
    if (next.dock.kind === 'picker' && next.dock.picker.reader !== undefined) {
      reading.set(next.dock.picker.reader.key, next.dock.picker.reader.top)
    }
    const prevToast = view.toast
    view = next
    if (next.toast !== prevToast) toasts.sync(next.toast)
    // **页签跟着 ② 走**——同一格、同一来源（见 `ShellOptions.sessionTitleTab`）；去重在写出器里
    options.sessionTitleTab?.update(tabTitleOf(next))
    if (streaming) notifyCoalesced()
    else {
      if (pending !== undefined) {
        clearTimeout(pending)
        pending = undefined
      }
      flushNow()
    }
  }

  const withCompletion = (next: ShellView): ShellView => {
    if (next.dock.kind !== 'input' || historyAt !== -1) return { ...next, completion: null }

    const at = activeWordOf(next.draft, next.caret)
    const found = matchCommands(at?.word ?? '', next.skills?.skills ?? [], at?.atStart ?? true)
    // **全量下展补全**（T2 D6）：输入 `/` 即展开全部可滚动命令列表（`1/N` 索引），不再截断。
    const candidates = found

    // **刚选定过的那一处不再自荐**：插入点正停在一处**已成引用**的名字尾巴上时不再列候选
    // ——那一栏接着列同一条，就是「刚选完又问你一遍」；更要紧的是它会**吞掉下一次回车**
    // （回车先给候选选中，发不出去。真 PTY 上栽过：选完技能紧接回车，交代发不出去）。
    // 想换一份：把那一段删了重打（那时它不再是引用，候选照常列）。
    const standing = at === undefined ? undefined : refStartingAt(next.refs, at.start)
    const already = standing !== undefined && standing.end === at?.end
    const open = candidates.length > 0 && !already

    return {
      ...next,
      completion: open ? { candidates, selected: 0 } : null,
      // 右位提示跟着候选走（原型 · 场景 11）；候选举起就报键位，收起就回常态
      status: {
        ...next.status,
        hint: open ? completionHint(found.length - candidates.length) : idleHintOf(next),
      },
    }
  }

  /** 右位那句——候选被截时如实补一句（截了几条说几条）。 */
  const completionHint = (more: number): string =>
    more > 0 ? `${HINT_COMPLETION}（还有 ${more} 条）` : HINT_COMPLETION

  /** 没在补全、没在裁决 / 选择器时的右位提示——按状态给。 */
  const idleHintOf = (from: ShellView): string => {
    if (from.draft.length > 0 || from.refs.length > 0) return from.status.state === 'working' ? 'Esc 停止 · ctrl+c 清空草稿' : '/ 命令 · ctrl+c 清空草稿'
    // **别处需要你**（P27 逃逸口）压过空闲/工作提示——用户手上没活的时候，那一条最要紧。
    const escape = escapeHintOf(from)
    if (escape !== undefined) return escape
    if (from.status.state === 'working') return HINT_WORKING
    if (from.status.state === 'retrying') return from.status.hint

    return HINT_IDLE
  }

  /** 改草稿的统一入口。 */
  const draft = (next: ShellView): void => commit(withCompletion(next))

  const edit = (next: ShellView): void => {
    historyAt = -1
    // 人一动草稿，**屏上这一份**就是他的原稿了——先前收着的那份不要了（再翻 `↑` 时重收）
    browsing = null

    lastSubmit = null
    draft(next)
    askSkills(next)
  }

  const askSkills = (from: ShellView): void => {
    if (skillsAsked || !ready || !connected || isTargetOffline(from)) return

    const word = activeWordOf(from.draft, from.caret)?.word
    if (word === undefined || !word.startsWith('/')) return

    skillsAsked = true
    send({ type: 'skills.list' })
  }

  const caretAt = (): number => Math.max(0, Math.min(view.caret, view.draft.length))

  /**
   * 在插入点处改草稿的**唯一口子**——改完插入点跟着落（越界夹回），**引用也跟着走**。
   *
   * 引用那一趟由调用方按编辑的类型算好（插一段／抹一段，两张情形位移规则不同——
   * 见 `inline.ts`），故此处收的是算好的那一份：**编辑规则只有 `inline.ts` 一处**，
   * 这里不另判一次。
   */
  const editAt = (next: string, caret: number, refs: readonly DraftRef[] = view.refs): void => {
    edit({ ...view, draft: next, caret: Math.max(0, Math.min(caret, next.length)), refs })
  }

  /** 插入点处插一段（打字 / 粘贴 / 换行共用）——插入点落在插进去的那一段**之后**。 */
  const insertAt = (text: string): void => {
    const at = caretAt()
    const refs = insertText(view.refs, at, text.length)

    editAt(view.draft.slice(0, at) + text + view.draft.slice(at), at + text.length, refs)
  }

  /**
   * 抹掉 `[from, to)` 那一段（退格 / 删除共用）——插入点落到 `from`。
   *
   * 被压到的引用**整个跟着走**（`removeRange`）——「删了可见引用，不能还暗带着那份材料」。
   */
  const eraseAt = (from: number, to: number): void => {
    editAt(view.draft.slice(0, from) + view.draft.slice(to), from, removeRange(view.refs, from, to))
  }

  /**
   * **`@` 是不是在词边界上**（该开路径候选）。
   *
   * 设计 · 文件与图片：「正文边界的 `@` 开路径候选，输入筛选；**邮箱或转义 `@` 不触发**」。
   * 那一格的插入点由调用方给（`@` 已经插进去了，故它在 `at - 1`）。
   */
  const opensPath = (draft: string, at: number): boolean => {
    if (at < 1 || draft[at - 1] !== '@') return false

    const before = at >= 2 ? (draft[at - 2] ?? '') : ''
    if (before === '\\') return false // 转义：只想打一个 `@`

    return before === '' || /\s/.test(before) // 词边界（行首，或空白之后）
  }

  const send = (command: Command): void => {
    if (disposed) return
    // **放开输入之前一律不受理**（见 `Shell.releaseInput`）——命令进内核＝让内核干活，
    // 而 `boot`（装载 ＋ 恢复）还没跑完。丢弃＋出声由调用方给（`submit` 那一处），
    // 这儿是兜底：别的路径（选择器 / 裁决）此刻本就不该有，有也一并拦下。
    if (!ready) return
    if (!connected && !transport.offlineCommands?.includes(command.type)) {
      showToast('Engine 未连接；按 Ctrl+R 重连', 'warn'); return
    }
    if (view.archived && (command.type === 'input.submit' && command.local !== true || ['collaboration.input', 'collaboration.resume'].includes(command.type) || command.type === 'input.manage' && command.action === 'continue')) {
      showToast('会话已归档，Ctrl+G 恢复', 'warn'); return
    }
    if (view.sessionId === null) {
      if (command.type === 'session.open' || command.type === 'session.new') pendingBlankAdopt = false
      else if (command.type !== 'session.list') pendingBlankAdopt = true
    }
    transport.send(command.type==='input.manage'&&view.inputMember!==undefined?{...command,member:view.inputMember}:command)
  }

  options.question?.subscribe((event) => {
    if (disposed) return
    if (event.kind === 'request') {
      if (event.question.kind === 'secret-auth') {
        const questionSession = (event.question as { readonly session?: string }).session
        if (questionSession !== undefined && view.sessionId !== null && questionSession !== view.sessionId) return
        sudoPassword = ''
        commit({ ...view, question: { ...event.question, masked: 0 } })
      } else if (view.sessionId === null || view.sessionId === event.question.session) {
        commit({ ...view, question: { ...event.question, selected: 0, feedback: '' } })
      }
      return
    }
    if (view.question?.requestId === event.requestId) {
      sudoPassword = ''
      commit({ ...view, question: null })
    }
  })

  /**
   * 启动中的那一句——**不静默吞**（原型 · 交互逻辑：按键要么管用、要么当场说一句）。
   * 草稿**留着**：那是本地的事，`boot` 一完就能发。
   */
  const bootRefusal = (): ShellEffect => {
    commit(said(view, '正在启动（装载 ＋ 恢复）——跑完就受理。草稿留着，回车再按一次即可。'))
    return NONE
  }

  const configCtl = createConfigController({
    getView: () => view,
    commit,
    send,
    showToast,
    enterLayer: () => enterLayer(),
    setWaiting: (next) => { waiting = next },
    setMcpServer: (server) => { mcpServer = server },
    cancelModelsOpen: () => models.cancelOpen(),
    openModelSettings: () => {
      const member = currentMember(view)
      if (member === undefined) models.sessionScope()
      else models.target(member.agent.agentId)
      enterLayer()
      waiting = null
      send(models.request('model'))
    },
    paths: () => activeConfigPaths(),
    evidenceLines: () => evidenceLines(),
  })

  const clusterCtl = createClusterController({
    cluster: options.cluster,
    getView: () => view,
    commit,
    showToast,
    copyText: options.copyText,
    enterLayer: () => enterLayer(),
    popLayer: () => popLayer(),
    openPrompt: (ask) => prompt.open(ask),
    closePrompt: () => prompt.clear(),
  })

  let lastPassiveResetContext: import('@magic/contracts').WorkContextSnapshot | undefined

  const applyTargetContext = (
    context: import('@magic/contracts').WorkContextSnapshot,
    force = false,
    passive = false,
  ): void => {
    if (disposed) return
    if (!passive && force && lastPassiveResetContext === context) {
      lastPassiveResetContext = undefined
      return
    }
    const prev = view.targetContext
    const nextWorkspace = context.workspace.length === 0 ? null : workspaceLabelOf(context.workspace)
    const sameOrigin = prev?.origin.nodeId === context.origin.nodeId && prev?.origin.isRemote === context.origin.isRemote
    const sameWorkspace = prev !== undefined
      && prev.workspace.length === context.workspace.length
      && prev.workspace.every((item, idx) => item === context.workspace[idx])
    if (!force && sameOrigin && sameWorkspace) {
      if (prev !== context) commit({ ...view, targetContext: context })
      return
    }

    lastPassiveResetContext = passive ? context : undefined
    connection.cancelPendingResume()
    accumulator.reset()
    runRevisionSeen = -1
    skillsAsked = false
    workContexts.clear()
    inputContexts.clear()
    history = []
    historyAt = -1
    browsing = null
    lastSubmit = null
    submittedBatches.clear()
    compactDrafts.clear()
    imageNames = new Map()
    sudoPassword = ''
    waiting = null
    configPending.clear()
    turn = null
    pendingBlankAdopt = false
    collaborationQuery = null
    sessionTarget = undefined
    managementPending = null
    preview = null
    exitWait = null
    waitsForSession = null
    taskMenu = null
    editingPending = null
    const clearTargetDock = view.dock.kind !== 'input' && !isOverlayRoute(view.dock, 'cluster', 'cluster-peer')
    if (view.dock.kind === 'prompt') prompt.close()
    layers = []
    models.resetForTargetSwitch()
    pathsSkills.resetForTargetSwitch()
    workPanel.clearPositions()

    const nextStatus = view.targetStatus?.nodeId === context.origin.nodeId ? view.targetStatus : null
    const baseReset: ShellView = {
      ...view,
      ...(clearTargetDock ? { dock: { kind: 'input' as const } } : {}),
      targetContext: context,
      targetStatus: nextStatus,
      workspace: nextWorkspace,
      gitState: null,
      sessionId: null,
      round: null,
      rows: [],
      settled: [],
      plan: { entry: null, plan: null },
      planCollapsed: false,
      archived: false,
      compactions: [],
      catalog: [],
      runs: options.runs?.current() ?? [],
      collaboration: undefined,
      inputMember: undefined,
      background: undefined,
      messages: undefined,
      queued: [],
      pendingInputs: [],
      inputPurpose: 'current',
      goal: null,
      question: null,
      notice: undefined,
      escapes: [],
      skills: null,
      mcp: null,
      web: null,
      paths: null,
      models: [],
      vendors: [],
      modelCurrent: null,
      modelChoice: null,
      configuredModels: {},
      loading: null,
      flash: null,
      stashed: null,
      turnTools: 0,
      taskEntry: null,
      page: view.page + 1,
      status: {
        ...view.status,
        state: 'idle',
        model: context.model?.choice === undefined ? null : modelLabel(context.model.choice),
        reasoning: null,
        window: null,
        usage: null,
        session: null,
        amount: null,
        hint: HINT_IDLE,
      },
    }
    const cleared = appendReceipt(
      {
        ...baseReset,
        status: {
          ...baseReset.status,
          hint: idleHintOf(baseReset),
        },
      },
      `已切换工作目标：${context.origin.isRemote ? `[${context.origin.nodeName}] ` : '本机 '}${context.workspace.join(' ＋ ')}`,
    )
    commit(cleared)
    if (ready && connected && !isTargetOffline(view)) {
      send({ type: 'model.list' })
      send({ type: 'git.refresh' })
    }
  }

  const applyTargetStatus = (status: import('./view.ts').TargetStatusView): void => {
    if (disposed) return
    if (view.targetContext?.origin.nodeId !== status.nodeId) return
    const prevState = view.targetStatus?.nodeId === status.nodeId ? view.targetStatus.state : undefined
    let next: ShellView = { ...view, targetStatus: status }
    const goingOffline = status.state === 'reconnecting' || status.state === 'offline'
    if (goingOffline) {
      const hadManagementPending = managementPending !== null
      const wasWaitingExit = exitWait !== null || waitsForSession === 'exit' || waitsForSession === 'background'
      waiting = null
      turn = null
      preview = null
      collaborationQuery = null
      managementPending = null
      exitWait = null
      waitsForSession = null
      sudoPassword = ''
      configPending.clear()
      const wasActive =
        next.status.state === 'working'
        || next.status.state === 'retrying'
        || next.status.state === 'waiting'
      const compactions = next.compactions.map((one) =>
        ['pending', 'running'].includes(one.state.state)
          ? { ...one, state: { ...one.state, state: 'unknown' as const } }
          : one,
      )
      const unacked = next.queued.filter((one) => one.ack !== true)
      if (unacked.length > 0) {
        const text = unacked.map((one) => one.text).join('\n\n')
        let cursor = next.draft.length === 0 ? 0 : next.draft.length + 2
        const restoredRefs: DraftRef[] = []
        for (const one of unacked) {
          for (const ref of one.refs ?? []) {
            restoredRefs.push({ ...ref, start: ref.start + cursor, end: ref.end + cursor })
          }
          cursor += one.text.length + 2
        }
        if (lastSubmit !== null && unacked.some((one) => one.ref === lastSubmit!.ref)) {
          lastSubmit = null
        }
        adoptImageNames(restoredRefs)
        next = {
          ...next,
          queued: next.queued.filter((one) => one.ack === true),
          draft: next.draft === '' ? text : `${next.draft}\n\n${text}`,
          caret: next.draft === '' ? text.length : next.caret,
          refs: [...next.refs, ...restoredRefs],
        }
      }
      next = {
        ...next,
        loading: null,
        question: null,
        ...(hadManagementPending || next.flash?.startsWith('正在') ? { flash: null } : {}),
        compactions,
        ...(next.background === undefined ? {} : { background: { ...next.background, waiting: [], unknown: true } }),
        ...(wasWaitingExit ? { leaving: true } : {}),
        ...(wasActive ? {
          status: {
            ...next.status,
            state: 'idle',
            amount: null,
            hint: idleHintOf({ ...next, status: { ...next.status, state: 'idle' } }),
          },
        } : unacked.length > 0 ? {
          status: {
            ...next.status,
            hint: idleHintOf(next),
          },
        } : {}),
      }
    }
    if (status.state === 'reconnecting' && prevState !== 'reconnecting') {
      next = { ...next, toast: { message: `远端节点 ${status.nodeName} 断线重连中…`, tone: 'warn' } }
    } else if (status.state === 'offline' && prevState !== 'offline') {
      next = appendReceipt(
        { ...next, toast: { message: `远端节点 ${status.nodeName} 已离线；可执行 /target 切换`, tone: 'warn' } },
        `远端节点 ${status.nodeName} 已离线（${status.message ?? '连接断开'}）；可执行 /target 切换其他节点或切回本机。`,
      )
    } else if (status.state === 'online' && prevState !== 'online' && prevState !== undefined) {
      runRevisionSeen = -1
      next = appendReceipt(
        { ...next, toast: { message: `远端节点 ${status.nodeName} 已恢复在线`, tone: 'ok' } },
        `远端节点 ${status.nodeName} 已恢复在线。`,
      )
    }
    commit(next)
    // 先 commit 离线后的视图状态，再调用 models.onTargetOffline()：若 model-editor 正展示「正在保存…」，
    // 其 showEditor() 重绘将落在已提交的离线视图之上，不会被旧 next.dock 覆盖回卡死文案。
    if (goingOffline) models.onTargetOffline()
    if (status.state === 'online' && prevState !== 'online' && prevState !== undefined && connected && ready && options.settingsOnly !== true) {
      send({ type: 'session.list' })
      if (view.sessionId !== null) readHistory(view.sessionId)
      send({ type: 'model.list' })
      send({ type: 'git.refresh' })
      memory.reconnected()
      for (const one of view.compactions) {
        if (['pending', 'running', 'unknown'].includes(one.state.state)) {
          send({ type: 'compact.query', session: one.session, requestId: one.state.requestId })
        }
      }
    }
  }

  const targetCtl = createTargetController({
    target: options.target,
    cluster: options.cluster,
    isConnected: () => connected,
    getView: () => view,
    commit,
    showToast,
    enterLayer: () => enterLayer(),
    popLayer: () => popLayer(),
    collapseToInput: () => { layers = []; collapseDock() },
    openPrompt: (ask) => prompt.open(ask),
    closePrompt: () => prompt.close(),
    onSwitched: (context) => applyTargetContext(context, true),
  })

  const workPanel = createWorkPanelController({
    getView: () => view,
    commit,
    send,
    enterLayer: () => enterLayer(),
    popLayer: () => popLayer(),
    setTurn: (next) => { turn = next },
    setWaiting: (next) => { waiting = next },
    cancelModelsOpen: () => models.cancelOpen(),
    setCollaborationQuery: (next) => { collaborationQuery = next },
    targetCollaborationModel: () => {
      models.target()
      waiting = null
      // 切换模型的唯一形态＝/model 的三档直选（登记的目标随 selection 落到 collaboration.configure）
      send(models.openSwitcher())
    },
    copyText: options.copyText,
    showToast,
    isDisposed: () => disposed,
    getReadingTop: (key) => reading.get(key) ?? 0,
  })

  const pathsSkills = createPathsSkillsController({
    getView: () => view,
    commit,
    send,
    showToast,
    withCompletion: (next) => withCompletion(next),
    caretAt,
    editAt,
    imageNumberOf,
  })

  // —— 事件 ——

  const onEvent = (event: KernelEvent): void => {
    if (disposed || (!connected && !reopening && !['model.catalog', 'provider.catalog', 'prefs.state', 'web.state', ...(options.settingsOnly ? ['mcp.catalog'] : [])].includes(event.kind))) return

    // **启动步骤推进**（三期）：各准备工作的完成信号——首帧到达即点亮对应步（max 语义）。
    if (event.kind === 'session.state') advanceStartup(3)
    else if (event.kind === 'session.history') advanceStartup(4)
    else if (event.kind === 'model.catalog') advanceStartup(5)
    else if (event.kind === 'skills.catalog') advanceStartup(6)
    else if (event.kind === 'git.state') advanceStartup(7)

    if (event.kind === 'paths.catalog' && view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'paths') && event.data.query !== view.dock.picker.filter) return
    if (memory.receive(event)) return
    if (event.kind === 'memory.tidy.state') {
      if (view.sessionId !== event.session) return
      if (event.data.state === 'running') {
        commit({ ...view, flash: '正在整理工作笔记 MEMORY.md…' })
        return
      }
      const cleared = { ...view, flash: null }
      if (event.data.state === 'completed') {
        commit(noteResult(cleared, '已整理工作笔记 MEMORY.md'))
      } else if (event.data.state === 'no-material') {
        commit(noteResult(cleared, event.data.reason ?? '当前会话尚无工作笔记或记录可整理'))
      } else {
        commit(noteResult(cleared, `整理工作笔记失败：${event.data.reason ?? '未知原因'}`))
      }
      return
    }
    if (event.kind === 'compact.state') {
      const pending = compactDrafts.get(event.data.requestId)
      if (pending?.session === event.session && (event.data.accepted === true || ['pending', 'running', 'completed'].includes(event.data.state))) {
        rememberInput(pending.text, pending.refs)
        if (view.sessionId === pending.session && view.draft === pending.text && view.refs === pending.refs) draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
        compactDrafts.delete(event.data.requestId)
      }
      if (pending && event.data.accepted !== true && ['failed', 'no-material'].includes(event.data.state)) compactDrafts.delete(event.data.requestId)
      const next = reduce(view, event)
      if (next === view) return
      commit(next)
      if (isOverlayRoute(view.dock, 'compact-status')) showCompactions()
      else if (view.sessionId === event.session) {
        const line = `${compactLabel(event.data.state)}${event.data.reason ? '：' + event.data.reason : ''}${compactNote(event.data) ? '；' + compactNote(event.data) : ''}`
        commit(['pending', 'running'].includes(event.data.state) ? { ...next, flash: null } : noteResult(next, line))
      }
      return
    }


    for (const [ref, batch] of submittedBatches) {
      if (!batch.replies?.has(event.kind)) continue
      const failed = ('ok' in event.data && event.data.ok === false) || (event.kind === 'session.state' && event.data.note !== undefined)
      batch.replies.delete(event.kind)
      if (failed || batch.replies.size === 0) acceptBatch(ref, !failed)
      break
    }

    if (event.kind === 'session.state' && event.data.note === undefined && view.flash === '正在读取会话目录…') commit({ ...view, flash: null })
    if (event.kind === 'session.state' && (waiting === 'session' || isOverlayRoute(view.dock, 'session')) && turn === null) {
      if (event.data.note !== undefined) {
        if (waiting === 'session') { waiting = null; directory.open() }
        commit(noteResult(view, `${event.data.note} · Enter 重试`)); return
      }
    }
    if (event.kind === 'session.changed') {
      const next = reduce(view, event)
      commit(next)
      directory.refresh()
      if (isOverlayRoute(view.dock, 'session-actions') && sessionTarget === event.data.session) {
        showSessionActions(sessionTarget, false)
      }
      return
    }
    if (event.kind === 'session.managed') {
      if (event.data.session !== sessionTarget || managementPending === null) {
        if (event.data.action === 'rename') {
          if (!event.data.ok) { if (lastSubmit?.local === true) settleDraft(lastSubmit.ref, true); commit(noteResult(view, event.data.error ?? '改名失败')) }
          else send({ type: 'session.list', archived: directory.archived })
        }
        return
      }
      managementPending = null
      if (!event.data.ok) { commit(noteResult(view, event.data.error ?? '会话操作失败，请重试')); return }
      commit({ ...view, flash: null })
      if (event.data.action === 'rename') { prompt.clear(); popLayer(); popLayer() }
      else {
        if (isOverlayRoute(view.dock, 'session-actions')) popLayer()
        if (event.data.action === 'restore') { directory.restored(event.data.session) }
      }
      directory.query()
      return
    }
    if(lastSubmit?.local===true && (('ok' in event.data&&event.data.ok===false)||(event.kind==='session.state'&&event.data.note!==undefined)))settleDraft(lastSubmit.ref,true)

    if(event.kind==='input.pending'){
      const target=view.inputMember===undefined?view.sessionId:view.collaboration?.members.find(one=>one.agent.agentId===view.inputMember)?.agent.sessionId
      if(target!=null&&event.session!==target)return
      const shown=new Set([...view.settled,...view.rows].filter((row):row is Extract<import('./view.ts').LogRow,{kind:'user'}>=>row.kind==='user'&&row.entry!==undefined).map(row=>row.entry!))
      const doneRefs=new Set(event.data.inputs.filter(one=>one.entry!==undefined&&shown.has(one.entry)).map(one=>one.ref))
      const filteredQueued=doneRefs.size===0?view.queued:view.queued.filter(one=>!doneRefs.has(one.ref))
      const queued = hydrateQueuedFromPending(filteredQueued, event.data.inputs)
      commit({...view,pendingInputs:event.data.inputs,queued})
      if(isOverlayRoute(view.dock,'input-pending'))openPendingInputs()
      if(event.data.note!==undefined)commit(appendReceipt(view,event.data.note))
      return
    }
    if (event.kind === 'background.state') {
      if (view.sessionId !== null && event.session !== view.sessionId) return
      workPanel.syncBackgroundEvent(event.data)
      return
    }
    if (event.kind === 'collaboration.view') {
      const data = event.data
      // 同一份协作里的任何一条会话（入口或子会话）都认这份快照；别的会话的不串线。
      const sameWork = data.originSession === view.sessionId
        || data.members.some(one => one.agent.sessionId === view.sessionId)
        || view.collaboration?.originSession === data.originSession
      if (view.sessionId !== null && !sameWork) return
      const previous = view.collaboration
      commit({ ...view, collaboration: data, ...(data.messages === undefined ? {} : { messages: data.messages }) })
      workPanel.appendCollaborationMessages(data)
      for (const member of data.members) {
        if (member.agent.purpose !== 'consultation' || member.delegation?.deliveryMessageId === undefined) continue
        if (previous?.members.some(one => one.delegation?.deliveryMessageId === member.delegation?.deliveryMessageId)) continue
        commit(appendReceipt(view, `咨询 Arcane · 来自顾问 · ${memberState(member)} · 打开该子会话查看原始建议`))
      }
      if (data.note !== undefined) commit(appendReceipt(view, data.note))
      if (collaborationQuery !== null) {
        collaborationQuery = null
        if (!isOverlayRoute(view.dock, 'background')) workPanel.openCollaboration()
      } else if (view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'collaboration')) {
        workPanel.openCollaboration(view.dock.picker.rows[view.dock.picker.selected]?.value)
      }
      return
    }

    // 别的成员的事件不混进当前会话正文；会话级事实（切换、目录、输入回执）仍要收。
    const controlFact = event.kind === 'session.state' || event.kind === 'input.settled'
    if (memberForSession(view.collaboration, event.session) !== undefined
      && event.session !== view.sessionId && !controlFact) return

    if (event.kind === 'session.history') {
      if (preview?.session === event.data.session) {
        if (!isOverlayRoute(view.dock, 'session-history') || view.dock.kind !== 'picker') { if (event.data.done) preview = null; return }
        if (event.data.error !== undefined) { commit(noteResult(view, `${event.data.error} · Enter 重试`)); preview = null; return }
        preview.entries.push(...historyEntries(event.data))
        preview.entries.sort((a, b) => a.at - b.at || a.id - b.id)
        const picker = view.dock.picker
        const rebuilt = rebuild(createView(), preview.entries, { ...(event.data.timing === undefined ? {} : { timing: event.data.timing }) })
        commit({ ...view, dock: { kind: 'picker', picker: { ...picker, reader: { ...picker.reader!,
          title: picker.reader!.title.replace(' · 正在读取', event.data.done ? '' : ' · 正在读取'), rows: [...rebuilt.settled, ...rebuilt.rows] } } } })
        if (event.data.done) preview = null
        return
      }
      accumulator.accumulate(event.data)
      return
    }

    const before = view.sessionId
    const prior = view
    if (event.kind === 'session.state' && event.data.active !== before) {
      const hasBlankUnsent = before === null && lastSubmit === null && view.queued.length === 0 && !(turn === null && pendingBlankAdopt)
      if (!hasBlankUnsent) {
        workContexts.set(before, { member: view.inputMember, current: currentInput(view), members: new Map(inputContexts), purpose: view.inputPurpose })
      } else {
        workContexts.delete(null)
      }
    }

    let reduced = reduce(view, event, { turn: turn?.kind ?? null })
    if (event.kind === 'session.state' && event.data.active !== before && reduced.question?.kind === 'choice-input' && reduced.question.session !== event.data.active) {
      reduced = { ...reduced, question: null }
    }
    commit(reduced, STREAMING.has(event.kind))
    if (event.kind === 'turn.end' && view.question?.kind === 'secret-auth') { sudoPassword = ''; commit({ ...view, question: null }) }

    const reasoning = configReasoningOf(view.modelCurrent)
    // 「跟默认走」要能解析成**具体档位**（供应商声明过 defaultLevel 的话）——
    // 取当前连接上这个型号的有效思考支持（覆盖后的那份），交给标签函数解析。
    const currentRow = view.modelCurrent === null ? undefined : view.models.find(one => one.provider === view.modelCurrent?.provider)
    const support = currentRow?.effectiveReasoning?.[view.modelCurrent?.model ?? '']
    const reasoningLabel = reasoning === undefined ? null : reasoningText(reasoning, support)
    if (view.status.reasoning !== reasoningLabel) commit(patchStatus(view, { reasoning: reasoningLabel }))

    if (waiting === 'config' && CONFIG_READINGS.some((one) => one.event === event.kind)) {
      configPending.delete(event.kind)
      if (configPending.size === 0) {
        waiting = null
        configCtl.openConfigPicker()
      }
    } else if (view.loading?.command === '/config' && CONFIG_READINGS.some((one) => one.event === event.kind)) {
      if (event.kind === 'mcp.catalog' || event.kind === 'web.state' || event.kind === 'model.catalog') {
        configPending.delete(event.kind)
        if (configPending.size === 0) commit({ ...view, loading: null })
      }
    }

    if (event.kind === 'prefs.state') {
      const hasFields = event.data.statusLine !== undefined
        || event.data.themePreset !== undefined
        || event.data.themeMode !== undefined
        || event.data.spinnerStyle !== undefined
        || event.data.voice !== undefined
        || event.data.turnDuration !== undefined
        || event.data.inputMode !== undefined
      if (hasFields) {
        const held = activeOverlayRoute(view.dock)
        commit({
          ...view,
          statusLine: event.data.statusLine,
          themePreset: event.data.themePreset ?? view.themePreset,
          themeMode: event.data.themeMode ?? view.themeMode,
          spinnerStyle: event.data.spinnerStyle ?? view.spinnerStyle,
          // 实验性那几项：**回话里没带就按关**（缺省＝关，见 `ExperimentalConfig`）
          voiceEnabled: event.data.voice === true,
          turnDuration: event.data.turnDuration ?? 'elapsed',
        })
        inputMode = event.data.inputMode ?? 'queue'
        if (held === 'statusline') configCtl.openStatusLinePicker(picked(view)?.value === undefined ? 0 : view.dock.kind === 'picker' ? view.dock.picker.selected : 0)
        if (held === 'config') configCtl.refreshConfigPicker()
      }
      if (event.data.note !== undefined) commit(appendReceipt(view, event.data.note))
    }

    if (event.kind === 'session.state') {

      if (before !== (event.data.active||null)) {
        // 切会话那一下已把这一屏收起：等待中的读面答复不再替用户重开列表。
        collaborationQuery = null
        layers = []
        // 晚到的读面答复可能在切换后才把协作那一屏重新打开——它属于旧会话，一并收起。
        if (isOverlayRoute(view.dock, 'collaboration', 'collaboration-records')) {
          view = { ...view, dock: { kind: 'input' } }
        }
        workPanel.clearPositions()
        models.clearTarget()
        // 入口与子会话同属一份协作时，快照与审批继续沿用；换到别的会话才清。
        const sameCollaboration = prior.collaboration !== undefined
          && (prior.collaboration.originSession === event.data.active
            || prior.collaboration.members.some(one => one.agent.sessionId === event.data.active))
        inputContexts.clear()
        const createdFromBlank=before===null&&turn===null&&((lastSubmit!==null&&lastSubmit.local!==true)||view.queued.length>0)
        const keepBlankDraft = before === null && turn === null && pendingBlankAdopt
        pendingBlankAdopt = false
        const saved=workContexts.get(event.data.active||null)??(before===null&&(lastSubmit!==null||turn===null)?workContexts.get(null):undefined)
        if(saved!==undefined)for(const [member,context] of saved.members)inputContexts.set(member,context)
        history=saved?.current.history??(keepBlankDraft ? history : []);historyAt=saved?.current.historyAt??(keepBlankDraft ? historyAt : -1);browsing=saved?.current.browsing??(keepBlankDraft ? browsing : null);lastSubmit=saved?.current.lastSubmit??(keepBlankDraft ? lastSubmit : null)
        commit({...view,background:undefined,collaboration:sameCollaboration ? prior.collaboration : undefined,messages:undefined,inputMember:saved?.member,inputPurpose:saved?.purpose??'current',draft:saved?.current.draft??(keepBlankDraft ? view.draft : ''),refs:saved?.current.refs??(keepBlankDraft ? view.refs : []),caret:saved?.current.caret??(keepBlankDraft ? view.caret : 0),escapes:(view.escapes??[]).filter(one => one.session !== event.data.active)})
        if (event.data.active !== '' && !createdFromBlank) readHistory(event.data.active)
      }
      if (waiting === 'session') {
        waiting = null
        directory.open()
      } else directory.refresh()
      if (view.loading?.command === '/resume') commit({ ...view, loading: null })

      if (event.data.note !== undefined) commit(appendReceipt(view, event.data.note))

      if (turn !== null) {
        const label = turn.label
        turn = null
        if (label !== null && event.data.note === undefined && before !== event.data.active) {
          // 页注说**会话名**（id 已在列表行上，切完的回执不再复读一遍）。
          showToast(`已切到 ${nameOfSession(event.data.active)}`, 'info')
        }
      }

      if (waitsForSession !== null && view.sessionId !== null && event.data.note === undefined) {
        const waiting = waitsForSession
        waitsForSession = null
        if (waiting === 'exit') stopForExit(view.sessionId)
        else if (waiting === 'background') leaveForBackground()
        else options.stop?.(view.sessionId, waiting)
      }
    }

    if (waitsForSession !== null && event.kind === 'turn.end' && view.sessionId === null) {
      const waiting = waitsForSession
      waitsForSession = null
      // **这一轮收场了、会话 id 始终没来**：`/exit` 与「转到后台」照旧走（没有可停 / 可接的
      // 东西，如实说一句就是，**不假装留了接回入口**）；**「停止任务」什么都不做**（它本来就
      // 是「停掉、留下」——没有可停的东西不是失败）
      if (waiting === 'exit') commit({ ...view, leaving: true })
      if (waiting === 'background') {
        commit({ ...view, leaving: true })
      }
    }

    if (event.kind === 'model.catalog' || event.kind === 'provider.catalog' || event.kind === 'models.search') {
      models.receive(event)
      if (view.loading?.command === '/model' || view.loading?.command === '/effort') {
        commit({ ...view, loading: null })
      }
    }
    // 连接表后到也得把网页选择器的候选补齐（`/web` 同时问了 `model.list` 与 `web.list`）。
    if (event.kind === 'model.catalog' && isOverlayRoute(view.dock, 'web')) {
      refreshWebPicker()
    }

    // 技能目录回来了 ⇒ 两件。
    // ① **候选跟着这一份重算**：此刻草稿多半正是一条 `/…`（问就是打斜杠那一下问的），
    //    技能名要能**立刻**上候选——不然得等下一个按键才认得出来（`reduce` 只落数据，
    //    重算候选是外壳这一层的口径，见 `withCompletion`）；
    // ② 若正等着开抽屉（`/skills`），铺行归 `openSkillsPicker`（它读视图里那一份）。
    if (event.kind === 'skills.catalog') {
      commit(withCompletion(view))
      if (waiting === 'skills') {
        waiting = null
        // `/skills` 那条路：草稿已被命令清空，故锚点就是 `[0, 0)`——
        // 「选定后在打开选择器前的输入位置插入技能引用」在这一档即句首那个位置。
        pathsSkills.openSkillsPicker(skillSeed, { start: 0, end: 0 })
      }
      if (view.loading?.command === '/skills') commit({ ...view, loading: null })
    }

    // 路径候选回来了 ⇒ **只认正开着 `@` 那一栏、且 query 对得上的那一次**（边打边问，
    // 答复可能后到——先到的那一份不该盖掉用户已经改过的查询）。
    if (event.kind === 'paths.catalog') pathsSkills.refreshPaths()
    if (event.kind === 'session.references') pathsSkills.receiveSessionReferences(event.data)

    if (event.kind === 'paths.identified') pathsSkills.identifyPicked(event.data)

    if (event.kind === 'image.exported') void handleImageExported(event.data)

    if (event.kind === 'input.settled') {
      const batch = event.data.ref === undefined ? undefined : submittedBatches.get(event.data.ref)
      if (event.data.ok && event.data.refs !== undefined && batch !== undefined) {
        const refs = event.data.refs.map(({ at, ...ref }) => ({ ...ref, start: at, end: at + ref.marker.length }))
        const at = batch.history.findIndex(entry => entry.inputRef === event.data.ref)
        const old = batch.history[at]
        if (old !== undefined) {
          batch.history[at] = { ...old, refs }
          if (view.refs === old.refs) commit({ ...view, refs })
        }
      }
      acceptBatch(event.data.ref, event.data.ok)
    }
    if (event.kind === 'input.settled' && event.data.stage !== 'accepted') {
      // **排队条里的失败由归约处理**（合并回输入框）；只有非排队路径（草稿未清的那类）
      // 还走按 lastSubmit 的还稿。
      // 排队条里的失败由归约合并回输入框（keepDraft=false 不还）；这里只按 keepDraft=false
      // 清掉配对（ok:true 的受理也清——执行者退出时才不会把已受理的稿再还一遍）。
      const wasQueued = (prior ?? view).queued.some(one => one.ref === event.data.ref)
      if (wasQueued) settleDraft(event.data.ref, false)
      else settleDraft(event.data.ref, !event.data.ok && event.data.keepDraft !== false)
    }

    if (event.kind === 'input.settled' && event.data.ok && event.session !== '') {
      if (!view.catalog.some((one) => one.id === event.session)) send({ type: 'session.list' })
    }

    // 外部服务器一屏回来了 ⇒ 开抽屉（`/mcp` 那条路）／**重连之后刷新它 ＋ 留一行回执**。
    // 与 `grants.catalog` 同一条分寸：`waiting` 只在「刚问过」时为真；重连那次是抽屉已开着。
    if (event.kind === 'mcp.catalog') {
      if (waiting === 'mcp') {
        waiting = null
        // 点了名的（`/mcp <名字>` · `/mcp reconnect <名字>`）要那一台**在读数里**才开抽屉：
        // 认不出的名字没有明细可看，那一行回执（`note`）就是它的答复。
        if (mcpServer === '' || event.data.servers.some((one) => one.server === mcpServer)) {
          openMcpPicker(mcpServer)
        }
      } else {
        refreshMcpPicker() // 抽屉还开着才重铺（`esc` 收起了就只留回执）
      }
      if (view.loading?.command === '/mcp') commit({ ...view, loading: null })

      // 重连的**结果**只有答复说得清（成没成 · 有没有这一台）——抽屉开不开都留这一行
      if (event.data.note !== undefined) commit(appendReceipt(view, event.data.note))
    }

    // 网页服务读数回来了 ⇒ 开抽屉（`/web`）／保存之后照着新读数重铺 ＋ 留一行回执。
    if (event.kind === 'web.state') {
      if (waiting === 'web') {
        waiting = null
        openWebPicker()
      } else {
        refreshWebPicker()
      }
      if (view.loading?.command === '/web') commit({ ...view, loading: null })
      // 浏览那一句不必上记录区；保存的回话（成 / 没成）要说一声。
      if (event.data.saved !== undefined && event.data.note !== undefined) {
        commit(appendReceipt(view, event.data.note))
      }
    }

    if (event.kind === 'worktree.catalog') {
      if (view.loading?.command === '/wt') commit({ ...view, loading: null })
      if (event.data.error !== undefined) {
        commit(appendReceipt(view, event.data.error))
        showToast(event.data.error, 'danger')
        return
      }
      if (event.data.repos.length === 0 && event.data.note !== undefined && event.data.requestId === undefined) {
        commit(appendReceipt(view, event.data.note))
        showToast(event.data.note, 'ok')
        return
      }
      const entries: WorktreeEntry[] = event.data.worktrees.map((wt) => ({
        name: `${wt.repoName}/${wt.alias}`,
        branch: wt.branch ?? (wt.shortSha === undefined ? 'detached' : `@${wt.shortSha}`),
        path: wt.path,
        current: wt.isCurrent,
        occupiedBy: wt.isCurrent ? undefined : wt.ownerWorkRoot ?? undefined,
      }))
      const rows: PickerRow[] = entries.map((entry) => ({
        label: entry.name,
        meta: `${entry.branch}  ${entry.path}`,
        current: entry.current === true,
        value: entry.path,
        oneLine: true,
      }))
      const note = [
        `${event.data.projectName}  active: ${event.data.activeRoot}`,
        ...(event.data.note === undefined ? [] : [event.data.note]),
      ].join('  ')
      enterLayer()
      commit(openPicker(view, {
        source: 'worktree',
        title: WORKTREE_TITLE,
        selected: Math.max(0, entries.findIndex((entry) => entry.current === true)),
        rows,
        worktree: { entries, note },
        hint: note,
      }))
    }
  }

  /**
   * 历史重建的攒块与收尾归并——T3.4 阶段四拆出，实现在 `shell-reduce.ts`。
   * 连接管理此刻还没建（它反过来要问本工厂「在重建吗」）——`drawResumed` 用 lambda 延迟到调用时解环。
   */
  const accumulator = createHistoryAccumulator({
    getView: () => view,
    commit,
    send,
    hasEmptyHistory: () => history.length === 0,
    appendHistory: (inputs) => { history.push(...inputs) },
    drawResumed: () => connection.draw(),
  })

  /**
   * 连接管理（重连／断开／接回快照的收与画）——T3.4 阶段二拆出，实现在 `shell-connection.ts`。
   * 迟定义的依赖（`readHistory` / `settleDraft` / `exitWait`）用 lambda 包住递入，构造时不求值。
   * 放在订阅之前初始化，确保同步触发的 `subscribeContext` 调用 `connection.cancelPendingResume()` 时已就绪。
   */
  const connection = createConnectionControl({
    isDisposed: () => disposed,
    isConnected: () => connected,
    setConnected: (value) => { connected = value },
    isReopening: () => reopening,
    setReopening: (value) => { reopening = value },
    getView: () => view,
    setView: (next) => { view = next },
    commit,
    send,
    readHistory: () => readHistory(),
    resetRunRevision: () => { runRevisionSeen = -1 },
    memoryReconnected: () => memory.reconnected(),
    memoryDisconnected: () => memory.disconnected(),
    clearSudoPassword: () => { sudoPassword = '' },
    lastSubmitRef: () => lastSubmit?.ref ?? null,
    settleDraft: (ref, keepDraft) => settleDraft(ref, keepDraft),
    isRebuilding: () => accumulator.isRebuilding(),
    takeExitWait: () => { const waiting = exitWait !== null; exitWait = null; return waiting },
    options,
  })

  const unsubscribeTransport = transport.subscribe(onEvent)
  const unsubscribeCluster = options.cluster?.subscribe((projection) => {
    if (disposed) return
    clusterCtl.refreshActiveClusterView(projection)
    targetCtl.refreshActiveTargetView(projection)
  })
  const unsubscribeTargetContext = options.target?.subscribeContext((context, meta) =>
    applyTargetContext(context, meta?.switched === true, true),
  )
  const unsubscribeTargetStatus = options.target?.subscribeStatus(applyTargetStatus)
  if (options.initialOverlay === 'cluster') {
    clusterCtl.openCluster()
  }

  // —— 选择器 ——

  const showSessionHistory = (session: string): void => {
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      showToast(`远端节点 ${nodeName} ${stateText}，无法读取会话记录；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    preview = { session, entries: [] }
    enterLayer()
    const archived = view.catalog.find(one => one.id === session)?.archived ?? (session === view.sessionId && view.archived)
    commit(openPicker(view, { source: 'session-history', rows: [], selected: 0,
      reader: { key: `session:${session}`, title: `${nameOfSession(session)}${archived ? ' · 已归档' : ''} · 正在读取`, rows: [], top: reading.get(`session:${session}`) ?? 0 } }))
    send({ type: 'history.read', session })
  }
  const showSessionActions = (session: string, push = true): void => {
    sessionTarget = session
    const item = view.catalog.find(one => one.id === session)
    const archived = item?.archived ?? (session === view.sessionId && view.archived)
    const keep = push ? undefined : picked(view)?.value
    // **失联那一条的动作表行**（§3.5 unknown）：停止／接回——按键都真有迁移（等待＝关掉这屏）。
    const lost = view.runs.find(one => one.session === session)?.state === 'unknown'
    const rows = [collaborationRow('history', '查看记录'), ...(archived ? [] : [collaborationRow('rename', '改名')]),
      ...(archived ? [collaborationRow('restore', '恢复', '恢复后需另行接回或发送')] : connected && item?.canArchive === true ? [collaborationRow('archive', '归档')] : []),
      ...(!archived && lost ? [
        collaborationRow('stop', '停止这条会话', '失联中也可能仍在跑——停止先请求、按实际回话'),
        collaborationRow('reopen', '接回（切过去查看）', '以它此刻的实况为准'),
      ] : []),
      // **等核销**（§3.6）：强制确认已停——风险句先进确认盒（N11），确认才发。
      ...(!archived && view.runs.find(one => one.session === session)?.blocked?.kind === 'awaiting-settlement'
        ? [collaborationRow('confirm-stop', '强制确认已停', '停止追踪：不保证执行器已停')]
        : []),
      // **等认收**（§3.6）：认收／放弃——命令面已落（collaboration.receive/abandon），
      // 出口对准协作快照里 delivered 未认收的那份委派。
      ...(!archived && view.runs.find(one => one.session === session)?.blocked?.kind === 'awaiting-receipt'
        ? (view.collaboration?.delegations ?? [])
          .filter(one => one.state === 'delivered' && one.deliveryMessageId !== undefined && one.receivedAt === undefined)
          .flatMap(one => [
            collaborationRow(`receive:${one.delegationId}`, '认收', '确认已收到这份交付'),
            collaborationRow(`abandon:${one.delegationId}`, '放弃（记未完成）', '不算完成，也不再阻塞'),
          ])
        : []),
      ...(session === view.sessionId && archived ? [collaborationRow('draft', '查看／复制原草稿')] : [])]
    if (push) enterLayer()
    commit(openPicker(view, { source: 'session-actions', title: `${nameOfSession(session)}${archived ? ' · 已归档' : ''}`,
      selected: Math.max(0, rows.findIndex(row => row.value === keep)), rows, hint: '↑↓ 选择 · Enter 执行 · Esc 返回' }))
  }
  const manageSession = (type: 'session.archive' | 'session.restore'): void => {
    if (sessionTarget === undefined || managementPending !== null) return
    if (!connected) { showToast('Engine 未连接；按 Ctrl+R 重连', 'warn'); return }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      showToast(`远端节点 ${nodeName} ${stateText}，无法更改会话状态；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    managementPending = type
    commit({ ...view, flash: '正在保存…' })
    send({ type, session: sessionTarget })
  }

  const askStop = (scope: StopScope): ShellEffect => {
    if (!isOverlayRoute(view.dock, 'session')) return NONE

    const row = picked(view)
    if (row === undefined) return NONE

    if (options.stop === undefined) {
      // 没有来路（用例 / 演示）——**如实说**，不留一个按下去没反应的键
      showToast('这个窗口没有连着运行管理——停不了', 'warn')
      return NONE
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      showToast(`远端节点 ${nodeName} ${stateText}，无法发送停止请求；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return NONE
    }

    options.stop(row.value, scope)
    return NONE
  }

  const nameOfSession = (session: SessionId): string =>
    view.catalog.find((one) => one.id === session)?.title ??
    (session === view.sessionId ? '你这条会话' : '另一条会话')

  /**
   * **运行事实变了**——落进视图，顺手把开着的那一屏就地重铺。
   *
   * 两件都要：视图那一格是**下一次**开列表时的取材；而列表**此刻开着**时，用户正看着
   * 它——「它刚变成需要你了」这件事得当场看得见（那正是这张表存在的理由）。
   */
  options.runs?.subscribe((rows, revision) => {
    if (disposed) return
    // **旧拍后到不回写**（P26/P2①）：revision 允许跳号但须单调；缺席（旧 feed）＝不判弃。
    if (revision !== undefined) {
      if (revision < runRevisionSeen) return
      runRevisionSeen = revision
    }

    commit(withRunFacts(view, rows))
    directory.refresh()
  })

  /**
   * **停止走到了哪一拍**——落一行回执，**话在这一层拼**（它要带上那条会话的标题，
   * 而标题只有这一层手上有：目录在这儿，管理者只读得到「这条会话在不在」）。
   *
   * ⚠️ **三拍说三件事**（`stopReceiptOf`）：受理不是停、核销了才叫停、没能停掉的要说出
   * 缘由——「不把局部成功显示为整体成功」就落在这一处。
   */
  options.stopped?.((report) => {
    if (disposed) return
    // 回执把**范围**写明：重停的委派闭包／整件工作说清；轻停（turn/run）只说这条会话本身。
    // 「整件工作」只在当前视图真有协作时才说——普通会话的 `/exit` 也走 collaboration 档（引擎退化为本条运行）。
    const sub = currentMember(view)
    const title = report.scope === 'delegation' && sub !== undefined && report.session === view.sessionId
      ? `${sub.agent.name} · 委派「${sub.delegation?.scope ?? sub.agent.responsibility ?? sub.agent.role}」及派生闭包`
      : report.scope === 'collaboration' && view.collaboration !== undefined && report.session === view.sessionId
        ? `${nameOfSession(report.session)} · 整件工作（入口与全部协作者）`
      : nameOfSession(report.session)
    // `null` ＝ 这一拍不落行（过程态归状态行、终态归轮次戳——见 `stopReceiptOf` 那段注）。
    const said = stopReceiptOf({
      title,
      scope: report.scope,
      phase: report.phase,
      note: report.note,
    })
    const next = said === null ? view : appendReceipt(view, said)

    const go =
      exitWait !== null && report.session === exitWait.session && report.scope === exitWait.scope && report.phase === 'done'

    if (go) exitWait = null
    commit(go ? { ...next, leaving: true } : next)
  })

  options.lines?.((text) => {
    if (disposed) return
    commit(appendReceipt(view, text))
  })

  // 仅保留当前工作的提醒来源；真实内容呈现后确认，不追加同义摘要。
  options.notices?.((notice) => {
    if (disposed || !notice.unread) return
    const forHere = notice.session === view.sessionId
      // **P27**：「别处」按**焦点会话**算——入口会话（origin）的通知在你身处成员会话时
      // 同样是别处（交付待认收正是它需要你）；同协作成员的通知维持原路径。
      || view.collaboration?.members.some(one => one.agent.sessionId === notice.session) === true
    if (!forHere) {
      // **P27 逃逸口**：别的会话需要你——不丢弃、不打扰（不进记录区），状态行右位留一行
      // （见 `escapeHintOf`，出口走既有的 /resume）。去重按 id，至多留 3 条。
      commit({ ...view, escapes: [...(view.escapes ?? []).filter(one => one.id !== notice.id), notice].slice(-3) })
      return
    }
    const next = { ...view, notice }
    // 历史记录不重建错误事件；接回或执行者退出时保留唯一的失败说明。
    if (notice.kind === 'failed' && presentedNoticeOf(next) === undefined) {
      commit({ ...next, settled: [...view.settled, { kind: 'receipt', key: `notice:${notice.id}`,
        text: notice.detail ?? '本轮无法继续，具体错误暂不可用' }] })
    } else {
      commit(next)
    }
  })

  /**
   * **接回快照到了**——先收着，等记录区铺完再画（收画逻辑在 `shell-connection.ts`）。
   *
   * ⚠️ **断了的那条不算**：`disposed` 之后什么都不做（收摊之后画的每一帧都是白画）。
   */
  options.resumed?.subscribe((_gen, snapshot) => {
    if (disposed) return
    advanceStartup(2) // **预热执行者就位**（快照握手完成＝容器 ready）——启动步骤 2 点亮
    connection.hold(snapshot)
  })
  options.detached?.(() => {
    if (disposed) return
    connection.finishCurrent()
    // 尚未收到服务端接收回执的输入仍是草稿，执行者退出不能把它丢掉。
    const held = view.inputMember === undefined ? lastSubmit : inputContexts.get(undefined)?.lastSubmit
    if (held?.local !== true) settleDraft(held?.ref, true)
  })

  const openMcpPicker = (who: string): void => {
    const catalog = view.mcp
    if (catalog === null) return // 一屏没到手＝不该走到这儿（开抽屉那条路先问后开）

    commit(
      openPicker(view, {
        source: 'mcp',
        selected: 0,
        rows: who === '' ? mcpRows(catalog) : mcpToolRows(catalog, who),
        hint: mcpHint(catalog, who === '' ? undefined : who),
      }),
    )
  }

  /**
   * 重连之后照着新读数重铺（抽屉还开着才动它——收起时就只留那一行回执）。
   *
   * 铺哪一屏由 `mcpServer` 说了算（它就是「这一扇开的是哪一屏」）——转了一圈回来
   * 状态还是同一个，不必从行内容反推（那要靠字面比较，改一句话就静默失配）。
   */
  const refreshMcpPicker = (): void => {
    const catalog = view.mcp
    if (catalog === null || view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'mcp')) return

    const picker = view.dock.picker
    const who = mcpServer
    const rows = who === '' ? mcpRows(catalog) : mcpToolRows(catalog, who)

    if (rows.length === 0) {
      commit(closePicker(view))
      return
    }

    commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...picker,
          rows,
          selected: Math.min(picker.selected, Math.max(0, rows.length - 1)),
          hint: mcpHint(catalog, who === '' ? undefined : who),
        },
      },
    })
  }

  /**
   * **网页服务那一屏**（U94）——未配置 ＋ 合格的 DeepSeek 官方连接。
   *
   * 合格＝`vendor: deepseek` 且没有自定义地址 / 区域（与配置加载同一判据）；
   * 不合格的连接不列出来——选了也保存不了，列出来只会让人对着一条点不中的项发呆。
   */
  const webRows = (): readonly PickerRow[] => {
    const current = view.web?.provider
    const rows: PickerRow[] = [{
      label: '未配置',
      meta: current === undefined ? '当前 · 两项网页工具都不可用' : '清除网页服务引用',
      current: current === undefined,
      value: '',
      oneLine: true,
    }]

    for (const entry of view.models) {
      // 官方区域（`region`）是既有模型连接字段，不在这里额外排除；保存/运行时按解析后的地址判。
      if (entry.vendor !== 'deepseek' || entry.baseURL !== undefined) continue
      rows.push({
        label: entry.name ?? entry.provider,
        meta: current === entry.provider ? `当前 · ${entry.provider}` : entry.provider,
        current: current === entry.provider,
        value: entry.provider,
        oneLine: true,
      })
    }

    return rows
  }

  const openWebPicker = (): void => {
    commit(openPicker(view, {
      source: 'web',
      title: '网页查询与搜索',
      selected: 0,
      rows: webRows(),
      hint: 'Search 只用这条连接；Fetch 另需 Cantrip（在 /model 配置）',
    }))
  }

  const refreshWebPicker = (): void => {
    if (view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'web')) return
    const rows = webRows()
    commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...view.dock.picker,
          rows,
          selected: Math.min(view.dock.picker.selected, Math.max(0, rows.length - 1)),
        },
      },
    })
  }

  const handleClipboardPaste = (): void => {
    if (view.archived || view.dock.kind === 'picker') return
    if (options.pasteClipboardImage === undefined) {
      commit(appendReceipt(view, '当前环境不支持本地剪贴板取图。'))
      return
    }
    void options.pasteClipboardImage().then((result) => {
      if (disposed || view.archived) return
      if (view.dock.kind === 'picker') {
        if (result.ok) {
          showToast('剪贴板里那一张取到了，但这一栏开着没收——收起之后再按一次 ctrl+v。', 'info')
        }
        return
      }
      if (!result.ok) {
        commit(appendReceipt(view, result.reason))
        return
      }
      const { image } = result
      let existingBytes = 0
      for (const ref of view.refs) {
        if (ref.kind === 'image' && ref.data !== undefined) {
          existingBytes += decodeBase64Strict(ref.data)?.byteLength ?? 0
        }
      }
      if (existingBytes + image.bytes > IMAGE_TOTAL_MAX_BYTES) {
        commit(
          appendReceipt(
            view,
            `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再贴。`,
          ),
        )
        return
      }
      const at = caretAt()
      const next = replaceWith(
        view.draft,
        view.refs,
        { from: at, to: at },
        {
          kind: 'image',
          marker: markerOf({ kind: 'image', n: imageNumberOf(image.fingerprint, view.refs) }),
          source: image.label,
          label: image.label,
          name: image.name,
          mime: image.mime,
          fingerprint: image.fingerprint,
          data: image.dataBase64,
        },
        at,
      )
      editAt(next.draft, next.caret, next.refs)
    }, (error) => {
      if (disposed || view.archived) return
      commit(appendReceipt(view, `剪贴板取图失败：${error instanceof Error ? error.message : String(error)}`))
    })
  }

  const handleImageExported = async (
    data: Extract<KernelEvent, { kind: 'image.exported' }>['data'],
  ): Promise<void> => {
    if (data.data === undefined) return
    if (options.saveExportedImage === undefined) {
      commit(appendReceipt(view, '原图没能导出：当前客户端未配置本地保存能力'))
      return
    }
    const bytes = decodeBase64Strict(data.data)
    if (bytes === undefined) {
      commit(appendReceipt(view, '原图没能导出：返回的图片数据不是有效的 base64'))
      return
    }
    try {
      const saved = await options.saveExportedImage({
        name: data.name ?? 'image',
        mime: data.mime ?? 'application/octet-stream',
        bytes,
      })
      if (disposed) return
      commit(
        appendReceipt(
          view,
          saved.ok ? `原图已导出 → ${saved.path}` : `原图没能导出：${saved.reason}`,
        ),
      )
    } catch (error) {
      if (disposed) return
      commit(appendReceipt(view, `原图没能导出：${error instanceof Error ? error.message : String(error)}`))
    }
  }

  const rememberInput = (text: string, refs: readonly DraftRef[], inputRef?: string): void => {
    const firstCleared = history.findIndex(entry => entry.cleared !== undefined)
    history.splice(firstCleared === -1 ? history.length : firstCleared, 0, { text, refs, ...(inputRef === undefined ? {} : { inputRef }) })
    historyAt = -1; browsing = null
  }

  const manageInput = (command: import('@magic/contracts').InputManage):void => send({...command,...(view.inputMember===undefined?{}:{member:view.inputMember})})
  /** **证据路径**（§六 · T3.3）——engine 给的日志路径，按文件名标来源；可复制（终端选择）。 */
  const evidenceLines = (): readonly string[] => {
    if (view.targetContext?.origin.isRemote === true) {
      const location = view.targetContext.origin.dataLocation
      return [
        `证据 · 远端节点（${view.targetContext.origin.nodeName}）：日志位于远端数据目录${location ? `（${location}）` : ''}`,
      ]
    }
    return (options.evidencePaths ?? []).map((path) => {
      const base = path.split('/').pop() ?? path
      const source = base.startsWith('manager') ? '引擎日志' : base.startsWith('executor') ? '执行器日志' : '日志'
      return `证据 · ${source}：${path}`
    })
  }
  const inputStateText = (state: import('@magic/contracts').StoredInput['state']):string => ({pending:'待带入',rejected:'未受理',executing:'执行中',consumed:'待请求带入',included:'已带入实际请求',withdrawn:'已撤回',failed:'受理失败'})[state]
  const openPendingInputs=():void=>{
    const focus=isOverlayRoute(view.dock,'input-pending')?picked(view)?.value:undefined
    const rows=view.pendingInputs.map(one=>collaborationRow(one.ref,one.input.text,`${one.purpose==='next'?'下一件':'当前补充'} · ${one.reason??inputStateText(one.state)}`))
    commit(openPicker(view,{source:'input-pending',title:'输入受理记录',selected:Math.max(0,rows.findIndex(row=>row.value===focus)),rows,hint:'Enter 查看详情 · Esc 返回'}))
  }

  const sendInput = (text: string, refs: readonly DraftRef[], insert?: boolean): ShellEffect => {
    if (!connected) { showToast('Engine 未连接；草稿保留，按 Ctrl+R 重连', 'warn'); return NONE }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      showToast(`远端节点 ${nodeName} ${stateText}；草稿已保留，按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return NONE
    }
    /**
     * 一条消息装不下时**不能静默丢**：发送端会拒发（连接保持），但用户会以为
     * 发出去了、界面停在「提交中」——那仍然是「突然不能用」。保留草稿、说清出口。
     */
    const wireRefs = refs.length === 0 ? undefined : wire(refs)
    const hasInlineImage = wireRefs?.some((ref) => ref.kind === 'image' && ref.data !== undefined) === true
    const budget = (hasInlineImage ? WIRE_IMAGE_MESSAGE_BUDGET_BYTES : WIRE_MESSAGE_BUDGET_BYTES) - 64 * 1024
    const payloadBytes =
      new TextEncoder().encode(text).byteLength +
      (wireRefs === undefined ? 0 : new TextEncoder().encode(JSON.stringify(wireRefs)).byteLength)
    if (payloadBytes > budget) {
      commit({ ...view, flash: '这一句（含附件）太长，单条消息装不下——请拆成几条，或压缩图片后再试' })
      return NONE
    }
    // 咨询子会话只供查看；纠正与补充要给原工作。
    if (currentMember(view)?.agent.purpose === 'consultation') {
      showToast('咨询子会话只供查看；相关纠正请补充给原工作', 'warn')
      return NONE
    }
    submits += 1
    const ref = crypto.randomUUID()
    lastSubmit = { ref, text, refs }
    submittedBatches.set(ref, { history, through: clearedSequence })
    const purpose = view.inputPurpose

    const cleared: ShellView = { ...view, draft: '', caret: 0, refs: [], inputPurpose:'current' }

    imageNames = new Map()
    // 历史记的是**整份草稿**：正文 ＋ 它里面的引用（位置与身份都在，见 `HistoryEntry`）——
    // `↑` 翻回来的是**当时那一句**，接着改、再发一次都不必重选。
    // 每次明确提交都记一次，召回与取消不另记。
    rememberInput(text, refs, ref)

    // **并入才显示**（一期）：提交不再回显——话进队列条（正文本身，贴输入框上沿），
    // 真正并入会话记录（message.user）那一刻才上屏，后面跟模型答复。
    const queuedView: ShellView = { ...cleared, queued: [...view.queued, { ref, text, ...(refs.length === 0 ? {} : { refs }), ...(userImages(refs).length === 0 ? {} : { images: userImages(refs) }) }] }
    draft(queuedView)
    const input = { text, ref, purpose, ...(insert === true ? { insert: true as const } : {}), ...(refs.length === 0 ? {} : { refs: wire(refs) }), ...(view.modelChoice === null ? {} : { model: view.modelChoice }) }
    // 子会话里输入只发给这一条子会话；入口会话默认只给自己（不再广播给成员）。
    const sub = currentMember(view)
    send(view.collaboration?.collaboration === undefined ? { type: 'input.submit', ...input }
      : sub !== undefined ? { type: 'collaboration.input', member: sub.agent.agentId, input }
        : { type: 'collaboration.input', input, ...(view.inputMember === undefined ? {} : { member: view.inputMember }) })

    return NONE
  }

  const attachMaterial = (material: UserImage): void => {
    if (view.archived) return
    const at = Math.max(0, Math.min(view.caret, view.draft.length))

    commit(
      withCompletion({
        ...view,
        ...replaceWith(
          view.draft,
          view.refs,
          { from: at, to: at },
          {
            kind: 'image',
            // 编号按**内容身份**发：同一张图（同一个 blob）放两次拿到同一个号
            marker: markerOf({ kind: 'image', n: imageNumberOf(material.blob, view.refs) }),
            name: material.name,
            mime: material.mime,
            blob: material.blob,
            label: material.label,
            source: material.source,
          },
          view.caret,
        ),
      }),
    )
  }

  const exportMaterial = (material: UserImage): void => {
    send({
      type: 'image.export',
      blob: material.blob,
      name: material.name,
      mime: material.mime,
      ...(view.sessionId === null ? {} : { session: view.sessionId }),
    })
  }

  /**
   * **认下「这一份交出去的东西」的终态**——失败那一条的正文与引用，按 `keepDraft` 处置。
   *
   * 三条分寸：
   * - **只认自己交出去的那一份**（`ref` 对不上、或没有等着认领的＝不是这一次，不动）；
   * - **用户动过草稿就不认**（`edit` 已经把 `lastSubmit` 清了）——那正是「不覆盖后来编辑的新稿」；
   * - **认领一次就清掉**：同一份不会被两条失败各还一遍。
   *
   * 回执（「没送出：…」那一行）由 `reduce` 落——它说的是**这一次交代没出去**。
   * 本函数只管草稿：交出那一份**还在**，但要不要摆回输入行，由产生方说（`keepDraft`）。
   * **不摆回去≠丢掉**——它在 `↑` 历史里（`sendInput` 交出去那一刻就记下了），
   * 用户按 `↑` 照样翻得回来（见 `input.settled.keepDraft` 那条注）。
   */
  const settleDraft = (ref: string | undefined, keepDraft: boolean): void => {
    // 名字避开外面那个 `waiting`（等选择器的意图）——两件不相干的事，别撞名
    for (const [target, context] of inputContexts) {
      const held = context.lastSubmit
      if (held === null || held.ref !== ref) continue
      inputContexts.set(target, { ...context, lastSubmit: null, ...(keepDraft ? { draft: held.text, refs: held.refs, caret: held.text.length } : {}) })
      // **正在看的那一条当场回填**（U60 keepDraft 的当页形态）——只写后台上下文不更新
      // 当前视图，用户看到的就是空输入行，等于丢了稿。（根上下文的键是 null，当前视图是 undefined。）
      if ((target ?? undefined) === (view.inputMember ?? undefined) && keepDraft) {
        commit(withCompletion({ ...view, draft: held.text, caret: held.text.length, refs: held.refs }))
      }
      return
    }
    const held = lastSubmit
    if (held === null || ref === undefined || held.ref !== ref) return

    lastSubmit = null
    if (!keepDraft) return
    // 插入点摆到末尾（那一份交出去时多半已经打完了）；引用原样回到原位
    commit(
      withCompletion({
        ...view,
        draft: held.text,
        caret: held.caret??held.text.length,
        refs: held.refs,
      }),
    )
  }

  // —— 键 ——

  /**
   * **这一轮还在跑吗**（模型在途 / 工具在跑）——**与左下开着哪一屏无关**。
   *
   * 「工具在跑」那一支也认**挂着卡那一笔**：卡占住屏的时候它的行状态照旧是 `running`
   * （`reduceToolResult` 才落地）——「等你」不是「没在跑」，别把它漏出去。
   */
  const working = (): boolean =>
    view.status.state === 'working' ||
    view.status.state === 'retrying' ||
    hasRunningTool(view)

  /** 在途那三档（运行事实里）——`stopped` / `idle` / `unknown` 不算「手上还有事」。 */
  const ACTIVE_RUN_STATES: ReadonlySet<RunRow['state']> = new Set(['running', 'waiting', 'stopping'])

  /** 本窗这条会话、运行事实说的那一格——还没有会话 / 表里没它 ⇒ `undefined`（不编）。 */
  const runStateNow = (): RunRow['state'] | undefined => {
    const id = view.sessionId
    if (id === null) return undefined

    return view.runs.find((one) => one.session === id)?.state
  }

  const inFlight = (): boolean => {

    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (working() || view.compactions.some(one => one.session === view.sessionId && ['pending', 'running'].includes(one.state.state))) return true

    const state = runStateNow()
    return state !== undefined && ACTIVE_RUN_STATES.has(state)
  }

  /** **这项工作**还有没有在跑的运行（入口＋全部成员）——「停止当前工作」入口的判据：
   *  入口轮次已收束而成员仍在跑时，Ctrl+C 仍要给三选——用户要停的是整件工作的所有运行。 */
  const workInFlight = (): boolean => {
    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (inFlight()) return true
    const memberSessions = new Set(view.collaboration?.members.map(one => one.agent.sessionId) ?? [])
    return view.runs.some(one => memberSessions.has(one.session) && ACTIVE_RUN_STATES.has(one.state))
  }

  /** **真有在执行的东西**——`/exit` 那扇门的判据（2026-12-08 裁定）：本轮在跑、有后台命令
   *  在跑、或协作成员还在跑。⚠️ 运行行的 `running` **单独不足为凭**：runs 推送有 ≤100ms
   *  去抖（`RUNS_PUSH_MS`），轮次刚收那一瞬它还是旧值，而状态行已经说了「闲」——那种行
   *  不拦退场；后台命令在不在跑，行上有专门的 `background` 一格，拿它说话。 */
  const workExecuting = (): boolean => {
    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (working()) return true
    const id = view.sessionId
    const row = id === null ? undefined : view.runs.find(one => one.session === id)
    if (row !== undefined && (row.background ?? 0) > 0) return true
    const memberSessions = new Set(view.collaboration?.members.map(one => one.agent.sessionId) ?? [])
    return view.runs.some(one => memberSessions.has(one.session) && ACTIVE_RUN_STATES.has(one.state))
  }

  /** 那道门的钟（`undefined` ＝ 没挂着）。挂上时起、撤下时清——**两处收口见下**。 */
  let exitArmTimer: ReturnType<typeof setTimeout> | undefined

  /** 撤钟——只清定时器，**不动视图**（视图那一半按调用处的情形走）。 */
  const stopExitClock = (): void => {
    if (exitArmTimer === undefined) return

    clearTimeout(exitArmTimer)
    exitArmTimer = undefined
  }

  /**
   * **把那一行撤掉 ＋ 收钟**——「任何别的输入」与「中断那一下」两条路共用这一处。
   *
   * ⚠️ **两件必须一起做**（只撤行、不收钟的话，那支钟到点还会把**后来重新挂上的**那一次
   * 误撤掉：用户会看到「明明刚按过，它却自己没了」）。同理，起钟前也得先清旧的
   * （见 `armExit`），一处挂只留一支钟。
   */
  const disarmExit = (): void => {
    stopExitClock()
    if (view.exitArmed) commit({ ...view, exitArmed: false })
  }

  const armExit = (): void => {
    stopExitClock()
    commit({ ...view, exitArmed: true })
    exitArmTimer = setTimeout(() => {
      exitArmTimer = undefined
      if (!view.exitArmed) return
      commit({ ...view, exitArmed: false })
    }, EXIT_ARM_MS)
    exitArmTimer.unref?.()
  }

  const exitOrInterrupt = (): ShellEffect => {
    // **菜单正中开着**（三选已经摆在那儿）——再按 `ctrl+c` 只**返回**，不隐式执行任何一项
    // （设计明文：「菜单中再按 Ctrl+C 也只返回，不隐式执行任何一项；没有倒计时或自动确认」）。
    if (isOverlayRoute(view.dock, 'task')) {
      closeTaskMenu()
      return NONE
    }

    if (workInFlight()) {
      disarmExit()
      openTaskMenu()
      return NONE
    }

    if (!view.exitArmed) {
      armExit()
      return NONE
    }

    // 第二下（在钟内）——放行。钟随这一下收掉：退出之后它再烧一次只是白叫醒一个没人看的屏。
    stopExitClock()
    return EXIT
  }

  const TASK_ROWS: readonly PickerRow[] = [
    {
      label: '停止当前工作',
      meta: '掐断所有运行（主会话与协作者）；留在 Magic',
      current: false,
      value: 'stop',

      oneLine: true,
    },
    { label: '转到后台', meta: '退出界面，任务继续运行', current: false, value: 'background', oneLine: true },
    { label: '停止并退出', meta: '停止当前工作并退出 Magic', current: false, value: 'stop-exit', oneLine: true },
  ]

  /** 子会话里的标准停止键止于这份委派及其派生闭包；入口会话仍是整件工作。 */
  const taskRowsOf = (): readonly PickerRow[] => currentMember(view) === undefined ? TASK_ROWS : [
    { label: '停止这份委派', meta: '停止该委派及其派生闭包；其他委派保留', current: false, value: 'stop', oneLine: true },
    { label: '转到后台', meta: '退出界面，任务继续运行', current: false, value: 'background', oneLine: true },
    { label: '停止并退出', meta: '停止这份委派并退出 Magic', current: false, value: 'stop-exit', oneLine: true },
  ]
  const taskPickerOf = (asked: boolean, selected = 0): Picker => ({
    source: 'task',
    title: asked ? '当前任务正在等待你' : '当前任务仍在运行',
    rows: taskRowsOf(),
    selected,
  })

  /**
   * **这一屏正开着吗**——`dock` 是唯一真源（`taskMenu` 只是「打开那一刻绑定的是哪条」）。
   */

  const openTaskMenu = (): void => {
    if (isOverlayRoute(view.dock, 'task')) return

    const asked = false
    const row = view.runs.find((one) => one.session === view.sessionId)
    taskMenu = {
      session: view.sessionId,
      taskEntry: view.taskEntry,
      runStartedAt: row?.startedAt ?? null,
      asked,
    }

    if (asked) layers = [...layers, layerNow()]
    else enterLayer()

    commit(openPicker(view, taskPickerOf(asked)))
  }

  const closeTaskMenu = (): void => {
    taskMenu = null
    popLayer()
  }

  /** 重停那一档按角色分流（2026-12-07 裁定）：入口（或普通会话）＝整件工作；成员＝这份委派及其派生闭包。 */
  const heavyScope = (): StopScope => currentMember(view) === undefined ? 'collaboration' : 'delegation'

  const stillBound = (bound: typeof taskMenu): boolean => {
    if (bound === null) return true // 手搭的视图 / 不是从菜单进来的——没绑过，不拦

    if (!workInFlight()) return false
    if (bound.session !== null && view.sessionId !== bound.session) return false
    if (bound.taskEntry !== null && view.taskEntry !== bound.taskEntry) return false

    // **那一代运行换没换**——⚠️ **只在两边都读得到时比**：打开那一刻运行事实还没推到
    // （首条消息刚发出去的那几百毫秒），格子里是 `null`；那一档**不拦**（拿不准的不拦，
    // 真换了那一代，管理者那一头会照实回一句——它才是判「停的是谁」的人）。
    const row = view.runs.find((one) => one.session === view.sessionId)
    if (row === undefined || bound.runStartedAt === null) return true
    return row.startedAt === bound.runStartedAt
  }

  /** 接回固定携带所选父目录，覆盖目标终端的环境；路径沿 POSIX 单引号引用。 */
  const resumeCommandOf = (session: SessionId): string => {
    const instance = `MAGIC_HOME=${shellQuote(dirname(options.magicBase))} `
    if (view.targetContext?.origin.isRemote === true) {
      const nodeId = view.targetContext.origin.nodeId
      const nodeFlag = nodeId === undefined ? '' : `--node ${shellQuote(nodeId)} `
      return `${instance}magic ${nodeFlag}resume ${shellQuote(session)}`
    }
    const workspace = view.catalog.find(one => one.id === session)?.workspace?.[0]
      ?? view.targetContext?.workspace?.[0]
      ?? options.workspaceRoots?.[0]
    const cwd = workspace === undefined ? '' : `cd -- ${shellQuote(workspace)} && `
    return `${cwd}${instance}magic resume ${shellQuote(session)}`
  }

  const taskAction = (value: string): ShellEffect => {
    const bound = taskMenu
    // 无论走哪一支，这一屏都算答完了（下面两支停止的「话」由 `stopped` 那条线说）
    taskMenu = null

    if (!stillBound(bound)) {
      closeTaskMenu()
      if ((value === 'stop-exit' || value === 'background') && isTargetOffline(view)) {
        commit({ ...view, leaving: true })
      }
      return NONE
    }

    if (value === 'stop') {
      closeTaskMenu()
      if (options.stop === undefined) {
        // 没有来路（用例 / 演示）——**如实说**，不留一个按下去没反应的选项
        showToast('这个窗口没有连着运行管理——停不了', 'warn')
        return NONE
      }
      // 会话还没认出来（首条消息刚开张那几百毫秒）：挂上「等」，活跃位一到再停（见 `waitsForSession`）
      if (view.sessionId === null) {
        waitsForSession = heavyScope()
        return NONE
      }
      // **重停**只从这一格（Ctrl+C 三选）到达：入口＝整件工作，成员＝这份委派及派生闭包。
      options.stop(view.sessionId, heavyScope())
      return NONE
    }

    // ② **转到后台**——退出界面，工作照跑。**这一支只改本地视图一格**（见上）。
    //
    //    ⚠️ **离开之前留一条接回入口**（设计明文：「转后台成功离开时，**留一条可复制的
    //    接回入口**（沿用 `magic resume <id>`；按实际配置保留必要启动参数），不追加常驻
    //    状态栏」）。它是**一行记录**（进 scrollback）：这一屏走后内容留在终端里，
    //    用户想接回来时那串命令就在眼前、可以整行复制。
    //    ⚠️ 不关菜单再走：这一屏马上就要没了（`leaving` 一置，`app.ts` 那一处 `useEffect`
    //    当场收摊），先关它只是多画一帧。
    if (value === 'background') {
      if (view.sessionId === null) {
        // **会话还没认出来**：此刻走掉就**留不出一条可复制的接回入口**（设计要的那一条），
        // 而「转到后台了」也是一句没底的话。故**留在界面等**——活跃位一到就照常走
        // （见 `waitsForSession`；它与 `/exit`、「停止任务」共用那一条等待）。
        waitsForSession = 'background'
        return NONE
      }

      leaveForBackground()
      return NONE
    }

    closeTaskMenu()
    return beginExit()
  }

  /**
   * **`/exit`**（2026-12-08 裁定）：本质＝Ctrl+C 那扇门，只少空闲态的双击——敲出这几个字
   * 本身就是显式行为，不需要「再按一次」的武装。
   * - **有活在跑**（眼前这条在跑，或入口闲着而成员在跑）⇒ 与 Ctrl+C 同一门：开「当前任务去向」
   *   三选——停整件／转后台／停止并退出，都从显式选择到达；
   * - **没活在跑** ⇒ 直接走（与双击 Ctrl+C 同路：没有可停的东西，一条停止都不发）。
   */
  const onExitCommand = (): ShellEffect => {
    if (workExecuting()) {
      openTaskMenu()
      return NONE
    }
    return EXIT
  }

  /** 「停止并退出」那一格的执行体（只从三选的显式选择到达）：按角色重停，核销之后才放行。 */
  const beginExit = (): ShellEffect => {
    const target = view.sessionId

    // ① **没有停止的来路**（用例 / 演示：`options.stop` 没接上）：这台外壳背后没有
    //    「服务那一头」，自然也没有可停的运行——直接走，**不留话**（没有发生过
    //    「停掉什么」这件事，印一句「没停成」反倒是在报一件没发生的事）。
    if (options.stop === undefined || isTargetOffline(view)) {
      commit({ ...view, leaving: true })
      return NONE
    }

    if (target === null) {
      if (inFlight()) waitsForSession = 'exit'
      else commit({ ...view, leaving: true })
      return NONE
    }

    stopForExit(target)
    return NONE
  }

  /** 仅断开入口；恢复命令由 runTui 在终端卸载后统一输出。 */
  const leaveForBackground = (): void => {
    commit({ ...view, leaving: true })
  }

  const stopForExit = (target: SessionId): void => {
    // `/exit` 与「停止并退出」都是显式的重动作：按角色停整件／委派闭包（2026-12-07 裁定）。
    exitWait = { session: target, scope: heavyScope() }
    options.stop?.(target, heavyScope())
  }

  let verticalColumn:number|null=null
  /** 统一 question 组件按键路由：`choice-input` 支持回车同意、直接打字提建议、切面板/滚屏不阻塞（`secret-auth` 由 keymap.ts 路由）。 */
  const questionKey = (input: ShellKey): ShellEffect | undefined => {
    const question = view.question
    if (question == null) return undefined
    if (question.kind === 'secret-auth') return undefined
    if (view.dock.kind !== 'input') return undefined
    if (['ctrl+c', 'ctrl+o', 'ctrl+t', 'readerTop', 'voice', 'ctrl+r'].includes(input.kind)) return undefined
    if (input.kind === 'up' || input.kind === 'down') {
      commit({ ...view, question: { ...question, selected: question.selected === 0 ? 1 : 0, note: undefined } })
      return NONE
    }
    if (input.kind === 'char') {
      commit({ ...view, question: { ...question, selected: 1, feedback: question.feedback + input.char, note: undefined } })
      return NONE
    }
    if (input.kind === 'paste') {
      const cleaned = input.text.replace(/[\r\n]+/g, ' ')
      if (cleaned !== '') {
        commit({ ...view, question: { ...question, selected: 1, feedback: question.feedback + cleaned, note: undefined } })
      }
      return NONE
    }
    if (input.kind === 'backspace') {
      const next = [...question.feedback].slice(0, -1).join('')
      commit({ ...view, question: { ...question, feedback: next, note: undefined } })
      return NONE
    }
    if (input.kind === 'escape') {
      if (question.feedback !== '' || question.selected === 1 || question.note !== undefined) {
        commit({ ...view, question: { ...question, selected: 0, feedback: '', note: undefined } })
      }
      return NONE
    }
    if (input.kind === 'enter') {
      const text = question.feedback.trim()
      if (question.selected === 0 && text === '') {
        options.question?.answer({ kind: 'choice-input', requestId: question.requestId, action: 'approve' })
        commit({ ...view, question: null })
        return NONE
      }
      if (text !== '') {
        options.question?.answer({ kind: 'choice-input', requestId: question.requestId, action: 'feedback', text })
        commit({ ...view, question: null })
        return NONE
      }
      commit({ ...view, question: { ...question, note: '请输入调整建议，或按 ↑ 选择同意开始执行' } })
      return NONE
    }
    return NONE
  }

  /**
   * **语音那一路**（U135）——录一句，把文字插到插入点。
   *
   * 它只做三件事：开、收、插。**不接管输入区**：录音期间照旧可以打字、按别的键
   * （语音只是又一个输入源）；Esc 那一支在录音时先归这里。
   *
   * 文字**等同键盘输入**：插在插入点、不自动发送、不碰引用——与手打出来的草稿没有区别，
   * 故上下文装配、输入契约、记录域一个字都不用改。
   */
  let voiceSession: { readonly stop: () => void; readonly cancel: () => void } | null = null
  /** 第几次录音——取消过的那些回调**不再算数**（麦克风那头可能晚一步才回来）。 */
  let voiceRun = 0

  /** 语音失败时那句人话——按助手给的码说清楚下一步，不把「没听见」当成功。 */
  const voiceProblem = (code: string, message?: string): string => {
    switch (code) {
      case 'denied':
        return '还没有麦克风／语音识别的授权：到「系统设置 › 隐私与安全性 › 麦克风（与语音识别）」里给这个终端打开，再轻点右 ⌥。'
      case 'restricted':
        return '这台机器不允许语音识别（受系统限制），语音这一路用不了。'
      case 'auth-timeout':
        return '系统没有回应授权请求（可能弹窗在别的桌面或没点）。授权完再轻点右 ⌥。'
      case 'locale-unavailable':
        return '系统里没有中文（zh-CN）的识别资源，语音这一路用不了。'
      case 'on-device-unavailable':
        return '端侧识别还没就绪：先在「系统设置 › 键盘 › 听写」里装上中文，再来一次。'
      case 'no-input-device':
        return '这台机器上没有可用的麦克风。'
      case 'audio-start':
        return `开不了麦克风：${message ?? '系统没给设备'}`
      default:
        return message === undefined ? `语音这一路没走通（${code}）。` : `语音这一路没走通（${code}）：${message}`
    }
  }

  const toggleVoice = (): ShellEffect => {
    const voice = options.voice
    if (voice === undefined) return NONE
    // 正在等文字：再点也不叠第二次录音。
    if (view.voice?.state === 'transcribing') return NONE
    if (view.voice?.state === 'recording') {
      voiceSession?.stop()
      commit({ ...view, voice: { state: 'transcribing' } })
      return NONE
    }
    if (voiceSession !== null) return NONE
    const run = voiceRun + 1
    voiceRun = run
    const session = voice.start({
      onFinal: (text) => {
        // 取消过的那一次：晚到的结果**丢掉**（它已经不算数了）。
        if (voiceRun !== run) return
        voiceSession = null
        const at = view.caret
        commit({ ...view, draft: view.draft.slice(0, at) + text + view.draft.slice(at), caret: at + text.length, voice: null })
      },
      onError: (code, message) => {
        if (voiceRun !== run) return
        voiceSession = null
        commit(noteResult({ ...view, voice: null }, voiceProblem(code, message)))
      },
    })
    voiceSession = session
    commit({ ...view, voice: { state: 'recording' } })
    return NONE
  }

  const handleOverlayAction = (action: NonNullable<ReturnType<typeof routeOverlayKey>>, overlay: ReturnType<typeof resolveActiveOverlay>): ShellEffect => {
    switch (action.type) {
      case 'secret.char':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword += action.char
          commit({ ...view, question: { ...overlay.question, masked: sudoPassword.length, error: undefined } })
        }
        return NONE
      case 'secret.backspace':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword = [...sudoPassword].slice(0, -1).join('')
          commit({ ...view, question: { ...overlay.question, masked: sudoPassword.length, error: undefined } })
        }
        return NONE
      case 'secret.submit':
        if (overlay?.kind === 'secret-auth') {
          const secret = sudoPassword
          sudoPassword = ''
          options.question?.answer({ kind: 'secret-auth', requestId: overlay.question.requestId, secret })
          commit({ ...view, question: { ...overlay.question, masked: 0, busy: true, error: undefined } })
        }
        return NONE
      case 'secret.cancel':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword = ''
          options.question?.answer({ kind: 'secret-auth', requestId: overlay.question.requestId, cancelled: true })
          commit({ ...view, question: null })
        }
        return NONE
      case 'prompt.key':
        prompt.key(action.key)
        return NONE
      case 'loading.cancel':
        waiting = null
        models.cancelOpen()
        commit({ ...view, loading: null })
        return NONE
      case 'task.close':
        closeTaskMenu()
        return NONE
      case 'task.quickPick': {
        const row = view.dock.kind === 'picker' ? view.dock.picker.rows[action.index] : undefined
        return row !== undefined ? taskAction(row.value) : NONE
      }
      case 'model.manage': {
        if (isTargetOffline(view)) {
          const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
          const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
          showToast(`远端节点 ${nodeName} ${stateText}，无法打开模型管理；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
          return NONE
        }
        enterLayer()
        waiting = null
        const cmd = models.request('manage')
        commit({ ...view, loading: { command: '/model', label: 'Loading providers…' } })
        send(cmd)
        return NONE
      }
      case 'overlay.pop':
        popLayer()
        return NONE
      case 'picker.move': {
        const moved = movePicker(view, action.delta)
        commit(moved.dock.kind === 'picker' ? { ...moved, dock: { kind: 'picker', picker: { ...moved.dock.picker, detailTop: 0 } } } : moved)
        return NONE
      }
      case 'picker.confirm':
        return submit()
      case 'noop':
        return NONE
    }
  }

  const key = (input: ShellKey): ShellEffect => {
    lastPassiveResetContext = undefined
    // 诊断（MAGIC_STDIN_TRACE=<file>）：记录 shell 收到的每个键——定位「harness 写了、
    // 屏上却没有」的丢失环节（PTY→ink 解码→这里）。被动旁听，不改变任何状态。
    if (process.env['MAGIC_STDIN_TRACE'] !== undefined) {
      try { appendFileSync(process.env['MAGIC_STDIN_TRACE'], `key ${JSON.stringify(input)} @${(Bun.nanoseconds() / 1e6).toFixed(0)}ms\n`) } catch {}
    }
    const activeOverlay = resolveActiveOverlay(view)
    if (activeOverlay?.kind === 'secret-auth') {
      const secretAction = routeOverlayKey(input, activeOverlay)
      if (secretAction !== null) return handleOverlayAction(secretAction, activeOverlay)
    }
    const q = questionKey(input)
    if (q !== undefined) return q
    if(input.kind!=='up'&&input.kind!=='down')verticalColumn=null
    if (disposed) return NONE
    // **语音那一路**（U135）——放在最前面：它是「又一个输入源」，不该被下面
    // 「已归档 / 选择器 / 断线」那些分流吞掉（那些是**提交**那一步的规矩，不是打字的规矩）。
    if (input.kind === 'voice') return toggleVoice()
    // 录音中按 Esc＝**取消这一次**（不写草稿），不打断运行中的工作。
    if (input.kind === 'escape' && view.voice?.state === 'recording') {
      voiceSession?.cancel()
      voiceSession = null
      voiceRun += 1
      commit({ ...view, voice: null })
      return NONE
    }
    if (input.kind === 'ctrl+r') { managementPending = null; return connection.reconnect() }
    if (managementPending !== null && input.kind !== 'ctrl+c') return NONE
    if (input.kind === 'enter' && isOverlayRoute(view.dock, 'session') && view.flash?.endsWith(' · Enter 重试')) { directory.query(); return NONE }
    if (input.kind === 'ctrl+g') {
      if (isOverlayRoute(view.dock, 'session')) {
        const row = picked(view); if (row !== undefined) showSessionActions(row.value)
      } else if (view.archived && view.dock.kind === 'input' && view.sessionId !== null) showSessionActions(view.sessionId)
      return NONE
    }
    if (view.archived && view.dock.kind === 'input') {
      if (input.kind === 'char' && input.char.startsWith('/')) {
        prompt.open({ label: '只读会话命令', secret: false, value: input.char, caret: input.char.length, placeholder: '/resume · /target',
          submit: value => {
            const trimmed = value.trim()
            const word = trimmed.split(/\s+/)[0] ?? ''
            if (trimmed === '/target' || trimmed.startsWith('/target ')) {
              const arg = trimmed === '/target' ? '' : trimmed.slice('/target'.length).trim()
              prompt.close()
              commit(targetCtl.handleSlash(view, arg))
              return null
            }
            if (trimmed === '/cluster' || trimmed.startsWith('/cluster ')) {
              const arg = trimmed === '/cluster' ? '' : trimmed.slice('/cluster'.length).trim()
              prompt.close()
              commit(clusterCtl.handleSlash(view, arg))
              return null
            }
            if (trimmed === '/connect') {
              prompt.close()
              connection.reconnect()
              return null
            }
            if (trimmed === '/help') {
              prompt.close()
              commit(appendOutput(view, HELP_TITLE, HELP_LINES))
              return null
            }
            if (trimmed === '/status') {
              prompt.close()
              commit(openPicker(view, {
                source: 'status',
                title: '状态',
                selected: 0,
                rows: statusRows(view, activeWorkspaceRoots()),
                hint: 'Esc 返回',
              }))
              return null
            }
            if (trimmed === '/exit') {
              prompt.close()
              if (workExecuting()) openTaskMenu()
              else commit({ ...view, leaving: true })
              return null
            }
            if (isTargetOffline(view) && trimmed.startsWith('/')) {
              const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
              const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
              showToast(`远端节点 ${nodeName} ${stateText}，无法执行 ${word}；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
              return null
            }
            if (trimmed === '/memory' || trimmed.startsWith('/memory ')) { prompt.clear(); memory.open(); return null }
            if (trimmed === '/resume') { models.cancelOpen(); waiting = 'session'; directory.ordinary(); return { type: 'session.list', archived: false } }
            return null
          } })
        return NONE
      }
      if (!['ctrl+c', 'ctrl+o', 'escape', 'ctrl+t'].includes(input.kind)) {
        showToast('已归档，草稿保留——Ctrl+G 查看草稿或恢复', 'warn'); return NONE
      }
    }
    if (input.kind === 'enter' && view.dock.kind === 'input' && view.draft.trim() === '/connect') {
      commit({ ...view, draft: '', caret: 0, refs: [], completion: null })
      return connection.reconnect()
    }
    if (!connected && input.kind === 'enter' && view.dock.kind === 'input' && !view.draft.trim().startsWith('/')) {
      if (options.settingsOnly === true) commit(noteResult(view, '本地设置不发送任务，草稿已保留；退出后运行 magic 开始工作。'))
      else commit({ ...view, toast: { message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连', tone: 'warn' } })
      return NONE
    }

    if (input.kind !== 'ctrl+c') disarmExit()
    if (input.kind === 'escape' && collaborationQuery !== null) {
      collaborationQuery = null
      collapseDock()
      return NONE
    }
    if (input.kind === 'pickerDetailTop') {
      if (view.dock.kind === 'picker') commit({...view, dock:{kind:'picker',picker:{...view.dock.picker,detailTop:input.top}}})
      return NONE
    }
    if (input.kind === 'readerTop') {
      if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined) {
        const picker = view.dock.picker
        commit({ ...view, dock: { kind: 'picker', picker: { ...picker, reader: { ...picker.reader!, top: Math.max(0, input.top) } } } })
      }
      return NONE
    }
    if (view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'session-history') && input.kind === 'enter' && view.flash !== null) {
      const session = view.dock.picker.reader!.key.slice('session:'.length)
      preview = { session, entries: [] }; commit({ ...view, flash: null }); send({ type: 'history.read', session }); return NONE
    }
    if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined
      && !['left', 'escape', 'ctrl+c', 'ctrl+o', 'tab'].includes(input.kind)) return NONE

    if (view.dock.kind === 'picker' && overlayCapabilitiesOf(view.dock).filterable) {
      const picker=view.dock.picker, route=activeOverlayRoute(view.dock), query=picker.filter??''
      const caret=picker.filterCaret??query.length
      if(input.kind==='left'||input.kind==='right'){
        const at=input.kind==='left'?stepLeft(query,caret):stepRight(query,caret)
        commit({...view,...(route==='paths'&&picker.anchor!==undefined?{caret:picker.anchor.start+1+at}:{}),dock:{kind:'picker',picker:{...picker,filterCaret:at}}})
        return NONE
      }
      if (input.kind === 'backspace' && route === 'paths' && query === '' && caret === 0) { popLayer(); return NONE }
      if (route === 'config' && input.kind === 'char' && input.char === ' ' && query === '') {
        const selectedVal = picked(view)?.value
        if (selectedVal !== undefined && CONFIG_SPACE_TOGGLES.has(selectedVal)) {
          configCtl.selectConfigRow(selectedVal)
          return NONE
        }
      }
      if(['char','paste','backspace','delete'].includes(input.kind)){
        const from=input.kind==='backspace'?stepLeft(query,caret):caret
        const to=input.kind==='delete'?stepRight(query,caret):caret
        const text=input.kind==='char'?input.char:input.kind==='paste'?sanitizeForDisplay(input.text):''
        const next=query.slice(0,from)+text+query.slice(to), at=from+text.length
        dispatchByOverlayRoute(route, {
          paths: () => {
            if (picker.anchor === undefined) return
            const anchor = picker.anchor, start = anchor.start + 1
            editAt(view.draft.slice(0, start) + next + view.draft.slice(anchor.end), start + at, insertText(removeRange(view.refs, start, anchor.end), start, next.length))
            if (isTargetOffline(view)) {
              commit(closePicker(view))
              return
            }
            pathsSkills.reopenPaths({ start: anchor.start, end: start + next.length }, next)
            pathsSkills.askPaths(next)
          },
          skills: () => pathsSkills.openSkillsPicker(next, picker.anchor ?? { start: 0, end: 0 }),
          session: () => { directory.filter(next) },
          memory: () => { memory.filter(next) },
          config: () => { configCtl.setQuery(next) },
        })
        if(view.dock.kind==='picker')commit({...view,dock:{kind:'picker',picker:{...view.dock.picker,filterCaret:at}}})
        return NONE
      }
    }

    const overlayAfterReader = resolveActiveOverlay(view)
    const overlayAction = routeOverlayKey(input, overlayAfterReader)
    if (overlayAction !== null) return handleOverlayAction(overlayAction, overlayAfterReader)

    // 纯列表左键返回；查询和本地字段优先处理光标移动。
    if (input.kind === 'left' && overlayCapabilitiesOf(view.dock).leftNavigatesBack) {
      popLayer()
      return NONE
    }

    if (view.dock.kind === 'prompt' && input.kind !== 'ctrl+c') { prompt.key(input); return NONE }

    const globalAction = routeGlobalShortcut(input, view.dock.kind !== 'input')
    if (globalAction !== null) {
      switch (globalAction.type) {
        case 'open.transcript':
          return OPEN_SCREEN
        case 'toggle.plan':
          if (!hasPlan(view)) return NONE
          commit({ ...view, planCollapsed: !view.planCollapsed })
          return NONE
        case 'submit.alternate':
          return submit(true)
        case 'recall.queued': {
          if (view.queued.length === 0) return NONE
          const text = view.queued.map(one => one.text).join('\n\n')
          let cursor = view.draft.length === 0 ? 0 : view.draft.length + 2
          const restoredRefs: DraftRef[] = []
          for (const item of view.queued) {
            const row = view.pendingInputs.find(one => one.ref === item.ref)
            const sourceRefs = row?.input.refs !== undefined ? draftRefsFromWire(row.input.refs) : (item.refs ?? [])
            for (const ref of sourceRefs) {
              restoredRefs.push({ ...ref, start: ref.start + cursor, end: ref.end + cursor })
            }
            if (row !== undefined && (row.state === 'pending' || row.state === 'executing')) {
              send({ type: 'input.manage', action: 'withdraw', ref: item.ref, revision: row.revision })
            }
            cursor += item.text.length + 2
          }
          commit(withCompletion({
            ...view,
            queued: [],
            draft: view.draft === '' ? text : `${view.draft}\n\n${text}`,
            caret: view.draft === '' ? text.length : view.caret,
            refs: [...view.refs, ...restoredRefs],
          }))
          return NONE
        }
        case 'reconnect':
          break
      }
    }

    switch (input.kind) {
      case 'ctrl+c':
        if (view.dock.kind === 'input' && editingPending === null && (view.draft.length > 0 || view.refs.length > 0)) {
          if (historyAt === -1 || history[historyAt]?.cleared === undefined) {
            history.push({ text: view.draft, refs: view.refs, caret: view.caret, cleared: ++clearedSequence })
          }
          disarmExit()
          imageNames = new Map()
          edit({ ...view, draft: '', caret: 0, refs: [], completion: null })
          return NONE
        }
        return exitOrInterrupt()

      case 'ctrl+p':
      case 'ctrl+n':
        if (view.dock.kind === 'input') recallHistory(input.kind === 'ctrl+p' ? -1 : 1)
        return NONE

      case 'alt+enter':
      case 'alt+up':
      case 'ctrl+o':
      case 'ctrl+t':
        return NONE

      case 'paste':
        // 抽屉开着时粘贴一律不收：`@` 那一栏的查询与草稿是**同一段文字**（见 `typePath`），
        // 从旁路插一刀会让锚点与正文对不上；其余抽屉更是接管着输入（打进去的字一律吞掉）。
        if (view.dock.kind === 'picker') return NONE
        // **原文照收**：粘贴进来的那一串一个字不改（Tab、多行都留着——它们是正文）
        insertAt(input.text)
        return NONE

      case 'ctrl+v':
        if (view.dock.kind === 'picker') return NONE
        handleClipboardPaste()
        return NONE

      case 'escape':
        if(editingPending!==null){const pending=editingPending;editingPending=null;restoreLayer(pending.back);return NONE}
        if (view.dock.kind === 'picker') {

          if (isOverlayRoute(view.dock, 'task')) {
            closeTaskMenu()
            return NONE
          }
          popLayer()
          return NONE
        }
        // 本地小输入开着时到不了这一支（上面那道门把它交给 `askKey`，它认 `esc`＝`closeAsk`）
        if (view.dock.kind === 'prompt') return NONE
        // 候选开着 ⇒ 先**收起候选**（原型：`esc` 收起；草稿留着）
        if (view.completion !== null) return (commit({ ...view, completion: null }), NONE)
        // **Esc＝轻停**（2026-12-07 裁定）：立即停当前会话的在跑行为，与协作里的其他
        // worker 无关；「停整件」是重停，只从 Ctrl+C 三选的显式选择到达。
        if (!isTargetOffline(view) && inFlight()) {
          if (options.stop === undefined) return NONE
          if (view.sessionId === null) { waitsForSession = 'run'; return NONE }
          options.stop(view.sessionId, 'run')
          return NONE
        }
        return NONE

      case 'up':
      case 'down': {
        const delta = input.kind === 'up' ? -1 : 1
        if (view.dock.kind === 'picker') {
          const moved = movePicker(view, delta)
          commit(moved.dock.kind === 'picker' ? {...moved,dock:{kind:'picker',picker:{...moved.dock.picker,detailTop:0}}} : moved)
          return NONE
        }
        // 候选开着 ⇒ 在候选里选（原型 · 场景 11）；否则才是输入历史
        if (view.completion !== null) {
          commit(moveCompletion(view, delta))
          return NONE
        }
        if (historyAt !== -1) { recallHistory(delta); return NONE }
        const columns = input.columns ?? 160
        const layout = composerLayout(view.draft, view.caret, columns)
        if (layout.rows.length > 1) {
          const row = layout.caretRow ?? 0
          const target = Math.max(0, Math.min(layout.rows.length - 1, row + delta))
          if (target === row) return NONE
          verticalColumn??=layout.caretCol
          const points=[0,...Array.from(new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(view.draft),one=>one.index+one.segment.length)].filter(at=>!view.refs.some(ref=>ref.start<at&&at<ref.end))
          const geometry=new Map<number,ReturnType<typeof composerLayout>>()
          const at=(index:number)=>{let found=geometry.get(index);if(found===undefined){found=composerLayout(view.draft,points[index]!,columns);geometry.set(index,found)}return found}
          const lower=(pred:(index:number)=>boolean,from=0,to=points.length)=>{while(from<to){const mid=Math.floor((from+to)/2);if(pred(mid))to=mid;else from=mid+1}return from}
          const start=lower(index=>(at(index).caretRow??0)>=target)
          const end=lower(index=>(at(index).caretRow??0)>target,start)
          const near=lower(index=>at(index).caretCol>=verticalColumn!,start,end)
          const choices=[near-1,near].filter(index=>index>=start&&index<end)
          const best=choices.sort((a,b)=>Math.abs(at(a).caretCol-verticalColumn!)-Math.abs(at(b).caretCol-verticalColumn!))[0]
          if(best!==undefined)commit({...view,caret:points[best]!})
        } else recallHistory(delta)
        return NONE
      }

      case 'shift+tab':
        if (workPanel.switchPs()) return NONE
        if (isOverlayRoute(view.dock, 'session')) {
          directory.toggleArchived()
        }
        return NONE
      case 'tab':
        if (workPanel.switchPs()) return NONE
        if (view.dock.kind === 'input' && historyAt !== -1) { historyAt = -1; browsing = null; draft(view); if (view.completion !== null) return NONE }
        // `Tab` 补全（原型 · 场景 11）；没有候选时什么也不做（Tab 不当正文）
        if (view.dock.kind === 'picker') {
          // 路径那一栏里 `Tab` ＝ **把选中的那一条补进查询**（目录则再往里看一层）
          if (isOverlayRoute(view.dock, 'paths')) pathsSkills.tabPath()

          if (isOverlayRoute(view.dock, 'session')) {
            directory.toggleScope()
          }
          return NONE
        }
        if (view.completion !== null) pickCompletion()
        else if (view.collaboration?.collaboration !== undefined || view.background !== undefined) workPanel.readCollaboration()
        return NONE

      case 'ctrl+x':
        return askStop('run')

      case 'ctrl+w':
        return askStop('turn')

      case 'enter': {
        const bare = view.draft.trim()
        const pickedRow = view.completion?.candidates[view.completion.selected]
        const isCommand = pickedRow !== undefined && COMMANDS.some((command) => command.name === pickedRow.name)
        const bareCommand = COMMANDS.some((command) => command.name === bare)
        if (bare === '/' && isCommand && pickedRow !== undefined && !ARG_REQUIRED_OR_DESTRUCTIVE.has(pickedRow.name)) {
          pickCompletion()
          return submit()
        }
        if (isCommand && !/\s/.test(bare) && !bareCommand && pickedRow !== undefined && pickedRow.name.startsWith(bare)) {
          pickCompletion()
          return NONE
        }
        return submit()
      }

      case 'left':
        // 明确移动插入点后退出历史浏览，回到文字编辑。
        // 插入点挨着一处引用时**整处跨过去**（引用是一个编辑单位，见 `inline.ts`）。
        historyAt = -1; browsing = null
        draft({ ...view, caret: stepLeftOver(view.refs, view.draft, caretAt()) })
        return NONE

      case 'right':
        if (view.dock.kind === 'picker') {
          if (isOverlayRoute(view.dock, 'session') && picked(view)?.value === view.sessionId) { workPanel.readCollaboration(); return NONE }

          if (isOverlayRoute(view.dock, 'model') && models.snapshot().modelScope !== 'session') {
            const pick = picked(view)?.pick

            if (pick !== undefined) {
              enterLayer()
              models.openDetail(pick)
            }
          }
          return NONE
        }
        historyAt = -1; browsing = null
        draft({ ...view, caret: stepRightOver(view.refs, view.draft, caretAt()) })
        return NONE

      case 'lineStart':
      case 'lineEnd': {
        if (view.dock.kind === 'picker') return NONE

        const [start, end] = lineSpan(view.draft, caretAt())
        historyAt = -1; browsing = null
        draft({ ...view, caret: input.kind === 'lineStart' ? start : end })
        return NONE
      }

      case 'backspace':
        if (view.dock.kind === 'picker') return NONE
        const erase = backspaceRange(view.refs, view.draft, caretAt())
        eraseAt(erase.from, erase.to)
        return NONE

      // 前向删除（`delete` 键）——删插入点右边那一个单位（引用整个走）
      case 'delete':
        if (view.dock.kind === 'picker') return NONE
        const gone = deleteRange(view.refs, view.draft, caretAt())
        eraseAt(gone.from, gone.to)
        return NONE

      case 'char':
        if (view.dock.kind === 'picker') return NONE
        const previous=layerNow()
        insertAt(input.char)
        // `@` 在**词边界**上 ⇒ 开路径候选（邮箱那种紧挨着字的 `@` 不触发；
        // 前面带反斜杠的转义 `@` 也不触发——它只想打一个 `@`）
        if (input.char === '@' && opensPath(view.draft, caretAt()) && !isTargetOffline(view)) { layers=[...layers,previous]; pathsSkills.openPathsAt() }
        return NONE

      // `shift+回车`——**换行**（原型 · 键盘）。接管期间同其余键：不静默吞，说一句。
      case 'newline':
        if (view.dock.kind === 'picker') return NONE
        insertAt('\n')
        return NONE

      case 'other':
        return NONE
    }
  }

  /** 回车——接管 / 选择器 / 输入三种归处。 */
  /**
   * 提交（一期 · 双模式）：`enter` 走配置的缺省方式（`inputMode`，缺省队列按序），
   * `option+回车` 走另一种。`insert` 的消费点唯一（下一请求边界），已派发工具不拦截。
   */
  const submit = (viaOption?: boolean): ShellEffect => {
    // **启动中不收**（技术方案 · 装配视图第 5 步：以 `boot` 完成为界）——草稿留着
    if (!ready) return bootRefusal()
    // 双模式（一期）：回车＝配置的缺省方式；option+回车＝另一种。
    const insert = viaOption === true ? inputMode !== 'insert' : inputMode === 'insert'
    if (view.archived && view.dock.kind === 'input') { showToast('会话已归档，Ctrl+G 恢复', 'warn'); return NONE }
    // 本地小输入开着 ⇒ 回车是**把它交出去**（不是发交代——那一路归 `input.submit`）
    if (view.dock.kind === 'prompt') { prompt.submit(); return NONE }

    if (view.dock.kind === 'picker') {
      const picker = view.dock.picker
      const row = picked(view)
      if (row === undefined) return NONE

      const handled = dispatchByOverlayRoute<ShellEffect>(activeOverlayRoute(view.dock), {
        'compact-status': () => {
          if (row.value === 'back') popLayer()
          else {
            const index = row.value.indexOf(':'), requestId = row.value.slice(index + 1)
            const target = view.compactions.find(one => one.session === view.sessionId && one.state.requestId === requestId)
            if (target) send({ type: row.value.startsWith('cancel:') ? 'compact.cancel' : 'compact.query', session: target.session, requestId })
          }
          return NONE
        },
        memory: () => { memory.select(row.value); return NONE },
        background: () => { workPanel.selectBackgroundRow(row.value); return NONE },
        'background-detail': () => { workPanel.selectBackgroundDetailRow(row.value); return NONE },
        'session-actions': () => {
          if (sessionTarget === undefined) return NONE
          if (row.value === 'history') showSessionHistory(sessionTarget)
          else if (row.value === 'archive' || row.value === 'restore') manageSession(row.value === 'archive' ? 'session.archive' : 'session.restore')
          else if (row.value === 'rename') {
            const session = sessionTarget, title = nameOfSession(session)
            enterLayer()
            prompt.open({ label: '会话名称', secret: false, value: title, caret: title.length, placeholder: '名称', submit: value => ({ type: 'session.rename', session, title: value.trim() }) })
          } else if (row.value === 'draft') {
            workPanel.openRecords(`draft:${sessionTarget}`, '原草稿 · 只读，可用终端选择复制', [{ kind: 'user', key: `draft:${sessionTarget}`, text: view.draft, echoed: true, images: userImages(view.refs) }])
          } else if (row.value === 'sessions') {
            if (isTargetOffline(view)) {
              const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
              const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
              showToast(`远端节点 ${nodeName} ${stateText}，无法刷新会话列表；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
              return NONE
            }
            popLayer(); models.cancelOpen(); waiting = 'session'; send({ type: 'session.list', archived: false })
          }
          else if (row.value === 'stop') {
            if (options.stop === undefined) { showToast('这个窗口没有连着运行管理——停不了', 'warn'); return NONE }
            if (isTargetOffline(view)) {
              const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
              const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
              showToast(`远端节点 ${nodeName} ${stateText}，无法发送停止请求；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
              return NONE
            }
            options.stop(sessionTarget, 'run')
            popLayer()
            return NONE
          }
          else if (row.value === 'reopen') {
            if (isTargetOffline(view)) {
              const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
              const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
              showToast(`远端节点 ${nodeName} ${stateText}，无法接回远端会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
              return NONE
            }
            workPanel.openSession(sessionTarget, nameOfSession(sessionTarget)); return NONE
          }
          else if (row.value.startsWith('receive:') || row.value.startsWith('abandon:')) {
            const [kind, raw] = row.value.split(':')
            send({ type: kind === 'receive' ? 'collaboration.receive' : 'collaboration.abandon', requestId: crypto.randomUUID(), delegation: Number(raw) })
            popLayer()
            return NONE
          }
          else if (row.value === 'confirm-stop') {
            const target = sessionTarget
            enterLayer()
            prompt.open({
              label: '强制确认已停：若执行器仍活，确认后仍可能有副作用',
              secret: false, value: '', caret: 0, placeholder: '回车确认 · Esc 取消',
              submit: () => { options.confirmStop?.(target); prompt.clear(); popLayer(); popLayer(); return null },
            })
            return NONE
          }
          return NONE
        },
        'input-purpose': () => {
          if (row.value === 'pending') {
            manageInput({ type: 'input.manage', action: 'list' })
            enterLayer(); openPendingInputs()
          } else { const purpose = row.value === 'next' ? 'next' : 'current'; popLayer(); commit({ ...view, inputPurpose: purpose }) }
          return NONE
        },
        'input-pending': () => {
          const input = view.pendingInputs.find(one => one.ref === row.value)
          if (input === undefined) return NONE
          enterLayer()
          const actionRows = input.state === 'pending'
            ? [collaborationRow(`edit:${input.ref}`, '编辑未消费输入'), collaborationRow(`withdraw:${input.ref}`, '撤回未消费输入'), collaborationRow(`continue:${input.ref}`, '明确继续这条输入')]
            : input.state === 'failed'
              ? [input.failedFrom === 'executing'
                ? collaborationRow(`retry:${input.ref}`, '重新执行', '可能重复之前的副作用')
                : collaborationRow(`retry:${input.ref}`, '重试', '副作用未发生，安全')]
              : input.state === 'rejected'
                ? [input.rejectedKind === 'archived'
                  ? collaborationRow(`recover-retry:${input.ref}`, '恢复并重发', '先恢复会话，再重发这一条')
                  : collaborationRow(`retry:${input.ref}`, input.rejectedKind === 'closing' ? '稍后重发' : '重发', '原稿逐字保留，无需复制粘贴')]
                : []
          commit(openPicker(view, { source: 'input-detail', title: input.purpose === 'current' ? '当前补充' : '下一件', selected: 0, detail: [`状态：${input.reason ?? inputStateText(input.state)}`, input.input.text, ...(input.state === 'failed' ? evidenceLines() : [])], rows: [collaborationRow('back', '返回'), ...actionRows], hint: '↑↓ 选择 · Enter 执行 · Esc 返回' }))
          return NONE
        },
        'input-detail': () => {
          if (row.value === 'back') { popLayer(); return NONE }
          const [action, ref] = row.value.split(':')
          const input = view.pendingInputs.find(one => one.ref === ref)
          if (input === undefined) return NONE
          if (action === 'edit') {
            editingPending = { ref: input.ref, revision: input.revision, back: layerNow(), purpose: input.purpose }
            commit({ ...closePicker(view), draft: input.input.text, caret: input.input.text.length, refs: (input.input.refs ?? []).map(({ at, ...ref }) => ({ ...ref, start: at, end: at + ref.marker.length })) })
          } else if (action === 'withdraw' || action === 'continue' || action === 'retry') {
            manageInput({ type: 'input.manage', action, ref: input.ref, revision: input.revision }); popLayer()
          } else if (action === 'recover-retry') {
            send({ type: 'session.restore', session: view.sessionId ?? '' })
            manageInput({ type: 'input.manage', action: 'retry', ref: input.ref, revision: input.revision })
            popLayer()
          }
          return NONE
        },
        collaboration: () => { workPanel.collaborationAction(row); return NONE },
        task: () => taskAction(row.value),
        config: () => { configCtl.selectConfigRow(row.value); return NONE },
        statusline: () => { configCtl.toggleStatusLine(row.value); return NONE },
        session: () => {
          if (isTargetOffline(view)) {
            const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
            const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
            showToast(`远端节点 ${nodeName} ${stateText}，无法打开远端会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
            return NONE
          }
          if (directory.archived) { showSessionHistory(row.value); return NONE }
          if (row.value === view.sessionId) {
            showToast(`已切到 ${nameOfSession(row.value)}`, 'info')
            return NONE
          }
          turn = { kind: 'open', label: row.label }
          send({ type: 'session.open', session: row.value })
          commit(closePicker(view))
          return NONE
        },
        'paths-info': () => { popLayer(); return NONE },
        worktree: () => {
          const copying = options.copyText?.(row.value) ?? Promise.reject(new Error('Clipboard unavailable'))
          void copying.then(
            () => { if (!disposed) showToast(`Copied worktree path: ${row.value}`, 'ok') },
            (error) => { if (!disposed) showToast(`Copy failed: ${String(error)}`, 'danger') },
          )
          return NONE
        },
        paths: () => { pathsSkills.pickPath(); return NONE },
        skills: () => {
          const chosen = view.skills?.skills.find((one) => one.path === row.value)
          if (chosen === undefined) return (commit(closePicker(view)), NONE)
          pathsSkills.bindSkill(chosen, picker.anchor ?? { start: 0, end: 0 })
          return NONE
        },
        mcp: () => NONE,
        web: () => {
          send({ type: 'web.configure', provider: row.value === '' ? null : row.value })
          return NONE
        },
        cluster: () => {
          clusterCtl.selectRow(row.value)
          return NONE
        },
        'cluster-peer': () => {
          clusterCtl.selectRow(row.value)
          return NONE
        },
        'target-node': () => {
          targetCtl.selectRow(row.value)
          return NONE
        },
        'target-workspace': () => {
          targetCtl.selectRow(row.value)
          return NONE
        },
      })
      if (handled !== undefined) return handled

      if (models.select(row)) return NONE

      return NONE // 认不出的来路（不该走到这儿）——**什么都不做**，不拿它当换模型
    }

    const text = view.draft
    if(editingPending!==null){const pending=editingPending;editingPending=null;manageInput({type:'input.manage',action:'edit',ref:pending.ref,revision:pending.revision,input:{text,refs:wire(view.refs),purpose:pending.purpose}});restoreLayer(pending.back);return NONE}
    if (text.trim() === '') return NONE
    const placed = view.refs

    // **只有技能引用、一个字都没有** ⇒ 这一条按不下去（见 `submittable`）。
    // 出声说一句，不静默吞——「按了没反应」是最难查的那种。
    if (!submittable(view.draft, view.refs)) {
      showToast('这一句只有一处技能引用——补上要它做什么，再回车发送。', 'warn')
      return NONE
    }

    const trimmedText = text.trim()

    if (trimmedText.startsWith('/compact ') || trimmedText === '/compact') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        showToast(`远端节点 ${nodeName} ${stateText}，无法执行 /compact；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      if (view.sessionId === null) { showToast(`你想让我们在 ${workspaceName(view)} 中处理些什么？`, 'info'); return NONE }
      if (!connected) { commit(noteResult(view, '连接已断开；命令保留，重连后先查询原请求。')); return NONE }
      const bare = trimmedText === '/compact'
      // 重发**同一条文本**＝查询原请求（既有语义）。
      const previous = [...compactDrafts].find(([, one]) => one.session === view.sessionId && one.text === text)
      if (previous) { send({ type: 'compact.query', session: previous[1].session, requestId: previous[0] }); return NONE }
      // 裸 `/compact`＝**有账看账**（本会话有压缩请求记录就给管理屏：查询/取消；进行中的
      // 尤其不该叠发——内核只会拒第二个）；无账才发起一次无重点压缩。带参照旧＝新请求。
      if (bare && view.compactions.some(one => one.session === view.sessionId)) {
        draft({ ...view, draft: '', refs: [], caret: 0, completion: null })
        showCompactions(); return NONE
      }
      const requestId = crypto.randomUUID(), session = view.sessionId, focus = trimmedText.slice('/compact'.length).trim()
      compactDrafts.set(requestId, { session, text, refs: placed, caret: view.caret })
      commit({ ...view, compactions: [...view.compactions, { session, at: Date.now(), state: { requestId, trigger: 'slash', focus, state: 'unknown' } }], flash: '正在提交本次压缩请求…' })
      send({ type: 'compact.request', session, requestId, ...(focus ? { focus } : {}) })
      return NONE
    }

    if (trimmedText.startsWith('/memory ') || trimmedText === '/memory') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        showToast(`远端节点 ${nodeName} ${stateText}，无法执行 /memory；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      if (trimmedText === '/memory') {
        rememberInput(text, placed)
        draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
        memory.open(); return NONE
      }
      if (trimmedText === '/memory tidy' || trimmedText.startsWith('/memory tidy ')) {
        if (view.sessionId === null) { showToast(`你想让我们在 ${workspaceName(view)} 中处理些什么？`, 'info'); return NONE }
        if (!connected) { commit(noteResult(view, '连接已断开；请重连后再执行 /memory tidy。')); return NONE }
        const focus = trimmedText.slice('/memory tidy'.length).trim()
        rememberInput(text, placed)
        draft({ ...view, draft: '', caret: 0, refs: [], completion: null })
        commit({ ...view, flash: '正在整理工作笔记 MEMORY.md…' })
        send({ type: 'memory.tidy', requestId: crypto.randomUUID(), session: view.sessionId, ...(focus ? { focus } : {}) })
        return NONE
      }
      commit(noteResult(view, '用法：/memory 或 /memory tidy [重点]')); return NONE
    }


    if (trimmedText.startsWith('/cluster ') || trimmedText === '/cluster') {
      const arg = trimmedText === '/cluster' ? '' : trimmedText.slice('/cluster'.length).trim()
      rememberInput(text, placed)
      commit(clusterCtl.handleSlash(view, arg))
      return NONE
    }

    if (trimmedText.startsWith('/target ') || trimmedText === '/target') {
      const arg = trimmedText === '/target' ? '' : trimmedText.slice('/target'.length).trim()
      rememberInput(text, placed)
      commit(targetCtl.handleSlash(view, arg))
      return NONE
    }

    if (text.startsWith('/')) {
      const word = text.split(/\s+/)[0] ?? ''

      if (!COMMANDS.some((command) => command.name === word)) {

        if (refStartingAt(placed, 0) !== undefined) return sendInput(text, placed, insert)

        const hit = resolveSkill(word.slice(1), view.skills?.skills ?? [])

        if (hit.kind === 'one') {
          // **只输入了名称**（`/pdf` 后面没有别的话）＝**只把它放进草稿**
          // （设计：「选定或仅输入名称时只绑定草稿，后面的正文仍可编辑」）——
          // 此刻一个模型请求都不发，用户接着补交代。
          // 一条只有引用、一个字都没有的交代**不提交**：内核那边落下的会是一条
          // 「用户什么都没说、但带了份材料」的条目，那不是交代。
          //
          // ⚠️ 判「还有没有别的话」时，句首这个词**不算话**（它正是要放进草稿的那一处引用）
          // ——故先把它去掉再问（`bodyOf` 只挖已知的引用区间，此刻它还没绑上）。
          if (spokenOf(view.draft, view.refs, word).trim() === '') {
            commit(
              withCompletion({
                ...view,
                ...replaceWith(
                  view.draft,
                  view.refs,
                  { from: 0, to: word.length },
                  { kind: 'skill', marker: `/${hit.skill.name}`, name: hit.skill.name, source: hit.skill.path },
                  view.caret,
                ),
              }),
            )
            return NONE
          }

          // 名称已在正文里（原位），只补一处身份上去——引用就排在它原来的位置。
          // 已经绑过的那一形在上面那道闸上就走了（它直接提交），故这里是**还没绑**的这一形。
          return sendInput(
            text,
            putRef(placed, {
              kind: 'skill',
              marker: `/${hit.skill.name}`,
              name: hit.skill.name,
              source: hit.skill.path,
              start: 0,
              end: word.length,
            }),
          )
        }
      }

      // 「命令名 ＋ 空格」是带参数的写法；草稿**恰好等于命令名**时回车也执行（U134）——
      // 原先 /ps、/connect 靠各自的特例分支才能裸执行，其余命令裸回车会被当正文发出去。
      if (COMMANDS.some(command => text.startsWith(command.name + ' ') || text.trim() === command.name)) {
        rememberInput(text, placed)
        const ref=crypto.randomUUID()
        lastSubmit={ref,text,refs:placed,caret:view.caret,local:true}
        const batch = { history, through: clearedSequence }
        const input={text,refs:wire(placed),local:true as const,ref}
        if (connected && !isTargetOffline(view)) send(view.inputMember===undefined?{type:'input.submit',...input}:{type:'collaboration.input',member:view.inputMember,input})
        // **slash 的展示规矩**（一期）：回车后要弹交互窗的，命令行**不落**展示区；
        // 纯展示类的照旧连命令行一起落。判据就是这一趟跑完的结果接管了输入区没有。
        const echoKey = `user.echo:${view.echoes}`
        const echoed = settle(appendEcho(view, text, userImages(placed)))
        const { next, commands, leaving } = runSlash(echoed, text)
        const interactive = next.dock.kind === 'picker' || next.dock.kind === 'prompt'
        const slashed = interactive ? { ...next, settled: next.settled.filter(row => row.key !== echoKey) } : next
        // 本地失败的三种形：落了回执（结果类）、挂了 flash（过程类）、挂了 toast（兜底类，
        // 2026-12-04 起）——后两种都要把草稿原样还回输入框（那条消息没有发出去）。
        const failed=!leaving&&commands.length===0&&(([...slashed.settled,...slashed.rows].at(-1)?.kind==='receipt')||slashed.flash!==null&&slashed.flash!==view.flash||slashed.toast!==null&&slashed.toast!==view.toast)
        draft(failed ? {...slashed,draft:text,refs:placed,caret:view.caret} : slashed)
        if (!failed) {
          const replyOf: Partial<Record<Command['type'], KernelEvent['kind']>> = {
            'session.new': 'session.state', 'session.rename': 'session.managed', 'session.list': 'session.state',
            'model.list': 'model.catalog', 'model.refresh': 'model.catalog', 'provider.list': 'provider.catalog',
            'skills.list': 'skills.catalog', 'mcp.list': 'mcp.catalog', 'mcp.reconnect': 'mcp.catalog',
          }
          const replies = new Set(commands.flatMap(command => replyOf[command.type] === undefined ? [] : [replyOf[command.type]!]))
          if (commands.length === 0 || connected) {
            submittedBatches.set(ref, { ...batch, replies })
            if (replies.size === 0) acceptBatch(ref, true)
          }
        }
        for (const command of commands) send(command)
        return leaving ? onExitCommand() : NONE
      }
    }

    return sendInput(text, placed, insert)
  }

  const pickCompletion = (): void => {
    const completion = view.completion
    const row = completion?.candidates[completion.selected]
    const word = activeWordOf(view.draft, view.caret)
    if (row === undefined || word === undefined) return

    if (COMMANDS.some((command) => command.name === row.name)) {
      commit(applyCompletion(view))
      return
    }

    const hit = resolveSkill(row.name.slice(1), view.skills?.skills ?? [])

    if (hit.kind === 'one') {
      commit(
        withCompletion({
          ...view,
          ...replaceWith(
            view.draft,
            view.refs,
            { from: word.start, to: word.end },
            { kind: 'skill', marker: `/${hit.skill.name}`, name: hit.skill.name, source: hit.skill.path },
            view.caret,
          ),
        }),
      )
      return
    }

    // 认不出这个名字（目录里没有）——**什么都别放**：那是几个普通字，
    // 补全成别的名字反而改掉了用户写的话。
  }

  /**
   * slash 分发——**两种走法在这一处落定**。
   *
   * ⚠️ **返回待发的命令、自己不 `send`**（顺序见 `submit` 里那段注）：进程内传输是
   * **同步**直连的——命令一发出，答复**当场**回到 `onEvent` 改视图；命令若发在 `commit`
   * **之前**，外层那次**基于旧快照**的 `commit` 会把答复的改动整个盖掉。
   * （`/model` 的选择器就这么一直开不出来：`model.catalog` 明明到了，又被盖回输入区。）
   */
  /** slash 分发——T3.4 阶段三拆出，实现在 `shell-commands.ts`（返回待发命令，不自己 send）。 */
  const runSlash = createSlashRouter({
    isConnected: () => connected,
    offlineCommands: () => transport.offlineCommands,
    getView: () => view,
    get workspaceRoots() { return activeWorkspaceRoots() },
    setWaiting: (value) => { waiting = value },
    setSkillSeed: (seed) => { skillSeed = seed },
    setConfigPending: (pending) => { configPending = new Set(pending) },
    setMcpServer: (server) => { mcpServer = server },
    setTurn: (value) => { turn = value },
    setCollaborationQuery: (query) => { collaborationQuery = query },
    models,
    noteResult,
  })

  /** 候选里上下选（环形）。 */
  const moveCompletion = (from: ShellView, delta: number): ShellView => {
    const completion = from.completion
    if (completion === null) return from

    const count = completion.candidates.length
    const selected = (completion.selected + delta + count) % count

    return { ...from, completion: { ...completion, selected } }
  }

  /**
   * 补全——把选中的命令写进草稿（**留一个空格**：一条命令多半还要打参数），
   * 并收起候选（补完那一下，候选的活就干完了）。
   */
  const applyCompletion = (from: ShellView): ShellView => {
    const row = from.completion?.candidates[from.completion.selected]
    if (row === undefined) return from

    return withCompletion({
      ...from,
      draft: `${row.name} `,
      caret: row.name.length + 1, // 补完落在末尾（一条命令多半还要接着打参数）
      completion: null,
    })
  }

  /**
   * **上下切换输入历史**（设计「输入编辑与历史」那一段的四条，都落在这里）：
   *
   * - **开始浏览前保存完整草稿**（正文 · 引用 · 插入点）——`browsing`；
   * - **从最新历史按下返回原稿**：往回翻过最新那一条（`↓`）＝ 把那份原稿**整份**还回来；
   * - **已在草稿位置继续按下保持原稿**：原稿那一格再按 `↓`**什么都不做**（不清空、不环绕）；
   * - **翻的是整份草稿**：正文 **＋ 它里面的引用**（位置与身份），故召回之后不必重选一遍。
   *
   * ⚠️ **这一跳不读材料、也不发命令**——它只是把一段**本地**的草稿放回输入行；
   * 材料到「这一次重新提交、内核轮到它」时才现读（与头一次完全同一条通路）。
   */
  const recallHistory = (delta: number): void => {
    if (history.length === 0) return

    /** 当下停在哪一格：`history.length` ＝ 原稿那一格（历史之后）。 */
    const at = historyAt === -1 ? history.length : historyAt
    const next = at + delta
    if (next < 0) return // 到头（最旧那条再往上）——保持不动，不环绕

    // 往回翻过最新那一条 ⇒ **原稿整份还回来**（正文 · 引用 · 插入点）
    if (next >= history.length) {
      const back = browsing
      browsing = null
      historyAt = -1
      // 没在翻的时候按 `↓`（`browsing === null`）＝ 已在草稿位置：**保持原稿**，什么都不做
      if (back === null) return
      commit({
        ...view,
        completion: null,
        draft: back.text,
        caret: Math.max(0, Math.min(back.caret, back.text.length)),
        refs: back.refs,
      })
      return
    }

    // 头一次离开原稿那一格：把它整份收起来（正文 · 引用 · 插入点）
    if (historyAt === -1) browsing = { text: view.draft, refs: view.refs, caret: caretAt() }

    const entry = history[next]
    if (entry === undefined) return

    historyAt = next
    commit({ ...view, completion: null, draft: entry.text, caret: entry.caret ?? entry.text.length, refs: entry.refs, status: { ...view.status, hint: idleHintOf({ ...view, draft: entry.text, refs: entry.refs }) } })
  }

  const said = (from: ShellView, message: string): ShellView => ({ ...from, flash: message })

  const readHistory = (session?: SessionId): void => {
    send(session === undefined ? { type: 'history.read' } : { type: 'history.read', session })
  }

  let remoteBootModelListed = false
  const ensureRemoteBootModelList = (): void => {
    if (remoteBootModelListed || !ready || !connected || options.settingsOnly === true) return
    if (view.targetContext?.origin.isRemote !== true) return
    if (isTargetOffline(view)) return
    remoteBootModelListed = true
    send({ type: 'model.list' })
  }

  if (initialTargetContext?.origin.isRemote === true) {
    options.sessionTitleTab?.update(tabTitleOf(view))
    ensureRemoteBootModelList()
  }

  return {
    getView: () => view,
    // 子会话不占顶层：退出时给主会话的恢复命令，恢复后由协作视图再进来。
    exitNote: () => view.sessionId === null || view.archived ? null
      : `恢复此会话：\n${resumeCommandOf(currentMember(view) === undefined ? view.sessionId : view.collaboration!.originSession)}`,

    subscribe: (listener) => {
      watchers.add(listener)

      return () => {
        watchers.delete(listener)
      }
    },

    key,
    presented: (ids) => {
      if (disposed || !connected || options.markRead === undefined) return false
      options.markRead(ids)
      return true
    },
    readHistory,
    attachMaterial,
    exportMaterial,
    openCluster: () => clusterCtl.openCluster(true),
    hostGone: () => connection.disconnect('Magic Code 已退出'),

    /**
     * 放开输入——`boot` 完成那一下（真外壳在 `run.ts` 里按这个次序调）。
     *
     * 幂等：重复调只是再翻一次真；右位提示**回落到本来的那一条**（空闲态），
     * 不然「启动中」会一直挂在状态行上——那会变成一句假话。
     */
    releaseInput: (): void => {
      if (ready) return
      ready = true
      commit({ ...view, status: { ...view.status, hint: idleHintOf(view) } })
      ensureRemoteBootModelList()
    },

    disconnected: connection.disconnect,

    dispose: () => {
      disposed = true
      connection.cancelPendingResume()
      models.dispose(); prompt.clear(); layers = []
      history = []; historyAt = -1; browsing = null; lastSubmit = null
      imageNames = new Map()
      inputContexts.clear(); workContexts.clear(); submittedBatches.clear()
      view = { ...view, draft: '', caret: 0, refs: [], queued: [] }
      if (pending !== undefined) clearTimeout(pending)
      pending = undefined
      toasts.dispose()

      stopExitClock()
      unsubscribeTransport()
      unsubscribeCluster?.()
      unsubscribeTargetContext?.()
      unsubscribeTargetStatus?.()
      watchers.clear()
      // 页签标题是自己写出去的——收摊时清掉（不假装能恢复 shell 原值，见 `tab-title.ts`）
      options.sessionTitleTab?.clear()
    },
  }
}
