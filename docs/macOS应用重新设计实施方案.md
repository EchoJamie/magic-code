# Magic Code macOS App 重新设计与 `magic resume` 闭环实施方案

> **状态**：切片已实施并合入 develop（2026-12-07 核对）——1A `ce6ae641`（magic resume 闭环）、1C `f8f81316`（无脚本终端接回）、1D `30ad1d19`（三界面重构）；阶段 2 工作图交互闭环 `b5c182ba`、方案 A 轻量直答 `62f4b4e6`  
> **基线**：`develop`（`28ab29f`，已含 `feat/work-graph-goal` 与 `feat/worktree` 全部合并）  
> **功能分支**：`feat/macos-app-redesign`  
> **版本线与协议**：`0.2.0` / `NATIVE_PROTOCOL = 2`（见 `package.json`、`packages/contracts/src/conversation/native.ts`）  
> **阅读定位**：本文保留 `0.2.0` 阶段的历史方案。当前原生双端设计见 Linear [MAGIC-40](https://linear.app/echojamie/issue/MAGIC-40)，构建与操作见[原生客户端说明](../apps/apple/README.md)。

---

## 一、已拍板的核心决策台账（D1–D6）

以下 6 项核心决策已由项目负责人确认，实施过程中不再重开：

| 编号 | 决策主题 | 最终拍板 | 关键边界与实现口径 |
| --- | --- | --- | --- |
| **D1** | **App 在工作流中的控制边界** | **方案 A（轻量直答与轻量治理 + 深度编码交还终端）** | App 不做完整多轮聊天输入框；但允许在工作台/哨兵浮窗内就地处理**明确阻塞点与轻量治理动作**——回答 `question`（`choice-input` 工作图开工确认 / `secret-auth` sudo 认证）、开关 `/goal`、认收（`receive`）或放弃（`abandon`）交付。 |
| **D2** | **复制接回命令格式** | **方案 A（纯净短命令）** | 剪贴板复制的接回命令严格收敛为 **`magic resume <session_id>`**，彻底去掉前置 `MAGIC_HOME=...`、`cd -- ...` 与多余单引号环境拼接。 |
| **D3** | **无脚本、单进程复用终端接回** | **进程内 Apple Events + 单实例激活** | 废弃生成 `.command` 临时脚本与 `open -na` 多实例方式；正常路径始终保持 `NSWorkspace.OpenConfiguration.createsNewApplicationInstance = false` 激活单一终端进程，通过 `NSAppleScript` / `AESendMessage` 在唯一 Dock 进程内复用标签页或窗口（Ghostty 默认前置窗口新建 Tab，Terminal.app 默认同进程 `do script` 新窗/复用空闲 Tab，iTerm2 原生 Tab/Window，Warp 打开目录 Tab + 自动复制命令）。 |
| **D4** | **`magic resume <id\|prefix>` 闭环** | **Git revision 风格前缀匹配 + 安全回退新建** | 支持类似 Git commit revision 的**有辨识度前缀自动匹配**；匹配唯一前缀则解析并接回完整 `SessionId`；若**不存在或命中多条（歧义）**，严禁用用户输入串赋值为新会话 ID，而是严格按无 `resume` 子命令回退全新会话，并在进入 TUI 后于会话展示区给出醒目反馈。 |
| **D5** | **落地节奏** | **演进式两阶段（切片推进）** | **阶段 1**（`1A → 1B → 1C → 1D`）：先打通 `magic resume` 闭环、修复 App 配置/协议错配（保留 `worktree` 分支展示）、落地无脚本单进程终端接回与三界面降维重构；**阶段 2**（`2A → 2B → 2C`）：扩展 `Native` 协议并上线 WorkGraph / `DeliveryVerification` / `/goal` / `question` 直答闭环。 |
| **D6** | **macOS 原生工程与设置规范** | **独立侧栏设置 + 合规 Dock 礼仪** | 设置剥离为主窗口外独立的 SwiftUI `Settings` 场景（`⌘,`），Raycast 风格双栏布局、`NavigationStack` 单级推入、消灭 10+ 模态 `.sheet`；通用设置必须包含「界面语言 / 外观模式 / 版本与构建号」，不设反馈入口；仅菜单栏运行时保持 `.accessory`，打开长期窗口切 `.regular`；沿用既有 `Apple Development` 签名与 Hardened Runtime（不开 App Sandbox）。 |

---

## 二、核心不变量与红线（I1–I8）

违反以下任意一条即视为设计偏离或回归缺陷：

| 编号 | 不变量 | 约束说明 |
| --- | --- | --- |
| **I1** | **交互层级硬上限** | 任何高频操作 ≤ 2 步直达；详情仅允许 1 级右侧非模态 Inspector（`⌘⌥I`），禁止「弹窗套 Sheet → Sheet 原地换表 → 表内三层 `DisclosureGroup`」的多层套娃。 |
| **I2** | **单一事实来源与新基线零回归** | TS 契约（`packages/contracts`）为唯一模型/配置权威：彻底移除已废弃的 `models.default` 并对齐 `defaultTier` / `cantrip \| spell \| arcane`；**必须完整保留最新 `develop` 已合入的 `NativeGitContext`、`StatusPanel` 分支标签与 `statusLine.cells` 中的 `"branch"` 字段**。 |
| **I3** | **Worktree 归属与工作区传参一致** | App 不重写或推断 worktree 目录：直接拉起终端传入的工作区路径取 `work.workspace.first`（`sessions.workspace` 锚定的 Primary Workspace），由 Engine 在恢复会话时通过 `WorktreePort.reconcileOnResume` 自动对账活跃 worktree；App 展示实时分支与 worktree 标识直接消费 `work.git?.displayLabel`。 |
| **I4** | **零 `.command` 脚本与单 Dock 进程** | 生产接回路径**严禁**写 `.command` 临时脚本、严禁调用 `open -na`、严禁开启 `createsNewApplicationInstance = true`（测试探针多实例隔离必须通过显式调试开关与生产实现物理隔离）。 |
| **I5** | **`magic resume` 安全回退零污染** | 当 `query` 不存在或前缀有歧义时，服务端必须返回/绑定 `null`，CLI `openingSession` 与追踪状态必须同步归零为 `undefined`——**绝不把用户输入串写入数据库作会话 ID**，且新会话首屏上下文用量显示 `0` 而非 `null`，重连不重传无效 ID。 |
| **I6** | **`secret-auth` 秘文隔离** | 阶段 2 接入直答后，用户输入的 sudo 密码仅留在内存传输载荷中，**绝不落库、不进事件流、不进日志或模型上下文**，提交或取消后 UI 状态立即清零。 |
| **I7** | **测试与真机环境隔离** | 按 `AGENTS.md` 纪律：所有单测/集成/真机探针只能使用临时目录与沙箱 `MAGIC_HOME`，保持用户真实 `~/.magic`、系统隐私设置与在跑实例只读。 |
| **I8** | **并行测试与构建门禁** | 涉及多文件测试严禁不带 `--parallel` 运行，全仓验证统一走 `bun run check`；Swift/原生改动验证走 `bun run check:macos`。 |

---

## 三、现状全量对账（对齐最新 `develop` `28ab29f`）

### 3.1 最新 `develop` 已包含的相关能力（须保留并融入新版）

| 能力 | 现状落点 | 在本次方案中的承接方式 |
| --- | --- | --- |
| **`NativeGitContext` 与工作行分支标签** | `packages/contracts/src/conversation/native.ts`、`packages/engine/host/src/native-projection.ts`、`apps/macos/MagicCode/Runtime/NativeWire.swift`（`displayLabel`：`⑂ repo · ref` / `⎇ ref`）、`apps/macos/MagicCode/StatusBar/StatusPanel.swift` | 保留编码解码，并在新版「哨兵浮窗」紧凑 2 行列表与「主工作台」头部状态条中保留展示；注意 `git.path` 可反映当前挂载的 worktree 路径，而 `work.workspace` 锚定 Primary Workspace。 |
| **`statusLine.cells` 的 `branch` 格** | `apps/macos/MagicCode/App/TerminalSettingsPage.swift`、`SettingsValidation.swift`、`SettingsWire.swift`、`NativeSettings.swift` | 新版「终端呈现」设置页保留 `["session", "branch", "model", "reasoning", "context", "workspace"]` 六字段及排序与状态行实时预览。 |
| **`evidencePaths` 后端已下发** | `packages/contracts/src/conversation/native.ts`、`packages/engine/host/src/native-server.ts`、`manager.ts` | 阶段 1B 接入 `NativeWire.swift` 解码，在「设置 › 数据与诊断」提供一键复制/在 Finder 打开。 |

### 3.2 当前 macOS App 与核心代码仍脱节的清单

1. **模型与配置契约错配（阻塞核心可用性）**：
   - **已废弃的 `models.default`**：核心已在 `packages/contracts/src/shared/config.ts` 与 `packages/engine/state/src/config.ts` 移除 `models.default`，改为 `defaultTier` + `cantrip / spell / arcane`。但 `apps/macos/MagicCode/App/ModelSettingsPage.swift` 主卡仍在读写 `models.default`，`SettingsValidation.swift` 仍放行 `"default"`，`ContentSettingsPages.swift` 中的 `RoleSettingsPage` 允许为角色选择 `"default"`（一旦保存，Engine `asModelChoice` 报 `ConfigError` 拒载）。
   - **缺失新配置项读写**：`defaultTier`（开局默认档位）、`inputMode`（`queue` 队列按序 / `insert` 打断插入）、`turnDuration`（`elapsed` 完整经过时间 / `active` 扣除等待用户）、`experimental.voice`（右 `⌥` 语音输入 · 仅 Ghostty）、`ackTimeoutMs`（交付确认超时）。
   - **内置适配器同步**：`packages/runtime/model/src/vendors.ts` 已新增 `glm`（智谱）官方适配，需通过 `scripts/macos/build-settings-data.ts` 重生成并校验 App 内联资源。
   - **版本与协议常数不一致**：`apps/macos/MagicCode/Resources/Info.plist` 与 `apps/macos/MagicCode.xcodeproj/project.pbxproj` 仍默认 `0.1.0` / `MagicProtocolVersion = 1`（依赖 `build.sh` 构建期覆写，直接 Xcode 调试会与 Engine `0.2.0` / `2` 不对齐）。
2. **新运行时能力可视化盲区**：
   - **工作图 DAG & 独立核验**：`packages/contracts/src/conversation/work-node.ts`、`work-coordination.ts`（节点 `working / pass`、`dependsOn`、`expects`、`readPaths`/`writePaths`、`DeliveryVerification`、`nodeUsage`、派生 6 态），App 侧 `NativeWire.swift` 目前仅有扁平 `NativeMember`。
   - **`/goal` 外部观测监工**：`packages/contracts/src/conversation/goal.ts`（`GoalObject` + `GoalVerdict`），App 无法感知工作是否开启 `/goal`、挂机时长与轮末判决。
   - **统一 `question` 与精确阻塞槽位**：`question.ts`（`choice-input` / `secret-auth`）与 `state.ts`（`BlockedState` / `QuotaClass` / `occupantSessions` / `NoticeReasonCode`），App 将所有等待压成单句「等待你的答复」。
   - **过程与结构读面缺口**：`PlanNote`、后台命令明细、`PendingInputView`、分层压缩状态、AI 会话标题同步。
3. **UX 交互与界面痛点**：
   - **层级过深**：`StatusPanel` 二级 `WorkDetail` 冗余；`SessionWindow` 内 `HSplitView` 存在 3 层手风琴嵌套且查看来源原地顶替正文；`SettingsView` 与 `SessionWindow` 共用 `NSTabView` 整窗互换；各设置页共含 10+ 级嵌套 `.sheet` 与 `confirmationDialog`。
   - **规范与视觉缺口**：缺失「通用」必选项（语言 i18n / 外观跟随系统·浅色·深色 / 版本+Build 号）；`MagicStyle.accent` 高饱和紫与 `BrandMark` 青碧 `#56B6C2` 品牌割裂；狭小侧栏充斥 1pt 边框 Box-in-Box 卡片；长文阅读无 `maxWidth` 且缺少 Markdown 渲染。

---

## 四、新版信息架构与三界面交互详设

### 4.1 窗口层级与信息架构收敛

从旧版 4 类窗口载体（哨兵弹窗 + 混杂主窗 + 克隆 `DebugWorkWindow` + 10+ 模态 Sheet）收敛为**职责正交的三界面**：

```mermaid
flowchart LR
    MB["菜单栏图标 MenuBarExtra"] --> POP["哨兵浮窗 (360pt · 纯1层无钻取)"]
    POP -->|"点击工作行 / 打开工作台"| MAIN["主工作台窗口 (NavigationSplitView · 1120x740)"]
    POP -->|"打开设置 / ⌘,"| SET["独立设置窗口 (Settings Scene · 840x580)"]
    POP -->|"一键接回 >_"| TERM["首选终端单进程 (Ghostty/Terminal/iTerm2/Warp)"]
    MAIN -->|"⌘,"| SET
    MAIN -->|"⌘⌥I 按需开关"| INSP["右侧非模态 Inspector (核验详情/证据/来源)"]
    MAIN -->|"顶部 4 平级标签"| TABS["对话动态 | 工作图与成员 | 计划笔记 | 记忆与知识"]
```

- **取消独立 `DebugWorkWindow`**：调试开关与诊断日志收归「设置 › 数据与诊断」；开启调试模式时，主工作台 Inspector 自动增加一页运行诊断附表。
- **Dock 策略**：`LongLivedWindows` 维持原动态策略——无长期窗口打开时保持 `.accessory`（仅驻留菜单栏，不占 Dock）；主工作台或独立 `Settings` 窗口打开任一即升为 `.regular`（支持 `⌘Tab` 与原生窗口菜单），全部关闭后平滑退回 `.accessory`。
- **视觉与品牌收敛**：
  - 主强调色从高饱和紫 `#7656E8` 收束为与 `BrandMark` 同源的**青碧 / 深靛蓝体系**（浅色 `#2B8A98` / 深色 `#56B6C2`），危险/警告/通过严格对应语义红/琥珀/灰绿。
  - 移除列表中的 Box-in-Box 边框卡片，改用原生侧栏 vibrancy、微弱悬停底色及分割线；正文阅读区锁定 **`680–720pt` 居中最大栏宽**。

### 4.2 界面一：菜单栏「哨兵浮窗」（360pt · 纯 1 层）

- **彻底移除 `WorkDetail` 推入页**：点击工作行直接打开主工作台并定位该会话；紧急项在行内直接给短操作。
- **分区**：
  1. **需要你（突出卡片）**：直接显示具体原因（如 `等待确认开工 · 4 节点` / `等待 sudo 认证` / `资源占用：成员-B`）；卡片内放 `[ 同意开工 ]`（阶段 2）或 `[ 在工作台处理 ]` + `[ 终端 >_ ]`。
  2. **进行中（紧凑 2 行列表）**：第 1 行「状态点 + 标题（多行折行上限 2 行）+ 时间/悬停动作（`>_` 接回 / `■` 停止）」；第 2 行「目录图标 `project` · `git.displayLabel` · `🎯 14m` · `图 3/5` · `⌘ 2 后台` · `终端已开`」。
  3. **结果待查看（紧凑行）**：行尾悬停提供一键跳转查看 `[↗]`。
- **底部栏**：`[ 打开工作台 ]` + `[ 刷新 ]` + 菜单 `[ 设置… ⌘, / 检查更新 / 退出 ]`。
- **右键 / 下拉菜单**：提供「复制接回命令」——**严格复制 `magic resume <session_id>`**。

### 4.3 界面二：主工作台窗口（`Magic Code`，默认 `1120×740`）

原生三栏 `NavigationSplitView`：
- **原生 `.toolbar`**：工作区筛选器、搜索框、**组合「终端接回 ▾」按钮**（主点无脚本直接拉起首选终端，下拉含「复制 `magic resume <session_id>`」）、`Inspector 开关（⌘⌥I）`、设置入口（`⌘,`）。
- **左侧会话导航栏（~260pt）**：顶部分段筛选 `[进行中] [全部] [归档]`；每行收敛为 2 行清晰排版（状态图标 + 标题 + 相对时间 / `project` + `git.displayLabel` + 图进度或 `/goal` 胶囊）。
- **中央工作画布**：
  - **会话头**：可点击就地改名的标题 + 工作区路径与活跃分支 + 状态徽标。
  - **顶部常驻窄条（按需出现）**：
    - `/goal` 独立顶栏（与 `plan.goal` 严格解耦）：显示托管目标、已运行时长、展开查看 `GoalVerdict` 判决轨迹及「停止 `/goal`」按钮（阶段 2）。
    - `question` / 阻塞直答横幅（阶段 2）：`choice-input` 就地提交「同意 / 修改建议」；`secret-auth` 就地渲染 `SecureField` 并在提交/取消后内存清零。
  - **4 个平级标签（Segmented，彻底消灭手风琴嵌套）**：
    1. **`对话动态`**：子会话查看时顶部显示原生面包屑 `主会话 › Worker-n2` 一键返回；正文 Markdown 渲染 + 等宽代码块一键复制；`thinking` 与高频只读工具收拢为单行轻摘要（点击原地展开）；底栏极简条展示排队待消费输入与压缩状态。
    2. **`工作图与成员`（阶段 2 主舞台）**：上区为按拓扑层排列的 DAG 节点卡（`nodeId` / `scope` / 6 态徽标 / `dependsOn` 连线 / 只读或验证派生标签 / `nodeUsage`）；点击任一节点在右侧 Inspector 展示 `expects`、`readPaths`/`writePaths`、交付包及无上下文核验结论（`DeliveryVerification`：满足/缺失/存疑/`verify` 退出码）。下区为「活跃 / 已退役」成员分组与后台命令列表。
    3. **`计划笔记`**：直接铺开当前会话或选中成员的 `plan.goal` 与步骤三态清单，不埋进历史消息。
    4. **`记忆与知识`**：扁平化为「目录（220pt）+ 正文」两列——左列上段为笔记文件（`MEMORY.md` 置顶）、下段为适用知识检索；右列原生渲染 Markdown 正文/知识条目，笔记内部跳转带原生面包屑 `MEMORY.md › topic.md`；点击「查看来源记录」在右侧 Inspector 加载原对话片段，**不顶替当前浏览现场**。
- **右侧 Inspector（~320pt，默认收起，非模态）**：承载节点核验详情、知识来源片段、`evidencePaths` 及调试模式原始状态，随时随 `⌘⌥I` 开关且不打断中央滚动位置。

### 4.4 界面三：独立「设置」窗口（SwiftUI `Settings` 场景，`⌘,`，~840×580）

脱离主窗口、全局单例；左栏 `200pt`（顶部搜索框 + 6 分类 + 底部只读 `Magic Code v0.2.0 (Build N)`），右侧使用原生 **`NavigationStack`** 单级推入二级详情（放弃所有多级 `.sheet`）：

| 分类 | 核心收录项 | 与最新核心/规范对齐要点 |
| --- | --- | --- |
| **1. 通用** | **界面语言**（跟随系统 / 简体中文 / English）<br>**外观模式**（跟随系统 / 浅色 / 深色）<br>**登录与通知**（开机启动 + 通知开关 + 就地权限引导）<br>**终端接回方式**（首选终端检测：Ghostty / Terminal.app / iTerm2 / Warp / 仅复制；新建 Tab vs 新建窗口策略；Automation 权限状态；`magic` CLI 安装/升级就地操作）<br>**输入与实验性功能**（`inputMode`：`queue` / `insert`；`experimental.voice` 右 `⌥` 开关与 Ghostty 边界提示） | 落实通用规范三件套（语言/外观/版本，无反馈链接）；内联 CLI 管理与无脚本终端设置，消灭二级 Sheet。 |
| **2. 模型与连接** | **默认开局档位 `defaultTier`** + **三档任务模型（Cantrip / Spell / Arcane）**<br>**服务连接列表**（DeepSeek / MiniMax / **GLM 智谱** / 自定义兼容） | **彻底移除 `models.default` 大卡片**；三档选型走轻量化 Popover/Picker；编辑连接与模型覆盖（含 Models.dev 对位检索）在右侧 `NavigationStack` 单级推入。 |
| **3. 工具与联网** | **网页查询与搜索**（绑定 DeepSeek 连接 + Cantrip 提炼态）<br>**MCP 工具服务器**（配置项 + 实时运行状态合表展示，行内一键重连） | 配置与运行态合并为单表，消除上下撕裂。 |
| **4. 规约、技能与角色** | **`rules.sources` / `linkSources` / `skills.sources`**<br>**成员角色模板 `agentRoles`** | 路径行内 `+` 调系统目录选择器与就地校验（取消 `SourceEditor` sheet）；角色模型禁止选 `"default"`（仅「继承创建入口 / cantrip / spell / arcane」）。 |
| **5. 终端呈现** | **本轮耗时口径 `turnDuration`**（`elapsed` / `active`）<br>**状态行 6 字段排序与显示**（`session / branch / model / reasoning / context / workspace`，含上色与减少动效）<br>**实时状态行预览** | 补齐 `turnDuration`；保留最新 `branch` 格；紧凑等宽终端预览置顶。 |
| **6. 数据与诊断** | **数据基础目录（`base`）切换**（含服务责任态提示）<br>**工作区根目录 `workspaceRoots`**（行内 `+` 选目录）<br>**日志等级、调试开关与证据目录 `evidencePaths`**（复制 / Finder 打开）<br>**移除系统集成并退出**（高危确认） | 接入 `evidencePaths`，取消 4 个零碎诊断 Sheet。 |

---

## 五、专项技术设计 1：`magic resume <id|prefix>` 闭环（切片 1A）

### 5.1 现存断点清单

1. `packages/engine/data/src/store.ts`：当前仅 `selectSessionExists`（`WHERE id = ?`）做精确判断，输入前缀一律判为不存在。
2. `packages/engine/host/src/manager/commands.ts`（`89–130` 行）：`missing` 分支把 `selectedSession` 设为 `null`，发 `line`（`没有这条会话：...`）和 `ctx.catalog`，但**未下发 `{ t: 'target', gen: null, session: null }` 且 `welcome` 帧没有把解析结果回传给客户端**。
3. `apps/cli/src/cli.ts`（`414–420` 行）与 `apps/cli/src/run/terminal.ts`（`160, 387–390` 行）：直接把未核验的原始 `args.session` 传入 `terminalConnection` 与 `openingSession`，导致即使服务端回退成空会话，客户端状态仍保留失效字符串——`packages/client/shell/src/shell.ts` 状态栏用 `options.openingSession === undefined ? 0 : null` 误算为 `null`、`runSummary` 错误排除、且断线重连仍会重传错误 ID。
4. `packages/engine/host/src/client.ts` + `shell.ts`：`line` 消息进入 `pendingLines` 后走暗淡回执行（`appendReceipt`），首次进全屏 TUI 时在视觉上不够醒目，无法让用户立刻确认「按前缀接回了哪条会话」还是「未匹配/有歧义，已为你新建会话」。

### 5.2 端到端闭环改造

#### 1. 契约层：`packages/contracts/src/scheduling/run-wire.ts`

新增 `ResumeResolution` 联合类型并挂到 `ManagerToClient` `welcome` 帧（可选字段，保持空白启动不传时的零开销）：

```ts
export type ResumeCandidate = {
  readonly id: SessionId
  readonly at: number
  readonly archived: boolean
  readonly title?: string
}

export type ResumeResolution =
  | { readonly status: 'matched'; readonly query: string; readonly session: SessionId; readonly title?: string; readonly archived: boolean }
  | { readonly status: 'ambiguous'; readonly query: string; readonly candidates: readonly ResumeCandidate[] }
  | { readonly status: 'missing'; readonly query: string }
  | { readonly status: 'archived'; readonly query: string; readonly session: SessionId; readonly title?: string }
```

同步核对 `packages/engine/host/src/control-plane.ts` 对 `welcome` 帧的流控裁剪逻辑，保留 `resume` 解析结论不被误删。

#### 2. 数据层：`packages/engine/data/src/store.ts`

在 `RecordsStore` 新增同步方法 `resolveSession(query: string)`（先于 `hasSession` 保留兼容性）：
1. **规范化与空串处理**：去除首尾空白；若为空串直接返回 `{ status: 'missing', query }`。
2. **精确匹配优先**：沿用 `sessionSelect('WHERE s.id = ?')`（可一次读取 `id`、`title`、`archived`、`at`）；命中即返回 `{ status: 'matched', query, session: row.id, title, archived }`。
3. **Git revision 风格前缀查询**：对 `query` 中的 SQL LIKE 通配符 `%`、`\`、`_` 做反斜杠转义后构造 `${escaped}%`，查询 `${sessionSelect("WHERE s.id LIKE ? ESCAPE '\\'")} LIMIT 6`：
   - **优先度说明**：若前缀仅命中 1 条记录，直接返回 `matched`（解析出完整 `SessionId`）；
   - **存在歧义（命中 ≥ 2 条）**：按 `at DESC, s.id ASC` 顺序截断最多 5 条 `ResumeCandidate` 返回 `ambiguous`（同时注意：若同时存在根会话与协作成员会话前缀撞车且总命中 > 1，也如实列为歧义交用户补长，不做隐式猜选）；
   - **0 条命中**：返回 `missing`。

#### 3. Host 握手与状态同步：`packages/engine/host/src/manager/commands.ts`

当 `message.session !== undefined` 时：
1. 调用 `store.resolveSession(message.session)` 获取 `resolved`：
   - 若 `resolved.status === 'matched' && resolved.archived && !message.reattach`：映射为 `archived` 分支。
2. **唯一命中（`matched` 且允许接入）**：
   - 将 `resolved.session`（完整真实 `SessionId`）记入 `conn` 的 `selectedSession`；
   - 在 `welcome` 中附带 `resume: resolved`（如 `resolved.session !== message.session` 或始终回传权威 `resume`）；
   - `ctx.native.attached(message.openRequest, resolved.session)`；
   - 执行原有 `reattach && resolved.archived` 只读恢复分支或 `ctx.retarget(conn, resolved.session)`（注意传 `resolved.session`，不再传用户短前缀）。
3. **不存在 / 歧义 / 非 `reattach` 归档（`missing` / `ambiguous` / `archived`）**：
   - `selectedSession: null`，绝不用 `message.session` 构造或写入任何新会话；
   - `welcome` 附带 `resume: resolved`；
   - 显式下发 **`link.send({ t: 'target', gen: null, session: null })`**，让服务端与客户端认识一致（等价无 `resume` 启动）；
   - 调用 `void ctx.catalog(conn)` 刷新空页目录后返回；
   - 日志与诊断：记录 `client.missing-session` / `client.ambiguous-session`；注意是否仍发送 `line`——为防止客户端在 `welcome` + `receipts` 之外重复输出两次文案，统一收口给客户端依据 `client.resumeResolution` 生成开机首屏反馈（若直连测试仍检查 `onLine`，可在设计实现时检查现有调用方测试）。

#### 4. CLI 与 TUI 首屏显性反馈：`client.ts` / `cli.ts` / `terminal.ts` / `shell.ts`

- **`ManagerClient`（`packages/engine/host/src/client.ts`）**：保存 `welcome.resume` 为 `readonly resume: ResumeResolution | undefined`（与 `evidencePaths` 同理在 `welcome` 时捕获）。
- **`apps/cli/src/cli.ts`**：传给 `terminalConnection` 与 `terminalOptions` 的 `session` **不再盲传 `args.session`**，改为从 `client.resume` 提取真实生效会话：
  - `matched` 且未被 `archived` 拒接 → `effectiveSession = client.resume.session`（完整 UUID）；
  - 其他状态（`missing` / `ambiguous` / `archived`） → `effectiveSession = undefined`！于是 `shell.ts` 自动按无 `resume` 新会话初始化（状态栏上下文用量 `usage: 0`，断线重连不再重传错误 ID，首次提交正常生成 `crypto.randomUUID()`）。
- **进入 TUI 后会话展示区明显反应（`apps/cli/src/run/terminal.ts` · `startupReceipts` + `shell.ts`）**：
  - 将反馈纳入 `startupReceipts`（首屏渲染即驻留会话展示区顶部页眉下，且在切换视图时持久留存，不依赖异步微任务也不被 dim 样式淹没），必要时在 `shell.ts` 为启动回执或专设 `resume` 提示增加更清晰的语义高亮/徽标前缀：
    1. **前缀匹配成功**（`matched` 且 `query !== session`）：`已按前缀 ${query} 匹配并接回会话 ${session.slice(0, 8)}（${title || '未命名会话'}）`
    2. **未匹配回退新建**（`missing`）：`没有这条会话：${query} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。`（**严格保留 `没有这条会话：${query}` 文案锚点**，确保兼容 `apps/cli/test/run-terminal.e2e.test.ts`）
    3. **前缀歧义回退新建**（`ambiguous`）：展示区明确打印多行或结构化摘要：`前缀 ${query} 匹配到多条会话，已回退开启全新会话；请补长前缀或使用 /resume 选取：` + 最多 5 条候选（`id.slice(0, 8) · title · 时间/归属状态`）。
    4. **已归档回退新建**（`archived`）：保持「会话已归档…」语义并明确告知已回退新建空会话，可通过 `/resume` 查看已归档列表。

---

## 六、专项技术设计 2：无脚本单进程终端接回与纯净复制（切片 1C）

### 6.1 根因复盘与权限前置条件

1. **旧版为什么会挤满 Dock**：旧 `TerminalLauncher` 生成临时 `.command` shell 脚本并用 `createsNewApplicationInstance = true`（调试/探针分支）拉起，导致每次点击新起独立 `Terminal.app` 进程；而 Ghostty 直接命令行执行不被允许（`launching the terminal emulator from the CLI is not supported`），`open -na` 中的 `-n` 同样强制新建进程实例。
2. **Hardened Runtime 权限缺口（实测核验）**：`apps/macos/MagicCode.xcodeproj/project.pbxproj` 开启了 `ENABLE_HARDENED_RUNTIME = "YES"`，当前 App target 没有关联 `.entitlements`。未声明 `com.apple.security.automation.apple-events` 时，所有发往外部终端的 Apple Events 会被系统静默拦死（`errAEEventNotPermitted`，连权限弹窗都不会出）。
3. **新增与更新的 Xcode/资源配置**：
   - 新增 `apps/macos/MagicCode/Resources/MagicCode.entitlements`：包含 `com.apple.security.automation.apple-events = true`（**不要**添加 `com.apple.security.app-sandbox`，否则破坏本地 `magic-engine` Unix socket 与 `~/.magic` 访问）。
   - 更新 `apps/macos/MagicCode.xcodeproj/project.pbxproj`：为 App target 的 Debug/Release 配置加上 `CODE_SIGN_ENTITLEMENTS = MagicCode/Resources/MagicCode.entitlements`，并同步 `MARKETING_VERSION = 0.2.0`、`MagicProtocolVersion = 2`。
   - 更新 `apps/macos/MagicCode/Resources/Info.plist`：添加 `NSAppleEventsUsageDescription`，清晰说明「用于在你首选的终端应用中打开工作区目录并接回 Magic Code 会话」。

### 6.2 `TerminalCommand.swift`（纯复制命令收敛）

更新 `apps/macos/MagicCode/Terminal/TerminalCommand.swift`：
- 提供纯粹的复制输出函数（如 `copyCommand(session: String) -> String`）：仅返回 `magic resume <quoted-or-plain-session>`（UUID 本身仅含 `[0-9a-f-]` 安全字符时无需冗余引号，直接产出清爽的 `magic resume 44c5e3f4-...`；含特殊字符则做单引号安全转义）。
- **彻底删除**向剪贴板拼接 `MAGIC_HOME=...` 与 `cd -- ...` 的行为。

### 6.3 `TerminalLauncher.swift`（新增 · 无脚本单进程架构）

核心职责：检测本机可用终端 → 单实例激活 → 进程内 `NSAppleScript` 投递 → 权限受阻/异常时平滑降级复制到剪贴板。

1. **偏好存储（`UserDefaults`）**：
   - `preferredTerminal`: `auto | ghostty | terminal | iterm2 | warp | copyOnly`（`auto` 探测顺序：`Ghostty` → `iTerm2` → `Terminal.app`）。
   - `terminalOpenMode`: `newTab | newWindow`（默认 **`newTab`**）。
   - **安全隔离**：任何测试自动化若仍需隔离进程，通过独立环境变量或内部测试参数注入，**生产 `TerminalLauncher` 硬编码 `createsNewApplicationInstance = false`**。
2. **激活唯一宿主进程**：
   - 先查 `NSWorkspace.shared.urlForApplication(withBundleIdentifier:)` 确认目标终端已安装；
   - 若尚未运行或不在前台，调用 `NSWorkspace.shared.openApplication(at: appURL, configuration: config)`（默认 `createsNewApplicationInstance = false`）保证 Dock 只有唯一进程。
3. **分终端无脚本实现矩阵（已对照本地 `Ghostty.sdef` / `Terminal.sdef` 核实）**：

| 终端 | Bundle ID | Apple Events / URL 实现策略 | 参数与目录处理 | 权限与降级策略 |
| --- | --- | --- | --- | --- |
| **Ghostty**（优先推荐） | `com.mitchellh.ghostty` | 进程内 `NSAppleScript` 调 `Ghostty.sdef`：<br>- `new surface configuration`<br>- 当选 `newTab` 且 `(count of windows) > 0` 时执行 `new tab in front window with configuration cfg`；否则 `new window with configuration cfg`<br>- 再执行 `activate` | `initial working directory` = `<workspace>`<br>`initial input` = `"magic resume <session>\n"`（优于 `command`，完整走 zsh login PATH 且退出 `magic` 后保留 tab）<br>仅当 App 使用了**非默认 `MAGIC_HOME`** 时通过 `environment variables` 静默注入 `MAGIC_HOME=<base>` | 仅需 Automation；无权限（`-1743` 等）则复制 `magic resume <session>` 到剪贴板并提示去「隐私与安全性 › 自动化」授权 |
| **Terminal.app** | `com.apple.Terminal` | 进程内 `NSAppleScript` 调 `Terminal.sdef`：`do script "<cmd>"`。<br>**重要事实**：`Terminal.sdef` **无原生 `make new tab` 动词**；无 `in` 的 `do script` 会在唯一 `Terminal.app` 进程中开新窗口（不增加 Dock 图标，只需 Automation）。可选检查是否有空载闲置 tab 可 `in tab` 复用；**不主动依赖 `System Events` 模拟 `⌘T`**，避免迫使用户多开 Accessibility 辅助功能权限（如后续真需要可单设高级开关） | `Terminal.sdef` 无独立 cwd 属性，故执行脚本为在工作区切目录后清屏/直接执行 `magic resume <session>`；若用户非默认 `MAGIC_HOME`，随内联执行注入，但**剪贴板复制动作仍永远只复制 `magic resume <session>`** | 仅需 Automation；拒权时复制并提示引导 |
| **iTerm2** | `com.googlecode.iterm2` | 进程内 `NSAppleScript`：`tell current window`（存在且选择 `newTab` 时）`create tab with default profile`，否则 `create window with default profile`，再对 `current session` `write text` | 同上切换工作区目录并执行 `magic resume <session>`，唯一 Dock 进程复用 | 仅需 Automation |
| **Warp** | `dev.warp.Warp-Stable` | 无命令执行 `.sdef`；通过 `NSWorkspace.shared.open(URL("warp://action/new_tab?path=<encoded-workspace>"))` 在单进程内打开工作区 Tab | **自动将 `magic resume <session>` 写入剪贴板**并在 App 顶部给出轻提示「已在 Warp 打开目录，按 ⌘V 运行接回命令」 | 无需 Automation |

> **AppleScript 字符串安全转义**：所有路径与 session 字符串必须经过严格 AppleScript 双引号转义（`\`、`"`、控制字符拒绝），确保工作区路径带空格或中文时稳定工作且无注入风险。

---

## 七、分阶段实施切片与逐文件改动地图

跨设备实现严格按以下切片顺序推进，**每个切片独立可编译、可验证、可单独 commit**：

### 阶段 1：底座纠偏、闭环补齐与桌面降维重构

#### 切片 1A：`magic resume <id|prefix>` 闭环与首屏可见反馈（TS 核心 + CLI）
- **依赖**：无（最先做）
- **主要涉及文件**：
  - `packages/contracts/src/scheduling/run-wire.ts`（新增 `ResumeResolution`、`ResumeCandidate`，扩展 `welcome`）
  - `packages/engine/data/src/store.ts`（新增 `resolveSession(query)`）
  - `packages/engine/host/src/manager/commands.ts`（`missing` / `ambiguous` / `archived` 发 `{ t: 'target', gen: null, session: null }` 与 `welcome.resume`；`matched` 用解析后完整 ID）
  - `packages/engine/host/src/control-plane.ts`（透传/保护 `welcome.resume`）
  - `packages/engine/host/src/client.ts`（保存并暴露 `client.resume`）
  - `apps/cli/src/cli.ts`、`apps/cli/src/run/terminal.ts`（用 `effectiveSession` 驱动 `openingSession` 与重连；`startupReceipts` 生成前缀匹配/不存在/歧义清晰提示）
  - `packages/client/shell/src/shell.ts`、`components/log.ts`（如需要提升首屏回执视觉醒目度）
  - 测试：`packages/engine/data/test/`（补前缀唯一、歧义多条、精确优先、通配符转义单测）、`apps/cli/test/run-terminal.e2e.test.ts`（保留原有 `没有这条会话` 用例并新增前缀命中与歧义回退 E2E）
- **验收门禁**：`bun run check:commit` 与 `bun run check` 全绿。

#### 切片 1B：macOS App 协议与配置契约对齐（Swift Runtime + 数据同步）
- **依赖**：可紧接 1A
- **主要涉及文件**：
  - `scripts/macos/build-settings-data.ts` & App 内嵌数据重新生成（同步 `glm` 适配器等官方提示）
  - `apps/macos/MagicCode/Resources/Info.plist`、`apps/macos/MagicCode.xcodeproj/project.pbxproj`（默认对齐 `0.2.0` / `NATIVE_PROTOCOL = 2`）
  - `apps/macos/MagicCode/Runtime/NativeSettings.swift`、`SettingsValidation.swift`、`SettingsWire.swift`、`SettingsModels.swift`（移除 `models.default` 引用；接入 `defaultTier`、`inputMode`、`turnDuration`、`experimental.voice`、`ackTimeoutMs`；角色校验禁用 `"default"`；**保留 `statusLine.cells` 的 `"branch"` 校验**）
  - `apps/macos/MagicCode/Runtime/NativeWire.swift`（`NativeProjection` 新增 `evidencePaths` 解码；**保留 `NativeGitContext` 与 `NativeWork.git`**）
  - `apps/macos/MagicCode/App/AppModel.swift`（持有 `evidencePaths`、连接状态、外观与语言偏好模型）
  - 测试：`apps/macos/MagicCodeTests/NativeTests.swift`、`SettingsHarness.swift`（移除 `models.default` 旧断言，补充新字段与 `NativeGitContext`/`evidencePaths` 解码断言）
- **验收门禁**：`bun run check:macos` 单元测试通过。

#### 切片 1C：无脚本单进程终端接回与纯净复制命令（macOS Terminal 层）
- **依赖**：1A（保证无参数杂质的 `magic resume <session_id>` 在 CLI 端前缀/完整皆顺滑）
- **主要涉及文件**：
  - **新增** `apps/macos/MagicCode/Resources/MagicCode.entitlements`（`com.apple.security.automation.apple-events = true`）
  - `apps/macos/MagicCode/Resources/Info.plist`（新增 `NSAppleEventsUsageDescription`）
  - `apps/macos/MagicCode.xcodeproj/project.pbxproj`（绑定 `CODE_SIGN_ENTITLEMENTS`、把新 Swift 文件加入 PBXSourcesBuildPhase）
  - `apps/macos/MagicCode/Terminal/TerminalCommand.swift`（纯复制只产出 `magic resume <session_id>`）
  - **新增** `apps/macos/MagicCode/Terminal/TerminalLauncher.swift`（`NSWorkspace.openApplication` 单实例 + 进程内 `NSAppleScript` 适配 Ghostty/Terminal/iTerm2/Warp + 降级复制）
  - `apps/macos/MagicCode/App/AppModel.swift`（接入默认终端首选/打开方式偏好与一键接回动作、`terminalLaunchNotice` 状态提示）
  - 测试：补充 `TerminalCommand` 纯输出与 AppleScript 参数转义、偏好解析单测至 `MagicCodeTests`
- **验收门禁**：`bun run check:macos` 通过 + 真机手动点击验证 Dock 不新增第二个 Ghostty / Terminal 图标。

#### 切片 1D：三界面扁平化重构与原生视觉/规范升级（SwiftUI UI 全量重构）
- **依赖**：1B、1C
- **主要涉及文件**：
  - `apps/macos/MagicCode/App/MagicCodeApp.swift`、`LongLivedWindows.swift`（新增独立 `Settings` 场景 `⌘,`；移除 `DebugWorkWindow`；移除主窗内的 `MainPage` `NSTabView` 切换；响应外观模式 `.preferredColorScheme` 与语言本地化切换）
  - `apps/macos/MagicCode/StatusBar/StatusPanel.swift`、`WorkList.swift`（**删掉 `WorkDetail` 二级页**；改为单层哨兵卡片 + 2 行紧凑工作行 + `work.git?.displayLabel` + 行内/悬停直达终端与复制纯 `magic resume`）
  - `apps/macos/MagicCode/App/SessionWindow.swift`（重构为主工作台三栏 `NavigationSplitView` + 原生 `.toolbar` + 4 平级标签 + Markdown 渲染 + `720pt` 居中栏宽 + 右侧非模态 Inspector `⌘⌥I`，消灭 3 层手风琴与来源替换视图）
  - `apps/macos/MagicCode/App/SettingsView.swift`、`SettingsForms.swift`、`ModelSettingsPage.swift`、`ContentSettingsPages.swift`、`TerminalSettingsPage.swift`、`AdvancedSettingsPage.swift`（Raycast 侧栏 + `NavigationStack` 单级推入；补全通用三件套「语言/外观/版本+Build」；补全 `defaultTier`/`inputMode`/`turnDuration`/`experimental.voice`/`evidencePaths` UI；收束青碧主题色，消灭多余 `.sheet`）
  - **新增** 本地化资源 `Localizable.xcstrings`（或 `zh-Hans`/`en` Strings 表）
- **验收门禁**：`bun run check:macos` 全绿，核对无 `WorkDetail` 与主窗设置切换残留，人工 UI 走查无多层弹窗套娃。

---

### 阶段 2：核心新能力全量可视化与轻量直答（方案 A）

> **边界提示**：阶段 2 扩展 `Native` 只读/轻量治理面时，**必须确保 `docs/协作机制DAG化设计约定.md` 中“不把完整多轮聊天注入 App”的边界不动摇**；若扩展 `NativeRequest` 增加轻量治理动作（`native.question.answer`、`native.goal.set/clear`、`native.collaboration.receive/abandon`），须同步更新 `packages/contracts/src/conversation/native.ts`、`native-codec.ts` 与 Swift 编解码及协议测试。

- **切片 2A（TS `Native` 协议扩展与秘文隔离）**：
  - 在 `packages/contracts/src/conversation/native.ts`、`native-codec.ts`、`packages/engine/host/src/native-projection.ts`、`native-server.ts` 暴露：会话工作图节点/边/派生 6 态/`DeliveryVerification`/节点 `nodeUsage`、`GoalObject` 与最近 `GoalVerdict`、当前挂起 `QuestionRequest`（非秘文描述）、`PlanNote`、后台命令与排队摘要。
  - 在 `NativeRequest` 增加受限轻量动作：`native.question.answer`（`secret-auth` 秘文直转当前挂起问题后立刻丢弃，不写日志不落库）、`native.goal.toggle`、`native.collaboration.resolve`（认收/放弃）。
- **切片 2B（工作台新能力主舞台渲染）**：
  - 落地工作台「工作图与成员」两区拓扑图、`expects`/`readPaths`/`writePaths`/`DeliveryVerification` 右侧 Inspector 核验卡、`/goal` 独立计时顶栏与判决轨迹 Popover、`PlanNote` 与后台命令面板；在 `StatusPanel` 哨兵行露出 `🎯 时长` 与 `图 n/m`。
- **切片 2C（方案 A 阻塞直答交互闭环与全仓验证）**：
  - 在工作台阻塞横幅与哨兵浮窗「需要你」卡片接入 `choice-input` 同意/建议提交、`secret-auth` 安全框、`/goal` 启停与交付认收，并在终端旁侧联动校验并发状态同步；执行 `bun run check:all` 与 `bun run check:macos`。

---

## 八、工程门禁与跨设备协作约定

| 改动类型 | 本地自测门禁 | 合并/验收前门禁 |
| --- | --- | --- |
| 文档修改 | `git diff --check` | 同左 |
| 切片 1A（TS 核心 + CLI） | `bun run check:commit` + `bun test --parallel apps/cli/test/run-terminal.e2e.test.ts` | `bun run check` |
| 切片 1B / 1C / 1D（macOS Swift/Xcode） | `bun run check:macos` | `bun run check` + `bun run check:macos` + 真机（Ghostty / Terminal）单 Dock 进程实测 |
| 阶段 2（跨 TS 契约与 Swift） | `bun run check:commit` | `bun run check` + `bun run check:macos` |

### 跨设备开发提醒
1. 新设备切入分支后，如未安装或依赖有变更，先执行 `bun install`。
2. `NativeWire.swift` 的字段新增/改名（尤其 `NativeProjection`、`NativeWork`）务必先读 `tests/fixtures/native-wire/*.json` 与 `packages/contracts/src/conversation/native-codec.ts`，保证编码与解码严格对称。
3. 每个切片完成即本地跑对应门禁并按 `<类型>(<范围>): <结果>` 单独提交（例：`feat(cli,host): 补齐 magic resume 前缀解析与回退新会话闭环`、`fix(macos): 对齐 0.2.0 配置契约与移除 models.default`、`feat(macos): 新增无脚本单进程终端接回与纯净复制命令`、`refactor(macos): 剥离独立设置窗口并重构三界面交互`）。
