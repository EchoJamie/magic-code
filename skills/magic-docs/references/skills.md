# Skills 技能系统与排障

技能（Skill）是按需加载的专项工作流与指南，由一个独立目录和一份带 YAML frontmatter 的 `SKILL.md` 组成，可按需附带 `references/`、`scripts/` 等相对路径配套文件。

## 1. 发现来源与优先级

每次组装提示词与读取技能时都会现场扫描以下来源，**先匹配者优先（同名只留一条）**：

| 优先级 | 来源作用域 | 目录路径 | 说明 |
| --- | --- | --- | --- |
| 1（最高） | 项目 · 原生 | `<工作区根>/.magic/skills/` | 按工作区根声明顺序扫描；Magic 专属项目技能 |
| 2 | 项目 · 兼容 | `<工作区根>/.agents/skills/` | 跨工具兼容的项目级技能入口 |
| 3 | 用户 · 原生 | `<magicBase>/skills/` | 默认 `~/.magic/skills/`；随 `MAGIC_HOME` 或选定数据父目录迁移 |
| 4 | 用户 · 兼容 | `~/.agents/skills/` | 始终固定在系统 `$HOME/.agents/skills/`，不随 `MAGIC_HOME` 迁移 |
| 5（最低） | 用户配置补充 | `config.json` 中 `skills.sources` | 绝对路径（`~` 自动展开）；可指向技能容器目录，也可直接指向单个技能目录 |

### 同名去重与随装同步规则

- **同名只留一条**：跨来源同名时，严格按上表次序保留靠前那一份；同一容器目录下若出现多个声明相同 `name` 的子目录，按**目录名码位序**取第一个。被覆盖的同名副本不报错误。
- **物理软链去重**：同一真实路径经软链接被多处扫描到时只保留一次。
- **随装自带技能同步**：随产品安装/升级提供的技能（如 `swarm`、`magic-docs`、`create-skills`、`insights`〔`disable-model-invocation: true`〕）会同步写入 `<magicBase>/skills/<name>/`，仅替换随装同名目录，**绝不修改或删除用户在 `<magicBase>/skills/` 下的其他自定义技能目录**。

## 2. `SKILL.md` 格式规范与安全上限

### Frontmatter 字段规则

`SKILL.md` 第 1 行必须为 `---`，下方以 `---` 闭合，内部为 YAML 键值对象：

| 字段 | 要求 | 规则 |
| --- | --- | --- |
| `name` | 必填 | 1–64 字符，匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（仅小写字母、数字、单个连字符，不能以 `-` 开头/结尾或连续 `--`）；建议与目录名一致 |
| `description` | 必填 | 非空字符串，不超过 `1024` 字符；描述“做什么 + 何时触发” |
| `disable-model-invocation` | 可选 | 布尔值（`true` 或 `false`，默认 `false`） |
| 其余上游字段 | 忽略 | `allowed-tools`、`user-invocable`、`license`、`compatibility`、`metadata` 会被宽容忽略，**绝不授予额外工具权限** |

### 大小与字符硬限制

- **头部元数据读取上限**：仅读取 `SKILL.md` 前 `8 KiB`（`8192` 字节）解析 frontmatter；头部过大导致找不到闭合 `---` 时加载失败。
- **单文件读取上限**：`256 KiB`。
- **单次送入上下文上限**：去除 frontmatter 后的 `SKILL.md` 正文，以及单份 `references/*` 配套文件，均不得超过 **`20,000` 字符**；超限会明确拒绝加载而不静默截断，应将长篇细则拆分至 `references/`。

## 3. 双路径调用与可见性（`disable-model-invocation`）

- **`disable-model-invocation: false`（默认）**：
  - 技能会出现在系统提示词「可用技能」目录中（仅显示 `- \`name\`：description`，不附带本机来源路径），供模型自主判断并用 `skill({ name })` 读取正文。
  - 用户也可随时输入 `/技能名 <任务>` 显式触发。
- **`disable-model-invocation: true`（仅用户显式触发）**：
  - 从系统提示词「可用技能」目录中隐藏，且模型直接调用 `skill({ name })` 读取主文会被拒绝。
  - 用户仍可在 `/skills` 中看到该技能，并通过 `/技能名` 或 `/技能名 <任务>` 触发；触发时内核将去除了 frontmatter 的正文**直接原位展开到该条用户消息中**（会话记录行仍保持精简）。
- **配套文件读取（`relative`）**：
  - 无论 `disable-model-invocation` 为 `true` 还是 `false`，只要技能被启用，模型均可通过 `skill({ name, relative: "references/xxx.md" })` 读取技能目录内的相对路径文件。
  - 绝对路径、`..` 路径穿越或软链接指向技能目录之外的引用均会被严格拒绝。

## 4. 避免与 22 个 TUI 内置命令冲突

在终端输入 `/词` 时，TUI 内置命令优先级高于同名技能。创建技能时应避开以下 22 个保留名：

`/connect`、`/clear`、`/btw`、`/goal`、`/ps`、`/schedule`、`/memory`、`/compact`、`/resume`、`/rename`、`/exit`、`/status`、`/wt`、`/config`、`/model`、`/effort`、`/skills`、`/mcp`、`/web`、`/cluster`、`/target`、`/help`

## 5. 故障排查

- **首选排查命令**：运行 `magic doctor`，查看「技能」行及下方报错详情；或在终端内运行 `/skills [关键词]` 检查是否在目录中。

| 症状 | 排查要点 |
| --- | --- |
| 技能完全没被发现 | 1. 确认文件位于容器子目录 `<skills-root>/<子目录>/SKILL.md`（直接把 `SKILL.md` 放在 `.magic/skills/` 根目录无效）；2. 目录名不能以 `.` 开头；3. 若写在 `skills.sources` 中，确认路径存在且无拼接错误 |
| `magic doctor` 报 `front-matter` 错误 | 1. 第 1 行必须顶格写 `---` 并闭合；2. `description` 中若含英文冒号加空格（`: `）需用双引号包裹整段 YAML 字符串；3. 检查 `name` 是否含大写字母/下划线/空格或超 64 字符；4. 检查 `disable-model-invocation` 是否写成了字符串而非布尔值 |
| 设置了 `disable-model-invocation: true` 后模型说找不到 | 这是预期行为——此开关禁止模型自主调用主文；需由用户输入 `/技能名` 或 `/技能名 任务说明` 显式展开（`Tab` 或 `/skills` 选中会放入草稿，随后直接回车或补上任务说明后回车均可发送） |
| 读取正文或引用时报错超限或越界 | 1. 检查正文或单个引用文件是否超过 `20,000` 字符或 `256 KiB`；2. 检查 `relative` 是否用了绝对路径、`..` 或指向目录外软链接 |
| 修改了技能但旧行为没变 | 检查是否存在更高优先级的同名技能（如 `<workspace>/.magic/skills/` 覆盖了 `~/.magic/skills/`），用 `magic doctor` 核对当前生效的来源标签 |
