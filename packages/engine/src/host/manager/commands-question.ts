/** 挂起问题的答复、取消、无观察者清理与重连重放。 */
import type { ClientToManager } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import type {
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerNativeConfigSlice,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type CommandsQuestionContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections' | 'sessions'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'questionRequests'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns'>>

function clearQuestionAttention(ctx: CommandsQuestionContext, executor: Executor, requestId: string): void {
  const root = ctx.sessions.workRoot(executor.run.session ?? '')
  if (root !== '' && ctx.store.attention.list({ sessions: [root] })[0]?.fact === `question:${requestId}`) {
    ctx.store.attention.clear(root)
  }
}

function settleQuestionWatchers(ctx: CommandsQuestionContext, executor: Executor, requestId: string): void {
  for (const watcher of ctx.connections.watching(executor)) {
    watcher.link.send({ t: 'question.settled', requestId })
  }
  ctx.native.changed()
  ctx.pushRuns(true)
}

/** 统一 question 答复路由：secret-auth 直转执行者；choice-input 交由对应请求回调落定。 */
export function answerQuestion(
  ctx: CommandsQuestionContext,
  conn: ClientConn,
  message: Extract<ClientToManager, { t: 'question.answer' }>,
): void {
  const { answer } = message
  const pending = ctx.questionRequests.get(answer.requestId)
  if (pending === undefined) return
  if (pending.kind === 'secret-auth') {
    if (answer.kind !== 'secret-auth' || conn.target !== pending.executor) return
    ctx.questionRequests.delete(answer.requestId)
    clearQuestionAttention(ctx, pending.executor, answer.requestId)
    send(pending.executor, { t: 'question.answer', answer })
    settleQuestionWatchers(ctx, pending.executor, answer.requestId)
    return
  }
  if (answer.kind !== 'choice-input' || conn.target !== pending.executor) return
  ctx.questionRequests.delete(answer.requestId)
  clearQuestionAttention(ctx, pending.executor, answer.requestId)
  pending.resolve(answer)
  settleQuestionWatchers(ctx, pending.executor, answer.requestId)
}

export function cancelQuestion(ctx: CommandsQuestionContext, requestId: string, executor?: Executor): void {
  const pending = ctx.questionRequests.get(requestId)
  if (pending === undefined) return
  ctx.questionRequests.delete(requestId)
  const target = executor ?? pending.executor
  clearQuestionAttention(ctx, target, requestId)
  if (pending.kind === 'secret-auth') {
    send(target, { t: 'question.answer', answer: { kind: 'secret-auth', requestId, cancelled: true } })
  } else {
    pending.resolve(undefined)
  }
  settleQuestionWatchers(ctx, target, requestId)
}

/** 计划确认可由伴侣或接回会话的终端继续处理，密码请求随最后一个可答复的窗口离开而取消。 */
export function cancelUnwatchedAuth(ctx: CommandsQuestionContext): void {
  if (ctx.native.hasDesktopObserver) return
  for (const [requestId, pending] of ctx.questionRequests) {
    if (pending.kind === 'secret-auth' && ctx.connections.watching(pending.executor).length === 0) {
      cancelQuestion(ctx, requestId, pending.executor)
    }
  }
}

export function clearSessionQuestion(_session: string): void {}

export function replayQuestions(
  ctx: Readonly<Pick<ManagerCollaborationSlice, 'questionRequests'>>,
  conn: ClientConn,
  _session: string | null,
  executor?: Executor,
): void {
  if (executor === undefined) return
  for (const pending of ctx.questionRequests.values()) {
    if (pending.executor === executor) {
      conn.link.send({ t: 'question.request', question: pending.question })
    }
  }
}
