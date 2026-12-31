/** `/btw` 旁路快问命令路由与只读唤醒执行者生命周期。 */
import { existsSync } from 'node:fs'
import type { Command, ModelSwitchRequest } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import type { RunRecord } from '../facts.ts'
import { memoryWorkspace } from '../memory.ts'
import type {
  ManagerClusterSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type RetireBtwContext =
  & Readonly<Pick<ManagerConnectionsSlice, 'sessions' | 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>

export type CommandsBtwContext =
  & RetireBtwContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'control' | 'lastRuns' | 'stopped'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'liveOf' | 'spawn'>>

type BtwCommand = Extract<Command, { readonly type: 'btw.ask' | 'btw.cancel' | 'btw.close' }>

function resolveActiveWorktreeRoot(ctx: CommandsBtwContext, session: string): string | undefined {
  const rootSession = ctx.sessions.workRoot(session)
  const member = ctx.store.collaboration.getMemberBySession(session)
  const wtSession = member?.workspaceMode === 'worktree' ? session : rootSession
  const wtId = ctx.store.worktrees.getSessionActiveWorktree(wtSession)
  const activeWt = wtId === null ? undefined : ctx.store.worktrees.getWorktree(wtId)
  if (activeWt !== undefined && activeWt.state === 'active' && existsSync(activeWt.path)) {
    return activeWt.path
  }
  if (
    member?.workspaceMode === 'worktree' &&
    member.worktreePath !== undefined &&
    existsSync(member.worktreePath)
  ) {
    return member.worktreePath
  }
  return undefined
}

function findReadonlyBtwExecutor(
  ctx: CommandsBtwContext,
  session: string,
  switchReq: ModelSwitchRequest | undefined,
  activeWorktreeRoot: string | undefined,
): Executor | undefined {
  const desiredKey = JSON.stringify(switchReq ?? null)
  const desiredWorktreeKey = activeWorktreeRoot ?? ''
  let matched: Executor | undefined
  for (const one of ctx.executors) {
    if (
      one.readonlyWake === true &&
      one.run.session === session &&
      one.run.ended === undefined &&
      !one.run.stopping &&
      !one.exited
    ) {
      if (
        matched === undefined &&
        (one.readonlySwitchKey ?? 'null') === desiredKey &&
        (one.readonlyWorktreeKey ?? '') === desiredWorktreeKey
      ) {
        matched = one
        continue
      }
      if (ctx.btw?.hasActiveForks(one) !== true) {
        one.run.stopping = true
        send(one, { t: 'bye', why: '只读旁路上下文（模型或工作树）变更，旧空闲实例让位' })
        void ctx.runStops?.escalateStop(one)
      }
    }
  }
  return matched
}

export function retireIdleReadonlyBtwExecutors(ctx: RetireBtwContext, session: string): void {
  const targetRoot = ctx.sessions.workRoot(session)
  for (const one of ctx.executors) {
    if (
      one.readonlyWake === true &&
      (one.run.session === session || (one.run.session !== null && ctx.sessions.workRoot(one.run.session) === targetRoot)) &&
      one.run.ended === undefined &&
      !one.run.stopping &&
      !one.exited &&
      ctx.btw?.hasActiveForks(one) !== true
    ) {
      one.run.stopping = true
      send(one, { t: 'bye', why: '主会话已启动，空闲只读旁路实例让位' })
      void ctx.runStops?.escalateStop(one)
    }
  }
}

function sendBtwFailed(
  ctx: CommandsBtwContext,
  conn: ClientConn,
  command: Extract<BtwCommand, { readonly type: 'btw.ask' }>,
  reason: string,
): void {
  if (conn.link.closed) return
  conn.link.send({
    t: 'ev',
    gen: null,
    event: {
      id: 0,
      turn: null,
      at: ctx.now(),
      session: command.session,
      kind: 'btw.state',
      data: {
        forkId: command.forkId,
        requestId: command.requestId,
        state: 'failed',
        beforeFirstToken: true,
        reason,
      },
    },
  })
}

function isRunClosing(executor: Executor | undefined, previous: RunRecord | undefined): boolean {
  return (
    executor?.run.stopping === true ||
    (executor === undefined &&
      previous !== undefined &&
      (previous.ended === undefined || previous.reclaimPending || previous.reclaimNote !== undefined))
  )
}

function handleBtwCancel(
  ctx: CommandsBtwContext,
  conn: ClientConn,
  command: Extract<BtwCommand, { readonly type: 'btw.cancel' }>,
): void {
  if (ctx.btw?.cancelPendingWake(conn.id, command.forkId, command.requestId) === true) {
    return
  }
  const route = ctx.btw?.getForConn(conn.id, command.forkId)
  if (route === undefined) return
  const targetReqId = command.requestId ?? route.activeRequestId ?? ''
  const removedPreReady = ctx.control.btwCancel(route.executor, {
    t: 'btw.cancel',
    session: route.session,
    forkId: command.forkId,
    ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
  })
  if (removedPreReady) {
    ctx.btw?.deliverState(route.executor, {
      forkId: command.forkId,
      requestId: targetReqId,
      state: 'cancelled',
      beforeFirstToken: true,
    })
  }
}

async function wakeReadonlyBtwExecutor(
  ctx: CommandsBtwContext,
  conn: ClientConn,
  command: Extract<BtwCommand, { readonly type: 'btw.ask' }>,
): Promise<Executor | undefined> {
  const capturedSelectionRev = ctx.connections.selectionRevision(conn)
  const capturedSelectedSession = conn.selectedSession
  const capturedTargetSwitchRev = ctx.connections.targetSwitchRevision(conn)
  const capturedSwitch = conn.switch
  const wakeResult = ctx.btw?.beginPendingWake({
    forkId: command.forkId,
    connId: conn.id,
    session: command.session,
    requestId: command.requestId,
  })
  if (wakeResult !== undefined && !wakeResult.ok) {
    sendBtwFailed(ctx, conn, command, wakeResult.reason)
    return undefined
  }
  const wakeToken = wakeResult?.token
  let workspace: readonly string[]
  try {
    workspace = await memoryWorkspace(ctx.store, command.session, [])
  } catch (error) {
    const validOnErr = wakeToken === undefined || ctx.btw?.consumePendingWake(command.forkId, wakeToken) === true
    if (validOnErr && !conn.link.closed) {
      sendBtwFailed(ctx, conn, command, `读取会话工作区失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return undefined
  }
  const stillValidWake = wakeToken === undefined || ctx.btw?.consumePendingWake(command.forkId, wakeToken) === true
  const targetChanged =
    (ctx.connections.selectionRevision(conn) !== capturedSelectionRev &&
      conn.selectedSession !== capturedSelectedSession) ||
    ctx.connections.targetSwitchRevision(conn) !== capturedTargetSwitchRev ||
    ctx.gateway?.isRemoteTargeted(conn.id) === true
  if (!stillValidWake || conn.link.closed || ctx.stopped || targetChanged) {
    if (stillValidWake && !conn.link.closed) {
      sendBtwFailed(ctx, conn, command, ctx.stopped ? 'Engine 正在停止' : '当前目标会话已切换，已取消本次旁路快问')
    }
    return undefined
  }
  if (ctx.store.isSessionArchived(command.session)) {
    sendBtwFailed(ctx, conn, command, '当前会话已归档，请先恢复会话后再使用 /btw')
    return undefined
  }
  const postLive = ctx.liveOf(command.session)
  const postPrev = ctx.lastRuns.get(command.session)
  if (isRunClosing(postLive, postPrev)) {
    sendBtwFailed(ctx, conn, command, '该会话上一次执行正在收尾中，请稍后重试')
    return undefined
  }
  const resolvedWorktreeRoot = resolveActiveWorktreeRoot(ctx, command.session)
  const executor =
    postLive ??
    findReadonlyBtwExecutor(ctx, command.session, capturedSwitch, resolvedWorktreeRoot) ??
    ctx.spawn({
      session: command.session,
      explicit: false,
      readonlyWake: true,
      cwd: workspace[0] ?? conn.cwd,
      ...(workspace.length === 0 && conn.explicitWorkspace !== undefined
        ? { explicitWorkspace: conn.explicitWorkspace }
        : {}),
      ...(capturedSwitch === undefined ? {} : { switch: capturedSwitch }),
      ...(resolvedWorktreeRoot === undefined ? {} : { activeWorktreeRoot: resolvedWorktreeRoot }),
      environment:
        conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
          ? conn.localEnvironment
          : conn.environment,
    }) ??
    ctx.liveOf(command.session) ??
    findReadonlyBtwExecutor(ctx, command.session, capturedSwitch, resolvedWorktreeRoot)
  if (executor === undefined) {
    sendBtwFailed(ctx, conn, command, '无法启动执行进程以处理旁路快问')
  }
  return executor
}

async function handleBtwAsk(
  ctx: CommandsBtwContext,
  conn: ClientConn,
  command: Extract<BtwCommand, { readonly type: 'btw.ask' }>,
): Promise<void> {
  if (ctx.stopped) {
    sendBtwFailed(ctx, conn, command, 'Engine 正在停止')
    return
  }
  if (!ctx.store.hasSession(command.session)) {
    sendBtwFailed(ctx, conn, command, '当前会话尚未建立或已不可达')
    return
  }
  if (ctx.store.isSessionArchived(command.session)) {
    sendBtwFailed(ctx, conn, command, '当前会话已归档，请先恢复会话后再使用 /btw')
    return
  }

  const existingRoute = ctx.btw?.getForConn(conn.id, command.forkId)
  const routeExecutor =
    existingRoute !== undefined &&
    existingRoute.session === command.session &&
    !existingRoute.executor.exited &&
    !existingRoute.executor.run.stopping &&
    existingRoute.executor.run.ended === undefined
      ? existingRoute.executor
      : undefined

  const activeWorktreeRoot = resolveActiveWorktreeRoot(ctx, command.session)
  let executor =
    routeExecutor ??
    ctx.liveOf(command.session) ??
    findReadonlyBtwExecutor(ctx, command.session, conn.switch, activeWorktreeRoot)
  const previous = ctx.lastRuns.get(command.session)
  if (isRunClosing(executor, previous)) {
    sendBtwFailed(ctx, conn, command, '该会话上一次执行正在收尾中，请稍后重试')
    return
  }

  if (executor === undefined) {
    executor = await wakeReadonlyBtwExecutor(ctx, conn, command)
    if (executor === undefined) return
  }

  if (ctx.btw !== undefined) {
    const bound = ctx.btw.bindFork({
      forkId: command.forkId,
      connId: conn.id,
      session: command.session,
      executor,
      requestId: command.requestId,
    })
    if (!bound.ok) {
      sendBtwFailed(ctx, conn, command, bound.reason)
      return
    }
  }
  ctx.control.btwAsk(executor, {
    t: 'btw.ask',
    session: command.session,
    forkId: command.forkId,
    requestId: command.requestId,
    text: command.text,
    ...(command.refs === undefined ? {} : { refs: command.refs }),
  })
}

export async function handleBtwCommand(
  ctx: CommandsBtwContext,
  conn: ClientConn,
  command: BtwCommand,
): Promise<void> {
  if (command.type === 'btw.close') {
    ctx.btw?.closeFork(command.forkId, conn.id)
    return
  }
  if (command.type === 'btw.cancel') {
    handleBtwCancel(ctx, conn, command)
    return
  }
  await handleBtwAsk(ctx, conn, command)
}
