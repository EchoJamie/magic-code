/**
 * 会话壳出站命令与运行控制通道：统一封装命令发送守卫（就绪／断连／归档／成员路由）、
 * 历史拉取、`/resume` 停止询问以及已读上报。
 */
import type { Command, ControlTransport, SessionId, StopScope } from '@magic/protocol'
import { NONE, type ShellEffect } from './shell-types.ts'
import { isOverlayRoute } from './store/overlaySlice.ts'
import { isTargetOffline, picked, type ShellView, type ToastState } from './view.ts'

export type ShellDispatchDeps = {
  readonly transport: ControlTransport
  readonly stop?: ((session: SessionId, scope: StopScope) => void) | undefined
  readonly markRead?: ((ids: readonly string[]) => void) | undefined
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly isReady: () => boolean
  readonly getView: () => ShellView
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly trackSentCommandOnBlank: (command: Command) => void
}

export type ShellDispatch = {
  readonly send: (command: Command) => void
  readonly readHistory: (session?: SessionId) => void
  readonly askStop: (scope: 'run' | 'turn') => ShellEffect
  readonly presented: (ids: readonly string[]) => boolean
}

function isBlockedWhenArchived(command: Command): boolean {
  return (
    (command.type === 'input.submit' && command.local !== true) ||
    ['collaboration.input', 'collaboration.resume'].includes(command.type) ||
    (command.type === 'input.manage' && command.action === 'continue')
  )
}

/** 创建出站命令分发器，维护成员输入隔离与归档／断连守卫。 */
export function createShellDispatch(deps: ShellDispatchDeps): ShellDispatch {
  const send = (command: Command): void => {
    if (deps.isDisposed() || !deps.isReady()) return
    if (!deps.isConnected()) {
      deps.showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
      return
    }
    if (deps.getView().archived && isBlockedWhenArchived(command)) {
      deps.showToast('会话已归档，Ctrl+G 恢复', 'warn')
      return
    }
    deps.trackSentCommandOnBlank(command)
    // 成员输入视角下，input.manage 必须显式携带 member，避免待发队列操作串扰主会话。
    const inputMember = deps.getView().inputMember
    deps.transport.send(
      command.type === 'input.manage' && inputMember !== undefined ? { ...command, member: inputMember } : command,
    )
  }

  const readHistory = (session?: SessionId): void => {
    send(session === undefined ? { type: 'history.read' } : { type: 'history.read', session })
  }

  const askStop = (scope: 'run' | 'turn'): ShellEffect => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'session')) return NONE
    const row = picked(view)
    if (row === undefined) return NONE
    if (deps.stop === undefined) {
      deps.showToast('这个窗口没有连着运行管理——停不了', 'warn')
      return NONE
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法发送停止请求；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return NONE
    }
    deps.stop(row.value, scope)
    return NONE
  }

  const presented = (ids: readonly string[]): boolean => {
    if (deps.isDisposed() || !deps.isConnected() || deps.markRead === undefined) return false
    deps.markRead(ids)
    return true
  }

  return { send, readHistory, askStop, presented }
}
