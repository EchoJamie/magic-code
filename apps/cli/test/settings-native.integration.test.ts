import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { acquireFileLock, configStamp, editConfigFile } from '@magic/state'
import { expect, test } from 'bun:test'
import { createWorkspaceService } from '@magic/resources'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent, SettingsAction, SettingsSnapshot, ModelCatalogRow } from '@magic/contracts'
import { startManager } from '@magic/host'
import { runPathsOf } from '@magic/host'
import { connectManager } from '@magic/host'
import { clientTransport } from '../src/run/terminal.ts'
import { terminalSettings } from '@magic/host'
import { nativeModelsDevCatalog, holdNativeSettingsLock, runNativeSettings } from './native-settings-fixture.ts'
import { createSettings } from '@magic/host'
import { statusLinePreview } from '@magic/shell'
import { cliGround, waitFor } from './resident-cli-fixture.ts'

test('Swift 原生配置保存与真实 Engine 动态采用、TUI 本地保存、双入口冲突；不装配 Agent', async () => {
  const g = cliGround(), magic = { base: g.base, home: g.home }, path = join(g.base, 'config.json'), prefsPath = join(g.base, 'preferences.json')
  const started = await startManager({ paths: runPathsOf(magic, g.root), magic, launch: { spawn() { throw new Error('设置不应创建 Agent') } } })
  if (started.role !== 'manager') throw new Error('管理者未启动')
  const manager = started.manager
  const client = await connectManager(manager.socketPath, { cwd: g.root })
  if (!client) throw new Error('TUI 连接失败')
  const events: KernelEvent[] = [], terminal = terminalSettings(clientTransport(client), magic, createWorkspaceService({ roots: [g.root] }))
  terminal.subscribe(e => events.push(e))
  const request = (action?: SettingsAction, stamp?: string | null) => runNativeSettings({ request: crypto.randomUUID(), home: g.home, base: g.base, configPath: path, ...(action ? { action, stamp } : {}) }, {})
  try {
    const before = (await request()).snapshot!
    const saved = await request({ type: 'prefs.set', statusLine: { cells: ['workspace', 'session'], color: false }, motionStyle: 'off' }, before.preferencesStamp ?? null)
    expect(saved.saved).toBe(true)
    await waitFor(() => events.some(e => e.kind === 'prefs.state' && e.data.spinnerStyle === 'off'))
    const content = readFileSync(prefsPath, 'utf8')
    const conflict = await request({ type: 'prefs.set', motionStyle: 'starburst' }, before.preferencesStamp ?? null)
    expect(conflict.saved).toBe(false); expect(conflict.error).toContain('修改'); expect(readFileSync(prefsPath, 'utf8')).toBe(content)
    events.length = 0
    terminal.send({ type: 'prefs.set', motionStyle: 'starburst' })
    await waitFor(() => events.some(e => e.kind === 'prefs.state' && e.data.spinnerStyle !== 'off'))
    expect((await request()).snapshot!.configuration.motion).toEqual({})
    events.length = 0
    writeFileSync(prefsPath, JSON.stringify({ ...JSON.parse(readFileSync(prefsPath, 'utf8')), statusLine: { cells: ['model', 'context'] } }))
    await waitFor(() => events.some(e => e.kind === 'prefs.state' && e.data.statusLine?.cells[0] === 'model'))
    expect((await request()).snapshot!.configuration.statusLine).toEqual({ cells: ['model', 'context'] })
    expect(manager.executors()).toEqual([])
  } finally { client.close(); manager.stop('settings 测试收尾'); await manager.waitUntilExit(); g.close() }
}, 60000)

test('TS 与 Swift 按同一文件格式交叉编辑，字段校验、凭据隐藏及未知字段保留一致', async () => {
  const g = ground(), prefsPath = join(g.base, 'preferences.json'), env = { MAGIC_LOCAL_API_KEY: 'ENV_SECRET_SENTINEL' }
  const settings = createSettings({ magic: g, environment: env, fetch: async () => { throw new Error('本地编辑不得联网') } })
  const actions: SettingsAction[] = [
    { type: 'provider.save', provider: 'local', baseURL: 'http://localhost:9010/custom/v1', auth: 'none', protocol: 'responses' },
    { type: 'model.override', provider: 'local', model: '原始型号/Case-Sensitive', override: { limits: { maxContextTokens: 40000, maxInputTokens: 32000, maxOutputTokens: 8000 }, reasoningSupport: { disable: true, default: 'on', levels: ['minimal', 'low', 'private'], budget: { minTokens: 1024 } } } },
    { type: 'model.configure', provider: 'local', model: '原始型号/Case-Sensitive', choice: 'cantrip', initialize: true },
    { type: 'role.save', id: 'review', role: { name: '审查', instructions: '只检查指定内容', tools: [], model: { choice: 'spell', reasoning: { mode: 'off' } } } },
    { type: 'mcp.save', name: 'local', server: { command: 'echo', args: ['中文'] }, secrets: { PRIVATE_TOKEN: 'MCP_SECRET_SENTINEL' } },
    { type: 'sources.set', source: 'rules.sources', paths: ['~/规则', '/tmp/来源'] },
    { type: 'workspace.set', roots: [g.home] },
    { type: 'coordination.set', ackTimeoutMs: 3600000 },
    { type: 'prefs.set', statusLine: { cells: ['workspace', 'model'], color: false }, motionStyle: 'off', theme: { preset: 'warm-carbon' } },
    { type: 'prefs.set', theme: { mode: 'light' } },
    { type: 'prefs.set', theme: { preset: 'crisp-obsidian' } },
    { type: 'diagnostics.set', debugMode: true, logLevel: 'trace' },
    { type: 'provider.save', provider: 'local', name: '重命名', apiKey: 'KEY_SECRET_SENTINEL' },
    { type: 'model.override', provider: 'local', model: '原始型号/Case-Sensitive', override: null },
    { type: 'role.remove', id: 'review' }, { type: 'mcp.remove', name: 'local' },
    { type: 'coordination.set', ackTimeoutMs: null },
    { type: 'workspace.set', roots: null }, { type: 'prefs.set', motionStyle: 'starburst' },
  ]
  writeFileSync(g.configPath, JSON.stringify({ future: { nested: ['保留', { enabled: true }] } }), { mode: 0o600 })
  writeFileSync(prefsPath, JSON.stringify({ future: { retained: '保留偏好' } }), { mode: 0o600 })
  try {
    for (const action of actions) {
      const targetPath = action.type === 'prefs.set' ? prefsPath : g.configPath
      const before = readFileSync(targetPath, 'utf8')
      await settings.apply(action, configStamp(targetPath))
      const expected = JSON.parse(readFileSync(targetPath, 'utf8'))
      writeFileSync(targetPath, before)
      const result = await runNativeSettings({ ...g, action, stamp: configStamp(targetPath) }, env)
      expect(result.error).toBeUndefined(); expect(result.saved).toBe(true)
      expect(JSON.parse(readFileSync(targetPath, 'utf8'))).toEqual(expected)
      expect(result.snapshot?.stamp).toBe(configStamp(g.configPath))
      expect(result.snapshot?.preferencesStamp ?? null).toBe(configStamp(prefsPath))
      expect(result.snapshot?.configuration).toEqual((await settings.read()).configuration)
      expect(result.snapshot?.catalog).toEqual((await settings.read()).catalog)
      expect(JSON.stringify(result)).not.toMatch(/(?:KEY|ENV|MCP)_SECRET_SENTINEL/)
      expect(statSync(targetPath).mode & 0o777).toBe(0o600)
    }
    for (const action of [
      { type: 'provider.save', provider: 'local', baseURL: 'https://user:password@example.com', apiKey: 'KEY_SECRET_SENTINEL' },
      { type: 'model.override', provider: 'local', model: 'm', override: { limits: { maxInputTokens: 100, maxContextTokens: 50 } } },
      { type: 'role.save', id: 'bad', role: { name: '错误', instructions: '保留草稿', model: { reasoning: { mode: 'off' } } } },
    ] as SettingsAction[]) {
      const before = readFileSync(g.configPath, 'utf8'), stamp = configStamp(g.configPath)
      await expect(settings.apply(action, stamp)).rejects.toThrow()
      const result = await runNativeSettings({ ...g, action, stamp }, env)
      expect(result.saved).toBe(false); expect(result.error).toBeDefined(); expect(readFileSync(g.configPath, 'utf8')).toBe(before)
      expect(JSON.stringify(result)).not.toContain('KEY_SECRET_SENTINEL')
    }
  } finally { g.close() }
}, 60000)

test('角色保存两端一致：能力与可解析性不拦，结构冲突两端都拒', async () => {
  const g = ground()
  const settings = createSettings({ magic: g, environment: {}, fetch: async () => { throw new Error('本地编辑不得联网') } })
  try {
    writeFileSync(g.configPath, JSON.stringify({
      providers: {
        local: { baseURL: 'https://local.invalid/v1', protocol: 'responses', auth: 'none',
          modelOverrides: { chatless: { capabilities: { chat: false } } } },
        unlisted: { vendor: 'no-such-vendor' },
      },
      models: {
        default: { provider: 'local', model: 'chatless' },
        spell: { provider: 'unlisted', model: 'mystery' },
      },
    }))
    // 档位未配置、chat=false／思考未知、官方适配不可解析——两端都照存。
    for (const action of [
      { type: 'role.save', id: 'future', role: { name: '先定义', instructions: '稍后补模型', model: { choice: 'cantrip' } } },
      { type: 'role.save', id: 'chatless', role: { name: '无对话', instructions: '先存模板', model: { choice: 'cantrip', reasoning: { mode: 'level', level: 'xhigh' } } } },
      { type: 'role.save', id: 'unlisted', role: { name: '未列型号', instructions: '稍后核对', model: { choice: 'spell', reasoning: { mode: 'off' } } } },
    ] as SettingsAction[]) {
      const before = readFileSync(g.configPath, 'utf8')
      await settings.apply(action, configStamp(g.configPath))
      const expected = JSON.parse(readFileSync(g.configPath, 'utf8'))
      writeFileSync(g.configPath, before)
      const result = await runNativeSettings({ ...g, action, stamp: configStamp(g.configPath) }, {})
      expect(result.error).toBeUndefined(); expect(result.saved).toBe(true)
      expect(JSON.parse(readFileSync(g.configPath, 'utf8'))).toEqual(expected)
    }
    // 缺档位与未知思考模式这类结构冲突——两端都拒，且不落盘。
    for (const action of [
      { type: 'role.save', id: 'bad', role: { name: '缺档位', instructions: '只写思考', model: { reasoning: { mode: 'off' } } } },
      { type: 'role.save', id: 'bad', role: { name: '未知思考', instructions: '拼错模式', model: { choice: 'cantrip', reasoning: { mode: 'telepathy' } } } },
    ] as unknown as SettingsAction[]) {
      const before = readFileSync(g.configPath, 'utf8')
      await expect(settings.apply(action, configStamp(g.configPath))).rejects.toThrow()
      const result = await runNativeSettings({ ...g, action, stamp: configStamp(g.configPath) }, {})
      expect(result.saved).toBe(false); expect(result.error).toBeDefined()
      expect(readFileSync(g.configPath, 'utf8')).toBe(before)
    }
  } finally { g.close() }
}, 60000)

test('两端对规范化目录别名使用同一把锁；任一端持锁时另一端不能覆盖', async () => {
  const g = ground(), alias = join(g.home, 'alias')
  writeFileSync(g.configPath, '{}'); symlinkSync(g.base, alias, 'dir')
  try {
    const request = { ...g, configPath: join(alias, 'config.json') }, stamp = configStamp(g.configPath)
    expect((await runNativeSettings(request)).snapshot?.stamp).toBe(stamp)
    const held = await acquireFileLock(g.configPath)
    try {
      const blocked = await runNativeSettings({ ...request, stamp, action: { type: 'diagnostics.set', debugMode: true } })
      expect(blocked.saved).toBe(false); expect(blocked.error).toContain('正在写入')
    } finally { held.release() }
    const release = await holdNativeSettingsLock(request)
    try {
      const blocked = await editConfigFile({ path: g.configPath, expectedStamp: stamp, update: raw => ({ ok: true, raw: { ...raw, debugMode: true } }) })
      expect(blocked.ok).toBe(false); expect(readFileSync(g.configPath, 'utf8')).toBe('{}')
    } finally { await release() }
    const saved = await runNativeSettings({ ...request, stamp, action: { type: 'diagnostics.set', debugMode: true } })
    expect(saved.saved).toBe(true)
    const stale = await editConfigFile({ path: g.configPath, expectedStamp: stamp, update: raw => ({ ok: true, raw: { ...raw, debugMode: false } }) })
    expect(stale.ok).toBe(false)
    expect(JSON.parse(readFileSync(g.configPath, 'utf8'))).toEqual({ debugMode: true })
  } finally { g.close() }
}, 60000)

test('原生状态行预览与 TUI 的列宽、排序、截断和颜色样本一致', async () => {
  const g = ground()
  try {
    // **窄列宽（65 及以下）不锚定**（2026-12-03 裁定）：截断/降级行为在窄宽下的差异属附带
    // 兼容——原生侧不同步，两边在窄宽下的输出差异不视为契约破坏。锚定常规使用面（90/120）。
    for (const columns of [90, 120]) for (const cells of [[], ['session', 'context'], ['session', 'branch', 'model', 'context'], ['workspace', 'model', 'reasoning', 'context', 'session']] as const) {
      for (const color of [false, true]) {
        const preview = { columns, statusLine: { cells, color }, reducedMotion: columns % 2 === 0 }
        const result = await runNativeSettings({ ...g, preview })
        expect(result.error).toBeUndefined()
        expect(result.snapshot?.preview).toEqual(statusLinePreview(preview.statusLine, columns, preview.reducedMotion))
      }
    }
  } finally { g.close() }
}, 60000)
function ground() {
  const home = mkdtempSync(join(tmpdir(), 'magic-settings-offline-')), base = join(home, '.magic'), configPath = join(base, 'config.json')
  mkdirSync(base)
  return { home, base, configPath, request: crypto.randomUUID(), close: () => rmSync(home, { recursive: true, force: true }) }
}

test('原生保存不再因协议兼容或对话能力拒绝：官方提示外的型号照旧落盘', async () => {
  const g = ground()
  const native = (action: SettingsAction) => runNativeSettings({ ...g, action, stamp: configStamp(g.configPath) }, {})
  try {
    // 官方 DeepSeek 连接（Responses 在官方支持提示里）。
    const saved = await native({ type: 'provider.save', provider: 'ds', vendor: 'deepseek', region: 'official', protocol: 'responses' })
    expect(saved.error).toBeUndefined(); expect(saved.saved).toBe(true)
    // 型号不在官方提示里也不再抛「模型不支持所选官方协议或区域」——映射照旧落盘。
    const mapped = await native({ type: 'model.configure', provider: 'ds', model: 'deepseek-v4-pro', choice: 'cantrip' })
    expect(mapped.error).toBeUndefined(); expect(mapped.saved).toBe(true)
    // 型号明确不支持对话也不再拦保存。
    const overridden = await native({ type: 'model.override', provider: 'ds', model: 'deepseek-v4-pro', override: { capabilities: { chat: false } } })
    expect(overridden.error).toBeUndefined(); expect(overridden.saved).toBe(true)
    const raw = JSON.parse(readFileSync(g.configPath, 'utf8'))
    expect(raw.models.cantrip).toEqual({ provider: 'ds', model: 'deepseek-v4-pro' })
    expect(raw.providers.ds.protocol).toBe('responses')
    expect(raw.providers.ds.modelOverrides['deepseek-v4-pro'].capabilities).toEqual({ chat: false })
    // 改回别的协议同样照旧落盘（协议兼容不是闸门）。
    const switched = await native({ type: 'provider.save', provider: 'ds', protocol: 'chat-completions' })
    expect(switched.error).toBeUndefined(); expect(switched.saved).toBe(true)
    expect(JSON.parse(readFileSync(g.configPath, 'utf8')).providers.ds.protocol).toBe('chat-completions')
  } finally { g.close() }
}, 60000)

test('Models.dev 检索：App 与 TS 对同一份资料给出同样的候选，且不改配置', async () => {
  const g = ground()
  const catalog = {
    alibaba: { api: 'https://dashscope.example/v1', models: {
      'qwen-flash': { id: 'qwen-flash', name: 'Qwen Flash', limit: { context: 128_000, output: 8_192 }, modalities: { input: ['text'], output: ['text'] }, tool_call: true, last_updated: '2026-09-01' },
      'qwen-max': { id: 'qwen-max' },
    } },
    zhipu: { models: { 'glm-4': { id: 'glm-4', name: '智谱四' }, 'GLM-4-Air': { id: 'GLM-4-Air', name: '空气' } } },
  }
  mkdirSync(join(g.base, 'cache'), { recursive: true })
  writeFileSync(join(g.base, 'cache', 'models.dev.json'), JSON.stringify({ fetchedAt: 1_700_000_000_000, data: catalog }))
  writeFileSync(g.configPath, JSON.stringify({ providers: { relay: { baseURL: 'https://relay.test/api', protocol: 'responses', auth: 'bearer', apiKey: 'SYNTHETIC' } } }))
  const settings = createSettings({ magic: g, environment: {}, fetch: async () => { throw new Error('检索不得联网') } })
  const before = readFileSync(g.configPath, 'utf8')
  try {
    for (const query of ['glm', 'flash', 'qwen', 'nothing-here']) {
      const native = await runNativeSettings({ ...g, modelsDevSearch: { query } })
      expect(native.error).toBeUndefined()
      const ts = await settings.searchModelsDev(query)
      expect(native.modelsDev?.matches, query).toEqual(ts.matches)
      expect(native.modelsDev?.note ?? undefined).toBe(ts.note)
    }
    expect(readFileSync(g.configPath, 'utf8')).toBe(before)
    // 资料不在：两边都说「先刷新一次」，不拿空列表冒充「没有这个型号」
    rmSync(join(g.base, 'cache', 'models.dev.json'))
    const missing = await runNativeSettings({ ...g, modelsDevSearch: { query: 'glm' } })
    expect(missing.modelsDev?.matches).toEqual([])
    expect(missing.modelsDev?.note).toContain('尚未获取 Models.dev 资料')
  } finally { g.close() }
}, 60000)

test('配置目标与指纹分别核对，坏 JSON 不覆盖，Engine 状态不是保存前提', async () => {
  const g = ground(), prefsPath = join(g.base, 'preferences.json')
  try {
    await expect(runNativeSettings({ ...g, configPath: join(g.home, 'other.json') }, {})).rejects.toThrow('配置路径')
    writeFileSync(g.configPath, '{ broken')
    const before = readFileSync(g.configPath, 'utf8')
    const bad = await runNativeSettings({ ...g, stamp: configStamp(g.configPath), action: { type: 'diagnostics.set', debugMode: true } }, {})
    expect(bad.saved).toBe(false); expect(bad.error).toBeDefined(); expect(readFileSync(g.configPath, 'utf8')).toBe(before)
    writeFileSync(g.configPath, '{}')
    const read = await runNativeSettings(g, {})
    writeFileSync(g.configPath, '{"debugMode":true}')
    const conflict = await runNativeSettings({ ...g, stamp: read.snapshot!.stamp, action: { type: 'diagnostics.set', debugMode: false } }, {})
    expect(conflict.saved).toBe(false); expect(conflict.error).toContain('已被修改')

    writeFileSync(prefsPath, '{ broken-prefs')
    const badPrefs = await runNativeSettings({ ...g, stamp: configStamp(prefsPath), action: { type: 'prefs.set', motionStyle: 'off' } }, {})
    expect(badPrefs.saved).toBe(false); expect(badPrefs.error).toBeDefined(); expect(readFileSync(prefsPath, 'utf8')).toBe('{ broken-prefs')
    writeFileSync(prefsPath, '{}')
    const prefsRead = await runNativeSettings(g, {})
    writeFileSync(prefsPath, '{"motion":{"style":"dots"}}')
    const prefsConflict = await runNativeSettings({ ...g, stamp: prefsRead.snapshot!.preferencesStamp ?? null, action: { type: 'prefs.set', motionStyle: 'off' } }, {})
    expect(prefsConflict.saved).toBe(false); expect(prefsConflict.error).toContain('已被修改')
  } finally { g.close() }
}, 60000)


test('原生模型列表与 TS 缓存互通：非认证编辑沿用，换凭据不作废，迟到刷新照常落定', async () => {
  const g = ground(), requests: string[] = []
  let hold: Promise<void> | undefined, release: (() => void) | undefined
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    requests.push(request.headers.get('authorization') ?? '')
    if (hold) await hold
    return Response.json({ data: [{ id: 'deepseek-chat', name: '受控列表', context_window: 64000, max_output_tokens: 4096, capabilities: { tools: true }, reasoning: { disable: true, default: 'off' } }] })
  } })
  const settings = createSettings({ magic: g, environment: {}, fetch: (input, init) =>
    String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : fetch(input, init) })
  const row = (snapshot: Pick<SettingsSnapshot, 'catalog'>) => snapshot.catalog[0] as ModelCatalogRow
  const native = (action?: SettingsAction) => runNativeSettings({
    ...g,
    ...(action ? { action, stamp: action.type === 'prefs.set' ? configStamp(join(g.base, 'preferences.json')) : configStamp(g.configPath) } : {}),
  })
  try {
    writeFileSync(g.configPath, JSON.stringify({ providers: { official: { vendor: 'deepseek', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'FIRST_SECRET' } } }))
    const refreshed = await native({ type: 'model.refresh', provider: 'official' })
    expect(refreshed.error).toBeUndefined()
    const nativeRow = row(refreshed.snapshot!)
    expect(nativeRow.cache?.snapshot?.models[0]?.limits?.maxContextTokens).toBe(64000)
    expect(row(await settings.read()).cache).toEqual(nativeRow.cache)
    await settings.apply({ type: 'provider.save', provider: 'official', name: '已重命名' }, configStamp(g.configPath))
    expect(row((await native()).snapshot!).cache?.snapshot?.models).toEqual(nativeRow.cache!.snapshot!.models)
    expect((await native({ type: 'prefs.set', motionStyle: 'off' })).saved).toBe(true)
    expect(row(await settings.read()).cache?.snapshot?.models).toEqual(nativeRow.cache!.snapshot!.models)
    hold = new Promise<void>(resolve => { release = resolve })
    const late = native({ type: 'model.refresh', provider: 'official' })
    await waitFor(() => requests.length === 2)
    expect((await native({ type: 'provider.save', provider: 'official', apiKey: 'SECOND_SECRET' })).saved).toBe(true)
    release!(); await late; hold = undefined
    // **换凭据不作废**（2026-11-24 裁定）：同一端点的缓存照用，迟到的刷新照常写入
    expect(row((await native()).snapshot!).cache?.snapshot?.models[0]?.id).toBe('deepseek-chat')
    expect(row(await settings.read()).cache?.snapshot?.models[0]?.id).toBe('deepseek-chat')
    await settings.apply({ type: 'model.refresh', provider: 'official' }, configStamp(g.configPath))
    expect(row((await native()).snapshot!).cache?.snapshot?.models).toEqual(row(await settings.read()).cache?.snapshot?.models)
    expect(requests).toEqual(['Bearer FIRST_SECRET', 'Bearer FIRST_SECRET', 'Bearer SECOND_SECRET'])
    expect(JSON.stringify(await native())).not.toMatch(/FIRST_SECRET|SECOND_SECRET/)
  } finally { release?.(); await server.stop(true); g.close() }
}, 60000)

test('自定义连接按协议取列表：原生与 TS 写同一份缓存，认证走 Bearer', async () => {
  const g = ground(), seen: (string | null)[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    seen.push(request.headers.get('authorization'))
    return Response.json({ data: [{ id: 'Qwen-Flash', name: '快' }] })
  } })
  const settings = createSettings({ magic: g, environment: {}, fetch: (input, init) =>
    String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : fetch(input, init) })
  const row = (snapshot: Pick<SettingsSnapshot, 'catalog'>) => snapshot.catalog[0] as ModelCatalogRow
  try {
    writeFileSync(g.configPath, JSON.stringify({ providers: { relay: { baseURL: `http://127.0.0.1:${server.port}/api`, protocol: 'responses', auth: 'bearer', apiKey: 'RELAY_SECRET' } } }))
    const refreshed = await runNativeSettings({ ...g, stamp: configStamp(g.configPath), action: { type: 'model.refresh', provider: 'relay' } })
    expect(refreshed.error, JSON.stringify(refreshed)).toBeUndefined()
    expect(seen).toEqual(['Bearer RELAY_SECRET'])
    const nativeRow = row(refreshed.snapshot!)
    expect(nativeRow.cache?.snapshot?.models[0]).toEqual({ id: 'Qwen-Flash', name: '快' })
    expect(nativeRow.cache?.snapshot?.scope).toBe(`@http://127.0.0.1:${server.port}/api#responses`)
    expect(row(await settings.read()).cache).toEqual(nativeRow.cache)
    expect(JSON.stringify(await settings.read())).not.toContain('RELAY_SECRET')
  } finally { await server.stop(true); g.close() }
}, 60000)

test('App 原生模型刷新保留显式代理与 NO_PROXY，不因客户端拆分改变出站路径', async () => {
  const g = ground(), tunnels: string[] = []
  const model = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ data: [{ id: 'deepseek-chat' }] }) })
  const proxy = createServer()
  proxy.on('connect', (request, client, head) => {
    tunnels.push(request.url!)
    const upstream = connect(model.port!, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(client); client.pipe(upstream)
    })
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy())
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address() as { port: number }
  const refresh = (baseURL: string, environment: Record<string, string>) => {
    writeFileSync(g.configPath, JSON.stringify({ providers: { official: { vendor: 'deepseek', baseURL, apiKey: 'LOCAL_ONLY' } } }))
    return runNativeSettings({ ...g, stamp: configStamp(g.configPath), action: { type: 'model.refresh', provider: 'official' } }, environment)
  }
  try {
    const proxied = await refresh('http://native-models.invalid/v1', { http_proxy: `http://127.0.0.1:${address.port}`, NO_PROXY: '127.0.0.1' })
    expect(proxied.error, JSON.stringify(tunnels)).toBeUndefined(); expect(tunnels).toEqual(['native-models.invalid:80'])
    const direct = await refresh(`http://127.0.0.1:${model.port}/v1`, { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' })
    expect(direct.error).toBeUndefined(); expect(tunnels).toHaveLength(1)
    const blocked = await refresh('http://native-models.invalid/v1', { ALL_PROXY: 'http://127.0.0.1:1' })
    expect(blocked.error).toContain('模型列表刷新失败')
  } finally { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await model.stop(true); g.close() }
}, 60000)

test('官方 messages 配置的列表仍用目录端点，原生缓存范围与 TS 一致', async () => {
  const g = ground(), urls: string[] = []
  const settings = createSettings({ magic: g, environment: {}, fetch: async input => {
    if (String(input) === 'https://models.dev/api.json') return Response.json(nativeModelsDevCatalog)
    urls.push(String(input)); return Response.json({ data: [{ id: 'MiniMax-M2.7' }] })
  } })
  try {
    writeFileSync(g.configPath, JSON.stringify({ providers: { official: { vendor: 'minimax', protocol: 'messages', apiKey: 'SYNTHETIC' } } }))
    await settings.apply({ type: 'model.refresh', provider: 'official' }, configStamp(g.configPath))
    expect(urls).toEqual(['https://api.minimax.cn/v1/models'])
    const native = (await runNativeSettings(g)).snapshot!
    expect((native.catalog[0] as ModelCatalogRow).cache).toEqual(((await settings.read()).catalog[0] as ModelCatalogRow).cache)
    expect((native.catalog[0] as ModelCatalogRow).cache?.snapshot).toBeDefined()
  } finally { g.close() }
}, 60000)

test('App 与 TS 动态解析同一 Models.dev 缓存；精确渠道与型号匹配，手动刷新绕过 TTL', async () => {
  const g = ground(), id = 'MiniMax-M3.1-Flash'
  const settings = createSettings({ magic: g, environment: {}, fetch: async () => { throw new Error('新鲜资料应直接读文件') } })
  try {
    writeFileSync(g.configPath, JSON.stringify({ providers: {
      official: { vendor: 'minimax', modelOverrides: { [`${id}-Preview`]: {} } },
      private: { baseURL: 'https://private.invalid/v1', modelOverrides: { [id]: {} } },
    }, models: { default: { provider: 'official', model: id } } }))
    const native = await runNativeSettings(g)
    expect(native.error).toBeUndefined()
    const row = native.snapshot!.catalog[0] as ModelCatalogRow
    expect(row.modelInfo?.[id]?.limits).toEqual({ maxContextTokens: 1_000_000, maxOutputTokens: 512_000 })
    expect(row.effectiveReasoning?.[id]).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'] })
    expect(row.modelInfo?.[`${id}-Preview`]).toBeUndefined()
    expect((native.snapshot!.catalog[1] as ModelCatalogRow).modelInfo?.[id]).toBeUndefined()
    const ts = (await settings.read()).catalog[0] as ModelCatalogRow
    expect(row.modelInfo).toEqual(ts.modelInfo)
    expect(row.effectiveReasoning).toEqual(ts.effectiveReasoning)
    const file = join(g.base, 'cache/models.dev.json'), cached = JSON.parse(readFileSync(file, 'utf8'))
    cached.data['minimax-cn'].models[id].limit.output = 500_000
    writeFileSync(file, JSON.stringify(cached))
    const reread = await runNativeSettings(g)
    expect((reread.snapshot!.catalog[0] as ModelCatalogRow).modelInfo?.[id]?.limits?.maxOutputTokens).toBe(500_000)
    expect(((await settings.read()).catalog[0] as ModelCatalogRow).modelInfo?.[id]?.limits?.maxOutputTokens).toBe(500_000)
    // 自定义连接也按协议取列表：这条没有凭据，刷新如实报「缺认证」，公共资料照旧刷新落盘。
    const refreshed = await runNativeSettings({ ...g, stamp: reread.snapshot!.stamp, action: { type: 'model.refresh', provider: 'private' } })
    expect(refreshed.error).toContain('认证')
    const afterRefresh = await runNativeSettings(g)
    expect((afterRefresh.snapshot!.catalog[0] as ModelCatalogRow).modelInfo?.[id]?.limits?.maxOutputTokens).toBe(512_000)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  } finally { g.close() }
}, 60000)

test('原生保存不再因协议兼容或对话能力拒绝：官方提示外的型号照旧落盘', async () => {
  const g = ground()
  const native = (action: SettingsAction) => runNativeSettings({ ...g, action, stamp: configStamp(g.configPath) }, {})
  try {
    // 官方 DeepSeek 连接（Responses 在官方支持提示里）。
    const saved = await native({ type: 'provider.save', provider: 'ds', vendor: 'deepseek', region: 'official', protocol: 'responses' })
    expect(saved.error).toBeUndefined(); expect(saved.saved).toBe(true)
    // 型号不在官方提示里也不再抛「模型不支持所选官方协议或区域」——映射照旧落盘。
    const mapped = await native({ type: 'model.configure', provider: 'ds', model: 'deepseek-v4-pro', choice: 'cantrip' })
    expect(mapped.error).toBeUndefined(); expect(mapped.saved).toBe(true)
    // 型号明确不支持对话也不再拦保存（请求时再明确说明）。
    const overridden = await native({ type: 'model.override', provider: 'ds', model: 'deepseek-v4-pro', override: { capabilities: { chat: false } } })
    expect(overridden.error).toBeUndefined(); expect(overridden.saved).toBe(true)
    const raw = JSON.parse(readFileSync(g.configPath, 'utf8'))
    expect(raw.models.cantrip).toEqual({ provider: 'ds', model: 'deepseek-v4-pro' })
    expect(raw.providers.ds.protocol).toBe('responses')
    expect(raw.providers.ds.modelOverrides['deepseek-v4-pro'].capabilities).toEqual({ chat: false })
    // 改回别的协议同样照旧落盘（协议兼容不是闸门）。
    const switched = await native({ type: 'provider.save', provider: 'ds', protocol: 'chat-completions' })
    expect(switched.error).toBeUndefined(); expect(switched.saved).toBe(true)
    expect(JSON.parse(readFileSync(g.configPath, 'utf8')).providers.ds.protocol).toBe('chat-completions')
  } finally { g.close() }
}, 60000)
