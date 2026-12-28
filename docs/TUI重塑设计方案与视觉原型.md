# Magic Code TUI 重塑设计方案与视觉原型

> **状态**：已按 T1–T6 在位实施并合入 develop（feat/tui-overhaul）——OverlayHost、独立面板（`ui/overlays/panels/`）、`TranscriptScreen`、Theme/Primitives 均已落地，旧 Picker 抽屉与 GLYPH_WHITELIST/PALETTE 已清（2026-12-07 核对）；视觉打磨仍在 develop 持续推进  
> **基线**：`develop`（`28ab29f`，`@magic/shell` + `@magic/cli` 共 19,210 行源码）  
> **目标体验**：Claude Code 风格的简洁、高效、克制与打磨感（零字符边框、层次清晰、反馈即时、原生滚屏与复制）  
> **定位**：自包含的 TUI 重塑设计规范、视觉原型与连续在位重构任务规划（不建 `v2` 并行包，在 `@magic/shell` 内连续逐块重塑并在收尾清理废弃实现）

---

## 一、已拍板的核心决策台账（D1–D10）

以下 10 项核心产品与技术决策已在需求梳理阶段逐一确认，后续实施与验收以本台账为准：

| 编号 | 决策主题 | 最终拍板 | 关键边界与实现口径 |
| --- | --- | --- | --- |
| **D1** | **重构策略与兼容性** | **不建 `v2` 的连续在位重塑** | 允许推翻旧视觉规格与历史快照包袱；保持 `@magic/contracts` 控制协议、`ControlTransport`、`runTui` 启动入口及跨端预览契约（`statusLinePreview`）兼容；逐块在位替换，在收尾阶段彻底删除旧实现。 |
| **D2** | **渲染底座与依赖边界** | **Ink 7 + React 19 内联（主缓冲）+ `.tsx` + 3 个专项渲染库** | 主对话坚持内联渲染，完整保留终端原生滚轮与鼠标拖选复制；开启 `tsconfig.json` JSX（`.tsx`），用 Yoga Flexbox 取代手写空格补齐与人工行高账；引入 `marked`、轻量语法高亮（`lowlight` / `cli-highlight`）、`diff` 并隔离在窄适配层内。 |
| **D3** | **配色与主题适配** | **深/浅终端自适应 + 品牌青主强调** | 启动探测终端背景明暗并支持主题切换（`auto` / `dark` / `light` / `ansi` / `no-color`）；保留 **Magic Code 品牌青** 作为克制主强调色，搭配高对比度中性灰阶与柔和语义底色（用户区 / 选中行 / 红绿 Diff）。 |
| **D4** | **启动首屏** | **左对齐小幅字标 + 右侧环境摘要（3–4 行）** | 保留小幅精简品牌字标，右侧并排展示当前模型、工作区路径与 Git 分支；不居中、不装网页、不画框，打开即可直接输入。 |
| **D5** | **会话区阅读节奏** | **Claude 风格紧凑父子结构** | 工具调用为 `● 工具(关键参数)` 下接 `  ⎿  摘要/状态`；`edit` 默认展示带行号的柔和红绿底色 Diff 预览；思考块进行中显微动效、完成后收为单行耗时；完整 Markdown（语法高亮代码块、分级标题、引用竖线、无粗框表格）；历史连续只读工具自动归组。 |
| **D6** | **输入区与补全** | **极轻上下细线 + 正下方全量可浏览补全** | 上下两条极轻细横线划界（零 `\|-\/` 边框）；输入 `/` 立即在输入框**正下方**展开**全量可滚动 Slash 命令列表**（支持 `↑↓` 直接上下浏览全部命令与 `1/N` 索引，无需强迫记住首字母），打字时动态缩小过滤并配全量灰字参数提示；`@` 路径补全同理；排队消息、Goal、协作子会话收束为输入框上方 1–2 行轻量状态条；长粘贴与图片折叠为紧凑标签。 |
| **D7** | **反馈、状态栏与动效** | **单一进度源 + 宽松多彩状态栏 + 瞬态 Toast** | ① 运行态仅在输入框上方单行展示 **220ms 舒缓字符微动效 + 整秒计时**，消除三处同时呼吸与计时；② 状态栏去 `·`、按语义分组着色（状态/档位胶囊/分支/上下文 ≥75% warn / ≥90% danger），并采用**适度宽松的横向间距（`gap={3}`）**保持呼吸感；③ 切模型/复制/参数错误走底部瞬态 Toast，不污染对话历史。 |
| **D8** | **场景化三档交互容器** | **轻（快选浮层） / 中（内联面板） / 重（仅 `Ctrl+O` 全屏）** | 尽量减少切全屏：仅 `Ctrl+O` 当前会话完整查看走 Alt-Screen；高频快选走原位快选浮层；其余列表、开关设置、表单、审批确认卡、只读信息卡与会话/协作预览统一收敛到中档无边框内联面板（支持面板内滚动与异步即刻 Loading），三档共享同一设计系统。 |
| **D9** | **文案气质与键位规范** | **偏极简中英混排 / 英文短词风格** | 贴近 Claude Code 的干练凝练感（如 `Thinking… 2.4s`、`Esc cancel`、`Tab switch`）；全仓统一键位写法（`Enter` / `Esc` / `Tab` / `Shift+Tab` / `Ctrl+C` / `↑↓`）；彻底消灭 `·` 分隔符滥用与口语化长句。 |
| **D10** | **原型先行验收** | **网页原型已完成验收并清理，设计定稿** | 已通过独立可交互的 HTML 视觉原型完成配色亮度、220ms 动效、精修 `MAGIC` 字标、多彩宽松状态栏、全量 `/` 列表与可读性验收；临时原型文件已清理，后续直接按 T1–T6 任务序列在位重构落地。 |

---

## 二、核心不变量与视觉红线（I1–I9）

| 编号 | 不变量 | 约束说明 |
| --- | --- | --- |
| **I1** | **零字符画边框红线** | 严禁任何 `\|-/\+` ASCII 边框与重盒框（`┌─┐│└┘`、`╭─╮`）；层次只通过留白（空行/缩进）、柔和底色、主输入区极轻水平细线 `─` 与树状引导符 `⎿` 建立。 |
| **I2** | **消灭 `·` 滥用与全角空格伪对齐** | 禁止用 `·` 拼接多维度状态、快捷键与元信息；禁止在业务数据层用全角空格 `　` 拼列宽——所有多列对齐必须由 Ink `<Box>` Flexbox 原语完成。 |
| **I3** | **原生滚动与复制零退化** | 主界面严禁开启鼠标捕获（no mouse tracking）或全屏 Alt-Screen 接管；已定局对话行经 `<Static>` 落入终端原生 scrollback，确保滚轮与鼠标拖选复制免费可用。 |
| **I4** | **单一布局与高度真相** | 彻底消除“组件渲染一份 + 手算行高一份”的双轨记账；视口余量裁剪与终端真光标防越界保护收敛到唯一底层容器 `InlineViewport` 与 `TextEditor` 内部。 |
| **I5** | **单一进度源与低噪原则** | 同一时刻屏上最多只有 1 处运行态微动效与计时（输入框上方活跃进度条）；`reducedMotion` 开启时冻结字符形变，仅保留真实耗时读数。 |
| **I6** | **控制协议与跨端契约兼容** | `@magic/contracts` 命令/事件模型、Engine 通信语义、`runTui` 入口参数及 `statusLinePreview`（供 macOS App 设置页预览）保持兼容演进。 |
| **I7** | **秘文内存隔离** | `secret-auth`（sudo 密码）与 API Key 密文输入仅驻留输入组件内存，绝不落盘、不进日志、不进回执、不进对话流，提交或取消立即清零。 |
| **I8** | **异步必有即时反馈** | 任何需要等待 Engine 回包的 Slash 命令或子面板切换，按下瞬间即原位呈现 Loading 态（禁止清空输入框后空屏干等）；无匹配/失败/断连给出清晰短促反馈。 |
| **I9** | **全应用唯一设计语言** | 轻、中、重三档容器共享同一套 `Theme` Token、唯一光标 `❯` 与 `<KeyHint>` 组件规范；彻底终结“旧抽屉 vs 新面板”双套皮分裂。 |

---

## 三、现状全量对账与问题定位（基线 `develop@28ab29f`）

### 3.1 结构与工程指标对账

| 维度 | 现状实测事实（`packages/client/shell/src`） | 导致的直接体验/维护问题 |
| --- | --- | --- |
| **核心文件巨石化** | [shell.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/shell.ts) **3,692 行**（`createShell()` 单闭包 3,343 行）；[view.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/view.ts) **2,248 行**；[log.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/log.ts) **1,546 行**；[app.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/app.ts) **1,233 行**；[model-settings.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/boards/capabilities/model-settings.ts) **944 行**；[composer.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/composer.ts) **665 行**。 | 逻辑高度耦合在巨型闭包与巨型归约器中，改一处交互牵动全文件，难以单独演进和测试。 |
| **万物皆塞 `Picker`** | `Picker.source` 膨胀至 **30 个分支**（[view.ts#L269-L305](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/view.ts#L269-L305)），`shell.ts` 内存在 **48 处** `picker.source ===` 硬编码路由；只读路径页 `paths-info` 被迫伪造 `{ value: 'back', label: '返回' }` 假选项。 | 表单、开关、列表、只读详情、审批卡全被迫装进列表壳，新增功能无组件槽位可放。 |
| **双套视觉皮分裂** | [picker.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/picker.ts#L11-L20) 分裂为两套风格：仅 `/ps` 用面板式（反白 Tab、整行 `#1b2530` 底色、`❯`），其余 28 屏全停留在旧抽屉式（无选中底色、`›  `、`　` 拼接）。 | 切不同命令像在使用两个年代的产品；连聚焦符 `›` 与 `❯` 都不一致。 |
| **无 JSX 与手工算账** | `tsconfig.json` 未开 JSX，全仓 0 个 `.tsx`；`app.ts` 通过 `dockHeightOf` / `liveLayoutOf` 与渲染代码并行算行高；`config.ts` 用 `paddedLabel` 拼全角空格对齐。 | 任意组件多加一行就会导致真光标错行（`U31` 老病），且中英混排对齐即碎。 |
| **`·` 符号与纯文字泛滥** | 源码中 `·` 出现 **360+ 次**（运行时 UI 拼接超百处）；状态行左半整串同为暗灰 `#5a626f`；操作回执与用法提示作为 `receipt` 写入对话流。 | 界面缺乏主次呼吸感与视觉分组，会话历史被临时操作回执污染。 |
| **双引擎与双尺割裂** | 主屏用 Ink，而 `Ctrl+O` 在 [screen.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/screen.ts) 手写 ANSI 转义序列与 `readline` 事件循环；正文 `lines.ts` 硬切词 vs 输入区 `composer.ts` 按词界折行。 | 同一应用内英文折行观感不一致，查看器与主界面无法共享组件与主题能力。 |
| **配色与动效单一** | [lines.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/lines.ts#L13-L33) 硬编码 12 个 One Dark Hex 色值；[motion.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/motion.ts) 仅支持 200ms（5 FPS）单调亮度呼吸；运行态 3 处同时闪烁报时。 | 浅色终端直接不可用；深色下对比度偏暗发灰；运行中视觉噪音分散注意力。 |

### 3.2 必须保留并继承的核心能力清单

重构换掉的是“排版方式、组件结构与耦合实现”，以下已打磨成熟的工程与业务能力必须完整承接：

1. **多行编辑与 IME 光标精确度**（[composer.ts](https://github.com/EchoJamie/magic-code/blob/449f6f014b3a6f7491e5ba14cf9f5119d70065da/packages/client/shell/src/components/composer.ts)）：`Intl.Segmenter` 字素分段、`normalize('NFC')`、`expandTabs`、与 `wrap-ansi` 同源的词界折行与 `useCursor()` 真光标定位。
2. **引用区间原子编辑**：`@path`、`@session`、`/skill`、`Image#N` 在草稿内的区间追踪、原子退格/删除与跨行高亮着色。
3. **跨端与控制面业务语义**：协作工作图（WorkGraph）审批与成员切换、Git Worktree 状态展示与 `/wt` 操作、任务队列（`queue` / `insert` 与 `Option+↑` 撤回）、`goal` 目标追踪、语音输入状态位（`recording` / `transcribing`）、断连失联态（`lost`）保护与 `Ctrl+C` 二次退出/三选打断、会话归档与恢复、历史重建合并工具组、`Ctrl+O` 原图导出与“加入本次输入”回调。

---

## 四、视觉设计系统与 Theme Token 规范

### 4.1 语义化 Theme Token 色板（高清晰通透亮度 · Dark / Light / ANSI-16）

所有组件严禁硬编码 Hex 值，统一通过 `useTheme()` 读取语义 Token。针对此前"灰蒙蒙、内容不够亮导致费眼"的问题，确立**通透高对比内容层级**：实际正文与关键项一律使用高明度 `text.primary` / `text.secondary`，弱灰（`text.subtle`）严格收敛到行号、树引导符 `⎿` 与极轻划界线；同时状态栏、分支、档位与上下文百分比拥有独立语义色。提供 3 套高清晰色系预设：`清亮黑曜（Crisp Obsidian，推荐默认）`、`清亮暖炭（Warm Carbon）`、`深海墨蓝（Deep Ink）`，以下为默认色系 `Crisp Obsidian` 规格：

| Token 路径 | Dark（清亮黑曜） | Light（高对比浅底） | ANSI-16 降级 | 语义用途 |
| --- | --- | --- | --- | --- |
| `text.primary` | `#F1F5F9` | `#0F172A` | `white` / 默认前景 | 助手正文、用户输入、节点 scope、标题、高亮选项 |
| `text.secondary` | `#CBD5E1` | `#334155` | `white` | 次级说明、面板摘要、工具参数、节点责任人 |
| `text.muted` | `#94A3B8` | `#64748B` | `gray` | 状态栏动作动词、补全参数提示、次级元数据 |
| `text.subtle` | `#5C677A` | `#94A3B8` | `gray` (dim) | 树连接符 `⎿`、Diff 行号、占位符、分隔符号 |
| `accent.brand` | `#38D2E0` | `#0891B2` | `cyan` | **Magic Code 主品牌青**：输入符 `❯`、品牌标、模型档位徽章、运行态 |
| `accent.ref` | `#60A5FA` | `#2563EB` | `blue` | 行内代码、引用 `@path` / `/skill`、Stage 标题、常态上下文 `%` |
| `accent.purple` | `#B392F0` | `#7C3AED` | `magenta` | Git 分支 `⎇`、代码块关键字、`↓ downstream` 下游联动标 |
| `semantic.ok` | `#4ADE80` | `#16A34A` | `green` | 状态 `Ready`、节点 `✓`、开关 `ON`、`↑ upstream` |
| `semantic.warn` | `#FBBF24` | `#D97706` | `yellow` | 等待裁决 `◆`、上下文预警（≥75%）、重试、Toast 警告 |
| `semantic.danger` | `#F87171` | `#DC2626` | `red` | 工具失败 `×`、断连/报错、上下文告警（≥90%）、危险操作 |
| `surface.bg` | `#11141A` | `#FFFFFF` | `#000000` | 终端参考底色（实际跟随宿主终端背景） |
| `surface.user` | `#172630` | `#EFF8FA` | `bgBlack` / 无底色 | 用户消息整行柔和底色 |
| `surface.selected` | `#1E2E3D` | `#E0F2F7` | `inverse` / `bgBlue` | 列表当前选中行整行底色 |
| `surface.badge` | `#1D2430` | `#F1F5F9` | `bgBlack` | 胶囊标签（档位、节点 ID、Stage、`[Image #1]`、`[Queue 1]`） |
| `surface.tabActive` | `#F1F5F9` | `#0F172A` | `inverse` | 面板反白 Tab 底色（搭配 `text.onAccent`） |
| `text.onAccent` | `#0F172A` | `#FFFFFF` | `black` | 反白 Tab / 强胶囊内部反色文字 |
| `surface.diffAdd` | `#112B20` | `#DCFCE7` | `undefined` | Diff 新增行整行柔和绿底 |
| `surface.diffDel` | `#30161B` | `#FEE2E2` | `undefined` | Diff 删除行整行柔和红底 |
| `surface.diffAddStrong` | `#1A4733` | `#BBF7D0` | `undefined` | Diff 词级新增高亮底 |
| `surface.diffDelStrong` | `#4F2129` | `#FECACA` | `undefined` | Diff 词级删除高亮底 |
| `border.hairline` | `#293241` | `#E2E8F0` | `gray` | 主输入区上下极轻分界线 `─`、Markdown 引用左竖线 `│` |

> 默认定稿主题为 **清亮黑曜（Crisp Obsidian）**，同时内置 `清亮暖炭 Warm Carbon`（深 `#161513` / 浅 `#FCFBF8` / 品牌 `#40D0D6`）与 `深海墨蓝 Deep Ink`（深 `#0D1117` / 浅 `#F8FAFC` / 品牌 `#39C5CF`）两套高清晰可选预设。

**终端主题自适应策略**：
1. **优先级**：用户显式配置（`/config` → Theme：`auto` / `dark` / `light` / `ansi`） > `NO_COLOR` 环境变量（关闭所有颜色，仅留形状与粗体） > 自动探测。
2. **自动探测**（零启动阻塞）：优先读 `COLORFGBG` 环境变量；无该变量时在终端初始化阶段发一次限时 **40ms** 的 OSC 11 背景色查询（`\x1b]11;?\x07`），超时未回直接按 `dark` 兜底（Mac/Linux 开发者终端 90%+ 为深色，40ms 不影响启动感知）。

### 4.2 符号词典（精简克制，一形一义）

彻底废除 `·` 作为信息粘合剂和 `|-\/` 字符画边框，全仓收口到以下 9 个高覆盖率字形：

| 字形 | 角色与唯一语义 | 出现位置 |
| --- | --- | --- |
| `❯` | **焦点与输入引导符** | 主输入框行首、列表选中行行首、交互卡片选中项 |
| `●` | **动作节点头** | 工具调用行首（颜色区分态：品牌青=运行、绿=成功、红=失败、黄=未执行） |
| `⎿` | **树状附属行连接符** | 工具摘要/输出/Diff 块的左引导（固定缩进 2 列，`text.subtle`） |
| `∴` | **思考块标识** | 思考过程首行（运行中 `∴ Thinking… 1.2s`，完成后 `∴ Thought 2.4s`） |
| `◆` | **需要人工介入/审批锚点** | 审批确认卡、WorkGraph 待定夺节点、状态栏等待态 |
| `✓` / `×` / `!` | **终态/校验标** | 工具或状态标签内联终态（成功 / 失败 / 注意） |
| `─` | **极轻水平划界线** | 仅用于主输入区上下两条界线（`border.hairline`），不用于列表分隔 |
| `│` | **Markdown 引用块左缘** | 仅用于 Markdown `>` 引用段落左缘细竖线 |

### 4.3 排版、间距与文案词典

1. **留白即分组**：对话块与对话块之间固定空 **1 行**，块内紧密无空行；内联面板内部分组用 **1 行空行 + 小号淡色组标题** 区分，不画横线。
2. **Flexbox 真对齐**：一切设置项、命令补全、面板列表均采用 `<Box flexDirection="row">` + 左列固定计算宽 + `gap={2}`（或 `justifyContent="space-between"`）对齐。
3. **`<KeyHint>` 与宽松多彩状态栏规范**：`<KeyHint>` 按键文本用 `text.primary`（加粗），动词用 `text.muted`，项与项之间留 **2–3 个空格**。底部 `StatusBar` 不再整条泛灰，而是按语义着色：**状态词**（绿/青/黄/红）、**模型档位胶囊**（`accent.brand` + 亮前景模型名）、**Git 分支**（`accent.purple`）、**上下文百分比**（`accent.ref` → ≥75% `semantic.warn` → ≥90% `semantic.danger`）；主语义槽之间保持 **适度宽松的横向间距（`gap={3}`，并在左右分组之间留出充足呼吸空白）**，避免信息挤成一团。
4. **极简中英混排文案对照（示例）**：

| 场景 | 旧实现文案（冗余/口语化） | 新规范文案（凝练干练） |
| --- | --- | --- |
| 空闲输入占位 | `交代一件事，回车发送` | `Type a message or / for commands…`（或 `输入任务或 / 命令…`） |
| 断连输入占位 | `连接已断开——此刻发不出这一句` | `Offline · Reconnecting unavailable` |
| 思考态 | `● thinking... 2s（不含等待）` | `∴ Thinking… 2.4s` → 完成后 `∴ Thought 2.4s` |
| 退避重试 | `● 正在重试 2/3 · 1.6s 后重发 · 不用管` | `↻ Retrying 2/3 in 1.6s` |
| 切档成功回执 | （写入记录区）`已选择 Spell` | （底部瞬态 Toast）`✓ Model: Spell` |
| 补全右侧提示 | `↑↓ 选 · Tab 补全 · esc 收起` | `↑↓ select   Tab complete   Esc close` |
| 状态栏空闲提示 | `/ 命令 · ctrl+c 退出` | `/ commands   Ctrl+O log   Ctrl+C quit` |
| `/resume` 操作提示 | `↑↓ 选择 · 打字筛选 · Ctrl+G 操作 · Esc 返回` | `↑↓ select   Type filter   Ctrl+G actions   Esc back` |
| 工具大块折叠 | `… 还有 42 行（ctrl+o 看全文）` | `… +42 lines (Ctrl+O to expand)` |
| 空搜索态 | `没有匹配「foo」的项——退格删一个字` | `No matches for "foo"` |

### 4.4 动效规范（从容、不引起焦躁）

- **舒缓节拍（`220ms` 默认）+ 整秒读数**：仅在输入框上方的 `ActivityBar` 订阅 **220ms** 轻缓节拍（~4.5 帧/秒），**计时读数按整秒跳动（`4s` → `5s`）**，彻底消除高频闪烁带来的压迫感；空闲或 `reducedMotion = true` 时 **0 计时器**，不触发消息列表与编辑器重绘。
- **Spinner 方案（已定稿）**：
  - 主选（舒缓星芒脉冲，类 Claude Code 呼吸韵律）：`['·', '✢', '✳', '✶', '✳', '✢']` @ `220ms`
  - 备选一（零形变柔光呼吸）：静态 `●` 做 `2.4s` 一轮平滑明暗呼吸
  - 备选二（慢速点阵）：`['⠋', '⠙', '⠸', '⠴', '⠦', '⠇']` @ `200ms`
- **静默终态过渡**：任务完成时 `ActivityBar` 收起，会话区对应节点直接落定为静态 `✓` / `×` 与耗时，不留多余闪烁。

---

## 五、字符级视觉原型（零 `|-\/` 边框，全核心场景）

> 说明：以下原型均按 **84 列典型终端宽度** 绘制。实际终端中背景底色（`surface.*`）与文字色阶（`text.*`）会进一步拉出柔和层次；字符图中以缩进、空行和符号完整表达结构与对齐关系。

### 场景 1 · 启动首屏（左对齐精修品牌字标 + 右侧环境摘要）

```text
  █▄ ▄█  ▄▀▀▄  ▄▀▀▀  ▀█▀  ▄▀▀▀      Magic Code  v0.2.0
  █ ▀ █  █▄▄█  █ ▀█   █   █         Cantrip · MiniMax-M3
  ▀   ▀  ▀  ▀  ▀▀▀▀  ▀▀▀  ▀▀▀▀      ~/workspace/magic-code  ⎇ develop

────────────────────────────────────────────────────────────────────────────────────
❯ Type a message or / for commands…
────────────────────────────────────────────────────────────────────────────────────
  ● Ready    Cantrip · MiniMax-M3    ⎇ develop                            / cmd   ^C
```

> 设计要点：精修圆角半块字 `MAGIC` 全部使用雾青品牌色（`accent.brand`）保持整体感，右侧并排展示版本、模型档位、工作区与分支；底部状态栏主语义槽之间采用宽松间距，保证首屏信息清楚但不挤。

---

### 场景 2 · 对话流（用户背景 + 思考折叠 + Markdown + 工具父子树 + 带行号 Diff）

```text
  ❯ 把 status bar 里的中点分隔符去掉，改成按色阶和间距分组                          
    （整行淡青背景 surface.user）

  ∴ Thought 2.4s

  我将重构 `StatusBar` 的信息分组与上下文百分比色阶预警。

  ### 调整方案

  1. 左侧仅保留 **模型档位** 与 **Git 分支**，取消 `·` 拼接。
  2. 上下文占用 ≥75% 自动切换为告警色。

    ts
    const tone = pct >= 90 ? theme.semantic.danger : theme.semantic.warn

  ● Read(packages/client/shell/src/components/status.ts)
    ⎿  259 lines (45ms)

  ● Read x3  (lines.ts, view.ts, config.ts)

  ● Edit(packages/client/shell/src/ui/composer/StatusBar.tsx)
    ⎿  +3 -2 lines
       42    const pct = Math.round((used / window) * 100)
       43 -  return <Text color={PALETTE.faint}>{`${session} · ${pct}%`}</Text>       [-红底]
       43 +  const color = pct >= 90 ? theme.semantic.danger : theme.text.muted        [+绿底]
       44 +  return <Text color={color}>{pct}% context</Text>                          [+绿底]
       45  }

  已完成修改并通过类型检查。

  变更项       原实现              新实现
  ──────────   ──────────────────  ──────────────────────────
  分隔方式     ' · ' 字符串拼接    Flexbox gap={2} 间距分组
  上下文预警   固定暗灰数字        ≥75% warn / ≥90% danger

  Plan  重构 StatusBar 分组与上下文预警  2/4                             Ctrl+T ▾
    ✓ 移除 status.ts 中的中点字符串拼接
    ✓ 使用 Flexbox gap 重写 StatusBar 左右分组
    ● 接入上下文百分比色阶预警（≥75% / ≥90%）
    ○ 校验 statusLinePreview 跨端预览兼容
────────────────────────────────────────────────────────────────────────────────────
❯ 
────────────────────────────────────────────────────────────────────────────────────
  ● Ready    Cantrip · MiniMax-M3    ⎇ feat/tui-redesign    42% ctx     ^O log  / cmd
```

> 设计要点：
> - **Plan（单会话 Todo 清单）** 与 **WorkGraph（多 Agent DAG）** 明确分离：Plan 是线性步骤表（无节点 ID、无依赖边），静驻主输入区上方且可用 `Ctrl+T` 折叠；
> - 代码块去围栏、缩进 2 格、左上角淡色语言标 + 语法高亮；
> - 无粗框 Markdown 表格（仅表头下 1 条极轻细横线 + 等宽列间距）；
> - `Edit` 块内 Diff 带行号、`-`/`+` 与整行柔和红绿底色（词级改动加浓底色）。

---

### 场景 3 · 运行态（单一舒缓进度源 + 排队条 + 状态栏预警 + 瞬态 Toast）

```text
  ● Bash(bun run check:commit)
    ⎿  Running…

  Plan  重构 StatusBar 分组与上下文预警  1/4                             Ctrl+T ▾
    ✓ 移除 status.ts 中的中点字符串拼接
    ● 使用 Flexbox gap 重写 StatusBar 左右分组
  [Queue 1] 顺便清理一下不再使用的旧版 snapshot 测试                   Alt+↑ recall
  ✳ Running tests…  4s                                                   Esc stop
────────────────────────────────────────────────────────────────────────────────────
❯ 
────────────────────────────────────────────────────────────────────────────────────
  ● Working    Spell · MiniMax-M2    ⎇ feat/tui-redesign    78% ctx      Esc stop  ^O
  ✓ Switched model tier to Spell                                        (2.2s Toast)
```

> 设计要点：
> - 整个屏幕**只有输入框上方这一行**在做 220ms 舒缓星芒微动效并按**整秒**报耗时（`✳ Running tests…  4s`），状态栏不再重复呼吸与重复报秒数；
> - 排队消息用独立轻量胶囊 `[Queue 1]` 展示，清楚区分于历史文本与输入区；
> - `78% ctx` 触发 `semantic.warn` 暖黄预警；切模型等即时回执走底部瞬态 Toast，不进主会话记录。

---

### 场景 4 · 输入区与正下方双列对齐 Slash 补全 + 参数提示 + 附件胶囊

#### 4a. Slash 命令输入：全量可上下浏览列表 + 输入动态筛选

```text
────────────────────────────────────────────────────────────────────────────────────
❯ /
────────────────────────────────────────────────────────────────────────────────────
  ❯ /model          Switch model tier (Cantrip / Spell / Arcane)              1/18
    /model connect  Connect a new model provider
    /model manage   Manage providers, models and defaults
    /memory         Inspect working notes and applicable memories
    /mcp            Inspect MCP servers and tool status
    /ps             Inspect active WorkGraph & background tasks
    /resume         Browse and resume previous conversations
    /config         Open inline preferences panel

  ↑↓ browse all   Type filter   Tab complete   Enter run   Esc close
```

输入前缀（如 `/mo`）后实时缩小匹配范围并高亮右侧参数提示：

```text
────────────────────────────────────────────────────────────────────────────────────
❯ /mo                                                    [connect | manage | refresh]
────────────────────────────────────────────────────────────────────────────────────
  ❯ /model          Switch model tier (Cantrip / Spell / Arcane)      (选中整行底色)
    /model connect  Connect a new model provider
    /model manage   Manage providers, models and defaults
    /model refresh  Refresh cached model list from providers

  ↑↓ select   Tab complete   Enter run   Esc close
```

> 设计要点：输入单个 `/` 即在输入框正下方展开**全量可滚动命令表**（默认可视 8 项，可用 `↑↓` 无门槛上下浏览全部 Slash 命令，右侧显示 `1/18` 滚动索引，不强迫用户记住命令首字母）；继续键入字符时即时按名称/描述过滤。

#### 4b. `@` 路径引用 + 长粘贴 / 图片折叠胶囊

```text
  [Image #1 · error.png]  [Pasted +48 lines]
────────────────────────────────────────────────────────────────────────────────────
❯ 请参考 @packages/client/shell/src/ 分析为什么闪烁
────────────────────────────────────────────────────────────────────────────────────
  ❯ packages/client/shell/src/ui/composer/StatusBar.tsx                    file
    packages/client/shell/src/ui/composer/ActivityBar.tsx                  file
    packages/client/shell/src/ui/overlays/OverlayHost.tsx                  file
    feat/tui-redesign · 2h ago                                          session

  ↑↓ select   Tab insert   Esc close
```

---

### 场景 5 · 轻档原位快选浮层（秒选秒走）

#### 5a. `/model` 快捷切档位

```text
────────────────────────────────────────────────────────────────────────────────────
  Switch Model Tier

  ❯ Cantrip     MiniMax-M3 (minimax)     fast & light                 active
    Spell       MiniMax-M2 (minimax)     balanced daily work
    Arcane      MiniMax-M3 (minimax)     deep reasoning

  ↑↓ select   Enter switch   m manage   Esc cancel
```

#### 5b. `Ctrl+C` 运行中打断三选 & `sudo` 秘文

```text
────────────────────────────────────────────────────────────────────────────────────
  Interrupt Task — 测试套件仍在执行中

  ❯ 1. Stop current turn       abort active tools, keep session
    2. Move to background      detach to background, exit TUI
    3. Quit immediately        terminate process

  1-3 quick pick   ↑↓ select   Enter confirm   Esc resume
```

---

### 场景 6 · 中档无边框内联面板（5 类标准组件样板）

#### 6a. 开关 / 键值设置面板（`/config`）

```text
────────────────────────────────────────────────────────────────────────────────────
  Settings                                                       filter: _

  ❯ Model & Providers       MiniMax-M3 · minimax                          Enter →
    MCP Servers             3 connected                                   Enter →
    Web Search              tavily · Cantrip refine                       Enter →
    Status Bar              4 cells · colored                             Enter →
    Reduced Motion          OFF                                           Space
    Turn Duration           Elapsed (full round)                          Space
    Data & Workspaces       ~/.magic · ~/workspace/magic-code             Enter →

  Experimental
    Voice Input             OFF   Ghostty only                            Space

  ↑↓ navigate   Enter open / toggle   Type to filter   Esc close
```

#### 6b. 反白 Tab + 可复用 `<WorkGraphView mode="live" />`（`/ps` 协作 & 后台命令）

```text
────────────────────────────────────────────────────────────────────────────────────
   Collaboration · DAG    Background (2)              2/5 passed · click or ↑↓ inspect

  [Stage 1 · 2/2] › [Stage 2 · 0/2] › [Stage 3 · 0/1]

  Stage 1 · 并行探索
      [✓ N1] 审计 shell.ts 状态与事件边界  [root]            explorer-1  6.2k
      [✓ N2] 梳理 macOS 预览接口与契约约束 [root]            explorer-2  4.8k
  Stage 2 · 并行实施
      [● N3] 落位 Theme Tokens 与基础原语组件  ← [N1]        coder-1    18.4k
  ❯   [◆ N4] 迁移 StatusBar 与 Composer 补全区 ← [N1] [N2]    coder-2     9.1k
  Stage 3 · 汇聚验收
      [○ N5] 全量回归验收与旧代码清理  ← [N3] [N4]   ↓ downstream   auto-spawn

  N4 迁移 StatusBar 与 Composer 补全区   depends: N1, N2   unlocks: N5
  expects: 待审批：运行集成测试验证 IME 光标与 statusLinePreview

  Tab switch tab   ↑↓ select node   Enter open worker   Esc close
```

> **零字符画、单一可复用组件 `<WorkGraphView />`**：彻底淘汰连线式字符画拓扑图；改用 **Stage 管线进度胶囊** + **带状态色的上游依赖胶囊 `← [N1] [N2]`** + **聚焦联动高亮（选中节点时自动标出 `↑ upstream` 与 `↓ downstream`）**表达完整 DAG 拓扑。与 `Plan (Todo)` 的本质区别：Plan 是单会话线性步骤清单，WorkGraph 是多 Stage 并发 + 依赖汇聚的编排图。

#### 6c. 列表 + 面板内滚动预览（`/resume` — 不切全屏即可预览详情）

```text
────────────────────────────────────────────────────────────────────────────────────
  Resume Session                                                  filter: tui_

  ❯ ● TUI 重塑方案讨论        develop     2m ago   current workspace     (选中底色)
    ○ 修复光标越界 bug        feat/ime    2h ago   current workspace
    ○ macOS App 设计闭环      feat/macos  1d ago   other workspace

  Preview · TUI 重塑方案讨论 (sess-8a91f3)
    ❯ 针对现在的 magic code develop 分支做一次 TUI 交互分析
    已完成 10 项设计决策对齐，进入视觉原型与组件拆解阶段…
    ● Read(packages/client/shell/src/shell.ts)  ⎿  3,692 lines

  ↑↓ select   Enter resume   PgUp/PgDn scroll preview   Ctrl+G actions   Esc close
```

#### 6d. 审批 / WorkGraph DAG 开工确认卡（复用 `<WorkGraphView mode="confirm" />`）

```text
────────────────────────────────────────────────────────────────────────────────────
  ◆ Authorize WorkGraph DAG                                      5 nodes · 3 stages

  [Stage 1 · 2 nodes] › [Stage 2 · 2 nodes] › [Stage 3 · 1 nodes]

  Stage 1 · 并行探索
      [● N1] 审计 shell.ts 状态与事件边界  [root]            explorer · read-only
      [● N2] 梳理 macOS 预览接口与契约约束 [root]            explorer · read-only
  Stage 2 · 并行实施
      [○ N3] 落位 Theme Tokens 与基础原语组件  ← [N1]        coder · edit+test
  ❯   [○ N4] 迁移 StatusBar 与 Composer 补全区 ← [N1] [N2]    coder · edit+test
  Stage 3 · 汇聚验收
      [○ N5] 全量回归验收与旧代码清理  ← [N3] [N4]   ↓ downstream  verifier · test-all

  N4 迁移 StatusBar 与 Composer 补全区   depends: N1, N2   unlocks: N5
  expects: 待审批：运行集成测试验证 IME 光标与 statusLinePreview

  ❯ 1. Approve DAG & spawn ready workers (N1, N2)
    2. Request graph changes: _

  ↑↓ inspect node   Enter submit   Esc defer
```

> 确认卡与 `/ps` **100% 复用同一个 `<WorkGraphView />` 组件**：只通过 `mode="confirm" | "live"` 切换右侧列信息（角色权限模板 vs 绑定成员与 token 消耗），既保证视觉语言完全一致，又彻底消除两处各画一套图的重复代码。

#### 6e. 只读信息卡（`PathsInfoOverlay` — 彻底消灭假选项）

```text
────────────────────────────────────────────────────────────────────────────────────
  Data & Workspaces

    Data Dir        /Users/jamie/.magic
    Workspace [0]   /Users/jamie/workspace/magic-code (default)
    Evidence        /Users/jamie/.magic/runs/2026-12-02/evidence.json

  Esc back
```

---

### 场景 7 · 重档 `Ctrl+O` 全屏完整记录阅读器（Alt-Screen）

```text
  Transcript · TUI 重塑方案讨论                                   lines 118-154 / 420
────────────────────────────────────────────────────────────────────────────────────
  ❯ 帮我检查 shell.ts 里的光标定位逻辑

  ● Read(packages/client/shell/src/components/composer.ts)
    ⎿  350 lines (18ms)
       140  function contentWidthOf(columns: number): number {
       141    return Math.max(1, columns - 2 * PAD)
       142  }
       ... (全展开：所有行、完整工具输出、完整 Diff、图片材料标记 ▣ Image#1)

────────────────────────────────────────────────────────────────────────────────────
  / search   n/N match   [ ] turn   { } image   v open in $EDITOR   Esc back
```

---

### 场景 8 · 窄窗（60 列）自适应与异常态

```text
  █▄ ▄█  ▄▀▀▄  ▄▀▀▀  ▀█▀  ▄▀▀▀    Magic Code v0.2.0
  █ ▀ █  █▄▄█  █ ▀█   █   █       Cantrip · MiniMax-M3
  ▀   ▀  ▀  ▀  ▀▀▀▀  ▀▀▀  ▀▀▀▀    ~/magic-code  ⎇ develop

────────────────────────────────────────────────────────────
❯ 
────────────────────────────────────────────────────────────
  ▲ Offline    Cantrip    ⎇ develop            /connect ^C
```

> 窄窗降级纪律：状态栏按优先级由右向左收敛（先隐右侧次要提示 → 精简分支/上下文文本 → 保住左端状态与模型档位），任何宽度下**不折成两行撞坏光标高度账**。

---

## 六、组件化架构、状态解耦与 30 场景迁移映射

### 6.1 目标目录架构（在位演进于 `packages/client/shell/src/`）

```text
packages/client/shell/src/
├── theme/
│   ├── tokens.ts               # Dark / Light / ANSI-16 / NoColor 语义色板与符号词典
│   ├── detect.ts               # COLORFGBG + 限时 OSC 11 深浅背景探测
│   └── context.tsx             # <ThemeProvider> 与 useTheme()
├── ui/
│   ├── primitives/             # 零业务依赖的基础 UI 原语库
│   │   ├── Viewport.tsx        # 唯一视口裁剪与 Ink 满屏防越界保护容器（取代散落高度账）
│   │   ├── Divider.tsx         # 极轻水平分界线
│   │   ├── Badge.tsx           # 语义轻胶囊（ON/OFF、[Image]、[Queue]）
│   │   ├── KeyHints.tsx        # 统一快捷键条组件（消灭 · 拼接）
│   │   ├── KeyValue.tsx        # Flexbox 两列键值行
│   │   ├── Spinner.tsx         # 220ms 舒缓微动效（独立订阅时钟）
│   │   ├── SelectList.tsx      # 通用焦点列表（支持分组、过滤高亮、整行选中底色）
│   │   ├── TabBar.tsx          # 面板顶部反白 Tab
│   │   ├── FilterInput.tsx     # 面板内实时筛选框
│   │   ├── InlinePanel.tsx     # 中档无边框内联面板外壳（标题/Tab/Loading/KeyHints）
│   │   ├── QuickPick.tsx       # 轻档原位快选浮层外壳
│   │   ├── ConfirmCard.tsx     # 审批/确认卡外壳
│   │   ├── FormField.tsx       # 表单字段与密码掩码输入
│   │   ├── InfoCard.tsx        # 纯只读信息卡（彻底消灭假 'back' 选项）
│   │   └── Toast.tsx           # 底部瞬态提示条
│   ├── content/                # 专项内容渲染 + 窄适配层
│   │   ├── adapters/
│   │   │   ├── marked.ts       # marked token 流封装（流式容忍未闭合语法）
│   │   │   ├── highlight.ts    # 轻量语法高亮映射至 Theme Token
│   │   │   └── diff.ts         # diffLines + diffWords 行/词级对比适配
│   │   ├── MarkdownView.tsx    # 分级标题、引用竖线、列表、无粗框表格
│   │   ├── CodeBlock.tsx       # 缩进 + 语言标 + 语法高亮代码块
│   │   ├── DiffView.tsx        # 带行号、柔和红绿底色、词级高亮 Diff
│   │   ├── MermaidView.tsx     # 沿用 mermaid-glyph，失败平滑降级为 CodeBlock
│   │   └── WorkGraphView.tsx   # 零字符画可复用 DAG 组件（mode='live'|'confirm'，PsOverlay 与 QuestionOverlay 共用）
│   ├── conversation/           # 主对话区组件
│   │   ├── WelcomeHeader.tsx   # 左对齐 3–4 行品牌字标 + 右侧环境摘要
│   │   ├── MessageList.tsx     # <Static> 已定局历史 + 本轮动态流
│   │   ├── UserMessage.tsx     # 柔和底色用户行 + 附件胶囊
│   │   ├── AssistantMessage.tsx
│   │   ├── ToolCallBlock.tsx   # ● 工具(参数) + ⎿ 摘要/Diff + 只读归组
│   │   ├── ThinkingBlock.tsx   # 进行中 ∴ Thinking… / 完成后 ∴ Thought Xs
│   │   └── PlanBar.tsx         # 紧凑步骤清单视口
│   ├── composer/               # 底部输入与反馈四件套
│   │   ├── ComposerArea.tsx    # 上下细线界定与组合编排
│   │   ├── TextEditor.tsx      # 封装经过验证的字素/IME/Tab/引用区间几何内核
│   │   ├── CompletionMenu.tsx  # 正下方双列对齐 Slash / @ 补全 + 参数提示
│   │   ├── ContextStrip.tsx    # 排队条 / Goal / 协作子会话轻量状态条（1–2 行）
│   │   ├── ActivityBar.tsx     # 唯一活跃进度源（独立订阅 220ms/1s 时钟）
│   │   └── StatusBar.tsx       # 静默分层状态栏 + 上下文百分比预警 + statusLinePreview
│   ├── overlays/               # 独立自持 Overlay 组件 + 栈式路由
│   │   ├── OverlayHost.tsx     # 统一管理 Overlay 栈、Esc 返回、异步 Loading 占位
│   │   ├── quick/              # 轻档：ModelQuickPick / EffortQuickPick / SkillsQuickPick / TaskInterruptPick / PromptOverlay / SecretAuthOverlay / InputPurposePick
│   │   └── panels/             # 中档：ConfigOverlay / StatusLineOverlay / PsOverlay / ResumeOverlay / ModelManagerOverlay / McpOverlay / WebOverlay / WorktreeOverlay / MemoryOverlay / CompactOverlay / QuestionOverlay / PathsInfoOverlay / PendingInputOverlay
│   └── reader/
│       └── TranscriptScreen.tsx # Ctrl+O 重档全屏阅读器（统一复用 Theme 与 content/）
└── store/                      # 拆解 shell.ts(3692行) 与 view.ts(2248行)
    ├── shellStore.ts           # 细粒度 slice 订阅中心，替代整树 useSyncExternalStore
    ├── conversationSlice.ts    # 消息流、历史重建、工具分组归约
    ├── composerSlice.ts        # 草稿、光标、引用区间、输入历史
    ├── overlaySlice.ts         # 栈式 Overlay 生命周期、异步 Loading 态
    ├── statusSlice.ts          # 连接、模型、用量、Git/Worktree、目标、协作快照
    ├── toastSlice.ts           # 瞬态 Toast 队列与自动超时清理
    └── keymap.ts               # 声明式按键路由（先当前 Overlay → 再全局快捷键 → 再编辑器）
```

### 6.2 现有 30 个 `Picker.source` 全量迁移映射表

彻底消灭 `Picker.source` 30 合 1 枚举与 `shell.ts` 48 处 `picker.source ===` 分支，全部归位到三档容器与 5 类中档组件：

| 现有 `Picker.source`（共 30 项） | 目标容器分档 | 目标交互形态 / 组件类型 | 目标组件文件 |
| --- | --- | --- | --- |
| `paths`（`@` 补全） | 轻档 | 正下方双列补全菜单 | `CompletionMenu.tsx` |
| `model-choice`（`/model` 切档） | 轻档 | 原位快选浮层（`QuickPick`） | `ModelQuickPick.tsx` |
| `model-reasoning`（`/effort`） | 轻档 | 原位快选浮层（`QuickPick`） | `EffortQuickPick.tsx` |
| `skills`（`/skills`） | 轻档 | 原位快选浮层（带筛选） | `SkillsQuickPick.tsx` |
| `task`（`Ctrl+C` 运行打断） | 轻档 | 原位快选浮层（编号 1–3） | `TaskInterruptPick.tsx` |
| `input-purpose`（`Alt+Enter`） | 轻档 | 原位快选浮层（`QuickPick`） | `InputPurposePick.tsx` |
| 原 `PromptState` / `secret-auth` | 轻档 | 单行/秘文快输浮层 | `PromptOverlay.tsx` / `SecretAuthOverlay.tsx` |
| `config`（`/config`） | 中档 | 内联面板 · 开关与入口混合表 | `ConfigOverlay.tsx` |
| `statusline`（状态行定制） | 中档 | 内联面板 · 开关排序表 + 实时预览 | `StatusLineOverlay.tsx` |
| `collaboration` / `background` / `background-detail` / `collaboration-records` | 中档 | 内联面板 · 反白 Tab 双栏 + 面板内滚动预览 | `PsOverlay.tsx`（含 Tab 切换与内联详情滚动） |
| `session` / `session-actions` / `session-history` | 中档 | 内联面板 · 过滤列表 + 内联滚动预览 + 动作菜单 | `ResumeOverlay.tsx` |
| `model` / `model-detail` / `model-manual` / `model-editor` / `models-dev` / `provider` / `provider-detail` / `vendor` | 中档 | 内联面板 · 多级管理列表 + 表单编辑（`FormField`） | `ModelManagerOverlay.tsx` |
| `mcp`（`/mcp`） | 中档 | 内联面板 · 列表 + 状态微章 + 内联工具详情 | `McpOverlay.tsx` |
| `web`（`/web`） | 中档 | 内联面板 · 列表 + 提炼模型配置 | `WebOverlay.tsx` |
| `memory`（`/memory`） | 中档 | 内联面板 · 分类列表 + 面板内滚动预览 | `MemoryOverlay.tsx` |
| `compact-status`（`/compact`） | 中档 | 内联面板 · 任务列表 + 操作按钮 | `CompactOverlay.tsx` |
| `input-pending` / `input-detail` | 中档 | 内联面板 · 列表 + 确认详情卡 | `PendingInputOverlay.tsx` |
| `paths-info`（数据目录与路径） | 中档 | 内联面板 · 纯只读信息卡（`InfoCard`） | `PathsInfoOverlay.tsx` |
| 原 `QuestionPrompt`（`choice-input` 工作图审批） | 中档 | 内联面板 · 审批确认卡（`ConfirmCard`） | `QuestionOverlay.tsx` |
| 原 `/wt` 纯文本输出 | 中档 | 内联面板 · Worktree 列表与切换（若无参交互）/ Toast | `WorktreeOverlay.tsx` |
| `Ctrl+O` 主会话完整查看 | 重档 | 全屏阅读视图（Alt-Screen，唯一全屏入口） | `TranscriptScreen.tsx` |

### 6.3 关键工程与性能边界

1. **流式高频渲染零卡顿**：
   - 将 `220ms` 动效 / `1s` 计时时钟下沉到 `ActivityBar.tsx` 内部，**不**在根节点 `TuiApp` 驱动全树重绘。
   - `MessageList` 中已定局回合继续走 Ink `<Static>`；流式增量仅更新当前回合尾部 1 条 `AssistantMessage` / `ToolCallBlock`。
2. **保护已验证的 IME 与真光标几何逻辑**：
   - 保留 `composer.ts` 内经过实测验证的 `expandTabs` + `normalize()` + `wrap-ansi` + `useCursor()` + `measureElement()` 核心算法，收口到 `TextEditor.tsx`，确保中文输入法、Emoji ZWJ、Tab 与多行折行光标位置零退化。
3. **废除双轨手工记账**：
   - 所有动态区（消息尾部、计划条、上下文条、输入区、状态栏）统一交由 `Viewport.tsx` 计算 `rows - 1` 顶界，业务组件与 Overlay 组件只需正常使用 `<Box>` / `<Text>` 声明布局即可。

---

## 七、连续在位重构任务规划（含原型验证与最终清理）

不建 `v2` 并行包，在 `@magic/shell` 内按以下连续任务切片推进；每完成一个切片均保持 `bun run typecheck` 与单元测试可过，最后统一清除旧实现：

| 任务切片 | 核心交付内容 | 完成标准与验证方式 |
| --- | --- | --- |
| **T0 · 可交互网页原型（已完成并清理）** | 已通过独立可交互 HTML 原型完成全部核心场景的配色亮度、220ms 动效、精修 `MAGIC` 字标、宽松多彩状态栏、`PlanBar` vs `WorkGraphView` 与命令补全验收，并按要求删除临时原型文件。 | 设计定稿，直接作为 T1–T6 实施基准。 |
| **T1 · JSX 底座、Theme 与 Primitives 原语层** | 开启 `tsconfig.json` JSX；接入 `marked` / 语法高亮 / `diff` 窄适配层；落地 `theme/`、`ui/primitives/` 与 `ui/content/` 全部基础组件。 | 组件单测覆盖 Dark/Light/ANSI/NoColor 切换、Diff 词级着色、Markdown 表格/代码块与 Flexbox 列对齐。 |
| **T2 · 主界面四区在位重塑** | 在位替换启动首屏 `WelcomeHeader`、会话区（`●`/`⎿`/Diff/思考/Markdown）、输入区（下展双列 Slash/`@` 补全 + 胶囊标签 + 轻量上下文条）、单一 `ActivityBar` + 去 `·` 分层 `StatusBar` + 瞬态 `Toast`；同步更新 `statusLinePreview`。 | 主对话全流程真机跑通，无 `\|-\/` 边框、无 `·` 堆砌、无三处重复计时；原生终端滚轮与鼠标复制正常。 |
| **T3 · 状态切片解耦、`OverlayHost` 与轻档快选迁出** | 建立 `store/` 切片与 `keymap.ts`，搭建 `OverlayHost` 栈；将所有轻档浮层（`/model` 切档、`/effort`、`/skills`、`Ctrl+C` 三选、`Alt+Enter`、`Prompt`、`SecretAuth`）从 `shell.ts` 迁出为独立组件。 | `shell.ts` 路由分支明显缩减；轻档命令秒开秒选、异步带即时占位、秘文不留任何日志/历史痕。 |
| **T4 · 中档内联面板逐批迁出（清零 `Picker`）** | 逐批将 `Question`、`/config` + `statusLine`、`/ps`、`/resume`（含内联预览）、`/model manage\|connect`、`/mcp`、`/web`、`/wt`、`/memory`、`/compact`、`pending-input` 迁入独立组件，彻底淘汰 `Picker.source` 枚举。 | 30 个源场景全部归位至对应独立组件；`shell.ts` 不再持有任何 `picker.source ===` 分支。 |
| **T5 · `Ctrl+O` 全屏阅读器收敛统一** | 重构 `screen.ts` / `transcript.ts` 为 `TranscriptScreen.tsx`，复用新 `Theme`、`content/` 渲染与 `<KeyHint>`，调整快捷键为 `[]` 跳用户回合 / `{}` 跳图片材料 / `/` 搜索 / `v` 外部打开，保持原图导出/加入输入闭环。 | 进入与退出 `Ctrl+O` 后主缓冲对话与光标位置零残影、零丢失。 |
| **T6 · 旧实现废弃清理与全仓收口** | 删除旧版 `components/picker.ts` 抽屉分支、过期 `GLYPH_WHITELIST`、旧 `BANNER_WIDE`/`PALETTE`/冗余手写解析与 `shell.ts` 死代码；重建新版 UI 快照与行为测试；更新受影响的测试锚点（如 `apps/cli/test/ui/`）。 | `shell.ts` 拆解为薄入口层；执行 `bun run check`（`typecheck` + `check:imports` + 全量并行测试）与真机 PTY 冒烟全绿。 |

---

## 八、已定稿核心参数汇总（T1–T6 实施基准）

以下关键交互与视觉参数已全部确认定稿，实施阶段（T1–T6）直接按此标准落地：

1. **高清晰色系与深浅自适应**：默认采用 **清亮黑曜（Crisp Obsidian）**（正文 `#EEF2F7`、次要文本提亮至 `#94A3B8`，彻底解决“全灰费眼”问题），保留 `Warm Carbon` / `Deep Ink` 作为可选预设，配合 `auto` / `dark` / `light` / `ansi`（40ms OSC 11 探测）。
2. **舒缓动效节拍**：全屏仅输入框上方 `ActivityBar` 唯一计时，默认 `220ms` 舒缓星芒脉冲（`· ✢ ✳ ✶`）+ 整秒时钟读数，另支持 `2.4s` 柔光呼吸（兼作减弱动态偏好方案）。
3. **启动首屏品牌视觉**：采用左对齐**精修圆角半块字 `MAGIC`**（品牌雾青 `accent.brand`）与右侧版本/模型/工作区摘要并排，60 列窄窗下保持完整品牌字标。
4. **Plan (Todo) vs 可复用 `WorkGraphView`**：主界面 `PlanBar` 专注线性 Todo；`/ps` 实时视图与 `DAG 开工确认卡` 统一复用零字符画边框的 `<WorkGraphView mode="live" | "confirm" />`（Stage 管线 + 彩色依赖胶囊 + 上下游联动高亮）。
5. **命令发现、全屏阅读与宽松状态栏**：
   - 输入 `/` 立即在输入框正下方展开**全量可滚动命令列表**，支持 `↑↓` 直接浏览全部命令（附 `1/N` 索引）并配合打字实时过滤；
   - `Ctrl+O` 全屏阅读器以 `[ ]` 跳转用户回合（高频主操作）、`{ }` 跳转图片材料（低频辅助）；
   - 底部多彩 `StatusBar` 各语义槽之间保持**更宽松的横向呼吸间距（`gap={3}`）**，清晰分组不显拥挤。
