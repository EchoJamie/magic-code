# Project（最小锚点）与 Git Worktree 集成方案（含状态栏分支展示）

状态：已落地 · 2026-12-07 核对——worktree 工具族（create/switch/leave/remove）与独立模块已实现并合入 develop（`packages/contracts/src/worktree`、`packages/runtime/resources/src/worktree`、`packages/engine/data/src/worktrees.ts`）；v1.2 建树 submodule 同步与 v1.3 删树脏检均已在工具语义中兑现。  
性质：承接《协作机制DAG化方案.md》D3 预留项，该留白由此关闭。  
修订记录：  
- v1.1：移除 `fs.watch` 实时监听，改为外循环与动作边界按需现读（零轮询、零常驻句柄）；将 `worktree_enter` 拆分为语义单一的 `worktree_create` 与 `worktree_switch`。  
- v1.2：补全 Git submodule 全生命周期处理（`.git` 文件判别、建树同步初始化与对象复用、删树递归脏检与 `deinit`）；将 worktree 实现收敛为高内聚独立模块并经 `@magic/contracts` 暴露统一接口契约。  
- v1.3：删树脏检查忽略主树的 submodule 索引（gitlink）状态，仅检查主树自身改动与各已初始化 submodule 内部未提交改动。

---

## 一、已拍板的决策

1. **三层模型解耦**：
   - **Workspace / Project（持久项目归属）**：代表启动会话时锚定的持久工作区，可以是单 Git 仓库，也可以是包含多个子仓的父目录（例如 `magic/` 下并列多个仓库）。
   - **Session（连续上下文）**：承载从调研、方案讨论、编码实现到收尾交付的完整对话历史；**Worktree 销毁后 Session 不销毁**，平滑回落到 Primary Workspace。
   - **Worktree（临时执行靶面）**：Session 当前挂载的可变检出树，有独立创建/切换/销毁生命周期；未挂载时执行靶面默认即 Primary Workspace。
2. **执行基准统一（Sandbox 收口）**：将文件/搜索工具（`read`/`write`/`edit`/`ls`/`grep`/`glob`）与 `exec` 的相对路径基准统一收口到 `Sandbox` 的会话级 `activeRoot`。切入 worktree 时两者原子切到新树；`exec` 平时 `cd` 子目录游走只更新 `sessionCwd`，不反向污染文件工具的 `activeRoot`；**外部路径不拦截**，读取跨树或仓外文件照常放行。
3. **零摩擦姿态**：延续 `gate.ts` 默认放行原则，**不设跨树写硬拒绝或审批弹窗护栏**。准确性靠「基准统一 + 动态提示词尾块 + 对话流切换锚点 + 跨树写错位轻提示（不拦截）」四件事共同保证。
4. **智能体主导触发 + `/wt` 用户查看**：由智能体通过内置工具主动创建、切入、切回、销毁 worktree（系统提示词提供轻建议）；用户侧提供轻量 `/wt` 命令查看当前工作区的 worktree 台账与占用状态，并保留 `/wt leave` 作为人工切回 Primary 的逃生口。
5. **按 `workRoot` 仲裁占用**：普通独立会话（不同 `workRoot`）禁止同时挂载写入同一 worktree（只读查阅路径不受限）；同一 `workRoot` 下的协调者与 DAG / 协作子 Agent 天然共享同一个已挂载 worktree。
6. **Project 最小落地与安全扁平路径**：本期仅建立 Project 最小锚点与 Worktree 登记台账，不做项目级共同记忆等完整项目体系。Magic 托管新建的 worktree 固定落盘在 `<magic.base>/worktrees/<projectId>/<alias>` 两级扁平目录，**绝不使用原始 `<repo>/<branch>`**（规避分支名含 `/` 如 `feat/work-graph` 造成的目录层级错乱与路径解析歧义）。
7. **Git Submodule 闭环（不碰项目包依赖）**：不托管 `bun install` 等项目依赖，但完整处理 Git submodule——精确区分 `.git` 文件属于 linked worktree 还是 submodule，建树时按主树已初始化集合同步初始化，删树时做递归脏检并在移除前自动 `deinit`。
8. **高内聚模块化 + 契约暴露**：遵循仓库「域 → 契约」与「fs 边界仅限 `@magic/data` · `@magic/resources`」守护纪律，Worktree 对外接口契约集中于 `@magic/contracts`，核心实现收敛于独立内聚模块 `packages/runtime/resources/src/worktree/`，其余包仅通过契约接口薄接线。
9. **统一设计、分切片落地**：状态栏分支展示（TUI 状态行 + `/status` + macOS 状态栏面板）与 Project/Worktree 机制同源设计，分 3 个独立可验切片推进。

---

## 二、边界与不变量

| 编号 | 不变量 | 保护的约束 |
|---|---|---|
| **I1** | **归属恒定**：`sessions.workspace` 永不因切入/切出/销毁 worktree 而改写 | `/resume` 分组、记录归属、macOS 菜单栏 `project` 展示始终锚定 Primary Workspace |
| **I2** | **执行基准同源**：进入 worktree `W` 时，`sandbox.activeRoot`、`sandbox.sessionCwd`、`sandbox.previousCwd` 原子切到 `W.path`；退出或销毁回落 `primaryRoot`；普通 `exec` 中的 `cd` 仅改 `sessionCwd` | 消除「文件工具在 A、`exec` 在 B」的分裂，同时不破坏仓相对路径习惯 |
| **I3** | **扁平安全路径**：托管目录固定为 `<magic.base>/worktrees/<projectId>/<alias>`；`projectId` 为 `<slug>-<sha256(primaryRoot)[0..7]>`；`alias` 仅允许 `[a-z0-9._-]`，`/` 折叠为 `-`，严禁 `/` 与 `..` | 彻底规避含 `/` 分支名导致的嵌套目录、清理误删与同名工作区碰撞，并受 `MAGIC_HOME` 沙箱隔离 |
| **I4** | **`workRoot` 唯一写占**：同一 worktree 在台账中至多由一个 `workRoot` 活跃挂载；同 `workRoot` 的协调者与协作成员共享；不同 `workRoot` 挂载冲突时明确拒绝并报出占用者 | 防止双终端并发改同一棵树互相踩踏，同时天然支持 DAG 并行协作同树作业 |
| **I5** | **磁盘实况优先对账**：外部终端手动 `git worktree remove`、`git switch` 或删除目录后，列表/切换/恢复/状态栏以磁盘与 `git-common-dir` 实况为准自动对账；`.git` 文件以 `<gitDir>/commondir` 严格区分 linked worktree 与 submodule | 不因台账滞后卡死会话，也不把 submodule 误认成 worktree 或算错公共仓库 |
| **I6** | **零摩擦放行**：不拦截任何外部路径读取或写入，不增加审批弹窗；仅在挂载了 worktree 且写操作/`exec` 落入同仓另一棵工作树时附一行尾注轻提示 | 保持工具低摩擦手感，同时让模型第一时间察觉错位 |
| **I7** | **不可用即省掉**：工作区不是 Git 仓库（如多仓父目录）且未挂载 worktree 时，分支读数为 `null`，状态行分支格整格省掉 | 不编词、不占位、不猜测父目录下该显示哪一个子仓分支 |
| **I8** | **模块内聚与契约隔离**：对外暴露的接口与端口全部定义在 `@magic/contracts`，核心逻辑收拢在独立 `worktree` 模块；`@magic/tools`/`@magic/host`/`@magic/shell` 不直接触碰 Git CLI、`.git` 文件解析或 SQLite 表细节 | 严格满足 `test/scaffold.test.ts` 的七组工程边界守卫，且随时可无痛演进为独立 `@magic/worktree` 包 |

---

## 三、现状接缝与模块化架构

### 3.1 现有代码接缝（代码核实）

以下结论均基于当前仓库源码核实：

- **路径解析分裂点**：
  - [workspace.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/workspace.ts#L114-L126) 的 `defaultRoot()` 在构造期定死；
  - [sandbox.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/sandbox.ts#L108-L165) 已承接 `exec` / `read` / `write` / `list` / `match`，且维护了可变的 `sessionCwd` / `previousCwd`；
  - [dispatch.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/tools/src/dispatch.ts#L207-L224) 中 `exec` 走了 `sessionAware`（由 `sandbox.sessionCwd()` 决定基准），而 `read`/`write`/`edit`/`ls`/`grep`/`glob` 直接调用 `workspace.resolve(path)`（死盯 `defaultRoot()`）。
- **发现与执行跟随点**：
  - [rules.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/rules.ts#L222-L223)、[skills.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/skills.ts#L286)、[materials.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/materials.ts#L167)、[background.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/resources/src/background.ts#L233) 消费 `WorkspaceService`。切入 worktree 时需要让规则/技能/后台执行默认基准随活跃靶面联动，而不改持久归属 `sessions.workspace`。
- **数据层与持久化**：
  - [schema.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/data/src/schema.ts#L27-L64) 当前 `SCHEMA_VERSION = '5'`，已有 v3→v4 原地 `ALTER TABLE` 迁移模板（A3：不删不重建）；
  - [store.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/data/src/store.ts#L204-L205) 提供 `anchorSessionWorkspace`。
- **宿主调度与 DAG 协作**：
  - [executor.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/host/src/executor.ts#L135-L170) 在接续会话时读取 `session.workspace` 覆盖 `cwd` 并调用 `assemble`；
  - [lifecycle.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/host/src/manager/lifecycle.ts#L27-L94) 的 `workRoot(session)` 天然把主会话与其派生的协作成员归为同一根，`startMember` 在此拉起成员执行者；
  - [factory.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/assembly/src/agent-assembly/factory.ts#L6-L120) 已模板化四类 `AgentProfile`（`main` / `dag-worker` / `delegate` / `consultation`），可直接控制工具可见性。
- **动态提示词先例**：
  - [background.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/conversation/src/prompt/background.ts#L89-L92) 与 [assembly.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/conversation/src/prompt/assembly.ts#L58-L76) 已建立「静态 4 段 + 动态尾块（每请求现取）」结构，可同构复用于当前 worktree 注入。
- **三端状态展示**：
  - 契约与设置：[config.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/contracts/src/shared/config.ts#L325) 的 `StatusLineCell`、[settings/config.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/boards/settings/config.ts#L288-L322) 的 `STATUS_LINE_CELLS` 与 `STATUS_LINE_DEFAULT`；
  - TUI：[status.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/components/status.ts#L176-L191) 与 [shell-status.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/shell-status.ts#L21-L69)；
  - macOS：[native.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/contracts/src/conversation/native.ts#L32-L50) 的 `NativeWork`、[native-projection.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/host/src/native-projection.ts#L30-L52)、[NativeWire.swift](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/apps/macos/MagicCode/Runtime/NativeWire.swift#L85-L140)、[StatusPanel.swift](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/apps/macos/MagicCode/StatusBar/StatusPanel.swift#L186-L198)。

### 3.2 模块边界与对外接口契约（内聚设计）

结合 [scaffold.test.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/test/scaffold.test.ts#L1-L72) 的包边界守卫（「非装配包只依赖 `@magic/contracts`」「域包文件系统触达仅限 `@magic/data` · `@magic/resources`」「公开面仅从包根 `exports['.']` 导出」），Worktree 能力采用**契约先行 + 模块收拢**设计，不把逻辑散落到工具层、对话层或宿主层：

1. **接口契约层（`packages/contracts/src/worktree/`，由 `@magic/contracts` 根入口导出，零运行时依赖）**：
   - `types.ts`：`GitContext`、`ProjectRecord`、`WorktreeRecord`、`WorktreeView`、`WorktreeCandidateRepo`、`CrossTreeHint`、`WorktreeCreateInput` / `WorktreeSwitchInput` / `WorktreeRemoveInput`、`WorktreeOperation` / `WorktreeOperationReply`。
   - `ports.ts`：定义两个正交端口：
     - **`WorktreeStore`（数据域持久化端口）**：`ensureProject`、`listWorktrees`、`getWorktree`、`upsertWorktree`、`markRemoved`、`claimOwner`、`releaseOwner`、`sessionActiveWorktree`、`setSessionActiveWorktree`。
     - **`WorktreePort`（对外唯一业务门面）**：
       ```ts
       export interface WorktreePort {
         readGitContext(dir: string): GitContext | null
         list(input?: { readonly repo?: string }): Promise<WorktreeListResult>
         create(input: WorktreeCreateInput): Promise<WorktreeActionResult>
         switch(input: WorktreeSwitchInput): Promise<WorktreeActionResult>
         leave(): Promise<WorktreeLeaveResult>
         remove(input?: WorktreeRemoveInput): Promise<WorktreeRemoveResult>
         reconcileOnResume(session: SessionId): Promise<WorktreeReconcileResult>
         checkCrossTreeWrite(targetAbsolute: string): CrossTreeHint | null
       }
       ```
2. **高内聚实现模块（`packages/runtime/resources/src/worktree/`，经 `@magic/resources` 导出）**：
   - `index.ts`：模块唯一对外入口（`createWorktreePort(deps)`）与纯读 helper（`readGitContext`），对外仅暴露契约定义的 `WorktreePort`。
   - `git-read.ts`：纯 `fs` 按需读取 `.git` 与 `HEAD`，严格区分主仓 / linked worktree / submodule。
   - `git-cli.ts`：Git CLI 窄适配，集中处理 `discoverWorkspaceRepos`、`inspectRepo`、`createWorktree`、`removeWorktree` 以及 submodule 初始化/递归脏检/`deinit`。
   - `paths.ts`：`projectId` 与 `alias` 派生、扁平路径安全校验、多仓一层探测。
   - `service.ts`：核心业务编排（台账与磁盘实况合并、`workRoot` 占用仲裁、恢复对账、跨树写轻提示判定），仅依赖 `WorktreeStore` 契约与自身子模块。
3. **外围薄接线（只认契约端口）**：
   - `@magic/data`：实现 `WorktreeStore`（SQLite 事务读写）。
   - `@magic/tools`：新增薄适配 `worktree-tools.ts`，只调用注入的 `WorktreePort`（并在 `dispatch.ts` 调用 `checkCrossTreeWrite`）。
   - `@magic/host` / `@magic/assembly`：在 Engine 侧用 `WorktreeStore` + `worktree` 模块完成唯一写者仲裁与跨进程帧转发，向 `tools` / `conversation` 注入 `WorktreePort`。
   - **独立拆包平滑演进**：因为内外部边界已完全切在 `@magic/contracts`，未来如需要把模块独立为 `packages/worktree`（`@magic/worktree`），只需整体搬移目录并在 `test/scaffold.test.ts` 的 `PACKAGE_TABLE` 与 fs 白名单登记，调用方零重写。

---

## 四、Project 最小实体、目录布局与持久化（Schema v5 → v6）

### 4.1 物理目录布局（托管 Worktree）

Magic 创建并托管的 worktree 统一落于 `<magic.base>/worktrees/<projectId>/<alias>`，天然受 `MAGIC_HOME` 测试沙箱隔离：

1. **`projectId` 生成规则**：
   - 取 `primaryRoot`（`workspace.roots()[0]` 的 `realpath`）的末段名转为小写安全 slug（非 `[a-z0-9-]` 替换为 `-`，截断 ≤ 24 字符，空则回退 `proj`），拼上 `sha256(primaryRoot)` 前 8 位十六进制，即 `<slug>-<hash8>`（例：`magic-a1b2c3d4`）。
   - 同时保留 `primaryRoot` 作为唯一键查表，目录名称既可读又无碰撞风险。
2. **`alias` 派生与校验规则**：
   - 缺省派生：单仓工作区取 `sanitize(branch)`；多仓工作区（Primary 非 Git 仓或含多个子仓）取 `sanitize(repoName + '-' + branch)`。
   - `sanitize(raw)`：转小写，将 `/`、空白及非法字符折叠为单个 `-`，仅保留 `[a-z0-9._-]`，去掉首尾 `-` 与 `.`，截断 ≤ 48 字符，禁止 `.`、`..` 与空串。
   - 冲突处理：同一 `projectId` 下若 `alias` 已被另一路径或活跃/历史记录占用，自动追加 `-2`、`-3`（或允许调用方显式传合法 `alias`）。
   - 示例：在父目录 `magic/` 下为子仓 `magic-code` 的 `feat/work-graph-goal` 分支建树 → `<magic.base>/worktrees/magic-xxxxxxxx/magic-code-feat-work-graph-goal`。

### 4.2 托管态与外部纳管态

- **托管（`managed = 1`）**：由 Magic 在 `<magic.base>/worktrees/<projectId>/<alias>` 下创建的 worktree。`worktree_remove` 清理时允许直接移除目录。
- **外部纳管（`managed = 0`）**：用户自己在仓库外部或同级手工创建的 worktree（如 `../magic-code-hotfix`）。`worktree_list` 可发现并纳管进台账，`worktree_switch` 可切入，`owner_work_root` 同样参与占用仲裁；`worktree_remove` 默认拒绝删除非托管外部目录（除非显式传 `forceExternal: true` 且工作树干净），防止误删用户手工目录。

### 4.3 SQLite Schema 迁移（v5 → v6）

沿用 [schema.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/data/src/schema.ts#L306-L377) 的 additive 原地迁移规范（保留全部用户数据，不删不重建）：

1. **新增表 `projects`（最小项目锚点）**：
   ```sql
   CREATE TABLE IF NOT EXISTS projects (
     id           TEXT PRIMARY KEY,
     primary_root TEXT NOT NULL UNIQUE,
     name         TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   );
   ```
   - 懒登记（`ensureProject(primaryRoot, now)`）：会话或 worktree 操作首次涉及某 `primaryRoot` 时按需插入/返回，不强迫迁移历史会话。
2. **新增表 `worktrees`（项目下工作树台账）**：
   ```sql
   CREATE TABLE IF NOT EXISTS worktrees (
     id              TEXT PRIMARY KEY,
     project_id      TEXT NOT NULL,
     repo_common_dir TEXT NOT NULL,
     repo_name       TEXT NOT NULL,
     alias           TEXT NOT NULL,
     path            TEXT NOT NULL UNIQUE,
     branch          TEXT,
     managed         INTEGER NOT NULL CHECK (managed IN (0, 1)),
     owner_work_root TEXT,
     state           TEXT NOT NULL CHECK (state IN ('active', 'removed')),
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     UNIQUE (project_id, alias)
   );
   CREATE INDEX IF NOT EXISTS worktrees_by_project ON worktrees (project_id, state);
   CREATE INDEX IF NOT EXISTS worktrees_by_owner   ON worktrees (owner_work_root);
   CREATE INDEX IF NOT EXISTS worktrees_by_repo    ON worktrees (repo_common_dir, state);
   ```
3. **`sessions` 表新增可空列**：
   - `ALTER TABLE sessions ADD COLUMN active_worktree TEXT`（存放当前挂载的 `worktrees.id`，`NULL` 表示位于 Primary Workspace）。
   - 迁移逻辑：v5 → v6 为可空新增列 + 新建两张表；同步更新 `assertColumns(db, SESSIONS_TABLE, [..., 'active_worktree'], databasePath)`。

---

## 五、Git 窄适配层与按需分支观测（`resources/src/worktree/`）

在 `packages/runtime/resources/src/worktree/` 的 `git-read.ts` 与 `git-cli.ts` 集中封装全部 Git 读取与子进程调用，外部系统命名与边界完全收敛在模块内。

### 5.1 统一读模型 `GitContext`

```ts
export type GitContext = {
  /** 当前观测目录（activeRoot 或 primaryRoot） */
  readonly root: string
  /** 所在工作树根目录（realpath） */
  readonly worktreeRoot: string
  /** 共享 .git 公共目录（git-common-dir，realpath），用于同仓判定 */
  readonly commonDir: string
  /** 仓名（主工作树目录 basename） */
  readonly repoName: string
  /** 分支名；detached HEAD 时为 null（由 shortSha 补充） */
  readonly branch: string | null
  /** detached HEAD 时的 7 位短 commit；正常分支时可为 undefined */
  readonly shortSha?: string
  /** 是否为 linked worktree（.git 为文件且 <gitDir>/commondir 存在） */
  readonly isWorktree: boolean
  /** 是否为 submodule（.git 为文件且无 commondir，指向宿主 .git/modules/...） */
  readonly isSubmodule: boolean
  /** 托管 alias（若已登记） */
  readonly alias?: string
}
```

### 5.2 纯文件系统按需读取（零子进程、零后台监听）

状态栏与上下文分支读数走纯 `fs` 按需读取，**不设轮询定时器、不设后台常驻 `fs.watch` 句柄**（空闲时零开销、不泄漏文件描述符）：
1. 从目标目录 `dir` 向上逐级查找 `.git`（遇到挂载边界或根目录停止）。找不到 ⇒ 返回 `null`（如多仓父目录未切入子仓时）。
2. 判断 `.git` 类型（**严格区分 linked worktree 与 submodule**）：
   - **`.git` 为目录**：主工作树，`gitDir = .git`，`commonDir = .git`，`isWorktree = false`，`isSubmodule = false`。
   - **`.git` 为文件**：解析首行 `gitdir: <path>`（相对路径基于 `.git` 所在目录展开并 `realpath`）得 `gitDir`，随后检查 `<gitDir>/commondir`：
     - **存在 `<gitDir>/commondir`**：确认为 **linked worktree**（`isWorktree = true`, `isSubmodule = false`），读取并基于 `gitDir` 展开 `realpath` 得 `commonDir`；
     - **不存在 `<gitDir>/commondir`**：为 **submodule**（`isWorktree = false`, `isSubmodule = true`，其 `gitDir` 通常位于宿主仓 `.git/modules/<name>`），此时 `commonDir = gitDir`（不能像早期假设那样回退 `dirname(dirname(gitDir))`，否则会把多个不相干的 submodule 或宿主仓混成同一个 `commonDir`）。
3. 读取 `<gitDir>/HEAD`（单行去空白）：
   - 以 `ref: refs/heads/` 开头 ⇒ `branch = line.slice('ref: refs/heads/'.length)`；
   - 40/64 位十六进制 SHA ⇒ `branch = null`, `shortSha = line.slice(0, 7)`；
   - 其他非常规 ref ⇒ `branch = line.replace(/^ref:\s*/, '')`。
4. **外循环与动作边界驱动刷新**（微秒级读取，仅在读数与上次缓存不一致时推送 `git.state`）：
   - **启动与接回**：Executor `boot()` 与 `/resume` 恢复时；
   - **对话外循环边界**：每轮 `turn.start` 与 `turn.end`；
   - **工具与命令动作之后**：`worktree_create` / `worktree_switch` / `worktree_leave` / `worktree_remove` 成功后，以及每次 `exec` 工具结束之后（覆盖模型在 shell 内执行 `git checkout` / `git switch` 的情形）；
   - **按需查询与用户刷新**：执行 `/wt`、`/status`、`/connect`，以及 macOS 面板触发 `native.refresh` / `projectWorks` 投影时现读同步。

### 5.3 低频写适配（`git` CLI）、多仓发现与 Submodule 生命周期

以下操作仅在工具调用或 `/wt` 时触发，使用 `Bun.spawn` 参数数组化调用（不经过 shell 拼接）：
- **`discoverWorkspaceRepos(primaryRoot)`**：
  - 若 `primaryRoot` 自身是 Git 仓（含带有 submodule 的主仓）⇒ 直接返回 `[inspectRepo(primaryRoot)]`，**不把其内部 submodule 拆成独立工作区仓库**；
  - 若 `primaryRoot` 本身不是 Git 仓（多仓父目录）⇒ 仅扫描 `primaryRoot` 下**一层直接子目录**（跳过隐藏目录与 `node_modules`），对其中的 Git 仓调用 `inspectRepo` 返回候选仓库列表。
- **`inspectRepo(dir)`**：执行 `git -C <dir> rev-parse --show-toplevel --git-common-dir` 与 `git -C <dir> worktree list --porcelain`，产出主工作树及全部现有 worktree 的真实路径、HEAD 分支、`detached`、`locked`、`prunable` 状态。
- **`createWorktree({ mainRoot, commonDir, targetPath, branch, base, createBranch })`**：
  1. **建树**：
     - 若 `createBranch` 为真或本地尚无该分支：校验 `base`（缺省 `HEAD`）并执行 `git -C <mainRoot> worktree add -b <branch> <targetPath> <base>`；
     - 若分支已存在且未被其他 worktree 检出：执行 `git -C <mainRoot> worktree add <targetPath> <branch>`；
     - 若分支已被其他 worktree 检出：直接解析报错提示「分支 `<branch>` 已检出在 `<otherPath>`，请改用 `worktree_switch` 切入或更换分支名」，不强行 `--force`。
  2. **Submodule 同步初始化**（不涉及 `bun install` 等项目包依赖）：
     - 检查 `<targetPath>/.gitmodules` 是否存在；存在时先在 `mainRoot` 跑 `git -C <mainRoot> submodule status` 识别**主工作树原本已初始化**的 submodule 集合（跳过 `-` 前缀的未初始化项，避免强拉用户从未启用的可选 submodule）；
     - 对每条已初始化的 submodule，若对应 `<mainRoot>/<subPath>` 已有本地仓，优先执行：
       `git -C <targetPath> submodule update --init --recursive --reference <mainRoot>/<subPath> --dissociate -- <subPath>`
       （本地对象复用加速克隆，且 `--dissociate` 拷贝必要对象后立刻解除 alternates 关联，保证将来 `mainRoot` 或 worktree 各自销毁时互不留悬空引用）；若环境或局部情形不支持 `--reference` 则回退 `git -C <targetPath> submodule update --init --recursive -- <subPath>`；
     - 若离线或部分 submodule 远端拉取失败：**不静默吞错，也不回滚删掉已建好的 worktree**，在返回结果中如实列出成功与失败的 submodule 路径及原因。
- **`removeWorktree({ commonDir, targetPath, force })`**：
  1. 禁止移除主工作树（`targetPath === mainWorktreePath`）；
  2. **递归脏检**（忽略主树的 submodule 索引状态）：
     - 主树自身执行 `git -C <targetPath> status --porcelain --ignore-submodules=all`（忽略主树对 submodule gitlink 索引的差异，仅检查主树自身未提交修改与未跟踪文件）；
     - 对已初始化的 submodule（含递归嵌套）分别在其目录内执行 `git -C <subPath> status --porcelain --ignore-submodules=all`，仅检查 submodule 内部未提交改动与未跟踪文件；
     - 未传 `force` 时，主树自身或任一 submodule 内部存在未提交修改/未跟踪文件即明确拒绝，并点名出脏的路径或 submodule 名称；仅主树 submodule 索引变化不阻断移除。
  3. **先 `deinit` 后移除**（解决 Git 原生限制：`git worktree remove` 默认拒绝移除含已初始化 submodule 的工作树）：
     - 若存在已初始化的 submodule，先执行 `git -C <targetPath> submodule deinit --all`（当显式传 `force: true` 时附 `--force`）；
     - 再执行 `git worktree remove`（显式 `force: true` 时附 `--force`）并补充 `git worktree prune`。

---

## 六、执行面联动（Sandbox + Dispatch + 规则 + 动态提示词）

### 6.1 `WorkspaceService` 不变，`Sandbox` 统一承接活跃执行靶面

- **`WorkspaceService` 保持构造期不可变**：继续锚定 Primary Workspace（`roots()`、`declaredRoots()`、`defaultRoot()`），保护现有权限上下文、会话归属、工作笔记与全量既有测试零回归。
- **扩展 `Sandbox` 契约端口**（[ports.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/contracts/src/ports.ts#L369-L400)，加可选方法以兼容旧替身）：
  ```ts
  activeRoot?(): string
  setActiveRoot?(root: string | null): void
  ```
- **在 `createSandbox`（`sandbox.ts`）中实现原子切换**：
  - 内部维护 `activeBase = workspace.defaultRoot()`（`null` 时回到 `workspace.defaultRoot()`）；
  - `setActiveRoot(root)`：校验目标为可达目录后，**同时更新** `activeBase = realpath(root)`、`sessionCwd = activeBase`、`previousCwd = activeBase`；
  - `usableDirectory(sessionCwd)` 失效时的兜底回退从 `workspace.defaultRoot()` 改为 `activeBase`；
  - 新增导出 `resolveInSandbox(path: string): ResolvedPath`（或暴露于 `sandbox` 供 `dispatch.ts` 调用），相对路径按 `activeBase` 解析，命中 `workspace` 根则附带 `root`，**根外不报错**。

### 6.2 `dispatch.ts` 工具统一基准与「零拦截错位轻提示」

1. **统一相对路径解析**：
   - 在 [dispatch.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/runtime/tools/src/dispatch.ts#L207-L224) 中，`read` / `write` / `edit` / `ls` / `grep` / `glob` 先查 `ownNote`（工作笔记优先规则不变）；若非工作笔记，则使用 `sandbox.activeRoot?.()` 作为相对路径基准解析为绝对路径（无 `activeRoot` 时回落 `workspace.resolve(path)`，兼容旧单测）。
   - 结果：**一旦切入 worktree，文件工具和 `exec` 默认都在新树根下工作；传绝对路径读主仓或其他目录完全畅通**。
2. **跨树写入错位轻提示（零拦截）**：
   - 仅当会话当前挂载了 worktree（`activeBase !== primaryRoot` 且当前处于 Git 工作树 `W`）时启用；
   - 当 `write` / `edit` 目标路径解析到的 `commonDir === W.commonDir` 但 `worktreeRoot !== W.worktreeRoot` 时：**照常执行并成功返回**，仅在结果文本尾部附注一行：
     `[提示：本次写入落在同仓另一工作树「<otherBranch>」（<otherRoot>），当前活跃 worktree 为「<activeBranch>」。]`
   - 当 `exec` 执行结束后 `sandbox.sessionCwd()` 停留在同 `commonDir` 的另一棵工作树（或显式 `cd` 离开当前 worktree 后执行了写命令），同样仅在回执尾部附注一行提醒，**绝不拦截**。

### 6.3 规则、技能、材料与后台命令联动

- **项目规约与技能**（`rules.ts`、`skills.ts`、`materials.ts`）：
  - 在 `shared-resources.ts` 中为发现面构造一个跟随 `sandbox.activeRoot()` 的只读视图适配器（若 `activeRoot` 在 Primary 之外，则按 `[activeRoot, ...primaryRoots]` 去重作为规约与技能查找根）。切入新分支 worktree 后，该分支上的 `AGENTS.md` / `.magic/rules/**` 变更在下一轮自动生效，且不改动 `sessions.workspace`。
- **后台命令（`background.ts`）**：
  - `BackgroundRunning` 增加可选 `cwd` / `worktree` 标注；切走或移除 worktree 前检查 `background.running()`，若仍有进程在旧 worktree 运行，不强杀后台进程，但在工具回执与切换提示中明确提醒模型「尚有后台命令 `<id>` 运行于 `<oldPath>`」，并在销毁前拦截 `worktree_remove`（防止删掉正在跑构建的目录）。

### 6.4 动态提示词尾块与轻建议

1. **静态行为指引加轻建议**（`packages/runtime/conversation/src/prompt/sections.ts`）：
   - 在 `tools`（或 `conduct`）段末追加克制的 2–3 行指引：说明当任务从探查/规划转入实际代码修改，或需要并行/临时隔离处理另一个分支问题时，优先考虑使用 `worktree_create` 新建独立 worktree 或用 `worktree_switch` 切入已有 worktree（切入前确认基线仓库，完成后视情况通过 `worktree_leave` / `worktree_remove` 收尾）；未必要隔离的小查询或纯只读分析无需建树。
2. **动态尾块 `WORKTREE_BLOCK_ID`**（沿用 `background.ts` 同款模式）：
   - 在 `packages/runtime/conversation/src/prompt/assembly.ts` 新增 `WORKTREE_BLOCK_ID = 'worktree'`（`## 当前工作树`）；
   - 新增 `withWorktreeContext(base, info)`，每轮请求模型前现取当前 `GitContext`（含 `primaryRoot`、当前挂载 worktree 路径/仓库/分支、以及「文件工具与 `exec` 默认相对基准已切至此目录，前文规划阶段的 Primary 绝对路径仅作只读参考」）。
   - **未挂载 worktree 时**：若工作区自身是单 Git 仓，可注入极简一行（当前目录与分支）；若是非 Git 父目录且未挂 worktree，不额外注废话。
   - 效果：**Prompt Cache 静态前缀零破坏**，且 `/compact` 压缩历史后新上下文仍精准锚定当前工作树。
3. **对话流切换锚点**：
   - 每次 `worktree_create` / `worktree_switch` / `worktree_leave` 成功时，向当前会话发送系统通知事件/条目（不阻塞轮次），在对话记录与用户屏幕上留下一句明确的边界分隔（如「已切入 worktree `feat/xxx`（`/path/...`），后续相对路径与命令均基于此目录」）。

---

## 七、Engine 唯一写者仲裁、协议帧与 DAG 协作继承

### 7.1 线协议扩展

在 `packages/contracts/src/scheduling/run-wire.ts` 与 `packages/contracts/src/conversation/events.ts` 新增窄帧：

1. **Executor ↔ Manager 事务仲裁帧**（比照 `collaboration.request` / `collaboration.reply`）：
   - `ExecutorToManager` 新增 `{ t: 'worktree.request', requestId: string, request: WorktreeOperation }`
   - `ManagerToExecutor` 新增 `{ t: 'worktree.reply', requestId: string, reply: WorktreeOperationReply }`
   - 支持动作：`list`、`create`、`switch`、`leave`、`remove`、`sync`（对账外部变动）。
   - Manager 侧作为 SQLite **唯一写者**，在一个事务内完成 `ensureProject` + 磁盘/Git 校验 + `owner_work_root` 占用仲裁 + 更新 `worktrees` 与 `sessions.active_worktree`，彻底避免多终端并发抢占同一 worktree。
   - **无常驻 Engine / 单测降级**：`AssembleOptions` 通过可选 `worktreeArbitrator` 端口接线；未注入时（如纯内存/单测直连）回落本进程直调 `recordsStore` 同一事务逻辑。
2. **状态栏与控制面刷新事件（瞬时，不落记录条目）**：
   - `EventKind` 新增 `'git.state'`（加入 `TRANSIENT_EVENT_KINDS`，不落 `entries`/`events` 持久账，不污染历史回放）：
     ```ts
     export type GitStateEventData = {
       readonly primaryRoot: string
       readonly activeRoot: string
       readonly git: GitContext | null
     }
     ```
   - 触发时机：由外循环与动作边界驱动——执行者启动 `boot()`、每次 `turn.start` / `turn.end`、每次 `worktree_create` / `worktree_switch` / `worktree_leave` / `worktree_remove` 成功后、每次 `exec` 结束之后，以及 `/wt`、`/status`、`/connect` 查询刷新时按需现读（读数变化才发帧，不设后台监听或轮询）。
   - `ControlCommand` 新增读侧命令 `{ type: 'worktree.list', requestId: string }` 与人工切回逃生命令 `{ type: 'worktree.leave', session?: SessionId }`，对应响应事件 `'worktree.catalog'`（瞬时）。

### 7.2 DAG 与多 Agent 协作继承

复用现有 `workRoot(session)`（[lifecycle.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/host/src/manager/lifecycle.ts#L27)）将主会话与协作成员天然视为同一工作占有人：

1. **成员启动继承**：
   - 在 `lifecycle.ts` 的 `startMember(agent)` 中，查 `workRoot(agent.sessionId)` 对应主会话的 `active_worktree`；若存在且目录有效，将 `activeWorktreeRoot` 一并传给 `ctx.spawn(...)`（以及写入 `ExecutorOptions`），使 DAG worker / delegate 启动即把 `sandbox.activeRoot` 落在协调者当前挂载的 worktree 上。
   - 注意：`agent.workspace` 仍保持 Primary Workspace（满足 `session.ts` 第 138 行的一致性校验），不破坏持久归属与协作恢复。
2. **协作进行中的切换安全阀**：
   - 当同一个 `workRoot` 下存在**非 retired 且有在途运行或未结委派**的协作成员时，主会话尝试 `worktree_create` / `worktree_switch` / `worktree_leave` / `worktree_remove` 直接返回明确报错：「当前存在运行中/未交付的协作成员（列出成员名），请等待交付或停止后再切换/移除工作树」，防止协调者中途把子 Agent 脚下的工作目录抽走。
3. **工具权限模板收敛**（[factory.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/assembly/src/agent-assembly/factory.ts#L6-L30)）：
   - `dag-worker` / `delegate` 默认仅开放只读 `worktree_list`；`worktree_create` / `worktree_switch` / `worktree_leave` / `worktree_remove` 列入 `WORKER_FORBIDDEN_TOOLS`，确保工作树切换权收拢在协调者/主会话。

### 7.3 恢复与销毁对账（`/resume`）

Executor 在 `boot()` 加载历史会话时读取 `sessions.active_worktree`：
1. 为 `null` ⇒ 正常落于 Primary Workspace；
2. 非空 ⇒ 检查对应 `worktrees` 记录的路径是否存在且仍属于该 `repo_common_dir`：
   - 有效 ⇒ 同步 Git 当前真实分支（若用户在外部终端 `git switch` 了，自动更新台账 `branch`），将 `sandbox.setActiveRoot(wt.path)` 挂回，发送 `git.state`；
   - 目录已不存在（用户在外部 `git worktree remove` 或手动删除）⇒ 通过仲裁器将该 worktree 标记 `removed`、`sessions.active_worktree` 清为 `NULL`，平滑回落 Primary 并向模型与用户落一条提示通知（「原工作树已不存在，已自动回到主工作区」），**绝不崩溃或拒绝恢复**。

---

## 八、工具面、用户命令与三端状态栏

### 8.1 内置工具（5 件）

在 `packages/runtime/tools/src/worktree-tools.ts` 定义，权限归类为常规工具（默认放行）。创建与切换刻意拆分为两个单一语义工具，降低模型误判：

| 工具名 | 参数 | 行为与返回值 |
|---|---|---|
| `worktree_list` | `repo?: string` | 发现当前项目下的仓库与全部 worktree（合并 `git worktree list` 实况与台账占用者），标注 `active`（本会话）、`busy`（其他 `workRoot` 占用）、`free`（空闲）与 `managed` 标记 |
| `worktree_create` | `branch: string`, `repo?: string`, `base?: string`, `alias?: string`, `createBranch?: boolean` | 从基线**新建**托管 worktree 并立即切入；若仓库含 `.gitmodules` 且主树已初始化对应 submodule，自动同步初始化（`--reference --dissociate` 本地对象复用）。若目标分支已有对应 worktree（或路径已存在），**不静默复用**，明确报错并指引使用 `worktree_switch`；多仓工作区未传 `repo` 时返回候选仓列表。成功后同步刷新 `git.state`，返回新路径、分支（含 submodule 初始化结果如有）与「文件工具与 exec 默认目录已切换，如需安装项目依赖请按项目需要自行执行」 |
| `worktree_switch` | `target: string`, `repo?: string` | **切换到已有** worktree（支持传 `alias`、路径或已有工作树检出的分支名；覆盖托管与外部纳管树）。若目标不存在，**不静默新建**，明确报错并指引使用 `worktree_create`；若被其他 `workRoot` 占用则拒绝并指出占用会话。成功后同步刷新 `git.state` |
| `worktree_leave` | （无参） | 卸下当前挂载的 worktree，原子回落 Primary Workspace 并刷新 `git.state`；保留该 worktree 在磁盘与台账上以备后续再进；若旧树仍有后台命令在跑则附提醒 |
| `worktree_remove` | `target?: string`（alias 或路径，缺省为当前挂载）, `force?: boolean` | 检查后台命令与协作安全阀、对主树自身与各已初始化 submodule 内部做脏检（忽略主树 submodule 索引状态，除非 `force: true`）、拒绝移除主工作树或非当前占用的他人工作树；确认后先 `submodule deinit --all` 再清理 worktree 目录、标记 `removed` 并刷新 `git.state` |

> **关于新建 worktree 后的依赖初始化**（例如本仓 `AGENTS.md` 要求的 `bun install`）：不在工具内部硬编码自动执行器或另造 hook 脚本系统，而是由模型依据当前项目的 `AGENTS.md` / 规约在切入后通过 `exec` 自主执行——保持机制纯粹且可控。

### 8.2 用户侧 `/wt` 命令

- 在 `packages/client/shell/src/view.ts` `COMMANDS` 注册 `{ name: '/wt', summary: '查看当前项目工作区与 worktree 列表' }`（置于 `/status` 附近）。
- **`/wt`**：发 `worktree.list`，在记录区格式化输出：
  - 项目名 + Primary 路径；
  - 按仓库分组列出各 worktree：`[当前]` / `[占用: <会话摘要>]` / `[空闲]` · `<alias>` · `<branch>` · `<path>` · `(托管/外部)`。
- **`/wt leave`**：人工逃生口，发送 `worktree.leave` 强制当前会话从活跃 worktree 回到 Primary（当模型长链出错或需要人为接管时立即可用）。

### 8.3 三端状态栏同源展示

三端完全共用同一份 `GitContext` 口径，不各自起 `git` 子进程：

1. **终端 TUI 状态行**（[config.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/contracts/src/shared/config.ts#L325)、[status.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/components/status.ts#L176-L191)、[settings/config.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/boards/settings/config.ts#L288-L322)）：
   - `StatusLineCell` 扩为 `'session' | 'model' | 'reasoning' | 'context' | 'workspace' | 'branch'`；
   - `STATUS_LINE_DEFAULT` 调整为 `['session', 'branch', 'model', 'context']`（或置于 `session` 后，随现有从右往左让位规则 `degrade()` 在窄屏下自动裁剪；同步确认并更新相关快照/状态行测试）；
   - `/config → 状态行` 支持勾选用/调整 `branch` 格顺序及实时预览（`statusLinePreview`）；
   - 显示文案：
     - 正常在主仓：`⎇ main`（detached：`⎇ @4e493ff`）；
     - 挂载在 worktree（单仓）：`⑂ feat/work-graph-goal`；
     - 挂载在 worktree（多仓父目录工作区，Primary 非 Git 仓或含多仓）：`⑂ magic-code:feat/work-graph-goal`；
     - Primary 为非 Git 父目录且未挂 worktree：`null` ⇒ **整格省掉**（I7）。
2. **`/status` 面板**（[shell-status.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/client/shell/src/shell-status.ts#L21-L69)）：
   - 工作区行保持展示 Primary Workspace 全路径；
   - 当 `git !== null` 时紧跟一行展示分支与工作树状态：主仓时 `<repo> · <branch>`；挂载 worktree 时 `worktree · <repo> · <branch> · <activeRoot>`。
3. **macOS 状态栏面板**（[native.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/contracts/src/conversation/native.ts#L32-L50)、[native-projection.ts](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/packages/engine/host/src/native-projection.ts#L30-L52)、[NativeWire.swift](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/apps/macos/MagicCode/Runtime/NativeWire.swift#L85-L140)、[StatusPanel.swift](https://github.com/EchoJamie/magic-code/blob/91a7d356929f537da836ff4f554b329616a76453/apps/macos/MagicCode/StatusBar/StatusPanel.swift#L186-L198)）：
   - `NativeWork` 新增可选字段 `git?: { readonly branch: string | null; readonly shortSha?: string; readonly repoName: string; readonly isWorktree: boolean; readonly path: string }`（`RunRecord` 在接收到 `git.state` 时内存缓存一份，持久化 fallback 由 `native-projection.ts` 对 `sessions.active_worktree` / `workspace[0]` 读纯 fs `readGitContext` 补齐）；
   - `StatusPanel.swift` 卡片底行 `📁 <project>` 旁增显轻分支标签（如 `⎇ feat/xxx` 或 `⑂ repo · fix/yyy`），同时挂着主线和热修两个会话时无需点进详情或靠截断路径猜测。

---

## 九、异常、并发与边界路径矩阵

| 场景 | 触发路径 | 确定性处置 |
|---|---|---|
| 外部终端执行 `git worktree remove` 或 `rm -rf` | `/wt`、工具调用、`turn.start`、`/resume` | 探测目录不存在 ⇒ 仲裁器将台账 `state` 翻为 `removed`，清空对应会话 `active_worktree`，回落 Primary 并提示 |
| 外部终端在当前 worktree 内 `git switch` / `git checkout` | 用户手动切分支 | 下一轮 `turn.start`、下一次 `exec` 结束，或执行 `/wt` / `/status` / `/connect` / `native.refresh` 时按需现读同步 `git.state` 与台账 `branch`（零后台监听开销） |
| 目标分支已被另一 worktree 检出 | `worktree_create(branch)` | 不静默复用，明确返回冲突路径「分支 `<branch>` 已检出在 `<path>`，请改用 `worktree_switch` 切入或更换分支名」 |
| 切换目标不存在或已被他人占用 | `worktree_switch(target)` | 目标不存在 ⇒ 明确提示「未找到对应 worktree，如需新建请调用 `worktree_create`」；被另一 `workRoot` 占用 ⇒ 拒绝并指出占用会话 |
| 多仓父目录未传 `repo` | `worktree_create` 在 `magic/` 根执行 | 仅扫一层直接子目录返回候选仓库名单（如 `magic-code`），拒绝猜测 |
| `worktree_remove` 遇到未提交修改或未跟踪文件 | 模型尝试移除 | 默认 `force=false` 对主树自身与各 submodule 内部做脏检（忽略主树 submodule 索引状态），任一内部脏则拒绝并附 `git status --short` 摘要与脏 submodule 名；干净后先 `submodule deinit --all` 再 `worktree remove` |
| 含 submodule 的仓建树遇到离线/部分拉取失败 | `worktree_create` 初始化 submodule | 仅对主树原本已初始化的 submodule 执行 `--reference --dissociate`；个别失败时不回滚删除新 worktree，在回执中明确列出失败 submodule 及原因 |
| 位于 submodule 子目录内读取分支 | TUI / 状态栏 / `readGitContext` | `.git` 文件因无 `commondir` 识别为 `isSubmodule = true, isWorktree = false`，不误判为 linked worktree，正确读取当前 submodule 分支与 `gitDir` |
| 分支名含 `/`、空格或特殊字符 | `feat/a/b` 建目录 | `alias` 折叠为 `feat-a-b` 落于两级扁平目录 `<projectId>/<alias>`；Git 分支真名仍为 `feat/a/b` |
| 旧树仍有后台命令在跑 | `worktree_leave` / `worktree_remove` | `leave` 允许切走并在回执提醒后台进程号；`remove` 明确拒绝直到后台命令结束或停止 |
| DAG 协作成员运行中 | 主会话调 `create`/`switch`/`leave`/`remove` | 同 `workRoot` 下有未结/在途成员时拒绝切换与移除，保住子 Agent 执行根不被抽空 |
| 非 Git 目录执行 worktree 工具 | 纯文档目录 | 明确提示「当前工作区及一层子目录均未发现 Git 仓库」，不抛未捕获异常 |

---

## 十、改动面清单、分切片实施计划与验收目标

### 10.1 改动面按包汇总

| 包 / 应用 | 关键文件 | 核心职责 |
|---|---|---|
| `@magic/contracts` | 新增 `worktree/`（`types.ts`, `ports.ts`）；改 `index.ts`, `ports.ts`, `shared/config.ts`, `conversation/events.ts`, `conversation/control.ts`, `conversation/native.ts`, `scheduling/run-wire.ts` | 对外统一暴露 `WorktreePort` / `WorktreeStore` / `GitContext` 契约、`Sandbox` 可选活跃根接口、`StatusLineCell` 扩 `branch`、`git.state` 瞬时事件、`NativeWork.git`、`worktree.*` 控制与仲裁帧 |
| `@magic/resources` | 新增高内聚模块 `worktree/`（`index.ts`, `git-read.ts`, `git-cli.ts`, `paths.ts`, `service.ts`）；改 `sandbox.ts`, `rules.ts`, `skills.ts`, `materials.ts`, `background.ts`, `index.ts` | 纯 fs 按需分支探测（精确区分 worktree 与 submodule）、Git CLI + submodule 生命周期窄适配、业务仲裁编排并经 `WorktreePort` 对外暴露、`Sandbox.activeRoot` 与原子 `sessionCwd` 重置 |
| `@magic/data` | `schema.ts`, `store.ts`, 新增 `worktrees.ts` | Schema v5→v6 原地迁移（`projects`、`worktrees`、`sessions.active_worktree`）并实现 `WorktreeStore` 契约 |
| `@magic/tools` | 新增薄适配 `worktree-tools.ts`；改 `dispatch.ts`, `exec-tool.ts`, `toolset.ts`, `index.ts` | 相对路径收口到 `sandbox.activeRoot`、经 `WorktreePort.checkCrossTreeWrite` 附跨树轻提示、5 个薄工具转发到 `WorktreePort` |
| `@magic/conversation` | `prompt/structure.ts`, `prompt/assembly.ts`, `prompt/sections.ts`, 新增 `prompt/worktree.ts`, `service.ts` | `WORKTREE_BLOCK_ID` 动态尾块、轻建议提示词、外循环边界（`turn.start`/`turn.end`）按需刷新 `git.state` |
| `@magic/assembly` | `index.ts`, `shared-resources.ts`, `agent-assembly/session.ts`, `agent-assembly/factory.ts` | 接线 `worktreeArbitrator`、动态发现视图、工具注册与 DAG worker 工具裁剪、恢复对账 |
| `@magic/host` | `executor.ts`, `native-projection.ts`, `manager/lifecycle.ts`, `manager/commands.ts`, `manager/commands-read.ts` | 仲裁帧唯一写者处理、成员继承 `active_worktree`、协作安全阀、`git.state` 缓存与投影 |
| `@magic/state` | `config.ts`, `save.ts` | 校验并持久化新增的 `'branch'` 状态行格 |
| `@magic/shell` | `view.ts`, `shell.ts`, `shell-commands.ts`, `shell-status.ts`, `components/status.ts`, `components/app.ts`, `boards/settings/config.ts` | 状态行 `branch` 格渲染与 `/config` 设置、`/status` 扩展、`/wt` 与 `/wt leave` 命令 |
| `MagicCode` (macOS) | `Runtime/NativeWire.swift`, `StatusBar/StatusPanel.swift` | 解码并展示 `NativeWork.git` 分支徽标 |

### 10.2 分切片实施顺序

- **切片 1：Git 只读观测（含 submodule 识别）+ 三端状态栏分支展示（可独立交付）**
  - 完成 `@magic/contracts` `GitContext` 与 `worktree/git-read.ts` 纯 fs 按需探测、外循环与动作边界驱动的 `git.state` 刷新（无后台监听/轮询）、`StatusLineCell` 扩 `branch`、TUI 状态行 + `/status` + `/config`、macOS `NativeWork.git` 与 `StatusPanel` 展示。
  - **验收**：单仓、linked worktree（`.git` 文件含 `commondir`）、submodule（`.git` 文件无 `commondir`）、detached HEAD、非 Git 父目录 5 种情形的纯 fs 单测；TUI 状态行排序/降级/省格单测；`bun run check:imports`、`bun run check` 与 `bun run check:macos` 通过。
- **切片 2：Project 最小表 + Schema v5→v6 + Sandbox 统一与动态提示词**
  - 完成 Schema v5→v6 原地迁移（含 v5→v6 迁移保留历史数据单测）、`WorktreeStore` 契约与实现、`projects` / `worktrees` 台账、扁平 `projectId`/`alias` 校验、`Sandbox.activeRoot` + `dispatch.ts` 统一解析 + 错位轻提示、`withWorktreeContext` 动态尾块。
  - **验收**：`initSchema` v5→v6 升级测试；含 `/` 分支名扁平路径测试；切换 `activeRoot` 后 `read`/`write`/`edit`/`ls`/`grep`/`glob` 与 `exec` 默认落点同源联动测试；错位写入「放行 + 尾注轻提示」测试；外部路径读写零拦截测试。
- **切片 3：`WorktreePort` 完整模块 + 5 个内置工具 + Submodule 生命周期 + Engine 仲裁 + DAG 继承 + `/wt` 命令**
  - 完成 `resources/src/worktree/` 全模块实现、`worktree_list`/`worktree_create`/`worktree_switch`/`worktree_leave`/`worktree_remove` 5 件薄工具、Executor↔Manager 事务仲裁、多仓父目录与 submodule 生命周期处理、`/resume` 损坏对账回落、DAG 成员继承与运行中安全阀、`/wt` 与 `/wt leave`。
  - **验收**：真实临时 Git 仓库集成测试（单仓、多仓父目录、含本地 file:// submodule 的仓库）：规划在 Primary → `worktree_create`（验证仅主树已初始化 submodule 被同步初始化且 `--dissociate` 无悬空 alternates）→ 编码 → `worktree_leave` → `worktree_switch` 切回 → 仅主树 submodule 索引变化不误报脏、submodule 内部未提交改动拒删、干净后先 `deinit` 再 `worktree_remove` 回落 Primary 且会话历史连续；`create` 遇已存在树不静默复用、`switch` 遇不存在树不静默新建；两独立会话同 `worktree` 冲突拒绝 vs 同 `workRoot` 成员继承与保护；外部手动删树后 `/resume` 平滑回落；全仓 `bun run check:commit` / `bun run check`（含 `check:imports`）通过。

---

## 十一、非目标与后续演进

1. **本期非目标**：
   - 不做 Project 级共同记忆（Project Notes）与跨会话知识整理；
   - 不做 Project 级独立配置文件（`config.json` 仍全局）；
   - 不做自动 `git merge` / `git push` / PR 创建等不可逆远程协作动作；
   - 不做权限弹窗或硬拦截护栏；
   - 不做自定义 post-create shell hook 执行器（新树依赖初始化由模型自主执行）。
2. **向完整 Project 机制的演进锚点**：
   - 本期已确立 `projects (id, primary_root, name)` 与稳定 `projectId` 哈希映射；
   - 后续引入「项目级共同记忆（Project Notes）」时，可直接沿用同一 `projectId` 挂接 `<magic.base>/projects/<projectId>/notes/` 与跨会话并发写合并规则，无需推翻现有 `sessions.workspace` 或 `worktrees` 结构。
