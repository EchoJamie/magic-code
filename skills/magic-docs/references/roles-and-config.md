# 全局配置、项目规约与 `agentRoles` 角色模板

## 1. 全局配置与项目级边界

Magic Code 区分“实例配置”“客户端偏好”与“仓库内项目材料”，**不会**在代码仓库中加载项目级 `config.json`：

| 作用域 | 文件位置 | 存放内容 |
| --- | --- | --- |
| Engine / 实例全局配置 | `<magicBase>/config.json`（默认 `~/.magic/config.json`） | `providers`、`models`、`defaultTier`、`web`、`workspaceRoots`、`rules`、`skills`、`mcp`、`agentRoles`、`debugMode`、`logLevel` |
| 客户端界面偏好 | `<magicBase>/preferences.json` | `statusLine`、`theme`、`motion`、`turnDuration`、`inputMode`、`experimental.voice`、`voice`（跨节点连接时留在入口本机） |
| 仓库内项目级规约 | `<workspace>/AGENTS.md`（回退 `CLAUDE.md`）、`.magic/rules/*.md`（覆盖同名 `.claude/rules/*.md`） | 始终生效的项目约束与路径限定规则（可通过 frontmatter `paths:` 限定命中路径） |
| 仓库内项目级技能 | `<workspace>/.magic/skills/`、`<workspace>/.agents/skills/` | 优先级高于用户目录的按需专项技能 |

> 当工作区目录同时存在独立的 `AGENTS.md` 与 `CLAUDE.md` 时，默认采用 `AGENTS.md` 并在 `magic doctor` 诊断中说明；若需同时引入落选文件或仓外共享规约，可在 `config.json` 的 `rules.sources` 中显式列出路径。若仓内规约软链接到仓外文件，需在 `rules.linkSources` 放行该链接目标（仅放行读取，不改变其作用范围）。

## 2. `config.json` 常用顶层键速览

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `providers` | 对象 | 连接配置表，键为自定义连接 ID（含 `vendor`/`region` 或自定义 `baseURL`/`protocol`/`auth`/`apiKey`/`modelOverrides`） |
| `models` | 对象 | `cantrip` / `spell` / `arcane` 三档映射到 `{ provider, model }` |
| `defaultTier` | 字符串 | 开局默认档位：`cantrip` / `spell` / `arcane`（未设置时按统一兜底解析：优先 `spell`，其次 `arcane`、`cantrip`），随 `/model` 切档更新 |
| `web` | 对象 | `{ "provider": "<DeepSeek官方连接ID>" }`，供 `web_search` 与 `web_fetch` 使用 |
| `workspaceRoots` | 字符串数组 | 显式接管工作区根列表（第一项为默认根；支持 `~`）；缺省则使用启动目录 |
| `rules` | 对象 | `{ "sources"?: string[], "linkSources"?: string[] }` 补充规约与放行链接目标 |
| `skills` | 对象 | `{ "sources"?: string[] }` 补充技能目录（优先级最低） |
| `mcp` | 对象 | `{ "servers": { ... } }` 外部 MCP 工具配置 |
| `agentRoles` | 对象 | 多智能体 Worker 角色模板，供 `agent({ action: "spawn", role })` 使用 |
| `debugMode` / `logLevel` | 布尔 / 枚举 | 调试模式（Mac 会话检查器「信息」页可显示诊断路径）与日志等级（`error` / `warn` / `info` / `debug` / `trace`） |

### 配置热加载与生效时机

修改 `<magicBase>` 下的配置文件后，按作用域分为四档生效时机：

| 生效时机 | 覆盖配置项 | 说明 |
| --- | --- | --- |
| **本机终端偏好（独立于目标节点）** | `preferences.json`（`statusLine`、`theme`、`motion`、`turnDuration`、`inputMode`、`experimental.voice`、`voice`） | TUI 在本机读写偏好，用文件锁和原子替换保存，通过父目录 `fs.watch` 在多窗口间同步。Mac 设置窗口通过随包的 `magic-engine settings --home <用户目录> --preferences --stdin` 读写同一份偏好，无需启动常驻引擎。在设置页按 ⌘R 可重新读取。启动时若文件损坏，TUI 降级为默认偏好并显性告警，且 `/config` 写盘会拒写以防覆盖原文件 |
| **Engine 实时热加载（无需重启 Engine）** | `mcp`、`providers`、`models`、`defaultTier`、`web`、`rules`（`sources` / `linkSources`）、`skills`（`sources`）、`network`（`network.json`）、`debugMode` / `logLevel` | `mcp.servers` 由 Engine 主进程统一托管并跨会话共享，按服务器增量连接/更新/释放（未变更条目不断开；断流、过期、崩溃及离线恢复均自动完成），变更在下一轮模型请求生效（不打断单次流式请求工具表）；`rules.sources` / `rules.linkSources` 与 `skills.sources` 在下一轮请求、`/skills` 与 `/` 补全立即生效；`models` 与 `defaultTier` 变更保留已运行会话/Agent 当前锁定的模型，对新会话、后续 `/model` 切档及 `cantrip` 辅助调用生效；`providers.<id>.modelOverrides` 在下一次模型请求生效；空白窗口与活会话 `/mcp` 和日志等级实时刷新 |
| **新会话 / 新派生 Worker 生效** | `workspaceRoots`、`agentRoles` | 不改写已运行会话已锚定的工作区根，也不篡改已运行 Worker 的角色提示词与工具边界；新开启的会话或新派生的 Worker 采用最新配置 |
| **需要重启 Engine** | 切换 `<magicBase>` 数据目录、二进制升级 | 仅此两类变更需要重启 Engine，常规配置编辑无需重启 |

### 语音输入与独立转写服务

在 Ghostty 中打开 `/config`，选中「语音输入」，按 Space 开关，按 Enter 编辑并保存。也可在 macOS 伴侣的「设置 → 通知与快捷键」中配置。轻点右 ⌥ 开始录音，停顿或再次轻点结束。录音和转写过程中按 Esc 可取消。转写结果原样插入草稿，由你确认后发送。

`preferences.json` 中的 `experimental.voice` 默认关闭。`voice.backend` 默认使用 `system`，由 macOS 本机识别。要将录音交给自选服务，可在现有偏好中合并以下字段，替换示例地址和模型名。

```json
{
  "experimental": { "voice": true },
  "voice": {
    "backend": "openai",
    "openai": {
      "baseURL": "http://127.0.0.1:8080/v1",
      "model": "whisper-1"
    }
  }
}
```

- 入口终端需要输入监控和麦克风权限。使用 `openai` 时无需系统听写授权。录音结束后，入口设备直接向 `<baseURL>/audio/transcriptions` 上传 WAV。服务需自行提供，填写最终地址，不跟随重定向。
- `baseURL` 和 `model` 在 `openai` 模式下必填。地址仅支持 HTTP 或 HTTPS，不能包含凭据、查询或片段。可选 `language` 留空由服务识别，`timeoutMs` 默认 30000，范围 1000–300000 毫秒。
- 需要鉴权时，优先使用 `voice.openai.apiKey`，其次读取启动 CLI 的环境变量 `MAGIC_VOICE_API_KEY`，两者都未设置时不发鉴权头。切回 `system` 会保留服务配置。在设置中更换地址且未填写新密钥时，已保存的密钥会清除，环境变量仍会生效。

## 3. `agentRoles` 角色配置规范

在 `<magicBase>/config.json` 中通过 `agentRoles.<roleId>` 定义角色模板。角色用于表达职责与上下文收窄边界，**不授予超出工具与权限闸门之外的权限**。

```json
{
  "agentRoles": {
    "verifier": {
      "name": "独立核验者",
      "instructions": "仅做只读代码审查与边界核验，所有结论必须给出文件路径与实测依据。",
      "guidanceFiles": ["roles/verifier-checklist.md", "~/team/review-rules.md"],
      "skills": ["code-review"],
      "tools": ["read", "grep", "glob", "ls", "board", "history_read", "plan"],
      "model": {
        "choice": "arcane",
        "reasoning": { "mode": "level", "level": "high" }
      }
    }
  }
}
```

### 字段详解

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 角色可读名称（非空字符串） |
| `instructions` | 是 | 角色职责指令（非空字符串），每次模型请求时注入该成员的规约上下文 |
| `guidanceFiles` | 否 | 补充指导文件路径数组；**相对路径以 `config.json` 所在目录（`<magicBase>`）为基准解析**，`~` 展开为系统 `$HOME`。与 `rules.sources` 合并加载；**严格校验**：任意文件缺失、不可读或超限将直接阻止该成员发起模型请求 |
| `skills` | 否 | 引用当前已发现技能的 `name` 或精确路径；其 `SKILL.md` 正文会在每次请求时动态预加载进该成员上下文。找不到或存在多来源歧义时阻止启动 |
| `tools` | 否 | 可用工具白名单；缺省时不额外收窄（按 Worker / `readonly` 默认集裁剪），**空数组 `[]` 表示禁用业务工具**（仍保留协作核心工具 `board`、`plan`、`history_read` 与自身工作笔记读写）。只能写当前有效的工具名，写入未知或已退役工具名会直接报错 |
| `model` | 否 | `{ "choice"?: "cantrip" \| "spell" \| "arcane", "reasoning"?: ... }`；在图形界面设置中为角色配置 `model` 时须明确选择档位（不可选 `"default"`） |

## 4. `agent({ action: "spawn", role })` 如何合并生效

当协调者调用 `agent({ action: "spawn", name, brief, role, workspace, model, readonly, taskId })` 派生 Worker 时：

1. **身份与配置叠加**：新派生的 Worker 采用当时 `<magicBase>/config.json` 中最新的 `agentRoles.<role>` 定义，并在目标工作区（或独立 `worktree`）中正常加载项目 `AGENTS.md`/`.magic/rules` 与实时热加载的 `rules.sources`/`rules.linkSources`（已运行中的 Worker 保持启动时角色定义不变，其引用的 `guidanceFiles` 与技能正文按磁盘动态读取，下一轮即生效）。
2. **工具裁剪交集**：
   - 扁平两层架构下，`agent`、`background` 与 `schedule` 永远仅归主会话／协调者（其中 `schedule` 在无人值守定时会话内仅只读），`worktree` 对 Worker 仅开放 `action: "list"`。
   - 若指定 `readonly: true`，工具严格收窄为只读文件/检索、网页、`skill`、`plan`、`history_read`、`board` 与 `worktree`（只读 `list`），禁用 `exec`、`write`、`edit` 与外部 `mcp__*` 工具。
   - 若同时配置了 `role.tools`，取角色清单与上述安全边界的交集，并保留 `board`、`plan`、`history_read`。
3. **模型选择优先级**：
   - `agent(spawn)` 显式传入的 `model` > `agentRoles.<role>.model` > 协调者（主会话）当前实际有效模型 > 全局 `config.defaultTier` > 全局兜底（优先 `spell`，其次 `arcane`、`cantrip`）；
   - `spawn` 显式传入 `model.choice` 时覆盖 `role.model.choice`；仅传入 `model.reasoning` 未传 `choice` 时，保留 `role.model.choice`（或协调者当前档位）并应用新的 `reasoning`；
   - `spawn` 省略 `model` 时，若配置了 `role.model` 则用角色模型，否则默认继承协调者当前实际有效模型（含切换 `/model` 或伴侣切模后的最新模型），也可按任务复杂度显式指定 `cantrip` / `spell` / `arcane`。

## 5. 角色排障

- **`未知角色「xxx」`**：`spawn` 传入的 `role` 键名不在 `<magicBase>/config.json` 的 `agentRoles` 中（区分大小写）。
- **`角色引用未知或不可用工具「xxx」`**：`role.tools` 包含了不存在或未定义的工具名；请核对是否使用了当前 17 个内置工具名或已配置的 `mcp__服务器__工具`。
- **`角色指导文件未完整加载` / `角色技能不可读`**：检查 `guidanceFiles` 相对 `<magicBase>` 的路径是否存在，以及 `skills` 引用名是否在当前工作区/用户技能目录中可被 `magic doctor` 发现。
