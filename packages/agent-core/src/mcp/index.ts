/**
 * `@magic/agent-core MCP` —— **MCP 客户端适配器**。
 *
 * 本包**不是域**：它实现契约里的连接端口（`McpConnection`），把客户端藏在适配器之后。
 * 协议取官方 SDK；stdio 工具启动复用 execution 的登记后放行边界。
 *
 * 两种接入、一条链：**stdio**（`stdio.ts`，自有进程组）与 **Streamable HTTP**（`http.ts`）
 * 各只答「怎么造一条传输、起不来怎么说、它自己没了怎么说」，发现 / 调用 / 结果 / 状态 /
 * 释放全在 `connection.ts` 那一条共用链上——外面（工具域、权限域、装配）看不见这个区别。
 *
 * ## 协议与 SDK 的版本关系（领取时核对，2026-09-21 / 2026-09-22）
 *
 * - **设计所引规范**：`modelcontextprotocol.io/specification/2026-07-28`。这一版是
 *   「按请求带元数据」的现代修订版（连接不再需要 `initialize` 握手）。
 * - **官方 SDK**：`@modelcontextprotocol/sdk@1.30.0`——它实现的仍是**握手式**那一代：
 *   `LATEST_PROTOCOL_VERSION = '2025-11-25'`、可接受的版本见 `SUPPORTED_PROTOCOL_VERSIONS`。
 * - 故本包**按 SDK 支持的那一代接**（设计原话：「按 MCP 传输规范与**实现时官方 SDK 的
 *   支持版本**核对，不手写协议栈」）：版本在握手时协商，对端给的版本不在 SDK 支持范围内
 *   就落成一句明确的「本版不支持这个版本」。**不自己实现 2026-07-28 那一套**。
 *   两个修订版里，发现 / 审批 / 调用 / 结果 / 取消 / 关闭是同一条链——HTTP 只是换了
 *   元数据的带法，故这一条不影响本轮的能力面。
 *
 * ## 对外四件
 *
 * ① `createMcpServers`（编排：按配置分派传输 · 起手 · 等落定 · 释放）· ② `McpServers` 形态 ·
 * ③ 两条实现级常量（连接 / 调用上限——装配可覆盖，用例不必真等两分钟）·
 * ④ 两条连接实现（用例与探针直接用得上）。
 *
 * **不出去的**：SDK 的类型与实例 · 传输细节 · 编解码 · 装配与工具域的接线
 * （工具定义在 `@magic/coding 工具层` 的 `defineMcpTools` 里合成——本包只管「连接」这一件事）。
 */

import type { McpServerConfig } from '@magic/protocol'
import type { McpConnection, ProcessLedger } from '../ports.ts'
import { isHttpConfig } from '@magic/protocol'
import {
  MCP_BACKOFF_BASE_MS,
  MCP_BACKOFF_MAX_MS,
  MCP_CALL_TIMEOUT_MS,
  MCP_CATALOG_TTL_MS,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_IDLE_TIMEOUT_MS,
  type Connection,
} from './connection.ts'
import { createHttpConnection } from './http.ts'
import { createStdioConnection } from './stdio.ts'

/**
 * 一束连接——**生命周期的那三件**（起手 / 等落定 / 释放）。
 *
 * 「应用层管理连接生命周期」落在这一处：装配造它、等它、收它；工具域只看见
 * `connections` 里那几条端口。**查询与管理**（`/mcp` 那一屏、显式重连）也接在这一束上
 * ——状态在每条连接的 `state` 里、重连是它自己的 `reconnect()`，不必另造一本账。
 */
export type McpServers = {
  /** 按配置顺序（键序）——**身份就是这里的顺序与名字**。 */
  readonly connections: readonly McpConnection[]
  /**
   * **等发现落定**——全部连接走完「起手 → 发现」，各自有界（`connectTimeoutMs`）。
   *
   * 「首轮模型请求前完成发现」就是这一跳：等过它，工具表才是最终的那一份；
   * 失败的那几条落成 `unavailable`（报缘由，**不拖垮内置工具**）。
   */
  ready(): Promise<void>
  /**
   * 显式重连一台（`/mcp reconnect <服务器>`）——**放掉旧的、重走一趟起手与发现**。
   *
   * 交回**那一条连接**（`undefined` ＝ 没有这一台）——调用方读它的 `state` 给回执：
   * 「找到了这一台」不等于「连上了」（要认证的对端照样落成不可用）。
   */
  reconnect(server: string): Promise<McpConnection | undefined>
  /** 非阻塞按需保鲜所有连接（离线退避到期自动重连、活跃且超 TTL 异步刷新目录）。 */
  refreshIfStale(): void
  /**
   * 按最新 `mcp.servers` 增量同步：
   * - 新增条目立即连接与发现；
   * - 配置变更条目先释放旧连接再重新连接；
   * - 删除条目关闭连接并释放自有 stdio 进程组；
   * - 未变更条目保持原连接不断开。
   * 并发调用自动合并串行化，保证以最后一次配置为准、旧配置不会反超覆盖。
   */
  sync(nextServers: Readonly<Record<string, McpServerConfig>>): Promise<void>
  /** 释放**本进程创建**的每个子进程与资源（幂等；不碰用户自己的服务）。 */
  shutdown(): Promise<void>
}

export type McpServersOptions = {
  readonly fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly environment?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly signal?: AbortSignal
  /** 起进程的端口——stdio 传输用它；不传则 stdio 服务器起不来（HTTP 不受影响）。 */
  readonly process?: import('../ports.ts').ProcessPort

  /** 配置里的那一段（`mcp.servers`）——**一个条目一条连接**；空＝一条都没有。 */
  readonly servers: Readonly<Record<string, McpServerConfig>>
  /** 连接 / 发现的上限（毫秒）——缺省 `MCP_CONNECT_TIMEOUT_MS`。 */
  readonly connectTimeoutMs?: number
  /** 一次调用的上限（毫秒）——缺省 `MCP_CALL_TIMEOUT_MS`。 */
  readonly callTimeoutMs?: number
  /** 空闲回收阈值（毫秒）。 */
  readonly idleTimeoutMs?: number
  /** 工具目录鲜度 TTL（毫秒）。 */
  readonly catalogTtlMs?: number
  /** 可恢复失败退避基数（毫秒）。 */
  readonly backoffBaseMs?: number
  /** 可恢复失败退避上限（毫秒）。 */
  readonly backoffMaxMs?: number
  /** 时钟源（测试可注入）。 */
  readonly now?: () => number
  /** 连接表、状态或工具目录实质变化时回调。 */
  readonly onChange?: () => void
  /**
   * **归属账**——stdIO 那几条连接起来的进程组记它一笔。
   *
   * 由装配造一本、**两处共用**（沙箱的每一条命令与这里的每一条服务器）：会话跑起来之后
   * 「哪些进程是我们的」只该有一本账（见契约 `ProcessLedger`）。HTTP 那几条没有本机进程，
   * 自然不记；**预检那条路不给**（那是服务启动时的一趟探针，不归任何 Run）。
   */
  readonly ledger?: ProcessLedger | undefined
}

/**
 * 按配置造一束连接并**当场起手**（不等它——等落定请 `ready()`）。
 *
 * 起手与等待分开，是照着装配那一步的形状来：装配是**同步**的（造各域、接线），
 * 而连服务器是**异步**的。于是「先起手、再在起手该落定的那一处等」——那几跳并行跑，
 * 等的时候一次收齐。
 *
 * **传输按配置分派**（`isHttpConfig`）：有 `url` 走 Streamable HTTP，有 `command` 走 stdio。
 */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonicalJson(item)]),
    )
  }
  return value
}

function serverConfigKey(config: McpServerConfig): string {
  const normalized = isHttpConfig(config)
    ? {
        ...config,
        ...(config.headers !== undefined && Object.keys(config.headers).length === 0 ? { headers: undefined } : {}),
      }
    : {
        ...config,
        ...(config.args !== undefined && config.args.length === 0 ? { args: undefined } : {}),
        ...(config.env !== undefined && Object.keys(config.env).length === 0 ? { env: undefined } : {}),
      }
  return JSON.stringify([isHttpConfig(config) ? 'http' : 'stdio', canonicalJson(normalized)])
}

function cloneServerConfig(config: McpServerConfig): McpServerConfig {
  if (isHttpConfig(config)) {
    return {
      url: config.url,
      ...(config.headers === undefined ? {} : { headers: { ...config.headers } }),
    }
  }
  return {
    command: config.command,
    ...(config.args === undefined ? {} : { args: [...config.args] }),
    ...(config.env === undefined ? {} : { env: { ...config.env } }),
  }
}

type ServerTarget = {
  readonly server: string
  readonly config: McpServerConfig
  readonly key: string
}

type ServerEntry = {
  readonly key: string
  readonly connection: Connection
}

export function createMcpServers(options: McpServersOptions): McpServers {
  const makeConnection = (server: string, config: McpServerConfig): Connection => {
    const shared = {
      server,
      ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      ...(options.catalogTtlMs === undefined ? {} : { catalogTtlMs: options.catalogTtlMs }),
      ...(options.backoffBaseMs === undefined ? {} : { backoffBaseMs: options.backoffBaseMs }),
      ...(options.backoffMaxMs === undefined ? {} : { backoffMaxMs: options.backoffMaxMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.onChange === undefined ? {} : { onChange: notifyChange }),
    }

    return isHttpConfig(config)
      ? createHttpConnection({ ...shared, config, fetch: options.fetch, signal: options.signal })
      : createStdioConnection({
          ...shared,
          config,
          process: options.process ?? (() => { throw new Error('stdio MCP 服务器需要 ProcessPort') })(),
          environment: options.environment, cwd: options.cwd, signal: options.signal,
          ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
        })
  }

  const entries = new Map<string, ServerEntry>()
  const closing = new Set<Connection>()
  const activeStarts = new Map<string, { readonly entry: ServerEntry; readonly promise: Promise<void> }>()
  const superseded = new WeakSet<Connection>()
  let closed = false
  let syncing = false
  let desiredTarget: readonly ServerTarget[] | undefined
  let syncFlight: Promise<void> | undefined

  const notifyChange = (): void => {
    if (closed || syncing) return
    options.onChange?.()
  }

  const initialOrder: string[] = []
  for (const [server, rawConfig] of Object.entries(options.servers)) {
    const config = cloneServerConfig(rawConfig)
    const key = serverConfigKey(config)
    const connection = makeConnection(server, config)
    entries.set(server, { key, connection })
    initialOrder.push(server)
  }

  let currentConnections: readonly McpConnection[] = initialOrder.map((server) => entries.get(server)!.connection)

  const syncCurrentOrder = (order: readonly string[]): void => {
    const ordered: McpConnection[] = []
    for (const server of order) {
      const entry = entries.get(server)
      if (entry !== undefined) ordered.push(entry.connection)
    }
    currentConnections = ordered
  }

  const launchStart = (server: string, entry: ServerEntry): Promise<void> => {
    const record: { readonly entry: ServerEntry; promise: Promise<void> } = {
      entry,
      promise: Promise.resolve(),
    }
    const promise = entry.connection.start().finally(() => {
      if (activeStarts.get(server) === record) activeStarts.delete(server)
    })
    record.promise = promise
    activeStarts.set(server, record)
    return promise
  }

  // 起手那一趟**当场发车**（不 await）——`ready()` 收它们的落定；`start()` 自己不抛
  const starting = initialOrder.map((server) => launchStart(server, entries.get(server)!))

  async function applyTarget(target: readonly ServerTarget[]): Promise<void> {
    if (closed) return
    const targetMap = new Map(target.map((item) => [item.server, item]))
    const toClose: Connection[] = []
    const toCreate: ServerTarget[] = []
    const keptInFlight: Promise<void>[] = []

    for (const [server, entry] of entries) {
      const next = targetMap.get(server)
      if (next === undefined || next.key !== entry.key || superseded.has(entry.connection)) {
        toClose.push(entry.connection)
      }
    }
    for (const item of target) {
      const existing = entries.get(item.server)
      if (existing === undefined || existing.key !== item.key || superseded.has(existing.connection)) {
        toCreate.push(item)
      } else {
        const inflight = activeStarts.get(item.server)
        if (inflight?.entry === existing) keptInFlight.push(inflight.promise)
      }
    }

    if (toClose.length === 0 && toCreate.length === 0) {
      syncCurrentOrder(target.map((item) => item.server))
      if (keptInFlight.length > 0) await Promise.all(keptInFlight)
      return
    }

    if (toClose.length > 0) {
      for (const connection of toClose) {
        if (entries.get(connection.server)?.connection === connection) {
          entries.delete(connection.server)
        }
        closing.add(connection)
      }
      syncCurrentOrder(target.map((item) => item.server))
      await Promise.all(
        toClose.map(async (connection) => {
          try {
            await connection.close()
          } finally {
            closing.delete(connection)
          }
        }),
      )
    }

    // 收尾期间已关机或已有更新目标到达，跳过已过时的建连，直接交由外层循环处理最新目标。
    if (closed || desiredTarget !== undefined) return

    if (toCreate.length === 0) {
      syncCurrentOrder(target.map((item) => item.server))
      if (keptInFlight.length > 0) await Promise.all(keptInFlight)
      return
    }

    const created: { readonly server: string; readonly entry: ServerEntry }[] = []
    for (const item of toCreate) {
      const connection = makeConnection(item.server, item.config)
      created.push({ server: item.server, entry: { key: item.key, connection } })
    }
    for (const item of created) {
      entries.set(item.server, item.entry)
    }
    syncCurrentOrder(target.map((item) => item.server))

    await Promise.all([
      ...created.map(({ server, entry }) => launchStart(server, entry)),
      ...keptInFlight,
    ])
  }

  async function drainSync(): Promise<void> {
    syncing = true
    try {
      while (!closed && desiredTarget !== undefined) {
        const target = desiredTarget
        desiredTarget = undefined
        await applyTarget(target)
      }
    } finally {
      syncing = false
      syncFlight = undefined
      if (!closed) options.onChange?.()
    }
  }

  return {
    get connections() {
      return currentConnections
    },
    ready: async () => {
      await Promise.all(starting)
    },
    reconnect: async (server) => {
      const found = entries.get(server)?.connection
      if (found === undefined) return undefined

      await found.reconnect()
      return found
    },
    refreshIfStale: () => {
      for (const entry of entries.values()) {
        entry.connection.refreshIfStale()
      }
    },
    sync: async (nextServers) => {
      if (closed) return
      const target: ServerTarget[] = Object.entries(nextServers).map(([server, rawConfig]) => {
        const config = cloneServerConfig(rawConfig)
        return { server, config, key: serverConfigKey(config) }
      })
      desiredTarget = target
      // 若某个正在起手的连接已被最新配置删除或修改，立即中止其握手以免拖住后续同步。
      const nextMap = new Map(target.map((item) => [item.server, item]))
      for (const [server, active] of activeStarts) {
        const next = nextMap.get(server)
        if (next === undefined || next.key !== active.entry.key) {
          superseded.add(active.entry.connection)
          void active.entry.connection.close()
        }
      }
      while (!closed) {
        if (syncFlight === undefined) {
          if (desiredTarget === undefined) break
          syncFlight = drainSync()
        }
        const flight = syncFlight
        await flight
        if (desiredTarget === undefined) break
      }
    },
    shutdown: async () => {
      closed = true
      desiredTarget = undefined
      const toClose = new Set<Connection>([
        ...Array.from(entries.values(), (entry) => entry.connection),
        ...closing,
      ])
      entries.clear()
      currentConnections = []
      await Promise.all([
        ...Array.from(toClose, (connection) => connection.close()),
        syncFlight?.catch(() => undefined),
      ])
      const remaining = [...Array.from(entries.values(), (entry) => entry.connection), ...closing]
      entries.clear()
      currentConnections = []
      if (remaining.length > 0) {
        await Promise.all(remaining.map((connection) => connection.close()))
      }
    },
  }
}

export {
  MCP_BACKOFF_BASE_MS,
  MCP_BACKOFF_MAX_MS,
  MCP_CALL_TIMEOUT_MS,
  MCP_CATALOG_TTL_MS,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_IDLE_TIMEOUT_MS,
}
export { compileMcpTool, reconcileMcpTools } from './connection.ts'
export { createHttpConnection } from './http.ts'
export { createStdioConnection } from './stdio.ts'
export type { HttpConnection, HttpConnectionOptions } from './http.ts'
export type { StdioConnection, StdioConnectionOptions } from './stdio.ts'
