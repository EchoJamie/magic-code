import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { READONLY_WORKER_TOOL_NAMES } from '@magic/contracts'
import { collaborationRuntime, latch, requestText, type ModelReply } from './run-work-coordination-fixture.ts'

const spawnReadonly: ModelReply = {
  tool: 'agent',
  args: {
    action: 'spawn',
    name: 'scout',
    readonly: true,
    model: { choice: 'spell' },
    brief: '查 workspace 中的 evidence.txt 关键证据，完成后 @coordinator [done] 回报；保持只读。',
  },
}
const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }

test('readonly worker 并发派生、上下文隔离、自行取证、@coordinator 唤醒与用量归集', async () => {
  const scoutLatch = latch()
  const finalLatch = latch()
  const f = await collaborationRuntime('readonly-worker-complete', async call => {
    if (call.model === 'entry-model') {
      if (call.index === 0) {
        return {
          tools: [
            spawnReadonly as Extract<ModelReply, { tool: string }>,
            { tool: 'write', args: { path: 'independent.txt', content: '独立动作已经执行' } },
          ],
          usage,
        }
      }
      if (call.index === 1) return { text: '已派出 @scout，等待结果唤醒。', usage }
      if (requestText(call).includes('关键证据-实际读取-8391')) {
        await finalLatch.promise
        return { text: '已收到 @scout 只读查证结果，继续原工作。', usage }
      }
      return { text: '等待中。', usage }
    }
    if (call.index === 0) {
      await scoutLatch.promise
      return { tool: 'read', args: { path: 'evidence.txt' }, usage }
    }
    if (call.index === 1) {
      expect(requestText(call)).toContain('关键证据-实际读取-8391')
      return { tool: 'board', args: { action: 'post', content: '@coordinator [done] evidence.txt:1 关键证据-实际读取-8391' }, usage }
    }
    return { text: '已完成只读查证并上板汇报。', usage }
  }, {
    models: {
      default: { provider: 'controlled', model: 'entry-model' },
      cantrip: { provider: 'controlled', model: 'entry-model' },
      spell: { provider: 'controlled', model: 'member-model' },
      arcane: { provider: 'controlled', model: 'member-model' },
    },
  })
  // 上面 coordinator 也用 entry-model；scout 显式切到 member-model 便于分路由观察
  writeFileSync(join(f.workspace, 'evidence.txt'), '关键证据-实际读取-8391')
  try {
    // 改写 spawnReadonly 使 scout 用 spell 以便精确观测独立请求
    f.shell.key({ kind: 'paste', text: '查启动失败原因。无关历史唯一串-NOT-FOR-SCOUT-915' })
    f.shell.key({ kind: 'enter' })
    await f.wait('同批独立写入完成且 scout 已建', () => existsSync(join(f.workspace, 'independent.txt')) && f.member() !== undefined)
    const scout = f.member()!
    expect(scout.readonly).toBe(true)
    const scoutFirst = f.calls.find(c => c.index === 0 && JSON.stringify(c.body['messages']).includes('保持只读'))
    if (scoutFirst) {
      expect(requestText(scoutFirst)).not.toContain('NOT-FOR-SCOUT-915')
      const toolNames = (scoutFirst.body['tools'] as { function: { name: string } }[]).map(t => t.function.name).sort()
      for (const forbidden of ['write', 'edit', 'exec', 'agent', 'background', 'background_stop', 'background_wait']) {
        expect(toolNames).not.toContain(forbidden)
      }
      expect(toolNames).toContain('read')
      expect(toolNames).toContain('board')
      expect(toolNames).toContain('worktree')
      expect(READONLY_WORKER_TOOL_NAMES).toContain('read')
      expect(READONLY_WORKER_TOOL_NAMES).toContain('worktree')
    }
    scoutLatch.release()
    finalLatch.release()
    await f.wait('scout 上板汇报唤醒协调者并落库', () =>
      f.messages().some(m => m.sender === 'scout' && m.content.includes('关键证据-实际读取-8391')) &&
      f.requests('entry-model').some(c => requestText(c).includes('关键证据-实际读取-8391')))
    expect(f.errors).toEqual([])
  } finally { scoutLatch.release(); finalLatch.release(); await f.close() }
}, 20000)

for (const name of ['write', 'edit', 'exec', 'agent', 'mcp__fake__read']) {
  test(`readonly worker 伪造 ${name} 实际分发拒绝，合法 read 继续`, async () => {
    const f = await collaborationRuntime(`ro-deny-${name}`, call => {
      if (call.model === 'entry-model') {
        if (call.index === 0) return { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '只读查证 probe.txt' } }
        return { text: '原协调者保持责任。' }
      }
      if (call.index === 0) {
        return {
          tool: name,
          args: {
            path: 'probe.txt',
            content: '不应写入',
            old: '原值',
            new: '不应修改',
            cmd: 'touch probe-exec.txt',
            action: 'status',
          },
        }
      }
      if (call.index === 1) {
        expect(requestText(call)).toMatch(/不允许|没有开放|未执行|拒绝|不存在|找不到|未知|只读|禁止/)
        return { tool: 'read', args: { path: 'probe.txt' } }
      }
      expect(requestText(call)).toContain('原值')
      return { text: 'probe.txt:1 仍为原值；未执行禁止动作。' }
    })
    writeFileSync(join(f.workspace, 'probe.txt'), '原值')
    try {
      f.shell.key({ kind: 'paste', text: '请只读 worker 查证' })
      f.shell.key({ kind: 'enter' })
      await f.wait('只读 worker 完成读取并落定', () =>
        f.requests('member-model').length >= 3 &&
        f.manager.runs().every(r => r.state === 'idle'))
      expect(f.errors).toEqual([])
      expect(readFileSync(join(f.workspace, 'probe.txt'), 'utf8')).toBe('原值')
      expect(existsSync(join(f.workspace, 'probe-exec.txt'))).toBe(false)
      expect(f.members()).toHaveLength(2)
    } finally { await f.close() }
  }, 15000)
}

for (const fault of [{ httpStatus: 429 }, { httpStatus: 503 }, { malformed: true as const }]) {
  test(`worker 上游失败 ${fault.httpStatus ?? '异常SSE'} 仅记 lastError，绝不污染 board_messages`, async () => {
    const f = await collaborationRuntime(`ro-fault-${fault.httpStatus ?? 'sse'}`, call => {
      if (call.model === 'entry-model') {
        if (call.index === 0) return { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '只读查证后回报' } }
        return { text: '原协调者保持责任。' }
      }
      return { text: 'unused', ...fault }
    })
    try {
      f.shell.key({ kind: 'paste', text: '请查证上游问题' })
      f.shell.key({ kind: 'enter' })
      await f.wait('worker 故障写入 lastError', () => Boolean(f.member()?.lastError))
      const member = f.member()!
      expect(member.lastError).toBeDefined()
      // 看板纯洁性：只有最初协调者 spawn 的 1 条派工消息，绝不把系统故障发到 board_messages
      expect(f.messages()).toHaveLength(1)
      expect(f.messages()[0]?.sender).toBe('coordinator')
    } finally { await f.close() }
  }, 15000)
}
