/**
 * 模型 HTTP SSE 系统边界：成员多路并发、跨进程缓存隔离、思考回传/分离提炼、Web 提炼、重试上限与会话切换隔离。
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRoleConfig, KernelEvent, ModelCacheAccess, ModelInfoSnapshot, ModelSwitchRequest, PageFetch, ProviderConfig } from '@magic/protocol'
import { createPageDistiller, type WebSource } from '@magic/agent-core'
import { attachShell, drainStream, makeTestStamper } from '@magic/faux'
import {
  MODEL_CACHE_DIR,
  assemble,
  bindModelChoice,
  createAgentModels,
  createFileModelInfoCache,
  loadConfig,
  validateSelection,
  type Assembly,
} from '../src/index.ts'
import { eventsOfKind, magicAt, readDatabase, removeDir, tempDir, validConfig, writeConfig } from './support/faux-stage.ts'

type ScriptedTurn =
  | { readonly kind: 'text'; readonly text: string; readonly reasoning?: string }
  | {
      readonly kind: 'tool'
      readonly name: string
      readonly args: Record<string, unknown>
      readonly reasoning?: string
      readonly text?: string
    }
  | { readonly kind: 'http'; readonly status: number; readonly message: string }

type RecordedHttpCall = {
  readonly path: string
  readonly model: string
  readonly body: Record<string, unknown>
  readonly assistantReasoning: string | undefined
  readonly authorization: string | null
}

function startScriptedLlm(turns: readonly ScriptedTurn[]) {
  const calls: RecordedHttpCall[] = []
  let index = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname.endsWith('/models')) {
        return Response.json({ object: 'list', data: [] })
      }
      const body = (await request.json()) as Record<string, unknown>
      const messages = (body['messages'] as readonly Record<string, unknown>[] | undefined) ?? []
      const lastAssistant = [...messages].reverse().find((m) => m['role'] === 'assistant')
      calls.push({
        path: url.pathname,
        model: String(body['model'] ?? ''),
        body,
        assistantReasoning:
          typeof lastAssistant?.['reasoning_content'] === 'string'
            ? lastAssistant['reasoning_content']
            : undefined,
        authorization: request.headers.get('authorization'),
      })

      const turn = turns[Math.min(index, Math.max(0, turns.length - 1))] ?? { kind: 'text' as const, text: '好' }
      index += 1
      if (turn.kind === 'http') {
        return Response.json({ error: { message: turn.message } }, { status: turn.status })
      }

      const model = String(body['model'] ?? 'model')
      const chunk = (delta: Record<string, unknown>, finish?: string, usage?: Record<string, number>) =>
        `data: ${JSON.stringify({
          id: `cmpl-${calls.length}`,
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model,
          choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
          ...(usage ? { usage } : {}),
        })}\n\n`

      let payload = ''
      if (turn.reasoning) payload += chunk({ role: 'assistant', reasoning_content: turn.reasoning })
      if (turn.kind === 'text') {
        payload += chunk({ ...(turn.reasoning ? {} : { role: 'assistant' }), content: turn.text })
        payload += chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 })
      } else {
        if (turn.text) payload += chunk({ role: 'assistant', content: turn.text })
        payload += chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${calls.length}`,
              type: 'function',
              function: { name: turn.name, arguments: JSON.stringify(turn.args) },
            },
          ],
        })
        payload += chunk({}, 'tool_calls', { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 })
      }
      payload += 'data: [DONE]\n\n'
      return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })

  return {
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    origin: `http://127.0.0.1:${server.port}`,
    calls,
    chats: () => calls.filter((c) => c.path.endsWith('/chat/completions')),
    stop: () => server.stop(true),
  }
}

function makeLightToolsStage(config: Record<string, unknown>) {
  const root = tempDir('magic-model-http-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const configPath = writeConfig(root, validConfig({ dataDir: join(root, 'data'), ...config }))
  return {
    root,
    workspace,
    configPath,
    assemble(extra: Record<string, unknown> = {}): Assembly {
      return assemble({
        cwd: workspace,
        config: loadConfig({ path: configPath, magic: magicAt(root) }),
        magic: magicAt(root),
        prompt: { platform: 'darwin', date: '2026-09-25' },
        coding: {
          codingSession: () => ({
            tools: [],
            gate: { decide: async () => 'approve' as const, answer: () => {}, cancelAll: () => {} },
            toolExtension: {},
            ownNoteCall: () => false,
            promptSections: () => [],
            formatRules: (base) => base,
            tailBlocks: [],
          }),
        },
        ...extra,
      })
    },
    dispose: () => removeDir(root),
  }
}

async function untilCondition(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('成员多供应商 HTTP 出站、隔离与跨进程缓存', () => {
  function memberEndpoint() {
    const seen: { route: string; body: Record<string, unknown> }[] = []
    const held = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const route = new URL(req.url).pathname
        const body = (await req.json()) as Record<string, unknown>
        seen.push({ route, body })
        if (body['model'] === 'hold') {
          entered.resolve()
          await held.promise
        }
        if (body['model'] === 'reject') {
          return Response.json(
            { error: { message: '受控端点拒绝该模型', type: 'invalid_request_error' } },
            { status: 400 },
          )
        }
        const delta = { content: `${route}:${String(body['model'])}` }
        return new Response(
          `data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta }] })}\n\ndata: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const providers: Record<string, ProviderConfig> = {
      ds: {
        protocol: 'chat-completions',
        modelOverrides: Object.fromEntries(
          ['same', 'hold', 'reject', 'alternate', 'next'].map((id) => [
            id,
            { reasoningSupport: { disable: true, levels: ['low', 'high'] } },
          ]),
        ),
        baseURL: `http://127.0.0.1:${server.port}/ds`,
        apiKey: 'local-ds-test',
      },
      mm: { protocol: 'chat-completions', baseURL: `http://127.0.0.1:${server.port}/mm`, apiKey: 'local-mm-test' },
      missing: {
        protocol: 'chat-completions',
        modelOverrides: Object.fromEntries(
          ['same', 'hold', 'reject', 'alternate', 'next'].map((id) => [
            id,
            { reasoningSupport: { disable: true, levels: ['low', 'high'] } },
          ]),
        ),
        baseURL: `http://127.0.0.1:${server.port}/missing`,
      },
    }
    const configuredModels = {
      cantrip: { provider: 'mm', model: 'same' },
      spell: { provider: 'ds', model: 'same' },
      arcane: { provider: 'ds', model: 'hold' },
    }
    const modelInfoOf = (_provider: string, model: string) =>
      ['same', 'hold', 'reject', 'alternate', 'next'].includes(model)
        ? { id: model, reasoning: { disable: true, levels: ['low', 'high'] } }
        : undefined
    return {
      seen,
      providers,
      configuredModels,
      modelInfoOf,
      held,
      entered,
      close() {
        held.resolve()
        server.stop(true)
      },
    }
  }

  const defaults = {
    protocol: 'chat-completions' as const,
    endpoint: 'https://models.example/v1',
    choice: 'spell' as const,
    provider: 'ds',
    model: 'same',
    reasoning: { mode: 'level' as const, level: 'high' },
  }
  const reviewer: AgentRoleConfig = { name: '审查', instructions: '只给证据和结论', model: { reasoning: { mode: 'off' } } }
  const req = { model: 'ignored-by-registry', messages: [{ role: 'user' as const, content: '受控端点测试' }] }

  test('成员预检、多供应商平行出站、在途取消隔离与服务端拒绝原样上浮', async () => {
    const e = memberEndpoint()
    try {
      for (const bad of [{ provider: 'missing' }, { provider: 'mm', reasoning: { mode: 'off' as const } }, { provider: 'no-such' }]) {
        const res = createAgentModels({
          configuredModels: e.configuredModels,
          defaults,
          role: reviewer,
          config: bad as ModelSwitchRequest,
          options: { providers: e.providers, stamper: makeTestStamper(), env: {} },
        })
        expect(res.ok).toBe(false)
        expect('models' in res).toBe(false)
      }
      expect(e.seen).toEqual([])

      const role = structuredClone(reviewer)
      const collabDefaults = structuredClone(defaults)
      const a = createAgentModels({
        configuredModels: e.configuredModels,
        role,
        defaults: collabDefaults,
        options: { providers: e.providers, modelInfoOf: e.modelInfoOf, stamper: makeTestStamper({ session: 'member-a' }), env: {} },
      })
      const b = createAgentModels({
        configuredModels: e.configuredModels,
        role,
        defaults: collabDefaults,
        config: { choice: 'cantrip', reasoning: { mode: 'default' } },
        options: { providers: e.providers, modelInfoOf: e.modelInfoOf, stamper: makeTestStamper({ session: 'member-b' }), env: {} },
      })
      if (!a.ok || !b.ok) throw new Error('成员应创建成功')
      ;(role as { model: unknown }).model = { choice: 'spell' }
      collabDefaults.provider = 'missing'

      const first = await Promise.all([drainStream(a.models.stream(req)), drainStream(b.models.stream(req))])
      expect(first.map((one) => one.result.text)).toEqual(['/ds/chat/completions:same', '/mm/chat/completions:same'])
      expect(e.seen.find((one) => one.route.startsWith('/ds'))?.body['reasoning_effort']).toBe('none')
      expect(e.seen.find((one) => one.route.startsWith('/mm'))?.body['reasoning_effort']).toBeUndefined()

      expect(validateSelection({ providers: e.providers, configuredModels: e.configuredModels, models: a.models, config: { reasoning: { mode: 'level', level: 'low' } } }).ok).toBe(true)
      expect(e.seen.length).toBe(2)

      a.models.use({ choice: 'cantrip', provider: 'ds', model: 'hold', reasoning: { mode: 'level', level: 'high' } })
      const abort = new AbortController()
      const running = drainStream(a.models.stream(req, { signal: abort.signal }))
      await e.entered.promise
      expect(a.models.use({ ...a.models.current()!, model: 'next', reasoning: { mode: 'off' } }).ok).toBe(true)
      abort.abort()
      expect((await drainStream(b.models.stream(req))).result.error).toBeUndefined()
      expect((await running).result.aborted).toBe(true)
      await drainStream(a.models.stream(req))
      expect(e.seen.at(-1)?.body['model']).toBe('next')
      expect(e.seen.at(-1)?.body['reasoning_effort']).toBe('none')

      const strict = createAgentModels({
        configuredModels: e.configuredModels,
        defaults,
        options: { providers: e.providers, stamper: makeTestStamper(), retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } },
      })
      if (!strict.ok) throw new Error(strict.reason)
      strict.models.use({ ...strict.models.current()!, choice: 'cantrip', model: 'reject', reasoning: { mode: 'level', level: 'high' } })
      const failed = await drainStream(strict.models.stream(req))
      expect(failed.result.error?.message).toContain('受控端点拒绝')
    } finally {
      e.close()
    }
  })

  test('跨进程真文件模型缓存按接入身份隔离读写与清理', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-cache-sys-'))
    const fileNameOf = (providerId: string, accessId: string) => {
      const slug = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('base64url').slice(0, 22)
      return `${slug(providerId)}.${slug(accessId)}.json`
    }
    const childScript = join(import.meta.dir, 'support/model-cache-child.ts')
    const runChild = (accessId: string) =>
      Bun.spawnSync([process.execPath, childScript], {
        env: { ...process.env, MC_DIR: dir, MC_ACCESS: accessId },
        stdout: 'pipe',
        stderr: 'pipe',
      }).exitCode
    const access = (id: string): ModelCacheAccess => ({ id })
    const snap = (over: Partial<ModelInfoSnapshot> = {}): ModelInfoSnapshot => ({
      provider: 'ds',
      scope: 'deepseek@https://api.deepseek.com',
      fetchedAt: 1_000,
      models: [{ id: 'a' }],
      ...over,
    })

    try {
      const cache = createFileModelInfoCache(dir)
      await cache.replace(snap({ fetchedAt: Date.now(), models: [{ id: 'NEW-ENDPOINT-ONLY' }] }), access('cfg:new'))
      expect(runChild('cfg:old')).toBe(0)
      expect((await cache.read('ds', access('cfg:new')))?.models).toEqual([{ id: 'NEW-ENDPOINT-ONLY' }])
      expect(readdirSync(join(dir, MODEL_CACHE_DIR)).sort()).toEqual(
        [fileNameOf('ds', 'cfg:new'), fileNameOf('ds', 'cfg:old')].sort(),
      )
      await cache.drop('ds', access('cfg:old'))
      expect((await cache.read('ds', access('cfg:new')))?.models).toEqual([{ id: 'NEW-ENDPOINT-ONLY' }])
      expect(readdirSync(join(dir, MODEL_CACHE_DIR))).toEqual([fileNameOf('ds', 'cfg:new')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('思考载荷回传、分离提炼与网页提炼路由', () => {
  test('DeepSeek 与 MiniMax 真实思考字段回传且缺省不编造', async () => {
    const REASONING = '先看清路径再动手：不进屏但必须回传'
    const REPLY = '看完了，没动它。'
    for (const [vendor, model, withReasoning] of [
      ['deepseek', 'deepseek-flash', true],
      ['minimax', 'MiniMax-M3', true],
      ['deepseek', 'deepseek-flash', false],
      ['minimax', 'MiniMax-M3', false],
    ] as const) {
      const llm = startScriptedLlm([
        { kind: 'text', text: REPLY, ...(withReasoning ? { reasoning: REASONING } : {}) },
        { kind: 'text', text: '好，接着来。' },
      ])
      const stage = makeLightToolsStage({
        models: {
          default: { provider: 'local', model },
          cantrip: { provider: 'local', model },
          spell: { provider: 'local', model },
          arcane: { provider: 'local', model },
        },
        providers: { local: { vendor, protocol: 'chat-completions', baseURL: llm.baseURL, apiKey: 'sk-test-fake' } },
      })
      const assembly = stage.assemble()
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('看一下这个仓库')
        expect(eventsOfKind(handle.events, 'error')).toEqual([])
        const db = readDatabase(assembly.paths.database)
        const assistant = db.entries.filter((e) => e.kind === 'assistant').map((e) => JSON.parse(e.payload ?? 'null'))
        db.close()
        if (withReasoning) {
          const { reasoningMs, ...payload } = assistant[0]
          if (reasoningMs !== undefined) expect(reasoningMs).toBeGreaterThan(0)
          expect(payload).toEqual({
            reasoning: REASONING,
            reasoningState: { provider: 'local', model, protocol: 'chat-completions', endpoint: llm.baseURL },
          })
        } else {
          expect(assistant[0]).toBeNull()
        }
        await handle.submit('接着做')
        expect(llm.chats()[1]?.assistantReasoning).toBe(withReasoning ? REASONING : undefined)
      } finally {
        handle.dispose()
        assembly.close()
        llm.stop()
        stage.dispose()
      }
    }
  })

  test('bindModelChoice 默认思考不发关参，修改配置不影响已绑定实例', async () => {
    for (const kind of ['minimax', 'custom'] as const) {
      const llm = startScriptedLlm([{ kind: 'text', reasoning: '内部思考', text: '使用 <think>code</think>，版本 2。' }])
      try {
        const model = kind === 'minimax' ? 'MiniMax-M2.7-highspeed' : 'custom-distill'
        const config: ProviderConfig = {
          protocol: 'chat-completions',
          apiKey: 'sk-test-fake',
          baseURL: llm.baseURL,
          ...(kind === 'minimax'
            ? { vendor: 'minimax' }
            : { modelOverrides: { [model]: { reasoningSupport: { default: 'on', disable: false } } } }),
        }
        const bound = bindModelChoice({
          options: { providers: { local: config }, stamper: makeTestStamper(), env: {} },
          configuredModels: { cantrip: { provider: 'local', model } },
          request: { choice: 'cantrip' },
        })
        if ('failure' in bound) throw new Error(bound.failure)
        const outcome = await createPageDistiller({ gateway: bound.gateway }).distill(
          { url: 'https://example.com/doc', page: '版本 2', prompt: '版本是什么？' },
          {},
        )
        expect(outcome).toMatchObject({ ok: true, answer: '使用 <think>code</think>，版本 2。' })
        expect(llm.chats()[0]?.body['thinking']).toBeUndefined()
        expect(llm.chats()[0]?.body['tools']).toBeUndefined()
      } finally {
        llm.stop()
      }
    }

    const a = startScriptedLlm([{ kind: 'text', text: 'A' }])
    const b = startScriptedLlm([{ kind: 'text', text: 'B' }])
    try {
      const config = { vendor: 'minimax', protocol: 'chat-completions', apiKey: 'sk-test-fake', baseURL: a.baseURL } satisfies ProviderConfig
      const options = { providers: { local: config }, stamper: makeTestStamper(), env: {} }
      const first = bindModelChoice({ options, configuredModels: { cantrip: { provider: 'local', model: 'MiniMax-M2.7-highspeed' } }, request: { choice: 'cantrip' } })
      config.baseURL = b.baseURL
      const second = bindModelChoice({ options, configuredModels: { cantrip: { provider: 'local', model: 'MiniMax-M2.7-highspeed' } }, request: { choice: 'cantrip' } })
      if ('failure' in first || 'failure' in second) throw new Error('绑定失败')
      for (const item of [first, second]) {
        const s = item.gateway.stream({ messages: [{ role: 'user', content: '摘要' }] }, {})
        for await (const _ of s.events) { /* drain */ }
        expect((await s.result).complete).toBe(true)
      }
      expect(a.chats()).toHaveLength(1)
      expect(b.chats()).toHaveLength(1)
      expect(first.identity).not.toBe(second.identity)
    } finally {
      a.stop()
      b.stop()
    }
  })

  test('web_fetch 提炼使用 Cantrip 与独立关思考参数，主切换不漂移、失败不降级、缺配指路后不重启生效', async () => {
    const fakeWeb = (): WebSource & { readonly asked: string[] } => {
      const asked: string[] = []
      return {
        asked,
        fetchPage: async (url: string): Promise<PageFetch> => {
          asked.push(url)
          return {
            ok: true,
            url,
            title: '定价',
            markdown: '# 定价\n\n标准版每月 12 元。\n\n内部备注：这一段只在原文里，答案里不该出现。',
          }
        },
        search: async () => ({ ok: true as const, results: [] }),
      }
    }

    {
      const llm = startScriptedLlm([
        { kind: 'tool', name: 'web_fetch', args: { url: 'https://example.com/pricing', prompt: '多少钱？' } },
        { kind: 'text', text: '标准版每月 12 元。' },
        { kind: 'text', text: '看完了。' },
        { kind: 'tool', name: 'web_fetch', args: { url: 'https://example.com/pricing', prompt: '退款？' } },
        { kind: 'text', text: '未提退款。' },
        { kind: 'text', text: '好。' },
      ])
      const web = fakeWeb()
      const stage = makeLightToolsStage({
        defaultTier: 'arcane',
        models: {
          cantrip: { provider: 'local', model: 'deepseek-v4-pro' },
          spell: { provider: 'switched', model: 'session-switched' },
          arcane: { provider: 'local', model: 'deepseek-flash' },
        },
        providers: {
          local: {
            vendor: 'deepseek',
            protocol: 'chat-completions',
            baseURL: llm.baseURL,
            apiKey: 'sk-test-fake',
            modelOverrides: { 'deepseek-v4-pro': { reasoningSupport: { disable: true } } },
          },
          switched: {
            protocol: 'chat-completions',
            baseURL: llm.baseURL,
            apiKey: 'sk-test-fake',
            modelOverrides: { 'session-switched': { capabilities: { tools: true } } },
          },
        },
      })
      const assembly = stage.assemble({ webSource: web })
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('查一下它的定价')
        const distillCall = llm.chats().find((c) => c.model === 'deepseek-v4-pro')
        expect(distillCall?.body['thinking']).toEqual({ type: 'disabled' })
        expect('tools' in (distillCall?.body ?? {})).toBe(false)
        const secondMain = llm.chats()[2]
        expect(JSON.stringify(secondMain?.body['messages'])).toContain('标准版每月 12 元。')
        expect(JSON.stringify(secondMain?.body['messages'])).not.toContain('内部备注')

        expect(assembly.switchModel({ choice: 'spell' }).ok).toBe(true)
        await handle.submit('再查一次')
        expect(llm.chats().filter((c) => c.model === 'deepseek-v4-pro')).toHaveLength(2)
        expect(llm.chats().some((c) => c.model === 'session-switched')).toBe(true)
      } finally {
        handle.dispose()
        assembly.close()
        llm.stop()
        stage.dispose()
      }
    }

    {
      const llm = startScriptedLlm([
        { kind: 'tool', name: 'web_fetch', args: { url: 'https://example.com/pricing', prompt: '多少钱？' } },
        { kind: 'http', status: 400, message: "Unsupported parameter: 'thinking'" },
        { kind: 'text', text: '收到提炼失败' },
      ])
      const stage = makeLightToolsStage({
        defaultTier: 'arcane',
        models: {
          cantrip: { provider: 'local', model: 'deepseek-v4-pro' },
          arcane: { provider: 'local', model: 'deepseek-flash' },
        },
        providers: {
          local: {
            vendor: 'deepseek',
            protocol: 'chat-completions',
            baseURL: llm.baseURL,
            apiKey: 'sk-test-fake',
            modelOverrides: { 'deepseek-v4-pro': { reasoningSupport: { disable: true } } },
          },
        },
      })
      const assembly = stage.assemble({ webSource: fakeWeb() })
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('查一下定价')
        expect(eventsOfKind(handle.events, 'turn.end').every((e) => e.data.reason === 'settled')).toBe(true)
        expect(JSON.stringify(eventsOfKind(handle.events, 'tool.result').map((e) => e.data.output))).toContain('提炼没成')
      } finally {
        handle.dispose()
        assembly.close()
        llm.stop()
        stage.dispose()
      }
    }

    {
      const llm = startScriptedLlm([
        { kind: 'tool', name: 'web_fetch', args: { url: 'https://example.com/pricing', prompt: '多少钱？' } },
        { kind: 'tool', name: 'web_fetch', args: { url: 'https://example.com/pricing', prompt: '多少钱？' } },
        { kind: 'text', text: '标准版每月 12 元。' },
        { kind: 'text', text: '看完了。' },
      ])
      const web = fakeWeb()
      const stage = makeLightToolsStage({
        defaultTier: 'spell',
        models: { spell: { provider: 'local', model: 'deepseek-flash' }, arcane: { provider: 'local', model: 'deepseek-flash' } },
        providers: {
          local: { vendor: 'deepseek', protocol: 'chat-completions', baseURL: llm.baseURL, apiKey: 'sk-test-fake' },
        },
      })
      const assembly = stage.assemble({ webSource: web })
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('查一下')
        expect(web.asked).toEqual([])
        expect(JSON.stringify(eventsOfKind(handle.events, 'tool.result').map((e) => e.data.output))).toContain('Cantrip 尚未配置')

        const configured = handle.until((e: KernelEvent) => e.kind === 'model.catalog' && e.data.saved === true)
        handle.send({ type: 'model.configure', choice: 'cantrip', provider: 'local', model: 'deepseek-v4-pro' })
        await configured
        expect(eventsOfKind(handle.events, 'model.switched')).toHaveLength(0)

        await handle.submit('现在再查一次')
        expect(web.asked).toEqual(['https://example.com/pricing'])
        expect(JSON.stringify(eventsOfKind(handle.events, 'tool.result').map((e) => e.data.output))).toContain('标准版每月 12 元。')
      } finally {
        handle.dispose()
        assembly.close()
        llm.stop()
        stage.dispose()
      }
    }
  })

  test('真实 HTTP 429 重试回执携带策略上限且只出一条消息；会话切换保持各会话独立绑定', async () => {
    {
      let calls = 0
      const retryServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          if (new URL(request.url).pathname.endsWith('/models')) return Response.json({ data: [{ id: 'alpha-1' }] })
          calls += 1
          if (calls === 1) {
            return new Response(JSON.stringify({ error: { message: 'rate limit reached' } }), {
              status: 429,
              headers: { 'content-type': 'application/json' },
            })
          }
          const frame = (payload: Record<string, unknown>) =>
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'alpha-1', ...payload })}\n\n`
          return new Response(
            frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '重试之后成了' } }] }) +
              frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
              'data: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      const stage = makeLightToolsStage({
        models: { cantrip: { provider: 'alpha', model: 'alpha-1' }, spell: { provider: 'alpha', model: 'alpha-1' } },
        providers: {
          alpha: { protocol: 'chat-completions', baseURL: `http://127.0.0.1:${retryServer.port}/v1`, apiKey: 'sk-test-fake' },
        },
      })
      const assembly = stage.assemble()
      const handle = attachShell(assembly.shell)
      try {
        await handle.submit('嗨')
        expect(eventsOfKind(handle.events, 'model.retry').map((e) => e.data)).toEqual([
          { attempt: 2, delayMs: 800, maxAttempts: 3, tier: 'transient' },
        ])
        expect(eventsOfKind(handle.events, 'model.call.start')).toHaveLength(1)
        expect(eventsOfKind(handle.events, 'message.assistant')).toHaveLength(1)
      } finally {
        handle.dispose()
        assembly.close()
        retryServer.stop(true)
        stage.dispose()
      }
    }

    {
      const llm = startScriptedLlm([
        { kind: 'text', text: 'reply-a1' },
        { kind: 'text', text: 'reply-b1' },
        { kind: 'text', text: 'reply-a2' },
      ])
      const selections = {
        a: { choice: 'cantrip' as const, provider: 'service-a', model: 'A/Exact:2026', protocol: 'chat-completions' as const, endpoint: `${llm.origin}/service-a/v1` },
        b: { choice: 'spell' as const, provider: 'service-b', model: 'B/Exact:2026', protocol: 'chat-completions' as const, endpoint: `${llm.origin}/service-b/v2` },
      }
      const stage = makeLightToolsStage({
        providers: Object.fromEntries(
          Object.values(selections).map((s) => [s.provider, { protocol: s.protocol, baseURL: s.endpoint, auth: 'none' }]),
        ),
        models: {
          default: { provider: selections.a.provider, model: selections.a.model },
          cantrip: { provider: selections.a.provider, model: selections.a.model },
          spell: { provider: selections.b.provider, model: selections.b.model },
        },
      })
      const assembly = stage.assemble({
        modelFetch: async (input: unknown, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (url.origin !== llm.origin) throw new Error(`禁止外网请求：${url.origin}`)
          return fetch(input as string, init)
        },
      })
      const handle = attachShell(assembly.shell, { timeoutMs: 5000 })
      const sessionCommand = async (command: { type: 'session.new' } | { type: 'session.open'; session: string }) => {
        const state = handle.until((event) => event.kind === 'session.state')
        handle.send(command)
        const event = await state
        if (event.kind !== 'session.state') throw new Error('expected session.state')
        return event.data.active
      }
      try {
        await handle.submit('A_FIRST')
        const a = assembly.session!
        const b = await sessionCommand({ type: 'session.new' })
        expect(b).not.toBe(a)
        expect(assembly.switchModel({ choice: 'spell' })).toEqual({ ok: true, selection: selections.b })
        await handle.submit('B_FIRST')
        expect(await sessionCommand({ type: 'session.open', session: a })).toBe(a)
        const current = assembly.models?.current()
        const from = handle.events.length
        await handle.submit('A_RETURN')
        const sessions = new Set(handle.events.slice(from).filter((e) => e.kind.startsWith('model.')).map((e) => e.session))
        expect(current).toEqual(selections.a)
        expect([...sessions]).toEqual([a])
        expect(llm.chats().map((c) => ({ path: c.path, model: c.model }))).toEqual([
          { path: '/service-a/v1/chat/completions', model: selections.a.model },
          { path: '/service-b/v2/chat/completions', model: selections.b.model },
          { path: '/service-a/v1/chat/completions', model: selections.a.model },
        ])
      } finally {
        handle.dispose()
        await assembly.shutdown()
        assembly.close()
        llm.stop()
        stage.dispose()
        await untilCondition(() => true, 'cleanup')
      }
    }
  })
})
