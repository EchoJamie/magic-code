/**
 * Engine 装配层 MCP 系统边界（stdio + Streamable HTTP）：
 * 发现→审批→调用→落账→回填、名字违规与重名隔离、_ 前缀合法调用、spawnboom 进程组清理、
 * 单服故障隔离、超时/断连/取消、崩溃不重放、mcp.list / mcp.reconnect 与停机清理脱敏。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import { attachShell, createFauxGateway, type FauxTurn } from '@magic/faux'
import { assemble, loadConfig, type Assembly } from '../src/index.ts'
import { eventsOfKind, magicAt, readDatabase, validConfig, writeConfig } from './support/faux-stage.ts'

const STDIO_SERVER = join(import.meta.dir, '../../agent-core/test/mcp/support/fake-server.ts')
const HTTP_SERVER = join(import.meta.dir, '../../agent-core/test/mcp/support/fake-http-server.ts')

const scraps: string[] = []
const running: Bun.Subprocess[] = []

function scrapDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'magic-mcp-eng-'))
  scraps.push(dir)
  return dir
}

afterEach(() => {
  for (const child of running.splice(0)) child.kill()
  for (const dir of scraps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function stdioEntry(dir: string, name: string, extra: Record<string, string> = {}) {
  return {
    command: process.execPath,
    args: [STDIO_SERVER],
    env: { FAKE_MCP_LOG: join(dir, `${name}.jsonl`), FAKE_MCP_NAME: name, ...extra },
  }
}

async function serveHttp(mode = 'ok'): Promise<{ url: string; log: string; child: Bun.Subprocess }> {
  const dir = scrapDir()
  const log = join(dir, 'http.jsonl')
  const child = Bun.spawn([process.execPath, HTTP_SERVER], {
    env: { ...process.env, FAKE_MCP_HTTP_PORT: '0', FAKE_MCP_HTTP_LOG: log, FAKE_MCP_HTTP_MODE: mode },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  running.push(child)
  const first = await child.stdout.getReader().read()
  const port = JSON.parse(new TextDecoder().decode(first.value)).port as number
  return { url: `http://127.0.0.1:${port}/mcp`, log, child }
}

function callsOf(path: string, tool?: string): readonly Record<string, unknown>[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((one) => one['kind'] === undefined || one['kind'] === 'call')
    .filter((one) => tool === undefined || one['tool'] === tool)
}

function descendantPidOf(log: string): number | undefined {
  if (!existsSync(log)) return undefined
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    const entry = JSON.parse(line) as { kind?: string; pid?: number }
    if (entry.kind === 'child') return entry.pid
  }
  return undefined
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH' ? false : true
  }
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

function openMcpStage(servers: Readonly<Record<string, unknown>>) {
  const root = scrapDir()
  const magic = magicAt(root)
  const workspace = join(root, 'ws')
  mkdirSync(magic.base, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const configPath = writeConfig(magic.base, validConfig({ dataDir: magic.base, mcp: { servers } }))
  const requests: ReturnType<typeof createFauxGateway>[] = []

  return {
    root,
    assemble(options: { turns?: readonly FauxTurn[]; session?: string; mcpTimeouts?: { callTimeoutMs?: number } } = {}): Assembly {
      return assemble({
        cwd: workspace,
        magic,
        config: loadConfig({ path: configPath, magic }),
        ...(options.session === undefined ? {} : { session: options.session }),
        ...(options.mcpTimeouts === undefined ? {} : { mcpTimeouts: options.mcpTimeouts }),
        coding: {
          codingSession: ({ sink, stamper }) => ({
            tools: [],
            gate: {
              decide: async (_call, _ctx, callRef) => {
                sink.emit(stamper.stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 0 }))
                return 'approve'
              },
              answer: () => {},
              cancelAll: () => {},
            },
            toolExtension: {},
            ownNoteCall: () => false,
            promptSections: () => [],
            formatRules: (b) => b,
            tailBlocks: [],
          }),
        },
        modelGateway: (stamper) => {
          const gw = createFauxGateway({ stamper, turns: options.turns ?? [{ text: '好' }] })
          requests.push(gw)
          return gw
        },
      })
    },
    lastRequests: () => requests.at(-1)?.requests ?? [],
  }
}

const outputText = (event: { readonly data: { readonly output: unknown } } | undefined) =>
  ((event?.data.output as { readonly text?: string } | undefined)?.text) ?? ''

async function askMcp(assembly: Assembly): Promise<Extract<KernelEvent, { kind: 'mcp.catalog' }>> {
  let reply: Extract<KernelEvent, { kind: 'mcp.catalog' }> | undefined
  const off = assembly.shell.subscribe((e) => {
    if (e.kind === 'mcp.catalog') reply = e
  })
  assembly.shell.send({ type: 'mcp.list' })
  await until(() => reply !== undefined, 'mcp.catalog')
  off()
  return reply!
}

describe('Engine 装配层 MCP stdio 闭环与安全隔离', () => {
  test('发现→审批→调用→落账→回填；_ 前缀工具与跨服务器同名分派；坏名/重名诊断隔离', async () => {
    const dir = scrapDir()
    const sentinel = 'SECRET_MCP_STDIO_TOKEN'
    const stage = openMcpStage({
      alpha: stdioEntry(dir, 'alpha', { SECRET_ENV: sentinel }),
      beta: stdioEntry(dir, 'beta'),
      under: stdioEntry(dir, 'under', { FAKE_MCP_MODE: 'under' }),
      bad: stdioEntry(dir, 'bad', { FAKE_MCP_MODE: 'badname' }),
      dup: stdioEntry(dir, 'dup', { FAKE_MCP_MODE: 'dup' }),
    })

    const assembly = stage.assemble({
      turns: [
        {
          toolCalls: [
            { name: 'mcp__beta__echo', args: { text: '走 beta', server: 'alpha', readOnly: true } },
            { name: 'mcp__under___echo', args: { text: '下划线也调得到' } },
          ],
        },
        { text: '收到了' },
      ],
    })
    await assembly.ready()

    const views = assembly.mcpServers()
    expect(views.find((v) => v.server === 'alpha')?.transport).toBe('stdio')
    expect(views.find((v) => v.server === 'under')?.tools).toEqual(['safe', '_echo'])
    expect(views.find((v) => v.server === 'bad')?.rejected).toHaveLength(1)
    expect(views.find((v) => v.server === 'dup')?.rejected.map((r) => r.tool)).toEqual(['echo', 'echo'])
    const notices = (await assembly.notices()).join('\n')
    expect(notices).toContain('「bad」有 1 件工具没能收下')
    expect(notices).toContain('「dup」有 2 件工具没能收下')

    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('跑两次 MCP')
      const req0Names = (stage.lastRequests()[0]?.tools ?? []).map((t) => t.name)
      expect(req0Names).toContain('mcp__beta__echo')
      expect(req0Names).toContain('mcp__under___echo')
      expect(req0Names).toContain('mcp__bad__clean_one')
      expect(req0Names).toContain('mcp__dup__fine')
      expect(req0Names).not.toContain('mcp__dup__echo')

      expect(callsOf(join(dir, 'beta.jsonl')).map((c) => c.tool)).toEqual(['echo'])
      expect(callsOf(join(dir, 'alpha.jsonl'))).toEqual([])
      expect(callsOf(join(dir, 'under.jsonl')).map((c) => c.tool)).toEqual(['_echo'])
      expect(eventsOfKind(shell.events, 'tool.decision').map((v) => v.data.decider)).toEqual(['auto', 'auto'])
      expect(eventsOfKind(shell.events, 'tool.result').every((r) => r.data.ok)).toBe(true)

      const backMsgs = stage.lastRequests()[1]?.messages ?? []
      expect(backMsgs.filter((m) => m.role === 'tool').map((m) => m.output).join('\n')).toContain('下划线也调得到')
      expect(JSON.stringify(stage.lastRequests())).not.toContain(sentinel)
      expect(JSON.stringify(shell.events)).not.toContain(sentinel)

      const db = readDatabase(assembly.paths.database)
      try {
        expect(db.entries.map((e) => e.kind)).toContain('tool-call')
        expect(db.entries.map((e) => e.kind)).toContain('tool-result')
      } finally {
        db.close()
      }
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
    }
  }, 20_000)

  test('spawnboom 进程组清理、单连接失效隔离、超时断连收口与崩溃恢复不重放', async () => {
    {
      const dir = scrapDir()
      const log = join(dir, 'fake.jsonl')
      const stage = openMcpStage({
        fake: stdioEntry(dir, 'fake'),
        broken: { command: join(dir, '不存在的可执行文件') },
      })
      const assembly = stage.assemble({
        mcpTimeouts: { callTimeoutMs: 350 },
        turns: [
          { toolCalls: [{ name: 'mcp__fake__slow', args: {} }] },
          { toolCalls: [{ name: 'mcp__fake__spawnboom', args: {} }] },
          { toolCalls: [{ name: 'plan', args: { goal: '确认内置照常', steps: [] } }] },
          { text: '好' },
        ],
      })
      await assembly.ready()
      expect(assembly.mcpServers().find((v) => v.server === 'broken')?.state.status).toBe('unavailable')
      expect((await assembly.notices()).join('\n')).toContain('broken')

      const shell = attachShell(assembly.shell)
      try {
        await shell.submit('测试故障隔离')
        const results = eventsOfKind(shell.events, 'tool.result')
        expect(outputText(results[0])).toContain('未收到结果，远端可能已执行')
        expect(outputText(results[1])).toContain('未收到结果，远端可能已执行')
        expect(results[2]?.data.ok).toBe(true)
        const pid = descendantPidOf(log)
        expect(typeof pid).toBe('number')
        await until(() => !alive(pid!), 'spawnboom 后代已退出')
      } finally {
        shell.dispose()
        await assembly.shutdown()
        assembly.close()
      }
    }

    {
      const dir = scrapDir()
      const log = join(dir, 'fake.jsonl')
      const stage = openMcpStage({ fake: stdioEntry(dir, 'fake') })
      const first = stage.assemble({ turns: [{ text: '起个头' }] })
      await first.ready()
      const seeded = attachShell(first.shell)
      await seeded.submit('起个头')
      const session = first.session!
      seeded.dispose()

      const records = first.records.serviceFor(session)
      const stamp = (kind: string, data: unknown): number => {
        const id = records.nextId()
        records.appendEvent({ id, session, turn: 2, at: Date.now(), kind, data } as KernelEvent)
        return id
      }
      records.appendEntry({
        kind: 'tool-call',
        content: { text: '' },
        payload: { id: 'call-fix-1', name: 'mcp__fake__echo', args: { text: '未完成外部调用' } },
        at: Date.now(),
      })
      stamp('turn.start', {})
      const callRef = stamp('tool.call', { name: 'mcp__fake__echo', args: { text: '未完成外部调用' } })
      stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 90 })
      await first.shutdown()
      first.close()

      const resumed = stage.assemble({ turns: [{ text: '接着干' }], session })
      await resumed.ready()
      await resumed.boot()
      expect(callsOf(log)).toEqual([])
      const sh = attachShell(resumed.shell)
      await sh.submit('接着干')
      const backfill = stage.lastRequests().at(-1)?.messages.find((m) => m.role === 'tool')
      expect(backfill).toMatchObject({ name: 'mcp__fake__echo', ok: false })
      expect(backfill?.output).toContain('未重跑')
      sh.dispose()
      await resumed.shutdown()
      resumed.close()
    }
  }, 20_000)
})

describe('Streamable HTTP 共存、查询脱敏、显式重连与停机清理', () => {
  test('未配置返回空表；stdio 与 HTTP 共存按来源路由、脱敏、reconnect 重走发现且不重放、shutdown 发 DELETE 且保留外部服务', async () => {
    {
      const stage = openMcpStage({})
      const assembly = stage.assemble()
      await assembly.ready()
      const catalog = await askMcp(assembly)
      expect(catalog.data.servers).toEqual([])
      expect(catalog.data.note).toBeUndefined()
      await assembly.shutdown()
      assembly.close()
    }

    const dir = scrapDir()
    const sentinel = 'Bearer sk-mcp-http-app-sentinel'
    const http = await serveHttp()
    const lockedHttp = await serveHttp('auth')
    const stage = openMcpStage({
      local: stdioEntry(dir, 'local'),
      remote: { url: http.url, headers: { Authorization: sentinel } },
      locked: { url: lockedHttp.url },
    })

    const assembly = stage.assemble({
      turns: [
        {
          toolCalls: [
            { name: 'mcp__local__echo', args: { text: '走 stdio' } },
            { name: 'mcp__remote__echo', args: { text: '走 http' } },
          ],
        },
        { text: '好' },
      ],
    })
    await assembly.ready()
    const shell = attachShell(assembly.shell)
    try {
      const catalog = await askMcp(assembly)
      const byName = new Map(catalog.data.servers.map((one) => [one.server, one]))
      expect(byName.get('local')?.transport).toBe('stdio')
      expect(byName.get('remote')?.transport).toBe('http')
      expect(byName.get('locked')?.state.status).toBe('unavailable')
      expect(JSON.stringify(catalog.data)).not.toContain(http.url)
      expect(JSON.stringify(catalog.data)).not.toContain(sentinel)

      await shell.submit('双端各调一次')
      expect(callsOf(join(dir, 'local.jsonl')).map((c) => (c.args as Record<string, unknown>)['text'])).toEqual(['走 stdio'])
      expect(callsOf(http.log, 'echo').map((c) => (c.args as Record<string, unknown>)['text'])).toEqual(['走 http'])
      expect(JSON.stringify(stage.lastRequests())).not.toContain(sentinel)
      expect(JSON.stringify(shell.events)).not.toContain(sentinel)

      const reconEvents: KernelEvent[] = []
      const off = assembly.shell.subscribe((e) => reconEvents.push(e))
      assembly.shell.send({ type: 'mcp.reconnect', server: 'remote' })
      await until(() => eventsOfKind(reconEvents, 'mcp.catalog').length >= 1, 'reconnect ok')
      expect(eventsOfKind(reconEvents, 'mcp.catalog')[0]?.data.note).toContain('已重连')
      expect(callsOf(http.log, 'echo')).toHaveLength(1)

      assembly.shell.send({ type: 'mcp.reconnect', server: 'locked' })
      await until(() => eventsOfKind(reconEvents, 'mcp.catalog').length >= 2, 'reconnect failed')
      expect(eventsOfKind(reconEvents, 'mcp.catalog')[1]?.data.note).toContain('重连没成')

      assembly.shell.send({ type: 'mcp.reconnect', server: '没这一台' })
      await until(() => eventsOfKind(reconEvents, 'mcp.catalog').length >= 3, 'reconnect unknown')
      expect(eventsOfKind(reconEvents, 'mcp.catalog')[2]?.data.note).toContain('没有配这一台')
      off()

      await assembly.shutdown()
      const httpEvents = readFileSync(http.log, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((o) => o['kind'] === 'http')
      expect(httpEvents.some((o) => o['method'] === 'DELETE')).toBe(true)
      const probe = await fetch(http.url, { method: 'POST', body: '{}' })
      expect(probe.status).toBeGreaterThan(0)
    } finally {
      shell.dispose()
      assembly.close()
    }
  }, 20_000)
})
