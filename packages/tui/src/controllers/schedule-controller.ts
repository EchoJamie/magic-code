import type { Command, KernelEvent, ScheduleRecord, ScheduleRunRecord, SessionId } from '@magic/protocol'
import {
  buildScheduleInboxPicker,
  buildScheduleListPicker,
  buildScheduleRunsPicker,
  type ScheduleInboxFilter,
  type ScheduleTab,
} from '../boards/records/schedule.ts'
import type { Ask } from '../prompt.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import { isTargetOffline, openPicker, picked, reduce, type PickerRow, type ShellView, type ToastState } from '../view.ts'

export type ScheduleControllerDeps = {
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly openPrompt: (ask: Ask) => void
  readonly clearPrompt: () => void
  readonly openSession: (session: SessionId, label: string) => void
}

type ScheduleEvent = Extract<
  KernelEvent,
  { kind: 'schedule.catalog' | 'schedule.runs' | 'schedule.changed' | 'schedule.inbox.changed' }
>

function upsertById<T extends { readonly id: string }>(items: readonly T[], item: T, prepend = false): readonly T[] {
  const idx = items.findIndex((one) => one.id === item.id)
  if (idx === -1) return prepend ? [item, ...items] : [...items, item]
  return items.map((one, i) => (i === idx ? item : one))
}

function sortRunsNewestFirst(runs: readonly ScheduleRunRecord[]): readonly ScheduleRunRecord[] {
  return [...runs].sort((a, b) => b.startedAt - a.startedAt || b.scheduledFor - a.scheduledFor)
}

/**
 * `/schedule` 双视图控制器：
 * 管理收件箱（默认 `unread`，可切 `archived`）、定时任务列表及单任务运行历史的本地缓存与 RPC 联动。
 * 所有读请求绑定 `epoch` + `requestId`，防止切筛选、切任务或切 `/target` 后旧响应覆盖当前视图。
 */
export function createScheduleController(deps: ScheduleControllerDeps) {
  let tab: ScheduleTab = 'inbox'
  let inboxFilter: ScheduleInboxFilter = 'unread'
  let selectedScheduleId: string | undefined
  let loadingCatalog = false
  let loadingInbox = false
  let loadingHistory = false
  let epoch = 0
  let requestSeq = 0
  let activeCatalogRequestId: string | undefined
  let activeInboxRequestId: string | undefined
  let activeHistoryRequestId: string | undefined
  const inboxRuns: Record<ScheduleInboxFilter, readonly ScheduleRunRecord[]> = {
    unread: [],
    archived: [],
  }
  const runsByScheduleId = new Map<string, readonly ScheduleRunRecord[]>()
  const lastSelected: Record<'inbox' | 'schedules' | 'runs', { value?: string; index: number }> = {
    inbox: { index: 0 },
    schedules: { index: 0 },
    runs: { index: 0 },
  }

  const nextRequestId = (prefix: string): string => `${prefix}-${epoch}-${++requestSeq}`

  const guardOnline = (actionLabel: string): boolean => {
    if (!deps.isConnected()) {
      deps.showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
      return false
    }
    const view = deps.getView()
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法${actionLabel}；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return false
    }
    return true
  }

  const saveCurrentCursor = (view: ShellView): void => {
    if (view.dock.kind !== 'picker') return
    const selectedValue = picked(view)?.value
    const selectedIndex = view.dock.picker.selected
    if (view.dock.picker.source === 'schedule-inbox') {
      lastSelected.inbox = { value: selectedValue, index: selectedIndex }
    } else if (view.dock.picker.source === 'schedule-list') {
      lastSelected.schedules = { value: selectedValue, index: selectedIndex }
    } else if (view.dock.picker.source === 'schedule-runs') {
      lastSelected.runs = { value: selectedValue, index: selectedIndex }
    }
  }

  const currentSchedules = (view: ShellView = deps.getView()): readonly ScheduleRecord[] => view.schedules ?? []
  const currentUnreadCount = (view: ShellView = deps.getView()): number => view.scheduleUnreadCount ?? 0

  const issueCatalogRequest = (): Command => {
    activeCatalogRequestId = nextRequestId('sched-cat')
    loadingCatalog = true
    return { type: 'schedule.list', requestId: activeCatalogRequestId }
  }

  const issueInboxRequest = (filter: ScheduleInboxFilter): Command => {
    activeInboxRequestId = nextRequestId('sched-inbox')
    loadingInbox = true
    return { type: 'schedule.runs', requestId: activeInboxRequestId, inboxStatus: filter }
  }

  const issueHistoryRequest = (scheduleId: string): Command => {
    activeHistoryRequestId = nextRequestId('sched-hist')
    loadingHistory = true
    return { type: 'schedule.runs', requestId: activeHistoryRequestId, scheduleId }
  }

  const renderInbox = (view = deps.getView(), keep?: { value?: string; index?: number }): void => {
    const cursor = keep ?? lastSelected.inbox
    deps.commit(
      openPicker(
        view,
        buildScheduleInboxPicker({
          runs: inboxRuns[inboxFilter],
          schedules: currentSchedules(view),
          filter: inboxFilter,
          unreadCount: currentUnreadCount(view),
          loading: loadingInbox && inboxRuns[inboxFilter].length === 0,
          selectedValue: cursor.value,
          fallbackIndex: cursor.index,
        }),
      ),
    )
  }

  const renderList = (view = deps.getView(), keep?: { value?: string; index?: number }): void => {
    const cursor = keep ?? lastSelected.schedules
    deps.commit(
      openPicker(
        view,
        buildScheduleListPicker({
          schedules: currentSchedules(view),
          unreadCount: currentUnreadCount(view),
          loading: loadingCatalog && currentSchedules(view).length === 0,
          selectedValue: cursor.value,
          fallbackIndex: cursor.index,
        }),
      ),
    )
  }

  const renderRuns = (scheduleId: string, view = deps.getView(), keep?: { value?: string; index?: number }): void => {
    const cursor = keep ?? lastSelected.runs
    const schedule = currentSchedules(view).find((one) => one.id === scheduleId)
    const runs = runsByScheduleId.get(scheduleId) ?? []
    deps.commit(
      openPicker(
        view,
        buildScheduleRunsPicker({
          schedule,
          scheduleId,
          runs,
          unreadCount: currentUnreadCount(view),
          loading: loadingHistory && runs.length === 0,
          selectedValue: cursor.value,
          fallbackIndex: cursor.index,
        }),
      ),
    )
  }

  const refreshActiveView = (view = deps.getView()): void => {
    if (view.dock.kind !== 'picker') return
    const source = view.dock.picker.source
    const keep = { value: picked(view)?.value, index: view.dock.picker.selected }
    if (source === 'schedule-inbox') renderInbox(view, keep)
    else if (source === 'schedule-list') renderList(view, keep)
    else if (source === 'schedule-runs' && selectedScheduleId !== undefined) {
      renderRuns(selectedScheduleId, view, keep)
    }
  }

  /** `/schedule` 打开入口（默认落地收件箱 `unread`），并返回绑定 `requestId` 的读命令。 */
  const open = (baseView?: ShellView): { readonly view: ShellView; readonly commands: readonly Command[] } => {
    tab = 'inbox'
    inboxFilter = 'unread'
    selectedScheduleId = undefined
    activeHistoryRequestId = undefined
    loadingHistory = false
    const catalogCmd = issueCatalogRequest()
    const inboxCmd = issueInboxRequest(inboxFilter)
    const from = baseView ?? deps.getView()
    return {
      view: openPicker(
        from,
        buildScheduleInboxPicker({
          runs: inboxRuns[inboxFilter],
          schedules: currentSchedules(from),
          filter: inboxFilter,
          unreadCount: currentUnreadCount(from),
          loading: loadingInbox && inboxRuns[inboxFilter].length === 0,
          selectedValue: lastSelected.inbox.value,
          fallbackIndex: lastSelected.inbox.index,
        }),
      ),
      commands: [catalogCmd, inboxCmd],
    }
  }

  const refreshIfOpen = (): void => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-inbox', 'schedule-list', 'schedule-runs')) return
    if (!guardOnline('刷新定时任务')) return
    const catCmd = issueCatalogRequest()
    if (view.dock.kind === 'picker' && view.dock.picker.source === 'schedule-inbox') {
      const inboxCmd = issueInboxRequest(inboxFilter)
      refreshActiveView(view)
      deps.send(catCmd)
      deps.send(inboxCmd)
      return
    }
    if (view.dock.kind === 'picker' && view.dock.picker.source === 'schedule-runs' && selectedScheduleId !== undefined) {
      const histCmd = issueHistoryRequest(selectedScheduleId)
      refreshActiveView(view)
      deps.send(catCmd)
      deps.send(histCmd)
      return
    }
    refreshActiveView(view)
    deps.send(catCmd)
  }

  const switchTab = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-inbox', 'schedule-list', 'schedule-runs')) return false
    saveCurrentCursor(view)
    if (view.dock.kind === 'picker' && view.dock.picker.source === 'schedule-runs') {
      selectedScheduleId = undefined
      activeHistoryRequestId = undefined
      loadingHistory = false
      deps.popLayer()
    }
    tab = tab === 'inbox' ? 'schedules' : 'inbox'
    const latest = deps.getView()
    if (tab === 'inbox') {
      if (guardOnline('刷新收件箱')) {
        const catCmd = issueCatalogRequest()
        const inboxCmd = issueInboxRequest(inboxFilter)
        renderInbox(latest)
        deps.send(catCmd)
        deps.send(inboxCmd)
      } else {
        renderInbox(latest)
      }
    } else {
      if (guardOnline('刷新定时任务')) {
        const catCmd = issueCatalogRequest()
        renderList(latest)
        deps.send(catCmd)
      } else {
        renderList(latest)
      }
    }
    return true
  }

  const toggleInboxFilter = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-inbox')) return false
    saveCurrentCursor(view)
    inboxFilter = inboxFilter === 'unread' ? 'archived' : 'unread'
    if (guardOnline('切换收件箱视图')) {
      const inboxCmd = issueInboxRequest(inboxFilter)
      renderInbox(view, { index: 0 })
      deps.send(inboxCmd)
    } else {
      renderInbox(view, { index: 0 })
    }
    return true
  }

  const findSelectedRun = (view: ShellView): ScheduleRunRecord | undefined => {
    const row = picked(view)
    if (row === undefined || view.dock.kind !== 'picker') return undefined
    if (view.dock.picker.source === 'schedule-inbox') {
      return inboxRuns[inboxFilter].find((one) => one.id === row.value)
    }
    if (view.dock.picker.source === 'schedule-runs' && selectedScheduleId !== undefined) {
      return runsByScheduleId.get(selectedScheduleId)?.find((one) => one.id === row.value)
    }
    return undefined
  }

  const toggleArchiveSelected = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-inbox', 'schedule-runs')) return false
    const run = findSelectedRun(view)
    if (run === undefined) return true
    if (run.inboxStatus === 'promoted') {
      deps.showToast('该报告已晋升为普通会话，请在 /resume 中管理', 'info')
      return true
    }
    if (!guardOnline('更新报告状态')) return true
    const nextStatus = run.inboxStatus === 'archived' ? 'unread' : 'archived'
    deps.send({ type: 'schedule.inbox.setStatus', runId: run.id, status: nextStatus })
    return true
  }

  const findSelectedSchedule = (view: ShellView): ScheduleRecord | undefined => {
    const row = picked(view)
    if (row === undefined || !isOverlayRoute(view.dock, 'schedule-list')) return undefined
    return currentSchedules(view).find((one) => one.id === row.value)
  }

  const togglePauseSelected = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-list')) return false
    const schedule = findSelectedSchedule(view)
    if (schedule === undefined) return true
    if (schedule.status === 'completed') {
      deps.showToast('已完成的一次性任务无法暂停或恢复', 'warn')
      return true
    }
    if (!guardOnline('切换任务状态')) return true
    if (schedule.status === 'active') {
      deps.send({ type: 'schedule.pause', id: schedule.id })
    } else {
      deps.send({ type: 'schedule.resume', id: schedule.id })
    }
    return true
  }

  const runNowSelected = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-list')) return false
    const schedule = findSelectedSchedule(view)
    if (schedule === undefined) return true
    if (!guardOnline('立即运行任务')) return true
    deps.send({ type: 'schedule.runNow', id: schedule.id })
    deps.showToast(`已请求立即执行：${schedule.title}`, 'info')
    return true
  }

  const deleteSelected = (): boolean => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'schedule-list')) return false
    const schedule = findSelectedSchedule(view)
    if (schedule === undefined) return true
    if (!guardOnline('删除定时任务')) return true
    deps.enterLayer()
    deps.openPrompt({
      label: `删除定时任务「${schedule.title}」？`,
      secret: false,
      value: '',
      caret: 0,
      placeholder: '留空回车确认删除 · 输入任意字符或 Esc 取消',
      submit: () => null,
      local: (value) => {
        deps.clearPrompt()
        deps.popLayer()
        if (value.trim() !== '') {
          deps.showToast(`已取消删除：${schedule.title}`, 'info')
          return
        }
        deps.send({ type: 'schedule.delete', id: schedule.id })
      },
    })
    return true
  }

  const submitRow = (row: PickerRow): void => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker') return
    const source = view.dock.picker.source
    if (source === 'schedule-inbox' || source === 'schedule-runs') {
      const run = findSelectedRun(view)
      if (run === undefined) return
      if (!guardOnline('打开报告会话')) return
      const title = currentSchedules(view).find((one) => one.id === run.scheduleId)?.title ?? row.label
      deps.openSession(run.sessionId, title)
      return
    }
    if (source === 'schedule-list') {
      const schedule = currentSchedules(view).find((one) => one.id === row.value)
      if (schedule === undefined) return
      saveCurrentCursor(view)
      selectedScheduleId = schedule.id
      tab = 'schedules'
      deps.enterLayer()
      if (guardOnline('读取运行历史')) {
        const histCmd = issueHistoryRequest(schedule.id)
        renderRuns(schedule.id, deps.getView(), { index: 0 })
        deps.send(histCmd)
      } else {
        renderRuns(schedule.id, deps.getView(), { index: 0 })
      }
    }
  }

  const handleEvent = (event: ScheduleEvent): void => {
    if (event.kind === 'schedule.catalog') {
      if (event.data.requestId !== undefined && event.data.requestId !== activeCatalogRequestId) {
        return
      }
      if (event.data.requestId !== undefined && event.data.requestId === activeCatalogRequestId) {
        activeCatalogRequestId = undefined
        loadingCatalog = false
      }
      const reduced = reduce(deps.getView(), event)
      const baseView = reduced.loading?.command === '/schedule' ? { ...reduced, loading: null } : reduced
      deps.commit(baseView)
      if (event.data.note !== undefined) deps.showToast(event.data.note, 'info')
      refreshActiveView(deps.getView())
      return
    }

    if (event.kind === 'schedule.runs') {
      const sorted = sortRunsNewestFirst(event.data.runs)
      if (event.data.scheduleId !== undefined) {
        if (event.data.requestId !== undefined && event.data.requestId !== activeHistoryRequestId) {
          return
        }
        if (event.data.scheduleId !== selectedScheduleId && event.data.requestId !== undefined) {
          return
        }
        if (event.data.requestId !== undefined && event.data.requestId === activeHistoryRequestId) {
          activeHistoryRequestId = undefined
          loadingHistory = false
        }
        runsByScheduleId.set(event.data.scheduleId, sorted)
      } else if (event.data.inboxStatus === 'unread' || event.data.inboxStatus === 'archived') {
        if (event.data.requestId !== undefined && event.data.requestId !== activeInboxRequestId) {
          return
        }
        if (event.data.requestId !== undefined && event.data.requestId === activeInboxRequestId) {
          activeInboxRequestId = undefined
          loadingInbox = false
        }
        inboxRuns[event.data.inboxStatus] = sorted
      } else {
        if (event.data.requestId !== undefined && event.data.requestId !== activeInboxRequestId) {
          return
        }
        if (event.data.requestId !== undefined && event.data.requestId === activeInboxRequestId) {
          activeInboxRequestId = undefined
          loadingInbox = false
        }
        inboxRuns.unread = sorted.filter((one) => one.inboxStatus === 'unread')
        inboxRuns.archived = sorted.filter((one) => one.inboxStatus === 'archived')
      }
      const reduced = reduce(deps.getView(), event)
      const baseView = reduced.loading?.command === '/schedule' ? { ...reduced, loading: null } : reduced
      deps.commit(baseView)
      if (event.data.note !== undefined) deps.showToast(event.data.note, 'info')
      refreshActiveView(deps.getView())
      return
    }

    if (event.kind === 'schedule.changed') {
      if (event.data.action === 'deleted') {
        runsByScheduleId.delete(event.data.scheduleId)
        inboxRuns.unread = inboxRuns.unread.filter((one) => one.scheduleId !== event.data.scheduleId)
        inboxRuns.archived = inboxRuns.archived.filter((one) => one.scheduleId !== event.data.scheduleId)
      }
      const reduced = reduce(deps.getView(), event)
      const baseView = reduced.loading?.command === '/schedule' ? { ...reduced, loading: null } : reduced
      deps.commit(baseView)
      if (event.data.note !== undefined) {
        const tone = event.data.action === 'faulted' ? 'danger' : 'info'
        deps.showToast(event.data.note, tone)
      }
      const latest = deps.getView()
      if (
        event.data.action === 'deleted' &&
        isOverlayRoute(latest.dock, 'schedule-runs') &&
        selectedScheduleId === event.data.scheduleId
      ) {
        selectedScheduleId = undefined
        activeHistoryRequestId = undefined
        loadingHistory = false
        deps.popLayer()
      }
      refreshActiveView(deps.getView())
      return
    }

    // schedule.inbox.changed
    const run = event.data.run
    for (const bucket of ['unread', 'archived'] as const) {
      if (run.inboxStatus === bucket) {
        inboxRuns[bucket] = sortRunsNewestFirst(upsertById(inboxRuns[bucket], run, true))
      } else {
        inboxRuns[bucket] = inboxRuns[bucket].filter((one) => one.id !== run.id)
      }
    }
    const existingHistory = runsByScheduleId.get(run.scheduleId)
    if (existingHistory !== undefined) {
      runsByScheduleId.set(run.scheduleId, sortRunsNewestFirst(upsertById(existingHistory, run, true)))
    }
    const reduced = reduce(deps.getView(), event)
    const baseView = reduced.loading?.command === '/schedule' ? { ...reduced, loading: null } : reduced
    deps.commit(baseView)
    if (event.data.note !== undefined) deps.showToast(event.data.note, 'info')
    refreshActiveView(deps.getView())
  }

  return {
    open,
    refreshIfOpen,
    switchTab,
    toggleInboxFilter,
    toggleArchiveSelected,
    togglePauseSelected,
    runNowSelected,
    deleteSelected,
    submitRow,
    handleEvent,
    refreshActiveView,
    resetForTargetSwitch: (): void => {
      epoch += 1
      tab = 'inbox'
      inboxFilter = 'unread'
      selectedScheduleId = undefined
      loadingCatalog = false
      loadingInbox = false
      loadingHistory = false
      activeCatalogRequestId = undefined
      activeInboxRequestId = undefined
      activeHistoryRequestId = undefined
      inboxRuns.unread = []
      inboxRuns.archived = []
      runsByScheduleId.clear()
      lastSelected.inbox = { index: 0 }
      lastSelected.schedules = { index: 0 }
      lastSelected.runs = { index: 0 }
    },
  }
}
