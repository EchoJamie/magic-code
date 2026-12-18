/**
 * 模型网关与页面提炼在真实 HTTP / SSE 传输下的系统边界测试。
 *
 * 使用本地 `Bun.serve` 真实回环 HTTP 端点验证真实流式 SSE 传输、AbortSignal 断开挂起响应、
 * 鉴权请求头落线以及页面提炼真实 HTTP 请求体约束。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import type { EventDataOf, EventKind, KernelEvent, TurnId } from '@magic/protocol'
import type { EventStamper } from '@magic/agent-core'
import { createModelGateway, createPageDistiller } from '../src/model/index.ts'

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function testStamper(): EventStamper {
  let next = 0
  return {
    stamp: <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
      ({ id: (next += 1), session: 's-http', turn: null as TurnId | null, at: 1_700_000_000_000, kind, data }) as KernelEvent,
    beginTurn: () => {},
  }
}

function chunk(model: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-http',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    ...payload,
  })}\n\n`
}

describe('模型网关真实 HTTP / SSE 传输', () => {
  test('分块 SSE 响应与请求头经真实 Bun.serve 完整送达', async () => {
    const captured: { readonly headers: Record<string, string>; readonly body: Record<string, unknown> }[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = JSON.parse(await req.text()) as Record<string, unknown>
        const headers: Record<string, string> = {}
        req.headers.forEach((value, key) => { headers[key] = value })
        captured.push({ headers, body })

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder()
            controller.enqueue(encoder.encode(chunk('deepseek-chat', {
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '思考', content: '' } }],
            })))
            controller.enqueue(encoder.encode(chunk('deepseek-chat', {
              choices: [{ index: 0, delta: { content: '你好' }, finish_reason: 'stop' }],
            })))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(server)

    const gateway = createModelGateway({
      model: 'deepseek-chat',
      providerId: 'local',
      stamper: testStamper(),
      config: { vendor: 'deepseek', protocol: 'chat-completions', baseURL: `${server.url.origin}/v1`, apiKey: 'test-http-key' },
      env: {},
    })

    const events: KernelEvent[] = []
    const stream = gateway.stream({ messages: [{ role: 'user', content: 'hi' }] })
    for await (const event of stream.events) events.push(event)
    const result = await stream.result

    expect(result.error).toBeUndefined()
    expect(result.text).toBe('你好')
    expect(result.thinking).toBe('思考')
    const thinkingDeltas = events
      .filter((e) => e.kind === 'model.delta' && e.data.channel === 'thinking')
      .map((e) => ('text' in e.data ? e.data.text : ''))
      .join('')
    expect(thinkingDeltas).toBe('思考')
    expect(captured).toHaveLength(1)
    expect(captured[0]?.headers['authorization']).toBe('Bearer test-http-key')
    expect(events.some((e) => e.kind === 'model.delta')).toBe(true)
  })

  test('真实 HTTP 长流挂起时可通过 AbortSignal 立即中断', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk('deepseek-chat', {
              choices: [{ index: 0, delta: { role: 'assistant', content: '半截' } }],
            })))
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(server)

    const gateway = createModelGateway({
      model: 'deepseek-chat',
      providerId: 'local',
      stamper: testStamper(),
      config: { vendor: 'deepseek', protocol: 'chat-completions', baseURL: `${server.url.origin}/v1`, apiKey: 'test-http-key' },
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      env: {},
    })

    const controller = new AbortController()
    const stream = gateway.stream({ messages: [{ role: 'user', content: 'wait' }] }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    const events: KernelEvent[] = []
    for await (const event of stream.events) events.push(event)
    const result = await stream.result

    expect(result.aborted).toBe(true)
  })

  test('createPageDistiller 通过真实 HTTP 不发送 tools 字段并返回提炼结果', async () => {
    const requests: Record<string, unknown>[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        requests.push(JSON.parse(await req.text()) as Record<string, unknown>)
        const payload = [
          chunk('deepseek-chat', { choices: [{ index: 0, delta: { role: 'assistant', content: '标准版每月 12 元。' }, finish_reason: 'stop' }] }),
          'data: [DONE]\n\n',
        ].join('')
        return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(server)

    const gateway = createModelGateway({
      model: 'deepseek-chat',
      providerId: 'local',
      stamper: testStamper(),
      config: { vendor: 'deepseek', protocol: 'chat-completions', baseURL: `${server.url.origin}/v1`, apiKey: 'test-http-key' },
      env: {},
    })
    const distiller = createPageDistiller({ gateway })
    const out = await distiller.distill({ url: 'https://example.com/pricing', page: '# 定价\n标准版每月 12 元。', prompt: '价格是多少' })

    expect(out).toEqual({ ok: true, answer: '标准版每月 12 元。', model: 'deepseek-chat' })
    expect(requests).toHaveLength(1)
    expect('tools' in (requests[0] ?? {})).toBe(false)
    expect('tool_choice' in (requests[0] ?? {})).toBe(false)
  })
})
