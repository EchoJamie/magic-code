import type { AgentIdentity, AgentModelConfig, Collaboration, CollaborationRecords, CollaborationReply, CollaborationRequest, Delegation, EntryReference, KnowledgeRecords, KnowledgeReference, RecordsService, StopResult, ToolCall } from '@magic/contracts'
import type { CollaborationBoundary } from '@magic/conversation'
import { validateWorkGraph } from '@magic/contracts'

/**
 * **准入拒绝理由 → 面向模型/用户的文案**（T2.2 · N14）。
 *
 * 账本层的拒绝理由是英文代码 token（`checkAdmission` 的 reason），原样漏进回执就是
 * 一句谁也读不懂的话。N14 的定案：准入失败＝**这一轮没有开始执行**（输入还在账本上，
 * 会自动继续——engine 对账兜底补发），用户的动作是**立即再试**（触发 consume，非 retry
 * ——输入没失败过，retry 是错误出口）。未知 token 原样带出（不吞原因）。
 */
function admissionRefusalOf(reason: string): string {
  const cause =
    reason === 'host admission closed' ? '后台服务正在退出'
    : reason === 'collaboration or agent admission closed' ? '协作已停用或当前成员已不可接收新任务'
    : reason === 'delegation not accepted or cancelled' ? '当前委派未接受或已取消'
    : reason === 'active delegation binding required' ? '这一成员须先接受委派，才能执行工作操作'
    : reason === 'cancellation settling' ? '停止请求正在收尾'
    : reason
  return (
    `这一轮没有开始执行（${cause}）——这一条会自动继续，不需要重发。` +
    '需要用户：可在输入管理里「立即再试」（立即处理这条输入；不是重试——它没有失败过）。'
  )
}

/** 每个执行实例只认自己的持久身份。模型参数没有重绑身份/委派的入口。 */
export function createCollaborationBoundary(input: {
  readonly records: CollaborationRecords
  readonly workGraph?: {
    readonly listNodes: (collaborationId: string) => readonly import('@magic/contracts').WorkNode[]
    readonly nodeByAgent: (agentId: string) => import('@magic/contracts').WorkNode | undefined
    readonly verificationsFor?: (delegationId: string) => readonly import('@magic/contracts').DeliveryVerification[]
  } | undefined
  readonly ownNoteCall?: (call: ToolCall) => boolean
  readonly materials?: Pick<RecordsService, 'readEntries'>
  readonly knowledge?: KnowledgeRecords
  readonly session: string
  readonly runId: string
  readonly model: () => AgentModelConfig | undefined
  /** 装配端提供与模型工具和运行时相同的可用集合；此处仅叠加生命周期准入。 */
  readonly tools: () => readonly string[] | undefined
  readonly changed: () => void
  readonly now: () => number
  /**
   * **账本写经帧**（T2.2 · engine 唯一写者）——给了就把能异步走的写（consumeInbox /
   * publishConstraint / markIncluded）改经 collaboration.request 帧；缺省＝直写
   * （单机 cli 形态：engine 与执行者同体，写权不跨进程）。同步签名约束的写点
   * （beginExecution/finishExecution——工具域钩子是同步的）本轮保持直写，见报备。
   */
  readonly write?: (request: import('@magic/contracts').CollaborationRequest) => Promise<import('@magic/contracts').CollaborationReply>
}) {
  const resourceControl = (name: string) => name === 'background_stop' || name === 'background_wait'
  const agentCoordinationTools = new Set([
    'agent_list', 'agent_output', 'create_agent', 'send_message', 'deliver_work', 'respond_task', 'stop_agent', 'consult_arcane', 'work_graph',
    'agent_message', 'agent_control',
  ])
  const coordinating = (call?: ToolCall) => call === undefined || agentCoordinationTools.has(call.name) || ['plan_read', 'plan_update', 'history_read', 'source_read'].includes(call.name) || input.ownNoteCall?.(call) === true || resourceControl(call.name)
  const records = input.records
  /** 经帧的账本写；没接帧＝直写（单机形态）。失败原样抛——调用方按各自语义处置。 */
  const writeViaFrame = async (request: import('@magic/contracts').CollaborationRequest): Promise<import('@magic/contracts').CollaborationReply | undefined> => {
    if (input.write === undefined) return undefined
    const reply = await input.write(request)
    if (!reply.ok) throw new Error(reply.reason)
    return reply
  }
  const actor = (): AgentIdentity | undefined => {
    const existing = records.agentForSession(input.session)
    if (existing !== undefined) return existing
    const model = input.model()
    if (model === undefined) return undefined
    return records.registerAgent({ operationId: `identity:${input.session}`, sessionId: input.session,
      name: '入口', role: '', model, at: input.now() })
  }
  const binding = () => {
    const self = actor()
    if (self?.collaborationId === undefined) return undefined
    const collaboration = records.getCollaboration(self.collaborationId)
    if (collaboration === undefined) return undefined
    const delegation = records.listDelegations(collaboration.collaborationId).find(d => d.assigneeId === self.agentId && d.state === 'accepted')
    return { self, collaboration, delegation }
  }
  type Provided = (references: readonly KnowledgeReference[]) => void
  const description = async (text: string | undefined, source: EntryReference | undefined, provided?: Provided): Promise<string | undefined> => {
    if (text === undefined || source === undefined || input.materials === undefined) return text
    for await (const entry of input.materials.readEntries(source.sessionId, { from: source.entryId, to: source.entryId })) {
      const references = entry.payload !== undefined && 'knowledge' in entry.payload ? entry.payload.knowledge ?? [] : []
      provided?.(references)
    }
    return text
  }
  const scopeSource = (delegation: Delegation) => records.readMessage(delegation.assigneeId, delegation.delegationId)?.generatedFrom
  const projectDelegation = async (delegation: Delegation, provided?: Provided): Promise<Delegation> => ({ ...delegation,
    scope: (await description(delegation.scope, scopeSource(delegation), provided))!, reason: await description(delegation.reason, delegation.reasonFrom, provided) })
  const projectAgent = async (agent: AgentIdentity, provided?: Provided): Promise<AgentIdentity> => {
    const original = agent.collaborationId === undefined ? undefined : records.listDelegations(agent.collaborationId).find(d => d.assigneeId === agent.agentId)
    return { ...agent, responsibility: await description(agent.responsibility, original === undefined ? undefined : scopeSource(original), provided) }
  }
  const boundary: CollaborationBoundary = {
    async consume() {
      const state = binding()
      if (state === undefined) return false
      // **消费写经帧**（T2.2）：engine 是收件箱唯一写者——经帧消费；直写只在单机形态。
      // 消费后的本地重读（inbox 窄口）给 changed 与「有待并入」判定——读照旧直读。
      if (input.write !== undefined) {
        await writeViaFrame({ action: 'consumeInbox', operationId: `inbox:${input.session}:${crypto.randomUUID()}`, at: input.now() })
      } else {
        records.consumeInbox(state.self.agentId, input.now())
      }
      if (records.inbox(state.self.agentId).some(item => item.state === 'consumed' && item.includedAt === undefined)) input.changed()
      return records.inbox(state.self.agentId).some(item => item.state === 'consumed' && item.includedAt === undefined
        && records.readMessage(state.self.agentId, item.messageId)?.purpose !== 'receipt')
    },
    async context(provided) {
      const state = binding()
      if (state === undefined) return undefined
      const { self, collaboration, delegation } = state
      const allDelegations = records.listDelegations(collaboration.collaborationId)
      const assignments = await Promise.all(allDelegations.filter(d =>
        (d.assigneeId === self.agentId || d.delegatorId === self.agentId) && !['received', 'rejected', 'cancelled'].includes(d.state))
        .map(d => projectDelegation(d, provided)))
      const constraints = records.listConstraints(collaboration.collaborationId).filter(c => c.active &&
        (c.affectedAgents === undefined || c.affectedAgents.includes(self.agentId)))
      const displayedSelf = await projectAgent(self, provided)
      const current = assignments.find(item => item.delegationId === delegation?.delegationId)
      const graphLine = (() => {
        if (input.workGraph === undefined) return undefined
        const nodes = input.workGraph.listNodes(collaboration.collaborationId)
        if (nodes.length === 0) return undefined
        const passedIds = new Set(nodes.filter(n => n.state === 'pass').map(n => n.nodeId))
        if (self.agentId === collaboration.coordinatorId) {
          const passed = nodes.filter(n => n.state === 'pass').map(n => n.nodeId)
          const ready = nodes.filter(n => n.state === 'working' && n.assignee === undefined && n.dependsOn.every(d => passedIds.has(d))).map(n => n.nodeId)
          const running = nodes.filter(n => n.state === 'working' && n.assignee !== undefined).map(n => n.nodeId)
          const blocked = nodes.filter(n => n.state === 'working' && !n.dependsOn.every(d => passedIds.has(d))).map(n => n.nodeId)
          const lines = [`工作图态势：共 ${nodes.length} 节点（已通过 ${passed.length}：${passed.join('、') || '无'}；就绪待实例化：${ready.join('、') || '无'}；执行中：${running.join('、') || '无'}；待上游：${blocked.join('、') || '无'}）`]
          // 验收点聚合（§6.3）：交付包 + 核验差距清单 + 节点验收标准
          const pendingAccept = nodes.filter(n => n.state === 'working' && n.assignee?.delegationId !== undefined).flatMap(node => {
            const del = allDelegations.find(d => d.delegationId === node.assignee!.delegationId && d.state === 'delivered')
            if (del === undefined) return []
            const msg = del.deliveryMessageId === undefined ? undefined : records.readMessage(self.agentId, del.deliveryMessageId)
            const packText = msg?.body.find(p => p.kind === 'text')?.text
            let packSummary = packText ?? '无交付摘要'
            if (packText !== undefined) {
              try {
                const raw = JSON.parse(packText) as { conclusion?: string; artifacts?: string[]; unresolved?: string[] }
                packSummary = `结论：${raw.conclusion ?? '无'}；产物：${raw.artifacts?.join('、') || '无'}${raw.unresolved?.length ? `；未决：${raw.unresolved.join('、')}` : ''}`
              } catch { /* 非 JSON 正文保留原文 */ }
            }
            const verification = input.workGraph?.verificationsFor?.(String(del.delegationId)).at(-1)
            const checksSummary = verification?.commandChecks?.length
              ? `；验证命令：${verification.commandChecks.filter(c => c.exitCode === 0).length}/${verification.commandChecks.length} 通过`
              : ''
            const verifySummary = verification === undefined
              ? '核验记录：无'
              : `核验：满足[${verification.satisfied.join('；') || '无'}]，缺项[${verification.missing.join('；') || '无'}]，存疑[${verification.uncertain.join('；') || '无'}]${checksSummary}`
            return [`待验收聚合[${node.nodeId}]：验收标准=${node.expects}｜${packSummary}｜${verifySummary}`]
          })
          const validation = validateWorkGraph(nodes)
          const preflightLine = validation.ok ? [] : [`工作图预检未通过（${validation.issues.length} 项）：${validation.issues.map(i => i.detail).join('；')}`]
          return [...lines, ...preflightLine, ...pendingAccept].join('\n')
        }
        const myNode = input.workGraph.nodeByAgent(self.agentId)
        if (myNode === undefined) return undefined
        const upstream = myNode.dependsOn.map(depId => {
          const dep = nodes.find(n => n.nodeId === depId)
          return `${depId}(${dep?.state ?? '未知'})`
        }).join('、') || '无'
        const downstream = nodes.filter(n => n.dependsOn.includes(myNode.nodeId)).map(n => n.nodeId).join('、') || '无'
        return `我的图位：节点 ${myNode.nodeId}（${myNode.state}）｜范围：${myNode.scope}｜验收：${myNode.expects}｜上游：${upstream}｜下游等待：${downstream}`
      })()
      return `身份：${self.name}（${self.agentId}）。协调者：${collaboration.coordinatorId}。\n` +
        `原交代：${collaboration.origin.sessionId}#${collaboration.origin.entryId}\n` +
        `职责：${displayedSelf.responsibility ?? self.role}\n` +
        `当前委派：${delegation === undefined ? self.agentId === collaboration.coordinatorId ? '原入口负责推进、核验与整合，可自行执行原交代范围内的工作' : '尚无已接受委派；只能判断和澄清，不执行工作操作' : `${delegation.delegationId} · ${current?.scope}`}\n` +
        `未结束请求：${JSON.stringify(assignments)}\n` +
        `共同约束消息：${constraints.map(c => c.messageId).join('、') || '无'}` +
        (graphLine === undefined ? '' : `\n${graphLine}`)
    },
    admit(call) {
      const state = binding()
      if (state === undefined) return undefined
      if (call !== undefined) {
        const allowed = input.tools()
        if (allowed !== undefined && !allowed.includes(call.name)) return `当前执行者没有开放工具 ${call.name}`
      }
      const decision = records.checkAdmission(state.self.agentId, state.delegation?.delegationId,
        coordinating(call) ? 'coordination' : 'work')
      return decision.allowed ? undefined : admissionRefusalOf(decision.reason)
    },
    requested(messageIds = []) {
      const state = binding()
      if (state === undefined || messageIds.length === 0) return
      const consumed = new Set(records.inbox(state.self.agentId).filter(i => i.state === 'consumed').map(i => i.messageId))
      const included = messageIds.filter(id => consumed.has(id))
      if (included.length === 0) return
      // **标记写经帧**（T2.2）；`requested` 是同步签名（`CollaborationBoundary`），经帧走
      // fire-and-forget——includedAt 是呈现态标记（P2「已并入当前轮」），非消费事实，
      // 丢失的代价是呈现缺痕而非事实丢失；事实（consume 的 turn）已在账本事务里。
      if (input.write !== undefined) {
        void writeViaFrame({ action: 'markIncluded', operationId: `included:${input.session}:${crypto.randomUUID()}`, messageIds: included, at: input.now() })
          .catch(() => { /* 迟到的标记不补发——下一轮请求真回来后会重算 */ })
      } else {
        records.markIncluded(state.self.agentId, included, input.now())
      }
      input.changed()
    },
    async userInput(entryId, shared) {
      if (!shared) return
      const state = binding()
      if (state === undefined) throw new Error('当前会话尚未展开协作')
      const source = { sessionId: input.session, entryId }
      const request = { action: 'publishConstraint', operationId: `user:${input.session}:${entryId}`,
        source, body: [{ kind: 'entry', ref: source }], at: input.now() } as import('@magic/contracts').CollaborationRequest
      if (input.write !== undefined) {
        // **约束写经帧**（T2.2）——用户来源的事实写，await 兑现（失败上抛，消费方配对失败）。
        // ⚠️ **不能 void**（P0 修复）：丢掉 Promise 会让发布失败变成未处理的异步拒绝，
        // 消费方的 try/catch 永远接不到，输入却被当成已收下。
        await writeViaFrame(request)
      } else {
        records.publishConstraint(state.self.agentId, {
          operationId: `user:${input.session}:${entryId}`,
          source, body: [{ kind: 'entry', ref: source }], at: input.now(),
        })
      }
      input.changed()
    },
  }
  return {
    boundary,
    actor,
    /** 模型查询与系统描述使用同一投影；原始消息的显式 read 仍由消息依赖链处理。 */
    async projectReply(request: CollaborationRequest, reply: CollaborationReply): Promise<CollaborationReply> {
      if (!reply.ok || reply.value === undefined || reply.value === null) return reply
      const references = new Map((reply.knowledge ?? []).map(reference => [`${reference.id}\0${reference.revision}`, reference]))
      const provided: Provided = items => { for (const item of items) references.set(`${item.id}\0${item.revision}`, item) }
      let value = reply.value
      if (request.action === 'list') {
        const list = value as { self: AgentIdentity; members: readonly AgentIdentity[]; collaboration?: Collaboration; delegations?: readonly Delegation[] }
        value = { ...list, self: await projectAgent(list.self, provided), members: await Promise.all(list.members.map(agent => projectAgent(agent, provided))),
          ...(list.delegations === undefined ? {} : { delegations: await Promise.all(list.delegations.map(d => projectDelegation(d, provided))) }) }
      } else if (request.action === 'output') {
        const output = value as { member: AgentIdentity }
        value = { ...output, member: await projectAgent(output.member, provided) }
      } else if (request.action === 'spawn') {
        const spawned = value as { agent: AgentIdentity; delegation: Delegation }
        value = { ...spawned, agent: await projectAgent(spawned.agent, provided), delegation: await projectDelegation(spawned.delegation, provided) }
      } else if (request.action === 'delegate' || request.action === 'receive') value = await projectDelegation(value as Delegation, provided)
      else if (request.action === 'respond') {
        const response = value as { delegation: Delegation; reason?: string }
        value = { ...response, delegation: await projectDelegation(response.delegation, provided), reason: await description(response.reason, request.generatedFrom, provided) }
      } else if (request.action === 'close') {
        const response = value as { pending: readonly Delegation[] }
        value = { ...response, pending: await Promise.all(response.pending.map(d => projectDelegation(d, provided))) }
      } else if (request.action === 'stop') {
        const stopped = value as StopResult
        value = { ...stopped, executions: await Promise.all(stopped.executions.map(async execution => ({ ...execution, reason: await description(execution.reason, execution.reasonFrom, provided) }))) }
      }
      return { ok: true, value, ...(references.size ? { knowledge: [...references.values()] } : {}) }
    },
    begin(call?: ToolCall): () => void {
      const state = binding()
      if (state === undefined) return () => undefined
      if (call !== undefined && !coordinating(call) && records.inbox(state.self.agentId).some(i => i.state === 'pending' && records.readMessage(state.self.agentId, i.messageId)?.purpose !== 'receipt')) throw new Error('等待期间收到新交代；先重新判断，再执行工具')
      const problem = boundary.admit(call)
      if (problem !== undefined) throw new Error(problem)
      const operationId = `${input.runId}:${crypto.randomUUID()}`
      records.beginExecution(state.self.agentId, { operationId, at: input.now(), runId: input.runId,
        kind: call === undefined ? 'model' : 'tool',
        mode: coordinating(call) ? 'coordination' : 'work',
        ...(state.delegation === undefined ? {} : { delegationId: state.delegation.delegationId }),
      })
      return () => { records.finishExecution(operationId); input.changed() }
    },
  }
}
