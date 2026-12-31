/**
 * 设置真生效系统边界：HTTP 列表刷新与定制协议、停机编辑与在线编辑一致性与锁互斥、
 * Models.dev/代理一致、MCP 设置冷热消费，以及配置修改对在运行协作与执行者模型隔离。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { attachShell, createFauxGateway } from '@magic/faux'
import { sanitizePreferences } from '@magic/protocol'
import type { KernelEvent, ModelCatalogRow, NativeResponse, SettingsAction, SettingsSnapshot } from '@magic/protocol'
import {
  acquireFileLock,
  assemble,
  configStamp,
  createRecordsStore,
  createModelsDevResource,
  createSettings,
  editConfigFile,
  linkOf,
  loadConfig,
  runPathsOf,
  socketHandlers,
  startManager,
  type SettingsContext,
} from '../src/index.ts'
import { setPreferences } from '../src/state/preferences.ts'
import { createWorkEnvironment } from '../src/state/work-environment.ts'
import { magicAt, removeDir, tempDir, validConfig, writeConfig } from './support/faux-stage.ts'
import { nativeModelsDevCatalog, runOfflineSettings } from './support/native-settings.ts'
import { collaborationEngineRuntime, connectManager, waitUntil } from './support/runtime.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setupSettings() {
  const root = tempDir('magic-settings-sys-')
  const magic = magicAt(root)
  const workspace = join(root, 'workspace')
  const config = join(magic.base, 'config.json')
  mkdirSync(magic.base, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(config, JSON.stringify({ dataDir: magic.base, workspaces: [workspace] }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [] })
  cleanups.push(() => {
    store.close()
    removeDir(root)
  })
  const context: SettingsContext = {
    magic,
    environment: {},
    fetch: (input, init) =>
      String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : fetch(input, init),
  }
  const settings = createSettings(context)
  return {
    root,
    magic,
    base: magic.base,
    home: magic.home,
    config,
    settings,
    apply: async (action: SettingsAction) => {
      return settings.apply(action, configStamp(action.type === 'prefs.set' ? join(magic.base, 'preferences.json') : config))
    },
  }
}

function nativeGround() {
  const home = mkdtempSync('/tmp/magic-sn-')
  const base = join(home, '.magic')
  const configPath = join(base, 'config.json')
  mkdirSync(base)
  return { home, base, configPath, close: () => rmSync(home, { recursive: true, force: true }) }
}

describe('模型刷新设置与 MCP 消费分离', () => {
  test('显式刷新供应商与自定义协议列表、保存映射偏好与 MCP 配置对旧实例隔离', async () => {
    {
      const g = setupSettings()
      let requests = 0
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          requests++
          return Response.json({ data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }] })
        },
      })
      cleanups.push(() => server.stop(true))
      await g.apply({
        type: 'provider.save',
        provider: 'local',
        vendor: 'deepseek',
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: 'SENTINEL_REFRESH',
      })
      await g.settings.read()
      expect(requests).toBe(0)
      await g.apply({ type: 'model.refresh', provider: 'local' })
      expect(requests).toBe(1)
      expect(JSON.stringify(await g.settings.read())).toContain('deepseek-v4-pro')
      await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'local', model: 'deepseek-v4-pro' })
      await g.apply({ type: 'prefs.set', motionStyle: 'off' })
      const after = await g.settings.read()
      expect(JSON.stringify(after.catalog)).toContain('deepseek-v4-pro')
      expect(JSON.stringify(after)).not.toContain('SENTINEL_REFRESH')
      expect(requests).toBe(1)
    }

    {
      const g = setupSettings()
      const calls: { url: string; authorization: string | null }[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          calls.push({ url: new URL(request.url).pathname, authorization: request.headers.get('authorization') })
          return Response.json({ object: 'list', data: [{ id: 'Qwen-Flash', name: '快' }, { id: 'GLM' }] })
        },
      })
      cleanups.push(() => server.stop(true))
      await g.apply({
        type: 'provider.save',
        provider: 'relay',
        baseURL: `http://127.0.0.1:${server.port}/api`,
        protocol: 'responses',
        auth: 'bearer',
        apiKey: 'SENTINEL_RELAY',
      })
      await g.settings.read()
      expect(calls).toEqual([])
      const note = await g.apply({ type: 'model.refresh', provider: 'relay' })
      expect(note).toContain('模型列表与 Models.dev 资料已刷新')
      expect(calls).toEqual([{ url: '/api/models', authorization: 'Bearer SENTINEL_RELAY' }])
      const row = (await g.settings.read()).catalog[0] as ModelCatalogRow
      expect(row.modelInfo?.['Qwen-Flash']).toEqual({ id: 'Qwen-Flash', name: '快' })
      expect(row.cache?.snapshot?.models.map((one) => one.id)).toEqual(['Qwen-Flash', 'GLM'])
      expect(JSON.stringify(await g.settings.read())).not.toContain('SENTINEL_RELAY')
    }

    {
      const stdioFile = join(import.meta.dir, '../../../packages/agent-core/test/mcp/support/fake-server.ts')
      const httpFile = join(import.meta.dir, '../../../packages/agent-core/test/mcp/support/fake-http-server.ts')
      const root = tempDir('magic-mcp-settings-')
      const magic = magicAt(root)
      const workspace = join(root, 'ws')
      mkdirSync(magic.base, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      const configPath = writeConfig(magic.base, validConfig({ dataDir: magic.base }))
      const httpLog = join(root, 'http.jsonl')
      const stdioLog = join(root, 'stdio.jsonl')
      const child = Bun.spawn([process.execPath, httpFile], {
        env: { ...process.env, FAKE_MCP_HTTP_PORT: '0', FAKE_MCP_HTTP_LOG: httpLog },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
      })
      const coreSession = () => ({
        tools: [],
        gate: { decide: async () => 'approve' as const, answer: () => {}, cancelAll: () => {} },
        toolExtension: {},
        ownNoteCall: () => false,
        promptSections: () => [],
        formatRules: (b: string) => b,
        tailBlocks: [],
      })
      const openAssembly = (turns: readonly { toolCalls?: { name: string; args: Record<string, unknown> }[]; text?: string }[]) =>
        assemble({
          cwd: workspace,
          magic,
          config: loadConfig({ path: configPath, magic }),
          coding: { codingSession: coreSession },
          modelGateway: (stamper) => createFauxGateway({ stamper, turns }),
        })

      let old: ReturnType<typeof openAssembly> | undefined
      let configured: ReturnType<typeof openAssembly> | undefined
      let next: ReturnType<typeof openAssembly> | undefined
      try {
        const reader = child.stdout.getReader()
        const first = await Promise.race([
          reader.read(),
          child.exited.then(() => {
            throw new Error(`子进程提前退出（code=${child.exitCode}）`)
          }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('子进程 15s 未报端口')), 15_000)),
        ])
        const port = JSON.parse(new TextDecoder().decode(first.value)).port as number
        reader.releaseLock()

        old = openAssembly([])
        const settings = createSettings({ magic, environment: {}, fetch: globalThis.fetch })
        const save = async (action: Parameters<typeof settings.apply>[0]) =>
          settings.apply(action, (await settings.read()).stamp)
        await save({
          type: 'mcp.save',
          name: 'local',
          server: { command: process.execPath, args: [stdioFile] },
          secrets: { FAKE_MCP_LOG: stdioLog, FAKE_MCP_NAME: 'local', PRIVATE: 'DUMMY_STDIO' },
        })
        await save({
          type: 'mcp.save',
          name: 'remote',
          server: { url: `http://127.0.0.1:${port}/mcp` },
          secrets: { Authorization: 'DUMMY_HTTP' },
        })
        const read = await settings.read()
        expect('mcp' in read).toBe(false)
        expect(existsSync(httpLog)).toBe(false)
        expect(existsSync(stdioLog)).toBe(false)
        await old.ready()
        expect(old.mcpServers()).toEqual([])

        configured = openAssembly([
          { toolCalls: [{ name: 'mcp__local__echo', args: { text: 'stdio真实调用' } }] },
          { text: 'stdio已回填' },
        ])
        await configured.ready()
        expect(configured.mcpServers().map((s) => [s.server, s.state.status])).toEqual([
          ['local', 'available'],
          ['remote', 'available'],
        ])
        const shell = attachShell(configured.shell)
        await shell.submit('调用已配置的stdio服务器')
        shell.dispose()
        expect(readFileSync(stdioLog, 'utf8')).toContain('stdio真实调用')

        await save({ type: 'mcp.remove', name: 'local' })
        expect(configured.mcpServers().map((s) => s.server)).toEqual(['local', 'remote'])
        next = openAssembly([
          { toolCalls: [{ name: 'mcp__remote__echo', args: { text: 'http真实调用' } }] },
          { text: 'HTTP已回填' },
        ])
        await next.ready()
        expect(next.mcpServers().map((s) => s.server)).toEqual(['remote'])
        const nextShell = attachShell(next.shell)
        await nextShell.submit('调用保留的HTTP服务器')
        nextShell.dispose()
        expect(readFileSync(httpLog, 'utf8')).toContain('http真实调用')
      } finally {
        await old?.close()
        await configured?.close()
        await next?.close()
        if (child.exitCode === null && child.signalCode === null) {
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
        removeDir(root)
      }
    }
  }, 20_000)
})

describe('停机设置、Manager 与协作消费联调', () => {
  test('本机偏好保存与冲突拒收，不向 Engine 广播偏好事件且不创建 Agent；多动作在线与离线编辑与锁互斥一致', async () => {
    {
      const g = nativeGround()
      const prefsPath = join(g.base, 'preferences.json')
      writeFileSync(g.configPath, JSON.stringify({ dataDir: g.base }))
      const started = await startManager({
        paths: runPathsOf({ home: g.home, base: g.base }, '/tmp'),
        magic: { home: g.home, base: g.base },
        launch: {
          spawn() {
            throw new Error('设置不应创建 Agent')
          },
        },
      })
      if (started.role !== 'manager') throw new Error('管理者未启动')
      const manager = started.manager
      const client = await connectManager(manager.socketPath, { cwd: g.home })
      if (!client) throw new Error('连接失败')
      const events: KernelEvent[] = []
      client.onEvent((e) => events.push(e))
      const request = (action?: SettingsAction, stamp?: string | null) =>
        runOfflineSettings({ home: g.home, preferences: true, ...(action ? { action, stamp } : {}) })
      try {
        const before = await request()
        const saved = await request(
          { type: 'prefs.set', statusLine: { cells: ['workspace', 'session'], color: false }, motionStyle: 'off' },
          before.preferencesStamp ?? null,
        )
        expect(saved.error).toBeUndefined()
        const content = readFileSync(prefsPath, 'utf8')
        expect(JSON.parse(content)).toMatchObject({
          statusLine: { cells: ['workspace', 'session'], color: false },
          motion: { style: 'off' },
        })
        const conflict = await request({ type: 'prefs.set', motionStyle: 'starburst' }, before.preferencesStamp ?? null)
        expect(conflict.error).toContain('修改')
        expect(readFileSync(prefsPath, 'utf8')).toBe(content)

        expect(events.filter((e) => e.kind !== 'git.state')).toEqual([])
        expect((await request()).preferences!.motion).toEqual({ style: 'off' })

        writeFileSync(prefsPath, JSON.stringify({ ...JSON.parse(readFileSync(prefsPath, 'utf8')), statusLine: { cells: ['model', 'context'] } }))
        expect((await request()).preferences!.statusLine).toEqual({ cells: ['model', 'context'] })
        expect(events.filter((e) => e.kind !== 'git.state')).toEqual([])
        expect(manager.executors()).toEqual([])
      } finally {
        client.close()
        manager.stop('settings 测试收尾')
        await manager.waitUntilExit()
        g.close()
      }
    }

    {
      const g = nativeGround()
      const prefsPath = join(g.base, 'preferences.json')
      const env = { MAGIC_LOCAL_API_KEY: 'ENV_SECRET_SENTINEL', MAGIC_VOICE_API_KEY: 'VOICE_ENV_SECRET_SENTINEL' }
      const settings = createSettings({
        magic: { base: g.base, home: g.home },
        environment: env,
        fetch: async () => {
          throw new Error('本地编辑不得联网')
        },
      })
      const actions: SettingsAction[] = [
        { type: 'provider.save', provider: 'local', baseURL: 'http://localhost:9010/custom/v1', auth: 'none', protocol: 'responses' },
        {
          type: 'model.override',
          provider: 'local',
          model: '原始型号/Case-Sensitive',
          override: {
            limits: { maxContextTokens: 40000, maxInputTokens: 32000, maxOutputTokens: 8000 },
            reasoningSupport: { disable: true, default: 'on', levels: ['minimal', 'low', 'private'], budget: { minTokens: 1024 } },
          },
        },
        { type: 'model.configure', provider: 'local', model: '原始型号/Case-Sensitive', choice: 'cantrip', initialize: true },
        { type: 'role.save', id: 'review', role: { name: '审查', instructions: '只检查指定内容', tools: [], model: { choice: 'spell', reasoning: { mode: 'off' } } } },
        { type: 'mcp.save', name: 'local', server: { command: 'echo', args: ['中文'] }, secrets: { PRIVATE_TOKEN: 'MCP_SECRET_SENTINEL' } },
        { type: 'sources.set', source: 'rules.sources', paths: ['~/规则', '/tmp/来源'] },
        { type: 'workspace.set', roots: [g.home] },
        { type: 'prefs.set', statusLine: { cells: ['workspace', 'model'], color: false }, motionStyle: 'off', theme: { preset: 'warm-carbon' } },
        { type: 'prefs.set', voice: true, voiceConfig: { backend: 'openai', openai: {
          baseURL: 'http://localhost:8010/test/../v1/', model: ' test ', apiKey: 'VOICE_SECRET_SENTINEL', timeoutMs: 1000, language: ' zh ',
        } } },
        { type: 'prefs.set', voiceConfig: { backend: 'system', openai: { language: null, timeoutMs: null } } },
        { type: 'prefs.set', voiceConfig: { backend: 'openai' } },
        { type: 'prefs.set', voiceConfig: { openai: { baseURL: 'http://localhost:8011/v1' } } },
        { type: 'prefs.set', voiceConfig: { openai: { apiKey: 'VOICE_SECRET_SENTINEL' } } },
        { type: 'prefs.set', voiceConfig: { openai: { apiKey: null } } },
        { type: 'prefs.set', theme: { mode: 'light' } },
        { type: 'prefs.set', theme: { preset: 'crisp-obsidian' } },
        { type: 'diagnostics.set', debugMode: true, logLevel: 'trace' },
        { type: 'provider.save', provider: 'local', name: '重命名', apiKey: 'KEY_SECRET_SENTINEL' },
        { type: 'model.override', provider: 'local', model: '原始型号/Case-Sensitive', override: null },
        { type: 'role.remove', id: 'review' },
        { type: 'mcp.remove', name: 'local' },
        { type: 'workspace.set', roots: null },
        { type: 'prefs.set', motionStyle: 'starburst' },
      ]
      writeFileSync(g.configPath, JSON.stringify({ future: { nested: ['保留', { enabled: true }] } }), { mode: 0o600 })
      writeFileSync(prefsPath, JSON.stringify({ future: { retained: '保留偏好' } }), { mode: 0o600 })
      try {
        for (const action of actions) {
          const targetPath = action.type === 'prefs.set' ? prefsPath : g.configPath
          const before = readFileSync(targetPath, 'utf8')
          const expectedNote = await settings.apply(action, configStamp(targetPath))
          const expected = JSON.parse(readFileSync(targetPath, 'utf8'))
          writeFileSync(targetPath, before)
          const result = await runOfflineSettings({ ...g, action, stamp: configStamp(targetPath) }, env)
          expect(result.error).toBeUndefined()
          if (action.type === 'mcp.save' || action.type === 'mcp.remove' || action.type === 'sources.set') {
            expect(expectedNote).toContain('自动热加载')
            expect(result.note).toBe(expectedNote)
          } else if (action.type === 'workspace.set') {
            expect(expectedNote).toContain('下次装配')
            expect(result.note).toBe(expectedNote)
          }
          if (action.type === 'prefs.set' && action.voiceConfig) expect(result.note).toBe(expectedNote)
          expect(JSON.parse(readFileSync(targetPath, 'utf8'))).toEqual(expected)
          if (action.type === 'prefs.set') {
            expect(result.snapshot).toBeUndefined()
            expect(result.preferences).toEqual(sanitizePreferences(expected, env))
          } else {
            const read = await settings.read()
            expect(result.snapshot?.configuration).toEqual(read.configuration)
            expect(result.snapshot?.catalog).toEqual(read.catalog)
            expect(result.preferences).toBeUndefined()
          }
          expect(JSON.stringify(result)).not.toMatch(/(?:KEY|ENV|MCP|VOICE)_SECRET_SENTINEL/)
          expect(statSync(targetPath).mode & 0o777).toBe(0o600)
        }
        for (const action of [
          { type: 'provider.save', provider: 'local', baseURL: 'https://user:password@example.com', apiKey: 'KEY_SECRET_SENTINEL' },
          { type: 'model.override', provider: 'local', model: 'm', override: { limits: { maxInputTokens: 100, maxContextTokens: 50 } } },
          { type: 'role.save', id: 'bad', role: { name: '错误', instructions: '保留草稿', model: { reasoning: { mode: 'off' } } } },
        ] as SettingsAction[]) {
          const before = readFileSync(g.configPath, 'utf8')
          const stamp = configStamp(g.configPath)
          await expect(settings.apply(action, stamp)).rejects.toThrow()
          const result = await runOfflineSettings({ ...g, action, stamp }, env)
          expect(result.error).toBeDefined()
          expect(readFileSync(g.configPath, 'utf8')).toBe(before)
          expect(JSON.stringify(result)).not.toContain('KEY_SECRET_SENTINEL')
        }
      } finally {
        g.close()
      }
    }

    {
      const g = nativeGround()
      const alias = join(g.home, 'alias')
      writeFileSync(g.configPath, '{}')
      symlinkSync(g.base, alias, 'dir')
      try {
        const req = { home: g.home }
        const stamp = configStamp(g.configPath)
        expect((await runOfflineSettings(req)).snapshot?.stamp).toBe(stamp)
        const held = await acquireFileLock(join(alias, 'config.json'))
        try {
          const blocked = await runOfflineSettings({ ...req, stamp, action: { type: 'diagnostics.set', debugMode: true } })
          expect(blocked.error).toContain('正在写入')
        } finally {
          held.release()
        }
        expect(readFileSync(g.configPath, 'utf8')).toBe('{}')
        expect((await runOfflineSettings({ ...req, stamp, action: { type: 'diagnostics.set', debugMode: true } })).error).toBeUndefined()
        expect((await editConfigFile({ path: g.configPath, expectedStamp: stamp, update: (raw) => ({ ok: true, raw: { ...raw, debugMode: false } }) })).ok).toBe(false)
      } finally {
        g.close()
      }
    }
  }, 60_000)

  test('Models.dev 检索、跨端协议/代理缓存共享、坏 JSON 与指纹冲突及非拦截持久化', async () => {
    {
      const g = nativeGround()
      const catalog = {
        alibaba: {
          api: 'https://dashscope.example/v1',
          models: {
            'qwen-flash': { id: 'qwen-flash', name: 'Qwen Flash', limit: { context: 128_000, output: 8_192 }, modalities: { input: ['text'], output: ['text'] }, tool_call: true, last_updated: '2026-09-01' },
            'qwen-max': { id: 'qwen-max' },
          },
        },
        zhipu: { models: { 'glm-4': { id: 'glm-4', name: '智谱四' }, 'GLM-4-Air': { id: 'GLM-4-Air', name: '空气' } } },
      }
      mkdirSync(join(g.base, 'cache'), { recursive: true })
      writeFileSync(join(g.base, 'cache', 'models.dev.json'), JSON.stringify({ fetchedAt: 1_700_000_000_000, data: catalog }))
      writeFileSync(g.configPath, JSON.stringify({ providers: { relay: { baseURL: 'https://relay.test/api', protocol: 'responses', auth: 'bearer', apiKey: 'SYNTHETIC' } } }))
      const settings = createSettings({
        magic: { base: g.base, home: g.home },
        environment: {},
        fetch: async () => {
          throw new Error('检索不得联网')
        },
      })
      try {
        for (const query of ['glm', 'flash', 'qwen', 'nothing-here']) {
          const native = await runOfflineSettings({ ...g, query })
          const ts = await settings.searchModelsDev(query)
          expect(native.matches).toEqual(ts.matches)
          expect(native.note ?? undefined).toBe(ts.note)
        }
        rmSync(join(g.base, 'cache', 'models.dev.json'))
        const missing = await runOfflineSettings({ ...g, query: 'glm' })
        expect(missing.note).toContain('尚未获取 Models.dev 资料')

        const prefsPath = join(g.base, 'preferences.json')
        writeFileSync(g.configPath, '{ broken')
        const bad = await runOfflineSettings({ ...g, stamp: configStamp(g.configPath), action: { type: 'diagnostics.set', debugMode: true } }, {})
        expect(bad.error).toBeDefined()
        writeFileSync(g.configPath, '{}')
        const read = await runOfflineSettings(g, {})
        writeFileSync(g.configPath, '{"debugMode":true}')
        expect((await runOfflineSettings({ ...g, stamp: read.snapshot!.stamp, action: { type: 'diagnostics.set', debugMode: false } }, {})).error).toBeDefined()
        writeFileSync(prefsPath, '{ broken-prefs')
        expect((await runOfflineSettings({ ...g, stamp: configStamp(prefsPath), action: { type: 'prefs.set', motionStyle: 'off' } }, {})).error).toBeDefined()
      } finally {
        g.close()
      }
    }

    {
      const g = nativeGround()
      const requests: string[] = []
      let hold: Promise<void> | undefined
      let release: (() => void) | undefined
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          requests.push(request.headers.get('authorization') ?? '')
          if (hold) await hold
          return Response.json({
            data: [{ id: 'deepseek-chat', name: '受控列表', context_window: 64000, max_output_tokens: 4096, capabilities: { tools: true }, reasoning: { disable: true, default: 'off' } }],
          })
        },
      })
      const settings = createSettings({
        magic: { base: g.base, home: g.home },
        environment: {},
        fetch: (input, init) => (String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : fetch(input, init)),
      })
      const row = (snap: Pick<SettingsSnapshot, 'catalog'>) => snap.catalog[0] as ModelCatalogRow
      const native = (action?: SettingsAction) =>
        runOfflineSettings({
          ...g,
          ...(action ? { action, stamp: action.type === 'prefs.set' ? configStamp(join(g.base, 'preferences.json')) : configStamp(g.configPath) } : {}),
        })
      try {
        writeFileSync(g.configPath, JSON.stringify({ providers: { official: { vendor: 'deepseek', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'FIRST_SECRET' } } }))
        const refresh = () => settings.apply({ type: 'model.refresh', provider: 'official' }, configStamp(g.configPath))
        await refresh()
        const refreshed = await native()
        expect(row(refreshed.snapshot!).cache?.snapshot?.models[0]?.limits?.maxContextTokens).toBe(64000)
        expect(row(await settings.read()).cache).toEqual(row(refreshed.snapshot!).cache)

        hold = new Promise<void>((r) => {
          release = r
        })
        const late = refresh()
        await waitUntil(() => requests.length === 2, 'second refresh in flight')
        expect((await native({ type: 'provider.save', provider: 'official', apiKey: 'SECOND_SECRET' })).error).toBeUndefined()
        release!()
        await late
        hold = undefined
        expect(row((await native()).snapshot!).cache?.snapshot?.models[0]?.id).toBe('deepseek-chat')
        await settings.apply({ type: 'model.refresh', provider: 'official' }, configStamp(g.configPath))
        expect(requests).toEqual(['Bearer FIRST_SECRET', 'Bearer FIRST_SECRET', 'Bearer SECOND_SECRET'])
        expect(JSON.stringify(await native())).not.toMatch(/FIRST_SECRET|SECOND_SECRET/)
      } finally {
        release?.()
        await server.stop(true)
        g.close()
      }
    }

    {
      const g = nativeGround()
      const tunnels: string[] = []
      const model = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ data: [{ id: 'deepseek-chat' }] }) })
      const proxy = createServer()
      proxy.on('connect', (request, client, head) => {
        tunnels.push(request.url!)
        const upstream = connect(model.port!, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length) upstream.write(head)
          upstream.pipe(client)
          client.pipe(upstream)
        })
        client.on('error', () => upstream.destroy())
        upstream.on('error', () => client.destroy())
      })
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
      const address = proxy.address() as { port: number }
      const refresh = async (baseURL: string, environment: Record<string, string>) => {
        writeFileSync(g.configPath, JSON.stringify({ providers: { official: { vendor: 'deepseek', baseURL, apiKey: 'LOCAL_ONLY' } } }))
        const network = createWorkEnvironment(environment)
        try {
          const settings = createSettings({
            magic: g, environment,
            fetch: (input, init) => String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : network.fetch(input, init),
          })
          return await settings.apply({ type: 'model.refresh', provider: 'official' }, configStamp(g.configPath))
        } finally {
          await network.close()
        }
      }
      try {
        await refresh('http://native-models.invalid/v1', { http_proxy: `http://127.0.0.1:${address.port}`, NO_PROXY: '127.0.0.1' })
        expect(tunnels).toEqual(['native-models.invalid:80'])
        await refresh(`http://127.0.0.1:${model.port}/v1`, { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' })
        expect(tunnels).toHaveLength(1)
        await expect(refresh('http://native-models.invalid/v1', { ALL_PROXY: 'http://127.0.0.1:1' })).rejects.toThrow()
      } finally {
        proxy.closeAllConnections()
        await new Promise<void>((resolve) => proxy.close(() => resolve()))
        await model.stop(true)
        g.close()
      }
    }

    {
      const g = nativeGround()
      const id = 'MiniMax-M3.1-Flash'
      const fetchCatalog: SettingsContext['fetch'] = async (input) => {
        expect(String(input)).toBe('https://models.dev/api.json')
        return Response.json(nativeModelsDevCatalog)
      }
      const settings = createSettings({ magic: g, environment: {}, fetch: fetchCatalog })
      try {
        writeFileSync(
          g.configPath,
          JSON.stringify({
            providers: {
              official: { vendor: 'minimax', modelOverrides: { [`${id}-Preview`]: {} } },
              private: { baseURL: 'https://private.invalid/v1', modelOverrides: { [id]: {} } },
            },
            models: { spell: { provider: 'official', model: id } },
          }),
        )
        await createModelsDevResource(g.base, fetchCatalog).refresh()
        const native = await runOfflineSettings(g)
        const row = native.snapshot!.catalog[0] as ModelCatalogRow
        expect(row.modelInfo?.[id]?.limits).toEqual({ maxContextTokens: 1_000_000, maxOutputTokens: 512_000 })
        expect(row.effectiveReasoning?.[id]).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'] })
        expect(row.modelInfo?.[`${id}-Preview`]).toBeUndefined()
        expect((native.snapshot!.catalog[1] as ModelCatalogRow).modelInfo?.[id]).toBeUndefined()
        const ts = (await settings.read()).catalog[0] as ModelCatalogRow
        expect(row.modelInfo).toEqual(ts.modelInfo)

        const file = join(g.base, 'cache/models.dev.json')
        const cached = JSON.parse(readFileSync(file, 'utf8'))
        cached.data['minimax-cn'].models[id].limit.output = 500_000
        writeFileSync(file, JSON.stringify(cached))
        expect(((await runOfflineSettings(g)).snapshot!.catalog[0] as ModelCatalogRow).modelInfo?.[id]?.limits?.maxOutputTokens).toBe(500_000)

        const saved = await runOfflineSettings({ ...g, stamp: configStamp(g.configPath), action: { type: 'model.configure', provider: 'official', model: 'unlisted-model', choice: 'cantrip' } })
        expect(saved.error).toBeUndefined()
        await expect(settings.apply({ type: 'model.refresh', provider: 'private' }, configStamp(g.configPath))).rejects.toThrow()
        expect(((await runOfflineSettings(g)).snapshot!.catalog[0] as ModelCatalogRow).modelInfo?.[id]?.limits?.maxOutputTokens).toBe(512_000)
        expect(statSync(file).mode & 0o777).toBe(0o600)
      } finally {
        g.close()
      }
    }
  }, 60_000)

  test('原生设置保存后新成员采用新档位与思考参数，在运行成员与协调者保留旧组合且阻止切换数据目录', async () => {
    const held = Promise.withResolvers<void>()
    const newHeld = Promise.withResolvers<void>()
    const f = await collaborationEngineRuntime('settings-consumption', async (call) => {
      if (call.model === 'member-model') {
        await held.promise
        return { text: '原成员保留原组合' }
      }
      if (call.model === 'descendant-model') {
        await newHeld.promise
        return { text: '新角色采用已保存档位' }
      }
      if (call.index === 0) {
        return {
          tool: 'agent',
          args: { action: 'spawn', name: 'worker-a', brief: '核对回调兼容', model: { choice: 'spell' } },
        }
      }
      if (call.index === 2) {
        return {
          tool: 'agent',
          args: { action: 'spawn', name: 'reviewer-a', role: 'reviewer', brief: '检查新配置消费' },
        }
      }
      return { text: '入口仍保持 entry-model' }
    })
    const identity = f.manager.identity
    const link = linkOf<NativeResponse>(await Bun.connect({ unix: f.manager.socketPath, socket: socketHandlers() }) as never)
    const responses: NativeResponse[] = []
    link.onMessage((v) => responses.push(v))
    let stamp: string | null = null
    let preferencesStamp: string | null = null
    async function request(action?: SettingsAction) {
      const targetStamp = action?.type === 'prefs.set' ? preferencesStamp : stamp
      const result = await runOfflineSettings(
        { home: f.root, ...(action ? { stamp: targetStamp, action } : {}) },
        {},
      )
      if (result.snapshot) stamp = result.snapshot.stamp
      if (result.preferences) preferencesStamp = result.preferencesStamp ?? null
      return result
    }
    try {
      link.send({ t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base })
      await waitUntil(() => responses.some((v) => v.t === 'native.welcome'), 'welcome')
      expect((await request()).snapshot).toBeDefined()
      f.client.send({ type: 'input.submit', text: '先委派一个独立成员。' })
      await waitUntil(() => f.requests('member-model').length === 1 && f.members().some((m) => m.name !== 'coordinator'), 'old member spawned')
      const oldMember = f.members().find((m) => m.name !== 'coordinator')!

      const runtimeReq = crypto.randomUUID()
      link.send({ t: 'native.runtime.read', request: runtimeReq })
      await waitUntil(() => responses.some((v) => v.t === 'native.runtime.result' && v.request === runtimeReq && v.canChangeData === false), 'canChangeData=false')

      expect((await request({ type: 'model.configure', choice: 'spell', provider: 'controlled', model: 'descendant-model' })).error).toBeUndefined()
      expect((await request({ type: 'model.configure', choice: 'cantrip', provider: 'controlled', model: 'descendant-model' })).error).toBeUndefined()
      expect((await request({ type: 'role.save', id: 'reviewer', role: { name: '审查者', instructions: '按规则审查', tools: [], model: { choice: 'spell', reasoning: { mode: 'off' } } } })).error).toBeUndefined()
      expect((await request({ type: 'prefs.set', motionStyle: 'off' })).error).toBeUndefined()
      expect(JSON.parse(readFileSync(join(identity.base, 'preferences.json'), 'utf8'))).toMatchObject({ motion: { style: 'off' } })

      expect(f.store.collaboration.getMember(f.collaboration()!.collabId, oldMember.name)?.model?.model).toBe('member-model')
      await waitUntil(() => f.manager.runs().find((one) => one.session === f.session())?.state === 'idle', 'coordinator idle')
      f.client.send({ type: 'input.submit', text: '再按 reviewer 角色创建新成员检查。' })
      await waitUntil(() => f.requests('descendant-model').length === 1, 'reviewer outbound')

      const body = f.requests('descendant-model')[0]!.body
      expect(body['reasoning_effort']).toBe('none')
      const toolNames = (body['tools'] as { function: { name: string } }[]).map((tool) => tool.function.name)
      expect(toolNames).toContain('board')
      expect(toolNames).toContain('plan')
      expect(toolNames).not.toContain('agent')
      expect(toolNames).not.toContain('background')
      expect(f.store.collaboration.getMember(f.collaboration()!.collabId, 'coordinator')?.model?.model).toBe('entry-model')
    } finally {
      held.resolve()
      newHeld.resolve()
      link.close()
      await f.close()
    }
  }, 30_000)

  test('setPreferences 修改同字段损坏值拒写，且符号链接目标更新保留链接', async () => {
    const g = nativeGround()
    try {
      const prefsPath = join(g.base, 'preferences.json')
      writeFileSync(prefsPath, JSON.stringify({ motion: { style: 'invalid' } }))
      const corruptMotion = await setPreferences({ path: prefsPath, request: { motionStyle: 'off' } })
      expect(corruptMotion.ok).toBe(false)
      expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({ motion: { style: 'invalid' } })

      writeFileSync(prefsPath, JSON.stringify({ inputMode: 123 }))
      const corruptMode = await setPreferences({ path: prefsPath, request: { inputMode: 'insert' } })
      expect(corruptMode.ok).toBe(false)
      expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({ inputMode: 123 })

      rmSync(prefsPath)
      const externalDir = join(g.home, 'dotfiles')
      const realPrefs = join(externalDir, 'preferences.json')
      mkdirSync(externalDir, { recursive: true })
      writeFileSync(realPrefs, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      symlinkSync(realPrefs, prefsPath)

      const symSave = await setPreferences({ path: prefsPath, request: { inputMode: 'insert' } })
      expect(symSave.ok).toBe(true)
      expect(lstatSync(prefsPath).isSymbolicLink()).toBe(true)
      expect(JSON.parse(readFileSync(realPrefs, 'utf8'))).toEqual({
        motion: { style: 'dots' },
        inputMode: 'insert',
      })

      // 被拒写入（非法补丁 / 过期指纹）不得替悬空符号链接创建目标父目录
      const missingDir = join(g.home, 'never-created-dir')
      const danglingLink = join(g.base, 'dangling-prefs.json')
      symlinkSync(join(missingDir, 'preferences.json'), danglingLink)
      const badPatch = await setPreferences({ path: danglingLink, request: { inputMode: 'bogus' as never } })
      expect(badPatch.ok).toBe(false)
      expect(existsSync(missingDir)).toBe(false)
      const staleStamp = await setPreferences({
        path: danglingLink,
        expectedStamp: 'stale-stamp',
        request: { inputMode: 'insert' },
      })
      expect(staleStamp.ok).toBe(false)
      expect(existsSync(missingDir)).toBe(false)
    } finally {
      g.close()
    }
  })
})
