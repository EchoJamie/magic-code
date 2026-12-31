/**
 * 定时任务目录、收件箱变更与战报转正的本地客户端广播器。
 */

import type {
  EventDataOf,
  KernelEvent,
  ScheduleChangedAction,
  ScheduleInboxStatus,
  ScheduleRecord,
  ScheduleRunRecord,
  TurnOrigin,
} from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import type {
  ManagerClusterSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerNativeConfigSlice,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type SchedulerBroadcastContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'storeClosed'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'catalog'>>
import { normalizeScheduleWorkspace } from './scheduler-prompt.ts'
import type { SchedulerRuntimeState } from './scheduler-types.ts'

export type SchedulerBroadcaster = {
  readonly broadcastCatalog: (targetConn?: ClientConn, requestId?: string, note?: string, workspace?: string) => void
  readonly broadcastRuns: (
    targetConn?: ClientConn,
    query?: {
      readonly requestId?: string
      readonly scheduleId?: string
      readonly inboxStatus?: ScheduleInboxStatus
      readonly limit?: number
      readonly note?: string
    },
  ) => void
  readonly broadcastChanged: (
    action: ScheduleChangedAction,
    scheduleId: string,
    schedule?: ScheduleRecord,
    requestId?: string,
    note?: string,
  ) => void
  readonly broadcastInboxChanged: (run: ScheduleRunRecord, requestId?: string, note?: string) => void
  readonly broadcastPromotion: (run: ScheduleRunRecord) => void
  readonly promoteIfNeeded: (sessionId: string, origin?: TurnOrigin, local?: boolean) => boolean
}

export function createSchedulerBroadcaster(
  ctx: SchedulerBroadcastContext,
  state: SchedulerRuntimeState,
): SchedulerBroadcaster {
  const { now, store, connections } = ctx
  const { clients } = connections

  const sendToLocalClients = <K extends 'schedule.catalog' | 'schedule.runs' | 'schedule.changed' | 'schedule.inbox.changed'>(
    kind: K,
    data: EventDataOf[K],
    targetConn?: ClientConn,
  ): void => {
    const event = { id: 0, turn: null, at: now(), session: '', kind, data } as unknown as KernelEvent
    const frame = { t: 'ev' as const, gen: null, event }
    if (targetConn !== undefined) {
      if (!targetConn.link.closed) targetConn.link.send(frame)
      return
    }
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      conn.link.send(frame)
    }
  }

  function broadcastCatalog(targetConn?: ClientConn, requestId?: string, note?: string, workspace?: string): void {
    if (ctx.storeClosed) return
    const query = workspace === undefined ? undefined : { workspace: normalizeScheduleWorkspace(workspace) }
    sendToLocalClients('schedule.catalog', {
      ...(requestId === undefined ? {} : { requestId }),
      schedules: store.schedules.list(query),
      unreadCount: store.schedules.countUnread(),
      ...(note === undefined ? {} : { note }),
    }, targetConn)
  }

  function broadcastRuns(
    targetConn?: ClientConn,
    query?: {
      readonly requestId?: string
      readonly scheduleId?: string
      readonly inboxStatus?: ScheduleInboxStatus
      readonly limit?: number
      readonly note?: string
    },
  ): void {
    if (ctx.storeClosed) return
    const runs = store.schedules.listRuns({
      ...(query?.scheduleId === undefined ? {} : { scheduleId: query.scheduleId }),
      ...(query?.inboxStatus === undefined ? {} : { inboxStatus: query.inboxStatus }),
      ...(query?.limit === undefined ? {} : { limit: query.limit }),
    })
    sendToLocalClients('schedule.runs', {
      ...(query?.requestId === undefined ? {} : { requestId: query.requestId }),
      ...(query?.scheduleId === undefined ? {} : { scheduleId: query.scheduleId }),
      ...(query?.inboxStatus === undefined ? {} : { inboxStatus: query.inboxStatus }),
      runs,
      ...(query?.note === undefined ? {} : { note: query.note }),
    }, targetConn)
  }

  function broadcastChanged(
    action: ScheduleChangedAction,
    scheduleId: string,
    schedule?: ScheduleRecord,
    requestId?: string,
    note?: string,
  ): void {
    if (ctx.storeClosed) return
    state.revision++
    ctx.native.changed()
    sendToLocalClients('schedule.changed', {
      ...(requestId === undefined ? {} : { requestId }),
      action,
      scheduleId,
      ...(schedule === undefined ? {} : { schedule }),
      ...(note === undefined ? {} : { note }),
    })
  }

  function broadcastInboxChanged(run: ScheduleRunRecord, requestId?: string, note?: string): void {
    if (ctx.storeClosed) return
    state.revision++
    ctx.native.changed()
    sendToLocalClients('schedule.inbox.changed', {
      ...(requestId === undefined ? {} : { requestId }),
      run,
      unreadCount: store.schedules.countUnread(),
      ...(note === undefined ? {} : { note }),
    })
  }

  function broadcastPromotion(run: ScheduleRunRecord): void {
    broadcastInboxChanged(run)
    for (const conn of clients.values()) {
      if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
      void ctx.catalog(conn)
    }
  }

  function promoteIfNeeded(sessionId: string, origin?: TurnOrigin, local?: boolean): boolean {
    if (local === true) return false
    if (origin !== undefined && origin !== 'user') return false
    if (ctx.storeClosed) return false
    const result = store.schedules.promoteSessionRun(sessionId, now())
    if (!result.promoted || result.run === undefined) return false
    broadcastPromotion(result.run)
    return true
  }

  return {
    broadcastCatalog,
    broadcastRuns,
    broadcastChanged,
    broadcastInboxChanged,
    broadcastPromotion,
    promoteIfNeeded,
  }
}
