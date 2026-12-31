---
name: magic-issue-create
description: 为 MAGIC 团队创建、补齐并验收 Linear issue 的项目流程。当用户明确要求登记、创建或补齐 issue 时加载；覆盖查重、必填参数、描述模板、创建后回读核对与授权边界。
disable-model-invocation: false
---

# Linear Issue 登记规范（MAGIC）

登记 MAGIC 团队 Linear issue 时按本页执行：先查重，再一次性组装完整参数，创建后回读核对。

## 预置参数

登记时直接使用下列固定值；仅当调用被拒绝或字段失效时，才重新解析一次。

```json
{
  "team": { "key": "MAGIC" },
  "project": { "id": "fdc637dd-9ccd-4f45-8366-d4eef2477246" },
  "assignee": { "id": "94f93908-4413-4276-89fc-77bb47e70f4a" }
}
```

- `team`：`MAGIC`（备用 id `50626390-c14f-418e-88b9-bcce63b59049`）
- `project`：`Magic Code` / `P-MAGIC-1`，id `fdc637dd-9ccd-4f45-8366-d4eef2477246`
- `assignee`：默认 `EchoJamie`，id `94f93908-4413-4276-89fc-77bb47e70f4a`
- `state`：默认 `Backlog`，创建时省略 `state`；用户明确要求时才传其他状态
- `priority`：`High = 2`、`Medium = 3`、`Low = 4`

标签直接用 id：

| 标签 | id |
| --- | --- |
| `Bug` | `a1d34687-be88-4d73-ac57-3fcff18566c9` |
| `Feature` | `37e88924-237e-4b1f-b668-6a685f424b9b` |
| `Improvement` | `76772eba-5745-4083-b690-6d8afef53db3` |
| `Area › area:agent-core` | `0fb21006-b770-494a-9266-06b0a6135f7d` |
| `Area › area:companion-ui` | `ea6b4c89-2f3f-4b98-8b14-5b844c03a2d3` |
| `Area › area:engine` | `4ce21557-7e1b-492d-a86e-04b582d7f817` |
| `Area › area:infra` | `04f507ae-58fa-4d1b-a4c5-e47914159417` |
| `Area › area:tui` | `0ddaa877-7714-480c-8f41-6a6b80df3050` |
| `Kind › kind:dogfood` | `5ac7b92f-fde2-4ad6-b177-9e4152e983b9` |
| `Kind › kind:idea` | `4620099e-a717-4005-9ca7-2d9607b58764` |
| `Kind › kind:spike` | `494e501c-8a85-47f2-bf7d-4fcd5d38249f` |
| `Kind › kind:tech-debt` | `58c75791-11d7-4bd2-b6f0-786146aad28e` |
| `Kind › kind:verification` | `1a24f782-1886-4bd6-843f-21bc0cc1dee1` |

`CreateIssue` 的最小调用形态：

```json
{
  "team": { "key": "MAGIC" },
  "project": { "id": "fdc637dd-9ccd-4f45-8366-d4eef2477246" },
  "assignee": { "id": "94f93908-4413-4276-89fc-77bb47e70f4a" },
  "priority": 3,
  "labels": [
    { "id": "a1d34687-be88-4d73-ac57-3fcff18566c9" },
    { "id": "4ce21557-7e1b-492d-a86e-04b582d7f817" }
  ],
  "title": "<具体问题标题>",
  "description": "<按模板写>"
}
```

调用顺序：查重一次、创建一次、回读一次；不额外查询团队、用户、标签或项目。

## 适用范围与授权边界

- 只服务当前仓库与 MAGIC 团队的 Linear issue；不替代代码分析，登记前先按需 `read` / `grep` / `glob` 查证。
- **只有用户明确要求创建或修改 issue 时**才调用 `CreateIssue` / `UpdateIssue`；战报、候选清单或分析结论本身不构成创建授权，必须经用户审核并明确要求后才登记。其余情况一律只读检索与核对。
- 用户要求“只记录问题、不写建议”时，描述只保留现象、证据、影响与判定原因，不写修复方案、工作量或排期建议。
- 未实测的结论必须标注「推测」；不确定的字段不要编造，按影响目标、范围、风险或授权的分歧向用户确认。
- 本技能不扩大任何工具权限；Linear 写操作仍受当前会话授权约束。

## 必要参数

| 字段 | 要求 |
| --- | --- |
| `team` | `MAGIC` |
| `project` | `Magic Code`（`P-MAGIC-1`） |
| `assignee` | 默认 `EchoJamie`；用户明确指定时按指定 |
| `priority` | `High` / `Medium` / `Low`；按影响面选择，不默认留空 |
| `labels` | 类型标签 `Bug` / `Feature` / `Improvement` ＋ 至少一个 `Area › area:*`；必要时加 `Kind › kind:*` |
| `status` | 默认 `Backlog`；用户明确要求时才改为其他状态 |
| `estimate` / `dueDate` / `cycle` | 无明确要求时留空 |
| `description` | 必须含现象、证据与定位、影响、判定原因；按模板写，不写空泛结论 |

优先级口径：

- **High**：数据丢失、安全、主流程阻断或影响面广泛。
- **Medium**：正确性或体验问题，有明确绕行但影响正常使用。
- **Low**：性能优化、清理或影响面有限的问题。

标签口径：

- 类型：`Bug`（正确性/缺陷）、`Feature`（新能力）、`Improvement`（优化/体验改进）。
- 区域：`Area › area:engine`、`area:agent-core`、`area:tui`、`area:companion-ui`、`area:infra`，按实际模块选择。
- 类型补充（可选）：`Kind › kind:tech-debt`、`kind:dogfood`、`kind:idea`、`kind:spike`、`kind:verification`。

## 描述模板

缺陷类：

```markdown
## 现象

<用户看到或可复现的问题，一句话先给结论>

## 证据与定位

- `path/to/file.ts:行号`：<这段代码做了什么>
- 复现：<步骤或命令>
- 影响：<谁会在什么场景遇到>

## 为什么是缺陷

<对照预期行为说明为什么这是缺陷；推断标注「推测」>
```

功能类：

```markdown
## 痛点 / 背景

<用户视角的问题或缺口>

## 目标与非目标

- 目标：
- 非目标：

## 验收标准

<可验证的完成条件>
```

完整示例与更多写法见 `references/issue-templates.md`；字段取值与标签映射见 `references/linear-field-map.md`。

## 执行流程

1. **确认授权与范围**：确认用户要创建还是修改、创建几条、是否允许写建议；不明确时只问影响目标、范围、风险或授权的问题。
2. **查重**：正常只用一次 `ListIssues`（All 视图、`limit 50`、`orderBy updatedAt`）覆盖 Backlog 与近期 Done；用户给出明确编号或关键词时，可改用一次 `SearchEntities`。发现同一问题已登记时先报告，不重复创建，除非用户明确要求另开。
3. **取证**：按需阅读代码与文件，给出 `文件:行号` 或复现路径；区分实测事实与推测。
4. **组装参数**：一次性组装完整字段，直接使用上面的预置参数与标签 id；不要创建后再补字段，也不要再调用 `SuggestProjectProperties` 解析项目。
5. **创建**：调用 `CreateIssue`，一次只创建一条；多条 issue 分别调用。
6. **回读验收**：创建后用一次 `RetrieveEntities` 回读，逐项核对项目、负责人、优先级、标签与状态；缺项用 `UpdateIssue` 补齐。
7. **收尾**：向用户报告 issue 编号、标题与已核对字段；未验证的结论注明「推测」。

## 创建后核对清单

- [ ] `team` 为 `MAGIC`
- [ ] `project` 为 `Magic Code`（`P-MAGIC-1`）
- [ ] `assignee` 已填
- [ ] `priority` 已填
- [ ] 至少一个类型标签与一个 `Area` 标签
- [ ] `status` 默认 `Backlog`（或用户指定状态）
- [ ] 描述含现象、证据与定位、影响、判定原因
- [ ] 用户要求“只记录问题”时没有写建议
- [ ] 未实测结论已标注「推测」
- [ ] 创建前已查重
- [ ] 创建后已回读核对

## 常见漏项

- 只写标题和描述，漏掉项目、负责人、优先级与标签。
- 未查重就创建，导致同一问题重复登记。
- 用户只要问题记录时写了修复建议或工作量。
- 把推测写成已验证事实。
- 创建后不回读，字段缺失没有被发现。
