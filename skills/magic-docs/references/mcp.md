# MCP 外部工具接入与排障

Magic Code 支持通过用户显式配置接入本地 `stdio` 与远端 `Streamable HTTP` 两类 MCP（Model Context Protocol）服务器。

## 1. 配置落点与安全边界

- **唯一配置入口**：`<magicBase>/config.json`（默认 `~/.magic/config.json`）中的 `mcp.servers`。
- **仓库配置文件不自动授权**：工作区目录中出现的 `.mcp.json` 等文件**不会**被自动读取或拉起进程；只有写入用户 `config.json` 的服务器才会被连接。
- **服务器名规范**：键名必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`，且**严禁包含双下划线 `__`**、空格或其他符号。
  - 模型侧注册名：`mcp__<服务器名>__<工具名>`（通过首个 `__` 切分服务器身份，故服务器名不能含 `__`）。
  - 界面展示名：`<服务器名> / <工具名>`。
- **凭据隔离**：`env` 与 `headers` 中的密钥只传给对应子进程或 HTTP 请求，不写入日志、会话记录、模型上下文或 `/mcp` 界面。

## 2. 两种接入方式配置形制

同一服务器条目只能选择一种方式：**提供 `command` 即走 `stdio`，提供 `url` 即走 `Streamable HTTP`**；两者同时存在或同时缺失都会导致配置校验报错。

```json
{
  "mcp": {
    "servers": {
      "filesystem": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/docs"],
        "env": {
          "LOG_LEVEL": "info"
        }
      },
      "remote-docs": {
        "url": "https://mcp.example.com/mcp",
        "headers": {
          "Authorization": "Bearer YOUR_TOKEN"
        }
      }
    }
  }
}
```

### `stdio`（本地子进程）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | 要启动的可执行命令或绝对路径（如 `npx`、`bun`、`/usr/local/bin/my-mcp`） |
| `args` | 否 | 字符串数组，命令行参数 |
| `env` | 否 | 字符串键值表，追加给子进程的环境变量；未列出的宿主敏感变量不会因启动 MCP 而全量透传 |

- **生命周期**：Engine 退出或从配置移除对应服务器时，依次关闭 `stdin`、等待退出并按进程组收尾自己拉起的子进程（同时清理进程归属账），不触碰用户手动启动的其他进程。

### `Streamable HTTP`（远端端点）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `url` | 是 | 合法的 `http://` 或 `https://` 端点地址 |
| `headers` | 否 | 字符串键值表，请求头（如 `Authorization`）；**值必须是可见 ASCII 字符**（禁止换行、控制字符或未编码中文） |

- **认证限制**：当前版本**不支持交互式 OAuth 登录流程**；遇到需要鉴权的服务（HTTP `401`/`403`），需将静态 token 或凭据写入 `headers`。
- **生命周期**：退出、移除或断开时向服务端发送会话终止请求（HTTP `DELETE`）。

## 3. 配置热加载（无需重启 Engine）

修改 `<magicBase>/config.json` 中的 `mcp.servers` 后，运行中的 Engine 会通过文件监听自动同步变更，无需重启：

- **增量生效**：
  - **新增服务器**：立即建立连接并完成工具发现，活会话在下一轮模型请求即可调用新工具。
  - **修改服务器**（`command` / `args` / `env` / `url` / `headers` 等任意字段变更）：先清理旧连接（含释放旧 `stdio` 子进程），再按新配置重新连接。
  - **移除服务器**：立即关闭连接并释放自有 `stdio` 子进程与进程归属记录（HTTP 连接发送 `DELETE` 终止会话）。
  - **未改动服务器**：保持既有连接存活，不中断、不重连。
- **单次请求边界**：热加载不会在单次模型流式请求中途篡改工具表，变更从下一轮模型请求开始生效。
- **状态同步**：空白窗口 `/mcp`、活会话 `/mcp` 与 macOS 原生状态投影都会实时刷新最新服务器列表与连接状态；多智能体 `readonly: true` Worker 在热加载后仍保持禁用外部 MCP 工具。
- **无需重启边界**：Engine 配置项中 `mcp`、`providers`、`models`、`defaultTier`、`web`、`rules`、`skills`、`network`、`debugMode`、`logLevel` 均支持无需重启的热加载（其中 `models` 与 `defaultTier` 变更保留已运行会话/Agent 的当前锁定模型，对新会话、后续 `/model` 切档及 `cantrip` 辅助调用生效；`providers.<id>.modelOverrides` 在下一次模型请求生效）；`workspaceRoots` 与 `agentRoles` 对新会话或新派生 Worker 生效；`preferences.json` 由客户端本机自治读写与热同步，不经过 Engine；仅切换 `<magicBase>` 数据目录或二进制升级需要重启 Engine。

## 4. 权限与调用失败语义

- **默认放行**：外部工具遵循默认放行策略，但系统**不采信**服务器自报的 `readOnly` / `idempotent` 等 `annotations` 提示，也**绝不自动重试**。
- **失败分级**：
  - 连接未建立或已断开：明确报告**未发出**（远端不会执行）。
  - 请求超时或发送后连接断开：明确报告**效果未知，远端可能已执行**（需人工核对，避免盲目重放）。
  - 取消中断：向远端发送取消请求并停止等待，不假称远端操作已撤销。
- **多智能体协同下的限制**：
  - 派生为 `readonly: true` 的 Worker **禁用所有外部 MCP 工具**。
  - 普通 Worker 在角色 `tools` 未显式限制时允许调用，若配置了 `agentRoles.<role>.tools` 则仅允许列表内包含的 `mcp__...` 工具。

## 5. 常用命令与故障排查

- `/mcp`：查看所有已配置服务器连接状态（`可用` / `还在连` / `不可用` / `未连接`）及不可用原因。
- `/mcp <服务器名>`：查看该服务器的工具列表、具体报错以及**被拒收的工具**。
- `/mcp reconnect <服务器名>`：释放旧连接、重新握手并刷新工具清单（仅重建连接与发现，不重放此前超时或中断的业务调用）。
- `magic doctor`：保持离线只读，**不会**连接或探测 MCP 服务器。

### 常见故障速查

| 现象 | 常见原因 | 排查与修复 |
| --- | --- | --- |
| 启动配置报错 `mcp.servers.<name>` | 服务器名含 `__`、空格或非字母数字开头；同时写了 `command` 和 `url`；`headers` 含非 ASCII 字符 | 修改服务器名为 `a-zA-Z0-9._-` 组合；仅保留 `command` 或 `url` 之一；对 `headers` 值做编码或去除中文/换行 |
| 状态显示 `不可用`，单台连不上 | `command` 不在登录 shell 的 `PATH` 中；远端返回 `401`/`403` 或 URL 非 Streamable HTTP 端点 | 为 `command` 改用绝对路径或在 `headers` 补充有效凭据（保存 `config.json` 后自动热重载）；若仅远端服务恢复而配置未变，可执行 `/mcp reconnect <服务器名>` |
| 服务器显示可用，但缺少某几个工具 | 服务器自报的工具名含非法字符（只允许 `^[A-Za-z0-9._-]+$`）或同服务器内重名 | 执行 `/mcp <服务器名>` 查看“没收下”的具体工具与拒收原因（单件工具拒收不影响同服务器其他合法工具与内置工具） |
| 配了 `.mcp.json` 却完全没出现 | `.mcp.json` 位于工作区目录中而非用户 `config.json` | 将配置迁移至 `<magicBase>/config.json` 的 `mcp.servers` 下 |
| 连接失败是否拖垮内置工具 | 不会 | 单台或全部 MCP 服务器失败时，内置工具仍正常工作 |
