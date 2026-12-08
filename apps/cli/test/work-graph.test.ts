import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import type { SessionId } from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import { createManagedCollaboration, createSessionManagement } from '@magic/host'
import { magicAt, removeDir, tempDir } from './tmp.ts'

/**
 * **A1（图数据层）**——WorkNode 持久面的 CRUD、就绪计算、重开语义与
 * 开工确认闸的派生事实（图后无真实用户回话 → 闸关）。
 */
test('work-graph：就绪计算（working ∧ 上游全 pass ∧ 未绑定）；重开不级联；allPassed', () => {
  const dir = tempDir('magic-work-graph-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const graph = store.workGraph
  try {
    graph.addNodes('c1', [
      { nodeId: 'a', scope: '做 A', expects: 'A 完成', dependsOn: [], tools: [] },
      { nodeId: 'b', scope: '做 B', expects: 'B 完成', dependsOn: ['a'], tools: [] },
      { nodeId: 'c', scope: '做 C', expects: 'C 完成', dependsOn: ['a', 'b'], tools: [] },
    ])
    // 初始：只有 a 就绪（无上游）
    expect(graph.readyNodes('c1').map(n => n.nodeId)).toEqual(['a'])
    // a pass → b 就绪；绑定的节点不再重复就绪
    graph.flipPass('a')
    expect(graph.readyNodes('c1').map(n => n.nodeId)).toEqual(['b'])
    graph.bindNode('b', 'agent-b', 7)
    expect(graph.readyNodes('c1')).toEqual([])
    // b pass → c 就绪（多上游：a pass ∧ b pass）
    graph.flipPass('b')
    expect(graph.readyNodes('c1').map(n => n.nodeId)).toEqual(['c'])
    expect(graph.allPassed('c1')).toBe(false)
    graph.flipPass('c')
    expect(graph.allPassed('c1')).toBe(true)
    // 重开 b：b 回 working，c **不级联**（仍是 pass）；重开后 b 可再次实例化判定
    graph.reopen('b')
    expect(graph.getNode('b')!.state).toBe('working')
    expect(graph.getNode('c')!.state).toBe('pass')
    expect(graph.allPassed('c1')).toBe(false)
    // 绑定查询（认收联动回查）
    expect(graph.nodeByDelegation('7')!.nodeId).toBe('b')
    expect(graph.nodeByDelegation('999')).toBeFalsy()
    // 开工确认闸的派生事实：最近图编辑时刻
    expect(graph.latestGraphAt('c1')).toBeGreaterThan(0)
    expect(graph.latestGraphAt('c2')).toBeUndefined()
  } finally { store.close(); removeDir(dir) }
})

test('work-graph：expects 是派发门票——空 expects 节点照样入库，闸由宿主侧拒（数据层不替宿主判）', () => {
  const dir = tempDir('magic-work-graph-expects-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const graph = store.workGraph
  try {
    graph.addNodes('c1', [{ nodeId: 'a', scope: 's', expects: '', dependsOn: [], tools: [] }])
    expect(graph.getNode('a')!.expects).toBe('')
    expect(graph.readyNodes('c1').map(n => n.nodeId)).toEqual(['a'])
    // 编辑补上 expects 后节点事实更新
    graph.editNode('a', { expects: '现在有了' })
    expect(graph.getNode('a')!.expects).toBe('现在有了')
  } finally { store.close(); removeDir(dir) }
})

test('work-graph：图级授权两态（isAuthorized / authorize / clearNodes）独立于节点编辑', () => {
  const dir = tempDir('magic-work-graph-auth-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const graph = store.workGraph
  try {
    graph.addNodes('c1', [{ nodeId: 'a', scope: 's', expects: 'e', dependsOn: [], tools: [] }])
    expect(graph.isAuthorized('c1')).toBe(false)
    graph.authorize('c1', 1234)
    expect(graph.isAuthorized('c1')).toBe(true)
    // 执行阶段内编辑工作节点不重置图级授权
    graph.editNode('a', { scope: 's2' })
    expect(graph.isAuthorized('c1')).toBe(true)
    graph.clearNodes('c1')
    expect(graph.listNodes('c1')).toEqual([])
    expect(graph.isAuthorized('c1')).toBe(false)
  } finally { store.close(); removeDir(dir) }
})

test('A2 · 上游 deliver 并经协调者认收（pass）后，自动实例化下游并直投真实上游交付包', async () => {
  const dir = tempDir('magic-work-graph-a2-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin'
  let ts = 100
  const originEntry = store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '按图跑任务' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  const coordinator = records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const started: { agentId: string; sessionId: string }[] = []
  const woken: string[] = []
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async agent => { started.push({ agentId: agent.agentId, sessionId: agent.sessionId }) },
    wake: session => { woken.push(session) },
    cancel: async () => undefined,
    input: (session, userInput) => { store.serviceFor(session).appendEntry({ kind: 'user', content: { text: userInput.text }, at: ++ts }) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })

  try {
    // 1. 协调者首次建图（不需先 spawn）
    const created = await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-a2',
      nodes: [
        { nodeId: 'n1', scope: '产出接口文档', expects: '输出接口文档', dependsOn: [], tools: ['read'] },
        { nodeId: 'n2', scope: '按接口实现逻辑', expects: '实现且测试通过', dependsOn: ['n1'], tools: ['read', 'write'] },
      ],
    })
    expect(created.ok).toBe(true)

    // 2. 普通用户聊天不会误触实例化；待确认判据命中；authorizeGraph 授权后立即实例化 n1
    const collab = records.collaborationForSession(originSession)!
    expect(collab.coordinatorId).toBe(coordinator.agentId)
    expect(managed.pendingGraphConfirm(originSession)?.nodes).toHaveLength(2)
    await managed.command(originSession, { type: 'collaboration.input', input: { text: '先聊聊别的，暂不开工' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(store.workGraph.getNode('n1')!.assignee).toBeUndefined()

    managed.authorizeGraph(collab.collaborationId)
    expect(managed.pendingGraphConfirm(originSession)).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 20))

    const n1 = store.workGraph.getNode('n1')!
    expect(n1.assignee).toBeDefined()
    expect(store.workGraph.getNode('n2')!.assignee).toBeUndefined()

    // 3. n1 worker 接受并 deliver 结构化交付包（conclusion + artifacts）
    const w1Session = n1.assignee!.agentSession
    const d1Id = n1.assignee!.delegationId!
    const acc = await managed.request(w1Session, { action: 'respond', operationId: 'acc-1', delegation: d1Id, response: 'accept' })
    expect(acc.ok).toBe(true)
    const deliv = await managed.request(w1Session, {
      action: 'deliver',
      operationId: 'deliv-1',
      delegation: d1Id,
      conclusion: '已完成接口定义 v2',
      artifacts: ['docs/api-v2.md'],
      verified: ['schema check passed'],
      unresolved: [],
    })
    expect(deliv.ok).toBe(true)

    // 4. 协调者翻 n1 为 pass → 自动认收 + 就绪计算 + 自动实例化 n2 并直投 n1 真实交付包
    const passed = await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-n1', nodeId: 'n1' })
    expect(passed.ok).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))

    const n2 = store.workGraph.getNode('n2')!
    expect(n2.assignee).toBeDefined()
    expect(n2.assignee!.delegationId).toBeDefined()

    // 断言 n2 委派消息正文真实包含 n1 的 conclusion 和 artifacts（验证 deliveryPackOf 读的是 deliveryMessageId）
    const n2DelegationMsg = records.readMessage(n2.assignee!.agentId, n2.assignee!.delegationId!)!
    const msgText = n2DelegationMsg.body.map(part => part.kind === 'text' ? part.text : '').join('\n')
    expect(msgText).toContain('【上游 n1 交付】结论：已完成接口定义 v2')
    expect(msgText).toContain('产物：docs/api-v2.md')
    expect(originEntry).toBeGreaterThan(0)
    expect(started.length).toBeGreaterThanOrEqual(2)
    expect(woken).toContain(n2.assignee!.agentSession)
  } finally {
    managed.shutdown('测试清理')
    store.close()
    removeDir(dir)
  }
})

test('A15 & D11 · agent_list 按成员读最近输出（剥离思考与 tool）；全节点 pass 唤醒协调者收束', async () => {
  const dir = tempDir('magic-work-graph-a15-d11-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin'
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '开始协作' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  const coordinator = records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const notified: string[] = []
  const inputs: { session: string; text: string; notice?: boolean }[] = []
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async () => undefined,
    wake: () => undefined,
    cancel: async () => undefined,
    input: (session, userInput) => {
      inputs.push({ session, text: userInput.text, ...(userInput.notice === undefined ? {} : { notice: userInput.notice }) })
      store.serviceFor(session).appendEntry({
        kind: 'user',
        content: { text: userInput.text },
        ...(userInput.notice === true ? { payload: { notice: true } as never } : {}),
        at: ++ts,
      })
    },
    notify: (_session, fact) => { notified.push(fact) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })

  try {
    await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-1',
      nodes: [{ nodeId: 'n1', scope: '单节点', expects: '完成即可', dependsOn: [], tools: [] }],
    })
    const collab = records.collaborationForSession(originSession)!
    managed.authorizeGraph(collab.collaborationId)
    await new Promise(resolve => setTimeout(resolve, 20))

    const n1 = store.workGraph.getNode('n1')!
    const w1Session = n1.assignee!.agentSession
    const wService = store.serviceFor(w1Session)

    // 写入成员会话历史：旧轮 user/assistant → 新轮 user → 带思考的 assistant → tool-call/result → 最终 assistant
    wService.appendEntry({ kind: 'user', content: { text: '第一轮问题' }, at: ++ts })
    wService.appendEntry({ kind: 'assistant', content: { text: '第一轮旧结论' }, at: ++ts })
    wService.appendEntry({ kind: 'user', content: { text: '第二轮任务' }, at: ++ts })
    wService.appendEntry({ kind: 'assistant', content: { text: '准备读取文件' }, payload: { reasoning: '内部秘密思考不应泄露' } as never, at: ++ts })
    wService.appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'tc1', name: 'read', args: { path: 'a.ts' } } as never, at: ++ts })
    wService.appendEntry({ kind: 'tool-result', content: { text: '文件内容' }, payload: { ok: true, output: { text: '文件内容' } } as never, at: ++ts })
    wService.appendEntry({ kind: 'assistant', content: { text: '第二轮最终结论' }, payload: { reasoning: '再次内部思考' } as never, at: ++ts })

    // A15: 独立 agent_output（action: 'output'）按需读单成员最近输出（剥离思考与 tool）；agent_list 保持无参纯名册
    const listRes = await managed.request(originSession, { action: 'list' })
    expect(listRes.ok).toBe(true)
    expect('output' in ((listRes as { ok: true; value: object }).value)).toBe(false)

    const lastRunRes = await managed.request(originSession, { action: 'output', member: n1.assignee!.agentId, mode: 'lastRun' })
    expect(lastRunRes.ok).toBe(true)
    const lastRunVal = (lastRunRes as { ok: true; value: { output: { text: string }[] } }).value
    expect(lastRunVal.output.map(o => o.text)).toEqual(['准备读取文件', '第二轮最终结论'])
    expect(JSON.stringify(lastRunVal)).not.toContain('内部秘密思考')
    expect(JSON.stringify(lastRunVal)).not.toContain('文件内容')

    // A15: recent + limit=1
    const recentRes = await managed.request(originSession, { action: 'output', member: 'worker:n1', mode: 'recent', limit: 1 })
    expect(recentRes.ok).toBe(true)
    expect((recentRes as { ok: true; value: { output: { text: string }[] } }).value.output.map(o => o.text)).toEqual(['第二轮最终结论'])

    // D11: 全部节点 pass → attention 写 done + notify + 向协调者注入 notice 收束唤醒
    const passRes = await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-1', nodeId: 'n1' })
    expect(passRes.ok).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))

    const allPassedInputs = inputs.filter(i => i.text.includes('工作图全部节点已通过'))
    expect(allPassedInputs).toHaveLength(1)
    expect(allPassedInputs[0]!.notice).toBe(true)
    expect(notified.some(f => f.includes('工作图全部节点已通过'))).toBe(true)
    const attn = store.attention.list({ sessions: [originSession] }).find(a => a.id.startsWith('graph-all-passed:'))
    expect(attn?.kind).toBe('done')

    // 重开并再次 pass 后可再次唤醒，不静默吞掉
    await managed.request(originSession, { action: 'graph.reopen', operationId: 'reopen-1', nodeId: 'n1' })
    ts += 10
    await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-2', nodeId: 'n1' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(inputs.filter(i => i.text.includes('工作图全部节点已通过'))).toHaveLength(2)
    expect(coordinator.agentId).toBeTruthy()
  } finally {
    managed.shutdown('测试清理')
    store.close()
    removeDir(dir)
  }
})

test('A3 & A7 · 退役 worker 保持 active 并可被 agent_message 唤醒；建议改图后同意开工才实例化', async () => {
  const dir = tempDir('magic-work-graph-a3-a7-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin'
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '开始 DAG 任务' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const woken: string[] = []
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async () => undefined,
    wake: session => { woken.push(session) },
    cancel: async () => undefined,
    input: (session, userInput) => { store.serviceFor(session).appendEntry({ kind: 'user', content: { text: userInput.text }, at: ++ts }) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })

  try {
    await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-confirm',
      nodes: [{ nodeId: 'n1', scope: '初版任务', expects: '通过测试', dependsOn: [], tools: ['read'] }],
    })
    const collab = records.collaborationForSession(originSession)!
    // 未授权前处于画图阶段：pendingGraphConfirm 返回摘要，且支持清空重画 / 编辑后再次确认
    expect(managed.pendingGraphConfirm(originSession)?.nodes).toHaveLength(1)
    await managed.request(originSession, { action: 'graph.edit', operationId: 'g-edit', nodeId: 'n1', scope: '修订后任务' })
    expect(store.workGraph.getNode('n1')!.assignee).toBeUndefined()

    // A7：用户同意开工 → authorizeGraph → 立即自动实例化 n1
    managed.authorizeGraph(collab.collaborationId)
    await new Promise(resolve => setTimeout(resolve, 20))
    const n1 = store.workGraph.getNode('n1')!
    expect(n1.assignee).toBeDefined()
    const workerId = n1.assignee!.agentId
    const workerSession = n1.assignee!.agentSession

    await managed.request(workerSession, { action: 'respond', operationId: 'acc', delegation: n1.assignee!.delegationId!, response: 'accept' })
    await managed.request(workerSession, {
      action: 'deliver', operationId: 'del', delegation: n1.assignee!.delegationId!,
      conclusion: '完成修订任务', artifacts: ['a.ts'], verified: ['test pass'], unresolved: [],
    })
    await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-1', nodeId: 'n1' })

    // A3：节点 pass 后，reachability 仍保持 active；协调者再发 agent_message 可自然唤醒原 worker
    expect(records.getAgent(workerId)!.reachability).toBe('active')
    woken.length = 0
    const sendRes = await managed.request(originSession, {
      action: 'send',
      operationId: 'wake-retired',
      recipients: [workerId],
      purpose: 'question',
      body: [{ kind: 'text', text: '补充核对边界条件' }],
    })
    expect(sendRes.ok).toBe(true)
    expect(woken).toContain(workerSession)
  } finally {
    managed.shutdown('测试清理')
    store.close()
    removeDir(dir)
  }
})

test('A12 · 正交组合：主会话 /goal 薄事实标签观测工作图进度，且目标不注入 worker 上下文', async () => {
  const dir = tempDir('magic-work-graph-a12-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin' as SessionId
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '托管完成整套迁移' }, at: ++ts })
  store.serviceFor(originSession).appendEntry({ kind: 'assistant', content: { text: '工作图已就绪并正在推进' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async () => undefined,
    wake: () => undefined,
    cancel: async () => undefined,
    input: (session, userInput) => { store.serviceFor(session).appendEntry({ kind: 'user', content: { text: userInput.text }, at: ++ts }) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })

  try {
    store.goal.setGoal(originSession, { text: '秘密全球托管目标', setAt: ++ts })
    await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-a12',
      nodes: [
        { nodeId: 'n1', scope: '步骤 1', expects: '完成 1', dependsOn: [], tools: ['read'] },
        { nodeId: 'n2', scope: '步骤 2', expects: '完成 2', dependsOn: ['n1'], tools: ['read'] },
      ],
    })
    const collab = records.collaborationForSession(originSession)!
    managed.authorizeGraph(collab.collaborationId)
    await new Promise(resolve => setTimeout(resolve, 20))

    // worker 委派文本中不包含 /goal 目标文本（/goal 仅作为主会话外部观测，不注入执行者）
    const n1 = store.workGraph.getNode('n1')!
    const w1Msg = records.readMessage(n1.assignee!.agentId, n1.assignee!.delegationId!)!
    const w1Text = w1Msg.body.map(p => p.kind === 'text' ? p.text : '').join('\n')
    expect(w1Text).not.toContain('秘密全球托管目标')
    expect(store.goal.getGoal(originSession)?.text).toBe('秘密全球托管目标')
    expect(store.workGraph.allPassed(collab.collaborationId)).toBe(false)
  } finally {
    managed.shutdown('测试清理')
    store.close()
    removeDir(dir)
  }
})

test('阶段二 · fan-in 汇聚、nodeId 成本归集、verifySpec 持久化与归档资格对齐', async () => {
  const dir = tempDir('magic-work-graph-stage2-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin' as SessionId
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '执行扇入测试' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async () => undefined,
    wake: () => undefined,
    cancel: async () => undefined,
    input: (session, userInput) => { store.serviceFor(session).appendEntry({ kind: 'user', content: { text: userInput.text }, at: ++ts }) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })
  const sessions = createSessionManagement({
    store,
    now: () => ++ts,
    liveOf: () => undefined,
    lastRuns: new Map(),
    accepting: () => true,
    terminalOpen: () => false,
    onArchived: () => undefined,
    changed: () => undefined,
  })

  try {
    // 1. A、B 并行 → C 汇聚（带只读/测试工具与 verify 命令清单）
    await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-fanin',
      nodes: [
        { nodeId: 'A', scope: '模块 A', expects: 'A 过测', dependsOn: [], tools: ['read', 'write'], verify: ['bun test a.test.ts'] },
        { nodeId: 'B', scope: '模块 B', expects: 'B 过测', dependsOn: [], tools: ['read', 'write'] },
        { nodeId: 'C', scope: '集成验证', expects: '全量通过', dependsOn: ['A', 'B'], tools: ['read', 'grep', 'exec'], verify: ['bun run check:commit'] },
      ],
    })
    const collab = records.collaborationForSession(originSession)!
    await managed.request(originSession, { action: 'graph.edit', operationId: 'g-edit-v', nodeId: 'B', verify: ['bun test b.test.ts'] })
    expect(store.workGraph.getNode('B')!.instantiateSpec.verify).toEqual(['bun test b.test.ts'])

    managed.authorizeGraph(collab.collaborationId)
    await new Promise(resolve => setTimeout(resolve, 20))
    // 授权未全部 pass 前，禁止归档（§8.4）
    expect(sessions.canArchive(originSession)).toBe(false)

    // A、B 并发实例化，C 尚未到达
    const nodeA = store.workGraph.getNode('A')!
    const nodeB = store.workGraph.getNode('B')!
    expect(nodeA.assignee).toBeDefined()
    expect(nodeB.assignee).toBeDefined()
    expect(store.workGraph.getNode('C')!.assignee).toBeUndefined()

    // 写入 nodeA 的 worker 调用用量 + 核验调用用量（§8.3）
    const wASession = nodeA.assignee!.agentSession
    const wAService = store.serviceFor(wASession)
    wAService.appendEvent({ id: 1, session: wASession, kind: 'model.call.start', turn: 1, at: ++ts, data: { source: model } } as never)
    wAService.appendEvent({ id: 2, session: wASession, kind: 'model.usage', turn: 1, at: ++ts, data: { delegationId: nodeA.assignee!.delegationId, nodeId: 'A', inputTokens: 800, outputTokens: 200, totalTokens: 1000 } } as never)
    wAService.appendEvent({ id: 3, session: wASession, kind: 'model.usage', turn: 1, at: ++ts, data: { delegationId: nodeA.assignee!.delegationId, nodeId: 'A', inputTokens: 150, outputTokens: 50, totalTokens: 200 } } as never)

    // 只通过 A，C 仍不实例化
    await managed.request(nodeA.assignee!.agentSession, { action: 'consumeInbox', operationId: 'in-a', at: ++ts })
    await managed.request(nodeA.assignee!.agentSession, { action: 'respond', operationId: 'acc-a', delegation: nodeA.assignee!.delegationId!, response: 'accept' })
    await managed.request(nodeA.assignee!.agentSession, {
      action: 'deliver', operationId: 'del-a', delegation: nodeA.assignee!.delegationId!,
      conclusion: 'A 完成了', artifacts: ['a.ts'], verified: ['a test ok'], unresolved: [],
    })
    await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-a', nodeId: 'A' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(store.workGraph.getNode('C')!.assignee).toBeUndefined()

    // 再通过 B → C 立即汇聚实例化并同时收到 A 和 B 两份交付包
    await managed.request(nodeB.assignee!.agentSession, { action: 'consumeInbox', operationId: 'in-b', at: ++ts })
    await managed.request(nodeB.assignee!.agentSession, { action: 'respond', operationId: 'acc-b', delegation: nodeB.assignee!.delegationId!, response: 'accept' })
    await managed.request(nodeB.assignee!.agentSession, {
      action: 'deliver', operationId: 'del-b', delegation: nodeB.assignee!.delegationId!,
      conclusion: 'B 完成了', artifacts: ['b.ts'], verified: ['b test ok'], unresolved: [],
    })
    await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-b', nodeId: 'B' })
    await new Promise(resolve => setTimeout(resolve, 20))

    const nodeC = store.workGraph.getNode('C')!
    expect(nodeC.assignee).toBeDefined()
    const cMsg = records.readMessage(nodeC.assignee!.agentId, nodeC.assignee!.delegationId!)!
    const cText = cMsg.body.map(p => p.kind === 'text' ? p.text : '').join('\n')
    expect(cText).toContain('【上游 A 交付】结论：A 完成了')
    expect(cText).toContain('【上游 B 交付】结论：B 完成了')

    // 完成 C 并 pass → 全部节点 pass → 成本归集正确且可归档
    await managed.request(nodeC.assignee!.agentSession, { action: 'consumeInbox', operationId: 'in-c', at: ++ts })
    await managed.request(nodeC.assignee!.agentSession, { action: 'respond', operationId: 'acc-c', delegation: nodeC.assignee!.delegationId!, response: 'accept' })
    await managed.request(nodeC.assignee!.agentSession, {
      action: 'deliver', operationId: 'del-c', delegation: nodeC.assignee!.delegationId!,
      conclusion: '全量验证通过', artifacts: ['report.txt'], verified: ['all ok'], unresolved: [],
    })
    await managed.request(originSession, { action: 'graph.pass', operationId: 'pass-c', nodeId: 'C' })
    await managed.request(originSession, { action: 'consumeInbox', operationId: 'in-coord', at: ++ts })

    const view = await managed.view(originSession)
    expect(view.nodeUsage?.A?.totalTokens).toBe(1200)
    expect(view.nodeUsage?.A?.reportedCalls).toBe(2)
    expect(sessions.canArchive(originSession)).toBe(true)

    // §8.2 重启重建验证：关停宿主与库后重开，工作图、授权态、验证命令清单与交付核验全部无损恢复
    store.workGraph.appendVerification({
      nodeId: 'C', delegationId: nodeC.assignee!.delegationId!, at: ++ts,
      satisfied: ['全量通过'], missing: [], uncertain: [],
      commandChecks: [{ command: 'bun run check:commit', exitCode: 0, output: 'all pass' }],
    })
    managed.shutdown('模拟重启前收摊')
    store.close()
    const reopened = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
    try {
      expect(reopened.workGraph.isAuthorized(collab.collaborationId)).toBe(true)
      expect(reopened.workGraph.allPassed(collab.collaborationId)).toBe(true)
      expect(reopened.workGraph.getNode('C')!.instantiateSpec.verify).toEqual(['bun run check:commit'])
      expect(reopened.workGraph.verificationsFor(String(nodeC.assignee!.delegationId!))[0]!.commandChecks?.[0]?.exitCode).toBe(0)
    } finally {
      reopened.close()
    }
  } finally {
    removeDir(dir)
  }
})

test('节点读写路径同源闸：冲突图禁止授权开工；修通后授权并把读写边界注入 worker 开轮材料', async () => {
  const dir = tempDir('magic-work-graph-rw-')
  const magic = magicAt(dir)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [dir],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const store = createRecordsStore({ dataDir: magic.base, workspace: [dir] })
  const records = store.collaboration
  const originSession = 'origin' as SessionId
  let ts = 100
  store.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '带读写范围的 DAG' }, at: ++ts })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  records.registerAgent({ operationId: 'id-coord', sessionId: originSession, name: '入口', role: '', model, at: ++ts })
  const managed = createManagedCollaboration({
    environment: () => ({}),
    store,
    magic,
    now: () => ++ts,
    accepting: () => true,
    start: async () => undefined,
    wake: () => undefined,
    cancel: async () => undefined,
    input: (session, userInput) => { store.serviceFor(session).appendEntry({ kind: 'user', content: { text: userInput.text }, at: ++ts }) },
    configure: async () => undefined,
    runs: () => [],
    decisions: () => 0,
    changed: () => undefined,
  })

  try {
    await managed.request(originSession, {
      action: 'graph.create',
      operationId: 'g-rw-host',
      nodes: [
        { nodeId: 'n1', scope: '改 api', expects: 'api 过测', dependsOn: [], tools: ['read', 'write'], readPaths: ['src/schema.ts'], writePaths: ['src/api.ts'] },
        { nodeId: 'n2', scope: '写测试', expects: '单测过', dependsOn: [], tools: ['read', 'write'], readPaths: ['src/api.ts'], writePaths: ['test/api.test.ts'] },
      ],
    })
    const collab = records.collaborationForSession(originSession)!
    // n1 写 src/api.ts 与 n2 读 src/api.ts 并行冲突 → pendingGraphConfirm.validation.ok === false，authorizeGraph 硬拒绝
    const pendingBad = managed.pendingGraphConfirm(originSession)!
    expect(pendingBad.validation.ok).toBe(false)
    expect(pendingBad.validation.issues[0]?.kind).toBe('path-conflict')
    expect(() => managed.authorizeGraph(collab.collaborationId)).toThrow('工作图预检未通过')
    expect(store.workGraph.isAuthorized(collab.collaborationId)).toBe(false)

    // 补上 dependsOn 后预检转 ok → 授权通过 → n1 开轮委派材料注入声明读写边界
    await managed.request(originSession, { action: 'graph.edit', operationId: 'g-rw-fix', nodeId: 'n2', dependsOn: ['n1'] })
    const pendingOk = managed.pendingGraphConfirm(originSession)!
    expect(pendingOk.validation.ok).toBe(true)
    managed.authorizeGraph(collab.collaborationId)
    await new Promise(resolve => setTimeout(resolve, 20))

    const n1 = store.workGraph.getNode('n1')!
    const w1Msg = records.readMessage(n1.assignee!.agentId, n1.assignee!.delegationId!)!
    const w1Text = w1Msg.body.map(p => p.kind === 'text' ? p.text : '').join('\n')
    expect(w1Text).toContain('声明读取范围：src/schema.ts')
    expect(w1Text).toContain('声明写入范围：src/api.ts')
    expect(w1Text).toContain('严禁 git add -A / git add . / git commit -a')
  } finally {
    managed.shutdown('测试清理')
    store.close()
    removeDir(dir)
  }
})
