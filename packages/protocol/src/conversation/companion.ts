import type { PublicPreferences } from '../shared/preferences.ts'
import type { WorkspaceCandidate } from '../shared/cluster.ts'
import type { ModelChoice } from '../shared/model.ts'
import type { SettingsAction, SettingsSnapshot } from '../shared/settings.ts'
import type { ModelSwitchRequest, UserInput } from './control.ts'
import type { EventDataOf } from './events.ts'
import type { NativeRequest, NativeResponse } from './native.ts'
import type { RichBlock, RichEntry } from './rich.ts'
import type { ScheduleCommand, ScheduleRecord, ScheduleRunRecord } from './schedule.ts'

/** 节点未启用集群时没有公钥身份，缺省即连接本机。 */
export type CompanionLocation = { readonly nodeId?: string; readonly nodeName: string }
export type CompanionWorkspace = WorkspaceCandidate & CompanionLocation
export type CompanionSchedule = ScheduleRecord & CompanionLocation & {
  readonly recent?: readonly Pick<ScheduleRunRecord, 'id' | 'startedAt' | 'endedAt' | 'outcome' | 'inboxStatus'>[]
}
export type CompanionRunCursor = { readonly startedAt: number; readonly id: string; readonly nodeId?: string }
export type CompanionReport = ScheduleRunRecord & CompanionLocation & {
  readonly title: string
  readonly workspace: string
  readonly faulted?: boolean
}

export type ScheduleSummary = {
  readonly revision: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly faultedCount: number
  readonly latest?: CompanionReport
}

type Target = { readonly request: string; readonly nodeId?: string }
type WorkspaceQuery = { readonly workspace: string; readonly session?: string }
export type CompanionInput = Pick<UserInput, 'text' | 'annotations' | 'refs' | 'insert' | 'model'> & { readonly goal?: boolean }

export type CompanionSettings = Target & (
  | { readonly t: 'companion.settings.read' }
  | { readonly t: 'companion.settings.apply'; readonly action: SettingsAction; readonly stamp: string | null }
  | { readonly t: 'companion.settings.search'; readonly query: string }
)

export type CompanionRPC = CompanionSettings | (Target & (
  | { readonly t: 'companion.workspace.list' }
  | { readonly t: 'companion.schedule'; readonly command: ScheduleCommand; readonly after?: CompanionRunCursor }
  | { readonly t: 'companion.report'; readonly runId: string }
  | { readonly t: 'companion.history'; readonly session: string; readonly before?: number }
  | { readonly t: 'companion.session.submit'; readonly session: string; readonly input: CompanionInput }
  | { readonly t: 'companion.session.create'; readonly workspace: string; readonly input: CompanionInput }
  | ({ readonly t: 'companion.paths.list'; readonly query: string } & WorkspaceQuery)
  | ({ readonly t: 'companion.skills.list' } & WorkspaceQuery)
  | { readonly t: 'companion.model.list'; readonly session?: string }
  | { readonly t: 'companion.model.switch'; readonly session: string; readonly model: ModelSwitchRequest }
  | { readonly t: 'companion.compact'; readonly session: string }
  | { readonly t: 'companion.turn.interrupt'; readonly session: string }
))

export type CompanionResult = {
  readonly t: 'companion.result'
  readonly request: string
  readonly error?: string
  readonly note?: string
  readonly snapshot?: SettingsSnapshot
  readonly preferences?: PublicPreferences
  readonly preferencesStamp?: string | null
  readonly matches?: readonly unknown[]
  readonly workspaces?: readonly CompanionWorkspace[]
  readonly schedules?: readonly CompanionSchedule[]
  readonly runs?: readonly CompanionReport[]
  readonly nextRun?: CompanionRunCursor
  readonly report?: CompanionReport
  readonly reportBlocks?: readonly RichBlock[]
  readonly session?: string
  readonly rich?: readonly RichEntry[]
  readonly modelChoice?: ModelChoice
  readonly before?: number
  readonly paths?: EventDataOf['paths.catalog']
  readonly skills?: EventDataOf['skills.catalog']
  readonly models?: EventDataOf['model.catalog']
}

export type CompanionRequest = Exclude<NativeRequest, { t: 'native.history' }>
export type CompanionResponse = Exclude<NativeResponse, { t: 'native.history.result' }>
export type CompanionWire = CompanionRequest | CompanionResponse
