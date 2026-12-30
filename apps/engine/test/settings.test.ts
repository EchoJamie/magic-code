import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSkills } from '@magic/agent-core'
import { createWorkspaceService } from '@magic/coding'
import {
  configStamp,
  createRecordsStore,
  createSettings,
  loadConfig,
  loadPreferences,
  resolveModelChoice,
  saveProvider,
  type SettingsContext,
} from '@magic/engine'
import { settingsAction, type SettingsAction } from '@magic/protocol'
import { DEFAULT_CODING_INJECTION, removeDir, tempDir } from './support/stage.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup() {
  const root = realpathSync(tempDir('magic-settings-'))
  const home = join(root, 'home')
  const base = join(root, 'magic')
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  for (const dir of [home, base, dataDir, workspace]) mkdirSync(dir, { recursive: true })
  const config = join(base, 'config.json')
  const preferences = join(base, 'preferences.json')
  writeFileSync(config, '{}')
  const store = createRecordsStore({ dataDir, workspace: [] })
  cleanups.push(() => {
    store.close()
    removeDir(root)
  })
  const context: SettingsContext = {
    magic: { base, home },
    environment: {},
    fetch: async () => new Response('{}'),
    coding: DEFAULT_CODING_INJECTION,
  }
  const settings = createSettings(context)
  return {
    root,
    home,
    base,
    dataDir,
    workspace,
    config,
    preferences,
    store,
    settings,
    context,
    apply: async (action: SettingsAction) => {
      return settings.apply(action, configStamp(action.type === 'prefs.set' ? preferences : config))
    },
    raw: () => JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>,
    rawPrefs: () => JSON.parse(readFileSync(preferences, 'utf8')) as Record<string, unknown>,
  }
}

test('六类设置的实际配置消费：连接/映射/材料/角色/根/呈现，保留无关字段与零 Session', async () => {
  const g = setup()
  writeFileSync(g.config, JSON.stringify({ dataDir: g.dataDir, untouched: { keep: 1 } }))
  await g.apply({ type: 'provider.save', provider: 'ds', vendor: 'deepseek', apiKey: 'SENTINEL_PROVIDER_KEY' })
  await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-v4-pro', initialize: true })
  await g.apply({ type: 'model.configure', choice: 'arcane', provider: 'ds', model: 'deepseek-flash' })
  await g.apply({ type: 'model.override', provider: 'ds', model: 'deepseek-v4-pro', override: { limits: { maxContextTokens: 256000 }, capabilities: { image: false } } })
  await g.apply({ type: 'role.save', id: 'reviewer', role: { name: '审查者', instructions: '只读审查', tools: [], model: { choice: 'arcane', reasoning: { mode: 'default' } } } })
  await g.apply({ type: 'sources.set', source: 'rules.sources', paths: [join(g.workspace, 'team.md')] })
  await g.apply({ type: 'sources.set', source: 'rules.linkSources', paths: [g.workspace] })
  const skill = join(g.workspace, 'extra', 'demo')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: demo\ndescription: 示例技能\n---\n只读查证')
  await g.apply({ type: 'sources.set', source: 'skills.sources', paths: [join(g.workspace, 'extra')] })
  await g.apply({ type: 'workspace.set', roots: [g.workspace] })
  await g.apply({ type: 'prefs.set', statusLine: { cells: ['workspace', 'model', 'reasoning', 'context', 'session'], color: false }, motionStyle: 'off' })
  const loaded = loadConfig({ magic: g.context.magic })
  const config = loaded.config
  expect(config.models?.cantrip?.model).toBe('deepseek-v4-pro')
  expect(config.models?.spell?.model).toBe('deepseek-v4-pro')
  expect(config.models?.arcane?.model).toBe('deepseek-flash')
  const picked = resolveModelChoice({ providers: config.providers, configuredModels: config.models, config: config.agentRoles?.reviewer?.model })
  expect(picked.ok && picked.selection.model).toBe('deepseek-flash')
  expect(config.agentRoles?.reviewer?.tools).toEqual([])
  const workspace = createWorkspaceService({ roots: config.workspaceRoots! })
  expect(workspace.defaultRoot()).toBe(g.workspace)
  expect((await createSkills({ roots: () => workspace.roots(), home: g.home, magicBase: g.base, sources: config.skills!.sources! }).discover()).skills.some(s => s.name === 'demo')).toBe(true)
  const snapshot = await g.settings.read()
  expect(snapshot.sources).toHaveLength(3)
  expect(snapshot.sources[0]?.problem).toBeDefined()
  expect(snapshot.configuration).not.toHaveProperty('untouched')
  expect(g.raw().untouched).toEqual({ keep: 1 })
  expect(JSON.stringify(snapshot)).not.toContain('SENTINEL_PROVIDER_KEY')
  expect(statSync(g.config).mode & 0o777).toBe(0o600)
  expect(await g.store.listSessions()).toEqual([])
})

test('MCP 值只进不出，保留/替换/清除区分，浏览不执行命令', async () => {
  const g = setup()
  await g.apply({ type: 'mcp.save', name: 'local', server: { command: '/SENTINEL_NEVER_RUN', args: ['a b', 'c'] }, secrets: { PRIVATE: 'SENTINEL_ENV', OLD: 'SENTINEL_OLD' } })
  expect(JSON.stringify(await g.settings.read())).not.toContain('SENTINEL_ENV')
  await g.apply({ type: 'mcp.save', name: 'local', server: { command: '/SENTINEL_NEVER_RUN', args: ['d'] }, secrets: { OLD: null, NEW: 'SENTINEL_NEW' } })
  expect(loadConfig({ magic: g.context.magic }).config.mcp?.servers.local).toEqual({ command: '/SENTINEL_NEVER_RUN', args: ['d'], env: { PRIVATE: 'SENTINEL_ENV', NEW: 'SENTINEL_NEW' } })
  await g.apply({ type: 'mcp.save', name: 'local', server: { url: 'http://127.0.0.1:1/mcp' }, secrets: { Authorization: 'SENTINEL_HEADER' } })
  expect(loadConfig({ magic: g.context.magic }).config.mcp?.servers.local).toEqual({
    url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'SENTINEL_HEADER' },
  })
  expect(JSON.stringify(await g.settings.read())).not.toContain('SENTINEL_HEADER')
  await g.apply({ type: 'mcp.remove', name: 'local' })
  expect(loadConfig({ magic: g.context.magic }).config.mcp?.servers.local).toBeUndefined()
  expect(await g.store.listSessions()).toEqual([])
})

test('语音输入偏好写进 experimental 段，关闭后整段移除', async () => {
  const g = setup()
  expect(loadPreferences({ magic: g.context.magic }).preferences.experimental).toBeUndefined()
  await g.apply({ type: 'prefs.set', voice: true })
  expect(loadPreferences({ magic: g.context.magic }).preferences.experimental?.voice).toBe(true)
  await g.apply({ type: 'prefs.set', voice: false })
  expect(loadPreferences({ magic: g.context.magic }).preferences.experimental).toBeUndefined()
})

test('首次文件新建、同 mtime 内容外改、两入口旧快照与损坏 JSON 均拒绝覆盖', async () => {
  const g = setup()
  const before = configStamp(g.preferences)
  await g.apply({ type: 'prefs.set', motionStyle: 'off' })
  await expect(g.settings.apply({ type: 'prefs.set', motionStyle: 'starburst' }, before)).rejects.toThrow('修改')
  const snapshot = configStamp(g.preferences)
  const time = statSync(g.preferences)
  writeFileSync(g.preferences, JSON.stringify({ motion: { style: 'dots' } }))
  utimesSync(g.preferences, time.atime, time.mtime)
  const external = readFileSync(g.preferences, 'utf8')
  await expect(g.settings.apply({ type: 'prefs.set', motionStyle: 'off' }, snapshot)).rejects.toThrow('修改')
  expect(readFileSync(g.preferences, 'utf8')).toBe(external)
  writeFileSync(g.preferences, '{broken-prefs')
  expect(() => loadPreferences({ magic: g.context.magic })).toThrow('合法 JSON')
  expect((await g.settings.read()).configuration).not.toHaveProperty('motion')
  const prefsStamp = configStamp(g.preferences)
  await expect(g.settings.apply({ type: 'prefs.set', motionStyle: 'off' }, prefsStamp)).rejects.toThrow()
  expect(readFileSync(g.preferences, 'utf8')).toBe('{broken-prefs')

  writeFileSync(g.config, '{"apiKey":"SENTINEL_BROKEN_KEY",')
  await expect(g.settings.read()).rejects.toThrow('合法 JSON')
  try {
    await g.settings.read()
  } catch (error) {
    expect(String(error)).not.toContain('SENTINEL_BROKEN_KEY')
  }
  const stamp = configStamp(g.config)
  await expect(g.settings.apply({ type: 'diagnostics.set', debugMode: true }, stamp)).rejects.toThrow()
  expect(readFileSync(g.config, 'utf8')).toBe('{"apiKey":"SENTINEL_BROKEN_KEY",')
  const path = join(g.base, 'new.json')
  writeFileSync(path, '{}')
  expect((await saveProvider({ path, expectedStamp: null, request: { provider: 'ds', vendor: 'deepseek' } })).ok).toBe(false)
})

test('无效字段与数据责任拒写；角色工具缺省或空列表、清除默认与移除引用不混', async () => {
  const g = setup()
  const before = readFileSync(g.config, 'utf8')
  await expect(g.apply({ type: 'workspace.set', roots: [] })).rejects.toThrow()
  await expect(g.apply({ type: 'sources.set', source: 'rules.sources', paths: ['relative'] })).rejects.toThrow('绝对路径')
  expect(readFileSync(g.config, 'utf8')).toBe(before)
  expect('canChangeData' in await g.settings.read()).toBe(false)
  expect(readFileSync(g.config, 'utf8')).toBe(before)
  await g.apply({ type: 'provider.save', provider: 'ds', vendor: 'deepseek' })
  await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-v4-pro' })
  await expect(g.apply({ type: 'provider.remove', provider: 'ds' })).rejects.toThrow('引用')
  await g.apply({ type: 'role.save', id: 'a', role: { name: '角色', instructions: '只读', tools: [] } })
  expect(loadConfig({ magic: g.context.magic }).config.agentRoles?.a?.tools).toEqual([])
  await g.apply({ type: 'role.save', id: 'a', role: { name: '角色', instructions: '只读' } })
  expect(loadConfig({ magic: g.context.magic }).config.agentRoles?.a?.tools).toBeUndefined()
  await g.apply({ type: 'model.clear', choice: 'cantrip' })
  await g.apply({ type: 'provider.remove', provider: 'ds' })
  expect('canChangeData' in await g.settings.read()).toBe(false)
})

test('角色保存只判结构与明显冲突：档位未配置、地址不可解析、chat=false、思考未知都照存', async () => {
  const g = setup()
  writeFileSync(g.config, JSON.stringify({
    providers: {
      local: {
        baseURL: 'https://local.invalid/v1',
        protocol: 'responses',
        auth: 'none',
        modelOverrides: { chatless: { capabilities: { chat: false } } },
      },
      unlisted: { vendor: 'no-such-vendor' },
    },
    models: {
      spell: { provider: 'unlisted', model: 'mystery' },
    },
  }))
  await g.apply({ type: 'role.save', id: 'future', role: { name: '先定义', instructions: '稍后补模型', model: { choice: 'cantrip' } } })
  await g.apply({ type: 'role.save', id: 'chatless', role: { name: '无对话', instructions: '先存模板', model: { choice: 'cantrip', reasoning: { mode: 'level', level: 'xhigh' } } } })
  await g.apply({ type: 'role.save', id: 'unlisted', role: { name: '未列型号', instructions: '稍后核对', model: { choice: 'spell', reasoning: { mode: 'off' } } } })
  const roles = loadConfig({ magic: g.context.magic }).config.agentRoles
  expect(roles?.future?.model).toEqual({ choice: 'cantrip' })
  expect(roles?.chatless?.model).toEqual({ choice: 'cantrip', reasoning: { mode: 'level', level: 'xhigh' } })
  expect(roles?.unlisted?.model).toEqual({ choice: 'spell', reasoning: { mode: 'off' } })

  const before = readFileSync(g.config, 'utf8')
  await expect(g.apply({ type: 'role.save', id: 'bad', role: { name: '缺档位', instructions: '只写思考', model: { reasoning: { mode: 'off' } } } })).rejects.toThrow('明确选择')
  await expect(g.apply({ type: 'role.save', id: 'bad', role: { name: '未知档位', instructions: '拼错枚举', model: { choice: 'bogus' } as never } })).rejects.toThrow()
  await expect(g.apply({ type: 'role.save', id: 'bad', role: { name: '未知思考', instructions: '拼错模式', model: { choice: 'cantrip', reasoning: { mode: 'telepathy' } } as never } })).rejects.toThrow()
  expect(readFileSync(g.config, 'utf8')).toBe(before)
})

test('自由 ID 和敏感名称按自己的键保存，不命中对象原型', async () => {
  const g = setup()
  await g.apply({ type: 'role.save', id: '__proto__', role: { name: '原型同名角色', instructions: '按明确 ID 查询', tools: [] } })
  expect(Object.hasOwn(loadConfig({ magic: g.context.magic }).config.agentRoles!, '__proto__')).toBe(true)
  await g.apply({ type: 'mcp.save', name: 'local', server: { command: '/SENTINEL_NEVER_RUN' }, secrets: JSON.parse('{"__proto__":"SENTINEL_PROTO"}') })
  expect(JSON.stringify(g.raw())).toContain('SENTINEL_PROTO')
  expect(JSON.stringify(await g.settings.read())).not.toContain('SENTINEL_PROTO')
})

test('残留 dataDir 与已退役 ackTimeoutMs 无论类型都不出现在设置中，保存其它字段保留原始键', async () => {
  for (const dataDir of ['/obsolete', 7, null, { old: true }]) {
    const g = setup()
    writeFileSync(g.config, JSON.stringify({ providers: {}, dataDir, ackTimeoutMs: 3600000, unrelated: { keep: true } }))
    const snapshot = await g.settings.read()
    expect(snapshot.base).toBe(g.base)
    expect(snapshot.configuration).not.toHaveProperty('dataDir')
    expect(snapshot.configuration).not.toHaveProperty('ackTimeoutMs')
    expect(settingsAction({ type: 'coordination.set', ackTimeoutMs: 3600000 })).toBe(false)
    await g.apply({ type: 'prefs.set', motionStyle: 'off' })
    const saved = JSON.parse(readFileSync(g.config, 'utf8'))
    expect(saved.dataDir).toEqual(dataDir)
    expect(saved.ackTimeoutMs).toBe(3600000)
    expect(saved.unrelated).toEqual({ keep: true })
  }
})

test('耗时口径沿配置保存重开，恢复默认删除显式键且保留其他设置', async () => {
  const g = setup()
  await g.apply({ type: 'prefs.set', turnDuration: 'active', motionStyle: 'off' })
  expect(loadPreferences({ magic: g.context.magic }).preferences.turnDuration).toBe('active')
  await g.apply({ type: 'prefs.set', turnDuration: 'elapsed' })
  expect(g.rawPrefs()).not.toHaveProperty('turnDuration')
  expect(loadPreferences({ magic: g.context.magic }).preferences.motion?.style).toBe('off')
})
