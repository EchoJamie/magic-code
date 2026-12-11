/**
 * 集群多路复用路由器与虚拟 `Link`（U143）。
 *
 * 在 `ClusterService` 认证后的单一 WSS 长连接之上提供：
 * 1. 点对点轻量 RPC（`rpc.req` / `rpc.res`），支持超时、非致命错误码、节点离线收敛；
 * 2. 多路逻辑流（`stream.open` / `stream.opened` / `stream.frame` / `stream.chunk` / `stream.close`），
 *    并将单条逻辑流封装为标准 `Link<Wire>`，供 `Manager` 与 `NativeServer` 无差别接入；
 * 3. 超 256 KiB 大帧（如剪贴板大图）自动 240 KiB base64 分块与对端重组，
 *    限制每流 1 个 / 对端并发 ≤ 2 / 30s 超时清理，且不阻断高优心跳与停止指令。
 */

import { randomUUID } from 'node:crypto'
import {
  CLUSTER_CHUNK_THRESHOLD_BYTES,
  WIRE_IMAGE_MESSAGE_BUDGET_BYTES,
  type ClusterNodeId,
  type ClusterPeerConnectionState,
  type ClusterRpcErrorCode,
  type ClusterRpcMethod,
  type ClusterStreamKind,
  type ClusterWireMessage,
  type Wire,
} from '@magic/contracts'
import type { ClusterSendPriority, ClusterService } from './cluster.ts'
import { wireOf, type Link } from './wire.ts'

const DEFAULT_RPC_TIMEOUT_MS = 15_000
const DEFAULT_CHUNK_TIMEOUT_MS = 30_000
const CHUNK_SLICE_CHARS = 240 * 1024
const MAX_CHUNKS_PER_MESSAGE = 256
const MAX_CONCURRENT_CHUNKS_PER_PEER = 2

export class ClusterRpcError extends Error {
  constructor(
    readonly code: ClusterRpcErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ClusterRpcError'
  }
}

export type ClusterRpcResult<T = unknown> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly code: ClusterRpcErrorCode; readonly error: string }

export type ClusterStreamOpenResult =
  | { readonly ok: true; readonly streamId: string; readonly link: Link<Wire> }
  | { readonly ok: false; readonly code: ClusterRpcErrorCode; readonly error: string }

export type ClusterRpcHandler = (
  peerNodeId: ClusterNodeId,
  params: Record<string, unknown>,
) => Promise<unknown> | unknown

export type ClusterStreamHandler = (
  peerNodeId: ClusterNodeId,
  streamId: string,
  link: Link<Wire>,
  init?: Record<string, unknown>,
) =>
  | Promise<{ readonly ok: true } | { readonly ok: false; readonly code: ClusterRpcErrorCode; readonly error: string }>
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ClusterRpcErrorCode; readonly error: string }

export type ClusterRouter = {
  callRpc<T = unknown>(
    nodeId: ClusterNodeId,
    method: ClusterRpcMethod,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<ClusterRpcResult<T>>
  registerRpcHandler(method: ClusterRpcMethod, handler: ClusterRpcHandler): () => void
  openStream(
    nodeId: ClusterNodeId,
    kind: ClusterStreamKind,
    init?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<ClusterStreamOpenResult>
  registerStreamHandler(kind: ClusterStreamKind, handler: ClusterStreamHandler): () => void
  close(): void
}

type PendingRpc = {
  readonly peerNodeId: ClusterNodeId
  readonly resolve: (value: ClusterRpcResult<unknown>) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type PendingStreamOpen = {
  readonly peerNodeId: ClusterNodeId
  readonly streamId: string
  readonly resolve: (value: ClusterStreamOpenResult) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type ChunkAssembly = {
  readonly key: string
  readonly peerNodeId: ClusterNodeId
  readonly streamId: string
  readonly chunkId: string
  readonly total: number
  readonly parts: (string | undefined)[]
  receivedCount: number
  timer: ReturnType<typeof setTimeout>
}

type InternalStream = {
  readonly peerNodeId: ClusterNodeId
  readonly streamId: string
  readonly link: Link<Wire>
  markOpen(): void
  deliverPayload(rawPayload: Record<string, unknown>): void
  closeLocal(sendCloseFrame: boolean, reason?: string): void
}

function messagePriorityOf(message: Wire): ClusterSendPriority {
  const t = (message as { t?: unknown }).t
  return t === 'stop' || t === 'stop.confirm' || t === 'question.answer' || t === 'bye'
    ? 'high'
    : 'normal'
}

export function createClusterRouter(options: {
  readonly cluster: ClusterService
  readonly defaultRpcTimeoutMs?: number
  readonly chunkTimeoutMs?: number
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void
}): ClusterRouter {
  const defaultRpcTimeoutMs = options.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const chunkTimeoutMs = options.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS
  let closed = false

  const rpcHandlers = new Map<ClusterRpcMethod, ClusterRpcHandler>()
  const streamHandlers = new Map<ClusterStreamKind, ClusterStreamHandler>()
  const pendingRpcs = new Map<string, PendingRpc>()
  const pendingOpens = new Map<string, PendingStreamOpen>()
  const activeStreams = new Map<string, InternalStream>()
  const chunkAssemblies = new Map<string, ChunkAssembly>()

  const countPeerChunks = (peerNodeId: ClusterNodeId): number => {
    let count = 0
    for (const one of chunkAssemblies.values()) {
      if (one.peerNodeId === peerNodeId) count += 1
    }
    return count
  }

  const clearStreamChunks = (peerNodeId: ClusterNodeId, streamId: string): void => {
    for (const [key, entry] of chunkAssemblies) {
      if (entry.peerNodeId === peerNodeId && entry.streamId === streamId) {
        clearTimeout(entry.timer)
        chunkAssemblies.delete(key)
      }
    }
  }

  const clearPeerChunks = (peerNodeId: ClusterNodeId): void => {
    for (const [key, entry] of chunkAssemblies) {
      if (entry.peerNodeId === peerNodeId) {
        clearTimeout(entry.timer)
        chunkAssemblies.delete(key)
      }
    }
  }

  const createStreamLink = (
    peerNodeId: ClusterNodeId,
    streamId: string,
    initiallyOpen: boolean,
  ): InternalStream => {
    let linkClosed = false
    let open = initiallyOpen
    let hasHadListener = false
    const preOpenQueue: { readonly msg: Wire; readonly priority: ClusterSendPriority }[] = []
    const preListenInbound: Wire[] = []
    let listeners: ((message: Wire) => void)[] = []
    let closeListeners: ((error?: Error) => void)[] = []

    const settle = (error?: Error): void => {
      if (linkClosed) return
      linkClosed = true
      preOpenQueue.length = 0
      preListenInbound.length = 0
      activeStreams.delete(streamId)
      clearStreamChunks(peerNodeId, streamId)
      for (const listener of [...closeListeners]) {
        try {
          listener(error)
        } catch {
          // ignore
        }
      }
      closeListeners = []
      listeners = []
    }

    const transmitMessage = (message: Wire, priority: ClusterSendPriority): boolean => {
      let json: string
      try {
        json = JSON.stringify(message)
      } catch {
        options.log?.('warn', 'cluster.stream.unserializable', { streamId })
        return false
      }
      const utf8Bytes = Buffer.byteLength(json, 'utf8')
      if (utf8Bytes <= CLUSTER_CHUNK_THRESHOLD_BYTES) {
        return options.cluster.sendToPeer(
          peerNodeId,
          { t: 'stream.frame', streamId, payload: message as unknown as Record<string, unknown> },
          priority,
        )
      }
      if (utf8Bytes > WIRE_IMAGE_MESSAGE_BUDGET_BYTES) {
        options.log?.('warn', 'cluster.stream.frame_too_large', { streamId, bytes: utf8Bytes })
        return false
      }
      const b64 = Buffer.from(json, 'utf8').toString('base64')
      const total = Math.ceil(b64.length / CHUNK_SLICE_CHARS)
      if (total > MAX_CHUNKS_PER_MESSAGE) {
        options.log?.('warn', 'cluster.stream.too_many_chunks', { streamId, total })
        return false
      }
      const chunkId = randomUUID()
      for (let index = 0; index < total; index += 1) {
        const data = b64.slice(index * CHUNK_SLICE_CHARS, (index + 1) * CHUNK_SLICE_CHARS)
        const ok = options.cluster.sendToPeer(
          peerNodeId,
          { t: 'stream.chunk', streamId, chunkId, index, total, data },
          'normal',
        )
        if (!ok) {
          return false
        }
      }
      return true
    }

    const link: Link<Wire> = {
      send(message) {
        if (closed || linkClosed) return false
        const priority = messagePriorityOf(message)
        if (!open) {
          preOpenQueue.push({ msg: message, priority })
          return true
        }
        return transmitMessage(message, priority)
      },
      onMessage(listener) {
        if (linkClosed) return
        listeners.push(listener)
        if (!hasHadListener) {
          hasHadListener = true
          while (preListenInbound.length > 0 && !linkClosed) {
            const buffered = preListenInbound.shift()!
            try {
              listener(buffered)
            } catch {
              // ignore
            }
          }
        }
      },
      onClose(listener) {
        if (linkClosed) {
          listener()
          return
        }
        closeListeners.push(listener)
      },
      close() {
        if (linkClosed) return
        if (open) {
          options.cluster.sendToPeer(peerNodeId, { t: 'stream.close', streamId }, 'high')
        }
        settle()
      },
      get closed() {
        return linkClosed
      },
    }

    const internal: InternalStream = {
      peerNodeId,
      streamId,
      link,
      markOpen() {
        if (linkClosed || open) return
        open = true
        while (preOpenQueue.length > 0 && !linkClosed) {
          const next = preOpenQueue.shift()!
          if (!transmitMessage(next.msg, next.priority)) {
            settle(new Error('远端集群通道写入失败'))
            return
          }
        }
      },
      deliverPayload(rawPayload) {
        if (linkClosed) return
        const wire = wireOf(JSON.stringify(rawPayload))
        if (wire === undefined) {
          options.log?.('warn', 'cluster.stream.invalid_wire', { streamId, peerNodeId })
          return
        }
        if (!hasHadListener && listeners.length === 0) {
          preListenInbound.push(wire)
          return
        }
        for (const listener of [...listeners]) {
          try {
            listener(wire)
          } catch {
            // ignore
          }
        }
      },
      closeLocal(sendCloseFrame, reason) {
        if (linkClosed) return
        if (sendCloseFrame && open) {
          options.cluster.sendToPeer(
            peerNodeId,
            { t: 'stream.close', streamId, ...(reason === undefined ? {} : { reason }) },
            'high',
          )
        }
        settle(reason === undefined ? undefined : new Error(reason))
      },
    }

    activeStreams.set(streamId, internal)
    return internal
  }

  const handleInboundRpc = async (
    peerNodeId: ClusterNodeId,
    msg: Extract<ClusterWireMessage, { t: 'rpc.req' }>,
  ): Promise<void> => {
    const handler = rpcHandlers.get(msg.method)
    if (handler === undefined) {
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'rpc.res', id: msg.id, ok: false, code: 'UNSUPPORTED', error: `不支持的远端方法：${msg.method}` },
        'high',
      )
      return
    }
    try {
      const result = await handler(peerNodeId, msg.params)
      if (closed) return
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'rpc.res', id: msg.id, ok: true, result: result ?? null },
        'high',
      )
    } catch (error) {
      if (closed) return
      if (error instanceof ClusterRpcError) {
        options.cluster.sendToPeer(
          peerNodeId,
          { t: 'rpc.res', id: msg.id, ok: false, code: error.code, error: error.message },
          'high',
        )
      } else {
        options.cluster.sendToPeer(
          peerNodeId,
          {
            t: 'rpc.res',
            id: msg.id,
            ok: false,
            code: 'INTERNAL',
            error: error instanceof Error ? error.message : String(error),
          },
          'high',
        )
      }
    }
  }

  const handleInboundStreamOpen = async (
    peerNodeId: ClusterNodeId,
    msg: Extract<ClusterWireMessage, { t: 'stream.open' }>,
  ): Promise<void> => {
    const handler = streamHandlers.get(msg.kind)
    if (handler === undefined) {
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'stream.opened', streamId: msg.streamId, ok: false, code: 'UNSUPPORTED', error: `不支持的流类型：${msg.kind}` },
        'high',
      )
      return
    }
    if (activeStreams.has(msg.streamId)) {
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'stream.opened', streamId: msg.streamId, ok: false, code: 'BUSY', error: '流标识已占用' },
        'high',
      )
      return
    }

    const stream = createStreamLink(peerNodeId, msg.streamId, false)
    try {
      const outcome = await handler(peerNodeId, msg.streamId, stream.link, msg.init)
      if (closed || stream.link.closed) {
        stream.closeLocal(false)
        return
      }
      if (!outcome.ok) {
        stream.closeLocal(false)
        options.cluster.sendToPeer(
          peerNodeId,
          { t: 'stream.opened', streamId: msg.streamId, ok: false, code: outcome.code, error: outcome.error },
          'high',
        )
        return
      }
      const sent = options.cluster.sendToPeer(
        peerNodeId,
        { t: 'stream.opened', streamId: msg.streamId, ok: true },
        'high',
      )
      if (!sent) {
        stream.closeLocal(false, '目标节点已离线')
        return
      }
      stream.markOpen()
    } catch (error) {
      stream.closeLocal(false)
      options.cluster.sendToPeer(
        peerNodeId,
        {
          t: 'stream.opened',
          streamId: msg.streamId,
          ok: false,
          code: error instanceof ClusterRpcError ? error.code : 'INTERNAL',
          error: error instanceof Error ? error.message : String(error),
        },
        'high',
      )
    }
  }

  const handleStreamChunk = (
    peerNodeId: ClusterNodeId,
    msg: Extract<ClusterWireMessage, { t: 'stream.chunk' }>,
  ): void => {
    const stream = activeStreams.get(msg.streamId)
    if (stream === undefined || stream.peerNodeId !== peerNodeId) return
    const key = `${peerNodeId}:${msg.streamId}`
    let entry = chunkAssemblies.get(key)
    if (entry === undefined) {
      if (countPeerChunks(peerNodeId) >= MAX_CONCURRENT_CHUNKS_PER_PEER) {
        options.log?.('warn', 'cluster.chunk.concurrency_exceeded', { peerNodeId, streamId: msg.streamId })
        return
      }
      const timer = setTimeout(() => {
        chunkAssemblies.delete(key)
        options.log?.('warn', 'cluster.chunk.timeout', { peerNodeId, streamId: msg.streamId, chunkId: msg.chunkId })
      }, chunkTimeoutMs)
      timer.unref?.()
      entry = {
        key,
        peerNodeId,
        streamId: msg.streamId,
        chunkId: msg.chunkId,
        total: msg.total,
        parts: new Array<string | undefined>(msg.total),
        receivedCount: 0,
        timer,
      }
      chunkAssemblies.set(key, entry)
    } else if (entry.chunkId !== msg.chunkId || entry.total !== msg.total) {
      // 每流同时只允许 1 个在途大帧重组
      options.log?.('warn', 'cluster.chunk.conflict', { peerNodeId, streamId: msg.streamId })
      return
    }

    if (entry.parts[msg.index] === undefined) {
      entry.parts[msg.index] = msg.data
      entry.receivedCount += 1
    }

    if (entry.receivedCount < entry.total) return

    clearTimeout(entry.timer)
    chunkAssemblies.delete(key)

    let parsed: unknown
    try {
      const jsonText = Buffer.from(entry.parts.join(''), 'base64').toString('utf8')
      parsed = JSON.parse(jsonText)
    } catch {
      options.log?.('warn', 'cluster.chunk.decode_failed', { peerNodeId, streamId: msg.streamId })
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    stream.deliverPayload(parsed as Record<string, unknown>)
  }

  const failPeerPending = (peerNodeId: ClusterNodeId, reason: string): void => {
    for (const [id, pending] of pendingRpcs) {
      if (pending.peerNodeId !== peerNodeId) continue
      clearTimeout(pending.timer)
      pendingRpcs.delete(id)
      pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: reason })
    }
    for (const [streamId, pending] of pendingOpens) {
      if (pending.peerNodeId !== peerNodeId) continue
      clearTimeout(pending.timer)
      pendingOpens.delete(streamId)
      pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: reason })
    }
    for (const [streamId, stream] of activeStreams) {
      if (stream.peerNodeId !== peerNodeId) continue
      activeStreams.delete(streamId)
      stream.closeLocal(false, reason)
    }
    clearPeerChunks(peerNodeId)
  }

  const unsubMsg = options.cluster.onPeerMessage((peerNodeId, msg) => {
    if (closed) return
    switch (msg.t) {
      case 'rpc.req':
        void handleInboundRpc(peerNodeId, msg)
        return
      case 'rpc.res': {
        const pending = pendingRpcs.get(msg.id)
        if (pending === undefined || pending.peerNodeId !== peerNodeId) return
        clearTimeout(pending.timer)
        pendingRpcs.delete(msg.id)
        if (msg.ok) pending.resolve({ ok: true, result: msg.result })
        else pending.resolve({ ok: false, code: msg.code, error: msg.error })
        return
      }
      case 'stream.open':
        void handleInboundStreamOpen(peerNodeId, msg)
        return
      case 'stream.opened': {
        const pending = pendingOpens.get(msg.streamId)
        if (pending === undefined || pending.peerNodeId !== peerNodeId) return
        clearTimeout(pending.timer)
        pendingOpens.delete(msg.streamId)
        if (!msg.ok) {
          pending.resolve({ ok: false, code: msg.code, error: msg.error })
          return
        }
        const stream = createStreamLink(peerNodeId, msg.streamId, true)
        pending.resolve({ ok: true, streamId: msg.streamId, link: stream.link })
        return
      }
      case 'stream.frame': {
        const stream = activeStreams.get(msg.streamId)
        if (stream === undefined || stream.peerNodeId !== peerNodeId) return
        stream.deliverPayload(msg.payload)
        return
      }
      case 'stream.chunk':
        handleStreamChunk(peerNodeId, msg)
        return
      case 'stream.close': {
        const pending = pendingOpens.get(msg.streamId)
        if (pending !== undefined && pending.peerNodeId === peerNodeId) {
          clearTimeout(pending.timer)
          pendingOpens.delete(msg.streamId)
          pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: msg.reason ?? '远端流已关闭' })
          return
        }
        const stream = activeStreams.get(msg.streamId)
        if (stream !== undefined && stream.peerNodeId === peerNodeId) {
          stream.closeLocal(false, msg.reason)
        }
        return
      }
    }
  })

  const unsubState = options.cluster.onPeerState((peerNodeId, state: ClusterPeerConnectionState) => {
    if (closed) return
    if (state !== 'online') {
      failPeerPending(peerNodeId, '目标节点当前离线')
    }
  })

  return {
    callRpc<T = unknown>(
      nodeId: ClusterNodeId,
      method: ClusterRpcMethod,
      params: Record<string, unknown>,
      timeoutMs = defaultRpcTimeoutMs,
    ): Promise<ClusterRpcResult<T>> {
      if (closed) {
        return Promise.resolve({ ok: false, code: 'PEER_OFFLINE', error: '集群路由器已关闭' })
      }
      const id = randomUUID()
      const priority: ClusterSendPriority =
        method === 'native.stop' || method === 'native.question.answer' ? 'high' : 'normal'
      return new Promise<ClusterRpcResult<T>>((resolve) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(id)
          resolve({ ok: false, code: 'TIMEOUT', error: `远端调用超时（${method}）` })
        }, timeoutMs)
        timer.unref?.()
        pendingRpcs.set(id, {
          peerNodeId: nodeId,
          resolve: resolve as (v: ClusterRpcResult<unknown>) => void,
          timer,
        })
        const sent = options.cluster.sendToPeer(nodeId, { t: 'rpc.req', id, method, params }, priority)
        if (!sent) {
          clearTimeout(timer)
          pendingRpcs.delete(id)
          resolve({ ok: false, code: 'PEER_OFFLINE', error: '目标节点未在线或发送队列饱和' })
        }
      })
    },

    registerRpcHandler(method, handler) {
      rpcHandlers.set(method, handler)
      return () => {
        if (rpcHandlers.get(method) === handler) rpcHandlers.delete(method)
      }
    },

    openStream(nodeId, kind, init, timeoutMs = defaultRpcTimeoutMs) {
      if (closed) {
        return Promise.resolve({ ok: false, code: 'PEER_OFFLINE', error: '集群路由器已关闭' })
      }
      const streamId = randomUUID()
      return new Promise<ClusterStreamOpenResult>((resolve) => {
        const timer = setTimeout(() => {
          pendingOpens.delete(streamId)
          resolve({ ok: false, code: 'TIMEOUT', error: `远端打开流超时（${kind}）` })
        }, timeoutMs)
        timer.unref?.()
        pendingOpens.set(streamId, { peerNodeId: nodeId, streamId, resolve, timer })
        const sent = options.cluster.sendToPeer(
          nodeId,
          { t: 'stream.open', streamId, kind, ...(init === undefined ? {} : { init }) },
          'high',
        )
        if (!sent) {
          clearTimeout(timer)
          pendingOpens.delete(streamId)
          resolve({ ok: false, code: 'PEER_OFFLINE', error: '目标节点未在线' })
        }
      })
    },

    registerStreamHandler(kind, handler) {
      streamHandlers.set(kind, handler)
      return () => {
        if (streamHandlers.get(kind) === handler) streamHandlers.delete(kind)
      }
    },

    close() {
      if (closed) return
      closed = true
      unsubMsg()
      unsubState()
      for (const [id, pending] of pendingRpcs) {
        clearTimeout(pending.timer)
        pendingRpcs.delete(id)
        pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: '集群路由器已关闭' })
      }
      for (const [streamId, pending] of pendingOpens) {
        clearTimeout(pending.timer)
        pendingOpens.delete(streamId)
        pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: '集群路由器已关闭' })
      }
      for (const stream of [...activeStreams.values()]) {
        stream.closeLocal(false, '集群路由器已关闭')
      }
      activeStreams.clear()
      for (const [key, chunk] of chunkAssemblies) {
        clearTimeout(chunk.timer)
        chunkAssemblies.delete(key)
      }
    },
  }
}
