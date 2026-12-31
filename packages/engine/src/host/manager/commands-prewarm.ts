/** 预热执行者生命周期、本机身份标注与本地 target 切换。 */
import type { ResumeResolution, WorkContextSnapshot } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import { resumeLineText } from '../session-management.ts'
import { buildWorkContextSnapshot, localWorkOriginOf, validateTargetWorkspace } from '../work-context.ts'
import { cancelUnwatchedAuth, type CommandsQuestionContext } from './commands-question.ts'
import type {
  ManagerClusterSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type IdentityWithNodeContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'identity'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster'>>

export type LocalOriginContext =
  & IdentityWithNodeContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'nodeName' | 'options'>>

export type StopPrewarmedContext = Readonly<Pick<ManagerStoppingSlice, 'runStops'>>

export type DetachForSwitchContext =
  & CommandsQuestionContext
  & StopPrewarmedContext
  & Readonly<Pick<ManagerConnectionsSlice, 'btw'>>

export type SwitchLocalTargetContext =
  & LocalOriginContext
  & DetachForSwitchContext
  & Readonly<Pick<ManagerExecutorsSlice, 'stopped'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'catalog' | 'readHistory'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'retarget' | 'spawnFresh'>>

export type SwitchLocalTargetInput = {
  readonly workspace?: string
  readonly session?: string
  readonly environment?: Readonly<Record<string, string>>
  readonly onBeforeAttach?: (context: WorkContextSnapshot) => void
  readonly onAfterAttach?: (context: WorkContextSnapshot) => void
}

export function identityWithNode(ctx: IdentityWithNodeContext) {
  return {
    ...ctx.identity,
    nodeId: ctx.identity.nodeId ?? ctx.cluster.getSelfNodeId(),
  }
}

export function stampLocalResumeOrigin(ctx: LocalOriginContext, resolution: ResumeResolution): ResumeResolution {
  const origin = localWorkOriginOf({
    identity: identityWithNode(ctx),
    nodeName: ctx.nodeName,
    base: ctx.options.magic.base,
    isRemote: false,
  })
  switch (resolution.status) {
    case 'matched':
    case 'archived':
      return { ...resolution, origin }
    case 'ambiguous':
      return {
        ...resolution,
        candidates: resolution.candidates.map((candidate) => ({ ...candidate, origin })),
      }
    case 'missing':
      return resolution
  }
}

export function isUnusedPrewarm(executor: Executor): boolean {
  return (
    executor.run.session === null
    && !executor.run.busy
    && !executor.run.turnActive
    && !executor.run.stopping
  )
}

export function stopPrewarmed(ctx: StopPrewarmedContext, executor: Executor, why: string): void {
  if (executor.run.stopping || executor.run.ended !== undefined) return
  executor.run.stopping = true
  if (executor.run.ready) {
    send(executor, { t: 'bye', why })
  } else {
    const sent = executor.link.send({ t: 'bye', why })
    executor.spawned.cancel()
    if (!sent) executor.spawned.kill?.()
  }
  void ctx.runStops.escalateStop(executor)
}

export function detachForSwitch(ctx: DetachForSwitchContext, conn: ClientConn): void {
  ctx.btw?.dropConn(conn.id)
  const prevTarget = conn.target
  if (prevTarget !== undefined && isUnusedPrewarm(prevTarget)) {
    stopPrewarmed(ctx, prevTarget, '切换目标，预热件让位')
  }
  if (!conn.link.closed) {
    for (const [requestId, pending] of ctx.questionRequests) {
      if (prevTarget !== undefined && pending.executor === prevTarget) {
        conn.link.send({ t: 'question.settled', requestId })
      }
    }
  }
  ctx.connections.detachSelection(conn)
  cancelUnwatchedAuth(ctx)
}

export async function switchLocalTarget(
  ctx: SwitchLocalTargetContext,
  conn: ClientConn,
  input: SwitchLocalTargetInput,
  pushGitState: (conn: ClientConn, session?: string | null) => Promise<void>,
): Promise<{ readonly ok: true; readonly context: WorkContextSnapshot } | { readonly ok: false; readonly error: string }> {
  let nextCwd = conn.localCwd
  let nextExplicitWorkspace: string | undefined
  if (input.workspace !== undefined) {
    const check = validateTargetWorkspace(ctx.options.magic, input.workspace, conn.cwd, ctx.options.coding)
    if (!check.ok) return { ok: false, error: check.error }
    nextCwd = check.resolvedPath
    nextExplicitWorkspace = check.resolvedPath
  }

  const context = await buildWorkContextSnapshot({
    magic: ctx.options.magic,
    identity: identityWithNode(ctx),
    nodeName: ctx.nodeName,
    cwd: nextCwd,
    ...(nextExplicitWorkspace === undefined ? {} : { explicitWorkspace: nextExplicitWorkspace }),
    ...(conn.switch === undefined ? {} : { switch: conn.switch }),
    isRemote: false,
    environment: input.environment ?? (Object.keys(conn.environment).length > 0 ? conn.environment : conn.localEnvironment),
    ...(ctx.options.coding === undefined ? {} : { coding: ctx.options.coding }),
  })
  if (conn.link.closed) return { ok: false, error: '客户端已断开' }
  if (ctx.stopped) return { ok: false, error: 'Magic Code 正在退出' }

  if (input.onBeforeAttach !== undefined) {
    input.onBeforeAttach(context)
  } else {
    ctx.connections.markTargetSwitched(conn)
    detachForSwitch(ctx, conn)
  }
  ctx.connections.updateCwd(conn, nextCwd, nextExplicitWorkspace)
  if (input.environment !== undefined) {
    ctx.connections.updateEnvironment(conn, input.environment)
  } else if (Object.keys(conn.environment).length === 0 && Object.keys(conn.localEnvironment).length > 0) {
    ctx.connections.updateEnvironment(conn, conn.localEnvironment)
  }

  if (input.session !== undefined) {
    const raw = stampLocalResumeOrigin(ctx, ctx.store.resolveSession(input.session))
    if (raw.status === 'matched') {
      if (raw.archived) {
        ctx.connections.selectSession(conn, raw.session)
        void ctx.catalog(conn).then(() => ctx.readHistory(conn, raw.session)).then(() => pushGitState(conn, raw.session))
      } else {
        ctx.retarget(conn, raw.session)
      }
    } else {
      ctx.connections.selectSession(conn, null)
      const line = resumeLineText(raw)
      if (line !== undefined) conn.link.send({ t: 'line', text: line })
      void ctx.catalog(conn)
      void pushGitState(conn, null)
      if (conn.target === undefined && !ctx.stopped) ctx.spawnFresh(conn)
    }
  } else {
    ctx.connections.selectSession(conn, null)
    void pushGitState(conn, null)
    if (conn.target === undefined && !ctx.stopped) ctx.spawnFresh(conn)
  }

  input.onAfterAttach?.(context)
  return { ok: true, context }
}
