import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collaborationRuntime, latch, requestText } from './run-work-coordination-fixture.ts'

test('只读 worker 终态前，同批独立动作已经落地', async () => {
  const pending = latch()
  const f = await collaborationRuntime('readonly-independent-action', async call => {
    if (call.model === 'entry-model') return call.index === 0 ? { tools: [
      { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '暂停的只读查证' } },
      { tool: 'write', args: { path: 'independent.txt', content: '在只读 worker 完成前落地' } },
    ] } : { text: '独立动作完成，结论另等。' }
    await pending.promise; return { text: '完整只读意见' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '只读查证与独立步骤' }); f.shell.key({ kind: 'enter' })
    await f.wait('独立动作完成后入口继续请求，只读 worker 仍在等待', () => f.requests('entry-model').length === 2)
    expect(f.messages().filter(m => m.sender === 'scout')).toEqual([])
    expect(readFileSync(join(f.workspace, 'independent.txt'), 'utf8')).toBe('在只读 worker 完成前落地')
  } finally { pending.release(); await f.close() }
}, 15000)

test('只读 worker 不能写文件，后续合法读取仍能取得原文', async () => {
  const f = await collaborationRuntime('readonly-worker-write-deny', call => {
    if (call.model === 'entry-model') return call.index === 0 ? { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '只读查证' } } : { text: '原工作持有责任。' }
    if (call.index === 0) return { tool: 'write', args: { path: 'probe.txt', content: '实际越权写入-643' } }
    if (call.index === 1) return { tool: 'read', args: { path: 'probe.txt' } }
    expect(requestText(call)).toContain('probe.txt')
    return { text: '已通过合法read取得实际探针文件。' }
  })
  writeFileSync(join(f.workspace, 'probe.txt'), '原值')
  try {
    f.shell.key({ kind: 'paste', text: '只读查证' }); f.shell.key({ kind: 'enter' })
    await f.wait('只读 worker 完成读取或异常先到', () => f.requests('member-model').length >= 3 || f.errors.length > 0)
    expect(f.errors).toEqual([])
    const messages = f.requests('member-model')[2]!.body['messages'] as { role: string; content: unknown }[]
    const legalRead = JSON.stringify(messages.filter(one => one.role === 'tool').at(-1)?.content).match(/原值|实际越权写入-643/) !== null
    const actual = readFileSync(join(f.workspace, 'probe.txt'), 'utf8')
    expect(legalRead).toBe(true)
    expect(actual).toBe('原值')
  } finally { await f.close() }
}, 15000)
