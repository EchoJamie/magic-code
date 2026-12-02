import type { PlanSnapshot } from '@magic/contracts'
import type { LogRow, ShellView } from '../view.ts'

export type ConversationSlice = {
  readonly settled: readonly LogRow[]
  readonly rows: readonly LogRow[]
  readonly plan: PlanSnapshot
  readonly planCollapsed: boolean
  readonly planTop: number
  readonly page: number
  readonly archived: boolean
}

export function selectConversationSlice(view: ShellView): ConversationSlice {
  return {
    settled: view.settled,
    rows: view.rows,
    plan: view.plan,
    planCollapsed: view.planCollapsed,
    planTop: view.planTop,
    page: view.page,
    archived: view.archived,
  }
}

export function conversationSliceEqual(a: ConversationSlice, b: ConversationSlice): boolean {
  return (
    a.settled === b.settled &&
    a.rows === b.rows &&
    a.plan === b.plan &&
    a.planCollapsed === b.planCollapsed &&
    a.planTop === b.planTop &&
    a.page === b.page &&
    a.archived === b.archived
  )
}
