import type { EventDataOf, KernelEvent, SessionId } from '@magic/protocol'
import type { Executor } from './executor-control.ts'

/** 流式微批合并窗（毫秒）：高频 token 在此时间窗内合并为一帧，避免击穿控制面。 */
export const BTW_STREAM_FLUSH_MS = 24
/** 达到该字符数时不等定时器立即冲刷（约 16~24 KiB UTF-8）。 */
export const BTW_EAGER_FLUSH_CHARS = 8_192
/** 单帧 `btw.state.delta` 最大 UTF-16 码元上限（严格保证 UTF-8 字节 <= 32 KiB）。 */
export const BTW_MAX_CHUNK_CHARS = 8_192
/** 单会话跨连接允许并存的最大旁路分叉数（与 `SideForkManager` 容量严格对齐）。 */
export const MAX_BTW_FORKS_PER_SESSION = 2
/** 旁路分叉已提交至少一轮后的空闲存活上限（毫秒，与 `SideForkManager` 严格对齐）。 */
export const BTW_FORK_IDLE_TTL_MS = 15 * 60_000

/** 按 UTF-16 码元上限切分长文本，确保绝不从代理对（Emoji / 扩展汉字）中间劈开。 */
export function splitBtwDelta(text: string, maxChars = BTW_MAX_CHUNK_CHARS): readonly string[] {
  if (text === '') return []
  if (text.length <= maxChars) return [text]
  const limit = Math.max(2, maxChars)
  const chunks: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    let end = Math.min(cursor + limit, text.length)
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff && end - cursor > 1) {
        end -= 1
      }
    }
    chunks.push(text.slice(cursor, end))
    cursor = end
  }
  return chunks
}

/**
 * 执行者侧流式微批发送器：`24ms` 节流 + `<= 32 KiB` 码点安全切分，
 * 并在任何非 `streaming` 状态帧（如 `completed` / `cancelled` / `failed`）之前强制保序冲刷缓冲。
 */
export function createBtwStreamSender(input: {
  readonly forkId: string
  readonly requestId: string
  readonly emit: (payload: EventDataOf['btw.state']) => void
  readonly flushMs?: number | undefined
}): {
  readonly onState: (payload: EventDataOf['btw.state']) => void
  readonly flush: () => void
} {
  const flushMs = input.flushMs ?? BTW_STREAM_FLUSH_MS
  let pendingDelta = ''
  let latestModel: string | undefined
  let latestProvider: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function flush(): void {
    clearTimer()
    if (pendingDelta === '') return
    const buffered = pendingDelta
    pendingDelta = ''
    const identity = {
      ...(latestModel === undefined ? {} : { model: latestModel }),
      ...(latestProvider === undefined ? {} : { provider: latestProvider }),
    }
    for (const chunk of splitBtwDelta(buffered)) {
      input.emit({
        forkId: input.forkId,
        requestId: input.requestId,
        state: 'streaming',
        delta: chunk,
        ...identity,
      })
    }
  }

  return {
    onState(payload) {
      if (payload.model !== undefined) latestModel = payload.model
      if (payload.provider !== undefined) latestProvider = payload.provider
      if (payload.state === 'streaming') {
        if (payload.delta === undefined || payload.delta === '') return
        pendingDelta += payload.delta
        if (pendingDelta.length >= BTW_EAGER_FLUSH_CHARS || flushMs <= 0) {
          flush()
        } else if (timer === undefined) {
          timer = setTimeout(flush, flushMs)
          timer.unref?.()
        }
        return
      }
      flush()
      input.emit(payload)
    },
    flush,
  }
}

export type ActiveBtwRoute = {
  readonly forkId: string
  readonly connId: number
  readonly session: SessionId
  executor: Executor
  activeRequestId: string | undefined
  hasStreamedToken: boolean
  hasCommittedTurn: boolean
  lastActiveAt: number
  idleTimer?: ReturnType<typeof setTimeout> | undefined
}

type PendingBtwWake = {
  readonly token: number
  readonly forkId: string
  readonly connId: number
  readonly session: SessionId
  readonly requestId: string
}

export type BtwController = ReturnType<typeof createBtwController>

/**
 * Manager 侧连接级 `/btw` 路由控制器：
 * - 单连接最多持有 1 个活跃 `forkId`（开新视窗自动关闭旧视窗），单会话最多 2 个活跃 `forkId`；
 * - 跟踪冷会话唤醒的异步空窗（`pendingWakes`），防止 `await memoryWorkspace` 期间的 `btw.close`/`btw.cancel`/断连落空；
 * - `btw.state` 严格定向投递给发起该 `forkId` 的客户端连接，绝不跨终端串屏；
 * - 断连、切目标、会话（或协作主会话）归档或执行者退场时幂等清理并通知在途客户端。
 */
export function createBtwController(input: {
  readonly now: () => number
  readonly sendToClient: (connId: number, event: Extract<KernelEvent, { kind: 'btw.state' }>) => void
  readonly closeOnExecutor: (executor: Executor, session: SessionId, forkId: string) => void
  readonly workRoot?: ((session: SessionId) => SessionId) | undefined
  readonly idleTtlMs?: number | undefined
}) {
  const forksById = new Map<string, ActiveBtwRoute>()
  const forkIdByConn = new Map<number, string>()
  const pendingWakes = new Map<string, PendingBtwWake>()
  const idleTtlMs = input.idleTtlMs ?? BTW_FORK_IDLE_TTL_MS
  let nextWakeToken = 1

  function clearRouteIdleTimer(route: ActiveBtwRoute): void {
    if (route.idleTimer !== undefined) {
      clearTimeout(route.idleTimer)
      route.idleTimer = undefined
    }
  }

  function armRouteIdleTimer(route: ActiveBtwRoute): void {
    clearRouteIdleTimer(route)
    if (idleTtlMs <= 0 || !Number.isFinite(idleTtlMs)) return
    route.idleTimer = setTimeout(() => {
      route.idleTimer = undefined
      if (forksById.get(route.forkId) !== route || route.activeRequestId !== undefined) return
      forksById.delete(route.forkId)
      if (forkIdByConn.get(route.connId) === route.forkId) {
        forkIdByConn.delete(route.connId)
      }
      input.closeOnExecutor(route.executor, route.session, route.forkId)
      input.sendToClient(
        route.connId,
        makeEvent(route.session, {
          forkId: route.forkId,
          requestId: '',
          state: 'failed',
          forkTerminated: true,
          reason: '旁路快问长时间无操作，视窗上下文已自动回收',
        }),
      )
    }, idleTtlMs)
    route.idleTimer.unref?.()
  }

  function matchesSessionOrRoot(routeSession: SessionId, targetSession: SessionId): boolean {
    if (routeSession === targetSession) return true
    if (input.workRoot !== undefined && input.workRoot(routeSession) === targetSession) return true
    return false
  }

  function makeEvent(session: SessionId, data: EventDataOf['btw.state']): Extract<KernelEvent, { kind: 'btw.state' }> {
    return {
      id: 0,
      turn: null,
      at: input.now(),
      session,
      kind: 'btw.state',
      data,
    }
  }

  function closeFork(forkId: string, connId?: number): boolean {
    const wake = pendingWakes.get(forkId)
    if (wake !== undefined && (connId === undefined || wake.connId === connId)) {
      pendingWakes.delete(forkId)
    }
    const existing = forksById.get(forkId)
    if (existing === undefined) return wake !== undefined
    if (connId !== undefined && existing.connId !== connId) return false
    clearRouteIdleTimer(existing)
    forksById.delete(forkId)
    if (forkIdByConn.get(existing.connId) === forkId) {
      forkIdByConn.delete(existing.connId)
    }
    input.closeOnExecutor(existing.executor, existing.session, forkId)
    return true
  }

  function cancelSameConnPendingWakes(connId: number, activeForkId: string): void {
    for (const [fid, wake] of [...pendingWakes.entries()]) {
      if (wake.connId !== connId) continue
      pendingWakes.delete(fid)
      input.sendToClient(
        wake.connId,
        makeEvent(wake.session, {
          forkId: fid,
          requestId: wake.requestId,
          state: 'failed',
          beforeFirstToken: true,
          ...(fid === activeForkId ? {} : { forkTerminated: true }),
          reason: '当前连接已发起新的旁路提问，原排队请求已取消',
        }),
      )
    }
  }

  return {
    beginPendingWake(params: {
      readonly forkId: string
      readonly connId: number
      readonly session: SessionId
      readonly requestId: string
    }): { readonly ok: true; readonly token: number } | { readonly ok: false; readonly reason: string } {
      const existingFork = forksById.get(params.forkId)
      if (existingFork !== undefined && existingFork.connId !== params.connId) {
        return { ok: false, reason: '旁路视窗标识冲突，请重新打开 /btw' }
      }
      const existingWake = pendingWakes.get(params.forkId)
      if (existingWake !== undefined && existingWake.connId !== params.connId) {
        return { ok: false, reason: '旁路视窗标识冲突，请重新打开 /btw' }
      }
      if (existingFork !== undefined && existingFork.activeRequestId !== undefined) {
        return { ok: false, reason: '当前旁路视窗上一轮回答仍在生成中，请先按 Esc 停止后再追问' }
      }
      if (existingWake !== undefined && existingWake.requestId === params.requestId) {
        return { ok: false, reason: '相同的旁路请求正在排队中，请勿重复提交' }
      }
      cancelSameConnPendingWakes(params.connId, params.forkId)
      const token = nextWakeToken++
      pendingWakes.set(params.forkId, { token, ...params })
      return { ok: true, token }
    },

    consumePendingWake(forkId: string, token: number): boolean {
      const wake = pendingWakes.get(forkId)
      if (wake === undefined || wake.token !== token) return false
      pendingWakes.delete(forkId)
      return true
    },

    cancelPendingWake(connId: number, forkId: string, requestId?: string): boolean {
      const wake = pendingWakes.get(forkId)
      if (wake === undefined || wake.connId !== connId) return false
      if (requestId !== undefined && wake.requestId !== requestId) return false
      pendingWakes.delete(forkId)
      input.sendToClient(
        connId,
        makeEvent(wake.session, {
          forkId,
          requestId: wake.requestId,
          state: 'cancelled',
          beforeFirstToken: true,
        }),
      )
      return true
    },

    bindFork(params: {
      readonly forkId: string
      readonly connId: number
      readonly session: SessionId
      readonly executor: Executor
      readonly requestId: string
    }): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
      const pending = pendingWakes.get(params.forkId)
      if (pending !== undefined && pending.connId !== params.connId) {
        return { ok: false, reason: '旁路视窗标识冲突，请重新打开 /btw' }
      }
      if (pending !== undefined && pending.requestId === params.requestId) {
        return { ok: false, reason: '相同的旁路请求正在排队中，请勿重复提交' }
      }
      const occupied = forksById.get(params.forkId)
      if (occupied !== undefined && occupied.connId !== params.connId) {
        return { ok: false, reason: '旁路视窗标识冲突，请重新打开 /btw' }
      }
      if (occupied !== undefined && occupied.activeRequestId !== undefined) {
        return { ok: false, reason: '当前旁路视窗上一轮回答仍在生成中，请先按 Esc 停止后再追问' }
      }

      const prevForkId = forkIdByConn.get(params.connId)
      const replacingPrev = prevForkId !== undefined && prevForkId !== params.forkId

      let idleVictim: ActiveBtwRoute | undefined
      if (occupied === undefined || occupied.session !== params.session) {
        const sameSessionRoutes = [...forksById.values()].filter(
          (route) =>
            route.session === params.session &&
            route.forkId !== params.forkId &&
            !(replacingPrev && route.forkId === prevForkId),
        )
        if (sameSessionRoutes.length >= MAX_BTW_FORKS_PER_SESSION) {
          for (const route of sameSessionRoutes) {
            if (route.activeRequestId !== undefined) continue
            if (idleVictim === undefined || route.lastActiveAt < idleVictim.lastActiveAt) {
              idleVictim = route
            }
          }
          if (idleVictim === undefined) {
            return {
              ok: false,
              reason: `当前会话已有 ${MAX_BTW_FORKS_PER_SESSION} 个终端正在并行生成旁路快问，请稍后再试`,
            }
          }
        }
      }

      cancelSameConnPendingWakes(params.connId, params.forkId)

      if (idleVictim !== undefined) {
        closeFork(idleVictim.forkId)
        input.sendToClient(
          idleVictim.connId,
          makeEvent(idleVictim.session, {
            forkId: idleVictim.forkId,
            requestId: '',
            state: 'failed',
            forkTerminated: true,
            reason: '同一会话打开了新的旁路视窗，当前空闲视窗已被回收（请重新打开 /btw）',
          }),
        )
      }

      if (replacingPrev && prevForkId !== undefined) {
        const replaced = forksById.get(prevForkId)
        closeFork(prevForkId)
        if (replaced !== undefined) {
          input.sendToClient(
            replaced.connId,
            makeEvent(replaced.session, {
              forkId: replaced.forkId,
              requestId: replaced.activeRequestId ?? '',
              state: 'failed',
              forkTerminated: true,
              ...(replaced.activeRequestId === undefined ? {} : { beforeFirstToken: !replaced.hasStreamedToken }),
              reason: '当前连接已打开新的旁路视窗，旧视窗上下文已回收',
            }),
          )
        }
      }

      const nowAt = input.now()
      if (occupied !== undefined) {
        clearRouteIdleTimer(occupied)
        const switchedContext = occupied.session !== params.session || occupied.executor !== params.executor
        if (switchedContext) {
          input.closeOnExecutor(occupied.executor, occupied.session, occupied.forkId)
          if (occupied.session !== params.session) {
            input.sendToClient(
              occupied.connId,
              makeEvent(occupied.session, {
                forkId: occupied.forkId,
                requestId: '',
                state: 'failed',
                forkTerminated: true,
                reason: '当前旁路视窗已切换至新会话，旧会话分支已回收',
              }),
            )
          }
        }
        const next: ActiveBtwRoute = {
          forkId: params.forkId,
          connId: params.connId,
          session: params.session,
          executor: params.executor,
          activeRequestId: params.requestId,
          hasStreamedToken: false,
          hasCommittedTurn: switchedContext ? false : occupied.hasCommittedTurn,
          lastActiveAt: nowAt,
        }
        forksById.set(params.forkId, next)
        forkIdByConn.set(params.connId, params.forkId)
        return { ok: true }
      }

      forksById.set(params.forkId, {
        forkId: params.forkId,
        connId: params.connId,
        session: params.session,
        executor: params.executor,
        activeRequestId: params.requestId,
        hasStreamedToken: false,
        hasCommittedTurn: false,
        lastActiveAt: nowAt,
      })
      forkIdByConn.set(params.connId, params.forkId)
      return { ok: true }
    },

    getForConn(connId: number, forkId: string): ActiveBtwRoute | undefined {
      const route = forksById.get(forkId)
      return route !== undefined && route.connId === connId ? route : undefined
    },

    deliverState(executor: Executor, payload: EventDataOf['btw.state']): void {
      const route = forksById.get(payload.forkId)
      if (route === undefined || route.executor !== executor) return
      route.lastActiveAt = input.now()
      if (payload.state === 'streaming' && payload.delta !== undefined && payload.delta !== '') {
        if (route.activeRequestId === payload.requestId && payload.delta.trim() !== '') {
          route.hasStreamedToken = true
        }
      } else if (
        payload.state === 'completed' ||
        payload.state === 'cancelled' ||
        payload.state === 'failed'
      ) {
        if (route.activeRequestId === payload.requestId) {
          if (
            payload.state === 'completed' ||
            (payload.beforeFirstToken !== true && route.hasStreamedToken)
          ) {
            route.hasCommittedTurn = true
          }
          route.activeRequestId = undefined
          route.hasStreamedToken = false
        }
      }
      const droppedUncommittedFirstTurn =
        (payload.state === 'failed' || payload.state === 'cancelled') &&
        payload.beforeFirstToken === true &&
        !route.hasCommittedTurn &&
        route.activeRequestId === undefined
      if (
        payload.forkTerminated === true ||
        (payload.requestId === '' && payload.state === 'failed') ||
        droppedUncommittedFirstTurn
      ) {
        clearRouteIdleTimer(route)
        forksById.delete(payload.forkId)
        if (forkIdByConn.get(route.connId) === payload.forkId) {
          forkIdByConn.delete(route.connId)
        }
      } else if (route.activeRequestId === undefined) {
        armRouteIdleTimer(route)
      }
      input.sendToClient(route.connId, makeEvent(route.session, payload))
    },

    closeFork,

    forkSessionOfConn(connId: number): SessionId | undefined {
      const forkId = forkIdByConn.get(connId)
      if (forkId !== undefined) {
        const route = forksById.get(forkId)
        if (route !== undefined) return route.session
      }
      for (const wake of pendingWakes.values()) {
        if (wake.connId === connId) return wake.session
      }
      return undefined
    },

    dropConn(connId: number): void {
      for (const [fid, wake] of [...pendingWakes.entries()]) {
        if (wake.connId === connId) pendingWakes.delete(fid)
      }
      const forkId = forkIdByConn.get(connId)
      if (forkId !== undefined) {
        closeFork(forkId)
      }
    },

    dropSession(session: SessionId, reason: string): void {
      for (const [fid, wake] of [...pendingWakes.entries()]) {
        if (matchesSessionOrRoot(wake.session, session)) {
          pendingWakes.delete(fid)
          input.sendToClient(
            wake.connId,
            makeEvent(wake.session, {
              forkId: fid,
              requestId: wake.requestId,
              state: 'failed',
              forkTerminated: true,
              beforeFirstToken: true,
              reason,
            }),
          )
        }
      }
      for (const [forkId, route] of [...forksById.entries()]) {
        if (!matchesSessionOrRoot(route.session, session)) continue
        clearRouteIdleTimer(route)
        forksById.delete(forkId)
        if (forkIdByConn.get(route.connId) === forkId) {
          forkIdByConn.delete(route.connId)
        }
        input.closeOnExecutor(route.executor, route.session, forkId)
        input.sendToClient(
          route.connId,
          makeEvent(route.session, {
            forkId,
            requestId: route.activeRequestId ?? '',
            state: 'failed',
            forkTerminated: true,
            ...(route.activeRequestId === undefined ? {} : { beforeFirstToken: !route.hasStreamedToken }),
            reason,
          }),
        )
      }
    },

    executorRetired(executor: Executor, reason: string): void {
      for (const [forkId, route] of [...forksById.entries()]) {
        if (route.executor !== executor) continue
        clearRouteIdleTimer(route)
        forksById.delete(forkId)
        if (forkIdByConn.get(route.connId) === forkId) {
          forkIdByConn.delete(route.connId)
        }
        input.sendToClient(
          route.connId,
          makeEvent(route.session, {
            forkId,
            requestId: route.activeRequestId ?? '',
            state: 'failed',
            forkTerminated: true,
            ...(route.activeRequestId === undefined ? {} : { beforeFirstToken: !route.hasStreamedToken }),
            reason: `会话执行进程已停止（${reason}）`,
          }),
        )
      }
    },

    hasActiveForks(executor: Executor): boolean {
      for (const route of forksById.values()) {
        if (route.executor === executor) return true
      }
      return false
    },

    closeAll(): void {
      pendingWakes.clear()
      for (const forkId of [...forksById.keys()]) {
        closeFork(forkId)
      }
    },
  }
}
