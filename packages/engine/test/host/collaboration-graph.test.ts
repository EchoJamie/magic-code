/**
 * 协作任务图（DAG 无环/唯一 ID/blocked/clear）、工作区与模型预检动作、Native 投影与宿主中断恢复。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AttentionItem, NativeWork, RunRow, WorkCoordinationRequest } from '@magic/protocol'
import {
  captureCollaborationNative,
  createCollaborationActions,
  createManagedCollaboration,
  createRecordsStore,
  createSessionManagement,
  mergeCollaborationNative,
  projectWorks,
} from '../../src/index.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { magicAt, removeDir, tempDir } from '../support/faux-stage.ts'

describe('board(tasks) 协作动作与权限归属', () => {
  function setupActions() {
    const dir = tempDir('magic-board-actions-')
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const records = store.collaboration
    const sessionId = 'origin'
    store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '管理轻量任务看板' }, at: 1 })
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'test',
      model: 'entry',
    }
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
      start: (member) => {
        started.push(member.sessionId)
      },
      wake: (target) => {
        woken.push(target)
      },
      configure: async (_member, next) => next,
      stopMember: async () => undefined,
      changed: () => undefined,
    })
    return {
      dir,
      store,
      records,
      sessionId,
      started,
      woken,
      actions,
      cleanup: () => {
        store.close()
        removeDir(dir)
      },
    }
  }

  test('tasks create/update/clear 强制协调者权属、唯一 ID 与 DAG 无环检验', async () => {
    const f = setupActions()
    try {
      const created = (await f.actions.handle(f.sessionId, {
        domain: 'board',
        action: 'tasks',
        op: 'create',
        tasks: [
          { id: 't1', title: '做 A', dependsOn: [] },
          { id: 't2', title: '做 B', dependsOn: ['t1'] },
        ],
      })) as { tasks: { id: string; status: string }[] }
      expect(created.tasks.map((t) => t.id)).toEqual(['t1', 't2'])

      await expect(
        f.actions.handle(f.sessionId, {
          domain: 'board',
          action: 'tasks',
          op: 'create',
          tasks: [{ id: 't1', title: '重复', dependsOn: [] }],
        }),
      ).rejects.toThrow('已存在')

      await expect(
        f.actions.handle(f.sessionId, {
          domain: 'board',
          action: 'tasks',
          op: 'update',
          task: { id: 't1', dependsOn: ['t2'] },
        }),
      ).rejects.toThrow('环')

      await f.actions.handle(f.sessionId, {
        domain: 'board',
        action: 'tasks',
        op: 'update',
        task: { id: 't1', status: 'done', note: '单测已绿' },
      })
      const read = (await f.actions.handle(f.sessionId, { domain: 'board', action: 'read' })) as {
        tasks: { id: string; status: string; note?: string }[]
      }
      expect(read.tasks.find((t) => t.id === 't1')).toMatchObject({ status: 'done', note: '单测已绿' })

      const cleared = (await f.actions.handle(f.sessionId, {
        domain: 'board',
        action: 'tasks',
        op: 'clear',
      })) as { tasks: unknown[] }
      expect(cleared.tasks).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('worker 禁止调用 board(tasks) 与 agent(*)，可使用 board(post/read) 并唤醒 coordinator', async () => {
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

      await expect(
        f.actions.handle(worker.sessionId, {
          domain: 'board',
          action: 'tasks',
          op: 'create',
          tasks: [{ id: 'x', title: '越权任务', dependsOn: [] }],
        }),
      ).rejects.toThrow('协调者')
      await expect(f.actions.handle(worker.sessionId, { domain: 'agent', action: 'status' })).rejects.toThrow('协调者')

      const read = (await f.actions.handle(worker.sessionId, { domain: 'board', action: 'read' })) as {
        messages: { seq: number; sender: string }[]
      }
      expect(read.messages).toHaveLength(1)
      expect(read.messages[0]?.seq).toBe(1)

      const posted = (await f.actions.handle(worker.sessionId, {
        domain: 'board',
        action: 'post',
        content: '@coordinator [done] #1 实现已完成',
      })) as { message: { seq: number; mentions: string[] }; woken: string[] }
      expect(posted.message.seq).toBe(2)
      expect(posted.message.mentions).toEqual(['coordinator'])
      expect(posted.woken).toEqual(['coordinator'])
      expect(f.woken).toContain(f.sessionId)
    } finally {
      f.cleanup()
    }
  })

  test('首次派生模型预检失败不登记 worker；修正后 spawn 只登记一次且校验代号长度', async () => {
    const dir = tempDir('magic-collaboration-actions-')
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const records = store.collaboration
    const sessionId = 'origin'
    store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '检查同一份工作' }, at: 1 })
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'test',
      model: 'entry',
    }
    let available = false
    const starts: string[] = []
    let seq = 0
    const actions = createCollaborationActions({
      records,
      now: Date.now,
      loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
      newSession: async () => `worker-session-${++seq}`,
      primaryRootOf: () => dir,
      resolveModel: async () => {
        if (!available) throw new Error('所选模型不可用')
        return model
      },
      start: async (member) => {
        starts.push(member.sessionId)
      },
      wake: () => undefined,
      configure: async (_member, next) => next,
      stopMember: async () => undefined,
      changed: () => undefined,
    })
    const request: WorkCoordinationRequest = {
      domain: 'agent',
      action: 'spawn',
      name: 'checker',
      brief: '独立检查已交代的工作并 @coordinator 回报',
    }
    try {
      await expect(actions.handle(sessionId, request)).rejects.toThrow('所选模型不可用')
      expect(records.getMember(sessionId, 'checker')).toBeUndefined()
      expect(starts).toEqual([])

      available = true
      expect(await actions.handle(sessionId, request)).toBeDefined()
      await expect(actions.handle(sessionId, request)).rejects.toThrow('已存在')
      const collaboration = records.collabForSession(sessionId)!
      expect(records.listMembers(collaboration.collabId)).toHaveLength(2)
      expect(records.readMessages(collaboration.collabId)).toHaveLength(1)
      expect(records.readMessages(collaboration.collabId)[0]?.mentions).toContain('checker')
      expect(starts).toHaveLength(1)

      await expect(
        actions.handle(sessionId, { domain: 'agent', action: 'spawn', name: 'a'.repeat(32), brief: '边界 32 位代号测试' }),
      ).resolves.toBeDefined()
      await expect(
        actions.handle(sessionId, { domain: 'agent', action: 'spawn', name: 'a'.repeat(33), brief: '超长 33 位代号测试' }),
      ).rejects.toThrow('1-32')
    } finally {
      store.close()
      removeDir(dir)
    }
  })
})

describe('Board 协同、worktree 隔离保留、原位模型切换与 /goal 正交组合', () => {
  test('taskId 绑定的 worktree 生命周期、in-place 切模型、stop 保留 worktree 与整组归档', async () => {
    const dir = tempDir('magic-board-tasks-')
    const directStore = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const r = directStore.collaboration
    try {
      directStore.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '任务测试' }, at: 1 })
      const coord = r.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', at: 1 })
      r.mutateTasks(
        coord.collabId,
        {
          op: 'create',
          tasks: [
            { id: 'a', title: '做 A', dependsOn: [] },
            { id: 'b', title: '做 B', dependsOn: ['a'] },
            { id: 'c', title: '做 C', dependsOn: ['a', 'b'] },
          ],
        },
        2,
      )
      expect(() => r.mutateTasks(coord.collabId, { op: 'create', tasks: [{ id: 'a', title: 'dup', dependsOn: [] }] }, 3)).toThrow(
        '已存在',
      )
      expect(() => r.mutateTasks(coord.collabId, { op: 'update', task: { id: 'a', dependsOn: ['c'] } }, 3)).toThrow('环')
      const w = r.registerWorker({ collabId: coord.collabId, name: 'impl-b', sessionId: 's-b', taskId: 'b', at: 4 })
      expect(w.taskId).toBe('b')
      expect(r.listTasks(coord.collabId).find((t) => t.id === 'b')).toMatchObject({ owner: 'impl-b', status: 'in_progress' })
      r.mutateTasks(coord.collabId, { op: 'clear' }, 5)
      expect(r.listTasks(coord.collabId)).toEqual([])
      expect(r.getMember(coord.collabId, 'impl-b')?.taskId).toBeUndefined()
    } finally {
      directStore.close()
      removeDir(dir)
    }

    const hostDir = tempDir('magic-board-host-')
    const magic = magicAt(hostDir)
    const wtDir = join(hostDir, 'wt-impl')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(wtDir, { recursive: true })
    writeFileSync(
      join(magic.base, 'config.json'),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [hostDir],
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
      }),
    )
    const store = createRecordsStore({ dataDir: magic.base, workspace: [hostDir] })
    const records = store.collaboration
    const originSession = 'origin'
    let ts = 100
    store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '按看板协作' }, at: ++ts })
    const entryModel = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'controlled',
      model: 'entry-model',
    }
    records.ensureCoordinator({ collabId: originSession, sessionId: originSession, model: entryModel, at: ++ts })

    const started: string[] = []
    const woken: string[] = []
    const configured: { session: string; model: string }[] = []
    const stoppedExecutors: string[] = []
    const managed = createManagedCollaboration({
      store,
      loadConfig: async () => JSON.parse(readFileSync(join(magic.base, 'config.json'), 'utf8')),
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
      primaryRootOf: () => hostDir,
      createWorktree: async () => ({ ok: true, path: wtDir }),
      memberRun: () => undefined,
      accepting: () => true,
      now: () => ++ts,
      start: (member) => {
        started.push(member.sessionId)
      },
      wake: (session) => {
        woken.push(session)
      },
      input: () => undefined,
      configureExecutor: async (session, model) => {
        configured.push({ session, model: model.model })
        return model
      },
      stopExecutor: async (session) => {
        stoppedExecutors.push(session)
      },
      notify: () => undefined,
      changed: () => undefined,
    })

    try {
      await managed.request(originSession, {
        domain: 'board',
        action: 'tasks',
        op: 'create',
        tasks: [
          { id: 't1', title: '实现核心逻辑', dependsOn: [] },
          { id: 't2', title: '独立核验', dependsOn: ['t1'] },
        ],
      })
      store.goal.setGoal(originSession, { text: '保持测试全绿', setAt: ++ts })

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
      expect(store.goal.getGoal(impl.sessionId)).toBeNull()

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

      await managed.request(impl.sessionId, { domain: 'board', action: 'post', content: '@coordinator [done] t1 已完成' })
      expect(woken).toContain(originSession)

      await managed.request(originSession, { domain: 'board', action: 'tasks', op: 'update', task: { id: 't1', status: 'done' } })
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

      const mgmt = createSessionManagement({
        store,
        now: () => ++ts,
        liveOf: () => undefined,
        lastRuns: new Map(),
        accepting: () => true,
        terminalOpen: () => false,
        hooks: createEngineHooks(),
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
      removeDir(hostDir)
    }
  })
})

describe('协作 Native 投影与宿主中断恢复', () => {
  function fixture() {
    const dir = tempDir('magic-collaboration-native-')
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const records = store.collaboration
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'test',
      model: 'test',
    }
    store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '整项工作' }, at: 1 })
    const coordinator = records.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 2 })
    function spawn(
      sessionId: string,
      name: string,
      opts: { role?: string; readonly?: boolean; taskId?: string; workspaceMode?: 'inherit' | 'worktree'; worktreePath?: string } = {},
    ) {
      return records.registerWorker({ collabId: coordinator.collabId, name, sessionId, model, ...opts, at: 4 })
    }
    return {
      dir,
      store,
      records,
      coordinator,
      spawn,
      snapshot: (...extra: string[]) => captureCollaborationNative(records, ['origin', ...extra]),
      close() {
        store.close()
        removeDir(dir)
      },
    }
  }

  function work(session: string, patch: Partial<NativeWork> = {}): NativeWork {
    return {
      background: 0,
      session,
      title: session === 'origin' ? '整项工作' : '独立工作',
      workspace: ['/root'],
      state: 'idle',
      since: 10,
      gen: null,
      affected: false,
      archived: false,
      canArchive: false,
      terminalOpen: false,
      ...patch,
    }
  }

  function notice(session: string, patch: Partial<AttentionItem> = {}): AttentionItem {
    return {
      id: `notice:${session}`,
      session,
      kind: 'needs-you',
      at: 20,
      fact: 'event:42',
      unread: true,
      deliveredTo: [],
      detail: '批准执行测试',
      ...patch,
    }
  }

  let f: ReturnType<typeof fixture>
  beforeEach(() => {
    f = fixture()
  })
  afterEach(() => {
    f.close()
  })

  test('根与成员合项投影、board.tasks/messages、lastError 纯洁性与后台去重求和', async () => {
    const child = f.spawn('member-session-secret', 'impl-a')
    const another = f.spawn('review-session-secret', 'verifier', { readonly: true })
    f.records.updateMemberState(another.sessionId, { state: 'waiting', at: 5 })
    const snapshot = f.snapshot('ordinary')
    expect(snapshot.sessions).toEqual(['origin', 'ordinary', child.sessionId, another.sessionId])
    expect(snapshot.groups).toHaveLength(1)
    expect(snapshot.groups[0]?.members).toHaveLength(3)

    const plain = work('ordinary', { state: 'running', affected: true })
    const rows = mergeCollaborationNative(
      [
        work(child.sessionId, { state: 'running', action: '运行测试', affected: true, gen: 99, since: 12 }),
        plain,
        work('origin', { gen: 7 }),
        work(another.sessionId),
      ],
      snapshot,
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      session: 'origin',
      state: 'running',
      action: '运行测试',
      affected: true,
      gen: 7,
      since: 12,
      board: { collabId: 'origin', tasks: [], messages: [] },
    })
    expect(rows[1]).toBe(plain)

    f.records.mutateTasks(
      'origin',
      {
        op: 'create',
        tasks: [
          { id: 't1', title: '接口拆分', dependsOn: [] },
          { id: 't2', title: '联调核验', dependsOn: ['t1'] },
        ],
      },
      5,
    )
    const workerA = f.spawn('child', 'worker-a', {
      role: 'verifier',
      taskId: 't1',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/wt-a',
    })
    f.records.postMessage({ collabId: 'origin', sender: 'coordinator', content: '@worker-a 开始 t1', at: 6 })
    f.records.updateMemberState(workerA.sessionId, { state: 'stopped', lastError: 'quota exceeded', at: 9 })
    const merged = mergeCollaborationNative([work('origin'), work('child', { state: 'stopped' })], f.snapshot())[0]!
    expect(merged.board?.tasks).toEqual([
      { id: 't1', title: '接口拆分', status: 'in_progress', dependsOn: [], owner: 'worker-a', blocked: false },
      { id: 't2', title: '联调核验', status: 'pending', dependsOn: ['t1'], blocked: true },
    ])
    expect(merged.board?.messages).toEqual([
      { seq: 1, sender: 'coordinator', content: '@worker-a 开始 t1', mentions: ['worker-a'], createdAt: 6 },
    ])
    expect(merged.members?.find((m) => m.name === 'worker-a')).toMatchObject({
      role: 'verifier',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/wt-a',
      taskId: 't1',
      model: 'cantrip: test/test',
      lastError: 'quota exceeded',
    })

    const current = notice('origin', { id: 'root-item', source: { session: child.sessionId, event: 42 }, detail: '批准执行测试' })
    const withNotice = mergeCollaborationNative(
      [work('origin', { currentNotice: current, state: 'running', affected: true }), work(child.sessionId, { state: 'idle' })],
      f.snapshot(),
    )[0]!
    expect(withNotice.currentNotice).toEqual(current)

    f.store.serviceFor('ordinary').appendEntry({ kind: 'user', content: { text: '普通工作' }, at: 1 })
    expect(captureCollaborationNative(f.records, ['ordinary']).groups).toEqual([])
    const ord = work('ordinary')
    expect(mergeCollaborationNative([ord], captureCollaborationNative(f.records, ['ordinary']))[0]).toBe(ord)

    const bgSnap = f.snapshot(child.sessionId, another.sessionId)
    const bgRows = [work('origin', { background: 1 }), work(child.sessionId, { background: 2 }), work(another.sessionId, { background: 3 })]
    expect(mergeCollaborationNative([...bgRows, bgRows[1]!], bgSnap)[0]?.background).toBe(6)
    expect(mergeCollaborationNative([bgRows[0]!, { ...bgRows[1]!, background: undefined }, bgRows[2]!], bgSnap)[0]?.background).toBeUndefined()
  })

  test('只有成员目录行时补出根工作并保留快照；异步投影期新增成员不影响当轮视图', async () => {
    f.spawn('child', 'impl')
    const snapshot = captureCollaborationNative(f.records, ['child'])
    const result = mergeCollaborationNative(
      [work('child', { gen: 999, title: '成员局部标题', state: 'running', affected: true })],
      snapshot,
    )
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ session: 'origin', gen: null, state: 'running', affected: true })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const delayedStore = { ...f.store, async listSessions() { await gate; return f.store.listSessions() } }
    const runs: readonly RunRow[] = [
      { session: 'origin', state: 'idle', since: 6, startedAt: 1, workspace: [f.dir], holds: true },
      { session: 'child', state: 'running', action: '旧轮测试', since: 8, startedAt: 2, workspace: [f.dir], holds: true },
    ]
    const pending = projectWorks(delayedStore, runs, () => 7)
    f.spawn('late-child', 'late-worker')
    release()
    const rows = mergeCollaborationNative(await pending, snapshot)
    expect(rows[0]).toMatchObject({ session: 'origin', state: 'running', action: '旧轮测试', affected: true, gen: 7 })
    expect(rows[0]?.members).toHaveLength(2)
  })

  for (const hadAssistant of [false, true]) {
    test(`宿主恢复（${hadAssistant ? '已有半成品输出' : '尚未产出生效正文'}）：中断成员落 stopped 与 lastError 且不污染看板`, async () => {
      const dir = tempDir('magic-worker-recovery-')
      const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
      const r = store.collaboration
      const model = {
        protocol: 'chat-completions' as const,
        endpoint: 'https://models.example/v1',
        choice: 'arcane' as const,
        provider: 'controlled',
        model: 'test',
        reasoning: { mode: 'default' as const },
      }
      store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '原工作' }, at: 1 })
      const root = r.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
      const scout = r.registerWorker({ collabId: root.collabId, name: 'scout', sessionId: 'scout-sess', readonly: true, model, at: 1 })
      r.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@scout 请查证问题', at: 1 })
      const rec = store.serviceFor(scout.sessionId)
      if (hadAssistant) {
        const entry = rec.appendEntry({ kind: 'assistant', content: { text: '半截内容' }, at: 2 })
        rec.appendEvent({ kind: 'message.assistant', data: { entry }, id: rec.nextId(), session: scout.sessionId, turn: 1, at: 2 })
      }
      let starts = 0
      let wakes = 0
      const host = createManagedCollaboration({
        store,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => model,
        primaryRootOf: () => dir,
        memberRun: () => undefined,
        accepting: () => true,
        now: Date.now,
        start: () => {
          starts++
        },
        wake: () => {
          wakes++
        },
        input: () => undefined,
        configureExecutor: async (_s, next) => next,
        stopExecutor: async () => undefined,
        notify: () => undefined,
        changed: () => undefined,
      })

      try {
        await host.recover()
        expect(starts).toBe(0)
        expect(wakes).toBe(0)
        const memberAfter = r.getMember(root.collabId, 'scout')!
        expect(memberAfter.state).toBe('stopped')
        expect(memberAfter.lastError).toBeDefined()
        expect(r.readMessages(root.collabId)).toHaveLength(1)
        await host.recover()
        expect(r.readMessages(root.collabId)).toHaveLength(1)

        const snapshot = captureCollaborationNative(r, ['origin', scout.sessionId])
        const merged = mergeCollaborationNative(await projectWorks(store, [], () => null), snapshot)
        expect(merged[0]?.members?.find((m) => m.name === 'scout')?.lastError).toBe(memberAfter.lastError)
      } finally {
        host.shutdown('测试结束')
        store.close()
        removeDir(dir)
      }
    })
  }

  test('ensureActor 与 agent(spawn) 遵循 spawn.model > role.model > 协调者当前活模型 > defaultTier > spell 兜底，且协调者切模后自动刷新继承', async () => {
    const dir = tempDir('magic-collab-model-inherit-')
    const magic = magicAt(dir)
    mkdirSync(magic.base, { recursive: true })
    const providers = {
      p: { protocol: 'chat-completions' as const, baseURL: 'https://models.example/v1', apiKey: 'test-key' },
    }
    const config = {
      providers,
      models: {
        cantrip: { provider: 'p', model: 'm-cantrip' },
        spell: { provider: 'p', model: 'm-spell' },
        arcane: { provider: 'p', model: 'm-arcane' },
      },
      agentRoles: {
        reviewer: {
          name: '审查者',
          instructions: '审查代码',
          model: { choice: 'cantrip' as const },
        },
      },
    }
    writeFileSync(join(magic.base, 'config.json'), JSON.stringify(config))
    const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
    const { resolveManagedModel } = await import('../../src/state/agent-models.ts')
    let liveCoordinatorModel: import('@magic/protocol').AgentModelConfig | undefined = {
      protocol: 'chat-completions',
      endpoint: 'https://models.example/v1',
      choice: 'arcane',
      provider: 'p',
      model: 'm-arcane',
    }
    let seq = 0
    const actions = createCollaborationActions({
      records: store.collaboration,
      now: Date.now,
      loadConfig: async () => config,
      newSession: async () => `w-sess-${++seq}`,
      currentSessionModel: () => liveCoordinatorModel,
      resolveModel: async ({ defaults, roleName, config: modelReq }) =>
        resolveManagedModel({
          magic,
          environment: {},
          ...(defaults === undefined ? {} : { defaults }),
          ...(roleName === undefined ? {} : { role: roleName }),
          ...(modelReq === undefined ? {} : { model: modelReq }),
        }),
      start: () => undefined,
      wake: () => undefined,
      configure: async (_m, next) => next,
      stopMember: async () => undefined,
    })
    try {
      store.createSession('coord', 1)
      // 1. 首次 spawn 省略 model → ensureActor 读取主会话活模型 (arcane)，worker 继承 arcane
      await actions.handle('coord', { domain: 'agent', action: 'spawn', name: 'w-inherit', brief: '继承协调者当前模型' })
      expect(store.collaboration.getMember('coord', 'coordinator')?.model).toMatchObject({ choice: 'arcane', model: 'm-arcane' })
      expect(store.collaboration.getMember('coord', 'w-inherit')?.model).toMatchObject({ choice: 'arcane', model: 'm-arcane' })

      // 2. 传入 role 且省略 spawn.model → role.model (cantrip) 优先于协调者活模型 (arcane)
      await actions.handle('coord', { domain: 'agent', action: 'spawn', name: 'w-role', role: 'reviewer', brief: '按角色模型' })
      expect(store.collaboration.getMember('coord', 'w-role')?.model).toMatchObject({ choice: 'cantrip', model: 'm-cantrip' })

      // 3. 同时传 role 与显式 spawn.model → spawn.model (spell) 优先于 role.model (cantrip)
      await actions.handle('coord', { domain: 'agent', action: 'spawn', name: 'w-explicit', role: 'reviewer', model: { choice: 'spell' }, brief: '显式覆盖角色' })
      expect(store.collaboration.getMember('coord', 'w-explicit')?.model).toMatchObject({ choice: 'spell', model: 'm-spell' })

      // 4. 协调者后续切到 spell 后再次 spawn 省略 model → 自动刷新 coordinator 记录并让新 worker 继承 spell
      liveCoordinatorModel = {
        protocol: 'chat-completions',
        endpoint: 'https://models.example/v1',
        choice: 'spell',
        provider: 'p',
        model: 'm-spell',
      }
      await actions.handle('coord', { domain: 'agent', action: 'spawn', name: 'w-after-switch', brief: '切模后再派生' })
      expect(store.collaboration.getMember('coord', 'coordinator')?.model).toMatchObject({ choice: 'spell', model: 'm-spell' })
      expect(store.collaboration.getMember('coord', 'w-after-switch')?.model).toMatchObject({ choice: 'spell', model: 'm-spell' })
    } finally {
      store.close()
      removeDir(dir)
    }
  })
})
