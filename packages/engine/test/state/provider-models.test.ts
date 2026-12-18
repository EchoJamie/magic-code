/**
 * 连接级模型目录发现、缓存持久化、预算同源解析、认证来处展示及出站输出上限校验。
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent, ModelCatalogRow } from '@magic/protocol'
import { MAX_COMPLETION_TOKENS, MODELS_DEV_URL, resolveModelSource } from '@magic/agent-core'
import { attachShell } from '@magic/faux'
import { assemble, loadConfig } from '../../src/index.ts'
import { magicAt, removeDir, tempDir, writeConfig } from '../support/faux-stage.ts'

type Call = {
  readonly url: string
  readonly authorization: string | undefined
  readonly body: Record<string, unknown> | undefined
}

function frame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'deepseek-flash',
    ...payload,
  })}\n\n`
}

function fakeVendor(
  listed: readonly Record<string, unknown>[] = [
    { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
    { id: 'deepseek-v4-pro', object: 'model', owned_by: 'deepseek' },
  ],
): { readonly fetch: typeof globalThis.fetch; readonly calls: Call[] } {
  const calls: Call[] = []

  const fetch = (async (input: unknown, init?: { headers?: unknown; body?: unknown }) => {
    const url = String(input)
    if (url === MODELS_DEV_URL) {
      return Response.json({
        deepseek: {
          api: 'https://api.deepseek.com',
          models: { 'deepseek-flash': { id: 'deepseek-flash', reasoning_options: [{ type: 'toggle' }] } },
        },
      })
    }
    const headers = new Headers(init?.headers as Record<string, string> | undefined)
    calls.push({
      url,
      authorization: headers.get('authorization') ?? undefined,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    })

    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ object: 'list', data: listed }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(
      frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '收到' } }] }) +
        frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
        frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) +
        'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as unknown as typeof globalThis.fetch

  return { fetch, calls }
}

function stage() {
  const root = tempDir('magic-provider-')
  const workspace = join(root, 'ws')
  const dataDir = join(root, 'data')
  mkdirSync(workspace, { recursive: true })
  const configPath = writeConfig(root, {
    models: {},
    providers: { ds: { vendor: 'deepseek', protocol: 'chat-completions', apiKey: 'sk-not-a-real-key' } },
    dataDir,
  })
  return { root, configPath, workspace, dataDir, dispose: () => removeDir(root) }
}

type Extracted<K extends KernelEvent['kind']> = Extract<KernelEvent, { kind: K }>

function waitFor<K extends KernelEvent['kind']>(
  shell: { until(test: (event: KernelEvent) => boolean, timeoutMs?: number): Promise<KernelEvent> },
  kind: K,
): Promise<Extracted<K>> {
  return shell.until((event) => event.kind === kind, 3000) as Promise<Extracted<K>>
}

async function pollCatalogUntilPopulated(shell: ReturnType<typeof attachShell>): Promise<ModelCatalogRow | undefined> {
  let row: ModelCatalogRow | undefined
  for (let i = 0; i < 40 && (row?.cache?.snapshot?.models.length ?? 0) === 0; i += 1) {
    const armed = waitFor(shell, 'model.catalog')
    shell.send({ type: 'model.list' })
    row = (await armed).data.entries[0]
    if ((row?.cache?.snapshot?.models.length ?? 0) === 0) await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return row
}

async function chooseModel(app: ReturnType<typeof assemble>, model: string) {
  const shell = attachShell(app.shell)
  try {
    const saved = waitFor(shell, 'model.catalog')
    shell.send({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model })
    const result = await saved
    expect(result.data.saved).toBe(true)
    expect(result.data.note).toContain('已有 Agent 的选择保留')
    return app.switchModel({ choice: 'cantrip' })
  } finally {
    shell.dispose()
  }
}

describe('连接级模型发现、缓存复用与参数收敛', () => {
  test('列表来自接口并落盘复用、选择与保存分离、外部修改配置与凭据来处同源一致', async () => {
    const land = stage()
    const vendor = fakeVendor()

    try {
      const assembly = assemble({
        cwd: land.workspace,
        config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
        modelFetch: vendor.fetch,
        magic: magicAt(land.root),
        prompt: { platform: 'darwin', date: '2026-09-23' },
      })
      const shell = attachShell(assembly.shell)
      await assembly.ready()

      const row = await pollCatalogUntilPopulated(shell)
      expect(row?.provider).toBe('ds')
      expect(row?.vendor).toBe('deepseek')
      expect(row?.cache?.snapshot?.models.map((one) => one.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
      expect(vendor.calls[0]?.url).toBe('https://api.deepseek.com/models')
      expect(vendor.calls[0]?.authorization).toBe('Bearer sk-not-a-real-key')
      expect(Object.hasOwn(row ?? {}, 'model')).toBe(false)

      expect(await chooseModel(assembly, 'deepseek-v4-pro')).toEqual({
        ok: true,
        selection: {
          choice: 'cantrip',
          provider: 'ds',
          model: 'deepseek-v4-pro',
          protocol: 'chat-completions',
          endpoint: 'https://api.deepseek.com',
        },
      })

      await shell.submit('嗨')
      const chat = vendor.calls.find((call) => call.url.endsWith('/chat/completions'))
      expect(chat?.body?.['model']).toBe('deepseek-v4-pro')
      const usages = shell.events.filter((event): event is Extracted<'model.usage'> => event.kind === 'model.usage')
      expect(usages).toHaveLength(1)
      expect(usages[0]?.data).toMatchObject({ inputTokens: 12, outputTokens: 3 })

      const saved = waitFor(shell, 'model.catalog')
      shell.send({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-v4-pro' })
      await saved
      const after = JSON.parse(readFileSync(land.configPath, 'utf8')) as {
        models: { cantrip?: { provider: string; model: string } }
        providers: Record<string, Record<string, unknown>>
      }
      expect(after.models.cantrip).toEqual({ provider: 'ds', model: 'deepseek-v4-pro' })
      expect(Object.keys(after.providers)).toEqual(['ds'])

      shell.dispose()
      assembly.close()
    } finally {
      land.dispose()
    }
  })

  test('缓存落盘重开不重打列表接口；改连接名与保存默认不偷切当前选中', async () => {
    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const first = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        await first.ready()
        await first.modelInfo.refresh('ds')
        first.close()

        const callsBefore = vendor.calls.length
        const second = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        await second.ready()
        const shell = attachShell(second.shell)
        const armed = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.list' })
        const listing = await armed
        expect(listing.data.entries[0]?.cache?.snapshot?.models.map((one) => one.id)).toEqual([
          'deepseek-flash',
          'deepseek-v4-pro',
        ])
        expect(vendor.calls.length).toBe(callsBefore)
        shell.dispose()
        second.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const assembly = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        const shell = attachShell(assembly.shell)
        await assembly.ready()
        expect((await chooseModel(assembly, 'deepseek-v4-pro')).ok).toBe(true)
        const bound = assembly.models

        const afterRename = waitFor(shell, 'provider.catalog')
        shell.send({ type: 'provider.save', provider: 'ds', name: '我的 DeepSeek' })
        await afterRename

        const armed = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.list' })
        const renamed = await armed
        expect(renamed.data.entries[0]?.name).toBe('我的 DeepSeek')
        expect(assembly.models).toBe(bound)
        expect(renamed.data.current).toEqual({
          choice: 'cantrip',
          provider: 'ds',
          model: 'deepseek-v4-pro',
          protocol: 'chat-completions',
          endpoint: 'https://api.deepseek.com',
        })

        const saved = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-flash' })
        expect((await saved).data.current?.model).toBe('deepseek-v4-pro')
        await shell.submit('保存后仍用已有绑定')
        expect(vendor.calls.findLast((call) => call.url.endsWith('/chat/completions'))?.body?.['model']).toBe(
          'deepseek-v4-pro',
        )
        expect(assembly.switchModel({ choice: 'cantrip' }).ok).toBe(true)
        await shell.submit('明确切换后采用新映射')
        expect(vendor.calls.findLast((call) => call.url.endsWith('/chat/completions'))?.body?.['model']).toBe(
          'deepseek-flash',
        )

        shell.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }
  })

  test('明确关闭思考、外部改写配置重读、预算三处同源与认证来处展示', async () => {
    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const configPath = writeConfig(land.root, {
          models: {
            default: { provider: 'ds', model: 'deepseek-flash' },
            cantrip: { provider: 'ds', model: 'deepseek-flash' },
            spell: { provider: 'ds', model: 'deepseek-flash' },
            arcane: { provider: 'ds', model: 'deepseek-flash' },
          },
          providers: { ds: { vendor: 'deepseek', protocol: 'chat-completions', apiKey: 'sk-not-a-real-key' } },
          dataDir: land.dataDir,
        })
        const assembly = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        const shell = attachShell(assembly.shell)
        await assembly.ready()
        await assembly.modelInfo.refresh('ds')
        expect(assembly.switchModel({ reasoning: { mode: 'off' } }).ok).toBe(true)
        await shell.submit('嗨')
        const chat = vendor.calls.find((call) => call.url.endsWith('/chat/completions'))
        expect(chat?.body?.['thinking']).toEqual({ type: 'disabled' })
        const armed = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.list' })
        expect((await armed).data.current?.reasoning).toEqual({ mode: 'off' })
        shell.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const assembly = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        const shell = attachShell(assembly.shell)
        await assembly.ready()
        const readKeySource = async () => {
          const armed = waitFor(shell, 'model.catalog')
          shell.send({ type: 'model.list' })
          return (await armed).data.entries[0]?.keySource
        }
        expect(await readKeySource()).toBe('config')
        writeConfig(land.root, {
          models: { default: { provider: 'ds', model: 'deepseek-flash' }, cantrip: { provider: 'ds', model: 'deepseek-flash' } },
          providers: { ds: { vendor: 'deepseek', protocol: 'chat-completions' } },
          dataDir: land.dataDir,
        })
        expect(await readKeySource()).not.toBe('config')
        shell.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const configPath = writeConfig(land.root, {
          models: {
            default: { provider: 'ds', model: 'deepseek-flash' },
            cantrip: { provider: 'ds', model: 'deepseek-flash' },
            spell: { provider: 'ds', model: 'deepseek-flash' },
            arcane: { provider: 'ds', model: 'deepseek-flash' },
          },
          providers: {
            ds: {
              vendor: 'deepseek',
              protocol: 'chat-completions',
              apiKey: 'sk-not-a-real-key',
              modelOverrides: { 'deepseek-v4-pro': { limits: { maxContextTokens: 30_000, maxOutputTokens: 1_000 } } },
            },
          },
          dataDir: land.dataDir,
        })
        const assembly = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        const shell = attachShell(assembly.shell)
        await assembly.ready()
        await shell.submit('先走一轮')
        expect(shell.events.findLast((event): event is Extracted<'model.call.start'> => event.kind === 'model.call.start')?.data.inputBudget).toBeUndefined()

        const switched = waitFor(shell, 'model.switched')
        expect((await chooseModel(assembly, 'deepseek-v4-pro')).ok).toBe(true)
        expect((await switched).data.inputBudget).toBe(29_000)

        const armed = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.list' })
        const catalog = await armed
        expect(catalog.data.currentInputBudget).toBe(29_000)
        expect(Object.hasOwn(catalog.data.entries[0] ?? {}, 'contextWindow')).toBe(false)

        await shell.submit('换过之后再走一轮')
        expect(shell.events.findLast((e): e is Extracted<'model.call.start'> => e.kind === 'model.call.start')?.data.inputBudget).toBe(29_000)
        expect(shell.events.findLast((e): e is Extracted<'model.usage'> => e.kind === 'model.usage')?.data.contextWindow).toBe(29_000)
        shell.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = stage()
      const vendor = fakeVendor()
      const configPath = writeConfig(land.root, {
        models: {
          cantrip: { provider: 'ds', model: 'm' },
          spell: { provider: 'other', model: 'm' },
          arcane: { provider: 'other', model: 'm' },
        },
        providers: {
          ds: { protocol: 'chat-completions', baseURL: 'https://fixture.invalid/ds' },
          other: { protocol: 'chat-completions', baseURL: 'https://fixture.invalid/other' },
        },
        dataDir: land.dataDir,
      })
      process.env['MAGIC_DS_API_KEY'] = 'sk-not-a-real-key'
      try {
        const assembly = assemble({
          cwd: land.workspace,
          config: loadConfig({ path: configPath, magic: magicAt(land.root) }),
          modelFetch: vendor.fetch,
          magic: magicAt(land.root),
          prompt: { platform: 'darwin', date: '2026-09-23' },
        })
        const shell = attachShell(assembly.shell)
        await assembly.ready()
        const armed = waitFor(shell, 'model.catalog')
        shell.send({ type: 'model.list' })
        const rows = (await armed).data.entries
        expect(rows.find((one) => one.provider === 'ds')?.keySource).toBe('env')
        expect(rows.find((one) => one.provider === 'other')?.keySource).toBeUndefined()
        expect(JSON.stringify(rows)).not.toContain('sk-not-a-real-key')
        shell.dispose()
        assembly.close()
      } finally {
        delete process.env['MAGIC_DS_API_KEY']
        land.dispose()
      }
    }

    {
      const land = stage()
      const vendor = fakeVendor()
      try {
        const configPath = writeConfig(land.root, { providers: { mm: { baseURL: 'https://api.minimaxi.com/v1', apiKey: 'sk-old' } } })
        const loaded = loadConfig({ path: configPath, magic: magicAt(land.root) })
        expect(loaded.config.providers.mm).toEqual({ baseURL: 'https://api.minimaxi.com/v1', apiKey: 'sk-old' })
        expect(resolveModelSource(loaded.config.providers.mm!, 'handwritten-model')).toEqual({
          protocol: 'responses',
          endpoint: 'https://api.minimaxi.com/v1',
        })
        expect(vendor.calls).toEqual([])
      } finally {
        land.dispose()
      }
    }
  })
})

const DEEPSEEK_LISTED: readonly Record<string, unknown>[] = [
  {
    id: 'deepseek-flash',
    object: 'model',
    owned_by: 'deepseek',
    name: 'DeepSeek-V4.1-Flash',
    context_window: 1_048_576,
    max_output_tokens: 393_216,
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
    api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history' } },
  },
]

async function outboundBodyOf(listed: readonly Record<string, unknown>[], model: string) {
  const land = stage()
  const vendor = fakeVendor(listed)
  try {
    const assembly = assemble({
      cwd: land.workspace,
      config: loadConfig({ path: land.configPath, magic: magicAt(land.root) }),
      modelFetch: vendor.fetch,
      magic: magicAt(land.root),
      prompt: { platform: 'darwin', date: '2026-09-23' },
    })
    const shell = attachShell(assembly.shell)
    await assembly.ready()
    await pollCatalogUntilPopulated(shell)
    expect((await chooseModel(assembly, model)).ok).toBe(true)
    await shell.submit('嗨')
    const chat = vendor.calls.find((call) => call.url.endsWith('/chat/completions'))
    shell.dispose()
    assembly.close()
    return { body: chat?.body ?? {}, land: land.workspace, dataDir: magicAt(land.root).base, session: assembly.session! }
  } finally {
    land.dispose()
  }
}

describe('输出上限取自模型信息', () => {
  test('接口提供 max_output_tokens 时直落请求体，缺省回落兜底且其余字段完全同形', async () => {
    const withIt = await outboundBodyOf(DEEPSEEK_LISTED, 'deepseek-flash')
    const without = await outboundBodyOf(
      DEEPSEEK_LISTED.map(({ max_output_tokens: _drop, ...rest }) => rest),
      'deepseek-flash',
    )

    expect(withIt.body['max_tokens']).toBe(393_216)
    expect(withIt.body['max_tokens']).not.toBe(MAX_COMPLETION_TOKENS)
    expect(withIt.body['max_completion_tokens']).toBeUndefined()

    expect(without.body['max_tokens']).toBe(MAX_COMPLETION_TOKENS)
    expect(without.body['max_completion_tokens']).toBeUndefined()

    const strip = (one: { body: Record<string, unknown>; land: string; dataDir: string; session: string }) =>
      JSON.stringify(Object.fromEntries(Object.entries(one.body).filter(([key]) => key !== 'max_tokens')))
        .split(one.dataDir)
        .join('<数据目录>')
        .split(one.land)
        .join('<工作区>')
        .split(one.session)
        .join('<会话>')
    expect(strip(withIt)).toBe(strip(without))
  })
})
