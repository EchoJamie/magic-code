/** 协作边界（T2.2 · 约束写经帧）——P0 回归：发布失败必须上抛，不能 void 掉 Promise。 */
import { expect, test } from 'bun:test'
import { createCollaborationBoundary } from '../src/work-coordination-boundary.ts'

/**
 * 最小记录桩——`userInput` 路径只碰 `binding()` 那三件（身份 / 协作 / 委派表）。
 * `publishConstraint` 直写在此是**禁区**：接了 `write` 还直写 ＝ 走错了分支。
 */
function recordsOf(): never {
  return {
    agentForSession: () => ({ agentId: 'a1', sessionId: 's', name: '入口', role: '', collaborationId: 'c1', workspace: [] }),
    getCollaboration: () => ({ collaborationId: 'c1', coordinatorId: 'a1', origin: { sessionId: 's', entryId: 1 } }),
    listDelegations: () => [],
    registerAgent: () => { throw new Error('不应现注册身份') },
    publishConstraint: () => { throw new Error('接了 write 还直写') },
  } as never
}

function boundaryOf(write: (request: { readonly action: string }) => Promise<{ readonly ok: boolean; readonly reason?: string }>) {
  return createCollaborationBoundary({
    records: recordsOf(),
    session: 's',
    runId: 'r',
    model: () => undefined,
    tools: () => undefined,
    changed: () => {},
    now: () => 1,
    write: write as never,
  }).boundary
}

test('经帧的约束写失败要上抛（P0 回归）——消费方据以拒收，不当成已收下', async () => {
  const boundary = boundaryOf(async () => ({ ok: false, reason: '宿主已关闭准入' }))
  await expect(boundary.userInput!(7, true)).rejects.toThrow('宿主已关闭准入')
})

test('经帧的约束写成功兑现：publishConstraint 走帧而非直写', async () => {
  const actions: string[] = []
  const boundary = boundaryOf(async request => { actions.push(request.action); return { ok: true, value: {} } })
  await expect(boundary.userInput!(7, true)).resolves.toBeUndefined()
  expect(actions).toEqual(['publishConstraint'])
})

test('context() 接入 workGraph 后分别注入协调者全局态势与 worker 图位', async () => {
  const nodes = [
    { nodeId: 'n1', collaborationId: 'c1', scope: '做 A', expects: 'A 验收', state: 'pass' as const, dependsOn: [], at: 1, instantiateSpec: { tools: [] } },
    { nodeId: 'n2', collaborationId: 'c1', scope: '做 B', expects: 'B 验收', state: 'working' as const, dependsOn: ['n1'], assignee: { agentId: 'w2', agentSession: 's2', delegationId: 2 }, at: 2, instantiateSpec: { tools: [] } },
    { nodeId: 'n3', collaborationId: 'c1', scope: '做 C', expects: 'C 验收', state: 'working' as const, dependsOn: ['n2'], at: 3, instantiateSpec: { tools: [] } },
  ]
  const workGraph = {
    listNodes: () => nodes,
    nodeByAgent: (agentId: string) => nodes.find(n => n.assignee?.agentId === agentId),
  }

  const coordRecords = {
    agentForSession: () => ({ agentId: 'a1', sessionId: 's', name: '入口', role: '', collaborationId: 'c1', workspace: [] }),
    getCollaboration: () => ({ collaborationId: 'c1', coordinatorId: 'a1', origin: { sessionId: 's', entryId: 1 } }),
    listDelegations: () => [],
    listConstraints: () => [],
  } as never
  const coordBoundary = createCollaborationBoundary({
    records: coordRecords, workGraph, session: 's', runId: 'r1',
    model: () => undefined, tools: () => undefined, changed: () => {}, now: () => 1,
  }).boundary
  const coordContext = await coordBoundary.context()
  expect(coordContext).toContain('工作图态势：共 3 节点（已通过 1：n1；就绪待实例化：无；执行中：n2；待上游：n3）')

  const workerRecords = {
    agentForSession: () => ({ agentId: 'w2', sessionId: 's2', name: 'worker:n2', role: '', collaborationId: 'c1', workspace: [] }),
    getCollaboration: () => ({ collaborationId: 'c1', coordinatorId: 'a1', origin: { sessionId: 's', entryId: 1 } }),
    listDelegations: () => [{ delegationId: 2, assigneeId: 'w2', delegatorId: 'a1', state: 'accepted', scope: '做 B' }],
    listConstraints: () => [],
    readMessage: () => undefined,
  } as never
  const workerBoundary = createCollaborationBoundary({
    records: workerRecords, workGraph, session: 's2', runId: 'r2',
    model: () => undefined, tools: () => undefined, changed: () => {}, now: () => 1,
  }).boundary
  const workerContext = await workerBoundary.context()
  expect(workerContext).toContain('我的图位：节点 n2（working）｜范围：做 B｜验收：B 验收｜上游：n1(pass)｜下游等待：n3')
})

test('协调者 context() 存在 delivered 工作图委派时输出验收点聚合（交付包＋核验记录＋验收标准）', async () => {
  const nodes = [
    { nodeId: 'n1', collaborationId: 'c1', scope: '做 A', expects: '通过单测且输出摘要', state: 'working' as const, dependsOn: [], assignee: { agentId: 'w1', agentSession: 's1', delegationId: 9 }, at: 1, instantiateSpec: { tools: [] } },
  ]
  const workGraph = {
    listNodes: () => nodes,
    nodeByAgent: () => undefined,
    verificationsFor: (delegationId: string) => delegationId === '9'
      ? [{
          nodeId: 'n1', delegationId: 9, at: 50,
          satisfied: ['单测通过'], missing: ['缺摘要引用'], uncertain: [],
          commandChecks: [{ command: 'bun test', exitCode: 0, output: '1 pass' }],
        }]
      : [],
  }
  const coordRecords = {
    agentForSession: () => ({ agentId: 'a1', sessionId: 's', name: '入口', role: '', collaborationId: 'c1', workspace: [] }),
    getCollaboration: () => ({ collaborationId: 'c1', coordinatorId: 'a1', origin: { sessionId: 's', entryId: 1 } }),
    listDelegations: () => [{
      delegationId: 9, assigneeId: 'w1', delegatorId: 'a1', state: 'delivered', scope: '做 A', deliveryMessageId: 88,
    }],
    listConstraints: () => [],
    readMessage: (_actor: string, id: number) => id === 88
      ? { messageId: 88, body: [{ kind: 'text', text: JSON.stringify({ conclusion: '核心代码已改完', artifacts: ['src/a.ts'], unresolved: [] }) }] }
      : undefined,
  } as never
  const coordBoundary = createCollaborationBoundary({
    records: coordRecords, workGraph, session: 's', runId: 'r1',
    model: () => undefined, tools: () => undefined, changed: () => {}, now: () => 1,
  }).boundary
  const text = await coordBoundary.context()
  expect(text).toContain('待验收聚合[n1]：验收标准=通过单测且输出摘要｜结论：核心代码已改完；产物：src/a.ts｜核验：满足[单测通过]，缺项[缺摘要引用]，存疑[无]；验证命令：1/1 通过')
})
