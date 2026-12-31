# 测试开发指南

本指南用于新增、修改、评审和清理 Magic Code 的测试。目标是用可维护的回归保护必要功能，同时控制提交耗时、重复覆盖和辅助产物的维护成本。

执行入口以 [package.json](../package.json)、[pre-commit](../.githooks/pre-commit) 和 [CI](../.github/workflows/macos.yml) 为准。调整测试组织或门禁时，同步修改这里的对应约定；不在本文保存测试数量、耗时成绩和历次整改记录。

## 1. 测试原则

本章是评价一切用例与测试基建的公理，整理自业界沉淀的原则体系：Kent Beck 的 Test Desiderata、Ottinger & Langr 的 FIRST、Meszaros《xUnit Test Patterns》的 smell 与 pattern 词典、《Software Engineering at Google》的尺寸分级与密闭性要求。操作章节与原则冲突时，以原则裁定。

**测试是承诺的可执行形态。** 它同时承担三重角色：规格（Tests as Specification）、安全网（Safety Net）、缺陷定位器（Defect Localization）。用例名与断言锚定**行为契约**——行为意外变化必红（Behavioral），不改行为的重构不红（Structure-insensitive）。锚定常量、渲染管线读数或调用次数的用例不构成契约。

**Desiderata 是滑块，不是清单。** Beck 十二条——Isolated、Composable、Deterministic、Fast、Writable、Readable、Behavioral、Structure-insensitive、Automated、Specific、Predictive、Inspiring——彼此存在取舍。写用例前明确它优化哪几条、放弃哪几条；假装一条用例能同时最大化全部，写出来的必然是样样不精。

**硬底线是确定性与隔离。** FIRST（Fast、Isolated、Repeatable、Self-verifying、Timely）与密闭性（Hermetic：用例包含搭建、执行、拆除其环境的全部信息，不假设外部环境与运行顺序）是所有层级用例都要逼近的基线。层级越高越难密闭，只能逼近，不能放弃。

**等事件，不等时间。** 断言窗口里不允许赌时长：固定睡眠、放宽超时、依赖机器快慢是 Non-Deterministic Test 的直接来源。等待必须落在可观察事件、状态或显式屏障上，且等待到的事实必须足以证明目标（文件出现≠写完，受理回执≠完成）。生产代码提供不出可等待的事件，属于可观察性缺口——先补产品，再写测试。

**给坏味道命名，修根因不修症状。** 词典（Meszaros）：**Erratic Test** 家族——Interacting Tests（一个用例踩另一个的夹具）、Unrepeatable、Test Run War（并行运行互撞）、Resource Optimism——根因几乎总是共享可变夹具，解法是 Fresh Fixture（每用例自建自清）；**Fragile Test** 的接口/数据/上下文/行为四种敏感，根因常是过度 mock 造成的过度规格化；其余常见：Mystery Guest（依赖看不见的埋料）、Eager Test（一次验一串行为）、Assertion Roulette（红了不知道哪条断言）。禁止用重跑、跳过标记、拉长超时把 smell 藏起来。

**Flaky 是毒药。** 不稳定率逼近 1% 时，团队停止相信测试，套件价值归零；0.1% 的不稳定率乘上每天一万次运行，就是每天十次无谓排查（Google 经验数字）。自动重跑只是拿 CPU 换时间，不是修复。红了只有两个合法去向：修到确定性，或删除并补上能确定表达的覆盖。

**测试难写是接口设计的报警器。** 夹具需要庞大编排才能测的能力，先怀疑产品缺可观察性、生命周期边界或全局状态设计，而不是给测试搭更复杂的机器（Beck：难写的单元测试是坏接口煤矿里的金丝雀；GOOS：听测试说话）。

**每条用例的存在理由，是它能抓到别的用例抓不到的回归。** 层级按金字塔配比（Google 参考值 70% 单元 / 20% 集成 / 10% 端到端），反模式是甜筒（全压端到端）与沙漏（缺中间层）。重复覆盖、无断言演示与覆盖率数字本身不是质量。

## 2. 先确定要保护的行为

写测试前，先说清楚：什么输入或事件顺序会触发问题，正确结果是什么，现有哪条测试已经覆盖。优先补充或调整已有用例；只有新增了独立风险或覆盖缺口，才新增测试。

- 功能、权限、数据完整性、恢复和生命周期的回归，应有能够判定对错的自动测试；人工截图和诊断输出用于补充观察。
- 断言落在可观察结果上：返回值、落盘内容、实际请求、事件、资源是否释放，以及用户实际看到的状态；函数调用次数或“没有抛错”只作辅助信号。
- 选择能暴露问题的最低必要层级。算法和状态转换通常不必启动 Engine；跨进程传输、信号和 PTY 问题必须经过相应真实边界。
- 同一行为可以有低层边界测试和少量高层接线测试，但不在每层重复整套组合。测试工具自身的回归与产品场景分开，避免一次夹具故障被误报为多项产品失败。
- 纯文案整理、文件搬移等低风险改动，按影响检查引用、类型或已有用例，不为了证明改过代码而新增镜像实现的测试。

## 3. 按真实依赖分层，按功能命名

Magic Code 测试采用**两层体系 + 层外设施自测**：层 1 为高速进程内回归（`< 5s`），层 2 为包/应用级真实 OS 边界（`*.system.test.ts`）与全链路黄金端到端（`*.e2e.test.ts`，全仓总场景 `<= 15`），层外为替身与驱动设施自测（`*.harness.test.ts`）。

| 层级与类型 | 位置与命名 | 适用边界与红线 |
| --- | --- | --- |
| 层 1 · 快速回归 | `packages/<包>/test/<功能>.test.ts(x)`、`apps/<app>/test/<功能>.test.ts(x)`；仓库守护放在 `test/` | 纯逻辑、契约、单包状态机、组件渲染，以及廉价、确定的隔离临时文件或内存/本地 SQLite 操作。**硬红线**：禁止真实子进程、网络/HTTP、真 PTY 与 `Bun.sleep`（允许 `setTimeout` 用于假时钟/微任务/TUI 短定时器），**严禁通过全栈 `assemble()` + `runTui()` 组装产品链充当快测** |
| 层 2 · 系统边界 | `<功能>.system.test.ts(x)` | 包级与应用级真实 OS 物理边界：真实子进程、Socket、HTTP/SSE、PTY、MCP 外部进程、进程组回收、文件锁与生命周期验证 |
| 层 2 · 黄金端到端 | `<功能>.e2e.test.ts(x)` | 从真实 CLI、Engine、PTY 等入口执行产品黄金流程，验证跨进程接线与用户行为；**全仓 `*.e2e.test.*` 的 `test()` 总场景数 `<= 15`** |
| 层外 · 夹具与设施 | `<功能>.harness.test.ts(x)` 或 `test/faux/test/*.harness.test.ts` | 测试替身包与 PTY/模型驱动设施自身的验证；由 `bun run test:harness` 单独执行，不进入默认 `bun run test` / `bun run check` |
| macOS 原生验证 | `apps/apple/MagicKit/Tests/`、`apps/apple/MagicCodeTests/` 与 `scripts/macos/` | Swift/AppKit、原生协议、编译组件和打包检查，见 [原生客户端说明](../apps/apple/README.md) |
| iOS／iPadOS 原生验证 | `apps/apple/MagicMobileTests/` 与 `scripts/ios/check.sh` | 使用 iPhone 和 iPad 模拟器构建并测试，同一工程的真机签名和安装见[移动端说明](../apps/apple/README.md#ios--ipados-26) |
| 辅助检查 | `apps/cli/scripts/verify/<功能>.ts` 或 `packages/<包>/scripts/verify/<功能>.ts` | 人工查看画面、交互录制、专项诊断；不由 `bun test` 自动运行 |
| 性能测量 | `apps/cli/scripts/bench-*.ts` 或 `packages/<包>/scripts/bench-*.ts` | 启动、首 token、渲染等测量；与正确性回归分开 |

**分层与封堵红线**（由 [test/scaffold.test.ts](../test/scaffold.test.ts) AST 与文件名守卫强制执行）：

- **禁止旧命名与双后缀**：全仓禁止存在任何 `*.integration.test.*` 或双后缀测试文件（如 `*.e2e.integration.test.ts`、`*.system.e2e.test.ts`）。
- **层 1 硬禁真实 I/O 边界**：所有层 1 文件（`*.test.ts` / `*.test.tsx`，排除 `*.system.*` / `*.e2e.*` / `*.harness.*` 及 `test/faux/`）严禁导入 `node:child_process` / `child_process`、`node:net` / `net`、`node:http` / `http`、`node:https` / `https` 或真 PTY/模型服务器夹具（`apps/cli/test/ui/{driver,fixture,sandbox}` 等），严禁调用 `Bun.spawn`、`Bun.spawnSync`、`Bun.serve`、`Bun.listen`、`Bun.connect`、`Bun.sleep`、`Bun.sleepSync`。
- **封死全栈装配进 `test:fast`**：层 1 单测只测对应包/模块的窄边界与协议契约；需要全栈 `assemble()` + `runTui()` 或多进程协同的场景必须下沉为单包单元断言或保留在层 2（`*.system.test.ts` / `*.e2e.test.ts`），不得在 `test:fast` 里靠全栈装配模拟端到端。

分层依据是用例实际经过的边界，不是文件原名、用例数量或某一次耗时。文件名描述能力，例如 `model-selection.test.ts`、`input-delivery.system.test.ts`、`session-management.ts`。`describe` / `test` 标题描述场景和预期，例如“恢复会话后保留草稿，另行发送才提交”。不以任务编号、日期、整改批次或 `Uxx`/`Dxx` 流水命名；注释只解释当前不变量与非显而易见的“为什么”。

新增或搬移文件时，核对导入、脚本命令、文档引用和类型检查范围。各层测试由 [scripts/test-layer.ts](../scripts/test-layer.ts) 在 `test/`、`packages/`、`apps/` 下统一收集。

## 4. 提交门禁与完整回归各负其责

以下命令在仓库根目录执行：

| 命令或入口 | 检查范围 |
| --- | --- |
| `bun test <测试文件>` | 开发中的定向验证；`system`、`e2e` 与 `harness` 文件同样可单独运行 |
| `bun run test:fast` | 层 1 快速回归（排除 `*.system.test.*`、`*.e2e.test.*`、`*.harness.test.*` 与 `test/faux/`，全仓目标 `< 5s`） |
| `bun run test:system` | 层 2 包/应用级真实 OS 系统边界回归 |
| `bun run test:e2e` | 层 2 全链路黄金端到端回归（全仓 `<= 15` 场景） |
| `bun run test:harness` | 层外测试替身与驱动设施自测（不进默认 `test` / `check`） |
| `bun run test` | 层 1 + 层 2 全部产品回归（`fast + system + e2e`，不含 `harness`） |
| `bun run check:commit` | 当前工作区的类型检查、导入与红线检查、层 1 快速回归 |
| `bun run check:imports` | 6 包 + 2 TS App + `test/faux` 单向 DAG、`@magic/protocol` 纯净性、写入边界与两层测试红线守护（`test/scaffold.test.ts`），并比对 MagicKit 生成协议与 macOS 终端状态样例。两者变更后执行 `bun scripts/codegen-swift-protocol.ts` 更新生成文件 |
| Git pre-commit | 暂存树（工作区严格一致且无依赖变更时复用仓库目录快路径，否则新建暂存快照）的离线冻结依赖校验与 `check:commit` |
| `bun run check` | 类型检查、导入与红线检查、层 1 + 层 2 全部 TypeScript 测试 |
| `bun run check:macos` | 重建包、原生测试与 `probe.py` 打包组件检查 |
| `bun run check:ios` | 自动选取可用的 iPhone 和 iPad 模拟器，依次构建并测试 MagicMobile |
| `bun run check:all` | 依次运行 `check`、`check:macos` 和 `check:ios` |

测试经由 [scripts/test-layer.ts](../scripts/test-layer.ts) 收集后以**文件级并行 worker** 运行（`--parallel`）；`check` / `check:commit` 经由同一入口继承。**默认预算按层给**：层 1（`test:fast`）使用 bun 缺省 5s（进程内用例够用）；`system` / `e2e` / `harness` 与全量 `test` 使用 `--timeout=60000`——真实进程（引擎、PTY、Git）的启动风暴不进断言窗口，步级等待自负责归因。每次运行的结果由 [test-record.sh](../scripts/test-record.sh) 双份落盘到 `.artifacts/test-results/`：结构化 JUnit（含失败消息与堆栈）与全文日志，`last-<套件>.*` 固定名指向最近一次，滚动保留 30 份。**失败定位先读结果文件**（事后可查，不依赖重跑）；这些文件在忽略目录内，不进提交。

开发时先运行与改动有关的用例，必要检查通过后再扩大范围。代码合并前运行完整 TypeScript 回归；原生与打包变更还须完成对应平台检查，MagicKit 和共享原生协议改动需要同时验证 macOS、iPhone 与 iPad。PR 的 CI 执行 TypeScript、MagicKit 测试、Mac 测试目标编译与 iPhone／iPad 模拟器测试。完整的 Mac 签名与原生测试在本地或手动 [Build](../.github/workflows/build.yml) 中执行。仅修改文档时检查内容、链接和差异，不重复执行无关的全量测试。

pre-commit 仅在工作区与 Git 暂存索引严格一致、无未跟踪非忽略文件、无 `assume-unchanged`/`skip-worktree`/unmerged 索引标志、未暂存 `package.json`/`bun.lock`/`bun.lockb`/`bunfig.toml`/`patches/`/`node_modules/` 变更，且本地 `node_modules` 为真实目录（非软链）并存在 `bun.lock` 时，才直接复用仓库目录执行 `bun install --offline --frozen-lockfile --ignore-scripts` 与快速门禁；其余情况一律从暂存区生成独立快照并执行离线冻结安装与快速门禁。快照中的 workspace 依赖指向快照本身；链接工作区 `node_modules` 或跳过隔离会让未暂存的修复掩盖暂存版本的错误。[门禁回归](../test/pre-commit.system.test.ts) 验证快路径与隔离边界。

门禁失败时区分测试失败、暂存内容不完整、依赖与锁文件不一致、离线缓存缺失。工作区与暂存版本分别核对。按实际原因修正后重跑；测试增删按第 8 节维护规则处理。

快速门禁变慢时，先定位耗时用例和等待原因：移除无必要的启动与延时、合并重复准备，或按实际依赖修正分层。保留慢但必要的系统边界回归，并由完整检查执行；不为缩短数字损失行为覆盖。

## 5. 用确定的事件顺序验证异步行为

- 先复现导致错误的事件顺序，确认测试在未修复实现上失败，再修复并验证。回归断言应在修复前后保持同一业务含义。
- 用可观察状态、事件、请求或显式屏障控制阶段。等待必须有上限，超时应说明等的是哪件事；固定睡眠只用于验证时间语义或明确的采样窗口。
- 等待的事实必须足以证明目标：文件出现不代表写完，收到受理回执不代表动作完成，HTTP 成功不代表响应体完整，显示结束通知也不代表全部子进程已回收。
- 竞态用例应控制同一会话或同一对象上的交错，例如发起请求后切换会话，再释放旧响应。两个独立对象各自通过不能证明迟到响应不会串会话。
- 调整超时前确认原时间预算不足且等待目标正确。

例如，在协作咨询边界用例中暂停协作成员响应，等待入口完成独立动作后的下一次请求，再同时检查协作成员尚未完成和文件正文确已写入。它验证的是执行顺序与实际副作用。

终端测试应等待目标区域的真实状态，断言不依赖通用提示文字或历史记录中的同名文本。只有文案、布局本身属于契约时才逐字或逐行断言；快照保持必要范围，并排除无关的时间、随机路径等波动。

## 6. 夹具、隔离和资源归属

测试文件在**并行 worker 进程**中运行：每个用例必须**自持隔离**——独立临时目录与端口、不依赖文件执行顺序、全局替换（如 `spyOn(globalThis, ...)`）与环境修改在用例内还原。**只在串行顺序下稳定、并行或换序后偶发失败的用例属于隔离缺陷**，修用例的隔离，不放宽断言或拉长超时。**验证产品并发场景（如多终端共享 Engine、同批工具受理）的用例若不稳定，按产品时序缺陷定位**——两类失败不要混同，也不要把根因藏进超时或跳过标记。

共用夹具留在 `test/`，辅助脚本复用它们。仅由一个辅助脚本使用的夹具与该脚本放在一起。测试可以引入无顶层执行副作用的辅助函数；业务结果由自动断言判定，人工检查入口用于观察。生产代码不依赖测试夹具或辅助脚本。

优先使用共用测试替身 [Faux 替身包](../test/faux/src/index.ts)（`@magic/faux`）或各包 `test/support/`；层 2 端到端与 `bun run ui` 复用 [UI 驱动](../apps/cli/test/ui/driver.ts) 与 [UI 沙箱](../apps/cli/test/ui/sandbox.ts)（严禁在层 1 用例中引入）。跨用例抽取应有真实复用点与清楚的资源归属，不为少量重复增加通用测试框架。

- 使用独立临时目录、合成配置和本地受控模型。隔离工作区、HOME、Magic 数据与发现路径；清理会将测试导向用户实例或真实供应商的继承环境。可复用 [UI 沙箱](../apps/cli/test/ui/sandbox.ts)。
- 夹具必须满足当前有效契约。例如接回历史会话时，保存该会话所需的模型组合。
- 创建者负责关闭服务、数据库、连接、PTY、订阅及自有进程，并等待异步清理完成。借用者不销毁共享资源；通过 `finally` 覆盖成功、失败和中途取消。清理资源时不要顺带删除未归自己所有的数据。
- 默认自动回归不使用真实凭据、付费模型或用户已安装的运行实例。需要真实供应商、系统通知、安装态等验证时，按相应任务范围单独执行，并准确说明验证边界。

## 7. 辅助脚本与产物的保留依据

新增辅助脚本前，先检查能否使用已有 `bun run ui` 场景或步骤文件，或直接扩展已有脚本。一次性排查默认临时完成；只有明确会复用的人工检查或尚未解决的诊断，才需要留下长期入口。

长期脚本在文件头说明用途、运行方式、依赖和重要副作用；名称按功能，输出位置明确，结束能释放资源。它应经过相应类型检查，并实际运行适用场景。需要真实模型或系统环境的脚本应明确标注运行条件；交付说明区分静态检查与实跑结果。

自动测试默认清理临时目录和日志。人工检查输出在查看结束后清理；失败时仅保留定位未解决问题所需的诊断，问题解决后收尾。`.ui-runs/` 等忽略目录是生成位置，不是永久档案。不为每次检查生成报告、备份或重复截图；具有明确复用价值的编译缓存、正式交付物及明确要求保留的历史另按其用途处理。

## 8. 修改功能时同步维护测试

功能、交互或协议发生变化时，同步检查相关自动测试、夹具、辅助脚本和使用说明。按事实决定处理方式：

| 发现 | 处理 |
| --- | --- |
| 新的有效行为缺少覆盖 | 在最低必要层补回归；真实边界风险保留对应高层检查 |
| 合法产品变更导致旧文案、按键或夹具失效 | 更新当前仍有价值的检查；核对新断言仍能发现原本要保护的问题 |
| 重复覆盖、无断言演示、废弃接口或一次性取证入口 | 确认无独立价值和依赖后删除，同时清理专用夹具、引用及无用途产物 |
| 失败暴露当前有效功能的问题 | 保留断言与必要诊断，定位问题；不把失败本身当作删除依据 |
| 暂时无法判断用途或归属 | 先核对调用者和所保护的行为，不扩大删除范围 |

收尾时查看实际改动：保护了什么行为、所选层级是否必要、相关门禁是否通过、资源与输出是否收干净。直接在现有评审或交接中说明结果与未验证范围，不另建维护台账或重复证据报告。自动回归、人工看帧、真实模型和安装态验收分别报告，不互相替代。
