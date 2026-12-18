import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AttentionItem, NativeWork, RunRow } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { captureCollaborationNative, mergeCollaborationNative, projectWorks } from '@magic/engine'
import { removeDir, tempDir } from './tmp.ts'

function fixture() {
  const dir = tempDir('magic-collaboration-native-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '整项工作' }, at: 1 })
  const coordinator = records.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 2 })
  function spawn(sessionId: string, name: string, opts: { role?: string; readonly?: boolean; taskId?: string; workspaceMode?: 'inherit' | 'worktree'; worktreePath?: string } = {}) {
    return records.registerWorker({
      collabId: coordinator.collabId,
      name,
      sessionId,
      model,
      ...opts,
      at: 4,
    })
  }
  return {
    dir,
    store,
    records,
    coordinator,
    spawn,
    snapshot: (...extra: string[]) => captureCollaborationNative(records, ['origin', ...extra]),
    close() { store.close(); removeDir(dir) },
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

describe('协作 Native 整项工作与 Board 投影', () => {
  let f: ReturnType<typeof fixture>
  beforeEach(() => { f = fixture() })
  afterEach(() => { f.close() })

  test('根目录行和所有成员合为一项；入口 idle 不掩盖成员 running，不借成员 gen', () => {
    const child = f.spawn('member-session-secret', 'impl-a')
    const another = f.spawn('review-session-secret', 'verifier', { readonly: true })
    f.records.updateMemberState(another.sessionId, { state: 'waiting', at: 5 })
    const snapshot = f.snapshot('ordinary')
    expect(snapshot.sessions).toEqual(['origin', 'ordinary', child.sessionId, another.sessionId])
    expect(snapshot.groups).toHaveLength(1)
    expect(snapshot.groups[0]?.members).toHaveLength(3)

    const plain = work('ordinary', { state: 'running', affected: true })
    const rows = mergeCollaborationNative([
      work(child.sessionId, { state: 'running', action: '运行测试', affected: true, gen: 99, since: 12 }),
      plain,
      work('origin', { gen: 7 }),
      work(another.sessionId),
    ], snapshot)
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
    expect(rows[0]?.members).toEqual([
      expect.objectContaining({ session: 'origin', name: 'coordinator', collabState: 'working', state: 'running' }),
      expect.objectContaining({ session: child.sessionId, name: 'impl-a', state: 'running', collabState: 'working', action: '运行测试' }),
      expect.objectContaining({ session: another.sessionId, name: 'verifier', state: 'waiting', collabState: 'waiting', readonly: true }),
    ])
    expect(rows[1]).toBe(plain)
  })

  test('board.tasks 与 board.messages 真实进入 NativeWork.board，包含 blocked 计算与 @mentions', () => {
    f.records.mutateTasks('origin', {
      op: 'create',
      tasks: [
        { id: 't1', title: '接口拆分', dependsOn: [] },
        { id: 't2', title: '联调核验', dependsOn: ['t1'] },
      ],
    }, 5)
    f.spawn('child', 'worker-a', { role: 'verifier', taskId: 't1', workspaceMode: 'worktree', worktreePath: '/tmp/wt-a' })
    f.records.postMessage({ collabId: 'origin', sender: 'coordinator', content: '@worker-a 开始 t1', at: 6 })
    const merged = mergeCollaborationNative([work('origin'), work('child')], f.snapshot())[0]!
    expect(merged.board?.tasks).toEqual([
      { id: 't1', title: '接口拆分', status: 'in_progress', dependsOn: [], owner: 'worker-a', blocked: false },
      { id: 't2', title: '联调核验', status: 'pending', dependsOn: ['t1'], blocked: true },
    ])
    expect(merged.board?.messages).toEqual([
      { seq: 1, sender: 'coordinator', content: '@worker-a 开始 t1', mentions: ['worker-a'], createdAt: 6 },
    ])
    expect(merged.members?.find(m => m.name === 'worker-a')).toMatchObject({
      role: 'verifier',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/wt-a',
      taskId: 't1',
      model: 'cantrip: test/test',
    })
  })

  test('成员错误仅投影到 members[].lastError，保持 board.messages 纯洁', () => {
    const child = f.spawn('child', 'worker-err')
    f.records.updateMemberState(child.sessionId, { state: 'stopped', lastError: 'quota exceeded', at: 9 })
    const merged = mergeCollaborationNative([work('origin'), work('child', { state: 'stopped' })], f.snapshot())[0]!
    expect(merged.members?.find(m => m.name === 'worker-err')?.lastError).toBe('quota exceeded')
    expect(merged.board?.messages ?? []).toEqual([])
  })

  test('当前原因只由根持有，成员来源保留；普通未展开协作原样保留', () => {
    const child = f.spawn('member-session-secret', 'worker-a')
    const current = notice('origin', { id: 'root-item', source: { session: child.sessionId, event: 42 }, detail: '批准执行测试' })
    const rows = [
      work('origin', { currentNotice: current, state: 'running', affected: true }),
      work(child.sessionId, { state: 'idle', terminalOpen: true, action: '批准执行测试', affected: true }),
    ]
    const merged = mergeCollaborationNative(rows, f.snapshot())[0]!
    expect(merged.currentNotice).toEqual(current)
    expect(merged.currentNotice?.source?.session).toBe(child.sessionId)

    f.store.serviceFor('ordinary').appendEntry({ kind: 'user', content: { text: '普通工作' }, at: 1 })
    const ordinarySnap = captureCollaborationNative(f.records, ['ordinary'])
    expect(ordinarySnap.groups).toEqual([])
    const ordinary = work('ordinary')
    expect(mergeCollaborationNative([ordinary], ordinarySnap)[0]).toBe(ordinary)
  })

  test('只有成员目录行时补出根工作，根 gen 留空；异步读取保持原快照', async () => {
    f.spawn('child', 'impl')
    const snapshot = captureCollaborationNative(f.records, ['child'])
    const result = mergeCollaborationNative([work('child', { gen: 999, title: '成员局部标题', state: 'running', affected: true })], snapshot)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ session: 'origin', gen: null, state: 'running', affected: true })

    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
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
})

test('App 后台数按工作合并且同一成员不重复计数；任一未知时整体未知', () => {
  const f = fixture()
  try {
    f.spawn('member-a', 'w-a'); f.spawn('member-b', 'w-b')
    const snapshot = f.snapshot('member-a', 'member-b')
    const rows = [work('origin', { background: 1 }), work('member-a', { background: 2 }), work('member-b', { background: 3 })]
    expect(mergeCollaborationNative([...rows, rows[1]!], snapshot)[0]?.background).toBe(6)
    expect(mergeCollaborationNative([rows[0]!, { ...rows[1]!, background: undefined }, rows[2]!], snapshot)[0]?.background).toBeUndefined()
  } finally { f.close() }
})
