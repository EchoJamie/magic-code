# Magic Code

本机软件工程智能体。Magic Engine 管理运行与记录；macOS App 提供状态栏、会话管理与通知阅读，TUI 负责交代、对话与交互确认（提问、sudo 认证与协作定夺）。

关闭终端、收起面板或退出 App 后，Engine 中已受理的工作继续运行。终端断线时保留记录与草稿，按 `ctrl+r` 明确重连；重连与恢复都不会自动发送草稿。

## macOS App

开发目标为 macOS 26 / arm64、Xcode 与 Bun。分别构建 `magic-cli`、`magic-engine` 和 Swift App（当前版本线 `0.2.0`），运行时以原生协议号（`NATIVE_PROTOCOL = 4`）判定兼容，不再对软件构建版本号作硬绑定：

```sh
bun install
bun run build:macos              # App 完整包与 Release DMG
bun run build:terminal           # CLI＋Engine 安装包
bun run build:engine             # 仅 Engine 安装包
```

终端或 Engine 安装包解压后运行 `./install.sh`；App 完整安装在首次打开时通过同一安装入口补齐 CLI 与 Engine。组件独立安装到 `~/Library/Application Support/Magic Code/components/`，`~/.local/bin/magic` 指向独立 CLI，删除 App 不影响终端与 Engine。安装时核对组件身份、版本与协议（`0.2.0` / 协议 `4`），已有同版同协议组件直接复用，外来文件不覆盖，Engine 升级需明确选择并先安全停止；运行时跨组件与跨节点连接统一按原生协议号判定兼容。详细路径、修复、升级和按组件卸载见 [macOS 说明](apps/macos/README.md)。

所选基础路径下的 `.magic` 共同保存配置、记录、blob、授权、日志、缓存与 Magic 用户技能；Engine 自有的 `engine.json` 保存默认目标。显式 `MAGIC_HOME` 与当前运行实例不一致会拒绝连接，切换须核实原实例无在途责任。握手、状态汇总与历史查看均不标读、不起执行者。App 原生直接读写配置；CLI 与 Engine 共用 `@magic/config`。`magic --settings` 可在 Engine 未安装或停止时打开本地设置。

测试副本使用独立 bundle 身份、发现目录与隔离数据目录，不进入用户实例。`bun run check` 执行类型检查、导入分层检查与全部 TS 测试；`bun run check:macos` 重建签名包、运行 Swift 测试及编译组件的隔离模型／工具检查；`bun run check:all` 执行两侧检查。默认检查不弹系统通知、不启用登录项、不安装用户命令链接。构建使用 Apple Development 签名；Developer ID 公证发行是另一个交付边界。

## 调试模式与日志

设置 → 高级 → 诊断与系统集成可调整调试开关和日志等级，保存后立即应用于当前 App、管理者和在途执行者。两项独立：调试默认关闭，日志默认 `info`；开启调试显示可找回的独立工作窗口，关闭窗口不关闭调试模式。

```sh
magic --debug --log-level debug
magic --no-debug --log-level info
```

App 可执行文件同样接受这些参数。显式参数保存当前实例 `config.json` 的 `debugMode` / `logLevel`，无参数沿用保存值；与 `--check` 不能组合。调试模式不改变数据、凭据、工作区或操作权限，Release 同样支持。

日志写入所选 `.magic` 目录下的 `logs/`，设置中可复制路径或在 Finder 打开。App、管理者和执行者各写 JSONL 文件，等级为 `error / warn / info / debug / trace`。只记录结构化事件和已有标识，不复制凭据、对话或工具正文。单文件 10 MiB，目录保留目标 100 MiB，活动文件优先保留；退出排空最多等待两秒。

## 开发

- **研发规则**：分支、合并与提交见 `rules/分支维护与研发流程.md`；测试分层与门禁见 `rules/TESTING.md`；代理常驻约束见 `AGENTS.md`。
- **规划材料**（外部）：Obsidian「Magic」工作区 · `Magic Code/`——`进度跟踪/当前基线.md`（代码基线与已知缺口）· `进度跟踪/需求设计.base`（在途视图）· `需求设计/`（U/D 正文）· `现状/latest/`（按功能维护的当前行为）。
- **工作分解**：单元 · 契约 · 并行切分 · 集成顺序——开发以此为基准。
- **`playground/`**：试跑区——给 Agent 练手的临时目录，内容不入库。

## 仓库结构

Bun workspaces 分包：应用入口、装配层、引擎宿主、客户端、运行时域与测试层。

包间只经**契约**交互——共享语言、跨域端口与 wire 编解码落在 `packages/contracts/`。
依赖方向按 `test/scaffold.test.ts` 的包表：域包 → contracts；外壳 → contracts；应用层与装配根按包表跨域；`faux` 只依赖 contracts。越界由 `bun run check:imports` 拦截。

| 包 | 职责 |
| --- | --- |
| `apps/cli` | CLI 入口、TUI 接线、设置与脚本 |
| `apps/engine` | Engine 进程入口与组件安装 |
| `apps/macos` | SwiftUI/AppKit 客户端、状态栏、通知、Terminal 与设置 |
| `packages/assembly` | 装配根——会话链、模型配置、后台会话与协作边界 |
| `packages/contracts` | 共享语言、跨域端口与原生 wire 编解码；零运行时依赖 |
| `packages/client/shell` | TUI 外壳与各显示板；只认契约 |
| `packages/client/transport` | 控制面传输与 hub |
| `packages/client/local-capabilities` | 客户端本地能力（剪贴板等） |
| `packages/engine/data` | 记录与数据服务——库、schema、ledger、runs（**写权唯一**） |
| `packages/engine/host` | Engine 宿主——manager、run-store、设置、观察与 native server |
| `packages/engine/state` | 配置状态——修订、订阅、锁、指纹与原子保存 |
| `packages/runtime/conversation` | 对话域——主循环、上下文、提示词与整理 |
| `packages/runtime/model` | 模型域——供应商适配、协议与 Models.dev |
| `packages/runtime/resources` | 执行域——沙箱、工作区、后台命令与规约来源 |
| `packages/runtime/tools` | 工具域——机制、注册、分发与权限闸门 |
| `packages/runtime/mcp` | MCP 接入与工具桥 |
| `test/faux` | **测试层 · 非域**——Faux Provider ＋ 共享测试替身 |

仓库级研发文档：

| 路径 | 职责 |
| --- | --- |
| `rules/分支维护与研发流程.md` | 分支模型、版本线、合并与提交规则 |
| `rules/TESTING.md` | 测试分层、门禁与夹具规范 |
| `AGENTS.md` | 代理常驻约束（高频、精炼） |

## 常用命令

```sh
bun install                     # 装依赖（prepare 顺带配置 git 钩子）

# 产品路径
magic                           # 连接选定 Engine，打开交互界面
magic --settings                # 只打开本地设置，不启动 Engine
magic engine status|start|stop   # 查询、启动或明确停止 Engine
magic -h                        # 显示帮助（也可用 magic --help 或 magic help）
magic resume <id>            # 只读接回已有会话（id 见 /resume），明确输入后继续
magic --model <选择>             # default / cantrip / spell / arcane

# 下面两条不是日常用法
magic --check                   # 离线只读检查配置与路径，不启动 App、模型或工具
magic --script <文件>           # 连接同一 Engine 跑脚本，打印事件轨迹（JSONL）与摘要

# 开发
bun run check:commit            # 提交门禁：typecheck + 快速回归
bun run check                   # 合并回归：typecheck + 全部 TS 测试
bun run typecheck
bun run test:fast               # 纯逻辑、契约、组件与廉价隔离 I/O
bun run test:integration        # 真实进程、协议与生命周期
bun run test:e2e                # 真实 CLI / Engine / PTY 全链路
bun run test                    # 全部 TS 测试

# 界面验收（研发设施，不是产品命令）
bun run ui --help               # 它是什么、四条子命令怎么跑
bun run ui script <步骤文件>     # **要有一段自己的交互、想看屏** ⇒ 这条
```

### 测试与辅助脚本

新增、修改或清理测试前，参照 [测试开发指南](rules/TESTING.md)：按行为选择测试层级，区分快速提交门禁与完整回归，复用夹具，并同步维护辅助脚本与产物清理。自动测试位于 `packages/**/test/` 与 `apps/*/test/`，人工检查位于 `apps/cli/scripts/verify/`，性能测量位于 `apps/cli/scripts/bench-*.ts`。

### 界面验收工具（`bun run ui`）

当前终端验收暂只保留 **200 列 × 40 行（优先）** 与 **100 列 × 40 行（辅助）**。其他尺寸的专项测试与验收规格撤销；历史证据保留当时实际尺寸，不改写成新规格。生产布局必须依据运行时实际终端尺寸与内容占位计算，不得绑定验收列宽、行数，不得为特定规格新增分支、固定空间预算或专用功能。测试优先复用默认尺寸或共享规格，避免散落重复常量。

**要验证界面长什么样，先用它。** 它起**真 `cli.ts`**（真装配 → 真外壳 → 真模型适配链）、
按键**经真 PTY** 送进去、屏上的字**从写出的字节里读**（`@xterm/headless`）——模型那头是
环回夹具（合成假 key，一个付费请求都不发），每一次运行一套隔离的 HOME / 库 / 工作区。

**四条子命令，§要哪半取哪半**：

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

### 换模型（阶段 2）

**开局**——`--model default|cantrip|spell|arcane` 选择已配置来源，缺省使用 Default。

**工作中**——`/model` 分别显示默认模型 Default、模型档位 Cantrip / Spell / Arcane、当前对象的模型选择和独立思考等级。实际供应商与型号只在映射编辑层选择。首次“使用此模型开始”设置 Default 并填充尚未配置的三档；日后修改各项互不连改，保存配置不切换已有 Agent。

配置示例（密钥也可来自 `MAGIC_DEEPSEEK_API_KEY`）：

```json
{
  "providers": { "deepseek": { "vendor": "deepseek" } },
  "models": {
    "default": { "provider": "deepseek", "model": "deepseek-chat" },
    "cantrip": { "provider": "deepseek", "model": "deepseek-chat" },
    "spell": { "provider": "deepseek", "model": "deepseek-reasoner" },
    "arcane": { "provider": "deepseek", "model": "deepseek-reasoner" }
  }
}
```

执行选择只接受小写标识；`--provider` 与原始型号均拒绝。思考偏好仅归 Agent/角色选择，型号覆盖不再保存 `reasoning` 默认。型号的容量/能力覆盖位于 `providers.<连接>.modelOverrides.<型号>`。网页提炼与压缩独立使用 Cantrip，关闭思考且无工具；失败保留原始记录并报告实际原因。

模型规格按用户覆盖、供应商接口、Models.dev 的次序逐项取值；渠道与精确型号均须匹配，缺项保持未知。Models.dev 资料保存在当前 Magic 基础路径的 `cache/models.dev.json`，有效期 1 小时，使用时从文件解析并按需更新；设置页和 `/model` 的刷新入口可立即更新资料。刷新失败保留旧缓存，目录中的型号不会自动加入供应商列表。

**自定义渠道的型号名对不上公共目录时**（渠道常把 model 改成自己的写法）：在「型号规格与覆盖」里按名字检索 Models.dev（终端 `/model` 的编辑页也有同一入口），把它给出的规格 / 能力 / 思考填进**该型号的用户覆盖**。调用时发的仍是这条连接上的原始型号，检索只读本地那份资料、不改配置；抄进来的值逐项可改，保存后才生效。

换档在下一请求生效，在途使用原组合；等待或接回的成员保留已解析的组合。失败保留选择与上下文，组合改变不盲目继承旧思考设置。状态行可选显示 Default 或英文档位，容量来自实际模型。
不认得的斜杠文字**不抢**——`/usr/bin 里有什么` 这类人话照旧发给模型。

### 会话管理与接回

空手打开终端不创建会话，首条交代提交后才保存记录。`magic resume <id>` 接回普通会话；不存在的身份明确报错，已归档会话必须先在 App 或 `/resume` 中手动恢复。`magic resume <id> --check` 只读报告记录与归档状态。

状态栏只显示仍在执行、当前内容尚未确认或终端入口仍打开的普通工作。完整历史在“管理会话…”打开的主窗口会话页中查看，支持普通／已归档、工作区、名称筛选、历史阅读、改名和批量归档／恢复。会话是主窗口默认界面，工具栏齿轮进入应用设置，设置页通过“返回会话”回到原位置；设置入口和通知定位复用这个窗口；状态栏保持轻量弹出。App 提供复制接回命令并支持查看与响应提问／交付定夺，实际发送新交代与终端 sudo 认证仍回到 TUI。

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

没有有效 TUI 连接且工作需要用户回来时，系统通知展示会话与实际内容；同一会话更新同一通知位置。接回或归档会撤下通知，实际阅读只确认所见来源，不批准请求、不清除失败事实。旧通知点击仍可在同一个主窗口的会话页查看原文和当前状态；App 离线期间不唤起、不在重开时补发积累横幅。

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
- **默认放行与失败边界**：按当前 `0.2.0` 默认放行策略（U129），外部工具经权限闸门自动放行并直接执行，不再逐次弹出审批卡；同时工具定义仍不采信服务器自报的「只读 / 幂等」`annotations`，也从不自动重试。
- **连接与失败语义**：尚未建连或已断开时直接报「未发出（远端不会执行）」；超时或发送后连接断了时说「未收到结果，远端可能已执行」，**不自动重试**；中断只报已停止等待并发出取消请求，**不声称远端撤销**。
- 退出时 Magic 收掉**自己拉起的** stdio 子进程，并为 Streamable HTTP 会话发送终止请求（`DELETE`）——你自己起的服务不受影响。
- Engine 启动时预检配置的外部工具并释放探针；`/mcp` 与目录查询读取已有结果（`/mcp reconnect <服务器>` 可显式重连）。`magic --check` 保持离线，不连接外部服务器。

`env` 与 `headers` 里的凭据只传给对应子进程或 HTTP 请求——不进日志、不进记录、不上目录屏、不进模型请求。需要交互式 OAuth 登录的服务器本版暂不支持（HTTP 401/403 会提示将凭据写入配置的 `headers`）。

### 脚本（`--script`）

```json
{
  "inputs": [
    "看一下工作区",
    { "switch": { "choice": "spell" } },
    "刚才那个文件还在吗"
  ]
}
```

- `inputs`：按序走的步骤——**裸字符串**＝一条交代（等它收束再走下一步）；
  **`{ "switch": { "choice"?, "reasoning"? } }`** ＝会话中途换模型（与 `/model` 同一条链）；
  **`{ "input": { "text", "skills"?, "ref"? } }`** ＝一整份结构化交代（U33：技能随这次交代
  绑定、`ref` 是提交的配对键——回执按它配对）。
- 逐次授权已移除：未被禁止清单命中的操作不再询问；`sudo` 由终端密码组件认证。

## 质量闸与守护

- **规则入口**：提交、合并与版本线见 `rules/分支维护与研发流程.md`；测试分层、夹具与门禁细则见 `rules/TESTING.md`。
- **提交门禁**：`.githooks/pre-commit` 执行 `check:commit`（typecheck + `check:imports` + test:fast），校验对象是暂存内容；经 `bun install` 的 prepare 装配 `core.hooksPath`。
- **合并门禁**：`bun run check` 跑 typecheck、导入分层检查与全部 TS 测试；原生、协议或打包改动加 `bun run check:macos`；发布前 `bun run check:all`（发布仅在用户明确要求时）。
- **层边界**：`bun run check:imports` 调用 `test/scaffold.test.ts`，检查包表、依赖方向、域包不 import 外壳／装配、fs 只触 `@magic/data`／`@magic/resources`、契约包零运行时依赖、公开面只出 `.`。
- **覆盖范围**：仓库级守护在 `test/`，包级测试在 `packages/**/test/` 与 `apps/*/test/`；`playground/` 是试跑区，不参与（见 `bunfig.toml`）。
- **规范正本**：包内职责、拆分判据与测试价值的设计正本在 Obsidian「Magic」的 `Magic Code/现状/latest/架构与边界.md`（与 `管理办法.md`、`rules/`）。

> 建仓：2026-09-16（规划侧）。
