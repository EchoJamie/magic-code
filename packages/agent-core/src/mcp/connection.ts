import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
/**
 * 连接内核 —— **两种传输共用的一条链**。
 *
 * 发现 · 调用 · 结果转换 · 自动恢复 · 空闲回收 · 目录保鲜 · 释放都在这一层，与传输无关；
 * 换传输只换 `TransportDriver`（怎么造传输、起不来的缘由、哪些错属硬错、断连分类）。
 * stdio（`stdio.ts`）与 Streamable HTTP（`http.ts`）各是这一份的一个驱动。
 *
 * 贯穿全文件的姿势：
 * - **调用与起手都不抛**：「没收到结果」是结果的一种（模型要据此决定下一步），
 *   起不来是**这一条连接不可用**（报缘由、别拖垮内置工具与其他连接）。
 * - **单笔在途不重放，但后续调用自动恢复**：发出去之后断流或超时的那一笔绝不自动重放，
 *   但不会把整条连接永久锁死；后续新调用（以及退避到期后的目录保鲜）会自动重建。
 * - **空闲回收**：长时间没有在途调用时优雅收掉底层传输（HTTP 发 DELETE、stdio 关子进程），
 *   但保留对外 `available` 与已知工具目录，下次调用零冷却按需唤醒。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type {
  McpCallOutcome,
  McpConnectionState,
  McpPart,
  McpToolDescriptor,
  McpToolInfo,
  McpToolRejection,
} from '@magic/protocol'
import type { McpConnection } from '../ports.ts'
import { isValidMcpToolName, sanitizeForDisplay } from '@magic/protocol'

/** 客户端自报的名字（服务器侧日志里看到的就是这个）。 */
const CLIENT_INFO = { name: 'magic-code', version: '0.0.0' } as const

/** 连接 / 发现的上限（毫秒）——连不上、不应答的服务器不能把启动拖住。 */
export const MCP_CONNECT_TIMEOUT_MS = 10_000

/** 一次工具调用的上限（毫秒）——缺省值，装配可覆盖（用例不必真等两分钟）。 */
export const MCP_CALL_TIMEOUT_MS = 120_000

/** 空闲回收默认阈值（毫秒）——仅收底层传输，不清空工具目录。 */
export const MCP_IDLE_TIMEOUT_MS = 5 * 60_000

/** 活跃连接的工具目录鲜度 TTL（毫秒）——到期后异步非阻塞重拉核验。 */
export const MCP_CATALOG_TTL_MS = 5 * 60_000

/** 可恢复失败后的指数退避基数与上限（毫秒）。 */
export const MCP_BACKOFF_BASE_MS = 2_000
export const MCP_BACKOFF_MAX_MS = 60_000

/**
 * 工具分页的**页数**上限（实现级常量）——坏游标的第二道防线。
 *
 * 主防线是「游标不许重复」（同一个游标回来＝不前进，当场停）；这一道防的是**一直给新游标**
 * 那种（每页一件、游标无穷）。两道都到不了「无限等」。
 */
const MCP_MAX_TOOL_PAGES = 50

/** 我们放的还是它自己走的——读数上分得开。 */
const RELEASED = '连接已释放'

/**
 * **守门那句话**（分页 / 超时 / 坏游标）——我们自己抛的。
 *
 * 只有这一类能原样带出去：SDK 那几类错的消息里可能缀着对端回来的原文或校验转储。
 * `hard` 区分永久性协议/游标违规（true）与瞬时超时（false，可按退避自动恢复）。
 */
export class GuardError extends Error {
  readonly hard: boolean

  constructor(message: string, hard = true) {
    super(message)
    this.hard = hard
  }
}

/**
 * 已建 HTTP 会话被服务端在会话路由层以 404 直接拒收（业务尚未执行），
 * 内核可安全丢弃旧会话并重新握手后透明重发这一次调用。
 */
export class SessionExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionExpiredError'
  }
}

/**
 * 一条**自己造、自己收**的传输：官方的 `Transport` 三件 ＋ `shutdown()`。
 *
 * `shutdown()` 交回**没收干净**那一句（`undefined`＝收干净了）——收尾结果如实写进读数。
 * 幂等、有界，且**不碰用户自己的服务**（各传输自己保证：stdio 只收自有进程组，
 * HTTP 只断自己的流与自己的会话）。
 */
export interface OwnedTransport extends Transport {
  shutdown(): Promise<string | undefined>
  /** 按传输实例隔离断连分类，避免延迟回收的旧传输报错毒化新传输。 */
  classifyDisconnect?(): { readonly hard: boolean; readonly reason: string }
}

/** 一种传输要告诉内核的契约。 */
type TransportDriver = {
  /** 哪一种接入——读数上要说得出来（`/mcp` 那一屏按它分列）。 */
  readonly kind: 'stdio' | 'http'
  /** 造一条**新**传输（每一趟起手各一条）。**造了不等于连了**。 */
  open(): OwnedTransport
  /** 起手那一趟失败 → 一句人话（会上屏：开屏回执与 `/mcp` 都读它）。 */
  startupReason(error: unknown): string
  /** 这条连接**自己没了**时那句缘由（stdio 是「服务器退出了」，HTTP 是「连不上了」）。 */
  readonly goneReason: string
  /** 判断起手错误是否为明确配置/鉴权/协议硬错（硬错不自动退避重试）。 */
  readonly isHardStartupError?: (error: unknown) => boolean
  /** 意外断连时分类：鉴权失效等硬错不再盲目重试，瞬断则允许下次调用自动恢复。 */
  readonly classifyDisconnect?: (owned?: OwnedTransport) => { readonly hard: boolean; readonly reason: string }
}

export type TimerDriver = {
  readonly set: (fn: () => void, ms: number) => unknown
  readonly clear: (handle: unknown) => void
}

export type ConnectionOptions = {
  /** 配置里的条目名（身份）。 */
  readonly server: string
  readonly driver: TransportDriver
  /** 连接 / 发现的上限（毫秒）——缺省 `MCP_CONNECT_TIMEOUT_MS`。 */
  readonly connectTimeoutMs?: number
  /** 一次调用的上限（毫秒）——缺省 `MCP_CALL_TIMEOUT_MS`。 */
  readonly callTimeoutMs?: number
  /** 空闲回收阈值（毫秒）；`<= 0` 或非有限值时禁用。 */
  readonly idleTimeoutMs?: number
  /** 工具目录鲜度 TTL（毫秒）；`<= 0` 或非有限值时禁用。 */
  readonly catalogTtlMs?: number
  /** 可恢复失败退避基数（毫秒）。 */
  readonly backoffBaseMs?: number
  /** 可恢复失败退避上限（毫秒）。 */
  readonly backoffMaxMs?: number
  /** 时钟源（测试可注入）。 */
  readonly now?: () => number
  /** 定时器源（测试可注入可控手动定时器）。 */
  readonly timers?: TimerDriver
  /** 连接状态或工具目录实质变化时触发（已去重）。 */
  readonly onChange?: () => void
}

/** 内核造出来的那一条连接：端口 ＋ 起手与非阻塞保鲜。 */
export interface Connection extends McpConnection {
  /** 起手 —— 拉起传输 · 握手 · 发现。**不抛**：失败落成 `state.unavailable`。 */
  start(): Promise<void>
  /** 非阻塞按需保鲜：离线且退避到期则自动重连，活跃且目录超 TTL 则异步重拉。 */
  refreshIfStale(): void
}

/** 造一条连接——**造了不等于连了**（`start()` 才起手；运行期按需自动恢复）。 */
export function createConnection(options: ConnectionOptions): Connection {
  const connectTimeoutMs = options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS
  const callTimeoutMs = options.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? MCP_IDLE_TIMEOUT_MS
  const catalogTtlMs = options.catalogTtlMs ?? MCP_CATALOG_TTL_MS
  const backoffBaseMs = options.backoffBaseMs ?? MCP_BACKOFF_BASE_MS
  const backoffMaxMs = options.backoffMaxMs ?? MCP_BACKOFF_MAX_MS
  const now = options.now ?? Date.now
  const timers: TimerDriver = options.timers ?? {
    set: (fn, ms) => {
      const handle = setTimeout(fn, ms)
      handle.unref?.()
      return handle
    },
    clear: (handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  }

  let state: McpConnectionState = { status: 'connecting' }
  let discovered: readonly McpToolInfo[] = []
  /** 发现时拒收的那些（名字不合规 / 同一台服务器重名）——连同缘由交回装配。 */
  let rejected: readonly McpToolRejection[] = []
  let client: Client | undefined
  /** 当下这一条传输（收尾与复入都按它说）。 */
  let transport: OwnedTransport | undefined
  let started = false
  /** 这一次关闭是不是**我们自己发起的**（决定那句缘由怎么说）。 */
  let releasing = false
  /** 已被显式 `close()` 释放，绝不再自动重连。 */
  let released = false
  /** 空闲主动回收了底层传输；对外维持 `available` 与已知目录，下次调用零冷却唤醒。 */
  let parked = false
  /** 运行中意外断连或可恢复的起手失败，允许下次调用或退避到期后自动重连。 */
  let recoveryNeeded = false
  /** 配置/鉴权/协议版本/坏游标硬错，在配置变更前不自动重试。 */
  let hardError = false
  let consecutiveFailures = 0
  let nextRetryAt = 0
  let consecutiveSession404s = 0
  let refreshFailures = 0
  let nextRefreshAt = 0
  let refreshHardError = false
  let lastDiscoveredAt = 0
  let inFlightCalls = 0
  let idleTimer: unknown = undefined
  const inFlightByTransport = new Map<OwnedTransport, number>()
  const deferredDrops = new Set<OwnedTransport>()
  const activeDrops = new Set<Promise<string | undefined>>()

  /** **收尾那一个 promise**（复入 close 共享它——见 `release`）。 */
  let closing: Promise<void> | undefined
  /** **在途那一趟自动建连/恢复/唤醒**（并发合一）。 */
  let connectingFlight: Promise<void> | undefined
  /** **在途那一趟空闲回收**（避免 `shutdown()` 与并发 `call()` 或 `close()` 竞态）。 */
  let parkingFlight: Promise<void> | undefined
  /** **在途那一趟原地 `tools/list` 刷新**（并发合一）。 */
  let refreshFlight: Promise<void> | undefined

  /**
   * 起手的**第几趟**——重连、空闲回收与显式释放都会让它 +1。
   *
   * 旧趟的一切回落（起手失败 / 落定 / 传输的 `onclose` / 异步收尾备注）都拿这个数与
   * 自己那一趟对：对不上就只收自己的摊、**不写读数**。
   */
  let generation = 0

  const snapshotSignature = (): string => JSON.stringify([
    state,
    discovered.map(toolFingerprint),
    rejected,
  ])
  let lastNotifiedSignature = snapshotSignature()

  function notifyChange(): void {
    const nextSignature = snapshotSignature()
    if (nextSignature === lastNotifiedSignature) return
    lastNotifiedSignature = nextSignature
    options.onChange?.()
  }

  function disarmIdleTimer(): void {
    if (idleTimer !== undefined) {
      timers.clear(idleTimer)
      idleTimer = undefined
    }
  }

  function armIdleTimer(): void {
    disarmIdleTimer()
    if (
      released
      || state.status !== 'available'
      || client === undefined
      || inFlightCalls > 0
      || refreshFlight !== undefined
      || idleTimeoutMs <= 0
      || !Number.isFinite(idleTimeoutMs)
    ) {
      return
    }
    idleTimer = timers.set(() => {
      idleTimer = undefined
      parkIdle()
    }, idleTimeoutMs)
  }

  function parkIdle(): void {
    if (
      released
      || inFlightCalls > 0
      || client === undefined
      || connectingFlight !== undefined
      || parkingFlight !== undefined
      || refreshFlight !== undefined
    ) {
      return
    }
    const owned = transport
    if (owned === undefined) return
    generation += 1
    transport = undefined
    client = undefined
    parked = true
    const flight = owned.shutdown().then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (parkingFlight === flight) parkingFlight = undefined
    })
    parkingFlight = flight
  }

  /**
   * 这条连接不再是「可用」——客户端一定作废；**工具表分两种情况**：
   *
   * - **断了**（服务器自己退了 / 传输断了）：工具表**留着**，模型下一轮仍能识别工具并触发自动恢复
   *   或获得明确的断连回执，而不是误报「未注册的工具」。
   * - **我们放了**（`release()`）：工具表**清空**。
   */
  function markUnavailable(reason: string, opts: { readonly keepTools?: boolean } = {}): void {
    client = undefined
    if (opts.keepTools !== true) {
      discovered = []
      rejected = []
    }
    state = { status: 'unavailable', reason }
  }

  /** 收尾那句话接到当下读数上（只接在「不可用」上——别的状态没有它的位置）。 */
  function noteCleanup(line: string | undefined): void {
    if (line === undefined || state.status !== 'unavailable') return
    state = { status: 'unavailable', reason: `${state.reason}；${line}` }
    notifyChange()
  }

  /**
   * 一趟起手：造传输 → 握手 → 发现。**失败一律落成「不可用 ＋ 缘由」**，绝不抛给调用方。
   */
  async function attempt(): Promise<void> {
    const mine = (generation += 1)
    const owned = options.driver.open()
    transport = owned

    let closedBeforeReady = false
    try {
      const connecting = new Client(CLIENT_INFO, { capabilities: {} })
      connecting.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        if (mine !== generation || client !== connecting || released) return
        void refreshTools(mine)
      })
      connecting.onerror = (error): void => {
        if (error instanceof SessionExpiredError) {
          invalidateExpiredSession(mine, error.message)
        }
      }
      // 连接的生死投影到读数上。绑的是这一条传输（owned）——重连或空闲回收之后旧趟的 onclose
      // 既不许收新传输，也不许改新趟读数。
      connecting.onclose = (): void => {
        if (mine !== generation) return
        if (!releasing) {
          void owned.shutdown().then((note) => {
            if (mine === generation) noteCleanup(note)
          })
        }
        if (client !== connecting || state.status !== 'available') {
          if (client !== connecting) closedBeforeReady = true
          return
        }
        disarmIdleTimer()
        client = undefined
        parked = false
        if (releasing) {
          recoveryNeeded = false
          hardError = false
          markUnavailable(RELEASED)
          notifyChange()
          return
        }
        const classified = owned.classifyDisconnect?.()
          ?? options.driver.classifyDisconnect?.(owned)
          ?? { hard: false, reason: options.driver.goneReason }
        if (classified.hard) {
          hardError = true
          recoveryNeeded = false
        } else {
          hardError = false
          recoveryNeeded = true
          consecutiveFailures = 0
          nextRetryAt = 0
        }
        markUnavailable(classified.reason, { keepTools: true })
        notifyChange()
      }

      await deadline(
        connecting.connect(owned, { timeout: connectTimeoutMs }),
        connectTimeoutMs,
        `连接超时（${connectTimeoutMs}ms）`,
        false,
      )

      // 翻完分页才算发现完——没取全就放行等于给模型一份假表。
      const found = await discover(connecting, connectTimeoutMs, now)
      const screened = screen(found)

      if (mine !== generation || released) {
        await drop(owned)
        return
      }
      if (closedBeforeReady) {
        const classified = owned.classifyDisconnect?.()
          ?? options.driver.classifyDisconnect?.(owned)
          ?? { hard: false, reason: options.driver.goneReason }
        throw new GuardError(classified.reason, classified.hard)
      }

      const reconciled = reconcileMcpTools(discovered, screened.tools)
      client = connecting
      discovered = reconciled.tools
      rejected = screened.rejected
      parked = false
      recoveryNeeded = false
      hardError = false
      consecutiveFailures = 0
      nextRetryAt = 0
      refreshFailures = 0
      nextRefreshAt = 0
      refreshHardError = false
      lastDiscoveredAt = now()
      state = { status: 'available' }
      armIdleTimer()
      notifyChange()
    } catch (error) {
      const note = await drop(owned)
      if (mine !== generation || released) return
      const isHard = error instanceof GuardError
        ? error.hard
        : options.driver.isHardStartupError?.(error) === true
      client = undefined
      parked = false
      hardError = isHard
      recoveryNeeded = !isHard
      if (!isHard) {
        consecutiveFailures += 1
        const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** Math.min(consecutiveFailures - 1, 10)))
        nextRetryAt = now() + delay
      }
      state = { status: 'unavailable', reason: options.driver.startupReason(error) }
      noteCleanup(note)
      notifyChange()
    }
  }

  /** 收掉一条**没连成**或**需替换**的传输，交回收尾那句话，并纳入 `activeDrops` 供 `releaseOnce` 等待。 */
  function drop(owned: OwnedTransport): Promise<string | undefined> {
    if (transport === owned) transport = undefined
    const pending = owned.shutdown().finally(() => {
      activeDrops.delete(pending)
    })
    activeDrops.add(pending)
    return pending
  }

  /** 若该传输仍有并发在途调用则延后收尾，避免 `inner.close()` 误中止兄弟请求。 */
  function deferOrDrop(owned: OwnedTransport): Promise<string | undefined> {
    if (transport === owned) transport = undefined
    if ((inFlightByTransport.get(owned) ?? 0) > 0) {
      deferredDrops.add(owned)
      return Promise.resolve(undefined)
    }
    return drop(owned)
  }

  function invalidateExpiredSession(expectedGen: number, reason: string, backoffStep = 0): boolean {
    if (released || expectedGen !== generation) return false
    generation += 1
    disarmIdleTimer()
    const stale = transport
    client = undefined
    parked = false
    hardError = false
    recoveryNeeded = true
    refreshFailures = 0
    nextRefreshAt = 0
    refreshHardError = false
    if (backoffStep > 0) {
      consecutiveFailures = Math.max(consecutiveFailures + 1, backoffStep)
      const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** Math.min(consecutiveFailures - 1, 10)))
      nextRetryAt = now() + delay
    } else {
      consecutiveFailures = 0
      nextRetryAt = 0
    }
    markUnavailable(reason, { keepTools: true })
    notifyChange()
    if (stale !== undefined) void deferOrDrop(stale)
    return true
  }

  async function awaitWithAbort(flight: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) {
      await flight
      return
    }
    if (signal.aborted) return
    let onAbort!: () => void
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([flight, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** 单飞确保传输就绪（合并起手、空闲唤醒与自动恢复）。 */
  function ensureConnected(): Promise<void> {
    if (released || hardError) return Promise.resolve()
    if (connectingFlight !== undefined) return connectingFlight
    const flight = (async () => {
      if (parkingFlight !== undefined) await parkingFlight
      if (released || client !== undefined) return
      const stale = transport
      if (stale !== undefined) {
        generation += 1
        await deferOrDrop(stale)
      }
      if (released || client !== undefined) return
      await attempt()
    })().finally(() => {
      if (connectingFlight === flight) connectingFlight = undefined
    })
    connectingFlight = flight
    return flight
  }

  /** 原地刷新工具目录（单飞并发合一，遇到会话过期则驱动失效与恢复；非 404 失败按退避冷却）。 */
  function refreshTools(expectedGen: number): Promise<void> {
    if (released || expectedGen !== generation || client === undefined) return Promise.resolve()
    if (refreshFlight !== undefined) return refreshFlight
    const connecting = client
    disarmIdleTimer()
    const flight = (async () => {
      try {
        const found = await discover(connecting, connectTimeoutMs, now)
        const screened = screen(found)
        if (released || expectedGen !== generation || client !== connecting) return
        const reconciled = reconcileMcpTools(discovered, screened.tools)
        discovered = reconciled.tools
        rejected = screened.rejected
        refreshFailures = 0
        nextRefreshAt = 0
        refreshHardError = false
        lastDiscoveredAt = now()
        notifyChange()
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          if (invalidateExpiredSession(expectedGen, error.message)) {
            void ensureConnected()
          }
          return
        }
        if (released || expectedGen !== generation || client !== connecting) return
        if (error instanceof GuardError && error.hard) {
          refreshHardError = true
          return
        }
        refreshFailures += 1
        const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** Math.min(refreshFailures - 1, 10)))
        nextRefreshAt = now() + delay
      }
    })().finally(() => {
      if (refreshFlight === flight) refreshFlight = undefined
      if (inFlightCalls === 0 && client !== undefined && !released) {
        armIdleTimer()
      }
    })
    refreshFlight = flight
    return flight
  }

  function refreshIfStale(): void {
    if (released || hardError || connectingFlight !== undefined || refreshFlight !== undefined) {
      return
    }
    if (recoveryNeeded) {
      if (now() >= nextRetryAt) void ensureConnected()
      return
    }
    const ttlExpired = catalogTtlMs > 0
      && Number.isFinite(catalogTtlMs)
      && now() - lastDiscoveredAt >= catalogTtlMs
    if (parked) {
      if (ttlExpired) void ensureConnected()
      return
    }
    if (state.status === 'available' && client !== undefined && ttlExpired && !refreshHardError && now() >= nextRefreshAt) {
      void refreshTools(generation)
    }
  }

  function start(): Promise<void> {
    if (started) return connectingFlight ?? Promise.resolve()
    started = true
    return ensureConnected()
  }

  /**
   * 释放（幂等）——复入共享同一个 `closing`：先收干净，再说已释放。
   */
  function release(): Promise<void> {
    released = true
    disarmIdleTimer()
    closing ??= releaseOnce()
    return closing
  }

  async function releaseOnce(): Promise<void> {
    // 在途那一趟当场作废：它此后既不写读数、也不认自己那条传输是「当下这一条」。
    generation += 1
    disarmIdleTimer()

    if (parkingFlight !== undefined) {
      await parkingFlight
    }

    const owned = transport
    transport = undefined
    client = undefined
    parked = false
    recoveryNeeded = false
    hardError = false
    consecutiveSession404s = 0
    refreshFailures = 0
    nextRefreshAt = 0
    refreshHardError = false
    let note: string | undefined

    releasing = true
    const pendingDeferred = [...deferredDrops]
    deferredDrops.clear()
    for (const one of pendingDeferred) {
      void drop(one)
    }
    if (owned !== undefined) {
      note = await drop(owned)
    }
    if (activeDrops.size > 0) {
      await Promise.allSettled([...activeDrops])
    }
    releasing = false

    client = undefined
    discovered = []
    rejected = []
    const reason = state.status === 'unavailable' ? state.reason : RELEASED
    state = { status: 'unavailable', reason: note === undefined ? reason : `${reason}；${note}` }
    notifyChange()
  }

  function unavailableReason(fallback: string): string {
    return state.status === 'unavailable' ? state.reason : fallback
  }

  return {
    start,
    refreshIfStale,
    server: options.server,
    transport: options.driver.kind,

    get state() {
      return state
    },

    tools: () => discovered,

    get rejected() {
      return rejected
    },

    async call(tool, args, opts): Promise<McpCallOutcome> {
      const isAborted = (): boolean => opts?.signal?.aborted === true
      if (isAborted()) {
        return { kind: 'failed', failure: 'not-sent', reason: '取消发生在发出去之前' }
      }
      if (released || hardError) {
        return {
          kind: 'failed',
          failure: 'not-sent',
          reason: unavailableReason('连接尚未就绪'),
        }
      }

      const priorTool = discovered.find((item) => item.name === tool)

      if (client === undefined) {
        if (connectingFlight !== undefined) {
          await awaitWithAbort(connectingFlight, opts?.signal)
        } else if (parked) {
          await awaitWithAbort(ensureConnected(), opts?.signal)
        } else if (recoveryNeeded) {
          if (now() < nextRetryAt) {
            return {
              kind: 'failed',
              failure: 'not-sent',
              reason: unavailableReason('连接正在退避等待恢复'),
            }
          }
          await awaitWithAbort(ensureConnected(), opts?.signal)
        } else {
          return {
            kind: 'failed',
            failure: 'not-sent',
            reason: unavailableReason('连接尚未就绪'),
          }
        }

        if (isAborted()) {
          return { kind: 'failed', failure: 'not-sent', reason: '取消发生在发出去之前' }
        }
        if (client === undefined) {
          return {
            kind: 'failed',
            failure: 'not-sent',
            reason: unavailableReason('连接尚未就绪'),
          }
        }
        if (priorTool !== undefined && !discovered.includes(priorTool)) {
          return {
            kind: 'failed',
            failure: 'not-sent',
            reason: '工具定义已变更，请基于最新工具表重新调用',
          }
        }
      }

      for (let attemptIndex = 0; attemptIndex < 2; attemptIndex += 1) {
        const connecting = client
        const callTransport = transport
        if (connecting === undefined || released) {
          return {
            kind: 'failed',
            failure: 'not-sent',
            reason: unavailableReason('连接尚未就绪'),
          }
        }
        if (isAborted()) {
          return { kind: 'failed', failure: 'not-sent', reason: '取消发生在发出去之前' }
        }

        const callGen = generation
        let callResult: Awaited<ReturnType<Client['callTool']>> | undefined
        let callError: unknown
        let succeeded = false
        inFlightCalls += 1
        if (callTransport !== undefined) {
          inFlightByTransport.set(callTransport, (inFlightByTransport.get(callTransport) ?? 0) + 1)
        }
        disarmIdleTimer()
        try {
          callResult = await connecting.callTool(
            { name: tool, arguments: { ...args } },
            undefined,
            {
              signal: opts?.signal,
              timeout: opts?.timeoutMs ?? callTimeoutMs,
            },
          )
          succeeded = true
        } catch (error) {
          callError = error
        } finally {
          inFlightCalls -= 1
          if (callTransport !== undefined) {
            const left = (inFlightByTransport.get(callTransport) ?? 1) - 1
            if (left <= 0) {
              inFlightByTransport.delete(callTransport)
              if (deferredDrops.delete(callTransport)) {
                void drop(callTransport)
              }
            } else {
              inFlightByTransport.set(callTransport, left)
            }
          }
          if (inFlightCalls === 0 && client !== undefined && !released) {
            armIdleTimer()
          }
        }

        if (succeeded && callResult !== undefined) {
          consecutiveSession404s = 0
          return { kind: 'result', ok: callResult.isError !== true, parts: partsOf(callResult) }
        }

        if (callError instanceof SessionExpiredError) {
          const canRetry = attemptIndex === 0 && !released && !isAborted()
          const next404Count = callGen === generation && !released ? consecutiveSession404s + 1 : consecutiveSession404s
          const applyBackoff = next404Count >= 2
          const invalidated = invalidateExpiredSession(callGen, callError.message, applyBackoff ? next404Count - 1 : 0)
          if (invalidated) consecutiveSession404s = next404Count
          if (!canRetry) {
            if (isAborted()) {
              return { kind: 'failed', failure: 'canceled', reason: '已发出取消请求' }
            }
            return { kind: 'failed', failure: 'not-sent', reason: callError.message }
          }
          if (connectingFlight !== undefined) {
            await awaitWithAbort(connectingFlight, opts?.signal)
          } else if (client === undefined && !released && !hardError && !applyBackoff && (invalidated || (recoveryNeeded && now() >= nextRetryAt))) {
            await awaitWithAbort(ensureConnected(), opts?.signal)
          }
          if (isAborted()) {
            return { kind: 'failed', failure: 'not-sent', reason: '取消发生在发出去之前' }
          }
          if (client === undefined || released) {
            return {
              kind: 'failed',
              failure: 'not-sent',
              reason: unavailableReason(callError.message),
            }
          }
          if (priorTool !== undefined && !discovered.includes(priorTool)) {
            return {
              kind: 'failed',
              failure: 'not-sent',
              reason: '工具定义已变更，请基于最新工具表重新调用',
            }
          }
          continue
        }

        if (
          callError instanceof McpError
          && (callError.code === ErrorCode.MethodNotFound || callError.code === ErrorCode.InvalidParams)
          && !refreshHardError
          && now() >= nextRefreshAt
        ) {
          void refreshTools(callGen)
        }
        return failureOf(callError, opts?.signal)
      }

      return { kind: 'failed', failure: 'not-sent', reason: unavailableReason('连接尚未就绪') }
    },

    close: release,
  }
}

/**
 * 发现 —— **翻完每一页**。
 *
 * 三道闸：整体预算（超时属可恢复 `GuardError(reason, false)`）、游标不重复、页数上限。
 */
async function discover(connecting: Client, budgetMs: number, clock: () => number): Promise<readonly McpToolInfo[]> {
  const found: McpToolInfo[] = []
  const visited = new Set<string>()
  const deadlineAt = clock() + budgetMs
  let cursor: string | undefined

  for (let page = 0; ; page += 1) {
    if (page >= MCP_MAX_TOOL_PAGES) {
      throw new GuardError(`工具分页超过 ${MCP_MAX_TOOL_PAGES} 页——停止发现（服务器给的游标可疑）`, true)
    }

    const left = deadlineAt - clock()
    if (left <= 0) {
      throw new GuardError(`列工具超时（整体 ${budgetMs}ms 内只取到 ${found.length} 件）——发现不完整`, false)
    }

    const listed = await deadline(
      connecting.listTools(cursor === undefined ? undefined : { cursor }, { timeout: left }),
      left,
      `列工具超时（整体 ${budgetMs}ms）——发现不完整`,
      false,
    )

    found.push(...toolsOf(listed.tools))

    const next = listed.nextCursor
    if (next === undefined || next === null || next === '') return found
    if (visited.has(next)) {
      throw new GuardError(`服务器把游标指回了取过的那一页（${next}）——分页不前进，停止发现`, true)
    }

    visited.add(next)
    cursor = next
  }
}

/**
 * 一条**有界**的等待——到点即拒（`reason` 是拒的理由，`hard` 标明是否永久硬错）。
 */
export async function deadline<T>(promise: Promise<T>, ms: number, reason: string, hard = true): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GuardError(reason, hard)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 一次失败 → 确定的结果。**分类次序**：取消 → 超时 → 断连 → 其余（保守：未收到结果）。
 */
function failureOf(error: unknown, signal: AbortSignal | undefined): McpCallOutcome {
  if (signal?.aborted === true) {
    return { kind: 'failed', failure: 'canceled', reason: '已发出取消请求' }
  }

  if (error instanceof McpError) {
    if (error.code === ErrorCode.RequestTimeout) {
      return { kind: 'failed', failure: 'timeout', reason: '等超时了——一直没等到回应' }
    }
    if (error.code === ErrorCode.ConnectionClosed) {
      return { kind: 'failed', failure: 'unreachable', reason: '请求发出之后连接断了' }
    }
    return {
      kind: 'result',
      ok: false,
      parts: [{ kind: 'text', text: `服务器报错（${error.code}）：${reasonOf(error)}` }],
    }
  }

  return { kind: 'failed', failure: 'unreachable', reason: reasonOf(error) }
}

/** 递归按键排序，用于稳定生成工具契约指纹。 */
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

function toolFingerprint(tool: McpToolInfo): string {
  return JSON.stringify([
    tool.name,
    tool.description ?? null,
    canonicalJson(tool.parameters),
    tool.unavailable ?? null,
  ])
}

/**
 * 合并新旧工具表：同名且契约指纹完全一致的工具沿用旧对象引用，避免自动重连/TTL 刷新后
 * `defineMcpTools` 误拒同轮次已绑定闭包；契约实质变更的工具换用新对象，保留拒发保护。
 */
export function reconcileMcpTools(
  previous: readonly McpToolInfo[],
  incoming: readonly McpToolInfo[],
): { readonly tools: readonly McpToolInfo[]; readonly changed: boolean } {
  const prevByName = new Map<string, { readonly tool: McpToolInfo; readonly fingerprint: string }>()
  for (const tool of previous) {
    prevByName.set(tool.name, { tool, fingerprint: toolFingerprint(tool) })
  }
  let changed = previous.length !== incoming.length
  const next: McpToolInfo[] = []
  for (let i = 0; i < incoming.length; i += 1) {
    const candidate = incoming[i]!
    const prev = prevByName.get(candidate.name)
    if (prev !== undefined && prev.fingerprint === toolFingerprint(candidate)) {
      next.push(prev.tool)
      if (previous[i] !== prev.tool) changed = true
    } else {
      next.push(candidate)
      changed = true
    }
  }
  return { tools: changed ? next : previous, changed }
}

/** 将可序列化工具描述编译为带本地纯校验闭包的 `McpToolInfo`（每件独立编译避免 `$id` 冲突）。 */
export function compileMcpTool(raw: McpToolDescriptor): McpToolInfo {
  const parameters = asSchema(raw.parameters)
  let validate: McpToolInfo['validate']
  let unavailable: string | undefined
  try {
    const check = new AjvJsonSchemaValidator().getValidator(parameters)
    validate = args => {
      const result = check(args)
      return result.valid ? undefined : `参数错误：${result.errorMessage}`
    }
  } catch (error) {
    unavailable = `工具参数 schema 无法编译：${reasonOf(error)}`
    validate = () => unavailable
  }
  return {
    name: raw.name,
    ...(raw.description === undefined ? {} : { description: raw.description }),
    parameters,
    validate,
    ...(unavailable === undefined ? {} : { unavailable }),
  }
}

/** 发现的结果 → 契约里的那几件（SDK 的形状到此为止，不外传）。 */
function toolsOf(listed: readonly { name: string; description?: string; inputSchema?: unknown }[]): readonly McpToolInfo[] {
  const tools: McpToolInfo[] = []

  for (const tool of listed) {
    if (typeof tool.name !== 'string' || tool.name.trim() === '') continue

    const description = typeof tool.description === 'string' ? tool.description : undefined
    tools.push(compileMcpTool({
      name: tool.name,
      ...(description === undefined ? {} : { description }),
      parameters: asSchema(tool.inputSchema),
    }))
  }

  return tools
}

/**
 * **过筛** ——把服务器报来的那一份筛成「可以进注册表的那一份」。
 *
 * 1. 名字不合规的不进（防控制字节在审批卡伪造界面文案）；
 * 2. 同一台服务器重名的冲突项全拒，避免语义歧义。
 */
function screen(found: readonly McpToolInfo[]): {
  readonly tools: readonly McpToolInfo[]
  readonly rejected: readonly McpToolRejection[]
} {
  const rejected: McpToolRejection[] = []
  const kept: McpToolInfo[] = []
  const counts = new Map<string, number>()
  for (const tool of found) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)

  for (const tool of found) {
    if (!isValidMcpToolName(tool.name)) {
      rejected.push({
        tool: tool.name,
        reason: `工具名不合规（${describeName(tool.name)}）——只许字母、数字、下划线、连字符与点`,
      })
      continue
    }

    if ((counts.get(tool.name) ?? 0) > 1) {
      rejected.push({
        tool: tool.name,
        reason: `与同一台服务器上的另一件重名（共 ${counts.get(tool.name)} 件）——重名的都拒收，不替谁挑一件`,
      })
      continue
    }

    kept.push(tool)
  }

  return { tools: kept, rejected }
}

function describeName(name: string): string {
  const printable = sanitizeForDisplay(name)
  return printable === name ? `「${name}」` : `「${printable}」里有控制字节`
}

function asSchema(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { type: 'object', properties: {} }
  }
  return value as Readonly<Record<string, unknown>>
}

function partsOf(result: unknown): readonly McpPart[] {
  const payload = (result ?? {}) as Record<string, unknown>
  const parts: McpPart[] = []
  const content = Array.isArray(payload['content']) ? payload['content'] : []

  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as Record<string, unknown>

    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push({ kind: 'text', text: block['text'] })
      continue
    }

    const type = typeof block['type'] === 'string' ? block['type'] : '未知'
    const mimeType = typeof block['mimeType'] === 'string' ? block['mimeType'] : undefined
    const data = typeof block['data'] === 'string' ? block['data'] : undefined
    const bytes = data === undefined ? undefined : base64Bytes(data)

    parts.push({
      kind: 'other',
      type,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(bytes === undefined ? {} : { bytes }),
    })
  }

  const structured = payload['structuredContent']
  if (structured !== undefined && structured !== null) {
    const json = JSON.stringify(structured)
    if (json !== undefined) parts.push({ kind: 'structured', text: json })
  }

  return parts
}

function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
