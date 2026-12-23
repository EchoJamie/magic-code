import { describe, expect, test } from 'bun:test'
import { TRANSIENT_EVENT_KINDS, type ToolResult } from '@magic/protocol'
import {
  BLOB_THRESHOLD_BYTES,
  defineTool,
  type ToolDefinition,
  type ToolRuntime,
} from '@magic/agent-core'
import { FIXED_AT } from '../support/faux/index.ts'
import { collector, makeToolDeps, ROOT, SESSION, waitFor } from './helpers.ts'

function echoTool(onRun?: (msg: string, ctx: { signal?: AbortSignal; onOutput?: (d: { channel: 'stdout' | 'stderr'; text: string }) => void }) => void): ToolDefinition {
  return defineTool({
    spec: {
      name: 'echo',
      summary: '回显消息',
      parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      danger: { level: 'by-call', note: '按输入回显' },
    },
    prepare(args) {
      if (typeof args['message'] !== 'string' || args['message'].trim() === '') {
        throw new Error('缺少必填字段 message')
      }
      return { message: args['message'] }
    },
    run(args, ctx) {
      const msg = String(args['message'])
      onRun?.(msg, { signal: ctx.signal, onOutput: ctx.onOutput })
      return { ok: true, output: msg }
    },
  })
}

describe('通用 ToolRuntime 分发与解耦扩展机制', () => {
  test('默认不内置工具集（未传 tools 时 definitions 为空）', () => {
    const deps = makeToolDeps()
    expect(deps.runtime.definitions()).toEqual([])
  })

  test('省略 gate 时自动放行并落 tool.decision（decider=auto）审计事件', async () => {
    const deps = makeToolDeps({ noGate: true, tools: [echoTool()] })
    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'echo', args: { message: 'hello' } }, {})

    expect(outcome.ok).toBe(true)
    expect(outcome.output).toBe('hello')
    expect(deps.sink.events.map(e => e.kind)).toEqual(['tool.call', 'tool.decision', 'tool.result'])
    const decision = deps.sink.byKind('tool.decision')[0]
    expect(decision?.data).toMatchObject({ decision: 'approve', decider: 'auto', elapsedMs: 0 })
  })

  test('批准 → 执行 → 回填：事件链、stamper 归属与链引用一致', async () => {
    const ran: string[] = []
    const deps = makeToolDeps({ tools: [echoTool(msg => ran.push(msg))] })

    const port: ToolRuntime = deps.runtime
    const outcome: ToolResult = await port.invoke({ id: 'call_vendor_9', name: 'echo', args: { message: 'hi' } }, {})

    expect(ran).toEqual(['hi'])
    expect(outcome.ok).toBe(true)
    expect(outcome.output).toBe('hi')
    expect(Object.keys(outcome).sort()).toEqual(['call', 'callRef', 'content', 'ok', 'output'])
    expect(outcome.call).toBe('call_vendor_9')

    const call = deps.sink.byKind('tool.call')[0]!
    const result = deps.sink.byKind('tool.result')[0]!
    expect(outcome.callRef).toBe(call.id)
    expect(outcome.callRef).not.toBe('call_vendor_9')
    expect(deps.gate?.requests[0]?.callRef).toBe(call.id)
    expect(call.session).toBe(SESSION)
    expect(call.at).toBe(FIXED_AT)
    expect(result.data.call).toBe(call.id)
    expect(result.data.output).toBe(outcome.content)
  })

  test('闸门在路径内、接收扩展上下文、不塞入危险裁决，且拒绝时支持 formatRefusal', async () => {
    const order: string[] = []
    const approved = makeToolDeps({
      tools: [echoTool(() => order.push('exec'))],
      decider: () => {
        order.push('decide')
        return 'approve'
      },
    })
    await approved.runtime.invoke({ id: 'c1', name: 'echo', args: { message: 'ok' } }, {})
    expect(order).toEqual(['decide', 'exec'])
    expect(approved.gate?.requests[0]?.ctx).toEqual({
      roots: [ROOT],
      declaredRoots: [ROOT],
      defaultRoot: ROOT,
    })
    expect(Object.keys(approved.gate?.requests[0] ?? {}).sort()).toEqual(['call', 'callRef', 'ctx'])

    const rejected = makeToolDeps({
      tools: [echoTool()],
      decider: 'reject',
      extension: {
        formatRefusal: (call) => `自定义拒绝：${call.name}`,
      },
    })
    const res = await rejected.runtime.invoke({ id: 'c2', name: 'echo', args: { message: 'x' } }, {})
    expect(res.ok).toBe(false)
    expect(res.output).toBe('自定义拒绝：echo')
  })

  test('未注册工具、非法参数、parse 错误与 validate 预校验均不触达闸门', async () => {
    const deps = makeToolDeps({ tools: [echoTool()] })

    const missing = await deps.runtime.invoke({ id: 'c1', name: 'nope', args: {} }, {})
    expect(missing.ok).toBe(false)
    expect(missing.output).toContain('未注册')

    const badArgs = await deps.runtime.invoke({ id: 'c2', name: 'echo', args: {} }, {})
    expect(badArgs.ok).toBe(false)
    expect(badArgs.output).toContain('缺少必填字段')

    const invalid = await deps.runtime.invoke({ id: 'c3', name: 'echo', args: {}, invalid: true }, {})
    expect(invalid.ok).toBe(false)
    expect(invalid.output).toContain('参数解析不出')

    expect(deps.runtime.validate?.({ id: 'v1', name: 'echo', args: { message: 'ok' } })).toBeUndefined()
    expect(deps.runtime.validate?.({ id: 'v2', name: 'echo', args: {} })).toContain('缺少必填字段')
    expect(deps.runtime.validate?.({ id: 'v3', name: 'nope', args: {} })).toContain('未注册的工具')
    expect(deps.gate?.requests).toHaveLength(0)
  })

  test('工具抛出异常时以失败回填，扩展 release 保证清理', async () => {
    let released = 0
    const deps = makeToolDeps({
      tools: [
        defineTool({
          spec: { name: 'boom', summary: '炸', parameters: {}, danger: { level: 'light' } },
          prepare: args => args,
          run: () => { throw new Error('执行体炸了') },
        }),
      ],
      extension: {
        prepare: async () => ({
          release: () => { released += 1 },
        }),
      },
    })

    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'boom', args: {} }, {})
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('执行体炸了')
    expect(released).toBe(1)
  })

  test('extension 支持 ownNote、context 注入、afterToolCall 改写与通用 access.readCoverage 回执映射', async () => {
    let readCallArgs: Record<string, unknown> | undefined
    let seenOwnNote: boolean | undefined
    const deps = makeToolDeps({
      noGate: true,
      tools: [
        defineTool({
          spec: { name: 'inspect', summary: '查读', parameters: {}, danger: { level: 'light' }, readOnly: true },
          access: { readonlyWorker: true, readCoverage: 'exact' },
          prepare: args => args,
          run: (args, ctx) => {
            readCallArgs = { ...args, extra: ctx.extensions?.['injected'] }
            return { ok: true, output: 'done' }
          },
        }),
      ],
      extension: {
        prepare: ({ call }) => ({
          call: { ...call, args: { ...call.args, rewritten: true } },
          ownNote: true,
          targetPath: '/notes/self.md',
          context: { injected: 42 },
        }),
      },
    })
    deps.hooks.register('beforeToolCall', {
      id: 'test.check-own-note',
      tier: 'builtin',
      order: 0,
      run(ctx) {
        seenOwnNote = ctx.input.ownNote
        return { action: 'continue' }
      },
    })
    deps.hooks.register('afterToolCall', {
      id: 'test.append-after',
      tier: 'extension',
      order: 0,
      run(ctx) {
        return { action: 'continue', result: { ok: ctx.result.ok, output: `${ctx.result.output}+after` } }
      },
    })

    const result = await deps.runtime.invoke({ id: 'c1', name: 'inspect', args: { path: '/raw.md' } }, {})
    expect(deps.gate?.requests).toHaveLength(0)
    expect(seenOwnNote).toBe(true)
    expect(readCallArgs).toEqual({ path: '/raw.md', rewritten: true, extra: 42 })
    expect(result.output).toBe('done+after')
    expect(result.read).toEqual({ path: '/notes/self.md', covers: 'exact' })
  })

  test('瞬时流式增量、超阈值大块转存 blob 与转存失败回落内联', async () => {
    const seen = collector()
    const big = 'x'.repeat(BLOB_THRESHOLD_BYTES + 10)
    const deps = makeToolDeps({
      tools: [
        echoTool((msg, ctx) => {
          ctx.onOutput?.({ channel: 'stdout', text: msg.slice(0, 2) })
        }),
      ],
    })

    await deps.runtime.invoke({ id: 'c1', name: 'echo', args: { message: 'hello' } }, { onOutput: seen.push })
    expect(TRANSIENT_EVENT_KINDS).toContain('tool.output.delta')
    expect(seen.deltas.map(d => d.text)).toEqual(['he'])
    expect(deps.sink.byKind('tool.output.delta')).toHaveLength(1)

    const blobOutcome = await deps.runtime.invoke({ id: 'c2', name: 'echo', args: { message: big } }, {})
    expect('blob' in blobOutcome.content).toBe(true)

    const brokenDeps = makeToolDeps({
      tools: [echoTool()],
      blobs: {
        put: () => { throw new Error('disk full') },
        get: () => { throw new Error('nope') },
      },
    })
    const fallbackOutcome = await brokenDeps.runtime.invoke({ id: 'c3', name: 'echo', args: { message: big } }, {})
    expect(fallbackOutcome.content).toEqual({ text: big })
  })

  test('入口取消与在途裁决取消均安全收敛且不触发执行', async () => {
    const controller1 = new AbortController()
    controller1.abort()
    let ran = 0
    const d1 = makeToolDeps({ tools: [echoTool(() => { ran += 1 })] })
    const o1 = await d1.runtime.invoke({ id: 'c1', name: 'echo', args: { message: 'x' } }, { signal: controller1.signal })
    expect(o1.ok).toBe(false)
    expect(o1.output).toBe('已取消——未执行')
    expect(ran).toBe(0)
    expect(d1.gate?.requests).toHaveLength(0)

    const d2 = makeToolDeps({ decider: 'manual', tools: [echoTool(() => { ran += 1 })] })
    const controller2 = new AbortController()
    const pending = d2.runtime.invoke({ id: 'c2', name: 'echo', args: { message: 'x' } }, { signal: controller2.signal })
    await waitFor(() => (d2.gate?.requests.length === 1 ? true : undefined), 'gate request')
    controller2.abort()
    const o2 = await pending
    expect(o2.ok).toBe(false)
    expect(o2.output).toBe('已取消——未执行')
    expect(ran).toBe(0)
  })

  test('prepared.release 保留 this 绑定，且 beforeToolCall 携带 meta.aborted 时返回一致的未执行取消结果', async () => {
    let releasedWithThis = false
    const releaser = {
      ok: true,
      release(this: { ok: boolean }) {
        releasedWithThis = this.ok
      },
    }
    const deps = makeToolDeps({
      noGate: true,
      tools: [echoTool()],
      extension: {
        prepare: () => releaser,
      },
    })
    deps.hooks.register('beforeToolCall', {
      id: 'test.outer-abort',
      tier: 'builtin',
      order: 0,
      run() {
        return { action: 'stop', status: 'rejected', reason: '已取消——未执行', meta: { aborted: true } }
      },
    })

    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'echo', args: { message: 'x' } }, {})
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toBe('已取消——未执行')
    expect(outcome.notExecuted).toBeUndefined()
    expect(deps.sink.byKind('tool.result')[0]?.data.notExecuted).toBeUndefined()
    expect(releasedWithThis).toBe(true)
  })
})
