import type {
  CollabMember,
  EventDataOf,
  KernelEvent,
  StopPhase,
  StopScope,
} from '@magic/protocol'
import { pendingViews } from '@magic/protocol'
import { ARCHIVED_NOTE } from '../session-management.ts'
import {
  actionOf,
  endKindOf,
  isProgress,
  progressOf,
  refresh,
  tailOf,
} from '../facts.ts'
import { captureCollaborationNative } from '../work-coordination-native.ts'
import type { CollaborationNativeGroup } from '../work-coordination-native.ts'
import type { RunRecord } from '../facts.ts'
import { FALLBACK_WORKSPACE_ISOLATION, normalizeCodingInjection } from '../../coding-defaults.ts'
import { existsSync } from 'node:fs'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import { installStopping, type StoppingContext } from './lifecycle-stopping.ts'
import type {
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerStoppingSlice,
} from './context.ts'

export type LifecycleContext =
  & StoppingContext
  & Readonly<Pick<ManagerConnectionsSlice, 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'control'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaborationInputs' | 'questionRequests' | 'scheduler'>>
  & Readonly<Pick<ManagerStoppingSlice, 'stopReports' | 'stopGenerations' | 'stopContent' | 'collaborationStopVersions'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'clearTurnNotice' | 'notify' | 'notifyStop' | 'publishBackground'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'bindEnvironment' | 'spawn'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'cancelQuestion' | 'clearSessionQuestion'>>
  & Pick<ManagerExecutorsSlice, 'worktree'>
  & Pick<ManagerStoppingSlice, 'nextStopRequest' | 'nextStopGeneration'>
  & ManagerLifecycleCapabilities

const COLLABORATION_STOP_VERSIONS_LIMIT = 500

function formatModelErrorReason(data: EventDataOf['model.error']): string {
  const tier = data.tier === 'transient' ? '瞬时' : data.tier === 'context-limit' ? '超限' : '终态'
  const provider = data.provider?.trim() || undefined
  const model = data.model?.trim() || undefined
  const target = provider && model ? `${provider}/${model}` : (model ?? provider)
  const head = target === undefined ? `模型错误（${tier}）` : `模型错误（${tier} · ${target}）`
  return `${head}：${data.message}`
}

/** 执行者交接、停止等待与最终收摊。 */
export function installLifecycle(ctx: LifecycleContext): void {
  const { options, now, store, executors, lastRuns, connections, sessions, control, collaboration, diagnosticLog, identity, stopReports, stopGenerations, stopContent, collaborationStopVersions, questionRequests, collaborationInputs, hooks } = ctx
  const { clients } = connections
  const { workRoot, isArchived } = sessions

  hooks.onKernelEvent(['background.state'], {
    id: 'manager.background-view',
    tier: 'builtin',
    order: -200,
    run({ input: { event } }) {
      if (event.kind !== 'background.state') return
      for (const conn of clients.values()) {
        if (conn.selectedSession !== null && workRoot(conn.selectedSession) === workRoot(event.session)) {
          ctx.publishBackground(conn, event.data.result)
        }
      }
    },
  })

  hooks.onKernelEvent(['model.call.start', 'model.switched'], {
    id: 'manager.session-model',
    tier: 'builtin',
    order: -200,
    run({ input: { executor, event } }) {
      if (executor.readonlyWake) return
      if (event.kind === 'model.switched') {
        if (
          event.data.ok &&
          event.data.choice !== undefined &&
          event.data.provider !== undefined &&
          event.data.model !== undefined &&
          event.data.protocol !== undefined &&
          event.data.endpoint !== undefined
        ) {
          executor.run.model = {
            choice: event.data.choice,
            provider: event.data.provider,
            model: event.data.model,
            protocol: event.data.protocol,
            endpoint: event.data.endpoint,
            ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
          }
        }
        return
      }
      if (event.kind !== 'model.call.start') return
      // 会话模型落账：resume 后管理者的 model.list 自答据此报会话真实模型，而非配置级档位。
      store.setSessionModel(event.session, event.data.model, event.data.provider, event.data.choice)
      if (
        event.data.choice !== undefined &&
        event.data.provider !== undefined &&
        event.data.protocol !== undefined &&
        event.data.endpoint !== undefined
      ) {
        const previous = executor.run.model
        const same = previous !== undefined
          && previous.choice === event.data.choice
          && previous.provider === event.data.provider
          && previous.model === event.data.model
        executor.run.model = {
          choice: event.data.choice,
          provider: event.data.provider,
          model: event.data.model,
          protocol: event.data.protocol,
          endpoint: event.data.endpoint,
          ...(same && previous.reasoning !== undefined ? { reasoning: previous.reasoning } : {}),
        }
      }
    },
  })

  hooks.onKernelEvent(
    ['agent.state', 'message.user', 'turn.start', 'message.assistant', 'error', 'model.error', 'turn.end', 'goal.changed'],
    {
      id: 'manager.notices',
      tier: 'builtin',
      order: -100,
      run({ input: { executor, event } }) {
        const run = executor.run
        switch (event.kind) {
          case 'agent.state':
            if (!run.busy && stopContent.get(run)?.stop !== undefined) {
              queueMicrotask(() => {
                void ctx.notifyStop(run, stopContent.get(run)!.stop!).catch(error => options.log?.(String(error)))
              })
            }
            break
          case 'message.user':
            if (run.session !== null) ctx.clearTurnNotice(run.session, { explicit: true })
            break
          case 'turn.start':
            stopContent.set(run, {})
            if (run.session !== null) {
              ctx.clearTurnNotice(run.session)
              ctx.clearSessionQuestion(run.session)
            }
            break
          case 'message.assistant':
            stopContent.set(run, { ...stopContent.get(run), entry: event.data.entry })
            break
          case 'error':
            stopContent.set(run, { ...stopContent.get(run), event: event.id, error: event.data.message })
            break
          case 'model.error':
            // `model.error` 只在退避耗尽或不可重试时发出，瞬时档同样保留完整错误摘要。
            stopContent.set(run, { ...stopContent.get(run), event: event.id, error: formatModelErrorReason(event.data) })
            break
          case 'turn.end':
            stopContent.set(run, { ...stopContent.get(run), stop: event })
            if (run.session !== null) {
              const current = store.attention.list({ sessions: [workRoot(run.session)] })[0]
              const sameTurnError = event.data.reason === 'error'
                && stopContent.get(run)?.error !== undefined
                && current?.kind === 'failed'
                && current.source?.session === event.session
              // 同一停点重放、本轮错误通知或活在途的 needs-you 保留；新一轮 turn.start 清除旧原因。
              if (!sameTurnError && current?.kind !== 'needs-you' && (current?.source?.session !== event.session || current.fact !== String(event.id))) {
                ctx.clearTurnNotice(run.session)
              }
              if (!event.data.continues && (event.data.reason === 'settled' || event.data.reason === 'error')) {
                queueMicrotask(() => {
                  void ctx.notifyStop(run, event).catch(error => options.log?.(`当前原因读取失败：${String(error)}`))
                })
              }
            }
            break
          case 'goal.changed':
            if (run.session !== null && event.data.lastVerdict?.cause === 'needs-you') {
              ctx.notify(
                run.session,
                'needs-you',
                `goal:needs-you:${event.id}`,
                `/goal 等待你的输入：${event.data.lastVerdict.reason}`,
                { session: run.session, event: event.id },
                event.at,
              )
            }
            break
          default:
            break
        }
      },
    },
  )

  hooks.onKernelEvent(
    ['turn.end', 'agent.state', 'error', 'model.error', 'turn.start', 'tool.decision', 'message.assistant', 'message.user', 'model.usage'],
    {
      id: 'manager.collaboration',
      tier: 'builtin',
      // 协作失败判定读取 manager.notices 写入的 stopContent.error，必须在其后执行。
      order: 0,
      run({ input: { executor, event } }) {
        const run = executor.run
        const shared = event.session === undefined ? undefined : store.collaboration.collabForSession(event.session)
        if (shared === undefined) return
        if (event.kind === 'turn.end' && event.data.reason === 'settled' && !event.data.continues) {
          void collaboration.settled(event.session!, event.turn ?? undefined).catch(error => options.log?.(`成员结算尚未更新：${String(error)}`))
        }
        if (event.kind === 'agent.state' && event.data.state === 'waiting') {
          void collaboration.settled(event.session!).catch(error => options.log?.(`成员等待状态尚未更新：${String(error)}`))
        }
        if (
          (event.kind === 'turn.end' && event.data.reason === 'error' && stopContent.get(run)?.error === undefined)
          || event.kind === 'error'
          || event.kind === 'model.error'
        ) {
          const reason = event.kind === 'error'
            ? event.data.message
            : event.kind === 'model.error'
              ? formatModelErrorReason(event.data)
              : '成员本轮执行失败，请检查状态'
          void collaboration.failed(event.session!, reason).catch(error => options.log?.(`成员失败状态尚未记录：${String(error)}`))
        }
        if (['agent.state', 'turn.start', 'turn.end', 'tool.decision', 'message.assistant', 'message.user', 'model.usage'].includes(event.kind)) {
          collaboration.changed()
        }
      },
    },
  )

  hooks.register('onExecutorRetired', {
    id: 'manager.crash-notice',
    tier: 'builtin',
    order: -100,
    run({ input: { executor, reason, kind } }) {
      if (kind !== 'crashed' || executor.run.session === null) return
      const collab = store.collaboration.collabForSession(executor.run.session)
      const isWorker = collab !== undefined && collab.self.name !== 'coordinator'
      if (!isWorker || executor.run.owned.length > 0) {
        ctx.notify(
          executor.run.session,
          'failed',
          `${executor.gen}@${executor.run.ended?.at ?? now()}`,
          `异常退出：${reason}`,
        )
      }
    },
  })

  const activeCollaboratorsOf = (rootSession: string): readonly string[] => {
    const group = captureCollaborationNative(store.collaboration, [rootSession]).groups[0] as CollaborationNativeGroup | undefined
    if (group === undefined) return []
    return group.members
      .filter(m => {
        if (m.name === 'coordinator') return false
        const live = ctx.liveOf(m.sessionId)
        if (live !== undefined && live.run.ended === undefined) return true
        return m.state === 'working'
      })
      .map(m => m.name)
  }

  const codingInjection = normalizeCodingInjection(options.coding)
  const worktreePort =
    codingInjection.workspaceIsolation ??
    codingInjection.createWorkspaceIsolation?.({
      magicBase: options.magic.base,
      store: store.worktrees,
      now,
      activeCollaboratorCheck: activeCollaboratorsOf,
    }) ??
    FALLBACK_WORKSPACE_ISOLATION
  ctx.worktree = worktreePort

  const stopGeneration = (run: RunRecord): number => {
    let gen = stopGenerations.get(run)
    if (gen === undefined) { gen = ctx.nextStopGeneration++; stopGenerations.set(run, gen) }
    return gen
  }

  function workStopGeneration(session: string,
    group = captureCollaborationNative(store.collaboration, [session]).groups[0] as CollaborationNativeGroup | undefined,
  ): number | null {
    if (group === undefined) {
      const run = ctx.liveOf(session)?.run ?? lastRuns.get(session)
      return run === undefined ? null : stopGeneration(run)
    }
    // 只是停止目标的版本，不另存工作状态；任何成员换代或新输入使旧菜单失效。
    const signature = JSON.stringify([
      group.members.map(member => {
        const run = ctx.liveOf(member.sessionId)?.run ?? lastRuns.get(member.sessionId)
        return [member.name, member.state, run === undefined ? null : stopGeneration(run)]
      }),
    ])
    const previous = collaborationStopVersions.get(group.collabId)
    if (previous?.signature === signature) return previous.gen
    const gen = ctx.nextStopGeneration++
    collaborationStopVersions.delete(group.collabId)
    collaborationStopVersions.set(group.collabId, { signature, gen })
    while (collaborationStopVersions.size > COLLABORATION_STOP_VERSIONS_LIMIT) {
      const oldest = collaborationStopVersions.keys().next().value
      if (oldest === undefined) break
      collaborationStopVersions.delete(oldest)
    }
    return gen
  }

  /** 回一句「停到哪一拍」——按会话 ＋ 范围，话由外壳按它自己的目录拼（见 `wire.ts`）。 */
  function reportStop(
    connId: number,
    session: string,
    scope: StopScope,
    phase: StopPhase,
    note?: string,
  ): void {
    stopReports.get(connId)?.(phase, note)
    clients.get(connId)?.link.send({
      t: 'stopped',
      session,
      scope,
      phase,
      ...(note === undefined ? {} : { note }),
    })
  }

  async function startMember(member: CollabMember, environment?: Readonly<Record<string, string>>): Promise<Executor> {
    if (ctx.stopped) throw new Error('后台服务正在退出')
    if (isArchived(member.sessionId)) throw new Error(ARCHIVED_NOTE)
    let existing = ctx.liveOf(member.sessionId)
    if (existing?.run.stopping) { await cancelMembers([member.sessionId]); existing = ctx.liveOf(member.sessionId) }
    const previous = lastRuns.get(member.sessionId)
    if (existing === undefined && previous !== undefined && (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined)) throw new Error('该成员上一次执行的资源尚未确认释放')
    if (ctx.stopped) throw new Error('后台服务正在退出')
    if (isArchived(member.sessionId)) throw new Error(ARCHIVED_NOTE)
    const rootSession = workRoot(member.sessionId)
    const wtSession = member.workspaceMode === 'worktree' ? member.sessionId : rootSession
    const wtId = store.worktrees.getSessionActiveWorktree(wtSession)
    const activeWt = wtId === null ? undefined : store.worktrees.getWorktree(wtId)
    const activeWorktreeRoot = activeWt !== undefined && activeWt.state === 'active' && existsSync(activeWt.path)
      ? activeWt.path
      : member.workspaceMode === 'worktree' && member.worktreePath !== undefined && existsSync(member.worktreePath)
        ? member.worktreePath
        : undefined
    const metas = await store.listSessions({ ids: [member.sessionId, rootSession] })
    const cwd = metas.find(s => s.id === member.sessionId)?.workspace?.[0]
      ?? metas.find(s => s.id === rootSession)?.workspace?.[0]
      ?? ''
    if (existing === undefined) {
      for (const one of executors) {
        if (
          one.readonlyWake &&
          one.run.session === member.sessionId &&
          one.run.ended === undefined &&
          !one.run.stopping &&
          !one.exited &&
          !(ctx.btw?.hasActiveForks(one) ?? false)
        ) {
          one.run.stopping = true
          send(one, { t: 'bye', why: '成员主会话已恢复执行，回收空闲只读旁路进程' })
          void ctx.runStops.escalateStop(one)
        }
      }
    }
    const executor = existing ?? ctx.spawn({
      session: member.sessionId, explicit: true, cwd,
      ...(environment && { environment }),
      ...(activeWorktreeRoot === undefined ? {} : { activeWorktreeRoot }),
    })
    if (executor === undefined) throw new Error('无法启动成员执行者')
    for (const conn of clients.values()) if (conn.selectedSession === member.sessionId && conn.target !== executor) connections.bind(conn, executor)
    if (!executor.run.ready) await control.waitUntilReady(executor)
    return executor
  }

  async function cancelMembers(sessions: readonly string[]): Promise<void> {
    await Promise.all(sessions.map(session => new Promise<void>((resolve, reject) => {
      const id = ctx.nextStopRequest--
      const timer = setTimeout(() => {
        stopReports.delete(id)
        reject(new Error('成员资源退出尚未核实'))
      }, 30_000)
      stopReports.set(id, (phase, note) => {
        if (phase === 'accepted') return
        clearTimeout(timer)
        stopReports.delete(id)
        if (phase === 'done') resolve()
        else reject(new Error(note ?? '成员资源退出尚未核实'))
      })
      // 与客户端和原生停止复用同一 RunRecord 等待及核销出口。
      stopExecution({ id }, session, 'run')
    })))
  }

  // **停止编排**：runStops 装配/停止标记/整体停止收尾在 lifecycle-stopping.ts。
  const stopping = installStopping(ctx)
  const { stopExecution } = stopping.runStops


  function onExecutorMessage(executor: Executor, message: import('../wire.ts').ExecutorToManager): void {

    switch (message.t) {
      case 'compact.started': control.compactStarted(executor, message.requestId); return
      case 'compact.result': control.compactResult(executor, message.requestId, message.state); return
      case 'memory.tidy.result': control.tidyResult(executor, message.requestId, message.state); return
      case 'btw.state': ctx.btw?.deliverState(executor, message.payload); return
      case 'collaboration.request': {
        const session = executor.run.session
        if (session === null) { send(executor, { t: 'collaboration.reply', requestId: message.requestId, reply: { ok: false, reason: '执行身份尚未绑定' } }); return }
        void collaboration.request(session, message.request).then(reply => {
          send(executor, { t: 'collaboration.reply', requestId: message.requestId, reply })
        })
        return
      }
      case 'input.rejected': {
        // 执行者 closing/archived 分支的显式回执——engine 把已受理的 pending 行转
        // rejected（「已受理后拒」语义）。只认执行者自己绑定会话的输入，不跨会话拒。
        if (message.session !== executor.run.session) return
        store.serviceFor(message.session).inputs.rejectPending(message.ref, message.reason, message.kind)
        executor.companionInputs?.get(message.ref)?.(message.reason)
        const owner = collaborationInputs.get(message.ref)
        if (owner !== undefined && owner.target === message.session) collaborationInputs.delete(message.ref)
        ctx.pushRuns()
        return
      }
      case 'collaboration.configured':
        control.configured(executor, message)
        return
      case 'collaboration.changed':
        collaboration.changed()
        return
      case 'ledger.owned':
        // 子进程账本的自报——管理者照登记收（崩溃后的收回依据就是这份）。
        executor.run.owned = [...message.owned]
        refresh(executor.run, now())
        if (!executor.readonlyWake) {
          ctx.saveRuns()
          ctx.pushRuns()
        }
        return
      case 'assembled':
        if (executor.run.stopping) {
          executor.link.send({ t: 'bye', why: '执行者在就绪前已取消' })
          return
        }
        if (message.session !== null && store.hasSession(message.session)) {
          executor.run.session = message.session
          // 引擎受理首条输入建的会话行 workspace 留 NULL——执行者报出实际根后一次性锚定（只读旁路唤醒绝不写库）。
          if (!executor.readonlyWake && message.workspace.length > 0) {
            store.anchorSessionWorkspace(message.session, message.workspace)
          }
        }
        executor.run.workspace = message.workspace
        if (message.model !== undefined) executor.run.model = message.model
        executor.run.everConnected = true
        executor.run.connected = true
        refresh(executor.run, now())
        if (!executor.readonlyWake) {
          ctx.saveRuns(true)
          ctx.pushRuns()
        }
        return
      case 'ready': {
        if (executor.run.stopping) {
          executor.link.send({ t: 'bye', why: '执行者在就绪前已取消' })
          return
        }
        executor.run.ready = true
        // 先完成接回快照握手（watermark 停在开跑前），再放行 ready 前排队命令与 wake 消费；
        // 否则首轮的 message.user 与首块 model.delta 会先于快照落入 watermark 之前被缓冲过滤丢弃。
        connections.retrySnapshot(executor)
        // ready 位先落（sendToExecutor 的闸门按它放行）——control.ready 的补发队列才能真发出去。
        control.ready(executor)
        // 起来那一刻「正在起执行者」这件事就完了（那一格由 `actionOf` 之外的一处写，
        // 故在这儿清）——`busy` 不动：它说的是**内核**手上有活没有，与本跳无关
        executor.run.action = undefined
        refresh(executor.run, now())
        if (!executor.readonlyWake) {
          // ready 后补发消费信号（不依赖帧缓冲）——账本为真源，执行者从账上捞待办。
          executor.lastWakeAt = now()
          send(executor, { t: 'collaboration.wake' })
          ctx.saveRuns()
          ctx.pushRuns()
        }
        const readyCtx = hooks.runSync('onExecutorReady', {
          ...(executor.run.session === null ? {} : { sessionId: executor.run.session }),
          input: { executor },
        })
        readyCtx.runFinalliesSync()
        return
      }
      case 'bound':
        if (!store.hasSession(message.session)) return
        executor.run.session = message.session
        connections.syncTarget(executor)
        ctx.bindEnvironment(executor, message.session)
        refresh(executor.run, now())
        ctx.saveRuns(true)
        ctx.pushRuns()
        return
      case 'settings.synced': {
        diagnosticLog.write(message.error ? 'warn' : 'debug', 'settings.ack', { ...identity, request: message.request, run: String(executor.gen) })
        control.synced(executor, message)
        return
      }
      case 'mcp.call':
        ctx.mcpHost.handleExecutorCall(executor, message)
        return
      case 'mcp.cancel':
        ctx.mcpHost.handleExecutorCancel(executor, message.requestId)
        return
      case 'mcp.refresh':
        ctx.mcpHost.handleExecutorRefresh(executor)
        return
      case 'heartbeat':
        // 保留为无操作以兼容旧执行者协议帧。
        return
      case 'ev':
        onEvent(executor, message.event)
        return
      case 'done':
        if (!executor.run.ready) {
          for (const conn of connections.watching(executor)) conn.link.send({ t: 'line', text: message.why })
        }
        // **自己受理了收摊**——记成「停止中」，核销等进程真退（见 `retire`）
        stopping.markStopping(executor, message.why)
        return
      case 'stopping':
        stopping.markStopping(executor, message.why)
        return
      case 'snapshot':
        connections.onSnapshot(executor, message.seq, message.snapshot)
        return
      case 'schedule.request': {
        if (ctx.scheduler === undefined) {
          send(executor, { t: 'schedule.reply', requestId: message.requestId, reply: { ok: false, reason: '调度服务不可用' } })
          return
        }
        void ctx.scheduler.handleExecutorMutation(executor, message.request).then(
          reply => send(executor, { t: 'schedule.reply', requestId: message.requestId, reply }),
          error => send(executor, {
            t: 'schedule.reply',
            requestId: message.requestId,
            reply: { ok: false, reason: error instanceof Error ? error.message : String(error) },
          }),
        )
        return
      }
      case 'question.request': {
        const question = message.question
        // 定时任务无人值守执行期禁止挂起交互认证，立即失败以便模型在最终报告中说明阻塞原因。
        if (ctx.scheduler?.isScheduleTurn(executor) === true) {
          send(executor, { t: 'question.answer', answer: { kind: 'secret-auth', requestId: question.requestId, cancelled: true } })
          return
        }
        // 同一 requestId 只认一次；没有窗口看着这一代就当场取消（命令不启动）。
        if (questionRequests.has(question.requestId)) return
        questionRequests.set(question.requestId, { kind: 'secret-auth', executor, question })
        const watchers = connections.watching(executor)
        if (watchers.length === 0 && !ctx.native.hasDesktopObserver) {
          ctx.cancelQuestion(question.requestId, executor)
          return
        }
        for (const conn of watchers) {
          conn.link.send({ t: 'question.request', question })
        }
        if (executor.run.session !== null) {
          ctx.notify(executor.run.session, 'needs-you', `question:${question.requestId}`, `等待 sudo 认证：${question.command}`, { session: executor.run.session }, now())
          ctx.pushRuns(true)
        }
        return
      }
      case 'question.cancel':
        ctx.cancelQuestion(message.requestId, executor)
        return
      case 'worktree.request': {
        const session = executor.run.session
        if (session === null) {
          send(executor, { t: 'worktree.reply', requestId: message.requestId, reply: { ok: false, reason: '执行身份尚未绑定' } })
          return
        }
        const root = workRoot(session)
        void (async (): Promise<import('@magic/protocol').WorktreeOperationReply> => {
          const req = message.request
          switch (req.action) {
            case 'list':
              return { ok: true, list: await worktreePort.list(req) }
            case 'create':
              return worktreePort.create
                ? { ok: true, mutation: await worktreePort.create({ ...req.input, workRoot: root }) }
                : { ok: false, reason: '当前运行环境不支持新建 worktree' }
            case 'switch':
              return worktreePort.switchTo
                ? { ok: true, mutation: await worktreePort.switchTo({ ...req.input, workRoot: root }) }
                : { ok: false, reason: '当前运行环境不支持切换 worktree' }
            case 'leave':
              return worktreePort.leave
                ? { ok: true, mutation: await worktreePort.leave({ ...req.input, workRoot: root }) }
                : { ok: false, reason: '当前运行环境不支持离开 worktree' }
            case 'remove':
              return worktreePort.remove
                ? { ok: true, mutation: await worktreePort.remove({ ...req.input, workRoot: root }) }
                : { ok: false, reason: '当前运行环境不支持移除 worktree' }
            case 'reconcile':
              return { ok: true, reconcile: await worktreePort.reconcileSession(req) }
          }
        })().then(
          reply => {
            if (reply.ok && (reply.mutation?.ok || reply.reconcile !== undefined)) {
              const git = reply.mutation?.git ?? reply.reconcile?.git
              const activePath = reply.mutation?.activeRoot ?? reply.reconcile?.activeRoot
              if (git !== undefined) {
                executor.run.git = git === null ? null : {
                  branch: git.branch,
                  ...(git.shortSha === undefined ? {} : { shortSha: git.shortSha }),
                  repoName: git.repoName,
                  isWorktree: git.isWorktree,
                  path: activePath ?? git.root,
                }
              }
              ctx.pushRuns()
            }
            send(executor, { t: 'worktree.reply', requestId: message.requestId, reply })
          },
          error => {
            send(executor, {
              t: 'worktree.reply',
              requestId: message.requestId,
              reply: { ok: false, reason: error instanceof Error ? error.message : String(error) },
            })
          },
        )
        return
      }
      default:
        return
    }
  }

  /** 一条内核事件——**广播给盯着这一代的窗口**，顺带把登记里那几格更新到与内核一致。 */
  function onEvent(executor: Executor, event: KernelEvent): void {
    // kernel.error 补 tier+消息首句（错误归因需记入日志，便于排查）——
    // 错误文本是代码生成的（classify/describe 脱敏后），属于 diagnostic-log 的「代码内短句」许可。
    const isError = event.kind === 'error'
    diagnosticLog.write(isError ? 'error' : 'trace', `kernel.${event.kind}`, {
      ...identity, run: String(executor.gen), ...(event.session ? { session: event.session } : {}),
      ...(isError ? { reason: (event.data as { message?: string }).message?.slice(0, 120) ?? '未知错误' } : {}),
    })
    // 已核销的执行者的**迟到事件只留诊断**：行上的在途格（busy/turnActive）属于活者，
    // 不因迟到帧翻回「在跑」——投递异步化后，close 前入队的帧会在核销后一拍才到。
    if (executor.run.ended !== undefined) return
    if (executor.readonlyWake) return
    if (event.kind === 'background.state') {
      executor.run.backgroundView = event.data
      refresh(executor.run, now())
      ctx.pushRuns()
      const bgCtx = hooks.runSync('onKernelEvent', {
        ...(executor.run.session === null ? {} : { sessionId: executor.run.session }),
        input: { executor, event },
      })
      bgCtx.runFinalliesSync()
      return
    }
    if (event.kind === 'message.user') {
      for (const ref of event.data.refs ?? []) executor.companionInputs?.get(ref)?.()
    }
    if (event.kind === 'input.settled' && event.data.ref !== undefined) {
      if (!event.data.ok) executor.companionInputs?.get(event.data.ref)?.(event.data.reason ?? '输入未被接收')
      const owner = collaborationInputs.get(event.data.ref)
      if (owner !== undefined) {
        if (event.data.stage !== 'accepted') collaborationInputs.delete(event.data.ref)
        const { ref: _transportRef, ...settled } = event.data
        owner.conn.link.send({
          t: 'ev', gen: owner.conn.target?.gen ?? null, event: {
            ...event, data: { ...settled, ...(owner.ref === undefined ? {} : { ref: owner.ref }) },
          }
        })
        owner.conn.link.send({ t: 'ev', gen: null, event: { session: owner.target, id: 0, at: now(), turn: null, kind: 'input.pending', data: { inputs: pendingViews(store.serviceFor(owner.target).inputs.list()) } } })
        return
      }
    }
    const run = executor.run
    const previousSession = run.session
    const at = now()

    // 会话从事件里认（这就是 `bound` 那条路的日常形态：首条消息一按下回车，
    // 事件就带上了真会话号）——**不另立一份「它现在在哪条会话」的真源**。
    if (event.kind === 'session.state') {
      const active = event.data.active
      run.session = active !== '' && store.hasSession(active) ? active : null
      // 查询/配置动作可能产生临时信封；它不是可恢复的持久会话。
      event = { ...event, session: run.session ?? '', data: { ...event.data, active: run.session ?? '' } }
    } else if (run.session === null && event.session !== '' && store.hasSession(event.session)) {
      run.session = event.session
    }
    // **会话落位即锚定工作区**（三期）：预热件采纳会话的那一拍，它 boot 时报过的
    // 实际根就是这条会话的根——否则会话行的 workspace 一直是 NULL（受理建行时留空）。
    if (run.session !== null && executor.run.workspace.length > 0) {
      const anchored = (store as unknown as { anchorSessionWorkspace?: (session: string, workspace: readonly string[]) => void }).anchorSessionWorkspace
      anchored?.call(store, run.session, executor.run.workspace)
    }
    connections.syncTarget(executor)
    ctx.bindEnvironment(executor, run.session)

    if (run.session !== previousSession) ctx.saveRuns(true)

    switch (event.kind) {
      case 'agent.state':
        run.busy = event.data.state !== 'waiting'
        break
      case 'turn.start':
        stopGenerations.set(run, ctx.nextStopGeneration++)
        run.turnActive = true
        break
      case 'model.delta':
        run.thinking = event.data.channel === 'thinking'
        break
      case 'model.call.end':
      case 'model.error':
        run.thinking = false
        break
      case 'turn.end':
        run.thinking = false
        run.turnActive = false
        run.lastTurn = event.data.reason
        run.lastTurnAt = event.at
        break
      case 'tool.output.delta':
        run.output = { at, sample: tailOf(run.output?.sample, event.data.text) }
        break
      case 'git.state': {
        const g = event.data.git
        run.git = g === null ? null : {
          branch: g.branch,
          ...(g.shortSha === undefined ? {} : { shortSha: g.shortSha }),
          repoName: g.repoName,
          isWorktree: g.isWorktree,
          path: event.data.activeRoot,
        }
        break
      }
      default:
        break
    }

    const action = actionOf(event)
    if (action !== undefined) run.action = action ?? undefined

    if (isProgress(event)) {
      const what = progressOf(event)
      if (what !== undefined) run.progress = { at, what }
    }

    const previousState = run.state
    refresh(run, at)

    // 先运行 onKernelEvent 内置投影（会话模型、MCP 目录、stopContent 与通知清理），
    // 再广播给客户端，确保同步监听器读到的状态与事件一致。
    const evCtx = hooks.runSync('onKernelEvent', {
      ...(run.session === null ? {} : { sessionId: run.session }),
      input: { executor, event },
    })
    evCtx.runFinalliesSync()

    connections.publish(executor, event)

    if (!executor.readonlyWake) {
      ctx.saveRuns()
      // 轮次结束后可立即退出，不能让终端在合并窗口内仍按运行中处理。
      ctx.pushRuns(previousState !== 'idle' && run.state === 'idle')
    }
  }

  function retire(executor: Executor, reason: string): void {
    if (executor.run.ended !== undefined) return
    // 须在 connections.detach 与 executor.link.close 之前取消挂起提问，
    // 否则观察者已被摘除无法收到 question.settled，且链路关闭后不能再发送取消回执。
    for (const [requestId, request] of questionRequests) {
      if (request.executor === executor) ctx.cancelQuestion(requestId, executor)
    }
    if (!executor.readonlyWake) {
      for (const [key, owner] of collaborationInputs) if (owner.target === executor.run.session) {
        collaborationInputs.delete(key)
        owner.conn.link.send({
          t: 'ev', gen: owner.conn.target?.gen ?? null, event: {
            kind: 'input.settled', data: { ok: false, ...(owner.ref === undefined ? {} : { ref: owner.ref }), reason: '输入目标已退出，未确认接收；原稿保留' },
            session: owner.session, id: store.serviceFor(owner.session).nextId(), at: now(), turn: null,
          }
        })
      }
    }
    for (const settle of executor.companionInputs?.values() ?? []) settle(reason)
    ctx.mcpHost.cancelExecutorCalls(executor)
    control.retire(executor, reason)
    ctx.btw?.executorRetired(executor, reason)

    const at = now()
    const kind = executor.run.stopping
      ? // **收摊那一刻这一轮还开着**也算被打断：收尾那两跳可能抢在
      // `turn.end` 前面，光看 `lastTurn` 会把一次真停读成「当前空闲」
      endKindOf(executor.run.lastTurn, executor.run.turnActive)
      : executor.run.lastTurn === 'aborted'
        ? ('aborted' as const)
        : ('crashed' as const)

    executor.run.ended = { at, why: reason, kind }
    // 退役死因落诊断日志——「执行者为什么没了」此前只留在内存行里，随现场清理陪葬。
    diagnosticLog.write(kind === 'crashed' ? 'warn' : 'info', 'executor.retired', { ...identity, run: String(executor.gen), ...(executor.run.session === null ? {} : { session: executor.run.session }), reason: `${kind} · ${reason}` })
    executor.run.reclaimPending = executor.run.owned.length > 0
    executor.run.connected = false
    executor.run.busy = false
    executor.run.turnActive = false
    executor.run.action = undefined
    refresh(executor.run, at)

    executors.delete(executor)

    if (!executor.readonlyWake) {
      // **留一条「最近一次运行」**——列表上「当前/最近状态」那一格要它
      lastRuns.set(executor.run.session ?? executor.executionId, executor.run)
    }

    connections.detach(executor, reason)
    executor.link.close()

    options.log?.(`回收执行进程 #${executor.gen}（${reason}）`)
    if (!executor.readonlyWake) {
      ctx.saveRuns()
      ctx.pushRuns(true)
    }

    if (!executor.readonlyWake) {
      const retiredCtx = hooks.runSync('onExecutorRetired', {
        ...(executor.run.session === null ? {} : { sessionId: executor.run.session }),
        input: { executor, reason, kind },
      })
      retiredCtx.runFinalliesSync()
    }

    // 即使只读旁路实例也必须经 afterEnd -> reclaimRun 回收其拥有的任何自有子进程（如 stdio MCP），
    // 同时由 run.readonlyWake 屏障确保绝不写 runs 表或触发协作退场回调。
    ctx.afterEnd(executor.run)
  }


  ctx.workStopGeneration = workStopGeneration
  ctx.reportStop = reportStop
  ctx.startMember = startMember
  ctx.cancelMembers = cancelMembers
  ctx.onExecutorMessage = onExecutorMessage
  ctx.onEvent = onEvent
  ctx.retire = retire
}
