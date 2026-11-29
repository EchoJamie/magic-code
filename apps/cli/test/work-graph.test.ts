import { expect, test } from 'bun:test'
import { createRecordsStore } from '@magic/data'
import { removeDir, tempDir } from './tmp.ts'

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

test('work-graph：交付核验记录（轻档）按委派读写；开工确认闸派生事实的条目侧判据', async () => {
  const dir = tempDir('magic-work-graph-verify-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const graph = store.workGraph
  const sessionId = 'origin'
  const service = store.serviceFor(sessionId)
  try {
    graph.appendVerification({ nodeId: 'a', delegationId: 9, at: 100, satisfied: ['结论对上了'], missing: ['缺回归'], uncertain: ['产物无引用'] })
    graph.appendVerification({ nodeId: 'a', delegationId: 9, at: 101, satisfied: [], missing: [], uncertain: ['核验超时'] })
    const records = graph.verificationsFor('9')
    expect(records).toHaveLength(2)
    expect(records[0]!.missing).toEqual(['缺回归'])
    expect(graph.verificationsFor('8')).toEqual([])

    // 开工确认闸判据（宿主侧消费）：origin 会话在图后出现**真实用户条目**（notice 不算）。
    graph.addNodes('c1', [{ nodeId: 'a', scope: 's', expects: 'e', dependsOn: [], tools: [] }])
    const graphAt = graph.latestGraphAt('c1')!
    service.appendEntry({ kind: 'user', content: { text: '（通知）' }, payload: { notice: true } as never, at: graphAt + 1 })
    service.appendEntry({ kind: 'user', content: { text: '图没问题，开始' }, at: graphAt + 2 })
    let confirmed = false
    for await (const entry of service.readEntries(sessionId)) {
      if (entry.kind !== 'user') continue
      const notice = (entry.payload as { notice?: boolean } | undefined)?.notice === true
      if (!notice && entry.at > graphAt) { confirmed = true; break }
    }
    expect(confirmed).toBe(true)
  } finally { store.close(); removeDir(dir) }
})
