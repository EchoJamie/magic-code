/**
 * Engine 装配层 MCP 系统边界（stdio + Streamable HTTP）：
 * 发现→审批→调用→落账→回填、名字违规与重名隔离、_ 前缀合法调用、spawnboom 进程组清理、
 * 单服故障隔离、超时/断连/取消、崩溃不重放、mcp.list 与停机清理脱敏。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RulesProvider } from '@magic/agent-core'
import type { ExecutorToManager, KernelEvent, ManagerToExecutor, NativeResponse } from '@magic/protocol'
import { attachShell, createFauxGateway, type FauxTurn } from '@magic/faux'
import {
  assemble,
  configStamp,
  linkOf,
  loadConfig,
  runExecutor,
  runPathsOf,
  socketHandlers,
  startManager,
  type Assembly,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
} from '../src/index.ts'
import { createProxyMcpServers } from '../src/host/mcp-proxy.ts'
import { eventsOfKind, magicAt, readDatabase, validConfig, writeConfig } from './support/faux-stage.ts'
import { connectManager, localLinks, waitUntil } from './support/runtime.ts'

const STDIO_SERVER = join(import.meta.dir, '../../agent-core/test/mcp/support/fake-server.ts')
const HTTP_SERVER = join(import.meta.dir, '../../agent-core/test/mcp/support/fake-http-server.ts')

const scraps: string[] = []
const running: Bun.Subprocess[] = []
const servers: ReturnType<typeof Bun.serve>[] = []

function scrapDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'magic-mcp-eng-'))
  scraps.push(dir)
  return dir
}

async function stopSubprocess(child: Bun.Subprocess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.kill('SIGTERM') } catch { /* exited */ }
  const exited = await Promise.race([
    child.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
  ])
  if (!exited) {
    try { child.kill('SIGKILL') } catch { /* exited */ }
    await child.exited.catch(() => {})
  }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map(stopSubprocess))
  for (const server of servers.splice(0)) server.stop(true)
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
    assemble(options: {
      turns?: readonly FauxTurn[]
      session?: string
      mcpTimeouts?: {
        connectTimeoutMs?: number
        callTimeoutMs?: number
        idleTimeoutMs?: number
        catalogTtlMs?: number
        backoffBaseMs?: number
        backoffMaxMs?: number
      }
    } = {}): Assembly {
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

describe('Streamable HTTP 共存、查询脱敏与停机清理', () => {
  test('未配置返回空表；stdio 与 HTTP 共存按来源路由、脱敏、shutdown 发 DELETE 且保留外部服务', async () => {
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

describe('配置热加载：MCP 增量同步、进程归属账清理与管理者实时投影', () => {
  test('stdio + HTTP 增量热更新：移除释放子进程与 ProcessLedger、未改动保活不断连、修改重连、并发同步去重不反超', async () => {
    const dir = scrapDir()
    const http = await serveHttp()
    const root = scrapDir()
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const dropLog = join(dir, 'drop.jsonl')
    const keepEntry = stdioEntry(dir, 'keep')
    const dropEntry = stdioEntry(dir, 'drop', { FAKE_MCP_MODE: 'descendants' })
    const addedEntry = stdioEntry(dir, 'added')
    const modifiedAddedEntry = stdioEntry(dir, 'added', { FAKE_MCP_MODE: 'under' })

    const configPath = writeConfig(
      magic.base,
      validConfig({
        dataDir: magic.base,
        mcp: {
          servers: {
            keep: keepEntry,
            drop: dropEntry,
          },
        },
      }),
    )

    const requests: ReturnType<typeof createFauxGateway>[] = []
    const assembly = assemble({
      cwd: workspace,
      magic,
      config: loadConfig({ path: configPath, magic }),
      coding: {
        codingSession: ({ sink, stamper }) => ({
          tools: [],
          gate: {
            decide: async (_call, _ctx, callRef) => {
              sink.emit(stamper.stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 0 }))
              return 'approve'
            },
          },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (b) => b,
          tailBlocks: [],
        }),
      },
      modelGateway: (stamper) => {
        const gw = createFauxGateway({
          stamper,
          turns: [
            { toolCalls: [{ name: 'mcp__keep__echo', args: { text: '首轮保活' } }] },
            { text: '首轮完成' },
            {
              toolCalls: [
                { name: 'mcp__keep__echo', args: { text: '热更后保活' } },
                { name: 'mcp__added__echo', args: { text: '新增 stdio' } },
                { name: 'mcp__remote__echo', args: { text: '新增 http' } },
              ],
            },
            { text: '次轮完成' },
            { toolCalls: [{ name: 'mcp__added___echo', args: { text: '修改后新工具' } }] },
            { text: '三轮完成' },
          ],
        })
        requests.push(gw)
        return gw
      },
    })

    await assembly.ready()
    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('首轮验证保活与记录 PID')
      const keepPidBefore = callsOf(join(dir, 'keep.jsonl'), 'echo')[0]?.['pid'] as number
      expect(typeof keepPidBefore).toBe('number')

      const dropDescendantPid = descendantPidOf(dropLog)
      expect(typeof dropDescendantPid).toBe('number')
      const ledgerBefore = assembly.ledger.list()
      expect(ledgerBefore.some((one) => one.pgid === keepPidBefore)).toBe(true)
      const dropOwned = ledgerBefore.find((one) => one.pgid !== keepPidBefore && one.kind === 'mcp')
      expect(dropOwned).toBeDefined()

      // 1) 移除 drop（含子后代）、保留 keep、新增 added(stdio) + remote(http)
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: {
            servers: {
              keep: keepEntry,
              added: addedEntry,
              remote: { url: http.url },
            },
          },
        }),
      )
      await assembly.refreshSettings()

      // drop 组长与后代均被收干净并从 ProcessLedger 摘除；keep 保持原 PID 不断开
      await until(() => !alive(dropOwned!.pgid) && !alive(dropDescendantPid!), 'removed stdio server and descendant reaped')
      expect(assembly.ledger.list().some((one) => one.pgid === dropOwned!.pgid)).toBe(false)
      expect(assembly.ledger.list().some((one) => one.pgid === keepPidBefore)).toBe(true)

      const catalogs = eventsOfKind(shell.events, 'mcp.catalog')
      expect(catalogs.at(-1)?.data.servers.map((s) => [s.server, s.state.status])).toEqual([
        ['keep', 'available'],
        ['added', 'available'],
        ['remote', 'available'],
      ])

      // 下一轮直接调用新增 stdio/http 工具，keep 仍由同一个 PID 响应
      await shell.submit('热加载后调用新增工具')
      const keepCalls = callsOf(join(dir, 'keep.jsonl'), 'echo')
      expect(keepCalls).toHaveLength(2)
      expect(keepCalls[1]?.['pid']).toBe(keepPidBefore)
      expect(callsOf(join(dir, 'added.jsonl'), 'echo')).toHaveLength(1)
      const addedOldPid = callsOf(join(dir, 'added.jsonl'), 'echo')[0]?.['pid'] as number
      expect(callsOf(http.log, 'echo')).toHaveLength(1)

      // 2) 修改 added 配置（切换 FAKE_MCP_MODE=under）→ 旧进程关闭并清账，新进程暴露 _echo
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: {
            servers: {
              keep: keepEntry,
              added: modifiedAddedEntry,
              remote: { url: http.url },
            },
          },
        }),
      )
      await assembly.refreshSettings()
      await until(() => !alive(addedOldPid), 'modified stdio old process reaped')
      expect(assembly.ledger.list().some((one) => one.pgid === addedOldPid)).toBe(false)
      expect(assembly.mcpServers().find((s) => s.server === 'added')?.tools).toEqual(['safe', '_echo'])

      await shell.submit('调用修改后的 added 工具')
      expect(callsOf(join(dir, 'added.jsonl'), '_echo')).toHaveLength(1)
      expect(callsOf(join(dir, 'added.jsonl'), '_echo')[0]?.['pid']).not.toBe(addedOldPid)

      // 3) 并发重叠 refreshSettings：慢配置被后续最终配置合并覆盖，旧配置不会反超，残留进程清零
      const slowEntry = stdioEntry(dir, 'slow', { FAKE_MCP_DELAY_MS: '600' })
      const finalEntry = stdioEntry(dir, 'final')
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: { servers: { keep: keepEntry, slow: slowEntry } },
        }),
      )
      const syncSlow = assembly.refreshSettings()
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: { servers: { keep: keepEntry, final: finalEntry } },
        }),
      )
      const syncFinal = assembly.refreshSettings()
      await Promise.all([syncSlow, syncFinal])

      expect(assembly.mcpServers().map((s) => [s.server, s.state.status])).toEqual([
        ['keep', 'available'],
        ['final', 'available'],
      ])
      // ProcessLedger 只剩 keep 与 final 两个活 stdio 进程组
      expect(assembly.ledger.list().filter((one) => one.kind === 'mcp')).toHaveLength(2)
      expect(assembly.ledger.list().some((one) => one.pgid === keepPidBefore)).toBe(true)
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
    }
  }, 25_000)

  test('Manager watchConfig 实时刷新空白窗口 /mcp、活会话 /mcp、原生投影，以及下一轮 MCP 与 rules/skills.sources（无需重启 Engine）', async () => {
    const root = scrapDir()
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    const extRulesDir = join(root, 'ext-rules')
    const extSkillsDir = join(root, 'ext-skills')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    mkdirSync(extRulesDir, { recursive: true })
    mkdirSync(join(extSkillsDir, 'hot-skill'), { recursive: true })

    const hotRuleFile = join(extRulesDir, 'hot-rule.md')
    writeFileSync(hotRuleFile, 'HOT_RULE_MANAGER_SENTINEL')
    writeFileSync(
      join(extSkillsDir, 'hot-skill/SKILL.md'),
      '---\nname: hot-skill\ndescription: hot reloaded skill\n---\nhot skill body\n',
    )

    // 本地受控模型 HTTP 端点：记录每次请求体与工具表，按轮次返回 MCP 工具调用
    const modelRequests: Record<string, unknown>[] = []
    const chunk = (delta: Record<string, unknown>, finish?: string) =>
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
    const modelServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'GET') {
          return Response.json({ data: [{ id: 'm1' }] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const messages = Array.isArray(body['messages']) ? (body['messages'] as { role?: unknown; content?: unknown }[]) : []
        const isTitle = messages.some((m) => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('根据这次编码会话'))
        const sse = (delta: Record<string, unknown>, finish: string) =>
          new Response(chunk(delta) + chunk({}, finish) + 'data: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          })
        if (isTitle) return sse({ content: '测试会话标题' }, 'stop')
        modelRequests.push(body)
        const idx = modelRequests.length - 1
        if (idx === 0) {
          return sse(
            { tool_calls: [{ index: 0, id: 'tc-1', type: 'function', function: { name: 'mcp__alpha__echo', arguments: JSON.stringify({ text: '一轮alpha' }) } }] },
            'tool_calls',
          )
        }
        if (idx === 1) return sse({ content: '一轮完成' }, 'stop')
        if (idx === 2) {
          return sse(
            { tool_calls: [{ index: 0, id: 'tc-2', type: 'function', function: { name: 'mcp__beta__echo', arguments: JSON.stringify({ text: '二轮beta' }) } }] },
            'tool_calls',
          )
        }
        return sse({ content: '二轮完成' }, 'stop')
      },
    })
    servers.push(modelServer)

    const baseConfig = (extra: Record<string, unknown> = {}) => ({
      dataDir: magic.base,
      workspaceRoots: [workspace],
      models: {
        default: { provider: 'ctrl', model: 'm1' },
        cantrip: { provider: 'ctrl', model: 'm1' },
      },
      providers: {
        ctrl: {
          protocol: 'chat-completions',
          baseURL: `http://127.0.0.1:${modelServer.port}/v1`,
          apiKey: 'local-only',
        },
      },
      ...extra,
    })

    writeFileSync(join(magic.base, 'config.json'), JSON.stringify(baseConfig({ mcp: { servers: {} } })))

    const rulesProvider: RulesProvider = {
      create: (opts) => ({
        load: async () => ({
          documents: (opts.sources ?? []).map((file) => ({
            kind: 'source' as const,
            path: file,
            name: file,
            text: readFileSync(file, 'utf8'),
            root: null,
            scope: null,
            paths: [],
          })),
          problems: [],
          truncated: false,
        }),
      }),
    }
    const launcher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        const controller = new AbortController()
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const done = Promise.resolve()
          .then(() =>
            runExecutor({
              ...request,
              link: agentLink,
              signal: controller.signal,
              coding: {
                rulesProvider,
                codingSession: ({ sink, stamper }) => ({
                  tools: [],
                  gate: {
                    decide: async (_call, _ctx, callRef) => {
                      sink.emit(stamper.stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 0 }))
                      return 'approve'
                    },
                  },
                  toolExtension: {},
                  ownNoteCall: () => false,
                  promptSections: () => [],
                  formatRules: (base, load) =>
                    load.documents.length === 0 ? base : `${base}\n\n${load.documents.map((d) => d.text).join('\n')}`,
                  tailBlocks: [],
                }),
              },
            }),
          )
          .then(
            (outcome) => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason),
            (error) => `执行实例失败：${error instanceof Error ? error.message : String(error)}`,
          )
        return {
          link,
          onExit(listener) {
            void done.then(listener)
          },
          cancel: () => controller.abort(),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      stopGraceMs: 500,
      stopKillMs: 500,
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager

    const client = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!client) throw new Error('客户端连接失败')

    const nativeLink = linkOf<NativeResponse>(
      (await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })) as never,
    )
    const nativeMessages: NativeResponse[] = []
    nativeLink.onMessage((msg) => nativeMessages.push(msg))

    const events: KernelEvent[] = []
    client.onEvent((event) => events.push(event))

    try {
      nativeLink.send({
        t: 'hello',
        role: 'observer',
        protocol: manager.identity.protocol,
        version: manager.identity.version,
        source: manager.identity.source,
        base: manager.identity.base,
      })
      await waitUntil(() => nativeMessages.some((m) => m.t === 'native.welcome'), 'native welcome')

      // ① 空白窗口初始 /mcp 为空
      client.send({ type: 'mcp.list' })
      const blankEmpty = await waitUntil(
        () => eventsOfKind(events, 'mcp.catalog').at(-1),
        'initial blank mcp.catalog',
      )
      expect(blankEmpty.data.servers).toEqual([])

      // ② 修改 config.json 新增 alpha → 空白窗口 /mcp 与原生投影实时反映 alpha 及可用状态
      const alphaDir = scrapDir()
      const alphaEntry = stdioEntry(alphaDir, 'alpha')
      events.length = 0
      writeFileSync(
        join(magic.base, 'config.json'),
        JSON.stringify(baseConfig({ mcp: { servers: { alpha: alphaEntry } } })),
      )
      await waitUntil(
        () =>
          eventsOfKind(events, 'mcp.catalog').some(
            (e) => e.data.servers.some((s) => s.server === 'alpha' && s.state.status === 'available'),
          ),
        'blank window receives hot-reloaded alpha available',
      )
      events.length = 0
      client.send({ type: 'mcp.list' })
      const blankAfterAdd = await waitUntil(
        () => eventsOfKind(events, 'mcp.catalog').at(-1),
        'blank /mcp after add',
      )
      expect(blankAfterAdd.data.servers.map((s) => [s.server, s.state.status])).toEqual([['alpha', 'available']])

      // ③ 提交首轮激活会话，调用 alpha 工具并记录其 PID
      client.send({ type: 'input.submit', text: '首轮调用 alpha' })
      await waitUntil(
        () => eventsOfKind(events, 'turn.end').length >= 1,
        'turn 1 completed',
      )
      expect(callsOf(join(alphaDir, 'alpha.jsonl'), 'echo')).toHaveLength(1)
      const alphaPid = callsOf(join(alphaDir, 'alpha.jsonl'), 'echo')[0]?.['pid'] as number
      expect(typeof alphaPid).toBe('number')

      // ④ 不重启 Engine：编辑 config.json 移除 alpha、新增 beta，并新增 rules.sources 与 skills.sources
      const betaDir = scrapDir()
      const betaEntry = stdioEntry(betaDir, 'beta')
      events.length = 0
      writeFileSync(
        join(magic.base, 'config.json'),
        JSON.stringify(
          baseConfig({
            mcp: { servers: { beta: betaEntry } },
            rules: { sources: [hotRuleFile] },
            skills: { sources: [extSkillsDir] },
          }),
        ),
      )

      // 活会话收到广播 mcp.catalog，alpha 进程退出，原生 runtime.read 同步返回 beta
      await waitUntil(
        () =>
          eventsOfKind(events, 'mcp.catalog').some(
            (e) =>
              e.data.servers.length === 1
              && e.data.servers[0]?.server === 'beta'
              && e.data.servers[0]?.state.status === 'available',
          ),
        'active session receives hot-reloaded beta',
      )
      await until(() => !alive(alphaPid), 'removed alpha stdio process exited')

      // 活会话 /mcp 与 /skills 立即反映新配置
      events.length = 0
      client.send({ type: 'mcp.list' })
      client.send({ type: 'skills.list' })
      const activeMcp = await waitUntil(() => eventsOfKind(events, 'mcp.catalog').at(-1), 'active /mcp')
      const activeSkills = await waitUntil(() => eventsOfKind(events, 'skills.catalog').at(-1), 'active /skills')
      expect(activeMcp.data.servers.map((s) => [s.server, s.state.status])).toEqual([['beta', 'available']])
      expect(activeSkills.data.skills.map((s) => s.name)).toContain('hot-skill')

      // 原生运行态读取返回最新 beta（不再含 alpha）
      const rtReq = crypto.randomUUID()
      nativeLink.send({ t: 'native.runtime.read', request: rtReq })
      const rtResult = await waitUntil(
        () =>
          nativeMessages.find(
            (m): m is Extract<NativeResponse, { t: 'native.runtime.result' }> =>
              m.t === 'native.runtime.result' && m.request === rtReq,
          ),
        'native runtime read',
      )
      expect(
        rtResult.mcp?.map((s) => s.server),
      ).toEqual(['beta'])

      // ⑤ 新连接的空白客户端 welcome.mcp（ctx.probed）与原生 projection 均已同步为最新配置（不再冻结在启动态）
      const latestProjection = await waitUntil(
        () =>
          [...nativeMessages]
            .reverse()
            .find(
              (m): m is Extract<NativeResponse, { t: 'native.projection' }> =>
                m.t === 'native.projection' && m.projection.configuration?.error === undefined && m.projection.configuration?.stamp !== null,
            ),
        'native projection updated',
      )
      expect(latestProjection.projection.configuration?.error).toBeUndefined()
      const client2 = await connectManager(manager.socketPath, {
        cwd: workspace,
        expectedIdentity: manager.identity,
        environment: process.env,
      })
      try {
        expect(client2?.mcp.map((row) => [row.server, row.state.status])).toEqual([['beta', 'available']])
      } finally {
        client2?.close()
      }

      // ⑥ 同一活会话下一轮请求：带上热加载的 rules.sources + skills.sources，并调用 mcp__beta__echo
      const turnsBefore = eventsOfKind(events, 'turn.end').length
      client.send({ type: 'input.submit', text: '二轮调用 beta 并核对规约' })
      await waitUntil(() => eventsOfKind(events, 'turn.end').length > turnsBefore, 'turn 2 completed')

      const req2 = modelRequests[2]!
      const req2Tools = ((req2['tools'] as { function: { name: string } }[] | undefined) ?? []).map((t) => t.function.name)
      expect(req2Tools).toContain('mcp__beta__echo')
      expect(req2Tools).not.toContain('mcp__alpha__echo')
      expect(JSON.stringify(req2['messages'])).toContain('HOT_RULE_MANAGER_SENTINEL')
      expect(JSON.stringify(req2['messages'])).toContain('hot-skill')
      expect(callsOf(join(betaDir, 'beta.jsonl'), 'echo')).toHaveLength(1)
    } finally {
      nativeLink.close()
      client.close()
      manager.stop('热加载测试收尾')
      await manager.waitUntilExit()
      modelServer.stop(true)
    }
  }, 25_000)

  test('Manager 空白窗口与投影全边界：启动后新建 config.json、读先于 watch 去抖不抑广播、瞬时坏 JSON 恢复、原子 rename 与多执行者唯一事实源', async () => {
    const root = scrapDir()
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    const skillsA = join(root, 'skills-a')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(skillsA, 'blank-hot-skill'), { recursive: true })
    writeFileSync(
      join(skillsA, 'blank-hot-skill/SKILL.md'),
      '---\nname: blank-hot-skill\ndescription: blank window hot skill\n---\nbody\n',
    )
    const configPath = join(magic.base, 'config.json')
    expect(existsSync(configPath)).toBe(false)

    type MockExec = {
      readonly req: ExecutorSpawn
      readonly agentLink: ReturnType<typeof localLinks<ExecutorToManager, ManagerToExecutor>>[1]
      readonly exit: (reason: string) => void
    }
    let allowSpawn = false
    const spawnedList: MockExec[] = []
    const launcher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        if (!allowSpawn) throw new Error('0-executor blank window phase')
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        let onExitListener: ((reason: string) => void) | undefined
        let exited = false
        const exit = (reason: string) => {
          if (exited) return
          exited = true
          agentLink.close()
          onExitListener?.(reason)
        }
        const entry: MockExec = { req: request, agentLink, exit }
        spawnedList.push(entry)
        agentLink.onMessage((msg) => {
          if (msg.t === 'snapshot') {
            agentLink.send({
              t: 'snapshot',
              seq: msg.seq,
              snapshot: { watermark: 0, turnOpen: false, tools: [] },
            })
            return
          }
          if (msg.t === 'diagnostics.sync') {
            agentLink.send({ t: 'settings.synced', request: msg.request })
            return
          }
          if (msg.t === 'bye') exit('主动收尾')
        })
        return {
          link,
          onExit(listener) {
            onExitListener = listener
            if (exited) listener('已退出')
          },
          cancel: () => exit('取消'),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      stopGraceMs: 300,
      stopKillMs: 300,
      mcpFetch: async (input, init) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'DELETE') return new Response(null, { status: 204 })
        if (method === 'GET') return new Response(null, { status: 405 })
        const body = JSON.parse(String(init?.body ?? '{}')) as { readonly id?: number | string; readonly method?: string }
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: url, version: '1.0.0' } },
            }),
            { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `s-${crypto.randomUUID()}` } },
          )
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager

    const blankA = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    const blankB = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!blankA || !blankB) throw new Error('空白客户端连接失败')

    const nativeLink = linkOf<NativeResponse>(
      (await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })) as never,
    )
    const nativeMessages: NativeResponse[] = []
    nativeLink.onMessage((msg) => nativeMessages.push(msg))
    const eventsA: KernelEvent[] = []
    const eventsB: KernelEvent[] = []
    blankA.onEvent((ev) => eventsA.push(ev))
    blankB.onEvent((ev) => eventsB.push(ev))

    try {
      nativeLink.send({
        t: 'hello',
        role: 'observer',
        protocol: manager.identity.protocol,
        version: manager.identity.version,
        source: manager.identity.source,
        base: manager.identity.base,
      })
      await waitUntil(() => nativeMessages.some((m) => m.t === 'native.welcome'), 'native welcome')

      // ① 真正 0-executor 状态 + 启动时 config.json 不存在，之后新建并立刻在 blankA 上发 mcp.list（早于 watchConfig 30ms 去抖）
      expect(manager.executors()).toEqual([])
      writeFileSync(
        configPath,
        JSON.stringify(
          validConfig({
            dataDir: magic.base,
            mcp: { servers: { alpha: { url: 'https://mcp.blank.test/a' } } },
            skills: { sources: [skillsA] },
          }),
        ),
      )
      blankA.send({ type: 'mcp.list' })
      const immediateA = await waitUntil(
        () => eventsOfKind(eventsA, 'mcp.catalog').find((e) => e.data.servers.some((s) => s.server === 'alpha')),
        'blankA immediate disk-synced mcp.catalog',
      )
      expect(immediateA.data.servers.map((s) => [s.server, s.state.status])).toEqual([['alpha', 'available']])

      // watchConfig 随后触发时，blankB 仍必须收到广播的 mcp.catalog 与 skills.catalog（不被先前的读面刷新抑制）
      await waitUntil(
        () => eventsOfKind(eventsB, 'mcp.catalog').some((e) => e.data.servers.map((s) => s.server).join(',') === 'alpha'),
        'blankB receives watcher mcp.catalog broadcast despite prior read',
      )
      await waitUntil(
        () => eventsOfKind(eventsB, 'skills.catalog').some((e) => e.data.skills.some((s) => s.name === 'blank-hot-skill')),
        'blankB receives watcher skills.catalog broadcast',
      )

      // ② 瞬时坏 JSON：native 报告 configuration.error，读面保留上次有效投影；随后 macOS 原子 tmp+rename 写回并清除 error
      nativeMessages.length = 0
      writeFileSync(configPath, '{broken json')
      await waitUntil(
        () => nativeMessages.some((m) => m.t === 'native.projection' && typeof m.projection.configuration?.error === 'string'),
        'native reports transient parse error',
      )
      eventsA.length = 0
      blankA.send({ type: 'mcp.list' })
      const retainedDuringError = await waitUntil(() => eventsOfKind(eventsA, 'mcp.catalog').at(-1), 'retained projection during invalid JSON')
      expect(retainedDuringError.data.servers.map((s) => s.server)).toEqual(['alpha'])

      eventsB.length = 0
      nativeMessages.length = 0
      const atomicTmp = join(magic.base, 'config.json.tmp')
      writeFileSync(
        atomicTmp,
        JSON.stringify(
          validConfig({
            dataDir: magic.base,
            mcp: {
              servers: {
                alpha: { url: 'https://mcp.blank.test/a' },
                beta: { url: 'https://mcp.blank.test/b' },
              },
            },
            skills: { sources: [skillsA] },
          }),
        ),
      )
      renameSync(atomicTmp, configPath)
      await waitUntil(
        () =>
          nativeMessages.some(
            (m) => m.t === 'native.projection' && m.projection.configuration?.error === undefined && m.projection.configuration?.stamp !== null,
          ),
        'native clears configuration.error after atomic rename',
      )
      await waitUntil(
        () =>
          eventsOfKind(eventsB, 'mcp.catalog').some(
            (e) => e.data.servers.map((s) => s.server).join(',') === 'alpha,beta',
          ),
        'blankB receives alpha,beta after atomic rename',
      )

      // ③ 开启执行者发车：多执行者（模拟 readonly Worker 零 MCP 与正常执行者）上报陈旧状态不反向覆盖 Manager
      allowSpawn = true
      blankA.send({ type: 'input.submit', text: '起一个正常执行者' })
      await waitUntil(() => spawnedList.length >= 1, 'normal executor spawned')
      const normalExec = spawnedList[0]!
      const roClient = await connectManager(manager.socketPath, {
        cwd: workspace,
        expectedIdentity: manager.identity,
        environment: process.env,
      })
      if (!roClient) throw new Error('roClient 连接失败')
      try {
        await waitUntil(() => spawnedList.length >= 2, 'second executor spawned')
        const roExec = spawnedList[1]!

        // 两个执行者装配完成并上报各自陈旧/空 MCP 事件（Manager 为唯一事实源，不被反向覆盖）
        roExec.agentLink.send({ t: 'assembled', session: roExec.req.session, workspace: [workspace] })
        roExec.agentLink.send({
          t: 'ev',
          event: { id: 0, turn: null, at: Date.now(), session: roExec.req.session ?? '', kind: 'mcp.catalog', data: { servers: [] } },
        })
        roExec.agentLink.send({ t: 'ready' })

        normalExec.agentLink.send({ t: 'assembled', session: normalExec.req.session, workspace: [workspace] })
        normalExec.agentLink.send({
          t: 'ev',
          event: {
            id: 0,
            turn: null,
            at: Date.now(),
            session: normalExec.req.session ?? '',
            kind: 'mcp.catalog',
            data: {
              servers: [
                { server: 'alpha', transport: 'http', state: { status: 'unavailable', reason: '旧执行者假报错' }, tools: [], rejected: [] },
              ],
            },
          },
        })
        normalExec.agentLink.send({ t: 'ready' })

        blankB.send({ type: 'mcp.list' })
        const mergedCatalog = await waitUntil(
          () =>
            eventsOfKind(eventsB, 'mcp.catalog').find(
              (e) =>
                e.data.servers.find((s) => s.server === 'alpha')?.state.status === 'available'
                && e.data.servers.find((s) => s.server === 'beta')?.state.status === 'available',
            ),
          'blankB keeps host-owned available alpha and beta across multi-executors',
        )
        expect(mergedCatalog.data.servers.map((s) => [s.server, s.state.status])).toEqual([
          ['alpha', 'available'],
          ['beta', 'available'],
        ])

        // 正常执行者退役：Engine 主进程托管的 MCP 保持 available，不回落 idle
        normalExec.exit('正常收尾')
        await waitUntil(() => manager.executors().length === 1, 'normal executor retired')
        eventsB.length = 0
        blankB.send({ type: 'mcp.list' })
        const afterRetire = await waitUntil(() => eventsOfKind(eventsB, 'mcp.catalog').at(-1), 'blankB mcp.list after executor retire')
        expect(afterRetire.data.servers.map((s) => [s.server, s.state.status])).toEqual([
          ['alpha', 'available'],
          ['beta', 'available'],
        ])
      } finally {
        roClient.close()
      }
    } finally {
      nativeLink.close()
      blankA.close()
      blankB.close()
      manager.stop('空白与投影边界测试收尾')
      await manager.waitUntilExit()
    }
  }, 20_000)

  test('Manager 启动期 !ready 配置变更隔离旧版投影与超时，且慢 MCP 建连期间连续修改配置可立即提前中止生效', async () => {
    // Part 1: !ready 期间配置修改不把旧版 initialMcp 误投成新版，就绪后自动收到 settings.sync 并切换新版
    {
      const root = scrapDir()
      const magic = magicAt(root)
      const workspace = join(root, 'ws')
      mkdirSync(magic.base, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      const configPath = writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: { servers: { alpha: { url: 'https://mcp.race.test/v1' } } },
        }),
      )

      let allowPart1Spawn = false
      let activeExec: {
        readonly req: ExecutorSpawn
        readonly agentLink: ReturnType<typeof localLinks<ExecutorToManager, ManagerToExecutor>>[1]
        readonly received: ManagerToExecutor[]
        readonly exit: (reason: string) => void
      } | undefined

      const launcher: ExecutorLauncher = {
        spawn(request: ExecutorSpawn): ExecutorSpawned {
          if (!allowPart1Spawn) throw new Error('blank observer phase')
          const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
          const received: ManagerToExecutor[] = []
          let onExitListener: ((reason: string) => void) | undefined
          let exited = false
          const exit = (reason: string) => {
            if (exited) return
            exited = true
            agentLink.close()
            onExitListener?.(reason)
          }
          activeExec = { req: request, agentLink, received, exit }
          agentLink.onMessage((msg) => {
            received.push(msg)
            if (msg.t === 'snapshot') {
              agentLink.send({
                t: 'snapshot',
                seq: msg.seq,
                snapshot: { watermark: 0, turnOpen: false, tools: [] },
              })
              return
            }
            if (msg.t === 'diagnostics.sync') {
              agentLink.send({ t: 'settings.synced', request: msg.request })
              return
            }
            if (msg.t === 'settings.sync') {
              agentLink.send({
                t: 'settings.synced',
                request: msg.request,
              })
              return
            }
            if (msg.t === 'bye') exit('收尾')
          })
          return {
            link,
            onExit(listener) {
              onExitListener = listener
              if (exited) listener('已退出')
            },
            cancel: () => exit('取消'),
          }
        },
      }

      const started = await startManager({
        paths: runPathsOf(magic, tmpdir()),
        magic,
        launch: launcher,
        stopGraceMs: 300,
        stopKillMs: 300,
        mcpFetch: async (input, init) => {
          const url = String(input)
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'DELETE') return new Response(null, { status: 204 })
          if (method === 'GET') return new Response(null, { status: 405 })
          const body = JSON.parse(String(init?.body ?? '{}')) as { readonly id?: number | string; readonly method?: string }
          if (body.method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: url, version: '1.0.0' } },
              }),
              { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `r-${crypto.randomUUID()}` } },
            )
          }
          if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
          if (body.method === 'tools/list') {
            const toolName = url.endsWith('/v2') ? 'new_tool_v2' : 'stale_tool_v1'
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { tools: [{ name: toolName, description: toolName, inputSchema: { type: 'object', properties: {} } }] },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
      const manager = started.manager
      const blankClient = await connectManager(manager.socketPath, {
        cwd: workspace,
        expectedIdentity: manager.identity,
        environment: process.env,
      })
      allowPart1Spawn = true
      const workerClient = await connectManager(manager.socketPath, {
        cwd: workspace,
        expectedIdentity: manager.identity,
        environment: process.env,
      })
      if (!workerClient || !blankClient) throw new Error('客户端连接失败')
      const blankEvents: KernelEvent[] = []
      blankClient.onEvent((ev) => blankEvents.push(ev))

      try {
        await waitUntil(() => activeExec !== undefined, 'executor spawned')
        const exec = activeExec!

        // 在执行者发送 assembled / ready 之前，修改 alpha 为 v2
        writeFileSync(
          configPath,
          JSON.stringify(
            validConfig({
              dataDir: magic.base,
              mcp: { servers: { alpha: { url: 'https://mcp.race.test/v2' } } },
            }),
          ),
        )
        // 等待 watchConfig 消费 v2 并将 diagnostics.sync + settings.sync 排入预就绪队列
        await new Promise((r) => setTimeout(r, 120))

        // 执行者此时才发 assembled 与基于旧版启动上报的 stale_tool_v1（Manager 应忽略该反向事件并保持 v2 唯一事实源）
        exec.agentLink.send({ t: 'assembled', session: exec.req.session, workspace: [workspace] })
        exec.agentLink.send({
          t: 'ev',
          event: {
            id: 0,
            turn: null,
            at: Date.now(),
            session: exec.req.session ?? '',
            kind: 'mcp.catalog',
            data: {
              servers: [
                { server: 'alpha', transport: 'http', state: { status: 'available' }, tools: ['stale_tool_v1'], rejected: [] },
              ],
            },
          },
        })

        // 空白窗口看到的永远是 Manager 托管的 v2，绝不被 stale_tool_v1 覆盖
        blankEvents.length = 0
        blankClient.send({ type: 'mcp.list' })
        const beforeReadyCatalog = await waitUntil(() => eventsOfKind(blankEvents, 'mcp.catalog').at(-1), 'blank mcp.list before ready')
        expect(beforeReadyCatalog.data.servers[0]?.tools).toEqual(['new_tool_v2'])

        // 执行者进入 ready：自动补发排队的 diagnostics.sync 与 settings.sync，且收到 Manager 下推的 mcp.sync(v2)
        exec.agentLink.send({ t: 'ready' })
        await waitUntil(
          () => exec.received.some((m) => m.t === 'settings.sync') && exec.received.some((m) => m.t === 'diagnostics.sync'),
          'queued settings.sync and diagnostics.sync flushed on ready',
        )
        const syncedToExec = await waitUntil(
          () =>
            exec.received.find(
              (m): m is Extract<ManagerToExecutor, { t: 'mcp.sync' }> =>
                m.t === 'mcp.sync' && m.servers.some((s) => s.server === 'alpha' && s.tools.some((t) => t.name === 'new_tool_v2')),
            ),
          'executor receives v2 mcp.sync from host',
        )
        expect(syncedToExec.servers[0]?.tools.map((t) => t.name)).toEqual(['new_tool_v2'])
      } finally {
        workerClient.close()
        blankClient.close()
        manager.stop('启动期竞态测试收尾')
        await manager.waitUntilExit()
      }
    }

    // Part 2: 慢 MCP 建连期间通过 watchConfig 连续修改配置，验证 watchConfig 不阻塞并立即提前中止慢连接（远快于 10s 连接超时）
    {
      const root = scrapDir()
      const magic = magicAt(root)
      const workspace = join(root, 'ws')
      mkdirSync(magic.base, { recursive: true })
      mkdirSync(workspace, { recursive: true })

      const slowToolsStarted = Promise.withResolvers<void>()
      let mcpSessionSeq = 1
      const mcpHttpServer = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (req.method === 'DELETE') return new Response(null, { status: 204 })
          if (req.method === 'GET') return new Response(null, { status: 405 })
          const body = (await req.json()) as { readonly id?: number | string; readonly method: string }
          if (body.method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: url.pathname, version: '1.0.0' } },
              }),
              { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `s-${mcpSessionSeq++}` } },
            )
          }
          if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
          if (body.method === 'tools/list') {
            if (url.pathname === '/slow') {
              slowToolsStarted.resolve()
              await new Promise<void>((resolve) => {
                if (req.signal.aborted) { resolve(); return }
                req.signal.addEventListener('abort', () => resolve(), { once: true })
              })
              return new Response(null, { status: 499 })
            }
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [{ name: 'fast_echo', description: 'fast', inputSchema: { type: 'object', properties: {} } }],
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      servers.push(mcpHttpServer)

      const modelServer = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (req.method === 'GET' && url.pathname.endsWith('/models')) {
            return new Response(JSON.stringify({ data: [{ id: 'gpt-test' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
      })
      servers.push(modelServer)

      const makeCfg = (servers: Readonly<Record<string, unknown>>) => ({
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${modelServer.port}/v1`,
            auth: 'none',
          },
        },
        models: { cantrip: { provider: 'local', model: 'gpt-test' } },
        defaultTier: 'cantrip',
        workspaceRoots: [workspace],
        mcp: { servers },
      })

      const configPath = join(magic.base, 'config.json')
      writeFileSync(configPath, JSON.stringify(makeCfg({})))

      const launcher: ExecutorLauncher = {
        spawn(request: ExecutorSpawn): ExecutorSpawned {
          const controller = new AbortController()
          const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
          const done = Promise.resolve()
            .then(() => runExecutor({ ...request, link: agentLink, signal: controller.signal }))
            .then(
              (outcome) => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason),
              (error) => `执行实例失败：${error instanceof Error ? error.message : String(error)}`,
            )
          return {
            link,
            onExit(listener) {
              void done.then(listener)
            },
            cancel: () => controller.abort(),
          }
        },
      }

      const started = await startManager({
        paths: runPathsOf(magic, tmpdir()),
        magic,
        launch: launcher,
        stopGraceMs: 300,
        stopKillMs: 300,
      })
      if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
      const manager = started.manager
      const client = await connectManager(manager.socketPath, {
        cwd: workspace,
        expectedIdentity: manager.identity,
        environment: process.env,
      })
      if (!client) throw new Error('客户端连接失败')
      const events: KernelEvent[] = []
      client.onEvent((ev) => events.push(ev))

      try {
        client.send({ type: 'input.submit', text: '激活执行者' })
        await waitUntil(() => eventsOfKind(events, 'turn.end').length >= 1, 'turn 1 done')

        // 先写入一个 tools/list 永久挂起的 slow 服务器
        writeFileSync(configPath, JSON.stringify(makeCfg({ slow: { url: `http://127.0.0.1:${mcpHttpServer.port}/slow` } })))
        await slowToolsStarted.promise

        // slow 握手正在卡住（默认连接超时 10s），此时立即替换为 fast：watchConfig 不阻塞，立即送出新 settings.sync 中止 slow 并连上 fast
        events.length = 0
        const startedAt = Date.now()
        writeFileSync(configPath, JSON.stringify(makeCfg({ fast: { url: `http://127.0.0.1:${mcpHttpServer.port}/fast` } })))
        await waitUntil(
          () =>
            eventsOfKind(events, 'mcp.catalog').some(
              (e) =>
                e.data.servers.length === 1
                && e.data.servers[0]?.server === 'fast'
                && e.data.servers[0]?.state.status === 'available'
                && e.data.servers[0]?.tools.includes('fast_echo'),
            ),
          'fast server replaces hanging slow server promptly',
        )
        expect(Date.now() - startedAt).toBeLessThan(4_000)
      } finally {
        client.close()
        manager.stop('慢建连提前中止测试收尾')
        await manager.waitUntilExit()
        mcpHttpServer.stop(true)
        modelServer.stop(true)
      }
    }
  }, 25_000)

  test('Manager 活执行者 settings.sync 延迟完成时，native.projection.configuration.stamp 待同步落定后再推进，保证 native.runtime.read 读到最新 MCP 且连续修改不阻塞', async () => {
    const root = scrapDir()
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const configPath = writeConfig(
      magic.base,
      validConfig({
        dataDir: magic.base,
        mcp: { servers: { alpha: { url: 'https://mcp.stamp.test/alpha' } } },
      }),
    )
    const stamp1 = configStamp(configPath)

    type PendingSync = {
      readonly request: string
      readonly reply: () => void
    }
    const pendingSyncs: PendingSync[] = []
    let activeExec: {
      readonly req: ExecutorSpawn
      readonly agentLink: ReturnType<typeof localLinks<ExecutorToManager, ManagerToExecutor>>[1]
      readonly exit: (reason: string) => void
    } | undefined

    const launcher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        let onExitListener: ((reason: string) => void) | undefined
        let exited = false
        const exit = (reason: string) => {
          if (exited) return
          exited = true
          agentLink.close()
          onExitListener?.(reason)
        }
        activeExec = { req: request, agentLink, exit }
        agentLink.onMessage((msg) => {
          if (msg.t === 'snapshot') {
            agentLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
            return
          }
          if (msg.t === 'cmd' && msg.cmd.type === 'session.open') {
            agentLink.send({ t: 'bound', session: msg.cmd.session })
            return
          }
          if (msg.t === 'diagnostics.sync') {
            agentLink.send({ t: 'settings.synced', request: msg.request })
            return
          }
          if (msg.t === 'settings.sync') {
            pendingSyncs.push({
              request: msg.request,
              reply() {
                agentLink.send({ t: 'settings.synced', request: msg.request })
              },
            })
            return
          }
          if (msg.t === 'bye') exit('收尾')
        })
        return {
          link,
          onExit(listener) {
            onExitListener = listener
            if (exited) listener('已退出')
          },
          cancel: () => exit('取消'),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      stopGraceMs: 300,
      stopKillMs: 300,
      mcpFetch: async (input, init) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'DELETE') return new Response(null, { status: 204 })
        if (method === 'GET') return new Response(null, { status: 405 })
        const body = JSON.parse(String(init?.body ?? '{}')) as { readonly id?: number | string; readonly method?: string }
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: url, version: '1.0.0' } },
            }),
            { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `st-${crypto.randomUUID()}` } },
          )
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'tools/list') {
          const suffix = url.split('/').pop() ?? 'x'
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: `echo_${suffix}`, description: suffix, inputSchema: { type: 'object', properties: {} } }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager

    const nativeLink = linkOf<NativeResponse>(
      (await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })) as never,
    )
    const nativeMessages: NativeResponse[] = []
    nativeLink.onMessage((msg) => nativeMessages.push(msg))

    const client = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!client) throw new Error('客户端连接失败')

    const readRuntime = async () => {
      const reqId = crypto.randomUUID()
      nativeLink.send({ t: 'native.runtime.read', request: reqId })
      return waitUntil(
        () =>
          nativeMessages.find(
            (m): m is Extract<NativeResponse, { t: 'native.runtime.result' }> =>
              m.t === 'native.runtime.result' && m.request === reqId,
          ),
        'native runtime read result',
      )
    }

    try {
      nativeLink.send({
        t: 'hello',
        role: 'observer',
        protocol: manager.identity.protocol,
        version: manager.identity.version,
        source: manager.identity.source,
        base: manager.identity.base,
      })
      await waitUntil(
        () => nativeMessages.some((m) => (m.t === 'native.welcome' || m.t === 'native.projection') && m.projection.configuration?.stamp === stamp1),
        'initial native projection stamp1',
      )

      // 绑定真实会话使执行者进入 ready 并在 native.runtime.read 中可见
      client.send({ type: 'input.submit', text: '建立活会话' })
      await waitUntil(() => activeExec !== undefined, 'executor spawned')
      const exec = activeExec!
      exec.agentLink.send({ t: 'assembled', session: exec.req.session ?? 'live-session-1', workspace: [workspace] })
      exec.agentLink.send({
        t: 'ev',
        event: { id: 0, turn: null, at: Date.now(), session: exec.req.session ?? 'live-session-1', kind: 'mcp.catalog', data: { servers: [] } },
      })
      exec.agentLink.send({ t: 'ready' })
      // 若预热件先发车再绑定，确保该执行者拥有会话号以便 runtime.read 投影它
      await waitUntil(async () => ((await readRuntime()).mcp?.length ?? 0) >= 1, 'live session visible in runtime.read')

      // ① 修改 config.json 为 beta（新 stamp2）：settings.sync 挂起期间，configuration.stamp 必须保持 stamp1，不提前推进
      nativeMessages.length = 0
      writeFileSync(
        configPath,
        JSON.stringify(
          validConfig({
            dataDir: magic.base,
            mcp: { servers: { beta: { url: 'https://mcp.stamp.test/beta' } } },
          }),
        ),
      )
      const stamp2 = configStamp(configPath)
      expect(stamp2).not.toBe(stamp1)
      await waitUntil(() => pendingSyncs.length >= 1, 'settings.sync #1 received')
      await new Promise((r) => setTimeout(r, 80))
      expect(
        nativeMessages.some((m) => m.t === 'native.projection' && m.projection.configuration?.stamp === stamp2),
      ).toBe(false)

      // 放行 settings.sync #1：configuration.stamp 此时推进到 stamp2，随后模拟 AppModel 响应 stamp 变化调用 native.runtime.read
      pendingSyncs[0]!.reply()
      await waitUntil(
        () => nativeMessages.some((m) => m.t === 'native.projection' && m.projection.configuration?.stamp === stamp2),
        'native projection advances to stamp2 after settings.sync completes',
      )
      const rtAfterBeta = await readRuntime()
      expect(
        rtAfterBeta.mcp?.map((s) => s.server),
      ).toEqual(['beta'])

      // ② 连续两次修改（gamma -> delta）期间：watchConfig 不被前一次挂起的 settings.sync 阻塞，且旧 seq 完成不误推过期 stamp
      nativeMessages.length = 0
      writeFileSync(
        configPath,
        JSON.stringify(
          validConfig({
            dataDir: magic.base,
            mcp: { servers: { gamma: { url: 'https://mcp.stamp.test/gamma' } } },
          }),
        ),
      )
      const stamp3 = configStamp(configPath)
      await waitUntil(() => pendingSyncs.length >= 2, 'settings.sync #2 (gamma) received')

      // 在 sync #2 尚未完成时立刻写入 delta（stamp4）：watchConfig 立即送出 sync #3
      writeFileSync(
        configPath,
        JSON.stringify(
          validConfig({
            dataDir: magic.base,
            mcp: { servers: { delta: { url: 'https://mcp.stamp.test/delta' } } },
          }),
        ),
      )
      const stamp4 = configStamp(configPath)
      await waitUntil(() => pendingSyncs.length >= 3, 'settings.sync #3 (delta) delivered without blocking on sync #2')

      // 先放行过期的 sync #2：不得把 configuration.stamp 推成过期的 stamp3
      pendingSyncs[1]!.reply()
      await new Promise((r) => setTimeout(r, 80))
      expect(
        nativeMessages.some((m) => m.t === 'native.projection' && m.projection.configuration?.stamp === stamp3),
      ).toBe(false)

      // 再放行最新的 sync #3：configuration.stamp 推进到 stamp4，runtime.read 读到 delta
      pendingSyncs[2]!.reply()
      await waitUntil(
        () => nativeMessages.some((m) => m.t === 'native.projection' && m.projection.configuration?.stamp === stamp4),
        'native projection advances to stamp4 after latest sync completes',
      )
      const rtAfterDelta = await readRuntime()
      expect(
        rtAfterDelta.mcp?.map((s) => s.server),
      ).toEqual(['delta'])
    } finally {
      nativeLink.close()
      client.close()
      manager.stop('stamp 延后推进测试收尾')
      await manager.waitUntilExit()
    }
  }, 20_000)

  test('Engine 装配层：HTTP 单次断流不锁死后续调用，启动期离线服务上线后自动延迟发现并推送 mcp.catalog', async () => {
    // 1) 单次 POST SSE drop 发生在模型轮次内 → 当笔回执未知效果，后续 echo 自动恢复并推送目录变化。
    const http = await serveHttp()
    const stage1 = openMcpStage({ remote: { url: http.url } })
    const a1 = stage1.assemble({
      mcpTimeouts: { backoffBaseMs: 5_000 },
      turns: [
        { toolCalls: [{ name: 'mcp__remote__drop', args: {} }] },
        { toolCalls: [{ name: 'mcp__remote__echo', args: { text: '恢复成功' } }] },
        { text: '已核对完成' },
      ],
    })
    await a1.ready()
    const sh1 = attachShell(a1.shell)
    try {
      await sh1.submit('验证断流自愈')
      const results = eventsOfKind(sh1.events, 'tool.result')
      expect(outputText(results[0])).toContain('未收到结果，远端可能已执行')
      expect(results[1]?.data.ok).toBe(true)
      expect(outputText(results[1])).toContain('恢复成功')
      expect(callsOf(http.log, 'drop')).toHaveLength(1)
      expect(callsOf(http.log, 'echo')).toHaveLength(1)
      const statuses = eventsOfKind(sh1.events, 'mcp.catalog')
        .map((e) => e.data.servers.find((s) => s.server === 'remote')?.state.status)
      expect(statuses).toContain('unavailable')
      expect(statuses.at(-1)).toBe('available')
    } finally {
      sh1.dispose()
      await a1.shutdown()
      a1.close()
    }

    // 2) 启动期端口不可达 → 启动真实 HTTP 服务器后过短退避窗发起下一轮，自动完成发现并可供下轮调用。
    const readReadyPort = async (child: Bun.Subprocess<'ignore', 'pipe', 'ignore'>): Promise<number | null> => {
      const reader = child.stdout.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) return null
          buffer += decoder.decode(value, { stream: true })
          const nl = buffer.indexOf('\n')
          if (nl !== -1) {
            const parsed = JSON.parse(buffer.slice(0, nl)) as { readonly port?: number }
            return typeof parsed.port === 'number' ? parsed.port : null
          }
        }
      } finally {
        reader.releaseLock()
      }
    }

    let boundAttempt = 0
    while (true) {
      boundAttempt += 1
      const tempSrv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('unused') })
      const reservedPort = tempSrv.port
      tempSrv.stop(true)
      const dir = scrapDir()
      const lateLog = join(dir, 'late-http.jsonl')
      const lateUrl = `http://127.0.0.1:${reservedPort}/mcp`
      const stage2 = openMcpStage({ late: { url: lateUrl } })
      const a2 = stage2.assemble({
        mcpTimeouts: { backoffBaseMs: 40, backoffMaxMs: 80 },
        turns: [
          { text: '首轮先聊' },
          { toolCalls: [{ name: 'mcp__late__echo', args: { text: '上线即用' } }] },
          { text: '完成' },
        ],
      })
      const sh2 = attachShell(a2.shell)
      try {
        await a2.ready()
        expect(a2.mcpServers().find((s) => s.server === 'late')?.state.status).toBe('unavailable')
        await sh2.submit('首轮')
        const lateChild = Bun.spawn([process.execPath, HTTP_SERVER], {
          env: { ...process.env, FAKE_MCP_HTTP_PORT: String(reservedPort), FAKE_MCP_HTTP_LOG: lateLog, FAKE_MCP_HTTP_MODE: 'ok' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'ignore',
        })
        running.push(lateChild)
        const readyPort = await readReadyPort(lateChild)
        if (readyPort !== reservedPort) {
          lateChild.kill()
          await lateChild.exited
          const idx = running.indexOf(lateChild)
          if (idx !== -1) running.splice(idx, 1)
          if (boundAttempt >= 3) throw new Error(`failed to bind reserved port ${reservedPort} after ${boundAttempt} attempts`)
          continue
        }
        // 持续触发只读 mcp.list（内部调用 refreshIfStale）跨越短退避窗，消除固定睡眠竞态。
        await until(
          () => {
            a2.shell.send({ type: 'mcp.list' })
            return a2.mcpServers().find((s) => s.server === 'late')?.state.status === 'available'
          },
          'late HTTP server auto-discovered',
        )
        await until(
          () => eventsOfKind(sh2.events, 'mcp.catalog').some((e) => e.data.servers.find((s) => s.server === 'late')?.state.status === 'available'),
          'late mcp.catalog available emitted',
        )
        await sh2.submit('调用上线后的工具')
        expect(callsOf(lateLog, 'echo')).toHaveLength(1)
        expect(eventsOfKind(sh2.events, 'tool.result').at(-1)?.data.ok).toBe(true)
        break
      } finally {
        sh2.dispose()
        await a2.shutdown()
        a2.close()
      }
    }
  }, 25_000)

  test('Engine 主进程托管 MCP：跨会话共享同一 stdio 子进程、单会话停止不影响他会话、Engine 停机彻底回收', async () => {
    const root = scrapDir()
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    const mcpLog = join(root, 'shared.jsonl')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    let callTurn = 0
    const modelServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-test' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        const body = (await req.json()) as { readonly messages?: readonly { readonly role?: string }[] }
        const lastRole = (body.messages ?? []).at(-1)?.role
        if (lastRole !== 'tool') {
          callTurn += 1
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `tc-${callTurn}`, type: 'function', function: { name: 'mcp__shared__echo', arguments: JSON.stringify({ text: `call-${callTurn}` }) } }] }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'done' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(modelServer)

    writeFileSync(
      join(magic.base, 'config.json'),
      JSON.stringify({
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${modelServer.port}/v1`,
            auth: 'none',
          },
        },
        models: { cantrip: { provider: 'local', model: 'gpt-test' } },
        defaultTier: 'cantrip',
        workspaceRoots: [workspace],
        mcp: { servers: { shared: stdioEntry(root, 'shared') } },
      }),
    )

    const activeCancels = new Map<number, () => void>()
    const launcher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        const controller = new AbortController()
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        activeCancels.set(request.gen, () => controller.abort())
        const done = Promise.resolve()
          .then(() =>
            runExecutor({
              ...request,
              link: agentLink,
              signal: controller.signal,
              coding: {
                codingSession: ({ sink, stamper }) => ({
                  tools: [],
                  gate: {
                    decide: async (_call, _ctx, callRef) => {
                      sink.emit(stamper.stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 0 }))
                      return 'approve'
                    },
                  },
                  toolExtension: {},
                  ownNoteCall: () => false,
                  promptSections: () => [],
                  formatRules: (base) => base,
                  tailBlocks: [],
                }),
              },
            }),
          )
          .then(
            (outcome) => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason),
            (error) => `执行实例失败：${error instanceof Error ? error.message : String(error)}`,
          )
        return {
          link,
          onExit(listener) {
            void done.then(listener)
          },
          cancel: () => controller.abort(),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      stopGraceMs: 300,
      stopKillMs: 300,
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager
    const c1 = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    const c2 = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!c1 || !c2) throw new Error('客户端连接失败')
    const ev1: KernelEvent[] = []
    const ev2: KernelEvent[] = []
    c1.onEvent((e) => ev1.push(e))
    c2.onEvent((e) => ev2.push(e))

    let sharedPid: number | undefined
    try {
      c1.send({ type: 'input.submit', text: '会话一调用' })
      await waitUntil(() => eventsOfKind(ev1, 'turn.end').some((e) => e.data.continues !== true), 'session 1 round done')
      c2.send({ type: 'input.submit', text: '会话二调用' })
      await waitUntil(() => eventsOfKind(ev2, 'turn.end').some((e) => e.data.continues !== true), 'session 2 round done')

      const calls = callsOf(mcpLog, 'echo')
      expect(calls).toHaveLength(2)
      sharedPid = calls[0]?.['pid'] as number
      expect(typeof sharedPid).toBe('number')
      expect(calls[1]?.['pid']).toBe(sharedPid)
      expect(alive(sharedPid)).toBe(true)

      const session1 = eventsOfKind(ev1, 'session.state').find((e) => e.data.active !== '')?.data.active
      expect(session1).toBeTruthy()
      const gen1 = manager.executors().find((e) => e.session === session1)?.gen
      expect(typeof gen1).toBe('number')
      expect(manager.executors()).toHaveLength(2)
      c1.close()
      activeCancels.get(gen1!)?.()
      await waitUntil(() => manager.executors().length === 1, 'session 1 executor exited')
      expect(alive(sharedPid)).toBe(true)

      const c2FinishedBefore = eventsOfKind(ev2, 'turn.end').filter((e) => e.data.continues !== true).length
      c2.send({ type: 'input.submit', text: '会话二继续调用' })
      await waitUntil(
        () => eventsOfKind(ev2, 'turn.end').filter((e) => e.data.continues !== true).length > c2FinishedBefore,
        'session 2 second round done',
      )
      const callsAfter = callsOf(mcpLog, 'echo')
      expect(callsAfter).toHaveLength(3)
      expect(callsAfter[2]?.['pid']).toBe(sharedPid)
    } finally {
      c2.close()
      manager.stop('跨会话共享 MCP 测试收尾')
      await manager.waitUntilExit()
      modelServer.stop(true)
    }
    if (sharedPid !== undefined) {
      await until(() => !alive(sharedPid!), 'Engine 停机后共享 stdio 进程已回收')
    }
  }, 25_000)

  test('mcp.sync ready 屏障：慢 MCP 发现未完成前 proxyMcp.ready() 保持挂起，发现落定后收到 ready:true 才放行', async () => {
    const dir = scrapDir()
    const workspace = scrapDir()
    const magic = magicAt(dir)
    const configPath = join(magic.base, 'config.json')
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(configPath, JSON.stringify(validConfig({
      dataDir: magic.base,
      mcp: { servers: { slow: { url: 'https://mcp.slow.test/rpc' } } },
    })))

    let releaseInit!: () => void
    let initStarted!: () => void
    const initStartedPromise = new Promise<void>((resolve) => { initStarted = resolve })
    const initGate = new Promise<void>((resolve) => { releaseInit = resolve })
    const mcpFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'POST'
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number | string; method?: string }
      if (body.method === 'initialize') {
        initStarted()
        await initGate
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1.0' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'slow-1' } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'delayed_tool', inputSchema: { type: 'object', properties: {} } }] },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'slow-1' } })
      }
      return new Response(null, { status: 204 })
    }

    const receivedSyncs: { ready: boolean; tools: string[] }[] = []
    let proxyReadyResolved = false
    let proxyRef: ReturnType<typeof createProxyMcpServers> | undefined
    const launcher: ExecutorLauncher = {
      spawn(): ExecutorSpawned {
        const [managerSide, executorSide] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const proxy = createProxyMcpServers({ link: executorSide, initialSyncTimeoutMs: 5_000 })
        proxyRef = proxy
        executorSide.onMessage((msg) => {
          if (msg.t === 'mcp.sync') {
            receivedSyncs.push({
              ready: msg.ready,
              tools: msg.servers.flatMap((s) => s.tools.map((t) => t.name)),
            })
          } else if (msg.t === 'snapshot') {
            executorSide.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          } else if (msg.t === 'bye') {
            executorSide.close()
          }
        })
        void proxy.ready().then(() => { proxyReadyResolved = true })
        return {
          link: managerSide,
          onExit(listener) { managerSide.onClose(() => listener('closed')) },
          cancel: () => managerSide.close(),
          kill: () => managerSide.close(),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      mcpFetch: mcpFetch as typeof globalThis.fetch,
      mcpConnectTimeoutMs: 5_000,
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager
    const client = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!client) throw new Error('客户端连接失败')
    try {
      await initStartedPromise
      client.send({ type: 'input.submit', text: '等待慢 MCP 就绪' })
      await waitUntil(() => receivedSyncs.length >= 1, 'initial mcp.sync received')
      expect(receivedSyncs[0]?.ready).toBe(false)
      await new Promise((r) => setTimeout(r, 80))
      expect(proxyReadyResolved).toBe(false)

      releaseInit()
      await waitUntil(() => proxyReadyResolved, 'proxyMcp.ready() resolves after ready:true')
      expect(receivedSyncs.some((s) => s.ready && s.tools.includes('delayed_tool'))).toBe(true)
      expect(proxyRef?.connections[0]?.tools().map((t) => t.name)).toEqual(['delayed_tool'])
    } finally {
      releaseInit()
      await proxyRef?.shutdown()
      client.close()
      manager.stop('mcp.sync ready 屏障测试收尾')
      await manager.waitUntilExit()
    }
  }, 15_000)

  test('慢 mcpHost.sync() 并发读屏障与 mcpRevision 递增；ManagerOptions.mcp 注入不被 watchConfig 首帧覆盖；mcp.cancel 与 Executor 退出中止上游请求', async () => {
    const dir = scrapDir()
    const workspace = scrapDir()
    const magic = magicAt(dir)
    const configPath = join(magic.base, 'config.json')
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(configPath, JSON.stringify(validConfig({ dataDir: magic.base })))

    let upstreamStarted = Promise.withResolvers<void>()
    let upstreamCancelled = Promise.withResolvers<void>()
    let releaseStuckCall: (() => void) | undefined
    const betaInitStarted = Promise.withResolvers<void>()
    const betaInitGate = Promise.withResolvers<void>()
    const betaCalls: string[] = []
    const mcpFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = (init?.method ?? 'POST').toUpperCase()
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id?: number; method?: string }
      if (body.method === 'initialize') {
        if (url.includes('/beta')) {
          betaInitStarted.resolve()
          await betaInitGate.promise
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1.0' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': url.includes('/beta') ? 'b1' : 'a1' } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'notifications/cancelled') {
        upstreamCancelled.resolve()
        releaseStuckCall?.()
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: url.includes('/beta') ? 'beta_tool' : 'injected_tool', inputSchema: { type: 'object', properties: {} } }] },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': url.includes('/beta') ? 'b1' : 'a1' } })
      }
      if (body.method === 'tools/call') {
        if (url.includes('/beta')) betaCalls.push(url)
        upstreamStarted.resolve()
        return new Promise<Response>((_resolve, reject) => {
          releaseStuckCall = () => reject(new DOMException('cancelled', 'AbortError'))
          init?.signal?.addEventListener('abort', () => {
            upstreamCancelled.resolve()
            reject(new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      }
      return new Response(null, { status: 204 })
    }

    let proxyRef: ReturnType<typeof createProxyMcpServers> | undefined
    let closeExecFromLauncher: (() => void) | undefined
    const launcher: ExecutorLauncher = {
      spawn(): ExecutorSpawned {
        const [managerSide, executorSide] = localLinks<ExecutorToManager, ManagerToExecutor>()
        proxyRef = createProxyMcpServers({ link: executorSide })
        let exited = false
        let onExitListener: ((reason: string) => void) | undefined
        const triggerExit = (reason: string) => {
          if (exited) return
          exited = true
          executorSide.close()
          managerSide.close()
          onExitListener?.(reason)
        }
        closeExecFromLauncher = () => triggerExit('executor-exit-test')
        executorSide.onMessage((msg) => {
          if (msg.t === 'snapshot') executorSide.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          else if (msg.t === 'bye') triggerExit('bye')
        })
        return {
          link: managerSide,
          onExit(listener) {
            onExitListener = listener
            if (exited) listener('exited')
          },
          cancel: () => triggerExit('cancel'),
          kill: () => triggerExit('kill'),
        }
      },
    }

    const started = await startManager({
      paths: runPathsOf(magic, tmpdir()),
      magic,
      launch: launcher,
      mcp: { injected: { url: 'https://mcp.injected.test/alpha' } },
      mcpFetch: mcpFetch as typeof globalThis.fetch,
      mcpConnectTimeoutMs: 5_000,
    })
    if (started.role !== 'manager') throw new Error(`Manager 启动失败：${started.role}`)
    const manager = started.manager
    const nativeLink = linkOf<NativeResponse>(
      (await Bun.connect({ unix: manager.socketPath, socket: socketHandlers() })) as never,
    )
    const nativeMessages: NativeResponse[] = []
    nativeLink.onMessage((m) => nativeMessages.push(m))
    const client = await connectManager(manager.socketPath, {
      cwd: workspace,
      expectedIdentity: manager.identity,
      environment: process.env,
    })
    if (!client) throw new Error('客户端连接失败')
    try {
      await manager.ready()
      nativeLink.send({ t: 'hello', role: 'observer', protocol: manager.identity.protocol, version: manager.identity.version, source: manager.identity.source, base: manager.identity.base })
      await waitUntil(() => nativeMessages.some((m) => m.t === 'native.welcome'), 'native welcome')
      const initialRev = (nativeMessages.find((m) => m.t === 'native.welcome') as Extract<NativeResponse, { t: 'native.welcome' }>).projection.mcpRevision ?? 0

      // ① 显式注入的 options.mcp 不得被 watchConfig 启动首帧覆写为磁盘空表
      const r0 = crypto.randomUUID()
      nativeLink.send({ t: 'native.runtime.read', request: r0 })
      const res0 = await waitUntil(
        () => nativeMessages.find((m): m is Extract<NativeResponse, { t: 'native.runtime.result' }> => m.t === 'native.runtime.result' && m.request === r0),
        'initial runtime read',
      )
      expect(res0.mcp?.map((s) => s.server)).toEqual(['injected'])

      // ② Executor 经 proxyMcp 发起调用后中止信号 → 跨进程 mcp.cancel 向上游发出取消通知并按 canceled 收束
      client.send({ type: 'input.submit', text: 'trigger exec' })
      await waitUntil(() => proxyRef?.connections.some((c) => c.server === 'injected') === true, 'proxy synced injected')
      const callAc = new AbortController()
      const callPromise = proxyRef!.connections[0]!.call('injected_tool', {}, { signal: callAc.signal })
      await upstreamStarted.promise
      callAc.abort()
      await upstreamCancelled.promise
      expect(await callPromise).toMatchObject({ kind: 'failed', failure: 'canceled' })

      // ②b 活会话下刚写入的新服务器执行 /mcp（mcp.list）必须先 syncFromDiskIfChanged + ready + pushSnapshotTo
      writeFileSync(configPath, JSON.stringify(validConfig({
        dataDir: magic.base,
        mcp: { servers: { injected: { url: 'https://mcp.injected.test/alpha' }, live_added: { url: 'https://mcp.added.test/live' } } },
      })))
      client.send({ type: 'mcp.list' })
      await waitUntil(() => proxyRef?.connections.some((c) => c.server === 'live_added') === true, 'live session mcp.list synced new server')

      // ③ 热更新触发慢 sync(beta)：并发 native.runtime.read 必须等待 sync 落定后才返回，且 mcpRevision 递增
      writeFileSync(configPath, JSON.stringify(validConfig({
        dataDir: magic.base,
        mcp: { servers: { beta: { url: 'https://mcp.slow.test/beta' } } },
      })))
      await betaInitStarted.promise
      let betaReadResolved = false
      const r1 = crypto.randomUUID()
      nativeLink.send({ t: 'native.runtime.read', request: r1 })
      void waitUntil(
        () => nativeMessages.some((m) => m.t === 'native.runtime.result' && m.request === r1),
        'beta runtime read',
      ).then(() => { betaReadResolved = true })
      await new Promise((r) => setTimeout(r, 80))
      expect(betaReadResolved).toBe(false)
      betaInitGate.resolve()
      const res1 = await waitUntil(
        () => nativeMessages.find((m): m is Extract<NativeResponse, { t: 'native.runtime.result' }> => m.t === 'native.runtime.result' && m.request === r1),
        'beta runtime read settled',
      )
      expect(res1.mcp?.map((s) => s.server)).toEqual(['beta'])
      await waitUntil(
        () => nativeMessages.some((m) => m.t === 'native.projection' && (m.projection.mcpRevision ?? 0) > initialRev),
        'mcpRevision incremented',
      )

      // ④ Executor 异常退出 → Manager cancelExecutorCalls 必须取消在途上游调用
      await waitUntil(() => proxyRef?.connections.some((c) => c.server === 'beta') === true, 'proxy synced beta')
      upstreamStarted = Promise.withResolvers<void>()
      upstreamCancelled = Promise.withResolvers<void>()
      const exitCall = proxyRef!.connections[0]!.call('beta_tool', {})
      await upstreamStarted.promise
      closeExecFromLauncher?.()
      await upstreamCancelled.promise
      expect((await exitCall).kind).toBe('failed')
      expect(betaCalls).toHaveLength(1)
    } finally {
      releaseStuckCall?.()
      betaInitGate.resolve()
      await proxyRef?.shutdown()
      nativeLink.close()
      client.close()
      manager.stop('慢 sync 与取消测试收尾')
      await manager.waitUntilExit()
    }
  }, 20_000)
})
