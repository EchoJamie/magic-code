import type { InputRecords, InputManage } from './conversation/input.ts'
import type { CollaborationRecords } from './conversation/work-coordination.ts'
/**
 * 跨域端口（九签名 ＋ 端口内类型）——已冻结 v0。
 * **阶段 3 加第十条**：`ProjectRules`（项目规约的来源面，U32）——源头是只读文件树，
 * 与既有九条同一条纪律（域间只经契约、域不碰别人的内部）。
 * **加第十一条**：`Skills`（技能来源面，U33）——同一处境（只读文件树）、同一分工
 * （读在边界、选与送在对话侧）。
 * **加第十二条**：`Materials`（文件 / 目录材料来源面，U36）——同一条分工的第三次；
 * 多一条**只读边界**：工作区外的那一个只收**单个文件**（用户明确选定的只读附件），
 * 目录不在此列。
 * **加第十三条**：`BackgroundRuns`（后台运行登记，U70）——与 `Sandbox` 同一个姿势
 * （工具域 → 执行域），管的是**另一件事**：沙箱的 `exec` 是「在轮内跑一条」，
 * 这一条是「交出去、按 id 停」（设计 · `exec` 的后台那一形）。
 * **U89 给它补了一面读**（`running()`）：发起与停之外，还要答得出「**此刻哪些还在跑**」
 * ——「还在跑」要进模型那个每回合重建的块，而这件事只有登记自己知道（见那一面的注）。
 *
 * 出处：技术方案 · 领域划分（「契约（耦合契约）」· 端口签名 v0 · 依赖规则）。
 * **依赖倒置的落点**——域包只 import `@magic/contracts`（＋许可外部库）；域之间互不 import、
 * 域不认知外壳与装配；**装配根是唯一 import 具体实现的地方**。
 *
 * 两个端口之外的东西也在此（技术方案 · 领域划分：端口内类型）——
 * **沙箱原语**（`exec` / 读 / 写 / 列 / 匹配）与**工具规格**（`ToolSpec` / 危险归类 / 工具集 v1）。
 *
 * **三个 id 各有空间，不许混**（技术方案 · 领域划分 · 端口内类型）：
 * ① `ToolCall.id` ＝模型原始调用 ID（落盘及协议往返原样保留）；
 * ② 事件的 `call`（`RecordId` 空间）＝贯穿调用链（请求 / 询问 / 裁决 / 结果）的那次调用；
 */

import type {
  Command,
  ModelConfigureRequest,
  ModelSwitchRequest,
  PrefsSetRequest,
  ProviderSaveRequest,
  SessionCommand,
  UserInput,
} from './conversation/control.ts'
import type {
  Content,
  Entry,
  EntryKind,
  EntryRange,
  NewEntry,
  PlanNote,
  PlanSnapshot,
  ReasoningState,
  SessionSummary,
  UsedSkill,
} from './conversation/entries.ts'

// MCP 那一支的身份源（`mcp.ts` 与本节互为类型引用——两边都是 `import type`，编译期擦除）
import type { ExternalToolRef } from './shared/mcp.ts'
import type { Decider, Decision, EventDataOf, EventKind, KernelEvent, OutputDelta } from './conversation/events.ts'
import type { BlobRef, RecordId, SessionId, StepId, Timestamp, TurnId } from './shared/ids.ts'
import type { ReasoningSetting } from './shared/model.ts'

// ══ 端口 ══════════════════════════════════════════════════════════════

/** 各域 → 装配扇出（技术方案 · 领域划分：事件不经调用箭头，各域直发 `EventSink`）。 */
export type EventSink = {
  emit(event: KernelEvent): void
}

/**
 * 控制域 → 对话域。
 *
 * **多会话（阶段 2 · U16）的「新建 / 切换 / 列表」在此扩展**（技术方案 · 领域划分 ·
 * 端口签名原话）——五件落在**同一个端口**上，不另立一个「会话端口」（同一件事两处各立
 * 一份＝两处各有一套语义，迟早分叉）。故本端口的实现是**会话主面**（单活跃：它持一个
 * 活跃会话，`submit` / `interrupt` 转发给它），而不是某一条会话的实例。
 */
export interface ConversationService {
  submit(input: UserInput): void // input.submit
  interrupt(): void // turn.interrupt
  /**
   * 会话目录——**最近在前**。
   *
   * 标题走既有的 `SessionSummary.title`（可选位）：改过的取存值，没改过的由对话域
   * **按首条消息现算**（技术方案 · 会话与多会话：标题＝首条消息摘要）。两处都没有
   * （首条消息不是用户输入 / 读不出）就缺席——**不拿空串占位**（缺席可辨，空串不可辨）。
   */
  listSessions(): Promise<readonly SessionSummary[]>
  /** 新建一条会话并切过去——返回新会话 id（外壳据以显示 / 记账）。 */
  newSession(): Promise<SessionId>
  /** 切换会话（**装载**该会话的上下文继续推进；在途处置是恢复的事，不在此捎带）。 */
  openSession(session: SessionId): Promise<void>
  /** 改标题（`title` 为原文——裁剪 / 归一归本域）。 */
  renameSession(session: SessionId, title: string): Promise<void>
  /**
   * **重建面** —— 恢复的**第 ⑤ 步**：「上下文由条目重建」（技术方案 · 领域划分 ·
   * 应用层：「首站唯一用例：恢复——照「记录」节那五步……⑤ 上下文由条目重建
   * （`ConversationService`）＋ 界面重建展示（外壳，经事件）」）。
   *
   * **它是什么**——把这条会话的**现场按记录重建**：装载该会话（单活跃，切过去即装载；
   * 已经是它＝无事）· **认下别处已经算好的两件事**（见 `RebuildHandoff`）。
   * 上下文本身**不必搬**——它每轮由条目装配（`context.ts`），本面只把「活的那部分」
   * 与记录对齐。
   *
   * **它不是什么**——① 在途识别（记录域的查询面）· ②③④ 处置（重放 / 落账 / 记中止）
   * 都由**应用层**（`@magic/actions`）编排，不在本面。恢复的**入口**（启动参数 `magic resume`）
   * 也归应用层受理——那是这一层立起来的意义（审计第 1 条：恢复入口没有归处）。
   *
   * 返回 `Promise<unknown>`——报告是**对话域的域内形态**，不进契约（U15 的分寸：没出，
   * 就没承诺）。`unknown` 是「有返回值、但契约不替它命名」的准确写法：实现可以给**更具体**的，
   * 而契约上的消费者拿不到任何未承诺的形状。
   */
  rebuild(session: SessionId, handoff: RebuildHandoff): Promise<unknown>
}

/**
 * **重建的递手**（`ConversationService.rebuild` 的入参）——应用层算好、交给对话域认下的两件。
 *
 * 为什么由调用方给而不是对话域自己再读一遍：两件都是**跨域编排的产物**，而编排归应用层
 * （它刚从记录域那趟扫描里拿到它们）。让对话域再扫一遍记录＝同一件事两个产地。
 *
 * - `lastTurn` —— 记录里出现过的**最大轮号**：本轮实例的轮号水位从这里接着走
 *   （不从 1 重来——同一会话重启两回不该把两轮都叫「第 1 轮」）。没有＝这条会话
 *   还没有过轮（新会话／空会话）。
 * - `announced` —— **开工是否已经宣告过**：恢复那趟有活可干时，应用层已经替这个实例
 *   发过 `agent.start`（U04 口径：首次干活前发一次）。对话域据此**别发第二遍**；
 *   干净会话（没有活）为 `false`——首次 `submit` 照旧自己发。
 */
export type RebuildHandoff = {
  readonly lastTurn: TurnId | null
  readonly announced: boolean
}

/** 对话域 → 模型域。 */
export interface ModelGateway {

  stream(
    req: ModelRequest,
    opts: { signal?: AbortSignal; reasoning?: ReasoningSetting; maxOutputTokens?: number },
  ): ModelStream
}

/** 对话域 → 工具域。闸门在 `invoke` 路径内（不可绕过）。 */
export interface ToolRuntime {
  definitions(): readonly ToolSpec[]
  /** 纯参数预校验（无副作用、不触碰闸门与沙箱）；不合法返回错误文本，合法返回 undefined。 */
  validate?(call: ToolCall): string | undefined
  invoke(
    call: ToolCall,
    opts: { signal?: AbortSignal; onOutput?: (d: OutputDelta) => void; entry?: import('./conversation/work-coordination.ts').EntryReference },
  ): Promise<ToolResult>
}

/** 工具域 → 权限域。 */
/**
 * **内核直接拒的那一笔，为什么**（U129）——工具域据它给模型一句有用的话。
 *
 * 默认放行之后，内核只拒三类：
 *
 * - `irreversible`——`rm` / `shred` / `srm` 那类删除不可逆，回执**指路 `trash`**；
 * - `su`——切换用户身份并交互输入密码，日常无必要，直接拒；
 * - `sudo-unsupported`——`sudo` 只接受单行短命令；包多行、`sh -c` / `bash -c`、
 *   here-doc、解释器或脚本的，直接拒并说明拆分方式。
 *
 * ⚠️ **只是"理由"，不是"要不要放行"**：放不放由闸门自己定，且**一律不放**。
 */
export type RefusalKind = 'irreversible' | 'su' | 'sudo-unsupported'

/**
 * 一条通过形状检查的 `sudo` 短命令（U129）——认证与执行都只认这一份。
 *
 * `command` 是原样展示给用户的那一行；`run` 是认证通过后交给沙箱的整条命令
 * （`sudo` 后插入 `-n`，其余字符原样保留）；`program` 是被提权的程序（说明材料用）。
 */
export type SudoPlan = {
  readonly command: string
  readonly run: string
  readonly program: string
}

/**
 * sudo 专用认证端口（U129）——工具域 → 装配。
 *
 * 密码**只经这一口**从 UI 到 Engine，再由执行域写入 `sudo -S -v` 的 stdin；
 * 它不进入命令参数、环境、文件描述符、会话、事件流或模型上下文。
 */
export type SudoAuthResult =
  | { readonly ok: true }
  | {
    readonly ok: false
    /** `cancelled` ＝ 用户取消；`failed` ＝ 认证没通过 / 通道不可用（不会自动重试）。 */
    readonly reason: 'cancelled' | 'failed'
    readonly detail?: string
  }

export type SudoAuth = {
  authenticate(request: {
    /** 展示给用户的那一行命令（不含密码）。 */
    readonly command: string
    /** 认证进程的工作目录（缺省＝装配的启动目录）。 */
    readonly cwd?: string
    readonly signal?: AbortSignal
  }): Promise<SudoAuthResult>
}

export interface PermissionGate {
  /**
   * 请裁决——U129 起**默认放行**：只有禁止清单（`rm`/`shred`/`srm`、`su`）和形状不合法的
   * `sudo` 会被拒；不再产生人工询问。
   *
   * `callRef` ＝**该次 `tool.call` 事件的 id**——裁决事件串链的依据。**必填**。
   */
  decide(call: ToolCall, ctx: PermissionContext, callRef: RecordId, signal?: AbortSignal): Promise<Decision>
  /**
   * **这一笔是不是内核直接拒的，理由是哪一条**——工具域据此措辞。
   *
   * 口径与 `decide` 同一处产出（同一次机械分析），**工具域不自己判**（它不解析命令）。
   */
  refusalOf?(call: ToolCall, ctx: PermissionContext): RefusalKind | undefined
  /**
   * 被拒那一笔的**具体缘由**（U129）——例如 `sudo` 命中了哪一种不成形的写法。
   * 工具域把它接在固定报文后面，模型才改得动。
   */
  refusalDetail?(call: ToolCall, ctx: PermissionContext): string | undefined
  /**
   * 这一次是**形状合格的 `sudo` 短命令**吗——是就给认证与执行要的那一份。
   *
   * 只是读取同一次机械分析的结论；放不放仍由 `decide` 说。非 `exec`、非 sudo 给 `undefined`。
   */
  sudoPlan?(call: ToolCall, ctx: PermissionContext): SudoPlan | undefined
}

/** 一次交代的状态（`turns.status`）。 */
export type TurnStatus = 'running' | 'completed' | 'aborted' | 'failed'

/** 轮内一次模型调用的状态（`steps.status`）。 */
export type StepStatus = 'running' | 'completed' | 'aborted' | 'failed'

/** 一次模型调用的落库身份——实际使用的提供方与型号，不是配置版本。 */
export type StepIdentity = {
  readonly provider: string
  readonly model: string
}

/** 对话域 → 记录域。 */
export interface RecordsService {
  readonly coverage: import('./conversation/notes.ts').CoverageRecords
  readonly inputs: InputRecords
  readonly collaboration: CollaborationRecords
  /**
   * 开一次交代——记录域分配 `turns.id` 并落 `status='running'`。
   * `seq` 按会话单调递增；返回的 id 就是轮内事件与条目的 `turn`。
   */
  allocateTurn(at: Timestamp, after?: TurnId): TurnId
  /** 收束一次交代（幂等；已结束的轮不再改）。 */
  endTurn(turn: TurnId, status: TurnStatus, at: Timestamp): void
  /** 开始轮内一次模型调用步；`seq` 按轮递增。 */
  beginStep(turn: TurnId, at: Timestamp, identity?: StepIdentity): StepId
  /** 收束一步；`provider` / `model` 可在开始时缺省、结束时补记。 */
  endStep(turn: TurnId, step: StepId, status: StepStatus, at: Timestamp, identity?: StepIdentity): void
  /**
   * 取下一个记录 id——**id 空间归记录域**（条目 / 事件共用）。
   * 装配据以构造 `EventStamper`（技术方案 · 领域划分 · 信封的归属）。
   */
  nextId(): RecordId
  appendEntry(entry: NewEntry): RecordId
  appendEvent(event: KernelEvent): void
  readEntries(sessionId: SessionId, range?: EntryRange): AsyncIterable<Entry>
  /**
   * **倒序、有界读**（U34）——取 `before` **之前**（不含它）最近的至多 `limit` 条，
   * 按**记录序**（id 升序）交回。
   *
   * ## 为什么另开一条口子，而不让调用方拿 `readEntries` 自己倒着扫
   *
   * 两个真用例都是「从后往前、找到就停」，而它们要的东西在**记录序的另一端**：
   * - **当前计划**——最近一条成功且含 `plan` 的 `tool-result`（每轮装配都要问一次）；
   * - **回查历史**——活动窗口之前最近的一页（每页条数有上限）。
   * 用顺序读跑这两件事＝每次都把整条会话读一遍（长会话下正是最贵的那一种）。
   *
   * ## 分工与限度
   *
   * 判据（「哪些条目算数」——计划字段、窗口边界）**不在本域**：本口子只答
   * 「`before` 之前最近的 N 条是什么」，与 `readEntries` 同一条纪律（记录域**说不判**）。
   * `before` 缺席 ＝ 从**最新一条**起往回取。
   *
   * `limit` 由调用方给（有界），本域不另设上限；返回不足 `limit` 条 ＝ 到头了
   * （没有更多更早的记录）。
   * 直接同步读取已落库记录；最终覆盖校验可据此与同步提交保持在同一执行边界。
   *
   * ⚠️ 与 `readEntries` 一样**按会话分束**：`before` 取自别的会话不会串线
   * （那一侧本来就被会话条件滤掉）。
   */
  readEntriesBack(
    sessionId: SessionId,
    before: RecordId | undefined,
    limit: number,
  ): readonly Entry[]
  /** 恢复 / 审计。 */
  readEvents(sessionId: SessionId): AsyncIterable<KernelEvent>
  /**
   * **在途识别**（恢复 ①）——有 `tool.call` 无 `tool.result` 的那几笔，连同它们走过的
   * 裁决轨迹与中断的轮（见 `RecoveryScan`）。
   *
   * **查询面归记录域**（技术方案 · 领域划分 · 各域结构规则：「恢复的查询面（在途识别）
   * 由它提供」）：处置（重放 / 落账）不在这里——那是应用层的编排（`@magic/actions`）。
   * 本条只**说不判**：把记录里读得出的事实说全，判定留给读的人。
   *
   * ⚠️ 与 `readEvents` 的分工：`readEvents` 是**逐条的流**（审计与重建展示要全量），
   * 本方法是**一次扫描的结论**（恢复只要那几笔在途）。两者不同物，不是一个方法的别名。
   */
  scanInFlight(session: SessionId): Promise<RecoveryScan>
  /** 读取会话当前瞬时计划（`sessions.plan` O(1) 读取）；未设置过返回 `{ entry: null, plan: null }`。 */
  readPlan(session: SessionId): PlanSnapshot
  /** 写入会话当前瞬时计划（`sessions.plan` O(1) 落账）。 */
  writePlan(session: SessionId, snapshot: PlanSnapshot): void
  listSessions(): Promise<readonly SessionSummary[]>
  /** put / get——**写权唯一**（各域大块转存皆经此）。 */
  blobs: BlobStore
}

/**
 * **一笔在途调用**（恢复 ① 的产物）——「有调用、无结果」的那一次。
 *
 * 两侧各有一半，缺则如实为 `null`（**不猜**——恢复宁可见到「这笔说不全」，
 * 也不要一个看着圆满的错配对）：
 * - **事件侧**（链引用）说得出「问过闸门吗、裁决是什么」——处置要的就是这条轨迹；
 * - **条目侧**（配对）管的是上下文合法性（⑤）：助手消息的 `toolCalls` 得条条有回填。
 */
export type InFlightCall = {
  /** 该次 `tool.call` 事件的 id——**链引用**（请求 / 询问 / 裁决 / 结果四事件按它串）。缺则 `null`。 */
  readonly call: RecordId | null
  /** 该次 `tool-call` 条目的 id——**条目侧配对键**。缺则 `null`。 */
  readonly entry: RecordId | null
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  /** 该次调用属哪一轮（轮外为 `null`）。 */
  readonly turn: TurnId | null
  /** 问过闸门吗（`tool.decision.request` 在）——措辞用：问了没答与被拒不是同一件事。 */
  readonly requested: boolean
  /** 裁决结论。**未答复 / 未问 ＝ `null`**——④按它落账（保守）。 */
  readonly decision: Decision | null
  /** 裁者（与 `decision` 同来处；无裁决则 `null`）。 */
  readonly decider: Decider | null
}

/**
 * **恢复扫描的产物**（`RecordsService.scanInFlight` 的返回）——一次把「要处置什么」说全。
 *
 * 判据（技术方案 · 记录 ·「恢复（阶段 2 · 细部）」① ③）：
 * ```
 *   有 `tool.call` 无 `tool.result`   ← 在途（①）
 *   有 `turn.start` 无 `turn.end`     ← 中断的轮（③「记中止」的落点）
 * ```
 */
export type RecoveryScan = {
  readonly session: SessionId
  /** **中断的轮**——有 `turn.start` 无 `turn.end` 的那个（多个取最大号）；没有＝`null`。 */
  readonly openTurn: TurnId | null
  /** 记录里出现过的**最大轮号**——轮号续跑用（见 `RebuildHandoff.lastTurn`）。没有＝`null`。 */
  readonly lastTurn: TurnId | null
  /** 在途调用（按出现序）。 */
  readonly calls: readonly InFlightCall[]
}

/**
 * 工具域 → 执行域。
 *
 * **失败形态分两路**（技术方案 · 执行 · 原语形态）——**正常结果用判别式 · 调用不成立用抛**：
 * - **判别式**载正常结果里的失败——命令跑了但 `exit` 非 0、超时（`ExecResult` 的 `ok` /
 *   `reason`）、读到上限（`ReadResult.truncated`）。这些是「做成了，结果如此」。
 * - **调用不成立＝抛**——目标改变 · 不存在 · 是否目录 · 无权限 · 参数无效：沙箱侧抛**精确报文**，
 *   由**工具边界**捕之、收敛为 `ToolResult` 的判别式。故对模型与其余消费者，
 *   「错误＝返回值」照旧成立；抛只发生在原语这一层。
 *
 * 由头：`write` 的返回是 `void`、`list` / `match` 是数组——**冻签名载不下失败位**，
 * 兜一个哨兵值比抛更坏（静默的空数组会被当成「这个目录就是空的」）。
 */
export interface Sandbox {
  /** 绑定本次已解析目标；只核对身份，不作权限决断。文件读改写共用句柄，调用结束须释放。 */
  bindTarget?(target: ResolvedPath, tool: string): { sandbox: Sandbox; release(): Promise<void> }
  /** 当前活跃执行基准目录（Primary Workspace 或当前挂载 worktree 根）。 */
  activeRoot?(): string
  /** 原子切换活跃执行基准目录（`null` 回到工作区默认根），同步重置会话当前目录与上一个目录。 */
  setActiveRoot?(root: string | null): void
  /** 基于当前活跃执行基准解析目标路径；根外路径照常解析，不拒。 */
  resolve?(path: string): ResolvedPath
  /**
   * **会话当前目录**——沙箱这一层的状态，不是调用方的参数。
   *
   * `exec` 不传 `cwd` 时用它；命令结束时跑出来的真实目录再写回这里（见 `ExecResult.cwd`），
   * 于是模型不必每条命令都自己重建「我在哪」。缺省实现（没有这一格）＝没有会话目录，
   * 调用方仍可按老径给 `cwd`。
   */
  sessionCwd?(): string
  exec(cmd: string, opts: ExecOptions): Promise<ExecResult>
  /**
   * 读文件——**按行分段**：`opts.from`（1 起）＋ `opts.lines`（最多多少行），
   * 两者都可缺省（缺省＝从第 1 行读到 `opts.maxBytes` 为止）。普通文件与工作笔记同一套。
   *
   * **上限**：`opts.maxBytes` 缺省＝**实现常量**（64 KiB）。它是**单次**上限，不是
   * 文件的尽头——没读完时 `ReadResult.window.next` 给出下一段从哪一行起。
   *
   * **为什么要有这个口子**：`write` / `edit` 走「读 → 改 → 写回」时，按缺省上限读到的
   * 是**截断文本**——原样写回即**抹掉尾巴**（数据安全件）。故 `edit` 显式放大上限
   * （实现常量 1 MiB），仍超限则**即拒并指出出口**（走 `exec`）。
   *
   * 目标已由上游闸门批准；执行层不另设工作区或产物目录准入名单。
   */
  read(path: string, opts?: { maxBytes?: number; from?: number; lines?: number }): Promise<ReadResult>
  write(path: string, data: WriteData, opts?: { expectedContent?: string }): Promise<void>
  /** 自身笔记可在完整最新正文中唯一替换，不把大文件截断后写回。 */
  edit?(path: string, old: string, replacement: string): Promise<void>
  list(path: string): Promise<readonly ListEntry[]>
  match(pattern: string, opts: MatchOptions): Promise<readonly MatchHit[]>
}

// —— 后台运行（`exec` 的后台那一形 · U70）——

/**
 * **一条后台运行的结束回执**（`BackgroundRuns.start` 的 `onFinish`）——**说全**三件：
 * 是哪一条、跑成什么样、输出在哪儿。
 *
 * 它为什么不是 `ExecResult`：那一位说的是「一次**在轮内**的执行做成了没有」——而这里
 * 命令**早就交出去了**（发起那一轮当场就收了回执），此刻说的是它**后来的结局**。
 * 两者不是同一件事，硬套一个形态就得给每个字段编一个「后台时它是什么意思」。
 */
export type BackgroundFinish = {
  readonly reason?: string
  readonly stoppedBy?: 'model' | 'user' | 'scope'

  /** 那条运行的 id（发起时回执上给过的那一个）。 */
  readonly id: string
  /** 交出去的那条命令（回执上照原样给一眼）。 */
  readonly command: string
  /** **它的输出文件**（工作区之外）——模型按需读的就是这一份。 */
  readonly outputPath: string
  /** 命令自己跑到头且 `exit 0` 才算成；非 0 / 被信号收掉都不算。 */
  readonly ok: boolean
  /** 退出码；读不到时为 `null`（**不编一个数出来**——同 `ExecResult` 那条口径）。 */
  readonly exit: number | null
  /** **是「停掉」那一支**（按 id 停的），不是它自己跑完的。缺省＝自己结束的。 */
  readonly stopped?: true
}

/**
 * **一条还在跑的后台运行**（`BackgroundRuns.running()` · U89）——读面上的一行。
 *
 * 三件：**认得出它**（id ＋ 交出去的那条命令）· **输出在哪儿**（那个文件）。
 * 「还在跑」这件事由**在不在这个列表里**说，不在行里再带一个布尔——列出来就是还在跑。
 *
 * ⚠️ **它不是 `BackgroundFinish`**：那一位说的是「它**后来了结**成什么样」（跑完那一声），
 * 这一位说的是「它**此刻还站着**」——两件事，一个说结局、一个说现状。
 */
export type BackgroundRunning = {
  readonly state?: 'running' | 'stopping' | 'unconfirmed'
  readonly reason?: string
  readonly startedAt?: number
  /** 命令启动时的工作目录（用于离开或移除 worktree 前的保护检查与提醒）。 */
  readonly cwd?: string
  /** 发起命令时所在的 worktree 路径（若有）。 */
  readonly worktree?: string
  /** 发起时回执上给过的那个 id（`bg-N`）。 */
  readonly id: string
  /** 交出去的那条命令原文（照原样，不加工——加工在显示那一侧）。 */
  readonly command: string
  /** 它的输出文件（工作区之外）——模型按需 `read` 的就是这一份。 */
  readonly outputPath: string
}

/**
 * **后台运行登记**（工具域 → 执行域）——「把一条命令交出去、按 id 停得掉」这两件事。
 *
 * 出处：设计 · 工具执行与权限「**`exec` 有「后台」那一形**」的第一格与第五格——
 * 发起（`exec` 的一个布尔参数）与停（**按那个 id 停**，落实在**进程组**上）。
 *
 * ## 三件定死的
 *
 * - **命令跑在进程组里**（与在轮内的 `exec` 同一姿势：`detached` 自成一组）——
 *   「按 id 停」因此落到实处是**按组收**，命令起的孙进程一并收走，不留一窝逃逸的孤儿；
 * - **输出落在工作区之外**（运行目录下）——落在工作区里会被当成项目文件，
 *   也会被后续的 `ls` / `grep` 撞上（设计明写）；
 * - **「输出安静了」不等于「它结束了」**——结束只有两条路：它自己跑完，或按 id 停。
 *   故 `onFinish` 只在**进程真的退出**时响一次；dev server 挂着就不响。
 *
 * ## 停止是**按 id**的，不是「全停」
 *
 * 设计 · 会话与运行管理：「**不做『一次全停』**……逐条停不是权宜之计，是设计」。
 * 故本面只有 `stop(id)`——没有 `stopAll`，也没有按命令名杀。
 */
export interface BackgroundRuns {
  /**
   * 交出一条命令——**立刻**回「认得出它的 id ＋ 它的输出文件路径」。
   *
   * 返回之后命令在本进程之外继续跑（不占发起那一轮）。**发起过程本身的失败**
   * （建的目录不对、进程起不来）走返回值——那时压根没有 id 可给。
   */
  start(cmd: string, opts?: BackgroundStartOptions): Promise<BackgroundStart>
  /**
   * **接管一条已经跑起来的命令**——`exec` 到点还没结束时走这一格（超时转后台）。
   *
   * 与 `start` 的区别只有「进程是谁起的」：这里收一个现成的，之后的记账、
   * `running()`、`stop()`、结束通知全与 `start` 那一支同一套。不接这一格时
   * `exec` 的超时照旧按进程组收掉。
   */
  adopt?(run: HandoverRun, opts?: { readonly onFinish?: (finish: BackgroundFinish) => void }): Promise<HandoverResult>
  /**
   * **还在跑的那些**（按交出去的次序）——**现读**：读一次就是一次当下的读数。
   *
   * ## 为什么要这一面（U89）
   *
   * 「它还在跑」这件事此前**问不到**：登记只在自己内部那本 `live` 账上，而模型需要的
   * 正是这一件——**上下文里没有它，模型会重复启动同一条命令**（设计 · 提示词与指令 甲 ②
   * 点名的那个后果）。故读面立在这儿：**一处产出，模型那一侧每请求现取一次**。
   *
   * ## 只列**真没退出的**
   *
   * 跑完了 / 被停掉的**不在列**——那是 `onFinish` 那一声的事（它说的是「结束」，
   * 这一条说的是「此刻还在」）。两者的判据同源（同一本 `live` 账），故不会各说一套：
   * `settle` 摘账的那一刻起，它就不在这个列表里了。
   */
  running(): readonly BackgroundRunning[]
  /**
   * **按 id 停**——命令、连它起的孙进程一并收掉。
   *
   * 四种结局都**说得出口**（见 `BackgroundStop.result`）：「收干净了」「停不掉，为什么」
   * 「本来就已经结束了」「认不出这个 id」。收不干净时**如实说**，不拿一句「已停止」冒充。
   */
  stop(id: string): Promise<BackgroundStop>
  /** 会话绑定端口登记等待；执行层不负责模型循环。 */
  wait?(ids: readonly string[]): BackgroundWait
}

/** `BackgroundRuns.start` 的入参。 */
export type BackgroundStartOptions = {
  /** 宿主工具入口固定的 cwd 身份；后台启动只验证一致性。 */
  readonly target?: ResolvedPath
  /**
   * 在哪里跑——相对按默认根；工具入口解析并裁决后传入真实 cwd。
   */
  readonly cwd?: string
  /**
   * **它结束之后说一声**（自己跑完 / 被停掉了都算一次）——内核据此回一条给模型。
   *
   * 只在**真退出**时响：dev server 一直挂着就没有这一声（设计：「『输出安静了』不等于
   * 『它结束了』」）。回调抛错不外溢——它是通报，不该带倒收尾那一跳。
   */
  readonly onFinish?: (finish: BackgroundFinish) => void
}

/**
 * **一条已经跑起来、到点还没结束的命令**（超时转后台时执行域交出来的那一份）。
 *
 * 只带两样东西：**认得出这个进程**（pid ＋ 退出承诺）与**交出来之前已经读到的正文**。
 * 工具域只把它原样转手，不读里面的内容；真正接管的是后台登记那一侧。
 */
export type HandoverRun = {
  readonly command: string
  /** 解析后的绝对工作目录（沙箱在起进程之前已核对过身份）。 */
  readonly cwd: string
  readonly proc: { readonly pid: number; readonly exited: Promise<number> }
  readonly startedAt: number
  /** 交出来之前的正文——写进输出文件的开头，之后的由 `write` 接着追加。 */
  readonly prefix: string
  /**
   * **输出到头了**——落定之后不会再有 `write`（读到的原文到此为止）。
   *
   * 接管方要等它落定再关输出文件、再报「结束」：进程退出与「最后一块字节落进文件」
   * 不是同一个时刻（尾巴还卡在管道里），拿进程退出当关文件时机，最后那一截会被丢掉。
   * 退路照旧：不接这一格＝按「进程退出即收尾」处置；接了这一格也**应当有上界**
   * （命令退了、可它起的孙进程还攥着管道时，落定会迟到——别让收尾一直等下去）。
   */
  readonly outputSettled?: Promise<unknown>
}

/** 交出去的产物——认它的 id、它的输出文件，以及「之后读到的原文往哪儿写」。 */
export type HandoverResult =
  | { readonly ok: true; readonly id: string; readonly outputPath: string; readonly write: (chunk: Uint8Array) => void }
  | { readonly ok: false; readonly reason: string }

/** `BackgroundRuns.start` 的产物——判别式（**发起不成立**是返回值，不是异常）。 */
export type BackgroundStart =
  | {
      readonly ok: true
      /** 认得出它的 id——回执上给模型看，停也按它停。 */
      readonly id: string
      /** **它的输出文件**（工作区之外）——模型要读的就是这一份。 */
      readonly outputPath: string
    }
  | { readonly ok: false; readonly reason: string }

/** `BackgroundRuns.stop` 的产物——「停掉了什么」要说得出来。 */
export type BackgroundWait =
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly state: 'waiting'; readonly ids: readonly string[] }
  | { readonly ok: true; readonly state: 'changed'; readonly results: readonly BackgroundFinish[] }

export type BackgroundStop =
  /**
   * 收干净了。`note` 是给人看的一句。
   * `already` ＝**它本来就结束了**（本次没有动它）——「停在已经结束的东西上」不是失败，
   * 但与「是我收掉的」不是一回事，故分开说。
   */
  | { readonly ok: true; readonly note: string; readonly already?: true; readonly finish?: BackgroundFinish }
  | { readonly ok: false; readonly reason: string }

/** 工具域 / 装配 → 执行域。 */
export interface WorkspaceService {
  /**
   * **规范形**（`realpath` 之后）——根的身份：越界报文 / 记录那一列 / 会话分组都用它。
   * **`[0]` ＝默认根**（相对路径与新文件的落点）；单根＝一项的特例。
   */
  roots(): readonly string[]
  /**
   * **声明原形**——用户手写在配置里的那一串（`resolvePath` 归一、**不** `realpath`），
   * 与 `roots()` **同序等长**：`roots()[i]` 与 `declaredRoots()[i]` 是同一条根的两张表。
   *
   * 由头（U27）：`/tmp/proj` 在 macOS 上实为 `/private/tmp/proj`，注册成真路径，
   * 而模型照**用户写的**那一串给 `/tmp/proj/src`——只比规范形的话它被判越界。
   * 声明写法供规则与展示使用；工具实际目标须先解析真实路径，再交权限域
   * （`PermissionContext` 一并带上这一张，见其注）。
   */
  declaredRoots(): readonly string[]
  defaultRoot(): string
  /**
   * 解析真实目标（新文件解析已有祖先）；只产出事实，根外不拒绝。
   * 产品路径准入只归执行前的 PermissionGate。
   */
  resolve(path: string): ResolvedPath
}

// —— 项目规约（U32）——

/**
 * **一条项目规约文档**——发现与读取的产物（只读）。
 *
 * 「项目规约」＝工作区里那些**说明这个项目怎么做事**的文档：目录里的 `AGENTS.md` /
 * `CLAUDE.md`，以及 `.magic/rules/**` / `.claude/rules/**` 下的规则文档。
 * 它们是**只读材料**——不改 `permissions.rules`、不运行其中脚本、不接 hooks、不授权路径。
 *
 * **来源与范围分开报**（技术方案 · 记录：「保留来源 / 作用域」）——
 * `kind` 说来自哪一类入口，`root` / `scope` 说管到哪儿。
 *
 * **正文就是这一趟读到的当前文件**（2026-09-21 裁）：材料**不做版本管理**——没有内容 hash、
 * 没有版本号、没有历史版本对照。故这里没有「是哪一版」这一格：判「送过没有」的那些人
 * （对话域的送达账）拿**实际送出去的那份材料**逐字比，不另造一个材料身份。
 * 动态就动态：文件改了，下一趟读到的就是新的。
 */
export type ProjectRule = {
  /**
   * 来源类别——五类入口各一类：
   * - `agents` —— 目录里的 `AGENTS.md`（Magic 的第一入口）；
   * - `claude-md` —— 同目录没有 `AGENTS.md` 时的 `CLAUDE.md`（兼容回退）；
   * - `magic-rules` —— `<root>/.magic/rules/**` 下的规则文档（**原生**）；
   * - `claude-rules` —— `<root>/.claude/rules/**` 下的规则文档（**兼容**）；
   * - `source` —— 用户**显式配置**的补充来源（`rules.sources` 点名的那些）。
   */
  readonly kind: 'agents' | 'claude-md' | 'magic-rules' | 'claude-rules' | 'source'
  /** 文件**真路径**（`realpath` 之后）——物理同源的两条路径报到同一个它，故只入一次。 */
  readonly path: string
  /**
   * **所属项目根**（规范形）——多根下「甲根的规范不作乙根的全局规范」按它分。
   * `null` ＝ **用户显式配置的补充来源**（不在任何根内）：来源是用户点名的，故不分根。
   */
  readonly root: string | null
  /**
   * **作用目录**（规范形）——这条规约管到哪儿：
   * 目录规约是它所在的目录（「近目录约定仅细化其子树」）；规则文档是**所属根**
   * （规则子目录只是组织方式，路径基准仍是项目根）。
   * `null` ＝ 不分根（同 `root`——用户点名的补充来源，不在任何根内）。
   */
  readonly scope: string | null
  /** 稳定短名（诊断与材料抬头）——相对所属根的写法；补充来源用绝对路径。 */
  readonly name: string
  /**
   * **生效模式**（`paths:` 展开后的结果，根相对）——`[]` ＝ **无条件**（会话开局就送）。
   *
   * 交给消费方（对话域）的理由（2026-09-20 裁）：材料里**不能剥完 YAML 只剩下正文**。
   * 一条 `paths: ["src/**"]` 的规则若只把正文摆给模型看，模型无从知道它**只管 src**——
   * 它会拿这条去管别处的文件。范围必须随材料一起走。
   */
  readonly paths: readonly string[]
  /** 正文——**已摘掉 front-matter**（送模型的不该带上那段元数据）。 */
  readonly text: string
}

/**
 * **一条只读来源没能照常进来**（读不懂 / 读不到 / 被略过）——连**缘由**一起报。
 *
 * 两类都要说：**坏了**（YAML 读不懂、模式无效、超限、外部符号链接没配来源、目录成环）与
 * **取舍**（同目录 AGENTS 与 CLAUDE 是两份不同实体 ⇒ 采 AGENTS；同根同名规则 ⇒ Magic 优先）。
 * 后一类不是错误，但**同样不能静默**——用户得知道自己写的那一份**没生效**。
 * 由头同权限域的 `RuleProblem`：「静默丢弃会让人对着一条不生效的规则发呆」。
 */
export type RulesProblem = {
  /** 出问题的来源（文件 / 目录的真路径；连路径都取不到时给用户写的那一串）。 */
  readonly path: string
  /** 一句人读得懂的话——说清**是什么、为什么、怎么办**。 */
  readonly message: string
  /**
   * 这一条的**分量**——两类都报，但**报法不同**（2026-09-20 裁）：
   *
   * - `error` ——**坏了**（YAML 读不懂、模式无效、超限、没配来源的外部链接、目录成环）：
   *   用户**必须知道**，因为它多半意味着「我写的那份规约压根没生效」。启动那句回执数它。
   * - `choice` ——**有意的取舍**（同根同名 ⇒ 原生优先；同目录两份不同实体 ⇒ 采 AGENTS）：
   *   这是**产品按设计做的选择**，不是故障。`--check` 里照说（用户要能查「我写的那份为什么
   *   没在管」），但**不计进「没能加载」的条数、不在启动时报警**——那份被顶掉的兼容规则
   *   本来就是**预期被顶掉**的，为它每次开屏报一句就是噪音。
   */
  readonly kind: 'error' | 'choice'
}

/**
 * **一次规约读取的产物**——文档 ＋ 没进来的那些（连同缘由）。
 *
 * `problems` 随产物一起走，**不分开取**：说「有哪几条没进来」与「进来了哪几条」是同一件事的
 * 两面，分两个入口就会有人只读一半——那正是「静默截掉关键约定后宣称已生效」。
 */
export type RulesLoad = {
  /** 当前适用的文档（去重后，按作用范围由外向内）。 */
  readonly documents: readonly ProjectRule[]
  /** 没进来的那些 —— 空数组＝全都照常进来了。 */
  readonly problems: readonly RulesProblem[]
  /**
   * **这一趟有没有丢掉材料**——`true` ＝「回来的是全的」这句话**不成立**。
   *
   * 由头（2026-09-20 裁）：停下的那几处**都报得出来**（上限 · 层级），但**消费方光看
   * `documents` 是看不出来的**——被挡在外面的那些**压根不在列表里**，于是「目标上的规约
   * 都送到了吗」这个问题会被答成「送到了」。对话域据本字段把那种情形**当成未送达**处理：
   * 宁可停下来明说，也不在规约没齐的情况下动手（不静默执行）。
   *
   * **两处来源，一个出口**（2026-09-20 三轮裁；四轮把前者的判据说全）：份数 / 总量到顶，
   * 与**发现面没看成**（扫描层级到顶 · 目录读不动——底下那一摊一份都没看过，见
   * `@magic/resources` 的 `tryLook`）。判据都不是「读到了什么」，而是
   * 「**有没有该看而没看到的地方**」：只报一句错、照旧放行，等于说「没读到也不要紧」。
   *
   * ⚠️ 它说的是**这一趟的完整性**，不是「仓库里有问题」——目录里多到超过上限，正常读取
   * 也是 `true`。**具体是哪一处丢的，由 `problems` 说**（这一位只答「全不全」）。
   */
  readonly truncated: boolean
}

/**
 * **项目规约的来源面**（执行域实现）——**文件读取在执行 / 基础设施边界**。
 *
 * 分工（技术方案 · 记录：读在边界、选与装配在对话侧）：
 * - **本端口**只做「**有什么、在哪儿、是哪一版**」——发现 · 读取 · 解析 · 去重 · 诊断；
 * - **选哪些、什么时候送**归对话侧（`@magic/conversation`）：它是唯一知道「这一轮在动哪儿」
 *   的一层；
 * - **谁来源、允许读哪些**归装配：用户显式配置的补充来源随构造入参进实现。
 *
 * 文件读取异步完成，按文件检查取消；超限报 `problems`，不静默截断。
 *
 * **只读**——本端口不写盘、不改任何东西；来源是**只读材料**，与「工作区执行范围」是
 * 两份互不相干的东西（能从这儿读到，不等于能对它执行工具）。
 */
export interface ProjectRules {
  /**
   * 按目标求**当前适用**的规约。
   *
   * - `targets` ＝ 本会话**接触过的**目标路径（累积、去重；相对按默认根、绝对须落根内，
   *   与沙箱同一条解析规则）。**空数组**＝只取各根一级的规约（会话开局那一趟）。
   * - 适用的三类：各根一级的目录规约与规则文档 · 目标**祖先目录**里的目录规约 ·
   *   **模式命中该目标**的条件规则文档。
   *
   * ⚠️ **限度（如实记，不假装没有）**：任意 shell 字符串实际会碰哪些文件**静态推不出来**
   * （`cd src && ./build.sh` 就是现成的反例）。故 `exec` 一类没有路径参数的调用，其范围
   * 按**执行 cwd**（＝工作区默认根）算——那几条根一级的规约在会话开局就已经送达了。
   */
  load(targets: readonly string[], signal?: AbortSignal): Promise<RulesLoad>
}

// —— 技能（U33）——

/**
 * 技能目录的**入口**——同作用域内的两个来源，次序即优先级（原生在前、兼容在后）。
 *
 * 与项目规约的两个入口（`AGENTS.md` / `CLAUDE.md`、`.magic/rules` / `.claude/rules`）
 * **同一条产品原则**：Magic 自身的入口第一，兼容入口只提供**输入格式**（`SKILL.md`）。
 */
export type SkillOrigin = 'magic' | 'agents'

/**
 * 技能的作用域——**在哪儿被发现的**（同名项靠它区分，不靠目录顺序）。
 *
 * - `project` —— 工作区根下的 `<root>/.magic/skills` / `<root>/.agents/skills`；
 * - `user` —— 用户目录下的 `~/.magic/skills` / `~/.agents/skills`；
 * - `configured` —— 用户**显式配置**的补充目录（`skills.sources` 点名的那些）。
 *
 * **项目优先于用户**：同名时项目那份是「这个项目的做法」，用户那份是「我这台机器的习惯」。
 * `configured` 排在最后——**「Magic 自身第一」**用在这儿＝默认两处（项目、用户）才是主，
 * 用户点名的补充目录是外来的（与 `ProjectRule.kind` 把 `source` 排最后同一条理由）。
 */
export type SkillSource = 'project' | 'user' | 'configured'

/**
 * **一个被发现的技能**——只有元数据（名称 / 描述），**不含正文**。
 *
 * 这是「启动只取得名称与描述」那句话在契约上的落点：列表可以便宜地取（一个目录一项、
 * 读一份 `SKILL.md` 的 front-matter），正文另有一趟（`Skills.readMain`）。
 * 正文若跟着列表一起走，那么每次装配提示词都要把仓库里所有技能的全文读一遍——
 * 「未选中不加载」是设计要的行为，不是优化。
 *
 * **格式依据**＝Agent Skills 规范（`SKILL.md`：YAML front-matter 的 `name` / `description`
 * ＋ Markdown 正文）。**Magic 定义选择、权限与生命周期，外部格式只作适配**——
 * `disable-model-invocation` 控制模型是否可主动发现并调用该技能（缺省 `false`）；
 * 上游的 `allowed-tools` / `user-invocable` / `license` / `metadata` 等扩展字段宽容忽略，
 * 不授予 Magic 的任何权限。
 */
export type Skill = {
  /**
   * 名称——取自 front-matter 的 `name`；它与目录名一致（规范要求，不一致按无效报出）。
   *
   * ⚠️ **它不是身份**：同名技能可以来自不同来源，二者都在列、都能被明确选中。
   */
  readonly name: string
  /** 描述——取自 front-matter 的 `description`（模型据它选用，人据它浏览）。 */
  readonly description: string
  /**
   * **技能目录的真路径**（软链接解析之后）——**身份**就在这儿。
   *
   * 选定的引用带的是它（`SkillRef.path`），读取按它归位：同名两个来源因此分得开，
   * 而「失效不换同名项」也才有判据——按同一个真路径找不回来，就是真失效了。
   *
   * 它同时是**读取的边界**：技能内的引用（`references/x.md`）只能落在这棵子树里，
   * 越不出去；但这**不是执行授权**——符号链接解析后的目录是只读来源，
   * 不扩大执行范围（能从这儿读到，不等于能对它执行工具）。
   */
  readonly path: string
  readonly source: SkillSource
  readonly origin: SkillOrigin
  /**
   * **来源的人读标签**（如「项目 .magic/skills」）——由**发现处**产出（它才知道这一份
   * 是从哪一类来源的哪个入口长出来的），此后一路照印：系统提示词的目录块、`--check`
   * 那一行、回执、记录里的 `UsedSkill.label` 用的是**同一串**。
   *
   * 一处产出、多处照印的理由同 `GrantRow.describe`：措辞若在两处各写一遍，
   * 改一处就会漏另一处（而它恰好是用户用来分辨同名技能的那一眼）。
   *
   * ⚠️ **位置那一段只在名字没说的时候补**（U33 独立验收退回①）：名字取自 front-matter、
   * 不取目录名，故「同一作用域同一入口下两份同名」真会出现——那时前两段逐字相同，
   * 用户在候选列表里认不出哪份是哪份。故标签补上它所在的那个目录名
   * （`项目 .magic/skills/first`），**除非那个目录名与技能名相同**（那就不带新信息，
   * 只会在草稿行与回执上白白重复一个名字）。限度与完整起见见
   * `@magic/resources` 的 `sourceLabelOf`。
   */
  readonly label: string
  /** 是否禁止模型自主调用（`disable-model-invocation`，缺省 `false`）；仍可通过用户 `/name` 显式触发。 */
  readonly disableModelInvocation?: boolean
}

/**
 * **一处技能没能照常进来**（读不懂 / 读不到 / 被顶掉）——形态与由头同 `RulesProblem`：
 * 静默丢弃会让人对着一个不生效的技能发呆。
 *
 * - `error` —— **坏了**（`SKILL.md` 缺失 / front-matter 读不懂 / 名称不符规范 / 超限）；
 * - `choice` —— **有意的取舍**（同名：原生顶掉兼容、项目顶掉用户）——产品按设计做的选择，
 *   不是故障；用户要能查「我写的那份为什么没生效」，但不该每次开屏被报一句。
 */
export type SkillProblem = {
  /** 出问题的来源（技能目录或文件真路径；连路径都取不到时给用户写的那一串）。 */
  readonly path: string
  /** 一句人读得懂的话——说清**是什么、为什么、怎么办**。 */
  readonly message: string
  readonly kind: 'error' | 'choice'
}

/**
 * **一次技能发现的产物**——都发现了哪些（按优先级排序）＋ 没进来的那些（连同缘由）。
 *
 * 与 `RulesLoad` 同一条姿势：**两件一起走**，不分开取——说「有哪几个没进来」与
 * 「进来了哪几个」是同一件事的两面。
 *
 * **没有 `truncated` 这一位**：技能树的形状是死的（一层目录、每目录一份 `SKILL.md`），
 * 发现面没有「扫不进去的深处」可言；份数上限仍然有（超限的报成 `problems`，
 * 但它读得到的有哪些是确定的，不像规约那样「没读到的可能正是关键那一份」）。
 */
export type SkillCatalog = {
  /** 发现到的技能——**次序即优先级**（项目 → 用户 → 配置；同作用域内原生 → 兼容）。 */
  readonly skills: readonly Skill[]
  /** 没进来的那些——空数组＝全都照常进来了。 */
  readonly problems: readonly SkillProblem[]
}

/**
 * **按需读到的一份技能材料**——读到的是哪一份，正文是什么。
 *
 * **不算内容版本**（2026-09-21 用户已定）：技能材料**动态读取**——用的时候读当前内容，
 * 排队期间文件变了不是缺陷，故不需要 hash / 版本串来锚定「是哪一版」。
 * 记录侧留下的仍是**来源身份 ＋ 当时实际送出去的正文**（见 `UsedSkillEntry`），
 * 两者足够说明「当时用了什么」；材料本身不背「版本」这个概念。
 */
export type SkillMaterial = {
  /** 读的是哪一个技能（身份随材料一起走——材料自己说得出自己从哪来）。 */
  readonly skill: Skill
  /**
   * 正文——主文＝去掉 front-matter 的 `SKILL.md` 正文；引用＝那份文件的原文。
   *
   * **限长、超限即失败**（不给半截正文）：模型按这份材料干活，掐头去尾的指令比没有更坏。
   */
  readonly text: string
}

/**
 * 一次技能读取的结果——**判别式，不抛**（与 `ToolResult` 同法）。
 *
 * 失败是**正常结果的一种**：技能目录被删了、`SKILL.md` 读不懂、引用的文件不在、
 * 越出了来源边界——这些都要**定位到来源、如实说清**，而不是一句异常。
 * 显式选定的技能读不到时，这一次交代**不跑**（不换同名项、不忽略技能继续）——
 * 那条判断在对话域，「读不到」这个事实在这儿。
 */
export type SkillRead =
  | { readonly ok: true; readonly material: SkillMaterial }
  | { readonly ok: false; readonly reason: string }

/**
 * **技能来源面**（执行域实现）——与 `ProjectRules` 同一处境、同一分工：
 *
 * - **本端口**只做「**有什么、在哪儿、读到的是什么**」——发现 · 读取 · 解析 · 去重 · 诊断；
 * - **选哪些、什么时候送**归对话侧：显式选定随提交、模型自主选用经受限读取入口；
 * - **谁来源、允许读哪些**归装配：用户配置的补充目录随构造入参进实现。
 *
 * **不记内容版本**（2026-09-21 用户已定）：材料**动态读取**——用的时候读当前内容，
 * 排队期间文件变了不是缺陷，故不必也不许拿 hash 锚「是哪一版」。
 *
 * ## 一次只读一棵小树，但**每次现扫**
 *
 * 与规约同法：不设全仓 watcher、不缓存——改过的技能下一趟就是新的（验收明写：
 * 「使用技能后修改源文件，再开会话：新调用按刷新后的来源取得内容」）。
 *
 * ## 两条边界（都是代码里唯一的入口，不靠自觉）
 *
 * - **只读**——只有 `readdir` / `readFile` / `realpath` / `stat`，一个写操作都没有；
 * - **不能借加载器读任意文件**——发现面只有三处（项目两处、用户两处、用户点名的补充目录），
 *   读取面只有两处（**已发现身份的**技能目录，与它**来源内**的相对引用）。
 *   一个越出技能目录的引用（`../..`、绝对路径）不是「读不到」，是**不许读**。
 *
 * 文件读取异步完成，取消在继续扫描下一项前生效。
 */
export interface Skills {
  /**
   * 发现——名称 / 描述 / 身份（**不读正文**）。
   *
   * 每次调用现扫：目录名与 `SKILL.md` 的 front-matter 就是全部代价，量级同配置加载。
   */
  discover(signal?: AbortSignal): Promise<SkillCatalog>

  /**
   * 取**主文**（`SKILL.md` 正文）——按身份（名称 ＋ 真路径）归位。
   *
   * 两个参数**缺一不可**：只给名称的话，同名两条会静默取到先发现的那一条，
   * 而「不能静默选错技能」要求给的是**明确的身份**。找不到那一对（改名 / 删除 /
   * 来源变了）＝ `ok: false`，**不退回同名项**。
   */
  readMain(name: string, path: string, signal?: AbortSignal): Promise<SkillRead>

  /**
   * 取**来源内的引用**（`references/x.md`、`REFERENCE.md`…）——相对技能目录。
   *
   * `relative` 必须是**相对路径且落在技能目录内**：绝对路径、`..` 越出、经软链接绕出去，
   * 一律拒绝（那是「越出技能来源」，仍经各自边界——不因为它在技能里就放行）。
   */
  readReference(name: string, path: string, relative: string, signal?: AbortSignal): Promise<SkillRead>
}

// —— 材料（文件 / 目录引用 · U36）——

/**
 * **一条要带的材料**（用户用 `@` 明确选定的那一份）——按身份归位。
 *
 * - `kind` —— 文件还是目录（目录**只取有界清单**，内容后续按需读）；
 * - `source` —— **身份**：那条路径的真身（选定那一刻解析出来的绝对路径）；
 * - `external` —— **工作区之外的那一个**：用户明确选定之后才带这一位。它取的是一份
 *   **只读附件**——读一次内容，**不扩大任何工具的可写范围**（沙箱的根一条都不动）。
 *   目录不给这一位：外部目录的递归列出不属于「单个外部材料」。
 */
export type MaterialRequest = {
  readonly kind: 'file' | 'dir'
  readonly source: string
  readonly external?: true
}

/**
 * **取到的一份材料**——来源身份 ＋ 本次实际交付的内容。
 *
 * - `path` —— 真路径（身份；记录侧 `InputRefEntry.source` 用它）；
 * - `label` —— 人读的来源写法（写进正文的那一段 / 工作区外的绝对写法）：模型面前
 *   材料的抬头要用它对上「用户说的是哪一份」；
 * - `text` —— **本次实际交付的内容**（文件的当前内容 / 目录的有界清单）；
 * - `truncated` —— 文件内容到上限为止（**如实标**，不假装读全了）；
 * - `omitted` —— 目录清单没列出来的项数（**不静默少列**：模型要知道还有没看见的）。
 */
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
  /**
   * **一张图片**（U37）——**取的是字节，不是文本**。
   *
   * 二进制不当文本解码（那正是三、只收文本那一条要挡的）；图片是那条规矩的**例外出口**：
   * 它本来就不是文本，送模型走的也是**图像部件**（`UserContentPart`）而不是字符串。
   *
   * - `mime` —— 按**字节**认出来的那一种（不是按扩展名猜的）：扩展名与内容不一致时
   *   以内容为准（内容才是供应商真正要吃的东西）；
   * - `name` —— 文件名（人读；屏上与历史行报得出的那一个）；
   * - `bytes` —— 本体。**写进记录的那一步由对话域转 blob**（blob 写权唯一归记录域，
   *   本端口只把字节交出去，不自己落库——同 `Sandbox.read` 的姿势）。
   */
  | {
      readonly kind: 'image'
      readonly path: string
      readonly label: string
      readonly name: string
      readonly mime: string
      readonly bytes: Uint8Array
    }

/**
 * 一次材料读取的结果——**判别式，不抛**（与 `ToolResult` / `SkillRead` 同法）。
 *
 * 失败是**正常结果的一种**：文件不见了、是二进制、超了上限、工作区外没被选定——
 * 这些都要**指着那一份如实说清**（哪一份、为什么、怎么办）。显式选定的材料取不到时，
 * 这一次交代**不跑**（不发残缺输入——那条判断在对话域，事实在这儿）。
 */
export type MaterialRead =
  | { readonly ok: true; readonly material: Material }
  | { readonly ok: false; readonly reason: string }

/**
 * **成套取**的结果——一次交代里的材料是**一并送到**的：一个取不到，整条不跑。
 *
 * 为什么不成套不行：用户那句交代里几份材料指向几件事（「按 @需求.md 改 @src/login.ts」），
 * 少一份就不是他要的那件事了。半套送出去，模型会按一份残缺的现场动手。
 */
export type MaterialLoad =
  | { readonly ok: true; readonly materials: readonly Material[] }
  | { readonly ok: false; readonly reason: string }

/**
 * **材料来源面**（执行域实现）——与 `ProjectRules` / `Skills` 同一处境、同一分工：
 *
 * - **本端口**只做「**这条路是什么、读到的是什么**」——解析 · 判定 · 有界读取 · 诊断；
 * - **选哪些、什么时候送**归对话侧（它按用户交代里的引用取）；
 * - **谁是工作区、允许读哪些**归装配（工作区根与用户配置随构造入参进实现）。
 *
 * ## 三条边界（都是代码里唯一的入口，不靠自觉）
 *
 * - **只读**——没有写面。能从这儿读到，不等于能对它执行工具；
 * - **越界即拒**——工作区外的路径**不因输入 `@` 或粘贴而获准**；唯一进口是
 *   `MaterialRequest.external`（用户明确选定那一个），且只收**单个文件**；
 * - **二进制不当文本**——按路径引用只收文本材料；二进制给出确定的拒绝与出口
 *   （让模型用工具去处理），不糊一串乱码进上下文。
 *
 * **图片是这条规矩的例外出口**（U37）：它**也不是文本**，但有一条正当的去处——
 * 作为**图像部件**送模型（见 `Material` 的 `image` 支）。判据是**字节**（认得出来才算），
 * 不是扩展名：扩展名说是图片而内容不是（截断 / 根本不是图）＝**确定的拒绝**，
 * 不退回按文本读、更不假装送出去了。
 *
 * ## 路径候选是同一个面
 *
 * `candidates` 只回答「有这么一条吗、它是文件还是目录」——**不读内容**。放在同一端口上
 * 是因为它与读取走的是**同一棵只读树、同一条解析规则**；两条入口各写一遍解析，迟早分叉。
 */
export interface Materials {
  /**
   * 按身份取材料——**成套**（见 `MaterialLoad`）。
   *
   * ⚠️ **现读**（2026-09-21 用户已定）：不冻结排队期间的文件、不算 hash、不做版本；
   * 排队期间源文件变了不是缺陷。记录侧留下来的是**这一次实际交付的那一份**
   * （`InputRefEntry.text`），历史因此不被后来的修改重写。
   */
  load(requests: readonly MaterialRequest[]): Promise<MaterialLoad>

  /**
   * 路径候选——`@` 之后边打边列（`query` ＝ 用户打的那一段，可以是空串）。
   *
   * 三条分寸：
   * - **只列一层**：`query` 落在一个目录上就列它下面那一层，不递归；
   * - **有界**：超过上限由调用方（装配的答复）说一句「还有更多」，不静默截；
   * - **工作区外只认打全的那一条**：外部路径**不做目录浏览**（那是「`@` 即获准浏览」），
   *   但用户**打全的那一条**照实回一行——选定它才是那个明确的动作。
   */
  candidates(query: string, limit: number): Promise<PathCandidates>
}

/**
 * 一次候选查询的产物——**行 ＋（有则）一句说明**。
 *
 * `note` 说的事：列到头了（「还有 N 条——接着打几个字收窄」）· 这一条为什么一条都不给
 * （工作区外只收单个文件 / 这个写法读不了）。**不静默**：一条都不给与「这里就是空的」
 * 是两件事，用户得知道是哪一种。
 */
export type PathCandidates = {
  readonly rows: readonly PathCandidate[]
  readonly note?: string
}

/**
 * 一条路径候选——`Materials.candidates` 的产物（事件面照它列一排，见 `PathCatalogRow`）。
 *
 * `path` 是真路径（选定即身份）；`display` 是**写进正文的写法**（相对默认根，或绝对）。
 */
export type PathCandidate = {
  readonly path: string
  readonly display: string
  readonly kind: 'file' | 'directory'
  readonly external: boolean
}

// —— 网页工具（U72 · U94）——

/**
 * **网页服务**（U94）——两项内置工具共用的取材面（工具域 → 执行域）。
 *
 * 首版固定接 DeepSeek 官方服务：`fetchPage` 与 `search` 只发请求、返回原始资料，
 * 不做提炼、不做综合、不自行抓页。服务的 HTTPS 地址固定，不由模型或参数指定。
 *
 * 为什么它是一条端口，而不是让工具自己 `fetch`：**出网是边界动作**（与沙箱同一条理由）。
 * 统一的一处实现管 HTTP、认证、错误分类与取消。
 *
 * 入参是**写的那个地址**（未经归一的原话）：归一与拒绝都在实现里做一次
 * （`webTargetOf`——**它再走一遍**，不假设调用方替它判过）。
 */
export interface WebSource {
  fetchPage(url: string, opts?: { readonly signal?: AbortSignal }): Promise<PageFetch>
  search(
    input: { readonly query: string },
    opts?: { readonly signal?: AbortSignal },
  ): Promise<WebSearchOutcome>
}

/** 取回的结果——取到了 / 没取到。 */
export type PageFetch = PageFetchOk | PageFetchFailure

export type PageFetchOk = {
  readonly ok: true
  /** 归一之后的地址（可能与给的那个不同：`http` 升了 `https`）。 */
  readonly url: string
  /** 服务给的标题；缺失时为空字符串（**不补造**）。 */
  readonly title: string
  /** 服务给的 Markdown 正文——Magic 直接采用，不再自行抓取、预检或比对。 */
  readonly markdown: string
}

export type PageFetchFailure = {
  readonly ok: false
  /** 给模型看的一句话（它据此改法）。 */
  readonly reason: string
}

/**
 * 一条搜索结果——**服务给的原始资料**（不综合、不改写）。
 *
 * `title` 可能为空（服务没拿到）；`date` / `summary` 可能缺失——**缺就是缺**，
 * 工具成形时如实标明，不补造。
 */
export type WebSearchItem = {
  readonly title: string
  readonly url: string
  readonly date?: string
  readonly summary?: string
}

/** 一次搜索的产物——逐条资料 / 一句缘由（失败是返回值的一种，不抛）。 */
export type WebSearchOutcome =
  | { readonly ok: true; readonly results: readonly WebSearchItem[] }
  | { readonly ok: false; readonly reason: string }

/**
 * **提炼面**（U72）——**一次按问题提炼**的模型调用（工具域 → 模型域）。
 *
 * ## ⚠️ 这是「工具可以调模型」那条护栏唯一的开口
 *
 * 设计（工具执行与权限 ·「工具可以调模型——但只到"终点"为止」）把这一手限定在**一个用途**：
 * **把大块内容按一个问题提炼掉**。本端口就是那个用途的形状——
 *
 * - **它没有「工具」这个参数**：「那次调用不带任何工具」不是实现自觉，而是**这个面根本
 *   交不出去**（`ModelRequest.tools` 没有来处）。⇒ 深度恒为 1，工具生不出工具；
 * - **它不是通用能力**：「不做一般化」那条口径落在这里——要再开口，是**再加一条这样的
 *   窄端口 ＋ 一次裁决**，而不是把某个「随便调模型」的方法挂到工具的执行现场上。
 *
 * 因此**只有被点名的工具**拿得到它：`defineWebFetchTool` 的构造入参里才有这一位
 * （`skill` / `plan` 那几件是从 `options.tools` 追加出口进来的，本件同路），
 * 工具域的全局执行现场（`ToolRunContext`）**一个字都没多**。
 *
 * ## 那次调用进不进记录
 *
 * 它是**真发生的一次调用**（用量与错误都算数），但**不是主会话的一轮**：正文不回主会话
 * 上下文，模型的事件也不转发给外壳（否则外壳会把提炼出来的那段字当成助手的答复渲染出来
 * ——压缩摘要那一趟正是同一条处置，见 `compact.ts` 的 `summarize`）。
 */
export interface PageDistiller {
  distill(
    input: {
      /** 取的哪个网页（进提示词，让模型知道这段话的来路）。 */
      readonly url: string
      /** 转成 markdown 之后的正文。 */
      readonly page: string
      /** 模型给的「我要知道什么」。 */
      readonly prompt: string
    },
    opts?: { readonly signal?: AbortSignal },
  ): Promise<DistillOutcome>
}


export type DistillOutcome =
  | {
      readonly ok: true
      readonly answer: string
      /** 这一趟**实际用的那个模型名**——回执据它说得出话（不然「用的哪个模型」只能靠猜）。 */
      readonly model: string
    }
  /** 配了，但这一趟没成（连不上 / 供应商报错 / 被掐断 / 没给出答案）——照普通失败办。 */
  | { readonly ok: false; readonly kind: 'failed'; readonly reason: string }

// —— 计划与历史（U34）——

/**
 * **回查历史的定位**（`history_read` 的参数面）——**两种定位不混用**：
 * - `before` —— 向前翻页的游标（取它**之前**的一页）；
 * - `entry` ＋ `offset` —— 一条已知记录（`offset` 只用于**该条长内容的续读**）。
 *
 * 两者同时给＝拒绝（见 `HistoryPage.note` 那条：不静默挑一个）。
 * ⚠️ **不接受会话 id**：三个辅助工具一律**绑定当前会话**（设计明写：不让模型任意指定
 * 其他会话、不接受数据库路径或任意 blob 路径——参数面里根本没有那些格子）。
 */
export type HistoryQuery = {
  readonly before?: RecordId
  readonly entry?: RecordId
  readonly offset?: number
}

/**
 * **一条回查到的记录**——**留住 id 与类别，内容按上限节选**。
 *
 * `truncated` ＋ `nextOffset` 是「节选」这对词的两半：前者说**这里不是全文**，
 * 后者给出**接着读的那一格**（读的人据此再要一次，而不是把半截当全份下结论）。
 * 二者**成对出现**（截了就一定给得了续读位置；没截就都不给）。
 *
 * ⚠️ **不许把节选伪报成全文**（工单明写）：`text` 只到上限为止，超出部分由上面那两位说话。
 */
export type HistoryEntry = {
  readonly id: RecordId
  readonly kind: EntryKind
  readonly text: string
  readonly truncated?: true
  readonly nextOffset?: number
}

/**
 * **一页有界记录**（`history_read` 的产物）——片段 ＋ 继续往前的位置。
 *
 * `nextBefore` ＝ **最早已返回那条的 id**：把它原样交回 `before` 就是下一页
 * （读的是它**之前**的记录，故**不会跳过**本页因篇幅未展开的那几条——那几条比它更早）。
 * 到会话开头了就不给（没有更早的了）。
 *
 * `note` —— 一句话说明（为什么一条都没有 / 定位用得不成立）；不给＝片段自明。
 */
export type HistoryPage = {
  readonly entries: readonly HistoryEntry[]
  readonly nextBefore?: RecordId
  readonly note?: string
}

/**
 * **模型侧的计划与历史读取面**（U34）——对话域实现、装配按**会话**绑定后注入工具域。
 *
 * ## 为什么在对话域而不在工具域
 *
 * 两件都有「**当前上下文到哪儿了**」这一层判断，而那是对话域的专利：
 * - `readPlan` —— 当前计划 ＝ `sessions.plan` 直接读数（O(1)）；
 * - `readHistory` —— 缺位置时从已提交覆盖上界向前读取，与上下文装配共享同一覆盖事实。
 *
 * 故工具域只拿这一对**只读回调**：它不认识记录、不认识上下文，也不经 shell 访问数据库
 * （工具域**不碰文件系统**——那条纪律照旧）。
 *
 * ## 两条边界（都在实现那一侧卡死，不押调用方自觉）
 *
 * - **绑定当前会话**：两个方法都不收会话参数——模型给不出第二个会话；
 * - **只读**：写笔记走更新工具那条**结果载荷**通道（`ToolResult.plan`），
 *   本面一个写口都没有（读与写各走各的路，读面没法被拿来改记录）。
 *
 * 返回**都是异步**：记录读取本就是异步的（`RecordsService` 的那条口径），
 * 读面不另造一套同步壳。
 */
export type PlanReader = {
  /** 当前计划笔记（内容 ＋ 记录位置）——没建立过为 `{ entry: null, plan: null }`。 */
  readPlan(): Promise<PlanSnapshot>
  /** 同会话内有界的一条回查入口（见 `HistoryQuery` / `HistoryPage`）。 */
  readHistory(query: HistoryQuery): Promise<HistoryPage>
}

/** 装配 → 控制域（外壳经传输接入）。 */
export interface ControlHub {
  /** 命令 → 各域。 */
  bind(routes: CommandRoutes): void
  /** 接**内核侧**一端（`KernelTransport`）——外壳侧一端由外壳自持。 */
  attach(transport: KernelTransport): void
}

// ══ 端口内类型 ════════════════════════════════════════════════════════

// —— 对话域 ——

// `UserInput` 与命令负载 `InputSubmit` 同一形态，定义在 control.ts（不在此重复）。

// —— 模型域 ——

/**
 * **用户消息里的一件内容部件**（U37）——文字，或一张图片。
 *
 * 图片**不是文本的另一种写法**：它有独立的部件形态，供应商适配据 `mime` 拼成自己的
 * 图像参数（OpenAI 兼容那一路是 `image_url` 的数据 URL）。把它编码进字符串再让下游
 * 解出来，等于让「模型到底看没看到那张图」这件事只能靠猜。
 *
 * ⚠️ **字节在这里**（`data`）：装配那一刻从记录里取回。取回失败＝**这一条不跑**
 * （不静默退化成纯文字请求——设计明写：不允许「有路径就算已经送过图」）。
 */
export type UserContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      /** MIME（按字节认出来的那一种）。 */
      readonly mime: string
      /** 图片字节本体。 */
      readonly data: Uint8Array
    }

/**
 * 用户消息的正文——**一个字符串，或一串部件**。
 *
 * 纯文字（绝大多数消息）就是那个字符串：它**等价于**「一个文字部件」，这一条是唯一的口径
 * （两种写法不许各说一套）——故需要按部件遍历的消费者先过 `userPartsOf`（`@magic/model`
 * 的归一入口），别在各自那一处再判一次 `typeof content === 'string'`。
 *
 * 带图的那一刻必须是部件：**文字与图片按用户安排的顺序**进请求（设计 · 文件与图片：
 * 「文字与图片按用户安排的顺序进入模型请求」），而顺序只有串起来的形态载得住。
 */
export type UserMessageContent = string | readonly UserContentPart[]

/**
 * 模型消息（内核侧形态——供应商无关）。
 *
 * **上下文由对话域装配**——系统提示词即 `role:'system'` 的首条消息；工具结果回填即
 * `role:'tool'`（`callId` 配对**供应商侧**调用 id——见文件头注 ①）；条目里的 blob 引用
 * 在装配时解析为文本（按策略截断）（技术方案 · 领域划分 · 端口内类型）。
 */
export type ModelMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: UserMessageContent }
  | {
      readonly role: 'assistant'
      readonly content: string
      readonly toolCalls?: readonly ToolCall[]
      /**
       * **该次答复的思考**（U41）——供应商要求回传时带上（DeepSeek 的工具往返即此例）。
       *
       * 它是**这一家这一个模型**的协议内容，由适配决定送不送（不转发给其它供应商）；
       * 缺省＝不带（不带思考的答复、或这家不需要）。
       */
      readonly reasoning?: string
      readonly reasoningState?: ReasoningState
    }
  | {
      readonly role: 'tool'
      /** **供应商侧**调用 id——与发起它的 assistant 消息里的 `ToolCall.id` 配对。 */
      readonly callId: string
      /**
       * 工具名——**取件层回填需要**。不补就得从上下文里的 assistant 消息反查，
       * 而上下文压缩（阶段 3）正是设计目标——反查届时会**静默退化成空串**。
       */
      readonly name: string
      readonly ok: boolean
      readonly output: string
    }

/** 模型请求（内核侧请求形制）。 */
export type ModelRequest = {
  readonly messages: readonly ModelMessage[]
  readonly tools?: readonly ToolSpec[]
}

/**
 * 模型流——**双出口**：事件序列 ＋ 聚合结果。
 *
 * 结果随事件被消费而落定；提前 `break` 亦落定（以未完成态）——见技术方案 · 领域划分。
 */
export type ModelStream = {
  readonly events: AsyncIterable<KernelEvent>
  readonly result: Promise<ModelResult>
}

/**
 * 模型结束原因——词表**对齐取件层（SDK）的结束原因，接缝近恒等映射**
 * （技术方案 · 领域划分 · 端口内类型）。
 */
export type ModelFinishReason =
  | 'stop'
  | 'tool-calls'
  | 'length'
  | 'content-filter'
  | 'error'
  | 'other'

/**
 * 模型聚合结果。
 * `finishReason` **可缺**——供应商未给 / 出错 / 提前 `break` 时缺省；
 * 「是否走完」由 `complete` 表述（技术方案 · 领域划分 · 端口内类型）。
 */
export type ModelResult = {
  readonly finishReason?: ModelFinishReason
  readonly usage?: ModelUsage
  readonly complete: boolean
  /** 供应商思考协议的回传数据，随助手记录持久化。 */
  readonly reasoningState?: ReasoningState
  /**
   * 模型本轮请求的工具调用——**循环据以回填**（面向端口者不解析事件流拼装）。
   * 注：`model.delta(toolcall)` 是**流式片段**，事件流拼不出归属——故聚合结果必须载它
   * （双出口设计的完成，非重复）。
   */
  readonly toolCalls?: readonly ToolCall[]
}

/**
 * 兼容接口的显式通道声明。未声明时保留正文，不按模型名或标签内容自动推断。
 * 官方适配已经选择分离格式时以接口协议为准，不再切分 content。
 * inlineThinking 仅供必须使用内嵌协议的兼容接口；字面标签与控制标记仍可能歧义。
 */
export type ModelTraits = {
  readonly inlineThinking?: { readonly tag: string }
}

/**
 * token 用量——一次模型调用的**实际读数**（U41 改形：各字段**分别允许未知**）。
 *
 * ## 口径（设计 · 模型与上下文「用量归一」）
 *
 * - `inputTokens`——本次**完整**输入消耗（**含**已计入输入的缓存部分）；
 * - `outputTokens`——本次**完整**输出消耗（**含**该供应商计入输出的思考部分）；
 * - 缓存读/写、思考——**仅作可选细分**：它们已经含在上面两个数里，
 *   **不能再与它们相加**（DeepSeek 的 `prompt_tokens` 已等于缓存命中与未命中之和，
 *   再加 `prompt_cache_hit_tokens` 就是重复计数）。
 *
 * ## 未给 ≠ 0
 *
 * **每一格分别是可选的**：服务端**明确返回 0 才是 0**，没回来就是**不知道**
 * （原实现「缺一个就补零」已按设计撤销）。消费者同样不许把缺省再次补零。
 *
 * `totalTokens` 保留**供应商自己给的定义**；未给且无法完整推导时保持未知
 * （不从两个分项自己加一个出来冒充）。
 */
export type ModelUsage = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  /** 供应商给出的总用量——保留其定义（本域不自己加一个顶上）。 */
  readonly totalTokens?: number
  /** 细分 · 缓存读——**不得与 `inputTokens` 相加**（它已含在里面）。 */
  readonly cacheReadTokens?: number
  /** 细分 · 缓存写——同上。 */
  readonly cacheWriteTokens?: number
  /** 细分 · 思考——**不得与 `outputTokens` 相加**。 */
  readonly reasoningTokens?: number
}

// —— 工具域 ——

/**
 * 工具调用（模型请求的一次调用）。
 * `id` 是模型返回的原始调用 ID，记录与协议往返原样保留，不从内部记录号重新生成。
 */
export type ToolCall = {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  /**
   * 参数**解析不出**（模式不符 / JSON 残缺）——工具域据以决定回填什么。
   * 不靠各消费者重新解析参数串（重复劳动，且丢掉「哪一次调用坏了」的定位）。
   */
  readonly invalid?: boolean
  /**
   * **参数不成形时，供应商给的原文**（U84 · 缺陷 D42）——已脱敏、已按上限截断。
   *
   * 只在**给了、但收不成参数对象**时在场（见契约 `EventDataOf['tool.call'].rawArgs`：
   * 那一位是它的落点）。**这一位是诊断材料，不是参数**：权限域 / 沙箱 / 装配都不读它
   * （`args` 才是参数），谁都不许拿它当「模型其实说了什么」去执行。
   */
  readonly rawArgs?: string
  /**
   * **外部工具的注册表身份**（U38）——这一位在＝这是一次**外部调用**。
   *
   * **来处唯一**：分发查到工具定义之后附上（`ToolDefinition.external` → 此位），
   * 权限域据它取真实来源与「外部操作」那条呈现口径。**模型侧给不出这一位**——
   * 模型给的是名字与参数，名字对不对由注册表说了算（参数里写个 `server` 字段冒充来源
   * 在这儿一文不值）。名字像外部工具而注册表里没有 ⇒ 这一位缺席，权限域仍按外部从严
   * （见 `analyze`），但材料会说明它**不在已配置的工具表里**。
   */
  readonly external?: ExternalToolRef
  /**
   * **这次调用经由哪一台可信中转服务**（U94）——网页工具给的是 DeepSeek 的服务域。
   *
   * **来处唯一**：分发查到工具定义之后附上（`ToolDefinition.via` → 此位）。
   * 权限域据它把「往目标页发」与「经哪家中转」写进同一次授权；**模型侧给不出这一位**。
   */
  readonly via?: string
}

/**
 * 工具结果——**载两样输出**（一字之差，别混）。
 *
 * - `output` ＝**面向模型的文本**（按上限截断）——回填给模型看的那份；
 * - `content` ＝**记录侧形态**（内联或 blob 引用）——**即该次 `tool.result` 事件的
 *   `output`，两者同物**。
 *
 * **两样都要**：只给文本，条目就只能当内联记——大输出下条目与事件**当场分叉**、重放丢尾巴；
 * 只给 Content，模型侧拿不到截断文本（blob 要取回才知道长度）。
 * `callRef` 同理——条目侧 `tool-result` 的 `call` 字段取它，**四事件才串得成一条链**。
 */
export type ToolResult = {
  readonly ok: boolean
  /** 面向模型的文本（按上限截断）。 */
  readonly output: string
  /** 记录侧形态（内联或 blob 引用）——即 `tool.result` 事件的 `output`。 */
  readonly content: Content
  /** 该次 `tool.call` 事件的 id（链引用）。 */
  readonly callRef: RecordId
  /**
   * **它对应哪一条模型调用**（`ToolCall.id`）——并发后条目不再相邻，重建上下文按它配对。
   * 与 `callRef`（事件 id）是两件事：这一位写在记录里，跨回放稳定。
   */
  readonly call?: string
  /**
   * **这一笔之后执行会话所在的目录**——`exec` 跑出来的真实位置（`ExecResult.cwd`）。
   *
   * 给外壳更新状态区那一格用；不从回执正文里认（那是给人看的文案，改个措辞就断）。
   * 其余工具与取不到目录的执行不带它。
   */
  readonly cwd?: string
  /**
   * **这一次调用交付了一份技能主文**（U33）——只有读技能的那件工具会带，其余一律不带。
   *
   * 由头：模型**自主**取技能时，「实际使用」的回执得由**知道那是哪一份材料**的人交出身份。
   * 说话的是工具（它读的），发回执的是对话域（只有它知道材料什么时候真进了模型请求）。
   * 中间这条结构化通道是必须的——**不能靠匹配结果正文的抬头去猜**（那是拿一句给人看的
   * 文案当跨域协议，改个措辞就断）。取**引用**那一趟不带它：「后续引用不重复报整项技能」。
   */
  readonly skill?: UsedSkill
  /**
   * **这一次调用交付了一份计划更新**（U34）——只有更新笔记的那件工具的成功结果会填。
   *
   * 与 `skill` 同一处境：说话的是**工具**（它才知道这次要写什么），而**落账与通报**归
   * 对话域（条目 ＋ 瞬时事件都由它落）。四个环节各归各位：
   * ① 工具**只核对参数**并交回这一位（**不自行先写记录**）；
   * ② 对话域把它随工具结果**一次**落进条目载荷（`ToolResultPayload.plan`）；
   * ③ 条目**追加成功之后**才发 `plan.changed`；
   * ④ 上下文与查询都从**那一条记录**取当前计划。
   * ——故「不先写计划再写工具结果」是结构上就成立的：这条通道上根本没有第二条写路径。
   *
   * ⚠️ **`null` ＝ 清空**（不是「没有这一位」）：理由与三态见 `ToolResultPayload.plan`。
   */
  readonly plan?: PlanNote | null
  /**
   * **这一趟读到哪儿了**（U63）——放行区那几件**读与搜索**的工具（`read` / `ls` / `grep` /
   * `glob`）**成功**时给：落点已归位成真路径（`WorkspaceService.resolve` 那一把尺子，
   * 与沙箱同源）。
   *
   * 由头：引用送达改成「模型按需自读」之后，**「引用了 ≠ 看过了」要配痕迹**——
   * 一次交代收束时，本次引用了、却没被读过的材料要说一句（设计 · 终端交互）。话说得出口
   * 的前提是**认得出「它读过哪一份」**，而那件事只有**执行的那一层**知道：模型给的是
   * 相对写法（`src/login.ts`），材料记的是真路径（`/ws/src/login.ts`），中间那一步归位
   * 发生在沙箱里。故照 `ToolResult.skill` 那条通道办——**由读的那一方交出落点**，
   * 不让对话域去猜（拿模型的原话与材料的写法做字符串比对，改个写法就错，且错向「说它没读」）。
   *
   * `covers`：
   * - `exact` —— 读的就是**这一处**（`read` 一个文件 / `ls` 一个目录）；
   * - `subtree` —— 读的是**这一处以下的全部**（`grep` 的内容搜索：落在它下面的材料都算碰过）。
   *
   * **不落记录、不进请求**（照 `skill` 的先例）：它是「这一轮怎么走的」的当下读数，
   * 依据自有别处（工具条目就在记录里）。
   */
  readonly read?: {
    readonly path: string
    readonly covers: 'exact' | 'subtree'
  }
  /**
   * **这一轮在工具结果处让出**。取网页缺少提炼模型时收束；协作登记有效等待时也沿此出口让出。
   *
   * ## 由头：这一种失败**不能**交给模型自己处置
   *
   * 其余失败都是「模型据此改法」——工具没成，它换个写法再试。这一条不是：模型能想到的
   * 「换个法子」全都**把整件事绕过去了**——工单原话：「它若改用 `exec curl` 去抓，**这一手
   * 就被整个绕开了**」。（省上下文正是这一件存在的理由，绕道之后一个字节都没省，而且
   * 主模型面前摆着的是整页原文。）
   *
   * 故它**就地收束这一轮**：工具结果照落（模型与用户都看得见「还没配、取不到」），
   * 但**不再开下一轮**（见 `agentLoop` 的 `runTurn` 收口）。
   *
   * ⚠️ **不落记录**（照 `skill` / `read` 的先例）：它是「这一轮为什么停」的当下事实，
   * 依据自有别处——那条工具结果条目就在记录里，说得出同一件事。
   */
  readonly halt?: true
  readonly background?: BackgroundWait | BackgroundFinish
}

// —— 权限域 ——

/**
 * 裁决上下文只携带工作区事实，不传端口。调用方先把文件目标解析为真实路径。
 * roots 与 declaredRoots 同序等长；声明写法继续供已有配置规则识别，路径准入只在闸门。
 */
export type PermissionContext = {
  /** **规范形**（根的身份）——`[0]` ＝默认根。 */
  readonly roots: readonly string[]
  /**
   * **声明原形**（用户认得的那个写法）——与 `roots` 同序等长。
   *
   * 单根且写法本来就规范时，它与 `roots` 逐字相同（那是多数情形：显式声明原形只是
   * 多一张表，**不改行为**）。
   */
  readonly declaredRoots: readonly string[]
  readonly defaultRoot: string
}

// —— 记录域 ——

/**
 * blob 存取——**写权唯一归记录域**（技术方案 · 记录 · 标量口径 v0）。
 * **取异步**——`bun:sqlite` 同步、文件读写异步，异步面容两者（技术方案 · 领域划分 · 端口内类型）。
 */
export type BlobStore = {
  put(data: Uint8Array | string): Promise<BlobRef>
  get(ref: BlobRef): Promise<Uint8Array>
}

// —— 执行域（沙箱原语）——

/**
 * `exec` 返回——**判别式**（技术方案 · 执行 · 原语形态）。
 *
 * 命令跑了 ＝ `ok: true`（`exit` 非 0 ＝**命令失败**，不是沙箱失败）；
 * 沙箱级失败 ＝ `ok: false` + `reason`。**错误＝返回值**（不抛）。
 *
 * ⚠️ **超时与启动失败不同形**（U69）：超时 =「**命令跑过了、被掐断**」，不是
 * 「压根没执行」——故它**照 `ok:true` 那一支带上两道流**（收尸时已经排空，只是原先没带出来）。
 * 启动失败（含目标改变）是**进程没起来**，没有输出可言，故不带。
 */
export type ExecResult =
  | {
      readonly ok: true
      readonly exit: number
      readonly stdout: string
      readonly stderr: string
      /** 超限截断（到 `maxOutputBytes` 为止）；大块转存归调用方。 */
      readonly truncated?: boolean
      /**
       * **命令结束时真正所在的目录**——沙箱从 shell 的退出钩子取回，不是调用方给的那个。
       *
       * 为什么要有它：`cd` 的结果若只活在这一条命令里，模型下一条就无法知道「我在哪」，
       * 只能每条重新 `cd` 一遍。有这一格，会话目录才能被沙箱记住、回执才能报真实位置。
       * 取不到（`exec` 换了 shell、目录已删一类）时缺席——不编一个值出来。
       */
      readonly cwd?: string
    }
  | {
      readonly ok: false
      readonly reason: 'timeout'
      readonly cleanup?: { readonly confirmed: boolean; readonly note?: string }
      readonly outputIncomplete?: boolean
      readonly message: string
      /**
       * **超时之后转成了后台**（`opts.onTimeout: 'background'`）——命令**没被收掉**，
       * 而是交出去接着跑：这里给认它的 id 与它的输出文件，结束时由后台那一套通知。
       *
       * 有这一格时 `cleanup` 缺席（进程还活着，没有「收尾」可言），`stdout`/`stderr`
       * 是交出去之前已经读到的**那一段**。
       */
      readonly background?: { readonly id: string; readonly outputPath: string }
      /**
       * **真报了的那条上界**——报文里那个数的**唯一出处**（调用方自己记的那份可能与之不符：
       * 换过沙箱实现、或调用方压根没给而上界另有其源）。工具域据它措辞。
       */
      readonly timeoutMs: number
      /** 被掐断前（或**交出去之前**）**已经产出**的输出——与 `ok:true` 那一支同形、同口径。 */
      readonly stdout: string
      readonly stderr: string
      /**
       * 这一份**不是全貌**。两种来由：
       * - 超了 `maxOutputBytes`（与 `ok:true` 那一支同一条规矩）；
       * - **转后台那一条**：回执里只带回「头一半」（尾巴还卡在流里，写进了输出文件）——
       *   有 `background` 时，`truncated` 与 `message` 说的是这件事，不是「命令被掐断」。
       */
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

/** 执行失败：超时或启动失败；工作区范围只在权限闸门裁决。 */
export type ExecFailureReason =
  | 'timeout' // 超时
  | 'spawn' // 启动失败
  | 'canceled'
  | 'cleanup'

/**
 * `exec` 选项——cwd 约束 · 流式回调 · 取消 · 超时 / 输出上限。
 * **毫秒 / 字节**；`maxOutputBytes` 缺省＝实现级常量（技术方案 · 执行 · 原语形态）。
 */
export type ExecOptions = {
  readonly cwd?: string
  /**
   * **超时上界**（毫秒）——`null` / 缺省 ＝ **不设上界**（一直等）。U69 起无缺省常量：
   * 「这条命令该等多久」没有全局答案，由调用方按手上的事给（设计 · 工具执行与权限）。
   *
   * ⚠️ **别拿 `0` 当「不设」**——读起来像「立刻超时」，而真值另有其形（`null`）。
   */
  readonly timeoutMs?: number | null
  readonly maxOutputBytes?: number
  /**
   * **超时之后拿它怎么办**——缺省 `kill`（按进程组收掉，已有行为）。
   *
   * `background`：不杀，交给后台继续跑（执行域构造时接了 `adopt` 才有这一形；没接时
   * 与 `kill` 同效）。由头：「这条命令比自己给的上界还长」不等于「这条命令该被删掉」——
   * 构建、装依赖、起服务都长这样，模型给的上界只是它愿意等多久。
   */
  readonly onTimeout?: 'kill' | 'background'
  /** 真正接管的那一下——工具把上下文里的后台端口接在这一格上（不接＝按 kill 处置）。 */
  readonly adopt?: (run: HandoverRun) => Promise<HandoverResult>
  /** 流式增量——实时回调；消费方转 `tool.output.delta` 事件（**不落库**）。 */
  readonly onOutput?: (delta: OutputDelta) => void
  /** 取消——中止在途（**返回不抛**）。 */
  readonly signal?: AbortSignal
}

/**
 * `read` 返回——读文件（**按行分段**，超长时分次读）。
 *
 * 落形态（U13）：`content` ＝**解码后的文本**（以整行收尾：本段最后一行的换行之后不再接
 * 半行）；`window` ＝**本段是哪几行、后面还有没有**；`truncated` ＝**不是文件全貌**，
 * **字段缺席＝没截**（与 `ExecResult.truncated` 同口径——缺省态不占位）。
 * 上限是**字节**：调用方可经 `Sandbox.read` 的 `opts.maxBytes` 指定（缺省＝实现常量 64 KiB）——
 * `truncated` 即「到上限（或 `opts.lines`）为止」，工具侧据 `window` 措辞（`edit` 放大到 1 MiB
 * 再读，仍超限才拒）。
 */
export type ReadResult = {
  readonly note?: Omit<import('./conversation/notes.ts').NotePage, 'cursor' | 'links'>
  readonly content: string
  readonly truncated?: boolean
  /** 本段的行范围与续读位置；`content` 是文件全貌时也照给（`from: 1`、`through: 末行`）。 */
  readonly window?: ReadWindow
}

/**
 * **一次读的是哪几行**——模型据它续读，不必再拿 `sed` / `head` 试。
 *
 * 行号 1 起，与 `grep` 报的行号、编译器报的行号同一套数法（这是**唯一**的地址空间：
 * 早先按字符偏移，模型拿到 `grep` 的行号也无从下手）。
 */
export type ReadWindow = {
  /** 本段第一行（1 起）。 */
  readonly from: number
  /** 本段最后一行（1 起，含）；空文件为 0。 */
  readonly through: number
  /** 文件总行数——**未统计时缺席**（大文件按 `next` 一页页读到底也照样可行）。 */
  readonly totalLines?: number
  /** 文件字节数（`stat` 给的，不额外扫）。 */
  readonly totalBytes: number
  /** 下一段的第一行；缺席＝已到文件末尾。 */
  readonly next?: number
  /**
   * **单行本身就超上限**时的那一行号——这一行没法按行续读（越界的是行，不是段），
   * 故 `next` 缺席，内容只给到上限为止。工具侧据此说「用 `grep` 或 `exec` 取这一段」。
   */
  readonly oversizedLine?: number
}

/**
 * `write` 入参内容——**收字节，不收引用**。
 *
 * 两选一：文本，或字节（`Uint8Array`）。
 *
 * **原 `blob` 支已撤**（技术方案 · 领域划分 · 端口内类型）：blob 存取归记录域、**写权唯一**，
 * 沙箱手上根本没有 blob 面、域间也不许私连——要写 blob 内容 ＝ **调用方先取回字节**再传。
 * 留着那一支只会让人以为传个引用就能落地，实际写个静默的空文件。
 */
export type WriteData = { readonly text: string } | { readonly bytes: Uint8Array }

/**
 * `list` 条目——名（必给）＋ 类型 / 尺寸（可选）。
 *
 * 两个可选位是**只增不改的兼容位**（既有桩只给 `name`）；真实现两件都给。
 * 名**不是路径**——相对被列的那个目录。
 */
export type ListEntry = {
  readonly name: string
  readonly kind?: 'file' | 'directory' | 'other'
  /** 字节数（仅文件——`kind: 'file'` 时有意义）。 */
  readonly size?: number
}

/**
 * `match` 命中——`glob` 只给 `path`；`grep` 另给行 / 列 / 该行文本。
 *
 * `path` ＝**根内的绝对路径**（沙箱解析后的真身——消费方不必再拼）。
 * 行 / 列**从 1 起**（人看的数，不是偏移量）。
 */
export type MatchHit = {
  readonly path: string
  readonly line?: number
  readonly column?: number
  /** 命中行原文（不含行尾换行）。 */
  readonly text?: string
  /** 为 true 表示这是匹配行前后的上下文行（非命中行本身）。 */
  readonly context?: true
}

/** 匹配模式——`grep`（内容搜索）/ `glob`（文件名匹配）**共用一条底**（技术方案 · 执行）。 */
export type MatchMode = 'grep' | 'glob'

/**
 * `match` 选项（grep / glob 共用底）。
 *
 * - `mode` —— 判别式：按内容搜、还是按名匹配（同一条原语的两个面）；
 * - `path` —— 搜索起点；缺省＝**默认根**（相对按默认根 · 绝对须落根内——与执行域同一判据）；
 * - `maxResults` —— 命中数**上限**，至多返回这么多条（`grep` 的「输出截断」据此：
 *   取满即**可能**还有更多——消费方按此措辞，不当作「恰好这么多」）；缺省＝实现级常量；
 * - `include` —— 仅 `grep` 模式生效：按文件名 glob 过滤（如 `*.ts` 或 `*.test.ts`）；
 * - `context` —— 仅 `grep` 模式生效：返回每条匹配行前后各 N 行上下文（非负整数）；
 * - `signal` —— 取消：中止在途，**返回已收到的**（不抛——与 `exec` 的取消同一姿态）。
 */
export type MatchOptions = {
  readonly mode: MatchMode
  readonly path?: string
  readonly maxResults?: number
  /** 仅 grep 模式生效：按文件名 glob 过滤（如 `*.ts` 或 `*.test.ts`）。 */
  readonly include?: string
  /** 仅 grep 模式生效：返回每条匹配行前后各 N 行上下文（非负整数）。 */
  readonly context?: number
  readonly signal?: AbortSignal
}

/** 本次解析的真实目标与身份快照；是否允许该操作由 PermissionGate 决定。 */
export type ResolvedPath = {
  readonly absolute: string
  /** 根外目标没有所属工作区根；不代表拒绝。 */
  readonly root?: string
  /** 真文件系统实现提供：null 表示解析时不存在；不是授权状态。 */
  readonly identity?: FileIdentity | null
  readonly parentIdentity?: FileIdentity
}

export type FileIdentity = { readonly dev: string; readonly ino: string }

// —— 控制域 ——

/**
 * 命令路由（装配 → 控制域，技术方案 · 领域划分 · 装配视图：`input.submit` / `turn.interrupt`
 * → 对话域；`model.switch` → 装配）。
 */
export type CommandRoutes = {
  onInput(input: UserInput): void
  onInputManage?(command: InputManage): void
  onInterrupt(): void
  /**
   * 换模型 → 模型域（装配接注册表的 `use()`）。
   *
   * 控制域**原样转手**（同 `onModelList` 的姿势）——它不认识注册表，也不知道换得成换不成；
   * 「切不动就不动」的判别式处置归**装配**（技术方案 · 领域划分 · 端口内类型）。
   */
  onModelSwitch(request: ModelSwitchRequest): void
  /**
   * 会话命令 → 对话域。
   *
   * 控制域**原样转手**（同 `onModelSwitch` 的姿势）——它不认识会话，
   * 也不知道开得成开不成；「打不开就不打开」的处置归对话域。
   */
  onSession(command: SessionCommand): void
  /**
   * 读侧命令 → 对话域（技术方案 · 领域划分：「读面走控制面，不靠装配偷接」）。
   *
   * 控制域**原样转手**（同 `onSession` 的姿势）——它不认识记录域、也不读条目；
   * 答复走事件（`session.history`，**不落库**）：命令面只发不收，回话一律经事件流。
   */
  onHistoryRead(session?: SessionId): void
  /**
   * 当前计划读侧命令 → 对话域（同 `onHistoryRead` 的处境与姿势）。
   *
   * 答复走事件（`plan.changed`，带 `requestId`）——**全文**下发，不裁剪：
   * 计划是面板的主数据，2026-11-24 起不再搭历史帧的车（见 `PlanRead`）。
   */
  onPlanRead?(session?: SessionId, requestId?: string): void
  /**
   * **goal 命令 → 对话域**（外部观测监工的目标设定与解除；目标不注入执行者上下文）。
   *
   * 控制域**原样转手**（同 `onSession` 的姿势）——它不认识 goal 持久面；
   * 落账与判决记录归执行器（独立两表），答复走事件（`goal.changed`，不落库）。
   */
  onGoal?(command: import('./conversation/control.ts').GoalCommand): void
  /** 按需现读当前 Git 上下文（不设后台监听/轮询），读数走瞬时事件 `git.state`。 */
  onGitRefresh?(): void | Promise<void>
  /** 查询当前项目工作树清单（`/wt`），答复走瞬时事件 `worktree.catalog`。 */
  onWorktreeList?(requestId?: string): void | Promise<void>
  /** 人工逃生切回 Primary Workspace（`/wt leave`），答复走瞬时事件 `worktree.catalog`。 */
  onWorktreeLeave?(session?: SessionId): void | Promise<void>
  /**
   * 模型条目表 → **装配**（它握着注册表——技术方案 · 装配视图 4）。
   *
   * 控制域**原样转手**（同 `onModelSwitch` 的姿势）——它不认识注册表，也不知道有哪些条目；
   * 答复走事件（`model.catalog`，**不落库**）：命令面只发不收，与 `onHistoryRead` 同一条路。
   *
   * **为什么归装配而不是模型域**：注册表是**进程级**的（选中的供应商不随会话漂，见
   * 装配的 `switchModel`），而模型域的网关是按会话实例造的那一束里的一件——
   * 条目表的真源在装配这一步，`model.switched` 的产出也早已收拢在这儿（缺陷 D16）。
   */
  onModelList(): void
  /**
   * **显式刷新模型信息**（U41）→ **装配**（它握着模型信息缓存与在途获取）。
   *
   * 与 `onModelList` 的分别：那条是**读**（新鲜就用、过期先回旧缓存再后台刷），
   * 这条是**明确要求现在就取一趟**——绕开有效期。答复同走 `model.catalog`。
   */
  onModelRefresh(provider?: string): void
  /**
   * **设为默认**（U41）→ **装配**（配置的写落点在它那一层，域不碰文件系统）。
   *
   * 与 `onModelSwitch` 的分别：那条改**当下**走谁（不写盘），这条写**配置里的默认**；
   * 两条**不做同一件事**，也不互相代劳。
   */
  onModelConfigure(request: ModelConfigureRequest): void

  /**
   * **管理面的连接一览**（U41）→ **装配**（它握着配置与凭据的读取）。
   *
   * 控制域**原样转手**（同 `onModelList` 的姿势）——它不认识配置，也不知道配了哪些连接；
   * 答复走事件（`provider.catalog`，**不落库**）：命令面只发不收。
   */
  onProviderList(): void
  /** **保存一条连接**（接入 / 改名 / 更新认证 / 改地址）→ 装配（写盘归它）。 */
  onModelOverride(request: Extract<import('./conversation/control.ts').Command, { type: 'model.override' }>): void | Promise<void>
  onProviderSave(request: ProviderSaveRequest): void
  /** **移除一条连接** → 装配（写盘归它；有引用时的处置见 `ProviderRemove`）。 */
  onProviderRemove(provider: string): void
  /**
   * **技能目录**（`/skills` 的读侧 · U33）→ **装配**（它握着执行域的发现面）。
   *
   * 控制域**原样转手**（同 `onModelList` 的姿势）——它不认识技能目录，
   * 也不知道发现了哪些；答复走事件（`skills.catalog`，**不落库**）：命令面只发不收。
   *
   * **为什么归装配而不是对话域**：技能来源面是**执行域的实现**，而把「用什么工作区 /
   * 什么用户目录 / 用户点名了哪些」组装成它的是装配（同 `ProjectRules` 那一处）——
   * 对话域只认得 `Skills` 这个端口（它据以取主文），不持有「有哪些」这个读面。
   */
  onSkillList(): void
  /**
   * **路径候选**（`@` 的读侧 · U36）→ **装配**（它握着执行域的路径面）。
   *
   * 控制域**原样转手**（同 `onSkillList` 的姿势）——它不认识文件系统，也不知道有哪些路径；
   * 答复走事件（`paths.catalog`，**不落库**）：命令面只发不收。
   *
   * **为什么归装配而不是对话域**：与技能目录同一条——文件系统那面是**执行域的实现**，
   * 把它组起来（工作区根 / 用户目录 / 用户点名的来源）是装配的活。
   */
  onPathList(query: string): void
  /**
   * **认一认选定的那一条**（U62 · 图片的名字）→ **装配**（同 `onPathList`：路径面归它）。
   *
   * 控制域**原样转手**——它不认识文件系统、读不了内容；答复走事件（`paths.identified`，
   * **不落库**）：命令面只发不收。
   *
   * **与 `onPathList` 分开的由头**（同其契约注）：那一条是浏览（不读内容），
   * 这一条**真的要读一次**——只在用户按下回车选定之后发。
   */
  onPathIdentify(path: string, external?: true): void
  /**
   * **导出原图**（U110）→ **对话域**（记录里那份字节归它校验会话归属并读取，
   * 写盘那一步由客户端收到 `image.exported` 后自行完成）。
   *
   * 控制域**原样转手**——它不认识记录、也读不了字节；答复走事件（`image.exported`，
   * **不落库**）：命令面只发不收。
   */
  onImageExport(blob: BlobRef, name: string, mime: string, session?: SessionId): void
  /**
   * **外部服务器的一屏**（`/mcp` 的读侧 · U39）→ **装配**（它编排着那一束连接的生命周期）。
   *
   * 控制域**原样转手**（同 `onModelList` / `onSkillList` 的姿势）——它不认识 MCP，也不知道
   * 配了哪几台；答复走事件（`mcp.catalog`，**不落库**）：命令面只发不收。
   *
   * **为什么归装配**：连接是装配造的（`createMcpServers`），状态与工具表都在每条连接自己
   * 身上——装配只把它们照列出来，不另立一本账。
   */
  onMcpList(): void
  /**
   * **显式重连一台外部服务器** → 装配（同 `onMcpList` 的姿势：连接归它编排）。
   *
   * 重连**不是读**——它真的重走一趟起手与发现（可能拉起新进程 / 新会话），但**不重放
   * 任何一次业务调用**；答复走 `mcp.catalog`（那一屏据以说清新状态）。
   */
  onMcpReconnect(server: string): void
  /**
   * **界面的两格偏好**（U112）→ **装配**（配置的写落点在它那一层，域不碰文件系统）。
   *
   * 与 `onWebFetchSet` 同一条站位（写盘归装配、校验归装配），差别只在**改的是哪两格**：
   * 那一条改「取网页用哪个模型」，这一条改「这一屏长什么样」（状态行那几格 · 动不动效）。
   * 答复照走 `prefs.state`（带上**落定之后**那两份 ＋ 一句 `note`）——外壳据它把屏上那两格
   * 摆成真的样子（写不成时不把用户刚点的那个当成成了）。
   */
  onPrefsSet(request: PrefsSetRequest): void
  /**
   * **网页服务读数**（U94 · `web.list`）→ **装配**（配置的读落点在它那一层）。
   *
   * 答复走 `web.state`（当前连接 ＋ Cantrip 映射 ＋ 一句说明）——**不复用模型列表事件**
   * 冒充网页状态。浏览不发起 Search / Fetch / 模型推理请求。
   */
  onWebList(): void
  /**
   * **设置网页服务连接**（U94 · `web.configure`）→ **装配**（校验与原子写入都在它那一层）。
   *
   * `provider: null` ＝ 清除引用。答复走 `web.state`（带上 `saved` 与 `note`）。
   */
  onWebConfigure(provider: string | null): void
}

/**
 * 控制传输 · **外壳侧**一端——首站同进程直连；跨进程（第二站）/ 跨设备（第三站）接同一接口。
 */
export type ControlTransport = {
  /** 由当前入口直接完成、无需运行连接的配置动作。 */
  readonly offlineCommands?: readonly Command['type'][]
  send(command: Command): void
  /** 订阅事件；返回**退订**。 */
  subscribe(listener: (event: KernelEvent) => void): () => void
}

/**
 * 控制传输 · **内核侧**一端（镜像：收命令 / 出事件）——`ControlHub.attach` 的入参。
 */
export type KernelTransport = {
  send(event: KernelEvent): void
  /** 订阅命令；返回**退订**。 */
  subscribe(handler: (command: Command) => void): () => void
}

// —— 信封铸造 ——

/**
 * 信封铸造器——**产出方铸**（技术方案 · 领域划分 · 信封的归属 v0 锚定）。
 *
 * **为什么必须产出方铸**——裁决配对要求产出方**当场知道事件 id**：权限域发
 * `tool.decision.request`，外壳的答复按**该事件的 id** 回来（`PermissionGate.resolve`）。
 * id 若由扇出处或落库处后配，这条回路就断了。
 *
 * 铸造器由**装配按会话实例**构造并注入各域：
 * - `id` 取自记录域（`RecordsService.nextId()`）；
 * - 上下文（`session` / `turn`）按实例持有——装配设 `session`，对话域在轮起止时调 `beginTurn`；
 * - `at` 由铸造器盖——**产出方不各自取时钟**。
 *
 * **跨实例不共享**——多会话 / 多 Agent 时各持一份。
 */
export type EventStamper = {
  stamp<K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent
  /** 对话域在轮起止时调。 */
  beginTurn(turn: TurnId | undefined): void
  /** 轮内一次模型调用步起止时调；步外事件不落 `step`。 */
  beginStep?(step: StepId | undefined): void
  /** 设置本次承接的代次（落 `generation`）；不调则记 0。 */
  setGeneration?(generation: number): void
}

// ══ 工具规格（端口内类型）════════════════════════════════════════════

/** 必闸判据（危险分级 v0）——命中其一即须闸。 */
export type DangerReason =
  | 'external' // 外部操作（效果由服务器决定——U38）
  | 'irreversible' // 不可逆（收不回）
  | 'out-of-bounds' // 越界（工作区之外）
  | 'system' // 系统级（机器全局 / 已装环境）
  | 'outbound' // 外发（出去即收不回）
  | 'unknown' // 看不懂（无法归类 → 按不可逆假定问）

/**
 * 危险归类——「轻」（放行区）·「必闸」·「**按调用判定**」（技术方案 · 工具 · 机制）。
 *
 * `by-call` 支承载**随调用参数而变**的归类（如 `exec` 按命令解析 · `write` 新建＝轻、覆盖＝必闸）。
 * 阶段 1 全人工门下，本节定**呈现轻重**；阶段 2 起，必闸清单＝自动放行禁区。
 */
export type DangerClass =
  | { readonly level: 'light' }
  | { readonly level: 'gated'; readonly reason?: DangerReason }
  /** 按调用判定——`note` 说明判定依据。 */
  | { readonly level: 'by-call'; readonly note: string }

/**
 * 参数模式——取**自写朴素 JSON Schema**（技术方案 · 领域划分 · 端口内类型）。
 *
 * 工具参数模式只需要「**类型 ＋ 必填 ＋ 描述**」这一层：手写对象字面量本就落在本形态内，
 * **不取件**（取件会为几个字段背一整套校验器）、不加依赖；送模型即 JSON 往返不变量。
 */
export type JsonSchema = Readonly<Record<string, unknown>>

/** 工具规格——定义随每次调用送模型（名称 · 描述 · 参数模式 · 危险归类 · 可选只读并发标记）。 */
export type ToolSpec = {
  readonly name: string
  readonly summary: string
  readonly parameters: JsonSchema
  readonly danger: DangerClass
  /** 工具本身无副作用、可与同批只读调用并发执行（仅内置可信工具声明；MCP 外部工具永不标记）。 */
  readonly readOnly?: boolean
}

/**
 * 工具集规格表的行——**只列静态可判的部分**（名称 / 语义 / 危险归类 / 可选只读标记）；
 * 参数模式由各工具实现时给出。
 */
export type ToolSetRow = Omit<ToolSpec, 'parameters'>

/**
 * **参数键（工具集 v1 全表 · U13 锚定）**——工具的参数模式按此命名：工具域**分发**与
 * 权限域**分析**都按它取字段（危险归类＝按命令 / 按路径判定，见 `by-call` 支）。
 *
 * - `exec` —— `command`（命令，**唯一必填**）· `description?`（一句话意图）· `cwd?` · `timeoutMs?` · `background?`
 * - `read` —— `path` · `from?`（从第几行起，1 起）· `lines?`（最多多少行）；
 *   **普通文件与工作笔记同一套**（早先只有笔记能分页，且按字符偏移）
 * - `write` —— `path` · `content`（**整写**——不是追加；空串＝写空文件）
 * - `edit` —— `path` · `old` · `new` 或 `edits`（`[{ old, new }, ...]` 原子多处替换；`old` 须在当前文本中**唯一**出现；`new` 空串＝删除）
 * - `grep` —— `pattern`（正则）· `path?`（搜索起点）
 * - `glob` —— `pattern`（glob 模式）· `path?`
 * - `ls` —— `path?`
 *
 * 通例：`path` 一律按工作区规则解析（相对按默认根 · 绝对须落根内）；**可选键缺席即取缺省**
 * （不是空串）；**错键名不被猜中**——取不到即报「参数错误」，故键名不带方言
 * （没有 `file` / `filepath` / `query` / `old_string` 一类近义变体）。
 *
 * 承载形态＝**自写朴素 JSON Schema**（`JsonSchema` 的类型不动——手写对象字面量本就落在
 * 它的形态内：不取件、不加依赖，送模型即 JSON 往返不变量）。
 */

/**
 * 工具集 v1 规格（阶段 2 · 已冻结）——供并行实现。
 * 归类随调用而变的条目取 `by-call`（判定在调用时落定）。
 */
export const TOOLSET_V1 = [
  {
    name: 'exec',
    summary:
      '命令执行：在当前会话目录下执行（命令里的 cd 会更新会话目录）。' +
      '缺省等满两分钟还没结束就转后台；dev server/watch 这类持续服务适合 background:true，命令不用加 nohup 或末尾 &。',
    danger: { level: 'by-call', note: '按命令解析' },
  },
  { name: 'read', summary: '读文件（按行分段）', danger: { level: 'light' }, readOnly: true },
  {
    name: 'write',
    summary: '新建 / 整写文件',
    danger: { level: 'by-call', note: '新建＝轻；覆盖＝必闸' },
  },
  { name: 'edit', summary: '串替换增量编辑（唯一定位 · 失配即报）', danger: { level: 'light' } },
  { name: 'grep', summary: '内容搜索（正则 · 输出截断）', danger: { level: 'light' }, readOnly: true },
  { name: 'glob', summary: '文件名匹配', danger: { level: 'light' }, readOnly: true },
  { name: 'ls', summary: '列目录', danger: { level: 'light' }, readOnly: true },
] as const satisfies readonly ToolSetRow[]

/** 压缩调用在开始时取得的独立模型；容量与配置来处都属于这次解析。 */
export type CompressionPreparation = CompressionModel | { readonly failure: string; readonly identity: string }
export type CompressionModel = {
  readonly identity?: string
  readonly gateway: ModelGateway
  readonly inputBudget?: number
  readonly location?: string
}
