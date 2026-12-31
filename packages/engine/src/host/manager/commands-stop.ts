/** 停止请求分流、强制确认收尾与连接摘除清理。 */
import type { StopScope } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import { refresh } from '../facts.ts'
import { cancelUnwatchedAuth, type CommandsQuestionContext } from './commands-question.ts'
import type {
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type ConfirmStopContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'diagnosticLog' | 'identity' | 'now'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'lastRuns'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns' | 'saveRuns'>>

export type StopRunContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'sessions'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaboration'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'reportStop'>>

export type DropConnectionContext =
  & CommandsQuestionContext
  & Readonly<Pick<ManagerConnectionsSlice, 'btw'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaborationInputs'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>

export type CommandsStopContext = ConfirmStopContext & StopRunContext & DropConnectionContext

/**
 * **强制确认已停**（停止追踪语义）：unconfirmed 的退出命令——核销为已停、
 * 停止重试回收；不保证执行器已停（原命令的副作用可能仍在发生——确认框已明示）。
 */
export function confirmStop(
  ctx: ConfirmStopContext,
  conn: Pick<ClientConn, 'id' | 'link'>,
  session: string,
): void {
  const run = ctx.lastRuns.get(session)
  if (run === undefined || run.ended === undefined || (!run.reclaimPending && run.reclaimNote === undefined)) {
    conn.link.send({ t: 'line', text: '这条会话没有待确认的停止——没有要确认的事' })
    return
  }
  ctx.diagnosticLog.write('warn', 'stop.confirmed-unverified', { ...ctx.identity, session, run: String(run.gen) })
  run.reclaimPending = false
  run.reclaimNote = undefined
  run.owned = []
  refresh(run, ctx.now())
  ctx.runStops.settleStop(run, undefined)
  conn.link.send({ t: 'line', text: '已按你的确认收尾；请留意原命令是否仍在后台运行' })
  ctx.saveRuns(true)
  ctx.pushRuns()
}

/**
 * **停止的两路**：
 * - **轻停**（`turn`/`run`）——只停这一条会话的执行者。
 * - **重停**（`collaboration`/`worker`）——停止整组协作或指定单个 worker，不删未合入的 worktree。
 */
export function stopRun(
  ctx: StopRunContext,
  conn: Pick<ClientConn, 'id'>,
  session: string,
  scope: StopScope,
): void {
  if (scope !== 'collaboration' && scope !== 'worker') {
    ctx.runStops.stopExecution(conn, session, scope)
    return
  }
  const work = ctx.store.collaboration.collabForSession(session)
  if (work === undefined) {
    ctx.runStops.stopExecution(conn, session, scope)
    return
  }
  if (scope === 'worker' && work.self.name === 'coordinator') {
    ctx.reportStop(conn.id, session, scope, 'unconfirmed', '当前目标不是协作成员，无法按单成员范围停止')
    return
  }
  ctx.store.attention.clear(ctx.sessions.workRoot(session))
  ctx.reportStop(conn.id, session, scope, 'accepted')
  void ctx.collaboration.command(work.collabId, {
    type: 'collaboration.stop',
    ...(scope === 'worker' ? { member: work.self.name } : {}),
  }).then(
    () => ctx.reportStop(conn.id, session, scope, 'done'),
    error => ctx.reportStop(conn.id, session, scope, 'unconfirmed', String(error)),
  )
}

export function dropConnection(ctx: DropConnectionContext, id: number): void {
  ctx.btw?.dropConn(id)
  ctx.gateway?.unregisterLocalConn(id)
  ctx.connections.dropClient(id)
  for (const [key, owner] of ctx.collaborationInputs) {
    if (owner.conn.id === id) ctx.collaborationInputs.delete(key)
  }
  cancelUnwatchedAuth(ctx)
}
