import type { Socket } from 'bun'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRecordsStore,
  linkOf,
  loadConfig,
  normalizeDataDir,
  runExecutor,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  type Link,
  type Manager,
} from '@magic/engine'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  assertHostIdentity,
  type BackgroundView,
  type ClientToManager,
  type CollaborationRequest,
  type Command,
  type ExecutorToManager,
  type KernelEvent,
  type ManagerToClient,
  type ManagerToExecutor,
  type RunRow,
  type SessionId,
  type StopScope,
  type Wire,
} from '@magic/protocol'
import { DEFAULT_CODING_INJECTION, magicAt, removeDir, tempDir } from './stage.ts'

export function localLinks<LeftToRight extends Wire, RightToLeft extends Wire>(): [
  Link<LeftToRight>,
  Link<RightToLeft>,
] {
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
  return [endpoint(0) as Link<LeftToRight>, endpoint(1) as Link<RightToLeft>]
}

export type HeadlessClient = {
  readonly sessionId: () => string | null
  readonly send: (command: Command) => void
  readonly stop: (session: SessionId, scope: StopScope) => void
  readonly runs: () => readonly RunRow[]
  readonly onEvent: (listener: (event: KernelEvent) => void) => () => void
  readonly onRuns: (listener: (rows: readonly RunRow[]) => void) => () => void
  readonly close: () => void
}

export async function connectHeadlessManager(
  socketPath: string,
  options: {
    readonly cwd?: string
    readonly label?: string
    readonly reattach?: boolean
    readonly session?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs?: number
  } = {},
): Promise<HeadlessClient> {
  const socket = (await Bun.connect({ unix: socketPath, socket: socketHandlers() })) as Socket<unknown>
  const link = linkOf<ManagerToClient>(socket)
  let gen: number | null = null
  let activeSession: string | null = options.session ?? null
  let runRows: readonly RunRow[] = []
  let pendingEvents: KernelEvent[] = []
  let eventsReady = false
  const eventListeners: ((event: KernelEvent) => void)[] = []
  const runListeners: ((rows: readonly RunRow[]) => void)[] = []

  const environment = Object.freeze(
    Object.fromEntries(
      Object.entries(options.environment ?? process.env)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  )

  const welcome = await new Promise<Extract<ManagerToClient, { t: 'welcome' }>>((resolve, reject) => {
    let settled = false
    let lineReason: string | undefined
    const finish = (value: Extract<ManagerToClient, { t: 'welcome' }> | Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (value instanceof Error) reject(value)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error(lineReason ?? '连接 Manager 握手超时')), options.timeoutMs ?? 15_000)

    link.onMessage(message => {
      switch (message.t) {
        case 'line':
          lineReason ??= message.text
          return
        case 'welcome':
          runRows = message.runs
          finish(message)
          return
        case 'runs':
          runRows = message.rows
          for (const listener of [...runListeners]) listener(runRows)
          return
        case 'target':
          gen = message.gen
          activeSession = message.session
          return
        case 'detached':
          gen = null
          return
        case 'ev':
          if (!eventsReady) pendingEvents.push(message.event)
          else for (const listener of [...eventListeners]) listener(message.event)
          return
      }
    })
    link.onClose(error => finish(new Error(lineReason ?? error?.message ?? '握手前连接断开')))
    const hello: Extract<ClientToManager, { t: 'hello' }> = {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: options.cwd ?? process.cwd(),
      ...(options.label === undefined ? {} : { label: options.label }),
      ...(options.reattach === true ? { reattach: true } : {}),
      ...(options.session === undefined ? {} : { session: options.session }),
      ...(options.session === undefined ? { environment } : {}),
    }
    link.send(hello)
  })

  try {
    assertHostIdentity(welcome.identity, { source: softwareSource() }, normalizeDataDir)
    if (normalizeDataDir(welcome.base) !== normalizeDataDir(welcome.identity.base)) {
      throw new Error('welcome 数据目录与服务身份不一致')
    }
    if (welcome.refuse !== undefined) throw new Error(welcome.refuse)
  } catch (error) {
    link.close()
    throw error
  }

  return {
    sessionId: () => activeSession,
    runs: () => runRows,
    onEvent(listener) {
      eventListeners.push(listener)
      if (!eventsReady) {
        queueMicrotask(() => {
          eventsReady = true
          const queued = pendingEvents
          pendingEvents = []
          for (const event of queued) for (const fn of [...eventListeners]) fn(event)
        })
      }
      return () => {
        const index = eventListeners.indexOf(listener)
        if (index >= 0) eventListeners.splice(index, 1)
      }
    },
    onRuns(listener) {
      runListeners.push(listener)
      return () => {
        const index = runListeners.indexOf(listener)
        if (index >= 0) runListeners.splice(index, 1)
      }
    },
    send(cmd) {
      const env = (cmd.type === 'input.submit' && cmd.local !== true)
        || (cmd.type === 'collaboration.input' && cmd.input.local !== true)
        || (cmd.type === 'input.manage' && (cmd.action === 'continue' || cmd.action === 'consume' || cmd.action === 'retry'))
        ? { environment }
        : {}
      link.send({ t: 'cmd', gen, cmd, ...env })
    },
    stop(session, scope) {
      link.send({ t: 'stop', session, scope })
    },
    close() {
      link.send({ t: 'bye', why: '测试关闭连接' })
      link.close()
    },
  }
}

export type ScriptCall = { readonly model: string; readonly index: number; readonly body: Record<string, unknown> }
export type ScriptTool = { readonly tool: string; readonly args: Record<string, unknown> }
export type ScriptReply =
  | { readonly text: string }
  | { readonly tool: string; readonly args: Record<string, unknown> }
  | { readonly tools: readonly ScriptTool[] }

export function requestText(call: ScriptCall | undefined): string {
  return JSON.stringify(call?.body['messages'] ?? [])
}

export const spawnMemberReply: ScriptReply = {
  tool: 'agent',
  args: { action: 'add', name: 'worker-a', role: 'reader', brief: '检查项目规则后回板。' },
}

export async function collaborationRuntime(
  prefix: string,
  responder: (call: ScriptCall) => ScriptReply | Promise<ScriptReply>,
  options: { readonly memberTools?: readonly string[] } = {},
) {
  const root = realpathSync(tempDir(`magic-${prefix}-`))
  const magic = magicAt(root)
  const home = magic.home
  const base = magic.base
  const workspace = join(root, 'workspace')
  for (const dir of [home, base, workspace]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(workspace, 'AGENTS.md'), 'WORKSPACE_RULE')
  writeFileSync(join(workspace, 'sample.txt'), 'SAMPLE_FILE')

  const calls: ScriptCall[] = []
  const errors: string[] = []
  const wakeListeners: (() => void)[] = []
  const wake = () => {
    for (const listener of [...wakeListeners]) listener()
  }

  const isTitleCall = (body: Record<string, unknown>): boolean => {
    const messages = Array.isArray(body['messages']) ? body['messages'] as { role?: unknown; content?: unknown }[] : []
    return messages.some(one => one.role === 'system' && typeof one.content === 'string' && one.content.startsWith('根据这次编码会话'))
  }
  const callKindOf = (body: Record<string, unknown>): 'agent' | 'advisor' | 'internal' => {
    const messages = Array.isArray(body['messages']) ? body['messages'] as { role?: unknown; content?: unknown }[] : []
    const last = messages.at(-1)
    if (last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')) return 'internal'
    const system = messages.filter(one => one.role === 'system')
      .map(one => (typeof one.content === 'string' ? one.content : JSON.stringify(one.content)))
      .join('\n')
    if (system.includes('Arcane 只读顾问')) return 'advisor'
    if (system.includes('## 身份')) return 'agent'
    return 'internal'
  }

  const perBucket = new Map<string, number>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method === 'GET') {
        return Response.json({ data: [{ id: 'entry-model' }, { id: 'member-model' }, { id: 'descendant-model' }] })
      }
      const body = await request.json() as Record<string, unknown>
      const model = String(body['model'] ?? 'unknown')
      const chunk = (payload: unknown, finish?: string) =>
        `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: payload, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
      if (isTitleCall(body)) {
        return new Response(chunk({ content: '自动标题' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      const kind = callKindOf(body)
      const key = `${kind}:${model}`
      const index = perBucket.get(key) ?? 0
      perBucket.set(key, index + 1)
      const call: ScriptCall = { model, index, body }
      calls.push(call)
      wake()
      const reply = await responder(call)
      const tools = 'tools' in reply
        ? reply.tools
        : 'tool' in reply
          ? [{ tool: reply.tool, args: reply.args }]
          : []
      const delta = tools.length === 0 && 'text' in reply
        ? { content: reply.text }
        : {
            tool_calls: tools.map((entry, idx) => ({
              index: idx,
              id: `call-${calls.length}-${idx}`,
              type: 'function',
              function: { name: entry.tool, arguments: JSON.stringify(entry.args) },
            })),
          }
      const sse = chunk(delta) + chunk({}, tools.length > 0 ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n'
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    },
  })

  const baseURL = `http://127.0.0.1:${server.port}/v1`
  writeFileSync(join(base, 'config.json'), JSON.stringify({
    dataDir: base,
    providers: {
      local: {
        protocol: 'chat-completions',
        baseURL,
        apiKey: 'local-only-key',
        modelOverrides: Object.fromEntries(
          ['entry-model', 'member-model', 'descendant-model', 'changed-model']
            .map(id => [id, { reasoningSupport: { disable: true, levels: ['low', 'high'] } }]),
        ),
      },
    },
    models: {
      default: { provider: 'local', model: 'entry-model' },
      cantrip: { provider: 'local', model: 'entry-model' },
      spell: { provider: 'local', model: 'member-model' },
      arcane: { provider: 'local', model: 'descendant-model' },
    },
    workspaceRoots: [workspace],
    agentRoles: {
      reader: {
        name: '只读审查',
        instructions: '核对工作区并向协调者汇报。',
        tools: options.memberTools ?? ['read'],
        model: { choice: 'spell' },
      },
    },
  }))

  const paths = runPathsOf(magic, tmpdir())
  const activeExecutors: Promise<unknown>[] = []
  const store = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
  let manager!: Manager
  let client: HeadlessClient | undefined
  const events: KernelEvent[] = []
  let backgroundView: BackgroundView | undefined
  let latestSession: string | undefined

  try {
    const started = await startManager({
      paths,
      magic,
      coding: DEFAULT_CODING_INJECTION,
      stopGraceMs: 20,
      stopKillMs: 20,
      launch: {
        spawn(request) {
          const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
          const abort = new AbortController()
          const exits: ((reason: string) => void)[] = []
          const finished = Promise.resolve()
            .then(() => runExecutor({
              ...request,
              link: agentLink,
              signal: abort.signal,
              coding: DEFAULT_CODING_INJECTION,
            }))
            .then(() => { for (const callback of [...exits]) callback('已退出') })
            .catch(error => {
              errors.push(error instanceof Error ? error.message : String(error))
              for (const callback of [...exits]) callback('异常退出')
            })
          activeExecutors.push(finished)
          return {
            link: managerLink,
            onExit: callback => { exits.push(callback) },
            cancel: () => { abort.abort('cancel') },
          }
        },
      },
    })
    if (started.role !== 'manager') throw new Error('Manager 启动失败')
    manager = started.manager

    client = await connectHeadlessManager(paths.socket, { cwd: workspace, label: 'headless' })
    client.onRuns(() => wake())
    client.onEvent(event => {
      events.push(event)
      if (event.session) latestSession = event.session
      if (event.kind === 'session.state' && event.data.active) latestSession = event.data.active
      if (event.kind === 'background.state') backgroundView = event.data
      if (event.kind === 'error' || event.kind === 'model.error') errors.push(event.data.message)
      wake()
    })
  } catch (error) {
    client?.close()
    manager?.stop('初始化失败')
    await manager?.waitUntilExit()
    store.close()
    server.stop(true)
    removeDir(root)
    throw error
  }

  return {
    root,
    magic,
    workspace,
    store,
    manager,
    client,
    calls,
    events,
    errors,
    background: () => backgroundView,
    requests: (model: string) => calls.filter(call => call.model === model),
    session: () => client?.sessionId() ?? latestSession ?? manager.runs()[0]?.session,
    member: () => {
      const origin = client?.sessionId() ?? latestSession ?? manager.runs()[0]?.session
      if (!origin) return undefined
      return store.collaboration.listMembers(origin).find(item => item.role === 'reader')
    },
    messages: () => {
      const origin = client?.sessionId() ?? latestSession ?? manager.runs()[0]?.session
      return origin ? store.collaboration.readMessages(origin) : []
    },
    closeWindows() {
      client?.close()
    },
    async wait(description: string, probe: () => boolean, timeoutMs = 15_000) {
      if (probe()) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`等待超时（${timeoutMs}ms）：${description}\n${JSON.stringify({
            calls: calls.map(c => ({ model: c.model, index: c.index })),
            errors,
            runs: manager.runs(),
            backgroundView,
            eventKinds: events.slice(-10).map(e => e.kind),
          })}`))
        }, timeoutMs)
        const interval = setInterval(() => {
          if (probe()) {
            cleanup()
            resolve()
          }
        }, 15)
        const onWake = () => {
          if (probe()) {
            cleanup()
            resolve()
          }
        }
        const cleanup = () => {
          clearTimeout(timer)
          clearInterval(interval)
          const idx = wakeListeners.indexOf(onWake)
          if (idx >= 0) wakeListeners.splice(idx, 1)
        }
        wakeListeners.push(onWake)
      })
    },
    async close() {
      client?.close()
      manager.stop('测试结束')
      await Promise.allSettled(activeExecutors)
      await manager.waitUntilExit()
      store.close()
      server.stop(true)
      removeDir(root)
    },
  }
}

export function directBoardHandler(store: ReturnType<typeof createRecordsStore>) {
  return (session: string) => async (_from: string, request: CollaborationRequest) => {
    const records = store.collaboration
    const found = records.collabForSession(session)
    if (found === undefined) return { ok: false as const, reason: '成员身份未登记' }
    if (request.domain === 'board' && request.action === 'post') {
      const message = records.postMessage({
        collabId: found.collabId,
        sender: found.self.name,
        content: request.content,
        at: Date.now(),
      })
      return { ok: true as const, value: { message, woken: [] } }
    }
    if (request.domain === 'board' && request.action === 'read') {
      return {
        ok: true as const,
        value: { messages: records.readMessages(found.collabId), tasks: records.listTasks(found.collabId) },
      }
    }
    return { ok: false as const, reason: '本用例不发送协作请求' }
  }
}

export async function loadRuntimeConfig(magicBase: string, home: string) {
  return loadConfig({ magic: { base: magicBase, home } })
}
