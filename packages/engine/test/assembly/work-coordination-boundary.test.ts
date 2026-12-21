import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolAccessPolicy, ToolDefinition } from '@magic/agent-core'
import { createRecordsStore } from '../../src/data/index.ts'
import { createCollaborationBoundary } from '../../src/assembly/work-coordination-boundary.ts'
import { createCollaborationActions } from '../../src/actions/work-coordination.ts'

function toolDef(name: string, access?: ToolAccessPolicy): ToolDefinition {
  return {
    spec: { name, summary: name, danger: { level: 'light' }, parameters: { type: 'object', properties: {} } },
    ...(access === undefined ? {} : { access }),
    prepare: (args) => args,
    run: () => ({ ok: true, output: 'ok' }),
  }
}

const SAMPLE_TOOLS: readonly ToolDefinition[] = [
  toolDef('agent', { coordinatorOnly: true }),
  toolDef('coord_only', { coordinatorOnly: true }),
  toolDef('board', { readonlyWorker: true }),
  toolDef('read_only', { readonlyWorker: true }),
  toolDef('write_op', { readonlyWorker: false }),
  toolDef('scoped_op', {
    readonlyWorker: true,
    admitWorker: (call) =>
      call.args['action'] === 'list' ? undefined : `worker 仅允许 scoped_op(action: "list")，不允许「${String(call.args['action'] ?? '未指定')}」`,
  }),
]

test('collaborationBoundary · 协调者态势与 worker 极简启动协议、@mention 消费及基于 ToolAccessPolicy 硬闸', async () => {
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
      tools: SAMPLE_TOOLS,
      changed: () => { changes++ },
      now: () => 10,
    }).boundary

    const workerB = createCollaborationBoundary({
      records: store.collaboration,
      session: 'w-ver',
      tools: SAMPLE_TOOLS,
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

    expect(coordB.admit({ id: 'c1', name: 'coord_only', args: {} })).toBeUndefined()
    expect(coordB.admit({ id: 'c2', name: 'scoped_op', args: { action: 'create' } })).toBeUndefined()

    expect(workerB.admit({ id: '1', name: 'agent', args: {} })).toContain('worker 不允许')
    expect(workerB.admit({ id: '1b', name: 'coord_only', args: {} })).toContain('worker 不允许')
    expect(workerB.admit({ id: '2', name: 'write_op', args: {} })).toContain('只读 worker 禁止')
    expect(workerB.admit({ id: '3', name: 'board', args: {} })).toBeUndefined()
    expect(workerB.admit({ id: '4', name: 'read_only', args: {} })).toBeUndefined()
    expect(workerB.admit({ id: '5', name: 'scoped_op', args: { action: 'list' } })).toBeUndefined()
    for (const blockedAction of ['create', 'switch', 'leave', 'remove']) {
      expect(workerB.admit({ id: `5-${blockedAction}`, name: 'scoped_op', args: { action: blockedAction } })).toContain('仅允许 scoped_op(action: "list")')
    }
    expect(workerB.admit({ id: '5-missing', name: 'scoped_op', args: {} })).toContain('仅允许 scoped_op(action: "list")')

    store.collaboration.postMessage({ collabId: 'coord', sender: 'coordinator', content: '记录一次状态', at: 12 })
    expect(await workerB.consume()).toBe(false)
    store.collaboration.postMessage({ collabId: 'coord', sender: 'coordinator', content: '@verifier 检查 t1', at: 13 })
    expect(await workerB.consume()).toBe(true)
    expect(changes).toBe(1)

    store.collaboration.updateMemberState('w-ver', { state: 'stopped', at: 14, lastError: 'stopped' })
    expect(workerB.admit()).toContain('已停止')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent(spawn) 创建 worktree 后 assertNotStopped 或 registerWorker 抛错时回滚新建 worktree', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'magic-spawn-rb-'))
  const store = createRecordsStore({ dataDir: dir, workspace: ['/w'] })
  try {
    store.collaboration.ensureCoordinator({ collabId: 'coord', sessionId: 'coord', at: 1 })
    const rolledBack: { session: string; primaryRoot: string; target: string }[] = []
    let stopping = false
    let seq = 0

    const actions = createCollaborationActions({
      now: () => ++seq,
      records: store.collaboration,
      loadConfig: async () => undefined,
      newSession: async () => `w-rb-${++seq}`,
      resolveModel: async () => ({
        choice: 'cantrip',
        protocol: 'chat-completions',
        endpoint: 'https://models.example/v1',
        provider: 'controlled',
        model: 'm',
      }),
      primaryRootOf: () => '/w',
      createWorktree: async ({ session }) => {
        if (session === 'w-rb-2') stopping = true
        return { ok: true, path: `/wt/${session}` }
      },
      removeWorktree: async (input) => {
        rolledBack.push(input)
      },
      isCollabStopping: () => stopping,
      start: () => undefined,
      wake: () => undefined,
      configure: async (_m, model) => model,
      stopMember: async () => undefined,
    })

    // 1. assertNotStopped 在 createWorktree 之后抛错 → 回滚
    await expect(actions.handle('coord', {
      domain: 'agent',
      action: 'spawn',
      name: 'rb-stop',
      brief: 'work',
      workspace: 'worktree',
    })).rejects.toThrow(/协作已停止/)
    expect(rolledBack).toEqual([{ session: 'w-rb-2', primaryRoot: '/w', target: '/wt/w-rb-2' }])

    // 2. registerWorker 抛错 → 同样回滚
    stopping = false
    const failingRecords = {
      ...store.collaboration,
      registerWorker: () => { throw new Error('db write failed') },
    }
    const failingActions = createCollaborationActions({
      now: () => ++seq,
      records: failingRecords,
      loadConfig: async () => undefined,
      newSession: async () => 'w-rb-reg',
      resolveModel: async () => ({
        choice: 'cantrip',
        protocol: 'chat-completions',
        endpoint: 'https://models.example/v1',
        provider: 'controlled',
        model: 'm',
      }),
      primaryRootOf: () => '/w',
      createWorktree: async ({ session }) => ({ ok: true, path: `/wt/${session}` }),
      removeWorktree: async (input) => {
        rolledBack.push(input)
      },
      start: () => undefined,
      wake: () => undefined,
      configure: async (_m, model) => model,
      stopMember: async () => undefined,
    })
    await expect(failingActions.handle('coord', {
      domain: 'agent',
      action: 'spawn',
      name: 'rb-reg',
      brief: 'work',
      workspace: 'worktree',
    })).rejects.toThrow('db write failed')
    expect(rolledBack.at(-1)).toEqual({ session: 'w-rb-reg', primaryRoot: '/w', target: '/wt/w-rb-reg' })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
