import type { ManagerContext } from './context.ts'
import type { ClientConn } from '../connections.ts'
import type { AgentModelConfig, Command, InputSubmit } from '@magic/protocol'
import { PENDING_INPUT_LIMIT, pendingViews } from '@magic/protocol'
import { bindSessionReferences, materializeInputImages } from '@magic/agent-core'
import { readNotes } from '../memory.ts'

export function broadcastGoal(ctx: ManagerContext, session: string, at: number, goal = ctx.store.goal.getGoal(session), sender?: ClientConn) {
  const message = { t: 'ev', gen: null, event: { id: 0, turn: null, at, session, kind: 'goal.changed', data: { goal } } } as const
  if (sender && !sender.link.closed) sender.link.send(message)
  for (const conn of ctx.connections.clients.values()) {
    if (conn !== sender && !conn.link.closed && conn.selectedSession === session) conn.link.send(message)
  }
}

export function acceptSessionInput(ctx: ManagerContext, target: string | { session: string; workspace?: string; model?: AgentModelConfig }, command: InputSubmit, promoteAt: 'accept' | 'consume' = 'accept') {
  const { store, now } = ctx
  const session = typeof target === 'string' ? target : target.session
  const ref = command.ref ?? crypto.randomUUID()
  const records = store.serviceFor(session)
  if (typeof target === 'string' && records.inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT) {
    records.inputs.reject({ ...command, ref }, '待办已满', now(), 'capacity')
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

export function installInputCommands(ctx: ManagerContext): {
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
    }
    // **立即消费**（consume，continue 为旧名同语义）与 **重试**（retry，failed/rejected→pending
    // 后重新送达）。两者的送达路径与 continue 相同。
    if (command.action === 'continue' || command.action === 'consume' || command.action === 'retry') {
      const row = inputs.get(command.ref)
      let shouldDeliver = false
      if (command.action === 'retry') {
        if (row === undefined || row.revision !== command.revision) note = '输入已消费或已改变，未重试'
        else if (row.state !== 'failed' && row.state !== 'rejected') note = '只有失败或被拒的输入才能重试——待办里的直接点「立即消费」'
        else if (!inputs.retry(command.ref, row.revision)) note = '输入已消费或已改变，未重试'
        else {
          shouldDeliver = true
          note = row.state === 'failed'
            ? (row.failedFrom === 'executing' ? '已重试——它可能已执行过一部分，重新送达' : '已重试，重新送达')
            : '已重新受理，重新送达'
        }
      } else if (row?.state !== 'pending' || row.revision !== command.revision) {
        note = '输入已消费或已改变，未继续'
      } else {
        shouldDeliver = true
      }
      // 送达（retry 成功与 consume/continue 同路）：有活执行器直送，否则起一代。
      if (shouldDeliver) {
        const fresh = inputs.get(command.ref)
        if (fresh === undefined || fresh.state !== 'pending') note = '输入已消费或已改变，未继续'
        else {
          const env = conn.remotePeer === undefined && Object.keys(conn.environment).length === 0
            ? conn.localEnvironment
            : conn.environment
          const meta = member === undefined ? undefined : (await store.listSessions({ ids: [session] }))[0]
          const executor = ctx.liveOf(session) ?? ctx.spawn({
            session,
            explicit: true,
            cwd: meta?.workspace?.[0] ?? conn.cwd,
            ...(member === undefined && conn.explicitWorkspace !== undefined ? { explicitWorkspace: conn.explicitWorkspace } : {}),
            environment: env,
          })
          if (executor === undefined) note = '当前执行者不可用，输入保留在待办'
          else {
            if (member === undefined) ctx.connections.bind(conn, executor)
            else ctx.collaborationInputs.set(fresh.ref, { conn, session: origin!, target: session, ref: fresh.ref })
            // retry 回待办后与 consume 同路送达（执行者按 pending 立即消费）。
            ctx.deliver(executor, { ...command, ref: fresh.ref, revision: fresh.revision, action: 'consume' } as Extract<Command, { readonly type: 'input.manage' }>)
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
