import { expect, test } from 'bun:test'
import { defineAgentTools } from '../../src/tools/agent-tools.ts'

test('agent 工具：仅 coordinator 持有，严格校验 spawn / status / model / stop 参数', async () => {
  const calls: unknown[] = []
  const tools = defineAgentTools({
    request: async input => {
      calls.push(input)
      return { ok: true, value: { ok: true } }
    },
  })
  const agent = tools.find(t => t.spec.name === 'agent')!
  const board = tools.find(t => t.spec.name === 'board')!
  expect(agent).toBeDefined()
  expect(board).toBeDefined()
  expect(agent.spec.summary).toContain('省略 model')
  expect(agent.spec.summary).toContain('cantrip/spell/arcane')

  const ctx = { signal: undefined, onOutput: undefined, entry: { sessionId: 'root', entryId: 10 } }

  // 拒绝保留字 all / coordinator 与未知字段
  expect(() => agent.prepare({ action: 'spawn', name: 'all', brief: 'bad' })).toThrow()
  expect(() => agent.prepare({ action: 'spawn', name: 'coordinator', brief: 'bad' })).toThrow()
  expect(() => agent.prepare({ action: 'spawn', name: 'parser', brief: 'inspect', extra: 1 })).toThrow(/extra/)
  expect(() => agent.prepare({ action: 'status', name: 'parser' })).toThrow()
  expect(() => agent.prepare({ action: 'model', name: 'parser', model: {} })).toThrow(/至少需指定/)
  expect(calls).toHaveLength(0)

  await agent.run(
    agent.prepare({
      action: 'spawn',
      name: 'parser',
      brief: 'Inspect lexer.ts',
      role: 'reviewer',
      workspace: 'worktree',
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
      readonly: true,
      taskId: 't1',
    }),
    ctx,
  )
  await agent.run(agent.prepare({ action: 'status' }), ctx)
  await agent.run(agent.prepare({ action: 'model', name: 'parser', model: { choice: 'spell' } }), ctx)
  await agent.run(agent.prepare({ action: 'stop', name: 'parser' }), ctx)
  await agent.run(agent.prepare({ action: 'stop' }), ctx)

  expect(calls).toEqual([
    {
      domain: 'agent',
      action: 'spawn',
      name: 'parser',
      brief: 'Inspect lexer.ts',
      role: 'reviewer',
      workspace: 'worktree',
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
      readonly: true,
      taskId: 't1',
      generatedFrom: { sessionId: 'root', entryId: 10 },
    },
    { domain: 'agent', action: 'status', generatedFrom: { sessionId: 'root', entryId: 10 } },
    { domain: 'agent', action: 'model', name: 'parser', model: { choice: 'spell' }, generatedFrom: { sessionId: 'root', entryId: 10 } },
    { domain: 'agent', action: 'stop', name: 'parser', generatedFrom: { sessionId: 'root', entryId: 10 } },
    { domain: 'agent', action: 'stop', generatedFrom: { sessionId: 'root', entryId: 10 } },
  ])
})

test('board 工具：coordinator 可写 tasks，worker 不可持有 agent 工具且不可写 tasks', async () => {
  const calls: unknown[] = []
  const coordTools = defineAgentTools({
    request: async input => {
      calls.push(input)
      return { ok: true, value: { message: { seq: 1, mentions: ['parser'] }, woken: ['parser'] } }
    },
  })
  const coordBoard = coordTools.find(t => t.spec.name === 'board')!
  const ctx = { signal: undefined, onOutput: undefined }

  await coordBoard.run(coordBoard.prepare({ action: 'post', content: '@parser check #1' }), ctx)
  await coordBoard.run(coordBoard.prepare({ action: 'read', since: 0 }), ctx)
  await coordBoard.run(coordBoard.prepare({ action: 'tasks', op: 'create', tasks: [{ id: 't1', title: 'Parser fix' }] }), ctx)
  await coordBoard.run(coordBoard.prepare({ action: 'tasks', op: 'update', task: { id: 't1', status: 'done', note: 'verified' } }), ctx)
  await coordBoard.run(coordBoard.prepare({ action: 'tasks', op: 'clear' }), ctx)
  expect(calls).toHaveLength(5)

  // worker 视图：无 agent 工具，且 board.tasks 写操作被拒
  const workerTools = defineAgentTools({ request: async () => ({ ok: true, value: {} }) }, { isCoordinator: false })
  expect(workerTools.map(t => t.spec.name)).toEqual(['board'])
  const workerBoard = workerTools[0]!
  expect(() => workerBoard.prepare({ action: 'tasks', op: 'create', tasks: [{ id: 't1', title: 'x' }] })).toThrow(/仅协调者/)
  expect(workerBoard.prepare({ action: 'post', content: '@coordinator [done] ok' })).toEqual({
    action: 'post',
    content: '@coordinator [done] ok',
  })
})
