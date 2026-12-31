/**
 * Manager 核心基础服务装配：客户端连接池、会话管理、压缩控制器、执行者控制通道与旁路快问控制器。
 */
import { createBtwController } from '../btw.ts'
import { createCompactController } from '../compact.ts'
import { createClientConnections } from '../connections.ts'
import { createExecutorControl, sendToExecutor as send } from '../executor-control.ts'
import { createSessionManagement } from '../session-management.ts'
import type { Btw, Collaboration, Compactions, Connections, Control, Sessions } from './context.ts'
import type { ManagerLateHooks, ManagerState } from './context-factory.ts'
import type { EngineHookRegistry } from './hooks.ts'

export type CoreServices = {
  readonly connections: Connections
  readonly sessions: Sessions
  readonly compactions: Compactions
  readonly control: Control
  readonly btw: Btw
}

type CoreServicesState = Pick<ManagerState, 'options' | 'now' | 'store' | 'executors' | 'lastRuns' | 'stopContent' | 'flags'>
type CoreServicesHooks = Pick<
  ManagerLateHooks,
  'native' | 'replayQuestions' | 'stopPrewarmed' | 'liveOf' | 'terminalClients' | 'gateway' | 'runStops'
>

export function createCoreServices(
  state: CoreServicesState,
  lateHooks: CoreServicesHooks,
  hooks: EngineHookRegistry,
): CoreServices {
  const { options, now, store, executors, lastRuns } = state

  const connections = createClientConnections(
    () => lateHooks.native.changed(),
    options.log,
    (executor) => {
      for (const conn of connections.watching(executor)) {
        lateHooks.replayQuestions(conn, executor.run.session, executor)
      }
    },
    (executor, why) => {
      lateHooks.stopPrewarmed?.(executor, why)
    },
  )
  const { clients } = connections

  const sessions = createSessionManagement({
    store,
    now,
    liveOf: session => lateHooks.liveOf(session),
    lastRuns,
    accepting: () => !state.flags.stopped,
    terminalOpen: session => lateHooks.terminalClients(session).length > 0,
    hooks,
    changed(data) {
      for (const conn of clients.values()) {
        if (lateHooks.gateway?.isRemoteTargeted(conn.id)) continue
        conn.link.send({
          t: 'ev',
          gen: null,
          event: { id: 0, at: now(), turn: null, session: data.session, kind: 'session.changed', data },
        })
      }
      lateHooks.native.changed()
    },
  })

  hooks.register('onSessionArchived', {
    id: 'archive.clear-stop-content',
    tier: 'builtin',
    order: -50,
    run({ input: { session } }) {
      btw.dropSession(session, '会话已归档，旁路视窗已关闭')
      for (const executor of executors) {
        if (executor.run.session !== null && sessions.workRoot(executor.run.session) === session) {
          state.stopContent.delete(executor.run)
        }
      }
    },
  })

  const compactions = createCompactController({
    store,
    now,
    publish: event => {
      lateHooks.native.changed()
      for (const conn of clients.values()) {
        if (conn.selectedSession === event.session) conn.link.send({ t: 'ev', gen: null, event })
      }
    },
  })

  const control = createExecutorControl(
    executor => {
      executor.run.stopping = true
      send(executor, { t: 'bye', why: '成员启动超时' })
      void lateHooks.runStops.escalateStop(executor)
    },
    {
      onBtwSendFailed: (executor, frame) => {
        btw.deliverState(executor, {
          forkId: frame.forkId,
          requestId: frame.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '控制通道发送至执行进程失败，请稍后重试',
        })
      },
    },
  )

  const btw = createBtwController({
    now,
    workRoot: (session) => sessions.workRoot(session),
    sendToClient: (connId, event) => {
      const target = clients.get(connId)
      if (target !== undefined && !target.link.closed) {
        target.link.send({ t: 'ev', gen: null, event })
      }
    },
    closeOnExecutor: (executor, session, forkId) => {
      control.btwClose(executor, { t: 'btw.close', session, forkId })
    },
  })

  return { connections, sessions, compactions, control, btw }
}

/** 注册内置启动恢复钩子：先恢复协作再恢复压缩，均先于调度器恢复（order 0）执行。 */
export function registerEngineRecoveryHooks(
  hooks: EngineHookRegistry,
  collaboration: Pick<Collaboration, 'recover'>,
  compactions: Pick<Compactions, 'recover'>,
): void {
  hooks.register('onEngineReady', {
    id: 'engine.collaboration-recover',
    tier: 'builtin',
    order: -200,
    run: async () => {
      await collaboration.recover()
    },
  })
  hooks.register('onEngineReady', {
    id: 'engine.compactions-recover',
    tier: 'builtin',
    order: -100,
    run: async () => {
      await compactions.recover()
    },
  })
}
