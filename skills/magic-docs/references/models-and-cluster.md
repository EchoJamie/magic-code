# 模型档位、Engine 服务与跨节点集群

## 1. 供应商接入与认证

在 `<magicBase>/config.json` 的 `providers.<id>` 配置模型连接（`<id>` 为用户自定义连接标识，同一家可配置多条独立连接）：

- **官方适配（`vendor`）**：目前内置 `deepseek`、`minimax` 等官方适配；只需填写 `"vendor"`（可选 `"region"` / `"protocol"`），官方端点由适配提供。
- **自定义接入（无 `vendor`）**：必须填写 `"baseURL"`，并可选 `"protocol"`（`responses`、`messages`、`chat-completions`，缺省为 `responses`）与 `"auth"`（`bearer`、`api-key`、`none`）。
- **密钥来源**：优先读取条目中的 `apiKey`（建议文件权限 `600`）；若为空或省略，则回退读取环境变量 `MAGIC_<连接ID大写与下划线化>_API_KEY`（如 `my-vendor` 对应 `MAGIC_MY_VENDOR_API_KEY`）。密钥永不写入日志或会话记录。

### 模型元数据与 `modelOverrides`

模型规格（输入/输出/上下文窗口）、能力（`chat`、`image`、`tools`）与思考能力按以下优先级取值：**不按型号前缀猜能力**。

1. `providers.<id>.modelOverrides.<精确型号ID>`（用户显式覆盖：`limits`、`capabilities`、`reasoningSupport`、`traits`）
2. 供应商模型列表接口返回的实时规格
3. 本地 `Models.dev` 缓存（`<magicBase>/cache/models.dev.json`，按需或 `/model refresh` 刷新）
4. 缺省保持**未知**（例如图片支持状态未知时照常发送并如实报错；仅明确声明 `capabilities.image: false` 时在发送前拦截并提示换模或移图）

## 2. 三档模型与独立思考设置

- **三档工作模型（`models`）**：
  - `cantrip`：轻量快速档；**网页提炼（`web_fetch`）与上下文压缩（`/compact`）固定使用此档并关闭思考**。
  - `spell`：主力日常开发档。
  - `arcane`：高强度复杂分析与深度审查档。
- **`defaultTier` 记录**：记录开局默认使用的档位（`cantrip` / `spell` / `arcane`；未设置时按统一兜底解析：优先 `spell`，其次 `arcane`、`cantrip`，单档配置亦可正常工作）。每次通过 `/model` 切档会更新此记录。**`"default"` 不是独立档位名**，`--model` 参数与 `models` 配置键仅接受 `cantrip` / `spell` / `arcane`。
- **独立思考强度（`reasoning`）**：与 `models` 映射解耦，挂在会话或成员维度：
  - `default`：不发送思考参数，由服务端决定。
  - `off`：显式关闭思考（与 `default` 不同）。
  - `level`：指定模型声明的推理档位（如 `low`、`medium`、`high` 等，仅接受该模型声明的合法值）。
  - `budget`：指定 `budgetTokens` 正整数预算。
- **常用入口**：
  - `/model`：切换档位，或进入 `/model connect`（接入新连接）、`/model manage`（管理连接与三档映射）、`/model refresh [连接ID]`（刷新远端模型列表与 Models.dev 资料）。在协作成员会话视图中只修改该成员。多个档位共用同一型号时，重新打开会话仍显示上次选择的档位。
  - `/effort [参数]`：打开思考等级选择器或直接设置思考等级。
  - `magic --model <cantrip|spell|arcane>`：命令行指定启动档位。

## 3. Magic Engine 后台服务与诊断

Magic Engine 是独立于 TUI 与 macOS App 的常驻宿主进程：退出终端或关闭 App 窗口后，已受理的会话、后台命令与协作成员继续运行。

- **macOS `launchd` 托管**：由当前登录会话的 `launchd`（`gui/<uid>`）按需启动并托管，异常退出自动拉起、正常停止返回 0；元数据与 plist 位于 `~/Library/Application Support/Magic Code/`（不影响非托管手动进程）。
- **服务控制命令**：
  - `magic engine status`：查看 Engine 运行状态与实际数据实例路径。
  - `magic engine start` / `magic engine stop`：显式启动或安全停止本机 Engine。
  - 若需底层服务操作（如切换默认数据父目录 `switch --parent` 或移除系统任务 `remove`），可调用组件二进制 `~/Library/Application Support/Magic Code/components/magic-engine service status|start|stop|switch|remove`。
- **诊断与调试**：
  - `magic --debug --log-level <error|warn|info|debug|trace>` / `magic --no-debug`：持久化保存调试开关与日志等级，并即时生效于运行中 Engine。
  - 日志落盘于 `<magicBase>/logs/`（JSONL 结构化事件，不含对话正文与凭据）。

## 4. 跨节点集群互联（如 MBP <-> Mac mini）

集群互联允许本机 TUI 或 App 安全连接另一台机器上的 Magic Engine，直接在远端工作区浏览、创建或接回会话。

- **安全机制**：双向质询签名握手 + TLS 证书指纹钉扎 + 一次性接入密钥。新节点使用 ECDSA P-256，集群互联和原生伴侣直连均兼容已有 Ed25519 节点，无需更换节点身份。拓扑与凭据保存在 `<magicBase>/network.json`。固定监听端口默认 `0.0.0.0:47471`（端口被占用时不回退随机端口）。

### MBP <-> Mac mini 配对步骤

1. **在工作机（如 Mac mini）开启 Engine 与监听并导出邀请码**：
   - 确认 Engine 在线：`magic engine start`
   - 在 Mac mini 终端运行 `magic cluster`（或会话内 `/cluster`，亦支持离线操作 `network.json`）：
     - `/cluster enable`（默认监听 `0.0.0.0:47471`，可用 `/cluster port <端口>` 修改）
     - `/cluster export <Mac-mini-IP或Tailscale地址>:47471`（生成一次性邀请码，不含私钥）
2. **在随身机（如 MBP）导入邀请码**：
   - 在 MBP 终端运行 `magic cluster` 或会话内 `/cluster add`，依次填写：
     - 对端地址：`host:port`（如 `100.64.0.12:47471`）
     - 邀请码：粘贴 Mac mini 导出的邀请码（掩码输入，不落日志）
     - 备注名（可选）：如 `mac-mini`
   - 如需命令行非交互导入，可调用 `~/Library/Application Support/Magic Code/components/magic-engine`，并通过标准输入传入避免凭据出现在进程参数中：
     `printf '%s' '<邀请码>' | ~/Library/Application\ Support/Magic\ Code/components/magic-engine cluster add --stdin --endpoint 100.64.0.12:47471 --label mac-mini`
3. **验证连通性**：运行 `/cluster status` 或 `magic-engine cluster status`（调用上述组件路径），确认对端状态为 `在线`（`online`）。

### 原生伴侣设备配对

在目标 Mac 上启用集群监听，为每台设备分别运行 `magic-engine cluster issue-companion --endpoint <设备可达的主机:端口> --label <设备名>`。输出的 `invite` 包含接入地址、节点 SPKI 指纹和该设备专属的 `companion` 令牌，请仅交给配对设备。客户端通过同端口的 `/magic/companion` 建立 WSS 连接，远程密码认证须回到本机处理。

在 macOS 伴侣中按 `⌘0`（数字零）打开工作台。选中会话后按 `⌘O`（字母 O）按首选终端设置接回或复制命令。接回远端会话时，终端使用本机集群配对。只有设备邀请时，在「引擎与节点」中导入目标节点的集群邀请，再接回会话。

`magic-engine cluster status` 列出 `cluster.companions` 的名称与 ID。使用 `magic-engine cluster revoke-companion <id>` 可单独断开并撤销该设备，其他连接不受影响。`/cluster reset-pairing` 会同时清除全部伴侣配对。

### 移动端连接与提醒

Mac 工作台、iPhone 和 iPad 的会话列表按项目分组，正在运行和等待处理的会话靠前。点项目名可折叠或展开该项目下的会话。搜索会话标题或工作区路径时会自动展开匹配项，清空搜索后恢复原来的折叠状态。Mac 上批量选择会话后，收起项目会将该项目的会话移出批量选择。

iPhone 和 iPad 支持保存多台引擎配对，并在侧栏抽屉中切换当前连接的引擎。同一时间仅保持一个活跃引擎连接，不做跨连接聚合。新增配对、扫码或重配时按节点追加或更新对应记录，不会覆盖已保存的其他引擎。切换或配对失败时保留原有连接。核对节点公钥、连接成功后才将设备令牌保存到系统钥匙串；网络恢复后点「重试配对」可重用刚扫的邀请，授权失效则需重新配对。

移动端支持通过局域网发现附近 Mac 配对（Bonjour 服务名为 `_magicpair._tcp`，握手路径为 `/magic/pair`）。在 Mac 客户端运行并开启集群监听与「允许附近设备配对」后，Mac 上的 Magic Engine 会复用现有 WSS 监听端口被动广播与响应配对请求，不会主动扫描手机；Mac 客户端退出后广播自动停止。手机在添加引擎时按需发现附近的 Mac，经 SPKI 钉扎 TLS 与临时 P-256 协商后核对双方显示的 6 位校验码，由 Mac 点「允许」签发设备授权并返回局域网、`.local` 及 Tailscale 候选地址。对于远端或无界面的 Engine，仍可在 Mac 的「引擎与节点」页选择「配对设备」，填写设备名称与手机可达的 Mac 地址与端口后「生成邀请」，再通过移动端扫码配对。二维码页显示实际监听状态，尚未监听时可直接打开「监听设置」。

已配对的 Engine 通过 Bonjour `_magiccode._tcp` 广播 TXT 记录 `node=<nodeId>` 和 `v=<NATIVE_PROTOCOL>`。当网络环境或局域网 IP 变化后，移动端可借此自动漫游重连到同一节点而无需重新授权，同时全程保留 SPKI 公钥指纹钉扎校验。

移动端会为每台已保存的引擎维护独立的本地只读离线缓存，保存会话列表、工作区、计划、收件箱战报、已浏览过的对话正文与战报内容。离线或重连期间可先只读查看缓存，连接恢复后静默刷新。移除某台引擎的本地配对时会一并清除该连接的离线缓存，但不会吊销 Mac 上的设备授权。

在签发的 Mac 上，点设备旁的「显示配对码」可从本机钥匙串取回原邀请。重扫同一码不会新增授权。若取不到原邀请，可在同一页手动生成新配对码。配对成功后，核对手机设置和 Mac 设备列表中的授权 ID，再吊销旧授权。

可选的锁屏提醒由常在线的 Engine 发送。在该节点 `<magicBase>/push.json` 配置所用通道并重启 Engine。以下为开发签名设备的 APNs 示例。

```json
{
  "apns": {
    "teamId": "TEAM_ID",
    "keyId": "KEY_ID",
    "keyPath": "AuthKey.p8",
    "topic": "com.magiccode.mobile",
    "sandbox": true
  }
}
```

`keyPath` 使用绝对路径或相对数据目录的路径。私钥仅留在发送端。生产推送省略 `sandbox`。配对后点「启用锁屏通知」。允许系统通知后，客户端向 APNs 注册并将设备令牌交给引擎。系统通知已关闭时可前往系统设置开启。若显示「锁屏通知注册失败」，可点「重试」。签名需包含推送权限，重试无法补齐签名缺少的权限。撤销设备授权时同时移除设备令牌。未开启推送仍可查看应用内收件箱。

使用 Bark 时，将顶层 `bark` 设为所用服务的设备地址（含设备密钥），可独立使用。待审批、计划运行失败和熔断触发紧急提醒。失败与熔断同时发生时只提醒一次，点击直达该次战报。成功战报仅在顶层 `reports` 为 `true` 时推送。点击提醒通过 `magiccode://` 打开相应会话、计划或战报。

### 切换目标节点与远端工作区（`/target` 与 `--node`）

- **终端内热切换**：
  - `/target`：打开节点与工作区选择器（选择 `本机` 或在线对端节点，再选择候选工作区或输入自定义远端路径）。
  - `/target <节点名|备注|前缀|节点ID> [远端路径]`：直切目标节点与工作区。
  - `/target local [本机路径]`：切回本机节点。
  - `/target status`：查看当前工作节点、远端/本机状态、工作区与链路状态。
- **命令行直连启动**：
  - `magic --node mac-mini --workspace ~/project`
  - `magic --node mac-mini resume <会话ID>`
- **跨节点配置与偏好边界**：切至远端节点后，模型供应商、MCP、规则、`config.json` 均使用**远端节点**的配置；TUI 主题、状态行、输入方式（`inputMode`）等 `preferences.json` 完全由**入口本机**客户端自治读写与热同步，绝不经由 Engine / RunWire 传输，远端节点的 `preferences.json`（即便内容不同或已损坏）完全不影响入口端；且远端会话禁止远程修改目标机的 `/cluster` 拓扑。

### 集群常见报错与排查

| 状态 / 错误码 | 含义与处理方式 |
| --- | --- |
| `offline` / `reconnecting` | 对端 Engine 未启动、网络不可达或防火墙拦截端口 `47471`。在目标机确认 `magic engine status`，用 `/cluster reconnect [nodeId]` 重试 |
| `AUTH_FAILED` | 接入密钥或签名核验失败（常见于对端重置了配对）。在对端重新 `/cluster export`，本机移除或重新导入邀请码 |
| `IDENTITY_MISMATCH` / `TLS_VERIFICATION_FAILED` | 对端证书公钥与本地记录不一致或地址连错设备。确认 `host:port` 未接错机器，然后 `/cluster remove <nodeId>` 后重新导入最新邀请码 |
| `SELF_CONNECTION` | 对端地址指向了当前节点自身，请修正 `/cluster edit <nodeId> <host:port>` |
| `PROTOCOL_ERROR` | 节点通信协议校验失败，请在 Mac 上重新验证并连接。若两端协议版本不兼容，请升级至同协议版本 |
| `STORE_UNAVAILABLE` | `<magicBase>/network.json` 损坏或权限异常，检查文件读写权限与 JSON 完整性 |
| 需要彻底废除旧配对 | 执行 `/cluster reset-pairing` 轮换本机接入密钥并断开全部已配对连接 |
