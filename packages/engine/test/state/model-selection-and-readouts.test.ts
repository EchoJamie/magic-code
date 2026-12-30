/**
 * 模型选择配置、运行时模型切换（脚本与命令面）及内核三类读数（窗口分母、条目表）确定性测试。
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EventStamper, ModelGateway } from '@magic/agent-core'
import { createModelRegistry } from '@magic/agent-core'
import type { AgentModelConfig, KernelEvent, MagicConfig, ModelSwitchRequest } from '@magic/protocol'
import { attachShell, createFauxGateway, makeTestStamper, runShellScript } from '@magic/faux'
import {
  assemble,
  bindModelChoice,
  configureModel,
  createAgentModels,
  createRecordsStore,
  createSettings,
  describeConfig,
  effectiveDefaultTier,
  fallbackTier,
  loadConfig,
  resolveManagedModel,
  resolveModelChoice,
  type Assembly,
} from '../../src/index.ts'
import { eventsOfKind, magicAt, readDatabase, removeDir, tempDir, validConfig, writeConfig } from '../support/faux-stage.ts'

const providers = {
  main: { vendor: 'deepseek', protocol: 'chat-completions' as const, apiKey: 'local-main', baseURL: 'https://main.example/v1' },
  aux: { vendor: 'deepseek', protocol: 'chat-completions' as const, apiKey: 'local-aux', baseURL: 'https://aux.example/v1' },
}
const configuredModels = {
  cantrip: { provider: 'aux', model: 'deepseek-flash' },
  spell: { provider: 'main', model: 'deepseek-v4-pro' },
  arcane: { provider: 'main', model: 'deepseek-flash' },
} satisfies NonNullable<MagicConfig['models']>
const defaults: AgentModelConfig = {
  protocol: 'chat-completions',
  endpoint: providers.main.baseURL,
  choice: 'arcane',
  provider: 'main',
  model: 'deepseek-flash',
  reasoning: { mode: 'level', level: 'high' },
}

const isPreparation = (body: Record<string, any>): boolean => {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  return last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')
}

function endpoint(
  options: {
    failure?: 'server' | 'auth' | 'network' | 'empty' | 'incomplete' | 'cancel'
    mainLimit?: boolean
  } = {},
) {
  const seen: { url: string; body: Record<string, any> }[] = []
  let onPreparation!: () => void
  const preparationStarted = new Promise<void>((resolve) => {
    onPreparation = resolve
  })
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/models')) {
      return Response.json({
        data: [
          { id: 'deepseek-flash', reasoning: { disable: true, levels: ['high'] } },
          { id: 'deepseek-v4-pro' },
        ],
      })
    }
    const body = JSON.parse(String(init?.body))
    seen.push({ url, body })
    const prepare = isPreparation(body)
    if (prepare) onPreparation()
    if (!prepare && options.mainLimit && seen.filter((one) => !isPreparation(one.body)).length === 2) {
      return Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 })
    }
    if (prepare && options.failure === 'auth') return Response.json({ error: { message: 'authentication failed' } }, { status: 401 })
    if (prepare && options.failure === 'network') throw new TypeError('fetch failed: controlled network failure')
    if (prepare && options.failure === 'cancel') {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('controlled cancelled', 'AbortError')), {
          once: true,
        })
      })
    }
    if (prepare && options.failure === 'server') {
      return Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 })
    }
    const frame = (choices: unknown, usage?: unknown) =>
      `data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', created: 1, model: body.model, choices, usage })}\n\n`
    const turn =
      prepare && !options.failure
        ? { text: '## 目标与阶段\n保留这项约束\n## 下一步\n继续' }
        : { text: prepare ? (options.failure === 'empty' ? '' : '半截准备') : '工作答复' }
    return new Response(
      frame([
        {
          index: 0,
          delta: {
            role: 'assistant',
            ...(prepare ? { reasoning_content: '真实接续思考：先读证据再保存' } : {}),
            content: turn.text ?? '',
          },
        },
      ]) +
        (prepare && options.failure === 'incomplete'
          ? ''
          : frame([{ index: 0, delta: {}, finish_reason: 'stop' }], { prompt_tokens: 100, completion_tokens: 10 })) +
        'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof globalThis.fetch
  return { seen, fetch, preparationStarted }
}

function makeSelectionStage(config: Record<string, unknown>) {
  const root = tempDir('magic-model-select-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const configPath = writeConfig(root, validConfig({ dataDir: join(root, 'data'), ...config }))
  return {
    root,
    workspace,
    configPath,
    assemble(options: {
      readonly session?: string
      readonly modelFetch?: typeof globalThis.fetch
      readonly modelGateway?: (stamper: EventStamper) => ModelGateway
      readonly context?: Record<string, unknown>
    } = {}): Assembly {
      const { modelFetch, modelGateway, context } = options
      return assemble({
        cwd: workspace,
        session: options.session,
        config: loadConfig({ path: configPath, magic: magicAt(root) }),
        magic: magicAt(root),
        prompt: { platform: 'darwin', date: '2026-09-18' },
        ...(modelFetch === undefined ? {} : { modelFetch }),
        ...(modelGateway === undefined ? {} : { modelGateway }),
        ...(context === undefined ? {} : { context }),
      })
    },
    dispose: () => removeDir(root),
  }
}

describe('统一模型配置与执行选择', () => {
  test('首次初始化只填缺失档位；改 default 不连改三档且无模型调用', async () => {
    const root = tempDir('model-sel-save-')
    try {
      const path = writeConfig(root, {
        providers,
        models: { arcane: configuredModels.arcane },
        permissions: { rules: [] },
        marker: '保留',
      })
      expect(
        await configureModel({
          path,
          request: { choice: 'cantrip', provider: 'main', model: 'deepseek-flash', initialize: true },
        }),
      ).toEqual({ ok: true })
      const first = JSON.parse(readFileSync(path, 'utf8'))
      const seeded = { provider: 'main', model: 'deepseek-flash' }
      expect(first.models).toEqual({ cantrip: seeded, spell: seeded, arcane: configuredModels.arcane })
      expect(first.defaultTier).toBe('spell')

      expect(await configureModel({ path, request: { choice: 'cantrip', provider: 'aux', model: 'other' } })).toEqual({
        ok: true,
      })
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      expect(saved.models.cantrip).toEqual({ provider: 'aux', model: 'other' })
      expect(saved.models.spell).toEqual(seeded)
      expect(saved.marker).toBe('保留')
      expect(saved.permissions).toEqual({ rules: [] })
      expect(loadConfig({ path, magic: magicAt(root) }).config.models).toEqual(saved.models)
    } finally {
      removeDir(root)
    }
  })

  test('配置损坏和旧来源明确拒绝且不覆盖不迁移', async () => {
    const root = tempDir('model-sel-invalid-')
    try {
      for (const config of [
        { providers: { main: { ...providers.main, model: 'raw' } } },
        { providers: { main: { ...providers.main, modelOverrides: { 'deepseek-flash': { reasoning: { mode: 'off' } } } } } },
        { providers, models: { wrong: configuredModels.cantrip } },
        { providers, models: { cantrip: { provider: 'missing', model: 'raw' } } },
        { providers, agentRoles: { worker: { name: '执行', instructions: '执行', model: { provider: 'main', model: 'raw' } } } },
      ]) {
        const path = writeConfig(root, config)
        const before = readFileSync(path, 'utf8')
        expect(() => loadConfig({ path, magic: magicAt(root) })).toThrow()
        expect(readFileSync(path, 'utf8')).toBe(before)
      }
      const path = writeConfig(root, { providers, models: [] })
      expect((await configureModel({ path, request: { choice: 'cantrip', ...configuredModels.cantrip } })).ok).toBe(false)
    } finally {
      removeDir(root)
    }
  })

  test('未配置档位、原始组合与思考调节隔离规则', () => {
    expect(resolveModelChoice({ providers, configuredModels: {}, config: { choice: 'cantrip' } })).toEqual({
      ok: false,
      reason: 'Cantrip 尚未配置；请在 /config · 模型与连接 中设置',
    })
    for (const config of [{ provider: 'main', model: 'deepseek-flash' }, { choice: 'cantrip', provider: 'main' }]) {
      expect(resolveModelChoice({ providers, configuredModels, config: config as ModelSwitchRequest }).ok).toBe(false)
    }

    const modelInfoOf = (_provider: string, id: string) => ({ id, reasoning: { disable: true, levels: ['high'] } })
    const changed = { ...configuredModels, default: configuredModels.cantrip }
    expect(
      resolveModelChoice({
        providers,
        modelInfoOf,
        configuredModels: changed,
        defaults,
        config: { reasoning: { mode: 'off' } },
      }),
    ).toEqual({ ok: true, selection: { ...defaults, reasoning: { mode: 'off' } } })
    expect(
      resolveModelChoice({
        providers,
        modelInfoOf,
        configuredModels: changed,
        defaults,
        config: { choice: 'cantrip' },
      }),
    ).toEqual({
      ok: true,
      selection: {
        choice: 'cantrip',
        ...configuredModels.cantrip,
        protocol: 'chat-completions',
        endpoint: providers.aux.baseURL,
      },
    })

    const options = { providers, modelInfoOf, stamper: makeTestStamper(), env: {} }
    const first = createAgentModels({ options, configuredModels, defaults })
    const second = createAgentModels({ options, configuredModels, defaults, config: { choice: 'cantrip' } })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error('成员未创建')
    expect(second.models.use({ ...second.selection, reasoning: { mode: 'off' } }).ok).toBe(true)
    expect(first.models.current()).toEqual(defaults)
    const resumed = createModelRegistry(options)
    expect(resumed.use(first.selection)).toEqual({ ok: true, selection: defaults })
    const created = createAgentModels({ options, configuredModels: changed, defaults: first.selection })
    expect(created.ok && created.selection).toEqual(first.selection)
    expect(
      resolveModelChoice({
        providers,
        configuredModels,
        defaults,
        role: { choice: 'spell' },
        config: { choice: 'cantrip' },
      }),
    ).toEqual({
      ok: true,
      selection: {
        choice: 'cantrip',
        ...configuredModels.cantrip,
        protocol: 'chat-completions',
        endpoint: providers.aux.baseURL,
      },
    })
  })

  test('出站来自配置、编辑映射保留当前成员、内联接续简报与超限失败或取消回滚', async () => {
    {
      const wire = endpoint()
      const stage = makeSelectionStage({ providers, models: configuredModels, defaultTier: 'cantrip' })
      const assembly = stage.assemble({ modelFetch: wire.fetch })
      const shell = attachShell(assembly.shell)
      try {
        await shell.submit('第一轮')
        const before = assembly.models?.current()
        const changed = { ...configuredModels, spell: { provider: 'main', model: 'deepseek-v4-pro' } }
        const raw = JSON.parse(readFileSync(stage.configPath, 'utf8'))
        writeFileSync(stage.configPath, JSON.stringify({ ...raw, models: changed }))
        expect(assembly.switchModel({ provider: 'aux', model: 'deepseek-flash' } as unknown as ModelSwitchRequest).ok).toBe(
          false,
        )
        expect(assembly.models?.current()).toEqual(before)
        await shell.submit('原成员继续')
        expect(wire.seen.map((one) => one.url)).toEqual([
          'https://aux.example/v1/chat/completions',
          'https://aux.example/v1/chat/completions',
        ])
        expect(assembly.switchModel({ choice: 'spell' }).ok).toBe(true)
        await shell.submit('明确应用新配置')
        expect(wire.seen.at(-1)?.url).toBe('https://main.example/v1/chat/completions')
        expect(wire.seen.at(-1)?.body.model).toBe('deepseek-v4-pro')
        expect(assembly.models?.current()).toEqual({
          choice: 'spell',
          ...changed.spell,
          protocol: 'chat-completions',
          endpoint: providers.main.baseURL,
        })
      } finally {
        shell.dispose()
        assembly.close()
        stage.dispose()
      }
    }

    {
      const wire = endpoint()
      const stage = makeSelectionStage({ providers, models: configuredModels, defaultTier: 'cantrip' })
      const assembly = stage.assemble({
        modelFetch: wire.fetch,
        context: { nearTokens: 0, compactAtTokens: 1, compactAtFraction: 0.000001 },
      })
      const shell = attachShell(assembly.shell)
      try {
        await shell.submit('保留这项约束')
        await shell.submit('继续这项工作')
        const calls = wire.seen.filter((one) => isPreparation(one.body))
        const mainCall = wire.seen.find((one) => !isPreparation(one.body))
        expect(calls.length).toBeGreaterThan(0)
        expect(calls[0]!.body.tools).toEqual(mainCall?.body.tools)
        expect(
          wire.seen.every(
            (one) => one.url === 'https://aux.example/v1/chat/completions' && one.body.model === 'deepseek-flash',
          ),
        ).toBe(true)
        const database = readDatabase(assembly.paths.database)
        try {
          expect(database.entries.filter((one) => one.kind === 'user')).toHaveLength(2)
          const summaries = database.entries.filter((one) => one.kind === 'summary')
          expect(summaries.length).toBeGreaterThan(0)
          expect(JSON.parse(summaries.at(-1)!.payload!)).toMatchObject({ format: 'compaction-v2' })
          expect(database.entries.some((one) => one.kind === 'continuation')).toBe(false)
        } finally {
          database.close()
        }
        expect(eventsOfKind(shell.events, 'context.compacted').length).toBeGreaterThan(0)
        expect(assembly.models?.current()).toEqual({
          choice: 'cantrip',
          ...configuredModels.cantrip,
          protocol: 'chat-completions',
          endpoint: providers.aux.baseURL,
        })
      } finally {
        shell.dispose()
        assembly.close()
        stage.dispose()
      }
    }

    {
      const wire = endpoint({ mainLimit: true, failure: 'server' })
      const stage = makeSelectionStage({ providers, models: configuredModels })
      const app = stage.assemble({
        modelFetch: wire.fetch,
        context: { nearTokens: 0, compactAtTokens: 100000000, compactAtFraction: 2 },
      })
      const shell = attachShell(app.shell)
      try {
        await shell.submit('已经确认的约束与原始工作')
        await shell.submit('继续这件工作')
        expect(wire.seen.filter((one) => !isPreparation(one.body))).toHaveLength(2)
        expect(wire.seen.filter((one) => isPreparation(one.body)).length).toBeGreaterThan(0)
        expect(eventsOfKind(shell.events, 'error').map((one) => one.data.message).join('\n')).toContain('暂不能继续')
        const db = readDatabase(app.paths.database)
        try {
          expect(db.entries.filter((one) => one.kind === 'summary')).toEqual([])
        } finally {
          db.close()
        }
      } finally {
        shell.dispose()
        app.close()
        stage.dispose()
      }
    }

    {
      const wire = endpoint({ failure: 'cancel' })
      const stage = makeSelectionStage({ providers, models: configuredModels })
      const app = stage.assemble({
        modelFetch: wire.fetch,
        context: { nearTokens: 0, compactAtTokens: 1, compactAtFraction: 0.000001 },
      })
      const shell = attachShell(app.shell)
      try {
        await shell.submit('保留原始约束')
        const pending = shell.submit('继续工作')
        await wire.preparationStarted
        shell.send({ type: 'turn.interrupt' })
        await pending
        expect(eventsOfKind(shell.events, 'error')).toEqual([])
        expect(eventsOfKind(shell.events, 'turn.end').at(-1)?.data.reason).toBe('aborted')
        const db = readDatabase(app.paths.database)
        try {
          expect(db.entries.filter((one) => one.kind === 'summary')).toEqual([])
          expect(db.entries.filter((one) => one.kind === 'user')).toHaveLength(2)
        } finally {
          db.close()
        }
      } finally {
        shell.dispose()
        app.close()
        stage.dispose()
      }
    }

    {
      const wire = endpoint()
      const models = createModelRegistry({ providers, stamper: makeTestStamper(), fetch: wire.fetch })
      const stream = models.stream({ messages: [{ role: 'user', content: '输入' }] })
      for await (const _event of stream.events) {
        /* 消费流 */
      }
      expect((await stream.result).error).toBeDefined()
      expect(wire.seen).toHaveLength(0)
    }
  })
})

const ALPHA_KEY = 'sk-alpha-abcdefghijklmnop'
const BETA_KEY = 'sk-beta-abcdefghijklmnop'
const TWO_PROVIDERS = {
  alpha: {
    protocol: 'chat-completions' as const,
    baseURL: 'https://alpha.example/v1',
    apiKey: ALPHA_KEY,
    modelOverrides: { 'alpha-1': { limits: { maxContextTokens: 200_000 } } },
  },
  beta: { protocol: 'chat-completions' as const, baseURL: 'https://beta.example/v1', apiKey: BETA_KEY },
}

function splitEndpoint(replies: { readonly alpha: string; readonly beta: string }) {
  const seen: {
    readonly url: string
    readonly model: string
    readonly authorization: string | null
    readonly messages: readonly { readonly role: string; readonly content: unknown }[]
  }[] = []
  let calls = 0

  const fetch = (async (input: unknown, init?: { body?: unknown; headers?: unknown }) => {
    const url = String(input)
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'alpha-1' }, { id: 'beta-1' }] })
    calls += 1
    const body = JSON.parse(String(init?.body)) as {
      model?: string
      messages?: readonly { role: string; content: unknown }[]
    }
    seen.push({
      url,
      model: String(body.model),
      authorization: new Headers(init?.headers as Record<string, string>).get('authorization'),
      messages: body.messages ?? [],
    })

    const text = url.includes('alpha.example') ? replies.alpha : replies.beta
    const frame = (payload: Record<string, unknown>): string =>
      `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1_700_000_000, model: body.model, ...payload })}\n\n`

    return new Response(
      frame({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] }) +
        frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
        frame({ choices: [], usage: { prompt_tokens: 11 * calls, completion_tokens: 5, total_tokens: 11 * calls + 5 } }) +
        'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as unknown as typeof globalThis.fetch

  return { fetch, seen }
}

function switchStage() {
  return makeSelectionStage({
    defaultTier: 'cantrip',
    models: {
      cantrip: { provider: 'alpha', model: 'alpha-1' },
      spell: { provider: 'beta', model: 'beta-1' },
      arcane: { provider: 'alpha', model: 'alpha-1' },
    },
    providers: TWO_PROVIDERS,
  })
}

async function askCatalog(handle: {
  send(command: { readonly type: 'model.list' }): void
  until(test: (event: KernelEvent) => boolean, timeoutMs?: number): Promise<KernelEvent>
}): Promise<Extract<KernelEvent, { kind: 'model.catalog' }>> {
  const armed = handle.until((event) => event.kind === 'model.catalog')
  handle.send({ type: 'model.list' })
  const event = await armed
  if (event.kind !== 'model.catalog') throw new Error(`等来的不是条目表：${event.kind}`)
  return event
}

describe('运行时切换与读数契约', () => {
  test('会话中途切换条目保留完整上下文、同会话入库且凭据隔离', async () => {
    const land = switchStage()
    const { fetch, seen } = splitEndpoint({ alpha: '记下了：17', beta: '你让我记的是 17' })
    try {
      const assembly = land.assemble({ modelFetch: fetch })
      expect(assembly.models?.list()).toEqual([{ id: 'alpha' }, { id: 'beta' }])
      const handle = attachShell(assembly.shell)

      await handle.submit('记住一个数：17')
      expect(assembly.switchModel({ choice: 'spell' })).toEqual({
        ok: true,
        selection: {
          choice: 'spell',
          provider: 'beta',
          model: 'beta-1',
          protocol: 'chat-completions',
          endpoint: 'https://beta.example/v1',
        },
      })
      await handle.submit('我刚才让你记的数是多少')

      expect(seen.map((one) => [one.url, one.model])).toEqual([
        ['https://alpha.example/v1/chat/completions', 'alpha-1'],
        ['https://beta.example/v1/chat/completions', 'beta-1'],
      ])
      const flatten = JSON.stringify(seen[1]?.messages ?? [])
      expect(flatten).toContain('记住一个数：17')
      expect(flatten).toContain('记下了：17')
      expect(flatten).toContain('我刚才让你记的数是多少')
      expect(seen[1]?.messages[0]?.role).toBe('system')
      expect(handle.events.every((event) => event.session === assembly.session)).toBe(true)
      expect(eventsOfKind(handle.events, 'model.call.start').map((e) => e.data.model)).toEqual(['alpha-1', 'beta-1'])
      expect(seen.map((r) => r.authorization)).toEqual([`Bearer ${ALPHA_KEY}`, `Bearer ${BETA_KEY}`])
      expect(JSON.stringify(handle.events)).not.toContain(ALPHA_KEY)
      expect(JSON.stringify(handle.events)).not.toContain(BETA_KEY)

      handle.dispose()
      const db = readDatabase(assembly.paths.database)
      try {
        const dump = JSON.stringify(db.entries) + JSON.stringify(db.events)
        expect(dump).not.toContain(ALPHA_KEY)
        expect(dump).not.toContain(BETA_KEY)
        expect(new Set(db.entries.map((entry) => entry.session))).toEqual(new Set([assembly.session!]))
        expect(db.entries.length).toBeGreaterThanOrEqual(4)
      } finally {
        db.close()
      }
      assembly.close()
    } finally {
      land.dispose()
    }
  })

  test('脚本步骤切换、无会话先切换及切换失败回滚与 model.switched 落库', async () => {
    {
      const land = switchStage()
      const { fetch, seen } = splitEndpoint({ alpha: '甲答', beta: '乙答' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        const events: KernelEvent[] = []
        const off = assembly.shell.subscribe((event) => events.push(event))
        assembly.shell.send({ type: 'model.switch', choice: 'spell' })
        const handle = attachShell(assembly.shell)
        await handle.submit('起个头')
        off()
        handle.dispose()
        assembly.close()
        expect(seen[0]?.model).toBe('beta-1')
        expect(eventsOfKind(events, 'model.call.start')[0]?.data.model).toBe('beta-1')
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      const { fetch, seen } = splitEndpoint({ alpha: '甲答', beta: '乙答' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        const handle = await runShellScript(
          assembly.shell,
          { inputs: ['第一轮', { switch: { choice: 'spell' } }, '第二轮'] },
          { onSwitch: (request) => assembly.switchModel(request), boot: () => assembly.boot() },
        )
        expect(seen.map((request) => request.model)).toEqual(['alpha-1', 'beta-1'])
        const switched = eventsOfKind(handle.events, 'model.switched')
        expect(switched).toHaveLength(1)
        expect(switched[0]?.data).toEqual({
          ok: true,
          choice: 'spell',
          provider: 'beta',
          model: 'beta-1',
          protocol: 'chat-completions',
          endpoint: 'https://beta.example/v1',
        })
        handle.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      const { fetch, seen } = splitEndpoint({ alpha: '甲答', beta: '乙答' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        await expect(
          runShellScript(
            assembly.shell,
            { inputs: ['第一轮', { switch: { choice: 'nowhere' as never } }, '第二轮'] },
            { onSwitch: (request) => assembly.switchModel(request) },
          ),
        ).rejects.toThrow(/换模型不成功.*未知模型档位/)
        expect(seen).toHaveLength(1)
        await expect(runShellScript(assembly.shell, { inputs: [{ switch: { choice: 'spell' } }] })).rejects.toThrow(
          /没接「换模型」的落点/,
        )
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      const { fetch } = splitEndpoint({ alpha: '甲答', beta: '乙答' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        const events: KernelEvent[] = []
        const off = assembly.shell.subscribe((event) => events.push(event))
        const handle = attachShell(assembly.shell)
        await handle.submit('起个头')
        assembly.shell.send({ type: 'model.switch', choice: 'spell' })
        assembly.shell.send({ type: 'model.switch', choice: 'nowhere' as never })
        off()
        handle.dispose()
        assembly.close()

        const switched = eventsOfKind(events, 'model.switched')
        expect(switched).toHaveLength(2)
        expect(switched[0]?.data.ok).toBe(true)
        expect(switched[1]?.data.ok).toBe(false)
        const resumed = land.assemble({ session: switched[0]!.session, modelFetch: fetch })
        try {
          expect(resumed.models?.current()).toMatchObject({ choice: 'spell', provider: 'beta', model: 'beta-1' })
        } finally { resumed.close() }
        expect(events.map((event) => event.kind)).not.toContain('error')
        expect(assembly.models?.current()).toEqual({
          choice: 'spell',
          provider: 'beta',
          model: 'beta-1',
          protocol: 'chat-completions',
          endpoint: 'https://beta.example/v1',
        })
      } finally {
        land.dispose()
      }
    }
  })

  test('伴侣定向切档保存活跃会话的选择，保留 /model 设置的开局档位', async () => {
    const land = switchStage()
    const { fetch } = splitEndpoint({ alpha: '甲', beta: '乙' })
    const assembly = land.assemble({ modelFetch: fetch })
    const handle = attachShell(assembly.shell)
    try {
      await handle.submit('起个头')
      const initial = assembly.models!.current()!
      handle.send({ type: 'model.switch', choice: 'spell' })
      expect(assembly.models?.current()?.choice).toBe('spell')
      expect(assembly.applyModel({ ...initial, choice: 'arcane' }).ok).toBe(true)
      expect(assembly.records.readSessionSummary(assembly.session!)).toMatchObject({
        modelChoice: 'arcane', modelProvider: 'alpha', model: 'alpha-1',
      })

      // 配置写入按序执行，等后续保存完成再读盘。
      const saved = handle.until(event => event.kind === 'model.catalog' && event.data.saved === true)
      handle.send({ type: 'model.configure', choice: 'cantrip', provider: 'alpha', model: 'alpha-1' })
      await saved
      expect(loadConfig({ path: land.configPath, magic: magicAt(land.root) }).config.defaultTier).toBe('spell')
    } finally {
      handle.dispose()
      assembly.close()
      land.dispose()
    }
  })

  test.each([
    ['spell', 'beta', 'beta-1'],
    ['arcane', 'alpha', 'alpha-1'],
  ] as const)('空战报先切档再回复，首条实际请求沿用已选档位 %s 与型号', async (choice, provider, model) => {
    const land = switchStage()
    const { fetch, seen } = splitEndpoint({ alpha: '甲', beta: '乙' })
    try {
      const store = createRecordsStore({ dataDir: magicAt(land.root).base, workspace: [land.workspace] })
      try {
        store.createSession('report', 1)
        store.setSessionModel('report', model, provider, choice)
      } finally { store.close() }
      const assembly = land.assemble({ session: 'report', modelFetch: fetch })
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('继续')
        expect(seen[0]?.model).toBe(model)
        expect(eventsOfKind(handle.events, 'model.call.start')[0]?.data.choice).toBe(choice)
      } finally {
        handle.dispose()
        assembly.close()
      }
    } finally { land.dispose() }
  })

  test('窗口总量分母随声明有无呈现、model.list 全量读面不落库且空会话不落账', async () => {
    {
      const land = switchStage()
      const { fetch } = splitEndpoint({ alpha: '甲', beta: '乙' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        const handle = attachShell(assembly.shell)
        await handle.submit('嗨')
        expect(assembly.switchModel({ choice: 'spell' }).ok).toBe(true)
        await handle.submit('再来一句')

        const usages = eventsOfKind(handle.events, 'model.usage').map((e) => e.data)
        expect(usages).toEqual([
          { inputTokens: 11, outputTokens: 5, totalTokens: 16, contextWindow: 195_904 },
          { inputTokens: 22, outputTokens: 5, totalTokens: 27 },
        ])
        expect('contextWindow' in (usages[1] ?? {})).toBe(false)

        const catalog = await askCatalog(handle)
        expect(catalog.data.entries.map(({ provider, baseURL, keySource }) => ({ provider, baseURL, keySource }))).toEqual([
          { provider: 'alpha', baseURL: 'https://alpha.example/v1', keySource: 'config' },
          { provider: 'beta', baseURL: 'https://beta.example/v1', keySource: 'config' },
        ])
        expect(catalog.data.current).toEqual({
          choice: 'spell',
          provider: 'beta',
          model: 'beta-1',
          protocol: 'chat-completions',
          endpoint: 'https://beta.example/v1',
        })

        handle.dispose()
        assembly.close()
        const db = readDatabase(assembly.paths.database)
        try {
          expect(db.events.map((event) => event.kind)).not.toContain('model.catalog')
        } finally {
          db.close()
        }
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      const { fetch } = splitEndpoint({ alpha: '甲', beta: '乙' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        expect(assembly.session).toBeUndefined()
        const handle = attachShell(assembly.shell)
        const catalog = await askCatalog(handle)
        expect(catalog.data.entries).toHaveLength(2)
        handle.dispose()
        assembly.close()
        const db = readDatabase(assembly.paths.database)
        try {
          expect(db.sessions).toEqual([])
        } finally {
          db.close()
        }
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      try {
        const assembly = land.assemble({
          modelGateway: (stamper) => createFauxGateway({ stamper, turns: [] }),
        })
        expect(assembly.models).toBeUndefined()
        const handle = attachShell(assembly.shell)
        const catalog = await askCatalog(handle)
        expect(catalog.data.entries).toEqual([])
        expect(catalog.data.note).toContain('注册表')
        expect(catalog.data.current).toBeUndefined()
        handle.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }

    {
      const land = switchStage()
      const { fetch } = splitEndpoint({ alpha: '甲', beta: '乙' })
      try {
        const assembly = land.assemble({ modelFetch: fetch })
        const provider = assembly.models!.current()!.provider
        const saved = await configureModel({ path: assembly.config.path, request: { choice: 'spell', provider, model: 'beta-x' } })
        expect(saved.ok).toBe(true)
        expect(assembly.switchModel({ choice: 'spell' }).ok).toBe(true)
        const handle = attachShell(assembly.shell)
        const catalog = await askCatalog(handle)
        expect(catalog.data.current).toEqual({
          choice: 'spell',
          provider: 'alpha',
          model: 'beta-x',
          protocol: 'chat-completions',
          endpoint: 'https://alpha.example/v1',
        })
        handle.dispose()
        assembly.close()
      } finally {
        land.dispose()
      }
    }
  })

  test('统一全局兜底档位为 spell（单档配置按 spell → arcane → cantrip 回退），resolveManagedModel 遵循 defaultTier，内务调用保持 cantrip', async () => {
    expect(fallbackTier(undefined)).toBe('spell')
    expect(fallbackTier({})).toBe('spell')
    expect(fallbackTier({ cantrip: configuredModels.cantrip, spell: configuredModels.spell, arcane: configuredModels.arcane })).toBe('spell')
    expect(fallbackTier({ cantrip: configuredModels.cantrip, arcane: configuredModels.arcane })).toBe('arcane')
    expect(fallbackTier({ cantrip: configuredModels.cantrip })).toBe('cantrip')
    expect(effectiveDefaultTier('cantrip', configuredModels)).toBe('cantrip')
    expect(effectiveDefaultTier(undefined, configuredModels)).toBe('spell')

    // 未指定 defaultTier 且三档齐全 → 选 spell
    expect(resolveModelChoice({ providers, configuredModels })).toEqual({
      ok: true,
      selection: {
        choice: 'spell',
        ...configuredModels.spell,
        protocol: 'chat-completions',
        endpoint: providers.main.baseURL,
      },
    })
    // 仅配置 cantrip 单档 → 不因缺少 spell 报错，自动回退 cantrip
    expect(resolveModelChoice({ providers, configuredModels: { cantrip: configuredModels.cantrip } })).toEqual({
      ok: true,
      selection: {
        choice: 'cantrip',
        ...configuredModels.cantrip,
        protocol: 'chat-completions',
        endpoint: providers.aux.baseURL,
      },
    })
    // 仅配置 arcane 单档 → 回退 arcane
    expect(resolveModelChoice({ providers, configuredModels: { arcane: configuredModels.arcane } })).toEqual({
      ok: true,
      selection: {
        choice: 'arcane',
        ...configuredModels.arcane,
        protocol: 'chat-completions',
        endpoint: providers.main.baseURL,
      },
    })
    // 三档全空 → 提示 Spell 尚未配置
    expect(resolveModelChoice({ providers, configuredModels: {} })).toEqual({
      ok: false,
      reason: 'Spell 尚未配置；请在 /config · 模型与连接 中设置',
    })

    const root = tempDir('magic-default-tier-')
    try {
      const magic = magicAt(root)
      mkdirSync(magic.base, { recursive: true })
      const configPath = writeConfig(magic.base, { providers, models: configuredModels })
      const loaded = loadConfig({ path: configPath, magic })
      expect(loaded.providerId).toBe('main')
      expect(describeConfig(loaded)).toContain('deepseek-v4-pro')
      const settings = createSettings({
        magic,
        environment: {},
        fetch: async () => { throw new Error('不应联网') },
      })
      expect((await settings.read()).configuration.defaultTier).toBe('spell')

      // resolveManagedModel 在未传 defaults/model 时按统一兜底解析为 spell
      expect(await resolveManagedModel({ magic, environment: {} })).toMatchObject({
        choice: 'spell',
        provider: 'main',
        model: 'deepseek-v4-pro',
      })

      // 显式 defaultTier=arcane 时 resolveManagedModel 遵循 defaultTier
      writeConfig(magic.base, { providers, models: configuredModels, defaultTier: 'arcane' })
      expect(await resolveManagedModel({ magic, environment: {} })).toMatchObject({
        choice: 'arcane',
        provider: 'main',
        model: 'deepseek-flash',
      })

      // 单档仅配置 cantrip 时 resolveManagedModel 与 settings.read 均无缝回退 cantrip
      writeConfig(magic.base, { providers, models: { cantrip: configuredModels.cantrip } })
      expect((await settings.read()).configuration.defaultTier).toBe('cantrip')
      expect(await resolveManagedModel({ magic, environment: {} })).toMatchObject({
        choice: 'cantrip',
        provider: 'aux',
        model: 'deepseek-flash',
      })

      // 内务轻量调用（bindModelChoice）省略 choice 时仍显式走 cantrip
      const housekeeping = bindModelChoice({
        configuredModels,
        request: {},
        options: { providers, stamper: makeTestStamper(), env: {} },
      })
      expect('gateway' in housekeeping).toBe(true)
      const missingCantrip = bindModelChoice({
        configuredModels: { spell: configuredModels.spell },
        request: {},
        options: { providers, stamper: makeTestStamper(), env: {} },
      })
      expect('failure' in missingCantrip && missingCantrip.failure).toContain('Cantrip')

      // newAgent=true 且 defaults 缺省或其档位已被清除时，仅指定 reasoning 仍回退统一默认档位（spell）再应用思考参数
      const reasoningOnlyProviders = {
        main: {
          ...providers.main,
          modelOverrides: {
            'deepseek-v4-pro': { reasoningSupport: { disable: true, levels: ['low', 'high'] as const } },
            'deepseek-old': { reasoningSupport: { disable: true, levels: ['low', 'high'] as const } },
          },
        },
      }
      const clearedTierFallback = resolveModelChoice({
        providers: reasoningOnlyProviders,
        configuredModels: { spell: { provider: 'main', model: 'deepseek-v4-pro' } },
        newAgent: true,
        defaults: {
          choice: 'arcane',
          provider: 'main',
          model: 'deepseek-old',
          protocol: 'chat-completions',
          endpoint: providers.main.baseURL,
        },
        config: { reasoning: { mode: 'level', level: 'high' } },
      })
      expect(clearedTierFallback).toMatchObject({
        ok: true,
        selection: {
          choice: 'spell',
          provider: 'main',
          model: 'deepseek-v4-pro',
          reasoning: { mode: 'level', level: 'high' },
        },
      })
      // 角色仅配置 reasoning 且 defaults 缺省时同样回退默认档位
      const roleReasoningOnly = resolveModelChoice({
        providers: reasoningOnlyProviders,
        configuredModels: { spell: { provider: 'main', model: 'deepseek-v4-pro' } },
        newAgent: true,
        role: { reasoning: { mode: 'off' } },
      })
      expect(roleReasoningOnly).toMatchObject({
        ok: true,
        selection: {
          choice: 'spell',
          provider: 'main',
          model: 'deepseek-v4-pro',
          reasoning: { mode: 'off' },
        },
      })
      // 非 newAgent（既有会话无当前模型）仅调 reasoning 仍显式报错
      expect(resolveModelChoice({
        providers: reasoningOnlyProviders,
        configuredModels: { spell: { provider: 'main', model: 'deepseek-v4-pro' } },
        config: { reasoning: { mode: 'off' } },
      })).toEqual({ ok: false, reason: '当前还没有模型；请先在 /model 选择模型档位' })

      // resolveManagedModel(newAgent: false) 在 config.models.spell 变更或清空后，仅改 reasoning 仍保留运行中会话锁定的原模型
      writeConfig(magic.base, {
        providers: reasoningOnlyProviders,
        models: { spell: { provider: 'main', model: 'deepseek-v4-pro' } },
      })
      const locked = {
        choice: 'spell' as const,
        provider: 'main',
        model: 'deepseek-old',
        protocol: 'chat-completions' as const,
        endpoint: providers.main.baseURL,
      }
      expect(await resolveManagedModel({
        magic,
        environment: {},
        defaults: locked,
        newAgent: false,
        model: { reasoning: { mode: 'off' } },
      })).toMatchObject({
        choice: 'spell',
        provider: 'main',
        model: 'deepseek-old',
        reasoning: { mode: 'off' },
      })
      // 显式指定 choice 时仍按当前 config.models 重新解析新映射
      expect(await resolveManagedModel({
        magic,
        environment: {},
        defaults: locked,
        newAgent: false,
        model: { choice: 'spell' },
      })).toMatchObject({
        choice: 'spell',
        provider: 'main',
        model: 'deepseek-v4-pro',
      })
    } finally {
      removeDir(root)
    }
  })
})
