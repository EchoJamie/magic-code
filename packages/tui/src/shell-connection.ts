/**
 * 连接管理：负责重连、断开降级以及接回快照的暂存与延迟绘制。
 *
 * 状态通过 `ConnectionHost` 显式注入，不直接持有外部闭包状态；
 * 接回快照先暂存、待历史重建结束后再绘（带超时上限 `RESUME_SETTLE_MS`）。
 */
import type { Command, RunSnapshot } from '@magic/protocol'
import { NONE, type ShellEffect, type ShellOptions } from './shell-types.ts'
import { restoreUnackedQueued } from './store/composerSlice.ts'
import {
  applyResume,
  appendReceipt,
  finishExecution,
  isTargetOffline,
  mergeLiveRows,
  patchStatus,
  withRunFacts,
  HINT_IDLE,
  HINT_LOST,
  type LogRow,
  type ShellView,
} from './view.ts'

export type ConnectionHost = {
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly setConnected: (connected: boolean) => void
  readonly isReopening: () => boolean
  readonly setReopening: (reopening: boolean) => void
  readonly getView: () => ShellView
  readonly setView: (view: ShellView) => void
  readonly commit: (view: ShellView) => void
  readonly send: (command: Command) => void
  readonly readHistory: () => void
  readonly resetRunRevision?: () => void
  readonly memoryReconnected: () => void
  readonly memoryDisconnected: () => void
  readonly clearSudoPassword: () => void
  readonly clearOverlayOffline?: () => void
  readonly clearManagementPending?: () => boolean
  readonly clearSessionWait?: () => void
  readonly onModelsOffline?: () => void
  readonly onBtwOffline?: (why?: string) => void
  readonly refreshConfigIfOpen?: () => void
  readonly refreshConfigView?: (view: ShellView) => ShellView
  readonly markConfigDisconnected?: () => void
  readonly onConfigDisconnected?: () => void
  readonly onConfigReconnected?: () => void
  readonly lastSubmitRef: () => string | null
  readonly settleDraft: (ref: string | undefined, keepDraft: boolean) => void
  readonly restoreQueuedOnOffline?: (view: ShellView) => { readonly view: ShellView; readonly restoredAny: boolean }
  readonly clearPendingRecalls?: () => void
  readonly isRebuilding: () => boolean
  /** 读取并清掉等待停止退出的意图——返回清掉之前是否在等待。 */
  readonly takeExitWait: () => boolean
  readonly options: ShellOptions
}

export function createConnectionControl(host: ConnectionHost): {
  readonly reconnect: () => ShellEffect
  readonly disconnect: (why?: string) => void
  readonly hold: (snapshot: RunSnapshot) => void
  readonly draw: () => void
  readonly finishCurrent: () => void
  readonly cancelPendingResume: () => void
} {
  let pendingResume: RunSnapshot | null = null
  const RESUME_SETTLE_MS = 300
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  const clearResume = (): void => {
    pendingResume = null
    if (resumeTimer !== undefined) clearTimeout(resumeTimer)
    resumeTimer = undefined
  }

  const draw = (): void => {
    if (resumeTimer !== undefined) {
      clearTimeout(resumeTimer)
      resumeTimer = undefined
    }
    if (host.isDisposed()) {
      pendingResume = null
      return
    }
    if (pendingResume === null) return
    if (host.isRebuilding()) return
    const snapshot = pendingResume
    pendingResume = null
    const view = host.getView()
    const held = view
    const base = view.rows.length > 0 ? { ...view, rows: [] } : view
    const resumed =
      view.rows.length > 0
        ? mergeLiveRows(applyResume(base, snapshot), view.rows)
        : applyResume(view, snapshot)
    host.commit({
      ...resumed,
      dock: held.dock,
      draft: held.draft,
      refs: held.refs,
      caret: held.caret,
      stashed: held.stashed,
      status: resumed.status,
    })
  }

  /**
   * 暂存接回快照并在历史铺完后绘制；超过 `RESUME_SETTLE_MS` 未触发重建则直接按当前状态绘制，
   * 避免同会话重绑无 `session.history` 回包时永久滞留。
   */
  const hold = (snapshot: RunSnapshot): void => {
    pendingResume = snapshot
    if (resumeTimer !== undefined) clearTimeout(resumeTimer)
    resumeTimer = setTimeout(draw, RESUME_SETTLE_MS)
    resumeTimer.unref?.()
  }

  const finishCurrent = (): void => {
    clearResume()
    host.commit(finishExecution(host.getView()))
  }

  const reconnect = (): ShellEffect => {
    const currentView = host.getView()
    if (host.isConnected() && isTargetOffline(currentView)) {
      if (host.isReopening()) return NONE
      const nodeId = currentView.targetContext?.origin.nodeId
      const nodeName = currentView.targetContext?.origin.nodeName ?? '远端节点'
      if (host.options.cluster === undefined || nodeId === undefined) {
        host.commit({
          ...currentView,
          toast: { message: `远端节点 ${nodeName} 当前不在线，无法直接重连；可执行 /target 切换节点`, tone: 'warn' },
        })
        return NONE
      }
      host.setReopening(true)
      host.commit({
        ...currentView,
        toast: { message: `正在重连远端节点 ${nodeName}…`, tone: 'info' },
      })
      void host.options.cluster
        .applyAction({ type: 'reconnect', nodeId })
        .then(
          (res) => {
            if (host.isDisposed()) return
            const latest = host.getView()
            host.commit({
              ...latest,
              toast: res.ok
                ? { message: `已触发远端节点 ${nodeName} 重连，等待对端恢复在线…`, tone: 'info' }
                : { message: `重连远端节点 ${nodeName} 失败：${res.error ?? '未知原因'}`, tone: 'warn' },
            })
          },
          (error) => {
            if (host.isDisposed()) return
            host.commit({
              ...host.getView(),
              toast: {
                message: `重连远端节点 ${nodeName} 失败：${error instanceof Error ? error.message : String(error)}`,
                tone: 'warn',
              },
            })
          },
        )
        .finally(() => {
          host.setReopening(false)
          if (!host.isDisposed()) host.commit(host.getView())
        })
      return NONE
    }
    if (host.isReopening() || host.options.reopen === undefined) return NONE
    host.setReopening(true)
    host.commit(host.getView())
    void host.options
      .reopen()
      .then(
        () => {
          if (host.isDisposed()) return
          host.setConnected(true)
          host.resetRunRevision?.()
          const view = host.getView()
          let next = appendReceipt(
            withRunFacts(patchStatus({ ...view, flash: null }, { state: 'idle', amount: null, hint: HINT_IDLE }), host.options.runs?.current() ?? view.runs),
            'Magic Code 已连接，正在刷新当前会话。草稿未发送。',
          )
          if (host.refreshConfigView !== undefined) next = host.refreshConfigView(next)
          host.commit(next)
          host.readHistory()
          host.send({ type: 'git.refresh' })
          host.memoryReconnected()
          if (host.onConfigReconnected !== undefined) host.onConfigReconnected()
          else if (host.refreshConfigView === undefined) host.refreshConfigIfOpen?.()
          for (const one of view.compactions) {
            if (['pending', 'running', 'unknown'].includes(one.state.state)) {
              host.send({ type: 'compact.query', session: one.session, requestId: one.state.requestId })
            }
          }
        },
        (error) => {
          if (!host.isDisposed()) host.commit(appendReceipt(host.getView(), `重新连接失败：${String(error)}`))
        },
      )
      .finally(() => {
        host.setReopening(false)
        if (!host.isDisposed()) host.commit(host.getView())
      })
    return NONE
  }

  const disconnect = (why?: string): void => {
    if (host.isDisposed() || !host.isConnected()) return
    host.setConnected(false)
    host.memoryDisconnected()
    const hadManagementPending = host.clearManagementPending?.() ?? false
    host.clearOverlayOffline?.()
    host.clearSudoPassword()
    const initial = host.getView()
    const unconfirmed = new Set(
      [...initial.settled, ...initial.rows]
        .filter((row) => row.kind === 'user' && row.inputState === '提交中')
        .map((row) => (row.kind === 'user' ? row.inputRef : undefined)),
    )
    const submittedRef = host.lastSubmitRef()
    if (submittedRef !== null && unconfirmed.has(submittedRef)) host.settleDraft(submittedRef, true)
    let view =
      host.restoreQueuedOnOffline !== undefined
        ? host.restoreQueuedOnOffline(host.getView()).view
        : restoreUnackedQueued(host.getView()).view
    host.clearPendingRecalls?.()
    view = {
      ...view,
      loading: null,
      ...(hadManagementPending || view.flash?.startsWith('正在') ? { flash: null } : {}),
      compactions: view.compactions.map((one) =>
        ['pending', 'running'].includes(one.state.state) ? { ...one, state: { ...one.state, state: 'unknown' } } : one,
      ),
      ...(view.background === undefined ? {} : { background: { ...view.background, waiting: [], unknown: true } }),
      question: view.question?.kind === 'secret-auth' ? null : view.question,
    }
    const mark = (row: LogRow) =>
      row.kind === 'user' && unconfirmed.has(row.inputRef)
        ? { ...row, inputState: '未确认接收（连接已断开）' }
        : row
    clearResume()
    const waiting = host.takeExitWait()
    host.clearSessionWait?.()
    host.setView(view)
    host.markConfigDisconnected?.()
    let next = patchStatus(
      appendReceipt(
        { ...view, settled: view.settled.map(mark), rows: view.rows.map(mark) },
        `连接已断开${why ? `（${why}）` : ''}，暂时无法确认任务状态。${waiting ? '停止尚未确认。' : ''}`,
      ),
      { state: 'lost', amount: null, hint: HINT_LOST },
    )
    if (host.refreshConfigView !== undefined) next = host.refreshConfigView(next)
    host.commit(next)
    host.onModelsOffline?.()
    host.onBtwOffline?.(why)
    if (host.refreshConfigView === undefined) {
      if (host.onConfigDisconnected !== undefined) host.onConfigDisconnected()
      else host.refreshConfigIfOpen?.()
    }
  }

  return { reconnect, disconnect, hold, draw, finishCurrent, cancelPendingResume: clearResume }
}
