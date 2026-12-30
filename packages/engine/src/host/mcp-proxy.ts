/**
 * Executor 侧 MCP IPC 薄代理。
 *
 * 实现与本地 `McpServers` 完全相同的端口，把工具目录快照与调用/取消请求转发给 Engine 主进程；
 * 自身不拉起任何 stdio 子进程、不建立任何 HTTP 会话，退出时仅清理挂起调用与本地监听。
 */
import type {
  McpCallOutcome,
  McpConnectionState,
  McpServerSnapshot,
  McpToolInfo,
  McpToolRejection,
} from '@magic/protocol'
import {
  compileMcpTool,
  reconcileMcpTools,
  type McpConnection,
  type McpServers,
} from '@magic/agent-core'
import type { Link, ManagerToExecutor } from './wire.ts'

const INITIAL_SYNC_TIMEOUT_MS = 15_000

export type ProxyMcpServersOptions = {
  readonly link: Link<ManagerToExecutor>
  readonly signal?: AbortSignal | undefined
  readonly onChange?: (() => void) | undefined
  readonly initialSyncTimeoutMs?: number | undefined
}

export interface ProxyMcpServers extends McpServers {
  setOnChange(listener: (() => void) | undefined): void
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonicalJson(item)]),
    )
  }
  return value
}

function descriptorSignature(desc: { readonly name: string; readonly description?: string; readonly parameters: Readonly<Record<string, unknown>> }): string {
  return JSON.stringify([desc.name, desc.description ?? null, canonicalJson(desc.parameters)])
}

type ProxyEntry = {
  readonly server: string
  generation: number
  transport: 'stdio' | 'http'
  state: McpConnectionState
  tools: readonly McpToolInfo[]
  toolDescriptors: Map<string, { readonly sig: string; readonly info: McpToolInfo }>
  rejected: readonly McpToolRejection[]
  readonly connection: McpConnection
}

export function createProxyMcpServers(options: ProxyMcpServersOptions): ProxyMcpServers {
  const { link } = options
  const initialSyncTimeoutMs = options.initialSyncTimeoutMs ?? INITIAL_SYNC_TIMEOUT_MS
  const entries = new Map<string, ProxyEntry>()
  let connections: readonly McpConnection[] = []
  let onChange: (() => void) | undefined = options.onChange
  let closed = options.signal?.aborted === true
  let initialSynced = closed
  let readyPromise: Promise<void> | undefined
  const initialBarrier = Promise.withResolvers<void>()
  if (closed) initialBarrier.resolve()
  const pendingCalls = new Map<string, (outcome: McpCallOutcome) => void>()

  const settlePendingCalls = (reason: string): void => {
    for (const [requestId, resolve] of pendingCalls) {
      pendingCalls.delete(requestId)
      resolve({ kind: 'failed', failure: 'unreachable', reason })
    }
  }

  const settleInitial = (): void => {
    if (initialSynced) return
    initialSynced = true
    initialBarrier.resolve()
  }

  const makeEntry = (snap: McpServerSnapshot): ProxyEntry => {
    const toolDescriptors = new Map<string, { readonly sig: string; readonly info: McpToolInfo }>()
    const compiled = snap.tools.map((desc) => {
      const info = compileMcpTool(desc)
      toolDescriptors.set(desc.name, { sig: descriptorSignature(desc), info })
      return info
    })
    const entry: ProxyEntry = {
      server: snap.server,
      generation: snap.generation ?? 0,
      transport: snap.transport,
      state: snap.state,
      tools: compiled,
      toolDescriptors,
      rejected: snap.rejected,
      connection: {
        server: snap.server,
        get transport() { return entry.transport },
        get state() { return entry.state },
        tools: () => entry.tools,
        get rejected() { return entry.rejected },
        call(tool, args, opts): Promise<McpCallOutcome> {
          if (closed) {
            return Promise.resolve({ kind: 'failed', failure: 'not-sent', reason: '连接已释放' })
          }
          if (opts?.signal?.aborted === true) {
            return Promise.resolve({ kind: 'failed', failure: 'not-sent', reason: '取消发生在发出去之前' })
          }
          const requestId = crypto.randomUUID()
          return new Promise<McpCallOutcome>((resolve) => {
            const onAbort = (): void => {
              link.send({ t: 'mcp.cancel', requestId })
            }
            const finish = (outcome: McpCallOutcome): void => {
              opts?.signal?.removeEventListener('abort', onAbort)
              pendingCalls.delete(requestId)
              resolve(outcome)
            }
            pendingCalls.set(requestId, finish)
            opts?.signal?.addEventListener('abort', onAbort, { once: true })
            const sent = link.send({
              t: 'mcp.call',
              requestId,
              server: entry.server,
              generation: entry.generation,
              tool,
              args,
              ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
            })
            if (!sent) {
              finish({ kind: 'failed', failure: 'not-sent', reason: '与后台服务的连接不可用' })
            }
          })
        },
        close: async () => {},
      },
    }
    return entry
  }

  const applySync = (snapshots: readonly McpServerSnapshot[], ready: boolean): void => {
    if (closed) return
    const nextConnections: McpConnection[] = []
    const seen = new Set<string>()
    for (const snap of snapshots) {
      seen.add(snap.server)
      const incomingGen = snap.generation ?? 0
      const existing = entries.get(snap.server)
      if (existing === undefined) {
        const created = makeEntry(snap)
        entries.set(snap.server, created)
        nextConnections.push(created.connection)
      } else if (existing.generation !== incomingGen) {
        existing.tools = []
        existing.rejected = []
        existing.state = { status: 'unavailable', reason: '配置已更新，连接已替换' }
        const replacement = makeEntry(snap)
        entries.set(snap.server, replacement)
        nextConnections.push(replacement.connection)
      } else {
        existing.transport = snap.transport
        existing.state = snap.state
        existing.rejected = snap.rejected
        const nextDescriptors = new Map<string, { readonly sig: string; readonly info: McpToolInfo }>()
        const incoming = snap.tools.map((desc) => {
          const sig = descriptorSignature(desc)
          const cached = existing.toolDescriptors.get(desc.name)
          const info = cached !== undefined && cached.sig === sig ? cached.info : compileMcpTool(desc)
          nextDescriptors.set(desc.name, { sig, info })
          return info
        })
        existing.toolDescriptors = nextDescriptors
        existing.tools = reconcileMcpTools(existing.tools, incoming).tools
        nextConnections.push(existing.connection)
      }
    }
    for (const name of [...entries.keys()]) {
      if (!seen.has(name)) {
        const removed = entries.get(name)
        if (removed !== undefined) {
          removed.tools = []
          removed.rejected = []
          removed.state = { status: 'unavailable', reason: '连接已释放' }
        }
        entries.delete(name)
      }
    }
    connections = nextConnections
    if (ready) settleInitial()
    onChange?.()
  }

  link.onMessage((message) => {
    if (message.t === 'mcp.sync') {
      applySync(message.servers, message.ready)
      return
    }
    if (message.t === 'mcp.result') {
      const resolve = pendingCalls.get(message.requestId)
      if (resolve !== undefined) resolve(message.outcome)
    }
  })

  const onLinkClose = (): void => {
    settleInitial()
    settlePendingCalls('与后台服务的连接已断开')
  }
  link.onClose(onLinkClose)

  const onOuterAbort = (): void => {
    for (const requestId of pendingCalls.keys()) {
      link.send({ t: 'mcp.cancel', requestId })
    }
    settleInitial()
    settlePendingCalls('已取消——未收到结果')
  }
  options.signal?.addEventListener('abort', onOuterAbort, { once: true })

  return {
    get connections() {
      return connections
    },
    setOnChange(listener) {
      onChange = listener
    },
    ready(): Promise<void> {
      if (closed || initialSynced) return Promise.resolve()
      readyPromise ??= (async () => {
        link.send({ t: 'mcp.refresh' })
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            initialBarrier.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, initialSyncTimeoutMs)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      })()
      return readyPromise
    },
    refreshIfStale: () => {
      if (closed) return
      link.send({ t: 'mcp.refresh' })
    },
    sync: async () => {
      // 配置权威在 Engine 主进程，Executor 代理忽略本地同步。
    },
    shutdown: async () => {
      if (closed) return
      closed = true
      options.signal?.removeEventListener('abort', onOuterAbort)
      settleInitial()
      settlePendingCalls('执行实例已关闭')
      entries.clear()
      connections = []
    },
  }
}
