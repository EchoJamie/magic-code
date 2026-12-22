import { describe, expect, test } from 'bun:test'
import type { McpServerConfig } from '@magic/protocol'
import { createMcpServers } from '../../src/mcp/index.ts'

type FakeServerBehavior = {
  readonly tools: readonly { readonly name: string; readonly description?: string }[]
  readonly holdListTools?: Promise<void>
  readonly onListToolsStarted?: () => void
  readonly status?: number
}

function createFakeMcpFetch(
  routes: Readonly<Record<string, FakeServerBehavior>>,
): {
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly events: { readonly url: string; readonly method: string; readonly rpcMethod?: string; readonly auth?: string | null; readonly sessionId?: string | null }[]
} {
  let nextSession = 1
  const events: { readonly url: string; readonly method: string; readonly rpcMethod?: string; readonly auth?: string | null; readonly sessionId?: string | null }[] = []

  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const auth = headers.get('authorization')
    const sessionId = headers.get('mcp-session-id')
    const route = routes[url]

    if (route === undefined) {
      events.push({ url, method, auth, sessionId })
      return new Response('not found', { status: 404 })
    }
    if (route.status !== undefined && route.status >= 400) {
      events.push({ url, method, auth, sessionId })
      return new Response('rejected', { status: route.status })
    }

    if (method === 'DELETE') {
      events.push({ url, method, auth, sessionId })
      return new Response(null, { status: 204 })
    }

    if (method === 'GET') {
      events.push({ url, method, auth, sessionId })
      return new Response(null, { status: 405 })
    }

    const bodyText = typeof init?.body === 'string' ? init.body : ''
    const payload = JSON.parse(bodyText) as { readonly id?: number | string; readonly method: string; readonly params?: Record<string, unknown> }
    events.push({ url, method, rpcMethod: payload.method, auth, sessionId })

    if (payload.method === 'initialize') {
      const assigned = `sess-${nextSession++}`
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: url, version: '1.0.0' },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': assigned },
        },
      )
    }

    if (payload.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }

    if (payload.method === 'tools/list') {
      route.onListToolsStarted?.()
      if (route.holdListTools !== undefined) {
        await Promise.race([
          route.holdListTools,
          new Promise<void>((resolve) => {
            if (init?.signal?.aborted) { resolve(); return }
            init?.signal?.addEventListener('abort', () => resolve(), { once: true })
          }),
        ])
        if (init?.signal?.aborted) {
          throw new DOMException('aborted', 'AbortError')
        }
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: route.tools.map((tool) => ({
              name: tool.name,
              description: tool.description ?? tool.name,
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            })),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (payload.method === 'tools/call') {
      const params = payload.params ?? {}
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            content: [{ type: 'text', text: `${url}:${String(params['name'])}:${JSON.stringify(params['arguments'] ?? {})}` }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  return { fetch, events }
}

describe('createMcpServers.sync 增量同步与并发合并', () => {
  test('新增即连、修改重连、删除断连、未改动保持原连接引用不断开', async () => {
    const fake = createFakeMcpFetch({
      'https://mcp.test/alpha': { tools: [{ name: 'echo' }] },
      'https://mcp.test/beta': { tools: [{ name: 'search' }] },
      'https://mcp.test/beta-v2': { tools: [{ name: 'search_v2' }] },
      'https://mcp.test/gamma': { tools: [{ name: 'ping' }] },
    })

    const servers = createMcpServers({
      fetch: fake.fetch,
      servers: {
        alpha: { url: 'https://mcp.test/alpha', headers: { 'X-A': '1', 'X-B': '2' } },
        beta: { url: 'https://mcp.test/beta', headers: { Authorization: 'Bearer v1' } },
      },
    })

    try {
      await servers.ready()
      expect(servers.connections.map((c) => [c.server, c.state.status, c.tools().map((t) => t.name)])).toEqual([
        ['alpha', 'available', ['echo']],
        ['beta', 'available', ['search']],
      ])
      const alphaBefore = servers.connections[0]!
      const betaBefore = servers.connections[1]!

      // 仅调整 headers 键序：语义未变，不重连；同时修改 beta headers、新增 gamma
      await servers.sync({
        alpha: { url: 'https://mcp.test/alpha', headers: { 'X-B': '2', 'X-A': '1' } },
        beta: { url: 'https://mcp.test/beta', headers: { Authorization: 'Bearer v2' } },
        gamma: { url: 'https://mcp.test/gamma' },
      })

      expect(servers.connections.map((c) => c.server)).toEqual(['alpha', 'beta', 'gamma'])
      expect(servers.connections[0]).toBe(alphaBefore)
      expect(servers.connections[1]).not.toBe(betaBefore)
      expect(servers.connections[1]?.state.status).toBe('available')
      expect(servers.connections[2]?.state.status).toBe('available')
      expect(servers.connections[2]?.tools().map((t) => t.name)).toEqual(['ping'])

      // alpha 自始至终只做过 1 次 initialize，且从未收到 DELETE
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/alpha' && e.rpcMethod === 'initialize')).toHaveLength(1)
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/alpha' && e.method === 'DELETE')).toHaveLength(0)
      // beta 旧连接发过 DELETE，新连接带着新 Authorization 握手
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/beta' && e.method === 'DELETE')).toHaveLength(1)
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/beta' && e.rpcMethod === 'initialize').map((e) => e.auth)).toEqual([
        'Bearer v1',
        'Bearer v2',
      ])

      // 修改 beta 的 url 并移除 gamma
      await servers.sync({
        alpha: { url: 'https://mcp.test/alpha', headers: { 'X-A': '1', 'X-B': '2' } },
        beta: { url: 'https://mcp.test/beta-v2', headers: { Authorization: 'Bearer v2' } },
      })

      expect(servers.connections.map((c) => [c.server, c.tools().map((t) => t.name)])).toEqual([
        ['alpha', ['echo']],
        ['beta', ['search_v2']],
      ])
      expect(servers.connections[0]).toBe(alphaBefore)
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/gamma' && e.method === 'DELETE')).toHaveLength(1)
    } finally {
      await servers.shutdown()
    }
  })

  test('重叠 sync 调用自动串行合并：跳过中间过时配置、中止在途旧建连、最终状态严格以最后配置为准', async () => {
    const slowHold = Promise.withResolvers<void>()
    const slowStarted = Promise.withResolvers<void>()
    const fake = createFakeMcpFetch({
      'https://mcp.test/keep': { tools: [{ name: 'steady' }] },
      'https://mcp.test/slow': {
        tools: [{ name: 'slow_tool' }],
        holdListTools: slowHold.promise,
        onListToolsStarted: () => slowStarted.resolve(),
      },
      'https://mcp.test/stale': { tools: [{ name: 'stale_tool' }] },
      'https://mcp.test/final': { tools: [{ name: 'final_tool' }] },
    })

    const servers = createMcpServers({
      fetch: fake.fetch,
      servers: { keep: { url: 'https://mcp.test/keep' } },
    })

    try {
      await servers.ready()
      const keepBefore = servers.connections[0]!

      const first = servers.sync({
        keep: { url: 'https://mcp.test/keep' },
        slow: { url: 'https://mcp.test/slow' },
      })
      await slowStarted.promise

      // 在 slow 仍在列工具时连续投递 stale 与 final 两次变更
      const second = servers.sync({
        keep: { url: 'https://mcp.test/keep' },
        stale: { url: 'https://mcp.test/stale' },
      })
      const third = servers.sync({
        keep: { url: 'https://mcp.test/keep' },
        final: { url: 'https://mcp.test/final' },
      })

      await Promise.all([first, second, third])
      slowHold.resolve()

      expect(servers.connections.map((c) => [c.server, c.state.status, c.tools().map((t) => t.name)])).toEqual([
        ['keep', 'available', ['steady']],
        ['final', 'available', ['final_tool']],
      ])
      expect(servers.connections[0]).toBe(keepBefore)
      // 中间过时的 stale 配置被合并跳过，从未发起建连
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/stale')).toEqual([])
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/keep' && e.rpcMethod === 'initialize')).toHaveLength(1)
    } finally {
      slowHold.resolve()
      await servers.shutdown()
    }
  })

  test('sync 进行中触发 shutdown 会立即中止建连并清空连接表', async () => {
    const slowHold = Promise.withResolvers<void>()
    const slowStarted = Promise.withResolvers<void>()
    const fake = createFakeMcpFetch({
      'https://mcp.test/slow': {
        tools: [{ name: 'slow_tool' }],
        holdListTools: slowHold.promise,
        onListToolsStarted: () => slowStarted.resolve(),
      },
    })

    const servers = createMcpServers({ fetch: fake.fetch, servers: {} })
    const syncTask = servers.sync({ slow: { url: 'https://mcp.test/slow' } } satisfies Record<string, McpServerConfig>)
    await slowStarted.promise

    await servers.shutdown()
    await syncTask
    slowHold.resolve()

    expect(servers.connections).toEqual([])
  })

  test('sync 部分服务器失败隔离：健康服务器不断连，修改失效或新增失败的服务器清空旧工具并标记 unavailable', async () => {
    const fake = createFakeMcpFetch({
      'https://mcp.test/healthy': { tools: [{ name: 'ping' }] },
      'https://mcp.test/flaky-v1': { tools: [{ name: 'old_tool' }] },
      'https://mcp.test/flaky-bad': { tools: [], status: 503 },
      'https://mcp.test/flaky-v2': { tools: [{ name: 'new_tool' }] },
      'https://mcp.test/broken': { tools: [], status: 500 },
    })

    const servers = createMcpServers({
      fetch: fake.fetch,
      servers: {
        healthy: { url: 'https://mcp.test/healthy' },
        flaky: { url: 'https://mcp.test/flaky-v1' },
      },
    })

    try {
      await servers.ready()
      const healthyBefore = servers.connections[0]!
      const flakyBefore = servers.connections[1]!
      expect(flakyBefore.tools().map((t) => t.name)).toEqual(['old_tool'])

      await servers.sync({
        healthy: { url: 'https://mcp.test/healthy' },
        flaky: { url: 'https://mcp.test/flaky-bad' },
        broken: { url: 'https://mcp.test/broken' },
      })

      expect(servers.connections[0]).toBe(healthyBefore)
      expect(servers.connections[0]?.state.status).toBe('available')
      expect(servers.connections[0]?.tools().map((t) => t.name)).toEqual(['ping'])
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/healthy' && e.rpcMethod === 'initialize')).toHaveLength(1)
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/healthy' && e.method === 'DELETE')).toHaveLength(0)

      expect(servers.connections[1]).not.toBe(flakyBefore)
      expect(servers.connections[1]?.state.status).toBe('unavailable')
      expect(servers.connections[1]?.tools()).toEqual([])
      expect(fake.events.filter((e) => e.url === 'https://mcp.test/flaky-v1' && e.method === 'DELETE')).toHaveLength(1)

      expect(servers.connections[2]?.server).toBe('broken')
      expect(servers.connections[2]?.state.status).toBe('unavailable')
      expect(servers.connections[2]?.tools()).toEqual([])

      // 修复 flaky 后立即恢复可用，healthy 依旧保持原连接
      await servers.sync({
        healthy: { url: 'https://mcp.test/healthy' },
        flaky: { url: 'https://mcp.test/flaky-v2' },
      })
      expect(servers.connections[0]).toBe(healthyBefore)
      expect(servers.connections[1]?.state.status).toBe('available')
      expect(servers.connections[1]?.tools().map((t) => t.name)).toEqual(['new_tool'])
    } finally {
      await servers.shutdown()
    }
  })

  test('sync 与 ready 及 keptInFlight 结束微任务竞态时不丢弃最新配置', async () => {
    const aHold = Promise.withResolvers<void>()
    const aStarted = Promise.withResolvers<void>()
    const fake = createFakeMcpFetch({
      'https://mcp.test/a': {
        tools: [{ name: 'ta' }],
        holdListTools: aHold.promise,
        onListToolsStarted: () => aStarted.resolve(),
      },
      'https://mcp.test/b': { tools: [{ name: 'tb' }] },
    })

    const servers = createMcpServers({
      fetch: fake.fetch,
      servers: { a: { url: 'https://mcp.test/a' } },
    })

    try {
      await aStarted.promise
      // sync({ a }) 命中 keptInFlight 路径等待 a 起手结束；与此同时在 ready().then() 微任务里立即发起 sync({ a, b })
      const first = servers.sync({ a: { url: 'https://mcp.test/a' } })
      const second = servers.ready().then(() =>
        servers.sync({
          a: { url: 'https://mcp.test/a' },
          b: { url: 'https://mcp.test/b' },
        }),
      )
      aHold.resolve()
      await Promise.all([first, second])

      expect(servers.connections.map((c) => [c.server, c.state.status, c.tools().map((t) => t.name)])).toEqual([
        ['a', 'available', ['ta']],
        ['b', 'available', ['tb']],
      ])
    } finally {
      aHold.resolve()
      await servers.shutdown()
    }
  })
})
