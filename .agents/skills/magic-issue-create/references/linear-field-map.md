# Linear 字段与标签映射（MAGIC）

## 必要字段

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `team` | `MAGIC` | 团队 key；创建时用 `{ "key": "MAGIC" }` |
| `project` | `Magic Code`（`P-MAGIC-1`） | 固定 id：`fdc637dd-9ccd-4f45-8366-d4eef2477246`；直接使用，不再解析 |
| `assignee` | 默认 `EchoJamie` | 固定 id：`94f93908-4413-4276-89fc-77bb47e70f4a`；用户明确指定时按指定 |
| `priority` | `High = 2`、`Medium = 3`、`Low = 4` | 直接传数值；按影响面选择，不要默认 `No priority` |
| `status` | 默认 `Backlog` | 用户明确要求时才改为其他状态 |
| `estimate` | 留空 | 无明确估点要求时不填 |
| `dueDate` | 留空 | 无明确截止要求时不填 |
| `cycle` | 留空 | 无明确迭代要求时不填 |

## 标签名称与固定 id

正常路径直接按 id 传标签，不再调用 `ListIssueLabels`。

类型标签（三选一）：

| 标签 | id |
| --- | --- |
| `Bug` | `a1d34687-be88-4d73-ac57-3fcff18566c9` |
| `Feature` | `37e88924-237e-4b1f-b668-6a685f424b9b` |
| `Improvement` | `76772eba-5745-4083-b690-6d8afef53db3` |

区域标签（至少一个，按实际模块选择）：

| 标签 | id |
| --- | --- |
| `Area › area:agent-core` | `0fb21006-b770-494a-9266-06b0a6135f7d` |
| `Area › area:companion-ui` | `ea6b4c89-2f3f-4b98-8b14-5b844c03a2d3` |
| `Area › area:engine` | `4ce21557-7e1b-492d-a86e-04b582d7f817` |
| `Area › area:infra` | `04f507ae-58fa-4d1b-a4c5-e47914159417` |
| `Area › area:tui` | `0ddaa877-7714-480c-8f41-6a6b80df3050` |

类型补充标签（可选）：

| 标签 | id |
| --- | --- |
| `Kind › kind:dogfood` | `5ac7b92f-fde2-4ad6-b177-9e4152e983b9` |
| `Kind › kind:idea` | `4620099e-a717-4005-9ca7-2d9607b58764` |
| `Kind › kind:spike` | `494e501c-8a85-47f2-bf7d-4fcd5d38249f` |
| `Kind › kind:tech-debt` | `58c75791-11d7-4bd2-b6f0-786146aad28e` |
| `Kind › kind:verification` | `1a24f782-1886-4bd6-843f-21bc0cc1dee1` |

## 优先级口径

- `High`：数据丢失、安全、主流程阻断或影响面广泛。
- `Medium`：正确性或体验问题，有明确绕行但影响正常使用。
- `Low`：性能优化、清理或影响面有限的问题。

## 查重口径

- 先查 Backlog 与近期 Done，确认没有同一问题。
- 检索方式：`ListIssues` 的 All 视图按 `updatedAt` 排序，或 `SearchEntities` 按关键词/标识符检索。
- 发现重复时先报告已有 issue 编号；除非用户明确要求另开，否则不重复创建。
- 查重只读，不创建、不修改任何 issue。

## 创建后回读

创建后用 `RetrieveEntities` 回读，逐项核对：

- `team` 是否为 `MAGIC`
- `project` 是否为 `Magic Code`（`P-MAGIC-1`）
- `assignee` 是否已填
- `priority` 是否已填
- `labels` 是否含类型标签与区域标签
- `status` 是否符合要求
- 描述是否包含现象、证据与定位、影响、判定原因

缺项用 `UpdateIssue` 补齐；回读结果与预期不一致时先修正再向用户报告。
