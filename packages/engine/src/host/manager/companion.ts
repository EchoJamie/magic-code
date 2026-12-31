import {
  CONTROL_DIRECTORY_LIMIT, CONTROL_RESERVE_BYTES,
  type CompanionLocation, type CompanionReport, type CompanionResult, type CompanionRPC,
  type ScheduleRunRecord, type ScheduleSummary,
} from '@magic/protocol'
import { query } from '../../state/observation.ts'
import { companionSettings } from '../../state/companion-settings.ts'
import { resolveManagedModel } from '../../state/agent-models.ts'
import { readReportBlocks, readRichHistory } from '../rich-history.ts'
import { wireBytesOf } from '../wire-view.ts'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { listNodeWorkspaces, validateTargetWorkspace } from '../work-context.ts'
import { sendToExecutor } from '../executor-control.ts'
import { requestCompaction, type RequestCompactionContext } from './commands-work.ts'
import {
  acceptSessionInput,
  watchInputConsumption,
  type AcceptSessionInputContext,
  type WatchInputConsumptionContext,
} from './commands-input.ts'
import { mutateSchedule } from './scheduler.ts'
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
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type CompanionLocationContext =
  & Readonly<Pick<ManagerClusterSlice, 'cluster'>>
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'nodeName'>>

export type ScheduleSummaryContext =
  & CompanionLocationContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>
  & Readonly<Pick<ManagerClusterSlice, 'remoteWorks'>>

export type LocalCompanionContext =
  & CompanionLocationContext
  & RequestCompactionContext
  & AcceptSessionInputContext
  & WatchInputConsumptionContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpCatalog'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaboration' | 'sessionEffectiveModel'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'workerEnvironment'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'startMember'>>

export type CompanionContext =
  & LocalCompanionContext
  & Readonly<Pick<ManagerClusterSlice, 'router'>>

const location = (ctx: CompanionLocationContext): CompanionLocation => ({
  nodeId: ctx.cluster.getSelfNodeId(), nodeName: ctx.nodeName,
})

function report(
  ctx: CompanionLocationContext & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>,
  run: ScheduleRunRecord,
  schedule = ctx.store.schedules.get(run.scheduleId)!,
): CompanionReport {
  const workspace = ctx.store.readSessionSummary(run.sessionId)?.workspace?.[0] ?? schedule.workspace
  return { ...run, ...location(ctx), title: schedule.title, workspace, ...(schedule.status === 'faulted' && { faulted: true }) }
}

export function scheduleSummary(ctx: ScheduleSummaryContext, scope: 'all' | 'local'): ScheduleSummary {
  const { schedules } = ctx.store
  const running = schedules.running()
  const [last] = schedules.listRuns({ inboxStatus: 'unread', finished: true, limit: 1 })
  let latest = last && report(ctx, last)
  let revision = ctx.scheduler!.revision
  let runningCount = running.filter(run => run.inboxStatus !== 'promoted').length
  let unreadCount = schedules.countUnread() - running.filter(run => run.inboxStatus === 'unread').length
  let faultedCount = schedules.list({ status: 'faulted' }).length
  if (scope === 'all') for (const peer of ctx.remoteWorks.summaries()) {
    revision += peer.revision
    runningCount += peer.runningCount
    unreadCount += peer.unreadCount
    faultedCount += peer.faultedCount
    if (peer.latest && (!latest || peer.latest.startedAt > latest.startedAt)) latest = peer.latest
  }
  return { revision, runningCount, unreadCount, faultedCount, latest }
}

type Result = Omit<CompanionResult, 't' | 'request'>

function runPage(runs: CompanionReport[], more: boolean): Result {
  const last = runs.at(-1)
  if (!last || !more) return { runs }
  return { runs, nextRun: { startedAt: last.startedAt, id: last.id, nodeId: last.nodeId } }
}

/** 节点本地执行；集群入站请求到这里为止，不能再扇出。 */
export async function localCompanion(ctx: LocalCompanionContext, msg: CompanionRPC): Promise<Result> {
  const { store, options, scheduler, sessions } = ctx
  const { magic, coding } = options
  const environment = () => ctx.workerEnvironment!()
  switch (msg.t) {
    case 'companion.settings.read':
    case 'companion.settings.apply':
    case 'companion.settings.search':
      return companionSettings(magic, msg, environment(), coding)
    case 'companion.workspace.list':
      return { workspaces: listNodeWorkspaces(magic, store).map(row => ({ ...row, ...location(ctx) })) }
    case 'companion.report': {
      const run = store.schedules.getRun(msg.runId)
      if (!run) return {}
      const detail = report(ctx, run)
      const reportBlocks = await readReportBlocks(store, run, CONTROL_RESERVE_BYTES + wireBytesOf(detail))
      return { report: detail, reportBlocks }
    }
    case 'companion.schedule': {
      const command = msg.command
      if (command.type === 'schedule.list') {
        return { schedules: scheduler!.list(command).map(row => ({
          ...row, ...location(ctx),
          recent: store.schedules.listRuns({ scheduleId: row.id, limit: 5 }).map(({ id, startedAt, endedAt, outcome, inboxStatus }) => ({ id, startedAt, endedAt, outcome, inboxStatus })),
        })) }
      }
      if (command.type === 'schedule.runs') {
        const limit = command.limit ?? CONTROL_DIRECTORY_LIMIT
        // 同一时间、同一运行 ID 在不同节点也可出现，按节点顺序越过上一页的末行。
        const after = msg.after && { ...msg.after, includeId: (ctx.cluster.getSelfNodeId() ?? '') > (msg.after.nodeId ?? '') }
        const runs = store.schedules.listRuns({ ...command, after, finished: command.inboxStatus !== undefined, limit: limit + 1 })
        const plan = command.scheduleId && runs.length ? store.schedules.get(command.scheduleId) : undefined
        return runPage(runs.slice(0, limit).map(row => report(ctx, row, plan)), runs.length > limit)
      }
      return { error: mutateSchedule(scheduler!, command) }
    }
    case 'companion.history': {
      const page = await readRichHistory(store, msg.session, msg.before)
      if (msg.before !== undefined) return page
      const latest = store.latestEvent(msg.session, ['compact.state', 'message.user'])
      const compact = latest?.kind === 'compact.state' ? latest.data.reason : undefined
      const note = [store.latestInputFailure(msg.session), compact].filter(Boolean).join('\n')
      return { ...page, note: note || undefined, modelChoice: store.readSessionSummary(msg.session)?.modelChoice }
    }
    case 'companion.paths.list':
    case 'companion.skills.list':
    case 'companion.model.list': {
      const command = msg.t === 'companion.paths.list' ? { type: 'paths.list' as const, query: msg.query }
        : msg.t === 'companion.skills.list' ? { type: 'skills.list' as const } : { type: 'model.list' as const }
      const workspace = msg.t === 'companion.model.list' ? undefined : msg.workspace
      const result = await query(command, {
        magic, coding, store, cwd: workspace ?? magic.home, explicitWorkspace: workspace, session: msg.session,
        mcp: ctx.mcpCatalog, env: command.type === 'model.list' ? environment() : undefined,
      })
      if (result?.kind === 'paths.catalog') return { paths: result.data }
      if (result?.kind === 'skills.catalog') return { skills: result.data }
      if (result?.kind === 'model.catalog') return { models: result.data }
      throw new Error('未取得目录')
    }
    case 'companion.compact': {
      const state = await requestCompaction(ctx, { type: 'compact.request', session: msg.session, requestId: msg.request },
        { cwd: magic.home, environment: environment() })
      return state.accepted ? {} : { error: state.reason }
    }
    case 'companion.turn.interrupt': {
      const live = ctx.liveOf(msg.session)
      if (live) ctx.deliver(live, { type: 'turn.interrupt' })
      return {}
    }
    case 'companion.model.switch': {
      if (!store.hasSession(msg.session)) throw new Error('会话不存在')
      const currentModel = ctx.sessionEffectiveModel?.(msg.session)
      const choice = await resolveManagedModel({
        magic,
        environment: environment(),
        ...(currentModel === undefined ? {} : { defaults: currentModel }),
        newAgent: currentModel === undefined,
        model: msg.model,
      })
      const live = ctx.liveOf(msg.session)
      if (live) {
        await ctx.control.configure(live, choice)
        live.run.model = choice
      } else {
        const member = store.collaboration.getMemberBySession(msg.session)
        if (member) store.collaboration.updateMemberModel(member.collabId, member.name, choice, ctx.now())
        store.setSessionModel(msg.session, choice.model, choice.provider, choice.choice)
        for (const one of ctx.executors) {
          if (
            one.readonlyWake === true &&
            one.run.session === msg.session &&
            one.run.ended === undefined &&
            !one.run.stopping &&
            !one.exited &&
            ctx.btw?.hasActiveForks(one) !== true
          ) {
            one.run.stopping = true
            sendToExecutor(one, { t: 'bye', why: '会话模型已变更，旧空闲只读旁路实例让位' })
            void ctx.runStops?.escalateStop(one)
          }
        }
      }
      ctx.native.changed()
      return { session: msg.session }
    }
    case 'companion.session.create':
    case 'companion.session.submit': {
      let workspace: string | undefined
      const existing = msg.t === 'companion.session.submit' ? msg.session : null
      if (msg.t === 'companion.session.create') {
        const checked = validateTargetWorkspace(magic, msg.workspace, undefined, coding)
        if (!checked.ok) throw new Error(checked.error)
        workspace = checked.resolvedPath
      } else {
        const previous = ctx.liveOf(msg.session)
        if (previous?.run.stopping) await new Promise<void>(resolve => previous.spawned.onExit(() => resolve()))
        const meta = store.readSessionSummary(msg.session)
        if (!meta) throw new Error('会话不存在')
        if (sessions.isArchived(msg.session)) throw new Error(ARCHIVED_NOTE)
        workspace = meta.workspace?.[0]
      }
      const { text, refs, annotations, model, insert, goal } = msg.input
      const session = existing ?? crypto.randomUUID()
      // 伴侣首选档位随会话保存，不能作为终端 /model 指令改写节点默认值。
      const selection = existing === null && model ? await resolveManagedModel({ magic, environment: environment(), model }) : undefined
      const member = existing ? store.collaboration.getMemberBySession(existing) : undefined
      const target = ctx.liveOf(session) ?? (member
        ? await ctx.startMember(member, environment())
        : ctx.spawn({ session, explicit: existing !== null, cwd: workspace ?? magic.home, explicitWorkspace: workspace, environment: environment() }))
      if (!target) throw new Error('无法启动执行进程')
      const queued = target.run.busy || target.run.turnActive || scheduler?.isScheduleSessionRunning(session)
      const result = acceptSessionInput(ctx, existing ?? { session, workspace, model: selection }, {
        type: 'input.submit', text, origin: 'user',
        ...(refs && { refs }), ...(annotations && { annotations }), ...(insert && { insert }), ...(goal && { goal }),
      }, 'consume')
      if (!result.command) return { error: result.reason }
      if (member) ctx.collaboration.resumeMember(member, ctx.now())
      const receipt = queued ? undefined : Promise.withResolvers<string | undefined>()
      watchInputConsumption(ctx, target, session, result.command.ref, receipt?.resolve)
      for (const client of ctx.connections.clients.values()) {
        if (client.selectedSession === session && !client.target) ctx.connections.bind(client, target)
      }
      ctx.deliver(target, result.command)
      ctx.native.changed()
      if (receipt) {
        const error = await receipt.promise
        if (error !== undefined) return { session, error }
      }
      return { session }
    }
  }
}

export async function companion(ctx: CompanionContext, message: CompanionRPC): Promise<Result> {
  async function remote(nodeId: string): Promise<Result> {
    const response = await ctx.router.callRpc<Result>(nodeId, 'companion', message)
    return response.ok ? response.result : { error: response.error }
  }
  if (message.nodeId) return message.nodeId === ctx.cluster.getSelfNodeId() ? localCompanion(ctx, message) : remote(message.nodeId)
  if (message.t !== 'companion.workspace.list' && message.t !== 'companion.schedule') return localCompanion(ctx, message)
  const command = message.t === 'companion.schedule' ? message.command : undefined
  if (command && command.type !== 'schedule.list' && command.type !== 'schedule.runs') return localCompanion(ctx, message)
  const peers = ctx.cluster.getProjection().peers.filter(peer => peer.state === 'online')
  const pages = await Promise.all([localCompanion(ctx, message), ...peers.map(peer => remote(peer.nodeId))])
  const note = pages.flatMap(page => page.error ?? []).join(' · ') || undefined
  if (!command) return { note, workspaces: pages.flatMap(page => page.workspaces ?? []) }
  if (command.type === 'schedule.list') return { note, schedules: pages.flatMap(page => page.schedules ?? []) }
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1
  const runs = pages.flatMap(page => page.runs ?? []).sort((a, b) =>
    b.startedAt - a.startedAt || compare(a.id, b.id) || compare(a.nodeId ?? '', b.nodeId ?? ''))
  const limit = command.limit ?? CONTROL_DIRECTORY_LIMIT
  return { note, ...runPage(runs.slice(0, limit), runs.length > limit || pages.some(page => page.nextRun)) }
}
