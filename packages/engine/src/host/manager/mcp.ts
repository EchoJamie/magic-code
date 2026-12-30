/**
 * Engine 主进程唯一的 MCP 托管服务。
 *
 * - 全局 `mcp.servers` 的唯一连接持有者与唯一状态事实源，多会话共享同一套按需连接/子进程；
 * - 仅在存在至少一台服务器配置时懒初始化登录环境与网络池，避免空配置启动开销；
 * - 通过 Unix Socket IPC 向各 Executor 下推完整工具快照并代理工具调用与取消；
 * - 空白窗口客户端直接由本模块按签名去重广播 `mcp.catalog`，活会话由其 Executor 收到
 *   `mcp.sync` 后自行触发 `emitMcpCatalogIfChanged()`，防止双份事件。
 */
import type {
  ExecutorToManager,
  McpCallOutcome,
  McpCatalogRow,
  McpPart,
  McpProbeRow,
  McpServerConfig,
  McpServerSnapshot,
} from '@magic/protocol'
import { CONFIG_FILE_NAME, WIRE_MESSAGE_BUDGET_BYTES } from '@magic/protocol'
import {
  createBunProcessPort,
  createMcpServers,
  type McpServers,
} from '@magic/agent-core'
import { configStamp, loadConfig } from '../../state/index.ts'
import { createWorkEnvironment, type WorkEnvironment } from '../../state/work-environment.ts'
import { createCachedLoginEnvironment } from '../login-environment.ts'
import type { Executor } from '../executor-control.ts'
import type { ManagerContext } from './context.ts'

const RESULT_FRAME_BUDGET = WIRE_MESSAGE_BUDGET_BYTES - 64 * 1024
const TRUNCATE_NOTICE = '\n…（结果超过单帧上限，已截断）'

export type ManagerMcpHost = {
  snapshot(): readonly McpServerSnapshot[]
  catalog(): readonly McpCatalogRow[]
  probed(): readonly McpProbeRow[]
  ready(): Promise<void>
  refreshIfStale(): void
  sync(nextServers: Readonly<Record<string, McpServerConfig>>, nextStamp?: string | null): Promise<void>
  syncFromDiskIfChanged(): Promise<void>
  handleExecutorCall(executor: Executor, msg: Extract<ExecutorToManager, { t: 'mcp.call' }>): void
  handleExecutorCancel(executor: Executor, requestId: string): void
  handleExecutorRefresh(executor: Executor): void
  cancelExecutorCalls(executor: Executor): void
  pushSnapshotTo(executor: Executor): void
  shutdown(): Promise<void>
}

export type InitialMcpHostConfig = {
  readonly servers: Readonly<Record<string, McpServerConfig>>
  readonly stamp: string | null
  /** 若调用方通过 `options.mcp` 显式注入了服务器表，磁盘指纹未变时保留注入值。 */
  readonly injected: boolean
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo)
}

/** 防止单次工具结果序列化后超过 Unix Socket 单帧上限导致 `link.send` 拒发挂死执行者。 */
function clampOutcome(outcome: McpCallOutcome): McpCallOutcome {
  if (outcome.kind !== 'result') return outcome
  if (utf8Bytes(JSON.stringify(outcome)) <= RESULT_FRAME_BUDGET) return outcome
  const noticeBytes = utf8Bytes(TRUNCATE_NOTICE)
  const parts: McpPart[] = outcome.parts.map((part) => ({ ...part }))
  let remaining = Math.max(0, RESULT_FRAME_BUDGET - 4096)
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    if (part.kind !== 'text' && part.kind !== 'structured') continue
    const size = utf8Bytes(part.text)
    if (size <= remaining) {
      remaining -= size
      continue
    }
    const allowed = Math.max(0, remaining - noticeBytes)
    const clipped = `${truncateUtf8(part.text, allowed)}${TRUNCATE_NOTICE}`
    parts[i] = part.kind === 'text' ? { kind: 'text', text: clipped } : { kind: 'structured', text: clipped }
    remaining = 0
  }
  return { kind: 'result', ok: outcome.ok, parts }
}

function canonicalMcpConfig(config: McpServerConfig): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, item]) => [key, canonical(item)]),
      )
    }
    return value
  }
  const normalized = 'url' in config
    ? {
        ...config,
        ...(config.headers !== undefined && Object.keys(config.headers).length === 0 ? { headers: undefined } : {}),
      }
    : {
        ...config,
        ...(config.args !== undefined && config.args.length === 0 ? { args: undefined } : {}),
        ...(config.env !== undefined && Object.keys(config.env).length === 0 ? { env: undefined } : {}),
      }
  return JSON.stringify(['url' in config ? 'http' : 'stdio', canonical(normalized)])
}

function configSignature(servers: Readonly<Record<string, McpServerConfig>>): string {
  return JSON.stringify(
    Object.entries(servers)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, cfg]) => [name, canonicalMcpConfig(cfg)]),
  )
}

export function installMcpHost(ctx: ManagerContext, initial: InitialMcpHostConfig): ManagerMcpHost {
  const { options, executors, connections, now } = ctx
  const { clients } = connections
  const configPath = `${options.magic.base}/${CONFIG_FILE_NAME}`
  const lifetime = new AbortController()
  const processPort = createBunProcessPort()

  let servers: McpServers | undefined
  let hostNetwork: WorkEnvironment | undefined
  let hostEnv: Readonly<Record<string, string>> | undefined
  let readyPromise: Promise<void> = Promise.resolve()
  let configuredStamp: string | null = initial.stamp
  let configuredSig = configSignature(initial.servers)
  let hasDiskOverride = false
  let shuttingDown = false
  let lastBroadcastBlankSig = ''
  let lastSnapshotSig = ''
  let initialReady = Object.keys(initial.servers).length === 0

  const inFlightCalls = new Map<string, { readonly executor: Executor; readonly controller: AbortController }>()

  const isLiveExecutor = (executor: Executor): boolean =>
    !executor.exited && !executor.run.stopping && executor.run.ended === undefined

  const snapshot = (): readonly McpServerSnapshot[] => {
    if (servers === undefined) return []
    return servers.connections.map((conn) => ({
      server: conn.server,
      transport: conn.transport,
      state: conn.state,
      tools: conn.tools().map((tool) => ({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.parameters,
      })),
      rejected: conn.rejected,
    }))
  }

  const catalog = (): readonly McpCatalogRow[] => {
    if (servers === undefined) return []
    return servers.connections.map((conn) => ({
      server: conn.server,
      transport: conn.transport,
      state: conn.state,
      tools: conn.tools().map((tool) => tool.name),
      rejected: conn.rejected,
    }))
  }

  const probed = (): readonly McpProbeRow[] => {
    if (servers === undefined) return []
    return servers.connections.map((conn) => ({
      server: conn.server,
      state: conn.state,
      rejected: conn.rejected.length,
    }))
  }

  const pushSnapshotTo = (executor: Executor): void => {
    if (shuttingDown || !isLiveExecutor(executor)) return
    executor.link.send({ t: 'mcp.sync', servers: snapshot(), ready: initialReady })
  }

  const broadcastUpdate = (): void => {
    if (shuttingDown) return
    const nextCatalog = catalog()
    const nextProbed = probed()
    ctx.mcpCatalog = nextCatalog
    ctx.probed = nextProbed

    const snap = snapshot()
    const nextSnapSig = JSON.stringify({ ready: initialReady, servers: snap })
    if (nextSnapSig !== lastSnapshotSig) {
      lastSnapshotSig = nextSnapSig
      for (const executor of executors) {
        if (isLiveExecutor(executor)) {
          executor.link.send({ t: 'mcp.sync', servers: snap, ready: initialReady })
        }
      }
    }

    const nextBlankSig = JSON.stringify(nextCatalog)
    if (nextBlankSig !== lastBroadcastBlankSig) {
      lastBroadcastBlankSig = nextBlankSig
      const at = now()
      for (const conn of clients.values()) {
        if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
        if (conn.target === undefined || conn.target.run.session === null) {
          conn.link.send({
            t: 'ev',
            gen: null,
            event: {
              id: 0,
              turn: null,
              at,
              session: conn.selectedSession ?? '',
              kind: 'mcp.catalog',
              data: { servers: nextCatalog },
            },
          })
        }
      }
    }

    ctx.native.changed()
  }

  const ensureHostNetwork = (): { readonly env: Readonly<Record<string, string>>; readonly fetch?: typeof globalThis.fetch } => {
    if (hostNetwork === undefined || hostEnv === undefined) {
      const env = (ctx.workerEnvironment ??= createCachedLoginEnvironment())()
      hostEnv = env
      hostNetwork = createWorkEnvironment(env)
    }
    return {
      env: hostEnv,
      ...(options.mcpFetch !== undefined ? { fetch: options.mcpFetch as typeof globalThis.fetch } : { fetch: hostNetwork.fetch as typeof globalThis.fetch }),
    }
  }

  const createServersInstance = (initialServers: Readonly<Record<string, McpServerConfig>>): McpServers => {
    const net = ensureHostNetwork()
    const lifecycle = options.mcpLifecycle
    const created = createMcpServers({
      environment: net.env,
      cwd: options.magic.base,
      signal: lifetime.signal,
      fetch: net.fetch,
      process: processPort,
      servers: initialServers,
      ...(options.mcpConnectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.mcpConnectTimeoutMs }),
      ...(lifecycle?.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: lifecycle.idleTimeoutMs }),
      ...(lifecycle?.catalogTtlMs === undefined ? {} : { catalogTtlMs: lifecycle.catalogTtlMs }),
      ...(lifecycle?.backoffBaseMs === undefined ? {} : { backoffBaseMs: lifecycle.backoffBaseMs }),
      ...(lifecycle?.backoffMaxMs === undefined ? {} : { backoffMaxMs: lifecycle.backoffMaxMs }),
      onChange: broadcastUpdate,
    })
    return created
  }

  const initialHasServers = Object.keys(initial.servers).length > 0
  if (initialHasServers) {
    servers = createServersInstance(initial.servers)
    readyPromise = servers.ready().then(
      () => {
        initialReady = true
        broadcastUpdate()
      },
      () => {
        initialReady = true
        broadcastUpdate()
      },
    )
    // 先行落盘初始 connecting/idle 读数。
    ctx.mcpCatalog = catalog()
    ctx.probed = probed()
    lastBroadcastBlankSig = JSON.stringify(ctx.mcpCatalog)
    lastSnapshotSig = JSON.stringify({ ready: initialReady, servers: snapshot() })
  } else {
    ctx.mcpCatalog = []
    ctx.probed = []
    lastBroadcastBlankSig = '[]'
    lastSnapshotSig = JSON.stringify({ ready: initialReady, servers: [] })
  }

  const sync = async (
    nextServers: Readonly<Record<string, McpServerConfig>>,
    nextStamp?: string | null,
  ): Promise<void> => {
    if (shuttingDown) return
    if (nextStamp !== undefined) {
      configuredStamp = nextStamp
      hasDiskOverride = true
    }
    const nextSig = configSignature(nextServers)
    if (nextSig === configuredSig && (servers !== undefined || Object.keys(nextServers).length === 0)) {
      return
    }
    configuredSig = nextSig

    if (servers === undefined) {
      if (Object.keys(nextServers).length === 0) {
        initialReady = true
        broadcastUpdate()
        return
      }
      initialReady = false
      servers = createServersInstance(nextServers)
      readyPromise = servers.ready()
      try {
        await readyPromise
      } finally {
        initialReady = true
      }
      broadcastUpdate()
      return
    }

    await servers.sync(nextServers)
    broadcastUpdate()
  }

  const syncFromDiskIfChanged = async (): Promise<void> => {
    if (shuttingDown) return
    const stamp = configStamp(configPath)
    if (stamp === configuredStamp) return
    // 启动显式注入 options.mcp 且磁盘指纹尚未变化时保留注入值；一旦变化即切换为磁盘权威。
    if (initial.injected && !hasDiskOverride && stamp === initial.stamp) return
    try {
      const loaded = loadConfig({ magic: options.magic })
      await sync(loaded.config.mcp?.servers ?? {}, loaded.stamp ?? null)
    } catch {
      // 配置文件编辑中途暂不可解析时保持上次有效托管状态。
    }
  }

  const handleExecutorCall = (executor: Executor, msg: Extract<ExecutorToManager, { t: 'mcp.call' }>): void => {
    const sendResult = (outcome: McpCallOutcome): void => {
      if (executor.exited || executor.run.ended !== undefined) return
      executor.link.send({ t: 'mcp.result', requestId: msg.requestId, outcome: clampOutcome(outcome) })
    }
    if (shuttingDown) {
      sendResult({ kind: 'failed', failure: 'not-sent', reason: 'Engine 正在停止' })
      return
    }
    const connection = servers?.connections.find((conn) => conn.server === msg.server)
    if (connection === undefined) {
      sendResult({ kind: 'failed', failure: 'not-sent', reason: `没有配这一台：「${msg.server}」` })
      return
    }
    const controller = new AbortController()
    const entry = { executor, controller }
    inFlightCalls.set(msg.requestId, entry)
    void connection.call(msg.tool, msg.args, {
      signal: controller.signal,
      ...(msg.timeoutMs === undefined ? {} : { timeoutMs: msg.timeoutMs }),
    }).then(
      (outcome) => {
        if (inFlightCalls.get(msg.requestId) === entry) inFlightCalls.delete(msg.requestId)
        sendResult(outcome)
      },
      (error) => {
        if (inFlightCalls.get(msg.requestId) === entry) inFlightCalls.delete(msg.requestId)
        sendResult({
          kind: 'failed',
          failure: 'unreachable',
          reason: error instanceof Error ? error.message : String(error),
        })
      },
    )
  }

  const handleExecutorCancel = (executor: Executor, requestId: string): void => {
    const entry = inFlightCalls.get(requestId)
    if (entry === undefined || entry.executor !== executor) return
    entry.controller.abort()
  }

  const handleExecutorRefresh = (executor: Executor): void => {
    if (shuttingDown) return
    void (async () => {
      await syncFromDiskIfChanged()
      await readyPromise.catch(() => undefined)
      servers?.refreshIfStale()
      pushSnapshotTo(executor)
    })()
  }

  const cancelExecutorCalls = (executor: Executor): void => {
    for (const [requestId, entry] of inFlightCalls) {
      if (entry.executor !== executor) continue
      inFlightCalls.delete(requestId)
      entry.controller.abort()
    }
  }

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    lifetime.abort()
    for (const entry of inFlightCalls.values()) {
      entry.controller.abort()
    }
    inFlightCalls.clear()
    await servers?.shutdown().catch(() => undefined)
    await hostNetwork?.close().catch(() => undefined)
  }

  return {
    snapshot,
    catalog,
    probed,
    ready: () => readyPromise,
    refreshIfStale: () => {
      servers?.refreshIfStale()
    },
    sync,
    syncFromDiskIfChanged,
    handleExecutorCall,
    handleExecutorCancel,
    handleExecutorRefresh,
    cancelExecutorCalls,
    pushSnapshotTo,
    shutdown,
  }
}
