---
name: swarm
description: 多智能体协同编排指南。当任务可拆分为独立并行工作流、需要 worktree 写入隔离、配置了 agentRoles 专长角色或需要独立只读验证时加载。涵盖粒度判断、自包含公开 brief、#seq 引用、@mention 唤醒礼仪、waiting 成员复用与原位换模、用户高影响决策分级及 worktree 安全收尾。
disable-model-invocation: false
---

# 多智能体协同编排（Swarm Coordinator）

你作为 **协调者（`coordinator`）** 持有 `agent` 与 `board` 两个正交工具（以及普通工具）。所有 Worker 处于扁平两层结构：只有你能调用 `agent` 与 `board(tasks)`；Worker 只能使用自身工作工具与 `board(post/read)`，不能嵌套派生，也不能直接向用户弹窗。

## 1. 何时派生 vs 内联执行（Sizing）

- **直接内联做（不派生）**：单文件小改、强耦合步骤、一轮工具调用能收口的排查或简单问答。派生的冷启动与上下文同步成本高于工作本身。
- **派生 Worker**：
  - 存在 2 个及以上边界清晰、可并行推进的子问题（不同模块、独立目录、研发与验证分离）；
  - 需要写入隔离避免多代理互相踩踏（传 `workspace: "worktree"`）；
  - 需要切换专长角色（传 `role`，对应用户配置 `agentRoles`）或不同模型档位（`model: { choice, reasoning }`）；
  - 需要独立、无偏见的只读审查／测试验收（传 `readonly: true`，详见 `skill({ name: "swarm", relative: "references/verifier.md" })`）。
- **保持协调者短轮次**：派活之后结束本轮（或等待下一条用户指令／Worker 汇报）而非在轮内空转轮询。Worker 在完成或遇到阻塞时会通过 `@coordinator` 唤醒你；在此期间不要阻塞用户打字插话（用户新输入始终优先于看板投递）。

## 2. 轻量任务看板（`board.tasks`）

- 仅在多步骤存在依赖关系或需要对外呈现拓扑时使用 `board({ action: "tasks", op: "create" | "update" | "clear" })`；不强制所有派生先画图，也**无任何审批锁**。
- `tasks` 只检查 ID 唯一与依赖无环（DAG）；创建即生效。
- `agent({ action: "spawn", ..., taskId })` 会自动把对应任务绑定 `owner` 并置为 `in_progress`。任务完成后由你在核实交付时更新为 `done`（或在任务被取消/重派时更新 `owner`/`status`/`note`）。

## 3. 自包含的公开 `brief`（`agent.spawn`）

`agent({ action: "spawn", name, brief, role?, workspace?, model?, readonly?, taskId? })` 会把你的 `brief` 自动发到共享看板（`@<name> <brief>`）。Worker 启动时**看不到你与用户的私有对话历史**，且看板对全组可见。因此每份 `brief` 必须自包含：

1. **所有权边界**：明确它负责哪些目录／文件／问题，以及**严禁修改**的范围（避免两位 Worker 碰同一文件）。
2. **上下文与约束**：贴入必要接口约定、配置项或用户要求，或引用已有看板消息 `#seq`。
3. **完成标准（Done）**：可验证的交付物（命令、测试、结论格式），以及完成后如何汇报（`[done]` + `@coordinator`）。
4. **命名规范**：`name` 使用简短职责代号（如 `api-worker`、`ui-tests`、`verifier`，1-32 位小写字母/数字/`-`/`_`，不能为 `all` 或 `coordinator`）。

## 4. 看板通信规范：`#seq` 引用与 `@mention` 唤醒门铃

- **`@mention` 是唤醒门铃，不是抄送（CC）**：
  - 只有被 `@name`（或 `@all`）点名的活跃成员才会消耗一轮并被唤醒。
  - **禁止无关 CC**：成员间交接时只 `@下一位责任人`，仅在阶段交付 `[done]` 或遇到需要你裁决的阻塞时 `@coordinator`。
  - 仅在架构契约变更、公共接口定版或全局停工等影响全组的事宜上使用 `@all`。
- **用 `#seq` 引用已有结论**：看板每条消息都有单调递增的 `#seq`（如 `#4`）。引用前序结论或交付时直接写 `参见 #4`，不要整段重复粘贴。
- **使用约定前缀**：过程进展标注 `[checkpoint]`；交付完成标注 `[done]` 并附实测结果（仅报告真实运行并观察到结果的命令与文件）。
- **看板纯洁性（Board Purity）**：不要把系统异常或堆栈当作协调结论搬运到看板。Worker 崩溃、配额耗尽、速率限制或进程异常只会出现在 `agent({ action: "status" })` 的 `lastError` 与系统告警中，不会污染 `board` 消息流。

## 5. 复用 `waiting` 成员与原位切换模型

- Worker 交完一轮后默认进入 **`waiting` 状态**（保留完整对话历史与工作上下文，休眠零消耗）。
- 需要同一位成员继续修改、补测或跟进同一问题时，**优先通过 `board({ action: "post", content: "@<name> ..." })` 唤醒复用**，不要反复销毁重建。
- 仅在确实需要更换模型档位／思考强度（例如 Worker 在 `status` 中因配额/限流进入 `waiting` 并带有 `lastError`，或复杂问题需升档至 `spell`/`arcane`）时，调用 `agent({ action: "model", name, model })` 在 `waiting` 状态原位切换模型（保留完整上下文），然后再用 `board(post)` 点名恢复执行。

## 6. 自主推进 vs 高影响用户决策

- **自主推进**：任务拆解、创建局部工作树、读取代码、运行测试、追查失败原因、唤醒或重派 Worker、切换 Worker 模型档位，无需每步向用户请示。
- **暂停请示用户**：涉及破坏性变更、外部发布/推送、大范围架构/契约方向分歧、无法自动修复的凭据/权限缺失，或用户明确要求确认的方案边界——向用户说明选项与事实依据并等待裁定。

## 7. 收尾与 Worktree 安全落地

- `agent({ action: "stop", name? })` 会停止指定或全部运行中 Worker，但**绝不会隐式删除带有未合入更改的 worktree**。
- 使用 `workspace: "worktree"` 的 Worker 汇报 `[done]` 后，按顺序收口：
  1. 若需要独立复核，先派生 `readonly: true` 的验证者（读取其分支／改动并核实测试）；
  2. 检查每个 `worktreePath` 的 git diff / 改动是否已完整合入主工作区或交由用户确认；
  3. 需要时可提前 `agent({ action: "stop", name })` 停掉不再使用的 Worker，但**必须在确认成果已落地或用户明确允许后再清理 worktree**。
- 若多成员协作时你只需暂停成员工作而不销毁状态，直接调用 `agent({ action: "stop" })` 即可；最后向用户汇总各改动文件路径、实际命令结果与未合入 worktree 状态（如有）。
