/**
 * Executor MCP 代理、Manager 权威校验与 IPC 帧截断单元测试（层 1：纯内存链路）。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineMcpTools } from '@magic/agent-core'
import { WIRE_MESSAGE_BUDGET_BYTES, type ExecutorToManager, type ManagerToExecutor, type McpCallOutcome } from '@magic/protocol'
import { clampOutcome, installMcpHost } from '../../src/host/manager/mcp.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import { createProxyMcpServers } from '../../src/host/mcp-proxy.ts'
import type { Link } from '../../src/host/wire.ts'

const RESULT_FRAME_BUDGET = WIRE_MESSAGE_BUDGET_BYTES - 64 * 1024

function makeMemoryLinkPair(options?: { readonly refuseFirstSend?: boolean }): {
  readonly managerToExec: (msg: ManagerToExecutor) => void
  readonly execLink: Link<ManagerToExecutor> & { send: (msg: ExecutorToManager) => boolean }
  readonly sentToManager: ExecutorToManager[]
  readonly closeFromManager: () => void
} {
  const onMsg: ((msg: ManagerToExecutor) => void)[] = []
  const onClose: (() => void)[] = []
  const sentToManager: ExecutorToManager[] = []
  let closed = false
  let refuseNext = options?.refuseFirstSend === true

  const execLink = {
    get closed() { return closed },
    send(msg: ExecutorToManager): boolean {
      if (closed) return false
      if (refuseNext) {
        refuseNext = false
        return false
      }
      sentToManager.push(msg)
      return true
    },
    onMessage(listener: (msg: ManagerToExecutor) => void) {
      onMsg.push(listener)
    },
    onClose(listener: () => void) {
      onClose.push(listener)
    },
    close() {
      if (closed) return
      closed = true
      for (const listener of [...onClose]) listener()
    },
  } as unknown as Link<ManagerToExecutor> & { send: (msg: ExecutorToManager) => boolean }

  return {
    managerToExec: (msg) => {
      for (const listener of [...onMsg]) listener(msg)
    },
    execLink,
    sentToManager,
    closeFromManager: () => execLink.close(),
  }
}

describe('clampOutcome IPC 帧上限防护', () => {
  test('计入 JSON 转义膨胀（双引号/控制字符）、多 part/other 部件与代理对边界', () => {
    const escaped: McpCallOutcome = {
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '"'.repeat(5 * 1024 * 1024) }],
    }
    const clampedEscaped = clampOutcome(escaped)
    expect(Buffer.byteLength(JSON.stringify(clampedEscaped), 'utf8')).toBeLessThanOrEqual(RESULT_FRAME_BUDGET)
    expect(clampedEscaped.kind).toBe('result')

    const withControls: McpCallOutcome = {
      kind: 'result',
      ok: true,
      parts: [{ kind: 'structured', text: '\u0000'.repeat(2 * 1024 * 1024) }],
    }
    const clampedControls = clampOutcome(withControls)
    expect(Buffer.byteLength(JSON.stringify(clampedControls), 'utf8')).toBeLessThanOrEqual(RESULT_FRAME_BUDGET)

    const emojis: McpCallOutcome = {
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '😀'.repeat(2_500_000) }],
    }
    const clampedEmoji = clampOutcome(emojis)
    expect(Buffer.byteLength(JSON.stringify(clampedEmoji), 'utf8')).toBeLessThanOrEqual(RESULT_FRAME_BUDGET)
    if (clampedEmoji.kind === 'result' && clampedEmoji.parts[0]?.kind === 'text') {
      const body = clampedEmoji.parts[0].text.split('\n…')[0]!
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(body)).toBe(false)
    }

    const manyOther: McpCallOutcome = {
      kind: 'result',
      ok: true,
      parts: Array.from({ length: 200_000 }, (_, i) => ({
        kind: 'other' as const,
        type: 'image',
        mimeType: `image/png-${i}`,
        bytes: 1024,
      })),
    }
    const clampedOther = clampOutcome(manyOther)
    expect(Buffer.byteLength(JSON.stringify(clampedOther), 'utf8')).toBeLessThanOrEqual(RESULT_FRAME_BUDGET)

    const hugeFailure: McpCallOutcome = {
      kind: 'failed',
      failure: 'unreachable',
      reason: '\\'.repeat(5 * 1024 * 1024),
    }
    const clampedFailure = clampOutcome(hugeFailure)
    expect(Buffer.byteLength(JSON.stringify(clampedFailure), 'utf8')).toBeLessThanOrEqual(RESULT_FRAME_BUDGET)
    expect(clampedFailure.kind).toBe('failed')
  })
})

describe('createProxyMcpServers 代理语义、边界与工具引用保护', () => {
  test('转发 generation 与 mcp.cancel、outer abort 发送取消、link.onClose 落定挂起调用', async () => {
    const outer = new AbortController()
    const pair = makeMemoryLinkPair()
    const proxy = createProxyMcpServers({ link: pair.execLink, signal: outer.signal })
    const pair2 = makeMemoryLinkPair()
    const proxy2 = createProxyMcpServers({ link: pair2.execLink })
    try {
      pair.managerToExec({
        t: 'mcp.sync',
        ready: true,
        servers: [{
          server: 'docs',
          transport: 'http',
          state: { status: 'available' },
          tools: [{ name: 'echo', description: 'v1', parameters: { type: 'object', properties: {} } }],
          rejected: [],
          generation: 3,
        }],
      })
      await proxy.ready()
      const conn = proxy.connections[0]!

      const callAc = new AbortController()
      const p1 = conn.call('echo', {}, { signal: callAc.signal })
      const call1 = pair.sentToManager.find((m) => m.t === 'mcp.call') as Extract<ExecutorToManager, { t: 'mcp.call' }>
      expect(call1.generation).toBe(3)
      callAc.abort()
      expect(pair.sentToManager.some((m) => m.t === 'mcp.cancel' && m.requestId === call1.requestId)).toBe(true)
      pair.managerToExec({ t: 'mcp.result', requestId: call1.requestId, outcome: { kind: 'failed', failure: 'canceled', reason: 'canceled' } })
      expect(await p1).toMatchObject({ kind: 'failed', failure: 'canceled' })

      const p2 = conn.call('echo', {})
      const call2 = pair.sentToManager.filter((m) => m.t === 'mcp.call')[1] as Extract<ExecutorToManager, { t: 'mcp.call' }>
      outer.abort()
      expect(pair.sentToManager.some((m) => m.t === 'mcp.cancel' && m.requestId === call2.requestId)).toBe(true)
      expect(await p2).toMatchObject({ kind: 'failed', failure: 'unreachable' })

      pair2.managerToExec({
        t: 'mcp.sync',
        ready: true,
        servers: [{
          server: 'docs',
          transport: 'http',
          state: { status: 'available' },
          tools: [{ name: 'echo', parameters: { type: 'object', properties: {} } }],
          rejected: [],
          generation: 1,
        }],
      })
      const p3 = proxy2.connections[0]!.call('echo', {})
      pair2.closeFromManager()
      expect(await p3).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    } finally {
      await proxy.shutdown()
      await proxy2.shutdown()
    }
  })

  test('ready 超时降级、构造时已 abort、预取消与 send 拒发均确定性落定 not-sent', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const pairPre = makeMemoryLinkPair()
    const proxyPre = createProxyMcpServers({ link: pairPre.execLink, signal: preAborted.signal })
    await proxyPre.ready()
    expect(pairPre.sentToManager).toEqual([])
    await proxyPre.shutdown()

    const pairTimeout = makeMemoryLinkPair()
    const proxyTimeout = createProxyMcpServers({ link: pairTimeout.execLink, initialSyncTimeoutMs: 15 })
    await proxyTimeout.ready()
    expect(pairTimeout.sentToManager).toEqual([{ t: 'mcp.refresh' }])
    await proxyTimeout.shutdown()

    const pairSendFail = makeMemoryLinkPair({ refuseFirstSend: true })
    const proxySendFail = createProxyMcpServers({ link: pairSendFail.execLink })
    pairSendFail.managerToExec({
      t: 'mcp.sync',
      ready: true,
      servers: [{
        server: 'docs',
        transport: 'http',
        state: { status: 'available' },
        tools: [{ name: 'echo', parameters: { type: 'object', properties: {} } }],
        rejected: [],
        generation: 1,
      }],
    })
    expect(await proxySendFail.connections[0]!.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
    const cancelledAc = new AbortController()
    cancelledAc.abort()
    expect(await proxySendFail.connections[0]!.call('echo', {}, { signal: cancelledAc.signal })).toMatchObject({ kind: 'failed', failure: 'not-sent' })
    const connAfter = proxySendFail.connections[0]!
    await proxySendFail.shutdown()
    expect(await connAfter.call('echo', {})).toMatchObject({ kind: 'failed', failure: 'not-sent' })
  })

  test('mcp.sync 稳定引用、generation 变更替换连接、移除清空工具令旧闭包零 IPC 拒发', async () => {
    const pair = makeMemoryLinkPair()
    const proxy = createProxyMcpServers({ link: pair.execLink })
    pair.managerToExec({
      t: 'mcp.sync',
      ready: true,
      servers: [{
        server: 'svc',
        transport: 'http',
        state: { status: 'available' },
        tools: [{ name: 'echo', description: 'v1', parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } }, extra: undefined } as unknown as Record<string, unknown> }],
        rejected: [],
        generation: 1,
      }],
    })
    const firstConn = proxy.connections[0]!
    const firstTool = firstConn.tools()[0]!
    const [bound] = defineMcpTools(firstConn)

    // 参数键序重排且忽略 undefined 字段时复用既有工具对象与校验器。
    pair.managerToExec({
      t: 'mcp.sync',
      ready: true,
      servers: [{
        server: 'svc',
        transport: 'http',
        state: { status: 'available' },
        tools: [{ name: 'echo', description: 'v1', parameters: { properties: { b: { type: 'number' }, a: { type: 'string' } }, type: 'object' } }],
        rejected: [],
        generation: 1,
      }],
    })
    expect(proxy.connections[0]).toBe(firstConn)
    expect(proxy.connections[0]!.tools()[0]).toBe(firstTool)

    // 仅改变 parameters（description 不变）时必须重编译并更换对象引用。
    pair.managerToExec({
      t: 'mcp.sync',
      ready: true,
      servers: [{
        server: 'svc',
        transport: 'http',
        state: { status: 'available' },
        tools: [{ name: 'echo', description: 'v1', parameters: { type: 'object', properties: { a: { type: 'boolean' } } } }],
        rejected: [],
        generation: 1,
      }],
    })
    expect(proxy.connections[0]!.tools()[0]).not.toBe(firstTool)
    const callsBefore = pair.sentToManager.length
    expect((await bound!.run({}, { signal: new AbortController().signal, onOutput: () => {} })).ok).toBe(false)
    expect(pair.sentToManager).toHaveLength(callsBefore)

    // refreshIfStale 转发 mcp.refresh；shutdown 后不再发帧。
    proxy.refreshIfStale()
    expect(pair.sentToManager.at(-1)).toEqual({ t: 'mcp.refresh' })
    const callsAfterRefresh = pair.sentToManager.length

    const secondConn = proxy.connections[0]!
    const [boundV2] = defineMcpTools(secondConn)
    pair.managerToExec({
      t: 'mcp.sync',
      ready: true,
      servers: [{
        server: 'svc',
        transport: 'http',
        state: { status: 'available' },
        tools: [{ name: 'echo', description: 'v2', parameters: { type: 'object', properties: {} } }],
        rejected: [],
        generation: 2,
      }],
    })
    expect(proxy.connections[0]).not.toBe(secondConn)
    expect(secondConn.tools()).toEqual([])
    expect((await boundV2!.run({}, { signal: new AbortController().signal, onOutput: () => {} })).ok).toBe(false)
    expect(pair.sentToManager).toHaveLength(callsAfterRefresh)

    const thirdConn = proxy.connections[0]!
    const [boundV3] = defineMcpTools(thirdConn)
    pair.managerToExec({ t: 'mcp.sync', ready: true, servers: [] })
    expect(thirdConn.tools()).toEqual([])
    expect((await boundV3!.run({}, { signal: new AbortController().signal, onOutput: () => {} })).ok).toBe(false)
    expect(pair.sentToManager).toHaveLength(callsAfterRefresh)

    await proxy.shutdown()
    const afterShutdownLen = pair.sentToManager.length
    proxy.refreshIfStale()
    expect(pair.sentToManager).toHaveLength(afterShutdownLen)
  })
})

describe('installMcpHost 权威校验、背压回退与跨执行者取消隔离', () => {
  test('拦截陈旧 generation、未知服务器、shutdown、背压重试队列与跨 Executor 取消隔离', async () => {
    const calledUrls: string[] = []
    let releaseCall!: () => void
    const callStarted = Promise.withResolvers<void>()
    const cancelledDone = Promise.withResolvers<void>()
    let cancelled = false
    const mcpFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string }
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'host', version: '1.0' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'notifications/cancelled') {
        cancelled = true
        cancelledDone.resolve()
        releaseCall?.()
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'run', inputSchema: { type: 'object', properties: {} } }] },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
      }
      if (body.method === 'tools/call') {
        calledUrls.push(url)
        callStarted.resolve()
        return new Promise<Response>((resolve) => {
          releaseCall = () => resolve(new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'done' }] },
          }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } }))
        })
      }
      return new Response(null, { status: 204 })
    }

    const tempBase = mkdtempSync(join(tmpdir(), 'magic-mcp-host-'))
    const fakeCtx = {
      options: {
        magic: { home: tempBase, base: tempBase },
        mcpFetch,
        mcpConnectTimeoutMs: 5_000,
      },
      executors: new Set<Executor>(),
      connections: { clients: new Map() },
      now: () => 1,
      mcpCatalog: [],
      probed: [],
      workerEnvironment: () => ({}),
      native: { changed: () => {} },
    } as unknown as ManagerContext

    const makeExec = (gen: number, refuseCount = 0) => {
      const sent: ManagerToExecutor[] = []
      const resultWaiters: ((msg: ManagerToExecutor) => void)[] = []
      const syncWaiters: ((msg: ManagerToExecutor) => void)[] = []
      let remainingRefusals = refuseCount
      let closed = false
      const exec = {
        gen,
        exited: false,
        run: { ended: undefined, stopping: false },
        diagnostic: () => {},
        link: {
          get closed() { return closed },
          close() { closed = true },
          send(msg: ManagerToExecutor) {
            if (msg.t === 'mcp.result' && remainingRefusals > 0) {
              remainingRefusals -= 1
              return false
            }
            sent.push(msg)
            if (msg.t === 'mcp.result') {
              const waiter = resultWaiters.shift()
              waiter?.(msg)
            } else if (msg.t === 'mcp.sync') {
              const waiter = syncWaiters.shift()
              waiter?.(msg)
            }
            return true
          },
        },
      } as unknown as Executor
      const waitResult = () => new Promise<ManagerToExecutor>((resolve) => resultWaiters.push(resolve))
      const waitSync = () => new Promise<ManagerToExecutor>((resolve) => syncWaiters.push(resolve))
      return { exec, sent, waitResult, waitSync }
    }

    const host = installMcpHost(fakeCtx, {
      servers: { svc: { url: 'https://v1.test/mcp' } },
      stamp: 's1',
      injected: true,
    }, { delayMs: 5, maxAttempts: 5, maxQueue: 2 })
    try {
      await host.ready()

      const e1 = makeExec(1, 2)
      const e2 = makeExec(2)

      // 未知服务器 + 主帧与兜底帧均背压拒发时进入重试队列并确定性补发成功。
      const missingDelivered = e1.waitResult()
      host.handleExecutorCall(e1.exec, { t: 'mcp.call', requestId: 'req-missing', server: 'missing', tool: 'run', args: {} })
      expect(e1.sent).toHaveLength(0)
      expect(await missingDelivered).toMatchObject({ t: 'mcp.result', requestId: 'req-missing', outcome: { kind: 'failed', failure: 'unreachable' } })

      // 跨 Executor 取消隔离：e2 取消与 e1 相同 requestId 在事件循环排空后仍不得中止 e1 在途调用。
      host.handleExecutorCall(e1.exec, { t: 'mcp.call', requestId: 'same-id', server: 'svc', generation: 1, tool: 'run', args: {} })
      await callStarted.promise
      host.handleExecutorCancel(e2.exec, 'same-id')
      await Promise.resolve()
      await Promise.resolve()
      expect(cancelled).toBe(false)
      host.handleExecutorCancel(e1.exec, 'same-id')
      await cancelledDone.promise
      expect(cancelled).toBe(true)

      // handleExecutorRefresh 主动向目标 Executor 回推当前快照。
      const refreshSynced = e2.waitSync()
      host.handleExecutorRefresh(e2.exec)
      expect((await refreshSynced).t).toBe('mcp.sync')

      // 配置热替换递增 generation 后，旧 generation=1 调用被服务端直接拒绝且不发往新端点
      await host.sync({ svc: { url: 'https://v2.test/mcp' } }, 's2')
      calledUrls.length = 0
      host.handleExecutorCall(e1.exec, { t: 'mcp.call', requestId: 'req-stale', server: 'svc', generation: 1, tool: 'run', args: {} })
      expect(e1.sent.at(-1)).toMatchObject({
        t: 'mcp.result',
        requestId: 'req-stale',
        outcome: { kind: 'failed', failure: 'not-sent' },
      })
      expect(calledUrls).toEqual([])

      // 停机后再发起调用立即回 not-sent，并发重入 shutdown 共享同一 Promise
      await Promise.all([host.shutdown(), host.shutdown()])
      host.handleExecutorCall(e2.exec, { t: 'mcp.call', requestId: 'req-down', server: 'svc', generation: 2, tool: 'run', args: {} })
      expect(e2.sent.at(-1)).toMatchObject({
        t: 'mcp.result',
        requestId: 'req-down',
        outcome: { kind: 'failed', failure: 'not-sent' },
      })
    } finally {
      await host.shutdown()
      rmSync(tempBase, { recursive: true, force: true })
    }
  })

  test('背压重试达上限与队列溢出触发 escalateStop/link.close；dirtySyncAttempts 单调递增不重置并记诊断；排队 sync 不错标旧代次', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'magic-mcp-backlog-'))
    const holdBarClose = Promise.withResolvers<void>()
    const barCloseStarted = Promise.withResolvers<void>()
    const diagnostics: string[] = []
    const escalated: Executor[] = []
    const mcpFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'DELETE') {
        if (url.includes('bar.test')) {
          barCloseStarted.resolve()
          await holdBarClose.promise
        }
        return new Response(null, { status: 204 })
      }
      if (method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string }
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'host', version: '1.0' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 't1', inputSchema: { type: 'object', properties: {} } }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: url }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const fakeCtx = {
      options: {
        magic: { home: tempBase, base: tempBase },
        mcpFetch,
        mcpConnectTimeoutMs: 5_000,
      },
      executors: new Set<Executor>(),
      connections: { clients: new Map() },
      now: () => 1,
      mcpCatalog: [],
      probed: [],
      workerEnvironment: () => ({}),
      native: { changed: () => {} },
      runStops: {
        escalateStop: async (executor: Executor) => {
          escalated.push(executor)
        },
      },
    } as unknown as ManagerContext

    const makeBlockedExec = (gen: number, opts?: { readonly blockSync?: boolean; readonly blockResult?: boolean }) => {
      const sent: ManagerToExecutor[] = []
      const closedDone = Promise.withResolvers<void>()
      let closed = false
      const exec = {
        gen,
        exited: false,
        run: { ended: undefined, stopping: false, reclaimNote: undefined as string | undefined },
        diagnostic: (_level: string, event: string) => { diagnostics.push(event) },
        link: {
          get closed() { return closed },
          close() {
            closed = true
            closedDone.resolve()
          },
          send(msg: ManagerToExecutor) {
            if (msg.t === 'mcp.sync' && opts?.blockSync) return false
            if (msg.t === 'mcp.result' && opts?.blockResult) return false
            sent.push(msg)
            return true
          },
        },
      } as unknown as Executor
      return { exec, sent, closedDone }
    }

    const host = installMcpHost(fakeCtx, {
      servers: {
        foo: { url: 'https://foo1.test/mcp' },
        bar: { url: 'https://bar.test/mcp' },
      },
      stamp: 's1',
      injected: true,
    }, { delayMs: 5, maxAttempts: 3, maxQueue: 2 })
    try {
      await host.ready()

      // 1) 排队 sync(foo: foo2) 期间 pushSnapshotTo 不得将旧 foo1 连接错标为新代次，且拒发旧调用。
      const observer = makeBlockedExec(10)
      host.pushSnapshotTo(observer.exec)
      const initialFooSnap = (observer.sent.at(-1) as Extract<ManagerToExecutor, { t: 'mcp.sync' }>).servers.find((s) => s.server === 'foo')!
      const fooGen1 = initialFooSnap.generation!

      const syncBarRemove = host.sync({ foo: { url: 'https://foo1.test/mcp' } }, 's2')
      await barCloseStarted.promise
      const syncFooUpdate = host.sync({ foo: { url: 'https://foo2.test/mcp' } }, 's3')

      host.pushSnapshotTo(observer.exec)
      const midFooSnap = (observer.sent.at(-1) as Extract<ManagerToExecutor, { t: 'mcp.sync' }>).servers.find((s) => s.server === 'foo')!
      expect(midFooSnap.generation).toBe(fooGen1)
      host.handleExecutorCall(observer.exec, { t: 'mcp.call', requestId: 'stale-mid', server: 'foo', generation: fooGen1, tool: 't1', args: {} })
      expect(observer.sent.at(-1)).toMatchObject({ t: 'mcp.result', requestId: 'stale-mid', outcome: { kind: 'failed', failure: 'not-sent' } })

      holdBarClose.resolve()
      await Promise.all([syncBarRemove, syncFooUpdate])
      host.pushSnapshotTo(observer.exec)
      const finalFooSnap = (observer.sent.at(-1) as Extract<ManagerToExecutor, { t: 'mcp.sync' }>).servers.find((s) => s.server === 'foo')!
      expect(finalFooSnap.generation).toBeGreaterThan(fooGen1)

      // 2) dirtySyncAttempts 达上限记录 mcp.sync.deferred + mcp.sync.dropped，且不关闭健康 link。
      const syncBlocked = makeBlockedExec(11, { blockSync: true })
      fakeCtx.executors.add(syncBlocked.exec)
      host.pushSnapshotTo(syncBlocked.exec)
      host.pushSnapshotTo(syncBlocked.exec)
      host.pushSnapshotTo(syncBlocked.exec)
      expect(diagnostics).toContain('mcp.sync.deferred')
      expect(diagnostics).toContain('mcp.sync.dropped')
      expect(syncBlocked.exec.link.closed).toBe(false)
      fakeCtx.executors.delete(syncBlocked.exec)

      // 3) pendingFallbacks 达 maxAttempts 触发 escalateStop + link.close。
      const retryExhaust = makeBlockedExec(12, { blockResult: true })
      host.handleExecutorCall(retryExhaust.exec, { t: 'mcp.call', requestId: 'exhaust', server: 'missing', tool: 'run', args: {} })
      await retryExhaust.closedDone.promise
      expect(retryExhaust.exec.link.closed).toBe(true)
      expect(escalated).toContain(retryExhaust.exec)

      // 4) pendingFallbacks 达 maxQueue（第 3 条入队溢出）立即触发 escalateStop + link.close。
      const queueFull = makeBlockedExec(13, { blockResult: true })
      host.handleExecutorCall(queueFull.exec, { t: 'mcp.call', requestId: 'q1', server: 'missing', tool: 'run', args: {} })
      host.handleExecutorCall(queueFull.exec, { t: 'mcp.call', requestId: 'q2', server: 'missing', tool: 'run', args: {} })
      host.handleExecutorCall(queueFull.exec, { t: 'mcp.call', requestId: 'q3', server: 'missing', tool: 'run', args: {} })
      expect(queueFull.exec.link.closed).toBe(true)
      expect(escalated).toContain(queueFull.exec)
    } finally {
      holdBarClose.resolve()
      await host.shutdown()
      rmSync(tempBase, { recursive: true, force: true })
    }
  })

  test('空配置启动后连续 sync(A)→sync(B) 不得在 B 建连完成前提前广播 ready:true', async () => {
    const holdB = Promise.withResolvers<void>()
    const bStarted = Promise.withResolvers<void>()
    const mcpFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string }
      if (body.method === 'initialize') {
        if (url.includes('b.test')) {
          bStarted.resolve()
          await holdB.promise
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'host', version: '1.0' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(null, { status: 204 })
    }

    const sent: ManagerToExecutor[] = []
    const exec = {
      gen: 1,
      exited: false,
      run: { ended: undefined, stopping: false },
      link: {
        closed: false,
        close() {},
        send(msg: ManagerToExecutor) {
          sent.push(msg)
          return true
        },
      },
    } as unknown as Executor
    const emptyBase = mkdtempSync(join(tmpdir(), 'magic-mcp-empty-'))
    const fakeCtx = {
      options: {
        magic: { home: emptyBase, base: emptyBase },
        mcpFetch,
        mcpConnectTimeoutMs: 5_000,
      },
      executors: new Set<Executor>([exec]),
      connections: { clients: new Map() },
      now: () => 1,
      mcpCatalog: [],
      probed: [],
      workerEnvironment: () => ({}),
      native: { changed: () => {} },
    } as unknown as ManagerContext

    const host = installMcpHost(fakeCtx, { servers: {}, stamp: null, injected: true })
    try {
      const syncA = host.sync({ a: { url: 'https://a.test/mcp' } }, 's1')
      const syncB = host.sync({ b: { url: 'https://b.test/mcp' } }, 's2')
      await bStarted.promise
      await syncA
      expect(sent.filter((m) => m.t === 'mcp.sync' && m.ready)).toEqual([])
      holdB.resolve()
      await syncB
      expect(sent.at(-1)).toMatchObject({ t: 'mcp.sync', ready: true })
    } finally {
      holdB.resolve()
      await host.shutdown()
      rmSync(emptyBase, { recursive: true, force: true })
    }
  })
})
