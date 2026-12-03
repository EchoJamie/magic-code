import type {
  AgentIdentity, Collaboration, CollaborationRecords, Delegation, DeliveryPack,
  ExecutionAdmission, NativePendingDelivery, NativeWork, NativeWorkGraph,
  NativeWorkNode, NativeWorkNodeDelivery, NativeWorkNodeDisplayState,
  NativeWorkNodeUsage, NativeWorkNodeVerification, RunState, SessionId,
  Timestamp, WorkNode,
} from '@magic/contracts'
import type { RecordsStore } from '@magic/data'

export type CollaborationNativeGroup = {
  readonly collaboration: Collaboration
  readonly members: readonly AgentIdentity[]
  readonly delegations: readonly Delegation[]
  readonly executions: readonly ExecutionAdmission[]
}

export type CollaborationNativeSnapshot = {
  /** 本拍已知目录及成员；异步读目录期间出现的新会话留到下一拍。 */
  readonly sessions: readonly SessionId[]
  /** manager 同拍取这些事实与 runs，计算整项工作停止版本。 */
  readonly groups: readonly CollaborationNativeGroup[]
}

/** 必须在 await projectWorks 前，与 runs / 整项 stop gen 一起同步捕获。 */
export type MergeOptions = {
  readonly now?: number
  /** 交付待确认超时（N9；缺省不推导超时字样）。 */
  readonly ackTimeoutMs?: number
}

export function captureCollaborationNative(
  records: CollaborationRecords,
  sessions: readonly SessionId[],
): CollaborationNativeSnapshot {
  const known = new Set(sessions)
  const groups = new Map<string, CollaborationNativeGroup>()
  for (const session of sessions) {
    const collaboration = records.collaborationForSession(session)
    if (collaboration === undefined || groups.has(collaboration.collaborationId)) continue
    const id = collaboration.collaborationId
    const members = records.listMembers(id)
    known.add(collaboration.originSessionId)
    for (const member of members) known.add(member.sessionId)
    groups.set(id, {
      collaboration, members, delegations: records.listDelegations(id),
      executions: records.listExecutions(id),
    })
  }
  return { sessions: [...known], groups: [...groups.values()] }
}

/** 纯投影，不读取后来的记录或停止版本，不写事项、不推断产物已验收。 */
export function mergeCollaborationNative(
  works: readonly NativeWork[],
  snapshot: CollaborationNativeSnapshot,
  options?: MergeOptions,
): readonly NativeWork[] {
  const known = new Set(snapshot.sessions)
  const bySession = new Map(works.filter(work => known.has(work.session)).map(work => [work.session, work]))
  const groupFor = new Map<SessionId, CollaborationNativeGroup>()
  for (const group of snapshot.groups) {
    groupFor.set(group.collaboration.originSessionId, group)
    for (const member of group.members) groupFor.set(member.sessionId, group)
  }
  const emitted = new Set<CollaborationNativeGroup>()
  const result: NativeWork[] = []
  for (const work of bySession.values()) {
    const group = groupFor.get(work.session)
    if (group === undefined) result.push(work)
    else if (!emitted.has(group)) {
      emitted.add(group)
      result.push(mergeGroup(group, bySession, options))
    }
  }
  for (const group of snapshot.groups) if (!emitted.has(group)) result.push(mergeGroup(group, bySession, options))
  return result
}

export type MemberRowShape = {
  readonly state: RunState
  readonly since?: number
  readonly action?: string
  readonly reason?: string
}

/**
 * **成员格的归并语义**（唯一实现，两处共用）——TUI 的 collaboration.view 与 App 的
 * native 投影对同一成员格必须给出同一句话（P12/P25）。执行在飞（active execution）
 * 而行已 idle/stopped，或行缺席 ⇒ unknown（降级）。
 */
export function mergeMemberState(
  row: MemberRowShape | undefined,
  execution: ExecutionAdmission | undefined,
): { state: RunState; action?: string; reason?: string } {
  const unknown = row === undefined
    || (execution !== undefined && ['idle', 'stopped'].includes(row.state))
  if (unknown) {
    return { state: 'unknown', reason: execution?.reason ?? '成员状态待核实' }
  }
  return {
    state: row.state,
    ...(row.action === undefined ? {} : { action: row.action }),
    ...(row.reason === undefined ? {} : { reason: row.reason }),
  }
}

/** 交付待确认的呈现（N9 收敛）：now 与 ackTimeoutMs **成对传**才判超时（缺任一不判——防缺省陷阱），仍给「待认收」。 */
export function deliveryAwaitText(deliveredAt: Timestamp, now: number | undefined, ackTimeoutMs?: number): string {
  const timedOut = ackTimeoutMs !== undefined && now !== undefined && now - deliveredAt > ackTimeoutMs
  return timedOut ? '已交付，未认收（超时）' : '已交付，待主会话认收'
}

/** 工作图节点显示态纯派生（§2.2：绝不落库，由节点状态、依赖、绑定、委派、执行与核验纯派生）。 */
export function deriveWorkNodeDisplayState(
  node: WorkNode,
  nodesById: ReadonlyMap<string, WorkNode>,
  delegation: Delegation | undefined,
  hasActiveExecution: boolean,
): NativeWorkNodeDisplayState {
  if (node.state === 'pass') return 'passed'
  if (delegation?.state === 'delivered' && delegation.receivedAt === undefined) return 'awaiting-review'
  if (node.dependsOn.some(dep => nodesById.get(dep)?.state !== 'pass')) return 'pending'
  if (node.assignee === undefined) return 'ready'
  if (hasActiveExecution || delegation === undefined || ['queued', 'clarification', 'accepted'].includes(delegation.state)) {
    return 'running'
  }
  return 'rework'
}

/** 从记录读取结构化交付包正文（与 work-coordination.ts `deliveryPackOf` 口径对齐）。 */
export function readDeliveryPack(
  store: Pick<RecordsStore, 'collaboration'>,
  memberId: string,
  delegation: Delegation,
): Omit<DeliveryPack, 'nodeId'> | undefined {
  if (delegation.deliveryMessageId === undefined) return undefined
  const message = store.collaboration.readMessage(memberId, delegation.deliveryMessageId)
  if (message === undefined) return undefined
  for (const part of message.body) {
    if (part.kind !== 'text') continue
    try {
      const raw = JSON.parse(part.text) as { conclusion?: unknown; artifacts?: unknown; unresolved?: unknown }
      if (typeof raw === 'object' && raw !== null && typeof raw.conclusion === 'string') {
        return {
          conclusion: raw.conclusion,
          artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.filter((a): a is string => typeof a === 'string') : [],
          ...(Array.isArray(raw.unresolved) ? { unresolved: raw.unresolved.filter((a): a is string => typeof a === 'string') } : {}),
        }
      }
    } catch {
      return { conclusion: part.text, artifacts: [] }
    }
  }
  return undefined
}

/** 收集绑定工作图成员节点的模型用量摘要。 */
export async function collectWorkNodeUsage(
  store: RecordsStore,
  group: CollaborationNativeGroup,
  nodes: readonly WorkNode[],
): Promise<ReadonlyMap<string, NativeWorkNodeUsage>> {
  const boundNodeByAgent = new Map(
    nodes.filter(n => n.assignee !== undefined).map(n => [n.assignee!.agentId, n.nodeId] as const),
  )
  const reports = new Map<string, { input: number; output: number; total: number; calls: number; hasInput: boolean; hasOutput: boolean; hasTotal: boolean }>()
  const ensure = (nodeId: string) => {
    let bucket = reports.get(nodeId)
    if (bucket === undefined) {
      bucket = { input: 0, output: 0, total: 0, calls: 0, hasInput: false, hasOutput: false, hasTotal: false }
      reports.set(nodeId, bucket)
    }
    return bucket
  }
  for (const member of group.members) {
    const fallbackNode = boundNodeByAgent.get(member.agentId)
    for await (const event of store.serviceFor(member.sessionId).readEvents(member.sessionId)) {
      if (event.kind === 'model.call.start' && fallbackNode !== undefined) {
        ensure(fallbackNode).calls++
      }
      if (event.kind === 'model.usage') {
        const nodeId = event.data.nodeId ?? fallbackNode
        if (nodeId === undefined) continue
        const b = ensure(nodeId)
        b.calls = Math.max(b.calls, b.calls + 0)
        if (event.data.inputTokens !== undefined) { b.input += event.data.inputTokens; b.hasInput = true }
        if (event.data.outputTokens !== undefined) { b.output += event.data.outputTokens; b.hasOutput = true }
        if (event.data.totalTokens !== undefined) { b.total += event.data.totalTokens; b.hasTotal = true }
      }
    }
  }
  const result = new Map<string, NativeWorkNodeUsage>()
  for (const [nodeId, b] of reports) {
    result.set(nodeId, {
      calls: b.calls,
      ...(b.hasInput ? { inputTokens: b.input } : {}),
      ...(b.hasOutput ? { outputTokens: b.output } : {}),
      ...(b.hasTotal ? { totalTokens: b.total } : {}),
    })
  }
  return result
}

export function buildWorkGraphNative(
  store: RecordsStore,
  group: CollaborationNativeGroup,
  nodes: readonly WorkNode[],
  usageByNode?: ReadonlyMap<string, NativeWorkNodeUsage>,
): NativeWorkGraph | undefined {
  if (nodes.length === 0) return undefined
  const authorized = store.workGraph.isAuthorized(group.collaboration.collaborationId)
  const nodesById = new Map(nodes.map(n => [n.nodeId, n] as const))
  const membersByAgent = new Map(group.members.map(m => [m.agentId, m] as const))
  const delegationsById = new Map(group.delegations.map(d => [d.delegationId, d] as const))
  const activeAgents = new Set(group.executions.filter(e => e.state !== 'finished').map(e => e.agentId))

  const projected: NativeWorkNode[] = nodes.map((node) => {
    const assignee = node.assignee === undefined ? undefined : membersByAgent.get(node.assignee.agentId)
    const delegation = node.assignee?.delegationId === undefined ? undefined : delegationsById.get(node.assignee.delegationId)
    const hasActiveExecution = node.assignee !== undefined && activeAgents.has(node.assignee.agentId)
    const displayState = deriveWorkNodeDisplayState(node, nodesById, delegation, hasActiveExecution)

    let delivery: NativeWorkNodeDelivery | undefined
    if (delegation !== undefined) {
      const pack = node.assignee === undefined ? undefined : readDeliveryPack(store, node.assignee.agentId, delegation)
      delivery = {
        state: delegation.state,
        ...(pack === undefined ? {} : {
          conclusion: pack.conclusion,
          artifacts: pack.artifacts,
          ...(pack.unresolved === undefined ? {} : { unresolved: pack.unresolved }),
        }),
        ...(delegation.deliveredAt === undefined ? {} : { deliveredAt: delegation.deliveredAt }),
        ...(delegation.receivedAt === undefined ? {} : { receivedAt: delegation.receivedAt }),
      }
    }

    let verification: NativeWorkNodeVerification | undefined
    if (node.assignee?.delegationId !== undefined) {
      const latest = store.workGraph.verificationsFor(String(node.assignee.delegationId)).at(-1)
      if (latest !== undefined) {
        verification = {
          at: latest.at,
          satisfied: latest.satisfied,
          missing: latest.missing,
          uncertain: latest.uncertain,
          ...(latest.commandChecks === undefined ? {} : { commandChecks: latest.commandChecks }),
        }
      }
    }

    const usage = usageByNode?.get(node.nodeId)
    return {
      nodeId: node.nodeId,
      scope: node.scope,
      expects: node.expects,
      state: node.state,
      displayState,
      dependsOn: node.dependsOn,
      tools: node.instantiateSpec.tools,
      ...(node.instantiateSpec.readPaths === undefined ? {} : { readPaths: node.instantiateSpec.readPaths }),
      ...(node.instantiateSpec.writePaths === undefined ? {} : { writePaths: node.instantiateSpec.writePaths }),
      ...(node.instantiateSpec.verify === undefined ? {} : { verify: node.instantiateSpec.verify }),
      ...(node.assignee === undefined ? {} : {
        assigneeSession: assignee?.sessionId ?? node.assignee.agentSession,
        ...(assignee === undefined ? {} : { assigneeName: assignee.name }),
        ...(node.assignee.delegationId === undefined ? {} : { delegationId: node.assignee.delegationId }),
      }),
      ...(delivery === undefined ? {} : { delivery }),
      ...(verification === undefined ? {} : { verification }),
      ...(usage === undefined ? {} : { usage }),
    }
  })

  return {
    collaborationId: group.collaboration.collaborationId,
    authorized,
    nodes: projected,
  }
}

export function collectPendingDeliveries(
  store: RecordsStore,
  group: CollaborationNativeGroup,
  nodes: readonly WorkNode[],
): readonly NativePendingDelivery[] {
  const membersByAgent = new Map(group.members.map(m => [m.agentId, m] as const))
  const nodeByDelegation = new Map(
    nodes.filter(n => n.assignee?.delegationId !== undefined).map(n => [n.assignee!.delegationId!, n.nodeId] as const),
  )
  return group.delegations
    .filter(d => d.delegatorId === group.collaboration.coordinatorId && d.state === 'delivered' && d.deliveryMessageId !== undefined && d.receivedAt === undefined)
    .map((d): NativePendingDelivery => {
      const member = membersByAgent.get(d.assigneeId)
      const pack = readDeliveryPack(store, d.assigneeId, d)
      const nodeId = nodeByDelegation.get(d.delegationId)
      return {
        delegationId: d.delegationId,
        memberName: member?.name ?? d.assigneeId,
        memberSession: member?.sessionId ?? d.assigneeId,
        scope: d.scope,
        ...(pack === undefined ? {} : {
          conclusion: pack.conclusion,
          artifacts: pack.artifacts,
        }),
        ...(d.deliveredAt === undefined ? {} : { deliveredAt: d.deliveredAt }),
        ...(nodeId === undefined ? {} : { nodeId }),
      }
    })
}

function mergeGroup(group: CollaborationNativeGroup, bySession: ReadonlyMap<SessionId, NativeWork>, options?: MergeOptions): NativeWork {
  const { collaboration, members, delegations, executions } = group
  const root = collaboration.originSessionId
  const coordinator = members.find(member => member.agentId === collaboration.coordinatorId)
  const rootWork = bySession.get(root)
  const sessions = new Set([root, ...members.map(member => member.sessionId)])
  const rows = [...sessions].flatMap(session => { const work = bySession.get(session); return work === undefined ? [] : [work] })
  const memberDetail = (session: SessionId, detail: string): string => session === root
    ? detail : `${members.find(member => member.sessionId === session)?.name ?? '成员'}${detail ? `：${detail}` : ''}`
  const agentDetail = (agentId: string, detail: string): string => {
    const member = members.find(member => member.agentId === agentId)
    return member?.sessionId === root ? detail : `${member?.name ?? '成员'}：${detail}`
  }
  const active = executions.filter(execution => execution.state !== 'finished')
  const pending = delegations.filter(delegation => !['received', 'rejected', 'cancelled'].includes(delegation.state)
    || (delegation.deliveryMessageId !== undefined && delegation.receivedAt === undefined))
  // 「已交付待确认」的呈现（N9）：有 delivered 未 received 的委派时给出收敛提示；
  // 超 ackTimeout 后字样转「已交付，未认收（超时）」，不再算等待中。
  const awaitingReceipt = pending.find(one => one.state === 'delivered' && one.deliveryMessageId !== undefined && one.receivedAt === undefined)
  const awaitReason = awaitingReceipt === undefined ? undefined
    : deliveryAwaitText(awaitingReceipt.deliveredAt ?? awaitingReceipt.at, options?.now, options?.ackTimeoutMs)
  const current = ['unknown', 'stopping', 'running'].flatMap(state => rows.filter(row => row.state === state))[0]
  const unconfirmed = active.find(execution => {
    const member = members.find(member => member.agentId === execution.agentId)
    const row = member === undefined ? undefined : bySession.get(member.sessionId)
    return row === undefined || row.state === 'idle' || row.state === 'stopped'
  })
  const cancelling = active.find(execution => execution.state === 'cancel-requested')
  let status: Pick<NativeWork, 'state' | 'since' | 'affected' | 'action' | 'reason'>
  if (current?.state === 'unknown') {
    status = { state: 'unknown', affected: true, since: current.since,
      reason: memberDetail(current.session, current.reason ?? '执行状态待核实') }
  } else if (unconfirmed !== undefined) {
    status = { state: 'unknown', affected: true, since: unconfirmed.cancelledAt ?? unconfirmed.at,
      reason: agentDetail(unconfirmed.agentId, unconfirmed.reason ?? '执行收尾待核实') }
  } else if (current?.state === 'stopping' || cancelling !== undefined) {
    status = { state: 'stopping', affected: true, since: cancelling?.cancelledAt ?? current?.since ?? collaboration.at,
      reason: cancelling?.reason ?? current?.reason ?? '等待成员退出' }
  } else if (current !== undefined) {
    status = { state: current.state, affected: true, since: current.since,
      ...(current.action === undefined ? {} : { action: memberDetail(current.session, current.action) }),
      ...(current.reason === undefined ? {} : { reason: memberDetail(current.session, current.reason) }) }
  } else if (collaboration.state === 'closed') {
    status = { state: 'idle', affected: false, since: rootWork?.since ?? collaboration.at, reason: '已收尾' }
  } else {
    status = { state: pending.length > 0 || collaboration.state === 'closing' ? 'idle' : rootWork?.state ?? 'idle',
      affected: pending.length > 0 || collaboration.state === 'closing',
      since: rootWork?.since ?? collaboration.at,
      ...(collaboration.state === 'closing' ? { action: '收尾中' } : {}),
      ...(awaitReason !== undefined ? { reason: awaitReason } : {}),
      ...(rootWork?.reason === undefined ? {} : { reason: rootWork.reason }) }
  }
  return {
    background: rows.some(row => row.background === undefined) ? undefined : rows.reduce((sum, row) => sum + (row.background ?? 0), 0),
    session: root, title: rootWork?.title ?? coordinator?.name ?? '未命名工作',
    workspace: rootWork?.workspace ?? coordinator?.workspace ?? [],
    // 成员代次从不冒充整项工作；manager 用此前同拍捕获的整项版本覆盖这一格。
    gen: rootWork?.gen ?? null, ...status,
    ...(rootWork?.git === undefined ? {} : { git: rootWork.git }),
    members: members.map(member => {
      const row = bySession.get(member.sessionId)
      const execution = active.find(one => one.agentId === member.agentId)
      const merged = mergeMemberState(row, execution)
      return {
        session: member.sessionId, name: member.name,
        ...merged,
      }
    }),
    archived: rootWork?.archived ?? false,
    canArchive: rootWork?.canArchive === true && !status.affected,
    terminalOpen: rows.some(row => row.terminalOpen),
    ...(rootWork?.currentNotice === undefined ? {} : { currentNotice: rootWork.currentNotice }),
  }
}
