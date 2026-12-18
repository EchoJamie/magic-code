import { expect, test } from 'bun:test'
import { createCollaborationActions } from '@magic/engine'
import { createRecordsStore } from '@magic/engine'
import { removeDir, tempDir } from './tmp.ts'

function setupActions() {
  const dir = tempDir('magic-board-actions-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const sessionId = 'origin'
  store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '管理轻量任务看板' }, at: 1 })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'entry' }
  const started: string[] = []
  const woken: string[] = []
  let seq = 0
  const actions = createCollaborationActions({
    records,
    now: Date.now,
    loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
    newSession: async () => `worker-session-${++seq}`,
    primaryRootOf: () => dir,
    resolveModel: async () => model,
    start: member => { started.push(member.sessionId) },
    wake: target => { woken.push(target) },
    configure: async (_member, next) => next,
    stopMember: async () => undefined,
    changed: () => undefined,
  })
  return { dir, store, records, sessionId, started, woken, actions, cleanup: () => { store.close(); removeDir(dir) } }
}

test('board(tasks) create/update/clear——协调者唯一；无环与唯一 ID 校验；无审批阻塞', async () => {
  const f = setupActions()
  try {
    // 协调者首次建任务自动确保协作存在
    const created = await f.actions.handle(f.sessionId, {
      domain: 'board',
      action: 'tasks',
      op: 'create',
      tasks: [
        { id: 't1', title: '做 A', dependsOn: [] },
        { id: 't2', title: '做 B', dependsOn: ['t1'] },
      ],
    }) as { tasks: { id: string; status: string }[] }
    expect(created.tasks.map(t => t.id)).toEqual(['t1', 't2'])

    // 重复 id 拒绝
    await expect(f.actions.handle(f.sessionId, {
      domain: 'board',
      action: 'tasks',
      op: 'create',
      tasks: [{ id: 't1', title: '重复', dependsOn: [] }],
    })).rejects.toThrow('已存在')

    // 环依赖拒绝（t1 -> t2 -> t1）
    await expect(f.actions.handle(f.sessionId, {
      domain: 'board',
      action: 'tasks',
      op: 'update',
      task: { id: 't1', dependsOn: ['t2'] },
    })).rejects.toThrow('环')

    // 增量更新状态为 done 后再 read 验证任务快照与游标
    await f.actions.handle(f.sessionId, {
      domain: 'board',
      action: 'tasks',
      op: 'update',
      task: { id: 't1', status: 'done', note: '单测已绿' },
    })
    const read = await f.actions.handle(f.sessionId, { domain: 'board', action: 'read' }) as {
      tasks: { id: string; status: string; note?: string }[]
    }
    expect(read.tasks.find(t => t.id === 't1')).toMatchObject({ status: 'done', note: '单测已绿' })

    // clear 清空看板
    const cleared = await f.actions.handle(f.sessionId, { domain: 'board', action: 'tasks', op: 'clear' }) as { tasks: unknown[] }
    expect(cleared.tasks).toEqual([])
  } finally { f.cleanup() }
})

test('board(tasks) 与 agent 工具权归协调者——worker 调用被拒，但可调用 board(post/read)', async () => {
  const f = setupActions()
  try {
    await f.actions.handle(f.sessionId, {
      domain: 'agent',
      action: 'spawn',
      name: 'impl',
      brief: '实现模块并在完成后回报',
    })
    const worker = f.records.getMember(f.sessionId, 'impl')!
    expect(f.started).toEqual([worker.sessionId])

    // worker 调 board(tasks) 或 agent(*) 被拒
    await expect(f.actions.handle(worker.sessionId, {
      domain: 'board',
      action: 'tasks',
      op: 'create',
      tasks: [{ id: 'x', title: '越权任务', dependsOn: [] }],
    })).rejects.toThrow('协调者')
    await expect(f.actions.handle(worker.sessionId, {
      domain: 'agent',
      action: 'status',
    })).rejects.toThrow('协调者')

    // worker 可用 board(read) 与 board(post)，且 @coordinator 自动唤醒协调者
    const read = await f.actions.handle(worker.sessionId, { domain: 'board', action: 'read' }) as {
      messages: { seq: number; sender: string }[]
    }
    expect(read.messages).toHaveLength(1)
    expect(read.messages[0]?.seq).toBe(1)

    const posted = await f.actions.handle(worker.sessionId, {
      domain: 'board',
      action: 'post',
      content: '@coordinator [done] #1 实现已完成',
    }) as { message: { seq: number; mentions: string[] }; woken: string[] }
    expect(posted.message.seq).toBe(2)
    expect(posted.message.mentions).toEqual(['coordinator'])
    expect(posted.woken).toEqual(['coordinator'])
    expect(f.woken).toContain(f.sessionId)
  } finally { f.cleanup() }
})
