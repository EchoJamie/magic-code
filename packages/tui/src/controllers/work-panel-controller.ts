import type { BackgroundCommand, BackgroundView, CollaborationView, Command, SessionId } from '@magic/protocol'
import { backgroundKey, backgroundStateLabel } from '../boards/conversation/background.ts'
import {
  buildBoardMessages,
  buildCollabModel,
  buildPsTabs,
  cleanPreservingIndent,
  cleanSingleLine,
  formatClockTime,
  hasActiveCollaboration,
  isWorkerStoppable,
  parseBoardMessage,
  type PsBoardFilter,
  type PsTabId,
} from '../boards/conversation/work-graph-model.ts'
import { messageRows } from '../boards/conversation/work-graph.ts'
import type { ShellKey } from '../input.ts'
import { activeOverlayRoute } from '../store/overlaySlice.ts'
import {
  closePicker,
  isTargetOffline,
  openPicker,
  type LogRow,
  type PageTurn,
  type PickerRow,
  type PsConfirmStop,
  type ShellView,
  type ToastState,
} from '../view.ts'

export type WorkPanelControllerDeps = {
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly setTurn: (turn: { readonly kind: PageTurn; readonly label: string | null } | null) => void
  readonly setWaiting: (next: 'session' | 'mcp' | 'web' | 'skills' | 'config' | null) => void
  readonly cancelModelsOpen: () => void
  readonly setCollaborationQuery: (query: { readonly member?: string } | null) => void
  readonly targetCollaborationModel: () => void
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly isDisposed: () => boolean
  readonly getReadingTop: (key: string) => number
}

function tabsForPicker(view: ShellView, activeTab: PsTabId) {
  return buildPsTabs(view.collaboration, view.background).map((tab) => ({
    label: tab.count !== undefined ? `${tab.label} (${tab.count})` : tab.label,
    active: tab.id === activeTab,
  }))
}

function isPsTabRoute(route: ReturnType<typeof activeOverlayRoute>): route is PsTabId {
  return route === 'collaboration' || route === 'collaboration-board' || route === 'background'
}

function isPsRoute(route: ReturnType<typeof activeOverlayRoute>): boolean {
  return isPsTabRoute(route) || route === 'background-detail'
}

function resolveSelectedIndex(
  rows: readonly PickerRow[],
  selected?: string,
  fallbackKey?: string,
): number {
  if (rows.length === 0) return 0
  if (selected !== undefined) {
    const found = rows.findIndex((row) => row.value === selected)
    if (found >= 0) return found
  }
  if (fallbackKey !== undefined) {
    const found = rows.findIndex((row) => row.value === fallbackKey)
    if (found >= 0) return found
  }
  return 0
}

/**
 * `/ps` Collaboration, Board & Background controller: owns tab memory, board filter,
 * inline stop confirmation, clipboard actions, session drill-down, and reader transitions.
 */
export function createWorkPanelController(deps: WorkPanelControllerDeps) {
  const psPositions = new Map<PsTabId, { selected?: string; detailTop?: number }>()
  let boardFilter: PsBoardFilter = 'all'
  let backgroundAt: { command: BackgroundCommand; result?: BackgroundView['result'] } | undefined
  let initialLandingPending = false
  let collabLoaded = false
  let bgLoaded = false

  const validateConfirmStop = (
    confirm: PsConfirmStop | null | undefined,
    view: ShellView,
  ): PsConfirmStop | null => {
    if (confirm == null) return null
    if (confirm.kind === 'member') {
      if (!hasActiveCollaboration(view.collaboration)) return null
      const member = view.collaboration?.members.find((one) => one.member.name === confirm.name)
      if (member === undefined || !isWorkerStoppable(member)) return null
      return confirm
    }
    if (view.background?.unknown === true) return null
    const cmd = view.background?.commands.find((one) => backgroundKey(one) === confirm.key)
    if (cmd === undefined || cmd.state === 'stopping') return null
    return confirm
  }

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

  const copyWithToast = (text: string, okMessage: string): void => {
    const copying = deps.copyText?.(text) ?? Promise.reject(new Error('Clipboard unavailable'))
    void copying.then(
      () => {
        if (!deps.isDisposed()) deps.showToast(okMessage, 'ok')
      },
      (error) => {
        if (!deps.isDisposed()) deps.showToast(`复制失败：${String(error)}`, 'danger')
      },
    )
  }

  const openSession = (session: SessionId, label: string): void => {
    const view = deps.getView()
    if (session === view.sessionId) {
      deps.commit(closePicker(view))
      return
    }
    deps.setTurn({ kind: 'open', label })
    deps.commit(closePicker(view))
    deps.send({ type: 'session.open', session })
  }

  const buildCollaborationView = (
    view: ShellView,
    selected?: string,
    confirmStop: PsConfirmStop | null = null,
    loading = false,
  ): ShellView => {
    const model = buildCollabModel(view.collaboration, view.sessionId)
    const rows: PickerRow[] = model.entries.map((entry) => {
      if (entry.kind === 'return-origin') {
        return { value: entry.key, label: '返回主会话（协调者）', meta: '', current: false }
      }
      if (entry.kind === 'task') {
        return { value: entry.key, label: `${entry.task.id} ${entry.task.title}`, meta: '', current: entry.isCurrentSession }
      }
      return { value: entry.key, label: `@${entry.worker.member.name}`, meta: '', current: entry.isCurrentSession }
    })
    const fallback = model.isWorkerSession ? 'return:origin' : undefined
    return openPicker(view, {
      source: 'collaboration',
      tabs: tabsForPicker(view, 'collaboration'),
      rows,
      selected: resolveSelectedIndex(rows, selected, fallback),
      ps: { confirmStop, ...(loading ? { loading: true } : {}) },
    })
  }

  const buildBoardView = (
    view: ShellView,
    selected?: string,
    detailTop = 0,
  ): ShellView => {
    const board = buildBoardMessages(view.collaboration, boardFilter)
    const rows: PickerRow[] = board.items.map((item) => ({
      value: `msg:${item.seq}`,
      label: `#${item.seq} @${item.sender} ${item.summary}`,
      meta: '',
      current: false,
      detail: item.bodyLines.map((line) => line.text),
    }))
    return openPicker(view, {
      source: 'collaboration-board',
      tabs: tabsForPicker(view, 'collaboration-board'),
      rows,
      selected: resolveSelectedIndex(rows, selected),
      detailTop: Math.max(0, detailTop),
      ps: { boardFilter },
    })
  }

  const buildBackgroundView = (
    view: ShellView,
    selected?: string,
    confirmStop: PsConfirmStop | null = null,
  ): ShellView => {
    const commands = view.background?.commands ?? []
    const rows: PickerRow[] = commands.map((cmd) => ({
      value: backgroundKey(cmd),
      label: cleanSingleLine(cmd.command),
      meta: '',
      current: false,
    }))
    return openPicker(view, {
      source: 'background',
      tabs: tabsForPicker(view, 'background'),
      rows,
      selected: resolveSelectedIndex(rows, selected),
      ps: { confirmStop },
    })
  }

  const buildBackgroundDetailView = (
    view: ShellView,
    selected?: string,
    detailTop = 0,
  ): ShellView | null => {
    if (backgroundAt === undefined) return null
    const { command, result: prevResult } = backgroundAt
    const current = view.background?.commands.find((one) => backgroundKey(one) === backgroundKey(command))
    const result = view.background?.result && backgroundKey(view.background.result.target) === backgroundKey(command)
      ? view.background.result
      : prevResult
    const finish = result?.outcome.ok ? result.outcome.finish : undefined
    const statusText = result?.outcome.ok
      ? result.outcome.note
      : result?.outcome.ok === false
        ? `停止未确认：${result.outcome.reason}`
        : view.background?.unknown
          ? '状态待确认'
          : current
            ? backgroundStateLabel(current)
            : '已结束'
    const canStop = current !== undefined && !view.background?.unknown && current.state !== 'stopping'
    const rows: PickerRow[] = [
      { value: 'copy', label: '复制完整输出路径', meta: '', current: false },
      ...(canStop
        ? [{
            value: 'stop',
            label: `${current.state === 'unconfirmed' ? '重试停止' : '停止'}后台命令 ${command.id}`,
            meta: '危险操作',
            current: false,
            tone: 'danger' as const,
          }]
        : []),
    ]
    const cmdLines = command.command.split(/\r?\n/).map(cleanPreservingIndent)
    const detail = [
      `命令  ${cmdLines[0] ?? ''}`,
      ...cmdLines.slice(1).map((line) => `      ${line}`),
      `归属  ${command.member ? `@${cleanSingleLine(command.member)}` : '主会话'}${command.agent ? `  ${cleanSingleLine(command.agent)}` : ''}`,
      `执行编号  ${cleanSingleLine(command.execution)}  会话  ${cleanSingleLine(command.session)}`,
      `输出  ${cleanSingleLine(command.outputPath)}`,
      ...(current?.reason ? [`原因  ${cleanSingleLine(current.reason)}`] : []),
      ...(finish
        ? [
            `结果  ${finish.stopped ? '已停止' : finish.ok ? '正常结束' : '异常退出'}  exit ${finish.exit ?? '未知'}`,
            ...(finish.reason ? [cleanSingleLine(finish.reason)] : []),
          ]
        : []),
    ]
    return openPicker(view, {
      source: 'background-detail',
      title: `后台命令 ${command.id}`,
      rows,
      selected: resolveSelectedIndex(rows, selected),
      detail,
      detailTop: Math.max(0, detailTop),
      hint: statusText,
      ps: { backgroundDetail: backgroundAt },
    })
  }

  const openCollaboration = (
    selected?: string,
    preserveConfirm: PsConfirmStop | null = null,
    loading = false,
  ): void => {
    const view = deps.getView()
    const validConfirm = validateConfirmStop(preserveConfirm, view)
    deps.commit(buildCollaborationView(view, selected, validConfirm, loading))
  }

  const openBoard = (selected?: string, detailTop = 0): void => {
    const view = deps.getView()
    deps.commit(buildBoardView(view, selected, detailTop))
  }

  const openBackground = (selected?: string, preserveConfirm: PsConfirmStop | null = null): void => {
    const view = deps.getView()
    const validConfirm = validateConfirmStop(preserveConfirm, view)
    deps.commit(buildBackgroundView(view, selected, validConfirm))
  }

  const showBackgroundDetail = (selected?: string, detailTop = 0): void => {
    const next = buildBackgroundDetailView(deps.getView(), selected, detailTop)
    if (next !== null) deps.commit(next)
  }

  const openPs = (baseView?: ShellView): { readonly view: ShellView; readonly commands: readonly Command[] } => {
    const view = baseView ?? deps.getView()
    const hasCollab = hasActiveCollaboration(view.collaboration)
    const hasBg = (view.background?.commands.length ?? 0) > 0 || view.background?.unknown === true
    collabLoaded = false
    bgLoaded = false
    initialLandingPending = !hasCollab && !hasBg
    deps.setCollaborationQuery({})
    const nextView = !hasCollab && hasBg
      ? buildBackgroundView(view, psPositions.get('background')?.selected)
      : buildCollaborationView(view, psPositions.get('collaboration')?.selected, null, !hasCollab && view.collaboration === undefined)
    return {
      view: nextView,
      commands: [{ type: 'collaboration.read' }, { type: 'background.list' }],
    }
  }

  const readCollaboration = (): void => {
    deps.enterLayer()
    const opened = openPs(deps.getView())
    deps.commit(opened.view)
    for (const command of opened.commands) deps.send(command)
  }

  const appendCollaborationMessages = (snapshot: CollaborationView): void => {
    const view = deps.getView()
    if (snapshot.messages === undefined || !buildCollabModel(snapshot, view.sessionId).isWorkerSession) {
      return
    }
    const known = new Set([...view.settled, ...view.rows].map((row) => row.key))
    const fresh = messageRows(snapshot, snapshot.messages).filter((row) => !known.has(row.key))
    if (fresh.length === 0) return
    deps.commit({
      ...view,
      settled: [...view.settled, ...fresh.map((row) => ({ kind: 'output' as const, key: row.key, lines: row.lines }))],
    })
  }

  const switchPs = (direction: 1 | -1 = 1): boolean => {
    const view = deps.getView()
    const currentRoute = activeOverlayRoute(view.dock)
    if (view.dock.kind !== 'picker' || (currentRoute !== 'background-detail' && !isPsTabRoute(currentRoute))) return false
    if (currentRoute === 'background-detail') return true
    if (view.dock.picker.ps?.confirmStop != null) {
      if (currentRoute === 'collaboration') {
        openCollaboration(view.dock.picker.rows[view.dock.picker.selected]?.value, null)
      } else if (currentRoute === 'background') {
        openBackground(view.dock.picker.rows[view.dock.picker.selected]?.value, null)
      }
      return true
    }

    initialLandingPending = false
    const picker = view.dock.picker
    psPositions.set(currentRoute, { selected: picker.rows[picker.selected]?.value, detailTop: picker.detailTop })
    const order: readonly PsTabId[] = hasActiveCollaboration(view.collaboration)
      ? ['collaboration', 'collaboration-board', 'background']
      : ['collaboration', 'background']
    const currentIdx = Math.max(0, order.indexOf(currentRoute))
    const nextRoute = order[(currentIdx + direction + order.length) % order.length]!
    const position = psPositions.get(nextRoute)
    if (nextRoute === 'collaboration') openCollaboration(position?.selected)
    else if (nextRoute === 'collaboration-board') openBoard(position?.selected, position?.detailTop ?? 0)
    else openBackground(position?.selected)
    deps.send({ type: 'background.list' })
    if (nextRoute !== 'background') deps.send({ type: 'collaboration.read' })
    return true
  }

  const openRecords = (key: string, title: string, rows: readonly LogRow[]): void => {
    deps.enterLayer()
    deps.commit(
      openPicker(deps.getView(), {
        source: 'collaboration-records',
        rows: [],
        selected: 0,
        reader: { key, title, rows, top: deps.getReadingTop(key) },
      }),
    )
  }

  const clearConfirmOnCurrentTab = (): void => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker') return
    const selected = view.dock.picker.rows[view.dock.picker.selected]?.value
    if (view.dock.picker.source === 'collaboration') openCollaboration(selected, null)
    else if (view.dock.picker.source === 'background') openBackground(selected, null)
  }

  const executeConfirmStop = (confirm: PsConfirmStop): void => {
    clearConfirmOnCurrentTab()
    const view = deps.getView()
    if (validateConfirmStop(confirm, view) === null) {
      if (confirm.kind === 'member') {
        deps.showToast(`@${confirm.name} 已停止或不可用`, 'info')
      } else {
        deps.showToast(`后台命令 ${confirm.id} 已结束或不可停止`, 'info')
      }
      return
    }
    if (!guardOnline(confirm.kind === 'member' ? '停止协作成员' : '停止后台命令')) return
    if (confirm.kind === 'member') {
      deps.send({ type: 'collaboration.stop', member: confirm.name })
      deps.showToast(`正在停止 @${confirm.name}…`, 'info')
      return
    }
    const command = view.background?.commands.find((one) => backgroundKey(one) === confirm.key)
    if (command === undefined) {
      deps.showToast(`后台命令 ${confirm.id} 已结束`, 'info')
      return
    }
    deps.send({ type: 'background.stop', target: { execution: command.execution, session: command.session, id: command.id } })
    deps.showToast(`正在停止 ${command.id}…`, 'info')
  }

  const selectBackgroundRow = (value: string): void => {
    const command = deps.getView().background?.commands.find((one) => backgroundKey(one) === value)
    if (command === undefined) return
    deps.enterLayer()
    backgroundAt = { command }
    showBackgroundDetail()
  }

  const selectBackgroundDetailRow = (value: string): void => {
    if (backgroundAt === undefined) return
    if (value === 'copy') {
      copyWithToast(backgroundAt.command.outputPath, '✓ 已复制输出路径')
      return
    }
    if (value === 'stop') {
      if (!guardOnline('停止后台命令')) return
      const { execution, session, id } = backgroundAt.command
      deps.send({ type: 'background.stop', target: { execution, session, id } })
      deps.showToast(`正在停止 ${id}…`, 'info')
    }
  }

  const collaborationAction = (row: PickerRow): void => {
    const view = deps.getView()
    const snapshot = view.collaboration
    if (snapshot?.collabId === undefined || view.dock.kind !== 'picker') return
    if (row.value === 'return:origin') {
      if (!guardOnline('切换会话')) return
      openSession(snapshot.originSession, '主会话')
      return
    }
    if (row.value.startsWith('member:')) {
      const sessionId = row.value.slice('member:'.length)
      const member = snapshot.members.find((one) => one.member.sessionId === sessionId)
      if (member === undefined) return
      if (member.member.sessionId === view.sessionId) {
        deps.commit(closePicker(view))
        deps.showToast(`已在 @${member.member.name} 会话`, 'info')
        return
      }
      if (!guardOnline('切换会话')) return
      openSession(member.member.sessionId, `@${member.member.name}`)
      return
    }
    if (row.value.startsWith('task:')) {
      const taskId = row.value.slice('task:'.length)
      const model = buildCollabModel(snapshot, view.sessionId)
      const entry = model.entries.find((one) => one.kind === 'task' && one.task.id === taskId)
      if (entry === undefined || entry.kind !== 'task') return
      if (entry.worker !== undefined) {
        if (entry.worker.member.sessionId === view.sessionId) {
          deps.commit(closePicker(view))
          deps.showToast(`已在 @${entry.worker.member.name} 会话`, 'info')
          return
        }
        if (!guardOnline('切换会话')) return
        openSession(entry.worker.member.sessionId, `@${entry.worker.member.name}`)
        return
      }
      if (entry.blockedBy.length > 0) {
        deps.showToast(`${entry.task.id} 尚未分配执行者，等待前置 ${entry.blockedBy.join('、')} 完成`, 'info')
        return
      }
      if (entry.task.owner !== undefined) {
        deps.showToast(`${entry.task.id} 已指派 @${entry.task.owner}，当前会话尚不可用`, 'info')
        return
      }
      deps.showToast(`${entry.task.id} 暂未分配执行者，等待协调者派发`, 'info')
      return
    }
    // Compatibility fallback for direct member session/name lookup.
    const direct = snapshot.members.find((one) => one.member.sessionId === row.value || one.member.name === row.value)
    if (direct !== undefined) {
      if (direct.member.sessionId === view.sessionId) {
        deps.commit(closePicker(view))
        deps.showToast(`已在 @${direct.member.name} 会话`, 'info')
        return
      }
      if (!guardOnline('切换会话')) return
      openSession(direct.member.sessionId, `@${direct.member.name}`)
    }
  }

  const openBoardReader = (row: PickerRow): void => {
    const view = deps.getView()
    const snapshot = view.collaboration
    if (snapshot === undefined || !row.value.startsWith('msg:')) return
    const seq = Number(row.value.slice('msg:'.length))
    const msg = snapshot.messages.find((one) => one.seq === seq)
    if (msg === undefined) return
    const parsed = parseBoardMessage(msg)
    const mentions = parsed.mentions.length > 0 ? ` → ${parsed.mentions.map((m) => `@${m}`).join(' ')}` : ''
    const badgePart = parsed.badge !== undefined ? `  ${parsed.badge}` : ''
    const header = `#${parsed.seq}  @${parsed.sender}${mentions}${badgePart}  ${formatClockTime(parsed.createdAt)}`
    openRecords(`board:${parsed.collabId}:${parsed.seq}`, `看板 #${parsed.seq}  @${parsed.sender}`, [
      { kind: 'output', key: `board-reader:hdr:${parsed.seq}`, lines: [header] },
      { kind: 'assistant', key: `board-reader:body:${parsed.seq}`, text: parsed.readerMarkdown || parsed.summary },
    ])
  }

  const submitPsRow = (row: PickerRow): void => {
    const view = deps.getView()
    const route = activeOverlayRoute(view.dock)
    if (route === 'collaboration') collaborationAction(row)
    else if (route === 'collaboration-board') openBoardReader(row)
    else if (route === 'background') selectBackgroundRow(row.value)
    else if (route === 'background-detail') selectBackgroundDetailRow(row.value)
  }

  const handlePsKey = (input: ShellKey): boolean => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker' || view.dock.picker.reader !== undefined) return false
    const route = activeOverlayRoute(view.dock)
    if (!isPsRoute(route)) return false
    const picker = view.dock.picker

    // Global escape hatches always pass through.
    if (
      input.kind === 'ctrl+c'
      || input.kind === 'ctrl+o'
      || input.kind === 'ctrl+t'
      || input.kind === 'ctrl+r'
      || input.kind === 'pickerDetailTop'
      || input.kind === 'readerTop'
    ) {
      return false
    }

    const confirmStop = picker.ps?.confirmStop
    if (confirmStop != null) {
      if (input.kind === 'escape' || input.kind === 'left' || input.kind === 'tab' || input.kind === 'shift+tab') {
        clearConfirmOnCurrentTab()
        return true
      }
      if (input.kind === 'enter' || (input.kind === 'char' && (input.char === 'y' || input.char === 'Y'))) {
        executeConfirmStop(confirmStop)
        return true
      }
      return true
    }

    if (input.kind === 'pageUp' || input.kind === 'pageDown') {
      if (route === 'collaboration' || route === 'background') {
        if (picker.rows.length === 0) return true
        const step = Math.max(1, Math.min(12, Math.floor(((input.rows ?? 24) - 1) / 2) - 5))
        const delta = input.kind === 'pageDown' ? step : -step
        const selected = Math.max(0, Math.min(picker.rows.length - 1, picker.selected + delta))
        deps.commit({ ...view, dock: { kind: 'picker', picker: { ...picker, selected } } })
        return true
      }
      return false
    }

    if (input.kind === 'right' && isPsTabRoute(route)) {
      const row = picker.rows[picker.selected]
      if (row !== undefined) submitPsRow(row)
      return true
    }

    if (input.kind === 'char') {
      const ch = input.char.toLowerCase()
      const row = picker.rows[picker.selected]
      if (ch === 'x') {
        if (route === 'collaboration' && row !== undefined && view.collaboration !== undefined) {
          const model = buildCollabModel(view.collaboration, view.sessionId)
          const entry = model.entries.find((one) => one.key === row.value)
          const worker = entry?.kind === 'task' || entry?.kind === 'member' ? entry.worker : undefined
          if (worker === undefined) return true
          if (!isWorkerStoppable(worker)) return true
          if (!guardOnline('停止协作成员')) return true
          openCollaboration(row.value, {
            kind: 'member',
            name: worker.member.name,
            hasWorktree: worker.member.workspaceMode === 'worktree',
          })
          return true
        }
        if (route === 'background' && row !== undefined) {
          const cmd = view.background?.commands.find((one) => backgroundKey(one) === row.value)
          if (cmd === undefined || view.background?.unknown || cmd.state === 'stopping') return true
          if (!guardOnline('停止后台命令')) return true
          openBackground(row.value, {
            kind: 'background',
            key: backgroundKey(cmd),
            id: cmd.id,
            command: cmd.command,
          })
          return true
        }
        return true
      }
      if (ch === 'c') {
        if (route === 'collaboration' && row !== undefined && view.collaboration !== undefined) {
          const model = buildCollabModel(view.collaboration, view.sessionId)
          const entry = model.entries.find((one) => one.key === row.value)
          const worktreePath = entry?.kind === 'task' || entry?.kind === 'member' ? entry.worker?.member.worktreePath : undefined
          if (worktreePath !== undefined && worktreePath !== '') {
            copyWithToast(worktreePath, '✓ 已复制 worktree 路径')
          }
          return true
        }
        if (route === 'collaboration-board' && row !== undefined && row.value.startsWith('msg:')) {
          const seq = Number(row.value.slice('msg:'.length))
          const msg = view.collaboration?.messages.find((one) => one.seq === seq)
          if (msg !== undefined) copyWithToast(msg.content, `✓ 已复制看板 #${msg.seq}`)
          return true
        }
        if (route === 'background' && row !== undefined) {
          const cmd = view.background?.commands.find((one) => backgroundKey(one) === row.value)
          if (cmd !== undefined) copyWithToast(cmd.outputPath, '✓ 已复制输出路径')
          return true
        }
        if (route === 'background-detail' && backgroundAt !== undefined) {
          copyWithToast(backgroundAt.command.outputPath, '✓ 已复制输出路径')
          return true
        }
        return true
      }
      if (ch === 'f' && route === 'collaboration-board') {
        boardFilter = boardFilter === 'all' ? 'key' : 'all'
        openBoard(undefined, 0)
        return true
      }
      if (ch === 'g' && route === 'collaboration-board' && row !== undefined && row.value.startsWith('msg:') && view.collaboration !== undefined) {
        const seq = Number(row.value.slice('msg:'.length))
        const msg = view.collaboration.messages.find((one) => one.seq === seq)
        if (msg === undefined) return true
        const target = msg.sender === 'coordinator'
          ? { sessionId: view.collaboration.originSession, label: '主会话' }
          : (() => {
              const member = view.collaboration!.members.find((one) => one.member.name === msg.sender)
              return member !== undefined ? { sessionId: member.member.sessionId, label: `@${msg.sender}` } : undefined
            })()
        if (target === undefined) {
          deps.showToast(`成员 @${msg.sender} 当前会话不可用`, 'info')
          return true
        }
        if (target.sessionId === view.sessionId) {
          deps.commit(closePicker(view))
          deps.showToast(`已在 ${target.label} 会话`, 'info')
          return true
        }
        if (!guardOnline('切换会话')) return true
        openSession(target.sessionId, target.label)
        return true
      }
    }

    return false
  }

  const syncCollaborationEvent = (data: CollaborationView, hadQuery: boolean): void => {
    const view = deps.getView()
    const route = activeOverlayRoute(view.dock)
    const picker = view.dock.kind === 'picker' ? view.dock.picker : undefined
    const hasCollab = hasActiveCollaboration(data)
    const hasBg = (view.background?.commands.length ?? 0) > 0 || view.background?.unknown === true
    collabLoaded = true
    const validConfirm = validateConfirmStop(picker?.ps?.confirmStop, view)

    if (route === 'collaboration-board' && !hasCollab) {
      initialLandingPending = false
      if (hasBg) openBackground(psPositions.get('background')?.selected)
      else openCollaboration(psPositions.get('collaboration')?.selected)
      return
    }
    if (initialLandingPending && route === 'collaboration') {
      if (hasCollab) {
        initialLandingPending = false
      } else if (bgLoaded) {
        initialLandingPending = false
        if (hasBg) {
          openBackground(psPositions.get('background')?.selected)
          return
        }
      }
    }
    if (hadQuery) {
      if (route === 'collaboration') openCollaboration(picker?.rows[picker.selected]?.value, validConfirm)
      else if (route === 'collaboration-board') openBoard(picker?.rows[picker.selected]?.value, picker?.detailTop ?? 0)
      else if (route === 'background') openBackground(picker?.rows[picker.selected]?.value, validConfirm)
      return
    }
    if (picker === undefined) return
    if (route === 'collaboration') {
      openCollaboration(picker.rows[picker.selected]?.value, validConfirm)
    } else if (route === 'collaboration-board') {
      openBoard(picker.rows[picker.selected]?.value, picker.detailTop ?? 0)
    } else if (route === 'background') {
      // Refresh tab counts without stealing focus away from Background tab.
      openBackground(picker.rows[picker.selected]?.value, validConfirm)
    }
  }

  const syncBackgroundEvent = (data: BackgroundView): void => {
    const view = deps.getView()
    const picker = view.dock.kind === 'picker' ? view.dock.picker : undefined
    const route = activeOverlayRoute(view.dock)
    if (backgroundAt && data.result && backgroundKey(data.result.target) === backgroundKey(backgroundAt.command)) {
      backgroundAt.result = data.result
    }
    const nextView: ShellView = { ...view, background: data }
    deps.commit(nextView)
    bgLoaded = true
    const hasBg = data.commands.length > 0 || data.unknown === true
    const hasCollab = hasActiveCollaboration(nextView.collaboration)
    const validConfirm = validateConfirmStop(picker?.ps?.confirmStop, nextView)
    if (initialLandingPending && route === 'collaboration' && collabLoaded) {
      initialLandingPending = false
      if (!hasCollab && hasBg) {
        openBackground(psPositions.get('background')?.selected)
        return
      }
    }
    if (route === 'background') {
      openBackground(picker?.rows[picker?.selected ?? 0]?.value, validConfirm)
    } else if (route === 'background-detail' && backgroundAt !== undefined) {
      showBackgroundDetail(picker?.rows[picker?.selected ?? 0]?.value, picker?.detailTop ?? 0)
    } else if (route === 'collaboration' && picker !== undefined) {
      openCollaboration(picker.rows[picker.selected]?.value, validConfirm, picker.ps?.loading === true && !collabLoaded)
    } else if (route === 'collaboration-board' && picker !== undefined) {
      openBoard(picker.rows[picker.selected]?.value, picker.detailTop ?? 0)
    }
  }

  return {
    clearPositions: () => {
      psPositions.clear()
      backgroundAt = undefined
      boardFilter = 'all'
      initialLandingPending = false
      collabLoaded = false
      bgLoaded = false
    },
    clearBackgroundAt: () => {
      backgroundAt = undefined
    },
    openSession,
    openPs,
    openCollaboration,
    openBoard,
    appendCollaborationMessages,
    openBackground,
    showBackgroundDetail,
    switchPs,
    readCollaboration,
    openRecords,
    collaborationAction,
    selectBackgroundRow,
    selectBackgroundDetailRow,
    submitPsRow,
    handlePsKey,
    syncCollaborationEvent,
    syncBackgroundEvent,
  }
}
