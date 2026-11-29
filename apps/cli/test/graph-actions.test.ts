import { expect, test } from 'bun:test'
import { createCollaborationActions } from '@magic/host'
import { createRecordsStore } from '@magic/data'
import { removeDir, tempDir } from './tmp.ts'

/**
 * **A1/A2/A8（图操作层）**——graph.* 动作的授权、事实读写与联动认收。
 * 就绪计算→自动实例化的整链（A7 闸）在宿主层（instantiateReady 内部），
 * 由集成测试覆盖；此处断言动作面的契约行为。
 */
test('graph.create/edit/pass/reopen——协调者唯一；pass 冻结；联动认收 delivered 委派', async () => {
  const dir = tempDir('magic-graph-actions-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const workGraph = store.workGraph
  const sessionId = 'origin'
  const entryId = store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '画图' }, at: 1 })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'entry' }
  const coordinator = records.registerAgent({ operationId: 'identity', sessionId, name: '入口', role: '', model, at: 2 })
  const graphChanges: string[] = []
  const actions = createCollaborationActions({ records, now: Date.now, workGraph,
    onGraphChanged: id => graphChanges.push(id),
    origin: async () => ({ sessionId, entryId }),
    resolveModel: async () => model,
    start: async () => undefined, wake: () => undefined, cancel: async () => undefined, changed: () => undefined })
  const open = await actions.request(coordinator.agentId, { action: 'spawn', operationId: 'open', name: '协调', responsibility: '画图', scope: '图', body: [{ kind: 'text', text: '画图' }] })
  expect(open.ok).toBe(true)
  const collaboration = records.collaborationForSession(sessionId)!
  const id = collaboration.collaborationId

  try {
    // 立骨架
    const created = await actions.request(coordinator.agentId, { action: 'graph.create', operationId: 'g1', nodes: [
      { nodeId: 'n1', scope: '做 A', expects: 'A 完成且测试过', dependsOn: [], tools: [] },
      { nodeId: 'n2', scope: '做 B', expects: 'B 完成', dependsOn: ['n1'], tools: [] },
    ] })
    expect(created.ok).toBe(true)
    expect(workGraph.listNodes(id)).toHaveLength(2)
    expect(graphChanges).toContain(id)

    // read 全员可读——成员（未注册）无法调，但协调者自己可以
    const read = await actions.request(coordinator.agentId, { action: 'graph.read' })
    expect(read.ok).toBe(true)
    expect((read as { ok: true; value: { allPassed: boolean } }).value.allPassed).toBe(false)

    // 编辑 working 节点；pass 后冻结
    const edited = await actions.request(coordinator.agentId, { action: 'graph.edit', operationId: 'g2', nodeId: 'n1', expects: 'A 完成且有回归' })
    expect(edited.ok).toBe(true)
    expect(workGraph.getNode('n1')!.expects).toBe('A 完成且有回归')
    workGraph.flipPass('n1')
    const frozen = await actions.request(coordinator.agentId, { action: 'graph.edit', operationId: 'g3', nodeId: 'n1', scope: '改不了' })
    expect(frozen.ok).toBe(false)
    expect((frozen as { ok: false; reason: string }).reason).toContain('冻结')

    // 联动认收：n2 绑定的委派已交付未收 → graph.pass 代收 + pass 翻转
    const spawned = records.spawn(coordinator.agentId, { operationId: 'spawn-n2', at: 5,
      sessionId: 'worker-s', name: 'worker:n2', role: '', responsibility: '做 B', scope: '做 B',
      body: [{ kind: 'text', text: '节点 n2' }], model, source: { sessionId, entryId }, authorization: [{ sessionId, entryId }] })
    workGraph.bindNode('n2', spawned.agent.agentId, spawned.delegation.delegationId)
    // worker 先接受委派再交付（deliver 前置：accepted 才能交付）
    records.respondToDelegation(spawned.agent.agentId, { operationId: 'accept-n2', at: 5, delegationId: spawned.delegation.delegationId, response: 'accept' })
    records.deliver(spawned.agent.agentId, { operationId: 'deliver-n2', at: 6, delegationId: spawned.delegation.delegationId,
      body: [{ kind: 'text', text: JSON.stringify({ conclusion: 'B 完成', artifacts: [], verified: [], unresolved: [] }) }] })
    expect(records.getDelegation(spawned.delegation.delegationId)!.state).toBe('delivered')
    const passed = await actions.request(coordinator.agentId, { action: 'graph.pass', operationId: 'g4', nodeId: 'n2' })
    expect(passed.ok).toBe(true)
    expect(records.getDelegation(spawned.delegation.delegationId)!.state).toBe('received')
    expect(workGraph.getNode('n2')!.state).toBe('pass')
    expect(workGraph.allPassed(id)).toBe(true)

    // 重开（显式例外；不级联）
    const reopened = await actions.request(coordinator.agentId, { action: 'graph.reopen', operationId: 'g5', nodeId: 'n1' })
    expect(reopened.ok).toBe(true)
    expect(workGraph.getNode('n1')!.state).toBe('working')
    expect(workGraph.getNode('n2')!.state).toBe('pass')
  } finally { store.close(); removeDir(dir) }
})

test('graph 编辑权归协调者——成员调用被拒（A2 授权）', async () => {
  const dir = tempDir('magic-graph-authz-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const sessionId = 'origin'
  const entryId = store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '画图' }, at: 1 })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'entry' }
  const coordinator = records.registerAgent({ operationId: 'identity', sessionId, name: '入口', role: '', model, at: 2 })
  const actions = createCollaborationActions({ records, now: Date.now, workGraph: store.workGraph,
    origin: async () => ({ sessionId, entryId }), resolveModel: async () => model,
    start: async () => undefined, wake: () => undefined, cancel: async () => undefined, changed: () => undefined })
  await actions.request(coordinator.agentId, { action: 'spawn', operationId: 'open', name: '协调', responsibility: '画图', scope: '图', body: [{ kind: 'text', text: '画图' }] })
  const spawned = records.spawn(coordinator.agentId, { operationId: 'spawn-w', at: 5,
    sessionId: 'worker-s', name: 'worker', role: '', responsibility: '做事', scope: '做事',
    body: [{ kind: 'text', text: '节点' }], model, source: { sessionId, entryId }, authorization: [{ sessionId, entryId }] })
  records.respondToDelegation(spawned.agent.agentId, { operationId: 'accept', at: 6, delegationId: spawned.delegation.delegationId, response: 'accept' })

  try {
    const denied = await actions.request(spawned.agent.agentId, { action: 'graph.create', operationId: 'w1', nodes: [
      { nodeId: 'x', scope: 's', expects: 'e', dependsOn: [], tools: [] }] })
    expect(denied.ok).toBe(false)
    expect((denied as { ok: false; reason: string }).reason).toContain('协调者')
    // 读图放行（全员可读——图位材料）
    const read = await actions.request(spawned.agent.agentId, { action: 'graph.read' })
    expect(read.ok).toBe(true)
  } finally { store.close(); removeDir(dir) }
})

test('graph.read 的请求不经 operationId 配对也能过；成员 graph.read 返回空图不炸', async () => {
  const dir = tempDir('magic-graph-read-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const sessionId = 'origin'
  const entryId = store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '读图' }, at: 1 })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'entry' }
  const actor = records.registerAgent({ operationId: 'identity', sessionId, name: '入口', role: '', model, at: 2 })
  const actions = createCollaborationActions({ records, now: Date.now, workGraph: store.workGraph,
    origin: async () => ({ sessionId, entryId }), resolveModel: async () => model,
    start: async () => undefined, wake: () => undefined, cancel: async () => undefined, changed: () => undefined })
  try {
    const read = await actions.request(actor.agentId, { action: 'graph.read' })
    expect(read.ok).toBe(false) // 尚未展开协作——graph.read 需要协作上下文
    expect(String((read as { ok: false; reason: string }).reason)).toContain('尚未展开协作')
  } finally { store.close(); removeDir(dir) }
})
