import { dirname } from 'node:path'
import type { RecordId, RunRow, SessionId, StopScope } from '@magic/protocol'
import { currentMember } from '../boards/conversation/work-graph.ts'
import { shellQuote } from '../shell-commands.ts'
import { EXIT, EXIT_ARM_MS, NONE, type ShellEffect, type StopReport } from '../shell-types.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import {
  appendReceipt,
  hasRunningTool,
  isTargetOffline,
  openPicker,
  stopReceiptOf,
  type Picker,
  type PickerRow,
  type ShellView,
  type ToastState,
} from '../view.ts'

const ACTIVE_RUN_STATES: ReadonlySet<RunRow['state']> = new Set(['running', 'waiting', 'stopping'])

const TASK_ROWS: readonly PickerRow[] = [
  {
    label: '停止当前工作',
    meta: '掐断所有运行（主会话与协作者）；留在 Magic',
    current: false,
    value: 'stop',
    oneLine: true,
  },
  { label: '转到后台', meta: '退出界面，任务继续运行', current: false, value: 'background', oneLine: true },
  { label: '停止并退出', meta: '停止当前工作并退出 Magic', current: false, value: 'stop-exit', oneLine: true },
]

export type TaskExitControllerDeps = {
  readonly magicBase: string
  readonly workspaceRoots?: readonly string[] | undefined
  readonly stop?: ((session: SessionId, scope: StopScope) => void) | undefined
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly nameOfSession: (session: SessionId) => string
}

type TaskMenuBinding = {
  readonly session: SessionId | null
  readonly taskEntry: RecordId | null
  readonly runStartedAt: number | null
  readonly asked: boolean
}

/** 任务运行态判定、Ctrl+C 退出确认钟、停止/转后台三选菜单及退出恢复命令控制器。 */
export function createTaskExitController(deps: TaskExitControllerDeps) {
  let exitWait: { readonly session: SessionId; readonly scope: StopScope } | null = null
  let waitsForSession: 'exit' | 'background' | StopScope | null = null
  let exitArmTimer: ReturnType<typeof setTimeout> | undefined
  let taskMenu: TaskMenuBinding | null = null

  const working = (view: ShellView = deps.getView()): boolean =>
    view.status.state === 'working' || view.status.state === 'retrying' || hasRunningTool(view)

  const runStateNow = (view: ShellView = deps.getView()): RunRow['state'] | undefined => {
    const id = view.sessionId
    if (id === null) return undefined
    return view.runs.find((one) => one.session === id)?.state
  }

  const inFlight = (view: ShellView = deps.getView()): boolean => {
    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (
      working(view) ||
      view.compactions.some((one) => one.session === view.sessionId && ['pending', 'running'].includes(one.state.state))
    ) {
      return true
    }
    const state = runStateNow(view)
    return state !== undefined && ACTIVE_RUN_STATES.has(state)
  }

  const workInFlight = (view: ShellView = deps.getView()): boolean => {
    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (inFlight(view)) return true
    const memberSessions = new Set(view.collaboration?.members.map((one) => one.member.sessionId) ?? [])
    return view.runs.some((one) => memberSessions.has(one.session) && ACTIVE_RUN_STATES.has(one.state))
  }

  const workExecuting = (view: ShellView = deps.getView()): boolean => {
    if (view.status.state === 'lost' || isTargetOffline(view)) return false
    if (working(view)) return true
    const id = view.sessionId
    const row = id === null ? undefined : view.runs.find((one) => one.session === id)
    if (row !== undefined && (row.background ?? 0) > 0) return true
    const memberSessions = new Set(view.collaboration?.members.map((one) => one.member.sessionId) ?? [])
    return view.runs.some((one) => memberSessions.has(one.session) && ACTIVE_RUN_STATES.has(one.state))
  }

  const heavyScope = (view: ShellView = deps.getView()): StopScope =>
    currentMember(view) === undefined ? 'collaboration' : 'worker'

  const stopExitClock = (): void => {
    if (exitArmTimer === undefined) return
    clearTimeout(exitArmTimer)
    exitArmTimer = undefined
  }

  const disarmExit = (): void => {
    stopExitClock()
    const view = deps.getView()
    if (view.exitArmed) deps.commit({ ...view, exitArmed: false })
  }

  const armExit = (): void => {
    stopExitClock()
    deps.commit({ ...deps.getView(), exitArmed: true })
    exitArmTimer = setTimeout(() => {
      exitArmTimer = undefined
      const latest = deps.getView()
      if (!latest.exitArmed) return
      deps.commit({ ...latest, exitArmed: false })
    }, EXIT_ARM_MS)
    exitArmTimer.unref?.()
  }

  const taskRowsOf = (view: ShellView): readonly PickerRow[] =>
    currentMember(view) === undefined
      ? TASK_ROWS
      : [
          {
            label: '停止该成员',
            meta: '停止该成员执行；其他成员与未合入 worktree 保留',
            current: false,
            value: 'stop',
            oneLine: true,
          },
          { label: '转到后台', meta: '退出界面，任务继续运行', current: false, value: 'background', oneLine: true },
          { label: '停止并退出', meta: '停止该成员并退出 Magic', current: false, value: 'stop-exit', oneLine: true },
        ]

  const taskPickerOf = (view: ShellView, asked: boolean, selected = 0): Picker => ({
    source: 'task',
    title: asked ? '当前任务正在等待你' : '当前任务仍在运行',
    rows: taskRowsOf(view),
    selected,
  })

  const openTaskMenu = (): void => {
    const view = deps.getView()
    if (isOverlayRoute(view.dock, 'task')) return

    const asked = false
    const row = view.runs.find((one) => one.session === view.sessionId)
    taskMenu = {
      session: view.sessionId,
      taskEntry: view.taskEntry,
      runStartedAt: row?.startedAt ?? null,
      asked,
    }
    deps.enterLayer()
    deps.commit(openPicker(deps.getView(), taskPickerOf(deps.getView(), asked)))
  }

  const closeTaskMenu = (): void => {
    taskMenu = null
    deps.popLayer()
  }

  const stillBound = (bound: TaskMenuBinding | null): boolean => {
    if (bound === null) return true
    const view = deps.getView()
    if (!workInFlight(view)) return false
    if (bound.session !== null && view.sessionId !== bound.session) return false
    if (bound.taskEntry !== null && view.taskEntry !== bound.taskEntry) return false
    const row = view.runs.find((one) => one.session === view.sessionId)
    if (row === undefined || bound.runStartedAt === null) return true
    return row.startedAt === bound.runStartedAt
  }

  const leaveForBackground = (): void => {
    deps.commit({ ...deps.getView(), leaving: true })
  }

  const stopForExit = (target: SessionId): void => {
    const scope = heavyScope()
    exitWait = { session: target, scope }
    deps.stop?.(target, scope)
  }

  const beginExit = (): ShellEffect => {
    const view = deps.getView()
    const target = view.sessionId
    if (deps.stop === undefined || isTargetOffline(view)) {
      deps.commit({ ...view, leaving: true })
      return NONE
    }
    if (target === null) {
      if (inFlight(view)) waitsForSession = 'exit'
      else deps.commit({ ...view, leaving: true })
      return NONE
    }
    stopForExit(target)
    return NONE
  }

  const taskAction = (value: string): ShellEffect => {
    const bound = taskMenu
    taskMenu = null
    const view = deps.getView()

    if (!stillBound(bound)) {
      closeTaskMenu()
      if ((value === 'stop-exit' || value === 'background') && isTargetOffline(deps.getView())) {
        deps.commit({ ...deps.getView(), leaving: true })
      }
      return NONE
    }

    if (value === 'stop') {
      closeTaskMenu()
      exitWait = null
      if (deps.stop === undefined) {
        deps.showToast('这个窗口没有连着运行管理——停不了', 'warn')
        return NONE
      }
      const latest = deps.getView()
      if (latest.sessionId === null) {
        waitsForSession = heavyScope(latest)
        return NONE
      }
      deps.stop(latest.sessionId, heavyScope(latest))
      return NONE
    }

    if (value === 'background') {
      if (view.sessionId === null) {
        waitsForSession = 'background'
        return NONE
      }
      leaveForBackground()
      return NONE
    }

    closeTaskMenu()
    return beginExit()
  }

  const exitOrInterrupt = (): ShellEffect => {
    const view = deps.getView()
    if (isOverlayRoute(view.dock, 'task')) {
      closeTaskMenu()
      return NONE
    }
    if (workInFlight(view)) {
      disarmExit()
      openTaskMenu()
      return NONE
    }
    if (!view.exitArmed) {
      armExit()
      return NONE
    }
    stopExitClock()
    return EXIT
  }

  const onExitCommand = (): ShellEffect => {
    if (workExecuting()) {
      openTaskMenu()
      return NONE
    }
    return EXIT
  }

  const stopCurrentRunOnEsc = (): void => {
    const view = deps.getView()
    if (isTargetOffline(view) || !inFlight(view)) return
    if (deps.stop === undefined) return
    if (view.sessionId === null) {
      waitsForSession = 'run'
      return
    }
    deps.stop(view.sessionId, 'run')
  }

  const onSessionState = (hasNote: boolean): void => {
    const view = deps.getView()
    if (waitsForSession === null || view.sessionId === null || hasNote) return
    const pending = waitsForSession
    waitsForSession = null
    if (pending === 'exit') stopForExit(view.sessionId)
    else if (pending === 'background') leaveForBackground()
    else deps.stop?.(view.sessionId, pending)
  }

  const onTurnEndWithoutSession = (): void => {
    const view = deps.getView()
    if (waitsForSession === null || view.sessionId !== null) return
    const pending = waitsForSession
    waitsForSession = null
    if (pending === 'exit' || pending === 'background') {
      deps.commit({ ...view, leaving: true })
    }
  }

  const onStoppedReport = (report: StopReport): void => {
    const view = deps.getView()
    const sub = currentMember(view)
    const title =
      report.scope === 'worker' && sub !== undefined && report.session === view.sessionId
        ? `@${sub.member.name}${sub.member.role ? ` (${sub.member.role})` : ''}`
        : report.scope === 'collaboration' && view.collaboration !== undefined && report.session === view.sessionId
          ? `${deps.nameOfSession(report.session)} · 整件工作（入口与全部协作者）`
          : deps.nameOfSession(report.session)
    const said = stopReceiptOf({
      title,
      scope: report.scope,
      phase: report.phase,
      note: report.note,
    })
    const next = said === null ? view : appendReceipt(view, said)

    const matchesExit =
      exitWait !== null &&
      report.session === exitWait.session &&
      report.scope === exitWait.scope
    const go = matchesExit && report.phase === 'done'

    if (matchesExit && (report.phase === 'done' || report.phase === 'unconfirmed')) {
      exitWait = null
    }
    deps.commit(go ? { ...next, leaving: true } : next)
  }

  const resumeCommandOf = (session: SessionId): string => {
    const view = deps.getView()
    const instance = `MAGIC_HOME=${shellQuote(dirname(deps.magicBase))} `
    if (view.targetContext?.origin.isRemote === true) {
      const nodeId = view.targetContext.origin.nodeId
      const nodeFlag = nodeId === undefined ? '' : `--node ${shellQuote(nodeId)} `
      return `${instance}magic ${nodeFlag}resume ${shellQuote(session)}`
    }
    const workspace =
      view.catalog.find((one) => one.id === session)?.workspace?.[0] ??
      view.targetContext?.workspace?.[0] ??
      deps.workspaceRoots?.[0]
    const cwd = workspace === undefined ? '' : `cd -- ${shellQuote(workspace)} && `
    return `${cwd}${instance}magic resume ${shellQuote(session)}`
  }

  const exitNote = (): string | null => {
    const view = deps.getView()
    if (view.sessionId === null || view.archived) return null
    const target = currentMember(view) === undefined ? view.sessionId : view.collaboration!.originSession
    return `恢复此会话：\n${resumeCommandOf(target)}`
  }

  return {
    inFlight,
    workExecuting,
    armExit,
    disarmExit,
    stopExitClock,
    exitOrInterrupt,
    openTaskMenu,
    closeTaskMenu,
    taskAction,
    onExitCommand,
    stopCurrentRunOnEsc,
    onSessionState,
    onTurnEndWithoutSession,
    onStoppedReport,
    exitNote,
    takeExitWait: (): boolean => {
      const waiting = exitWait !== null
      exitWait = null
      return waiting
    },
    clearSessionWait: (): void => {
      waitsForSession = null
    },
    clearForOffline: (): boolean => {
      const wasWaitingExit = exitWait !== null || waitsForSession === 'exit' || waitsForSession === 'background'
      exitWait = null
      waitsForSession = null
      return wasWaitingExit
    },
    resetForTargetSwitch: (): void => {
      exitWait = null
      waitsForSession = null
      taskMenu = null
    },
    dispose: (): void => {
      stopExitClock()
    },
  }
}
