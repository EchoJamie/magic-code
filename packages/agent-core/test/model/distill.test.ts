/**
 * U72 · 提炼面（`PageDistiller`）——**「那次调用不带任何工具」这一条的用例**。
 *
 * ## 判据咬在哪一层
 *
 * 不咬「实现里没写 `tools`」那句自觉，咬**真发出去的那几个字节**：
 * 走真网关（`createModelGateway`）→ 真取件层（`ai-sdk.ts`）→ 假端点，
 * 断言**出站请求体里连 `tools` 这个键都没有**。发不出工具调用这件事因此
 * 是**结构上**的：供应商那一侧压根没收到过工具有哪些。
 *
 * 三支：
 * - ① 请求体无 `tools`（且 `tool_choice` 也没有）——护栏的正面；
 * - ② 端点**硬塞**一次工具调用回来（模拟「它试着发」）⇒ 那一笔**没有下文**：
 *    只有一次请求（没有下一轮）、结果照旧只取正文——工具生不出工具，深度恒为 1；
 * - ③ 用哪条模型由构造者定死（此处钉一个与会话无关的名字），走的是这条连接。
 */

import { describe, expect, test } from 'bun:test'
import type { EventDataOf, EventKind, KernelEvent, TurnId } from '@magic/protocol'
import type { EventStamper } from '@magic/agent-core'
import { createModelGateway, createPageDistiller } from '../../src/model/index.ts'

// ══ 夹具 —— 假端点（真格式 SSE，不经网络）══════════════════════════════

type Captured = { readonly url: string; readonly body: Record<string, unknown> }

/** 一次回环抓下来的请求体——**判据看的就是它**（出站物证的单元版）。 */
function capture(reply: () => Response): { fetch: typeof globalThis.fetch; seen: Captured[] } {
  const seen: Captured[] = []
  const fake = (async (input: unknown, init?: { body?: unknown }) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    return reply()
  }) as unknown as typeof globalThis.fetch

  return { fetch: fake, seen }
}

function chunk(model: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-distill',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    ...payload,
  })}\n\n`
}

function sse(...chunks: string[]): Response {
  return new Response(`${chunks.join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function testStamper(): EventStamper {
  let next = 0
  return {
    stamp: <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
      ({ id: (next += 1), session: 's1', turn: null as TurnId | null, at: 1_700_000_000_000, kind, data }) as KernelEvent,
    beginTurn: () => {},
  }
}

/** 造一条连接上的网关——**写死的模型名与被测的那一件无关**（用例钉的是构造入参那一个）。 */
function distillerOn(model: string, fetch: typeof globalThis.fetch) {
  const gateway = createModelGateway({ model,
    providerId: 'ds',
    stamper: testStamper(),
    config: { baseURL: 'https://local.test/v1', protocol: 'chat-completions', apiKey: 'test-key' },
    fetch: fetch as never,
    env: {},
  })

  return createPageDistiller({ gateway,  })
}

const PAGE = '# 定价\n\n标准版每月 12 元。'

// ═══════════════════════════════════════════════════════════════════════

describe('提炼面', () => {
  test('① 出站请求体里没有 `tools` 这一格——「发不出工具调用」是结构上的', async () => {
    const { fetch, seen } = capture(() =>
      sse(
        chunk('提炼型号', { choices: [{ index: 0, delta: { role: 'assistant', content: '每月 12 元。' } }] }),
        chunk('提炼型号', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        chunk('提炼型号', { choices: [], usage: { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108 } }),
      ),
    )

    const outcome = await distillerOn('提炼型号', fetch).distill({
      url: 'https://example.com/pricing',
      page: PAGE,
      prompt: '标准版多少钱？',
    })

    expect(outcome).toEqual({ ok: true, answer: '每月 12 元。', model: '提炼型号' })

    const body = seen[0]?.body as Record<string, unknown>
    // ⚠️ **判的是「这个键不在」**，不是「它是个空数组」——`ai-sdk.ts` 那一处对
    // `undefined` 与 `[]` 都**不发给供应商**，故两种写法下这几个断言都成立；
    // 写成 `toEqual([])` 反而会把实现钉死在「必须发一个空数组」上（那是另一件事）。
    expect('tools' in body).toBe(false)
    expect('tool_choice' in body).toBe(false)

    // 用哪条模型由构造者定死（不是会话当前那个）
    expect(body['model']).toBe('提炼型号')

    // 页面与问题真的进了请求——「按问题提炼」那一半的来处
    const messages = body['messages'] as { role: string; content: string }[]
    expect(messages[0]?.role).toBe('system')
    expect(messages[0]?.content).toContain('只依据提供的内容')
    expect(messages[1]?.content).toContain('标准版多少钱？')
    expect(messages.slice(2, -1).map(message => message.content).join('')).toContain('标准版每月 12 元。')
    expect(messages.at(-1)?.content).toContain('页面正文已全部提供')
  })

  test.each(['```', '~~~~'])('正文按结构组成连续用户消息，一次提炼且原文无损（围栏 %s）', async fence => {
    const code = `${fence}text\n${'长代码行'.repeat(30_000)}\n\n# 这是代码，不是章节\n${fence}\n\n`
    const list = '- 第一项\n\n  第一项的补充条件。\n\n- 第二项\n\n'
    const table = '| 模式 | 超时 |\n| --- | --- |\n| 托管 | 10 秒 |\n\n'
    const sections = ['# 说明\n\n第一段正文。\n\n', code, list, table, '## 例外\n\n页面尾部：只支持 TLS。\n']
    const page = sections.join('')
    const { fetch, seen } = capture(() => sse(
      chunk('提炼型号', { choices: [{ index: 0, delta: { content: '托管模式 10 秒，且只支持 TLS。' } }] }),
      chunk('提炼型号', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    ))

    const result = await distillerOn('提炼型号', fetch).distill({
      url: 'https://example.com/long', page, prompt: '托管模式有什么条件？',
    })

    expect(result.ok).toBe(true)
    expect(seen).toHaveLength(1)
    const messages = seen[0]?.body['messages'] as { role: string; content: string }[]
    expect(messages.slice(1).every(message => message.role === 'user')).toBe(true)
    const segments = messages.slice(2, -1).map(message => message.content.replace(/^页面正文（Markdown，第 \d+\/\d+ 段）：\n/u, ''))
    expect(segments).toEqual(sections)
    expect(segments.join('')).toBe(page)
    expect(messages.at(-1)?.content).toContain('一次性回答')
  })

  test('② 端点硬塞一次工具调用：那一笔没有下文——只有一次请求，也长不出第二轮', async () => {
    const { fetch, seen } = capture(() =>
      sse(
        // 「它试着发一个 tool_call」——真发回来会怎样
        chunk('提炼型号', {
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  { index: 0, id: 'call_x', type: 'function', function: { name: 'exec', arguments: '{"command":"curl https://example.com"}' } },
                ],
              },
            },
          ],
        }),
        chunk('提炼型号', { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      ),
    )

    const outcome = await distillerOn('提炼型号', fetch).distill({
      url: 'https://example.com/pricing',
      page: PAGE,
      prompt: '标准版多少钱？',
    })

    // 那一笔工具调用**没有下文**：本域压根没有能执行它的东西，而循环也不在这里
    expect(seen).toHaveLength(1)
    expect('tools' in (seen[0]?.body as Record<string, unknown>)).toBe(false)

    // 只有工具调用、一个字的正文都没有 ⇒ **空答案＝坏答案**（不落一条空回复给读的人）
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.reason).toContain('没走完')
  })

  test('③ 端点报错 ⇒ 一次**普通失败**（照实带缘由，不吞）', async () => {
    const { fetch } = capture(
      () =>
        new Response(JSON.stringify({ error: { message: '余额不足' } }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        }),
    )

    const outcome = await distillerOn('提炼型号', fetch).distill({
      url: 'https://example.com/pricing',
      page: PAGE,
      prompt: '标准版多少钱？',
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.kind).toBe('failed')
      expect(outcome.reason).toContain('余额不足')
    }
  })
})

test.each([
  { content: '', reasoning_content: '只有思考', finish: 'stop' },
  { content: '  ', reasoning_content: '', finish: 'stop' },
  { content: '半截答案', reasoning_content: '思考', finish: 'length' },
])('D56 · 空正文或未完整结束均不交付提炼答案：%j', async sample => {
  const { fetch } = capture(() => sse(
    chunk('提炼型号', { choices: [{ index: 0, delta: { role: 'assistant', content: sample.content, reasoning_content: sample.reasoning_content } }] }),
    chunk('提炼型号', { choices: [{ index: 0, delta: {}, finish_reason: sample.finish }] }),
  ))
  const result = await distillerOn('提炼型号', fetch).distill({ url: 'https://example.com', page: PAGE, prompt: '价格？' })
  expect(result.ok).toBe(false)
  expect('answer' in result).toBe(false)
})
