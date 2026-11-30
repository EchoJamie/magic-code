/**
 * **工作图持久层**——WorkNode 的 CRUD 与就绪计算（engine 唯一写者的组成部分）。
 *
 * 设计纪律（锚定 v1.6/v1.7）：
 * - 节点两态 working/pass；不存在 failed；重开不级联。
 * - 边只有走过/没走过（派生读，不落边状态表）。
 * - 就绪计算由 pass 翻转时增量计算（不轮询）。
 * - 自动实例化由 engine/host 侧动作，不消耗协调者轮次。
 * - 开工确认闸＝派生事实（origin 会话在图建立之后有真实用户回话），不设新状态字段。
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import type { DeliveryVerification, WorkNode, WorkNodeState } from '@magic/contracts'
import { WORK_GRAPH_META_TABLE, WORK_NODES_TABLE, WORK_VERIFICATIONS_TABLE } from './schema.ts'

export type WorkGraphRecords = {
  addNodes(collaborationId: string, nodes: readonly { nodeId: string; scope: string; expects: string; dependsOn: readonly string[]; tools: readonly string[]; verify?: readonly string[]; readPaths?: readonly string[]; writePaths?: readonly string[] }[]): void
  editNode(nodeId: string, fields: { scope?: string; expects?: string; dependsOn?: readonly string[]; tools?: readonly string[]; verify?: readonly string[]; readPaths?: readonly string[]; writePaths?: readonly string[] }): void
  flipPass(nodeId: string): void
  reopen(nodeId: string): void
  bindNode(nodeId: string, agentId: string, delegationId: number | undefined): void
  getNode(nodeId: string): WorkNode | undefined
  nodeByDelegation(delegationId: string): WorkNode | undefined
  /** 绑定查询（停轮纪律用：该成员是否图上 worker）。 */
  nodeByAgent(agentId: string): WorkNode | undefined
  listNodes(collaborationId: string): readonly WorkNode[]
  /** 就绪集合：working ∧ 全部上游 pass ∧ 未绑定（已绑定的不再重复实例化）。 */
  readyNodes(collaborationId: string): readonly WorkNode[]
  allPassed(collaborationId: string): boolean
  /** 图级阶段：是否已获开工授权（NULL＝画图阶段，非空＝执行阶段；不与节点编辑比大小）。 */
  isAuthorized(collaborationId: string): boolean
  /** 一次性单向授权进入执行阶段。 */
  authorize(collaborationId: string, at: number): void
  /** 清空工作图（仅画图阶段可用）。 */
  clearNodes(collaborationId: string): void
  /** 最近一次图编辑时刻。 */
  latestGraphAt(collaborationId: string): number | undefined
  /** 交付核验记录（T4 轻档；独立于 goal 判决记录）。 */
  appendVerification(verification: DeliveryVerification): void
  verificationsFor(delegationId: string): readonly DeliveryVerification[]
}

export function createWorkGraphRecords(db: Database): WorkGraphRecords {
  type Binding = SQLQueryBindings
  const get = <T>(sql: string, ...args: Binding[]): T | undefined => db.query<T, Binding[]>(sql).get(...args) ?? undefined
  const all = <T>(sql: string, ...args: Binding[]): T[] => db.query<T, Binding[]>(sql).all(...args)
  const run = (sql: string, ...args: Binding[]): void => { db.query(sql).run(...args) }

  type NodeRow = {
    node_id: string; collab_id: string; scope: string; expects: string
    state: string; depends_on: string; assignee_id: string | null; assignee_session: string | null; delegation_id: string | null
    at: number; passed_at: number | null; spec: string
  }
  const SELECT_NODES = `SELECT w.*, m.session AS assignee_session FROM ${WORK_NODES_TABLE} w LEFT JOIN ledger_members m ON m.id = w.assignee_id`
  function nodeOf(row: NodeRow): WorkNode {
    const deps: string[] = JSON.parse(row.depends_on)
    const spec = JSON.parse(row.spec) as WorkNode['instantiateSpec']
    const assignee = row.assignee_id === null ? undefined : {
      agentId: row.assignee_id,
      agentSession: (row.assignee_session ?? row.assignee_id) as import('@magic/contracts').SessionId,
      ...(row.delegation_id === null ? {} : { delegationId: Number(row.delegation_id) }),
    }
    return {
      nodeId: row.node_id, collaborationId: row.collab_id, scope: row.scope, expects: row.expects,
      state: row.state as WorkNodeState, dependsOn: deps,
      ...(assignee !== undefined ? { assignee } : {}),
      at: row.at, ...(row.passed_at === null ? {} : { passedAt: row.passed_at }),
      instantiateSpec: spec,
    }
  }
  const insert = (n: { nodeId: string; scope: string; expects: string; dependsOn: readonly string[]; tools: readonly string[]; verify?: readonly string[]; readPaths?: readonly string[]; writePaths?: readonly string[] }, collabId: string): void => {
    run(`INSERT OR REPLACE INTO ${WORK_NODES_TABLE} (node_id, collab_id, scope, expects, state, depends_on, assignee_id, delegation_id, at, passed_at, spec) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      n.nodeId, collabId, n.scope, n.expects, 'working', JSON.stringify(n.dependsOn), null, null, Date.now(), null,
      JSON.stringify({
        tools: n.tools,
        ...(n.verify === undefined ? {} : { verify: n.verify }),
        ...(n.readPaths === undefined ? {} : { readPaths: n.readPaths }),
        ...(n.writePaths === undefined ? {} : { writePaths: n.writePaths }),
      }))
  }

  return {
    addNodes(collaborationId, nodes) {
      db.transaction(() => { for (const n of nodes) insert(n, collaborationId) })()
    },
    editNode(nodeId, fields) {
      db.transaction(() => {
        if (fields.scope !== undefined) run(`UPDATE ${WORK_NODES_TABLE} SET scope = ? WHERE node_id = ?`, fields.scope, nodeId)
        if (fields.expects !== undefined) run(`UPDATE ${WORK_NODES_TABLE} SET expects = ? WHERE node_id = ?`, fields.expects, nodeId)
        if (fields.dependsOn !== undefined) run(`UPDATE ${WORK_NODES_TABLE} SET depends_on = ? WHERE node_id = ?`, JSON.stringify(fields.dependsOn), nodeId)
        if (fields.tools !== undefined || fields.verify !== undefined || fields.readPaths !== undefined || fields.writePaths !== undefined) {
          const row = get<NodeRow>(`SELECT spec FROM ${WORK_NODES_TABLE} WHERE node_id = ?`, nodeId)
          if (row !== undefined) {
            const current = JSON.parse(row.spec) as Record<string, unknown>
            run(`UPDATE ${WORK_NODES_TABLE} SET spec = ? WHERE node_id = ?`, JSON.stringify({
              ...current,
              ...(fields.tools === undefined ? {} : { tools: fields.tools }),
              ...(fields.verify === undefined ? {} : { verify: fields.verify }),
              ...(fields.readPaths === undefined ? {} : { readPaths: fields.readPaths }),
              ...(fields.writePaths === undefined ? {} : { writePaths: fields.writePaths }),
            }), nodeId)
          }
        }
      })()
    },
    flipPass(nodeId) {
      run(`UPDATE ${WORK_NODES_TABLE} SET state = 'pass', passed_at = ? WHERE node_id = ?`, Date.now(), nodeId)
    },
    reopen(nodeId) {
      run(`UPDATE ${WORK_NODES_TABLE} SET state = 'working', passed_at = NULL WHERE node_id = ?`, nodeId)
    },
    bindNode(nodeId, agentId, delegationId) {
      run(`UPDATE ${WORK_NODES_TABLE} SET assignee_id = ?, delegation_id = ? WHERE node_id = ?`, agentId, delegationId ?? null, nodeId)
    },    getNode(nodeId) {
      const row = get<NodeRow>(`${SELECT_NODES} WHERE w.node_id = ?`, nodeId)
      return row === undefined ? undefined : nodeOf(row)
    },
    nodeByDelegation(delegationId) {
      const row = get<NodeRow>(`${SELECT_NODES} WHERE w.delegation_id = ?`, delegationId)
      return row === undefined ? undefined : nodeOf(row)
    },
    nodeByAgent(agentId) {
      const row = get<NodeRow>(`${SELECT_NODES} WHERE w.assignee_id = ? ORDER BY w.at DESC`, agentId)
      return row === undefined ? undefined : nodeOf(row)
    },
    listNodes(collaborationId) {
      return all<NodeRow>(`${SELECT_NODES} WHERE w.collab_id = ? ORDER BY w.at ASC, w.node_id ASC`, collaborationId).map(nodeOf)
    },
    readyNodes(collaborationId) {
      const nodes = this.listNodes(collaborationId)
      const passedIds = new Set(nodes.filter(n => n.state === 'pass').map(n => n.nodeId))
      return nodes.filter(n => n.state === 'working' && n.assignee === undefined && n.dependsOn.every(dep => passedIds.has(dep)))
    },
    allPassed(collaborationId) {
      const nodes = this.listNodes(collaborationId)
      return nodes.length > 0 && nodes.every(n => n.state === 'pass')
    },
    isAuthorized(collaborationId) {
      const row = get<{ authorized_at: number | null }>(`SELECT authorized_at FROM ${WORK_GRAPH_META_TABLE} WHERE collab_id = ?`, collaborationId)
      return row?.authorized_at != null
    },
    authorize(collaborationId, at) {
      run(`INSERT OR REPLACE INTO ${WORK_GRAPH_META_TABLE} (collab_id, authorized_at) VALUES (?, ?)`, collaborationId, at)
    },
    clearNodes(collaborationId) {
      db.transaction(() => {
        run(`DELETE FROM ${WORK_NODES_TABLE} WHERE collab_id = ?`, collaborationId)
        run(`DELETE FROM ${WORK_GRAPH_META_TABLE} WHERE collab_id = ?`, collaborationId)
      })()
    },
    latestGraphAt(collaborationId) {
      // ⚠️ MAX() 聚合无行时也返回一行（at = NULL）——把 NULL 折回 undefined。
      return get<{ at: number | null }>(`SELECT MAX(at) AS at FROM ${WORK_NODES_TABLE} WHERE collab_id = ?`, collaborationId)?.at ?? undefined
    },
    appendVerification(verification) {
      run(`INSERT OR REPLACE INTO ${WORK_VERIFICATIONS_TABLE} (delegation_id, node_id, at, data) VALUES (?,?,?,?)`,
        verification.delegationId, verification.nodeId, verification.at, JSON.stringify(verification))
    },
    verificationsFor(delegationId) {
      return all<{ data: string }>(`SELECT data FROM ${WORK_VERIFICATIONS_TABLE} WHERE delegation_id = ? ORDER BY at ASC`, delegationId)
        .map(row => JSON.parse(row.data) as DeliveryVerification)
    },
  }
}
