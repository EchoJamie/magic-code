import { describe, expect, test } from 'bun:test'
import type { PlanNote, ToolSpec } from '@magic/protocol'
import { agentLoop } from '../../src/conversation/agent-loop.ts'
import { createPlanReader } from '../../src/conversation/plan.ts'
import { makeLoopRuntime, makeStage } from './support/harness.ts'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

const spec = (name: string, readOnly?: boolean): ToolSpec => ({
  name,
  summary: name,
  parameters: {},
  danger: { level: 'light' },
  ...(readOnly === true ? { readOnly: true } : {}),
})

describe('主循环 · ToolSpec.readOnly 分段并发与串行顺序', () => {
  test('混合只读工具（read + plan[readOnly] + web_fetch）同段并发执行，且按原调用序落账与回填', async () => {
    const timeline: string[] = []
    let active = 0
    let maxConcurrent = 0
    const allEntered = deferred()
    const slowRead = deferred()

    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'read', args: { path: 'a.ts' } },
            { name: 'plan', args: {} },
            { name: 'web_fetch', args: { url: 'https://example.com', prompt: 'summary' } },
          ],
        },
        { text: '全部读取完成' },
      ],
      definitions: [
        spec('read', true),
        spec('plan', true),
        spec('web_fetch', true),
      ],
      handlers: {
        read: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push('enter:read')
          if (active === 3) allEntered.resolve()
          // 故意让第一个工具最晚结束，验证落账仍严格保持原始调用顺序
          await allEntered.promise
          await slowRead.promise
          timeline.push('exit:read')
          active -= 1
          return { ok: true, output: 'read-result' }
        },
        plan: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push('enter:plan')
          if (active === 3) allEntered.resolve()
          await allEntered.promise
          timeline.push('exit:plan')
          active -= 1
          return { ok: true, output: 'plan-result' }
        },
        web_fetch: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push('enter:web_fetch')
          if (active === 3) allEntered.resolve()
          await allEntered.promise
          timeline.push('exit:web_fetch')
          slowRead.resolve()
          active -= 1
          return { ok: true, output: 'fetch-result' }
        },
      },
    })

    const outcome = await agentLoop(makeLoopRuntime(stage), { text: '并发查三份只读材料' }, new AbortController().signal)
    expect(outcome).toBe('settled')
    expect(maxConcurrent).toBe(3)
    expect(timeline.slice(0, 3)).toEqual(['enter:read', 'enter:plan', 'enter:web_fetch'])

    const toolMessages = (stage.gateway.requests[1]?.messages ?? []).filter(m => m.role === 'tool')
    expect(toolMessages.map(m => (m.role === 'tool' ? m.output : ''))).toEqual([
      'read-result',
      'plan-result',
      'fetch-result',
    ])
    const results = stage.records.entries.filter(entry => entry.kind === 'tool-result')
    expect(results.map(entry => (entry.content as { text?: string })?.text)).toEqual([
      'read-result',
      'plan-result',
      'fetch-result',
    ])
  })

  test('多个 exec 严格串行执行，绝不并发', async () => {
    const timeline: string[] = []
    let active = 0
    let maxConcurrent = 0

    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'exec', args: { command: 'step-1' } },
            { name: 'exec', args: { command: 'step-2' } },
            { name: 'exec', args: { command: 'step-3' } },
          ],
        },
        { text: 'ok' },
      ],
      definitions: [spec('exec')],
      handlers: {
        exec: async (call) => {
          const cmd = String(call.args.command)
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push(`start:${cmd}`)
          await new Promise(resolve => setTimeout(resolve, 1))
          timeline.push(`end:${cmd}`)
          active -= 1
          return { ok: true, output: `done:${cmd}` }
        },
      },
    })

    expect(await agentLoop(makeLoopRuntime(stage), { text: '串行跑命令' }, new AbortController().signal)).toBe('settled')
    expect(maxConcurrent).toBe(1)
    expect(timeline).toEqual([
      'start:step-1',
      'end:step-1',
      'start:step-2',
      'end:step-2',
      'start:step-3',
      'end:step-3',
    ])
  })

  test('交错批次 [read, read, write, read, read]：两段只读各自并发，write 严格卡在两段之间', async () => {
    const timeline: string[] = []
    let active = 0
    let group1Max = 0
    let group2Max = 0
    const group1Entered = deferred()
    const group2Entered = deferred()

    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'read', args: { path: 'r1' } },
            { name: 'read', args: { path: 'r2' } },
            { name: 'write', args: { path: 'w1', content: 'next' } },
            { name: 'read', args: { path: 'r3' } },
            { name: 'read', args: { path: 'r4' } },
          ],
        },
        { text: '全部完成' },
      ],
      definitions: [spec('read', true), spec('write')],
      handlers: {
        read: async (call) => {
          const path = String(call.args.path)
          active += 1
          const inGroup1 = path === 'r1' || path === 'r2'
          if (inGroup1) group1Max = Math.max(group1Max, active)
          else group2Max = Math.max(group2Max, active)

          timeline.push(`start:${path}`)
          if (inGroup1) {
            if (timeline.filter(item => item === 'start:r1' || item === 'start:r2').length === 2) group1Entered.resolve()
            await group1Entered.promise
          } else {
            if (timeline.filter(item => item === 'start:r3' || item === 'start:r4').length === 2) group2Entered.resolve()
            await group2Entered.promise
          }
          timeline.push(`end:${path}`)
          active -= 1
          return { ok: true, output: `ok:${path}` }
        },
        write: async (call) => {
          active += 1
          expect(active).toBe(1)
          // 第一组读必须已全部完成并先于 write 落账
          expect(stage.records.entries.filter(entry => entry.kind === 'tool-result')).toHaveLength(2)
          timeline.push(`start:${String(call.args.path)}`)
          await new Promise(resolve => setTimeout(resolve, 1))
          timeline.push(`end:${String(call.args.path)}`)
          active -= 1
          return { ok: true, output: 'ok:w1' }
        },
      },
    })

    expect(await agentLoop(makeLoopRuntime(stage), { text: '交错读写' }, new AbortController().signal)).toBe('settled')

    expect(group1Max).toBe(2)
    expect(group2Max).toBe(2)

    const writeStart = timeline.indexOf('start:w1')
    const writeEnd = timeline.indexOf('end:w1')
    expect(writeStart).toBeGreaterThan(timeline.indexOf('end:r1'))
    expect(writeStart).toBeGreaterThan(timeline.indexOf('end:r2'))
    expect(timeline.indexOf('start:r3')).toBeGreaterThan(writeEnd)
    expect(timeline.indexOf('start:r4')).toBeGreaterThan(writeEnd)

    const toolMessages = (stage.gateway.requests[1]?.messages ?? []).filter(m => m.role === 'tool')
    expect(toolMessages.map(m => (m.role === 'tool' ? m.output : ''))).toEqual([
      'ok:r1',
      'ok:r2',
      'ok:w1',
      'ok:r3',
      'ok:r4',
    ])
  })

  test('同批 plan 更新后跟 plan 读取：先落账 sessions.plan 再读，读到最新计划', async () => {
    let runtime!: ReturnType<typeof makeLoopRuntime>
    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'plan', args: { steps: [{ text: '步骤一', status: 'in_progress' }] } },
            { name: 'plan', args: {} },
          ],
        },
        { text: '已确认计划' },
      ],
      definitions: [spec('plan')],
      handlers: {
        plan: async (call) => {
          if (Array.isArray(call.args['steps'])) {
            const plan = { steps: call.args['steps'] as PlanNote['steps'], notes: '' }
            return { ok: true, output: '已更新', plan }
          }
          const reader = createPlanReader({ records: stage.records, session: runtime.session })
          const snapshot = await reader.readPlan()
          return { ok: true, output: JSON.stringify(snapshot.plan) }
        },
      },
    })
    runtime = makeLoopRuntime(stage)

    expect(await agentLoop(runtime, { text: '更新并读取计划' }, new AbortController().signal)).toBe('settled')
    const toolMessages = (stage.gateway.requests[1]?.messages ?? []).filter(m => m.role === 'tool')
    expect(toolMessages[1]?.role === 'tool' ? toolMessages[1].output : '').toContain('步骤一')
  })

  test('外部 MCP 工具即使定义被错误标记 readOnly:true，也强制串行执行', async () => {
    const timeline: string[] = []
    let active = 0
    let maxConcurrent = 0

    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'read', args: { path: 'a.ts' } },
            { name: 'mcp__fake__read', args: { id: 1 } },
            { name: 'read', args: { path: 'b.ts' } },
          ],
        },
        { text: 'done' },
      ],
      definitions: [
        spec('read', true),
        spec('mcp__fake__read', true),
      ],
      handlers: {
        read: async (call) => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push(`start:${String(call.args.path)}`)
          await new Promise(resolve => setTimeout(resolve, 1))
          timeline.push(`end:${String(call.args.path)}`)
          active -= 1
          return { ok: true, output: String(call.args.path) }
        },
        mcp__fake__read: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push('start:mcp')
          await new Promise(resolve => setTimeout(resolve, 1))
          timeline.push('end:mcp')
          active -= 1
          return { ok: true, output: 'mcp' }
        },
      },
    })

    expect(await agentLoop(makeLoopRuntime(stage), { text: '测 MCP 串行护栏' }, new AbortController().signal)).toBe('settled')
    expect(maxConcurrent).toBe(1)
    expect(timeline).toEqual([
      'start:a.ts',
      'end:a.ts',
      'start:mcp',
      'end:mcp',
      'start:b.ts',
      'end:b.ts',
    ])
  })
})
