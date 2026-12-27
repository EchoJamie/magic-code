import {
  CONTROL_DIRECTORY_LIMIT,
  type CompanionLocation, type CompanionReport, type CompanionResult, type CompanionRPC,
  type ScheduleRunRecord, type ScheduleSummary,
} from '@magic/protocol'
import { query } from '../../state/observation.ts'
import { companionSettings } from '../../state/companion-settings.ts'
import { resolveManagedModel } from '../../state/agent-models.ts'
import { readRichHistory } from '../rich-history.ts'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { listNodeWorkspaces, validateTargetWorkspace } from '../work-context.ts'
import { requestCompaction } from './commands.ts'
import { acceptSessionInput } from './commands-input.ts'
import { mutateSchedule } from './scheduler.ts'
import type { ManagerContext } from './context.ts'

const location = (ctx: ManagerContext): CompanionLocation => ({
  nodeId: ctx.cluster.getSelfNodeId(), nodeName: ctx.nodeName,
})

function report(ctx: ManagerContext, run: ScheduleRunRecord): CompanionReport {
  const schedule = ctx.store.schedules.get(run.scheduleId)!
  return { ...run, ...location(ctx), title: schedule.title, workspace: schedule.workspace }
}

export function scheduleSummary(ctx: ManagerContext, scope: 'all' | 'local'): ScheduleSummary {
  const { schedules } = ctx.store
  const running = schedules.running()
  const [last] = schedules.listRuns({ inboxStatus: 'unread', finished: true, limit: 1 })
  let latest = last && report(ctx, last)
  let runningCount = running.filter(run => run.inboxStatus !== 'promoted').length
  let unreadCount = schedules.countUnread() - running.filter(run => run.inboxStatus === 'unread').length
  let faultedCount = schedules.list({ status: 'faulted' }).length
  if (scope === 'all') for (const peer of ctx.remoteWorks.summaries()) {
    runningCount += peer.runningCount
    unreadCount += peer.unreadCount
    faultedCount += peer.faultedCount
    if (peer.latest && (!latest || peer.latest.startedAt > latest.startedAt)) latest = peer.latest
  }
  return { runningCount, unreadCount, faultedCount, latest }
}

type Result = Omit<CompanionResult, 't' | 'request'>

/** 节点本地执行；集群入站请求到这里为止，不能再扇出。 */
export async function localCompanion(ctx: ManagerContext, msg: CompanionRPC): Promise<Result> {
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
    case 'companion.schedule': {
      const command = msg.command
      if (command.type === 'schedule.list') {
        return { schedules: scheduler!.list(command).map(row => ({ ...row, ...location(ctx) })) }
      }
      if (command.type === 'schedule.runs') {
        const runs = store.schedules.listRuns({ ...command, finished: command.inboxStatus !== undefined, limit: command.limit ?? CONTROL_DIRECTORY_LIMIT })
        return { runs: runs.map(row => report(ctx, row)) }
      }
      return { error: mutateSchedule(scheduler!, command) }
    }
    case 'companion.history':
      return readRichHistory(store, msg.session, msg.before)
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
      const choice = await resolveManagedModel({ magic, environment: environment(), model: msg.model })
      const live = ctx.liveOf(msg.session)
      if (live) await ctx.control.configure(live, choice)
      else {
        const member = store.collaboration.getMemberBySession(msg.session)
        if (member) store.collaboration.updateMemberModel(member.collabId, member.name, choice, ctx.now())
        store.setSessionModel(msg.session, choice.model, choice.provider, choice.choice)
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
      const { text, refs, model, insert } = msg.input
      const session = existing ?? crypto.randomUUID()
      const target = ctx.liveOf(session) ?? ctx.spawn({
        session, explicit: existing !== null, cwd: workspace ?? magic.home, explicitWorkspace: workspace, environment: environment(), switch: model,
      })
      if (!target) throw new Error('无法启动执行进程')
      const result = acceptSessionInput(ctx, existing ?? { session, workspace }, { type: 'input.submit', text, refs, model, insert })
      if (!result.command) return { error: result.reason }
      if (msg.input.goal) store.goal.setGoal(session, { text: text.trim(), setAt: ctx.now() })
      for (const client of ctx.connections.clients.values()) {
        if (client.selectedSession === session && !client.target) ctx.connections.bind(client, target)
      }
      ctx.deliver(target, result.command)
      ctx.native.changed()
      return { session }
    }
  }
}

export async function companion(ctx: ManagerContext, message: CompanionRPC): Promise<Result> {
  async function remote(nodeId: string): Promise<Result> {
    const response = await ctx.router.callRpc<Result>(nodeId, 'companion', message)
    return response.ok ? response.result : { error: response.error }
  }
  if (message.nodeId) return message.nodeId === ctx.cluster.getSelfNodeId() ? localCompanion(ctx, message) : remote(message.nodeId)
  const aggregate = message.t === 'companion.workspace.list' || (message.t === 'companion.schedule'
    && (message.command.type === 'schedule.list' || message.command.type === 'schedule.runs'))
  if (!aggregate) return localCompanion(ctx, message)
  const peers = ctx.cluster.getProjection().peers.filter(peer => peer.state === 'online')
  const pages = await Promise.all([localCompanion(ctx, message), ...peers.map(peer => remote(peer.nodeId))])
  const note = pages.flatMap(page => page.error ?? []).join(' · ') || undefined
  if (message.t === 'companion.workspace.list') return { note, workspaces: pages.flatMap(page => page.workspaces ?? []) }
  if (message.command.type === 'schedule.list') return { note, schedules: pages.flatMap(page => page.schedules ?? []) }
  return { note, runs: pages.flatMap(page => page.runs ?? []).sort((a, b) => b.startedAt - a.startedAt) }
}
