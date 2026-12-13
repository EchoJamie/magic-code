import type {
  BackgroundView,
  CollaborationView,
  CompactState,
  GitStateEventData,
  GoalObject,
  RunRow,
  SessionId,
  SpinnerStyle,
  StatusLineConfig,
  WorkContextSnapshot,
} from '@magic/contracts'
import type { RoundTiming } from '../boards/conversation/round.ts'
import type { ShellStatus, ShellView, TargetStatusView } from '../view.ts'

export type StatusSlice = {
  readonly status: ShellStatus
  readonly statusLine: StatusLineConfig | undefined
  readonly sessionId: SessionId | null
  readonly workspace: string | null
  readonly gitState: GitStateEventData | null
  readonly goal: GoalObject | null | undefined
  readonly background: BackgroundView | undefined
  readonly collaboration: CollaborationView | undefined
  readonly round: RoundTiming | null
  readonly runs: readonly RunRow[]
  readonly compactions: readonly { session: SessionId; state: CompactState }[]
  readonly voice: ShellView['voice']
  /** 动效图标风格（2026-12-04）——`off` 即「无动效」。 */
  readonly spinnerStyle: SpinnerStyle
  readonly turnDuration: 'elapsed' | 'active'
  readonly targetContext: WorkContextSnapshot | undefined
  readonly targetStatus: TargetStatusView | null | undefined
}

export function selectStatusSlice(view: ShellView): StatusSlice {
  return {
    status: view.status,
    statusLine: view.statusLine,
    sessionId: view.sessionId,
    workspace: view.workspace,
    gitState: view.gitState,
    goal: view.goal,
    background: view.background,
    collaboration: view.collaboration,
    round: view.round,
    runs: view.runs,
    compactions: view.compactions,
    voice: view.voice,
    spinnerStyle: view.spinnerStyle,
    turnDuration: view.turnDuration,
    targetContext: view.targetContext,
    targetStatus: view.targetStatus,
  }
}

export function statusSliceEqual(a: StatusSlice, b: StatusSlice): boolean {
  return (
    a.status === b.status &&
    a.statusLine === b.statusLine &&
    a.sessionId === b.sessionId &&
    a.workspace === b.workspace &&
    a.gitState === b.gitState &&
    a.goal === b.goal &&
    a.background === b.background &&
    a.collaboration === b.collaboration &&
    a.round === b.round &&
    a.runs === b.runs &&
    a.compactions === b.compactions &&
    a.voice === b.voice &&
    a.spinnerStyle === b.spinnerStyle &&
    a.turnDuration === b.turnDuration &&
    a.targetContext === b.targetContext &&
    a.targetStatus === b.targetStatus
  )
}
