import { describe, expect, test } from 'bun:test'
import {
  applyAuthHeaders,
  buildProviderOptions,
  convertOpenAICompatibleUsage,
  createVendorStreamer,
  patchAnthropicThinkingBody,
  patchResponsesReasoningIfStripped,
} from '../../src/model/ai-sdk.ts'
import { DEEPSEEK_VENDOR } from '../../src/model/vendors.ts'

function sse(events: object[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _part of stream) {
    // consume stream
  }
}

describe('ai-sdk 辅助边界', () => {
  test('applyAuthHeaders 唯一化认证头并清除默认头', () => {
    const base = { authorization: 'Bearer old', 'x-api-key': 'old-key', 'x-custom': '1' }

    const none = applyAuthHeaders(base, 'none', 'ignored')
    expect(none.has('authorization')).toBe(false)
    expect(none.has('x-api-key')).toBe(false)
    expect(none.get('x-custom')).toBe('1')

    const bearer = applyAuthHeaders(base, 'bearer', 'new-bearer')
    expect(bearer.get('authorization')).toBe('Bearer new-bearer')
    expect(bearer.has('x-api-key')).toBe(false)

    const apiKey = applyAuthHeaders(base, 'api-key', 'new-key')
    expect(apiKey.has('authorization')).toBe(false)
    expect(apiKey.get('x-api-key')).toBe('new-key')
  })

  test('buildProviderOptions 下沉原生 Responses 与 Messages 选项', () => {
    const req = { messages: [{ role: 'system' as const, content: 'sys' }, { role: 'user' as const, content: 'hi' }] }

    const responsesDefault = buildProviderOptions(req, 'responses', 'local', undefined)
    expect(responsesDefault?.openai).toMatchObject({
      store: false,
      truncation: 'disabled',
      systemMessageMode: 'system',
    })
    expect(responsesDefault?.openai?.forceReasoning).toBeUndefined()
    expect(typeof responsesDefault?.openai?.promptCacheKey).toBe('string')

    const responsesEffort = buildProviderOptions(req, 'responses', 'local', { reasoningEffort: 'low' })
    expect(responsesEffort?.openai).toMatchObject({
      store: false,
      truncation: 'disabled',
      forceReasoning: true,
      reasoningEffort: 'low',
      reasoningSummary: null,
    })

    const messages = buildProviderOptions(req, 'messages', 'local', {
      thinking: { type: 'enabled', budgetTokens: 1024 },
      effort: 'high',
    })
    expect(messages).toEqual({
      anthropic: {
        thinking: { type: 'enabled', budgetTokens: 1024 },
        effort: 'high',
      },
    })

    expect(buildProviderOptions(req, 'chat-completions', 'ds', undefined)).toBeUndefined()
    expect(buildProviderOptions(req, 'chat-completions', 'ds', { reasoningEffort: 'high' })).toEqual({
      ds: { reasoningEffort: 'high' },
    })
  })

  test('patchAnthropicThinkingBody 修正 max_tokens 叠加与默认 budget_tokens', () => {
    const withBudget = { max_tokens: 4024, thinking: { type: 'enabled', budget_tokens: 1024 } }
    expect(patchAnthropicThinkingBody(withBudget, { thinking: { type: 'enabled', budgetTokens: 1024 } }, 3000)).toBe(true)
    expect(withBudget).toEqual({ max_tokens: 3000, thinking: { type: 'enabled', budget_tokens: 1024 } })

    const withoutBudget: Record<string, any> = { max_tokens: 4024, thinking: { type: 'enabled', budget_tokens: 1024 } }
    expect(patchAnthropicThinkingBody(withoutBudget, { thinking: { type: 'enabled' } }, 3000)).toBe(true)
    expect(withoutBudget).toEqual({ max_tokens: 3000, thinking: { type: 'enabled' } })

    const disabled = { max_tokens: 3000, thinking: { type: 'disabled' } }
    expect(patchAnthropicThinkingBody(disabled, { thinking: { type: 'disabled' } }, 3000)).toBe(false)
  })

  test('patchResponsesReasoningIfStripped 仅在缺失或不一致时补回 effort', () => {
    const stripped: Record<string, any> = { model: 'gpt-6-custom' }
    expect(patchResponsesReasoningIfStripped(stripped, { reasoningEffort: 'none' })).toBe(true)
    expect(stripped.reasoning).toEqual({ effort: 'none' })

    expect(patchResponsesReasoningIfStripped(stripped, { reasoningEffort: 'none' })).toBe(false)
  })

  test('convertOpenAICompatibleUsage 对齐 SDK noCache/text 并兼容 DeepSeek prompt_cache_hit_tokens', () => {
    expect(convertOpenAICompatibleUsage(undefined)).toEqual({
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      raw: undefined,
    })

    const standard = convertOpenAICompatibleUsage({
      prompt_tokens: 100,
      completion_tokens: 30,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 10 },
    })
    expect(standard.inputTokens).toEqual({ total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined })
    expect(standard.outputTokens).toEqual({ total: 30, text: 20, reasoning: 10 })

    const deepseek = convertOpenAICompatibleUsage({
      prompt_tokens: 80,
      completion_tokens: 12,
      prompt_cache_hit_tokens: 32,
    })
    expect(deepseek.inputTokens).toEqual({ total: 80, noCache: 48, cacheRead: 32, cacheWrite: undefined })
    expect(deepseek.outputTokens).toEqual({ total: 12, text: 12, reasoning: undefined })
  })
})

describe('ai-sdk 端到端请求体与快路径', () => {
  test('DeepSeek Messages 开启档位时不泄漏 SDK 编造的 budget_tokens: 1024 且保持输出额度', async () => {
    const bodies: any[] = []
    const stream = createVendorStreamer({
      providerId: 'ds',
      baseURL: 'https://api.deepseek.com/anthropic/v1',
      protocol: 'messages',
      auth: 'api-key',
      apiKey: 'controlled',
      adapter: DEEPSEEK_VENDOR,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse([
          { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ])
      },
    })
    await drain(stream(
      { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] },
      { reasoning: { mode: 'level', level: 'high' } },
      2048,
    ))
    expect(bodies).toHaveLength(1)
    expect(bodies[0].max_tokens).toBe(2048)
    expect(bodies[0].thinking).toEqual({ type: 'enabled' })
    expect(bodies[0].output_config).toEqual({ effort: 'high' })
  })

  test('自定义 gpt-6 Responses 型号显式关闭思考时仍发出 reasoning.effort = none', async () => {
    const bodies: any[] = []
    const stream = createVendorStreamer({
      providerId: 'local',
      baseURL: 'http://local/v1',
      protocol: 'responses',
      auth: 'none',
      apiKey: '',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse([
          { type: 'response.created', response: { id: 'r1', created_at: 1, model: 'gpt-6-custom' } },
          { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
        ])
      },
    })
    await drain(stream(
      { model: 'gpt-6-custom', messages: [{ role: 'user', content: 'hi' }] },
      { reasoning: { mode: 'off' } },
      1024,
    ))
    expect(bodies).toHaveLength(1)
    expect(bodies[0].store).toBe(false)
    expect(bodies[0].truncation).toBe('disabled')
    expect(bodies[0].reasoning).toEqual({ effort: 'none' })
    expect(bodies[0].max_output_tokens).toBe(1024)
  })

  test('chat-completions 与普通 responses 请求走零 JSON.parse 快路径', async () => {
    const originalParse = JSON.parse
    let outboundParses = 0
    JSON.parse = ((text: string, reviver?: (this: any, key: string, value: any) => any) => {
      if (typeof text === 'string' && text.includes('"hi"')) outboundParses += 1
      return originalParse.call(JSON, text, reviver)
    }) as typeof JSON.parse
    try {
      const chatStream = createVendorStreamer({
        providerId: 'local',
        baseURL: 'http://local/v1',
        protocol: 'chat-completions',
        auth: 'none',
        apiKey: '',
        fetch: async () => sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]),
      })
      await drain(chatStream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))

      const responsesStream = createVendorStreamer({
        providerId: 'local',
        baseURL: 'http://local/v1',
        protocol: 'responses',
        auth: 'none',
        apiKey: '',
        fetch: async () => sse([
          { type: 'response.created', response: { id: 'r1', created_at: 1, model: 'm' } },
          { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
        ]),
      })
      await drain(responsesStream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))

      expect(outboundParses).toBe(0)
    } finally {
      JSON.parse = originalParse
    }
  })
})
