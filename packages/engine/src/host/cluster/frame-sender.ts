/**
 * 集群连接的优先级分队列、背压容量等待与慢消费者宽限断开控制器。
 */

import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_MAX_SEND_BACKLOG_BYTES,
  type ClusterWireMessage,
} from '@magic/protocol'
import type { ClusterLogFn, ClusterSendPriority } from './types.ts'

export type FrameSender = {
  send(wireMsg: ClusterWireMessage, priority?: ClusterSendPriority): boolean
  waitCapacity(neededBytes: number, priority?: ClusterSendPriority, timeoutMs?: number): Promise<boolean>
  drain(): void
  clear(): void
}

export type FrameSenderParams = {
  readonly direction: 'outbound' | 'inbound'
  readonly bufferedBytes: () => number
  readonly write: (payload: string) => boolean
  readonly close: (code: number, reason: string) => void
  readonly isClosed: () => boolean
  readonly now: () => number
  readonly slowConsumerGraceMs: number
  readonly log: ClusterLogFn
  readonly schedulePoll?: boolean
}

export function isHighPriorityMessage(wireMsg: ClusterWireMessage): boolean {
  switch (wireMsg.t) {
    case 'ping':
    case 'pong':
    case 'error':
    case 'summary':
    case 'rpc.res':
    case 'stream.opened':
      return true
    case 'stream.frame': {
      const innerT = wireMsg.payload['t']
      return innerT === 'stop' || innerT === 'stop.confirm' || innerT === 'question.answer'
    }
    default:
      return false
  }
}

export function createFrameSender(params: FrameSenderParams): FrameSender {
  type QueuedFrame = { readonly payload: string; readonly bytes: number; readonly high: boolean }
  type DrainWaiter = {
    readonly neededBytes: number
    readonly high: boolean
    readonly resolve: (ok: boolean) => void
    readonly timer: ReturnType<typeof setTimeout>
  }

  const { now, slowConsumerGraceMs, log } = params
  const highQueue: QueuedFrame[] = []
  const normalQueue: QueuedFrame[] = []
  const drainWaiters: DrainWaiter[] = []
  let queuedBytes = 0
  let inBacklog = false
  let backlogWarned = false
  let lastProgressAt = now()
  let lastBuffered = 0
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined

  const limitFor = (high: boolean): number =>
    high ? CLUSTER_MAX_SEND_BACKLOG_BYTES + 262_144 : CLUSTER_MAX_SEND_BACKLOG_BYTES

  const clearTimers = (): void => {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  const clear = (): void => {
    highQueue.length = 0
    normalQueue.length = 0
    queuedBytes = 0
    inBacklog = false
    backlogWarned = false
    lastBuffered = 0
    clearTimers()
    for (const waiter of drainWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(false)
    }
  }

  const totalBacklog = (): number => queuedBytes + params.bufferedBytes()

  const notifyDrainWaiters = (): void => {
    if (drainWaiters.length === 0) return
    const current = totalBacklog()
    for (let i = drainWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = drainWaiters[i]!
      if (current + waiter.neededBytes <= limitFor(waiter.high)) {
        drainWaiters.splice(i, 1)
        clearTimeout(waiter.timer)
        waiter.resolve(true)
      }
    }
  }

  const armGrace = (): void => {
    if (params.isClosed()) {
      clear()
      return
    }
    if (totalBacklog() === 0) {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer)
        graceTimer = undefined
      }
      inBacklog = false
      backlogWarned = false
      lastBuffered = 0
      return
    }
    const buffered = params.bufferedBytes()
    if (buffered < lastBuffered) lastProgressAt = now()
    lastBuffered = buffered
    if (!inBacklog) {
      inBacklog = true
      lastProgressAt = now()
    }
    if (graceTimer !== undefined) return
    const checkMs = Math.max(20, Math.min(500, Math.floor(slowConsumerGraceMs / 4)))
    graceTimer = setTimeout(() => {
      graceTimer = undefined
      if (params.isClosed()) {
        clear()
        return
      }
      pump()
      if (params.isClosed()) {
        clear()
        return
      }
      const currentBuffered = params.bufferedBytes()
      if (currentBuffered < lastBuffered) lastProgressAt = now()
      lastBuffered = currentBuffered
      if (totalBacklog() === 0) {
        inBacklog = false
        backlogWarned = false
        return
      }
      if (now() - lastProgressAt >= slowConsumerGraceMs) {
        log('warn', `cluster.${params.direction}.slow_consumer`, {
          queuedBytes,
          buffered: currentBuffered,
          graceMs: slowConsumerGraceMs,
        })
        params.close(1001, 'slow-consumer')
        clear()
        return
      }
      armGrace()
    }, checkMs)
    graceTimer.unref?.()
  }

  const armPoll = (): void => {
    if (params.isClosed()) {
      clear()
      return
    }
    if (
      drainWaiters.length === 0 &&
      (!params.schedulePoll || (highQueue.length === 0 && normalQueue.length === 0))
    ) {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer)
        pollTimer = undefined
      }
      return
    }
    if (pollTimer !== undefined) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      if (params.isClosed()) {
        clear()
        return
      }
      pump()
    }, 10)
    pollTimer.unref?.()
  }

  const pump = (): void => {
    if (params.isClosed()) {
      clear()
      return
    }
    while (!params.isClosed() && (highQueue.length > 0 || normalQueue.length > 0)) {
      const buffered = params.bufferedBytes()
      if (highQueue.length === 0 && buffered >= CLUSTER_MAX_SEND_BACKLOG_BYTES) break
      if (highQueue.length > 0 && buffered >= CLUSTER_MAX_SEND_BACKLOG_BYTES + 262_144) break
      const next = highQueue.length > 0 ? highQueue.shift()! : normalQueue.shift()!
      queuedBytes -= next.bytes
      if (!params.write(next.payload)) {
        if (params.isClosed()) {
          clear()
          return
        }
        // 还原未写出项（队列顺序保持）并在对端写失败时按断连处理
        if (next.high) highQueue.unshift(next)
        else normalQueue.unshift(next)
        queuedBytes += next.bytes
        break
      }
      lastProgressAt = now()
    }
    if (params.isClosed()) {
      clear()
      return
    }
    notifyDrainWaiters()
    armGrace()
    armPoll()
  }

  return {
    send(wireMsg: ClusterWireMessage, priority?: ClusterSendPriority): boolean {
      if (params.isClosed()) {
        clear()
        return false
      }
      const payload = JSON.stringify(wireMsg)
      const bytes = Buffer.byteLength(payload, 'utf8')
      if (bytes > CLUSTER_BUSINESS_MAX_FRAME_BYTES) {
        log('warn', `cluster.${params.direction}.frame_too_large`, { bytes, type: wireMsg.t })
        return false
      }
      const high = priority === 'high' || (priority !== 'normal' && isHighPriorityMessage(wireMsg))
      const limit = limitFor(high)
      if (totalBacklog() + bytes > limit) {
        if (!backlogWarned) {
          backlogWarned = true
          log('warn', `cluster.${params.direction}.backlog_saturated`, {
            buffered: params.bufferedBytes(),
            queuedBytes,
            bytes,
            limit,
          })
        }
        armGrace()
        return false
      }
      if (high) highQueue.push({ payload, bytes, high: true })
      else normalQueue.push({ payload, bytes, high: false })
      queuedBytes += bytes
      pump()
      return !params.isClosed()
    },

    waitCapacity(
      neededBytes: number,
      priority?: ClusterSendPriority,
      timeoutMs = slowConsumerGraceMs,
    ): Promise<boolean> {
      if (params.isClosed()) {
        clear()
        return Promise.resolve(false)
      }
      const high = priority === 'high'
      const limit = limitFor(high)
      if (neededBytes > limit) return Promise.resolve(false)
      if (totalBacklog() + neededBytes <= limit) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        const waiter: DrainWaiter = {
          neededBytes,
          high,
          resolve,
          timer: setTimeout(() => {
            const idx = drainWaiters.indexOf(waiter)
            if (idx >= 0) drainWaiters.splice(idx, 1)
            resolve(false)
          }, timeoutMs),
        }
        waiter.timer.unref?.()
        drainWaiters.push(waiter)
        armGrace()
        armPoll()
      })
    },

    drain(): void {
      if (params.isClosed()) {
        clear()
        return
      }
      pump()
    },

    clear,
  }
}
