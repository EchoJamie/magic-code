import type { InputManage, InputPurpose } from './input.ts'
/**
 * 共享语言 · 控制面（命令面 · 配对）——已冻结。
 *
 * 出处：技术方案 · 接入（「消息目录（首站）」）。
 * 形态——类型化接口 + 事件订阅；首站同进程直连；消息按**可序列化**设计（JSON 友好）——
 * **即便同进程也走此协议**（不走内部直调）：并行开发与后续换壳的共同地基。
 *
 * 事件侧＝**事件流 kind 族**（不在此另立形态）；外壳按 `kind` 判别收窄——用
 * `events.ts` 的判别联合视图 `KernelEvent`。
 */

import type { StatusLineConfig, SpinnerStyle, ThemeConfig } from '../shared/config.ts'
import type { InputRefPlace } from './entries.ts'
import type { BlobRef, RecordId, SessionId } from '../shared/ids.ts'
import type { ModelChoice, ReasoningSetting } from '../shared/model.ts'
import type { CollaborationCommand } from './work-coordination-control.ts'

/**
 * **草稿里绑定的技能引用**（U33）——**只带身份，不带正文**。
 *
 * 绑定与加载是两件事：外壳选定一个技能时只把这对身份挂上草稿（`text` 仍可继续编辑），
 * **主文到真实提交那一刻才取**。由头是硬要求：「提交前零主文加载」——
 * 选定即读正文，等于把一次纯浏览变成一次 IO，还读的是一份可能压根不会被发出去的东西。
 *
 * `path` 是技能目录的**真路径**（`Skill.path`）——身份就在这儿，同名不同来源因此分得开；
 * `name` 跟着走是为了**报错时指得出是谁**（失效的是「哪个技能」这句话的一半）。
 */
export type SkillRef = {
  readonly name: string
  readonly path: string
}

/**
 * **正文里的引用**（U36）——文件 / 目录 / 技能 / 图片，**留在用户说的那个位置**。
 *
 * 与 `InputRefEntry`（记录侧）的分工：这里只有**位置 ＋ 身份**——正文是那一句原话
 * （引用文字就在里面），材料本身**到真实提交那一刻才取**（文件读当前内容、技能取主文）。
 * 取回来之后与位置、来源一起落进 `InputRefEntry`（那是记录侧，多一份「实际交付内容」）。
 *
 * - `at` —— 引用文字在 `text` 里的起点（UTF-16 下标）；
 * - `marker` —— 那一段文字是什么（`@src/login.ts` / `/review` / `@shot.png`），随正文一起走；
 * - `source` —— **身份**（真路径）：技能＝技能目录真路径，文件 / 目录 / 图片＝那条路径的真身。
 *   同名两份技能靠它分开；「失效不换同名项」也才有判据。
 */
export type InputRef = InputRefPlace &
  (
    | { readonly kind: 'note'; readonly source: string; readonly session: SessionId }
    | { readonly kind: 'session'; readonly source: SessionId; readonly through?: RecordId }
    | { readonly kind: 'memory'; readonly source: string; readonly scope: { readonly kind: 'session'; readonly session: SessionId } | import('./knowledge.ts').KnowledgeScope; readonly revision: number }
    | { readonly kind: 'skill'; readonly name: string; readonly source: string }
    | { readonly kind: 'file'; readonly source: string; readonly external?: true }
    | { readonly kind: 'dir'; readonly source: string; readonly external?: true }
    /**
     * **一张图**（`@` 选入 / 剪贴板取来）——引用带的是**字节所在**，不是一条要现读的路径。
     *
     * ⚠️ **与上面三支不同：它不按 `source` 现读**。那一份字节早随当时的条目落库了，
     * 而它恰恰可能是「源文件已经删掉」的那一张——设计明写「复用保存字节，**不依赖原路径**」。
     * 故这一支带的是**字节所在**（`blob`，对消费者不透明，同 `BlobRef` 的定义）＋
     * 「它是什么」（`mime` / `name`），提交那一刻按引用取回字节、不再碰文件系统。
     *
     * `source` / `label` 仍在：它们是**这份材料的出处**（历史行与记录都要它——
     * 「这是从哪儿来的那一张」不能因为源文件没了就答不上来）。
     */
    | {
        readonly kind: 'image'
        readonly source: string
        readonly label: string
        readonly name: string
        readonly mime: string
        readonly blob: BlobRef
        readonly external?: true
      }
  )

/**
 * 用户输入。
 * 命令负载与 `ConversationService.submit` 入参**同一形态**——两处不各立一份。
 *
 * **一次交代＝正文 ＋ 它里面的引用**（U36 起）——整份随 FIFO 排队、整份落账，
 * 不在「取出时才拼一个当下的材料」：忙时两条交代各带各的材料，出队后不能被串成同一条。
 *
 * **引用在正文里的位置是用户表达的一部分**——「先读 @需求.md，再按 /review 检查
 * @src/login.ts」里的前后文字指向哪件事，靠的就是那个次序。故 `refs` 是一份**有序**表，
 * 而正文一个字都不剥（`/review` 留在原处，不再被抽成一个独立参数）。
 */
export type UserInput = {
  readonly purpose?: InputPurpose
  readonly local?: true
  /**
   * **打断插入式提交**（option+回车）——模型运行中，这条话在**下一个请求边界**
   * （工具结果之后、下一请求之前）并入会话；已派发的工具照常跑完，不拦截。
   * 缺省（普通回车）＝队列按序：当前工作收束后按序处理。
   */
  readonly insert?: true
  /**
   * **队列合并的随行行**（消费侧内部传递，一期）——处理时并入这条消息的后续
   * 排队行的 ref；`message.user` 事件按它把整组合并的输入行告知外壳。
   * **不落账本语义**：只随合并后的那条输入走到消费点。
   */
  readonly mergedRefs?: readonly string[]
  /**
   * **共同补充**（协作边界 · T2.1）——engine 受理 shared 补充时随行落账，消费侧据此
   * 走「补充发布」语义。**shared 位持久在台账行上**，不依赖唤醒帧传参：对账补发与
   * ready 补发的 `collaboration.wake` 帧不带 shared，没有这一位就会把同一份补充
   * 错按普通交代消费（成员看不到约束）。缺省 ＝ 普通交代。
   */
  readonly shared?: true
  readonly text: string
  /**
   * 本次交代带上的材料——**有序**（按各自在正文里的位置），可为空。
   *
   * 缺省 ＝ 纯文本输入（`pending:string[]` 时代的行为一字不动）。给了就**必须送到**：
   * 其中任何一份取不到（文件读不了 / 技能主文取不到），这一次交代**不跑**
   * （不换同名项、不忽略它继续）——「我让你拿这份材料做这件事」是用户的明确交代，
   * 内核不能替他把这句话删掉一半，也不能拿另一份顶上去冒充。
   */
  readonly refs?: readonly InputRef[]
  /**
   * **旧写法**（U33）：只带技能、**没有位置**。
   *
   * 留它只为一件事——**旧脚本与旧调用方照跑**（`--script` 的 `{ input: { skills } }`）。
   * 那一份照旧按「材料在正文之前」展开、照旧落进 `UserPayload.skills`（旧形）：
   * **不替它编一个位置**（设计 · 终端交互：旧记录没有位置信息就按原记录呈现，
   * 不编造原插入点）。新写入一律走 `refs`。
   */
  readonly skills?: readonly SkillRef[]
  /**
   * **提交的配对键**（外壳给）——回执（`input.settled`）按它配对，供外壳把失败认回
   * 对应的那份草稿。
   *
   * 为什么必须由外壳给：内核看得到的只是「又进来一条交代」，说不出它是屏上哪一份草稿
   * ——而「异步失败不能覆盖用户后来编辑的新稿」正需要这个对应关系。缺省 ＝ 不回执
   * （旧调用方一字不动），但**失败照报**（见 `input.settled`）。
   */
  readonly ref?: string
  /**
   * **这一条是内核自己投的，不是用户说的**（U70）——当前只有一件：后台命令跑完了，
   * 内核把那条「跑完了 ＋ 输出在哪儿」投进它自己那条会话。
   *
   * 走的是**同一条交代通道**（它要让模型看见，而模型认的正是这一条），代价只是这一位：
   * 带上它，条目载荷记下说话人（`UserPayload.notice`），会话标题与屏上那一行因此都不会
   * 把它当成用户的话（见契约 `UserPayload.notice`）。
   *
   * ⚠️ **它不是权限或校验上的「免检」标记**：内容一样进上下文、一样落账。
   */
  readonly notice?: true
  readonly background?: import('./background.ts').BackgroundChange
  /**
   * **这一条交代希望用的模型选择**——窗口自己的意图。
   *
   * 还没有会话时切模型只改窗口自己（内存），发送时随这一条带过来：装配按它建注册表，
   * 「切完的第一条消息就走新模型」。缺省 ＝ 按配置默认。
   */
  readonly model?: ModelSwitchRequest
}

/**
 * `input.submit`——用户输入。
 *
 * TODO(规划侧)：技术方案只写「用户输入」，未定负载字段；占位为单文本。
 */
export type InputSubmit = { readonly type: 'input.submit' } & UserInput

/** `turn.interrupt`——中断（首站：Ctrl+C）。 */
export type TurnInterrupt = {
  readonly type: 'turn.interrupt'
}

/**
 * 换模型的请求（阶段 2）——**命令负载与路由入参同一形态**（同 `UserInput` 之例，两处不各立一份）。
 *
 * 两件都可缺，看要换什么：只给 `provider` ＝换条目（模型取该条目的默认）· 只给 `model`
 * ＝留在这家换模型 · 都给＝一起换 · **都不给＝不晓得更成什么**（如实报，不猜）。
 */
export type ModelSwitchRequest = {
  readonly choice?: ModelChoice
  readonly reasoning?: ReasoningSetting
}

/**
 * `model.switch`——运行时换模型（阶段 2 · 技术方案 · 模型策略「切换」）。
 *
 * **换模型＝换接缝下游**：上下文由内核构造，对话域 / 记录域**不知道发生过切换**——
 * 它们照旧把模型名送出去，接缝按选中改道。故本命令**不动会话、不动上下文**。
 *
 * **切不动就不动**：装配据注册表的判别式结果处置，失败**不半途改**（原选原样保留）；
 * 理由——「换了一半」比「没换成」坏得多（条目换了、模型名还是上家的，多半打不通）。
 */
export type ModelSwitch = { readonly type: 'model.switch' } & ModelSwitchRequest

// —— 会话面（阶段 2 · U16 · 技术方案 · 会话与多会话）——
//
// 四支与别的命令**同一条路**：外壳发命令 → 控制面传输 → 控制域 → 对话域
// （即便同进程也走协议——「不走内部直调」是并行开发与后续换壳的共同地基）。
// 结果不回在命令上：内核以事件答复（`session.state`——见 `events.ts`），
// 与命令面「只发不收」的既有姿势一致。

/** `session.list`——列出会话（外壳要一屏目录时发）。 */
export type SessionList = { readonly type: 'session.list'; readonly archived?: boolean }

/** 引用目录只列来源，不选择或启动会话；查询与分页回执独立于当前输入目标。 */
export type SessionReferenceList = { readonly type: 'session.references'; readonly requestId: string; readonly query: string; readonly offset?: number }
export type MemoryRead = { readonly type: 'memory.read'; readonly requestId: string; readonly session?: SessionId } & import('./notes.ts').NoteReadQuery
export type MemoryTidy = { readonly type: 'memory.tidy'; readonly requestId: string; readonly session: SessionId; readonly focus?: string }
export type MemorySourceRead = {
  readonly type: 'memory.source'; readonly requestId: string
  readonly session?: SessionId
  readonly source: import('./memory.ts').MemorySource
  /** 事项来源按 item 校验；会话引用按实际已受理输入 ref 校验范围。 */
  readonly item?: string
  /** 当前会话笔记内的历史链接；不扩大历史授权范围。 */
  readonly path?: string
  readonly inputRef?: string
  readonly knowledge?: string
  readonly limit?: number
}
export type KnowledgeCommand =
  | { readonly type: 'knowledge.query'; readonly requestId: string; readonly session?: SessionId; readonly query?: import('./knowledge.ts').KnowledgeQuery }
  | { readonly type: 'knowledge.read'; readonly requestId: string; readonly session?: SessionId; readonly id: string }
  | { readonly type: 'knowledge.forget' | 'knowledge.forget-result'; readonly requestId: string; readonly session?: SessionId; readonly scope: import('./knowledge.ts').KnowledgeScope; readonly id: string; readonly expectedRevision: number }
export type CompactState = {
  /** 本次至少一次笔记保存成功；不表示历史覆盖已提交。 */
  readonly notesSaved?: boolean
  readonly accepted?: true
  readonly requestId: string
  readonly focus?: string
  /**
   * 触发来源——**谁发起的这次压缩**（自动的预算压力 vs 外壳 `/compact`）。
   * 展示层据此说「Auto / slash」，不靠 requestId 的形态去猜。
   */
  readonly trigger?: 'auto' | 'slash'
  readonly state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'no-material' | 'unknown'
  readonly reason?: string
  readonly summary?: RecordId
}
export type CompactCommand =
  | { readonly type: 'compact.request'; readonly requestId: string; readonly session: SessionId; readonly focus?: string }
  | { readonly type: 'compact.query'; readonly requestId: string; readonly session: SessionId }
  | { readonly type: 'compact.cancel'; readonly requestId: string; readonly session: SessionId }

/** `session.new`——新建一条会话并切过去（产品方案 功能 1：多会话的新建）。 */
export type SessionNew = { readonly type: 'session.new' }

/**
 * `session.open`——切换会话（装载它、继续推进）。
 *
 * **与恢复是两条路径**（技术方案 · 会话与多会话）：本命令**只是装载**——
 * 处置在途操作是恢复的活（启动流转那一路），不在这里捎带。
 *
 * `session` ＝目标会话 id；**内核之外谁都不解释它**（id 是分束键，不是内容）。
 */
export type SessionOpen = { readonly type: 'session.open'; readonly session: SessionId }

/**
 * `session.rename`——改标题（技术方案 · 会话与多会话：标题＝首条消息摘要、**可改**）。
 *
 * 与「新建 / 切换 / 列表」同层：标题是会话的属性，改它既不是换模型也不是交代。
 * `title` 为**用户给出的原文**——截断 / 归一归对话域（命令面不替它裁剪）。
 */
export type SessionRename = {
  readonly type: 'session.rename'
  readonly session: SessionId
  readonly title: string
}

/**
 * `goal.set` / `goal.clear`——**外部观测监工的目标设定**（slash 指令）。
 *
 * `text` 为用户给出的原文（截断归对话域）。目标**不注入执行者上下文**——
 * 命令到执行器后落 goal 持久面（独立两表），判决器轮末读取；外壳据
 * `goal.changed` 事件刷新独立顶栏。
 */
export type GoalSet = { readonly type: 'goal.set'; readonly session: SessionId; readonly text: string }
export type GoalClear = { readonly type: 'goal.clear'; readonly session: SessionId }
export type GoalCommand = GoalSet | GoalClear
/** 会话命令四支——控制域**原样转手**给对话域（它不认识会话）。 */
export type SessionArchive = { readonly type: 'session.archive' | 'session.restore'; readonly session: SessionId }
export type SessionCommand = SessionList | SessionNew | SessionOpen | SessionRename | SessionArchive

/**
 * `history.read`——**读侧命令**（阶段 2 补 · 技术方案 · 领域划分：「读面走控制面」）。
 *
 * **由头**：外壳**重建展示**（恢复第 5 条 / D1 切换后的重画）要条目，而**外壳够不着记录域**
 * （域不认知外壳）。给外壳注入一个只读端口同进程能跑，但**第二站跨进程时不通**——
 * **控制面是唯一一直通的路**（跨设备也一样）。故读也走命令面，答复走事件（`session.history`）。
 *
 * `session` 不给 ＝ **当下这条**（重建展示的常见情形：切换完就重画，不必先报 id）。
 */
export type HistoryRead = {
  readonly type: 'history.read'
  readonly session?: SessionId
}

/**
 * `plan.read`——**当前计划笔记的读侧命令**。
 *
 * **由头**（2026-11-24）：计划本来就不该搭 `session.history` 的车——历史帧预算
 * 只管会话历史条目，计划是面板的主数据，被当「预览」裁到 2KiB 再逐层均分，
 * resume 后 Ctrl+T 满屏截断标记。改走自己的路：**命令进、事件出**（答复走
 * `plan.changed`，带 `requestId` 供对账），全文下发，**不做任何裁剪**。
 *
 * `session` 不给＝连接当前选中的那条。
 */
export type PlanRead = {
  readonly type: 'plan.read'
  readonly requestId: string
  readonly session?: SessionId
}

/**
 * `model.list`——**模型条目表的读侧命令**（缺陷 D10 · 第 3 样）。
 *
 * **由头**：外壳的 `/model` 要列出**注册表全量**（含从未调用过的条目），而外壳够不着
 * 注册表（那是装配的把手）——与 `history.read` 同一处境（外壳够不着记录域）：
 * **控制面是唯一一直通的路**，故读也走命令面，答复走事件（`model.catalog`，**不落库**）。
 *
 * **无参**——问的就是「都有哪些」；「当前用的是哪条」由答复里的 `current` 一并给
 * （同一次往返说清一整屏）。
 *
 * 与 `model.switch`（空参）的分工：那条**只发不收**、回话是一句「没说要换成什么」的
 * 失败缘由——**那不是读面**（读面不该以「换失败了」作答，也不该因此落库一笔）。
 */
export type ModelList = { readonly type: 'model.list' }

/**
 * `skills.list`——**技能目录的读侧命令**（U33 · 终端入口）。
 *
 * **由头**：`/skills` 要列**当下发现的**技能（名称 / 简述 / 来源），而外壳够不着执行域的
 * 发现面（那是装配的把手）——与 `model.list` / `grants.list` 同一处境：
 * **控制面是唯一一直通的路**，故读也走命令面，答复走事件（`skills.catalog`，**不落库**）。
 *
 * **无参**——问的就是「都发现了哪些」。技能是**随用户编辑变的目录**，故这条命令
 * **每按一次问一次**（发现面自己每次现扫）：读到的就是那一下的当前内容。
 *
 * ⚠️ **不是「选定技能」**——选定只绑定草稿（`UserInput.skills` 带的是身份），
 * 主文到真实提交那一刻才取。读侧命令只管「有什么、在哪儿」。
 */
export type SkillList = { readonly type: 'skills.list' }

/**
 * `paths.list`——**路径候选的读侧命令**（U36 · 正文里的 `@`）。
 *
 * **由头**：`@` 要边打边列候选（「`src/lo` 有哪几条」），而那要**看文件系统**——
 * 外壳不碰盘（域与外壳都只经控制面说话），故与 `model.list` / `grants.list` /
 * `skills.list` 同一处境：读也走命令面，答复走事件（`paths.catalog`，**不落库**）。
 *
 * `query` ＝ `@` 之后用户正在打的那一段（可以是空串＝列出默认根那一层）。它是**用户打的
 * 写法**，不是路径：解析（相对默认根 / 绝对）与「它在哪个根里」的判定**全在实现那一侧**
 * （执行域的路径面），外壳只把那一串原样递过来。
 *
 * ⚠️ **这一条只回答「有这么一条吗、它是文件还是目录」**——**不读内容、不授权任何东西**：
 * 选定（按下回车把引用放进正文）才是用户明确的动作，材料到提交那一刻才读
 * （见 `InputRef`）。
 */
export type PathList = { readonly type: 'paths.list'; readonly query: string }

/**
 * `paths.identify`——**认一认「我选定的这一条」**（U62 · 图片的名字）。
 *
 * **由头**：图片的**名字**是 `Image#N`（设计 · 文件与图片「图片的身份与名字」），
 * 而名字要**指认得出来**——同一张图（同内容）在一段输入里必须是同一个名字，
 * 两张不同的图必须分得开。判据是**内容身份**（字节的 sha256），而外壳**不碰盘**
 * （域与外壳都只经控制面说话）——它按不下 sha256 这一刀。
 *
 * 所以选定那一下要**问一次**：这一条是不是一张图？是的话，它的内容身份是什么？
 *
 * ⚠️ **为什么与 `paths.list` 分开，而不是把它加宽**：那一条是**边打边问**的浏览
 * （每改一个字问一次），设计明写它**不读内容**（「选定才是用户的动作，材料到提交那一刻
 * 才读」）。把「读一次内容」塞进浏览面，等于**每打一个字就把候选里那几张图读一遍**。
 * 这一条只在**回车选定之后**发——那正是设计说的那个「用户的动作」。
 *
 * ⚠️ **只认得出「是 / 不是图片」与它的身份，不改这次交代的送达**：材料怎么到模型那条
 * 归别处（U63 那一面）；这里问到的身份，是**块上的名字**据以取号的那一件。
 *
 * `path` ＝选定的**真路径**（`PathCatalogRow.path`，身份就是它）；
 * `external` ＝那一条在不在工作区里（用户在候选里看到的那一格，**原样带过来**——
 * 「工作区外只收单个文件、走只读附件」那条判据在实现侧，外壳不自己判里外）。
 */
export type PathIdentify = {
  readonly type: 'paths.identify'
  readonly path: string
  readonly external?: true
}

/**
 * 命令目录（首站 ＋ 阶段 2 的 `model.switch` / 会话四支 / 读侧两支 ＋ U22 的授权两支
 * ＋ U33 的技能目录一支 ＋ U36 的路径候选一支 ＋ U62 的认出选定那一条）——外壳发往内核的全部消息。
 * `mcp.list`——**外部服务器的一屏**（U39）。
 *
 * **由头**：`/mcp` 要列已配置的身份、连接状态与工具数，而外壳够不着那一束连接
 * （生命周期是装配编排的）——与 `model.list` / `grants.list` / `skills.list` 同一处境：
 * **控制面是唯一一直通的路**，故读也走命令面，答复走事件（`mcp.catalog`，**不落库**）。
 *
 * **无参**——问的就是「配了哪些、各是什么状态」。状态是**读出来的当下值**：每条连接自己的
 * `state`，不另立一本账，也不后台轮询（见 `McpCatalogRow`）。
 */
export type McpList = { readonly type: 'mcp.list' }

/**
 * `mcp.reconnect`——**显式重连一台外部服务器**（U39）。
 *
 * 与 `grants.revoke` 同一个姿势：**不是读面**，而是一次用户动作（`/mcp reconnect <服务器>`）；
 * 答复照走 `mcp.catalog`——重连之后那一屏要能立刻说清新的状态与工具表。
 *
 * **不重放业务调用**：重做的只有连接与发现。认不出的服务器名不当作错误（清单照给，
 * 缘由写在答复的 `note` 上）。
 */
export type McpReconnect = {
  readonly type: 'mcp.reconnect'
  /** 重连哪一台——配置里的条目名（**身份**）。 */
  readonly server: string
}

/**
 * `input.paste`——**把剪贴板里的图取进来**（U107）。
 *
 * ## 由头
 *
 * 设计里那个位置一直是留着的：**图不一定来自文件**（设计 · 文件与图片「图片的身份与名字」），
 * 而 `Image#N` 之所以是**编号**而不是路径，正是为了这一条——剪贴板来的那一张**没有落位、
 * 没有文件名**。但「读剪贴板」那一跳此前**没人实现**（同一节里列为独立验证项）。
 *
 * ## 为什么是内核去读，而不是外壳
 *
 * 终端**没有标准通道**能递原始图像（paste 是文本通道，`Cmd+V` 被终端自己接走）——
 * 所以读的是**进程自己**这条系统通道（macOS 上走 `pngpaste` / `osascript`，见
 * `execution/clipboard.ts`）。而**外壳不碰系统**（它连盘都不碰，只经控制面说话），
 * 故这一跳落在内核这一侧，与 `paths.identify` 同一处境：**读走命令面，答复走事件**。
 *
 * ## 无参
 *
 * 命令只表达「用户按了取图那一下」。**剪贴板是什么由内核当场去看**——外壳既看不见
 * 剪贴板，也不该替它猜一个（同 `paths.list` 那条「拿不到的不编」）。
 *
 * ## 唯一如实标注的例外：SSH
 *
 * 剪贴板读的是**跑这条命令那台机器**的。magic 跑在远端时，读到的（或读不到的）是**远端**
 * 的剪贴板——本机的那一份过不来。答复里的缘由按实际发生的事说，不假装成功。
 */
export type InputPaste = { readonly type: 'input.paste' }

/**
 * **导出原图**（U110）——把记录里那张图的字节落到一个本地文件上，并把路径交回用户。
 *
 * ## 为什么是一条命令（而不是界面那一层自己写盘）
 *
 * **字节在记录的 blob 库里**（内容身份是 sha256），而那份字节只有内核这一侧读得到
 * ——外壳手上只有 `blob` 这一个不透明的引用（`BlobRef`）。故「写一个文件」这件事要
 * 分两半：**取字节归内核**（记录就是真源，且「源文件删了也取得回」靠的正是它），
 * **落点在哪儿、重名怎么办归装配**（域不碰文件系统，同配置 / 授权的读写）。
 *
 * ⚠️ **只带 `blob` ＋ 那两格人读的**（名字 / 类型）——不带记录 id：这一屏是**从记录里
 * 读出来的**（`user` 条目载荷里那几处 `refs`），材料的位置本来就在手上；再让它回去
 * 认一次「哪一条记录」等于把同一件事在两处各记一遍。
 *
 * 答复走事件（`image.exported`，**不落库**）：导出那一下的落点是一次性的。
 */
export type ImageExport = {
  readonly type: 'image.export'
  /** 字节所在（**对消费者不透明**——外壳原样带着它走）。 */
  readonly blob: BlobRef
  /** 文件名（人读）——导出文件的名字从它来（清洗过，见装配那一侧）。 */
  readonly name: string
  /** MIME——原名没有扩展名时按它补一个。 */
  readonly mime: string
}

/**
 * 命令目录（首站 ＋ 阶段 2 的 `model.switch` / 会话四支 / 读侧两支 ＋ U22 的授权两支
 * ＋ U33 的技能目录一支 ＋ U39 的外部服务器两支 ＋ U113 的 `model.configure` ＋ U107 的剪贴板取图
 * ＋ U110 的导出原图）
 * ——外壳发往内核的全部消息。
 */
/** **显式刷新模型信息**（U41）——答复走 `model.catalog`，先回旧缓存再回刷新后的一份。 */
export type ModelRefresh = {
  readonly type: 'model.refresh'
  readonly provider?: string
}

/**
 * **检索 Models.dev 的型号**（手动对位）——答复走 `models.search`（不落库）。
 *
 * 由头：自定义渠道常把型号名改成自己的写法，`models.dev` 上那条却对不上名字。
 * 这里只**按名字/供应商找候选**，让用户挑一条、把它的资料填进自己那条型号的用户覆盖；
 * 抄进覆盖的始终是**我们这条连接的原始型号**，不改写供应商缓存。
 *
 * 读的是本地那份 Models.dev 资料：没有缓存就如实说没有，不替用户联网兜底。
 */
export type ModelsSearch = {
  readonly type: 'models.search'
  readonly query: string
}

/** 连接一览（**管理面读侧** · U41）——答复走 `provider.catalog`（不落库）。 */
export type ProviderList = { readonly type: 'provider.list' }

/**
 * 保存一条连接（U41）——**接入 / 改名 / 更新认证 / 改地址**共一个动作。
 *
 * `apiKey` **缺省 ＝ 不动已存的那个**；给了空串 ＝ 清除（回到环境变量回退）。
 */
export type ProviderSave = { readonly type: 'provider.save' } & ProviderSaveRequest

/** `provider.save` 的负载——命令负载与路由入参同一形态。 */
export type ProviderSaveRequest = {
  readonly expectedStamp?: string | null
  readonly protocol?: import('../shared/model.ts').ModelProtocol | null
  readonly auth?: import('../shared/model.ts').ProviderAuth
  readonly provider: string
  readonly vendor?: string
  readonly name?: string
  readonly region?: string
  readonly baseURL?: string
  /** 凭据——**缺省 ＝ 不改**；空串 ＝ 清除。**不入日志 / 事件 / 记录**。 */
  readonly apiKey?: string
}

/** 移除一条连接（U41）——**不静默级联**。 */
export type ProviderRemove = {
  readonly type: 'provider.remove'
  readonly provider: string
}

/** **设为默认**（U41）——写配置里的默认选择，**不改当下**。 */
export type ModelConfigure = { readonly type: 'model.configure' } & ModelConfigureRequest
export type ModelConfigureRequest = {
  readonly expectedStamp?: string | null
  readonly choice: ModelChoice
  readonly provider: string
  readonly model: string
  readonly initialize?: boolean
}

/** **读网页服务配置**（U94）——答复走 `web.state`。 */
export type WebList = { readonly type: 'web.list' }

/** **设置网页服务连接**（U94）——`provider: null` ＝ 清除引用。 */
export type WebConfigure = {
  readonly type: 'web.configure'
  readonly expectedStamp?: string | null
  readonly provider: string | null
}

export type PrefsSet = { readonly type: 'prefs.set' } & PrefsSetRequest

/**
 * `prefs.set` 的负载——**给什么改什么**（不带的键原样不动）。
 *
 * `statusLine` 与其余各键各自独立；`statusLine` 是整份替换。
 */
export type PrefsSetRequest = {
  readonly statusLine?: StatusLineConfig
  readonly theme?: ThemeConfig
  /** 动效图标风格（U112 · 2026-12-04）——`off` ＝ 无图标。 */
  readonly motionStyle?: SpinnerStyle
  readonly turnDuration?: import('../shared/config.ts').TurnDurationMode
  /** 输入提交的缺省方式（一期）：`queue` 队列按序（缺省）· `insert` 打断插入。 */
  readonly inputMode?: import('../shared/config.ts').InputMode
  /** 实验性 · 语音输入开关（`MagicConfig.experimental.voice` · D75）。 */
  readonly voice?: boolean
}

export type GitRefresh = { readonly type: 'git.refresh' }
export type WorktreeList = { readonly type: 'worktree.list'; readonly requestId?: string }
export type WorktreeLeave = { readonly type: 'worktree.leave'; readonly session?: SessionId }

export type Command = import('./background.ts').BackgroundCommandRequest
  | CollaborationCommand
  | InputSubmit
  | InputManage
  | TurnInterrupt
  | ModelSwitch
  | SessionCommand
  | GoalCommand
  | SessionReferenceList
  | MemoryRead
  | MemoryTidy
  | MemorySourceRead
  | KnowledgeCommand
  | CompactCommand
  | HistoryRead
  | PlanRead
  | ModelList
  | ModelRefresh
  | ModelsSearch
  | ModelConfigure
  | WebList
  | WebConfigure
  | { readonly type: 'model.override'; readonly expectedStamp?: string | null; readonly provider: string; readonly model: string; readonly override: import('../shared/model.ts').ProviderModelOverride | null }
  | ProviderList
  | ProviderSave
  | ProviderRemove
  | SkillList
  | PathList
  | PathIdentify
  | McpList
  | McpReconnect
  | InputPaste
  | ImageExport
  | PrefsSet
  | GitRefresh
  | WorktreeList
  | WorktreeLeave
