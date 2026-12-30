import type { LogLevel } from './diagnostics.ts'
/**
 * 共享语言 · 配置形制（已冻结 · 字面冻结字段名）。
 *
 * 出处：技术方案 · 配置与密钥。
 * 配置文件住 **Magic 基础目录**下（默认 `~/.magic/config.json`，见 `resolveMagicHome`）；
 * 字段随阶段生长——**形制首站即立**。
 * **密钥纪律**——`apiKey` 存配置文件（提示 600 权限）或环境变量覆盖；**key 永不入记录 / 事件**。
 *
 * 本文件是共享语言中**唯一带物的地方**——三个无依赖纯函数（规则载体）；其余皆类型。
 */

import type { McpConfig } from './mcp.ts'
import type { ModelRef, ProviderModelOverride, ModelProtocol, ProviderAuth } from './model.ts'
import type { ModelSwitchRequest } from '../conversation/control.ts'

/**
 * **Magic 基础目录的末段名**——统一基础路径 ＝ `<MAGIC_HOME 或 $HOME>` ＋ 它。
 *
 * 这一串是**布局**（「Magic 的东西都在 `.magic` 底下」），不是某个绝对路径：
 * 由入口调用 `resolveMagicHome` 解析，再按发起 cwd 确定绝对路径。
 */
export const MAGIC_DIR = '.magic'

/**
 * **配置文件名**（是**名字**，不再是 `~/.magic/config.json` 那个绝对路径）。
 *
 * 落点由基础目录 ＋ 本名拼出——见 `resolveMagicHome`。别在别处再写一份
 * `'.magic/config.json'`：那样 `MAGIC_HOME` 一改，改动就漏了那一处。
 */
export const CONFIG_FILE_NAME = 'config.json'

/** 个人偏好文件名（独立于引擎/工作配置 `config.json`）。 */
export const PREFERENCES_FILE_NAME = 'preferences.json'

/**
 * **统一基础路径**——解析出来的两件，一起往下传。
 *
 * **为什么是两件而不是一件**：`MAGIC_HOME` 换的是 **Magic 自己的落点**，不是**家目录**。
 * 用户写在配置里的 `~/work` 照旧指他真那个家（「不修改系统 HOME」是这一条的由头），
 * 而 Magic 的配置 / 数据 / 授权 / 用户技能都从基础目录派生。两件事混成一个值，
 * 迟早有一处要么把 `~/work` 拽到 `MAGIC_HOME` 底下、要么在 `MAGIC_HOME` 指了别处时
 * 仍去摸旧 `.magic`。
 */
export type MagicHome = {
  /** **家目录**——用户写的 `~/…` 展开到它（`MAGIC_HOME` 不改写它）。 */
  readonly home: string
  /**
   * **Magic 基础目录**（＝统一基础路径）——`<MAGIC_HOME 或家目录>/.magic`。
   * 配置 / 会话记录与 blob / 授权文件 / Magic 用户技能等全部原 `~/.magic` 内容都从它派生。
   */
  readonly base: string
}

/**
 * **统一基础路径的解析出口**（「命令行与配置 · MAGIC_HOME：统一基础路径」）——
 * 由读取环境或已保存选择的入口调用，下游只接收结果。
 *
 * - `MAGIC_HOME` 给了（非空）就用它，否则用家目录；两种情形下**都在其下追加 `.magic`**；
 * - `MAGIC_HOME` 里的前导 `~` 照全仓那把尺子展开（`expandHome`）——手写在环境里的路径
 *   与手写在配置里的路径用**同一个**展开器，不然 `MAGIC_HOME=~/x` 会在 cwd 下造一个
 *   名叫 `~` 的目录且不报错；
 * - **不读 `process.env`、不取 `os.homedir()`**：环境与家目录由调用方给（契约层保持
 *   无依赖，同 `expandHome`）。app 在**读配置之前**解析一次，此后各域只收已解析的路径
 *   （设计明文：不各建一套解析或回退机制）。
 *
 * **不做的事**：不建目录、不检查存不存在（那是用到它的那一处的事），也不改 `process.env.HOME`
 * ——「不修改系统 HOME」是设计里明写的一条。
 */
export function resolveMagicHome(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): MagicHome {
  const configured = env['MAGIC_HOME']?.trim()
  const root =
    configured === undefined || configured === '' ? home : expandHome(configured, home)

  // 尾随的 `/` 不改变所指（`MAGIC_HOME=/tmp/x/` 与 `/tmp/x` 是同一处）——但不去动根 `/`：
  // `${'/'}/.magic` ＝ `/.magic` 是对的，把它剥成空串才是错的。
  const trimmed = root.length > 1 ? root.replace(/\/+$/, '') : root

  return { home, base: `${trimmed}/${MAGIC_DIR}` }
}

/**

 * 供应商条目（`providers.<id>`——`<id>` 是**用户连接**的 id，任意命名）。
 *
 * 连接不固定型号；工作映射另存于 `models`，型号可来自远端列表或用户手填。
 * 官方连接可先只保存 `vendor`：
 *
 * ```json
 * { "providers": { "deepseek": { "vendor": "deepseek" } } }
 * ```
 *
 * 两条接入路径同处一表：
 * - **官方适配**（有 `vendor`）——认证方式、官方地址、列表/详情接口、调用协议与令牌口径
 *   由内置适配提供（首批 `minimax` / `deepseek`）；`baseURL` 只在**明确需要**时写；
 * - **自定义**（无 `vendor`）——使用必填 `baseURL` 与所选协议；缺省协议为 Responses，
 *   不根据域名或型号套用官方适配。
 */
export type ProviderConfig = {
  readonly protocol?: ModelProtocol
  readonly auth?: ProviderAuth
  /**
   * **内置供应商适配名**——新建官方连接必有；首批 `minimax` / `deepseek`。
   *
   * 不从用户起的 id 或 URL 猜供应商；没有此字段即自定义接入。
   */
  readonly vendor?: string
  /** 可读连接名——缺省＝用 id。**改名保留 id**（id 是引用键，不是给人看的）。 */
  readonly name?: string
  /** 该供应商支持的**官方区域**——可读标识，由适配解释成具体地址。 */
  readonly region?: string
  /**
   * 自定义连接的必填基础前缀；官方地址由适配提供，显式值只作地址覆盖。
   *
   * ⚠️ 地址变化是**接入范围变化**（旧缓存随之废弃），**不自动迁移密钥**。
   */
  readonly baseURL?: string
  /** 需认证时空值回退连接环境变量；auth=none 不读凭据。永不入记录或事件。 */
  readonly apiKey?: string
  /**
   * 按**精确模型 id** 的少量必要覆盖——不作为模型注册要求。
   *
   * 与缓存**分开存**（不改写缓存来伪装供应商声明）；消费时优先级最高。
   * 形态见 `model.ts` · `ProviderModelOverride`。
   */
  readonly modelOverrides?: Readonly<Record<string, ProviderModelOverride>>

}

/**
 * 工作区根列表（**阶段 3 加键** · 技术方案 · 执行 · 工作区）。
 *
 * **平等平铺 ＋ 一个默认**——**默认根＝列表第一项**（相对路径与新文件落它）；
 * 不引入「主根」概念（多一个概念就多一处解释）。单根＝一项的特例。
 *
 * **判据「键在即接管」**（照 `traits` 的先例）——本键存在即**整组接管**工作区根注册，
 * **不再并入启动目录**；键缺省 → 装配根回落**启动目录**（阶段 1 的行为原样：
 * 「阶段 1：启动目录＝默认根（唯一）」）。两义不可混：接管就是接管，
 * 一边声明三根、一边又悄悄把启动目录塞进去，注册的东西就没人说得清了。
 *
 * **校验分两层，两层都不降级**（技术方案 · 执行：「根是绝对路径——加载时校验」）：
 * - **形制**（须是非空字符串的数组）归**配置加载器**——那是 JSON 的事；
 * - **语义**（绝对 / 存在 / 是目录 / 重复）归**执行域** `createWorkspaceService`——
 *   那要碰 fs，且**根的身份**（`realpath` 之后的规范形）只有它说了算。
 *   一个真源；加载器不另判一遍，免得两处各说一套「什么算合格的根」。
 */
export type WorkspaceRoots = readonly string[]

/**
 * 项目规约段（**阶段 3 加键**）——两个键，管**两件不同的事**。
 *
 * ## `sources` —— **主动加载**的补充规约
 *
 * 默认的规约来源只有两处，都在工作区根内：目录里的 `AGENTS.md` / `CLAUDE.md` 与根下的
 * `.magic/rules` / `.claude/rules`。两件默认接不住的事归这里：
 *
 * 1. **同目录两份不同实体**——`AGENTS.md` 与 `CLAUDE.md` 都在、且指向不同文件时，
 *    默认**采 AGENTS、并把 CLAUDE 那份记进诊断**（「明确告知采用 AGENTS」，不静默混成一份）。
 *    想把落选的那份也读进来，就在这儿点名它；
 * 2. **根外的一份规约**——不在任何工作区根内、但用户就是想让模型读的规约文档。
 *
 * 点名的东西**正文会被读进来、送进上下文**——这是它与下面那个键的分水岭。
 *
 * ## `linkSources` —— **允许跟着符号链接去读**的那些地方（**不加载正文**）
 *
 * 由头（2026-09-20 裁）：根内的一份规约**软链接到根外**（`src/AGENTS.md -> ~/shared/team.md`）
 * 时，加载器默认**不跟出去**——那等于开一条读任意文件的路。但用户的本意常常只是
 * 「这一份共享文件就是我的 src 规约」，而不是「把这份文件当成一份全局规约」。
 *
 * 故单立这个键：写进来**只放行来源**——链接读得到、**作用范围照旧是链接所在的那一处**
 * （`src/AGENTS.md` 仍只管 `src`），**不自动把正文当规约加载、也不扩任何可写根**。
 *
 * **两键的分水岭**：`sources` ＝「**这份文件是规约，读进来**」；
 * `linkSources` ＝「**这个链接可以跟出去**，读到的是什么就还是什么」。
 *
 * ## 两键共同处
 *
 * **键缺省 ＝ 一个都没有**——行为与不写这两格之前一字不变。
 *
 * **形制**：字符串数组，每项是**绝对路径**（文件或目录；前导 `~` 由加载器展开，
 * 同 `workspaceRoots`）。`sources` 点名的目录按规则目录扫（其下 `*.md` 递归）、
 * 点名的文件就是一份规则文档；`linkSources` 点名的目录＝它**底下**的链接都放行、
 * 点名的文件＝就那一个。
 *
 * ⚠️ **两个都是只读来源的配置，不是执行授权**：写进来只说明「这些文件可以读来当规约」，
 * **不改变**任何工具能不能碰它（那是工作区与权限闸门的事，两码事）。
 */
export type RulesConfig = {
  /** 主动加载的补充规约（**正文进上下文**）——文件或目录。 */
  readonly sources?: readonly string[]
  /** 允许规约符号链接跟出去读的落点（**只放行来源，不加载正文**）——文件或目录。 */
  readonly linkSources?: readonly string[]
}

/**
 * 技能段（**阶段 3 加键**）——**补充的技能目录**。
 *
 * 默认的技能来源已经有两处，都不必配置：工作区根下的 `.magic/skills` / `.agents/skills`，
 * 与用户目录下的同两个（见 `SkillSource`）。这一键接住的是第三种情形：
 * **别处的技能目录**——团队共享盘上的一份、另一套工具装的那一摞。
 *
 * **点名的目录正文会按需读进来**（与 `rules.sources` 同法）：它是**技能目录**
 * （其下每个子目录是一个技能），也可以直接指向某一个技能目录本身。
 *
 * **优先级最低**（`SkillSource` 的 `configured`）：Magic 自身的两处入口才是主，
 * 点名的目录是补充——同名时后两者赢。
 *
 * ⚠️ **只读来源的配置，不是执行授权**：写进来只说明「这些技能可以读」，
 * **不改变**任何工具能不能碰它（两个技能目录里的脚本照旧走各自的权限边界）。
 */
export type SkillsConfig = {
  /** 补充的技能目录（绝对路径；前导 `~` 由加载器展开，同 `workspaceRoots`）。 */
  readonly sources?: readonly string[]
}

/** 角色只表达职责和约束，不授予权限；模型默认仅用于之后的创建。 */
export type AgentRoleConfig = {
  readonly name: string
  readonly instructions: string
  /** 引用当前文件；加载配置时相对配置文件目录解析，使用时仍须检查可达与读取权限。 */
  readonly guidanceFiles?: readonly string[]
  /** 既有技能发现结果中的引用。 */
  readonly skills?: readonly string[]
  /** 可用工具的收窄范围；缺省不另收窄，空数组表示不使用工具。 */
  readonly tools?: readonly string[]
  readonly model?: ModelSwitchRequest
}


/**
 * **网页服务连接**——两项网页工具共用的那一条 DeepSeek 连接。
 *
 * 只存**连接引用**（`providers` 的键），凭据与地址仍归那一条连接：网页服务不另存一份
 * key，也不从主模型推导。键缺省＝未配置网页服务；此时两项网页工具都不送入模型工具表。
 */
export type WebConfig = {
  /** `providers` 的键。首版只接受明确的 DeepSeek 官方连接（固定地址）。 */
  readonly provider: string
}

export type MagicConfig = {
  readonly debugMode?: boolean
  readonly logLevel?: LogLevel
  readonly agentRoles?: Readonly<Record<string, AgentRoleConfig>>
  readonly models?: {
    readonly cantrip?: ModelRef
    readonly spell?: ModelRef
    readonly arcane?: ModelRef
  }
  /**
   * **开局档位记录**——/model 每次切档都更新这条记录；
   * 新会话与未指定档位的工作落在它指向的档上（省掉每次开局调档）。
   * 缺省按统一兜底解析（优先 `spell`，其次 `arcane`、`cantrip`）。
   */
  readonly defaultTier?: 'cantrip' | 'spell' | 'arcane'
  readonly providers: Readonly<Record<string, ProviderConfig>>
  /** 网页服务连接——见 `WebConfig`；键缺省＝两项网页工具都不可用。 */
  readonly web?: WebConfig
  /** 工作区根列表（阶段 3）——见 `WorkspaceRoots`；**键缺省＝启动目录单根**。 */
  readonly workspaceRoots?: WorkspaceRoots
  /** 项目规约段（阶段 3）——见 `RulesConfig`；**键缺省＝只有两处默认来源**。 */
  readonly rules?: RulesConfig
  /** 技能段（阶段 3）——见 `SkillsConfig`；**键缺省＝只有默认两处来源**。 */
  readonly skills?: SkillsConfig
  /**
   * **外部工具服务器**（两种接入见 `mcp.ts`）——见 `McpConfig`（形制在 `mcp.ts`）。
   *
   * **键在即连那几条**：这是「用户显式配置」的唯一落点——**只有配置里写了才去拉起进程 /
   * 连那个地址**。工作区里出现 `.mcp.json` 一类文件**不算授权**（设计明文：仓库出现配置
   * 文件不等于获准运行其中的启动命令）；本键缺省＝一个外部服务器都不连（内置工具照常）。
   *
   * ⚠️ **漏带＝静默失效**（同权限段 / 工作区根两条的教训）：配置里写了服务器而加载器不接，
   * 外部工具就一件都出不来，且不报错。
   */
  readonly mcp?: McpConfig
}

/** 连接保存与调用来源共用的地址规则；保留基础路径，仅移除末尾斜杠。 */
export function normalizeBaseURL(base: string): string {
  const endpoint = new URL(base)
  // href 同时覆盖空查询/片段分隔符（URL.search/hash 对单独的 ?/# 返回空串）。
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.href.includes('?') || endpoint.href.includes('#')) throw new Error('基础地址须为无凭据、查询参数和片段的 HTTP/HTTPS URL')
  return endpoint.href.replace(/\/+$/, '')
}

export const VOICE_API_KEY_ENV = 'MAGIC_VOICE_API_KEY'
export const DEFAULT_VOICE_TIMEOUT_MS = 30_000
export type VoiceBackendMode = 'system' | 'openai'
export type VoiceOpenAIConfig = {
  readonly baseURL?: string
  readonly model?: string
  readonly apiKey?: string
  readonly language?: string
  readonly timeoutMs?: number
}

export type VoiceConfig = {
  readonly backend?: VoiceBackendMode
  readonly openai?: VoiceOpenAIConfig
}

export type VoiceOpenAIPublicConfig = Omit<VoiceOpenAIConfig, 'apiKey'> & {
  readonly keyConfigured: boolean
  readonly keySource: 'config' | 'env' | 'none'
}

export type VoicePublicConfig = {
  readonly backend: VoiceBackendMode
  readonly openai: VoiceOpenAIPublicConfig
}

/** 个人／界面偏好（落盘于 `<magic.base>/preferences.json`，独立于 `MagicConfig`）。 */
export type UserPreferences = {
  /** **状态行放哪几格**——见 `StatusLineConfig`。**键缺省＝默认那条**。 */
  readonly statusLine?: StatusLineConfig
  /** **主题配色**（2026-12-04）——见 `ThemeConfig`。**键缺省＝ Crisp Obsidian ＋ auto**。 */
  readonly theme?: ThemeConfig
  /** **界面动效**——见 `MotionConfig`。**键缺省＝按常态（有动效）**。 */
  readonly motion?: MotionConfig
  readonly turnDuration?: TurnDurationMode
  /**
   * **输入提交的缺省方式**（一期）——`queue`（队列按序）或 `insert`（打断插入）。
   * **回车走这里配的缺省，option+回车走另一种**。键缺省 ＝ `queue`。
   */
  readonly inputMode?: InputMode
  /** **实验性功能**——见 `ExperimentalConfig`。**键缺省＝全关**。 */
  readonly experimental?: ExperimentalConfig
  /** 转写后端保存在输入端，启停独立由 experimental.voice 控制。 */
  readonly voice?: VoiceConfig
}

/**
 * **状态行那几个可配的格**——**一列具名项，用户勾**（设计 · 终端交互
 * 「状态行可配置：给一列可选项，不给脚本」）。
 *
 * ⛔ **不做**「跑一条命令、把会话 JSON 喂给它」那种：那要先定死「我们对外提供什么」，
 * 而我们自己还没有那份清单；**方向反过来——由我们列出可选项，用户挑**。
 *
 * 候选就这五件（设计那张清单里「我们手上真有的」那几件，实施时定稿）：
 *
 * | 键 | 屏上 | 拿不到时 |
 * | --- | --- | --- |
 * | `session` | 会话名（没有会话时「新会话」） | 总有 |
 * | `model` | 模型 | 还没跑过任何一次调用 ⇒ 整格省掉 |
 * | `reasoning` | 思考档 | 那个模型没声明推理能力 ⇒ 整格省掉 |
 * | `context` | 上下文占用（`12.4k/200k`） | 还没有用量读数 ⇒ 整格省掉 |
 * | `workspace` | 工作区 | 不知道自己在哪儿 ⇒ 整格省掉 |
 * | `branch` | 分支 | 工作区不是 Git 仓且未挂载 worktree ⇒ 整格省掉 |
 *
 * ⚠️ **两格不在这一列里，它们是这一行的轴**（设计既有硬规矩管着，本单不翻案）：
 * **① 运行状态**（五态固定词，「① 状态永不省」——规划侧 2026-10-01 裁定：它是这一行的锚，
 * 永远是第一位、不可去，可配的是它**后面**那几格）与 **全放行那一格**
 * （「看不见的裸奔是最坏的一形」——它**只在全放行时存在**，且**不可配掉**）。
 */
export type StatusLineCell = 'session' | 'model' | 'reasoning' | 'context' | 'workspace' | 'branch'

/**
 * 状态行那一行怎么摆（`MagicConfig.statusLine`）。
 *
 * - `cells`——**锚之后那几格，顺序即屏上顺序**（挑哪几格、什么顺序都在这儿）；
 *   **空数组是合法的**（＝只要锚那两格：状态 ＋ 全放行）；
 * - `color`——**上色开关**（设计那张清单里的「另有一个上色开关」）。缺省 `true`
 *   （照常上色）；`false` ＝ 整行不吃色（交给终端的前景色），与无色环境同一个面孔。
 */
export type StatusLineConfig = {
  readonly cells: readonly StatusLineCell[]
  readonly color?: boolean
}

/**
 * **界面动效的口子**（`MagicConfig.motion`）。
 *
 * ⚠️ **只管动效，不管读完**：秒数照旧走（那是一个**读数**，停掉就是把屏上那句话弄成假的）；
 * 停的是**呼吸**（进行中那一格一暗一亮的那个）。见 `@magic/tui` 的 `motion.ts`。
 */
export type MotionConfig = {
  /**
   * **动效图标风格**（2026-12-04）——缺省 `starburst`（动效默认提供）。
   * `off` ＝ 无图标（进行中那一格只留文字与秒数）。
   */
  readonly style?: SpinnerStyle
}

/** **动效图标的风格**——`@magic/tui` 的 `Spinner` 按它选帧。 */
export type SpinnerStyle = 'starburst' | 'dots' | 'breathe' | 'off'

/** **主题预设**（2026-12-04 · 拆出可配面）——解析降级档（`ansi`/`no-color`）不在可配列。 */
export type ThemePresetChoice = 'crisp-obsidian' | 'warm-carbon' | 'deep-ink'

/** **明暗口径**（2026-12-04 · 拆出可配面）——`auto` 跟随终端检测；可配的只有这三档。 */
export type ThemeModeChoice = 'auto' | 'light' | 'dark'

/**
 * **主题配色**（`MagicConfig.theme` · 2026-12-04）——预设与明暗**拆成两个键**（六档循环
 * 那个入口反人类，裁掉）。两个键**缺省（`crisp-obsidian` ＋ `auto`）都不落笔**，段空即摘。
 */
export type ThemeConfig = {
  readonly preset?: ThemePresetChoice
  readonly mode?: ThemeModeChoice
}

/**
 * **实验性功能那一组**（`MagicConfig.experimental`）——`/config` 里单独一栏
 * 「实验性功能」，`/config` 只能在这儿开关。
 *
 * 为什么单开一组：这些能力**默认关**、边界明确、随时可能改口径或不做了——混在常态设置里，
 * 用户会把它们当承诺。一组之下逐项开关，也便于将来加第二、第三项。
 *
 * ⚠️ **键缺省＝全关**：没配过配置的人一个实验性能力都不该被打开。
 */
export type ExperimentalConfig = {
  /**
   * **语音输入（右 ⌥）**——缺省 `false`（关）。
   *
   * 边界：**只覆盖本机 Ghostty**。它靠终端的焦点上报（DECSET 1004）判
   * 「这一屏有没有焦点」——不报焦点的终端（macOS Terminal.app、Linux console…）里
   * 这一项开了也不会响应（判不出来就不触发）。权限另算：要「输入监控」。
   */
  readonly voice?: boolean
}




/**
 * 密钥的环境变量回退名——`apiKey` 空 / 缺省时读 `MAGIC_<PROVIDER>_API_KEY`：
 * ID 大写，**非字母数字字符映射为 `_`**——如 `my-vendor` → `MAGIC_MY_VENDOR_API_KEY`。
 */
export function apiKeyEnvVarOf(providerId: string): string {
  return `MAGIC_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
}

/**
 * **前导 `~` 展开**（家目录）——在**加载时**展开；无 `~` 即字面路径。
 * 运行时库（`Bun.file` / `node:fs` / `bun:sqlite`）**不展开 `~`**（且写侧静默），故这一步须显式做。
 *
 * 家目录由入口注入；工作区、材料来源与 MAGIC_HOME 共用这一展开规则。
 */
export function expandHome(raw: string, home: string): string {
  if (raw === '~') return home
  if (raw.startsWith('~/')) return home + raw.slice(1)
  return raw
}

/** TUI 一轮执行耗时的显示口径。 */
export type TurnDurationMode = 'elapsed' | 'active'

/** 输入提交的缺省方式（一期）：`queue` 队列按序 · `insert` 打断插入。 */
export type InputMode = 'queue' | 'insert'
