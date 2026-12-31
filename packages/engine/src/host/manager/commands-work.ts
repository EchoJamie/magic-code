/** 工作面命令处理：压缩、笔记整理、worktree 退出、`/goal` 监工、定时任务变更与无会话只读观察。 */
import { basename } from 'node:path'
import type { Command, EventDataOf, GoalObject } from '@magic/protocol'
import { resolveGitObserver } from '../../coding-defaults.ts'
import { loadConfig } from '../../state/index.ts'
import { query as observe, workspaceOf } from '../../state/observation.ts'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import { memoryWorkspace } from '../memory.ts'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { retireIdleReadonlyBtwExecutors, type RetireBtwContext } from './commands-btw.ts'
import { broadcastGoal as sendGoal, type BroadcastGoalContext } from './commands-input.ts'
import { dispatchAcceptedSubmit, type AcceptInputFn, type DispatchAcceptedSubmitContext } from './commands-submit.ts'
import type {
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'
import { mutateSchedule } from './scheduler.ts'

export type RequestCompactionContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'compactions' | 'connections' | 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'control' | 'lastRuns' | 'stopped'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'liveOf' | 'spawn'>>

export type CommandsWorkContext =
  & RequestCompactionContext
  & BroadcastGoalContext
  & DispatchAcceptedSubmitContext
  & RetireBtwContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'options'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'worktree'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpCatalog' | 'mcpHost'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'onCommand'>>

type CompactCommand = Extract<Command, { readonly type: 'compact.request' | 'compact.query' | 'compact.cancel' }>
type GoalCommand = Extract<Command, { readonly type: 'goal.set' | 'goal.pause' | 'goal.resume' | 'goal.stop' }>
type ScheduleMutationCommand = Extract<
  Command,
  {
    readonly type:
      | 'schedule.create'
      | 'schedule.update'
      | 'schedule.pause'
      | 'schedule.resume'
      | 'schedule.delete'
      | 'schedule.runNow'
      | 'schedule.inbox.setStatus'
  }
>

export const SESSIONLESS_OBSERVATION_COMMANDS = new Set<Command['type']>([
  'model.list',
  'provider.list',
  'skills.list',
  'paths.list',
  'mcp.list',
])

export function requestCompaction(
  ctx: RequestCompactionContext,
  request: Extract<Command, { type: 'compact.request' }>,
  conn: Pick<ClientConn, 'cwd' | 'explicitWorkspace' | 'environment'>,
) {
  const { sessions, store, lastRuns, connections, control } = ctx
  return ctx.compactions.request(request, async (signal, started) => {
    const release = sessions.admit(sessions.workRoot(request.session))
    try {
      signal.throwIfAborted()
      if (ctx.stopped) throw new Error('Engine 正在停止')
      const entries = await store.readEntriesBack(request.session, undefined, 1)
      if (entries.length === 0) return { requestId: request.requestId, state: 'no-material', reason: '没有可压缩材料' }
      const workspace = await memoryWorkspace(store, request.session, [])
      signal.throwIfAborted()
      const previous = lastRuns.get(request.session)
      let executor = ctx.liveOf(request.session)
      if (executor?.run.stopping || executor === undefined && previous !== undefined && (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined)) {
        throw new Error('上一次执行尚未完全结束，暂未执行压缩')
      }
      executor ??= ctx.spawn({
        session: request.session,
        explicit: true,
        cwd: workspace[0] ?? conn.cwd,
        ...(workspace.length === 0 && conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
        environment: conn.environment,
      })
      if (executor === undefined) throw new Error('无法启动执行进程以完成压缩')
      for (const watcher of connections.clients.values()) {
        if (watcher.selectedSession === request.session && watcher.target !== executor) connections.bind(watcher, executor)
      }
      return await control.compact(executor, request, signal, started)
    } finally { release() }
  })
}

export async function handleCompactCommand(
  ctx: RequestCompactionContext & Readonly<Pick<ManagerRuntimeDepsSlice, 'now'>>,
  conn: ClientConn,
  command: CompactCommand,
): Promise<void> {
  const state = command.type === 'compact.query'
    ? await ctx.compactions.query(command.session, command.requestId)
    : command.type === 'compact.cancel'
      ? await ctx.compactions.cancel(command.session, command.requestId)
      : await requestCompaction(ctx, command, conn)
  if (!conn.link.closed) {
    conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: ctx.now(), session: command.session, kind: 'compact.state', data: state } })
  }
}

export async function handleWorktreeLeave(
  ctx: CommandsWorkContext,
  conn: ClientConn,
  command: Extract<Command, { readonly type: 'worktree.leave' }>,
): Promise<void> {
  if (conn.target !== undefined && conn.target.run.session !== null) {
    send(conn.target, { t: 'cmd', cmd: command })
    return
  }
  const sid = command.session ?? conn.selectedSession
  let primaryRoot = workspaceOf(loadConfig({ magic: ctx.options.magic }), conn.cwd, conn.explicitWorkspace, ctx.options.coding).roots()[0] ?? conn.cwd
  if (sid !== null) {
    const [row] = await ctx.store.listSessions({ ids: [sid] })
    if (row?.workspace !== undefined && row.workspace.length > 0) primaryRoot = row.workspace[0]!
  }
  if (sid === null) {
    if (!conn.link.closed) {
      conn.link.send({
        t: 'ev',
        gen: null,
        event: {
          id: 0,
          turn: null,
          at: ctx.now(),
          session: '',
          kind: 'worktree.catalog',
          data: {
            primaryRoot,
            activeRoot: primaryRoot,
            projectName: basename(primaryRoot) || primaryRoot,
            multiRepo: false,
            repos: [],
            worktrees: [],
            note: `当前未在会话中，活跃目录位于主工作区：${primaryRoot}`,
          },
        },
      })
    }
    return
  }
  const res = ctx.worktree.leave === undefined
    ? { ok: false as const, error: '当前运行环境不支持离开 worktree' }
    : await ctx.worktree.leave({ session: sid, primaryRoot, workRoot: ctx.sessions.workRoot(sid) })
  if (res.ok) {
    retireIdleReadonlyBtwExecutors(ctx, sid)
  }
  if (!conn.link.closed) {
    conn.link.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: ctx.now(),
        session: sid,
        kind: 'worktree.catalog',
        data: res.ok
          ? {
              primaryRoot,
              activeRoot: res.activeRoot ?? primaryRoot,
              projectName: basename(primaryRoot) || primaryRoot,
              multiRepo: false,
              repos: [],
              worktrees: [],
              note: res.warning
                ? `已退出 worktree 并回到主工作区：${primaryRoot}（${res.warning}）`
                : `已退出 worktree，当前活跃目录已回到主工作区：${primaryRoot}`,
            }
          : {
              primaryRoot,
              activeRoot: primaryRoot,
              projectName: basename(primaryRoot) || primaryRoot,
              multiRepo: false,
              repos: [],
              worktrees: [],
              error: res.error ?? '离开 worktree 失败',
            },
      },
    })
    if (res.ok) {
      const git = resolveGitObserver(ctx.options.coding).readContext(primaryRoot)
      conn.link.send({
        t: 'ev',
        gen: null,
        event: {
          id: 0,
          turn: null,
          at: ctx.now(),
          session: sid,
          kind: 'git.state',
          data: { primaryRoot, activeRoot: primaryRoot, git, primaryIsGit: git !== null },
        },
      })
    }
  }
  ctx.native.changed()
}

export async function handleMemoryTidy(
  ctx: CommandsWorkContext,
  conn: ClientConn,
  command: Extract<Command, { readonly type: 'memory.tidy' }>,
): Promise<void> {
  const base = { requestId: command.requestId, ...(command.focus === undefined ? {} : { focus: command.focus }) }
  const sendTidy = (state: EventDataOf['memory.tidy.state']) => {
    if (!conn.link.closed) {
      conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: ctx.now(), session: command.session, kind: 'memory.tidy.state', data: state } })
    }
  }
  if (!ctx.store.hasSession(command.session)) {
    sendTidy({ ...base, state: 'no-material', reason: '没有可整理笔记的会话；未建立新会话' })
    return
  }
  if (ctx.store.isSessionArchived(command.session)) {
    sendTidy({ ...base, state: 'failed', reason: '会话已归档，请先明确恢复后再整理笔记' })
    return
  }
  const release = ctx.sessions.admit(ctx.sessions.workRoot(command.session))
  try {
    if (ctx.stopped) throw new Error('Engine 正在停止')
    const workspace = await memoryWorkspace(ctx.store, command.session, [])
    const previous = ctx.lastRuns.get(command.session)
    let executor = ctx.liveOf(command.session)
    if (executor?.run.stopping || executor === undefined && previous !== undefined && (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined)) {
      throw new Error('上一次执行尚未完全结束，暂未整理笔记')
    }
    executor ??= ctx.spawn({
      session: command.session,
      explicit: true,
      cwd: workspace[0] ?? conn.cwd,
      ...(workspace.length === 0 && conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
      environment: conn.environment,
    })
    if (executor === undefined) throw new Error('无法启动执行进程以整理笔记')
    for (const watcher of ctx.connections.clients.values()) {
      if (watcher.selectedSession === command.session && watcher.target !== executor) ctx.connections.bind(watcher, executor)
    }
    sendTidy({ ...base, state: 'running' })
    const state = await ctx.control.tidyMemory(executor, base, new AbortController().signal)
    sendTidy(state)
  } catch (error) {
    sendTidy({ ...base, state: 'failed', reason: error instanceof Error ? error.message : String(error) })
  } finally { release() }
}

/**
 * `/goal` 外部观测监工——目标设定 / 暂停 / 恢复 / 停止（engine 直写 goal 持久面，
 * 目标不注入执行者上下文，判决器轮末由 runtime 读 goal 持久面）。
 * pause / stop 仅作用于外层监工与计时，绝不中断正在运行中的轮次；
 * set / resume 若当前处于空闲则立即投递输入触发执行，若运行中则静默生效。
 */
export async function handleGoalCommand(
  ctx: CommandsWorkContext,
  conn: ClientConn,
  command: GoalCommand,
  acceptInput: AcceptInputFn,
): Promise<void> {
  const broadcastGoal = (goalSession: string, goal: GoalObject | null, at: number) => {
    sendGoal(ctx, goalSession, at, goal, conn)
    ctx.native.changed()
  }
  const isRunning = (goalSession: string): boolean => {
    const live = ctx.liveOf(goalSession)
    return live !== undefined && (live.run.busy || live.run.turnActive || (live.run.ended === undefined && !live.run.ready))
  }
  const submitKickoffIfIdle = async (goalSession: string, text: string, notice?: true) => {
    if (isRunning(goalSession)) return
    const kickoff: Extract<Command, { readonly type: 'input.submit' }> = {
      type: 'input.submit',
      text,
      ...(notice === undefined ? {} : { notice }),
    }
    if (conn.selectedSession === goalSession) {
      await ctx.onCommand(conn, null, kickoff)
      return
    }
    if (!ctx.store.hasSession(goalSession)) return
    const ref = crypto.randomUUID()
    const acceptedCmd = { ...kickoff, ref }
    ctx.store.serviceFor(goalSession).inputs.accept(acceptedCmd, ctx.now())
    await dispatchAcceptedSubmit(ctx, conn, { command: acceptedCmd, session: goalSession }, false)
  }

  const requested = command.session ?? conn.selectedSession
  if (requested !== null && ctx.store.hasSession(requested) && ctx.sessions.isArchived(requested)) {
    conn.link.send({ t: 'line', text: ARCHIVED_NOTE })
    return
  }
  if (command.type === 'goal.stop') {
    if (requested !== null) ctx.store.goal.clearGoal(requested)
    broadcastGoal(requested ?? '', null, ctx.now())
    return
  }
  if (command.type === 'goal.pause') {
    if (requested === null) {
      conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal' })
      return
    }
    const ts = ctx.now()
    const goal = ctx.store.goal.pauseGoal(requested, ts)
    broadcastGoal(requested, goal, ts)
    return
  }
  if (command.type === 'goal.resume') {
    if (requested === null) {
      conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal' })
      return
    }
    const current = ctx.store.goal.getGoal(requested)
    if (current === null) {
      conn.link.send({ t: 'line', text: '当前会话尚未设定 /goal；请先执行 /goal <目标>' })
      return
    }
    if (current.status === 'done') {
      conn.link.send({ t: 'line', text: '当前 /goal 已完成；请使用 /goal <新目标> 开启新目标，或 /goal stop 清除' })
      return
    }
    if (current.status !== 'paused') {
      broadcastGoal(requested, current, ctx.now())
      return
    }
    const ts = ctx.now()
    const resumed = ctx.store.goal.resumeGoal(requested, ts)
    broadcastGoal(requested, resumed, ts)
    await submitKickoffIfIdle(requested, '（/goal 恢复执行：请继续推进当前目标）', true)
    return
  }
  const trimmed = command.text.trim()
  if (trimmed === '') {
    conn.link.send({ t: 'line', text: '目标内容不能为空' })
    return
  }
  if (requested === null) {
    const accepted = acceptInput(conn, { type: 'input.submit', text: trimmed })
    if (accepted === undefined) return
    const ts = ctx.now()
    ctx.store.goal.setGoal(accepted.session, { text: trimmed, setAt: ts })
    broadcastGoal(accepted.session, ctx.store.goal.getGoal(accepted.session), ts)
    await dispatchAcceptedSubmit(ctx, conn, accepted, true)
    return
  }
  const ts = ctx.now()
  ctx.store.goal.setGoal(requested, { text: trimmed, setAt: ts })
  broadcastGoal(requested, ctx.store.goal.getGoal(requested), ts)
  await submitKickoffIfIdle(requested, trimmed)
}

export function handleScheduleCommand(
  ctx: Readonly<Pick<ManagerRuntimeDepsSlice, 'now'>> & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>,
  conn: ClientConn,
  command: ScheduleMutationCommand,
): void {
  const scheduler = ctx.scheduler
  if (scheduler === undefined) {
    conn.link.send({ t: 'line', text: '调度服务不可用' })
    return
  }
  try {
    const note = mutateSchedule(scheduler, command)
    if (note) {
      conn.link.send({ t: 'line', text: note })
      scheduler.broadcastCatalog(conn, command.requestId, note)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!conn.link.closed) {
      conn.link.send({ t: 'line', text: `定时任务操作失败：${message}` })
      scheduler.broadcastCatalog(conn, command.requestId, message)
    }
  }
}

export function handleSessionlessObservation(
  ctx: CommandsWorkContext,
  conn: ClientConn,
  command: Command,
  workerObservationEnv: () => Readonly<Record<string, string>>,
): void {
  const session = conn.selectedSession
  void (async () => {
    if (command.type === 'mcp.list') {
      await ctx.mcpHost.syncFromDiskIfChanged()
      await ctx.mcpHost.ready()
      ctx.mcpHost.refreshIfStale()
    }
    return observe(command, {
      magic: ctx.options.magic,
      cwd: conn.cwd,
      ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
      store: ctx.store,
      session,
      mcp: ctx.mcpCatalog,
      ...(conn.remotePeer === undefined ? {} : { env: workerObservationEnv() }),
      now: ctx.now,
      ...(conn.switch === undefined ? {} : { switch: conn.switch }),
      ...(ctx.options.coding === undefined ? {} : { coding: ctx.options.coding }),
    })
  })().then((event) => {
    if (event !== undefined && !conn.link.closed && conn.selectedSession === session) {
      conn.link.send({ t: 'ev', gen: null, event })
    }
  }).catch((error) => {
    if (!conn.link.closed) conn.link.send({ t: 'line', text: `读取失败：${String(error)}` })
  })
}
