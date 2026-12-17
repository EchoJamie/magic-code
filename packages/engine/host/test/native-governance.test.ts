import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Delegation, NativeWork, QuestionAnswer, ServiceIdentity, Wire, WorkNode } from '@magic/contracts'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/contracts'
import { createRecordsStore, prepareRecordsDir } from '@magic/data'
import { createNativeServer, deriveWorkNodeDisplayState, enrichNativeWork, type Link } from '@magic/host'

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

test('deriveWorkNodeDisplayState 严格按 6 态纯派生且不改变两态存储', () => {
  const nPassed: WorkNode = { nodeId: 'n0', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'pass', dependsOn: [], at: 1, passedAt: 2, instantiateSpec: { tools: ['read'] } }
  const nWaiting: WorkNode = { nodeId: 'n1', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'working', dependsOn: ['n0'], at: 1, assignee: { agentId: 'a1', agentSession: 's1', delegationId: 1 }, instantiateSpec: { tools: ['read'] } }
  const nPending: WorkNode = { nodeId: 'n2', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'working', dependsOn: ['n1'], at: 1, instantiateSpec: { tools: ['read'] } }
  const nReady: WorkNode = { nodeId: 'n3', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'working', dependsOn: ['n0'], at: 1, instantiateSpec: { tools: ['read'] } }
  const nRunning: WorkNode = { nodeId: 'n4', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'working', dependsOn: ['n0'], at: 1, assignee: { agentId: 'a4', agentSession: 's4', delegationId: 4 }, instantiateSpec: { tools: ['read'] } }
  const nRework: WorkNode = { nodeId: 'n5', collaborationId: 'c1', scope: 'a', expects: 'b', state: 'working', dependsOn: ['n0'], at: 1, assignee: { agentId: 'a5', agentSession: 's5', delegationId: 5 }, instantiateSpec: { tools: ['read'] } }
  const map = new Map([nPassed, nWaiting, nPending, nReady, nRunning, nRework].map(n => [n.nodeId, n]))
  const dWaiting = { delegationId: 1, state: 'delivered', deliveredAt: 5 } as Delegation
  const dRunning = { delegationId: 4, state: 'accepted' } as Delegation
  const dRework = { delegationId: 5, state: 'received', receivedAt: 9 } as Delegation

  expect(deriveWorkNodeDisplayState(nPassed, map, undefined, false)).toBe('passed')
  expect(deriveWorkNodeDisplayState(nWaiting, map, dWaiting, false)).toBe('awaiting-review')
  expect(deriveWorkNodeDisplayState(nPending, map, undefined, false)).toBe('pending')
  expect(deriveWorkNodeDisplayState(nReady, map, undefined, false)).toBe('ready')
  expect(deriveWorkNodeDisplayState(nRunning, map, dRunning, true)).toBe('running')
  expect(deriveWorkNodeDisplayState(nRework, map, dRework, false)).toBe('rework')
})

test('enrichNativeWork 完整挂载 workGraph / DeliveryVerification / usage / goal / plan / queuedInputs', async () => {
  const { store, cleanup } = makeTempStore()
  try {
    const root = 'sess-root'
    const workerSession = 'sess-w1'
    const svcRoot = store.serviceFor(root)
    const entry1 = svcRoot.appendEntry({ kind: 'user', content: { text: '开始工作' }, at: 100 })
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
    store.goal.appendVerdict(root, { at: 150, verdict: 'continue', reason: '仍有待完成节点' })

    const coord = store.collaboration.registerAgent({
      operationId: 'op-reg-coord', sessionId: root, name: '协调者', role: 'origin', model: MODEL, at: 100,
    })
    const collab = store.collaboration.openCollaboration(coord.agentId, {
      operationId: 'op-open-1', origin: { sessionId: root, entryId: entry1 }, at: 100,
    })
    store.workGraph.addNodes(collab.collaborationId, [
      { nodeId: 'n1', scope: '改代码', expects: '单测全绿', dependsOn: [], tools: ['read', 'edit'], verify: ['bun test'], readPaths: ['a'], writePaths: ['b'] },
    ])
    store.workGraph.authorize(collab.collaborationId, 110)

    const { agent: w1, delegation: deliv } = store.collaboration.spawn(coord.agentId, {
      operationId: 'op-spawn-w1',
      sessionId: workerSession,
      name: 'Worker-1',
      role: 'worker',
      model: MODEL,
      source: { sessionId: root, entryId: entry1 },
      authorization: [{ sessionId: root, entryId: entry1 }],
      scope: '改代码',
      body: [{ kind: 'text', text: '请修改核心代码' }],
      at: 115,
    })
    store.workGraph.bindNode('n1', w1.agentId, deliv.delegationId)
    store.collaboration.respondToDelegation(w1.agentId, {
      operationId: 'op-acc-1', delegationId: deliv.delegationId, response: 'accept', at: 120,
    })
    store.collaboration.deliver(w1.agentId, {
      operationId: 'op-deliv-1',
      delegationId: deliv.delegationId,
      body: [{ kind: 'text', text: JSON.stringify({ conclusion: '已改完核心逻辑', artifacts: ['src/core.ts'] }) }],
      at: 135,
    })
    store.workGraph.appendVerification({
      nodeId: 'n1', delegationId: deliv.delegationId, at: 140,
      satisfied: ['核心逻辑完成'], missing: ['待确认集成测试'], uncertain: [],
      commandChecks: [{ command: 'bun test', exitCode: 0, output: '5 pass' }],
    })
    store.serviceFor(workerSession).appendEvent({
      id: 1, turn: 1, at: 125, session: workerSession, kind: 'model.call.start', data: { turn: 1 } as never,
    })
    store.serviceFor(workerSession).appendEvent({
      id: 2, turn: 1, at: 128, session: workerSession, kind: 'model.usage',
      data: { inputTokens: 300, outputTokens: 120, totalTokens: 420, nodeId: 'n1' } as never,
    })

    const baseWork: NativeWork = {
      session: root, title: '主会话', workspace: ['/tmp/ws'], state: 'waiting', since: 100, gen: 1,
      affected: true, archived: false, canArchive: false, terminalOpen: false,
    }
    const enriched = await enrichNativeWork(store, baseWork, {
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
    expect(enriched.pendingDeliveries).toHaveLength(1)
    expect(enriched.pendingDeliveries?.[0]?.conclusion).toBe('已改完核心逻辑')
    expect(enriched.workGraph?.authorized).toBe(true)
    const node = enriched.workGraph?.nodes[0]
    expect(node?.displayState).toBe('awaiting-review')
    expect(node?.verification?.missing).toEqual(['待确认集成测试'])
    expect(node?.verification?.commandChecks?.[0]?.exitCode).toBe(0)
    expect(node?.usage?.calls).toBe(1)
    expect(node?.usage?.totalTokens).toBe(420)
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
  const resolved: unknown[] = []
  const identity = makeIdentity(base)
  try {
    const server = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [],
      sessions: async () => [],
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
      async resolveCollaboration(input) {
        resolved.push(input)
        return { ok: true, note: '已认收交付' }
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
    server.receive(link, {
      t: 'native.collaboration.resolve', request: 'req-c-1', serviceInstance: identity.serviceInstance, session: 's1', delegation: 7, action: 'receive',
    })
    await new Promise(r => setTimeout(r, 10))
    expect(toggled).toEqual([{ session: 's1', action: 'set', text: '目标A' }])
    expect(resolved).toEqual([{ session: 's1', delegation: 7, action: 'receive' }])
    server.close()
  } finally {
    cleanup()
  }
})
