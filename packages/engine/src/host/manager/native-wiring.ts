/**
 * 原生服务端接线、运行时状态读口与原生操作处理器（问题答复、`/goal` 控制与停止转发）。
 */
import type { QuestionAnswer, StopPhase } from '@magic/protocol'
import { sendToExecutor as send } from '../executor-control.ts'
import { createNativeServer, type NativeRemoteRouter } from '../native-server.ts'
import { captureCollaborationNative, mergeCollaborationNative } from '../work-coordination-native.ts'
import { broadcastGoal, type BroadcastGoalContext } from './commands-input.ts'
import { companion, scheduleSummary, type CompanionContext, type ScheduleSummaryContext } from './companion.ts'
import type {
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntime,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  Native,
} from './context.ts'
import { nativeSessionPage, type NativeSessionPageContext } from './projection.ts'

export type ManagerRuntimeReadContext =
  & Readonly<Pick<ManagerConnectionsSlice, 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'localNativeWorks'>>

export function createManagerRuntime(ctx: ManagerRuntimeReadContext): ManagerRuntime {
  return {
    read: async () => {
      await ctx.mcpHost.syncFromDiskIfChanged()
      await ctx.mcpHost.ready()
      ctx.mcpHost.refreshIfStale()
      const hasBusyExecutor = [...ctx.executors].some(
        one => !one.readonlyWake || ctx.btw?.hasActiveForks(one) === true,
      )
      return {
        canChangeData: !(await ctx.localNativeWorks()).some(work => work.affected) && !hasBusyExecutor,
        mcp: ctx.mcpHost.catalog(),
      }
    },
  }
}

export type NativeActionsContext =
  & BroadcastGoalContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'sessions'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'questionRequests'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerStoppingSlice, 'stopReports'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'liveOf' | 'spawn'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'stopRun'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'workStopGeneration'>>
  & Pick<ManagerStoppingSlice, 'nextStopRequest'>
  & Pick<ManagerNativeConfigSlice, 'answerNativeQuestion' | 'toggleNativeGoal' | 'stopWorkForNative'>

async function handleAnswerNativeQuestion(
  ctx: NativeActionsContext,
  answer: QuestionAnswer,
): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }> {
  const pending = ctx.questionRequests.get(answer.requestId)
  if (pending === undefined) return { ok: false, error: '该请求已结束或不存在' }
  if (pending.kind === 'secret-auth') {
    if (answer.kind !== 'secret-auth') return { ok: false, error: '请求与回答类型不匹配' }
    ctx.questionRequests.delete(answer.requestId)
    const root = ctx.sessions.workRoot(pending.executor.run.session ?? '')
    if (root !== '' && ctx.store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
      ctx.store.attention.clear(root)
    }
    send(pending.executor, { t: 'question.answer', answer })
    for (const watcher of ctx.connections.watching(pending.executor)) {
      watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
    }
    ctx.native.changed()
    ctx.pushRuns(true)
    return { ok: true, note: answer.cancelled ? '已取消认证' : '已提交认证' }
  }
  if (answer.kind !== 'choice-input') return { ok: false, error: '请求与回答类型不匹配' }
  ctx.questionRequests.delete(answer.requestId)
  const root = ctx.sessions.workRoot(pending.executor.run.session ?? '')
  if (root !== '' && ctx.store.attention.list({ sessions: [root] })[0]?.fact === `question:${answer.requestId}`) {
    ctx.store.attention.clear(root)
  }
  pending.resolve(answer)
  for (const watcher of ctx.connections.watching(pending.executor)) {
    watcher.link.send({ t: 'question.settled', requestId: answer.requestId })
  }
  ctx.native.changed()
  ctx.pushRuns(true)
  return { ok: true, note: answer.action === 'approve' ? '已确认执行' : '已取消变更' }
}

async function handleToggleNativeGoal(
  ctx: NativeActionsContext,
  input: { readonly session: string; readonly action: 'set' | 'pause' | 'resume' | 'stop'; readonly text?: string },
): Promise<{ readonly ok: boolean; readonly note?: string; readonly error?: string }> {
  const { session, action, text } = input
  if (!ctx.store.hasSession(session)) return { ok: false, error: '会话不存在' }
  const root = ctx.sessions.workRoot(session)
  if (ctx.sessions.isArchived(root)) return { ok: false, error: '会话已归档，请先恢复' }
  const ts = ctx.now()
  let note: string
  let kickoff: { readonly text: string; readonly notice?: true; readonly origin?: 'goal' } | undefined
  if (action === 'stop') {
    ctx.store.goal.clearGoal(root)
    note = '已停止 /goal'
  } else if (action === 'pause') {
    ctx.store.goal.pauseGoal(root, ts)
    note = '已暂停 /goal'
  } else if (action === 'resume') {
    const current = ctx.store.goal.getGoal(root)
    if (current === null) return { ok: false, error: '当前会话尚未设定 /goal' }
    if (current.status === 'done') return { ok: false, error: '当前 /goal 已完成，请重新设定目标' }
    if (current.status === 'paused') {
      ctx.store.goal.resumeGoal(root, ts)
      kickoff = { text: '（/goal 恢复执行：请继续推进当前目标）', notice: true, origin: 'goal' as const }
    }
    note = '已恢复 /goal'
  } else {
    const trimmed = (text ?? '').trim()
    if (trimmed === '') return { ok: false, error: '目标内容不能为空' }
    ctx.store.goal.setGoal(root, { text: trimmed, setAt: ts })
    kickoff = { text: trimmed }
    note = '已设定 /goal'
  }
  broadcastGoal(ctx, root, ts)
  if (kickoff !== undefined) {
    const live = ctx.liveOf(root)
    const isRunning = live !== undefined && (live.run.busy || live.run.turnActive || (live.run.ended === undefined && !live.run.ready))
    if (!isRunning) {
      const ref = crypto.randomUUID()
      const inputCmd = {
        type: 'input.submit' as const,
        text: kickoff.text,
        ref,
        ...(kickoff.notice === undefined ? {} : { notice: kickoff.notice }),
        ...(kickoff.origin === undefined ? {} : { origin: kickoff.origin }),
      }
      ctx.store.serviceFor(root).inputs.accept(inputCmd, ts)
      if (live !== undefined && !live.run.stopping) {
        ctx.deliver(live, inputCmd)
      } else {
        const meta = (await ctx.store.listSessions({ ids: [root] }))[0]
        const ws = meta?.workspace ?? []
        const watcher = [...ctx.connections.clients.values()].find(c => c.selectedSession === root)
        const spawned = ctx.spawn({
          session: root,
          explicit: false,
          cwd: ws[0] ?? watcher?.cwd ?? process.cwd(),
          ...(ws.length === 0 && watcher?.explicitWorkspace !== undefined ? { explicitWorkspace: watcher.explicitWorkspace } : {}),
          environment: watcher?.environment ?? watcher?.localEnvironment ?? {},
        })
        if (spawned !== undefined) {
          for (const client of ctx.connections.clients.values()) {
            if (client.selectedSession === root && client.target !== spawned) ctx.connections.bind(client, spawned)
          }
          ctx.deliver(spawned, inputCmd)
          ctx.deliver(spawned, { type: 'session.list' })
        }
      }
    }
  }
  ctx.native.changed()
  return { ok: true, note }
}

function handleStopWorkForNative(
  ctx: NativeActionsContext,
  session: string,
  gen: number,
  report: (phase: StopPhase, note?: string) => void,
): void {
  if (ctx.workStopGeneration(session) !== gen) {
    report('unconfirmed', '目标工作已结束或已重启，请刷新当前状态')
    ctx.native.changed()
    return
  }
  const id = ctx.nextStopRequest--
  ctx.stopReports.set(id, (phase, note) => {
    report(phase, note)
    if (phase !== 'accepted') ctx.stopReports.delete(id)
  })
  const scope = ctx.store.collaboration.collabForSession(session) !== undefined ? 'collaboration' : 'run'
  ctx.stopRun({ id }, session, scope)
}

export function installNativeActions(ctx: NativeActionsContext): void {
  ctx.answerNativeQuestion = (answer) => handleAnswerNativeQuestion(ctx, answer)
  ctx.toggleNativeGoal = (input) => handleToggleNativeGoal(ctx, input)
  ctx.stopWorkForNative = (session, gen, report) => handleStopWorkForNative(ctx, session, gen, report)
}

export type NativeServerWiringContext =
  & CompanionContext
  & ScheduleSummaryContext
  & NativeSessionPageContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'diagnosticLog' | 'evidencePaths' | 'identity'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost'>>
  & Readonly<Pick<
    ManagerNativeConfigSlice,
    'answerNativeQuestion' | 'configuration' | 'runtime' | 'stopWorkForNative' | 'toggleNativeGoal'
  >>
  & Readonly<Pick<ManagerProjectionCapabilities, 'inspectWork' | 'localNativeWorks' | 'nativeWorks'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'beginStop'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster'>>

export function createNativeServerForManager(
  ctx: NativeServerWiringContext,
  nativeRemote: NativeRemoteRouter,
): Native {
  return createNativeServer({
    companion: message => companion(ctx, message),
    scheduleSummary: scope => scheduleSummary(ctx, scope),
    configuration: () => ctx.configuration,
    mcpRevision: () => ctx.mcpHost.revision(),
    evidencePaths: ctx.evidencePaths,
    cluster: () => ctx.cluster.getProjection(),
    applyClusterAction: action => ctx.cluster.applyAction(action),
    identity: ctx.identity,
    store: ctx.store,
    accepting: () => !ctx.stopped,
    runtime: ctx.runtime,
    async engineStop(request, idleOnly) {
      if (idleOnly) {
        const list = await ctx.store.listSessions()
        const groups = captureCollaborationNative(ctx.store.collaboration, list.map(session => session.id))
        const working = [...ctx.executors].some(
          one =>
            (!one.readonlyWake && one.run.session !== null) ||
            one.run.busy ||
            one.run.turnActive ||
            ctx.btw?.hasActiveForks(one) === true,
        )
        if (
          working
          || [...ctx.lastRuns.values()].some(run => run.owned.length > 0 || run.ended === undefined)
          || mergeCollaborationNative([], groups).some(work => work.affected)
        ) {
          throw new Error('仍有未结束的工作任务或资源，不能切换数据目录')
        }
      }
      const completion = ctx.beginStop('停止 Magic Engine')
      return (async () => {
        await ctx.options.engineState?.('stopping', request)
        try {
          await completion
          await ctx.options.engineState?.('stopped', request)
        } catch (error) {
          await ctx.options.engineState?.('failed', request, String(error))
          throw error
        }
      })()
    },
    record: (level, event, request) => ctx.diagnosticLog.write(level, event, { ...ctx.identity, request }),
    works: () => ctx.nativeWorks(),
    localWorks: () => ctx.localNativeWorks(),
    sessions: query => {
      const peers = query.nodeId ? [] : ctx.cluster.getProjection().peers.filter(peer => peer.state === 'online')
      return nativeSessionPage(ctx, query, peers.map(peer => nativeRemote.sessions(peer.nodeId, query)))
    },
    manage: ctx.sessions.manageSession,
    remote: nativeRemote,
    inspect: ctx.inspectWork,
    answerQuestion: ctx.answerNativeQuestion,
    toggleGoal: ctx.toggleNativeGoal,
    stop: ctx.stopWorkForNative,
    ...(ctx.options.log === undefined ? {} : { log: ctx.options.log }),
  })
}
