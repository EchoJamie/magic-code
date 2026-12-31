/** 输入引用绑定／图片物化、已受理提交派发（含预热件 fail-closed 交接）与空闲会话唤醒。 */
import { PENDING_INPUT_LIMIT, type Command } from '@magic/protocol'
import { bindSessionReferences, materializeInputImages, stripInputImageData } from '@magic/agent-core'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import { refresh } from '../facts.ts'
import { readNotes } from '../memory.ts'
import { retireIdleReadonlyBtwExecutors, type RetireBtwContext } from './commands-btw.ts'
import { bindIdleWatchers, type BindIdleWatchersContext } from './commands-input.ts'
import { isUnusedPrewarm, stopPrewarmed, type StopPrewarmedContext } from './commands-prewarm.ts'
import type {
  ManagerExecutorsSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
} from './context.ts'

export type PrepareSubmittedInputContext = Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>

export type DispatchAcceptedSubmitContext =
  & BindIdleWatchersContext
  & StopPrewarmedContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'control'>>
  & Readonly<Pick<ManagerStoppingSlice, 'stopGenerations'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'clearTurnNotice'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'liveOf' | 'spawn'>>
  & Pick<ManagerStoppingSlice, 'nextStopGeneration'>

export type ResumeIdleSelectedSessionContext =
  & BindIdleWatchersContext
  & RetireBtwContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'lastRuns'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'liveOf' | 'spawn'>>

export type CommandsSubmitContext =
  & PrepareSubmittedInputContext
  & DispatchAcceptedSubmitContext
  & ResumeIdleSelectedSessionContext

export type AcceptInputFn = (
  conn: ClientConn,
  command: Extract<Command, { readonly type: 'input.submit' }>,
) => { readonly command: Command; readonly session: string } | undefined

export async function prepareSubmittedInput(
  ctx: PrepareSubmittedInputContext,
  conn: ClientConn,
  session: string | null,
  command: Command,
): Promise<{ readonly ok: true; readonly command: Command } | { readonly ok: false }> {
  const input = command.type === 'input.submit'
    ? command
    : command.type === 'collaboration.input'
      ? command.input
      : undefined
  const needsImageMaterialize = input?.local !== true && input?.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))
  const needsRefBind = input?.local !== true && input?.refs?.some(ref => ref.kind === 'session' || ref.kind === 'note')
  if (input === undefined || (!needsRefBind && !needsImageMaterialize)) {
    return { ok: true, command }
  }
  const target = command.type === 'collaboration.input' && command.member !== undefined
    ? ctx.store.collaboration.getMemberBySession(command.member)?.sessionId
    : session
  try {
    for (const ref of input.refs ?? []) {
      if (ref.kind !== 'note') continue
      if (ref.session !== target || target == null) throw new Error('纠正对象与发送目标不一致；请回到原目标交代')
      const latest = await readNotes(ctx.store, target, { path: ref.source })
      if (!latest.page) throw new Error('所选笔记已不可读取；草稿保留，请重新查看')
    }
    const existing = target == null || input.ref === undefined ? undefined : ctx.store.serviceFor(target).inputs.get(input.ref)
    const atCapacity = existing === undefined && target != null
      && ctx.store.serviceFor(target).inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT
    let bound = existing?.input ?? (needsRefBind ? await bindSessionReferences(input, ctx.store) : input)
    if (conn.selectedSession !== session) throw new Error('输入目标已改变，未受理；原稿保留')
    if (existing === undefined && needsImageMaterialize) {
      if (atCapacity) {
        bound = stripInputImageData(bound)
      } else {
        const materialized = await materializeInputImages(bound, ctx.store.blobs)
        if (!materialized.ok) throw new Error(materialized.reason)
        bound = materialized.input
      }
    }
    const updated: Command = command.type === 'collaboration.input'
      ? { ...command, input: bound }
      : { ...bound, type: 'input.submit' }
    return { ok: true, command: updated }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    conn.link.send({
      t: 'ev',
      gen: null,
      event: { id: 0, turn: null, at: ctx.now(), session: target ?? session ?? '', kind: 'input.settled', data: { ref: input.ref, ok: false, reason } },
    })
    return { ok: false }
  }
}

export async function dispatchAcceptedSubmit(
  ctx: DispatchAcceptedSubmitContext,
  conn: ClientConn,
  accepted: { readonly command: Command; readonly session: string },
  bindToConn: boolean,
): Promise<void> {
  if (conn.target?.run.session === accepted.session && !conn.target.run.stopping) {
    bindIdleWatchers(ctx, accepted.session, conn.target, conn)
    ctx.deliver(conn.target, accepted.command)
    return
  }
  const existingLive = ctx.liveOf(accepted.session)
  if (existingLive !== undefined && !existingLive.run.stopping && (!bindToConn || conn.target === undefined)) {
    if (!existingLive.run.ready) await ctx.control.waitUntilReady(existingLive).catch(() => undefined)
    if (ctx.stopped || existingLive.exited || existingLive.run.stopping || existingLive.run.ended !== undefined) return
    if (bindToConn && !conn.link.closed && conn.selectedSession === accepted.session) ctx.connections.bind(conn, existingLive)
    bindIdleWatchers(ctx, accepted.session, existingLive, conn)
    ctx.deliver(existingLive, accepted.command)
    return
  }
  const effectiveEnv =
    conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
      ? conn.localEnvironment
      : conn.environment
  // await waitUntilReady(warm) 之前捕获本次输入所属的原工作区/环境与连接选态代次，
  // 避免等待期间发生 /target 切换、远端附着或断连后被 fallthrough 的 spawn 劫持连接或串目录。
  const capturedCwd = conn.cwd
  const capturedExplicitWorkspace = conn.explicitWorkspace
  const capturedSwitch = conn.switch
  const capturedSelectionRevision = ctx.connections.selectionRevision(conn)
  const warm = bindToConn ? conn.target : undefined
  const warmEnvStale =
    conn.remotePeer === undefined
    && warm !== undefined
    && Object.keys(warm.network.env).length === 0
    && Object.keys(effectiveEnv).length > 0
  // 仅因 warm 自身启动崩溃触发 retire 清空 conn.target 时，selectionRevision 不变且连接仍属本地未切换，允许 fallthrough spawn 正常绑定；
  // 一旦发生 /target 切换、/resume、/new、远端附着或连接关闭，绝不劫持连接。
  const isDetached = (): boolean =>
    !bindToConn
    || conn.link.closed
    || ctx.gateway?.isRemoteTargeted(conn.id) === true
    || ctx.connections.selectionRevision(conn) !== capturedSelectionRevision
    || (conn.target !== undefined && conn.target !== warm)
  const carriedModel = accepted.command.type === 'input.submit' ? accepted.command.model : undefined
  if (warm !== undefined && isUnusedPrewarm(warm) && !warmEnvStale && carriedModel === undefined) {
    // 预热件可能还在装配——ready 闸会丢帧，等它就位再送（30s 启动超时兜底）。
    if (!warm.run.ready) await ctx.control.waitUntilReady(warm).catch(() => undefined)
    if (ctx.stopped) return
    const detachedAfterWait = isDetached()
    if (
      !warm.exited
      && warm.run.ended === undefined
      && isUnusedPrewarm(warm)
      && !(detachedAfterWait && conn.target === warm)
    ) {
      ctx.deliver(warm, { type: 'session.open', session: accepted.session })
      ctx.deliver(warm, accepted.command)
      ctx.deliver(warm, { type: 'session.list' })
      return
    }
  }
  if (ctx.stopped) return
  const detached = isDetached()
  if (!detached && warm !== undefined && isUnusedPrewarm(warm) && (warmEnvStale || carriedModel !== undefined)) {
    stopPrewarmed(
      ctx,
      warm,
      warmEnvStale ? '调用方已递交执行环境，空环境预热件让位' : '首条输入携带显式模型选择，默认预热件让位',
    )
    ctx.connections.unbind(conn)
  }
  const choice = accepted.command.type === 'input.submit' ? accepted.command.model : undefined
  const picked = choice ?? capturedSwitch
  const spawned = ctx.spawn({
    session: accepted.session,
    explicit: false,
    environment: effectiveEnv,
    cwd: capturedCwd,
    ...(capturedExplicitWorkspace === undefined ? {} : { explicitWorkspace: capturedExplicitWorkspace }),
    ...(picked === undefined ? {} : { switch: picked }),
  })
  if (spawned === undefined) {
    // duplicate（旧代活者）不是受理失败：受理的输入由活执行器继续——立即发 wake，不等对账器的 5s 冷却。
    const live = ctx.liveOf(accepted.session)
    if (live !== undefined) {
      // 与 deliver 的 input.submit 支同责：新输入推进停止代次（旧菜单不得误停新一轮），在途格与呈现同步。
      live.run.busy = true
      refresh(live.run, ctx.now())
      ctx.stopGenerations.set(live.run, ctx.nextStopGeneration++)
      if (live.run.session !== null) ctx.clearTurnNotice(live.run.session, { explicit: true })
      send(live, { t: 'collaboration.wake' })
      if (!detached) conn.link.send({ t: 'line', text: '会话正在运行中，新消息已接收并将继续处理' })
      return
    }
    // 非 duplicate 的真资源失败（archived/环境不可用等）：输入留账上，对账器兜底。
    if (!detached) conn.link.send({ t: 'line', text: '暂时无法启动执行进程——这条消息已记录，会在恢复后自动继续' })
    return
  }
  if (!detached) ctx.connections.bind(conn, spawned)
  bindIdleWatchers(ctx, accepted.session, spawned, conn)
  ctx.deliver(spawned, accepted.command)
  ctx.deliver(spawned, { type: 'session.list' })
}

export function resumeIdleSelectedSession(
  ctx: ResumeIdleSelectedSessionContext,
  conn: ClientConn,
  session: string,
  command: Command,
  acceptInput: AcceptInputFn,
): void {
  const existing = ctx.liveOf(session)
  if (existing !== undefined) {
    if (existing.run.stopping) {
      conn.link.send({
        t: 'line',
        text:
          `无法恢复 ${session}：上一次执行尚未确认结束（可能仍在收尾）` +
          '——同一会话不能同时运行两个进程。/resume 中该条目标记为「状态待确认」',
      })
      return
    }
    if (existing.writerConn !== undefined && existing.writerConn !== conn.id) {
      ctx.connections.bind(conn, existing)
      if (command.type === 'input.submit' || command.type === 'collaboration.input') {
        const occupant = ctx.connections.clients.get(existing.writerConn)
        const reason = `这条会话已在别处运行（占用方：${occupant?.source ?? `窗口 #${existing.writerConn}`}）——此处为只读浏览，发不出操作；要接管请先停掉那一处的运行`
        const ref = command.type === 'input.submit' ? command.ref : command.input.ref
        conn.link.send({
          t: 'ev',
          gen: existing.gen,
          event: {
            id: 0,
            turn: null,
            at: ctx.now(),
            session,
            kind: 'input.settled',
            data: { ok: false, ...(ref === undefined ? {} : { ref }), reason, keepDraft: true },
          },
        })
      }
      return
    }
    ctx.connections.bind(conn, existing)
    bindIdleWatchers(ctx, session, existing, conn)
    const accepted = command.type === 'input.submit' ? acceptInput(conn, command) : { command, session }
    if (accepted === undefined) return
    ctx.deliver(existing, accepted.command)
    ctx.deliver(existing, { type: 'session.list' })
    return
  }

  retireIdleReadonlyBtwExecutors(ctx, session)
  const held = ctx.lastRuns.get(session)
  if (held !== undefined && held.ended === undefined) {
    conn.link.send({
      t: 'line',
      text:
        `无法恢复 ${session}：上一次执行尚未确认结束（可能仍在收尾）` +
        '——同一会话不能同时运行两个进程。/resume 中该条目标记为「状态待确认」',
    })
    return
  }

  const carried = command.type === 'input.submit' ? command.model : undefined
  const choice = carried ?? conn.switch
  const spawned = ctx.spawn({
    session,
    explicit: true,
    cwd: conn.cwd,
    ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
    environment: conn.remotePeer === undefined && Object.keys(conn.environment).length === 0 ? conn.localEnvironment : conn.environment,
    ...(choice === undefined ? {} : { switch: choice }),
  })
  if (spawned === undefined) {
    conn.link.send({ t: 'line', text: `无法启动执行进程——未能恢复会话 ${session}` })
    return
  }
  ctx.connections.bind(conn, spawned)
  bindIdleWatchers(ctx, session, spawned, conn)
  const accepted = command.type === 'input.submit' ? acceptInput(conn, command) : { command, session }
  if (accepted === undefined) return
  ctx.deliver(spawned, accepted.command)
  // 新起的执行者已带着会话号装配，显式补发 session.list 让客户端同步最新状态视图。
  ctx.deliver(spawned, { type: 'session.list' })
}
