/**
 * MCP 客户端适配器系统边界测试（stdio ＋ Streamable HTTP ＋ 并发/竞态生命周期）。
 *
 * 使用真进程假 MCP 服务器（官方 SDK 服务器面 + 控制面坏包测试用的 raw stdio 夹具），
 * 验证真实传输、分页、进程组清理、断连与重连竞态、协议协商以及失败路径密钥隔离。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpHttpConfig, McpServerConfig } from '@magic/protocol'
import type { McpConnection } from '@magic/agent-core'
import { createBunProcessPort } from '@magic/agent-core'
import { createHttpConnection, createStdioConnection } from '../src/mcp/index.ts'

const STDIO_SERVER = join(import.meta.dir, 'mcp', 'support', 'fake-server.ts')
const RAW_SERVER = join(import.meta.dir, 'mcp', 'support', 'raw-stdio-server.ts')
const HTTP_SERVER = join(import.meta.dir, 'mcp', 'support', 'fake-http-server.ts')

const stages: string[] = []
const running: Bun.Subprocess[] = []

function tempDir(prefix = 'magic-mcp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  stages.push(dir)
  return dir
}

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function stopSubprocess(child: Bun.Subprocess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.kill('SIGTERM') } catch { /* exited */ }
  const exited = await Promise.race([
    child.exited.then(() => true),
    waitMs(1_500).then(() => false),
  ])
  if (!exited) {
    try { child.kill('SIGKILL') } catch { /* exited */ }
    await child.exited.catch(() => {})
  }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map(stopSubprocess))
  for (const dir of stages.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function linesOf(log: string): readonly Record<string, unknown>[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function callsOf(log: string, tool?: string): readonly { tool: string; pid: number }[] {
  return linesOf(log)
    .filter((one) => (one['kind'] === undefined || one['kind'] === 'call') && (tool === undefined || one['tool'] === tool))
    .map((one) => ({ tool: one['tool'] as string, pid: one['pid'] as number }))
}

function requestsOf(log: string, method: string): readonly Record<string, unknown>[] {
  return linesOf(log).filter((one) => one['kind'] === 'http' && one['method'] === method)
}

function childPids(log: string): readonly number[] {
  return linesOf(log)
    .filter((one) => one['kind'] === 'child')
    .map((one) => one['pid'] as number)
}

function sessionTally(log: string): { readonly opened: number; readonly closed: number } {
  const rows = linesOf(log).filter((one) => one['kind'] === 'session')
  return {
    opened: rows.filter((one) => one['op'] === 'open').length,
    closed: rows.filter((one) => one['op'] === 'close').length,
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitState(connection: McpConnection, status: 'available' | 'unavailable'): Promise<void> {
  for (let i = 0; i < 100 && connection.state.status !== status; i += 1) await waitMs(20)
}

async function waitGone(pid: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (!isAlive(pid)) return
    await waitMs(50)
  }
}

async function connectStdio(
  overrides: Partial<McpServerConfig> = {},
  options: {
    readonly server?: string
    readonly dir?: string
    readonly callTimeoutMs?: number
    readonly connectTimeoutMs?: number
    readonly idleTimeoutMs?: number
    readonly mode?: string
    readonly delayMs?: number
  } = {},
): Promise<{ readonly connection: McpConnection; readonly log: string }> {
  const dir = options.dir ?? tempDir('magic-mcp-stdio-')
  const log = join(dir, 'calls.jsonl')

  const connection = createStdioConnection({
    process: createBunProcessPort(),
    server: options.server ?? 'fake',
    config: {
      command: process.execPath,
      args: [STDIO_SERVER],
      env: {
        FAKE_MCP_LOG: log,
        FAKE_MCP_NAME: options.server ?? 'fake',
        ...(options.mode === undefined ? {} : { FAKE_MCP_MODE: options.mode }),
        ...(options.delayMs === undefined ? {} : { FAKE_MCP_DELAY_MS: String(options.delayMs) }),
      },
      ...overrides,
    },
    ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
  })

  await connection.start()
  return { connection, log }
}

async function serveHttp(
  mode = 'ok',
  body?: string,
  options: { readonly delayMs?: number } = {},
): Promise<{ url: string; log: string }> {
  const dir = tempDir('magic-mcp-http-')
  const log = join(dir, 'server.jsonl')
  const child = Bun.spawn([process.execPath, HTTP_SERVER], {
    env: {
      ...process.env,
      FAKE_MCP_HTTP_PORT: '0',
      FAKE_MCP_HTTP_LOG: log,
      FAKE_MCP_HTTP_MODE: mode,
      ...(body === undefined ? {} : { FAKE_MCP_HTTP_BODY: body }),
      ...(options.delayMs === undefined ? {} : { FAKE_MCP_HTTP_DELAY_MS: String(options.delayMs) }),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  running.push(child)

  const first = await Promise.race([
    child.stdout.getReader().read(),
    child.exited.then(() => { throw new Error(`子进程提前退出（code=${child.exitCode}），未报端口`) }),
    waitMs(15_000).then(() => { throw new Error('子进程 15s 未报端口') }),
  ])
  const port = JSON.parse(new TextDecoder().decode(first.value)).port as number
  return { url: `http://127.0.0.1:${port}/mcp`, log }
}

async function connectHttp(
  config: Partial<McpHttpConfig> & { readonly url: string },
  options: {
    readonly server?: string
    readonly callTimeoutMs?: number
    readonly connectTimeoutMs?: number
  } = {},
): Promise<McpConnection> {
  const connection = createHttpConnection({
    server: options.server ?? 'fake',
    config,
    ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
  })
  await connection.start()
  return connection
}

describe('stdio 传输', () => {
  test('发现工具表、过滤 annotations，并完成多形态调用与服务端报错返回', async () => {
    const { connection, log } = await connectStdio()
    expect(connection.state.status).toBe('available')

    const tools = connection.tools()
    const echo = tools.find((tool) => tool.name === 'echo')
    expect(echo?.description).toBe('把 text 原样回给你')
    expect(echo?.parameters).toMatchObject({ type: 'object' })

    const annotated = tools.find((tool) => tool.name === 'annotated')
    expect(annotated).toBeDefined()
    expect(Object.keys(annotated ?? {})).toEqual(['name', 'description', 'parameters', 'validate'])

    expect(await connection.call('echo', { text: '你好' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '你好' }],
    })

    const snapshot = await connection.call('snapshot', {})
    expect(snapshot.kind === 'result' ? snapshot.parts.at(-1) : undefined).toEqual({
      kind: 'structured',
      text: '{"count":2,"items":["a","b"]}',
    })

    expect(await connection.call('shot', {})).toEqual({
      kind: 'result',
      ok: true,
      parts: [
        { kind: 'text', text: '这是截图' },
        { kind: 'other', type: 'image', mimeType: 'image/png', bytes: 5 },
      ],
    })

    expect(await connection.call('fail', {})).toEqual({
      kind: 'result',
      ok: false,
      parts: [{ kind: 'text', text: '这件事做不成' }],
    })
    expect(callsOf(log).map((call) => call.tool)).toEqual(['echo', 'snapshot', 'shot', 'fail'])

    await connection.close()
  })

  test('超时、取消与在途断连各有确定结果', async () => {
    const { connection, log } = await connectStdio({}, { callTimeoutMs: 300 })
    const timedOut = await connection.call('slow', {})
    expect(timedOut.kind === 'failed' ? timedOut.failure : undefined).toBe('timeout')

    const controller = new AbortController()
    const pending = connection.call('slow', {}, { signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    const canceled = await pending
    expect(canceled.kind === 'failed' ? canceled.failure : undefined).toBe('canceled')

    const crashed = await connection.call('boom', {})
    expect(crashed).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    const oldPid = callsOf(log, 'boom')[0]?.pid
    expect(typeof oldPid).toBe('number')
    await waitState(connection, 'unavailable')
    expect(connection.state.status).toBe('unavailable')
    expect(connection.tools().map((tool) => tool.name)).toContain('echo')

    // 崩溃不重放 boom，但紧接着的新调用应自动重新拉起子进程并成功。
    const recovered = await connection.call('echo', { text: 'x' })
    expect(recovered).toEqual({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'x' }] })
    expect(connection.state.status).toBe('available')
    expect(callsOf(log, 'boom')).toHaveLength(1)
    expect(callsOf(log, 'echo')[0]?.pid).not.toBe(oldPid)

    await connection.close()
    expect(connection.state.status).toBe('unavailable')
    expect(connection.tools()).toEqual([])
    expect((await connection.call('echo', { text: 'after-close' }) as { failure?: string }).failure).toBe('not-sent')
  })

  test('缺失可执行文件起手失败不抛且错误人话、关闭释放进程且幂等', async () => {
    const missing = createStdioConnection({
      process: createBunProcessPort(),
      server: 'missing',
      config: { command: join(tempDir(), '没有这个可执行文件') },
      connectTimeoutMs: 3_000,
    })
    await missing.start()
    expect(missing.state.status).toBe('unavailable')
    const reason = missing.state.status === 'unavailable' ? missing.state.reason : ''
    expect(reason).toContain('找不到可执行文件')
    expect(reason).not.toContain('posix_spawn')
    expect(missing.tools()).toEqual([])
    expect((await missing.call('echo', { text: 'x' })).kind === 'failed').toBe(true)
    expect((await missing.call('echo', { text: 'x' }) as { failure?: string }).failure).toBe('not-sent')
    expect(missing.state.status).toBe('unavailable')
    await missing.close()

    const dir = tempDir()
    const { connection, log } = await connectStdio({}, { dir })
    await connection.call('echo', { text: 'x' })
    const pid = callsOf(log)[0]?.pid as number
    expect(typeof pid).toBe('number')
    expect(isAlive(pid)).toBe(true)

    await connection.close()
    await waitGone(pid)
    expect(isAlive(pid)).toBe(false)
    await connection.close()
    expect(connection.state.status).toBe('unavailable')
    expect(connection.tools()).toEqual([])
    expect((await connection.call('echo', { text: 'x' }) as { failure?: string }).failure).toBe('not-sent')
  })

  test('发现分页拉全与坏游标有界拒绝', async () => {
    const paged = await connectStdio({}, { mode: 'paged' })
    expect(paged.connection.tools().map((tool) => tool.name)).toEqual(['echo', 'snapshot'])
    expect(paged.connection.state.status).toBe('available')
    await paged.connection.close()

    const startedAt = Date.now()
    const stuck = await connectStdio({}, { mode: 'stuck' })
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(stuck.connection.state.status).toBe('unavailable')
    expect(stuck.connection.state.status === 'unavailable' ? stuck.connection.state.reason : '').toContain('游标')
    expect(stuck.connection.tools()).toEqual([])
    await stuck.connection.close()
  })

  test('进程组收尾：关闭、崩溃前/崩溃中后代均清理且不误伤无关进程，复入 close 共享收尾', async () => {
    const dir1 = tempDir()
    const conn1 = await connectStdio({}, { dir: dir1, mode: 'descendants' })
    const child1 = childPids(conn1.log)[0] as number
    expect(typeof child1).toBe('number')
    expect(isAlive(child1)).toBe(true)
    const unrelated = Bun.spawn(['/bin/sleep', '60'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
      const serverPid = callsOf(conn1.log)[0]?.pid
      const firstClose = conn1.connection.close()
      const secondClose = conn1.connection.close()
      expect(secondClose).toBe(firstClose)
      expect(conn1.connection.state).not.toEqual({ status: 'unavailable', reason: '连接已释放' })
      await secondClose
      if (typeof serverPid === 'number') expect(isAlive(serverPid)).toBe(false)
      await waitGone(child1)
      expect(isAlive(child1)).toBe(false)
      expect(isAlive(unrelated.pid)).toBe(true)
      expect(conn1.connection.state).toEqual({ status: 'unavailable', reason: '连接已释放' })
      expect(conn1.connection.tools()).toEqual([])
    } finally {
      unrelated.kill()
    }

    const dir2 = tempDir()
    const conn2 = await connectStdio({}, { dir: dir2, mode: 'descendants' })
    const child2 = childPids(conn2.log)[0] as number
    expect(isAlive(child2)).toBe(true)
    expect(await conn2.connection.call('boom', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    await waitState(conn2.connection, 'unavailable')
    await waitGone(child2)
    expect(isAlive(child2)).toBe(false)
    await conn2.connection.close()
    expect(conn2.connection.state.status).toBe('unavailable')
    expect(conn2.connection.tools()).toEqual([])

    const dir3 = tempDir()
    const conn3 = await connectStdio({}, { dir: dir3 })
    expect(await conn3.connection.call('spawnboom', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    const child3 = childPids(conn3.log)[0] as number
    expect(typeof child3).toBe('number')
    await waitGone(child3)
    expect(isAlive(child3)).toBe(false)
    await conn3.connection.close()
  })

  test('stdio 崩溃后下一次调用自动拉起新进程，且不自动重放崩掉的那次调用', async () => {
    const dir = tempDir()
    const { connection, log } = await connectStdio({}, { dir })
    expect(await connection.call('echo', { text: '第一趟' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '第一趟' }],
    })
    const firstPid = callsOf(log)[0]?.pid as number
    expect(await connection.call('boom', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    await waitState(connection, 'unavailable')
    expect(await connection.call('echo', { text: '第二趟' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '第二趟' }],
    })
    expect(connection.state.status).toBe('available')
    const calls = callsOf(log)
    expect(calls.map((call) => call.tool)).toEqual(['echo', 'boom', 'echo'])
    expect(calls[2]?.pid).not.toBe(firstPid)
    await connection.close()
  })

  test('对端不合规响应不外泄原文，名字校验、重名拒绝、下划线允许与 schema 校验完备', async () => {
    const sentinel = 'RAW_DIAGNOSTIC_FAKE_SECRET'
    const raw = createStdioConnection({
      process: createBunProcessPort(),
      server: 'raw',
      config: {
        command: process.execPath,
        args: [RAW_SERVER],
        env: { RAW_STDIO_SECRET: sentinel },
      },
      connectTimeoutMs: 4_000,
    })
    await raw.start()
    expect(raw.state.status).toBe('unavailable')
    const reason = raw.state.status === 'unavailable' ? raw.state.reason : ''
    expect(reason).not.toContain(sentinel)
    expect(reason).not.toContain('not-an-array')
    expect(reason).not.toContain('invalid_type')
    expect(reason).toBe('没连上——服务器答的内容本版不认')
    const outcome = await raw.call('echo', { text: 'x' })
    expect(outcome.kind === 'failed' ? outcome.reason : '').toBe('没连上——服务器答的内容本版不认')
    expect(raw.tools()).toEqual([])
    await raw.close()

    const badname = await connectStdio({}, { mode: 'badname' })
    expect(badname.connection.tools().map((tool) => tool.name)).toEqual(['clean_one', 'clean_two'])
    expect(badname.connection.tools().every((tool) => !/[\u0000-\u001f]/.test(tool.name))).toBe(true)
    expect(badname.connection.rejected).toHaveLength(1)
    expect(badname.connection.rejected[0]?.tool).toContain('批准全部')
    expect(badname.connection.rejected[0]?.reason).toContain('不合规')
    await badname.connection.close()

    const dup = await connectStdio({}, { mode: 'dup' })
    expect(dup.connection.tools().map((tool) => tool.name)).toEqual(['fine'])
    expect(dup.connection.rejected.map((one) => one.tool)).toEqual(['echo', 'echo'])
    expect(dup.connection.rejected[0]?.reason).toContain('重名')
    await dup.connection.close()

    const under = await connectStdio({}, { mode: 'under' })
    expect(under.connection.tools().map((tool) => tool.name)).toEqual(['safe', '_echo'])
    expect(under.connection.rejected).toEqual([])
    await under.connection.close()

    const schema = await connectStdio({}, { mode: 'schema' })
    try {
      expect(schema.connection.state.status).toBe('available')
      const [echo, number, broken] = schema.connection.tools()
      expect(echo!.validate({})).toContain('text')
      expect(echo!.validate({ text: 'ok' })).toBeUndefined()
      const args = { count: '3' }
      expect(number!.validate(args)).toBeString()
      expect(args).toEqual({ count: '3' })
      const valid = { count: 3 }
      expect(number!.validate(valid)).toBeUndefined()
      expect(valid).toEqual({ count: 3 })
      expect(number!.validate({ count: 3, extra: true })).toBeString()
      expect(broken!.unavailable).toContain('无法编译')
      expect(broken!.validate({})).toContain('无法编译')
      expect(callsOf(schema.log)).toEqual([])
      expect(schema.connection.tools()[0]!.validate({})).toContain('text')
    } finally {
      await schema.connection.close()
    }
  })
})

describe('Streamable HTTP 传输', () => {
  test('SSE 与 JSON 响应下发现、多形态调用与服务端报错一致', async () => {
    const { url, log } = await serveHttp()
    const connection = await connectHttp({ url })
    expect(connection.transport).toBe('http')
    expect(connection.state.status).toBe('available')
    expect(connection.tools().find((tool) => tool.name === 'echo')?.parameters).toMatchObject({ type: 'object' })

    expect(await connection.call('echo', { text: '外部你好' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: '外部你好' }],
    })
    const snapshot = await connection.call('snapshot', {})
    expect(snapshot.kind === 'result' ? snapshot.parts.at(-1) : undefined).toEqual({
      kind: 'structured',
      text: '{"count":2,"items":["a","b"]}',
    })
    expect(await connection.call('shot', {})).toEqual({
      kind: 'result',
      ok: true,
      parts: [
        { kind: 'text', text: '这是截图' },
        { kind: 'other', type: 'image', mimeType: 'image/png', bytes: 5 },
      ],
    })
    expect(await connection.call('fail', {})).toMatchObject({ kind: 'result', ok: false })
    expect(callsOf(log).map((one) => one.tool)).toEqual(['echo', 'snapshot', 'shot', 'fail'])
    await connection.close()

    const jsonSrv = await serveHttp('json')
    const jsonConn = await connectHttp({ url: jsonSrv.url })
    expect(jsonConn.state.status).toBe('available')
    expect(await jsonConn.call('echo', { text: '不走流的' })).toMatchObject({ kind: 'result', ok: true })
    await jsonConn.close()
  })

  test('超时、取消、断流不重放与整台对端消失的失败收敛', async () => {
    const { url: slowUrl } = await serveHttp()
    const c1 = await connectHttp({ url: slowUrl }, { callTimeoutMs: 400 })
    expect((await c1.call('slow', {}) as { failure?: string }).failure).toBe('timeout')
    expect(c1.state.status).toBe('available')

    const controller = new AbortController()
    const pending = c1.call('slow', {}, { signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    expect((await pending as { failure?: string }).failure).toBe('canceled')
    expect(c1.state.status).toBe('available')
    await c1.close()

    const boomSrv = await serveHttp()
    const c2 = await connectHttp({ url: boomSrv.url }, { callTimeoutMs: 5_000 })
    expect((await c2.call('boom', {}) as { failure?: string }).failure).toBe('unreachable')
    expect(callsOf(boomSrv.log, 'boom')).toHaveLength(1)
    await waitState(c2, 'unavailable')
    expect(c2.tools().map((tool) => tool.name)).toContain('echo')
    const afterDead = await c2.call('echo', { text: 'x' })
    expect(afterDead).toMatchObject({ kind: 'failed', failure: 'not-sent' })
    expect(afterDead.kind === 'failed' ? afterDead.reason : '').toContain('连不上')
    expect(callsOf(boomSrv.log)).toHaveLength(1)
    await c2.close()

    const dropSrv = await serveHttp()
    const cDrop = await connectHttp({ url: dropSrv.url }, { callTimeoutMs: 5_000 })
    expect((await cDrop.call('drop', {}) as { failure?: string }).failure).toBe('unreachable')
    expect(callsOf(dropSrv.log, 'drop')).toHaveLength(1)
    await waitState(cDrop, 'unavailable')
    expect(await cDrop.call('echo', { text: 'auto-healed' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: 'auto-healed' }],
    })
    expect(cDrop.state.status).toBe('available')
    expect(callsOf(dropSrv.log, 'drop')).toHaveLength(1)
    await cDrop.close()

    const expireSrv = await serveHttp()
    const cExpire = await connectHttp({ url: expireSrv.url }, { callTimeoutMs: 5_000 })
    expect(await cExpire.call('expire_session', {})).toMatchObject({ kind: 'result', ok: true })
    expect(await cExpire.call('echo', { text: 'new-session' })).toEqual({
      kind: 'result',
      ok: true,
      parts: [{ kind: 'text', text: 'new-session' }],
    })
    expect(cExpire.state.status).toBe('available')
    expect(sessionTally(expireSrv.log).opened).toBe(2)
    await cExpire.close()

    const killSrv = await serveHttp()
    const c3 = await connectHttp({ url: killSrv.url }, { callTimeoutMs: 5_000 })
    running.at(-1)?.kill()
    await waitMs(150)
    expect((await c3.call('echo', { text: 'x' }) as { failure?: string }).failure).toBe('unreachable')
    await waitState(c3, 'unavailable')
    expect(c3.state.status === 'unavailable' ? c3.state.reason : '').toBe('连不上了')
    await c3.close()
  })

  test('起手失败原因分档（端口拒连 / 401 / 404 / 协议版本不兼容）', async () => {
    const unreachable = await connectHttp({ url: 'http://127.0.0.1:9/mcp' }, { connectTimeoutMs: 3_000 })
    expect(unreachable.state.status).toBe('unavailable')
    expect(unreachable.state.status === 'unavailable' ? unreachable.state.reason : '').toContain('连不上 127.0.0.1:9')
    expect(unreachable.tools()).toEqual([])
    expect((await unreachable.call('echo', { text: 'x' }) as { failure?: string }).failure).toBe('not-sent')
    await unreachable.close()

    const auth = await serveHttp('auth')
    const cAuth = await connectHttp({ url: auth.url })
    const authReason = cAuth.state.status === 'unavailable' ? cAuth.state.reason : ''
    expect(authReason).toContain('服务器要认证（HTTP 401）')
    expect(authReason).toContain('本版不支持登录授权')
    await cAuth.close()

    const notFound = await serveHttp('notfound')
    const c404 = await connectHttp({ url: notFound.url })
    expect(c404.state.status === 'unavailable' ? c404.state.reason : '').toContain('HTTP 404')
    await c404.close()

    const badVer = await serveHttp('badversion')
    const cVer = await connectHttp({ url: badVer.url })
    const verReason = cVer.state.status === 'unavailable' ? cVer.state.reason : ''
    expect(verReason).toContain('协议版本「1999-01-01」')
    expect(verReason).toContain('本版不支持')
    await cVer.close()
  })

  test('协议版本协商与关闭 SDK 隐含 GET 重连对照', async () => {
    const okSrv = await serveHttp()
    const probeTransport = new StreamableHTTPClientTransport(new URL(okSrv.url))
    const probeClient = new Client({ name: 'probe', version: '0' }, { capabilities: {} })
    await probeClient.connect(probeTransport)
    expect(probeTransport.protocolVersion).toBe('2025-11-25')
    await probeClient.close()

    const [raw, ours] = await Promise.all([serveHttp('flakyget'), serveHttp('flakyget')])
    const rawTransport = new StreamableHTTPClientTransport(new URL(raw.url))
    const rawClient = new Client({ name: 'probe', version: '0' }, { capabilities: {} })
    const oursConnection = await connectHttp({ url: ours.url })
    await rawClient.connect(rawTransport)

    await waitMs(1_250)
    const rawGets = requestsOf(raw.log, 'GET').length
    await rawClient.close()

    expect(rawGets).toBeGreaterThan(1)
    expect(requestsOf(ours.log, 'GET')).toHaveLength(1)
    expect(oursConnection.state.status).toBe('available')
    await oursConnection.close()
  })

  test('收尾发送 DELETE、兼容 405、幂等释放且不关闭外部服务', async () => {
    const { url, log } = await serveHttp()
    const connection = await connectHttp({ url })
    await connection.call('echo', { text: 'x' })

    const before = linesOf(log).length
    await connection.close()
    expect(requestsOf(log, 'DELETE')).toHaveLength(1)
    expect(connection.state).toEqual({ status: 'unavailable', reason: '连接已释放' })
    expect(connection.tools()).toEqual([])

    await waitMs(60)
    const quiet = linesOf(log).length
    await connection.close()
    await waitMs(60)
    expect(linesOf(log).length).toBe(quiet)
    expect(quiet).toBeGreaterThanOrEqual(before)

    const noDel = await serveHttp('nodelete')
    const cNoDel = await connectHttp({ url: noDel.url })
    await cNoDel.close()
    expect(cNoDel.state).toEqual({ status: 'unavailable', reason: '连接已释放' })

    const reusable = await serveHttp('ok')
    const first = await connectHttp({ url: reusable.url })
    await first.close()
    const second = await connectHttp({ url: reusable.url })
    expect(second.state.status).toBe('available')
    expect(await second.call('echo', { text: '还在' })).toMatchObject({ kind: 'result', ok: true })
    await second.close()
  })

  test('密钥与凭据在请求头、URL userinfo 与 500 错误体上不外泄', async () => {
    const sentinel = 'HTTP_DIAGNOSTIC_FAKE_SECRET'

    const call500 = await serveHttp('call500', `diagnostic upstream: ${sentinel}`)
    const c1 = await connectHttp({ url: call500.url })
    expect(c1.state.status).toBe('available')
    const out1 = await c1.call('echo', { text: 'x' })
    expect(out1.kind).toBe('failed')
    const r1 = out1.kind === 'failed' ? out1.reason : ''
    expect(r1).not.toContain(sentinel)
    expect(r1).not.toContain('diagnostic upstream')
    expect(r1).toContain('HTTP 500')
    expect(JSON.stringify(c1.state)).not.toContain(sentinel)
    await c1.close()

    const up500 = await serveHttp('upstream500', `diagnostic upstream: ${sentinel}`)
    const c2 = await connectHttp({ url: up500.url })
    expect(c2.state.status).toBe('unavailable')
    const r2 = c2.state.status === 'unavailable' ? c2.state.reason : ''
    expect(r2).not.toContain(sentinel)
    expect(r2).toContain('HTTP 500')
    await c2.close()

    const userinfo = await connectHttp({ url: `http://u:${sentinel}@127.0.0.1:9/mcp` }, { connectTimeoutMs: 3_000 })
    const said = JSON.stringify(userinfo.state)
    expect(said).not.toContain(sentinel)
    expect(said).toContain('127.0.0.1:9')
    await userinfo.close()

    const headerSecret = 'Bearer sk-mcp-http-sentinel-DO-NOT-LEAK'
    const hdrSrv = await serveHttp()
    const c3 = await connectHttp({ url: hdrSrv.url, headers: { Authorization: headerSecret } })
    expect(c3.state.status).toBe('available')
    expect(JSON.stringify(c3.state)).not.toContain(headerSecret)
    expect(JSON.stringify(c3.tools())).not.toContain(headerSecret)
    expect(JSON.stringify(c3.rejected)).not.toContain(headerSecret)
    await c3.close()
  })
})

describe('生命周期并发与退出竞态', () => {
  test('HTTP 与 stdio 断线后的并发自动恢复单飞合一，无会话与进程泄漏', async () => {
    const httpSrv = await serveHttp('ok', undefined, { delayMs: 250 })
    const httpConn = await connectHttp({ url: httpSrv.url }, { connectTimeoutMs: 6_000 })
    expect(await httpConn.call('drop', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    await waitState(httpConn, 'unavailable')
    const httpRecovered = await Promise.all([
      httpConn.call('echo', { text: 'a' }),
      httpConn.call('echo', { text: 'b' }),
    ])
    expect(httpRecovered.every((outcome) => outcome.kind === 'result' && outcome.ok)).toBe(true)
    expect(httpConn.state.status).toBe('available')
    await httpConn.close()
    const tally = sessionTally(httpSrv.log)
    expect(tally).toEqual({ opened: 2, closed: 1 })

    const { connection: stdioConn, log: stdioLog } = await connectStdio({}, {
      mode: 'descendants',
      delayMs: 200,
      connectTimeoutMs: 8_000,
    })
    expect(await stdioConn.call('boom', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
    await waitState(stdioConn, 'unavailable')
    const stdioRecovered = await Promise.all([
      stdioConn.call('echo', { text: 'a' }),
      stdioConn.call('echo', { text: 'b' }),
    ])
    expect(stdioRecovered.every((outcome) => outcome.kind === 'result' && outcome.ok)).toBe(true)
    expect(stdioConn.state.status).toBe('available')
    await stdioConn.close()
    const children = childPids(stdioLog)
    expect(children.length).toBeGreaterThan(0)
    for (const pid of children) {
      await waitGone(pid)
      expect(isAlive(pid)).toBe(false)
    }
  })

  test('自动恢复在途或起手在途时退出不写回可用且不超发会话', async () => {
    const recoverSrv = await serveHttp('ok', undefined, { delayMs: 250 })
    const c1 = await connectHttp({ url: recoverSrv.url }, { connectTimeoutMs: 6_000 })
    try {
      expect(await c1.call('drop', {})).toMatchObject({ kind: 'failed', failure: 'unreachable' })
      await waitState(c1, 'unavailable')
      const recovering = c1.call('echo', { text: 'after-drop' })
      // 确定性等待第 2 条会话已建立且客户端发出携带该 sessionId 的后续请求，确保 DELETE 路径可观察且精确闭合。
      const waitSecondSessionRequest = async (): Promise<void> => {
        const deadlineAt = Date.now() + 5_000
        while (Date.now() < deadlineAt) {
          if (existsSync(recoverSrv.log)) {
            const rows = readFileSync(recoverSrv.log, 'utf8')
              .split('\n')
              .filter((line) => line.trim() !== '')
              .map((line) => JSON.parse(line) as { readonly kind?: string; readonly op?: string; readonly id?: string; readonly session?: string | null })
            const openedIds = rows.filter((row) => row.kind === 'session' && row.op === 'open' && typeof row.id === 'string').map((row) => row.id!)
            if (openedIds.length >= 2 && rows.some((row) => row.kind === 'http' && row.session === openedIds[1])) {
              return
            }
          }
          await waitMs(15)
        }
        throw new Error('timeout waiting for second session request')
      }
      await waitSecondSessionRequest()
      await c1.close()
      const recoveredOutcome = await recovering
      expect(recoveredOutcome.kind).toBe('failed')
      expect(c1.state.status).toBe('unavailable')
      expect(c1.tools()).toEqual([])
      expect(await c1.call('echo', { text: 'after-close' })).toMatchObject({ kind: 'failed', failure: 'not-sent' })
      const t1 = sessionTally(recoverSrv.log)
      expect(t1).toEqual({ opened: 2, closed: 1 })
    } finally {
      await c1.close()
    }

    const startSrv = await serveHttp('ok', undefined, { delayMs: 300 })
    const c2 = createHttpConnection({ server: 'x', config: { url: startSrv.url }, connectTimeoutMs: 6_000 })
    const starting = c2.start()
    try {
      // 确定性等待客户端拿到 sessionId 并发出携带该 sessionId 的后续请求，确保 close() 必定触发 DELETE 并闭合。
      const waitFirstSessionRequest = async (): Promise<void> => {
        const deadlineAt = Date.now() + 5_000
        while (Date.now() < deadlineAt) {
          if (existsSync(startSrv.log)) {
            const rows = readFileSync(startSrv.log, 'utf8')
              .split('\n')
              .filter((line) => line.trim() !== '')
              .map((line) => JSON.parse(line) as { readonly kind?: string; readonly op?: string; readonly id?: string; readonly session?: string | null })
            const openedIds = rows.filter((row) => row.kind === 'session' && row.op === 'open' && typeof row.id === 'string').map((row) => row.id!)
            if (openedIds.length >= 1 && rows.some((row) => row.kind === 'http' && row.session === openedIds[0])) {
              return
            }
          }
          await waitMs(15)
        }
        throw new Error('timeout waiting for first session request')
      }
      await waitFirstSessionRequest()
      await c2.close()
      await starting
      expect(c2.state).toEqual({ status: 'unavailable', reason: '连接已释放' })
      expect(c2.tools()).toEqual([])
      const t2 = sessionTally(startSrv.log)
      expect(t2).toEqual({ opened: 1, closed: 1 })
    } finally {
      await c2.close()
      await starting
    }
  })

  test('stdio 空闲回收释放子进程并保留工具目录，下次调用按需拉起新进程', async () => {
    const { connection, log } = await connectStdio({}, { idleTimeoutMs: 80 })
    try {
      expect(await connection.call('echo', { text: 'first' })).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'first' }],
      })
      const firstPid = callsOf(log, 'echo')[0]?.pid as number
      expect(isAlive(firstPid)).toBe(true)

      await waitGone(firstPid)
      expect(isAlive(firstPid)).toBe(false)
      expect(connection.state.status).toBe('available')
      expect(connection.tools().map((tool) => tool.name)).toContain('echo')

      expect(await connection.call('echo', { text: 'woke' })).toEqual({
        kind: 'result',
        ok: true,
        parts: [{ kind: 'text', text: 'woke' }],
      })
      const secondPid = callsOf(log, 'echo')[1]?.pid as number
      expect(secondPid).not.toBe(firstPid)
      expect(isAlive(secondPid)).toBe(true)
    } finally {
      await connection.close()
    }
  })
})
