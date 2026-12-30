# AGENTS.md

本文件只放跨任务、高频、会影响正确性的常驻约束；完整规则见 `rules/分支维护与研发流程.md` 与 `rules/TESTING.md`。

## 流程

- `main` 是核心分支与发布基线；短分支从 `main` 切出，提交先合 `develop` 验证；验证通过后保持验证线，按明确的收束指令合 `main`；发布 tag 打在 `main`。
- 合并、推送、发布等对外或不可逆动作先确认；分支内提交自主。
- 版本线建立不等于发布；用户未明确要求发版／打 tag 时，不主动建议或执行合入 `main`、打 tag、发布。
- 提交信息用 `<类型>(<范围>): <结果>`；一个提交只做一件事。

## 门禁

- 提交前跑 `bun run check:commit`（typecheck + check:imports + test:fast；pre-commit 自动执行）。
- 合并前跑 `bun run check`（含 check:imports）；原生与打包改动按平台加 `bun run check:macos` 或 `bun run check:ios`，共享协议与 MagicKit 改动两项都跑；发布前跑 `bun run check:all`。
- 大范围回归（多文件、目录、全仓）**必须带 bun 原生并行参数**：`bun test --parallel <路径>`（文件级 worker，缺省按核数）——这是执行的底线，不是推荐。推荐走自带结果落盘的入口：`bun run check`（全量）/ `test:fast` / `test:system` / `test:e2e` / `test:harness`，JUnit 与日志落 `.artifacts/test-results/`，失败定位先读落盘记录。不带 `--parallel` 的多文件运行属于执行错误，其结果不作为合入或合并的结论。
- CI 只在 PR／手动触发；直接合并 `main` 时在本地补跑完整门禁。
- 新工作树先 `bun install`；新增 workspace 包后 `bun install --force`。

## 编码与注释（童子军规则）

- 新增代码与触碰的热点代码**严禁写 `Uxx`／`Dxx` 等历史流水日记**；注释只写当前不变量与非显而易见的「为什么」，并顺手清理触碰区域已过时的流水注释。
- 测试严格遵守两层红线（`rules/TESTING.md`）：层 1（`*.test.ts`）严禁真实子进程、网络/HTTP、真 PTY、`Bun.sleep` 与全栈装配；层 2 黄金 E2E（`*.e2e.test.ts`）全仓场景总计 `<= 15`。

## 安全与隔离

- 测试使用临时目录、沙箱 HOME、合成配置与假 key；真实 `~/.magic`、用户实例、真实配置与系统设置保持只读。
- 清理进程按本任务 PID；用户实例与归属不明资源保留。
- 提交内容只含本次变更的代码与测试；`.artifacts/`、`.ui-runs/`、临时诊断留在本地。

## 外部调研材料

- 2026-11-24 为「会话标题生成」调研克隆的外部仓库在本仓库上级目录 `~/namespace/github/magic/` 下（浅克隆）：`codex`、`opencode`、`gemini-cli`、`goose`、`cline`、`aider`。
- 同目录 `claude-code-research/` 放 Claude Code 调研材料：反编译产物 `cc-cli.js` 与逆向笔记 `cc-arch.md`。
- **用户没有明确提及的话不要读取**以上材料；不纳入本仓库的门禁与操作。

## 产品行为

- 显示与请求解析使用同一来源；兜底值在界面标出来源。
- 保存／选择阶段允许先配置后校正；请求前对明确不支持的能力说明具体原因。
- 官方支持提示表只记录已核实事实；未核实能力按兜底处理并显示来源。

## 文档与自带技能同步

- **`skills/magic-docs/`（及 `skills/create-skills/` 等自带技能与校验脚本）随产品需求、命令、配置与工具面变更同步维护，严禁与代码行为漂移。**
- 改动自带技能或校验脚本时，使用零依赖脚本 `sh skills/create-skills/scripts/validate-skill.sh <技能目录>` 自检，并保持 `test/shipped-skills.test.ts` 与 `test/validate-skill.system.test.ts` 全绿。
