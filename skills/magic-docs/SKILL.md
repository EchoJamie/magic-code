---
name: magic-docs
description: Magic Code 用户与智能体自助运维、配置与排障手册。当用户询问或排查 MCP 服务器接入（mcp.servers）、Skills 发现优先级与加载故障、agentRoles 角色配置与协同、模型档位（cantrip/spell/arcane）与推理设置、跨节点集群配对（/cluster、/target）、Engine 后台服务与诊断、默认放行权限边界、17 个内置工具（含受控 schedule 定时任务委派）或 22 个终端斜杠命令（/btw、/goal、/schedule、/memory、/wt、/ps 等）时加载。
disable-model-invocation: false
---

# Magic Code 自助参考手册

本手册用于回答 Magic Code 的配置、使用、运维与故障排查问题。**严格按需加载**下表对应的 `references/` 专题文件，避免一次读入无关章节；回答时仅依据已核实的手册事实与当前机器实际状态，不猜测未查证的配置或路径。

## 专题索引（按需读取）

调用 `skill` 工具时传入 `name: "magic-docs"` 与对应 `relative`：

| 专题文件 | 适用场景与核心内容 |
| --- | --- |
| `references/mcp.md` | `config.json` 中 `mcp.servers` 配置、`stdio` 与 Streamable HTTP 接入差异、工具命名与权限边界、`/mcp` 与连不上/工具缺失排查 |
| `references/skills.md` | 5 级发现优先级、同名去重规则、`disable-model-invocation` 双路径展开与隐藏、frontmatter 与尺寸上限、22 个保留命令冲突、加载失败排查 |
| `references/roles-and-config.md` | 全局 `<magicBase>/config.json` 与 `preferences.json`、仓库规约（`AGENTS.md` / `.magic/rules`）与 `agentRoles` 配置字段、`agent({ action: "spawn", role })` 解析规则 |
| `references/models-and-cluster.md` | 供应商认证与环境变量、`cantrip`/`spell`/`arcane` 档位与独立 `reasoning`、`/model` 与 `/effort`、Engine `launchd` 服务与日志诊断、MBP <-> Mac mini 跨节点配对、伴侣设备授权、移动端扫码、推送与 `/target` |
| `references/tools-and-commands.md` | 17 个内置工具（含 `schedule` 受控定时任务委派、`background`、`worktree`、协作 `agent`/`board` 等）参数与权限边界、默认放行与 `trash`/`sudo` 规则、22 个 TUI 命令（含 `/btw` 并行只读旁路快问、`/goal` 与 `/schedule` 收件箱/定时任务双视图）、快捷键与 CLI 参数 |

## 核心路径与数据落点约定

- **Magic 基础目录（`<magicBase>`）**：默认 `~/.magic/`；若设置环境变量 `MAGIC_HOME`，或通过 App/安装选择自定义父目录，则落于 `<选定父目录>/.magic/`。
  - `config.json`：引擎与工作配置（供应商、模型档位、网页服务、工作区根、规约/技能补充来源、MCP、`agentRoles`、诊断级别）。
  - `preferences.json`：当前入口设备的终端个人偏好（状态行、主题、明暗、动效、本轮耗时口径、输入方式 `inputMode`、实验性语音开关及转写服务 `voice`），由客户端本机直接读写与热同步，不经 Engine / RunWire 传输。
  - `network.json`：引擎集群节点身份证书、监听配置与已配对对端列表。
  - `skills/`：用户级 Magic 原生技能目录（随 `<magicBase>` 移动）。
  - `logs/`：Engine 管理者与执行者 JSONL 诊断日志（单文件上限 10 MiB，目录保留目标 100 MiB）。
- **外部兼容用户技能目录**：`~/.agents/skills/` 固定位于系统 `$HOME` 下，不随 `MAGIC_HOME` 迁移。
- **App 与服务元数据目录**（macOS）：`~/Library/Application Support/Magic Code/` 保存独立安装的 `components/`、`components.json`、`engine.json`（默认数据父目录）及 `runtime/`（`host.json` 与 `engine.plist`）。更新 App 后直接连接已登记的 Engine。协议相同即可互通，无需同步升级构建号。

## 高频自检与诊断入口

- **离线配置与技能体检**：`magic doctor`（只读检查 `config.json`、工作区根、项目规约与技能发现，不连接模型或 MCP）。
- **原生伴侣**：工作区与会话决定目标节点。Mac 上按 ⌘0（数字零）打开工作台，⌘1 至 ⌘4 切换收件箱、会话、定时计划与引擎节点。⌘N 新建会话，⌘, 打开设置。双击工作台或设置窗口顶栏空白处可放大至屏幕可用区域，再次双击恢复。收件箱使用 J/K 预览、E 归档、4 秒内 ⌘Z 撤销，⌘O（字母 O）按首选终端设置接回或复制命令。收件箱聚合在线节点的待阅与已归档战报，预览不会改状态，首次回复转为普通会话。未结束的定时任务计入运行和停机影响。
- **iPhone 与 iPad**：从设置扫码连接，在对话顶栏选工作区和模型能力，点「+」添加远端文件、技能或能力。点文件变更进入对比，轻点代码行可将引用带回输入框。抽屉可搜索对话、查看定时计划或左滑归档战报，4 秒内可撤销。键盘展开时也能按住中间的声波键听写，在光标处插入文字或替换选区。松手结束，上滑后松手恢复原文和选区。也可轻点开始，再点结束。听写只写入草稿，确认后点发送。
- **停机配置**：本机可用 `magic-engine settings --home <用户目录> --stdin` 读写节点配置，标准输入传 `companion.settings.read` 或带原始 `stamp` 的 `companion.settings.apply` JSON。客户端偏好仅用本机 `--preferences`，凭据不放在命令行。远端设置需要目标引擎在线。
- **Engine 服务启停**：`magic engine status` / `magic engine start` / `magic engine stop`。
- **终端内状态与排障命令**：`/status`（会话与工作区）、`/mcp`（外部工具连接与拒收原因）、`/skills`（可见与可触发技能）、`/cluster status`（集群监听与对端链路）、`/target status`（当前工作节点与工作区）。
