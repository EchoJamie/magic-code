import type {
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type BindIdleWatchersContext =
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'stopped'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>

export type BroadcastGoalContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>

export type AcceptSessionInputContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns'>>

export type WatchInputConsumptionContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>

export type CommandsInputContext =
  & BindIdleWatchersContext
  & AcceptSessionInputContext
  & WatchInputConsumptionContext
  & Readonly<Pick<ManagerCollaborationSlice, 'collaboration' | 'collaborationInputs'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'liveOf' | 'spawn'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'startMember'>>
import type { Executor } from '../executor-control.ts'
import type { ClientConn } from '../connections.ts'
import type { AgentModelConfig, Command, InputSubmit } from '@magic/protocol'
import { PENDING_INPUT_LIMIT, pendingViews } from '@magic/protocol'
import { bindSessionReferences, materializeInputImages } from '@magic/agent-core'
import { readNotes } from '../memory.ts'

/**
 * 新/活执行者就位后，把同会话上尚未绑定执行者的空闲本地客户端一并绑定（写者先行绑定，
 * 其余监听者由 `connections.bind` 自动落入只读观察，确保实时收到本轮事件）。
 */
export function bindIdleWatchers(
  ctx: BindIdleWatchersContext,
  session: string,
  executor: Executor,
  exclude?: ClientConn,
): void {
  const clients = ctx.connections?.clients
  if (
    clients === undefined ||
    ctx.stopped ||
    executor.exited ||
    executor.run?.stopping ||
    executor.run?.ended !== undefined ||
    executor.readonlyWake === true ||
    executor.run?.session !== session
  ) {
    return
  }
  for (const client of clients.values()) {
    if (
      client !== exclude &&
      !client.link.closed &&
      ctx.gateway?.isRemoteTargeted(client.id) !== true &&
      client.selectedSession === session &&
      !client.target
    ) {
      ctx.connections.bind(client, executor)
    }
  }
}

export function broadcastGoal(ctx: BroadcastGoalContext, session: string, at: number, goal = ctx.store.goal.getGoal(session), sender?: ClientConn) {
  const message = { t: 'ev', gen: null, event: { id: 0, turn: null, at, session, kind: 'goal.changed', data: { goal } } } as const
  if (sender && !sender.link.closed) sender.link.send(message)
  for (const conn of ctx.connections.clients.values()) {
    if (conn !== sender && !conn.link.closed && conn.selectedSession === session) conn.link.send(message)
  }
}

export function acceptSessionInput(ctx: AcceptSessionInputContext, target: string | { session: string; workspace?: string; model?: AgentModelConfig }, command: InputSubmit, promoteAt: 'accept' | 'consume' = 'accept') {
  const { store, now } = ctx
  const session = typeof target === 'string' ? target : target.session
  const ref = command.ref ?? crypto.randomUUID()
  const records = store.serviceFor(session)
  if (typeof target === 'string' && records.inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT) {
    records.inputs.reject({ ...command, ref }, '待办已满', now(), 'capacity')
    ctx.pushRuns()
    return { session, ref, reason: '待办已满' }
  }
  store.commitInput(() => {
    if (typeof target !== 'string') {
      store.createSession(session, now())
      if (target.workspace) store.anchorSessionWorkspace(session, [target.workspace])
      if (target.model) store.setSessionModel(session, target.model.model, target.model.provider, target.model.choice)
    }
    records.inputs.accept({ ...command, ref }, now())
    if (typeof target === 'string' && promoteAt === 'accept') ctx.scheduler?.promoteIfNeeded(session, command.origin, command.local)
  })
  return { command: { ...command, ref }, session }
}

// 战报转正随实际消费广播，终端继续或重试时也走同一条路径。
export function watchInputConsumption(ctx: WatchInputConsumptionContext, target: Executor, session: string, ref: string, resolve?: (error?: string) => void) {
  const report = ctx.scheduler?.isScheduleTurn(target) ? ctx.scheduler : undefined
  if ((!resolve && !report) || target.companionInputs?.has(ref)) return
  const pending = target.companionInputs ??= new Map<string, (error?: string) => void>()
  pending.set(ref, error => {
    pending.delete(ref)
    if (error === undefined && report) report.broadcastPromotion(ctx.store.schedules.getRunBySession(session)!)
    resolve?.(error)
  })
}

export function installInputCommands(ctx: CommandsInputContext): {
  /**
   * **受理前移**（事务性发件箱）：deliver 前把输入落账。返回 `undefined`
   * ＝ 已拒（回执已发，容量），调用方直接返回。
   */
  readonly acceptInput: (conn: ClientConn, command: Extract<Command, { readonly type: 'input.submit' }>) => { readonly command: Command; readonly session: string } | undefined
  /** input.manage 各支（edit/withdraw/continue|consume/retry/list）——处理后返回 true。 */
  readonly handleInputManage: (conn: ClientConn, command: Extract<Command, { readonly type: 'input.manage' }>) => Promise<boolean>
} {
  const { now, store } = ctx

  function acceptInput(conn: ClientConn, command: Extract<Command, { readonly type: 'input.submit' }>): { readonly command: Command; readonly session: string } | undefined {
    const result = acceptSessionInput(ctx, conn.selectedSession ?? { session: crypto.randomUUID() }, command)
    if (result.command) return result
    const { session, ref, reason } = result
    conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session, kind: 'input.settled', data: { ok: false, ref, reason, rejectedKind: 'capacity' } } })
    return undefined
  }

  async function handleInputManage(conn: ClientConn, command: Extract<Command, { readonly type: 'input.manage' }>): Promise<boolean> {
    const origin = conn.selectedSession
    const work = origin === null ? undefined : store.collaboration.collabForSession(origin)
    const member = command.member === undefined ? undefined : work === undefined ? undefined : store.collaboration.listMembers(work.collabId).find(one => one.name === command.member || one.sessionId === command.member)
    const session = command.member === undefined ? origin : member?.sessionId
    if (session == null) { conn.link.send({ t: 'line', text: '当前输入目标不存在，未修改' }); return true }
    const inputs = store.serviceFor(session).inputs
    let note: string | undefined
    let withdrawnRefs: readonly string[] | undefined
    if (command.action === 'edit') {
      try {
        let input = await bindSessionReferences(command.input, store)
        for (const ref of input.refs ?? []) {
          if (ref.kind !== 'note') continue
          if (ref.session !== session) throw new Error('纠正对象与发送目标不一致')
          if (!(await readNotes(store, session, { path: ref.source })).page) throw new Error('所选笔记已不可读取；原稿保留')
        }
        if (input.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
          const materialized = await materializeInputImages(input, store.blobs)
          if (!materialized.ok) throw new Error(materialized.reason)
          input = materialized.input
        }
        note = inputs.edit(command.ref, command.revision, input) ? '已保存未消费输入' : '输入已消费或已改变，未修改'
      } catch (error) { note = `未修改输入：${error instanceof Error ? error.message : String(error)}` }
    }
    if (command.action === 'withdraw' && inputs.withdraw(command.ref, command.revision)) {
      withdrawnRefs = [command.ref]
      ctx.liveOf(session)?.companionInputs?.get(command.ref)?.('输入已撤回')
      ctx.pushRuns()
    }
    if (command.action === 'continue' || command.action === 'consume' || command.action === 'retry') {
      const row = inputs.get(command.ref)
      const retry = command.action === 'retry'
      const stale = retry ? '输入已消费或已改变，未重试' : '输入已消费或已改变，未继续'
      if (!row || row.revision !== command.revision || (!retry && row.state !== 'pending')) {
        note = stale
      } else if (retry && row.state !== 'failed' && row.state !== 'rejected') {
        note = '只有失败或被拒的输入才能重试——待办里的直接点「立即消费」'
      } else {
        const environment = conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
          ? conn.localEnvironment
          : conn.environment
        const target = member ?? work?.self
        let executor = ctx.liveOf(session)
        // 成员就绪时会自动扫描待办，重试行要等启动完成才能转回 pending。
        if (target && (!executor || executor.run.stopping)) executor = await ctx.startMember(target, environment)
        const retried = retry && inputs.retry(row.ref, row.revision)
        const fresh = inputs.get(row.ref)
        if (fresh?.state !== 'pending' || (retry ? !retried : fresh.revision !== command.revision)) {
          note = stale
        } else {
          if (retried) {
            ctx.pushRuns()
            note = row.state === 'failed'
              ? (row.failedFrom === 'executing' ? '已重试——它可能已执行过一部分，重新送达' : '已重试，重新送达')
              : '已重新受理，重新送达'
          }
          executor ??= ctx.spawn({
            session, explicit: true, cwd: conn.cwd, environment,
            ...(conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
          })
          if (executor === undefined) note = '当前执行者不可用，输入保留在待办'
          else {
            if (target) ctx.collaboration.resumeMember(target, now())
            if (member !== undefined) ctx.collaborationInputs.set(fresh.ref, { conn, session: origin!, target: session, ref: fresh.ref })
            else if (conn.target !== executor && conn.selectedSession === session) ctx.connections.bind(conn, executor)
            bindIdleWatchers(ctx, session, executor, member === undefined ? conn : undefined)
            if (fresh.input.origin === 'user' && !fresh.input.local) watchInputConsumption(ctx, executor, session, fresh.ref)
            ctx.deliver(executor, { ...command, revision: fresh.revision, action: 'consume' })
          }
        }
      }
    }
    conn.link.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: now(),
        session,
        kind: 'input.pending',
        data: {
          inputs: pendingViews(inputs.list()),
          ...(note === undefined ? {} : { note }),
          ...(withdrawnRefs === undefined ? {} : { withdrawnRefs }),
        },
      },
    })
    return true
  }

  return { acceptInput, handleInputManage }
}
