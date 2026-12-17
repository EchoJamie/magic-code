# 独立只读验证指南（`readonly: true`）

当实现类 Worker 提交交付后，对于中等以上改动、跨模块重构、协议迁移或高风险缺陷修复，应派生一位 **`readonly: true`** 的独立验证 Worker（可命名为 `verifier` 或 `qa-<scope>`），避免实现者自测盲区。

## 为什么需要只读验证者

- **工具收窄边界**：`agent({ action: "spawn", ..., readonly: true })` 会把 Worker 的工具严格收敛为只读工具集（`read` / `grep` / `glob` / `ls` / `history_read` / 只读 `plan` / `skill` / 仅限 `action: "list"` 的 `worktree` / `web_fetch` / `web_search`）与 `board`，同时禁用 `write`、`edit`、`exec`、`background`、`agent`、外部 MCP 服务器与 `worktree` 变更操作，既无法篡改被测代码，也无需额外工作树成本（`workspace: "inherit"` 或直接读取被测 worktree 路径）。
- **代替已退役的独立咨询工具**：以往的只读高阶咨询（如独立只读审计）现在统一通过 `agent(spawn, readonly: true, model: ...)` 完成。

## 派发验证者的 Brief 模板

```text
你是独立只读验证者（readonly）。
检查对象：@<worker> 在 #seq 提交的改动（目录/worktree：<path>）。
验收标准：
1. 核对需求/契约点：<逐条列出待核实行为或文件>；
2. 对照边界条件与潜在回归风险进行只读代码审查；
3. 若环境具备可由协调者或原工作区验证的命令输出，核对实测证据是否覆盖全部改动（严禁凭记忆猜结果）。
产出要求：
- 通过：board(post) 发送 `@coordinator [done] PASS（引用 #seq）：<逐项核对事实与文件位置>`；
- 不通过：board(post) 发送 `@<author> [checkpoint] FAIL：<具体文件:行号、复现条件与缺口>`，不要跳过实现者直接代改代码（只读权限也禁止写改）。
```

## 交接闭环

1. 验证者发现问题时，通过 `@<author>` 唤醒尚在 `waiting` 的原作者修改，**不必每次经过协调者中转**；
2. 原作者修完并复测后，在看板用 `#seq` 报告修复并重新 `@verifier`（若原验证者仍为 `waiting`，直接点名复用；若已停止且必要，再新派）；
3. 验证者通过后只点名 `@coordinator [done] ...`，由你决定合入 worktree 与向用户总结交付。
