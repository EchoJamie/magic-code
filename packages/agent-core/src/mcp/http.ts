/**
 * Streamable HTTP 连接 —— 与 stdio 同一个端口、同一条链（`connection.ts`）。
 *
 * 三件与 stdio 不一样的事：
 *
 * 1. **没有常驻管子**：每条消息各走各的 HTTP 请求，会话由服务端给的 `Mcp-Session-Id` 认。
 *    POST 响应流中断时立即终止该次传输并抛出失败（避免挂起到 120s 超时），由 `connection.ts`
 *    标记待恢复而不永久锁死；后续新调用按需重建会话。已建会话收到 HTTP 404 时直接抛出
 *    `SessionExpiredError`（不触发 `onclose` 抢跑），交由内核透明清会话重握手后重发本次未执行调用。
 * 2. **SDK 的隐含重连关掉**（`reconnectionOptions.maxRetries: 0`）：官方传输默认会在流断掉
 *    时自己补一次 GET 续流。在途调用不自动重试 / 重放是这一层的硬规矩。
 * 3. **收尾终止会话**：断本端的流之外，按规范给端点发一次 DELETE（`terminateSession`）。
 *    对端不支持（405）不算失败。
 *
 * 认证：不做 OAuth 登录（不给 `authProvider`）——401 / 403 一律落成硬错并提示在 headers 中配置凭据。
 */

import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { McpHttpConfig } from '@magic/protocol'
import type { McpConnection } from '../ports.ts'
import { createConnection, deadline, GuardError, SessionExpiredError, type TimerDriver } from './connection.ts'
import type { OwnedTransport } from './connection.ts'

/** 它自己走了的那句缘由（我们放了手是另一句，见 `connection.ts` 的 `RELEASED`）。 */
const GONE = '连不上了'

/** 终止会话那一步的上限（毫秒）——收尾不许把退出挂住。 */
const HTTP_TERMINATE_TIMEOUT_MS = 2_000

export type HttpConnectionOptions = {
  readonly fetch?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined
  readonly signal?: AbortSignal | undefined
  readonly server: string
  readonly config: McpHttpConfig
  readonly connectTimeoutMs?: number
  readonly callTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly catalogTtlMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly now?: () => number
  readonly timers?: TimerDriver
  readonly onChange?: () => void
}

/** HTTP 连接——端口 ＋ 起手与保鲜（启动那一步归编排者调）。 */
export interface HttpConnection extends McpConnection {
  start(): Promise<void>
  refreshIfStale(): void
}

/** 造一条 Streamable HTTP 连接——造了不等于连了（`start()` 才起手握手）。 */
export function createHttpConnection(options: HttpConnectionOptions): HttpConnection {
  const config = options.config
  // 起手失败原因仅用于当次 attempt() 的 startupReason / isHardStartupError；断连分类挂在每条传输实例自身。
  let activeLost: unknown
  let activeTransport: OwnedTransport | undefined

  return createConnection({
    server: options.server,
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.catalogTtlMs === undefined ? {} : { catalogTtlMs: options.catalogTtlMs }),
    ...(options.backoffBaseMs === undefined ? {} : { backoffBaseMs: options.backoffBaseMs }),
    ...(options.backoffMaxMs === undefined ? {} : { backoffMaxMs: options.backoffMaxMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    driver: {
      kind: 'http',
      open: () => {
        activeLost = undefined
        let opened: OwnedTransport
        opened = openTransport(config, (error) => {
          if (activeTransport === opened) activeLost = error
        }, options.fetch, options.signal)
        activeTransport = opened
        return opened
      },
      startupReason: (error) =>
        error instanceof GuardError || error instanceof SessionExpiredError
          ? error.message
          : startupReason(activeLost ?? error, config.url),
      goneReason: GONE,
      isHardStartupError: (error) =>
        error instanceof GuardError
          ? error.hard
          : error instanceof SessionExpiredError
            ? false
            : isHardStartupError(activeLost ?? error),
    },
  })
}

/**
 * 造一条 Streamable HTTP 传输（本进程的流与句柄都在它手上）。
 *
 * `config.headers` 是凭据：只往请求上带，不进读数、不进事件、不进记录。
 */
function openTransport(
  config: McpHttpConfig,
  onLost: (error: unknown) => void,
  send: HttpConnectionOptions['fetch'] = globalThis.fetch,
  signal?: AbortSignal,
): OwnedTransport {
  const inner = new StreamableHTTPClientTransport(new URL(config.url), {
    ...(config.headers === undefined ? {} : { requestInit: { headers: { ...config.headers } } }),
    // 禁用 SDK 隐含 GET 续流重试。
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
    fetch: monitoredFetch((error) => lostThenGone(error), send, signal),
  })

  let closing: Promise<string | undefined> | undefined
  let closed = false
  let skipTerminate = false
  let lastError: unknown

  const recordLost = (error: unknown): void => {
    lastError = error
    onLost(error)
  }

  const transport: OwnedTransport = {
    onclose: undefined,
    onerror: undefined,
    onmessage: undefined,

    async start(): Promise<void> {
      await inner.start()
    },

    async send(message: JSONRPCMessage): Promise<void> {
      const hadSession = inner.sessionId !== undefined
      try {
        await inner.send(message)
      } catch (error) {
        recordLost(error)
        // 已建会话在会话路由层收到 404（业务未执行）：不触发 onclose 抢跑，以免 SDK 将错误吞成
        // 通用 ConnectionClosed；仅设 skipTerminate=true 跳过收尾 DELETE，保持 closed=false 以免毒化活传输的断流监听。
        if (error instanceof StreamableHTTPError && error.code === 404 && hadSession) {
          skipTerminate = true
          throw new SessionExpiredError('服务器不认这条连接了（HTTP 404）——会话没了或被终止了')
        }
        if (connectionLost(error)) markGone()
        throw transportFailure(error, config.url)
      }
    },

    async close(): Promise<void> {
      await shutdown()
    },

    shutdown,

    classifyDisconnect: () => {
      if (lastError instanceof StreamableHTTPError && (lastError.code === 401 || lastError.code === 403)) {
        return { hard: true, reason: transportFailure(lastError, config.url).message }
      }
      return { hard: false, reason: GONE }
    },
  }

  inner.onmessage = (message): void => transport.onmessage?.(message)
  inner.onerror = (error): void => transport.onerror?.(error)
  inner.onclose = (): void => markGone()

  function lostThenGone(error: unknown): void {
    recordLost(error)
    markGone()
  }

  function markGone(): void {
    if (closed || closing !== undefined) return
    closed = true
    transport.onclose?.()
  }

  function shutdown(): Promise<string | undefined> {
    closing ??= closeOnce()
    return closing
  }

  async function closeOnce(): Promise<string | undefined> {
    const note = closed || skipTerminate ? undefined : await terminate(inner)
    await inner.close()
    closed = true
    return note
  }

  return transport
}

/** 终止会话（规范里的 DELETE）——有界、不抛；405 在 SDK 内已按成功处理。 */
async function terminate(inner: StreamableHTTPClientTransport): Promise<string | undefined> {
  if (inner.sessionId === undefined) return undefined

  try {
    await deadline(inner.terminateSession(), HTTP_TERMINATE_TIMEOUT_MS, '终止会话超时', false)
    return undefined
  } catch (error) {
    return `会话没能正常终止（${transportFailure(error, '').message}）——远端可能还留着这一条`
  }
}

/**
 * 盯一眼 POST 的响应流：流中途断掉或未返回 JSON-RPC 响应即干净 EOF 时及时报错并通知内核，
 * 避免调用一直挂到超时。只盯 POST：GET 是服务端主动推送旁路，它断开不代表调用链路失效。
 */
function expectedJsonRpcResponseIds(init?: RequestInit): ReadonlySet<string | number> {
  const ids = new Set<string | number>()
  if (typeof init?.body !== 'string') return ids
  try {
    const parsed = JSON.parse(init.body) as unknown
    const collect = (item: unknown): void => {
      if (typeof item !== 'object' || item === null) return
      if (!('method' in item) || typeof (item as { method?: unknown }).method !== 'string') return
      const id = (item as { id?: unknown }).id
      if (typeof id === 'string' || typeof id === 'number') ids.add(id)
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) collect(item)
    } else {
      collect(parsed)
    }
  } catch {
    return ids
  }
  return ids
}

function recordJsonRpcResponses(data: string, remainingIds: Set<string | number>): void {
  if (data.trim() === '') return
  try {
    const parsed = JSON.parse(data) as unknown
    const visit = (item: unknown): void => {
      if (typeof item !== 'object' || item === null) return
      if ((item as { jsonrpc?: unknown }).jsonrpc !== '2.0') return
      const hasResult = 'result' in item
      const hasError = 'error' in item
      if (!hasResult && !hasError) return
      const id = (item as { id?: unknown }).id
      if (typeof id === 'string' || typeof id === 'number') {
        remainingIds.delete(id)
      } else if (id === null && hasError && remainingIds.size === 1) {
        remainingIds.clear()
      }
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) visit(item)
    } else {
      visit(parsed)
    }
  } catch {
    // 忽略无法解析的 SSE 载荷，让后续 EOF 判定及时收口。
  }
}

function monitoredFetch(
  onBreak: (error: unknown) => void,
  send: NonNullable<HttpConnectionOptions['fetch']>,
  signal?: AbortSignal,
): FetchLike {
  return async (input, init) => {
    const response = await send(input, {
      ...init,
      signal: init?.method === 'DELETE'
        ? AbortSignal.timeout(HTTP_TERMINATE_TIMEOUT_MS)
        : signal === undefined
          ? init?.signal ?? null
          : init?.signal == null
            ? signal
            : AbortSignal.any([signal, init.signal]),
    })
    if (init?.method !== 'POST' || response.body === null || !response.ok || response.status === 202) return response
    const isSse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true
    const expectedIds = isSse ? expectedJsonRpcResponseIds(init) : undefined

    return new Response(watchBody(response.body, onBreak, expectedIds), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

/** 把响应体原样转出去，在读出错或 SSE 缺闭合响应提前 EOF 时上报；消费方取消（`cancel()`）不算断流。 */
function watchBody(
  body: ReadableStream<Uint8Array>,
  onBreak: (error: unknown) => void,
  expectedIds?: ReadonlySet<string | number>,
): ReadableStream<Uint8Array> {
  const expectJsonRpcResponse = expectedIds !== undefined && expectedIds.size > 0
  const remainingIds = expectJsonRpcResponse ? new Set(expectedIds) : undefined
  const reader = body.getReader()
  const decoder = expectJsonRpcResponse ? new TextDecoder() : undefined
  let lineBuffer = ''
  let eventType = ''
  let dataLines: string[] = []
  let pendingCr = false
  let sawResponse = false
  let finished = false

  const flushEvent = (): void => {
    const kind = eventType
    eventType = ''
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n')
    dataLines = []
    if ((kind === '' || kind === 'message') && remainingIds !== undefined) {
      recordJsonRpcResponses(payload, remainingIds)
      if (remainingIds.size === 0) sawResponse = true
    }
  }

  const processLine = (line: string): void => {
    if (line === '') {
      flushEvent()
    } else if (line === 'event') {
      eventType = ''
    } else if (line === 'data') {
      dataLines.push('')
    } else if (line.startsWith('event:')) {
      const value = line.slice(6)
      eventType = value.startsWith(' ') ? value.slice(1) : value
    } else if (line.startsWith('data:')) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }

  const consumeChunk = (bytes: Uint8Array): void => {
    if (decoder === undefined || sawResponse) return
    let text = decoder.decode(bytes, { stream: true })
    if (text === '') return
    if (pendingCr) {
      pendingCr = false
      processLine(lineBuffer)
      lineBuffer = ''
      if (text.startsWith('\n')) text = text.slice(1)
    }
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      if (ch === '\n') {
        processLine(lineBuffer)
        lineBuffer = ''
      } else if (ch === '\r') {
        // 对齐 eventsource-parser@3.1.1：chunk 末尾的裸 \r 延迟到下一非空 chunk 再结算，EOF 时不强行 flush。
        if (i + 1 < text.length) {
          processLine(lineBuffer)
          lineBuffer = ''
          if (text[i + 1] === '\n') i += 1
        } else {
          pendingCr = true
        }
      } else {
        lineBuffer += ch
      }
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: { readonly done: boolean; readonly value?: Uint8Array }

      try {
        chunk = await reader.read()
      } catch (error) {
        if (finished) return
        finished = true
        if (!sawResponse) onBreak(error)
        controller.error(error)
        return
      }

      if (finished) return
      if (chunk.done || chunk.value === undefined) {
        finished = true
        // 对齐 WHATWG SSE / eventsource-parser：EOF 时不强行 flush 未以空行闭合的残留事件。
        if (expectJsonRpcResponse && !sawResponse) {
          const eofError = new Error('POST SSE stream closed before JSON-RPC response')
          onBreak(eofError)
          controller.error(eofError)
          return
        }
        controller.close()
        return
      }

      consumeChunk(chunk.value)
      controller.enqueue(chunk.value)
    },

    cancel(reason) {
      finished = true
      return reader.cancel(reason)
    },
  })
}

/** 只有 404 / 401 / 403 或 fetch 层网络错误才证明当前传输失效；其余 HTTP 状态由本次请求自负。 */
function connectionLost(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) {
    return error.code === 404 || error.code === 401 || error.code === 403
  }
  return true
}

/** 鉴权失败、明确非 MCP 端点格式（406）及协议版本不兼容属硬错，其余允许按退避恢复。 */
function isHardStartupError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) {
    return error.code === 401 || error.code === 403 || error.code === 406
  }
  return /protocol version is not supported:/.test(reasonOf(error))
}

function startupReason(error: unknown, url: string): string {
  if (error instanceof GuardError) return error.message
  if (error instanceof StreamableHTTPError) {
    if (error.code === 401 || error.code === 403) {
      return `服务器要认证（HTTP ${error.code}）——本版不支持登录授权，要把凭据写进配置的 headers`
    }
    if (error.code === 404) return '这个地址上没有 MCP 端点（HTTP 404）——地址写错了，还是路径不对？'
    if (error.code === 406) return '服务器不接受这次请求的格式（HTTP 406）——它可能不是 MCP 端点'
    return `服务器回了 HTTP ${error.code}`
  }

  if (networkFailure(error)) return `连不上 ${hostOf(url)}（这一趟没走通）`

  const version = /protocol version is not supported: ([\w.\-]{1,32})/.exec(reasonOf(error))?.[1]
  if (version !== undefined) {
    return `服务器要的协议版本「${version}」本版不支持（按官方 SDK 支持的那几版协商）`
  }

  return '握手没走通——对端答的内容本版不认，或这条连接中途断了'
}

/**
 * 传输层失败收敛：只报状态码或网络层类别，绝不透传响应正文或完整地址（防回显凭据泄露）。
 */
function transportFailure(error: unknown, url: string): Error {
  if (error instanceof StreamableHTTPError) {
    if (error.code === 401 || error.code === 403) {
      return new Error(`服务器要认证（HTTP ${error.code}）——本版不支持登录授权，要把凭据写进配置的 headers`)
    }
    if (error.code === 404) return new Error('服务器不认这条连接了（HTTP 404）——会话没了或被终止了')
    return new Error(`服务器回了 HTTP ${error.code}`)
  }

  if (networkFailure(error)) return new Error(`连不上${url === '' ? '' : ` ${hostOf(url)}`}（这一趟没走通）`)

  return new Error(`HTTP 传输这一跳没走通（${error instanceof Error ? error.name : typeof error}）`)
}

function networkFailure(error: unknown): boolean {
  return error instanceof TypeError || /fetch|connect|socket|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(reasonOf(error))
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
