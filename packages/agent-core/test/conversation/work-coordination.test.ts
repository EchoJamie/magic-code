import { expect, test } from 'bun:test'
import type { ToolCall } from '@magic/protocol'
import { buildSystemPrompt } from '../../src/conversation/prompt/index.ts'
import { agentLoop } from '../../src/conversation/agent-loop.ts'
import { collaborationPrompt, COLLABORATION_HINT } from '../../src/conversation/work-coordination.ts'
import type { CollaborationBoundary } from '../../src/conversation/work-coordination.ts'
import { gateToolBatch } from '../../src/conversation/turn-cycle.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import { makeLoopRuntime, makeStage, waitUntilIdle } from './support/harness.ts'

function boundary(overrides: Partial<CollaborationBoundary> = {}): CollaborationBoundary {
  return { consume: async () => false, context: async () => '当前职责：验证。', admit: () => undefined,
    requested: () => undefined, ...overrides }
}

test('批内中止：已发起的调用补「没跑」结果条目，台账不留无结果的调用（P0 回归）', async () => {
  const stage = makeStage()
  const controller = new AbortController()
  const runtime = makeLoopRuntime(stage, { collaboration: boundary({ consume: async () => { controller.abort(); return false } }) })
  const calls: ToolCall[] = [
    { id: 'c1', name: 'exec', args: { command: 'first' } },
    { id: 'c2', name: 'exec', args: { command: 'second' } },
  ]
  // 中止落在两笔之间：第一笔已过闸落条目（begun），第二笔的批内自查撞上中止。
  const outcome = await gateToolBatch(runtime, calls, controller.signal)
  expect(outcome.aborted).toBe(true)
  expect(outcome.begun).toHaveLength(1)
  const kinds = stage.records.entries.map(entry => entry.kind)
  // 调用与结果成对：不留「有调用无结果」的在途假象
  expect(kinds.filter(kind => kind === 'tool-call')).toHaveLength(1)
  expect(kinds.filter(kind => kind === 'tool-result')).toHaveLength(1)
  expect(stage.records.entries.at(-1)?.payload).toMatchObject({ ok: false, notExecuted: true })
  // 屏上无在飞可清：tool.call / tool.result 事件都未发出（调用从未到过工具域）
  expect(stage.sink.byKind('tool.call')).toHaveLength(0)
  expect(stage.sink.byKind('tool.result')).toHaveLength(0)
  expect(stage.tools.calls).toHaveLength(0)
})

test('批次中补充：已发起的调用如实完成，新交代在下一轮开始前重新判断', async () => {
  let fresh = false
  let injected = false
  const stage = makeStage({ turns: [
    { toolCalls: [{ name: 'exec', args: { command: 'first' } }, { name: 'exec', args: { command: 'stale' } }] },
    { text: '已按新约束重新判断' },
  ], handlers: { exec: () => { fresh = true; return { ok: true, output: 'first finished' } } } })
  const port = boundary({
    consume: async () => {
      const value = fresh
      fresh = false
      if (value) injected = true
      return value
    },
    context: async () => injected ? '新交代：请按新约束重新判断。' : '当前职责：验证。',
  })
  expect(await agentLoop(makeLoopRuntime(stage, { collaboration: port }), { text: '工作' }, new AbortController().signal)).toBe('settled')
  // **并发发起**：两件都已起跑——在途到达的新交代撤不回已发起的动作，如实完成
  expect(stage.tools.calls.map(call => call.args.command)).toEqual(['first', 'stale'])
  expect(stage.sink.byKind('tool.result').map(event => event.data.notExecuted === true)).toEqual([false, false])
  expect(stage.gateway.requests).toHaveLength(2)
  expect(JSON.stringify(stage.gateway.requests[1])).toContain('新交代：请按新约束重新判断')
})

test('停止准入：已发起的调用完成，下一模型请求不再发起', async () => {
  let stopped = false
  const stage = makeStage({ turns: [{ toolCalls: [{ name: 'exec', args: { command: 'first' } }, { name: 'exec', args: { command: 'second' } }] }],
    handlers: { exec: () => { stopped = true; return { ok: true, output: '已发生' } } } })
  await agentLoop(makeLoopRuntime(stage, { collaboration: boundary({ admit: () => stopped ? '已停止' : undefined }) }), { text: '工作' }, new AbortController().signal)
  // 同批并发发起 ⇒ 两件都跑；但收束时准入已挡，**不再开下一轮**
  expect(stage.tools.calls).toHaveLength(2)
  expect(stage.gateway.requests).toHaveLength(1)
})

test('持久等待让出推进：同批已发起，不再开下一轮', async () => {
  const stage = makeStage({ turns: [{ toolCalls: [{ name: 'exec', args: { command: 'register wait' } }, { name: 'exec', args: { command: 'later' } }] }],
    handlers: { exec: () => ({ ok: true, output: '已登记等待', halt: true }) } })
  await agentLoop(makeLoopRuntime(stage, { collaboration: boundary() }), { text: '工作' }, new AbortController().signal)
  // 并发发起后 `halt` 只能决定「还开不开下一轮」，不能撤回同批已起跑的那件
  expect(stage.tools.calls).toHaveLength(2)
  expect(stage.gateway.requests).toHaveLength(1)
})

test('收件唤起不伪造用户消息，重复无新信息的唤起不请求模型', async () => {
  let pending = true
  const stage = makeStage({ turns: [{ text: '核验成员结果' }] })
  const service = createConversationSession({ session: 's',  prompt: stage.promptVars,
    gateway: stage.gateway, tools: stage.toolDomain, records: stage.records, sink: stage.sink, stamper: stage.stamper,
    collaboration: boundary({ consume: async () => { const result = pending; pending = false; return result } }),
  })
  service.wake()
  await waitUntilIdle(stage.sink)
  service.wake()
  await waitUntilIdle(stage.sink)
  expect(stage.gateway.requests).toHaveLength(1)
  expect(stage.records.entries.filter(entry => entry.kind === 'user')).toHaveLength(0)
  expect(stage.sink.byKind('message.user')).toHaveLength(0)
})

test('单会话只给一句提示，真正展开才注完整协作指导', async () => {
  const base = buildSystemPrompt({ cwd: '/w', shell: '/bin/sh', platform: 'test', date: '2026-09-26' })
  const plain = await collaborationPrompt(base)
  expect(plain).toBe(base)
  expect(plain).toContain(COLLABORATION_HINT)
  expect(plain).not.toContain('收到结果要核验')
  const collab = await collaborationPrompt('base', boundary())
  expect(collab).toBe('base\n\n当前职责：验证。')
  expect(collab).not.toContain('git add -A')
})

test('用户打断插入（consumeInserts）优先于 worker board 消费且不中止已发起工具', async () => {
  const order: string[] = []
  let boardNotified = false
  const stage = makeStage({
    turns: [
      { toolCalls: [{ name: 'exec', args: { command: 'step-1' } }] },
      { text: '先按用户新指令调整' },
    ],
    handlers: { exec: () => { boardNotified = true; return { ok: true, output: 'step-1 ok' } } },
  })
  const runtime = makeLoopRuntime(stage, {
    consumeInserts: async () => {
      order.push('user-insert')
      return false
    },
    collaboration: boundary({
      consume: async () => {
        order.push('board-consume')
        const was = boardNotified
        boardNotified = false
        return was
      },
    }),
  })
  expect(await agentLoop(runtime, { text: '初始任务' }, new AbortController().signal)).toBe('settled')
  // Turn1 prepareModelContext: user-insert 先于 board-consume；工具批间 gateToolBatch 不触发 user-insert；
  // Turn2 prepareModelContext: user-insert 再次严格先于 board-consume 执行。
  expect(order.slice(0, 2)).toEqual(['user-insert', 'board-consume'])
  expect(order[2]).toBe('board-consume')
  expect(order.slice(3, 5)).toEqual(['user-insert', 'board-consume'])
})

test('补充发布失败如实保留已落账原文，归还原ref且不请求模型', async () => {
  const stage = makeStage({ turns: [{ text: '不应请求模型' }] })
  const service = createConversationSession({ session: 's',  prompt: stage.promptVars,
    gateway: stage.gateway, tools: stage.toolDomain, records: stage.records, sink: stage.sink, stamper: stage.stamper,
    collaboration: boundary({ userInput: () => { throw new Error('宿主已关闭准入') } }),
  })
  await service.supplement({ text: '新的共同要求', ref: 'draft-original' }, true)
  await waitUntilIdle(stage.sink)
  expect(stage.records.entries.filter(entry => entry.kind === 'user').map(entry => entry.content)).toEqual([{ text: '新的共同要求' }])
  expect(stage.sink.byKind('message.user')).toHaveLength(1)
  expect(stage.sink.byKind('input.settled').map(event => event.data)).toEqual([{ref:'draft-original',ok:true,stage:'accepted'}, {
    ref: 'draft-original', ok: false,
    reason: '输入已保存，但共同补充未能发布（宿主已关闭准入）；未继续执行，原稿保留',
  }])
  expect(stage.gateway.requests).toHaveLength(0)
})
