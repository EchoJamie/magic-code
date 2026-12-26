/**
 * 集群多路复用路由器与虚拟 `Link`。
 *
 * 在 `ClusterService` 认证后的单一 WSS 长连接之上提供：
 * 1. 点对点轻量 RPC（`rpc.req` / `rpc.res` / `rpc.chunk`），支持超时、非致命错误码、大响应分块与节点离线收敛；
 * 2. 多路逻辑流（`stream.open` / `stream.opened` / `stream.frame` / `stream.chunk` / `stream.close`），
 *    并将单条逻辑流封装为标准 `Link<Wire>`，供 `Manager` 与 `NativeServer` 无差别接入；
 * 3. 超 256 KiB 大帧（如剪贴板大图、大历史响应）自动背压分块与对端重组，
 *    限制并发并支持超时与新消息首块自愈清理，且不阻断高优心跳与停止指令；
 * 4. 绑定对端连接代次（`connEpoch`），同态替换连接时立刻清退旧流与旧 RPC。
 */

import { randomUUID } from 'node:crypto'
import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_CHUNK_THRESHOLD_BYTES,
  WIRE_IMAGE_MESSAGE_BUDGET_BYTES,
  type ClusterNodeId,
  type ClusterPeerConnectionState,
  type ClusterRpcErrorCode,
  type ClusterRpcMethod,
  type ClusterStreamKind,
  type ClusterWireMessage,
  type Wire,
} from '@magic/protocol'
import type { ClusterSendPriority, ClusterService } from './cluster.ts'
import { wireOf, type Link } from './wire.ts'

const DEFAULT_RPC_TIMEOUT_MS = 15_000
const DEFAULT_CHUNK_TIMEOUT_MS = 30_000
const CHUNK_SLICE_CHARS = 240 * 1024
const MAX_CHUNK_DATA_JSON_BYTES = Math.min(512 * 1024, CLUSTER_BUSINESS_MAX_FRAME_BYTES - 4096)
const MAX_CHUNKS_PER_MESSAGE = 256
const MAX_CONCURRENT_CHUNKS_PER_PEER = 4
const MAX_CONCURRENT_RPC_CHUNKS_PER_PEER = 8
const MAX_CHUNK_ASSEMBLY_BYTES = WIRE_IMAGE_MESSAGE_BUDGET_BYTES
const MAX_PEER_CHUNK_BUFFER_BYTES = WIRE_IMAGE_MESSAGE_BUDGET_BYTES * 2
const STREAM_CLOSE_FLUSH_TIMEOUT_MS = 10_000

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
  readonly connEpoch: number
  readonly resolve: (value: ClusterRpcResult<unknown>) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type PendingStreamOpen = {
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  readonly streamId: string
  readonly resolve: (value: ClusterStreamOpenResult) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type ChunkAssembly = {
  readonly key: string
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  readonly streamId: string
  readonly chunkId: string
  readonly total: number
  readonly parts: (string | undefined)[]
  receivedCount: number
  totalBytes: number
  timer: ReturnType<typeof setTimeout>
}

type RpcChunkAssembly = {
  readonly key: string
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  readonly rpcId: string
  readonly chunkId: string
  readonly total: number
  readonly parts: (string | undefined)[]
  receivedCount: number
  totalBytes: number
  timer: ReturnType<typeof setTimeout>
}

type ChunkSlotWaiter = {
  readonly isCancelled: () => boolean
  readonly resolve: (acquired: boolean) => void
}

type PeerChunkGate = {
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  active: number
  readonly waiters: ChunkSlotWaiter[]
}

type FlushingStreamHandle = {
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  readonly abort: () => void
}

type InternalStream = {
  readonly peerNodeId: ClusterNodeId
  readonly connEpoch: number
  readonly streamId: string
  readonly link: Link<Wire>
  markOpen(): void
  deliverPayload(rawPayload: Record<string, unknown>): void
  closeLocal(sendCloseFrame: boolean, reason?: string): void
}

function messagePriorityOf(message: Wire): ClusterSendPriority {
  const t = (message as { t?: unknown }).t
  return t === 'stop' || t === 'stop.confirm' || t === 'question.answer'
    ? 'high'
    : 'normal'
}

/**
 * 将 JSON 文本按安全切片拆分（避免二次 base64 膨胀与拆断 UTF-16 代理对），
 * 并确保每片 JSON 序列化后远低于单帧上限（1 MiB）。
 */
function slicePayloadChunks(json: string): readonly string[] | undefined {
  const chunks: string[] = []
  let offset = 0
  while (offset < json.length) {
    let end = Math.min(json.length, offset + CHUNK_SLICE_CHARS)
    // 不拆断 UTF-16 代理对
    if (end < json.length) {
      const code = json.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1
      }
    }
    if (end <= offset) end = Math.min(json.length, offset + 2)
    let slice = json.slice(offset, end)
    while (Buffer.byteLength(JSON.stringify(slice), 'utf8') > MAX_CHUNK_DATA_JSON_BYTES && slice.length > 1024) {
      end = offset + Math.floor((end - offset) / 2)
      if (end < json.length) {
        const code = json.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) end -= 1
      }
      if (end <= offset) break
      slice = json.slice(offset, end)
    }
    chunks.push(slice)
    if (chunks.length > MAX_CHUNKS_PER_MESSAGE) return undefined
    offset = end
  }
  return chunks
}

/** 兼容原始 JSON 切片（以 `{` 开头）与旧版 base64 分块载荷。 */
function decodeChunkPayload(joined: string): unknown {
  if (joined.startsWith('{')) {
    return JSON.parse(joined)
  }
  const jsonText = Buffer.from(joined, 'base64').toString('utf8')
  return JSON.parse(jsonText)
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
  let chunkSeq = 0

  const rpcHandlers = new Map<ClusterRpcMethod, ClusterRpcHandler>()
  const streamHandlers = new Map<ClusterStreamKind, ClusterStreamHandler>()
  const pendingRpcs = new Map<string, PendingRpc>()
  const pendingOpens = new Map<string, PendingStreamOpen>()
  const activeStreams = new Map<string, InternalStream>()
  const flushingStreams = new Set<FlushingStreamHandle>()
  const chunkAssemblies = new Map<string, ChunkAssembly>()
  const rpcChunkAssemblies = new Map<string, RpcChunkAssembly>()
  const outboundStreamGates = new Map<string, PeerChunkGate>()
  const outboundRpcGates = new Map<string, PeerChunkGate>()

  const nextChunkId = (prefix: string, connEpoch: number): string => {
    chunkSeq += 1
    return `${prefix}-${connEpoch}-${chunkSeq}-${randomUUID().slice(0, 8)}`
  }

  const gateMapFor = (kind: 'stream' | 'rpc'): Map<string, PeerChunkGate> =>
    kind === 'stream' ? outboundStreamGates : outboundRpcGates

  const gateLimitFor = (kind: 'stream' | 'rpc'): number =>
    kind === 'stream' ? MAX_CONCURRENT_CHUNKS_PER_PEER : MAX_CONCURRENT_RPC_CHUNKS_PER_PEER

  const acquireChunkSlot = (
    kind: 'stream' | 'rpc',
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    isCancelled: () => boolean,
  ): Promise<boolean> => {
    if (closed || isCancelled() || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) {
      return Promise.resolve(false)
    }
    const gates = gateMapFor(kind)
    const key = `${peerNodeId}:${connEpoch}`
    let gate = gates.get(key)
    if (gate === undefined) {
      gate = { peerNodeId, connEpoch, active: 0, waiters: [] }
      gates.set(key, gate)
    }
    if (gate.active < gateLimitFor(kind)) {
      gate.active += 1
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      gate.waiters.push({ isCancelled, resolve })
    })
  }

  const releaseChunkSlot = (
    kind: 'stream' | 'rpc',
    peerNodeId: ClusterNodeId,
    connEpoch: number,
  ): void => {
    const gates = gateMapFor(kind)
    const key = `${peerNodeId}:${connEpoch}`
    const gate = gates.get(key)
    if (gate === undefined) return
    gate.active = Math.max(0, gate.active - 1)
    while (gate.waiters.length > 0 && gate.active < gateLimitFor(kind)) {
      const waiter = gate.waiters.shift()!
      if (closed || waiter.isCancelled() || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) {
        waiter.resolve(false)
        continue
      }
      gate.active += 1
      waiter.resolve(true)
    }
    if (gate.active === 0 && gate.waiters.length === 0) {
      gates.delete(key)
    }
  }

  const pruneCancelledWaiters = (
    kind: 'stream' | 'rpc',
    peerNodeId: ClusterNodeId,
    connEpoch: number,
  ): void => {
    const gates = gateMapFor(kind)
    const key = `${peerNodeId}:${connEpoch}`
    const gate = gates.get(key)
    if (gate === undefined) return
    for (let i = gate.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = gate.waiters[i]!
      if (closed || waiter.isCancelled() || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) {
        gate.waiters.splice(i, 1)
        waiter.resolve(false)
      }
    }
    if (gate.active === 0 && gate.waiters.length === 0) {
      gates.delete(key)
    }
  }

  const clearPeerOutboundGates = (peerNodeId?: ClusterNodeId, beforeEpoch?: number): void => {
    for (const gates of [outboundStreamGates, outboundRpcGates]) {
      for (const [key, gate] of gates) {
        if (peerNodeId !== undefined && gate.peerNodeId !== peerNodeId) continue
        if (beforeEpoch !== undefined && gate.connEpoch >= beforeEpoch) continue
        gates.delete(key)
        for (const waiter of gate.waiters.splice(0)) {
          waiter.resolve(false)
        }
      }
    }
  }

  const peerChunkBufferBytes = (peerNodeId: ClusterNodeId): number => {
    let total = 0
    for (const one of chunkAssemblies.values()) {
      if (one.peerNodeId === peerNodeId) total += one.totalBytes
    }
    for (const one of rpcChunkAssemblies.values()) {
      if (one.peerNodeId === peerNodeId) total += one.totalBytes
    }
    return total
  }

  const countPeerChunks = (peerNodeId: ClusterNodeId): number => {
    let count = 0
    for (const one of chunkAssemblies.values()) {
      if (one.peerNodeId === peerNodeId) count += 1
    }
    return count
  }

  const countPeerRpcChunks = (peerNodeId: ClusterNodeId): number => {
    let count = 0
    for (const one of rpcChunkAssemblies.values()) {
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

  const clearRpcChunk = (peerNodeId: ClusterNodeId, rpcId: string): void => {
    const key = `${peerNodeId}:${rpcId}`
    const entry = rpcChunkAssemblies.get(key)
    if (entry !== undefined) {
      clearTimeout(entry.timer)
      rpcChunkAssemblies.delete(key)
    }
  }

  const clearPeerChunks = (peerNodeId: ClusterNodeId, beforeEpoch?: number): void => {
    for (const [key, entry] of chunkAssemblies) {
      if (entry.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && entry.connEpoch >= beforeEpoch) continue
      clearTimeout(entry.timer)
      chunkAssemblies.delete(key)
    }
    for (const [key, entry] of rpcChunkAssemblies) {
      if (entry.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && entry.connEpoch >= beforeEpoch) continue
      clearTimeout(entry.timer)
      rpcChunkAssemblies.delete(key)
    }
  }

  const sendChunksAsync = async (input: {
    readonly kind: 'stream' | 'rpc'
    readonly peerNodeId: ClusterNodeId
    readonly connEpoch: number
    readonly chunks: readonly string[]
    readonly makeFrame: (index: number, total: number, data: string) => ClusterWireMessage
    readonly isCancelled: () => boolean
    readonly priority?: ClusterSendPriority
  }): Promise<boolean> => {
    const acquired = await acquireChunkSlot(input.kind, input.peerNodeId, input.connEpoch, input.isCancelled)
    if (!acquired) return false
    try {
      const total = input.chunks.length
      const priority = input.priority ?? 'normal'
      for (let index = 0; index < total; index += 1) {
        if (
          closed ||
          input.isCancelled() ||
          options.cluster.getPeerConnEpoch(input.peerNodeId) !== input.connEpoch
        ) {
          return false
        }
        const frame = input.makeFrame(index, total, input.chunks[index]!)
        let sent = options.cluster.sendToPeer(input.peerNodeId, frame, priority)
        if (!sent) {
          const neededBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8')
          for (let attempt = 0; attempt < 6 && !sent; attempt += 1) {
            const ready = await options.cluster.waitForPeerCapacity(input.peerNodeId, neededBytes, priority)
            if (
              !ready ||
              closed ||
              input.isCancelled() ||
              options.cluster.getPeerConnEpoch(input.peerNodeId) !== input.connEpoch
            ) {
              return false
            }
            sent = options.cluster.sendToPeer(input.peerNodeId, frame, priority)
          }
          if (!sent) return false
        }
        // 每 4 块让出事件循环，确保高优心跳与 stop 帧可以插队
        if ((index + 1) % 4 === 0 && index + 1 < total) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      return true
    } finally {
      releaseChunkSlot(input.kind, input.peerNodeId, input.connEpoch)
    }
  }

  const createStreamLink = (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    streamId: string,
    initiallyOpen: boolean,
  ): InternalStream => {
    let linkClosed = false
    let outboundAborted = false
    let closeQueued = false
    let open = initiallyOpen
    let hasHadListener = false
    const preOpenQueue: { readonly msg: Wire; readonly priority: ClusterSendPriority }[] = []
    const preListenInbound: Wire[] = []
    const normalOutbound: (() => Promise<void>)[] = []
    let drainingNormal = false
    let closeFlushTimer: ReturnType<typeof setTimeout> | undefined
    let flushHandle: FlushingStreamHandle | undefined
    let listeners: ((message: Wire) => void)[] = []
    let closeListeners: ((error?: Error) => void)[] = []

    const epochCurrent = (): boolean => options.cluster.getPeerConnEpoch(peerNodeId) === connEpoch

    const abortOutbound = (): void => {
      outboundAborted = true
      normalOutbound.length = 0
      if (closeFlushTimer !== undefined) {
        clearTimeout(closeFlushTimer)
        closeFlushTimer = undefined
      }
      if (flushHandle !== undefined) {
        flushingStreams.delete(flushHandle)
        flushHandle = undefined
      }
      pruneCancelledWaiters('stream', peerNodeId, connEpoch)
    }

    const settle = (error: Error | undefined, abortPendingOutbound: boolean): void => {
      if (linkClosed) {
        if (abortPendingOutbound) abortOutbound()
        return
      }
      linkClosed = true
      preOpenQueue.length = 0
      preListenInbound.length = 0
      activeStreams.delete(streamId)
      clearStreamChunks(peerNodeId, streamId)
      if (abortPendingOutbound) abortOutbound()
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

    const pumpNormalOutbound = (): void => {
      if (drainingNormal || outboundAborted || closed) return
      drainingNormal = true
      void (async () => {
        try {
          while (normalOutbound.length > 0 && !outboundAborted && !closed && epochCurrent()) {
            const job = normalOutbound.shift()!
            await job()
          }
        } finally {
          drainingNormal = false
          if (normalOutbound.length > 0 && !outboundAborted && !closed && epochCurrent()) {
            pumpNormalOutbound()
          } else if (linkClosed) {
            abortOutbound()
          }
        }
      })()
    }

    const enqueueStreamClose = (reason?: string): void => {
      if (closeQueued || outboundAborted || closed || !open || !epochCurrent()) {
        abortOutbound()
        return
      }
      closeQueued = true
      const closeFrame: ClusterWireMessage = {
        t: 'stream.close',
        streamId,
        ...(reason === undefined ? {} : { reason }),
      }
      if (!drainingNormal && normalOutbound.length === 0) {
        if (options.cluster.sendToPeer(peerNodeId, closeFrame, 'normal')) {
          abortOutbound()
          return
        }
        if (options.cluster.getPeer(peerNodeId)?.state !== 'online' || !epochCurrent()) {
          abortOutbound()
          return
        }
      }
      flushHandle = { peerNodeId, connEpoch, abort: abortOutbound }
      flushingStreams.add(flushHandle)
      const closeFlushDeadline = Date.now() + STREAM_CLOSE_FLUSH_TIMEOUT_MS
      closeFlushTimer = setTimeout(() => {
        abortOutbound()
      }, STREAM_CLOSE_FLUSH_TIMEOUT_MS)
      closeFlushTimer.unref?.()
      normalOutbound.push(async () => {
        if (closed || outboundAborted || !epochCurrent()) return
        let sent = options.cluster.sendToPeer(peerNodeId, closeFrame, 'normal')
        if (!sent) {
          const neededBytes = Buffer.byteLength(JSON.stringify(closeFrame), 'utf8')
          for (let attempt = 0; attempt < 64 && !sent && !closed && !outboundAborted && epochCurrent(); attempt += 1) {
            if (options.cluster.getPeer(peerNodeId)?.state !== 'online') break
            const remainingMs = closeFlushDeadline - Date.now()
            if (remainingMs <= 0) break
            const ready = await options.cluster.waitForPeerCapacity(
              peerNodeId,
              neededBytes,
              'normal',
              remainingMs,
            )
            if (!ready || closed || outboundAborted || !epochCurrent()) break
            sent = options.cluster.sendToPeer(peerNodeId, closeFrame, 'normal')
          }
        }
        abortOutbound()
      })
      pumpNormalOutbound()
    }

    const transmitMessage = (message: Wire, priority: ClusterSendPriority): boolean => {
      if (closed || linkClosed || outboundAborted || !epochCurrent()) return false
      let json: string
      try {
        json = JSON.stringify(message)
      } catch {
        options.log?.('warn', 'cluster.stream.unserializable', { streamId })
        return false
      }
      const utf8Bytes = Buffer.byteLength(json, 'utf8')
      if (utf8Bytes <= CLUSTER_CHUNK_THRESHOLD_BYTES) {
        const frame: ClusterWireMessage = {
          t: 'stream.frame',
          streamId,
          payload: message as unknown as Record<string, unknown>,
        }
        // 高优控制帧（stop / stop.confirm / question.answer）立即旁路大块发送队列
        if (priority === 'high') {
          return options.cluster.sendToPeer(peerNodeId, frame, 'high')
        }
        const enqueueNormalFrame = (): boolean => {
          normalOutbound.push(async () => {
            if (closed || outboundAborted || !epochCurrent()) return
            let ok = options.cluster.sendToPeer(peerNodeId, frame, 'normal')
            if (!ok) {
              const neededBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8')
              for (let attempt = 0; attempt < 6 && !ok; attempt += 1) {
                const ready = await options.cluster.waitForPeerCapacity(peerNodeId, neededBytes, 'normal')
                if (!ready || closed || outboundAborted || !epochCurrent()) break
                ok = options.cluster.sendToPeer(peerNodeId, frame, 'normal')
              }
            }
            if (!ok && !closed && !outboundAborted) {
              options.log?.('warn', 'cluster.stream.frame_send_failed', { streamId, peerNodeId })
            }
          })
          pumpNormalOutbound()
          return true
        }
        if (drainingNormal || normalOutbound.length > 0) {
          return enqueueNormalFrame()
        }
        if (options.cluster.sendToPeer(peerNodeId, frame, priority)) {
          return true
        }
        if (options.cluster.getPeer(peerNodeId)?.state === 'online' && epochCurrent()) {
          return enqueueNormalFrame()
        }
        return false
      }
      if (utf8Bytes > Math.min(WIRE_IMAGE_MESSAGE_BUDGET_BYTES, MAX_CHUNK_ASSEMBLY_BYTES)) {
        options.log?.('warn', 'cluster.stream.frame_too_large', { streamId, bytes: utf8Bytes })
        return false
      }
      const chunks = slicePayloadChunks(json)
      if (chunks === undefined) {
        options.log?.('warn', 'cluster.stream.too_many_chunks', { streamId, bytes: utf8Bytes })
        return false
      }
      const chunkId = nextChunkId('st', connEpoch)
      normalOutbound.push(async () => {
        const ok = await sendChunksAsync({
          kind: 'stream',
          peerNodeId,
          connEpoch,
          chunks,
          makeFrame: (index, total, data) => ({
            t: 'stream.chunk',
            streamId,
            chunkId,
            index,
            total,
            data,
          }),
          isCancelled: () => outboundAborted,
          priority: 'normal',
        })
        if (!ok && !closed && !outboundAborted) {
          options.log?.('warn', 'cluster.stream.chunk_send_failed', { streamId, peerNodeId, chunkId, total: chunks.length })
        }
      })
      pumpNormalOutbound()
      return true
    }

    const link: Link<Wire> = {
      send(message) {
        if (closed || linkClosed || !epochCurrent()) return false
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
        const shouldSendClose = open && epochCurrent() && !closed
        settle(undefined, !shouldSendClose)
        if (shouldSendClose) {
          enqueueStreamClose()
        }
      },
      get closed() {
        return linkClosed
      },
    }

    const internal: InternalStream = {
      peerNodeId,
      connEpoch,
      streamId,
      link,
      markOpen() {
        if (linkClosed || open) return
        open = true
        while (preOpenQueue.length > 0 && !linkClosed) {
          const next = preOpenQueue.shift()!
          if (!transmitMessage(next.msg, next.priority)) {
            settle(new Error('远端集群通道写入失败'), true)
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
        if (linkClosed) {
          if (!sendCloseFrame) abortOutbound()
          return
        }
        const shouldSendClose = sendCloseFrame && open && epochCurrent() && !closed
        settle(reason === undefined ? undefined : new Error(reason), !shouldSendClose)
        if (shouldSendClose) {
          enqueueStreamClose(reason)
        }
      },
    }

    activeStreams.set(streamId, internal)
    return internal
  }

  const sendRpcResponse = async (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    response: Extract<ClusterWireMessage, { t: 'rpc.res' }>,
  ): Promise<void> => {
    if (closed || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) return
    let json: string
    try {
      json = JSON.stringify(response)
    } catch {
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'rpc.res', id: response.id, ok: false, code: 'INTERNAL', error: '远端响应无法序列化' },
        'high',
      )
      return
    }
    const utf8Bytes = Buffer.byteLength(json, 'utf8')
    if (utf8Bytes <= CLUSTER_CHUNK_THRESHOLD_BYTES) {
      options.cluster.sendToPeer(peerNodeId, response, 'high')
      return
    }
    if (utf8Bytes > Math.min(WIRE_IMAGE_MESSAGE_BUDGET_BYTES, MAX_CHUNK_ASSEMBLY_BYTES)) {
      options.log?.('warn', 'cluster.rpc.response_too_large', { id: response.id, bytes: utf8Bytes })
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'rpc.res', id: response.id, ok: false, code: 'INTERNAL', error: '远端响应超过集群传输上限' },
        'high',
      )
      return
    }
    const chunks = slicePayloadChunks(json)
    if (chunks === undefined) {
      options.log?.('warn', 'cluster.rpc.too_many_chunks', { id: response.id, bytes: utf8Bytes })
      options.cluster.sendToPeer(
        peerNodeId,
        { t: 'rpc.res', id: response.id, ok: false, code: 'INTERNAL', error: '远端响应分块过多' },
        'high',
      )
      return
    }
    const chunkId = nextChunkId('rpc', connEpoch)
    const ok = await sendChunksAsync({
      kind: 'rpc',
      peerNodeId,
      connEpoch,
      chunks,
      makeFrame: (index, total, data) => ({
        t: 'rpc.chunk',
        id: response.id,
        chunkId,
        index,
        total,
        data,
      }),
      isCancelled: () => closed,
      priority: 'normal',
    })
    if (!ok && !closed) {
      options.log?.('warn', 'cluster.rpc.chunk_send_failed', { id: response.id, peerNodeId, chunkId, total: chunks.length })
    }
  }

  const handleInboundRpc = async (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    msg: Extract<ClusterWireMessage, { t: 'rpc.req' }>,
  ): Promise<void> => {
    const handler = rpcHandlers.get(msg.method)
    if (handler === undefined) {
      await sendRpcResponse(peerNodeId, connEpoch, {
        t: 'rpc.res',
        id: msg.id,
        ok: false,
        code: 'UNSUPPORTED',
        error: `不支持的远端方法：${msg.method}`,
      })
      return
    }
    try {
      const result = await handler(peerNodeId, msg.params)
      if (closed || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) return
      await sendRpcResponse(peerNodeId, connEpoch, {
        t: 'rpc.res',
        id: msg.id,
        ok: true,
        result: result ?? null,
      })
    } catch (error) {
      if (closed || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) return
      if (error instanceof ClusterRpcError) {
        await sendRpcResponse(peerNodeId, connEpoch, {
          t: 'rpc.res',
          id: msg.id,
          ok: false,
          code: error.code,
          error: error.message,
        })
      } else {
        await sendRpcResponse(peerNodeId, connEpoch, {
          t: 'rpc.res',
          id: msg.id,
          ok: false,
          code: 'INTERNAL',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const handleInboundStreamOpen = async (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    msg: Extract<ClusterWireMessage, { t: 'stream.open' }>,
  ): Promise<void> => {
    const handler = streamHandlers.get(msg.kind)
    if (handler === undefined) {
      if (options.cluster.getPeerConnEpoch(peerNodeId) === connEpoch) {
        options.cluster.sendToPeer(
          peerNodeId,
          { t: 'stream.opened', streamId: msg.streamId, ok: false, code: 'UNSUPPORTED', error: `不支持的流类型：${msg.kind}` },
          'high',
        )
      }
      return
    }
    if (activeStreams.has(msg.streamId)) {
      if (options.cluster.getPeerConnEpoch(peerNodeId) === connEpoch) {
        options.cluster.sendToPeer(
          peerNodeId,
          { t: 'stream.opened', streamId: msg.streamId, ok: false, code: 'BUSY', error: '流标识已占用' },
          'high',
        )
      }
      return
    }

    const stream = createStreamLink(peerNodeId, connEpoch, msg.streamId, false)
    try {
      const outcome = await handler(peerNodeId, msg.streamId, stream.link, msg.init)
      if (closed || stream.link.closed || options.cluster.getPeerConnEpoch(peerNodeId) !== connEpoch) {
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
      if (options.cluster.getPeerConnEpoch(peerNodeId) === connEpoch) {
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
  }

  const handleStreamChunk = (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    msg: Extract<ClusterWireMessage, { t: 'stream.chunk' }>,
  ): void => {
    const stream = activeStreams.get(msg.streamId)
    if (stream === undefined || stream.peerNodeId !== peerNodeId || stream.connEpoch !== connEpoch) return
    const key = `${peerNodeId}:${msg.streamId}`
    let entry = chunkAssemblies.get(key)
    if (entry !== undefined && (entry.chunkId !== msg.chunkId || entry.total !== msg.total)) {
      if (msg.index === 0) {
        // 新分块消息从 index=0 开始：旧在途分块已中止，立即回收并接受重试，避免 30s 锁死。
        clearTimeout(entry.timer)
        chunkAssemblies.delete(key)
        entry = undefined
      } else {
        options.log?.('warn', 'cluster.chunk.conflict', { peerNodeId, streamId: msg.streamId })
        return
      }
    }
    if (entry === undefined) {
      if (msg.index !== 0) {
        return
      }
      if (countPeerChunks(peerNodeId) >= MAX_CONCURRENT_CHUNKS_PER_PEER) {
        options.log?.('warn', 'cluster.chunk.concurrency_exceeded', { peerNodeId, streamId: msg.streamId })
        return
      }
      const chunkBytes = Buffer.byteLength(msg.data, 'utf8')
      if (
        chunkBytes > MAX_CHUNK_ASSEMBLY_BYTES ||
        peerChunkBufferBytes(peerNodeId) + chunkBytes > MAX_PEER_CHUNK_BUFFER_BYTES
      ) {
        options.log?.('warn', 'cluster.chunk.size_exceeded', { peerNodeId, streamId: msg.streamId, chunkId: msg.chunkId, bytes: chunkBytes })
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
        connEpoch,
        streamId: msg.streamId,
        chunkId: msg.chunkId,
        total: msg.total,
        parts: new Array<string | undefined>(msg.total),
        receivedCount: 0,
        totalBytes: 0,
        timer,
      }
      chunkAssemblies.set(key, entry)
    }

    if (entry.parts[msg.index] === undefined) {
      const chunkBytes = Buffer.byteLength(msg.data, 'utf8')
      if (
        entry.totalBytes + chunkBytes > MAX_CHUNK_ASSEMBLY_BYTES ||
        peerChunkBufferBytes(peerNodeId) + chunkBytes > MAX_PEER_CHUNK_BUFFER_BYTES
      ) {
        clearTimeout(entry.timer)
        chunkAssemblies.delete(key)
        options.log?.('warn', 'cluster.chunk.size_exceeded', {
          peerNodeId,
          streamId: msg.streamId,
          chunkId: msg.chunkId,
          bytes: entry.totalBytes + chunkBytes,
        })
        return
      }
      entry.parts[msg.index] = msg.data
      entry.receivedCount += 1
      entry.totalBytes += chunkBytes
    }

    if (entry.receivedCount < entry.total) return

    clearTimeout(entry.timer)
    chunkAssemblies.delete(key)

    let parsed: unknown
    try {
      parsed = decodeChunkPayload(entry.parts.join(''))
    } catch {
      options.log?.('warn', 'cluster.chunk.decode_failed', { peerNodeId, streamId: msg.streamId })
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    stream.deliverPayload(parsed as Record<string, unknown>)
  }

  const handleRpcChunk = (
    peerNodeId: ClusterNodeId,
    connEpoch: number,
    msg: Extract<ClusterWireMessage, { t: 'rpc.chunk' }>,
  ): void => {
    const pending = pendingRpcs.get(msg.id)
    if (pending === undefined || pending.peerNodeId !== peerNodeId || pending.connEpoch !== connEpoch) return
    const key = `${peerNodeId}:${msg.id}`
    let entry = rpcChunkAssemblies.get(key)
    if (entry !== undefined && (entry.chunkId !== msg.chunkId || entry.total !== msg.total)) {
      if (msg.index === 0) {
        clearTimeout(entry.timer)
        rpcChunkAssemblies.delete(key)
        entry = undefined
      } else {
        options.log?.('warn', 'cluster.rpc.chunk.conflict', { peerNodeId, id: msg.id })
        return
      }
    }
    if (entry === undefined) {
      if (msg.index !== 0) {
        return
      }
      if (countPeerRpcChunks(peerNodeId) >= MAX_CONCURRENT_RPC_CHUNKS_PER_PEER) {
        options.log?.('warn', 'cluster.rpc.chunk.concurrency_exceeded', { peerNodeId, id: msg.id })
        return
      }
      const chunkBytes = Buffer.byteLength(msg.data, 'utf8')
      if (
        chunkBytes > MAX_CHUNK_ASSEMBLY_BYTES ||
        peerChunkBufferBytes(peerNodeId) + chunkBytes > MAX_PEER_CHUNK_BUFFER_BYTES
      ) {
        options.log?.('warn', 'cluster.rpc.chunk.size_exceeded', { peerNodeId, id: msg.id, chunkId: msg.chunkId, bytes: chunkBytes })
        clearTimeout(pending.timer)
        pendingRpcs.delete(msg.id)
        pending.resolve({ ok: false, code: 'INTERNAL', error: '远端分块响应超过内存上限' })
        return
      }
      const timer = setTimeout(() => {
        rpcChunkAssemblies.delete(key)
        options.log?.('warn', 'cluster.rpc.chunk.timeout', { peerNodeId, id: msg.id, chunkId: msg.chunkId })
      }, chunkTimeoutMs)
      timer.unref?.()
      entry = {
        key,
        peerNodeId,
        connEpoch,
        rpcId: msg.id,
        chunkId: msg.chunkId,
        total: msg.total,
        parts: new Array<string | undefined>(msg.total),
        receivedCount: 0,
        totalBytes: 0,
        timer,
      }
      rpcChunkAssemblies.set(key, entry)
    }

    if (entry.parts[msg.index] === undefined) {
      const chunkBytes = Buffer.byteLength(msg.data, 'utf8')
      if (
        entry.totalBytes + chunkBytes > MAX_CHUNK_ASSEMBLY_BYTES ||
        peerChunkBufferBytes(peerNodeId) + chunkBytes > MAX_PEER_CHUNK_BUFFER_BYTES
      ) {
        clearTimeout(entry.timer)
        rpcChunkAssemblies.delete(key)
        options.log?.('warn', 'cluster.rpc.chunk.size_exceeded', {
          peerNodeId,
          id: msg.id,
          chunkId: msg.chunkId,
          bytes: entry.totalBytes + chunkBytes,
        })
        clearTimeout(pending.timer)
        pendingRpcs.delete(msg.id)
        pending.resolve({ ok: false, code: 'INTERNAL', error: '远端分块响应超过内存上限' })
        return
      }
      entry.parts[msg.index] = msg.data
      entry.receivedCount += 1
      entry.totalBytes += chunkBytes
    }

    if (entry.receivedCount < entry.total) return

    clearTimeout(entry.timer)
    rpcChunkAssemblies.delete(key)

    const currentPending = pendingRpcs.get(msg.id)
    if (currentPending === undefined || currentPending.peerNodeId !== peerNodeId || currentPending.connEpoch !== connEpoch) {
      return
    }

    let parsed: unknown
    try {
      parsed = decodeChunkPayload(entry.parts.join(''))
    } catch {
      options.log?.('warn', 'cluster.rpc.chunk.decode_failed', { peerNodeId, id: msg.id })
      clearTimeout(currentPending.timer)
      pendingRpcs.delete(msg.id)
      currentPending.resolve({ ok: false, code: 'INTERNAL', error: '远端分块响应解码失败' })
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const res = parsed as { t?: unknown; id?: unknown; ok?: unknown; result?: unknown; code?: unknown; error?: unknown }
    if (res.t !== 'rpc.res' || res.id !== msg.id) return
    clearTimeout(currentPending.timer)
    pendingRpcs.delete(msg.id)
    if (res.ok === true) {
      currentPending.resolve({ ok: true, result: res.result })
    } else if (res.ok === false && typeof res.code === 'string' && typeof res.error === 'string') {
      currentPending.resolve({ ok: false, code: res.code as ClusterRpcErrorCode, error: res.error })
    } else {
      currentPending.resolve({ ok: false, code: 'INTERNAL', error: '远端分块响应格式无效' })
    }
  }

  const failPeerPending = (peerNodeId: ClusterNodeId, reason: string, beforeEpoch?: number): void => {
    for (const [id, pending] of pendingRpcs) {
      if (pending.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && pending.connEpoch >= beforeEpoch) continue
      clearTimeout(pending.timer)
      pendingRpcs.delete(id)
      pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: reason })
    }
    for (const [streamId, pending] of pendingOpens) {
      if (pending.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && pending.connEpoch >= beforeEpoch) continue
      clearTimeout(pending.timer)
      pendingOpens.delete(streamId)
      pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: reason })
    }
    for (const [streamId, stream] of activeStreams) {
      if (stream.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && stream.connEpoch >= beforeEpoch) continue
      activeStreams.delete(streamId)
      stream.closeLocal(false, reason)
    }
    for (const handle of [...flushingStreams]) {
      if (handle.peerNodeId !== peerNodeId) continue
      if (beforeEpoch !== undefined && handle.connEpoch >= beforeEpoch) continue
      handle.abort()
    }
    clearPeerChunks(peerNodeId, beforeEpoch)
    clearPeerOutboundGates(peerNodeId, beforeEpoch)
  }

  const unsubMsg = options.cluster.onPeerMessage((peerNodeId, msg) => {
    if (closed) return
    const connEpoch = options.cluster.getPeerConnEpoch(peerNodeId)
    switch (msg.t) {
      case 'rpc.req':
        void handleInboundRpc(peerNodeId, connEpoch, msg)
        return
      case 'rpc.res': {
        const pending = pendingRpcs.get(msg.id)
        if (pending === undefined || pending.peerNodeId !== peerNodeId || pending.connEpoch !== connEpoch) return
        clearTimeout(pending.timer)
        pendingRpcs.delete(msg.id)
        clearRpcChunk(peerNodeId, msg.id)
        if (msg.ok) pending.resolve({ ok: true, result: msg.result })
        else pending.resolve({ ok: false, code: msg.code, error: msg.error })
        return
      }
      case 'rpc.chunk':
        handleRpcChunk(peerNodeId, connEpoch, msg)
        return
      case 'stream.open':
        void handleInboundStreamOpen(peerNodeId, connEpoch, msg)
        return
      case 'stream.opened': {
        const pending = pendingOpens.get(msg.streamId)
        if (pending === undefined || pending.peerNodeId !== peerNodeId || pending.connEpoch !== connEpoch) return
        clearTimeout(pending.timer)
        pendingOpens.delete(msg.streamId)
        if (!msg.ok) {
          pending.resolve({ ok: false, code: msg.code, error: msg.error })
          return
        }
        const stream = createStreamLink(peerNodeId, connEpoch, msg.streamId, true)
        pending.resolve({ ok: true, streamId: msg.streamId, link: stream.link })
        return
      }
      case 'stream.frame': {
        const stream = activeStreams.get(msg.streamId)
        if (stream === undefined || stream.peerNodeId !== peerNodeId || stream.connEpoch !== connEpoch) return
        stream.deliverPayload(msg.payload)
        return
      }
      case 'stream.chunk':
        handleStreamChunk(peerNodeId, connEpoch, msg)
        return
      case 'stream.close': {
        const pending = pendingOpens.get(msg.streamId)
        if (pending !== undefined && pending.peerNodeId === peerNodeId && pending.connEpoch === connEpoch) {
          clearTimeout(pending.timer)
          pendingOpens.delete(msg.streamId)
          pending.resolve({ ok: false, code: 'PEER_OFFLINE', error: msg.reason ?? '远端流已关闭' })
          return
        }
        const stream = activeStreams.get(msg.streamId)
        if (stream !== undefined && stream.peerNodeId === peerNodeId && stream.connEpoch === connEpoch) {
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

  const unsubReplaced = options.cluster.onPeerConnectionReplaced((peerNodeId, _peer, epoch) => {
    if (closed) return
    failPeerPending(peerNodeId, '目标节点连接已重建', epoch)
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
      const connEpoch = options.cluster.getPeerConnEpoch(nodeId)
      const priority: ClusterSendPriority =
        method === 'native.stop' || method === 'native.question.answer' ? 'high' : 'normal'
      return new Promise<ClusterRpcResult<T>>((resolve) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(id)
          clearRpcChunk(nodeId, id)
          resolve({ ok: false, code: 'TIMEOUT', error: `远端调用超时（${method}）` })
        }, timeoutMs)
        timer.unref?.()
        pendingRpcs.set(id, {
          peerNodeId: nodeId,
          connEpoch,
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
      const connEpoch = options.cluster.getPeerConnEpoch(nodeId)
      return new Promise<ClusterStreamOpenResult>((resolve) => {
        const timer = setTimeout(() => {
          pendingOpens.delete(streamId)
          resolve({ ok: false, code: 'TIMEOUT', error: `远端打开流超时（${kind}）` })
        }, timeoutMs)
        timer.unref?.()
        pendingOpens.set(streamId, { peerNodeId: nodeId, connEpoch, streamId, resolve, timer })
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
      unsubReplaced()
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
      for (const handle of [...flushingStreams]) {
        handle.abort()
      }
      flushingStreams.clear()
      clearPeerOutboundGates()
      for (const [key, chunk] of chunkAssemblies) {
        clearTimeout(chunk.timer)
        chunkAssemblies.delete(key)
      }
      for (const [key, chunk] of rpcChunkAssemblies) {
        clearTimeout(chunk.timer)
        rpcChunkAssemblies.delete(key)
      }
    },
  }
}
