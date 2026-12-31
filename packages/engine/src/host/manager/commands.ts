/** 客户端命令的受理、路由与回执装配入口。 */
import type { CollaborationCommand, Command } from '@magic/protocol'
import { stripInputImageData } from '@magic/agent-core'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import { createCachedLoginEnvironment } from '../login-environment.ts'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { installAdmission, type CommandsAdmissionContext } from './commands-admission.ts'
import { handleBtwCommand, type CommandsBtwContext } from './commands-btw.ts'
import { collaborationCommand, type CommandsCollaborationContext } from './commands-collaboration.ts'
import { installInputCommands, type CommandsInputContext } from './commands-input.ts'
import { detachForSwitch, stopPrewarmed, switchLocalTarget, type SwitchLocalTargetContext } from './commands-prewarm.ts'
import {
  answerQuestion,
  cancelQuestion,
  clearSessionQuestion,
  replayQuestions,
  type CommandsQuestionContext,
} from './commands-question.ts'
import { installReadCommands, READONLY_COMMANDS, type CommandsReadContext } from './commands-read.ts'
import { installSettingsCommands, type CommandsSettingsContext } from './commands-settings.ts'
import { confirmStop, dropConnection, stopRun, type CommandsStopContext } from './commands-stop.ts'
import {
  dispatchAcceptedSubmit,
  prepareSubmittedInput,
  resumeIdleSelectedSession,
  type CommandsSubmitContext,
} from './commands-submit.ts'
import {
  handleCompactCommand,
  handleGoalCommand,
  handleMemoryTidy,
  handleScheduleCommand,
  handleSessionlessObservation,
  handleWorktreeLeave,
  SESSIONLESS_OBSERVATION_COMMANDS,
  type CommandsWorkContext,
} from './commands-work.ts'
import type { ManagerCommandsCapabilities, ManagerNoticesCapabilities } from './context.ts'

export { requestCompaction } from './commands-work.ts'

export type CommandsContext =
  & CommandsAdmissionContext
  & CommandsBtwContext
  & CommandsCollaborationContext
  & CommandsInputContext
  & CommandsQuestionContext
  & CommandsReadContext
  & CommandsSettingsContext
  & CommandsStopContext
  & CommandsSubmitContext
  & CommandsWorkContext
  & SwitchLocalTargetContext
  & Readonly<Pick<ManagerNoticesCapabilities, 'backgroundCommand'>>
  & ManagerCommandsCapabilities

function rejectReadonlyCommand(ctx: CommandsContext, conn: ClientConn, command: Command): void {
  const occupant = ctx.connections.clients.get(conn.target?.writerConn ?? -1)
  const reason = `这条会话已在别处运行（占用方：${occupant?.source ?? '另一窗口'}）——此处为只读浏览，这条操作没有发出；要接管请先停掉那一处的运行`
  conn.link.send({ t: 'line', text: reason })
  if (command.type === 'input.submit' || command.type === 'collaboration.input') {
    const ref = command.type === 'input.submit' ? command.ref : command.input.ref
    conn.link.send({
      t: 'ev',
      gen: conn.target?.gen ?? null,
      event: {
        id: 0,
        turn: null,
        at: ctx.now(),
        session: conn.selectedSession ?? '',
        kind: 'input.settled',
        data: { ok: false, ...(ref === undefined ? {} : { ref }), reason, keepDraft: true },
      },
    })
  }
}

function rejectArchivedExecution(
  ctx: CommandsContext,
  conn: ClientConn,
  session: string,
  command: Command,
): void {
  const input = command.type === 'input.submit'
    ? command
    : command.type === 'collaboration.input'
      ? command.input
      : undefined
  if (input === undefined) {
    conn.link.send({ t: 'line', text: ARCHIVED_NOTE })
    return
  }
  if (command.type === 'input.submit') {
    // 拒收落账：不经 pending 直接落 rejected 行，原稿留账可 retry。
    const ref = command.ref ?? crypto.randomUUID()
    ctx.store.serviceFor(session).inputs.reject(stripInputImageData({ ...command, ref }), ARCHIVED_NOTE, ctx.now(), 'archived')
    ctx.pushRuns()
    conn.link.send({
      t: 'ev',
      gen: null,
      event: { id: 0, at: ctx.now(), turn: null, session, kind: 'input.settled', data: { ok: false, ref, reason: ARCHIVED_NOTE, rejectedKind: 'archived' } },
    })
    return
  }
  conn.link.send({
    t: 'ev',
    gen: null,
    event: { id: 0, at: ctx.now(), turn: null, session, kind: 'input.settled', data: { ok: false, ref: input.ref, reason: ARCHIVED_NOTE } },
  })
}

function appendLocalInputEvent(
  ctx: CommandsContext,
  conn: ClientConn,
  command: Extract<Command, { readonly type: 'input.submit' | 'collaboration.input' }>,
): void {
  const localInput = command.type === 'input.submit' ? command : command.input
  const origin = conn.selectedSession
  const work = origin === null ? undefined : ctx.store.collaboration.collabForSession(origin)
  const member = command.type === 'collaboration.input' ? command.member : undefined
  const session = member === undefined
    ? origin
    : work === undefined
      ? undefined
      : ctx.store.collaboration.listMembers(work.collabId).find(one => one.sessionId === member || one.name === member)?.sessionId
  if (session == null) return
  const records = ctx.store.serviceFor(session)
  records.appendEvent({
    session,
    id: records.nextId(),
    turn: null,
    at: ctx.now(),
    kind: 'input.local',
    data: { text: localInput.text, refs: localInput.refs ?? [], ref: localInput.ref ?? crypto.randomUUID() },
  })
}

type CommandDeps = {
  readonly workerObservationEnv: () => Readonly<Record<string, string>>
  readonly read: ReturnType<typeof installReadCommands>
  readonly settingsCommands: ReturnType<typeof installSettingsCommands>
  readonly inputCommands: ReturnType<typeof installInputCommands>
}

async function handleStaleViewGuard(
  ctx: CommandsContext,
  conn: ClientConn,
  gen: number | null,
  command: Command,
): Promise<boolean> {
  // 用户交代（input.submit / collaboration.input / input.manage）按会话当前状态路由，不做世代校验；
  // 其余交互语境命令继续受世代视图保护，model.switch 在活实例上透明接管。
  const statement = command.type === 'input.submit' || command.type === 'collaboration.input' || command.type === 'input.manage'
  const staleView = !statement && gen !== null && (conn.target === undefined || gen !== conn.target.gen)
  if (!staleView) return false
  if (command.type === 'model.switch') {
    const live = conn.target ?? ctx.liveOf(conn.selectedSession ?? '')
    if (live !== undefined) {
      if (!live.run.ready) await ctx.control.waitUntilReady(live).catch(() => undefined)
      ctx.deliver(live, command)
      return true
    }
  }
  if (conn.target !== undefined && gen !== conn.target.gen) {
    conn.link.send({
      t: 'line',
      text: '这条会话的执行者已更替，刚才那条操作没有生效——请基于当前界面的状态重试。',
    })
    return true
  }
  return false
}

function handleSessionSwitchCommand(
  ctx: CommandsContext,
  read: CommandDeps['read'],
  conn: ClientConn,
  command: Extract<Command, { readonly type: 'session.open' | 'session.new' }>,
): void {
  if (command.type === 'session.open' && conn.target !== undefined && conn.target.run.busy) {
    // 同一份协作里的入口与子会话各有执行者：换的是窗口看哪一条，不停正在跑的那一代。
    const from = conn.target.run.session
    const sameWork = from !== null
      && ctx.store.collaboration.collabForSession(from)?.collabId !== undefined
      && ctx.store.collaboration.collabForSession(from)?.collabId === ctx.store.collaboration.collabForSession(command.session)?.collabId
    if (sameWork) { ctx.retarget(conn, command.session); return }
    ctx.deliver(conn.target, command)
    return
  }
  if (command.type === 'session.open') {
    ctx.retarget(conn, command.session)
    return
  }
  // 新对话只清空连接目标；首条明确输入才启动执行者并创建持久会话。
  ctx.btw?.dropConn(conn.id)
  ctx.connections.selectSession(conn, null)
  void read.catalog(conn)
  void read.pushGitState(conn, null)
}

async function routeCommand(
  ctx: CommandsContext,
  deps: CommandDeps,
  conn: ClientConn,
  gen: number | null,
  command: Command,
): Promise<void> {
  const { read, settingsCommands, inputCommands, workerObservationEnv } = deps
  // 读面与工作配置优先分发，归不了读面与配置面再进写面。
  if (await read.handleReadCommand(conn, command)) return
  if (settingsCommands.handleSettingsCommand(conn, command)) return
  if ((command.type === 'git.refresh' || command.type === 'worktree.list') && conn.target !== undefined && conn.target.run.session !== null) {
    // 已绑定会话时连接级查询归执行者；预热件未绑定会话，前面已走管理者读面。
    send(conn.target, { t: 'cmd', cmd: command })
    return
  }
  if (command.type === 'worktree.leave') { await handleWorktreeLeave(ctx, conn, command); return }
  if (command.type === 'btw.ask' || command.type === 'btw.cancel' || command.type === 'btw.close') {
    await handleBtwCommand(ctx, conn, command)
    return
  }
  if (command.type === 'compact.request' || command.type === 'compact.query' || command.type === 'compact.cancel') {
    await handleCompactCommand(ctx, conn, command)
    return
  }
  if (command.type === 'memory.tidy') { await handleMemoryTidy(ctx, conn, command); return }
  if (command.type === 'background.list' || command.type === 'background.stop') { ctx.backgroundCommand(conn, command); return }
  if (command.type === 'goal.set' || command.type === 'goal.pause' || command.type === 'goal.resume' || command.type === 'goal.stop') {
    await handleGoalCommand(ctx, conn, command, inputCommands.acceptInput)
    return
  }
  if (
    command.type === 'schedule.create'
    || command.type === 'schedule.update'
    || command.type === 'schedule.pause'
    || command.type === 'schedule.resume'
    || command.type === 'schedule.delete'
    || command.type === 'schedule.runNow'
    || command.type === 'schedule.inbox.setStatus'
  ) {
    handleScheduleCommand(ctx, conn, command)
    return
  }
  if (command.type === 'session.archive' || command.type === 'session.restore' || command.type === 'session.rename') {
    const result = ctx.sessions.manageSession({
      session: command.session,
      action: command.type === 'session.archive' ? 'archive' : command.type === 'session.restore' ? 'restore' : 'rename',
      ...('title' in command ? { title: command.title } : {}),
    })
    conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: ctx.now(), session: result.session, kind: 'session.managed', data: result } })
    return
  }
  // 观察面在没有活跃工作目标或预热件时由管理者自答，避免误建空白会话行。
  if ((conn.target === undefined || conn.target.run.session === null) && SESSIONLESS_OBSERVATION_COMMANDS.has(command.type)) {
    handleSessionlessObservation(ctx, conn, command, workerObservationEnv)
    return
  }

  if (await handleStaleViewGuard(ctx, conn, gen, command)) return

  if ((command.type === 'input.submit' && command.local === true) || (command.type === 'collaboration.input' && command.input.local === true)) {
    appendLocalInputEvent(ctx, conn, command)
    return
  }

  if (command.type.startsWith('collaboration.')) {
    await ctx.collaborationCommand(conn, command as CollaborationCommand)
    return
  }
  if (command.type === 'session.new') ctx.connections.selectMember(conn, undefined)
  if (command.type === 'input.manage') { await inputCommands.handleInputManage(conn, command); return }

  const originSession = conn.selectedSession
  const activeCollaboration = originSession == null ? undefined : ctx.store.collaboration.collabForSession(originSession)
  // 当前会话是子会话时，输入只发给这条子会话；入口会话默认只给入口自己（不再广播给成员）。
  const currentAgent = activeCollaboration?.self
  const subSession = activeCollaboration === undefined || currentAgent === undefined || currentAgent.name === 'coordinator'
    ? undefined
    : currentAgent
  if (
    activeCollaboration !== undefined
    && command.type === 'input.submit'
    && (subSession !== undefined || ctx.store.collaboration.listMembers(activeCollaboration.collabId).length > 1 || activeCollaboration.self.state === 'stopped')
  ) {
    if (subSession !== undefined) await ctx.collaborationCommand(conn, { type: 'collaboration.input', member: subSession.sessionId, input: command })
    else await ctx.collaborationCommand(conn, { type: 'collaboration.input', input: command })
    return
  }
  // `turn.interrupt` 只中断当前会话这一轮；协作重停经 stopRun 进入。
  if (activeCollaboration !== undefined && subSession !== undefined && command.type === 'model.switch') {
    const { type: _type, ...model } = command
    await ctx.collaborationCommand(conn, { type: 'collaboration.configure', member: subSession.name, model })
    return
  }

  if (command.type === 'session.open' || command.type === 'session.new') {
    handleSessionSwitchCommand(ctx, read, conn, command)
    return
  }

  if (conn.target === undefined && conn.selectedSession !== null) {
    resumeIdleSelectedSession(ctx, conn, conn.selectedSession, command, inputCommands.acceptInput)
    return
  }

  if (command.type === 'input.submit') {
    const accepted = inputCommands.acceptInput(conn, command)
    if (accepted === undefined) return
    await dispatchAcceptedSubmit(ctx, conn, accepted, true)
    return
  }

  const target = conn.target ?? ctx.spawnFresh(conn)
  if (target === undefined) {
    conn.link.send({ t: 'line', text: '无法启动执行进程——这条命令未能发送' })
    return
  }
  if (command.type === 'mcp.list') {
    await ctx.mcpHost.syncFromDiskIfChanged()
    await ctx.mcpHost.ready()
    ctx.mcpHost.refreshIfStale()
    if (ctx.stopped || target.exited || target.run.stopping || target.run.ended !== undefined) return
    ctx.mcpHost.pushSnapshotTo(target)
  }
  ctx.deliver(target, command)
}

async function handleIncomingCommand(
  ctx: CommandsContext,
  deps: CommandDeps,
  conn: ClientConn,
  gen: number | null,
  command: Command,
): Promise<void> {
  // 第二读者只读：会话执行器已被另一窗口占为写者，写类命令明示占用方并拒绝，读面照常放行。
  if (
    conn.readonlyObserver === true
    && !READONLY_COMMANDS.has(command.type)
    && !(command.type === 'input.manage' && command.action === 'list')
  ) {
    rejectReadonlyCommand(ctx, conn, command)
    return
  }
  const session = conn.selectedSession
  const execution = command.type === 'input.submit'
    || command.type === 'collaboration.input'
    || (command.type === 'input.manage' && command.action !== 'list')
  if (session !== null && execution && ctx.sessions.isArchived(session)) {
    rejectArchivedExecution(ctx, conn, session, command)
    return
  }
  const root = session !== null && execution ? ctx.sessions.workRoot(session) : undefined
  const release = root === undefined ? undefined : ctx.sessions.admit(root)
  try {
    const prepared = await prepareSubmittedInput(ctx, conn, session, command)
    if (!prepared.ok) return
    await routeCommand(ctx, deps, conn, gen, prepared.command)
  } finally { release?.() }
}

/** 客户端命令的受理、路由与回执。 */
export function installCommands(ctx: CommandsContext): void {
  const workerObservationEnv = (ctx.workerEnvironment ??= createCachedLoginEnvironment())
  const read = installReadCommands(ctx)
  const settingsCommands = installSettingsCommands(ctx)
  const inputCommands = installInputCommands(ctx)
  const admission = installAdmission(ctx, read.pushGitState)
  const deps: CommandDeps = { workerObservationEnv, read, settingsCommands, inputCommands }

  ctx.accept = admission.accept
  ctx.acceptLink = admission.acceptLink
  ctx.stopPrewarmed = (executor, why) => stopPrewarmed(ctx, executor, why)
  ctx.detachForSwitch = (conn) => detachForSwitch(ctx, conn)
  ctx.switchLocalTarget = (conn, input) => switchLocalTarget(ctx, conn, input, read.pushGitState)
  ctx.catalog = read.catalog
  ctx.readHistory = read.readHistory
  ctx.onCommand = (conn, gen, command) => handleIncomingCommand(ctx, deps, conn, gen, command)
  ctx.acceptCommand = (conn, gen, command) => routeCommand(ctx, deps, conn, gen, command)
  ctx.collaborationCommand = (conn, command) => collaborationCommand(ctx, conn, command)
  ctx.stopRun = (conn, session, scope) => stopRun(ctx, conn, session, scope)
  ctx.confirmStop = (conn, session) => confirmStop(ctx, conn, session)
  ctx.dropConnection = (id) => dropConnection(ctx, id)
  ctx.answerQuestion = (conn, message) => answerQuestion(ctx, conn, message)
  ctx.cancelQuestion = (requestId, executor) => cancelQuestion(ctx, requestId, executor)
  ctx.clearSessionQuestion = clearSessionQuestion
  ctx.replayQuestions = (conn, session, executor) => replayQuestions(ctx, conn, session, executor)
}
