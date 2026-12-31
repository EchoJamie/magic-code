import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODELS_DEV_TTL_MS, MODELS_DEV_URL } from '@magic/agent-core'
import { attachShell } from '@magic/faux'
import { NATIVE_PROTOCOL, type ModelCatalogRow, type ProviderConfig, type SettingsAction, type Wire } from '@magic/protocol'
import {
  MODELS_DEV_CACHE_FILE,
  assemble,
  cacheAccessFor,
  configStamp,
  connectionScopeChanged,
  createModelsDevResource,
  createSettings,
  loadConfig,
  managedModelChoices,
  noModelAdvice,
  noModelRefusal,
  providerRemovedNote,
  resolveManagedModel,
} from '../../src/index.ts'
import { createClientConnections } from '../../src/host/connections.ts'
import { installAdmission, type CommandsAdmissionContext } from '../../src/host/manager/commands-admission.ts'
import { buildWorkContextSnapshot } from '../../src/host/work-context.ts'
import type { Link } from '../../src/host/wire.ts'
import { createEngineSandbox, magicAt, makeEngineStage, removeDir, tempDir } from '../support/faux-stage.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('缓存身份与连接范围变更判据', () => {
  test('端点与协议决定身份，凭据与名称变化不作废缓存', () => {
    const a = cacheAccessFor({ vendor: undefined, baseURL: 'https://api.deepseek.com', protocol: 'chat-completions' })
    const b = cacheAccessFor({ vendor: undefined, baseURL: 'https://api.deepseek.com', protocol: 'chat-completions' })
    expect(b.id).toBe(a.id)
    expect(cacheAccessFor({ vendor: undefined, baseURL: 'https://api.deepseek.com/v2', protocol: 'chat-completions' }).id).not.toBe(a.id)
    expect(cacheAccessFor({ vendor: undefined, baseURL: 'https://api.deepseek.com', protocol: 'messages' }).id).not.toBe(a.id)

    const official = cacheAccessFor({ vendor: undefined, baseURL: 'https://api.minimax.cn/v1', protocol: 'messages' })
    expect(official.id).toBe('@https://api.minimax.cn/v1#messages')
    expect(official.id).not.toContain('key')

    const base: ProviderConfig = { vendor: 'deepseek', baseURL: 'https://api.deepseek.com', protocol: 'chat-completions', apiKey: 'k' }
    expect(connectionScopeChanged(base, { ...base, baseURL: 'https://api.deepseek.com/v2' })).toBe(true)
    expect(connectionScopeChanged(base, { ...base, protocol: 'messages' })).toBe(true)
    expect(connectionScopeChanged(base, { ...base, vendor: 'minimax' })).toBe(true)
    expect(connectionScopeChanged(undefined, base)).toBe(true)
    expect(connectionScopeChanged(base, { ...base, apiKey: 'another-key' })).toBe(false)
    expect(connectionScopeChanged(base, { ...base, auth: 'none' })).toBe(false)
    expect(connectionScopeChanged(base, { ...base, name: '改名' })).toBe(false)
  })
})

describe('未配置模型时的提示文案与沙箱空配置校验', () => {
  test('空配置可无错加载并分离未连接/未选档/已就绪三态文案，不含内部实现词', () => {
    const empty = createEngineSandbox({ provider: 'none' })
    const one = createEngineSandbox({ provider: 'none' })
    const two = createEngineSandbox({ provider: 'none' })
    const def = createEngineSandbox()
    cleanups.push(empty.dispose, one.dispose, two.dispose, def.dispose)

    expect(existsSync(empty.configPath)).toBe(false)
    const loadedEmpty = loadConfig({ path: empty.configPath, magic: magicAt(empty.home) })
    expect(loadedEmpty.providerId).toBeUndefined()
    expect(Object.keys(loadedEmpty.config.providers)).toEqual([])
    expect(loadedEmpty.config).not.toHaveProperty('dataDir')

    expect(one.root).not.toBe(two.root)
    expect(existsSync(def.configPath)).toBe(true)
    expect(loadConfig({ path: def.configPath, magic: magicAt(def.home) }).providerId).toBe('local')

    const UNCONFIGURED = { connections: 0, hasModel: false }
    const UNSELECTED = { connections: 2, hasModel: false }
    const READY = { connections: 1, hasModel: true }

    expect(noModelAdvice(READY)).toBeUndefined()
    expect(noModelRefusal(READY)).toBeUndefined()
    expect(providerRemovedNote('a', READY)).toBe('「a」已断开')
    expect(noModelAdvice(UNCONFIGURED)).toBe('还没有接上供应商——敲 /model connect 接一条')
    expect(noModelAdvice(UNSELECTED)).toBe('还没有选好走哪个模型——敲 /model 挑一个')
    expect(noModelRefusal(UNCONFIGURED)).toBe('还没有接上供应商——敲 /model connect 接一条（原稿在 ↑ 里）')
    expect(providerRemovedNote('local', UNCONFIGURED)).toBe('「local」已断开，还没有接上供应商——敲 /model connect 接一条')
    expect(providerRemovedNote('local', UNSELECTED)).toBe('「local」已断开，还没有选好走哪个模型——敲 /model 挑一个')

    const all = [
      noModelAdvice(UNCONFIGURED),
      noModelAdvice(UNSELECTED),
      noModelRefusal(UNCONFIGURED),
      noModelRefusal(UNSELECTED),
      providerRemovedNote('local', UNCONFIGURED),
      providerRemovedNote('local', UNSELECTED),
    ].join(' ')
    for (const word of ['@magic', '装配', '注册表', 'defaultProvider', 'providers', 'providerId']) {
      expect(all).not.toContain(word)
    }
  })
})

describe('models.dev 文件资源缓存与装配预算/请求消费', () => {
  const id = 'MiniMax-M3.1-Flash'
  const catalog = (output = 512_000) => ({
    'minimax-cn': {
      api: 'https://api.minimax.cn/anthropic/v1',
      models: {
        [id]: {
          id,
          last_updated: '2026-10-19',
          limit: { context: 1_000_000, output },
          modalities: { input: ['text', 'image'], output: ['text'] },
          tool_call: true,
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        },
        'not-listed': { id: 'not-listed', limit: { context: 100 } },
      },
    },
  })

  test('文件缓存按需解析、TTL 过期与指纹记忆，失败保留旧缓存', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-models-dev-'))
    cleanups.push(() => rmSync(base, { recursive: true, force: true }))
    let now = 1000
    let calls = 0
    let broken = false
    const fetcher = async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toBe(MODELS_DEV_URL)
      expect(init?.headers).toBeUndefined()
      calls++
      return new Response(broken ? '{}' : JSON.stringify(catalog()))
    }
    const resource = createModelsDevResource(base, fetcher, () => now)
    await Promise.all([resource.refresh(), resource.refresh()])
    expect(calls).toBe(1)
    expect(resource.read().snapshot?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(512_000)
    await resource.refresh()
    expect(calls).toBe(1)
    now += MODELS_DEV_TTL_MS
    await resource.refresh()
    expect(calls).toBe(2)
    await resource.refresh(true)
    expect(calls).toBe(3)

    const file = join(base, MODELS_DEV_CACHE_FILE)
    const saved = readFileSync(file, 'utf8')
    broken = true
    await resource.refresh(true)
    expect(resource.read().failure).toContain('有效模型目录')
    expect(readFileSync(file, 'utf8')).toBe(saved)
    expect(readdirSync(join(base, 'cache'))).toEqual(['models.dev.json'])
    writeFileSync(file, JSON.stringify({ fetchedAt: now + 1, data: catalog(500_000) }))
    expect(resource.read().snapshot?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(500_000)
    expect(createModelsDevResource(base, fetcher).read().snapshot?.fetchedAt).toBe(now + 1)

    const memoBase = mkdtempSync(join(tmpdir(), 'magic-models-dev-memo-'))
    cleanups.push(() => rmSync(memoBase, { recursive: true, force: true }))
    const memoFetcher = async () => new Response(JSON.stringify(catalog()))
    const memo = createModelsDevResource(memoBase, memoFetcher)
    const memoFile = join(memoBase, MODELS_DEV_CACHE_FILE)
    expect(memo.read().snapshot).toBeUndefined()
    mkdirSync(join(memoBase, 'cache'), { recursive: true })
    writeFileSync(memoFile, JSON.stringify({ fetchedAt: 1000, data: catalog() }))
    const first = memo.read().snapshot
    expect(memo.read().snapshot).toBe(first)
    writeFileSync(memoFile, JSON.stringify({ fetchedAt: 2000, data: catalog(500_000) }))
    const second = memo.read().snapshot
    expect(second).not.toBe(first)
    expect(second?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(500_000)
    await createModelsDevResource(memoBase, memoFetcher).refresh()
    expect(memo.read().snapshot?.fetchedAt).toBeGreaterThan(2000)
  })

  test('不同 resource 实例与路径别名共享模块级解析缓存，文件变化、损坏或刷新后立即失效', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-models-dev-shared-'))
    const aliasParent = mkdtempSync(join(tmpdir(), 'magic-models-dev-alias-'))
    const alias = join(aliasParent, 'linked-base')
    symlinkSync(base, alias)
    cleanups.push(() => {
      rmSync(aliasParent, { recursive: true, force: true })
      rmSync(base, { recursive: true, force: true })
    })

    const file = join(base, MODELS_DEV_CACHE_FILE)
    mkdirSync(join(base, 'cache'), { recursive: true })
    writeFileSync(file, JSON.stringify({ fetchedAt: 1000, data: catalog(512_000) }))

    let refreshedOutput = 480_000
    const fetcher = async () => Response.json(catalog(refreshedOutput))
    const firstResource = createModelsDevResource(base, fetcher, () => 2000)
    const secondResource = createModelsDevResource(`${base}/./`, fetcher, () => 2000)
    const aliasResource = createModelsDevResource(alias, fetcher, () => 2000)

    const parseSpy = spyOn(JSON, 'parse')
    try {
      const first = firstResource.read().snapshot
      expect(first?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(512_000)
      expect(parseSpy).toHaveBeenCalledTimes(1)

      expect(secondResource.read().snapshot).toBe(first)
      expect(aliasResource.read().snapshot).toBe(first)
      expect(parseSpy).toHaveBeenCalledTimes(1)

      // 改变内容与文件尺寸，确定性触发重新解析并在实例间再次共享新引用。
      writeFileSync(file, JSON.stringify({ fetchedAt: 123_456, data: catalog(490_000) }))
      const updated = secondResource.read().snapshot
      expect(updated).not.toBe(first)
      expect(updated?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(490_000)
      expect(firstResource.read().snapshot).toBe(updated)
      expect(aliasResource.read().snapshot).toBe(updated)
      expect(parseSpy).toHaveBeenCalledTimes(2)

      // 损坏与删除都清空模块级缓存，不继续返回旧快照。
      writeFileSync(file, '{broken')
      expect(firstResource.read().snapshot).toBeUndefined()
      expect(secondResource.read().snapshot).toBeUndefined()
      rmSync(file)
      expect(aliasResource.read().snapshot).toBeUndefined()

      // 刷新成功写盘后，所有实例都读到新快照且仅解析一次。
      const parsesBeforeRefresh = parseSpy.mock.calls.length
      await firstResource.refresh(true)
      const refreshed = secondResource.read().snapshot
      expect(refreshed?.providers['minimax-cn']?.models[id]?.limits?.maxOutputTokens).toBe(480_000)
      expect(firstResource.read().snapshot).toBe(refreshed)
      expect(aliasResource.read().snapshot).toBe(refreshed)
      expect(parseSpy.mock.calls.length - parsesBeforeRefresh).toBe(1)

      // 刷新失败保留原文件与共享快照引用，并附带 failure。
      const failingResource = createModelsDevResource(base, async () => new Response('{}'), () => 5000)
      await failingResource.refresh(true)
      const afterFailure = aliasResource.read()
      expect(afterFailure.snapshot).toBe(refreshed)
      expect(afterFailure.failure).toContain('有效模型目录')
    } finally {
      parseSpy.mockRestore()
    }
  })

  test('执行者启动与 manager hello 握手不联网刷新 models.dev，且跨握手复用解析缓存', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-models-dev-startup-'))
    const ws = join(base, 'ws')
    mkdirSync(ws, { recursive: true })
    cleanups.push(() => rmSync(base, { recursive: true, force: true }))
    const configPath = join(base, 'config.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: { mm: { vendor: 'minimax', protocol: 'chat-completions', apiKey: 'SYNTHETIC' } },
        models: { cantrip: { provider: 'mm', model: id }, spell: { provider: 'mm', model: id } },
      }),
    )

    const fetchedUrls: string[] = []
    const denyFetch = (async (url: unknown) => {
      fetchedUrls.push(String(url))
      throw new Error(`启动路径不应联网请求：${String(url)}`)
    }) as unknown as typeof globalThis.fetch

    // 1) 执行者装配启动路径（无缓存与过期缓存均不得请求 models.dev 或供应商列表）。
    for (const seed of ['missing', 'stale'] as const) {
      if (seed === 'stale') {
        mkdirSync(join(base, 'cache'), { recursive: true })
        writeFileSync(join(base, MODELS_DEV_CACHE_FILE), JSON.stringify({ fetchedAt: 1, data: catalog(512_000) }))
      }
      const app = assemble({
        cwd: ws,
        magic: { base, home: base },
        config: loadConfig({ path: configPath, magic: { base, home: base } }),
        modelFetch: denyFetch,
      })
      try {
        await app.ready()
        await app.boot()
        expect(fetchedUrls).toEqual([])
      } finally {
        app.close()
      }
    }

    // 2) manager hello 握手与工作上下文快照（含 switch 与缺失/过期缓存）不得触发任何 fetch。
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(denyFetch)
    const parseSpy = spyOn(JSON, 'parse')
    try {
      const identity = {
        protocol: NATIVE_PROTOCOL,
        version: '0.0.0-test',
        source: 'test-source',
        base,
        serviceInstance: 'svc-test',
        nodeId: 'node-test',
      }
      const runHello = async (switchReq?: { readonly choice: 'cantrip' }) => {
        const sent: Wire[] = []
        let onMessage: ((message: Wire) => void) | undefined
        const fakeLink: Link<Wire> = {
          send: (msg) => { sent.push(msg); return true },
          onMessage: (cb) => { onMessage = cb },
          onClose: () => {},
          close: () => {},
          get closed() { return false },
        }
        const ctx = {
          identity,
          nodeName: 'TestNode',
          options: { magic: { base, home: base } },
          cluster: { getSelfNodeId: () => 'node-test' },
          diagnosticLog: { write: () => {}, setLevel: () => {} },
          evidencePaths: () => [],
          now: () => 10_000,
          available: true,
          control: { settings: async () => {} },
          executors: new Set(),
          stopped: false,
          mcpHost: { syncFromDiskIfChanged: async () => {} },
          probed: [],
          gateway: undefined,
          currentRevision: () => 1,
          runsView: () => [],
          reconcileNotice: () => undefined,
          retarget: () => {},
          spawnFresh: () => undefined,
          answerQuestion: () => {},
          catalog: async () => {},
          confirmStop: () => {},
          dropConnection: () => {},
          onCommand: async () => {},
          readHistory: async () => {},
          stopRun: () => {},
          store: {
            resolveSession: () => ({ status: 'missing' as const, query: '' }),
            listSessions: async () => [],
            schedules: { unpromotedScheduleSessionIds: () => [] },
            attention: { list: () => [], markRead: () => {} },
          },
          sessions: { workRoot: (s: string) => s },
          connections: createClientConnections(() => {}),
          native: { receive: () => false, changed: () => {} },
          questionRequests: new Map(),
        } as unknown as CommandsAdmissionContext

        installAdmission(ctx, async () => {}).acceptLink(fakeLink)
        onMessage!({
          t: 'hello',
          role: 'client',
          protocol: identity.protocol,
          version: identity.version,
          source: identity.source,
          cwd: ws,
          ...(switchReq === undefined ? {} : { switch: switchReq }),
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        return sent.find((m): m is Extract<Wire, { t: 'welcome' }> => m.t === 'welcome')
      }

      // 缺失缓存时不联网。
      rmSync(join(base, MODELS_DEV_CACHE_FILE), { force: true })
      const missingWelcome = await runHello({ choice: 'cantrip' })
      expect(missingWelcome?.refuse).toBeUndefined()
      expect(fetchedUrls).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(0)

      // 过期缓存时仍不联网，且直接读取本地缓存规格。
      writeFileSync(join(base, MODELS_DEV_CACHE_FILE), JSON.stringify({ fetchedAt: 1, data: catalog(512_000) }))
      parseSpy.mockClear()
      const firstHello = await runHello({ choice: 'cantrip' })
      const secondHello = await runHello({ choice: 'cantrip' })
      const snap = await buildWorkContextSnapshot({
        magic: { base, home: base },
        identity,
        nodeName: 'TestNode',
        cwd: ws,
        switch: { choice: 'cantrip' },
      })
      expect(firstHello?.workContext?.model?.contextWindow).toBe(488_000)
      expect(secondHello?.workContext?.model?.contextWindow).toBe(488_000)
      expect(snap.model?.contextWindow).toBe(488_000)
      expect(fetchedUrls).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(0)
      const catalogParses = parseSpy.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('minimax-cn'))
      expect(catalogParses).toHaveLength(1)
    } finally {
      parseSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  test('设置、只读预检与真实装配共用缓存规格', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-model-catalog-'))
    cleanups.push(() => rmSync(base, { recursive: true, force: true }))
    const path = join(base, 'config.json')
    let catalogCalls = 0
    let supplierCalls = 0
    const magic = { base, home: base }
    const settings = createSettings({
      magic,
      environment: {},
      fetch: async (url, init) => {
        if (String(url) === MODELS_DEV_URL) {
          expect(new Headers(init?.headers).has('authorization')).toBe(false)
          catalogCalls++
          return new Response(JSON.stringify(catalog()))
        }
        expect(String(url)).toBe('https://api.minimaxi.com/v1/models')
        supplierCalls++
        return new Response(JSON.stringify({ data: [{ id }] }))
      },
    })
    writeFileSync(path, JSON.stringify({ providers: { mm: { vendor: 'minimax', baseURL: 'https://api.minimaxi.com/v1', apiKey: 'TEST_SECRET', modelOverrides: { [`${id}-Preview`]: {} } } } }))
    const first = await settings.read()
    expect(catalogCalls).toBe(0)
    expect(supplierCalls).toBe(0)
    await settings.apply({ type: 'model.refresh', provider: 'mm' }, first.stamp)
    const snapshot = await settings.read()
    const row = snapshot.catalog[0] as ModelCatalogRow
    expect(catalogCalls).toBe(1)
    expect(row.cache?.snapshot?.models).toEqual([{ id }])
    expect(row.modelInfo?.[id]?.limits).toEqual({ maxContextTokens: 1_000_000, maxOutputTokens: 512_000 })
    expect(row.modelInfo?.[id]?.metadata).toEqual({ provider: 'minimax-cn', updatedAt: '2026-10-19' })
    expect(row.effectiveReasoning?.[id]?.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(JSON.stringify(snapshot)).not.toContain('TEST_SECRET')
    await settings.apply({ type: 'model.configure', provider: 'mm', model: id, choice: 'cantrip' }, snapshot.stamp)
    await settings.apply({ type: 'model.override', provider: 'mm', model: id, override: { limits: { maxOutputTokens: 4096 }, capabilities: { image: false } } }, configStamp(path))
    expect(JSON.parse(readFileSync(path, 'utf8')).providers.mm.modelOverrides[`${id}-Preview`]).toEqual({})
    const selected = await resolveManagedModel({
      magic,
      environment: {},
      defaults: { provider: 'mm', model: id, choice: 'cantrip', protocol: 'responses', endpoint: 'https://api.minimaxi.com/v1' },
      model: { reasoning: { mode: 'level', level: 'high' } },
    })
    expect(selected.reasoning).toEqual({ mode: 'level', level: 'high' })
    const choices = await managedModelChoices(magic, {})
    expect(choices[0] && 'capabilities' in choices[0] ? choices[0].capabilities?.image : undefined).toBe(false)

    const reqBase = mkdtempSync(join(tmpdir(), 'magic-models-dev-request-'))
    cleanups.push(() => rmSync(reqBase, { recursive: true, force: true }))
    const reqPath = join(reqBase, 'config.json')
    const sent: Record<string, unknown>[] = []
    const reqFetcher = async (url: unknown, init?: RequestInit) => {
      if (String(url) === MODELS_DEV_URL) return Response.json(catalog())
      if (String(url).endsWith('/models')) return Response.json({ data: [{ id }] })
      sent.push(JSON.parse(String(init?.body)))
      const frame = (choicesPayload: unknown) => `data: ${JSON.stringify({ id: 'test', model: id, choices: choicesPayload })}\n\n`
      return new Response(frame([{ index: 0, delta: { content: '完成' } }]) + frame([{ index: 0, delta: {}, finish_reason: 'stop' }]) + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    writeFileSync(reqPath, JSON.stringify({ providers: { mm: { vendor: 'minimax', protocol: 'chat-completions', apiKey: 'SYNTHETIC' } }, models: { default: { provider: 'mm', model: id } } }))
    await createModelsDevResource(reqBase, reqFetcher).refresh()
    for (const output of [512_000, 500_000]) {
      if (output === 500_000) writeFileSync(join(reqBase, MODELS_DEV_CACHE_FILE), JSON.stringify({ fetchedAt: Date.now(), data: catalog(output) }))
      const app = assemble({ cwd: reqBase, magic: { base: reqBase, home: reqBase }, config: loadConfig({ path: reqPath, magic: { base: reqBase, home: reqBase } }), modelFetch: reqFetcher })
      const shell = attachShell(app.shell)
      try {
        await app.ready()
        expect(app.switchModel({ reasoning: { mode: 'level', level: 'high' } }).ok).toBe(true)
        expect(app.contextWindow).toBe(1_000_000 - output)
        await shell.submit('检查输出上限')
        expect(shell.events.filter(event => event.kind === 'error')).toEqual([])
        expect(sent).toHaveLength(output === 512_000 ? 1 : 2)
        expect(sent.at(-1)?.max_completion_tokens).toBe(output)
        expect(sent.at(-1)?.reasoning_effort).toBe('high')
        expect(sent.at(-1)?.model).toBe(id)
      } finally { shell.dispose(); app.close() }
    }
  })
})

describe('协议与配置热更新组合规则', () => {
  function settingsSetup() {
    const home = tempDir('magic-proto-cfg-')
    const base = join(home, '.magic')
    const path = join(base, 'config.json')
    mkdirSync(base)
    cleanups.push(() => removeDir(home))
    let requests = 0
    const settings = createSettings({
      magic: { home, base },
      environment: { MAGIC_LOCAL_API_KEY: 'ENV_SENTINEL' },
      fetch: async url => {
        if (String(url) === MODELS_DEV_URL) return new Response('{}')
        requests++
        throw new Error('配置读写不应请求模型接口')
      },
    })
    const apply = async (action: SettingsAction) => settings.apply(action, (await settings.read()).stamp)
    return { settings, apply, path, requests: () => requests, raw: () => JSON.parse(readFileSync(path, 'utf8')) }
  }

  test('自定义无认证、官方协议兼容与能力读面均不拦保存，管理读面保留已有 Agent 组合', async () => {
    const g = settingsSetup()
    const model = '本地模型/精确:原始型号-2026-10'
    await g.apply({ type: 'provider.save', provider: 'local', name: '本地', baseURL: 'http://127.0.0.1:9000/custom/v2', protocol: 'responses', auth: 'none' })
    await g.apply({
      type: 'model.override',
      provider: 'local',
      model,
      override: { limits: { maxInputTokens: 32000, maxOutputTokens: 8000, maxContextTokens: 40000 }, capabilities: { image: false, tools: true } },
    })
    await g.apply({ type: 'model.configure', choice: 'arcane', provider: 'local', model: '另一型号' })
    await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'local', model, initialize: true })
    const snapshot = await g.settings.read()
    expect(snapshot.configuration.providers).toMatchObject({ local: { auth: 'none', keySource: 'none', keyConfigured: false } })
    expect(JSON.stringify(snapshot)).not.toContain('ENV_SENTINEL')
    expect(g.raw().models).toEqual({ cantrip: { provider: 'local', model }, spell: { provider: 'local', model }, arcane: { provider: 'local', model: '另一型号' } })
    await g.apply({ type: 'model.override', provider: 'local', model, override: null })
    expect(g.raw().providers.local.modelOverrides[model]).toBeUndefined()

    await g.apply({ type: 'provider.save', provider: 'ds', vendor: 'deepseek' })
    await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-v4-pro' })
    await g.apply({ type: 'provider.save', provider: 'ds', name: '更名' })
    expect(g.raw().providers.ds.protocol).toBeUndefined()
    await g.apply({ type: 'provider.save', provider: 'ds', protocol: 'responses' })
    expect(g.raw().providers.ds.protocol).toBe('responses')

    await g.apply({ type: 'model.override', provider: 'local', model: '只做嵌入的型号', override: { capabilities: { chat: false } } })
    await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'local', model: '只做嵌入的型号' })
    expect(g.raw().models.cantrip).toEqual({ provider: 'local', model: '只做嵌入的型号' })

    const stamp = (await g.settings.read()).stamp
    const next = { ...g.raw(), unrelated: { keep: true } }
    writeFileSync(g.path, JSON.stringify(next))
    await expect(g.settings.apply({ type: 'provider.save', provider: 'local', name: '未提交' }, stamp)).rejects.toThrow(/修改/)
    await expect(g.apply({ type: 'model.override', provider: 'local', model: 'm', override: { limits: { maxOutputTokens: 100, maxContextTokens: 50 } } })).rejects.toThrow(/联合上下文/)
    expect(g.raw()).toEqual(next)

    const support = { default: 'on' as const, disable: true, levels: ['minimal', 'low', 'private-level'], budget: { minTokens: 1024, maxTokens: 4096 } }
    await g.apply({ type: 'model.override', provider: 'local', model: 'm', override: { reasoningSupport: support } })
    const resp = ((await g.settings.read()).catalog as readonly ModelCatalogRow[]).find(row => row.provider === 'local')!
    expect(resp.effectiveReasoning?.m).toEqual({ default: 'on', disable: true, levels: ['minimal', 'low'] })
    expect(resp.modelOverrides?.m?.reasoningSupport).toEqual(support)
    await g.apply({ type: 'provider.save', provider: 'local', protocol: 'messages' })
    const msgs = ((await g.settings.read()).catalog as readonly ModelCatalogRow[]).find(row => row.provider === 'local')!
    expect(msgs.effectiveReasoning?.m).toEqual({ default: 'on', disable: true, levels: ['low'], budget: { minTokens: 1024, maxTokens: 4096 } })

    await g.apply({ type: 'provider.save', provider: 'local', baseURL: 'http://localhost:8000/v1', auth: 'none', protocol: 'responses' })
    await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'local', model: 'm' })
    const selection = { choice: 'cantrip' as const, provider: 'local', model: 'm', protocol: 'responses' as const, endpoint: 'http://localhost:8000/v1' }
    await g.apply({ type: 'provider.save', provider: 'local', baseURL: 'http://localhost:9000/v2', auth: 'none', protocol: 'messages' })
    expect((await g.settings.catalog(selection)).current).toEqual(selection)
    expect((await g.settings.catalog(selection, { choice: 'cantrip' })).current).toEqual({ ...selection, protocol: 'messages', endpoint: 'http://localhost:9000/v2' })
    expect(g.requests()).toBe(0)
  })

  test('改协议或地址后下一次请求按当前配置组装，不必重新选档', async () => {
    const seen: string[] = []
    const chat = 'data: {"choices":[{"index":0,"delta":{"content":"好"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n'
    const responses = [
      { type: 'response.created', response: { id: 'resp', created_at: 1, model: 'raw' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg' } },
      { type: 'response.output_text.delta', item_id: 'msg', output_index: 0, content_index: 0, delta: '好' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg' } },
      { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
    const modelFetch = async (input: unknown) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      seen.push(url.origin + url.pathname)
      const body = url.pathname.endsWith('/responses') ? responses : url.pathname.endsWith('/chat/completions') ? chat : undefined
      if (body === undefined) throw new Error(`未预期的模型请求：${url.pathname}`)
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }
    const stage = makeEngineStage({ config: { providers: { local: { baseURL: 'http://localhost:9000/prefix', protocol: 'chat-completions', auth: 'none' } }, models: { default: { provider: 'local', model: 'raw' } } } })
    const assembly = stage.assemble({ modelGateway: undefined, modelFetch })
    const shell = attachShell(assembly.shell, { timeoutMs: 5000 })
    try {
      await shell.submit('第一句')
      expect(seen).toEqual(['http://localhost:9000/prefix/chat/completions'])
      expect(assembly.models?.current()?.protocol).toBe('chat-completions')
      const raw = JSON.parse(readFileSync(stage.configPath, 'utf8'))
      raw.providers.local.protocol = 'responses'
      writeFileSync(stage.configPath, JSON.stringify(raw))
      await shell.submit('第二句')
      expect(seen.at(-1)).toBe('http://localhost:9000/prefix/responses')
      expect(assembly.models?.current()?.protocol).toBe('responses')
      raw.providers.local.baseURL = 'http://localhost:9001/new'
      writeFileSync(stage.configPath, JSON.stringify(raw))
      await shell.submit('第三句')
      expect(seen.at(-1)).toBe('http://localhost:9001/new/responses')
      expect(assembly.models?.current()?.endpoint).toBe('http://localhost:9001/new')
      expect(assembly.models?.current()).toMatchObject({ choice: 'spell', provider: 'local', model: 'raw' })
    } finally { shell.dispose(); assembly.close(); stage.dispose() }
  })
})
