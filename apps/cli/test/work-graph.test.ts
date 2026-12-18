import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { createRecordsStore } from '@magic/engine'
import { createManagedCollaboration, createSessionManagement } from '@magic/engine'
import { magicAt, removeDir, tempDir } from './tmp.ts'

test('board_tasks：无环检查、唯一 ID、blocked 派生与 clear 解绑成员 taskId', () => {
  const dir = tempDir('magic-board-tasks-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const r = store.collaboration
  try {
    store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '任务测试' }, at: 1 })
    const coord = r.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', at: 1 })
    r.mutateTasks(coord.collabId, {
      op: 'create',
      tasks: [
        { id: 'a', title: '做 A', dependsOn: [] },
        { id: 'b', title: '做 B', dependsOn: ['a'] },
        { id: 'c', title: '做 C', dependsOn: ['a', 'b'] },
      ],
    }, 2)
    expect(() => r.mutateTasks(coord.collabId, { op: 'create', tasks: [{ id: 'a', title: 'dup', dependsOn: [] }] }, 3)).toThrow('已存在')
    expect(() => r.mutateTasks(coord.collabId, { op: 'update', task: { id: 'a', dependsOn: ['c'] } }, 3)).toThrow('环')

    const w = r.registerWorker({ collabId: coord.collabId, name: 'impl-b', sessionId: 's-b', taskId: 'b', at: 4 })
    expect(w.taskId).toBe('b')
    expect(r.listTasks(coord.collabId).find(t => t.id === 'b')).toMatchObject({ owner: 'impl-b', status: 'in_progress' })

    r.mutateTasks(coord.collabId, { op: 'clear' }, 5)
    expect(r.listTasks(coord.collabId)).toEqual([])
    expect(r.getMember(coord.collabId, 'impl-b')?.taskId).toBeUndefined()
  } finally { store.close(); removeDir(dir) }
})

test('Board 协同、worktree 隔离保留、in-place model 切换与 /goal 正交组合', async () => {
  const dir = tempDir('magic-board-host-')
  const magic = magicAt(dir)
  const wtDir = join(dir, 'wt-impl')
  mkdirSync(magic.base, { recursive: true })
  mkdirSync(wtDir, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: {
      default: { provider: 'controlled', model: 'entry-model' },
      cantrip: { provider: 'controlled', model: 'entry-model' },
      spell: { provider: 'controlled', model: 'spell-model' },
      arcane: { provider: 'controlled', model: 'arcane-model' },
    },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
    agentRoles: {
      verifier: { name: '独立核验', instructions: '只读核验结果', tools: ['read', 'grep'] },
    },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin'
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '按看板协作' }, at: ++ts })
  const entryModel = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  records.ensureCoordinator({ collabId: originSession, sessionId: originSession, model: entryModel, at: ++ts })

  const started: string[] = []
  const woken: string[] = []
  const configured: { session: string; model: string }[] = []
  const stoppedExecutors: string[] = []
  const managed = createManagedCollaboration({
    store,
    loadConfig: async () => JSON.parse(require('node:fs').readFileSync(join(magic.base, 'config.json'), 'utf8')),
    newSession: async () => `w-${++ts}`,
    resolveModel: async ({ defaults, roleName, config }) => {
      const choice = config?.choice ?? (roleName === 'verifier' ? 'arcane' : defaults?.choice ?? 'cantrip')
      return {
        protocol: 'chat-completions' as const,
        endpoint: 'https://models.example/v1',
        choice,
        provider: 'controlled',
        model: choice === 'arcane' ? 'arcane-model' : choice === 'spell' ? 'spell-model' : 'entry-model',
      }
    },
    primaryRootOf: () => dir,
    createWorktree: async () => ({ ok: true, path: wtDir }),
    memberRun: () => undefined,
    accepting: () => true,
    now: () => ++ts,
    start: member => { started.push(member.sessionId) },
    wake: session => { woken.push(session) },
    input: () => undefined,
    configureExecutor: async (session, model) => { configured.push({ session, model: model.model }); return model },
    stopExecutor: async session => { stoppedExecutors.push(session) },
    notify: () => undefined,
    changed: () => undefined,
  })

  try {
    // 1. 建任务看板
    await managed.request(originSession, {
      domain: 'board',
      action: 'tasks',
      op: 'create',
      tasks: [
        { id: 't1', title: '实现核心逻辑', dependsOn: [] },
        { id: 't2', title: '独立核验', dependsOn: ['t1'] },
      ],
    })

    // 2. 设置独立 /goal，不混入 worker 上下文
    store.goal.setGoal(originSession, { text: '保持测试全绿', setAt: ++ts })

    // 3. spawn worktree worker 绑定 t1
    const spawnRes = await managed.request(originSession, {
      domain: 'agent',
      action: 'spawn',
      name: 'impl',
      workspace: 'worktree',
      taskId: 't1',
      brief: '在独立 worktree 中完成 t1',
    })
    expect(spawnRes.ok).toBe(true)
    const impl = records.getMember(originSession, 'impl')!
    expect(impl.workspaceMode).toBe('worktree')
    expect(impl.worktreePath).toBe(wtDir)
    expect(impl.taskId).toBe('t1')
    expect(started).toEqual([impl.sessionId])

    // 4. /goal 不注入 worker 上下文
    expect(store.goal.getGoal(impl.sessionId)).toBeNull()

    // 5. worker 进入 waiting，协调者原位升级 model 为 arcane，上下文保留
    await managed.settled(impl.sessionId)
    expect(records.getMember(originSession, 'impl')?.state).toBe('waiting')
    const sw = await managed.request(originSession, {
      domain: 'agent',
      action: 'model',
      name: 'impl',
      model: { choice: 'arcane' },
    })
    expect(sw.ok).toBe(true)
    expect(records.getMember(originSession, 'impl')?.model?.choice).toBe('arcane')
    expect(configured).toEqual([{ session: impl.sessionId, model: 'arcane-model' }])

    // 6. worker @coordinator [done] 发帖唤醒协调者
    await managed.request(impl.sessionId, {
      domain: 'board',
      action: 'post',
      content: '@coordinator [done] t1 已完成',
    })
    expect(woken).toContain(originSession)

    // 7. spawn readonly verifier 复用 agentRoles，更新 t1=done 后启动 t2
    await managed.request(originSession, {
      domain: 'board',
      action: 'tasks',
      op: 'update',
      task: { id: 't1', status: 'done' },
    })
    const verifyRes = await managed.request(originSession, {
      domain: 'agent',
      action: 'spawn',
      name: 'check',
      role: 'verifier',
      readonly: true,
      taskId: 't2',
      brief: '核验 t1 产出',
    })
    expect(verifyRes.ok).toBe(true)
    const checker = records.getMember(originSession, 'check')!
    expect(checker.readonly).toBe(true)
    expect(checker.role).toBe('verifier')

    // 8. 成员仍在 working 时阻塞整组归档；stop 后不隐式删 worktree 且放行归档
    const mgmt = createSessionManagement({
      store,
      now: () => ++ts,
      liveOf: () => undefined,
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      onArchived: () => undefined,
      changed: () => undefined,
    })
    expect(mgmt.manageSession({ session: impl.sessionId, action: 'archive' }).ok).toBe(false)

    const stopRes = await managed.request(originSession, { domain: 'agent', action: 'stop' })
    expect(stopRes.ok).toBe(true)
    expect(existsSync(wtDir)).toBe(true)
    expect(stoppedExecutors).toContain(impl.sessionId)
    expect(stoppedExecutors).toContain(checker.sessionId)

    records.consumeBoard(originSession, { at: ++ts })
    records.updateMemberState(originSession, { state: 'waiting', at: ++ts })
    expect(mgmt.manageSession({ session: originSession, action: 'archive' })).toMatchObject({ ok: true, archived: true })
    expect(store.isSessionArchived(impl.sessionId)).toBe(true)
    expect(store.isSessionArchived(checker.sessionId)).toBe(true)
  } finally {
    managed.shutdown('测试结束')
    store.close()
    removeDir(dir)
  }
})
