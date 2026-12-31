/** 协作命令路由与工作环境承接。 */
import type { CollaborationCommand } from '@magic/protocol'
import { createWorkEnvironment } from '../../state/work-environment.ts'
import type { ClientConn } from '../connections.ts'
import type {
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type CommandsCollaborationContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'options' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'closingEnvironments' | 'connections' | 'environments' | 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaboration' | 'collaborationInputs'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'collaborationEvent' | 'viewingSelfGuard'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'environmentFor'>>

function ensureCollaborationEnvironment(ctx: CommandsCollaborationContext, conn: ClientConn, session: string): void {
  const existingEnv = ctx.environmentFor(session)
  const effectiveEnv =
    conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
      ? conn.localEnvironment
      : conn.environment
  if (
    existingEnv !== undefined &&
    !(
      Object.keys(existingEnv.env).length === 0 &&
      Object.keys(effectiveEnv).length > 0 &&
      ![...ctx.executors].some((one) => one.network === existingEnv)
    )
  ) {
    return
  }
  if (existingEnv !== undefined) {
    const closing = existingEnv.close()
    ctx.closingEnvironments.add(closing)
    void closing.then(
      () => ctx.closingEnvironments.delete(closing),
      (error) => ctx.options.log?.(`工作网络连接尚未收妥：${String(error)}`),
    )
  }
  ctx.environments.set(ctx.sessions.workRoot(session), createWorkEnvironment(effectiveEnv))
}

export async function collaborationCommand(
  ctx: CommandsCollaborationContext,
  conn: ClientConn,
  command: CollaborationCommand,
): Promise<void> {
  const session = conn.selectedSession
  if (session === undefined || session === null) return
  let submitted = command
  if (command.type === 'collaboration.read') {
    // 当前会话自身不再作为「查看成员」——选择一并清掉，回执仍按这一份请求发回。
    const member = ctx.viewingSelfGuard(conn, command.member)
    ctx.connections.selectMember(conn, member)
    submitted = { type: 'collaboration.read', ...(member === undefined ? {} : { member }) }
  }
  let inputKey: string | undefined
  if (command.type === 'collaboration.input') {
    ensureCollaborationEnvironment(ctx, conn, session)
    inputKey = command.input.ref ?? crypto.randomUUID()
    const work = ctx.store.collaboration.collabForSession(session)
    const target = command.member === undefined
      ? work?.collabId
      : ctx.store.collaboration.listMembers(work?.collabId ?? session).find(one => one.sessionId === command.member || one.name === command.member)?.sessionId
    ctx.collaborationInputs.set(inputKey, {
      conn,
      session,
      target: target ?? session,
      ...(command.input.ref === undefined ? {} : { ref: command.input.ref }),
    })
    submitted = { ...command, input: { ...command.input, ref: inputKey } }
  }
  try {
    const view = await ctx.collaboration.command(session, submitted)
    if (submitted.type === 'collaboration.read' && submitted.member !== conn.collaborationMember) return
    ctx.collaborationEvent(conn, view)
  } catch (error) {
    if (command.type === 'collaboration.input') {
      if (inputKey !== undefined) ctx.collaborationInputs.delete(inputKey)
      const rejectedKind = typeof (error as { rejectedKind?: unknown }).rejectedKind === 'string'
        ? (error as { rejectedKind: 'capacity' | 'closing' | 'archived' }).rejectedKind
        : undefined
      conn.link.send({
        t: 'ev',
        gen: conn.target?.gen ?? null,
        event: {
          kind: 'input.settled',
          data: {
            ok: false,
            ...(command.input.ref === undefined ? {} : { ref: command.input.ref }),
            reason: String(error),
            ...(rejectedKind === undefined ? {} : { rejectedKind }),
          },
          session,
          id: ctx.store.serviceFor(session).nextId(),
          at: ctx.now(),
          turn: null,
        },
      })
    }
    ctx.collaborationEvent(conn, await ctx.collaboration.view(session, conn.collaborationMember, String(error)))
  }
}
