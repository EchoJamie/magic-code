# 内置工具、权限边界与终端命令手册

## 1. 17 个内置工具总览

协调者／普通会话拥有全部 **17 个**内置工具；当 `config.json` 未配置 `web` 时，`web_search` 与 `web_fetch` 不注册（共 **15 个**）。多智能体协同中，`agent`、`background` 与 `schedule` 仅归主会话／协调者。

### 文件、搜索与命令执行（7 个）

| 工具 | 用途与关键参数 | 说明 |
| --- | --- | --- |
| `exec` | 执行 shell 命令：`command`、`description`（<=50 字）、`timeoutMs`（默认 `120000` 毫秒；`null` 为无限等待）、`background`（布尔，仅协调者可用后台执行） | 前台超时未结束或运行期间收到插入式消息（`Tab` / `insert: true`，宽限窗首次 `1.5s`、同批已让出后 `250ms`，按工具启动时刻起算）时，非破坏性转入会话后台（`bg-N`）并返回 `id` 与输出文件路径（含 `timeoutMs: null`，不杀进程、不截断兄弟工具）；长驻服务设 `background: true` 且不加 `nohup`/`&`；`timeoutMs` 与 `background` 不可同时传入 |
| `read` | 按行读取文件：`path`、`from`（起始行，1 起）、`lines`（行数） | 支持工作区外路径、后台输出日志及自身工作笔记 |
| `write` | 新建或整写文件：`path`、`content` | 覆盖写入，不自动创建上级目录 |
| `edit` | 精确串替换：`path` + `{ old, new }` **或** `{ edits: [{ old, new }, ...] }` | 两形二选一不可混用；每处 `old` 必须唯一匹配；`edits` 在内存中按序原子应用，任一失配则整体回滚（文件读取上限 `1 MiB`） |
| `grep` | 按 JS 正则搜文本：`pattern`、`path?`、`include?`（glob 过滤）、`context?`（上下文行数） | 返回 `路径:行号: 原文`；上限 `200` 条命中 / `64 KiB` |
| `glob` | 按文件名 glob 匹配：`pattern`（如 `**/*.ts`）、`path?` | 仅列文件，不列目录 |
| `ls` | 列目录：`path?` | 目录带尾斜杠，文件带字节数 |

### 网页查询与搜索（2 个，需配置 `web.provider`）

| 工具 | 用途与关键参数 | 说明 |
| --- | --- | --- |
| `web_search` | 联网搜索摘要：`query`（1–128 字符） | 返回标题、URL、日期与摘要（非原文），**不依赖 `cantrip`**；运行期间收到插入式消息且超过宽限窗（`1.5s` / `250ms`）时无损脱钩转入统一后台，不取消在途请求 |
| `web_fetch` | 代读网页并按问题提炼：`url`、`prompt` | 缓存原始 Markdown 15 分钟并由 `cantrip` 提炼答案；**未配置 `models.cantrip` 时会阻断执行**；运行期间收到插入式消息且超过宽限窗（`1.5s` / `250ms`）时无损脱钩转入统一后台，不取消在途抓取与提炼 |

### 技能、计划与历史（3 个）

| 工具 | 用途与关键参数 | 说明 |
| --- | --- | --- |
| `skill` | 读取技能：`name`、`relative?` | 仅传 `name` 读主文（`disable-model-invocation: true` 时拒绝）；带 `relative` 读技能目录内相对路径文件 |
| `plan` | 单会话瞬态计划：`action?: "read" \| "update"`、`goal?`、`steps?`、`notes?` | 传 `{}` 或 `action: "read"` 读取；传 `steps` 整体替换步骤；收尾清空步骤不影响工作笔记 `MEMORY.md` |
| `history_read` | 回查会话原始记录：`before?` **或** `entry?` + `offset?` | 用于上下文压缩后核对早先用户输入、工具调用与实际结果 |

### 协作、后台、工作树与定时任务（5 个）

| 工具 | 权限边界 | 动作与关键参数 |
| --- | --- | --- |
| `agent` | 仅协调者 | `action: "spawn" \| "status" \| "model" \| "stop"`：`spawn`（`name`, `brief`, `role?`, `workspace?: "inherit"\|"worktree"`, `model?`, `readonly?`, `taskId?`）自动发 `@name brief` 上板，省略 `model` 时按 `role.model` → 协调者当前实际模型继承，也可显式传 `cantrip`/`spell`/`arcane`；`status` 查名册/游标/worktree/`last_error`；`model` 为 `waiting` 成员原位切换模型保留上下文；`stop` 停止指定或全部运行中 Worker（不隐式删除未合入 worktree） |
| `board` | 全员可读发；`tasks` 写仅限协调者 | `action: "post" \| "read" \| "tasks"`：`post`（`content` 支持 `@name`/`@coordinator`/`@all` 唤醒与 `#seq` 引用）；`read`（`since?` 增量读取并附带任务快照）；`tasks`（`op: "create" \| "update" \| "clear"`, `tasks` / `task` 维护轻量无审批 DAG） |
| `background` | 仅协调者 | `action: "wait" \| "stop"`：`wait` 传入 `ids` 非空去重数组让出当前轮次直到任一目标变化；`stop` 传入 `id` 停止本会话后台命令或脱钩的后台工具任务（`exec` / `web_fetch` / `web_search` / `mcp__*` 统一使用 `bg-N` 编号、`/ps` 面板与完成通知） |
| `worktree` | 协调者全动作；Worker 仅 `list` | **始终静态注册**（非 Git 目录或多仓父目录亦可调用）。`action: "list" \| "create" \| "switch" \| "leave" \| "remove"`，按动作搭配 `repo?`、`branch?`、`base?`、`alias?`、`createBranch?`、`target?`、`force?`、`forceExternal?` |
| `schedule` | 仅主会话／协调者；无人值守定时会话内只读 | 受控单工具定时任务委派：`action: "list" \| "inspect" \| "create" \| "update" \| "pause" \| "resume" \| "delete"`，搭配 `id?`、`title?`、`workspace?`、`prompt?`、`trigger?`（`once` / `interval` / `cron` + IANA 时区）、`model?`（`{ choice?, reasoning? }`）。`list`/`inspect` 只读；写操作须由用户在终端或原生客户端的确认卡上核对标题、工作区、模型、频率、下次触发时间及任务内容并批准后才生效。`create` 省略 `model` 时自动继承调用方主会话当前模型并在确认卡上标出（批准后持久化到该任务），`update` 省略 `model` 保留原模型；经直接命令或原生客户端界面创建且未指定 `model` 时存空，每次触发按全局 `defaultTier`（兜底 `spell` → 首个已配置档位）解析，实际生效的模型审计信息写入运行记录（`schedule_runs`）。关闭终端后可在伴侣或接回的会话中继续确认，取消不产生变更；定时触发的无人值守会话内禁止写操作（防递归自调度），且交互式鉴权（如 `sudo` 密码）快速失败并写入收件箱报告 |

## 2. 权限与安全策略（默认放行 + 硬禁止清单）

- **默认放行**：未被禁止清单命中的工具调用与命令直接执行，不再逐次弹出审批确认。
- **删除族硬拒绝 → 改用 `trash`**：`rm`、`rmdir`、`unlink`、`shred`、`srm`（含经 `env`/`command`/`sudo` 等包装调用）以及 `find` 的 `-delete` 或 `-exec`/`-execdir`/`-ok` 调用上述删除命令会被直接拦截，提示改用可恢复的 `trash`（只读 `find ... -exec grep` 等正常放行）。
- **`su` 硬拒绝**：禁止交互式 `su` 切换用户；需以其他用户执行单条命令时使用单行 `sudo -u <用户> <命令>`。
- **`sudo` 单行短命令约束**：
  - 只接受整条命令以 `sudo` 开头的**单行简单命令**；禁止换行、`;`/`&&`/`||`/`|` 多段拼接、here-doc（`<<`）、命令/变量替换（`$(...)`/`...`/`${...}`）、包裹 shell（`sh -c` / `bash -c`）、解释器或脚本，以及 `-S`/`-A`/`-n`/`-v`/`-k`/`-i`/`-s`/`-e`/`-l`/`-b` 等保留旗标。
  - 密码由终端专用密码提示框输入，不进入模型上下文或日志；认证通过后通过一次性 `SUDO_ASKPASS` 环境以 `sudo -A` 执行（密码仅读取一次，结束后自动清理）。
- **未拦截的不可逆操作由智能体自律把关**：`mv`、文件覆盖重定向、`sed -i`、`chmod`/`chown`、`git reset --hard`/`clean -fd`/`push --force`、工作区外写入及外发操作会直接执行；执行前应主动评估可逆性并在高风险时先与用户确认。

## 3. 22 个终端内置斜杠命令

| 命令 | 作用与用法 |
| --- | --- |
| `/btw [问题]` | 并行只读旁路快问（仅在已落定的未归档活跃会话中开放；空白未开始窗口与已归档会话自动隐藏入口）：<br>- **零打断、退出即焚**：主任务忙碌（流式输出或工具执行）期间随时切入独立备用屏视窗，复用当前会话活跃模型与上下文缓存前缀并行作答；零工具调用权限、不写入主会话历史或数据库，关闭视窗即销毁内存分支。<br>- **多轮追问与材料引用**：支持在同一旁路视窗内连续多轮追问；首问与追问均支持 `@` 引用工作区文件/目录/历史会话、`/技能名` 引用技能及 `Ctrl+V` 粘贴剪贴板图片（纯内存展开）。<br>- **双焦点交互**：浏览焦点支持 `↑↓/jk` 与 `PgUp/PgDn` 滚动、`[/]` 轮次跳转、`/` + `n/N` 搜索、`y/Y` 复制最新或全部问答 Markdown、`Enter/i` 进入追问、`Esc` 先停在途生成再退出（`q` 直接退出）；编辑焦点支持多行输入（`Shift+Enter` 换行与多行粘贴）及顶栏实时主任务状态胶囊（主任务等待确认时亮起提醒）。 |
| `/goal` | 外部目标监工：<br>- `/goal <目标>`：设置目标；会话处于 `Ready` 空闲态时**立即自动启动执行**，已在 `running` 时热更新目标不打断当前轮。<br>- `/goal pause`：仅暂停外层监工与计时，**绝不中止或影响正在运行的当前轮**。<br>- `/goal`（无参数）：无目标时显示用法提示；`paused` 状态时恢复监工与计时（空闲则立即提交续跑输入）；运行中/已完成时展示当前目标与真实耗时。<br>- `/goal stop`：解除外层监工并清除轨迹，**绝不中止或影响正在运行的当前轮**。<br>- **真实墙钟计时**：从开启起持续累计实际墙钟时间（**包含 `needs-you` 等待期间**），仅在 `/goal pause` 冻结、在 `done` 或 `/goal stop` 停表，重启 Engine 后保留，显示于状态条与 macOS App。 |
| `/schedule` | 打开定时任务与收件箱双视图面板（纯控制面，零模型 token）：<br>- **收件箱视图（默认落地）**：展示 `unread` 报告（按 `f` 切换至 `archived`），含标题、触发时间、结果、实际运行模型与摘要；`Enter` 只读打开对应会话查看完整历史（不污染 `/resume`；发送首条回复后自动晋升为普通会话），`m` 归档／标为未读。<br>- **定时任务视图（`Tab` / `Shift+Tab` 切换）**：列出全部任务（标题、工作区、模型配置、频率、下次触发时间、状态 `active`/`paused`/`completed`/`faulted`）；`p` 暂停／恢复、`r` 立即执行、`d` 确认删除、`Enter` 查看该任务运行历史。 |
| `/memory` | `/memory` 只读查看当前会话 `MEMORY.md` 工作笔记、主题文件与引用（支持插入 `@纠正[...]` 到草稿）；`/memory tidy [重点]` 请求整理工作笔记。`MEMORY.md` 跨 `/compact` 持久保留 |
| `/compact [重点]` | 压缩当前会话上下文（使用 `cantrip` 关闭思考）；已有压缩状态时单独输入 `/compact` 可查看压缩列表 |
| `/ps` | 打开协作浮层，按 `Tab` / `Shift+Tab` 在「协作」「看板」「后台」三页间切换（无协作时收敛为「协作」「后台」） |
| `/wt [leave]` | `/wt` 查看当前项目仓库与 worktree 状态；`/wt leave` 退出当前挂载的 worktree 回到主工作区（保留目录） |
| `/model [子命令]` | 切换模型档位（`Cantrip`/`Spell`/`Arcane`）；支持 `/model connect`、`/model manage`、`/model refresh [连接]` |
| `/effort [参数]` | 设置当前会话或选中成员的思考等级（`default` / `off` / 档位 / token 预算） |
| `/skills [关键词]` | 浏览或筛选可用技能，选中后插入草稿 |
| `/mcp [服务器]` | 只读查看 Engine 托管的 MCP 服务器与工具状态（自动管理连接，无需手动重连） |
| `/web` | 选择网页查询与搜索使用的 DeepSeek 官方连接 |
| `/config` | 打开设置面板（模型与连接、外部工具、网页服务、状态行、动效图标、本轮耗时口径、输入方式、数据目录与工作区根、主题、明暗、实验性语音输入）。语音行按 Space 开关，按 Enter 配置系统端侧或 OpenAI 兼容转写服务 |
| `/cluster [子命令]` | 管理引擎集群互联（`status`/`enable`/`disable`/`port`/`export`/`add`/`edit`/`pause`/`resume`/`remove`/`reconnect`/`reset-pairing`） |
| `/target [节点\|local] [路径]` | 查看或切换工作节点与工作区（`/target status` 查当前目标；`/target local` 回本机） |
| `/resume` | 浏览/搜索普通与已归档会话（`Tab` 切工作区，`Shift+Tab` 切普通/归档，`Ctrl+G` 管理） |
| `/rename <名称>` | 修改当前会话名称 |
| `/clear` | 新建空会话并清屏（保留历史记录） |
| `/connect` | 重连当前会话并刷新状态（保留输入草稿） |
| `/status` | 只读查看当前会话名、ID、工作区与最近一次压缩 |
| `/exit` | 退出终端界面（后台/运行中任务给出三选处理方式） |
| `/help` | 在记录区打印命令列表、参数用法与快捷键说明 |

### 常用终端快捷键与 CLI 入口

- **快捷键**：`Enter` 发送 · `Shift+Enter` 换行 · `Alt+Enter`（macOS `Option+Enter`）以另一输入方式提交（排队／插队互切） · `Tab` 补全／忙时插入 · `Esc` 返回/停止当前运行并保留草稿 · `Ctrl+R` 重连 · `Ctrl+O` 查看记录 · `Ctrl+T` 展开/收起计划 · `Ctrl+P`/`Ctrl+N` 召回历史输入 · `Ctrl+C` 工作中选停止/转后台/退出，空闲 1 秒内连按两次退出界面。
- **CLI 命令**：`magic` · `magic resume <id>` · `magic cluster` · `magic engine status|start|stop` · `magic --model <cantrip|spell|arcane>` · `magic --node <节点> --workspace <路径>` · `magic doctor` · `magic insights overview|trace|entry` · `magic --debug|--no-debug --log-level <level>`。
