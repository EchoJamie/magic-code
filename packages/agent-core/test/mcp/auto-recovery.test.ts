/**
 * MCP 连接内核自动化管理单元测试（层 1：纯内存假 fetch / 假 ProcessPort / 可控时钟与定时器）。
 */

import { describe, expect, test } from 'bun:test'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { McpToolInfo } from '@magic/protocol'
import type { ProcessHandle, ProcessPort } from '../../src/ports.ts'
import type { TimerDriver } from '../../src/mcp/connection.ts'
import { createHttpConnection, createStdioConnection } from '../../src/mcp/index.ts'
import { defineMcpTools } from '../../src/tools/mcp-tools.ts'

type FakeToolSpec = {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
}

type FakeHttpState = {
  tools: FakeToolSpec[]
  failInitStatus?: number
  failProtocolVersion?: string
  failNextCall?:
    | 'sse-drop'
    | 'sse-clean-eof'
    | 'sse-unterminated-response'
    | 'sse-404'
    | 'sse-500'
    | '401'
    | 'method-not-found'
    | 'invalid-params'
  failNextListStatus?: number
  listCursorLoop?: boolean
  holdNextList?: Promise<void>
  onListStarted?: () => void
  activeSessions: Set<string>
  initCount: number
  callCount: number
  listCount: number
  deleteCount: number
  seenCalls: { readonly tool: string; readonly sessionId: string | null }[]
  notifyListChanged: (() => void) | undefined
  holdNextCall?: Promise<void>
  onCallStarted?: (callNum: number, sessionId: string | null) => void
  onInitStarted?: (initNum: number) => void
  holdNextInit?: Promise<void>
  onDelete?: () => Promise<void> | void
}

function createFakeHttp(initialTools: readonly FakeToolSpec[]): {
  readonly state: FakeHttpState
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
} {
  let seq = 1
  const encoder = new TextEncoder()
  const state: FakeHttpState = {
    tools: [...initialTools],
    activeSessions: new Set<string>(),
    initCount: 0,
    callCount: 0,
    listCount: 0,
    deleteCount: 0,
    seenCalls: [],
    notifyListChanged: undefined,
  }

  const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    })

  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    void input
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const sessionId = headers.get('mcp-session-id')

    if (method === 'DELETE') {
      state.deleteCount += 1
      await state.onDelete?.()
      if (sessionId !== null) state.activeSessions.delete(sessionId)
      return new Response(null, { status: 204 })
    }

    if (method === 'GET') {
      if (sessionId !== null && !state.activeSessions.has(sessionId)) {
        return new Response('no session', { status: 404 })
      }
      let closed = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          state.notifyListChanged = () => {
            if (closed) return
            const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`
            controller.enqueue(encoder.encode(frame))
          }
          init?.signal?.addEventListener('abort', () => {
            if (closed) return
            closed = true
            try { controller.close() } catch {}
          }, { once: true })
        },
        cancel() {
          closed = true
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }

    const bodyText = typeof init?.body === 'string' ? init.body : ''
    const payload = JSON.parse(bodyText) as {
      readonly id?: number | string
      readonly method: string
      readonly params?: Record<string, unknown>
    }

    if (payload.method === 'initialize') {
      state.initCount += 1
      state.onInitStarted?.(state.initCount)
      if (state.holdNextInit !== undefined) {
        const wait = state.holdNextInit
        state.holdNextInit = undefined
        await wait
      }
      if (state.failInitStatus !== undefined) {
        return new Response('upstream unavailable', { status: state.failInitStatus })
      }
      const id = `sess-${seq++}`
      state.activeSessions.add(id)
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: state.failProtocolVersion ?? '2025-11-25',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'fake-mem', version: '1.0.0' },
          },
        },
        200,
        { 'mcp-session-id': id },
      )
    }

    if (sessionId !== null && !state.activeSessions.has(sessionId)) {
      return new Response('session expired', { status: 404 })
    }

    if (payload.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }

    if (payload.method === 'tools/list') {
      state.listCount += 1
      state.onListStarted?.()
      if (state.holdNextList !== undefined) {
        const wait = state.holdNextList
        state.holdNextList = undefined
        await wait
      }
      if (state.failNextListStatus !== undefined) {
        const status = state.failNextListStatus
        state.failNextListStatus = undefined
        return new Response('list failed', { status })
      }
      if (state.listCursorLoop === true) {
        return jsonResponse({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: [{ name: 'loop_tool', inputSchema: { type: 'object', properties: {} } }],
            nextCursor: 'same-cursor',
          },
        })
      }
      return jsonResponse({
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          tools: state.tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema ?? { type: 'object', properties: { text: { type: 'string' } } },
          })),
        },
      })
    }

    if (payload.method === 'tools/call') {
      const toolName = String(payload.params?.['name'] ?? '')
      const mode = state.failNextCall
      if (mode === '401') {
        state.failNextCall = undefined
        return new Response('unauthorized', { status: 401 })
      }
      if (mode === 'sse-404') {
        state.failNextCall = undefined
        state.activeSessions.clear()
        return new Response('session expired', {
          status: 404,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (mode === 'sse-500') {
        state.failNextCall = undefined
        return new Response('upstream failure', {
          status: 500,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      state.callCount += 1
      state.seenCalls.push({ tool: toolName, sessionId })
      state.onCallStarted?.(state.callCount, sessionId)
      if (state.holdNextCall !== undefined) {
        const wait = state.holdNextCall
        state.holdNextCall = undefined
        await wait
      }
      if (mode === 'sse-drop') {
        state.failNextCall = undefined
        const broken = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': priming\n\n'))
            queueMicrotask(() => controller.error(new TypeError('stream dropped mid-response')))
          },
        })
        return new Response(broken, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (mode === 'sse-clean-eof') {
        state.failNextCall = undefined
        const eof = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': priming\n\n'))
            controller.close()
          },
        })
        return new Response(eof, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (mode === 'sse-unterminated-response') {
        state.failNextCall = undefined
        const partial = new ReadableStream<Uint8Array>({
          start(controller) {
            // 缺少结束空行：WHATWG SSE 与 eventsource-parser 均会丢弃该未闭合事件。
            const line = `data: ${JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: 'ghost' }] } })}\n`
            controller.enqueue(encoder.encode(line))
            controller.close()
          },
        })
        return new Response(partial, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (mode === 'method-not-found') {
        state.failNextCall = undefined
        return jsonResponse({
          jsonrpc: '2.0',
          id: payload.id,
          error: { code: -32601, message: 'tool not found' },
        })
      }
      if (mode === 'invalid-params') {
        state.failNextCall = undefined
        return jsonResponse({
          jsonrpc: '2.0',
          id: payload.id,
          error: { code: -32602, message: 'invalid params' },
        })
      }
      return jsonResponse({
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: `ok:${toolName}:${sessionId}` }] },
      })
    }

    return jsonResponse({ jsonrpc: '2.0', id: payload.id, result: {} })
  }

  return { state, fetch }
}

function createManualTimers(): {
  readonly driver: TimerDriver
  readonly activeCount: () => number
  readonly fireAll: () => void
} {
  let nextId = 1
  const pending = new Map<number, () => void>()
  return {
    driver: {
      set: (fn) => {
        const id = nextId++
        pending.set(id, fn)
        return id
      },
      clear: (handle) => {
        pending.delete(handle as number)
      },
    },
    activeCount: () => pending.size,
    fireAll: () => {
      const entries = [...pending.entries()]
      pending.clear()
      for (const [, fn] of entries) fn()
    },
  }
}

async function waitFor(check: () => boolean, label: string, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timeout waiting for: ${label}`)
}

describe('MCP 自动恢复、空闲回收与目录保鲜（层 1）', () => {
  test('HTTP 单次 POST SSE 断流不锁死：在途不重放、下次调用零冷却自愈且保留未变工具对象引用', async () => {
    const fake = createFakeHttp([{ name: 'echo' }])
    let changes = 0
    const connection = createHttpConnection({
      server: 'linear',
      config: { url: 'https://mcp.test/rpc' },
      fetch: fake.fetch,
      backoffBaseMs: 5_000,
      onChange: () => { changes += 1 },
    })

    try {
      await connection.start()
      expect(connection.state.status).toBe('available')
      const [boundDef] = defineMcpTools(connection)
      const toolRefBefore: McpToolInfo | undefined = connection.tools()[0]
      expect(toolRefBefore).toBeDefined()

      fake.state.failNextCall = 'sse-drop'
      const dropped = await connection.call('echo', { text: 'first' })
      expect(dropped).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      expect(fake.state.callCount).toBe(1)
      await waitFor(() => connection.state.status === 'unavailable', 'disconnect projected')

      const changesBeforeRecover = changes
      const recovered = await connection.call('echo', { text: 'second' })
      expect(recovered).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'ok:echo:sess-2' }],
      })
      expect(connection.state.status).toBe('available')
      expect(fake.state.initCount).toBe(2)
      expect(fake.state.callCount).toBe(2)
      expect(changes).toBeGreaterThan(changesBeforeRecover)
      expect(connection.tools()[0]).toBe(toolRefBefore)
      const boundOutcome = await boundDef!.run({ text: 'via-bound' }, { signal: new AbortController().signal, onOutput: () => {} })
      expect(boundOutcome.ok).toBe(true)
      expect(boundOutcome.output).toContain('ok:echo:sess-2')
    } finally {
      await connection.close()
    }
  })

  test('HTTP 404 会话过期交错并发不误杀兄弟请求，且同一旧传输 T1 上 404 不毒化断流监听或触发无效 DELETE', async () => {
    const encoder = new TextEncoder()
    const fake = createFakeHttp([{ name: 'query' }])
    const initGate = Promise.withResolvers<void>()
    let session2Held = false
    let sess1CallNum = 0
    const bHold = Promise.withResolvers<void>()
    const bStarted = Promise.withResolvers<void>()
    const customFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'POST' && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { method?: string }
        if (parsed.method === 'initialize' && fake.state.initCount >= 1 && !session2Held) {
          session2Held = true
          fake.state.holdNextInit = initGate.promise
        }
        if (parsed.method === 'tools/call') {
          const headers = new Headers(init.headers)
          if (headers.get('mcp-session-id') === 'sess-1') {
            sess1CallNum += 1
            if (sess1CallNum === 2) {
              // 兄弟请求 B 在同一条 T1 上先挂起，等 A 收到 404 进入重握手后再以 sse-drop 结束。
              bStarted.resolve()
              await bHold.promise
              const broken = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encoder.encode(': priming\n\n'))
                  queueMicrotask(() => controller.error(new TypeError('T1 SSE dropped after A saw 404')))
                },
              })
              return new Response(broken, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              })
            }
          }
        }
      }
      return fake.fetch(input, init)
    }

    const connection = createHttpConnection({
      server: 'linear',
      config: { url: 'https://mcp.test/rpc' },
      fetch: customFetch,
    })

    try {
      await connection.start()
      expect(fake.state.initCount).toBe(1)

      fake.state.activeSessions.clear()
      const aPromise = connection.call('query', { text: 'a' })
      const bPromise = connection.call('query', { text: 'b' })
      await bStarted.promise
      await waitFor(() => fake.state.initCount === 2, 'A started re-handshake while B stayed on T1')
      // A 在 T1 上遭遇 404：skipTerminate=true，不应向过期会话发 DELETE。
      expect(fake.state.deleteCount).toBe(0)
      bHold.resolve()
      initGate.resolve()

      const [aOut, bOut] = await Promise.all([aPromise, bPromise])
      expect(aOut).toEqual({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'ok:query:sess-2' }] })
      // B 在旧传输 T1 上遭遇断流而非 AbortError，且不触发重放。
      expect(bOut).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      expect(bOut.kind === 'failed' ? bOut.reason : '').not.toContain('AbortError')
      expect(fake.state.initCount).toBe(2)
      expect(fake.state.deleteCount).toBe(0)
      expect(connection.state.status).toBe('available')
    } finally {
      bHold.resolve()
      initGate.resolve()
      await connection.close()
    }
  })

  test('延迟回收的 T1 晚到 401 绝不毒化新传输 T2；并发 404 落入 401 硬错或 503 退避时不绕过约束', async () => {
    // ① 延迟回收的 T1 晚到 401 不得毒化新传输 T2。
    const fake1 = createFakeHttp([{ name: 'op' }])
    const t1BHold = Promise.withResolvers<void>()
    const t1BStarted = Promise.withResolvers<void>()
    let t1Call = 0
    const fetch1 = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST' && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { method?: string }
        if (parsed.method === 'tools/call' && new Headers(init.headers).get('mcp-session-id') === 'sess-1') {
          t1Call += 1
          if (t1Call === 2) {
            t1BStarted.resolve()
            await t1BHold.promise
            return new Response('late unauthorized on T1', { status: 401 })
          }
        }
      }
      return fake1.fetch(input, init)
    }
    const conn1 = createHttpConnection({
      server: 'iso-t1-t2',
      config: { url: 'https://mcp.test/iso' },
      fetch: fetch1,
    })
    try {
      await conn1.start()
      fake1.state.activeSessions.clear()
      const a = conn1.call('op', { text: 'a' })
      const b = conn1.call('op', { text: 'b' })
      await t1BStarted.promise
      expect(await a).toEqual({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'ok:op:sess-2' }] })
      // T2 已可用，此时让 T1 的 B 晚到 401。
      t1BHold.resolve()
      expect(await b).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      // 随后 T2 遭遇普通断流，必须仍按可恢复自愈（而非被 T1 的 401 锁死）。
      fake1.state.failNextCall = 'sse-drop'
      expect(await conn1.call('op', { text: 'drop-t2' })).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn1.state.status === 'unavailable', 'T2 dropped')
      expect(await conn1.call('op', { text: 'recover-t2' })).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'ok:op:sess-3' }],
      })
    } finally {
      t1BHold.resolve()
      await conn1.close()
    }

    // ② 并发 404 后重握手遇到 401 硬错（或 503 退避），兄弟请求 B 不得绕过 hardError / 退避继续重连。
    for (const nextStatus of [401, 503] as const) {
      let clock = 1_000
      const fake2 = createFakeHttp([{ name: 'op' }])
      const bHold = Promise.withResolvers<void>()
      const bStarted = Promise.withResolvers<void>()
      let seen = 0
      const fetch2 = async (input: string | URL, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? 'GET').toUpperCase() === 'POST' && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { method?: string }
          if (parsed.method === 'tools/call' && new Headers(init.headers).get('mcp-session-id') === 'sess-1') {
            seen += 1
            if (seen === 2) {
              bStarted.resolve()
              await bHold.promise
              return new Response('session expired', { status: 404 })
            }
          }
        }
        return fake2.fetch(input, init)
      }
      const conn2 = createHttpConnection({
        server: `no-bypass-${nextStatus}`,
        config: { url: 'https://mcp.test/bypass' },
        fetch: fetch2,
        backoffBaseMs: 5_000,
        now: () => clock,
      })
      try {
        await conn2.start()
        fake2.state.activeSessions.clear()
        fake2.state.failInitStatus = nextStatus
        const a = conn2.call('op', { text: 'a' })
        const b = conn2.call('op', { text: 'b' })
        await bStarted.promise
        expect(await a).toMatchObject({ kind: 'failed', failure: 'not-sent' })
        expect(fake2.state.initCount).toBe(2)
        bHold.resolve()
        expect(await b).toMatchObject({ kind: 'failed', failure: 'not-sent' })
        expect(fake2.state.initCount).toBe(2)
      } finally {
        bHold.resolve()
        await conn2.close()
      }
    }
  })

  test('refreshTools 撞 404 自愈；连续 404 收敛 unavailable；POST SSE 404/500 与未闭合 EOF 边界准确', async () => {
    let clock = 0
    const fake = createFakeHttp([{ name: 'alpha' }])
    let changes = 0
    const timers = createManualTimers()
    const conn = createHttpConnection({
      server: 'edge-sse',
      config: { url: 'https://mcp.test/refresh' },
      fetch: fake.fetch,
      idleTimeoutMs: 40,
      catalogTtlMs: 500,
      now: () => clock,
      timers: timers.driver,
      onChange: () => { changes += 1 },
    })
    try {
      await conn.start()
      await waitFor(() => fake.state.notifyListChanged !== undefined, 'SSE stream ready')

      // ① refreshTools 撞 404 自动恢复且不发无效 DELETE。
      fake.state.activeSessions.clear()
      fake.state.tools = [{ name: 'alpha' }, { name: 'beta' }]
      fake.state.notifyListChanged!()
      await waitFor(() => fake.state.initCount === 2 && conn.tools().some((t) => t.name === 'beta'), 'refreshTools recovered 404')
      expect(fake.state.deleteCount).toBe(0)

      // ② 非 2xx 带 text/event-stream：404 走 SessionExpiredError 自愈；500 仅失败本次调用不杀连接。
      fake.state.failNextCall = 'sse-404'
      expect(await conn.call('alpha', {})).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'ok:alpha:sess-3' }],
      })
      expect(fake.state.initCount).toBe(3)
      fake.state.failNextCall = 'sse-500'
      const err500 = await conn.call('alpha', {})
      expect(err500).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      expect(conn.state.status).toBe('available')
      expect(fake.state.initCount).toBe(3)

      // ③ POST SSE 缺响应干净 EOF 与缺少尾空行的未闭合事件均立即失败并自愈。
      for (const mode of ['sse-clean-eof', 'sse-unterminated-response'] as const) {
        const beforeInit = fake.state.initCount
        fake.state.failNextCall = mode
        expect(await conn.call('alpha', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
        await waitFor(() => conn.state.status === 'unavailable', `${mode} triggers disconnect`)
        expect(await conn.call('alpha', {})).toMatchObject({ kind: 'result', ok: true })
        expect(fake.state.initCount).toBe(beforeInit + 1)
      }

      // ④ 空闲回收超 TTL 后 refreshIfStale 自动唤醒并重新发现新工具。
      timers.fireAll()
      await waitFor(() => fake.state.deleteCount === 1, 'parked by manual idle timer')
      fake.state.tools = [{ name: 'alpha' }, { name: 'brand_new' }]
      clock += 600
      const beforeWakeInit = fake.state.initCount
      conn.refreshIfStale()
      await waitFor(() => conn.tools().some((t) => t.name === 'brand_new'), 'parked TTL rediscovered new tool')
      expect(fake.state.initCount).toBe(beforeWakeInit + 1)

      // ⑤ 连续两次 404（!canRetry）：state 落回 unavailable 并触发 onChange。
      let always404Calls = 0
      const always404Conn = createHttpConnection({
        server: 'always-404',
        config: { url: 'https://mcp.test/404' },
        onChange: () => { changes += 1 },
        fetch: async (input, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'POST' && typeof init?.body === 'string' && JSON.parse(init.body).method === 'tools/call') {
            always404Calls += 1
            return new Response('session expired', { status: 404 })
          }
          return fake.fetch(input, init)
        },
      })
      try {
        await always404Conn.start()
        const changesBefore = changes
        expect(await always404Conn.call('alpha', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
        expect(always404Calls).toBe(2)
        expect(always404Conn.state.status).toBe('unavailable')
        expect(changes).toBeGreaterThan(changesBefore)
      } finally {
        await always404Conn.close()
      }
    } finally {
      await conn.close()
    }
  })

  test('401/403/406 与不支持的协议版本属硬错不重试；瞬时起手失败遵循指数退避并在到期后延迟发现', async () => {
    for (const hardStatus of [403, 406] as const) {
      let clock = 0
      const hardFake = createFakeHttp([{ name: 'echo' }])
      hardFake.state.failInitStatus = hardStatus
      const hardConn = createHttpConnection({
        server: `hard-${hardStatus}`,
        config: { url: 'https://mcp.test/hard' },
        fetch: hardFake.fetch,
        backoffBaseMs: 100,
        now: () => clock,
      })
      try {
        await hardConn.start()
        expect(hardConn.state.status).toBe('unavailable')
        expect(hardFake.state.initCount).toBe(1)
        clock += 60_000
        hardConn.refreshIfStale()
        expect(await hardConn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
        expect(hardFake.state.initCount).toBe(1)
      } finally {
        await hardConn.close()
      }
    }

    {
      let clock = 0
      const protoFake = createFakeHttp([{ name: 'echo' }])
      protoFake.state.failProtocolVersion = '1999-01-01'
      const protoConn = createHttpConnection({
        server: 'hard-proto',
        config: { url: 'https://mcp.test/proto' },
        fetch: protoFake.fetch,
        backoffBaseMs: 100,
        backoffMaxMs: 500,
        now: () => clock,
      })
      try {
        await protoConn.start()
        expect(protoConn.state.status).toBe('unavailable')
        const protoReason = protoConn.state.status === 'unavailable' ? protoConn.state.reason : ''
        expect(protoReason).toContain('1999-01-01')
        expect(protoReason).toContain('本版不支持')
        expect(protoFake.state.initCount).toBe(1)
        clock += 60_000
        protoConn.refreshIfStale()
        expect(await protoConn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
        expect(protoFake.state.initCount).toBe(1)
      } finally {
        await protoConn.close()
      }
    }

    const authFake = createFakeHttp([{ name: 'echo' }])
    const authConn = createHttpConnection({
      server: 'auth',
      config: { url: 'https://mcp.test/auth' },
      fetch: authFake.fetch,
    })
    try {
      await authConn.start()
      authFake.state.failNextCall = '401'
      expect((await authConn.call('echo', { text: 'x' })).kind).toBe('failed')
      await waitFor(() => authConn.state.status === 'unavailable', '401 unavailable')
      expect(await authConn.call('echo', { text: 'y' })).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(authFake.state.initCount).toBe(1)
    } finally {
      await authConn.close()
    }

    let clock = 10_000
    const offlineFake = createFakeHttp([{ name: 'late_tool' }])
    offlineFake.state.failInitStatus = 503
    let changes = 0
    const conn = createHttpConnection({
      server: 'late',
      config: { url: 'https://mcp.test/late' },
      fetch: offlineFake.fetch,
      backoffBaseMs: 2_000,
      backoffMaxMs: 10_000,
      now: () => clock,
      onChange: () => { changes += 1 },
    })
    try {
      await conn.start()
      expect(conn.state.status).toBe('unavailable')
      expect(offlineFake.state.initCount).toBe(1)

      clock += 1_000
      conn.refreshIfStale()
      expect(await conn.call('late_tool', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(offlineFake.state.initCount).toBe(1)

      clock += 1_500
      expect(await conn.call('late_tool', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(offlineFake.state.initCount).toBe(2)

      clock += 3_000
      conn.refreshIfStale()
      expect(offlineFake.state.initCount).toBe(2)

      offlineFake.state.failInitStatus = undefined
      clock += 1_500
      const changesBefore = changes
      conn.refreshIfStale()
      await waitFor(() => conn.state.status === 'available', 'late server discovered')
      expect(conn.tools().map((t) => t.name)).toEqual(['late_tool'])
      expect(changes).toBeGreaterThan(changesBefore)
      expect(offlineFake.state.initCount).toBe(3)
    } finally {
      await conn.close()
    }
  })

  test('可控定时器验证空闲回收引用计数（2→1 不武装、1→0 才武装）与 parkingFlight 并发 close 等待', async () => {
    const fake = createFakeHttp([{ name: 'echo' }])
    const timers = createManualTimers()
    const conn = createHttpConnection({
      server: 'idle-test',
      config: { url: 'https://mcp.test/idle' },
      fetch: fake.fetch,
      idleTimeoutMs: 40,
      timers: timers.driver,
    })
    try {
      await conn.start()
      expect(fake.state.deleteCount).toBe(0)
      expect(timers.activeCount()).toBe(1)

      // 并发发起 2 笔调用，call1 挂起、call2 先返回（inFlightCalls: 2 -> 1），此时不得武装空闲定时器。
      const hold1 = Promise.withResolvers<void>()
      const call1Started = Promise.withResolvers<void>()
      fake.state.holdNextCall = hold1.promise
      fake.state.onCallStarted = (n) => { if (n === 1) call1Started.resolve() }
      const p1 = conn.call('echo', { text: 'c1' })
      await call1Started.promise
      const p2 = conn.call('echo', { text: 'c2' })
      expect(await p2).toMatchObject({ kind: 'result', ok: true })
      expect(timers.activeCount()).toBe(0)
      expect(fake.state.deleteCount).toBe(0)

      // call1 完成（1 -> 0）后才重新武装空闲定时器。
      hold1.resolve()
      expect(await p1).toMatchObject({ kind: 'result', ok: true })
      expect(timers.activeCount()).toBe(1)

      // 手动触发空闲回收并在 parkingFlight 尚未返回 DELETE 时并发 close()，必须等待回收完成。
      const deleteGate = Promise.withResolvers<void>()
      const deleteStarted = Promise.withResolvers<void>()
      fake.state.onDelete = async () => {
        deleteStarted.resolve()
        await deleteGate.promise
      }
      timers.fireAll()
      await deleteStarted.promise
      let closeSettled = false
      const closing = conn.close().then(() => { closeSettled = true })
      await Promise.resolve()
      await Promise.resolve()
      expect(closeSettled).toBe(false)
      deleteGate.resolve()
      await closing
      expect(closeSettled).toBe(true)
      expect(fake.state.deleteCount).toBe(1)
    } finally {
      await conn.close()
    }
  })

  test('空闲唤醒与断连恢复均拦截已变更工具契约；目录三道保鲜（含仅改描述与 InvalidParams）', async () => {
    let clock = 1_000
    const fake = createFakeHttp([{ name: 'alpha', description: 'v1' }])
    const timers = createManualTimers()
    let changes = 0
    const conn = createHttpConnection({
      server: 'fresh',
      config: { url: 'https://mcp.test/fresh' },
      fetch: fake.fetch,
      idleTimeoutMs: 40,
      catalogTtlMs: 5_000,
      now: () => clock,
      timers: timers.driver,
      onChange: () => { changes += 1 },
    })
    try {
      await conn.start()
      const alphaV1 = conn.tools()[0]!
      await waitFor(() => fake.state.notifyListChanged !== undefined, 'SSE stream established')

      // ① list_changed 新增工具保留旧工具引用，仅修改描述触发 onChange 并更换引用。
      fake.state.tools = [{ name: 'alpha', description: 'v1' }, { name: 'beta', description: 'new' }]
      const beforeNotify = changes
      fake.state.notifyListChanged!()
      await waitFor(() => conn.tools().map((t) => t.name).includes('beta'), 'list_changed refreshed')
      expect(conn.tools()[0]).toBe(alphaV1)
      expect(changes).toBeGreaterThan(beforeNotify)

      const beforeDescOnly = changes
      fake.state.tools = [{ name: 'alpha', description: 'v2-only-desc' }, { name: 'beta', description: 'new' }]
      fake.state.notifyListChanged!()
      await waitFor(() => conn.tools()[0]?.description === 'v2-only-desc', 'description-only refreshed')
      expect(changes).toBeGreaterThan(beforeDescOnly)
      expect(conn.tools()[0]).not.toBe(alphaV1)

      // ② MethodNotFound (-32601) 与 InvalidParams (-32602) 触发重拉；TTL 到期重拉。
      fake.state.tools = [{ name: 'alpha', description: 'v3' }, { name: 'gamma', description: 'added' }]
      fake.state.failNextCall = 'method-not-found'
      expect((await conn.call('beta', {})).kind).toBe('result')
      await waitFor(() => conn.tools().map((t) => t.name).includes('gamma'), 'MethodNotFound refreshed')

      fake.state.tools = [{ name: 'alpha', description: 'v4' }, { name: 'gamma', description: 'added' }]
      fake.state.failNextCall = 'invalid-params'
      expect((await conn.call('gamma', {})).kind).toBe('result')
      await waitFor(() => conn.tools()[0]?.description === 'v4', 'InvalidParams refreshed')

      fake.state.tools = [{ name: 'delta', description: 'ttl' }]
      clock += 6_000
      conn.refreshIfStale()
      await waitFor(() => conn.tools().map((t) => t.name).includes('delta'), 'TTL refreshed')

      // ③ 空闲回收后远端修改工具契约：唤醒调用必须拒绝盲发旧参数。
      timers.fireAll()
      await waitFor(() => fake.state.deleteCount === 1, 'parked')
      fake.state.tools = [{ name: 'delta', description: 'ttl-v2', inputSchema: { type: 'object', required: ['newArg'] } }]
      const wakeChanged = await conn.call('delta', { oldArg: 'x' })
      expect(wakeChanged).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(wakeChanged.kind === 'failed' ? wakeChanged.reason : '').toContain('工具定义已变更')

      // ④ 断连恢复后远端修改工具契约：同样必须拒绝盲发旧参数。
      fake.state.failNextCall = 'sse-drop'
      expect(await conn.call('delta', { newArg: 'ok' })).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn.state.status === 'unavailable', 'dropped')
      fake.state.tools = [{ name: 'delta', description: 'ttl-v3', inputSchema: { type: 'object', required: ['v3Arg'] } }]
      const recoverChanged = await conn.call('delta', { newArg: 'old' })
      expect(recoverChanged).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(recoverChanged.kind === 'failed' ? recoverChanged.reason : '').toContain('工具定义已变更')
    } finally {
      await conn.close()
    }
  })

  test('call 等待慢重握手时即时响应取消而不终止共享建连；404 重握手发现 schema 变更后拒绝盲重发', async () => {
    const fake = createFakeHttp([{ name: 'echo', description: 'v1' }])
    const timers = createManualTimers()
    const initHold = Promise.withResolvers<void>()
    const initStarted = Promise.withResolvers<void>()
    const conn = createHttpConnection({
      server: 'abort-and-schema',
      config: { url: 'https://mcp.test/abort' },
      fetch: fake.fetch,
      idleTimeoutMs: 20,
      timers: timers.driver,
    })
    try {
      await conn.start()
      timers.fireAll()
      await waitFor(() => fake.state.deleteCount === 1, 'parked')

      fake.state.holdNextInit = initHold.promise
      fake.state.onInitStarted = () => initStarted.resolve()
      const ac = new AbortController()
      const waiter = conn.call('echo', { text: 'slow' }, { signal: ac.signal })
      await initStarted.promise
      ac.abort()
      expect(await waiter).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      fake.state.tools = [{ name: 'echo', description: 'v2-changed-schema', inputSchema: { type: 'object', required: ['v2'] } }]
      initHold.resolve()
      await waitFor(() => fake.state.initCount === 2 && conn.tools()[0]?.description === 'v2-changed-schema', 'shared init completed')

      fake.state.activeSessions.clear()
      fake.state.tools = [{ name: 'echo', description: 'v3-changed-schema', inputSchema: { type: 'object', required: ['v3'] } }]
      const outcome = await conn.call('echo', { v2: 'old' })
      expect(outcome).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(outcome.kind === 'failed' ? outcome.reason : '').toContain('工具定义已变更')
    } finally {
      initHold.resolve()
      await conn.close()
    }
  })

  test('SSE 分块边界（CRLF/CR/空 chunk/多行 data/尾 CR EOF/非 message 事件/仅通知 EOF/响应后 RST）解析准确', async () => {
    const encoder = new TextEncoder()
    let mode:
      | 'split-crlf'
      | 'multiline-data'
      | 'bare-field-reset'
      | 'wrong-id-eof'
      | 'bare-cr-eof'
      | 'custom-event-eof'
      | 'notification-eof'
      | 'post-response-rst' = 'split-crlf'
    let initCount = 0
    let callCount = 0
    const seenSessions: (string | null)[] = []

    const chunkedFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string }
      if (payload.method === 'initialize') {
        initCount += 1
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'sse-edge', version: '1' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `s-${initCount}` } })
      }
      if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (payload.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      callCount += 1
      seenSessions.push(new Headers(init?.headers).get('mcp-session-id'))
      const respJson = JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: mode }] },
      })
      const chunks: (Uint8Array | 'error')[] =
        mode === 'split-crlf'
          ? [
              encoder.encode('event: message\r'),
              new Uint8Array(0),
              encoder.encode('\n'),
              encoder.encode(`data: ${respJson}\r`),
              new Uint8Array(0),
              encoder.encode('\n\r\n'),
            ]
          : mode === 'multiline-data'
            ? (() => {
                const splitAt = respJson.indexOf(',') + 1
                return [
                  encoder.encode(`data: ${respJson.slice(0, splitAt)}\r`),
                  encoder.encode(`data: ${respJson.slice(splitAt)}\r\r: ok\n`),
                ]
              })()
            : mode === 'bare-field-reset'
              ? [encoder.encode(`event: custom\nevent\ndata: ${respJson}\ndata\n\n`)]
              : mode === 'wrong-id-eof'
                ? [encoder.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 99999, result: { content: [] } })}\n\n`)]
                : mode === 'bare-cr-eof'
                  ? [encoder.encode(`data: ${respJson}\r\r`)]
                  : mode === 'custom-event-eof'
                    ? [encoder.encode(`event: custom\ndata: ${respJson}\n\n`)]
                    : mode === 'notification-eof'
                      ? [encoder.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}\n\n`)]
                      : [encoder.encode(`data: ${respJson}\n\n`), 'error']
      let chunkIndex = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunkIndex >= chunks.length) {
            controller.close()
            return
          }
          const part = chunks[chunkIndex++]!
          if (part === 'error') {
            controller.error(new TypeError('trailing RST'))
            return
          }
          controller.enqueue(part)
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const conn = createHttpConnection({
      server: 'sse-edge',
      config: { url: 'https://mcp.test/sse' },
      fetch: chunkedFetch,
    })
    try {
      await conn.start()

      mode = 'split-crlf'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'split-crlf' }] })

      mode = 'multiline-data'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'multiline-data' }] })

      mode = 'bare-field-reset'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'bare-field-reset' }] })

      mode = 'post-response-rst'
      const afterRst = await conn.call('echo', {})
      expect(afterRst).toMatchObject({ kind: 'result', ok: true })
      expect(conn.state.status).toBe('available')
      expect(initCount).toBe(1)

      mode = 'split-crlf'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'split-crlf' }] })
      expect(initCount).toBe(1)

      mode = 'bare-cr-eof'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn.state.status === 'unavailable', 'bare-cr-eof unavailable')
      mode = 'split-crlf'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true })
      expect(initCount).toBe(2)

      mode = 'wrong-id-eof'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn.state.status === 'unavailable', 'wrong-id-eof unavailable')
      mode = 'split-crlf'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true })
      expect(initCount).toBe(3)

      mode = 'custom-event-eof'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn.state.status === 'unavailable', 'custom-event-eof unavailable')
      mode = 'split-crlf'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'result', ok: true })
      expect(initCount).toBe(4)

      mode = 'notification-eof'
      expect(await conn.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitFor(() => conn.state.status === 'unavailable', 'notification-eof unavailable')
      expect(callCount).toBe(12)
      expect(seenSessions).toEqual([
        's-1', 's-1', 's-1', 's-1', 's-1', 's-1',
        's-2', 's-2',
        's-3', 's-3',
        's-4', 's-4',
      ])
    } finally {
      await conn.close()
    }
  })

  test('刷新失败独立退避与硬错停刷、持续 tools/call 404 退避、parkingFlight 并发唤醒等待及启动期 404 会话过期文案', async () => {
    // 1) refreshTools 非 404 失败冷却退避 + 游标环 GuardError(true) 停止自动 TTL 刷新。
    let clock = 1_000
    const refreshFake = createFakeHttp([{ name: 'alpha' }])
    const timers = createManualTimers()
    const refreshConn = createHttpConnection({
      server: 'refresh-backoff',
      config: { url: 'https://mcp.test/refresh' },
      fetch: refreshFake.fetch,
      catalogTtlMs: 1_000,
      backoffBaseMs: 2_000,
      backoffMaxMs: 10_000,
      idleTimeoutMs: 50,
      now: () => clock,
      timers: timers.driver,
    })
    try {
      await refreshConn.start()
      expect(refreshFake.state.listCount).toBe(1)
      expect(timers.activeCount()).toBe(1)

      // 刷新在途期间撤防空闲定时器且忽略 parkIdle，刷新结束后重新武装。
      const listHold = Promise.withResolvers<void>()
      const listStarted = Promise.withResolvers<void>()
      refreshFake.state.holdNextList = listHold.promise
      refreshFake.state.onListStarted = () => listStarted.resolve()
      clock += 1_500
      refreshConn.refreshIfStale()
      await listStarted.promise
      expect(timers.activeCount()).toBe(0)
      timers.fireAll()
      expect(refreshFake.state.deleteCount).toBe(0)
      listHold.resolve()
      refreshFake.state.onListStarted = undefined
      await waitFor(() => timers.activeCount() === 1, 'idle timer re-armed after refresh')
      expect(refreshFake.state.listCount).toBe(2)

      // 503 刷新失败：等 refreshTools.finally 重新武装 idleTimer 后，确定 catch/nextRefreshAt 已落定。
      clock += 1_500
      refreshFake.state.failNextListStatus = 503
      refreshConn.refreshIfStale()
      await waitFor(() => refreshFake.state.listCount === 3 && timers.activeCount() === 1, 'first TTL refresh failed with 503 and settled')

      // 冷却窗口内不重复打满 tools/list（即使 idleTimer 已重新武装，refreshFlight 必定为空）。
      clock += 500
      refreshConn.refreshIfStale()
      await Promise.resolve()
      await Promise.resolve()
      expect(refreshFake.state.listCount).toBe(3)

      // 冷却到期后恢复正常刷新；遇到游标环硬错（第 1 页 + 重复游标页共 2 次请求）后停止自动 TTL 刷新。
      clock += 2_000
      refreshFake.state.listCursorLoop = true
      refreshConn.refreshIfStale()
      await waitFor(() => refreshFake.state.listCount >= 5 && timers.activeCount() === 1, 'cursor loop refresh settled')
      expect(refreshFake.state.listCount).toBe(5)
      clock += 60_000
      refreshConn.refreshIfStale()
      await Promise.resolve()
      await Promise.resolve()
      expect(refreshFake.state.listCount).toBe(5)

      // parkingFlight 在途时并发 call() 必须等待 DELETE 完成后再发起新会话。
      let deleteDone = false
      const deleteGate = Promise.withResolvers<void>()
      const deleteStarted = Promise.withResolvers<void>()
      refreshFake.state.listCursorLoop = false
      refreshFake.state.onDelete = async () => {
        deleteStarted.resolve()
        await deleteGate.promise
        deleteDone = true
      }
      const initsBeforeWake = refreshFake.state.initCount
      let wakeInitSawDeleteDone = false
      refreshFake.state.onInitStarted = () => {
        wakeInitSawDeleteDone = deleteDone
      }
      timers.fireAll()
      await deleteStarted.promise
      const wakeCall = refreshConn.call('alpha', {})
      await Promise.resolve()
      await Promise.resolve()
      expect(refreshFake.state.initCount).toBe(initsBeforeWake)
      deleteGate.resolve()
      expect(await wakeCall).toMatchObject({ kind: 'result', ok: true })
      expect(wakeInitSawDeleteDone).toBe(true)
    } finally {
      await refreshConn.close()
    }

    // 2) 持续 tools/call 404（initialize/list 恒 200）在第 2 次后进入退避，避免无冷却重握手风暴。
    let clock404 = 0
    const stormFake = createFakeHttp([{ name: 'alpha' }])
    const stormFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { method?: string } : {}
      if (body.method === 'tools/call') {
        stormFake.state.callCount += 1
        stormFake.state.activeSessions.clear()
        return new Response('gone', { status: 404 })
      }
      return stormFake.fetch(input, init)
    }
    const stormConn = createHttpConnection({
      server: 'storm-404',
      config: { url: 'https://mcp.test/storm' },
      fetch: stormFetch,
      backoffBaseMs: 2_000,
      backoffMaxMs: 10_000,
      now: () => clock404,
    })
    try {
      await stormConn.start()
      expect(await stormConn.call('alpha', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(stormFake.state.initCount).toBe(2)
      expect(stormFake.state.callCount).toBe(2)
      // 退避窗口内再次调用直接回 not-sent，不再重握手或发 tools/call。
      clock404 += 500
      expect(await stormConn.call('alpha', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(stormFake.state.initCount).toBe(2)
      expect(stormFake.state.callCount).toBe(2)
    } finally {
      await stormConn.close()
    }

    // 3) attempt() 发现阶段遇到会话过期 404 保留 SessionExpiredError 文案且属可恢复失败（非硬错）。
    let init404Clock = 0
    const init404Fake = createFakeHttp([{ name: 'alpha' }])
    init404Fake.state.failNextListStatus = 404
    const init404Conn = createHttpConnection({
      server: 'list-404',
      config: { url: 'https://mcp.test/list404' },
      fetch: init404Fake.fetch,
      backoffBaseMs: 500,
      now: () => init404Clock,
    })
    try {
      await init404Conn.start()
      expect(init404Conn.state.status).toBe('unavailable')
      expect(init404Conn.state.status === 'unavailable' ? init404Conn.state.reason : '').toContain('会话没了或被终止了')
      init404Clock += 1_000
      init404Conn.refreshIfStale()
      await waitFor(() => init404Conn.state.status === 'available', 'list-404 recovered')
      expect(init404Conn.tools().map((t) => t.name)).toEqual(['alpha'])
    } finally {
      await init404Conn.close()
    }

    // 4) attempt() 收尾窗口内 onclose 先到（模拟 stdio 吐完 tools/list 即退出）不得误标 available。
    const fakeCloseBeforeReady = createFakeHttp([{ name: 'alpha' }])
    const { createConnection } = await import('../../src/mcp/connection.ts')
    const raceConn = createConnection({
      server: 'close-before-ready',
      backoffBaseMs: 100,
      driver: {
        kind: 'http',
        goneReason: '连接断了',
        startupReason: (error) => (error instanceof Error ? error.message : String(error)),
        open: () => {
          let closed = false
          const transport = {
            onclose: undefined as (() => void) | undefined,
            onerror: undefined as ((e: Error) => void) | undefined,
            onmessage: undefined as ((m: unknown) => void) | undefined,
            async start() {},
            async send(msg: { readonly id?: number; readonly method?: string }) {
              if (closed) throw new Error('closed')
              if (msg.method === 'notifications/initialized') return
              const resp = await fakeCloseBeforeReady.fetch('https://mcp.test/race', {
                method: 'POST',
                body: JSON.stringify(msg),
              })
              const data = await resp.json() as unknown
              queueMicrotask(() => {
                transport.onmessage?.(data)
                if (msg.method === 'tools/list') {
                  closed = true
                  queueMicrotask(() => transport.onclose?.())
                }
              })
            },
            async close() { closed = true },
            async shutdown() { closed = true; return undefined },
          }
          return transport as unknown as import('../../src/mcp/connection.ts').OwnedTransport
        },
      },
    })
    try {
      await raceConn.start()
      expect(raceConn.state.status).toBe('unavailable')
      expect(raceConn.state.status === 'unavailable' ? raceConn.state.reason : '').toContain('连接断了')
    } finally {
      await raceConn.close()
    }
  })

  test('stdio 模拟：ENOENT/ConnectionClosed/RequestTimeout 允许恢复，EACCES/EISDIR/ENOEXEC/协议版本/InvalidRequest 视作硬错', async () => {
    let clock = 0
    let spawnAttempts = 0
    let nextError: unknown = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const fakeProcess: ProcessPort = {
      spawn: async (): Promise<ProcessHandle> => {
        spawnAttempts += 1
        throw nextError
      },
    }

    const recoverableCases = [
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      new McpError(ErrorCode.ConnectionClosed, 'early exit'),
      new McpError(ErrorCode.RequestTimeout, 'init timeout'),
    ]
    for (const err of recoverableCases) {
      nextError = err
      const before = spawnAttempts
      const conn = createStdioConnection({
        server: 'recoverable-bin',
        config: { command: 'flaky-bin' },
        process: fakeProcess,
        backoffBaseMs: 1_000,
        now: () => clock,
      })
      try {
        await conn.start()
        expect(conn.state.status).toBe('unavailable')
        expect(spawnAttempts).toBe(before + 1)
        clock += 1_500
        conn.refreshIfStale()
        await waitFor(() => spawnAttempts === before + 2, `recoverable retried: ${String(err)}`)
      } finally {
        await conn.close()
      }
    }

    const hardCases = [
      { err: Object.assign(new Error('EACCES'), { code: 'EACCES' }), expectText: '没有执行权限' },
      { err: Object.assign(new Error('EISDIR'), { code: 'EISDIR' }), expectText: '无法作为可执行程序启动' },
      { err: Object.assign(new Error('ENOEXEC'), { code: 'ENOEXEC' }), expectText: '无法作为可执行程序启动' },
      { err: new Error("Server's protocol version is not supported: 1999-01-01"), expectText: '协议版本本版不支持' },
      { err: new McpError(ErrorCode.InvalidRequest, 'bad handshake'), expectText: 'bad handshake' },
    ]
    for (const item of hardCases) {
      nextError = item.err
      const before = spawnAttempts
      const conn = createStdioConnection({
        server: 'hard-bin',
        config: { command: 'bad-bin' },
        process: fakeProcess,
        backoffBaseMs: 1_000,
        now: () => clock,
      })
      try {
        await conn.start()
        expect(conn.state.status).toBe('unavailable')
        expect(conn.state.status === 'unavailable' ? conn.state.reason : '').toContain(item.expectText)
        expect(spawnAttempts).toBe(before + 1)
        clock += 10_000
        conn.refreshIfStale()
        await conn.call('echo', {})
        expect(spawnAttempts).toBe(before + 1)
      } finally {
        await conn.close()
      }
    }
  })
})
