import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createModelGateway, type EventStamper, type ModelGateway } from '@magic/agent-core'
import type { InputRef, KernelEvent } from '@magic/protocol'
import { attachShell, type ShellHandle } from './support/faux.ts'
import { makeStage, readDatabase } from './support/stage.ts'

describe('图片身份去重与模型失败留痕审计', () => {
  const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
  const OTHER = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==', 'base64'))
  const putBytes = (root: string, relative: string, bytes: Uint8Array) => {
    const path = join(root, relative)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, bytes)
    return path
  }
  const identify = async (handle: ShellHandle, path: string): Promise<Extract<KernelEvent, { kind: 'paths.identified' }>> => {
    const armed = handle.until(event => event.kind === 'paths.identified')
    handle.send({ type: 'paths.identify', path })
    const matched = await armed
    if (matched.kind !== 'paths.identified') throw new Error('期望 paths.identified')
    return matched
  }

  test('图片按内容寻址识别、同名不同内容区分、非图忽略及 Image#N 出站请求头标一致', async () => {
    const stage = makeStage()
    try {
      const p1 = putBytes(stage.workspace, 'a/报错.png', PNG)
      const p2 = putBytes(stage.workspace, 'b/报错.png', PNG)
      const p3 = putBytes(stage.workspace, 'c/报错.png', OTHER)
      const text = putBytes(stage.workspace, '说明.md', new TextEncoder().encode('# 说明\n'))
      const bodies: string[] = []
      const make = (stamper: EventStamper): ModelGateway => createModelGateway({
        model: 'test-model',
        providerId: 'test',
        config: { protocol: 'chat-completions', baseURL: 'http://test.invalid/v1', apiKey: 'fake-test-key' },
        env: {},
        stamper,
        retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
        fetch: async (_input, init) => {
          bodies.push(String(init?.body))
          return new Response(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { content: '好的' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      const assembly = stage.assemble({ modelGateway: make })
      const handle = attachShell(assembly.shell)
      const one = await identify(handle, p1)
      const two = await identify(handle, p2)
      const three = await identify(handle, p3)
      const plain = await identify(handle, text)
      const missing = await identify(handle, join(stage.workspace, 'missing.png'))

      expect(one.data.image?.mime).toBe('image/png')
      expect(one.data.image?.bytes).toBe(PNG.length)
      expect(one.data.image?.blob).toBe(createHash('sha256').update(PNG).digest('hex'))
      expect(existsSync(join(stage.dataDir, 'blobs', one.data.image!.blob))).toBe(true)
      expect(two.data.image?.blob).toBe(one.data.image?.blob)
      expect(three.data.image?.blob).not.toBe(one.data.image?.blob)
      expect(plain.data.image).toBeUndefined()
      expect(missing.data.image).toBeUndefined()

      const img = one.data.image!
      const wire: InputRef = { kind: 'image', at: 4, marker: 'Image#1', source: p1, label: img.label, name: img.name, mime: img.mime, blob: img.blob }
      await handle.submit({ text: '看 Image#1', ref: 'draft-1', refs: [wire] })
      const parsed = JSON.parse(bodies[0] ?? '') as { messages: readonly { role: string; content: unknown }[] }
      const user = [...parsed.messages].reverse().find(m => m.role === 'user')
      const textParts = Array.isArray(user?.content) ? (user.content as Record<string, unknown>[]).filter(p => p['type'] === 'text').map(p => String(p['text'])).join('') : String(user?.content ?? '')
      expect(textParts).toContain('看 Image#1')
      expect(textParts).toContain('〔本次材料 · 图片 Image#1（来源')
      expect(textParts).toContain('〔图片完 · Image#1〕')
      expect(textParts).not.toContain('图片 报错.png')
      handle.dispose()
      assembly.close()
    } finally { stage.dispose() }
  })

  test('模型失败落库可查且脱敏，不进后续模型上下文；坏/截断工具参数原文保留并脱敏', async () => {
    const PROBE_KEY = 'sk-probe-SECRET-abcdefghijklmnop'
    const STAND: Record<string, unknown> = {
      models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map(c => [c, { provider: 'deepseek', model: 'deepseek-flash' }])),
      providers: { deepseek: { vendor: 'deepseek', protocol: 'chat-completions', baseURL: 'http://test.invalid/v1', apiKey: 'sk-test-not-a-real-key' } },
    }
    const frame = (delta: unknown, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const sse = (parts: readonly string[]) => new Response(parts.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const plain = () => sse([frame({ content: '好的' }, null), frame({}, 'stop'), 'data: [DONE]\n\n'])
    const failing = () => new Response(JSON.stringify({ error: { message: `invalid api key ${PROBE_KEY}`, type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    const toolCallSse = (id: string, name: string, pieces: readonly string[]) => sse([
      frame({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }, null),
      ...pieces.map(piece => frame({ tool_calls: [{ index: 0, function: { arguments: piece } }] }, null)),
      frame({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ])

    const runScenario = async (script: (() => Response)[], submits: string[]) => {
      const stage = makeStage({ config: STAND })
      const bodies: string[] = []
      let step = 0
      const make = (stamper: EventStamper): ModelGateway => createModelGateway({
        model: 'deepseek-flash',
        providerId: 'deepseek',
        config: { baseURL: 'http://test.invalid/v1', vendor: 'deepseek', protocol: 'chat-completions', apiKey: PROBE_KEY },
        env: {},
        stamper,
        retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
        fetch: async (_input, init) => { bodies.push(String(init?.body)); return script[Math.min(step++, script.length - 1)]!() },
      })
      const assembly = stage.assemble({ modelGateway: make })
      const handle = attachShell(assembly.shell)
      for (const text of submits) await handle.submit(text)
      handle.dispose()
      assembly.close()
      const raw = readDatabase(assembly.paths.database)
      return {
        bodies,
        session: assembly.session,
        events: handle.events,
        entries: raw.events,
        close: () => { raw.close(); stage.dispose() },
      }
    }

    const r1 = await runScenario([failing, plain], ['第一条', '接着来'])
    try {
      const modelErrors = r1.entries.filter(row => row.kind === 'model.error').map(row => ({ ...row, data: JSON.parse(row.data) }))
      expect(modelErrors).toHaveLength(1)
      expect(modelErrors[0]?.data).toMatchObject({ tier: 'terminal', provider: 'deepseek', model: 'deepseek-flash' })
      expect(String(modelErrors[0]?.data.message)).toContain('invalid api key ***')
      expect(String(modelErrors[0]?.data.message)).not.toContain(PROBE_KEY)
      expect(modelErrors[0]?.session).toBe(r1.session!)
      expect(r1.events.filter(e => e.kind === 'turn.end').at(0)).toMatchObject({ data: { reason: 'error' } })
      expect(r1.bodies[1]).not.toContain('invalid api key')
      expect(r1.bodies[1]).not.toContain('model.error')
      expect(r1.bodies[1]).toContain('第一条')
      expect(r1.bodies[1]).toContain('接着来')
    } finally { r1.close() }

    const r2 = await runScenario([() => { throw new TypeError('fetch failed') }, plain], ['你好'])
    try {
      const errs = r2.entries.filter(row => row.kind === 'model.error').map(row => JSON.parse(row.data))
      expect(errs).toHaveLength(1)
      expect(String(errs[0]?.message)).toContain('fetch failed')
      expect(r2.entries.filter(row => row.kind === 'error')).toHaveLength(0)
    } finally { r2.close() }

    const head = '{"path": "'
    const tail = 'x'.repeat(3000)
    const r3 = await runScenario([
      () => sse([
        frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'c_none', type: 'function', function: { name: 'ls', arguments: '' } }, { index: 1, id: 'c_bad', type: 'function', function: { name: 'write', arguments: '' } }] }, null),
        frame({ tool_calls: [{ index: 1, function: { arguments: '{"path": "a.txt", ' } }] }, null),
        frame({}, 'tool_calls'),
        'data: [DONE]\n\n',
      ]),
      plain,
    ], ['写一个文件'])
    try {
      const calls = r3.entries.filter(row => row.kind === 'tool.call').map(row => JSON.parse(row.data))
      expect(calls.find(one => one.name === 'ls')?.rawArgs).toBeUndefined()
      expect(calls.find(one => one.name === 'write')?.rawArgs).toBe('{"path": "a.txt", ')
    } finally { r3.close() }

    const r4 = await runScenario([() => toolCallSse('c_long', 'write', [head, tail]), plain], ['长参数'])
    try {
      const rawArgs = String(r4.entries.filter(row => row.kind === 'tool.call').map(row => JSON.parse(row.data))[0]?.rawArgs ?? '')
      expect(rawArgs.startsWith(head)).toBe(true)
      expect(rawArgs.endsWith(`…（原文共 ${head.length + tail.length} 字，已截断）`)).toBe(true)
      expect(rawArgs.length).toBeLessThan(head.length + tail.length)
    } finally { r4.close() }

    const r5 = await runScenario([() => toolCallSse('c_k', 'write', [`{"path": "${PROBE_KEY}`, '"]}']), plain], ['密钥参数'])
    try {
      const rawArgs = String(r5.entries.filter(row => row.kind === 'tool.call').map(row => JSON.parse(row.data))[0]?.rawArgs ?? '')
      expect(rawArgs).toContain('***')
      expect(rawArgs).not.toContain(PROBE_KEY)
    } finally { r5.close() }
  })
})
