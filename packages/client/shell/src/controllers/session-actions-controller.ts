import type { Command, KernelEvent, SessionId } from '@magic/contracts'
import { collaborationRow } from '../boards/conversation/work-graph.ts'
import type { Ask } from '../prompt.ts'
import { historyEntries } from '../shell-reduce.ts'
import { NONE, type ShellEffect } from '../shell-types.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import {
  createView,
  isTargetOffline,
  openPicker,
  picked,
  rebuild,
  userImages,
  type LogRow,
  type ShellView,
  type ToastState,
} from '../view.ts'

export type SessionActionsControllerDeps = {
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly noteResult: (from: ShellView, text: string) => ShellView
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly getReadingTop: (key: string) => number
  readonly stop?: ((session: SessionId, scope: 'run') => void) | undefined
  readonly confirmStop?: ((session: SessionId) => void) | undefined
  readonly openPrompt: (ask: Ask) => void
  readonly clearPrompt: () => void
  readonly directoryQuery: () => void
  readonly directoryArchived: () => boolean
  readonly directoryRestored: (session: SessionId) => void
  readonly directoryRefresh: () => void
  readonly cancelModelsOpen: () => void
  readonly setWaitingSession: () => void
  readonly openRecords: (key: string, title: string, rows: readonly LogRow[]) => void
  readonly openSession: (session: SessionId, label: string) => void
  readonly isLastSubmitLocal: () => boolean
  readonly lastSubmitRef: () => string | null
  readonly settleDraft: (ref: string | undefined, keepDraft: boolean) => void
}

/** 管理会话目录操作面板、历史只读预览与归档/恢复/改名等串行管理状态。 */
export function createSessionActionsController(deps: SessionActionsControllerDeps) {
  let sessionTarget: string | undefined
  let managementPending: 'session.archive' | 'session.restore' | 'session.rename' | null = null
  let preview: { session: string; entries: import('@magic/contracts').Entry[] } | null = null

  const nameOfSession = (session: SessionId): string => {
    const view = deps.getView()
    return (
      view.catalog.find((one) => one.id === session)?.title ??
      (session === view.sessionId ? '你这条会话' : '另一条会话')
    )
  }

  const showSessionHistory = (session: string): void => {
    const view = deps.getView()
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法读取会话记录；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    preview = { session, entries: [] }
    deps.enterLayer()
    const latest = deps.getView()
    const archived =
      latest.catalog.find((one) => one.id === session)?.archived ?? (session === latest.sessionId && latest.archived)
    deps.commit(
      openPicker(latest, {
        source: 'session-history',
        rows: [],
        selected: 0,
        reader: {
          key: `session:${session}`,
          title: `${nameOfSession(session)}${archived ? ' · 已归档' : ''} · 正在读取`,
          rows: [],
          top: deps.getReadingTop(`session:${session}`),
        },
      }),
    )
    deps.send({ type: 'history.read', session })
  }

  const showSessionActions = (session: string, push = true): void => {
    sessionTarget = session
    const view = deps.getView()
    const item = view.catalog.find((one) => one.id === session)
    const archived = item?.archived ?? (session === view.sessionId && view.archived)
    const keep = push ? undefined : picked(view)?.value
    const lost = view.runs.find((one) => one.session === session)?.state === 'unknown'
    const rows = [
      collaborationRow('history', '查看记录'),
      ...(archived ? [] : [collaborationRow('rename', '改名')]),
      ...(archived
        ? [collaborationRow('restore', '恢复', '恢复后需另行接回或发送')]
        : deps.isConnected() && item?.canArchive === true
          ? [collaborationRow('archive', '归档')]
          : []),
      ...(!archived && lost
        ? [
            collaborationRow('stop', '停止这条会话', '失联中也可能仍在跑——停止先请求、按实际回话'),
            collaborationRow('reopen', '接回（切过去查看）', '以它此刻的实况为准'),
          ]
        : []),
      ...(!archived && view.runs.find((one) => one.session === session)?.blocked?.kind === 'awaiting-settlement'
        ? [collaborationRow('confirm-stop', '强制确认已停', '停止追踪：不保证执行器已停')]
        : []),
      ...(!archived && view.runs.find((one) => one.session === session)?.blocked?.kind === 'awaiting-receipt'
        ? (view.collaboration?.delegations ?? [])
            .filter(
              (one) =>
                one.state === 'delivered' && one.deliveryMessageId !== undefined && one.receivedAt === undefined,
            )
            .flatMap((one) => [
              collaborationRow(`receive:${one.delegationId}`, '认收', '确认已收到这份交付'),
              collaborationRow(`abandon:${one.delegationId}`, '放弃（记未完成）', '不算完成，也不再阻塞'),
            ])
        : []),
      ...(session === view.sessionId && archived ? [collaborationRow('draft', '查看／复制原草稿')] : []),
    ]
    if (push) deps.enterLayer()
    deps.commit(
      openPicker(deps.getView(), {
        source: 'session-actions',
        title: `${nameOfSession(session)}${archived ? ' · 已归档' : ''}`,
        selected: Math.max(0, rows.findIndex((row) => row.value === keep)),
        rows,
        hint: '↑↓ 选择 · Enter 执行 · Esc 返回',
      }),
    )
  }

  const manageSession = (type: 'session.archive' | 'session.restore'): void => {
    if (sessionTarget === undefined || managementPending !== null) return
    const view = deps.getView()
    if (!deps.isConnected()) {
      deps.showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
      return
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法更改会话状态；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    managementPending = type
    deps.commit({ ...view, flash: '正在保存…' })
    deps.send({ type, session: sessionTarget })
  }

  const handleRenameSubmit = (command: Extract<Command, { type: 'session.rename' }>, value: string): boolean => {
    if (sessionTarget !== command.session) return false
    if (managementPending !== null) return true
    const view = deps.getView()
    if (!deps.isConnected()) {
      deps.showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
      return true
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法重命名会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return true
    }
    if (value.trim() === '') {
      deps.commit(deps.noteResult(view, '名称不能为空'))
      return true
    }
    managementPending = command.type
    deps.commit({ ...view, flash: '正在保存…' })
    deps.send(command)
    return true
  }

  const handleSessionChanged = (event: Extract<KernelEvent, { kind: 'session.changed' }>): void => {
    const view = deps.getView()
    deps.directoryRefresh()
    if (isOverlayRoute(view.dock, 'session-actions') && sessionTarget === event.data.session) {
      showSessionActions(sessionTarget, false)
    }
  }

  const handleSessionManaged = (event: Extract<KernelEvent, { kind: 'session.managed' }>): void => {
    const view = deps.getView()
    if (event.data.session !== sessionTarget || managementPending === null) {
      if (event.data.action === 'rename') {
        if (!event.data.ok) {
          if (deps.isLastSubmitLocal()) deps.settleDraft(deps.lastSubmitRef() ?? undefined, true)
          deps.commit(deps.noteResult(view, event.data.error ?? '改名失败'))
        } else {
          deps.send({ type: 'session.list', archived: deps.directoryArchived() })
        }
      }
      return
    }
    managementPending = null
    if (!event.data.ok) {
      deps.commit(deps.noteResult(view, event.data.error ?? '会话操作失败，请重试'))
      return
    }
    deps.commit({ ...view, flash: null })
    if (event.data.action === 'rename') {
      deps.clearPrompt()
      deps.popLayer()
      deps.popLayer()
    } else {
      if (isOverlayRoute(deps.getView().dock, 'session-actions')) deps.popLayer()
      if (event.data.action === 'restore') deps.directoryRestored(event.data.session)
    }
    deps.directoryQuery()
  }

  const handleHistoryPreview = (data: Extract<KernelEvent, { kind: 'session.history' }>['data']): boolean => {
    if (preview?.session !== data.session) return false
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'session-history') || view.dock.kind !== 'picker') {
      if (data.done) preview = null
      return true
    }
    if (data.error !== undefined) {
      deps.commit(deps.noteResult(view, `${data.error} · Enter 重试`))
      preview = null
      return true
    }
    preview.entries.push(...historyEntries(data))
    preview.entries.sort((a, b) => a.at - b.at || a.id - b.id)
    const picker = view.dock.picker
    const rebuilt = rebuild(createView(), preview.entries, { ...(data.timing === undefined ? {} : { timing: data.timing }) })
    deps.commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...picker,
          reader: {
            ...picker.reader!,
            title: picker.reader!.title.replace(' · 正在读取', data.done ? '' : ' · 正在读取'),
            rows: [...rebuilt.settled, ...rebuilt.rows],
          },
        },
      },
    })
    if (data.done) preview = null
    return true
  }

  const retryHistoryPreview = (): boolean => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'session-history') || view.flash === null) {
      return false
    }
    const session = view.dock.picker.reader!.key.slice('session:'.length)
    preview = { session, entries: [] }
    deps.commit({ ...view, flash: null })
    deps.send({ type: 'history.read', session })
    return true
  }

  const selectActionRow = (value: string): ShellEffect => {
    if (sessionTarget === undefined) return NONE
    const view = deps.getView()
    if (value === 'history') {
      showSessionHistory(sessionTarget)
      return NONE
    }
    if (value === 'archive' || value === 'restore') {
      manageSession(value === 'archive' ? 'session.archive' : 'session.restore')
      return NONE
    }
    if (value === 'rename') {
      const session = sessionTarget
      const title = nameOfSession(session)
      deps.enterLayer()
      deps.openPrompt({
        label: '会话名称',
        secret: false,
        value: title,
        caret: title.length,
        placeholder: '名称',
        submit: (nextTitle) => ({ type: 'session.rename', session, title: nextTitle.trim() }),
      })
      return NONE
    }
    if (value === 'draft') {
      deps.openRecords(`draft:${sessionTarget}`, '原草稿 · 只读，可用终端选择复制', [
        { kind: 'user', key: `draft:${sessionTarget}`, text: view.draft, echoed: true, images: userImages(view.refs) },
      ])
      return NONE
    }
    if (value === 'sessions') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast(`远端节点 ${nodeName} ${stateText}，无法刷新会话列表；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      deps.popLayer()
      deps.cancelModelsOpen()
      deps.setWaitingSession()
      deps.send({ type: 'session.list', archived: false })
      return NONE
    }
    if (value === 'stop') {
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
      deps.stop(sessionTarget, 'run')
      deps.popLayer()
      return NONE
    }
    if (value === 'reopen') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast(`远端节点 ${nodeName} ${stateText}，无法接回远端会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return NONE
      }
      deps.openSession(sessionTarget, nameOfSession(sessionTarget))
      return NONE
    }
    if (value.startsWith('receive:') || value.startsWith('abandon:')) {
      const [kind, raw] = value.split(':')
      deps.send({
        type: kind === 'receive' ? 'collaboration.receive' : 'collaboration.abandon',
        requestId: crypto.randomUUID(),
        delegation: Number(raw),
      })
      deps.popLayer()
      return NONE
    }
    if (value === 'confirm-stop') {
      const target = sessionTarget
      deps.enterLayer()
      deps.openPrompt({
        label: '强制确认已停：若执行器仍活，确认后仍可能有副作用',
        secret: false,
        value: '',
        caret: 0,
        placeholder: '回车确认 · Esc 取消',
        submit: () => {
          deps.confirmStop?.(target)
          deps.clearPrompt()
          deps.popLayer()
          deps.popLayer()
          return null
        },
      })
      return NONE
    }
    return NONE
  }

  return {
    nameOfSession,
    getSessionTarget: () => sessionTarget,
    isManagementPending: () => managementPending !== null,
    clearManagementPending: () => {
      managementPending = null
    },
    hadManagementPendingAndClearForOffline: (): boolean => {
      const had = managementPending !== null
      preview = null
      managementPending = null
      return had
    },
    showSessionHistory,
    showSessionActions,
    handleRenameSubmit,
    handleSessionChanged,
    handleSessionManaged,
    handleHistoryPreview,
    retryHistoryPreview,
    selectActionRow,
    resetForTargetSwitch: (): void => {
      sessionTarget = undefined
      managementPending = null
      preview = null
    },
  }
}
