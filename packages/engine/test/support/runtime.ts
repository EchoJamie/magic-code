import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { Socket, TCPSocketListener } from 'bun'
import {
  resolveMagicHome,
  type ExecutorToManager,
  type KernelEvent,
  type MagicHome,
  type ManagerToExecutor,
  type Wire,
} from '@magic/protocol'
import {
  createRecordsStore,
  runExecutor,
  runPathsOf,
  startManager,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Link,
} from '../../src/index.ts'
import { connectManager, ManagerRefused, type ConnectOptions, type ManagerClient } from '../host/support/test-client.ts'

export { connectManager, ManagerRefused, type ConnectOptions, type ManagerClient }

export function makeTempMagic(prefix: string, cleanups: Array<() => Promise<void> | void>, label = 'node'): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

export function reservePort(): number {
  const probe = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  const port = probe.port
  probe.stop(true)
  return port
}

export async function waitUntil<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined && value !== false) return value
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`等待超时：${label}`)
}

export function localLinks<A extends Wire, B extends Wire>(): [Link<A>, Link<B>] {
  let closed = false
  const listeners: ((message: Wire) => void)[][] = [[], []]
  const closers: (() => void)[] = []
  const pending: { side: number; message: Wire }[] = []
  let flushScheduled = false
  const flush = (): void => {
    flushScheduled = false
    for (const { side, message } of pending.splice(0)) {
      for (const listener of [...listeners[side]!]) listener(message)
    }
  }
  const endpoint = (side: number): Link => ({
    get closed() { return closed },
    send(message) {
      if (closed) return false
      pending.push({ side: 1 - side, message })
      if (!flushScheduled) {
        flushScheduled = true
        setImmediate(flush)
      }
      return true
    },
    onMessage(listener) { listeners[side]!.push(listener) },
    onClose(listener) {
      if (closed) listener()
      else closers.push(listener)
    },
    close() {
      if (closed) return
      closed = true
      flush()
      for (const listener of closers.splice(0)) listener()
      listeners[0] = []
      listeners[1] = []
    },
  })
  return [endpoint(0) as Link<A>, endpoint(1) as Link<B>]
}

export function createHeadlessExecutorLauncher(): ExecutorLauncher {
  return {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const controller = new AbortController()
      const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const done = Promise.resolve()
        .then(() => runExecutor({
          ...request,
          link: agentLink,
          signal: controller.signal,
          coding: {
            materialsProvider: {
              create: () => ({
                candidates: async () => ({ rows: [] }),
                load: async (requests) => ({
                  ok: true as const,
                  materials: requests.map((req) => {
                    const stats = statSync(req.source)
                    if (stats.isDirectory()) {
                      return { kind: 'dir' as const, path: req.source, label: basename(req.source), text: '' }
                    }
                    return {
                      kind: 'file' as const,
                      path: req.source,
                      label: basename(req.source),
                      text: readFileSync(req.source, 'utf8'),
                    }
                  }),
                }),
              }),
            },
            codingSession: () => ({
              tools: [],
              gate: { decide: async () => 'approve' as const, answer: () => {}, cancelAll: () => {} },
              toolExtension: {},
              ownNoteCall: () => false,
              promptSections: () => [],
              formatRules: (base) => base,
              tailBlocks: [],
            }),
          },
        }))
        .then(
          outcome => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason),
          error => `执行实例失败：${error instanceof Error ? error.message : String(error)}`,
        )
      return {
        link,
        onExit(listener) { void done.then(listener) },
        cancel() { controller.abort() },
      }
    },
  }
}

export type TcpForwarder = {
  readonly port: number
  readonly connectionCount: () => number
  dropActive(): void
  stop(): void
}

export function startTcpForwarder(listenPort: number, targetPort: number): TcpForwarder {
  type SockData = {
    peer?: Socket<SockData>
    pending: Uint8Array[]
    closed: boolean
  }

  const sockets = new Set<Socket<SockData>>()
  let connections = 0

  const listener: TCPSocketListener<SockData> = Bun.listen<SockData>({
    hostname: '127.0.0.1',
    port: listenPort,
    socket: {
      open(client) {
        connections++
        const clientData: SockData = { pending: [], closed: false }
        client.data = clientData
        sockets.add(client)

        void Bun.connect<SockData>({
          hostname: '127.0.0.1',
          port: targetPort,
          socket: {
            open(upstream) {
              const upstreamData: SockData = { peer: client, pending: [], closed: false }
              upstream.data = upstreamData
              clientData.peer = upstream
              sockets.add(upstream)
              if (clientData.closed) {
                upstream.terminate()
                return
              }
              for (const chunk of clientData.pending) upstream.write(chunk)
              clientData.pending.length = 0
            },
            data(upstream, data) {
              if (!upstream.data.closed) upstream.data.peer?.write(data)
            },
            close(upstream) {
              upstream.data.closed = true
              sockets.delete(upstream)
              upstream.data.peer?.end()
            },
            error(upstream) {
              upstream.data.closed = true
              sockets.delete(upstream)
              upstream.data.peer?.terminate()
            },
          },
        }).catch(() => {
          clientData.closed = true
          client.terminate()
        })
      },
      data(client, data) {
        const copy = new Uint8Array(data)
        if (client.data.peer) client.data.peer.write(copy)
        else client.data.pending.push(copy)
      },
      close(client) {
        client.data.closed = true
        sockets.delete(client)
        client.data.peer?.end()
      },
      error(client) {
        client.data.closed = true
        sockets.delete(client)
        client.data.peer?.terminate()
      },
    },
  })

  return {
    port: listener.port,
    connectionCount: () => connections,
    dropActive() {
      for (const socket of [...sockets]) socket.terminate()
    },
    stop() {
      for (const socket of sockets) socket.terminate()
      sockets.clear()
      listener.stop(true)
    },
  }
}

export type ScriptReply =
  | { readonly text: string }
  | { readonly tool: string; readonly args: Record<string, unknown> }
  | { readonly tools: readonly { readonly tool: string; readonly args: Record<string, unknown> }[] }

export type EngineScriptCall = {
  readonly at: number
  readonly model: string
  readonly kind: 'agent' | 'internal'
  readonly index: number
  readonly body: Record<string, unknown>
}

export async function collaborationEngineRuntime(
  name: string,
  respond: (call: EngineScriptCall) => (ScriptReply & {
    readonly finish?: string
    readonly usage?: Record<string, number>
    readonly httpStatus?: number
    readonly malformed?: true
  }) | Promise<ScriptReply & {
    readonly finish?: string
    readonly usage?: Record<string, number>
    readonly httpStatus?: number
    readonly malformed?: true
  }>,
  options: {
    readonly keepAliveMs?: number
    readonly root?: string
    readonly launch?: ExecutorLauncher
    readonly defaultTier?: import('@magic/protocol').ModelChoice | null
  } = {},
) {
  const root = realpathSync(options.root ?? mkdtempSync(join(tmpdir(), `magic-eng-rt-${name}-`)))
  const home = root
  const base = join(home, '.magic')
  const workspace = join(root, 'workspace')
  for (const dir of [base, workspace]) mkdirSync(dir, { recursive: true })
  const magic: MagicHome = { home, base }

  const calls: EngineScriptCall[] = []
  const errors: string[] = []
  const events: KernelEvent[] = []
  const lines: string[] = []

  const isTitleCall = (body: Record<string, unknown>): boolean => {
    const messages = Array.isArray(body['messages']) ? body['messages'] as { role?: unknown; content?: unknown }[] : []
    return messages.some(one => one.role === 'system' && typeof one.content === 'string' && one.content.startsWith('根据这次编码会话'))
  }
  const callKindOf = (body: Record<string, unknown>): 'agent' | 'internal' => {
    const messages = Array.isArray(body['messages']) ? body['messages'] as { role?: unknown; content?: unknown }[] : []
    const last = messages.at(-1)
    if (last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')) return 'internal'
    const system = messages.filter(one => one.role === 'system')
      .map(one => (typeof one.content === 'string' ? one.content : JSON.stringify(one.content)))
      .join('\n')
    if (system.includes('## 身份')) return 'agent'
    return 'internal'
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method === 'GET') {
        return Response.json({ data: [{ id: 'entry-model' }, { id: 'member-model' }, { id: 'descendant-model' }] })
      }
      const body = await request.json() as Record<string, unknown>
      const model = String(body['model'] ?? 'unknown')
      const chunk = (payload: unknown, finish?: string, usage?: Record<string, number>) =>
        `data: ${JSON.stringify({ id: `resp-${model}`, object: 'chat.completion.chunk', created: 1, model, ...(usage ? { usage } : {}), choices: [{ index: 0, delta: payload, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
      if (isTitleCall(body)) {
        return new Response(chunk({ content: '自动标题' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      const kind = callKindOf(body)
      const call: EngineScriptCall = {
        at: Date.now(),
        model,
        kind,
        index: calls.filter(c => c.kind === kind && c.model === model).length,
        body,
      }
      calls.push(call)
      const reply = await respond(call)
      if (reply.httpStatus !== undefined) {
        return Response.json({ error: { message: 'controlled failure', type: 'controlled' } }, { status: reply.httpStatus })
      }
      if (reply.malformed) return new Response('data: {invalid-json}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      const toolCalls = 'tools' in reply ? reply.tools : 'tool' in reply ? [reply] : []
      const delta = 'text' in reply
        ? { content: reply.text }
        : {
            tool_calls: toolCalls.map((one, idx) => ({
              index: idx,
              id: `ctrl-${model}-${call.index}-${idx}`,
              type: 'function',
              function: { name: one.tool, arguments: JSON.stringify(one.args) },
            })),
          }
      return new Response(
        chunk(delta, undefined, reply.usage) + chunk({}, reply.finish ?? ('text' in reply ? 'stop' : 'tool_calls')) + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })

  writeFileSync(join(base, 'config.json'), JSON.stringify({
    dataDir: base,
    workspaceRoots: [workspace],
    ...(options.defaultTier === null ? {} : { defaultTier: options.defaultTier ?? 'cantrip' }),
    models: {
      default: { provider: 'controlled', model: 'entry-model' },
      cantrip: { provider: 'controlled', model: 'entry-model' },
      spell: { provider: 'controlled', model: 'member-model' },
      arcane: { provider: 'controlled', model: 'descendant-model' },
    },
    providers: {
      controlled: {
        protocol: 'chat-completions',
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: 'local-controlled-only',
        modelOverrides: Object.fromEntries(
          ['entry-model', 'member-model', 'descendant-model', 'changed-model']
            .map(id => [id, { reasoningSupport: { disable: true, levels: ['low', 'high'] } }]),
        ),
      },
      web: { vendor: 'deepseek', apiKey: 'web-controlled-only' },
    },
    web: { provider: 'web' },
  }))

  const paths = runPathsOf(magic, tmpdir())
  const launcher = options.launch ?? createHeadlessExecutorLauncher()
  const started = await startManager({
    paths,
    magic,
    launch: launcher,
    stopGraceMs: 500,
    stopKillMs: 500,
    keepAliveMs: options.keepAliveMs ?? 800,
  })
  if (started.role !== 'manager') {
    server.stop(true)
    rmSync(root, { recursive: true, force: true })
    throw new Error(`Manager 未启动：${started.role}`)
  }
  const manager = started.manager
  const store = createRecordsStore({ dataDir: base, workspace: [workspace] })
  const client = await connectManager(manager.socketPath, {
    cwd: workspace,
    label: name,
    expectedIdentity: manager.identity,
    environment: process.env,
  })
  if (client === undefined) {
    manager.stop('连接失败')
    await manager.waitUntilExit()
    store.close()
    server.stop(true)
    rmSync(root, { recursive: true, force: true })
    throw new Error('客户端无法连接 Manager')
  }

  let activeSession: string | null = null
  client.onTarget(next => { activeSession = next })
  client.onLine(text => lines.push(text))
  client.onEvent(event => {
    events.push(event)
    if (event.session) activeSession ??= event.session
    if (event.kind === 'error' || event.kind === 'model.error') errors.push(event.data.message)
  })

  return {
    root,
    magic,
    workspace,
    dataDir: base,
    port: server.port,
    manager,
    store,
    client,
    calls,
    events,
    errors,
    lines,
    session: () => activeSession ?? manager.runs()[0]?.session,
    collaboration: () => {
      const id = activeSession ?? manager.runs()[0]?.session
      return id ? store.collaboration.collabForSession(id) : undefined
    },
    members: () => {
      const id = activeSession ?? manager.runs()[0]?.session
      const collab = id ? store.collaboration.collabForSession(id) : undefined
      return collab ? store.collaboration.listMembers(collab.collabId) : []
    },
    requests: (model = 'entry-model') => calls.filter(call => call.model === model),
    async wait(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 12_000) {
      await waitUntil(ok, what, timeoutMs)
    },
    async close() {
      client.close()
      manager.stop('受控协作回环结束')
      await manager.waitUntilExit()
      store.close()
      server.stop(true)
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    },
  }
}
