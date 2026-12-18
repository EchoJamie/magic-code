import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRecordsStore } from '../../src/data/index.ts'
import { createCollaborationBoundary } from '../../src/assembly/work-coordination-boundary.ts'

test('collaborationBoundary · 协调者态势与 worker 极简启动协议、@mention 消费及只读/两层硬闸', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'magic-boundary-'))
  const store = createRecordsStore({ dataDir: dir, workspace: ['/w'] })
  try {
    store.collaboration.ensureCoordinator({ collabId: 'coord', sessionId: 'coord', at: 1 })
    store.collaboration.mutateTasks('coord', {
      op: 'create',
      tasks: [{ id: 't1', title: '核验认证边界' }],
    }, 2)
    store.collaboration.registerWorker({
      collabId: 'coord',
      name: 'verifier',
      sessionId: 'w-ver',
      role: 'reviewer',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/wt-ver',
      readonly: true,
      taskId: 't1',
      at: 3,
    })

    let changes = 0
    const coordB = createCollaborationBoundary({
      records: store.collaboration,
      session: 'coord',
      changed: () => { changes++ },
      now: () => 10,
    }).boundary

    const workerB = createCollaborationBoundary({
      records: store.collaboration,
      session: 'w-ver',
      changed: () => { changes++ },
      now: () => 11,
    }).boundary

    const coordCtx = await coordB.context()
    expect(coordCtx).toContain('协作运行时态势')
    expect(coordCtx).toContain('@verifier[working/readonly/worktree/task:t1]')
    expect(coordCtx).not.toContain('收到结果要核验')

    const workerCtx = await workerB.context()
    expect(workerCtx).toContain('协作 Board 协议（worker: @verifier）')
    expect(workerCtx).toContain('只读模式')
    expect(workerCtx).toContain('隔离工作树：/tmp/wt-ver')
    expect(workerCtx).toContain('绑定任务：t1')

    // 两层 + 只读闸门
    expect(workerB.admit({ id: '1', name: 'agent', args: {} })).toContain('worker 不允许')
    expect(workerB.admit({ id: '1b', name: 'background', args: { action: 'wait', ids: ['bg-1'] } })).toContain('worker 不允许')
    expect(workerB.admit({ id: '2', name: 'write', args: {} })).toContain('只读 worker 禁止')
    expect(workerB.admit({ id: '3', name: 'board', args: {} })).toBeUndefined()
    expect(workerB.admit({ id: '4', name: 'read', args: {} })).toBeUndefined()
    expect(workerB.admit({ id: '5', name: 'worktree', args: { action: 'list' } })).toBeUndefined()
    for (const blockedAction of ['create', 'switch', 'leave', 'remove']) {
      expect(workerB.admit({ id: `5-${blockedAction}`, name: 'worktree', args: { action: blockedAction } })).toContain('仅允许 worktree(action: "list")')
    }
    expect(workerB.admit({ id: '5-missing', name: 'worktree', args: {} })).toContain('仅允许 worktree(action: "list")')

    // 未点名进度帖不打断 worker；@verifier 帖子正常消费投递
    store.collaboration.postMessage({ collabId: 'coord', sender: 'coordinator', content: '记录一次状态', at: 12 })
    expect(await workerB.consume()).toBe(false)
    store.collaboration.postMessage({ collabId: 'coord', sender: 'coordinator', content: '@verifier 检查 t1', at: 13 })
    expect(await workerB.consume()).toBe(true)
    expect(changes).toBe(1)

    // stopped 后准入拦截
    store.collaboration.updateMemberState('w-ver', { state: 'stopped', at: 14, lastError: 'stopped' })
    expect(workerB.admit()).toContain('已停止')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
