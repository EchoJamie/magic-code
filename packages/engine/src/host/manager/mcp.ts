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
import { CONFIG_FILE_NAME, CONTROL_BACKLOG_GRACE_MS, WIRE_MESSAGE_BUDGET_BYTES } from '@magic/protocol'
import {
  createBunProcessPort,
  createMcpServers,
  type McpConnection,
  type McpServers,
} from '@magic/agent-core'
import { configStamp, loadConfig } from '../../state/index.ts'
import { createWorkEnvironment, type WorkEnvironment } from '../../state/work-environment.ts'
import { createCachedLoginEnvironment } from '../login-environment.ts'
import type { Executor } from '../executor-control.ts'
import type {
  ManagerClusterSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerMcpHost,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type { ManagerMcpHost } from './context-types.ts'

export type McpHostContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'now'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
  & Pick<ManagerMcpSlice, 'mcpCatalog' | 'probed'>
  & Pick<ManagerCommandsCapabilities, 'workerEnvironment'>

const RESULT_FRAME_BUDGET = WIRE_MESSAGE_BUDGET_BYTES - 64 * 1024
const TRUNCATE_NOTICE = '\n…（结果超过单帧上限，已截断）'
const RESULT_RETRY_DELAY_MS = 50
const RESULT_RETRY_MAX_ATTEMPTS = Math.ceil(CONTROL_BACKLOG_GRACE_MS / RESULT_RETRY_DELAY_MS)
const RESULT_RETRY_MAX_QUEUE = 256

export type McpHostRetryOptions = {
  readonly delayMs?: number
  readonly maxAttempts?: number
  readonly maxQueue?: number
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

function sliceSafeUtf16(text: string, end: number): string {
  if (end <= 0) return ''
  let safeEnd = Math.min(end, text.length)
  if (safeEnd < text.length) {
    const code = text.charCodeAt(safeEnd - 1)
    if (code >= 0xd800 && code <= 0xdbff) safeEnd -= 1
  }
  return text.slice(0, safeEnd)
}

function truncateJsonString(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2) return ''
  if (utf8Bytes(JSON.stringify(text)) <= maxJsonBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const candidate = sliceSafeUtf16(text, mid)
    if (utf8Bytes(JSON.stringify(candidate)) <= maxJsonBytes) lo = mid
    else hi = mid - 1
  }
  return sliceSafeUtf16(text, lo)
}

/** 防止单次工具结果序列化后超过 Unix Socket 单帧上限（精确计入 JSON 转义、多部件与代理对边界）。 */
export function clampOutcome(outcome: McpCallOutcome): McpCallOutcome {
  if (utf8Bytes(JSON.stringify(outcome)) <= RESULT_FRAME_BUDGET) return outcome

  if (outcome.kind === 'failed') {
    const emptyBytes = utf8Bytes(JSON.stringify({ ...outcome, reason: '' }))
    const noticeJsonBytes = utf8Bytes(JSON.stringify(TRUNCATE_NOTICE))
    const allowed = Math.max(2, RESULT_FRAME_BUDGET - emptyBytes - noticeJsonBytes)
    const candidate: McpCallOutcome = {
      ...outcome,
      reason: `${truncateJsonString(outcome.reason, allowed)}${TRUNCATE_NOTICE}`,
    }
    if (utf8Bytes(JSON.stringify(candidate)) <= RESULT_FRAME_BUDGET) return candidate
    return { kind: 'failed', failure: outcome.failure, reason: '工具失败原因超过单帧上限，已截断' }
  }

  const noticeText = TRUNCATE_NOTICE.trimStart()
  const noticePart: McpPart = { kind: 'text', text: noticeText }
  const noticePartBytes = utf8Bytes(JSON.stringify(noticePart)) + 1
  const wrapperBytes = utf8Bytes(JSON.stringify({ kind: 'result', ok: outcome.ok, parts: [] }))
  let remaining = Math.max(0, RESULT_FRAME_BUDGET - wrapperBytes - 64)
  const parts: McpPart[] = []
  let truncated = false
  let endsWithNotice = false

  for (const part of outcome.parts) {
    const fullBytes = utf8Bytes(JSON.stringify(part)) + 1
    if (fullBytes <= remaining) {
      parts.push(part)
      remaining -= fullBytes
      continue
    }
    truncated = true
    if (part.kind === 'text' || part.kind === 'structured') {
      const emptyPartBytes = utf8Bytes(JSON.stringify({ kind: part.kind, text: '' })) + 1
      const allowedTextJsonBytes = remaining - emptyPartBytes - utf8Bytes(JSON.stringify(TRUNCATE_NOTICE))
      if (allowedTextJsonBytes >= 2) {
        const clipped = `${truncateJsonString(part.text, allowedTextJsonBytes)}${TRUNCATE_NOTICE}`
        const nextPart: McpPart = part.kind === 'text' ? { kind: 'text', text: clipped } : { kind: 'structured', text: clipped }
        const nextBytes = utf8Bytes(JSON.stringify(nextPart)) + 1
        if (nextBytes <= remaining) {
          parts.push(nextPart)
          remaining -= nextBytes
          endsWithNotice = true
        }
      }
    }
    break
  }

  if (truncated && !endsWithNotice) {
    if (noticePartBytes <= remaining || parts.length === 0) {
      parts.push(noticePart)
    } else {
      parts[parts.length - 1] = noticePart
    }
  }

  const finalOutcome: McpCallOutcome = { kind: 'result', ok: outcome.ok, parts }
  if (utf8Bytes(JSON.stringify(finalOutcome)) <= RESULT_FRAME_BUDGET) return finalOutcome
  return { kind: 'result', ok: outcome.ok, parts: [noticePart] }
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

export function installMcpHost(
  ctx: McpHostContext,
  initial: InitialMcpHostConfig,
  retryOptions?: McpHostRetryOptions,
): ManagerMcpHost {
  const retryDelayMs = retryOptions?.delayMs ?? RESULT_RETRY_DELAY_MS
  const maxRetryAttempts = retryOptions?.maxAttempts ?? RESULT_RETRY_MAX_ATTEMPTS
  const maxRetryQueue = retryOptions?.maxQueue ?? RESULT_RETRY_MAX_QUEUE
  const { options, executors, connections, now } = ctx
  const { clients } = connections
  const configPath = `${options.magic.base}/${CONFIG_FILE_NAME}`
  const lifetime = new AbortController()
  const processPort = createBunProcessPort()

  let servers: McpServers | undefined
  let hostNetwork: WorkEnvironment | undefined
  let hostEnv: Readonly<Record<string, string>> | undefined
  let readyEpoch = 0
  let readyPromise: Promise<void> = Promise.resolve()
  let activeSync: Promise<void> = Promise.resolve()
  let desiredStamp: string | null = initial.stamp
  let desiredSig = configSignature(initial.servers)
  let hasDiskOverride = false
  let shuttingDown = false
  let lastBroadcastBlankSig = ''
  let lastSnapshotSig = ''
  let mcpRev = 0
  let initialReady = Object.keys(initial.servers).length === 0
  const connAppliedGens = new WeakMap<McpConnection, number>()
  const connConfigSigs = new WeakMap<McpConnection, string>()
  const desiredConfigSigs = new Map<string, string>()
  let nextServerGen = 1
  const updateDesiredConfigSigs = (nextServers: Readonly<Record<string, McpServerConfig>>): void => {
    desiredConfigSigs.clear()
    for (const [name, cfg] of Object.entries(nextServers)) {
      desiredConfigSigs.set(name, canonicalMcpConfig(cfg))
    }
  }
  updateDesiredConfigSigs(initial.servers)

  const inFlightCalls = new Map<string, { readonly executor: Executor; readonly controller: AbortController }>()
  type PendingFallback = { readonly requestId: string; readonly outcome: McpCallOutcome; attempts: number }
  const pendingFallbacks = new Map<Executor, PendingFallback[]>()
  const fallbackTimers = new Map<Executor, ReturnType<typeof setTimeout>>()
  const dirtySyncAttempts = new Map<Executor, number>()

  const isLiveExecutor = (executor: Executor): boolean =>
    !executor.readonlyWake && !executor.exited && !executor.run.stopping && executor.run.ended === undefined

  const clearFallbackQueue = (executor: Executor): void => {
    const timer = fallbackTimers.get(executor)
    if (timer !== undefined) {
      clearTimeout(timer)
      fallbackTimers.delete(executor)
    }
    pendingFallbacks.delete(executor)
    dirtySyncAttempts.delete(executor)
  }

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
      generation: connAppliedGens.get(conn) ?? 0,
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

  const failExecutorBacklog = (executor: Executor, reason: string): void => {
    executor.diagnostic?.('error', 'mcp.ipc.backlog_exceeded', { reason })
    cancelExecutorCalls(executor)
    if (!executor.exited && executor.run.ended === undefined) {
      executor.run.stopping = true
      executor.run.reclaimNote ??= reason
      void ctx.runStops?.escalateStop?.(executor)
    }
    executor.link.close()
  }

  const recordSyncFailure = (executor: Executor): void => {
    const nextAttempts = (dirtySyncAttempts.get(executor) ?? 0) + 1
    if (nextAttempts === 1) {
      executor.diagnostic?.('warn', 'mcp.sync.deferred', { attempts: nextAttempts })
    }
    if (nextAttempts >= maxRetryAttempts) {
      dirtySyncAttempts.delete(executor)
      executor.diagnostic?.('warn', 'mcp.sync.dropped', {
        attempts: nextAttempts,
        closed: executor.link.closed,
      })
      return
    }
    dirtySyncAttempts.set(executor, nextAttempts)
    scheduleFallbackRetry(executor)
  }

  const pushSnapshotTo = (executor: Executor): void => {
    if (shuttingDown || !isLiveExecutor(executor)) return
    const sent = executor.link.send({ t: 'mcp.sync', servers: snapshot(), ready: initialReady })
    if (sent) dirtySyncAttempts.delete(executor)
    else recordSyncFailure(executor)
  }

  const scheduleFallbackRetry = (executor: Executor): void => {
    if (fallbackTimers.has(executor) || shuttingDown || executor.exited || executor.run.ended !== undefined || executor.link.closed) {
      return
    }
    const timer = setTimeout(() => {
      fallbackTimers.delete(executor)
      if (shuttingDown || executor.exited || executor.run.ended !== undefined || executor.link.closed) {
        clearFallbackQueue(executor)
        return
      }
      const queue = pendingFallbacks.get(executor)
      if (queue !== undefined) {
        while (queue.length > 0) {
          const item = queue[0]!
          if (executor.link.send({ t: 'mcp.result', requestId: item.requestId, outcome: item.outcome })) {
            queue.shift()
            continue
          }
          item.attempts += 1
          if (item.attempts >= maxRetryAttempts) {
            failExecutorBacklog(executor, 'MCP 工具结果 IPC 重试超过上限，终止背压执行者')
            return
          }
          scheduleFallbackRetry(executor)
          return
        }
        pendingFallbacks.delete(executor)
      }
      if (dirtySyncAttempts.has(executor) && isLiveExecutor(executor)) {
        pushSnapshotTo(executor)
      }
    }, retryDelayMs)
    timer.unref?.()
    fallbackTimers.set(executor, timer)
  }

  const broadcastUpdate = (): void => {
    if (shuttingDown) return
    const nextCatalog = catalog()
    const nextProbed = probed()
    ctx.mcpCatalog = nextCatalog
    ctx.probed = nextProbed

    const snap = snapshot()
    const nextSnapSig = JSON.stringify({ ready: initialReady, servers: snap })
    let changed = false
    const snapshotChanged = nextSnapSig !== lastSnapshotSig
    if (snapshotChanged) {
      lastSnapshotSig = nextSnapSig
      changed = true
    }
    for (const executor of executors) {
      if (!isLiveExecutor(executor)) continue
      if (!snapshotChanged && !dirtySyncAttempts.has(executor)) continue
      if (executor.link.send({ t: 'mcp.sync', servers: snap, ready: initialReady })) {
        dirtySyncAttempts.delete(executor)
      } else {
        recordSyncFailure(executor)
      }
    }

    const nextBlankSig = JSON.stringify(nextCatalog)
    if (nextBlankSig !== lastBroadcastBlankSig) {
      lastBroadcastBlankSig = nextBlankSig
      changed = true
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

    if (changed) {
      mcpRev += 1
      ctx.native.changed()
    }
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
      onConnectionCreated: (conn, cfg) => {
        connAppliedGens.set(conn, nextServerGen++)
        connConfigSigs.set(conn, canonicalMcpConfig(cfg))
      },
    })
    return created
  }

  const initialHasServers = Object.keys(initial.servers).length > 0
  if (initialHasServers) {
    servers = createServersInstance(initial.servers)
    const epoch = ++readyEpoch
    readyPromise = servers.ready().then(
      () => {
        if (readyEpoch === epoch) initialReady = true
        broadcastUpdate()
      },
      () => {
        if (readyEpoch === epoch) initialReady = true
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

  const sync = (
    nextServers: Readonly<Record<string, McpServerConfig>>,
    nextStamp?: string | null,
  ): Promise<void> => {
    if (shuttingDown) return Promise.resolve()
    // 启动显式注入 options.mcp 且磁盘指纹未变时保留注入值，避免 watchConfig 首帧覆写。
    if (initial.injected && !hasDiskOverride && nextStamp !== undefined && nextStamp === initial.stamp) {
      return activeSync
    }
    if (nextStamp !== undefined) {
      desiredStamp = nextStamp
      hasDiskOverride = true
    }
    const nextSig = configSignature(nextServers)
    if (nextSig === desiredSig && (servers !== undefined || Object.keys(nextServers).length === 0)) {
      return activeSync
    }
    desiredSig = nextSig
    updateDesiredConfigSigs(nextServers)

    const runSync = async (): Promise<void> => {
      if (shuttingDown) return
      if (servers === undefined) {
        if (Object.keys(nextServers).length === 0) {
          initialReady = true
          broadcastUpdate()
          return
        }
        initialReady = false
        const epoch = ++readyEpoch
        let initPromise: Promise<void>
        try {
          servers = createServersInstance(nextServers)
          initPromise = servers.ready()
        } catch (error) {
          if (readyEpoch === epoch) initialReady = true
          broadcastUpdate()
          throw error
        }
        readyPromise = initPromise.catch(() => undefined)
        try {
          await initPromise
        } finally {
          // 若初始化期间已有后续 sync 接管并推进 readyEpoch，由最新 sync 收尾后再放行 ready。
          if (readyEpoch === epoch) initialReady = true
          broadcastUpdate()
        }
        return
      }
      // 直接交给 McpServers.sync 串行合并并立即中止被取代的慢握手，不可在外层排队阻塞。
      const epoch = ++readyEpoch
      const syncPromise = servers.sync(nextServers)
      readyPromise = syncPromise.catch(() => undefined)
      try {
        await syncPromise
      } finally {
        if (readyEpoch === epoch) initialReady = true
        broadcastUpdate()
      }
    }
    const flight = runSync()
    const tracked = flight.catch(() => undefined)
    activeSync = tracked
    void tracked.finally(() => {
      if (activeSync === tracked) activeSync = Promise.resolve()
    })
    return flight
  }

  const syncFromDiskIfChanged = async (): Promise<void> => {
    if (shuttingDown) return
    const stamp = configStamp(configPath)
    if (stamp === desiredStamp) {
      await activeSync
      return
    }
    // 启动显式注入 options.mcp 且磁盘指纹尚未变化时保留注入值；一旦变化即切换为磁盘权威。
    if (initial.injected && !hasDiskOverride && stamp === initial.stamp) {
      await activeSync
      return
    }
    try {
      const loaded = loadConfig({ magic: options.magic })
      await sync(loaded.config.mcp?.servers ?? {}, loaded.stamp ?? null)
    } catch {
      // 配置文件编辑中途暂不可解析时保持上次有效托管状态。
    }
  }

  let shutdownPromise: Promise<void> | undefined

  const handleExecutorCall = (executor: Executor, msg: Extract<ExecutorToManager, { t: 'mcp.call' }>): void => {
    const callKey = `${executor.gen}:${msg.requestId}`
    const sendResult = (outcome: McpCallOutcome): void => {
      if (shuttingDown || executor.exited || executor.run.ended !== undefined || executor.link.closed) return
      const sent = executor.link.send({ t: 'mcp.result', requestId: msg.requestId, outcome: clampOutcome(outcome) })
      if (sent) return
      const fallback: McpCallOutcome = {
        kind: 'failed',
        failure: 'unreachable',
        reason: 'MCP 工具结果未能经 IPC 送达执行者（单帧超限或通道背压）',
      }
      if (executor.link.send({ t: 'mcp.result', requestId: msg.requestId, outcome: fallback })) return
      let queue = pendingFallbacks.get(executor)
      if (queue === undefined) {
        queue = []
        pendingFallbacks.set(executor, queue)
      }
      if (queue.length >= maxRetryQueue) {
        failExecutorBacklog(executor, 'MCP 工具结果背压队列已满，终止背压执行者')
        return
      }
      queue.push({ requestId: msg.requestId, outcome: fallback, attempts: 1 })
      scheduleFallbackRetry(executor)
    }
    if (shuttingDown) {
      if (!executor.exited && executor.run.ended === undefined && !executor.link.closed) {
        executor.link.send({
          t: 'mcp.result',
          requestId: msg.requestId,
          outcome: { kind: 'failed', failure: 'not-sent', reason: 'Engine 正在停止' },
        })
      }
      return
    }
    const connection = servers?.connections.find((conn) => conn.server === msg.server)
    if (connection === undefined) {
      sendResult({ kind: 'failed', failure: 'not-sent', reason: `没有配这一台：「${msg.server}」` })
      return
    }
    const appliedGen = connAppliedGens.get(connection) ?? 0
    const appliedSig = connConfigSigs.get(connection)
    const desiredSig = desiredConfigSigs.get(msg.server)
    if (
      (msg.generation !== undefined && msg.generation !== appliedGen)
      || desiredSig === undefined
      || (appliedSig !== undefined && appliedSig !== desiredSig)
    ) {
      sendResult({ kind: 'failed', failure: 'not-sent', reason: '服务器配置已变更，请基于最新工具表重新调用' })
      return
    }
    const controller = new AbortController()
    const entry = { executor, controller }
    inFlightCalls.set(callKey, entry)
    void connection.call(msg.tool, msg.args, {
      signal: controller.signal,
      ...(msg.timeoutMs === undefined ? {} : { timeoutMs: msg.timeoutMs }),
    }).then(
      (outcome) => {
        if (inFlightCalls.get(callKey) === entry) inFlightCalls.delete(callKey)
        sendResult(outcome)
      },
      (error) => {
        if (inFlightCalls.get(callKey) === entry) inFlightCalls.delete(callKey)
        sendResult({
          kind: 'failed',
          failure: 'unreachable',
          reason: error instanceof Error ? error.message : String(error),
        })
      },
    )
  }

  const handleExecutorCancel = (executor: Executor, requestId: string): void => {
    const entry = inFlightCalls.get(`${executor.gen}:${requestId}`)
    if (entry === undefined || entry.executor !== executor) return
    entry.controller.abort()
  }

  const handleExecutorRefresh = (executor: Executor): void => {
    if (shuttingDown) return
    void (async () => {
      await syncFromDiskIfChanged()
      await Promise.all([readyPromise.catch(() => undefined), activeSync])
      servers?.refreshIfStale()
      pushSnapshotTo(executor)
    })()
  }

  const cancelExecutorCalls = (executor: Executor): void => {
    clearFallbackQueue(executor)
    for (const [callKey, entry] of inFlightCalls) {
      if (entry.executor !== executor) continue
      inFlightCalls.delete(callKey)
      entry.controller.abort()
    }
  }

  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      shuttingDown = true
      lifetime.abort()
      for (const timer of fallbackTimers.values()) {
        clearTimeout(timer)
      }
      fallbackTimers.clear()
      pendingFallbacks.clear()
      dirtySyncAttempts.clear()
      for (const entry of inFlightCalls.values()) {
        entry.controller.abort()
      }
      inFlightCalls.clear()
      await servers?.shutdown().catch(() => undefined)
      await hostNetwork?.close().catch(() => undefined)
    })()
    return shutdownPromise
  }

  return {
    catalog,
    revision: () => mcpRev,
    ready: () => Promise.all([readyPromise, activeSync]).then(() => undefined),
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
