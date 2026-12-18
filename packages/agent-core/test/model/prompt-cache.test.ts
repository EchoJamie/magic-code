import { describe, expect, test } from 'bun:test'
import type { ModelMessage, ModelProtocol, ToolSpec } from '@magic/protocol'
import { drainStream, makeTestStamper } from '../support/faux/index.ts'
import { createModelGateway } from '../../src/model/index.ts'

const TOOLS: readonly ToolSpec[] = [
  {
    name: 'read',
    summary: '读取文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    danger: { level: 'light' },
  },
  {
    name: 'edit',
    summary: '编辑文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    danger: { level: 'light' },
  },
]

const sse = (events: object[]) =>
  new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })

function okFrames(protocol: ModelProtocol, usage?: Record<string, unknown>): object[] {
  if (protocol === 'messages') {
    return [
      {
        type: 'message_start',
        message: {
          id: 'msg1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [],
          usage: usage ?? { input_tokens: 20, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]
  }
  if (protocol === 'responses') {
    return [
      { type: 'response.created', response: { id: 'resp1', created_at: 1, model: 'gpt-5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1' } },
      { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1' } },
      {
        type: 'response.completed',
        response: { usage: usage ?? { input_tokens: 20, output_tokens: 3, input_tokens_details: { cached_tokens: 15 } } },
      },
    ]
  }
  return [
    { choices: [{ index: 0, delta: { content: 'ok' } }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: usage ?? { prompt_tokens: 20, completion_tokens: 3, prompt_cache_hit_tokens: 16 },
    },
  ]
}

function countBreakpoints(body: Record<string, any>): number {
  let count = 0
  for (const sys of body.system ?? []) if (sys?.cache_control) count += 1
  for (const tool of body.tools ?? []) if (tool?.cache_control) count += 1
  for (const msg of body.messages ?? []) {
    if (Array.isArray(msg?.content)) {
      for (const part of msg.content) if (part?.cache_control) count += 1
    }
  }
  return count
}

describe('Anthropic messages 协议 Prompt Caching 序列化', () => {
  test('静态 system、最后一件 tool 与动态尾前最后一条稳定历史带 cache_control 且总断点不超过 4 个', async () => {
    const bodies: Record<string, any>[] = []
    const gateway = createModelGateway({
      providerId: 'anth',
      model: 'claude-sonnet-4-5',
      config: { baseURL: 'https://api.anthropic.com/v1', protocol: 'messages', auth: 'api-key', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse(okFrames('messages', {
          input_tokens: 10,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 900,
          output_tokens: 5,
        }))
      },
    })

    const staticSystem: ModelMessage = { role: 'system', content: '## 身份\n静态系统指令' }

    // 1) 单条首轮（含动态尾）：仅 tools + system 设断点（<= 2），不给孤立 user 加临时断点
    await drainStream(gateway.stream({
      messages: [staticSystem, { role: 'user', content: '修 bug\n\n【当前运行态】\n【当前计划】\n目标：A' }],
      tools: TOOLS,
    }))
    const turn1 = bodies[0]!
    expect(turn1.system).toEqual([{ type: 'text', text: '## 身份\n静态系统指令', cache_control: { type: 'ephemeral' } }])
    expect(turn1.tools[0].cache_control).toBeUndefined()
    expect(turn1.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(turn1.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '修 bug\n\n【当前运行态】\n【当前计划】\n目标：A' }] },
    ])
    expect(countBreakpoints(turn1)).toBe(2)

    // 2) 工具结果轮（含动态尾）：断点落在 tool_result 上，紧随其后的运行态尾块不带 cache_control
    const res2 = await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '修 bug' },
        { role: 'assistant', content: '先读文件', toolCalls: [{ id: 'tc1', name: 'read', args: { path: 'a.ts' } }] },
        { role: 'tool', callId: 'tc1', name: 'read', ok: true, output: '代码正文' },
        { role: 'user', content: '【当前运行态】\n【当前计划】\n目标：B' },
      ],
      tools: TOOLS,
    }))
    const turn2 = bodies[1]!
    expect(turn2.system).toEqual(turn1.system)
    expect(turn2.tools).toEqual(turn1.tools)
    expect(turn2.messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: '修 bug' }] })
    expect(turn2.messages[1].content).toEqual([
      { type: 'text', text: '先读文件' },
      { type: 'tool_use', id: 'tc1', name: 'read', input: { path: 'a.ts' } },
    ])
    // Anthropic 分组后 tool_result 与运行态 user text 同属最后一条 user 消息，断点精准卡在 tool_result 上
    expect(turn2.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tc1', content: '代码正文', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: '【当前运行态】\n【当前计划】\n目标：B' },
      ],
    })
    expect(countBreakpoints(turn2)).toBe(3)
    expect(res2.result.usage).toMatchObject({ inputTokens: 1010, cacheWriteTokens: 100, cacheReadTokens: 900 })

    // 3) 追问 user 轮（含动态尾合并在末尾 user 内）且前一条是纯 thinking 时，向前回溯到最近可缓存历史消息
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '修 bug' },
        {
          role: 'assistant',
          content: '',
          reasoning: '思考',
          reasoningState: {
            provider: 'anth',
            model: 'claude-sonnet-4-5',
            protocol: 'messages',
            endpoint: 'https://api.anthropic.com/v1',
            items: [{ type: 'thinking', thinking: '思考', signature: 'sig-1' }],
          },
        },
        { role: 'user', content: '继续\n\n【当前运行态】\n【当前计划】\n目标：C' },
      ],
      tools: TOOLS,
    }))
    const turn3 = bodies[2]!
    expect(turn3.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '修 bug', cache_control: { type: 'ephemeral' } }],
    })
    expect(turn3.messages[1].content[0].cache_control).toBeUndefined()
    expect(turn3.messages[2].content[0].cache_control).toBeUndefined()
    expect(countBreakpoints(turn3)).toBe(3)
  })
})

describe('OpenAI responses 协议 prompt_cache_key 稳定性', () => {
  test('静态前缀与首条用户输入不变时跨轮与内联压缩生成相同 prompt_cache_key，换会话即变化', async () => {
    const bodies: Record<string, any>[] = []
    const gateway = createModelGateway({
      providerId: 'oai',
      model: 'gpt-5',
      config: { baseURL: 'https://api.openai.com/v1', protocol: 'responses', auth: 'bearer', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse(okFrames('responses'))
      },
    })

    const staticSystem: ModelMessage = { role: 'system', content: '## 身份\n静态前缀' }
    await drainStream(gateway.stream({
      messages: [staticSystem, { role: 'user', content: '实现登录\n\n【当前运行态】\n【当前计划】\n目标：V1' }],
      tools: TOOLS,
    }))
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '实现登录' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read', args: { path: 'auth.ts' } }] },
        { role: 'tool', callId: 'tc1', name: 'read', ok: true, output: 'auth' },
        { role: 'user', content: '【当前运行态】\n## 还在跑的后台命令\n- 〔bg-1〕dev\n\n【当前计划】\n目标：V2' },
      ],
      tools: TOOLS,
    }))
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '实现登录' },
        { role: 'assistant', content: '完成' },
        { role: 'user', content: '【系统交接整理指令 — 请勿调用任何工具】\n总结' },
      ],
      tools: TOOLS,
    }))
    await drainStream(gateway.stream({
      messages: [staticSystem, { role: 'user', content: '另一个完全不同的会话' }],
      tools: TOOLS,
    }))

    expect(bodies[0]!.prompt_cache_key).toMatch(/^magic:[0-9a-f]{24}$/)
    expect(bodies[0]!.prompt_cache_key.length).toBeLessThanOrEqual(64)
    expect(bodies[1]!.prompt_cache_key).toBe(bodies[0]!.prompt_cache_key)
    expect(bodies[2]!.prompt_cache_key).toBe(bodies[0]!.prompt_cache_key)
    expect(bodies[3]!.prompt_cache_key).not.toBe(bodies[0]!.prompt_cache_key)
    expect(bodies[1]!.instructions).toBe(bodies[0]!.instructions)

    // 多模态带图首条输入剥除动态尾块后同样保持稳定 prompt_cache_key
    const imgBytes = new Uint8Array([137, 80, 78, 71])
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image', mime: 'image/png', data: imgBytes },
            { type: 'text', text: '\n\n【当前运行态】\n【当前计划】\n目标：A' },
          ],
        },
      ],
      tools: TOOLS,
    }))
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', mime: 'image/png', data: imgBytes }] },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '【当前运行态】\n【当前计划】\n目标：B' },
      ],
      tools: TOOLS,
    }))
    expect(bodies[4]!.prompt_cache_key).toBe(bodies[5]!.prompt_cache_key)
    expect(bodies[4]!.prompt_cache_key).not.toBe(bodies[0]!.prompt_cache_key)
  })
})

describe('Chat Completions（DeepSeek 兼容）静态前缀字节一致与缓存命中读数', () => {
  test('动态尾块变化时 system、tools 与前序消息字节完全一致，且读取 prompt_cache_hit_tokens', async () => {
    const bodies: Record<string, any>[] = []
    const gateway = createModelGateway({
      providerId: 'ds',
      model: 'deepseek-reasoner',
      config: { baseURL: 'https://api.deepseek.com', protocol: 'chat-completions', auth: 'bearer', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sse(okFrames('chat-completions', { prompt_tokens: 120, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 96 } }))
      },
    })

    const staticSystem: ModelMessage = { role: 'system', content: '## 身份\n静态系统' }
    await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '开始' },
        { role: 'assistant', content: '', reasoning: '思考', toolCalls: [{ id: 'tc1', name: 'read', args: { path: 'a.ts' } }] },
        { role: 'tool', callId: 'tc1', name: 'read', ok: true, output: 'data' },
        { role: 'user', content: '【当前运行态】\n【当前计划】\n目标：A' },
      ],
      tools: TOOLS,
    }))
    const res2 = await drainStream(gateway.stream({
      messages: [
        staticSystem,
        { role: 'user', content: '开始' },
        { role: 'assistant', content: '', reasoning: '思考', toolCalls: [{ id: 'tc1', name: 'read', args: { path: 'a.ts' } }] },
        { role: 'tool', callId: 'tc1', name: 'read', ok: true, output: 'data' },
        { role: 'assistant', content: '', reasoning: '再思考', toolCalls: [{ id: 'tc2', name: 'edit', args: { path: 'a.ts' } }] },
        { role: 'tool', callId: 'tc2', name: 'edit', ok: true, output: 'ok' },
        { role: 'user', content: '【当前运行态】\n## 当前工作树\n- 分支 feat\n\n【当前计划】\n目标：B' },
      ],
      tools: TOOLS,
    }))

    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools)
    expect(bodies[1]!.messages.slice(0, 4)).toEqual(bodies[0]!.messages.slice(0, 4))
    expect(res2.result.usage).toMatchObject({ inputTokens: 120, cacheReadTokens: 96 })
  })
})
