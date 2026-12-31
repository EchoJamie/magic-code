import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeWork, QuestionAnswer, ServiceIdentity, Wire } from '@magic/protocol'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import { createWorkingNotes } from '@magic/agent-core'
import { readMemory } from '../../src/host/memory.ts'
import { readNativeMemory } from '../../src/host/native-server.ts'
import { createRecordsStore, prepareRecordsDir } from '../../src/data/index.ts'
import { createNativeServer, enrichNativeWork, mergeCollaborationNative, captureCollaborationNative, type Link } from '../../src/index.ts'

const MODEL = { protocol: 'chat-completions' as const, endpoint: 'https://x/v1', choice: 'cantrip' as const, provider: 'p', model: 'm' }

function makeIdentity(base: string): ServiceIdentity {
  return {
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_VERSION,
    source: '/tmp/magic-engine',
    serviceInstance: 'srv-phase2-1',
    base,
  }
}

function makeTempStore(): { store: ReturnType<typeof createRecordsStore>; base: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'magic-native-gov-'))
  const base = join(dir, '.magic')
  prepareRecordsDir(base)
  const store = createRecordsStore({ dataDir: base, workspace: ['/tmp/ws'] })
  return {
    store,
    base,
    cleanup: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function fakeLink(): { sent: Wire[]; link: Link; trigger: (msg: Wire) => void } {
  const sent: Wire[] = []
  let onMsg: ((msg: Wire) => void) | undefined
  return {
    sent,
    trigger: msg => onMsg?.(msg),
    link: {
      send: msg => { sent.push(msg); return true },
      onMessage: fn => { onMsg = fn },
      onClose: () => {},
      close: () => {},
      get closed() { return false },
    },
  }
}

test('原生笔记只解析显式来源，终端引用目录仍按已受理范围列出记录', async () => {
  const { store, base, cleanup } = makeTempStore()
  try {
    const entry = store.serviceFor('origin').appendEntry({ kind: 'user', at: 1, content: { text: '原文' } })
    const { inputs } = store.serviceFor('current')
    inputs.accept({ ref: 'r', text: '@上次', refs: [{ kind: 'session', source: 'origin', through: entry, at: 0, marker: '@上次' }] }, 2)
    inputs.consume('r', 0, { kind: 'user', at: 3, content: { text: '@上次' } })
    const { directory } = createWorkingNotes(base, 'current')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'MEMORY.md'), '[原文](origin#' + entry + ') [越界](origin#' + (entry + 1) + ')')
    const native = await readNativeMemory({
      ...store,
      forWorkspace: workspace => ({
        ...store.forWorkspace(workspace),
        readEntriesBack() { throw new Error('不应预读引用会话') },
      }),
    }, { t: 'native.memory', request: 'open', session: 'current' })
    expect(native.error).toBeUndefined()
    expect(native.notes?.page?.links.map(link => link.kind)).toEqual(['source', 'unavailable'])
    const tui = await readMemory(store, 'current')
    expect(tui.references?.[0]?.sources).toEqual([{ session: 'origin', entry }])
  } finally { cleanup() }
})

test('enrichNativeWork 完整挂载 board / members / goal / plan / queuedInputs / pendingQuestion', async () => {
  const { store, cleanup } = makeTempStore()
  try {
    const root = 'sess-root'
    const workerSession = 'sess-w1'
    const svcRoot = store.serviceFor(root)
    svcRoot.appendEntry({ kind: 'user', content: { text: '开始工作' }, at: 100 })
    const planPayload = {
      goal: 'PlanGoal 独立文案',
      steps: [{ text: '步骤一', status: 'completed' as const }, { text: '步骤二', status: 'in_progress' as const }],
      notes: '注意边界',
    }
    const planEntry = svcRoot.appendEntry({
      kind: 'tool-result',
      content: { text: 'plan saved' },
      at: 110,
      payload: {
        ok: true,
        output: { text: 'plan saved' },
        plan: planPayload,
      },
    })
    store.writePlan(root, { entry: planEntry, plan: planPayload })
    svcRoot.inputs.accept({ ref: 'in-1', text: '排队一条', purpose: 'next' }, 120)

    store.goal.setGoal(root, { text: '/goal 外部监督目标', setAt: 105 })
    store.goal.appendVerdict(root, { at: 150, verdict: 'continue', reason: '仍有待完成任务' })

    store.collaboration.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 100 })
    store.collaboration.mutateTasks(root, {
      op: 'create',
      tasks: [
        { id: 't1', title: '改代码', owner: 'alice', status: 'in_progress' },
        { id: 't2', title: '独立验证', dependsOn: ['t1'], status: 'pending' },
      ],
    }, 105)
    store.collaboration.registerWorker({
      collabId: root,
      name: 'alice',
      sessionId: workerSession,
      role: 'implementer',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/ws-alice',
      model: MODEL,
      readonly: false,
      taskId: 't1',
      at: 115,
    })
    store.collaboration.postMessage({
      collabId: root,
      sender: 'coordinator',
      content: '@alice 请修改核心代码',
      at: 116,
    })
    store.collaboration.postMessage({
      collabId: root,
      sender: 'alice',
      content: '@coordinator [done] 已改完核心逻辑 #1',
      at: 135,
    })

    const worker = store.serviceFor(workerSession)
    worker.endTurn(worker.allocateTurn(115), 'completed', 120)
    worker.allocateTurn(130)
    const baseWork: NativeWork = {
      session: root, title: '主会话', workspace: ['/tmp/ws'], state: 'waiting', since: 100, gen: 1,
      affected: true, archived: false, canArchive: false, terminalOpen: false,
    }
    const snapshot = captureCollaborationNative(store.collaboration, [root])
    const merged = mergeCollaborationNative([baseWork], snapshot)[0]!
    const enriched = await enrichNativeWork(store, merged, {
      pendingQuestion: { kind: 'secret-auth', requestId: 'q-sudo', command: 'sudo ls' },
    })

    expect(enriched.goal?.text).toBe('/goal 外部监督目标')
    expect(enriched.goal?.status).toBe('active')
    expect(enriched.goal?.elapsedMs).toBe(0)
    expect(enriched.goal?.activeSince).toBe(105)
    expect(enriched.goal?.verdicts).toHaveLength(1)
    expect(enriched.plan?.goal).toBe('PlanGoal 独立文案')
    expect(enriched.plan?.steps).toHaveLength(2)
    expect(enriched.queuedInputs).toBe(1)
    expect(enriched.pendingQuestion).toEqual({ kind: 'secret-auth', requestId: 'q-sudo', command: 'sudo ls' })
    expect(merged.board?.diagram).toBeUndefined()
    expect(enriched.board?.diagram?.edges).toHaveLength(1)
    expect(enriched.board?.tasks).toHaveLength(2)
    expect(enriched.board?.tasks[1]?.blocked).toBe(true)
    expect(enriched.board?.messages).toHaveLength(2)
    expect(enriched.board?.messages[1]?.mentions).toEqual(['coordinator'])
    const alice = enriched.members?.find(m => m.name === 'alice')
    expect(alice?.role).toBe('implementer')
    expect(alice?.workspaceMode).toBe('worktree')
    expect(alice?.worktreePath).toBe('/tmp/ws-alice')
    expect(alice?.taskId).toBe('t1')
    expect(alice?.elapsedMs).toBe(5)
    expect(alice?.activeSince).toBe(130)
  } finally {
    cleanup()
  }
})

test('createNativeServer 秘文隔离：native.question.answer 不写日志不回显且精确转交处理器', async () => {
  const { store, base, cleanup } = makeTempStore()
  const logs: string[] = []
  const records: string[] = []
  const forwarded: QuestionAnswer[] = []
  const toggled: unknown[] = []
  const identity = makeIdentity(base)
  try {
    const server = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [],
      sessions: async () => ({ sessions: [] }),
      manage: item => ({ ...item, ok: true }),
      stop: () => {},
      record: (level, event, req) => records.push(`${level}:${event}:${req}`),
      log: msg => logs.push(msg),
      async answerQuestion(answer) {
        forwarded.push(answer)
        return { ok: true, note: '已提交认证' }
      },
      async toggleGoal(input) {
        toggled.push(input)
        return { ok: true, note: '已设定 /goal' }
      },
    })

    const { link, sent } = fakeLink()
    server.receive(link, {
      t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base,
    })
    await new Promise(r => setTimeout(r, 10))

    const secretSentinel = 'TOP_SECRET_SUDO_PW_987654'
    server.receive(link, {
      t: 'native.question.answer',
      request: 'req-sec-1',
      serviceInstance: identity.serviceInstance,
      answer: { kind: 'secret-auth', requestId: 'q-1', secret: secretSentinel },
    })
    await new Promise(r => setTimeout(r, 10))

    expect(forwarded).toEqual([{ kind: 'secret-auth', requestId: 'q-1', secret: secretSentinel }])
    const actionRes = sent.find(m => m.t === 'native.action.result' && m.request === 'req-sec-1')
    expect(actionRes).toEqual({
      t: 'native.action.result', request: 'req-sec-1', serviceInstance: identity.serviceInstance, ok: true, note: '已提交认证',
    })
    expect(JSON.stringify(logs)).not.toContain(secretSentinel)
    expect(JSON.stringify(records)).not.toContain(secretSentinel)
    expect(JSON.stringify(sent)).not.toContain(secretSentinel)

    server.receive(link, {
      t: 'native.goal.toggle', request: 'req-g-1', serviceInstance: identity.serviceInstance, session: 's1', action: 'set', text: '目标A',
    })
    await new Promise(r => setTimeout(r, 10))
    expect(toggled).toEqual([{ session: 's1', action: 'set', text: '目标A' }])
    server.close()
  } finally {
    cleanup()
  }
})

test('createNativeServer 落定后摘除 runtimeRequests，允许同 id 发起新请求而不永久堆积', async () => {
  const { store, base, cleanup } = makeTempStore()
  const identity = makeIdentity(base)
  let releaseFirst!: () => void
  let readCount = 0
  try {
    let notifyFirstStarted!: () => void
    const firstStarted = new Promise<void>(resolve => { notifyFirstStarted = resolve })
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })

    const server = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [],
      sessions: async () => ({ sessions: [] }),
      manage: item => ({ ...item, ok: true }),
      stop: () => {},
      runtime: {
        async read() {
          readCount++
          if (readCount === 1) {
            notifyFirstStarted()
            await firstGate
          }
          return { canChangeData: true, mcp: [] }
        },
      },
    })

    const { link, sent } = fakeLink()
    server.receive(link, {
      t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base,
    })
    await Promise.resolve()

    server.receive(link, { t: 'native.runtime.read', request: 'rt-1' })
    await firstStarted
    // 在途窗口内同 id 同签名重放不会二次触发 runtime.read()
    server.receive(link, { t: 'native.runtime.read', request: 'rt-1' })
    expect(readCount).toBe(1)

    releaseFirst()
    // 等待原请求落定与 finally 摘除
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // 落定后同名 id 可再次触发新读数（说明 runtimeRequests 已摘除）
    server.receive(link, { t: 'native.runtime.read', request: 'rt-1' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(readCount).toBe(2)
    expect(sent.filter(m => m.t === 'native.runtime.result' && m.request === 'rt-1')).toHaveLength(3)
    server.close()
  } finally {
    cleanup()
  }
})

test('createNativeServer changed() 在 flush 收尾微任务窗口内再次置脏时不丢推送', async () => {
  const { store, base, cleanup } = makeTempStore()
  const identity = makeIdentity(base)
  try {
    const revisions: number[] = []
    let welcomeSeen = false
    let title = '初始'
    let server!: ReturnType<typeof createNativeServer>

    server = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [{
        session: 's1', title, workspace: ['/tmp/ws'], state: 'running', since: 1, gen: 1,
        affected: true, archived: false, canArchive: false, terminalOpen: false,
      }],
      sessions: async () => ({ sessions: [] }),
      manage: item => ({ ...item, ok: true }),
      stop: () => {},
    })

    const localLink: Link = {
      send: msg => {
        if (msg.t === 'native.welcome') welcomeSeen = true
        if (msg.t === 'native.projection') {
          revisions.push(msg.projection.revision)
          if (revisions.length === 1) {
            title = '收尾窗口变更'
            // 排在 async IIFE resolve -> .catch() 与 .finally() 之间，精确命中收尾微任务窗口。
            queueMicrotask(() => server.changed('local-only'))
          }
        }
        return true
      },
      onMessage: () => {},
      onClose: () => {},
      close: () => {},
      get closed() { return false },
    }
    server.receive(localLink, {
      t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base,
    })
    for (let i = 0; i < 20 && !welcomeSeen; i++) await Promise.resolve()
    expect(welcomeSeen).toBe(true)

    title = '首次变更'
    server.changed('all')
    for (let i = 0; i < 40 && revisions.length < 2; i++) await Promise.resolve()

    expect(revisions).toHaveLength(2)
    expect(revisions[1]!).toBeGreaterThan(revisions[0]!)
    server.close()
  } finally {
    cleanup()
  }
})

test('createNativeServer 对未变更投影按作用域去重，并保留 real change 与显式 native.refresh', async () => {
  const { store, base, cleanup } = makeTempStore()
  const identity = makeIdentity(base)
  const drain = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  try {
    let workTitle = '进行中'
    let clusterListening = false
    const makeWork = (): NativeWork => ({
      session: 's1', title: workTitle, workspace: ['/tmp/ws'], state: 'running', since: 100, gen: 1,
      affected: true, archived: false, canArchive: false, terminalOpen: false,
    })
    const server = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [makeWork()],
      localWorks: async () => [makeWork()],
      cluster: () => ({ listen: { enabled: clusterListening, host: '127.0.0.1', port: 47471 }, listening: clusterListening, peers: [] }),
      sessions: async () => ({ sessions: [] }),
      manage: item => ({ ...item, ok: true }),
      stop: () => {},
    })

    const localA = fakeLink()
    const localB = fakeLink()
    const peer = fakeLink()
    server.receive(localA.link, {
      t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base,
    })
    server.acceptClusterObserver(peer.link)
    await drain()

    const welcomeA = localA.sent.find(m => m.t === 'native.welcome')
    const welcomePeer = peer.sent.find(m => m.t === 'native.welcome')
    expect(welcomeA).toBeDefined()
    expect(welcomePeer).toBeDefined()

    // 连续无变更 changed() 不推进 revision，也不推送重复 native.projection
    server.changed('all')
    server.changed('all')
    server.changed('local-only')
    await drain()
    expect(localA.sent.filter(m => m.t === 'native.projection')).toHaveLength(0)
    expect(peer.sent.filter(m => m.t === 'native.projection')).toHaveLength(0)

    // 仅 cluster 变化时：all 作用域收到新投影，local 作用域正文不变仍被去重
    clusterListening = true
    server.changed('all')
    await drain()
    const localAfterCluster = localA.sent.filter(m => m.t === 'native.projection')
    expect(localAfterCluster).toHaveLength(1)
    expect(localAfterCluster[0]!.t === 'native.projection' && localAfterCluster[0]!.projection.cluster?.listening).toBe(true)
    expect(peer.sent.filter(m => m.t === 'native.projection')).toHaveLength(0)

    // 真实工作变更同时推送两个作用域，并再次去重后续相同帧
    workTitle = '已更新'
    server.changed('all')
    server.changed('all')
    await drain()
    expect(localA.sent.filter(m => m.t === 'native.projection')).toHaveLength(2)
    expect(peer.sent.filter(m => m.t === 'native.projection')).toHaveLength(1)

    // 显式 native.refresh 在无变更时仍立即回复请求方，不广播打扰其他观察者
    server.receive(localB.link, {
      t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base,
    })
    await drain()
    const beforeRefreshA = localA.sent.filter(m => m.t === 'native.projection').length
    const beforeRefreshB = localB.sent.filter(m => m.t === 'native.projection').length
    server.receive(localB.link, { t: 'native.refresh' })
    await drain()
    expect(localB.sent.filter(m => m.t === 'native.projection')).toHaveLength(beforeRefreshB + 1)
    expect(localA.sent.filter(m => m.t === 'native.projection')).toHaveLength(beforeRefreshA)
    expect(peer.sent.filter(m => m.t === 'native.projection')).toHaveLength(1)

    server.close()
  } finally {
    cleanup()
  }
})
