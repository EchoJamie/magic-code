import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apiKeyEnvVarOf, CONFIG_FILE_NAME, MAGIC_DIR, resolveMagicHome } from '@magic/protocol'
import { ConfigError, describeConfig, loadConfig, loadPreferences } from '../../src/index.ts'
import { magicAt, removeDir, tempDir, validConfig, writeConfig } from '../support/faux-stage.ts'

const HOME = '/home/tester'

function loadFrom(body: unknown, extra: { path?: string; magic?: ReturnType<typeof magicAt> } = {}) {
  const dir = tempDir('magic-config-')
  const path = extra.path ?? writeConfig(dir, body)
  try {
    return loadConfig({ path, magic: extra.magic ?? magicAt(HOME) })
  } finally {
    removeDir(dir)
  }
}

describe('配置加载与模型覆盖位', () => {
  test('models/providers/dataDir 形制照读，traits 与 contextWindow 按声明透传', () => {
    const loaded = loadFrom(validConfig())
    expect(loaded.providerId).toBe('minimax')
    expect(loaded.config.models?.cantrip?.model).toBe('MiniMax-M3')
    expect(loaded.provider!.baseURL).toBe('https://api.minimaxi.com/v1')
    expect(Object.keys(loaded.config.providers)).toEqual(['minimax'])

    const multi = loadFrom(validConfig({
      providers: {
        minimax: { vendor: 'minimax', baseURL: 'https://api.minimaxi.com/v1' },
        local: { vendor: 'minimax', baseURL: 'http://127.0.0.1:11434/v1' },
      },
    }))
    expect(Object.keys(multi.config.providers)).toEqual(['minimax', 'local'])

    const withTraits = loadFrom(validConfig({
      providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { 'some-model': { traits: { inlineThinking: { tag: 'think' } } } } } },
    }))
    expect(withTraits.provider!.modelOverrides?.['some-model']?.traits).toEqual({ inlineThinking: { tag: 'think' } })
    expect(loadFrom(validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { traits: {} } } } } })).provider!.modelOverrides?.['m']?.traits).toEqual({})
    expect(loadFrom(validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1' } } })).provider!.modelOverrides?.['m']?.traits).toBeUndefined()

    const declared = loadFrom(validConfig({
      providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { limits: { maxContextTokens: 200_000 } } } } },
    }))
    expect(declared.provider!.modelOverrides?.['m']?.limits?.maxContextTokens).toBe(200_000)
    expect(loadFrom(validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1' } } })).provider!.modelOverrides?.['m']?.limits?.maxContextTokens).toBeUndefined()
  })

  test('缺省配置文件路径、残留 dataDir 忽略与 MAGIC_HOME 路径派生', () => {
    expect(MAGIC_DIR).toBe('.magic')
    expect(CONFIG_FILE_NAME).toBe('config.json')
    const dir = tempDir('magic-config-')
    try {
      mkdirSync(join(dir, '.magic'), { recursive: true })
      writeFileSync(join(dir, '.magic', 'config.json'), '{ 这不是 JSON }', 'utf8')
      expect(() => loadConfig({ magic: magicAt(dir) })).toThrow(ConfigError)
      try {
        loadConfig({ magic: magicAt(dir) })
      } catch (error) {
        expect((error as ConfigError).path).toBe(join(dir, '.magic', 'config.json'))
      }
    } finally { removeDir(dir) }

    for (const raw of [undefined, '~/.magic', './relative', '', 7, null, { directory: 'old' }]) {
      const magic = { home: HOME, base: '/tmp/selected/.magic' }
      const loaded = loadFrom(validConfig({ dataDir: raw }), { magic })
      expect(loaded.config).not.toHaveProperty('dataDir')
      expect(loaded.config.providers).toEqual(loadFrom(validConfig(), { magic }).config.providers)
    }

    const elsewhere = resolveMagicHome({ MAGIC_HOME: '/tmp/magic-test' }, HOME)
    expect(resolveMagicHome({}, HOME)).toEqual({ home: HOME, base: join(HOME, '.magic') })
    expect(elsewhere).toEqual({ home: HOME, base: '/tmp/magic-test/.magic' })
    expect(resolveMagicHome({ MAGIC_HOME: '' }, HOME).base).toBe(join(HOME, '.magic'))
    expect(resolveMagicHome({ MAGIC_HOME: '   ' }, HOME).base).toBe(join(HOME, '.magic'))
    expect(resolveMagicHome({ MAGIC_HOME: '~/base' }, HOME).base).toBe(join(HOME, 'base/.magic'))
    expect(resolveMagicHome({ MAGIC_HOME: '/tmp/x/' }, HOME).base).toBe('/tmp/x/.magic')
    expect(loadConfig({ magic: elsewhere }).path).toBe('/tmp/magic-test/.magic/config.json')
    expect(loadFrom(validConfig({ workspaceRoots: ['~/work'] }), { magic: elsewhere }).config.workspaceRoots).toEqual([join(HOME, 'work')])
  })
})

describe('校验报错、密钥自检与偏好读取', () => {
  test('缺文件为空配置，损坏 JSON 或非法字段按字段名精确报错，自检不泄密', () => {
    const dir = tempDir('magic-config-')
    try {
      const missing = loadConfig({ path: join(dir, 'nope.json'), magic: magicAt(HOME) })
      expect(missing.config.providers).toEqual({})
      expect(missing.providerId).toBeUndefined()
      expect(missing.config).not.toHaveProperty('dataDir')
    } finally { removeDir(dir) }

    expect(() => loadFrom('{ 这不是 JSON }')).toThrow(/不是合法 JSON/)
    expect(() => loadFrom(validConfig({ models: { custom: { provider: 'minimax', model: 'MiniMax-M3' } } }))).toThrow(/custom/)

    const cases: readonly [unknown, RegExp][] = [
      [validConfig({ providers: {} }), /models\.cantrip\.provider 指向未知连接/],
      [validConfig({ providers: { minimax: { vendor: '' } } }), /providers\.minimax\.vendor/],
      [validConfig({ providers: { minimax: { baseURL: 'https://x/v1', protocol: 'completions' } } }), /providers\.minimax\.protocol/],
      [validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', apiKey: 42 } } }), /providers\.minimax\.apiKey 须是字符串/],
      [validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { traits: [] } } } } }), /providers\.minimax\.modelOverrides\.m\.traits 须是对象/],
      [validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { traits: { inlineThinking: {} } } } } } }), /providers\.minimax\.modelOverrides\.m\.traits\.inlineThinking\.tag 须是非空字符串/],
      [validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { limits: { maxContextTokens: '200k' } } } } } }), /providers\.minimax\.modelOverrides\.m\.limits\.maxContextTokens 须是正整数/],
      [validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1', modelOverrides: { m: { limits: { maxContextTokens: 0 } } } } } }), /providers\.minimax\.modelOverrides\.m\.limits\.maxContextTokens 须是正整数/],
      [[1, 2, 3], /配置根 须是对象/],
    ]
    for (const [body, pattern] of cases) expect(() => loadFrom(body)).toThrow(pattern)

    const loaded = loadFrom(validConfig())
    const text = describeConfig(loaded)
    expect(text).toContain('key 取自配置文件')
    expect(text).not.toContain('sk-test-not-a-real-key')
    const envLoaded = loadFrom(validConfig({ providers: { minimax: { vendor: 'minimax', baseURL: 'https://x/v1' } } }))
    expect(apiKeyEnvVarOf('minimax')).toBe('MAGIC_MINIMAX_API_KEY')
    expect(describeConfig(envLoaded)).toContain('key 取自环境变量 MAGIC_MINIMAX_API_KEY')
    expect(apiKeyEnvVarOf('my-vendor')).toBe('MAGIC_MY_VENDOR_API_KEY')
  })

  test('workspaceRoots / rules / mcp / agentRoles / preferences 解析与严格形制校验', () => {
    expect(loadFrom(validConfig()).config.workspaceRoots).toBeUndefined()
    expect(loadFrom(validConfig({ workspaceRoots: ['/work/a', '/work/b', '/work/c'] })).config.workspaceRoots).toEqual(['/work/a', '/work/b', '/work/c'])
    expect(loadFrom(validConfig({ workspaceRoots: ['~/work', '~', '/abs/keep', '/a/~/b'] })).config.workspaceRoots).toEqual([join(HOME, 'work'), HOME, '/abs/keep', '/a/~/b'])
    expect(loadFrom(validConfig({ workspaceRoots: ['relative/nope', '/definitely/not/here'] })).config.workspaceRoots).toEqual(['relative/nope', '/definitely/not/here'])
    expect(loadFrom(validConfig({ workspaceRoots: [] })).config.workspaceRoots).toEqual([])
    expect(() => loadFrom(validConfig({ workspaceRoots: '/work/a' }))).toThrow(/workspaceRoots/)
    expect(() => loadFrom(validConfig({ workspaceRoots: ['/work/a', ''] }))).toThrow(/workspaceRoots\[1\]/)

    expect(loadFrom(validConfig()).config.rules).toBeUndefined()
    expect(loadFrom(validConfig({ rules: { sources: ['~/shared', '~', '/abs/keep', '/a/~/b'], linkSources: ['~/shared-link'] } })).config.rules).toEqual({
      sources: [join(HOME, 'shared'), HOME, '/abs/keep', '/a/~/b'],
      linkSources: [join(HOME, 'shared-link')],
    })
    expect(loadFrom(validConfig({ rules: { sources: [] } })).config.rules?.sources).toEqual([])
    expect(() => loadFrom(validConfig({ rules: { sources: ['/a', ''] } }))).toThrow(/rules\.sources\[1\]/)
    expect(() => loadFrom(validConfig({ rules: { linkSources: '/x' } }))).toThrow(/rules\.linkSources/)

    expect(loadFrom(validConfig()).config.mcp).toBeUndefined()
    expect(loadFrom(validConfig({ mcp: {} })).config.mcp).toEqual({ servers: {} })
    const mcp = loadFrom(validConfig({
      mcp: {
        servers: {
          files: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: { TOKEN: 'x' } },
          remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
          'my-files.v2_x': { command: 'x' },
        },
      },
    })).config.mcp
    expect(Object.keys(mcp?.servers ?? {})).toEqual(['files', 'remote', 'my-files.v2_x'])
    expect(() => loadFrom(validConfig({ mcp: { servers: { a: {} } } }))).toThrow(/两样都没有/)
    expect(() => loadFrom(validConfig({ mcp: { servers: { a: { command: 'x', url: 'https://e/mcp' } } } }))).toThrow(/只能是一种接入/)
    expect(() => loadFrom(validConfig({ mcp: { servers: { a: { url: '不是地址' } } } }))).toThrow(/mcp\.servers\.a\.url/)
    expect(() => loadFrom(validConfig({ mcp: { servers: { a: { url: 'https://e/mcp', headers: { K: '中文' } } } } }))).toThrow(/可见 ASCII/)
    for (const bad of ['a__b', 'my server', '服务器', '-lead']) {
      expect(() => loadFrom(validConfig({ mcp: { servers: { [bad]: { command: 'x' } } } }))).toThrow(ConfigError)
    }

    const roleDir = tempDir('magic-role-config-')
    try {
      const path = writeConfig(roleDir, {
        providers: { ds: { vendor: 'deepseek' } },
        agentRoles: {
          reviewer: {
            name: '审查',
            instructions: '只给有证据的发现',
            guidanceFiles: ['rules/review.md', '~/shared.md'],
            skills: ['code-review'],
            tools: ['read'],
            model: { choice: 'cantrip', reasoning: { mode: 'off' } },
          },
        },
      })
      expect(loadConfig({ path, magic: magicAt(HOME) }).config.agentRoles?.reviewer).toEqual({
        name: '审查',
        instructions: '只给有证据的发现',
        guidanceFiles: [join(roleDir, 'rules/review.md'), join(HOME, 'shared.md')],
        skills: ['code-review'],
        tools: ['read'],
        model: { choice: 'cantrip', reasoning: { mode: 'off' } },
      })
    } finally { removeDir(roleDir) }

    const roleCases = [
      [{ name: '审查' }, 'instructions'],
      [{ name: '审查', instructions: '职责', skills: [1] }, 'skills[0]'],
      [{ name: '审查', instructions: '职责', tools: 'read' }, 'tools'],
      [{ name: '审查', instructions: '职责', model: { provider: 'missing' } }, 'model.provider'],
      [{ name: '审查', instructions: '职责', model: { reasoning: { mode: 'budget', budgetTokens: -1 } } }, 'model.reasoning.budgetTokens'],
      [{ name: '审查', instructions: '职责', model: { apiKey: 'secret-never-echo' } }, 'model.apiKey'],
      [{ name: '审查', instructions: '职责', permissions: { allow: '*' } }, 'permissions'],
    ] as const
    for (const [role, field] of roleCases) {
      expect(() => loadFrom({ providers: { ds: { vendor: 'deepseek' } }, agentRoles: { reviewer: role } })).toThrow(`agentRoles.reviewer.${field}`)
    }
    const override = { reasoningSupport: { default: 'on' as const, disable: false, levels: ['high'], budget: { minTokens: 128, maxTokens: 512 } }, capabilities: { chat: true } }
    expect(loadFrom({ providers: { ds: { vendor: 'deepseek', modelOverrides: { same: override } } } }).config.providers.ds?.modelOverrides?.same).toEqual(override)
    expect(() => loadFrom({ providers: { ds: { vendor: 'deepseek', modelOverrides: { same: { reasoningSupport: { budget: { minTokens: 512, maxTokens: 128 } } } } } } })).toThrow('最小值不能大于最大值')

    const prefsDir = tempDir('magic-prefs-')
    try {
      const magic = magicAt(prefsDir)
      mkdirSync(magic.base, { recursive: true })
      const prefsPath = join(magic.base, 'preferences.json')
      writeFileSync(prefsPath, JSON.stringify({ statusLine: { cells: ['branch', 'workspace', 'session'], color: false }, motion: { style: 'dots' } }))
      expect(loadPreferences({ magic }).preferences).toEqual({ statusLine: { cells: ['branch', 'workspace', 'session'], color: false }, motion: { style: 'dots' } })
      writeFileSync(prefsPath, JSON.stringify({}))
      expect(loadPreferences({ magic }).preferences).toEqual({})
      writeFileSync(prefsPath, JSON.stringify({ motion: { style: 'bogus' } }))
      expect(() => loadPreferences({ magic })).toThrow('motion.style')
      writeFileSync(prefsPath, JSON.stringify({ statusLine: { cells: ['bad'] } }))
      expect(() => loadPreferences({ magic })).toThrow('statusLine.cells')
      writeFileSync(prefsPath, JSON.stringify({ statusLine: { cells: [], color: 'false' } }))
      expect(() => loadPreferences({ magic })).toThrow('statusLine.color')
    } finally { removeDir(prefsDir) }
  })
})
