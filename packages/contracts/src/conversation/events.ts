import type { MagicConfig } from '../shared/config.ts'
/**
 * 共享语言 · 事件（kind 族与载荷 · 信封 · 不落库清单）——已冻结 v0。
 *
 * 出处：技术方案 · 记录（「记录 schema v0」· 事件）· 领域划分（事件产出）。
 * **过程流**——每一步发生了什么（模型调用 / 工具执行 / 裁决 / 回填）；append-only。
 * **事件＝发布语言**（不是域）——各域产生、`EventSink` 直发；落库（持久类）与推送
 * （含瞬时增量）在装配扇出。
 *
 * 两个名字，各司其职：
 * - `EventEnvelope<K>`——**构造面**：造事件时用，泛型收窄到单 kind；
 * - `KernelEvent`——**消费面**：判别联合视图，按 `kind` 自动收窄。
 */

import type { ModelChoice } from '../shared/model.ts'

import type { StatusLineConfig } from '../shared/config.ts'
import type { Content, Entry, PlanNote, SessionSummary, UsedSkill } from './entries.ts'
import type { BlobRef, DelegationId, RecordId, SessionId, StepId, Timestamp, TurnId } from '../shared/ids.ts'
// 模型面的两格（U41）——连线与缓存读数自 `model.ts`（两边都是 `import type`，编译期擦除）
import type { ModelInfoRead, ReasoningSetting, VendorInfo } from '../shared/model.ts'
import type { CollaborationView } from './work-coordination-control.ts'
import type { AgentMessage } from './work-coordination.ts'

// —— 标量与枚举 ——

/** `agent.state` 携带的状态。 */
export type AgentState = 'waiting' | 'paused' | 'resumed'

/** `turn.end` 携带的结束方式（收束 · 中止 · 错误）。 */
export type TurnEndReason = 'settled' | 'aborted' | 'error'

/** 裁决——首站＝人工裁决（批准 / 拒绝）；「总是允许」归阶段 2。 */
export type Decision = 'approve' | 'reject'

/** `model.error` 的错误分档（瞬时 / 超限 / 终态——技术方案 · 模型策略 · 错误分档）。 */
export type ModelErrorTier = 'transient' | 'context-limit' | 'terminal'

/** `model.delta` 的通道（text / thinking / toolcall）。 */
export type DeltaChannel = 'text' | 'thinking' | 'toolcall'

/** 执行输出的通道（`tool.output.delta` 与沙箱 `onOutput` 共用）。 */
export type OutputChannel = 'stdout' | 'stderr'

/** 裁决询问的**呈现轻重**（轻 / 重——技术方案 · 权限：摩擦对准高危）。 */
export type DecisionWeight = 'light' | 'heavy'

/**
 * **裁者**——这一次裁决**是谁定的**。
 *
 * - `user`——**人答的**（外壳上那一下 `y` / `n`）；
 * - `auto`——**没问就放行**（规则或授权命中 · 判定为轻）；
 * - `kernel`——**没问就拒**（内核按名单自己定的，**没有人被问过**——U77 起删除那一类就是它）。
 *
 * ⚠️ **`kernel` 与 `auto` 分开，不是名字好听**：下面那本历史账（`DecisionHistory`）
 * 的口径是「**没问**就怎样」——两者都"没问"，但一个是**放行**、一个是**拒**。
 * 合成一格，那一本账就把"拒"读成"放行"了（**正好反着**）。
 * 而结论本身也在事件上（`Decision.decision`）：`decider` 说的是**谁**，`decision` 说的是**什么**。
 */
export type Decider = 'user' | 'auto' | 'kernel'

/**
 * **裁决的历史累计**（U28 · `B10` 口径的**跨会话**面）——按 `decider` 分出来的三格。
 *
 * 由头（`交接/进度台账.md` · 随批小修 12 · `U22` 待决 1 规划侧裁「要」）：
 * 本会话那个数（`grants.catalog` 的 `decisions`）只够看「**这一趟**顺不顺」；
 * **看「这个项目值不值得配规则」得跨会话**。
 *
 * **读数三格**（`decider` 在事件上，它分得开这三类）：
 * - `total` ＝走过的裁决数（库里的 `tool.decision` 事件数——`decide` 每次都落一条）；
 * - `auto` ＝其中**没问就放行**的（`decider: 'auto'`：规则或授权命中、判定为轻）；
 * - `kernel` ＝其中**没问就拒**的（`decider: 'kernel'`：内核按名单自己拒的——U77 起删除那一类）。
 *
 * ⇒ **还得你点 ＝ `total - auto - kernel`**（不另存一位：数出来的三个，第四个是差）。
 *
 * ⚠️ **`kernel` 那一格 U77 补的**：从前"没问就拒"也落在 `auto` 上——
 * 于是这一本账（口径是「**没问就放行**」）会把**拒**读成**放行**，正好反着。
 * 分开之后，`auto` 只数真的放行过的那一些。
 *
 * ⚠️ **历史分不开 `vetoed`**：库里那条事件没有「命中规则却被必闸禁区否决」这一位
 * （那要读 `tool.decision.request` 的呈现材料——**文本不是判据**）。
 * 故历史的「还得你点」是本会话 `uncovered + vetoed` 的**并**：
 * 对本会话那两个数，这里是**上界**。**拿不准的那一格不报，不拿它对标本会话的细账。**
 */
export type DecisionHistory = {
  readonly total: number
  readonly auto: number
  /** **没问就拒**的（`decider: 'kernel'`）——U77 起删除那一类。 */
  readonly kernel: number
}

// —— kind 族 ——

/**
 * 事件 kind 族——命名以词典规范名族为准。
 * 产生方见技术方案 · 领域划分（对话域 / 模型域 / 工具域 / 权限域 / 兜底）。
 */
export type EventKind =
  // agent——起 / 状态 / 止（对话域）
  | 'agent.start'
  | 'agent.state'
  | 'agent.end'
  // turn——轮起止；end 带结束方式（对话域）
  | 'turn.start'
  | 'turn.end'
  // message——内容事件：正文归条目 / blob，事件只记「发生 + 引用」（对话域）
  | 'message.user'
  | 'message.assistant'
  // model——调用级；供应商细节不出模型域
  | 'model.call.start'
  | 'model.call.end'
  | 'model.usage'
  | 'memory.model'
  | 'model.error'
  // model · 实时——供渲染订阅；**不落库**（落库收束为调用级）
  | 'model.delta'
  // model · 实时——**退避重试中**（瞬时档）：是「正在等」的信号，不是重放事实（重放只看终局）
  | 'model.retry'
  // tool——请求 → 裁决（放行 / 拒绝 + 裁者 + 耗时）→ 结果
  | 'tool.call'
  | 'tool.decision'
  | 'tool.result'
  // tool · 实时——执行输出增量；**不落库**
  | 'tool.output.delta'
  // exec · 后台——**交出去的那条命令跑完了**（U70）；**不落库**
  | 'exec.background.done'
  | 'background.state'
  // model · 会话——换模型的**结果**（用户命令）；**落库**
  | 'model.switched'
  // skill——**技能材料真的送进了模型**（U33）；**不落库**（依据在条目载荷里）
  | 'skill.used'
  // 控制 · 输入——**完整输入已被会话收下**（或没成，U33）；**不落库**
  | 'input.local'
  | 'input.pending'
  | 'input.settled'
  // 控制 · 输入——**本次交代里引用了、却没被读过的材料**（U63）；**不落库**
  | 'input.unread'
  | 'plan.changed'
  // goal——**外部观测监工的目标状态变化**（/goal 三态）；**不落库**（goal 持久面两表为准）
  | 'goal.changed'
  | 'deliver.verified'
  // 控制 · 模型——**读侧命令（`model.list`）的答复**：连接与模型信息缓存的一屏；**不落库**
  | 'model.catalog'
  // 控制 · 模型——**Models.dev 检索的答复**（手动对位用）；**不落库**
  | 'models.search'
  // 控制 · 供应商——**管理面的读侧答复**（U41）：`provider.list` / 保存 / 移除的回话；**不落库**
  | 'provider.catalog'
  // session——会话面（阶段 2 · U16）：此刻有哪些会话、当前在哪条；**不落库**
  | 'session.state'
  | 'session.references'
  | 'memory.state'
  | 'memory.source'
  | 'memory.tidy.state'
  | 'knowledge.state'
  | 'knowledge.forgotten'
  | 'compact.state'
  | 'session.changed'
  | 'session.managed'
  | 'collaboration.view'
  // 控制 · 会话——外壳**重建展示**的条目块（读侧命令的答复）；**不落库**
  | 'session.history'
  // 控制 · 技能——**技能目录**（U33）：`skills.list` 的答复；**不落库**
  | 'skills.catalog'
  // 控制 · 路径——**路径候选**（U36）：`paths.list` 的答复；**不落库**
  | 'paths.catalog'
  // 控制 · 路径——**选定那一条认出来了**（U62）：`paths.identify` 的答复；**不落库**
  | 'paths.identified'
  // 控制 · 输入——**剪贴板取图那一下的答复**（U107）：`input.paste` 的答复；**不落库**
  | 'input.pasted'
  // 控制 · 输入——**导出原图那一下的答复**（U110）：`image.export` 的答复；**不落库**
  | 'image.exported'
  // 控制 · 外部工具——**外部服务器的一屏**（U39）：`mcp.list` / `mcp.reconnect` 的答复；**不落库**
  | 'mcp.catalog'
  // 控制 · 界面偏好——**`prefs.set` 的回话**（U112）：那一趟写成了没有、写成了什么；**不落库**
  | 'prefs.state'
  // 控制 · 网页服务——**`web.list` / `web.configure` 的答复**（U94）；**不落库**
  | 'web.state'
  // Git / Worktree——按需现读的分支上下文与工作树清单；**不落库**
  | 'git.state'
  | 'worktree.catalog'
  // 兜底——内核自身异常（非模型 / 工具域；产生方就近）
  | 'error'
  // 预留——压缩（阶段 3 留位）
  | 'context.compacted'

// —— 事件负载（v0 锚定 · 逐 kind）——

/** 空负载——技术方案 · 记录：空负载＝`Record<string, never>`。 */
export type EmptyPayload = Readonly<Record<string, never>>

/**
 * 增量片段——`model.delta` / `tool.output.delta` 与沙箱 `onOutput` 的共用形态。
 * （`model.delta` 另带 `name?`——见其载荷。）
 */
export type OutputDelta = {
  readonly channel: OutputChannel
  readonly text: string
}

/**
 * 模型面的一行——`model.catalog` 的载荷（缺陷 D10 · 第 3 样；U41 改形）。
 *
 * 名字不取 `ModelEntry`：本项目里「条目」专职记录域的 `Entry`（`Entry` / `NewEntry`），
 * 两个「条目」在同一份契约里撞脸＝日后必混。
 *
 * **一行 ＝ 一条连接**（不是一条「配置条目 ＋ 它的型号」）——U41 起型号来自供应商接口的
 * 缓存（`cache.snapshot.models`），配置里的 `model` 只是**用户默认选择**，可以没有。
 */
export type ModelCatalogRow = {
  /** 供应商与第三方资料的读取结果，不含用户覆盖；型号列表仍来自 cache。 */
  readonly modelInfo?: Readonly<Record<string, import('../shared/model.ts').ModelInfo>>
  readonly metadata?: { readonly fetchedAt?: number; readonly stale: boolean; readonly failure?: string }
  readonly effectiveReasoning?: Readonly<Record<string, import('../shared/model.ts').ReasoningSupport>>
  readonly protocol?: import('../shared/model.ts').ModelProtocol
  readonly auth?: import('../shared/model.ts').ProviderAuth
  readonly modelOverrides?: Readonly<Record<string, import('../shared/model.ts').ProviderModelOverride>>
  /** `providers` 的键（**连接 id**）——不是供应商细节，是「哪一格」。 */
  readonly provider: string
  /** 连接可读名（`providers.<id>.name`）——缺省＝用 id。 */
  readonly name?: string
  /**
   * 内置供应商适配名（`providers.<id>.vendor`）——**没有＝兼容接入**。
   *
   * 读面照给（界面据它区分「官方自动获取」与「原协议兼容」），但没人该按它猜型号。
   */
  readonly vendor?: string
  /**
   * 该连接**管理面**的几格（U41；与模型选择面共用这一行——管理页与选择器说的是
   * 同一批连接，分成两种行只会让两处各写一套「这条连接长什么样」）。
   */
  readonly region?: string
  /** 明确写下的高级地址——**没写就不给这一位**（常规 URL 由适配提供，不是「没有地址」）。 */
  readonly baseURL?: string
  /**
   * 认证的**来处**——`config`（配置文件里的 `apiKey`）｜ `env`（回退环境变量）。
   *
   * ⚠️ **给的是来处，不是凭据**：两处都没有（这条连接还没有可用认证）就不给这一位。
   * 管理页据它说「认证：配置文件 / 环境变量」，而不是含糊的「已设置」。
   */
  readonly keySource?: 'config' | 'env' | 'none'
  /** 该连接**模型信息缓存**的读数——见 `ModelInfoRead`。 */
  readonly cache?: ModelInfoRead

}

/**
 * 技能目录的一行——`skills.catalog` 的载荷（U33 · 终端入口）。
 *
 * **只有元数据**（名称 / 简述 / 来源身份），**不含正文**——与端口侧的「启动只发现名称与
 * 描述」是同一条规矩：外壳列个候选不该把仓库里所有技能的主文读一遍，主文到真实提交那一刻
 * 才取（`Skills.readMain`）。
 *
 * 形态为什么不直接借端口侧的 `SkillCatalog`：`events` 是共享语言的地基，而那个类型在
 * `ports.ts`（它反过来 import 本文件）——`events → ports → events` 会绕成一个环。故此处
 * 照列一排（同 `ModelCatalogRow` 之于注册表条目）：
 * **事件面上只出现读得出来的那几格**。
 */
export type SkillCatalogRow = {
  /** 名称——敲 `/<名称>` 时敲的就是它（`Skills.readMain` 的身份两件之一）。 */
  readonly name: string
  /** 简述——取自 `SKILL.md` 的 front-matter（人据它浏览，模型据它选用）。 */
  readonly description: string
  /**
   * 技能目录的**真路径**——**身份**就在这儿（`Skill.path`）。
   *
   * 选定带的是它（`SkillRef.path`）：同名两份来源因此分得开，而「失效不换同名项」
   * 也才有判据——按同一个真路径找不回来，就是真失效了。
   */
  readonly path: string
  /**
   * 来源的**人读标签**（如「项目 .magic/skills」）——发现处产出、外壳照印
   * （候选那一行要让人一眼分得出同名的是哪一份）。
   */
  readonly label: string
  /**
   * **同名直达时的先后**（端口侧 `Skill.source` / `Skill.origin` 的原样搬运）。
   *
   * 为什么这两格要随目录一起下来：`/<名称>` 直达是**用户敲的名字**，得当场分出「取哪一份」
   * ——次序是发现面给的（`source` 项目 → 用户 → 配置；同作用域 `origin` 原生 → 兼容），
   * 而外壳只看得到一个数组，**分不出「排在前头」与「同一档里并列」**。并列时不能静默挑一个
   * （那等于随目录顺序蒙），故把这两格带上：外壳据它们判「唯一确定没有」。
   *
   * ⚠️ **两个联合在此**照写**，不 import 端口侧那两个名字**（`SkillSource` / `SkillOrigin`）：
   * 本文件被 `ports.ts` import，反向再引会绕成一个环；而共享语言里 `export *` 出去的同名
   * 两份会**静默消失**（含糊导出），谁也用不成。两处同形是**一件事的两个入口**
   * （端口侧是「发现面怎么说的」、事件面是「读出来的是哪几格」），不是两个概念
   * ——同 `SessionSummary.workspace` 之于配置的 `WorkspaceRoots`。
   */
  readonly source: 'project' | 'user' | 'configured'
  readonly origin: 'magic' | 'agents'
}

/**
 * **一处技能没能照常进来**——形态同端口侧 `SkillProblem`（同一条环的由头，见 `SkillCatalogRow`）。
 *
 * 两类的分量不同（端口侧那条注写全了）：`error` 是**坏了**（用户必须知道，
 * 因为他写的那份压根没生效），`choice` 是**有意的取舍**（同名被顶掉——产品按设计做的选择，
 * 不是故障，不该每次开屏被报一句）。
 */
export type SkillProblemRow = {
  /** 出问题的来源（技能目录或文件真路径；连路径都取不到时给用户写的那一串）。 */
  readonly path: string
  /** 一句人读得懂的话——说清**是什么、为什么、怎么办**。 */
  readonly message: string
  readonly kind: 'error' | 'choice'
}

/**
 * 路径候选的一行——`paths.catalog` 的载荷（U36 · 正文里的 `@`）。
 *
 * **只有「有这么一条吗、它是文件还是目录」**——不读内容、不带大小：正常输入只显示
 * 足以辨认的路径，大小与读取细节只在影响发送或排错时出现（设计 · 文件与图片）。
 *
 * 两格路径分工**不重**：
 * - `path` ＝**真路径**（选定即身份：`InputRef.source`）——同名不同处的两条靠它分开；
 * - `display` ＝**写进正文的写法**（相对默认根的写法；不在默认根里或工作区外＝绝对路径）。
 *   它就是用户在草稿里看到、模型在请求里看到的那一段——多根与外部来源因此也分得开。
 */
export type PathCatalogRow = {
  readonly path: string
  readonly display: string
  readonly kind: 'file' | 'directory'
  /**
   * **工作区之外**（U36）——这一条不在任何根里。
   *
   * 选定它＝用户明确选的那一个**只读附件**（取文件内容读一次，**不扩大工具的可写根**）。
   * 目录不进候选（外部目录的递归列出不属于「单个外部材料」），故这里只有文件会是 `true`
   * ——本格照旧由实现判，外壳只标出来。
   */
  readonly external: boolean
}

/**
 * 一台外部服务器的**当下读数**——`mcp.catalog` 的载荷一行（U39）。
 *
 * 三件都是**读出来的**：身份与工具表取自连接自己（发现的结果），状态同理
 * （`McpConnection.state`）——不另立一本账，也不后台轮询。
 *
 * ⚠️ **地址与请求头不在此列**：`url` / `headers` 里的东西可能是凭据（`Authorization` 一类），
 * 而这一行会经控制面、落进外壳的视图；查询屏报**名字**就够了（名字就是身份）。
 *
 * ⚠️ **状态与拒收两处是照写的联合 / 对象**，不 import `mcp.ts` 的 `McpConnectionState` /
 * `McpToolRejection`——由头与 `SkillCatalogRow` 那段同一条：本文件被 `ports.ts`（它反过来
 * import `mcp.ts`）import，反向再引会绕成一个环。
 */
export type McpCatalogRow = {
  /** 配置里的条目名（`mcp.servers` 的键）——**身份**。 */
  readonly server: string
  /** 哪一种接入——两种传输的读数在同一张表里，这一格说明它是怎么连的。 */
  readonly transport: 'stdio' | 'http'
  readonly state:
    | { readonly status: 'idle' }
    | { readonly status: 'connecting' }
    | { readonly status: 'available' }
    /** 不可用**带缘由**（一句人读得懂的话：起不来 / 连不上 / 不支持的版本或认证）。 */
    | { readonly status: 'unavailable'; readonly reason: string }
  /** 发现到的工具名——**服务器那边报的**（未加前缀），次序即服务器给的序。 */
  readonly tools: readonly string[]
  /**
   * 发现时**拒收的那些**（名字不合规 / 同一台服务器重名）——连同缘由。
   *
   * `tool` 是服务器自报的**原文**（可能带控制字节），显示前得过 `sanitizeForDisplay`。
   */
  readonly rejected: readonly { readonly tool: string; readonly reason: string }[]
}

/**
 * 模型选中——供应商 ＋ 模型两件（`model.switched` 落地后的那种）。
 *
 * 与 `ModelCatalogRow` 分开：选中**未必是表里的某一行**——`model.switch { model }`
 * 可以在同一格上换成本格默认之外的模型，那时选中仍成立，但表里那一行的 `model` 不变。
 */
export type ModelSelectionRef = import('../shared/model.ts').ModelSource & {
  readonly reasoning?: ReasoningSetting
  readonly choice: ModelChoice
  readonly provider: string
  readonly model: string
}

/**
 * 事件负载映射——逐 kind 的 `data` 形态（技术方案 · 记录 · data 字段 v0）。
 *
 * `entry` / `call` / `summary` 皆为**引用**（`RecordId` 空间共用）；
 * `call` ＝该次调用的 `tool.call` 事件 `id`——贯穿请求 / 询问 / 裁决 / 结果
 * （注：**裁决配对**仍按**请求事件** `id`，见控制面契约）。
 */
export type EventDataOf = {
  // agent——起 / 状态 / 止
  'agent.start': EmptyPayload
  'agent.state': { readonly state: AgentState }
  'agent.end': EmptyPayload
  // turn——轮起止；end 带结束方式
  'turn.start': EmptyPayload
  'turn.end': {
    readonly reason: TurnEndReason
    /** 工具轮已结束但同一次交代还将继续；不能作为结果可查看的通知边界。 */
    readonly continues?: true
  }
  // message——内容事件：正文归条目 / blob，事件只记「发生 + 引用」
  // `refs`——这次并入消费了哪些输入行（队列合并时多于一条；外壳据它把排队条整组上屏）。
  'message.user': { readonly entry: RecordId; readonly refs?: readonly string[] }
  'message.assistant': { readonly entry: RecordId }
  // model——调用级
  'model.call.start': {
    readonly protocol?: import('../shared/model.ts').ModelProtocol
    readonly endpoint?: string
    readonly choice?: ModelChoice
    readonly model: string
    /**
     * 这条条目叫什么（`providers` 的键）——**只增不改**（技术方案 · 代码治理 · 契约生长受控）。
     *
     * 由头：外壳状态行要显示**当前供应商 / 模型**（技术方案 · 领域划分：「运行时切换」锚定），
     * 而外壳够不着注册表（那是装配的把手）。**取「真跑过的那一次」而不是命令的自我报告**：
     * 切不动就不动——若拿用户的意图当状态，屏上会显示一个并没在用的条目。
     *
     * 缺省＝未给（Faux 与直接喂 chunk 的用例不记这个）；取件层真实现一律给。
     */
    readonly provider?: string
    /**
     * **这一次调用的有效输入预算**（token · U41 返修）——与 `model.usage.contextWindow`
     * **同一个数**（同一次解析），只是**更早**给：外壳在请求开始那一刻就能把分母摆上，
     * 不必等整轮收束。
     *
     * 缺省＝**不知道**（那条连接 / 那个模型没有窗长依据）——那时外壳**不给分母**，
     * 与前一位「不给就是不知道」同一条口径。
     */
    readonly inputBudget?: number
  }
  'model.call.end': EmptyPayload
  'memory.model': { readonly purpose: 'organize' | 'compact' | 'knowledge' | 'memory-tidy'; readonly model?: string; readonly provider?: string; readonly durationMs: number; readonly usage?: import('../ports.ts').ModelUsage; readonly finishReason?: import('../ports.ts').ModelFinishReason; readonly ok: boolean }
  'model.usage': {
    /** 宿主在本次请求开始时绑定的委派；缺省表示当时没有已接受的委派。 */
    readonly delegationId?: DelegationId
    /** 阶段二成本归集（§8.3）：本次调用所属的工作图节点；缺省表示主会话或非图节点调用。 */
    readonly nodeId?: string
    /**
     * 本次**完整**输入消耗（**含**已计入输入的缓存部分）。
     * **未上报＝不给这一位**——不补零（服务端明说 0 才是 0，见 `ModelUsage`）。
     */
    readonly inputTokens?: number
    /** 本次**完整**输出消耗（**含**该供应商计入输出的思考部分）。同理不补零。 */
    readonly outputTokens?: number
    /** 供应商给出的总用量——保留其定义；未给且无法完整推导＝不给这一位。 */
    readonly totalTokens?: number
    /** 细分 · 缓存读——**不得与 `inputTokens` 相加**（它已含在里面）。 */
    readonly cacheReadTokens?: number
    /** 细分 · 缓存写——同上。 */
    readonly cacheWriteTokens?: number
    /** 细分 · 思考——**不得与 `outputTokens` 相加**。 */
    readonly reasoningTokens?: number
    /**
     * **上下文窗口总量**（token）——`inputTokens/outputTokens` 之外，状态行
     * `12.4k/200k` 的**分母**（缺陷 D10 · 第 1 样）。
     *
     * **分母跟着分子走**：两者同刻同源（都在这一次调用的收束那一刻落定），外壳因此
     * 不会拿一个滞后的分母配一个新分子。来处＝`providers.<id>.contextWindow`
     * （配置加键——见其注）。
     *
     * ⚠️ **模型域的内置容量表（U30）不落这一位**：本条只认条目自己的声明——这个数还喂
     * 压缩阈值（`@magic/conversation`），内置表落这儿会连带改压缩行为（那是另一笔账）。
     * 上屏那一格的分母不走本条：它走条目的读数出口（见 `ModelCatalogRow` 与装配面）。
     *
     * `model.call.start` 也有 `model` / `provider`，但**窗长不从那儿走**：那条事件说的是
     * 「这次用了谁」，用量事件说的是「用了多少、还剩多少余地」——两件事各归各的 kind。
     *
     * 缺省 ＝ 未声明窗长（真实现一律给；Faux 与直接喂 chunk 的用例不记这个）。
     */
    readonly contextWindow?: number
  }
  /**
   * 请求失败（U84）——**一条就把「哪一家、哪个模型、什么错」答完**。
   *
   * 由头（缺陷 D44「请求失败零留痕」）：报错之后要查「是哪条连接、哪个模型出的」，
   * 此前只能翻**同一轮前一条** `model.call.start` 去拼——那要求读的人知道有那一条、
   * 且它还在近旁（换一轮、日志只截一段就拼不出来了）。**记录要自持**：一条错误记录，
   * 四件齐全（第四件「什么时候」在信封的 `at` 上）。
   *
   * `provider` / `model` 与 `model.call.start` 同源同口径（**只增不改**：缺省＝未给，
   * 与加这两位之前逐字同形）——它们是**记录**，不是判定：没有任何一处按它们改行为。
   *
   * ⚠️ **不进模型上下文**：它是事件（已发生的过程），条目才是重放真源、才进装配——
   * 失败那一轮不该因为「记了一笔」而污染后续请求（U84 的硬边界，用例咬住）。
   */
  'model.error': {
    readonly tier: ModelErrorTier
    readonly message: string
    /** 走的哪一格（`providers` 的键）——不知道就不给这一位（与 `model.call.start` 同口径）。 */
    readonly provider?: string
    /** 请求里那一个模型名——不知道就不给这一位。 */
    readonly model?: string
  }
  'model.delta': {
    // 不落库——实时订阅专用
    readonly channel: DeltaChannel
    readonly text: string
    /** toolcall 通道——工具名。 */
    readonly name?: string
    /** toolcall 通道——**供应商侧调用 id**；渲染侧据以按调用分组（同轮可多次调用）。 */
    readonly id?: string
  }
  // tool——请求 → 裁决询问 → 裁决 → 结果
  'tool.call': {
    readonly name: string
    /** 工具各自的参数模式。 */
    readonly args: Readonly<Record<string, unknown>>
    /**
     * **参数不成形时，供应商给的原文**（U84 · 缺陷 D42「参数解析不出把原文丢了」）。
     *
     * 只在**给了、但收不成参数对象**时在场（`args` 因此是空对象）：
     * - **压根没给**（零参 / 空参数串）⇒ 没有这一位，且照常是「不是坏参数」——
     *   这正是它与「给了但不成形」分开的那一格；
     * - **给了但不成形**（JSON 断在半路 / 根本不是对象）⇒ 原文截一段留在这儿。
     *
     * 留它只为**事后判得出成因**（是断在哪儿、给的是什么形状），**不是给模型看**：
     * 故它走事件（已发生的过程），**不走条目**——条目的 `{name, args}` 是重放真源，
     * 装配照着它重建请求；这一位永远不进上下文。
     *
     * 已脱敏（key 只向下流：`normalize` 那一处过一遍 `redactSecrets`）· 已按上限截断
     * （截断时末尾带一句说明，免得读的人以为原文到那儿就完了）。
     */
    readonly rawArgs?: string
  }
  'tool.decision': {
    readonly call: RecordId
    readonly decision: Decision
    readonly decider: Decider
    /** 提示 → 答复。 */
    readonly elapsedMs: number
  }
  'tool.result': {
    readonly call: RecordId
    readonly ok: boolean
    /** 内联或 blob 引用。 */
    readonly output: Content
    /**
     * **这一笔之后执行会话所在的目录**（`exec` 跑出来的真实位置）——外壳据它更新状态区。
     * 缺省 ＝ 这一笔没改目录 / 不是 `exec` / 取不到。
     */
    readonly cwd?: string
    /**
     * **这一笔压根没跑**——规约重审扣下 · 材料超限停批，由**产生处**写下的事实。
     *
     * 为什么 `ok` 不够（2026-09-20 三轮裁）：「没有开始」与「跑了没成」是两回事——前者没有
     * 耗时这回事、也不该打失败那个叉，而 `ok: false` 把两者说成一件。下游曾退而按**结果正文
     * 首行**去认，那是把一句给人看的文案当成了跨域协议：真跑失败、输出里恰有「未执行后续步骤」
     * 时当场认错（实测把一次真写盘的调用画成没跑）。它是**这一笔结果的事实**，不是第二套执行
     * 状态机。缺省 ＝ 未标（沿旧语义，由 `ok` 说事）。
     */
    readonly notExecuted?: true
  }
  'tool.output.delta': {
    // 不落库——实时订阅专用
    readonly call: RecordId
    readonly channel: OutputChannel
    readonly text: string
  }
  /**
   * **交出去的那条命令跑完了**（U70）——给**屏**的那一声，不是给模型那一句。
   *
   * 两件事分开（设计 · 工具执行与权限 · `exec` 的后台那一形）：
   * - **给模型**的那一条走**交代通道**（一条 `user` 条目，载荷带 `notice`）——它要进上下文，
   *   让模型自己决定读不读那个文件；
   * - **给屏**的就是这一条：`· 后台命令结束了…` 那一行回执。它**不落库**——「当时屏上
   *   闪了一句什么」不是重放要的东西，那件事另有痕（上面那条条目）。
   */
  'background.state': import('./background.ts').BackgroundView
  'exec.background.done': {
    // 不落库——实时订阅专用
    /** 那条运行的 id（回执上点名用它；停也按它停）。 */
    readonly id: string
    /** 交出去的那条命令（回执上照原样给一眼，好认出是哪一件）。 */
    readonly command: string
    /** **它的输出文件**（工作区之外）——模型要读的就是这一份。 */
    readonly outputPath: string
    /** 命令自己跑到头且 exit 0 才算成；非 0 / 被信号收掉都不算。 */
    readonly ok: boolean
    /** 退出码；读不到（被信号收掉一类）时为 `null`——**不编一个数出来**。 */
    readonly exit: number | null
    /**
     * **是「停掉」那一支**（用户按 id 停的），不是自己跑完的。
     *
     * 分开说，是因为「跑完了」与「被我停掉了」对用户不是同一件事（设计 · 会话与运行管理 ·
     * 停止那一节：「停了什么、停到哪一步」要说得出来）。缺省＝自己结束的。
     */
    readonly stopped?: true
  }
  'model.retry': {
    // 不落库——实时订阅专用
    /** 第几次尝试即将开工（**从 2 起**——第 1 次是首发，谈不上「重试」）。 */
    readonly attempt: number
    /**
     * **重试上限**（总尝试次数，含首次）——状态行 `2/3` 的**分母**（缺陷 D10 · 第 2 样）。
     *
     * 分母跟着分子走：`attempt` 与 `maxAttempts` 出自**同一个** `RetryPolicy`，外壳因此
     * 不必自钉一个常量（钉了就是编的——策略改了它不知道）。要关重试就说 `maxAttempts: 1`
     * （见 `retry.ts`：1 ＝ 不重试，不加开关），那时这一幕压根不会发生。
     *
     * 缺省 ＝ 未给（Faux 与直接喂 chunk 的用例不记这个）；取件层真实现一律给。
     */
    readonly maxAttempts?: number
    /** 这次退避等多久（毫秒）——呈现「x 秒后」的直接来源。 */
    readonly delayMs: number
    /** 必为 `transient`（退避只对瞬时档；超限 / 终态不重试）——留给渲染侧据以措辞。 */
    readonly tier: ModelErrorTier
  }
  // 控制 · 会话——`history.read` 的答复（技术方案 · 领域划分：「读面走控制面」）。
  // **分块**推：长会话一次塞一个事件＝一个巨型载荷；块大小**实现级**。末块 `done: true`。
  // **不落库**：它是**读出来的**（条目本来就在库里），落库＝把同一段内容存第二遍。
  //
  // 2026-11-24 收权：本事件的字节预算**只管会话历史条目**。plan 改走 `plan.read` 命令
  // （答复 `plan.changed`，全文、零裁剪）；本地输入（`input.local`）**并入条目流**——
  // 它们本来就是转录里的用户行，是历史的一部分，与其它条目同一条预算与预览规矩，
  // 不再作为 meta 被单独裁剪、也不再只带最近 20 条。
  'session.history': {
    readonly compactions?: readonly Extract<KernelEvent, { kind: 'compact.state' }>[]
    readonly error?: string
    /** 这批条目属于哪条会话——外壳据以丢弃**切走之后才到**的块（分块会跨切换）。 */
    readonly session: SessionId
    /** 这一块（按条目序；块与块之间拼起来即全日志）。本地输入已并入。 */
    readonly entries: readonly Entry[]
    /** 已持久化的轮边界与用户审批事实；缺席不补猜计时。 */
    readonly timing?: readonly TurnTimingEvent[]
    /**
     * 子会话的协作消息（末块才给）。
     *
     * `agent-message` 条目只带引用；正文由这里按 `messageId` 并回正文，避免为一条
     * 讨论重读成员完整历史（D68 / U130）。主会话与普通会话不给。
     */
    readonly messages?: readonly AgentMessage[]
    /**
     * 这条会话**最近一次调用**留下的用量读数（末块才给）——恢复会话时状态行 ④ 要用的那一格。
     *
     * 来处是**落着库的** `model.usage` 事件（它不在不落库清单里），故这不是编的：它正是
     * 用户离开这条会话那一刻屏上那个数。两格同源：
     * - `inputTokens`＝最后一次 `model.usage` 的输入消耗；
     * - `contextWindow`＝最后一次 `model.call.start` 的 `inputBudget`（分母跟着分子走，与
     *   在场时那一格同一条规矩）；那一次没带预算时退回用量事件自带的窗长。
     *
     * 一次调用都没有（或供应商没上报）＝**不给这一位**——外壳照「不知道」办，不写 0。
     */
    readonly usage?: {
      readonly inputTokens?: number
      readonly contextWindow?: number
    }
    /** **末块**为 `true`——外壳据此知道重建收尾了。 */
    readonly done: boolean
    /** 这一块被裁剪过（可选字段；旧端忽略）。 */
    readonly truncated?: true
    /** 续读游标：最后一条**已发送**的条目 id（可选字段；下一块从这里往后）。 */
    readonly next?: number
  }
  // model · 会话——换模型的结果（用户命令）。**落库**（技术方案 · 记录 · kind 族）：
  // 切换是**会话的可观测事实**——`model.call.start` 只说「这次用了谁」，
  // 说不出「何时改的、为什么没改成」；而用户命令不成立**不是内核异常**，
  // 混进 `error` 会污染观测（那一条的语义专留给「内核自身异常」）。
  'model.switched': {
    readonly protocol?: import('../shared/model.ts').ModelProtocol
    readonly endpoint?: string
    readonly choice?: ModelChoice
    readonly reasoning?: ReasoningSetting
    /** 换成了没有。`false` 时**原选原样保留**（切不动就不动）——`reason` 说为什么。 */
    readonly ok: boolean
    /** 落地后的选中（`ok: true` 时有 —— 也是「现在走的哪一格」）。 */
    readonly provider?: string
    readonly model?: string
    /**
     * **落地后的有效输入预算**（token · U41 返修）——换模型**当下**就要换的那个分母。
     *
     * ⚠️ **每次成功切换都带**（未知时**不带**）：外壳据「在不在」**清空**上一次的分母
     * ——换到一个没有窗长依据的模型时，沿用旧模型的容量就是**报错一个数**。
     * 它与 `model.usage.contextWindow`、`Assembly.contextWindow` 同源（一次解析）。
     */
    readonly inputBudget?: number
    /** 没换成的缘由（**说给人听**的一句话，含已注册的条目名）。 */
    readonly reason?: string
  }
  // skill——**一次技能材料真的进了上下文**（U33）。**两种选用共用它**：
  // 用户显式选定（随交代提交）与模型按描述自主选用（经受限读取入口），
  // 「实际使用给一次简短回执」是同一句话，不该有两种说法。
  //
  // **产出时机＝材料真的送进了模型**（不是选定那一刻、也不是读取成功那一刻、
  // 更不是「上下文装好了」那一刻）：判据是**这一次请求真回来了**——只有供应商流产出的
  // 事件（`model.delta` / `model.usage` / `model.call.end`）才算数；本地的
  // `model.call.start` / `model.retry` / `model.error` 一律不算（前两种在 fetch 之前就发，
  // 第三种本地与远端同形）。材料在不在这一次的消息里由装配保证，**发出去了没有**由另一端保证，
  // 两件都成立，「已使用」才是一句有据的话。
  //
  // **不落库**：依据在**条目载荷**里（`UserPayload.skills` 的名字 / 来源 / 正文）
  // ——重放读的是那份，落库＝把同一件事存第二遍。这条事件的读者是**当下的屏**。
  'skill.used': {
    /** 这一次实际送达的技能。空数组＝不可能出现（产出方只在送到之后发）。 */
    readonly skills: readonly UsedSkill[]
  }
  // 控制 · 输入——**完整输入已被会话收下**（U33）。两格：收下了 / 没收下。
  //
  // **它说的是「会话收下了这份完整输入」**（正文 ＋ 随它绑定的技能材料已经落进记录），
  // **不是「模型用上了」**——后者是 `skill.used`（见上）。两件**分开报**（2026-09-21 规划裁）：
  // 收下是内核这一侧的事实（落账那一刻就成立），送进模型是另一端的事实（要真回来才算）。
  // 混在一个时点上，要么把「没发出去」说成收下了，要么把「收下了但模型那边失败」说成没收下。
  //
  // **由头**（工单预查）：输入要有**能配对本次提交**的接收 / 失败结果——外壳据以知道
  // 「哪一份草稿可以清、哪一份得留着」。异步失败**不能覆盖用户后来编辑的新稿**：
  // 配对键 `ref` 是外壳自己给的（内核说不出「这是屏上哪一份草稿」），外壳按它跟草稿对，
  // 对不上的（用户已经改了 / 又打了一份）就不动。
  //
  // **出的时机**（三种，一次一条）：
  // - `ok:true` —— **完整条目落账之后**立刻（材料已经随条目落进会话）；
  //   此后模型那边再怎么失败（SDK 参数错 / 网络断 / 被停止），**照模型失败报**
  //   （`model.error` · `turn.end{reason:'error'}`），**不撤销这条已收下的事实**、
  //   也不暗示用户重发；
  // - `ok:false` —— 材料读取失败（技能取不到）· 落账失败 · **停下时清掉的没入会话的排队输入**；
  // - 没给 `ref` 的：`ok:true` 不发（旧路径一字不动，也不给观测添噪声）；
  //   `ok:false` 照发（**失败不静默**）。
  //
  // ⚠️ **给了 `ref` 就必须有终态**：白名单式的「成了才回」会让外壳永等一份草稿。
  'input.local': { readonly text: string; readonly refs: readonly import('./control.ts').InputRef[]; readonly ref: string }
  'input.pending': { readonly inputs: readonly import('./input.ts').PendingInputView[]; readonly note?: string; readonly omitted?: number }
  'input.settled': {
    /** 受理时实际冻结的引用；重投回的是原输入的范围。 */
    readonly refs?: readonly import('./control.ts').InputRef[]
    readonly stage?: 'accepted' | 'included'
    /** 配对键——外壳在 `UserInput.ref` 上给的那一个；没给就不在此带键（不编）。 */
    readonly ref?: string
    /** 收下了没有。`false` ＝ 这一份输入**没进会话**（材料取不到 / 落账失败 / 停下时被清掉）。 */
    readonly ok: boolean
    /**
     * 没收下的缘由（**说给人听的一句话**：是哪一份来源出的问题 / 这一条还没轮到就停了）。
     *
     * `ok: true` 时不给——成事不必解释。
     */
    readonly reason?: string
    /**
     * **拒收类别**（`ok:false` 且缘由是拒收时给）——UI 据它选动作：`capacity`→一键重发、
     * `closing`→先恢复工作、`archived`→先恢复会话。free text 选不对动作与不给同罪。
     */
    readonly rejectedKind?: 'capacity' | 'closing' | 'archived'
    /**
     * **这一份草稿还回输入行吗**（U60）——缺省还（U33 起的老规矩：没送出就不丢稿）。
     *
     * `false` 只有一个由头：**下一步要敲的是一条命令**（还没接供应商时得先去
     * `/model connect`）——稿子还回输入行的话，那条命令会接在稿子尾巴上
     * （`你好/model connect`），成了一句谁也不认的话。
     *
     * ⚠️ **不是「把稿子丢掉」**：外壳那边它仍在 `↑` 历史里（交出去那一刻就记下了），
     * 故这儿的取舍是「换个地方放着」；说清它在哪儿是**产生方**的事（那一句
     * `reason` 自己带着「原稿在 ↑ 里」）。
     */
    readonly keepDraft?: boolean
  }
  // 控制 · 输入——**本次交代里引用了、却没被读过的材料**（U63）。**不落库**。
  //
  // **由头**（设计 · 终端交互 · 2026-09-25 补的那半条）：文件 / 目录 / 技能的送达方式改成
  // 「模型按需自读」之后，**「引用了」不等于「看过了」**——只配「读了要说」那一半不够：
  // 模型没读时那一轮结束**屏上什么也没有**，用户照样以为它看了。故收束时把话说出来。
  //
  // **出的时机＝一次交代收束时**（不是每一轮：多轮工作里模型可能在后面才读，
  // 逐轮报会把同一件事说好几遍）。这一条**只报名字**（材料在交代里怎么写的就怎么报，
  // 见 `refs[].marker`）——用户据它认得出是哪儿处引用。
  //
  // **不落库**：它是**读出来的**（引用了哪几份在 `UserPayload.refs` 里，读没读在工具条目里）
  // ——照 `skill.used` 的先例：重放要的是「当时用了哪一份材料」，不是「屏上闪过一句什么」。
  'input.unread': {
    /**
     * 这一轮**没读到**的材料——按它们在交代里的次序（`at`）。
     *
     * **空数组不发**（产出方只在真有的时候发）：收束时报一句「一份都没落下」是噪声。
     */
    readonly markers: readonly string[]
  }
  /**
   * 实际当前计划投影，来源记录号不充当工作记忆修订。
   *
   * `requestId` 只在**读侧答复**（`plan.read`）时给——实时通报（`plan_update` 落账后）
   * 不带；外壳收到哪条都照单全收，它只是对账用的号，不改变语义。
   *
   * `entry: null` 只出现在读侧答复「还没建立过计划」时（实时通报总有落账记录）。
   */
  'goal.changed': {
    // 目标清除后为 null（顶栏随之消失）。
    readonly goal: import('./goal.ts').GoalObject | null
    // 最近一次判决（有则外壳顺带呈现一行——done / needs-you 的可见性来自它）。
    readonly lastVerdict?: import('./goal.ts').GoalVerdict
  }
  // 交付核验（T4 轻档）完成——独立无上下文核验的客观差距清单；不翻 pass、不打回，
  // 呈现给协调者作验收证据。**不落对话条目流**（记录在 work_verifications 表）。
  'deliver.verified': {
    readonly verification: import('./work-node.ts').DeliveryVerification
  }
  'plan.changed': {
    readonly requestId?: string
    readonly entry: RecordId | null
    readonly plan: PlanNote | null
  }
  // 控制 · 模型——**读侧命令（`model.list`）的答复**（缺陷 D10 · 第 3 样）。
  // 外壳的 `/model` 要的是**注册表全量**（含从未调用过的条目），而外壳够不着注册表
  // （那是装配的把手）——与 `session.history` 同一处境、同一走法：**命令进、事件出**。
  // **不落库**：它是**读出来的**（注册表本来就在内存里），落库＝把同一张表存 N 遍
  // （照 `session.history` 同一条理由）。
  'model.catalog': {
    readonly saved?: boolean
    readonly stamp?: string | null
    /** 配置里的**全部**连接（配置顺序）。空表 ＋ `note` ＝ 这次装配没有注册表。 */
    readonly entries: readonly ModelCatalogRow[]
    /**
     * 此刻会走哪一条——**未切换过＝缺省连接 ＋ 它的默认模型**（`stream` 的实际去向）。
     * 外壳据以在表里标「当前」；这次装配没有注册表时缺席。
     *
     * ⚠️ **可能压根没有「当前」**：还没选过模型的新连接（或一条连接都没有）就没有去向
     * ——那时这一位缺席，报「还没选模型」，**不取列表第一项顶上**。
     */
    readonly current?: ModelSelectionRef
    /**
     * **当前选择的有效输入预算**（token · U41 返修）——外壳要的那个分母。
     *
     * ⚠️ **别拿 `entries` 里某一行的 `contextWindow` 顶替**：那一行说的是**该连接的默认
     * 模型**多长，而当前选中完全可以是**同一条连接下的另一个模型**（`model.switch { model }`）
     * ——拿默认行推算会**报错一个数**。这一位按 `current` 算，与出站、用量同源。
     *
     * 缺省＝不知道（当前选择没有窗长依据，或压根没有当前选择）——外壳据此**不给分母**。
     */
    readonly currentInputBudget?: number

    readonly configuredModels?: NonNullable<MagicConfig['models']>
    /** 一句话说明——只在有事要说时给（如「本次装配没有供应商注册表」）。不给＝表自明。 */
    readonly note?: string
  }
  // 控制 · 模型——**Models.dev 检索的答复**（`models.search`）。
  // **不落库**：与 `model.catalog` 同一条理由——它是**读出来的**（资料就在盘上），
  // 且是边问边看的动作（每改一个字问一次），留痕只会把观测淹掉。
  'models.search': {
    readonly query: string
    /** 候选（按名字对得上的那些）。空表 ＋ `note` ＝ 没有资料或没对上。 */
    readonly matches: readonly import('../shared/model.ts').ModelsDevMatch[]
    /** 一句话说明——资料从哪来 / 为什么空（缺缓存、刷新失败、模型没匹配上）。 */
    readonly note?: string
  }
  // 控制 · 供应商——**管理面的读侧答复**（U41）：`provider.list` 的答复，以及
  // `provider.save` / `provider.remove` 之后的回话（照 `mcp.reconnect` 之于 `mcp.catalog`
  // 的姿势——动作的**结果**就是那一屏的新状态，不另立一条「保存成功」）。
  // **不落库**：与 `model.catalog` 同一条——它是**读出来的**（配置本来就在盘上）。
  'provider.catalog': {
    readonly saved?: boolean
    readonly stamp?: string | null
    /** 连接一览（配置顺序）——与 `model.catalog` 的 `entries` **同一行形态**。 */
    readonly entries: readonly ModelCatalogRow[]
    /**
     * **内置供应商与官方区域**（U41 返修）——界面「接入」时列的就是它。
     *
     * 放进这一屏而不是另立一条命令／kind：它是**接入那一屏**的一半（另一半是「你已经接了
     * 哪些」），分开问两次只会让界面在两次答复之间出现半张表。**不带状态**（内置资料，
     * 与配了什么无关），故它随每次 `provider.catalog` 原样带出。
     */
    readonly vendors: readonly VendorInfo[]
    /**
     * 一句话说明——保存 / 移除之后的回话、或有事要说的地方。
     *
     * 保存 / 移除**没成**也走这一条（`ok:false` 不另立 kind）：它是一次用户动作的结果，
     * 与「内核自身异常」不是一类，混进 `error` 会污染观测（同 `model.switched` 的理由）。
     */
    readonly note?: string
  }
  // session——会话面（阶段 2 · U16）。**查询答复 ＋ 变更通报**两种时机共用一个 kind：
  // 外壳问一次（`session.list`）、内核切一条（`session.new` / `session.open`）都回这一条
  // ——三处各立一个 kind 只会让渲染侧写三遍同一段（列表 ＋ 当前）。
  'collaboration.view': CollaborationView
  'session.managed': { readonly session: SessionId; readonly action: 'archive' | 'restore' | 'rename'; readonly ok: boolean; readonly archived?: boolean; readonly error?: string }
  'session.changed': { readonly session: SessionId; readonly archived: boolean; readonly canArchive: boolean; readonly terminalOpen: boolean }
  'session.state': {
    /** 当前活跃会话（**单活跃**——同一时刻只有一条）。 */
    readonly active: SessionId
    /** 会话目录——最近在前；标题用 `SessionSummary.title`（改过的取存值，否则按首条消息现算）。 */
    readonly sessions: readonly SessionSummary[]
    /** 目录总条数（只在有截断时给）——UI 据此说「还有 N 条」。 */
    readonly total?: number
    /** 目录被截断（只在有截断时给；旧的 `sessions` 字段仍然是页面内容）。 */
    readonly truncated?: true
    /**
     * 一句话说明——**只在有事要说时给**（没开成 / 新建好了 / 改名落定）。
     *
     * 不给＝状态自明，不必赘述。失败**不静默**（打不开就不打开，但得说为什么）——
     * 且**不借 `error`**：那个 kind 的语义是「内核自身异常」，用户命令未成立混进去会污染观测。
     */
    readonly note?: string
  }
  'session.references': {
    readonly requestId: string
    readonly query: string
    readonly offset: number
    readonly rows: readonly (SessionSummary & { readonly member?: { readonly name: string; readonly originSession: SessionId; readonly originTitle: string } })[]
    readonly next?: number
    readonly error?: string
  }
  'memory.state': {
    readonly notes?: import('./notes.ts').NoteState
    readonly requestId: string
    readonly session?: SessionId
    readonly workspace: readonly string[]
    readonly references?: readonly { readonly inputRef: string; readonly title: string; readonly source: SessionId; readonly through: RecordId; readonly sources: readonly import('./memory.ts').MemorySource[] }[]
    readonly error?: string
  }
  'memory.source': { readonly requestId: string; readonly session?: SessionId; readonly page?: import('./memory.ts').MaterialPage; readonly error?: string }
  'memory.tidy.state': {
    readonly requestId: string
    readonly state: 'running' | 'completed' | 'failed' | 'no-material'
    readonly path?: string
    readonly focus?: string
    readonly reason?: string
  }
  'knowledge.state': { readonly requestId: string; readonly session?: SessionId; readonly workspace: readonly string[]; readonly page?: import('./knowledge.ts').KnowledgePage; readonly item?: import('./knowledge.ts').Knowledge; readonly error?: string }
  'knowledge.forgotten': { readonly requestId: string; readonly session?: SessionId; readonly result?: import('./knowledge.ts').KnowledgeForgetResult; readonly error?: string }
  'compact.state': import('./control.ts').CompactState
  // 控制 · 技能——**技能目录**（U33 · 终端入口）。`skills.list` 的答复。
  // **不落库**：与 `model.catalog` / `grants.catalog` 同一条——它是**读出来的**
  // （技能目录本来就在盘上），落库＝把同一张表存 N 遍；且 `/skills` 是**反复看**的动作
  // （选择器），每按一下留一笔「问过」只会污染观测。重放要的是「当时用了哪一份材料」
  // （那在 `user` 条目的载荷里），不是「谁拉过一次目录」。
  'skills.catalog': {
    /**
     * 这一趟发现的技能——**次序即优先级**（项目 → 用户 → 配置；同作用域原生 → 兼容），
     * 与发现面 `discover()` 的产物同序（外壳的「同名直达取哪一份」就按它判）。
     */
    readonly skills: readonly SkillCatalogRow[]
    /**
     * **没进来的那些**（读不懂 / 读不到 / 被顶掉）——与端口侧同一条：静默丢弃会让人
     * 对着一个不生效的技能发呆。外壳据此在列表下方说一句（`choice` 是设计里的取舍，
     * 不必每次都念叨；`error` 必须说）。
     */
    readonly problems: readonly SkillProblemRow[]
    /** 一句话说明——只在有事要说时给。不给＝表自明。 */
    readonly note?: string
  }
  // 控制 · 路径——**路径候选**（U36）。`paths.list` 的答复。
  // **不落库**：与 `model.catalog` / `skills.catalog` 同一条——它是**读出来的**
  // （目录本来就在盘上），落库＝把同一张表存 N 遍；且它是**边打边问**的动作
  // （每改一个字问一次），留痕只会把观测淹掉。当时到底带了哪份材料**另有痕**
  // （`user` 条目的载荷 `refs`：位置 · 来源 · 实际交付内容），重放读的是那份。
  'paths.catalog': {
    /** 问的是哪个写法——外壳据它认领自己的那一份（边打边问，答复可能后到）。 */
    readonly query: string
    /** 候选（有界——实现侧封顶；确实还有更多时由 `note` 说一句，不静默截）。 */
    readonly rows: readonly PathCatalogRow[]
    /** 一句话说明——只在有事要说时给（超限未列全 / 这个写法读不了）。不给＝自明。 */
    readonly note?: string
  }
  /**
   * **选定那一条认出来了**——`paths.identify` 的答复（U62 · 图片的名字）。
   *
   * 有意答得**只有这一件**：它是不是一张图（不是 ⇒ 什么都不用说，照 `@路径` 那个块走）。
   * 是的话给**内容身份**与那几格人读的东西——外壳据此把那一处写成 `Image#N`。
   *
   * **不落库**：与 `paths.catalog` 同一条——它是**读出来的**（内容就在盘上），且这一问
   * 只是「这一条是什么」的当场答复；那一处引用到底带了什么材料**另有痕**
   * （`user` 条目的载荷 `refs`：位置 · 来源 · 实际交付内容），重放读的是那份。
   */
  'paths.identified': {
    /** 认的是哪一条——**原样回声**（外壳据它认领自己那一处引用；问几次都不混）。 */
    readonly path: string
    /**
     * **它是一张图**——认得出来才有这一格；**没有＝不是图**（或不在了 / 读不了）。
     *
     * ⚠️ **不给「为什么不是图」**：那不是这一问要答的事。引用本身照旧成立
     * （`@路径` 那个块一个字都不变），真到提交那一刻取不到，由**那一条**如实报错
     * ——「选入的时候就先报一串」会把一件还没发生的事说在前头。
     */
    readonly image?: {
      /** MIME（按字节认出来的那一种）。 */
      readonly mime: string
      /** 文件名（人读）——**元数据，不是身份**（图不一定来自文件）。 */
      readonly name: string
      /** 字节数——给「这一条一共多大」一个读数（**不含字节本体**）。 */
      readonly bytes: number
      /** **内容身份**：字节的 sha256（`records/blobs.ts` 那一刀），也就是 `BlobRef`。 */
      readonly blob: string
      /** 来源的人读写法（相对默认根 / 绝对）——记录与抬头要它。 */
      readonly label: string
    }
  }
  /**
   * **剪贴板那一下的答复**——`input.paste` 的回音（U107）。
   *
   * 与 `paths.identified` 同一分工：外壳够不着系统剪贴板，问一次，答复里给**那几格**
   * （内容身份 ＋ 人读那几件），外壳据此在插入点放一处 `Image#N`。图片那几格的形态
   * 与 `paths.identified.image` **逐字同形**——因为下游是同一件事（给那一处取号、写记录）。
   *
   * ## 两支互斥，而且**必须给一支**
   *
   * - **`image`**——取到了；
   * - **`problem`**——没取到，且这一格是**一句给人看的话**（剪贴板空 / 只有文本 /
   *   这台机器上取不了 / 这一张太大）。
   *
   * ⚠️ **这里与 `paths.identified` 有意不同**：那一条明写「不给为什么不是图」，
   * 因为**用户没在问那件事**（他只是选了一条路径，引用照旧成立）。这一条恰恰相反
   * ——用户按下的就是「把剪贴板里的图取进来」，取不到**就是这件事的结果本身**；
   * 一声不响会让他以为按漏了（「不许静默失败」，设计 · 文件与图片 · 剪贴板那一条）。
   *
   * ⚠️ **话在内核这一侧拼**（与 `paths.identified` 同一条）：缘由里那些字
   * （「剪贴板里只有文字」这种判据）来自**系统剪贴板的知识**，而外壳既不认 NSPasteboard，
   * 也不该去认——把它拆成错误码让外壳再拼一遍，等于同一件系统事实在两处各写一套。
   *
   * **不落库**：与 `paths.identified` 同一条——它是**一次动作的当场答复**，不是记录；
   * 那一处引用到底带了什么材料另有痕（`user` 条目的载荷 `refs`，重放读的是那份）。
   */
  'input.pasted': {
    /**
     * **取到了**——那几格与 `paths.identified.image` 同形（同一份用途：给那一处取号）。
     *
     * ⚠️ `label` / `name` 说的是**出处**，不是路径：剪贴板来的那一张**没有落位**
     * （设计 · 文件与图片），故它们写的是人读的来源（「剪贴板」那一类），**不编一个
     * 假文件名出来**。
     */
    readonly image?: {
      /** MIME（按字节认出来的那一种）。 */
      readonly mime: string
      /** 人读的名字——**元数据，不是身份**（剪贴板来的那一张本来就没有文件名）。 */
      readonly name: string
      /** 字节数——给「这一张一共多大」一个读数（**不含字节本体**）。 */
      readonly bytes: number
      /** **内容身份**：字节的 sha256（`records/blobs.ts` 那一刀），也就是 `BlobRef`。 */
      readonly blob: string
      /** 出处的人读写法——记录与抬头要它。 */
      readonly label: string
    }
    /** **没取到**——一句给人看的话（说明发生了什么）。与 `image` 互斥。 */
    readonly problem?: string
  }
  /**
   * **导出原图那一下的答复**（U110）——`image.export` 的结果。
   *
   * 两支互斥，且**必须给一支**（与 `input.pasted` 同一条分寸）：
   * - **`path`**——导到哪儿了（用户下一步要的就是它：自己拿去看 / 发给别人）；
   * - **`problem`**——没导成，且这一格是**一句给人看的话**（那份字节取不回来 / 写盘没成）。
   *   一声不响会让他以为按漏了。
   *
   * **话在内核这一侧拼**（与 `input.pasted.problem` 同一条）：缘由里那些字来自记录与
   * 文件系统的知识，而外壳既不读库也不碰盘。
   *
   * **不落库**：那一格路径是**一次性的**——重放到第二天，那个临时文件早没人清了。
   */
  'image.exported': {
    /** 导的是哪一张（**原样回声**）——外壳据它认领自己那一次。 */
    readonly blob: BlobRef
    /** **导出到了哪儿**——本地路径。与 `problem` 互斥。 */
    readonly path?: string
    /** **没导成**——一句给人看的话。与 `path` 互斥。 */
    readonly problem?: string
  }
  // 控制 · 外部工具——**外部服务器的一屏**（U39）。`mcp.list` / `mcp.reconnect` 的答复。
  // **不落库**：同 `model.catalog` / `grants.catalog` / `skills.catalog`——它是**读出来的**
  // （状态挂在连接上、工具表是发现的结果），落库＝把同一份读数存 N 遍；且 `/mcp` 是
  // **反复看**的动作（连接断了就再看一次），每按一下留一笔「问过」只会污染观测。
  // 重连这个**动作**本身也不落库：它不产生任何外部效果，是「再看一眼」而不是「做过什么」。
  'mcp.catalog': {
    /**
     * 配了哪几台、各是什么状态——**次序即配置里的键序**（身份就是顺序与名字）。
     *
     * 空表＝**一台都没配**（不是错：不写 `mcp.servers` 就是没有外部工具），
     * 外壳据此说一句「去哪儿配」而不是报错。
     */
    readonly servers: readonly McpCatalogRow[]
    /** 一句话说明——只在有事要说时给（重连的结果 / 认不出的服务器名）。 */
    readonly note?: string
  }
  /**
   * **界面偏好那两格**（U112）——`prefs.set` 的回话：**这一趟写成了什么**。
   *
   * 两条：
   * - **报的是落定之后那一份**（不是用户递进来的那一份）：写不成时（配置文件被外面改过、
   *   坏 JSON…）这一位仍是**盘上当下那份**，外壳据此把屏上那两格**摆回真的样子**
   *   ——不是把用户刚才点的那个当成成了；
   * - **`note` 是那一句话**（成了：改了哪几格；没成：为什么）。**没成也说清**，不静默吞掉。
   */
  'prefs.state': {
    /** 状态行那一行怎么摆（`MagicConfig.statusLine`）——缺省＝还没配过（默认那条）。 */
    readonly statusLine?: StatusLineConfig
    /** 本轮耗时显示口径；缺省为完整经过时间。 */
    readonly turnDuration?: import('../shared/config.ts').TurnDurationMode
    /** 主题预设（`MagicConfig.theme.preset`）——缺省＝ Crisp Obsidian（2026-12-04）。 */
    readonly themePreset?: import('../shared/config.ts').ThemePresetChoice
    /** 明暗口径（`MagicConfig.theme.mode`）——缺省＝ auto（跟随终端检测）。 */
    readonly themeMode?: import('../shared/config.ts').ThemeModeChoice
    /** 动效图标风格（`MagicConfig.motion.style`）——缺省＝ starburst；旧 `reduced` 迁译为 `off`。 */
    readonly spinnerStyle?: import('../shared/config.ts').SpinnerStyle
    /** 减少动效——**已退役**（由 `spinnerStyle: 'off'` 接替），读旧配置时仍报。 */
    readonly reducedMotion?: boolean
    /** 实验性 · 语音输入（`MagicConfig.experimental.voice`）——缺省＝关（D75）。 */
    readonly voice?: boolean
    /** 输入提交的缺省方式（`MagicConfig.inputMode`）——缺省＝队列按序（一期）。 */
    readonly inputMode?: import('../shared/config.ts').InputMode
    /** 一句话说明——只在有事要说时给（没写成的缘由 / 写成了哪几格）。 */
    readonly note?: string
  }
  'web.state': {
    /** 当前网页服务连接（`web.provider`）；缺省＝未配置。 */
    readonly provider?: string
    /** Fetch 的提炼模型映射（`models.cantrip`）；缺省＝未配置（只影响 Fetch）。 */
    readonly cantrip?: import('../shared/model.ts').ModelRef
    /** 这次保存写成了没有；只给 `web.configure` 的答复。 */
    readonly saved?: boolean
    /** 一句话说明——写没写成、为什么没写成，或“浏览不等于已连通”。 */
    readonly note?: string
  }
  'git.state': import('../worktree/types.ts').GitStateEventData
  'worktree.catalog': import('../worktree/types.ts').WorktreeCatalogEventData
  // 兜底——内核自身异常（非模型 / 工具域）
  error: { readonly message: string }
  // 预留——压缩（阶段 3 留位）
  'context.compacted': { readonly summary: RecordId }
}

// —— 信封与视图 ——

/**
 * 事件信封——每事件必带。
 *
 * **构造面**：泛型 `K` 收窄到单个 kind 以取得该 kind 的 `data` 形态。
 */
export type EventEnvelope<K extends EventKind = EventKind> = {
  readonly id: RecordId
  readonly session: SessionId
  /** 所属交代；轮外事件（会话级）为 `null`。 */
  readonly turn: TurnId | null
  /** 所属模型调用步；轮内但不是某一步的事件可缺席。 */
  readonly step?: StepId | null
  /** 执行代次——记录实际使用的承接代次；不是配置版本。 */
  readonly generation?: number
  readonly at: Timestamp
  readonly kind: K
  readonly data: EventDataOf[K]
}

/**
 * 内核事件——**判别联合视图**（消费侧按 `kind` 自动收窄）。
 *
 * 构造用 `EventEnvelope<K>`；消费用本类型——`if (e.kind === 'tool.call')` 即可收窄 `e.data`。
 * 全仓只此一个事件类型名（构造面与消费面是同一件事的两个视角，不是两个概念）。
 */
export type KernelEvent = { readonly [K in EventKind]: EventEnvelope<K> }[EventKind]

// —— 规则（记录 schema v0）——

/**
 * 规则：
 * ① 流式增量**不逐条落库**（实时走订阅）；
 * ② 大负载落 blob（阈值＝实现级常量）；
 * ③ 裁决与用量**只走事件**；
 * ④ 命名以词典规范名族为准。
 */

/**
 * 规则 ① 的清单——**不落库**的事件 kind（实时订阅专用）。
 *
 * `model.retry` 与 `model.delta` 同列的理由：退避期间那个「正在等」**是实时信号、
 * 不是重放事实**——重放只看终局（这次调用成了没有、内容是什么）。重试次数另落
 * `ModelCallResult.attempts`（可断），故不落库不丢信息。
 */
export const TRANSIENT_EVENT_KINDS: readonly EventKind[] = [
  'model.delta',
  'model.retry',
  'tool.output.delta',
  // 后台命令结束的回执同列的理由（U70）：它是**一次实时通报**——同一件事的**条目**已经
  // 落进会话了（那条 `user` 条目，载荷带 `notice`），落库＝把同一件事存第二遍。
  // 重放要的是「当时跑过哪些后台命令、结果如何」（读条目就有），不是「屏上闪了一句什么」。
  'exec.background.done',
  'background.state',
  // 会话状态同列的理由：它是「此刻有哪些会话、当前在哪条」的**快照**，
  // 而重放要的从来不是快照——是过程（谁切到了哪条）。落库只会把同一张表存 N 遍，
  // 且重放时越读越乱（旧快照会把新快照盖回去）。
  'session.state',
  'session.changed',
  'session.managed',
  'collaboration.view',
  // 读面答复同列的理由（第 19 轮）：它是**读出来的**——条目本来就在库里，
  // 落库＝把同一段内容存第二遍（长会话还会把库撑成两倍）。重放要的是「发生过什么」，
  // 不是「某人问过一次」。
  'session.history',
  // 模型面读答案同列的理由（D10 · 第 3 样）：与 `session.history` 同一条——它是
  // **读出来的**（注册表本来就在内存里），落库＝把同一张表存 N 遍；且外壳的 `/model`
  // 是**反复看**的动作（原型里就是拿它当选择器），每次按一下往库里留一笔「问过」
  // 只会污染观测。重放要的是「换过什么模型」（`model.switched` 落着），不是「看过几眼」。
  'model.catalog',
  // Models.dev 检索同列的理由：同上——资料在盘上，检索是边问边看的动作。
  'models.search',
  // 技能目录同列的理由（U33 · 终端入口）：与 `model.catalog` 同一条——它是**读出来的**
  // （技能目录本来就在盘上），落库＝把同一张表存 N 遍；且 `/skills` 是**反复看**的动作
  // （选择器），每按一下留一笔「问过」只会污染观测。当时到底用了哪一份材料**另有痕**
  // （`user` 条目的载荷：名字 · 来源 · 正文），重放读的是那份。
  'skills.catalog',
  // 路径候选同列的理由（U36 · 正文里的 `@`）：与 `skills.catalog` 同一条——它是**读出来的**
  // （目录本来就在盘上），且是**边打边问**的动作（每改一个字问一次），留痕只会把观测淹掉。
  // 当时带了哪份材料**另有痕**：`user` 条目的载荷 `refs`（位置 · 来源 · 实际交付内容）。
  'paths.catalog',
  'session.references',
  'memory.state',
  'memory.source',
  'memory.tidy.state',
  'knowledge.state',
  'knowledge.forgotten',
  // 选定那一条的认出结果同列的理由（U62）：与 `paths.catalog` 同一条——它是**读出来的**
  // （内容就在盘上），且这一问只是「这一条是什么」的当场答复（问几次都不混）。
  // 那一处引用到底带了什么材料同样**另有痕**（`user` 条目的载荷 `refs`：位置 · 来源 ·
  // 实际交付内容，含图片那一份 blob），重放读的是那份。
  'paths.identified',
  // 剪贴板取图的答复同列的理由（U107）：与 `paths.identified` 同一条——它是**一次动作的
  // 当场答复**（成败两种都是），不是记录；那一处引用到底带了什么材料**另有痕**
  // （`user` 条目的载荷 `refs`，含图片那一份 blob），重放读的是那份。
  // 失败那一次（`problem`）尤其不能落库：它是「当时按了一下、剪贴板里没图」的一刻，
  // 重放到第二天还把它翻出来印一遍，说的是一件早就不是当下的事。
  'input.pasted',
  // 导出原图同列的理由（U110）：那份字节与名字 / 类型本来就躺在 `user` 条目的载荷里
  // （读记录就有），而回执那一格（临时文件路径）是**一次性的**——重放到第二天，
  // 那个路径早就没人清了。
  'image.exported',
  // 技能使用回执同列的理由（U33）：它是**读出来的**——依据本来就在条目载荷里
  // （`UserPayload.refs` / 旧形的 `skills`：名字 · 来源 · 正文），落库＝把同一件事存第二遍。
  // 重放要的是「当时用了哪一份材料」（读条目就有），不是「当时屏上闪了一句什么」。
  'skill.used',
  // 提交收场同列的理由（U33）：它是**一次收下 / 没跑的答复**，与 `session.state` 同类
  // ——重放要的是过程（`turn.*` 与条目），不是「某人提交过一次」。且它是**异步答复**：
  // 落库之后，恢复时读到的旧回执会与当下的草稿状态对不上（它的配对键是外壳给的，
  // 跨进程重开就没人认领了）。
  'input.settled',
  'input.pending',
  // 未读材料回执同列的理由（U63）：与 `skill.used` 同一条——它是**读出来的**
  // （引用了哪几份在 `UserPayload.refs` 里，读没读在工具条目里），落库＝把同一件事存第二遍。
  // 重放要的是「当时到底读了什么」（读条目就有），不是「屏上闪过一句什么」。
  'input.unread',
  // 外部服务器一屏同列的理由（U39）：与 `model.catalog` 同一条——它是**读出来的**
  // （状态挂在连接上、工具表是发现的结果），落库＝把同一份读数存 N 遍；
  // 且 `/mcp` 是**反复看**的动作，每按一下留一笔「问过」只会污染观测。
  // 重连这个动作也不落库：它不产生外部效果（重放要的是「发生过什么」）。
  'mcp.catalog',
  // 计划变更同列的理由（U34）：它是**条目载账之后的一声通报**——内容本来就在条目载荷里
  // （`ToolResultPayload.plan`），落库＝把同一件事存第二遍。重放要的是「当时计划是什么」
  // （读条目就有），不是「屏上闪了一下」；且它是**此刻的读数**，落库之后恢复时读到的旧通报
  // 会与当下的清单打架（同 `session.state` 那条：快照落库，重放时越读越乱）。
  'plan.changed',
  // 供应商管理面同列的理由（U41）：与 `model.catalog` 同一条——它是**读出来的**
  // （配置本来就在盘上），落库＝把同一份读数存 N 遍。**保存与移除的动作也不是事件**：
  // 它们的痕在配置文件里（少了一条 / 多了一条），重放要的是「发生过什么」，
  // 不是「某人看过一次管理页」。
  'provider.catalog',
  // 界面偏好同列的理由（U112）：与 `provider.catalog` 同一条——它是**写盘的答复**
  // （痕在配置文件里：`statusLine` / `motion` 那两格），落库＝把同一条读数存第二遍。
  // 重放要的是「当时配成什么样」（读配置就有），不是「某人在哪一屏上点过一下」。
  'prefs.state',
  // 网页服务读数同列的理由（U94）：与 `prefs.state` 同一条——痕在配置文件里
  // （`web.provider`），落库＝把同一份读数存第二遍。
  'web.state',
  // Git / Worktree 状态同列的理由：它是磁盘与仓库状态的此刻快照（按需现读），
  // 不属对话过程事实，落库会在重放或恢复时与当下实际分支打架。
  'git.state',
  'worktree.catalog',
]

/** 整轮耗时所需的原始事实；显示侧与记录读取共用这一边界。 */
export type TurnTimingEvent = Extract<KernelEvent, { kind: 'turn.start' | 'turn.end' | 'tool.decision' }>
export function isTurnTimingEvent(event: KernelEvent): event is TurnTimingEvent {
  return event.kind === 'turn.start' || event.kind === 'turn.end' || event.kind === 'tool.decision'
}
