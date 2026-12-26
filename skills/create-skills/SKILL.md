---
name: create-skills
description: 交互式创建、拆解与校验新技能（Skill）的向导。当用户想把特定工作流、领域规范、审查清单或脚本操作封装为技能，或需要判断应建 Skill、项目规约（AGENTS.md）还是角色模板（agentRoles）、确定 SKILL.md 结构与 frontmatter 规范、或决策 2×2 存放路径时加载。
disable-model-invocation: false
---

# 创建新技能向导（Create Skills）

通过简短对话帮用户从零构建合规、精炼且可被稳定发现的 Magic Code 技能。**先判断载体是否合适、再定边界与存放位置，最后写入并校验。**

## 第 1 步：确认该建 Skill、项目规约还是 `agentRoles`

先评估用户描述的需求真正适合哪种载体；若 Skill 不是最佳选择，**直接说明原因并建议替代方案**：

| 机制 | 适用场景 | 生效方式 |
| --- | --- | --- |
| **Skill（`SKILL.md`）** | 特定任务的**按需工作流**、排查手册、检查清单或配套脚本（并非每轮都需要，按主题触发） | 仅名称与描述常驻目录；模型按需调用 `skill` 或用户以 `/name` 显式展开 |
| **项目规约（`AGENTS.md` / `.magic/rules/*.md`）** | 仓库级**常驻硬约束**（代码风格、架构边界、构建/测试门禁、特定目录规则 `paths:`） | 每次匹配到工作区或目标路径时自动注入，无需显式调用 |
| **`agentRoles`（`~/.magic/config.json`）** | 多智能体协同中的**专长角色人格**（固定指令、强制规约文件、收窄工具集与指定模型档位） | `agent({ action: "spawn", role })` 派生 Worker 时绑定并强制校验 |

## 第 2 步：明确需求与触发方式

用简练问题补齐以下信息（已有明确信息则不重复追问）：

1. **核心能力与完成标准**：这个技能帮智能体完成什么任务？需要遵循哪些步骤、约束或模板？
2. **触发方式（`disable-model-invocation`）**：
   - **`false`（默认）**：既允许用户 `/技能名` 调用，也允许模型在「可用技能」目录里看到描述后自主调用。
   - **`true`（仅用户显式触发）**：适合发布、部署、不可逆变更或必须人工确认发起的流程。设为 `true` 后，模型目录不可见且不能自主调用主文，但用户仍可输入 `/技能名` 或 `/技能名 <交代>` 将正文直接展开进该条消息，且后续可通过 `skill({ name, relative })` 读取配套引用文件。
3. **是否需要配套资料**：长表格、示例模板、API 规范放入 `references/`；可复用脚本放入 `scripts/`。

## 第 3 步：命名与 Frontmatter 校验规则

### 目录与 `SKILL.md` 形态

```text
<skills-root>/<skill-name>/
├── SKILL.md           # 必填，首行起为 YAML frontmatter
├── references/        # 可选，按需拆分的参考文档（每个 <= 20,000 字符）
├── scripts/           # 可选，配套脚本（不自动授予执行豁免）
└── assets/            # 可选，模板或静态素材
```

### Frontmatter 必填与可选字段

```yaml
---
name: my-skill
description: 说明这个技能做什么，以及在什么场景/关键词下应当触发加载。
disable-model-invocation: false
---
```

- **`name`**（必填）：
  - 长度 `1–64` 字符，**必须完全匹配正则** `^[a-z0-9]+(?:-[a-z0-9]+)*$`（仅小写英文字母、数字和单个连字符；禁止大写、下划线、空格、前导/尾随 `-` 或连续 `--`）；
  - 强烈建议与父目录名 `<skill-name>` 完全一致；
  - **严禁与以下 22 个 TUI 内置命令重名**（重名会导致 `/name` 被内置命令拦截，无法直达技能）：
    `/connect`、`/clear`、`/btw`、`/goal`、`/ps`、`/schedule`、`/memory`、`/compact`、`/resume`、`/rename`、`/exit`、`/status`、`/wt`、`/config`、`/model`、`/effort`、`/skills`、`/mcp`、`/web`、`/cluster`、`/target`、`/help`。
- **`description`**（必填）：
  - 非空且**不超过 `1024` 字符**；
  - 务必写清**“做什么（Capability） + 何时触发（Trigger cues）”**，这是模型判断何时调用 `skill` 的唯一依据；
  - 若内容包含英文冒号加空格（`: `），请用双引号包裹字符串以免 YAML 解析歧义。
- **`disable-model-invocation`**（可选布尔，默认 `false`）：只能写 `true` 或 `false`，不要加引号写成字符串。
- **不依赖权限字段**：`allowed-tools`、`license`、`metadata`、`user-invocable` 会被容错忽略，**技能绝不扩大工具或命令权限**。

### 精炼正文与拆分原则

- **字符与字节硬上限**：frontmatter 须落在 `SKILL.md` 前 `8 KiB` 内；单个文件读取上限 `256 KiB`；去除 frontmatter 后的 `SKILL.md` 正文及单份引用文件均**不得超过 `20,000` 字符**（超限会直接报错拒载）。
- **保持主文件精炼**：`SKILL.md` 正文聚焦决策流、核心规则与 `references/` 路由索引；大段参考、模板或排查表拆入 `references/*.md`，引导模型在需要时按 `skill({ name: "<skill-name>", relative: "references/xxx.md" })` 读取。
- **相对路径约束**：所有引用路径必须相对技能目录，禁止绝对路径、`..` 穿越或指向技能目录外的软链接。

## 第 4 步：2×2 存放位置决策（必须与用户明确确认）

Magic Code 按固定优先级扫描技能来源（同名时靠前者生效）：

`项目 .magic/skills` ＞ `项目 .agents/skills` ＞ `用户 <magicBase>/skills` ＞ `用户 ~/.agents/skills` ＞ `config.json` 中 `skills.sources`

### 2×2 存放矩阵

| 作用域 \ 生态兼容性 | Magic 专属（`.magic/skills`） | 跨智能体通用（`.agents/skills`） |
| --- | --- | --- |
| **项目级**（随仓库版本控制，仅当前项目生效） | `<工作区根>/.magic/skills/<name>/` | `<工作区根>/.agents/skills/<name>/` |
| **用户级**（跨所有项目个人复用） | `<magicBase>/skills/<name>/`（默认 `~/.magic/skills/`，随 `MAGIC_HOME` 迁移） | `~/.agents/skills/<name>/`（固定在系统家目录，不随 `MAGIC_HOME` 迁移） |

### 交互决策必做动作（写入文件前执行）

在创建目录与文件前，必须先结合技能内容分析**适用范围**与**跨工具复用性**，向用户给出**明确推荐方案及理由**，并**逐项确认以下两个问题**：

1. **跨智能体兼容性**：是否需要让其他编程智能体（遵循 `.agents/skills` 约定的工具）也能共用该技能？（决定 `.agents/skills` 还是 `.magic/skills`）
2. **作用范围**：该技能是仅服务当前项目仓库，还是在你的所有项目中全局复用？（决定 `<工作区根>/...` 还是 `~/...`）

> 若选在用户级 `<magicBase>/skills/` 存放，需提醒避免与随产品同步的自带技能（`swarm`、`magic-docs`、`create-skills`、`insights`）重名，否则下次更新组件时自带目录会被官方版本覆盖（若确需按项目定制覆盖，应放在优先级更高的项目级目录）。

## 第 5 步：写入文件与创建后验收

确认路径与内容后生成文件，并完成以下验收：

1. **静态自检**：
   - 运行 `sh <skill-dir>/scripts/validate-skill.sh <目标技能目录>`（不依赖 `+x` 权限位，使用 POSIX `/bin/sh` 零依赖执行），确认通过且无任何报错；
   - 自检会校验 `name`（符合 `^[a-z0-9]+(?:-[a-z0-9]+)*$`、`<= 64` 字符、不与 22 个保留内置命令重名，并与目录名核对）、`description`（非空且 `<= 1024` 字符）、`disable-model-invocation`（若填写则为不带引号的小写 `true` 或 `false`）、frontmatter 头部（`8 KiB` 内有效 YAML）、`SKILL.md` 与 `references/` 单文件大小（`<= 256 KiB`）及正文/引用字符上限（`<= 20,000` 字符），以及相对路径与软链接防逃逸。
2. **真实发现验证**：
   - 若当前环境可执行 `magic`，运行 `magic doctor` 确认新技能出现在「技能」列表且无任何报错；若存在更高优先级的同名覆盖，主动提示用户。
   - 告知用户最终创建的文件路径、触发方式（模型自主触发，或显式输入 `/技能名` / `/技能名 <交代>`），并建议在终端中运行 `/skills` 查看生效结果。
