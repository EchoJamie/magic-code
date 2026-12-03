import type { BackgroundCommand, BackgroundView, CollaborationView, Command, SessionId } from '@magic/contracts'
import { backgroundDetail, backgroundKey, backgroundPicker } from '../boards/conversation/background.ts'
import {
  collaborationRow,
  currentMember,
  graphRows,
  memberRows,
  messageRows,
  workTabs,
} from '../boards/conversation/work-graph.ts'
import { activeOverlayRoute } from '../store/overlaySlice.ts'
import { closePicker, openPicker, type LogRow, type PageTurn, type PickerRow, type ShellView, type ToastState } from '../view.ts'

export type WorkPanelControllerDeps = {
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

/**
 * `/ps` Collaboration DAG & Background Commands controller: owns tab selection memory,
 * background command inspection, session drill-down, and shared record reader transitions.
 */
export function createWorkPanelController(deps: WorkPanelControllerDeps) {
  const psPositions = new Map<string, { selected?: string; detailTop?: number }>()
  let backgroundAt: { command: BackgroundCommand; result?: BackgroundView['result'] } | undefined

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

  const openCollaboration = (selected?: string): void => {
    const view = deps.getView()
    const snapshot = view.collaboration
    const member = currentMember(view)
    const workRow = (value: string, label: string, meta = '', tone?: 'run' | 'wait' | 'danger' | 'idle') => ({
      ...collaborationRow(value, label, meta, tone),
      group: '工作级',
    })
    const rows = [
      ...(snapshot?.collaboration ? graphRows(snapshot) : []),
      ...(snapshot?.collaboration ? memberRows(snapshot, view.sessionId) : []),
      ...(snapshot?.collaboration
        ? [
            workRow('whole', '回到主会话', '恢复入口草稿；输入只发给入口自己'),
            workRow('broadcast', '向所有成员补充', '共同要求送达相关成员'),
            workRow('constraints', '共同补充的带入情况'),
            workRow('default-model', '后续派生的默认模型', '三档直选，选定即生效'),
          ]
        : []),
    ]
    const preselected = selected ?? (member === undefined ? undefined : snapshot?.collaboration?.coordinatorId)
    deps.commit(
      openPicker(view, {
        source: 'collaboration',
        title: '整件工作 · 子会话',
        tabs: workTabs('collaboration'),
        rows,
        selected: Math.max(0, rows.findIndex((row) => row.value === preselected)),
        hint: `${snapshot?.collaboration ? '浏览列表不切输入 · Enter 进入子会话或执行操作' : '没有协作成员'}\nTab/Shift+Tab 切换 · ↑↓ 选择 · Enter 打开 · Esc 返回`,
      }),
    )
  }

  const appendCollaborationMessages = (snapshot: CollaborationView): void => {
    const view = deps.getView()
    if (snapshot.messages === undefined || currentMember({ collaboration: snapshot, sessionId: view.sessionId }) === undefined) {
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

  const openBackground = (selected?: string): void => {
    const view = deps.getView()
    deps.commit(openPicker(view, backgroundPicker(view.background, selected)))
  }

  const showBackgroundDetail = (selected?: string, detailTop?: number): void => {
    if (!backgroundAt) return
    const view = deps.getView()
    const picker = backgroundDetail(backgroundAt.command, view.background, backgroundAt.result)
    deps.commit(
      openPicker(view, {
        ...picker,
        selected: Math.max(0, picker.rows.findIndex((row) => row.value === selected)),
        ...(detailTop === undefined ? {} : { detailTop }),
      }),
    )
  }

  const switchPs = (): boolean => {
    const view = deps.getView()
    const currentRoute = activeOverlayRoute(view.dock)
    if (view.dock.kind !== 'picker' || (currentRoute !== 'background' && currentRoute !== 'collaboration')) return false
    const picker = view.dock.picker
    psPositions.set(currentRoute, { selected: picker.rows[picker.selected]?.value, detailTop: picker.detailTop })
    const nextRoute = currentRoute === 'background' ? 'collaboration' : 'background'
    const position = psPositions.get(nextRoute)
    if (nextRoute === 'background') openBackground(position?.selected)
    else openCollaboration(position?.selected)
    deps.send({ type: 'background.list' })
    if (nextRoute === 'collaboration') deps.send({ type: 'collaboration.read' })
    return true
  }

  const readCollaboration = (): void => {
    deps.enterLayer()
    openCollaboration()
    deps.send({ type: 'background.list' })
    deps.setCollaborationQuery({})
    deps.send({ type: 'collaboration.read' })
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

  const configureCollaboration = (): void => {
    deps.enterLayer()
    deps.targetCollaborationModel()
    deps.setWaiting(null)
  }

  const collaborationAction = (row: PickerRow): void => {
    const view = deps.getView()
    const snapshot = view.collaboration
    if (snapshot?.collaboration === undefined || view.dock.kind !== 'picker') return
    const member = snapshot.members.find((one) => one.agent.agentId === row.value)
    if (member !== undefined) {
      openSession(member.agent.sessionId, member.agent.name)
      return
    }
    if (row.value === 'whole') {
      openSession(
        snapshot.originSession,
        snapshot.members.find((one) => one.agent.agentId === snapshot.collaboration?.coordinatorId)?.agent.name ?? '整件工作',
      )
      return
    }
    if (row.value === 'default-model') {
      configureCollaboration()
      return
    }
    if (row.value === 'constraints') {
      openRecords(
        'constraints',
        '共同补充 · 带入不代表已遵守',
        snapshot.constraints.map((constraint, index) => ({
          kind: 'output',
          key: String(constraint.messageId),
          lines: [
            `共同补充 ${index + 1}`,
            ...constraint.states.map(
              (state) =>
                `${snapshot.members.find((one) => one.agent.agentId === state.agentId)?.agent.name ?? '成员'}：${state.state === 'included' ? '已带入后续请求' : '已接收 / 待带入'}`,
            ),
          ],
        })),
      )
    }
  }

  const selectBackgroundRow = (value: string): void => {
    const command = deps.getView().background?.commands.find((one) => backgroundKey(one) === value)
    if (command) {
      deps.enterLayer()
      backgroundAt = { command }
      showBackgroundDetail()
    }
  }

  const selectBackgroundDetailRow = (value: string): void => {
    if (!backgroundAt) return
    if (value === 'back') {
      deps.popLayer()
      return
    }
    if (value === 'copy') {
      const copying = deps.copyText?.(backgroundAt.command.outputPath) ?? Promise.reject(new Error('Clipboard unavailable'))
      void copying.then(
        () => {
          if (!deps.isDisposed()) deps.showToast('Copied output path', 'ok')
        },
        (error) => {
          if (!deps.isDisposed()) deps.showToast(`Copy failed: ${String(error)}`, 'danger')
        },
      )
      return
    }
    if (value === 'stop') {
      const { execution, session, id } = backgroundAt.command
      deps.send({ type: 'background.stop', target: { execution, session, id } })
    }
  }

  const syncBackgroundEvent = (data: BackgroundView): void => {
    const view = deps.getView()
    const picker = view.dock.kind === 'picker' ? view.dock.picker : undefined
    const route = activeOverlayRoute(view.dock)
    if (backgroundAt && data.result && backgroundKey(data.result.target) === backgroundKey(backgroundAt.command)) {
      backgroundAt.result = data.result
    }
    deps.commit({ ...view, background: data })
    if (route === 'background') openBackground(picker?.rows[picker.selected]?.value)
    else if (route === 'background-detail' && backgroundAt) {
      showBackgroundDetail(picker?.rows[picker.selected]?.value, picker?.detailTop)
    }
  }

  return {
    clearPositions: () => {
      psPositions.clear()
      backgroundAt = undefined
    },
    clearBackgroundAt: () => {
      backgroundAt = undefined
    },
    openSession,
    openCollaboration,
    appendCollaborationMessages,
    openBackground,
    showBackgroundDetail,
    switchPs,
    readCollaboration,
    openRecords,
    collaborationAction,
    selectBackgroundRow,
    selectBackgroundDetailRow,
    syncBackgroundEvent,
  }
}
