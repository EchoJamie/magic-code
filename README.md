# Magic Code

本机软件工程智能体。Magic Engine 管理运行与记录。Magic Code 提供 macOS 工作台、终端客户端和支持 iPhone、iPad 的原生 iOS App，各端都能发起和继续对话。Mac 菜单栏可处理审批，工作台汇总跨节点收件箱、会话与定时计划。sudo 密码认证在本机终端完成。

关闭终端、收起面板或退出 App 后，Engine 中已受理的工作继续运行。终端断线时保留记录与草稿，按 `ctrl+r` 明确重连；重连与恢复都不会自动发送草稿。

## macOS App

开发目标为 macOS 26 / arm64、Xcode 与 Bun。分别构建 `magic-cli`、`magic-engine` 和 Swift App（当前版本线 `0.3.0`，内部构建号 `YYYYMMDDHHMM` 写入 `CFBundleVersion` 与 `SOFTWARE_BUILD`），运行时以原生协议号（`NATIVE_PROTOCOL = 5`）判定兼容，不再对软件构建版本号作硬绑定：

```sh
bun install
bun run build:macos              # 含完整 App 的 Release DMG
bun run build:terminal           # CLI＋Engine 安装包
bun run build:engine             # 仅 Engine 安装包
```

终端或 Engine 安装包解压后运行 `./install.sh`；App 首次打开时通过同一安装入口补齐缺少的组件。更新 App 不会自动升级已安装的 CLI 和 Engine。组件独立安装到 `~/Library/Application Support/Magic Code/components/`，`~/.local/bin/magic` 指向独立 CLI，删除 App 不影响终端与 Engine。安装时核对组件身份、主版本、内部构建号与协议（`0.3.0` + `build` / 协议 `5`），已有同版同构建同协议组件直接复用，外来文件不覆盖，Engine 升级需明确选择并先安全停止；运行时跨组件与跨节点连接统一按原生协议号判定兼容。详细路径、修复、升级和按组件卸载见 [macOS 说明](apps/apple/README.md)。

所选基础路径下的 `.magic` 共同保存配置、记录、blob、授权、日志、缓存与 Magic 用户技能；Engine 自有的 `engine.json` 保存默认目标。显式 `MAGIC_HOME` 与当前运行实例不一致会拒绝连接，切换须核实原实例无在途责任。握手和状态查询不会标读或启动执行者。App 通过伴侣协议编辑目标节点配置，本机停机时自动短调随包引擎的 `settings --home <用户目录> --stdin`；CLI 与 Engine 共用 `@magic/protocol` 配置 Schema（`config.json` 状态加载与文件锁落在 `@magic/engine`，客户端本机偏好 `preferences.json` 的读写、锁与热同步落在 `@magic/tui`）。终端内通过 `/config` 打开设置，离线配置与技能体检使用 `magic doctor`。

测试副本使用独立身份、发现目录与隔离数据目录。`bun run check:macos` 重建签名包、运行 Swift 测试及 `scripts/macos/probe.py` 打包二进制检查。默认检查不弹系统通知、不启用登录项、不安装用户命令链接。本地构建默认使用 Apple Development 签名，未经 Developer ID 公证。

## 调试模式与日志

在 Mac「设置 → 数据与诊断」中可分别设置调试模式与日志等级，默认关闭调试，日志等级为 `info`。开启调试后，工作台会话检查器的「信息」页可查看引擎提供的诊断路径。

```sh
magic --debug --log-level debug
magic --no-debug --log-level info
```

App 可执行文件同样接受这些参数。显式参数保存当前实例 `config.json` 的 `debugMode` / `logLevel`，无参数沿用保存值。调试模式不改变数据、凭据、工作区或操作权限，Release 同样支持。

日志写入所选 `.magic` 目录下的 `logs/`，设置中可复制路径或在 Finder 打开。App、管理者和执行者各写 JSONL 文件，等级为 `error / warn / info / debug / trace`。只记录结构化事件和已有标识，不复制凭据、对话或工具正文。单文件 10 MiB，目录保留目标 100 MiB，活动文件优先保留；退出排空最多等待两秒。

## 开发

- **研发规则**：分支、合并与提交见 `rules/分支维护与研发流程.md`；测试分层与门禁见 `rules/TESTING.md`；代理常驻约束见 `AGENTS.md`。
- **原生客户端设计**见 Linear [MAGIC-40](https://linear.app/echojamie/issue/MAGIC-40)，其中关联产品与架构设计、视觉与组件基线手册及交互原型。
- **`playground/`**：试跑区——给 Agent 练手的临时目录，内容不入库。

## 仓库结构

Bun workspaces 采用 **6 包 + 2 TS App + 原生客户端 + `test/faux`**：

包间只经**协议契约**交互——纯 Wire 编解码、配置 Schema 与共享值类型落在 `packages/protocol/`（`@magic/protocol`，零业务、零 I/O、零运行时依赖）。
包间依赖按 `test/scaffold.test.ts` 的单向 DAG 组织。`@magic/agent-core` 仅依赖 `@magic/protocol`。`@magic/coding` 与 `@magic/engine` 依赖 `@magic/protocol` 与 `@magic/agent-core`。`@magic/tui` 与 `@magic/engine` 共享 `@magic/protocol` 和独立的 `@magic/content` 解析器。`@magic/engine` 严禁依赖 `@magic/coding` 或 `@magic/tui`，由 `@magic/engine-app` 组合注入 `@magic/coding`。`@magic/cli` 生产面仅依赖 `@magic/protocol` 与 `@magic/tui`。`test/faux` 为非域测试替身。越界由 `bun run check:imports` 拦截。

| 包 | 职责 |
| --- | --- |
| `apps/cli` | 极薄 CLI 入口、终端重连与 `magic` 命令（生产面仅 `@magic/protocol` + `@magic/tui`） |
| `apps/engine` | `@magic/engine-app`：Engine 进程入口、`magic-engine` CLI、组件安装与 `doctor`（装配 `@magic/coding`） |
| `apps/apple` | MagicKit、macOS MagicCode 与 iOS/iPadOS MagicMobile |
| `packages/content` | `@magic/content`：Markdown AST、语法着色与词级 Diff 解析 |
| `packages/protocol` | `@magic/protocol`：跨端 Wire 编解码、配置/偏好 Schema 与共享值类型；零 I/O、零运行时依赖 |
| `packages/agent-core` | `@magic/agent-core`：通用 Agent 底座——模型适配、MCP 接入、对话循环、工具运行时、记忆笔记与协作编排 |
| `packages/coding` | `@magic/coding`：编程域扩展——文件/搜索/命令/worktree/后台工具、沙箱、权限闸门与规约材料 |
| `packages/engine` | `@magic/engine`：守护进程宿主——manager、runs、配置状态、控制面传输、记录库（`bun:sqlite` 与 `blobs/` 写权唯一）与异步装配 |
| `packages/tui` | `@magic/tui`：终端界面外壳、渲染、交互面板与本地诊断/IPC 连接 |
| `test/faux` | `@magic/faux`：**测试层 · 非域**——Faux Provider、共享测试替身与 `attachShell` 等夹具 |

仓库级研发文档：

| 路径 | 职责 |
| --- | --- |
| `rules/分支维护与研发流程.md` | 分支模型、版本线、合并与提交规则 |
| `rules/TESTING.md` | 两层测试体系、门禁与夹具规范 |
| [apps/apple/README.md](apps/apple/README.md) | 原生客户端构建、安装、交互与隔离验证 |
| `AGENTS.md` | 代理常驻约束（高频、精炼） |

## 常用命令

```sh
bun install                     # 装依赖（prepare 顺带配置 git 钩子）

# 产品路径
magic                           # 连接选定 Engine，打开交互界面
magic doctor                    # 离线只读检查配置、工作区、规约、技能与外部工具状态（支持 --workspace / --json）
magic cluster                   # 打开引擎集群互联管理视图（支持 --home / --parent）
magic engine status|start|stop  # 查询、启动或明确停止 Engine
magic -h                        # 显示帮助（也可用 magic --help 或 magic help）
magic resume <id>               # 只读接回已有会话（id 见 /resume），明确输入后继续
magic --model <选择>            # cantrip / spell / arcane

# 开发（两层测试体系 + 层外 harness）
bun run check:commit            # 提交门禁：typecheck + check:imports + test:fast
bun run check                   # 合并回归：typecheck + check:imports + test（层 1 + 层 2）
bun run check:macos             # macOS 签名包、MagicKit、App 测试与组件探针
bun run check:ios               # iPhone 与 iPad 模拟器构建和测试
bun run check:all               # check + check:macos + check:ios
bun run typecheck
bun run test:fast               # 层 1：纯逻辑、契约、组件与廉价隔离 I/O（< 5s）
bun run test:system             # 层 2：包/应用级真实 OS 边界（子进程、Socket、HTTP、PTY）
bun run test:e2e                # 层 2：黄金端到端全链路（<= 15 场景）
bun run test:harness            # 层外：测试替身与驱动设施自测（不进默认 test / check）
bun run test                    # 层 1 + 层 2 全部产品回归（fast + system + e2e）

# 界面验收（研发设施，不是产品命令）
bun run ui --help               # 它是什么、四条子命令怎么跑
bun run ui script <步骤文件>    # **要有一段自己的交互、想看屏** ⇒ 这条
```

### 测试与辅助脚本

新增、修改或清理测试前，参照 [测试开发指南](rules/TESTING.md)：按行为选择两层归属，区分快速提交门禁与完整回归，复用 `@magic/faux` 等夹具，并同步维护辅助脚本与产物清理。TypeScript 测试位于 `packages/*/test/`、`apps/*/test/` 与 `test/`，原生测试位于 `apps/apple/MagicKit/Tests/`、`apps/apple/MagicCodeTests/` 与 `apps/apple/MagicMobileTests/`。人工检查位于 `apps/cli/scripts/verify/` 与 `packages/tui/scripts/verify/`，性能测量位于 `apps/cli/scripts/bench-*.ts`。

### 界面验收工具（`bun run ui`）

当前终端验收暂只保留 **200 列 × 40 行（优先）** 与 **100 列 × 40 行（辅助）**。其他尺寸的专项测试与验收规格撤销；历史证据保留当时实际尺寸，不改写成新规格。生产布局必须依据运行时实际终端尺寸与内容占位计算，不得绑定验收列宽、行数，不得为特定规格新增分支、固定空间预算或专用功能。测试优先复用默认尺寸或共享规格，避免散落重复常量。

**要验证界面长什么样，先用它。** 它起**真 `cli.ts`**（真装配 → 真外壳 → 真模型适配链）、
按键**经真 PTY** 送进去、屏上的字**从写出的字节里读**（`@xterm/headless`）——模型那头是
环回夹具（合成假 key，一个付费请求都不发），每一次运行一套隔离的 HOME / 库 / 工作区。

**四条子命令，要哪半取哪半**：

| 命令 | 给什么 |
| --- | --- |
| `bun run ui list` | 内置场景的名字 |
| `bun run ui run <场景>` | **判据**：开发写的那套断言过没过 |
| `bun run ui run <场景> --frames` | **帧**：同一趟故事，**一条判据都不判**——每个该判的地方取一帧、记下此刻的读数 |
| `bun run ui script <步骤文件>` | **一段你自己的交互**：一条命令跑完、自己收尾、帧与读数落盘 |
| `bun run ui serve` | 常驻控制进程（stdin/stdout 逐行 JSON），跨多次调用操作同一个实例 |

**「要跑一段自己写的看看屏」＝写一个步骤文件**（`ui script`；`--help` 里有可照抄的例子，
`apps/cli/test/ui/example-steps.json` 是一份能直接跑的）。步骤文件就是一段 JSON，
每一步**就是 `serve` 认的那条命令**（`start` / `send` / `key` / `resize` / `wait` / `capture` /
`quit` / `close`）；**别在外面拿 bash ＋ FIFO 把 `serve` 包起来**——那条路已经开在这儿了。

**看帧是四项**：布局 · 文案语义 · 层级 · 通读。**「判据过了」不等于「看得过去」。**

**位置**：入口 `apps/cli/scripts/ui.ts`；驱动与产物那一侧 `apps/cli/test/ui/`；
每次运行的现场（`run.json` · `steps.ndjson` · `raw.bin` · `frames/` · `viewer.html`）
落在 `.ui-runs/`（已忽略入库）。

### 换模型

**开局**——`--model cantrip|spell|arcane` 选择已配置档位，缺省使用配置中的 `defaultTier`（默认 `cantrip`）。

**工作中**——`/model` 分别显示当前开局默认档位（`defaultTier`）、三档模型映射 Cantrip / Spell / Arcane、当前对象的模型选择和独立思考等级。实际供应商与型号只在映射编辑层选择。首次接入时按配置向导设置档位映射；日后修改各项互不连改，保存配置不切换已有 Agent。

配置示例（密钥也可来自 `MAGIC_DEEPSEEK_API_KEY`）：

```json
{
  "providers": { "deepseek": { "vendor": "deepseek" } },
  "defaultTier": "cantrip",
  "models": {
    "cantrip": { "provider": "deepseek", "model": "deepseek-chat" },
    "spell": { "provider": "deepseek", "model": "deepseek-reasoner" },
    "arcane": { "provider": "deepseek", "model": "deepseek-reasoner" }
  }
}
```

执行选择只接受小写标识（`cantrip` / `spell` / `arcane`）；`--provider` 与原始型号均拒绝。思考偏好仅归 Agent/角色选择，型号覆盖不再保存 `reasoning` 默认。型号的容量/能力覆盖位于 `providers.<连接>.modelOverrides.<型号>`。网页提炼与压缩独立使用 Cantrip，关闭思考且无工具；失败保留原始记录并报告实际原因。

模型规格按用户覆盖、供应商接口、Models.dev 的次序逐项取值；渠道与精确型号均须匹配，缺项保持未知。Models.dev 资料保存在当前 Magic 基础路径的 `cache/models.dev.json`，有效期 1 小时，使用时从文件解析并按需更新；设置页和 `/model` 的刷新入口可立即更新资料。刷新失败保留旧缓存，目录中的型号不会自动加入供应商列表。

**自定义渠道的型号名对不上公共目录时**（渠道常把 model 改成自己的写法）：在「型号规格与覆盖」里按名字检索 Models.dev（终端 `/model` 的编辑页也有同一入口），把它给出的规格 / 能力 / 思考填进**该型号的用户覆盖**。调用时发的仍是这条连接上的原始型号，检索只读本地那份资料、不改配置；抄进来的值逐项可改，保存后才生效。

换档在下一请求生效，在途使用原组合；等待或接回的成员保留已解析的组合。失败保留选择与上下文，组合改变不盲目继承旧思考设置。状态行可显示当前档位与模型信息，容量来自实际模型。
不认得的斜杠文字**不抢**——`/usr/bin 里有什么` 这类人话照旧发给模型。

### 会话管理与接回

空手打开终端不创建会话，首条交代提交后才保存记录。`magic resume <id>` 接回普通会话；不存在的身份明确报错，已归档会话必须先在 App 或 `/resume` 中手动恢复。

Mac App 常驻菜单栏。点「打开工作台」或按 ⌘0（数字零）打开工作台，默认进入收件箱。按 ⌘2 切到会话页，按项目查找会话、查看历史、改名或批量归档与恢复。按 ⌘N 新建会话，可直接在工作台输入和回复。要在终端继续，选中会话后按 ⌘O（字母 O），按首选终端设置接回或复制命令。

按 ⌘, 打开独立设置窗口。双击工作台或设置窗口的顶栏空白处可放大到当前屏幕的可用区域，再次双击恢复原大小和位置，全程留在当前桌面。

`/resume` 保留当前草稿，在临时选择器中管理会话：

| 操作 | 行为 |
| --- | --- |
| 输入、↑／↓ | 名称搜索、移动选择 |
| Tab | 全部／当前工作区 |
| Shift+Tab | 普通／已归档 |
| Enter | 普通会话接回；已归档会话只读历史 |
| Ctrl+G | 查看记录、普通会话改名、具备资格时归档或恢复 |
| Esc | 返回上一层，保留草稿和阅读位置 |

归档仅在整件工作已结束执行且资源状态已确认时可用；协作成员跟随入口会话。归档不删除内容、不停止任务，也不表示目标完成。已打开的终端被归档后进入只读，原草稿与引用保留；明确恢复后原稿可编辑，另按发送才提交。改名和整理不改变最近内容活动时间。

Mac 上没有对应 TUI 连接且工作需要用户处理时，系统通知展示会话与实际内容，同一会话更新同一通知。点通知可定位到对应会话、计划或战报。在前台打开会话详情会确认相应提醒已读，不会批准请求。离线期间积累的提醒不会在重开 App 时补发横幅。

记录库按实际结构初始化，自动补齐新增字段与表，保留已有记录，不以 schema 版本号阻止打开。无法安全补齐的结构会报错，不删除或重建用户记录；开发验证使用隔离数据库。

### 外部工具（MCP）

Magic 支持连接**你自己配置**的本地 stdio 与远端 Streamable HTTP MCP 服务器，把它们的工具交给模型用。在 `~/.magic/config.json`
里加一段 `mcp`：

```json
{
  "mcp": {
    "servers": {
      "files": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        "env": { "TOKEN": "…" }
      },
      "remote": {
        "url": "https://example.com/mcp",
        "headers": { "Authorization": "Bearer …" }
      }
    }
  }
}
```

- **只有这里写了才连**——工作区里出现 `.mcp.json` 等配置文件不算授权，Magic 不会照着它去拉起进程或发起连接。
- 服务器名就是它的身份：工具在模型那边叫 **`mcp__服务器__工具`**，在屏上显示为 **`服务器 / 工具`**，两个服务器有同名工具也分得清。
- **默认放行与失败边界**：按当前 `0.3.0` 默认放行策略，外部工具经权限闸门自动放行并直接执行，不再逐次弹出审批卡；同时工具定义仍不采信服务器自报的「只读 / 幂等」`annotations`，已发出且结果未知的调用绝不自动重放。
- **连接与失败语义**：尚未建连或已断开时直接报「未发出（远端不会执行）」；超时或发送后连接断了时说「未收到结果，远端可能已执行」，**不自动重放**（仅 Streamable HTTP 会话路由层返回 `404` 拒收、业务未执行且工具定义未变更时透明重握手重发一次）；中断只报已停止等待并发出取消请求，**不声称远端撤销**。
- 退出、移除配置或空闲回收时 Magic 收掉**自己拉起的** stdio 子进程，并为正常退出的 Streamable HTTP 会话发送终止请求（`DELETE`）——你自己起的服务不受影响。
- Engine 主进程统一托管并跨会话共享已配置的 MCP 服务（`stdio` 工作目录固定为 `<magicBase>`；启动及热加载时自动连接发现，空闲后回收底层连接/子进程并保留目录、下次调用按需唤醒）；断流、会话过期（HTTP 404）、子进程退出与启动期离线服务自动恢复/发现，无需手动重连。`/mcp` 与 macOS 设置页只读展示状态与报错；`magic doctor` 保持离线，不连接外部服务器。

`env` 与 `headers` 里的凭据只传给对应子进程或 HTTP 请求——不进日志、不进记录、不上目录屏、不进模型请求。需要交互式 OAuth 登录的服务器本版暂不支持（HTTP 401/403 会提示将凭据写入配置的 `headers`）。

## 质量闸与守护

- **规则入口**：提交、合并与版本线见 `rules/分支维护与研发流程.md`；两层测试分层、夹具与门禁细则见 `rules/TESTING.md`。
- **提交门禁**：`.githooks/pre-commit` 执行 `check:commit`（typecheck + `check:imports` + `test:fast`），校验对象是暂存内容；经 `bun install` 的 prepare 装配 `core.hooksPath`。
- **合并门禁**：`bun run check` 跑 typecheck、`check:imports` 与层 1 + 层 2 全部 TS 测试（`test`）；原生与打包改动按平台加 `bun run check:macos` 或 `bun run check:ios`，共享协议和 MagicKit 改动两项都跑；发布前 `bun run check:all`（发布仅在用户明确要求时）。
- **架构与测试红线**：`bun run check:imports` 调用 `test/scaffold.test.ts`，守护 6 包 + 2 TS App + `test/faux` 单向 DAG、`@magic/protocol` 零业务/零 I/O/零运行依赖、`bun:sqlite` 与 `blobs/` 写权归属 `packages/engine/src/data/`、两层测试红线（禁 `*.integration.test.*` 与双后缀、层 1 禁真实子进程/网络/PTY/`Bun.sleep`、层 2 E2E 总场景 `<= 15`），并比对 MagicKit 生成协议和 macOS 终端状态样例，核对 `.bin/magic` 与 Bun 版本一致性。
- **覆盖范围**：仓库级守护在 `test/`，包级测试在 `packages/*/test/` 与 `apps/*/test/`；`playground/` 是试跑区，不参与（见 `bunfig.toml`）。

> 建仓：2026-09-16（规划侧）。
