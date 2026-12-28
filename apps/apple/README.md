# Magic Code 原生客户端

`MagicKit` 共享生成协议、传输、投影与原生富文本组件。修改伴侣协议后在根目录运行 `bun scripts/codegen-swift-protocol.ts`。

## iOS / iPadOS 26

打开 `apps/apple/MagicMobile.xcodeproj` 并选择 `MagicMobile`。可用以下命令分别在两类模拟器执行构建与测试。

```sh
xcodebuild -project apps/apple/MagicMobile.xcodeproj -scheme MagicMobile -destination 'platform=iOS Simulator,name=iPhone 17e' test
xcodebuild -project apps/apple/MagicMobile.xcodeproj -scheme MagicMobile -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M5)' test
```

真机签名需选择开发团队。使用 APNs 时启用推送通知和时效性通知，确保 Bundle ID 与 APNs topic 一致。个人团队构建时，在临时工程副本中移除 MagicMobile 目标 Debug 和 Release 的 `CODE_SIGN_ENTITLEMENTS` 设置，保持仓库工程不变。应用据此停用系统推送入口，指定空权限文件仍会显示该入口。扫码和推送配置见[设备配对](../../skills/magic-docs/references/models-and-cluster.md#原生伴侣设备配对)。

## macOS App

SwiftUI／AppKit 提供图形客户端，`magic-cli` 提供终端入口（用户命令仍为 `magic`），`magic-engine` 提供执行服务与本机管理入口。两份 Bun standalone 分别构建，运行中的 CLI 和 Engine 安装在 App 包外。Engine 是由当前登录会话的 launchd 托管的管理者主进程。App 与 TUI 分别接入它，退出任一入口不停止已受理工作。当前目标为 macOS 26 / arm64。

## 构建与检查

从仓库根目录执行：

```sh
bash scripts/macos/build.sh
bash scripts/macos/verify.sh
```

- `build.sh`：typecheck、分别编译 CLI 与 Engine 并检查实际 bundle 依赖、Xcode 构建 App、Apple Development 签名与 DMG。默认 Release（当前版本线 `0.3.0`）；主版本写入 `CFBundleShortVersionString`（`MARKETING_VERSION`），内部构建号（`YYYYMMDDHHMM`）写入 `CFBundleVersion`（`CURRENT_PROJECT_VERSION`）与 TS `SOFTWARE_BUILD`。产物为 `.artifacts/macos/Magic Code.app`（覆盖同一路径）和 `.artifacts/macos/Magic Code-0.3.0-<YYYYMMDDHHMM>-arm64.dmg`（按构建时间戳命名，同版本串覆盖同一路径）。可通过 `MAGIC_CONFIGURATION`、`MAGIC_SIGN_IDENTITY`、`MAGIC_BUILD_NUMBER` 指定已有构建配置、身份与构建号。使用中的包或镜像不会被覆盖。
- `verify.sh`：签名核验（`codesign --verify --deep --strict`），调用 `python3 -B scripts/macos/probe.py "$APP"` 在隔离 HOME 与纯净 `PATH=/usr/bin:/bin` 下检验 `magic-cli --version --json`、`magic-cli doctor`、`magic-cli engine status`，以及编译版 Engine 受控模型与工具闭环、客户端断连保活与服务停止资源核销；存在同版 DMG 时核验镜像。不启动图形 App 或加载 launchd 任务。
- `check.sh`：Xcode 原生测试，包含共享 wire corpus、App 状态机、独立编译 Engine、原生离线设置，以及原生窗口测试。Xcode 构建可能向 LaunchServices 登记构建包；窗口及系统验证应在当前任务授权范围内运行。
- 两层 TS 回归与原生联动：根目录执行 `bun run test:fast`（层 1 `< 5s`）、`bun run test:system` / `bun run test:e2e`（层 2，`<= 15` E2E 场景）、`bun run test:harness`（层外替身设施）、`bun run check`（`typecheck` + `check:imports` + 层 1/层 2 全量）及 `bun run check:macos` / `bun run check:all`。

构建通过命令级 `DEVELOPER_DIR` 选择 Xcode，默认 `/Applications/Xcode.app/Contents/Developer`。两份 Bun 程序内嵌运行所需模块，不依赖安装全局 Bun。`bun.lock` 与 `patches/undici@7.29.1.patch` 固定网络依赖及 Bun 流取消修复。仅两份 Bun 程序带 JIT entitlement。Apple Development 签名和镜像核验不代表 Developer ID 公证发行。

## 安装与组件归属

`bun run build:terminal` 生成 `.artifacts/macos/magic-terminal-0.3.0-<YYYYMMDDHHMM>-arm64.tar.gz`（CLI＋Engine），`bun run build:engine` 生成 `.artifacts/macos/magic-engine-0.3.0-<YYYYMMDDHHMM>-arm64.tar.gz`（仅 Engine）。解包后运行 `./install.sh`，可用 `--bin <绝对路径>` 指定 `magic` 链接目录。安装本身不启动服务。

首次打开 App 时，尚未安装组件的设备会安装 CLI 与 Engine。已有独立 Engine 的设备直接连接，首次补装 CLI 失败也可继续使用工作台。更新 App 不会更换已安装的组件。需要补齐缺项时，在「设置 → App」点「安装或修复」。

用户级安装登记位于 `~/Library/Application Support/Magic Code/components.json`，默认组件位于同目录的 `components/`，默认命令为 `~/.local/bin/magic`。`engine.json` 保存默认数据父目录，runtime 目录保存可重建的发现与 launchd 定义。服务标签由规范化用户根生成，客户端的 `HOME` 或 App bundle 身份不改变它。

终端安装不修改 shell 配置。若 `~/.local/bin` 尚未加入 `PATH`，可将它加入当前 shell 的 `PATH`，或通过 `--bin` 选择已有 `PATH` 中可写的目录；App 始终使用登记的绝对路径。

安装核对签名来源、组件身份、主版本、内部构建号与协议（`0.3.0` + `build` / 协议 `5`），复用已有同版同构建同协议组件与数据目标，拒绝覆盖外来文件；运行时连接按原生协议号（`NATIVE_PROTOCOL = 5`）与来源判定兼容，不再对软件构建版本号作硬绑定。明确升级使用安装入口的 `--upgrade-cli`、`--upgrade-engine`；App 的组合升级会列出 CLI 与 Engine。Engine 替换前必须完成安全停止与任务移除。旧 `magic-runtime` 链接、所属 launchd 任务和原 App 选择只在能证明归属时转换，转换需明确升级。

卸载客户端不停止共享 Engine。App 的“移除集成”仅移除 App 登录集成；删除 App 后独立 CLI 与 Engine 仍可用。使用 `magic-engine uninstall --component cli` 或 `--component engine` 分别卸载已登记组件；Engine 卸载先安全停止，CLI 卸载只移除自身及指向它的命令链接。配置、记录和默认目标保留；Engine 缺失时客户端明确报告并可从原安装入口修复。

## Engine 与客户端边界

- `magic-engine service status|start|stop|switch|remove` 提供查询和生命周期控制；改变生命周期的操作共用私有锁，App 与 CLI 直接调用此入口。`switch --parent <路径>` 修改 Engine 自有的默认目标；`remove` 完成安全停止并移除系统任务，保留组件和数据。
- launchd 任务加载到 `gui/<uid>`，plist 位于用户私有 runtime 目录，不放入自动加载的 LaunchAgents。`KeepAlive.SuccessfulExit=false` 恢复异常退出；正常停止返回 0。任务参数固定包来源、所选父目录和生命周期身份，不保存 TUI 环境。
- Engine 使用 `serve` 启动，持有发现发布、一个记录库连接与调度/worktree 仲裁，并为各活跃工作拉起独立的 `executor` 子进程（`magic-engine executor`，持有各自执行环境、会话与活跃工作区归属）。工具通过统一启动屏障，在 PID／启动时间和持久归属登记完成后执行。
- Engine 自己发布 `~/Library/Application Support/Magic Code/runtime/host.json`。残留文件不等于在线；状态以实际进程与握手为准。App 退出不删除发现、不关闭 Engine。`native.stop` 停具体工作，`native.engine.stop` 停整个 Engine，均核对目标身份。
- 正常工作入口自动启动未运行的 Engine；图形端可在 App 中打开设置窗口，终端内通过 `/config` 打开设置或运行 `magic cluster`，离线配置与技能体检使用 `magic doctor`。`magic engine status`、刷新、重连及诊断入口只查询不启执行者。公开 CLI 控制为 `magic engine status|start|stop`；明确停止命令直接执行，不再追加终端确认。
- 全范围停止关闭准入、取消各 Agent 并收妥工具后才成功。失联时短控制先移除系统任务，再复用 TS 资源回收。停止发起者离开不挂断该操作。重启只核旧资源与中断状态，不自动续跑。
- TUI 首次提交／明确继续携带其启动时继承的环境与 cwd。正在运行的工作及成员共享不可变环境与专属网络连接；接回不替换环境，完成后继续可用新环境，工作区与数据实例保持原归属。

## 图形行为与设置

菜单栏面板支持待拍板问题、熔断恢复、战报归档与终端接回。停止本机引擎时，确认清单包括正在运行的定时任务。退出 App 后已受理的工作继续执行。

⌘0（数字零）打开工作台，默认进入收件箱。⌘1 到 ⌘4 依次切换收件箱、会话、定时计划和引擎。J/K 预览战报，E 归档，4 秒内可用 ⌘Z 撤销。首次回复将战报转为会话，⌘O（字母 O）按首选终端设置接回选中的会话或复制命令。⌘, 打开独立设置窗。工作台或设置窗打开期间保留 Dock 图标，隐藏或最小化后仍可返回。关闭最后一个窗口后回到菜单栏。

设置区分本机客户端与目标节点引擎。本机通过 UDS 连接，远端可经集群转发或凭伴侣邀请直连 WSS。停机时，本机引擎配置使用随包的 `magic-engine settings --stdin`，本机终端偏好使用同一短进程的 `--preferences` 通道。配置解析、版本检查和文件锁由 TS 设置服务统一处理。

Engine 保存提醒事项与未读事实，只有在线 App 投递系统通知。每次连接的首次快照只建立水位，不补发离线事项；断连取消尚未提交的合并批次。提醒偏好、系统权限、TUI 绑定抑制和送达／已读分离仍生效。 在前台打开会话详情即确认对应提醒已读，不要求展开历史；终端接回在历史成功显示并呈现提醒后确认已读。查看与已读不会批准操作或继续执行。状态栏分别显示“结果待查看”和“终端已连接”，分组随当前状态更新。

## 隔离系统验证

普通 Debug 与 Release 均使用产品身份。真实系统验证使用独立 `com.magiccode.validation.<UUID>.dev` 副本，Info.plist 固定 `/private/tmp/magic-system-test-*` 根。隔离参数仅 Debug 可用；Release 拒绝使用验证身份控制或启动，避免回落到用户实例。

```sh
python3 -B scripts/macos/engine-system.py --prepare '/path/to/Debug/Magic Code.app'
# 获得当前任务的系统操作授权后：
python3 -B scripts/macos/engine-system.py --run /private/tmp/magic-system-test-...
python3 -B scripts/macos/verify.py '/path/to/Debug/Magic Code.app'
```

`scripts/macos/probe.py <App>` 是打包二进制统一探针（由 `verify.sh` 调用）：在隔离临时根与纯净 `PATH=/usr/bin:/bin` 下检验 `magic-cli --version --json`、`magic-cli doctor`、`magic-cli engine status`，以及编译版 Engine Socket 闭环、受控模型与工具执行、客户端断连保活和整个工作进程组回收。

`engine-system.py` 检查并发 CLI 启动、异常恢复、旧代请求、非默认实例与可识别启动错误；`verify.py` 检查 App 退出／强杀不停止 Engine、重开复用同代，以及明确停止。`idle-probe.py` 检查真实 App 与独立 Engine 的空闲活动。

`system-test.py` 是使用受控工作事实的通知／登录集成装置；真实 Engine 托管证据由独立装置取得。其系统写操作须有对应授权，步骤见 [SYSTEM_TEST_PLAN.md](SYSTEM_TEST_PLAN.md)。历史验收记录见 [VALIDATION.md](VALIDATION.md)，当前分支的系统验收状态以最新记录为准。

## Wire

协议源位于 `packages/protocol/src/conversation/`。修改协议后运行 `bun scripts/codegen-swift-protocol.ts`，提交生成的 `Protocol.generated.swift`。`bun run check:imports` 检查一致性，`scripts/macos/check.sh` 运行 MagicKit 和 macOS 原生测试。
