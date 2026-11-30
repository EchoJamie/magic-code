import { expect, test } from 'bun:test'
import { makeFauxSandbox } from '@magic/faux'
import { defineAgentTools } from '../src/agent-tools.ts'
import { defineSourceTool } from '../src/memory-tools.ts'

test('consult_arcane 只收问题、材料和独立思考，不接受身份/档位/授权扩张', async () => {
  const calls: unknown[] = []
  const tool = defineAgentTools({ request: async input => { calls.push(input); return { ok: true, value: { consultationId: 1, advisorAgentId: 'a', state: 'started' } } } }).find(one => one.spec.name === 'consult_arcane')!
  const context = { sandbox: makeFauxSandbox(), signal: undefined, onOutput: undefined }
  for (const extra of [{ role: 'all' }, { choice: 'default' }, { sender: 'other' }, { workspace: ['/'] }, { permissions: 'all' }, { reasoning: { mode: 'default', role: 'all' } }, { body: [{ kind: 'entry', ref: { sessionId: 'origin', entryId: 1, permission: 'all' } }] }]) {
    expect(() => tool.prepare({ operationId: 'one', question: '核对具体证据', ...extra })).toThrow()
  }
  expect(() => tool.prepare({ question: '核对具体证据', bad_key: 1 })).toThrow(/bad_key.*可用字段/)
  expect(calls).toHaveLength(0)
  const result = await tool.run(tool.prepare({ operationId: 'one', question: '核对具体证据', reasoning: { mode: 'default' } }), context)
  expect(result.ok).toBe(true)
  expect(result.halt).toBeUndefined()
  expect(result.output).toContain('不表示顾问已完成')
  expect(calls).toEqual([{ action: 'consult', operationId: 'one', question: '核对具体证据', reasoning: { mode: 'default' } }])
})

test('agent 工具省略 operationId 时自动生成并填入请求，显式传入则原样保留', async () => {
  const calls: Record<string, unknown>[] = []
  const tools = defineAgentTools({ request: async input => { calls.push(input as unknown as Record<string, unknown>); return { ok: true, value: { ok: true } } } })
  const byName = (name: string) => tools.find(one => one.spec.name === name)!
  const context = { sandbox: makeFauxSandbox(), signal: undefined, onOutput: undefined, entry: { sessionId: 's1', entryId: 42 } }

  await byName('consult_arcane').run(byName('consult_arcane').prepare({ question: '查一下' }), context)
  await byName('create_agent').run(byName('create_agent').prepare({
    name: 'worker-1', responsibility: '写测试', scope: 'test/', body: [{ kind: 'text', text: '去写' }],
  }), context)
  await byName('agent_message').run(byName('agent_message').prepare({
    action: 'send', recipients: ['worker-1'], purpose: 'inform', body: [{ kind: 'text', text: '收到' }],
  }), context)
  await byName('agent_message').run(byName('agent_message').prepare({
    action: 'send', operationId: 'explicit-id', recipients: ['worker-1'], purpose: 'inform', body: [{ kind: 'text', text: '重发' }],
  }), context)

  expect(calls[0]?.['operationId']).toBe('entry-s1-42')
  expect(calls[1]?.['operationId']).toBe('entry-s1-42')
  expect(calls[2]?.['operationId']).toBe('entry-s1-42')
  expect(calls[3]?.['operationId']).toBe('explicit-id')

  // agent_list 保持无参纯花名册；agent_output 独立按需单点读取成员输出；work_graph 支持 clear
  await byName('agent_list').run(byName('agent_list').prepare({}), context)
  await byName('agent_output').run(byName('agent_output').prepare({ member: 'worker-1', mode: 'recent', limit: 3 }), context)
  await byName('work_graph').run(byName('work_graph').prepare({ op: 'clear' }), context)
  expect(calls[4]).toMatchObject({ action: 'list' })
  expect(calls[5]).toMatchObject({ action: 'output', member: 'worker-1', mode: 'recent', limit: 3 })
  expect(calls[6]).toMatchObject({ action: 'graph.clear' })
})

test('source_read 校验必填字段并回显收到的键', async () => {
  const reads: unknown[] = []
  const tool = defineSourceTool(async source => {
    reads.push(source)
    return { source, kind: 'user', text: 'ok', speaker: 'user', total: 2, complete: true }
  })
  expect(() => tool.prepare({ entry: 1 })).toThrow(/缺少必填字段 session.*本次收到的键：entry/)
  expect(() => tool.prepare({ session: 's1' })).toThrow(/缺少必填字段 entry.*本次收到的键：session/)
  expect(() => tool.prepare({ session: 's1', entry: 0 })).toThrow(/entry 须为正整数记录号/)
  const prepared = tool.prepare({ session: 's1', entry: 5, part: -1, limit: 100 })
  const res = await tool.run(prepared, { sandbox: makeFauxSandbox(), signal: undefined, onOutput: undefined })
  expect(res.ok).toBe(true)
  expect(reads).toEqual([{ session: 's1', entry: 5, part: -1, limit: 100 }])
})
