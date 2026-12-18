import type { Socket } from 'bun'
import {
  CONTROL_BACKLOG_CHECK_MS,
  CONTROL_BACKLOG_GRACE_MS,
  WIRE_IMAGE_MESSAGE_BUDGET_BYTES,
  WIRE_MESSAGE_BUDGET_BYTES,
  WIRE_RECEIVE_HARD_CAP_BYTES,
  WIRE_SEND_BACKLOG_BYTES,
  frameKindOf,
  messageBudgetOf,
  wireOf,
  type Wire,
} from '@magic/protocol'

export type {
  ClientToManager,
  ManagerToClient,
  McpProbeRow,
  NativeRequest,
  NativeResponse,
  Wire,
} from '@magic/protocol'

/** 双向 NDJSON 控制连接。 */
export type Link<In extends Wire = Wire> = {
  send(message: Wire): boolean
  onMessage(listener: (message: In) => void): void
  onClose(listener: (error?: Error) => void): void
  close(): void
  readonly closed: boolean
}

export type LinkHooks = {
  readonly fault?: (event: string, data: Record<string, unknown>) => void
  readonly closed?: (detail: { readonly by: 'local' | 'peer'; readonly reason?: string }) => void
}

const LINKS = new WeakMap<Socket<unknown>, Link>()
const EMPTY_BYTES = new Uint8Array(0)

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length)
  out.set(left, 0)
  out.set(right, left.length)
  return out
}

type LinkSlot = {
  chunk?: (bytes: Uint8Array) => void
  drain?: () => void
  gone?: (error?: Error) => void
}

/** 将 Bun Unix Socket 包装成按行切帧、带发送积压保护的双向连接。 */
export function linkOf<In extends Wire = Wire>(socket: Socket<unknown>, hooks?: LinkHooks): Link<In> {
  const existing = LINKS.get(socket)
  if (existing !== undefined) return existing as Link<In>

  let buffered = ''
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let closed = false
  let listeners: ((message: Wire) => void)[] = []
  let closeListeners: ((error?: Error) => void)[] = []

  let pending: Uint8Array = EMPTY_BYTES
  let ending = false
  let lastProgressAt = Date.now()
  let backlogTimer: ReturnType<typeof setTimeout> | undefined
  let inBacklog = false
  let backlogRejected = 0

  const clearBacklogCheck = (): void => {
    if (backlogTimer !== undefined) {
      clearTimeout(backlogTimer)
      backlogTimer = undefined
    }
  }

  const syncBacklog = (): void => {
    if (closed) return
    if (pending.length === 0) {
      clearBacklogCheck()
      inBacklog = false
      backlogRejected = 0
      return
    }
    if (!inBacklog) {
      inBacklog = true
      lastProgressAt = Date.now()
    }
    armBacklogCheck()
  }

  const armBacklogCheck = (): void => {
    if (backlogTimer !== undefined || closed) return
    backlogTimer = setTimeout(() => {
      backlogTimer = undefined
      if (closed) return
      if (pending.length === 0) {
        inBacklog = false
        backlogRejected = 0
        return
      }
      if (Date.now() - lastProgressAt >= CONTROL_BACKLOG_GRACE_MS) {
        ending = true
        hooks?.fault?.('link.terminated', {
          reason: 'slow-consumer',
          bytes: pending.length,
          dropped: backlogRejected,
        })
        try {
          socket.terminate()
        } catch {}
        settle(new Error('对端长时间未接收数据，连接已断开'))
        return
      }
      armBacklogCheck()
    }, CONTROL_BACKLOG_CHECK_MS)
    backlogTimer.unref?.()
  }

  const settle = (error?: Error): void => {
    if (closed) return
    closed = true
    clearBacklogCheck()
    inBacklog = false
    backlogRejected = 0
    pending = EMPTY_BYTES
    hooks?.closed?.({
      by: ending ? 'local' : 'peer',
      ...(error === undefined ? {} : { reason: error.message }),
    })
    for (const listener of [...closeListeners]) listener(error)
    closeListeners = []
    listeners = []
  }

  const pump = (): boolean => {
    while (!closed && pending.length > 0) {
      let accepted: number
      try {
        accepted = socket.write(pending)
      } catch {
        ending = true
        hooks?.fault?.('link.terminated', { reason: 'write-error', bytes: pending.length })
        try {
          socket.terminate()
        } catch {}
        settle(new Error('写不进去'))
        return false
      }
      if (accepted <= 0) break
      lastProgressAt = Date.now()
      pending = accepted >= pending.length ? EMPTY_BYTES : pending.slice(accepted)
    }

    if (closed) return false
    try {
      socket.flush()
    } catch {}
    syncBacklog()
    return true
  }

  const link: Link = {
    send(message) {
      if (closed) return false

      let wire: string
      try {
        wire = `${JSON.stringify(message)}\n`
      } catch {
        hooks?.fault?.('link.frame.rejected', {
          reason: 'unserializable',
          kind: frameKindOf(message),
          bytes: 0,
        })
        return false
      }

      const bytes = encoder.encode(wire)
      const kind = frameKindOf(message)
      const budget = messageBudgetOf(message)
      const backlogLimit = Math.max(WIRE_SEND_BACKLOG_BYTES, budget)
      if (bytes.length > budget) {
        hooks?.fault?.('link.frame.rejected', {
          reason: 'message-too-large',
          bytes: bytes.length,
          kind,
        })
        return false
      }

      if (pending.length + bytes.length > backlogLimit) {
        backlogRejected += 1
        if (backlogRejected === 1) {
          hooks?.fault?.('link.frame.rejected', {
            reason: 'backlog',
            bytes: pending.length + bytes.length,
            kind,
            backlog: pending.length,
          })
        }
        syncBacklog()
        return false
      }

      pending = pending.length === 0 ? bytes : concatBytes(pending, bytes)
      return pump()
    },

    onMessage(listener) {
      if (closed) return
      listeners.push(listener)
    },

    onClose(listener) {
      if (closed) {
        listener()
        return
      }
      closeListeners.push(listener)
    },

    close() {
      ending = true
      try {
        socket.end()
      } catch {}
      settle()
    },

    get closed() {
      return closed
    },
  }

  LINKS.set(socket, link)

  ;(socket as Socket<LinkSlot>).data = {
    chunk: (bytes) => {
      const scanFrom = Math.max(0, buffered.length - 1)
      buffered += decoder.decode(bytes, { stream: true })

      let start = 0
      let at = buffered.indexOf('\n', scanFrom)
      while (at !== -1) {
        const line = buffered.slice(start, at)
        start = at + 1
        if (line.trim() !== '') {
          const lineBytes =
            line.length > WIRE_MESSAGE_BUDGET_BYTES / 3
              ? Buffer.byteLength(line, 'utf8')
              : line.length
          if (lineBytes > WIRE_IMAGE_MESSAGE_BUDGET_BYTES) {
            hooks?.fault?.('link.line.rejected', { reason: 'message-too-large', bytes: lineBytes })
          } else {
            const message = wireOf(line)
            if (lineBytes > messageBudgetOf(message)) {
              hooks?.fault?.('link.line.rejected', { reason: 'message-too-large', bytes: lineBytes })
            } else if (message !== undefined) {
              for (const listener of [...listeners]) listener(message)
            }
          }
        }
        at = buffered.indexOf('\n', start)
      }
      if (start > 0) buffered = buffered.slice(start)

      if (buffered.length > WIRE_RECEIVE_HARD_CAP_BYTES / 3) {
        const rest = Buffer.byteLength(buffered, 'utf8')
        if (rest > WIRE_RECEIVE_HARD_CAP_BYTES) {
          ending = true
          hooks?.fault?.('link.terminated', { reason: 'receive-buffer', bytes: rest })
          socket.terminate()
          settle(new Error('消息过大'))
        }
      }
    },
    drain: pump,
    gone: settle,
  }

  return link as Link<In>
}

/** Bun Unix Socket 客户端回调适配器。 */
export function socketHandlers(onOpen?: (socket: Socket<LinkSlot>) => void) {
  return {
    open(socket: Socket<LinkSlot>): void {
      onOpen?.(socket)
    },
    data(socket: Socket<LinkSlot>, bytes: Uint8Array): void {
      socket.data?.chunk?.(bytes)
    },
    drain(socket: Socket<LinkSlot>): void {
      socket.data?.drain?.()
    },
    close(socket: Socket<LinkSlot>): void {
      socket.data?.gone?.()
    },
    error(socket: Socket<LinkSlot>, error: Error): void {
      socket.data?.gone?.(error)
    },
  }
}
