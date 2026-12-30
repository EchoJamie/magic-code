/**
 * MCP 连接内核自动化管理单元测试（层 1：纯内存假 fetch / 假 ProcessPort / 可控时钟）。
 *
 * 覆盖：
 * 1. HTTP 单次 POST SSE 断流不锁死、在途不重放、下次新调用零冷却自动恢复且保持未变工具引用稳定；
 * 2. HTTP 404 会话过期透明重握手重发、并发撞 404 仅触发一次重握手；
 * 3. 硬错（401/403）不盲目重试，瞬时失败按指数退避冷却并在到期后恢复；
 * 4. 启动离线后经 refreshIfStale 延迟自动发现并触发 onChange；
 * 5. 空闲回收释放底层传输但保留工具目录、在途调用不误回收、下次调用零冷却唤醒；
 * 6. notifications/tools/list_changed、MethodNotFound、TTL 到期自动刷新目录，schema 变更时更换对象引用。
 */

import { describe, expect, test } from 'bun:test'
import type { McpToolInfo } from '@magic/protocol'
import type { ProcessHandle, ProcessPort } from '../../src/ports.ts'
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
  failNextCall?: 'sse-drop' | '401' | 'method-not-found' | 'expire-all-sessions'
  activeSessions: Set<string>
  initCount: number
  callCount: number
  listCount: number
  deleteCount: number
  seenCalls: { readonly tool: string; readonly sessionId: string | null }[]
  notifyListChanged: (() => void) | undefined
  holdNextCall?: Promise<void>
  onCallStarted?: () => void
  onInitStarted?: () => void
  holdNextInit?: Promise<void>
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
      if (sessionId !== null) state.activeSessions.delete(sessionId)
      return new Response(null, { status: 204 })
    }

    if (method === 'GET') {
      if (sessionId !== null && !state.activeSessions.has(sessionId)) {
        return new Response('no session', { status: 404 })
      }
      // 保持一条可由测试主动推送 `notifications/tools/list_changed` 的 SSE 旁路流。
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
      state.onInitStarted?.()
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
            protocolVersion: '2025-11-25',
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
      if (mode === 'expire-all-sessions') {
        state.failNextCall = undefined
        state.activeSessions.clear()
        return new Response('session expired', { status: 404 })
      }
      if (mode === '401') {
        state.failNextCall = undefined
        return new Response('unauthorized', { status: 401 })
      }
      state.callCount += 1
      state.seenCalls.push({ tool: toolName, sessionId })
      state.onCallStarted?.()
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
      if (mode === 'method-not-found') {
        state.failNextCall = undefined
        return jsonResponse({
          jsonrpc: '2.0',
          id: payload.id,
          error: { code: -32601, message: 'tool not found' },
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

async function waitFor(check: () => boolean, label: string, maxTicks = 50): Promise<void> {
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
      expect(dropped.kind).toBe('failed')
      expect(dropped.kind === 'failed' ? dropped.failure : undefined).toBe('unreachable')
      expect(fake.state.callCount).toBe(1)
      await waitFor(() => connection.state.status === 'unavailable', 'disconnect projected')

      // 尽管 backoffBaseMs 为 5000ms，运行中首次意外断流后紧接着的新调用仍应零冷却自动恢复。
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
      // 契约未变时沿用原 McpToolInfo 对象引用，defineMcpTools 闭包不会误拒。
      expect(connection.tools()[0]).toBe(toolRefBefore)
      const boundOutcome = await boundDef!.run({ text: 'via-bound' }, { signal: new AbortController().signal, onOutput: () => {} })
      expect(boundOutcome.ok).toBe(true)
      expect(boundOutcome.output).toContain('ok:echo:sess-2')
    } finally {
      await connection.close()
    }
  })

  test('HTTP 404 会话过期透明重握手并完成调用，并发撞 404 仅触发一次重握手', async () => {
    const fake = createFakeHttp([{ name: 'query' }])
    const connection = createHttpConnection({
      server: 'linear',
      config: { url: 'https://mcp.test/rpc' },
      fetch: fake.fetch,
    })

    try {
      await connection.start()
      expect(fake.state.initCount).toBe(1)

      // 服务端清空所有会话，并发两笔调用均撞 404。
      const gate = Promise.withResolvers<void>()
      let initStartedCount = 0
      fake.state.onInitStarted = () => {
        initStartedCount += 1
        if (initStartedCount === 2) gate.resolve()
      }
      fake.state.activeSessions.clear()
      const [first, second] = await Promise.all([
        connection.call('query', { text: 'a' }),
        connection.call('query', { text: 'b' }),
      ])
      expect(first).toEqual({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'ok:query:sess-2' }] })
      expect(second).toEqual({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'ok:query:sess-2' }] })
      expect(fake.state.initCount).toBe(2)
      expect(fake.state.callCount).toBe(2)
      expect(connection.state.status).toBe('available')
    } finally {
      await connection.close()
    }
  })

  test('401 硬错不盲目重试；瞬时起手失败遵循指数退避并在到期后自动延迟发现', async () => {
    // 1) 运行中收到 401 标记硬错，不自动重连。
    const authFake = createFakeHttp([{ name: 'echo' }])
    const authConn = createHttpConnection({
      server: 'auth',
      config: { url: 'https://mcp.test/auth' },
      fetch: authFake.fetch,
    })
    try {
      await authConn.start()
      authFake.state.failNextCall = '401'
      const first = await authConn.call('echo', { text: 'x' })
      expect(first.kind).toBe('failed')
      await waitFor(() => authConn.state.status === 'unavailable', '401 unavailable')
      const after = await authConn.call('echo', { text: 'y' })
      expect(after).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(authFake.state.initCount).toBe(1)
    } finally {
      await authConn.close()
    }

    // 2) 启动期 503 离线，冷却窗内跳过，推进时钟后 refreshIfStale 自动发现并通知。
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
      expect(conn.tools()).toEqual([])
      expect(offlineFake.state.initCount).toBe(1)

      // 冷却窗内调用与 refreshIfStale 均不发起请求。
      clock += 1_000
      conn.refreshIfStale()
      const cooling = await conn.call('late_tool', {})
      expect(cooling).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(offlineFake.state.initCount).toBe(1)

      // 退避到期但服务端仍 503 → 失败次数增加，下次退避翻倍至 4000ms。
      clock += 1_500
      const retryFail = await conn.call('late_tool', {})
      expect(retryFail).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      expect(offlineFake.state.initCount).toBe(2)

      clock += 3_000
      conn.refreshIfStale()
      expect(offlineFake.state.initCount).toBe(2)

      // 服务端恢复且推进时钟越过 4000ms → 非阻塞自动发现并触发 onChange。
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

  test('空闲回收仅释放底层传输并保留工具目录；在途调用期间不回收；下次调用零冷却唤醒', async () => {
    const fake = createFakeHttp([{ name: 'echo' }])
    const conn = createHttpConnection({
      server: 'idle-test',
      config: { url: 'https://mcp.test/idle' },
      fetch: fake.fetch,
      idleTimeoutMs: 40,
    })
    try {
      await conn.start()
      expect(fake.state.deleteCount).toBe(0)

      // 在途调用持续超过空闲阈值时不得误回收。
      const hold = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      fake.state.holdNextCall = hold.promise
      fake.state.onCallStarted = () => started.resolve()
      const inflight = conn.call('echo', { text: 'busy' })
      await started.promise
      await new Promise<void>((resolve) => setTimeout(resolve, 65))
      expect(fake.state.deleteCount).toBe(0)
      hold.resolve()
      expect(await inflight).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'ok:echo:sess-1' }],
      })

      // 调用结束后进入空闲，到期发送 DELETE，但对外维持 available 且保留工具目录。
      await waitFor(() => fake.state.deleteCount === 1, 'idle delete sent')
      expect(conn.state.status).toBe('available')
      expect(conn.tools().map((t) => t.name)).toEqual(['echo'])

      // 再次调用零冷却按需建新会话并成功。
      const woke = await conn.call('echo', { text: 'wake' })
      expect(woke).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'ok:echo:sess-2' }],
      })
      expect(fake.state.initCount).toBe(2)
    } finally {
      await conn.close()
    }
  })

  test('工具目录三道保鲜：list_changed 通知、MethodNotFound、TTL 异步刷新，以及 schema 变更更新引用', async () => {
    let clock = 1_000
    const fake = createFakeHttp([{ name: 'alpha', description: 'v1' }])
    let changes = 0
    const conn = createHttpConnection({
      server: 'fresh',
      config: { url: 'https://mcp.test/fresh' },
      fetch: fake.fetch,
      catalogTtlMs: 5_000,
      now: () => clock,
      onChange: () => { changes += 1 },
    })
    try {
      await conn.start()
      const alphaV1 = conn.tools()[0]!
      await waitFor(() => fake.state.notifyListChanged !== undefined, 'SSE stream established')

      // ① 服务端推送 notifications/tools/list_changed
      fake.state.tools = [{ name: 'alpha', description: 'v1' }, { name: 'beta', description: 'new' }]
      const beforeNotify = changes
      fake.state.notifyListChanged!()
      await waitFor(() => conn.tools().map((t) => t.name).includes('beta'), 'list_changed refreshed')
      expect(conn.tools()[0]).toBe(alphaV1)
      expect(changes).toBeGreaterThan(beforeNotify)

      // ② 调用报 MethodNotFound (-32601) 触发自动重拉
      fake.state.tools = [{ name: 'alpha', description: 'v2' }, { name: 'gamma', description: 'added' }]
      fake.state.failNextCall = 'method-not-found'
      const errOut = await conn.call('beta', {})
      expect(errOut.kind).toBe('result')
      expect(errOut.kind === 'result' ? errOut.ok : true).toBe(false)
      await waitFor(() => conn.tools().map((t) => t.name).includes('gamma'), 'MethodNotFound refreshed')
      // 描述变更后应分配新对象引用，保留 defineMcpTools 安全拒发语义。
      expect(conn.tools()[0]).not.toBe(alphaV1)

      // ③ 超过 catalogTtlMs 后 refreshIfStale 异步重拉
      fake.state.tools = [{ name: 'delta', description: 'ttl' }]
      clock += 6_000
      conn.refreshIfStale()
      await waitFor(() => conn.tools().map((t) => t.name).includes('delta'), 'TTL refreshed')
      expect(conn.tools().map((t) => t.name)).toEqual(['delta'])
    } finally {
      await conn.close()
    }
  })

  test('stdio 模拟：ENOENT 允许补装后自动恢复，EACCES 视作硬错不自动重试', async () => {
    let clock = 0
    let spawnAttempts = 0
    let errorCode: 'ENOENT' | 'EACCES' = 'ENOENT'
    const fakeProcess: ProcessPort = {
      spawn: async (): Promise<ProcessHandle> => {
        spawnAttempts += 1
        const err = new Error(errorCode) as NodeJS.ErrnoException
        err.code = errorCode
        throw err
      },
    }

    const enoentConn = createStdioConnection({
      server: 'missing-bin',
      config: { command: 'will-be-installed' },
      process: fakeProcess,
      backoffBaseMs: 1_000,
      now: () => clock,
    })
    try {
      await enoentConn.start()
      expect(enoentConn.state.status).toBe('unavailable')
      expect(spawnAttempts).toBe(1)
      clock += 1_500
      enoentConn.refreshIfStale()
      await waitFor(() => spawnAttempts === 2, 'ENOENT retried after backoff')
    } finally {
      await enoentConn.close()
    }

    errorCode = 'EACCES'
    const beforeEacces = spawnAttempts
    const eaccesConn = createStdioConnection({
      server: 'denied-bin',
      config: { command: 'no-exec-perm' },
      process: fakeProcess,
      backoffBaseMs: 1_000,
      now: () => clock,
    })
    try {
      await eaccesConn.start()
      expect(eaccesConn.state.status).toBe('unavailable')
      expect(spawnAttempts).toBe(beforeEacces + 1)
      clock += 10_000
      eaccesConn.refreshIfStale()
      await eaccesConn.call('echo', {})
      expect(spawnAttempts).toBe(beforeEacces + 1)
    } finally {
      await eaccesConn.close()
    }
  })
})
