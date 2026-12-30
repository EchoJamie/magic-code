/**
 * 协作停止全核销与只读 worker 执行边界系统测试：
 * 真实后台 `sleep` 进程组核销、轻/重停止与派生/在途 RPC 竞态，以及只读 worker 写禁止/并行独立动作。
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore, readRuns, runExecutor, runPathsOf, startManager, type Link } from '@magic/engine'
import type { ExecutorToManager, KernelEvent, ManagerToExecutor, OwnedProcess } from '@magic/protocol'
import { collaborationRuntime, connectHeadlessManager, localLinks, requestText, type ScriptCall, type ScriptReply } from './support/runtime.ts'
import { DEFAULT_CODING_INJECTION, magicAt, removeDir, tempDir } from './support/stage.ts'

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

type Launch = {
  gen: number
  tokenHash: string
  session: string | null
  exited?: { order: number; reason: string }
  owned: readonly OwnedProcess[]
}

type Packet = {
  order: number
  gen: number
  direction: 'executor-to-manager' | 'manager-to-executor'
  message: ExecutorToManager | ManagerToExecutor
  forwarded?: number
}

const SPAWN_MEMBER: ScriptReply = {
  tool: 'agent',
  args: { action: 'spawn', name: 'worker-a', brief: '核对回调兼容；完成后请通过 board post @coordinator 汇报结论。', model: { choice: 'spell' } },
}
const SPAWN_DESCENDANT: ScriptReply = {
  tool: 'agent',
  args: { action: 'spawn', name: 'worker-b', brief: '核对细节后通过 board post @coordinator 回报入口', model: { choice: 'arcane' } },
}

function callKindOf(body: Record<string, unknown>): 'agent' | 'internal' {
  const messages = Array.isArray(body['messages']) ? (body['messages'] as { role?: unknown; content?: unknown }[]) : []
  const last = messages.at(-1)
  if (last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')) return 'internal'
  const system = messages
    .filter((one) => one.role === 'system')
    .map((one) => (typeof one.content === 'string' ? one.content : JSON.stringify(one.content)))
    .join('\n')
  if (system.includes('## 身份')) return 'agent'
  return 'internal'
}

async function stopRuntime(
  respond: (call: ScriptCall & { readonly kind: 'agent' | 'internal' }) => ScriptReply | Promise<ScriptReply>,
  holdDelivery = false,
) {
  const root = realpathSync(tempDir('magic-stop-'))
  const magic = magicAt(root)
  const workspace = join(root, 'workspace')
  for (const dir of [magic.base, workspace]) mkdirSync(dir, { recursive: true })
  const journal: { order: number; at: number; kind: string; data: unknown }[] = []
  const mark = (kind: string, data: unknown = undefined) => {
    const order = journal.length + 1
    journal.push({ order, at: Date.now(), kind, data })
    return order
  }
  const calls: (ScriptCall & { readonly kind: 'agent' | 'internal' })[] = []
  const events: KernelEvent[] = []
  const errors: string[] = []
  const launches: Launch[] = []
  const packets: Packet[] = []
  let gated: { packet: Packet; releaseRequest(): void; releaseControl(): void } | undefined

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method === 'GET') return Response.json({ data: [] })
      const body = (await request.json()) as Record<string, unknown>
      const model = String(body['model'])
      const kind = callKindOf(body)
      const call = {
        at: Date.now(),
        model,
        kind,
        index: calls.filter((one) => one.kind === kind && one.model === model).length,
        body,
      }
      calls.push(call)
      mark('http-request', { model, kind, index: call.index })
      try {
        const reply = await respond(call)
        mark('http-response-released', { model, index: call.index, reply })
        const toolCalls = 'tools' in reply ? reply.tools : 'tool' in reply ? [{ tool: reply.tool, args: reply.args }] : []
        const delta =
          toolCalls.length === 0 && 'text' in reply
            ? { content: reply.text }
            : {
                tool_calls: toolCalls.map((one, index) => ({
                  index,
                  id: `stop-${model}-${call.index}-${index}`,
                  type: 'function',
                  function: { name: one.tool, arguments: JSON.stringify(one.args) },
                })),
              }
        const chunk = (d: unknown, finish?: string) =>
          `data: ${JSON.stringify({ id: `stop-${model}-${call.index}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: d, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
        return new Response(chunk(delta) + chunk({}, toolCalls.length === 0 ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      } catch (error) {
        errors.push(String(error))
        return new Response(String(error), { status: 500 })
      }
    },
  })

  writeFileSync(
    join(magic.base, 'config.json'),
    JSON.stringify({
      dataDir: magic.base,
      workspaceRoots: [workspace],
      defaultTier: 'cantrip',
      models: {
        default: { provider: 'controlled', model: 'entry-model' },
        cantrip: { provider: 'controlled', model: 'entry-model' },
        spell: { provider: 'controlled', model: 'member-model' },
        arcane: { provider: 'controlled', model: 'descendant-model' },
      },
      providers: {
        controlled: {
          protocol: 'chat-completions',
          modelOverrides: Object.fromEntries(
            ['entry-model', 'member-model', 'descendant-model'].map((id) => [
              id,
              { reasoningSupport: { disable: true, levels: ['low', 'high'] } },
            ]),
          ),
          baseURL: `http://127.0.0.1:${server.port}/v1`,
          apiKey: 'local-stop-only',
        },
      },
    }),
  )

  const paths = runPathsOf(magic, '/tmp')
  const started = await startManager({
    paths,
    magic,
    coding: DEFAULT_CODING_INJECTION,
    stopGraceMs: 3000,
    stopKillMs: 1000,
    launch: {
      spawn(request) {
        const row: Launch = { gen: request.gen, tokenHash: tokenHash(request.executionId), session: request.session, owned: [] }
        launches.push(row)
        let holdRequest = false
        let holdControl = false
        const queues = { request: [] as (() => void)[], control: [] as (() => void)[] }
        const release = (direction: 'request' | 'control') => {
          if (direction === 'request') holdRequest = false
          else holdControl = false
          for (const forward of queues[direction].splice(0)) forward()
        }
        const receive = (message: ExecutorToManager | ManagerToExecutor, direction: Packet['direction'], send: () => void) => {
          const packet: Packet = { order: mark('wire-received', { gen: row.gen, direction, type: message.t }), gen: row.gen, direction, message }
          packets.push(packet)
          if (direction === 'executor-to-manager') {
            if (message.t === 'bound') row.session = message.session
            if (row.session === null && message.t === 'ev' && message.event.session !== null) row.session = message.event.session
            if (holdDelivery && gated === undefined && message.t === 'collaboration.request' && message.request.action === 'post') {
              holdRequest = true
              holdControl = true
              gated = { packet, releaseRequest: () => release('request'), releaseControl: () => release('control') }
              mark('delivery-rpc-held', { gen: row.gen, session: row.session, packet: packet.order })
            }
          }
          const forward = () => {
            packet.forwarded = mark('wire-forwarded', { packet: packet.order })
            send()
          }
          if (direction === 'executor-to-manager' ? holdRequest : holdControl) queues[direction === 'executor-to-manager' ? 'request' : 'control'].push(forward)
          else forward()
        }

        const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const abort = new AbortController()
        const exits: ((r: string) => void)[] = []
        const ledger = {
          ...request.ledger,
          async add(input: Parameters<typeof request.ledger.add>[0]) {
            await request.ledger.add(input)
            row.owned = request.ledger.list()
          },
        }
        void runExecutor({ ...request, ledger, link: agentLink, signal: abort.signal, coding: DEFAULT_CODING_INJECTION })
          .then((outcome) => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason), (err) => `执行实例失败：${err}`)
          .then((reason) => {
            row.exited = { order: mark('agent-onExit', { gen: row.gen, session: row.session, reason }), reason }
            for (const cb of [...exits]) cb(reason)
          })

        const link: Link<ExecutorToManager> = {
          get closed() {
            return managerLink.closed
          },
          close: () => managerLink.close(),
          onClose: (listener) => managerLink.onClose(listener),
          onMessage: (listener) => managerLink.onMessage((message) => receive(message, 'executor-to-manager', () => listener(message))),
          send(message) {
            receive(message as ManagerToExecutor, 'manager-to-executor', () => managerLink.send(message))
            return !managerLink.closed
          },
        }
        mark('agent-started', { gen: row.gen, session: row.session })
        return { link, onExit: (cb) => exits.push(cb), cancel: () => abort.abort() }
      },
    },
  })
  if (started.role !== 'manager') throw new Error(`Manager 启动失败: ${started.role}`)
  const manager = started.manager
  const store = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
  const client = await connectHeadlessManager(manager.socketPath, { cwd: workspace, label: 'stop-headless' })
  client.onEvent((e) => events.push(e))

  const collaboration = () => {
    const id = client.sessionId()
    return id ? store.collaboration.collabForSession(id) : undefined
  }
  const members = () => {
    const work = collaboration()
    return work ? store.collaboration.listMembers(work.collabId) : []
  }
  const messages = () => {
    const work = collaboration()
    return work ? store.collaboration.readMessages(work.collabId) : []
  }
  const storedRuns = () =>
    readRuns(paths).map(({ executionId, ...run }) => ({
      ...run,
      tokenHash: executionId === undefined ? undefined : tokenHash(executionId),
    }))
  const wait = async (what: string, condition: () => boolean | Promise<boolean>, timeout = 12_000) => {
    const end = Date.now() + timeout
    while (!(await condition())) {
      if (Date.now() > end) throw new Error(`等不到 ${what}: runs=${JSON.stringify(manager.runs())} execs=${manager.executors().length}`)
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  return {
    root,
    workspace,
    manager,
    store,
    client,
    calls,
    events,
    errors,
    launches,
    packets,
    journal,
    mark,
    wait,
    collaboration,
    members,
    messages,
    storedRuns,
    gate: () => gated,
    async close() {
      gated?.releaseRequest()
      gated?.releaseControl()
      client.close()
      manager.stop('停止测试清场')
      await manager.waitUntilExit()
      server.stop(true)
      store.close()
      removeDir(paths.dir)
      removeDir(root)
    },
  }
}

type StopRuntime = Awaited<ReturnType<typeof stopRuntime>>
const memberOf = (f: StopRuntime) => f.members().find((one) => one.model?.model === 'member-model')!

async function ready(f: StopRuntime): Promise<readonly OwnedProcess[]> {
  f.client.send({ type: 'input.submit', text: '主托管后台进程并分出成员核对，等待回报。' })
  await f.wait(
    '入口后台进程登记且成员首个 HTTP 暂停',
    () =>
      f.collaboration() !== undefined &&
      f.calls.filter((one) => one.model === 'member-model').length === 1 &&
      f.launches.some((one) => one.session === f.collaboration()!.collabId && one.owned.length > 0) &&
      f.manager.runs().find((one) => one.session === f.collaboration()!.collabId)?.lastTurn === 'settled',
  )
  const work = f.collaboration()!
  const owned = f.launches.find((one) => one.session === work.collabId)!.owned.map((one) => ({ ...one }))
  for (const proc of owned) expect(alive(proc.pgid)).toBe(true)
  expect(f.launches).toHaveLength(2)
  f.mark('barrier-ready', { members: f.members(), owned })
  return owned
}

async function stopped(f: StopRuntime) {
  await f.wait(
    'worker 置 stopped',
    () => f.members().filter((m) => m.name !== 'coordinator').every((m) => m.state === 'stopped'),
  )
  return { order: f.mark('stop-persisted', {}), calls: f.calls.length }
}

async function reclaimed(f: StopRuntime, owned: readonly OwnedProcess[], atStop: Awaited<ReturnType<typeof stopped>>) {
  const work = f.collaboration()!
  const latestBySession = (session: string | null) => Math.max(...f.launches.filter((o) => o.session === session).map((o) => o.gen))
  const sessionReclaimed = (session: string | null) => {
    if (session === null) return true
    const persisted = f.storedRuns().find((run) => run.session === session && run.gen === latestBySession(session))
    return persisted !== undefined && persisted.kind !== undefined && persisted.why !== undefined
  }
  await f.wait(
    '全部 executor 与自有进程组核销回收',
    () =>
      f.launches.every((o) => o.exited !== undefined) &&
      f.manager.executors().length === 0 &&
      f.manager.runs().every((o) => !o.holds) &&
      [...new Set(f.launches.map((o) => o.session))].every(sessionReclaimed) &&
      owned.every((o) => !alive(o.pgid) && !alive(-o.pgid)),
  )

  const start = f.events.length
  f.client.send({ type: 'collaboration.read' })
  await f.wait('停止后协作视图', () => f.events.slice(start).some((e) => e.kind === 'collaboration.view' && e.data.collabId === work.collabId))
  expect(f.calls).toHaveLength(atStop.calls)
  expect(f.manager.executors()).toEqual([])
  expect(f.errors).toEqual([])
}

describe('协作停止、在途派生与自托管进程组回收', () => {
  test('整体停止与派生竞争：入口托管 sleep 后台进程及派生子成员全部回收且不重放', async () => {
    const spawnGate = Promise.withResolvers<void>()
    const memberGate = Promise.withResolvers<void>()
    const f = await stopRuntime(async (call) => {
      if (call.kind === 'agent' && call.model === 'entry-model') {
        if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
        if (call.index === 1) return SPAWN_MEMBER
        if (call.index === 2) {
          await spawnGate.promise
          return SPAWN_DESCENDANT
        }
        return { text: 'UNEXPECTED' }
      }
      if (call.kind === 'agent' && call.model === 'member-model' && call.index === 0) {
        await memberGate.promise
        return { text: '成员响应' }
      }
      return { text: '标题' }
    })
    try {
      f.client.send({ type: 'input.submit', text: '主托管后台进程并分出成员检查。' })
      await f.wait(
        '后台就位并在第二次派生暂停',
        () =>
          f.collaboration() !== undefined &&
          f.calls.filter((o) => o.kind === 'agent' && o.model === 'entry-model').length === 3 &&
          f.calls.filter((o) => o.kind === 'agent' && o.model === 'member-model').length === 1 &&
          f.launches.some((o) => o.session === f.collaboration()!.collabId && o.owned.length > 0),
      )
      const work = f.collaboration()!
      const owned = f.launches.find((o) => o.session === work.collabId)!.owned.map((o) => ({ ...o }))
      f.client.stop(work.collabId, 'collaboration')
      spawnGate.resolve()
      const s = await stopped(f)
      memberGate.resolve()
      await reclaimed(f, owned, s)
    } finally {
      spawnGate.resolve()
      memberGate.resolve()
      await f.close()
    }
  }, 30_000)

  test('多成员已启动且在途 RPC / 迟到 HTTP 响应竞争下分别核销：整体 stop 全停、run 轻停仅停入口', async () => {
    {
      const response = Promise.withResolvers<void>()
      const f = await stopRuntime(async (call) => {
        if (call.model === 'entry-model') {
          if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
          if (call.index === 1) return SPAWN_MEMBER
          if (call.index === 2) return { text: '已派出，等成员回报。' }
          if (call.index === 3) return { text: '收到成员 Board 回报。' }
        }
        if (call.model === 'member-model' && call.index === 0) {
          await response.promise
          return { tool: 'board', args: { action: 'post', content: '@coordinator [done] LIGHT_STOP_MEMBER_DONE' } }
        }
        return { text: '标题' }
      })
      try {
        const owned = await ready(f)
        const work = f.collaboration()!
        f.client.stop(work.collabId, 'run')
        await f.wait(
          '入口执行者核销',
          () => f.launches.filter((o) => o.session === work.collabId).every((o) => o.exited !== undefined) && owned.every((o) => !alive(o.pgid)),
        )
        expect(f.launches.find((o) => o.session === memberOf(f).sessionId)!.exited).toBeUndefined()
        expect(memberOf(f).state).toBe('working')

        response.resolve()
        await f.wait(
          '成员发帖且入口自动唤醒',
          () => f.messages().some((m) => m.content.includes('LIGHT_STOP_MEMBER_DONE')) && f.calls.some((o) => o.model === 'entry-model' && o.index === 3),
        )
      } finally {
        response.resolve()
        await f.close()
      }
    }

    {
      const response = Promise.withResolvers<void>()
      const f = await stopRuntime(
        async (call) => {
          if (call.model === 'entry-model') {
            if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
            if (call.index === 1) return SPAWN_MEMBER
            return { text: '已派出' }
          }
          await response.promise
          return { tool: 'board', args: { action: 'post', content: '@coordinator [done] INFLIGHT_RPC_POST' } }
        },
        true,
      )
      try {
        const owned = await ready(f)
        response.resolve()
        await f.wait('board post RPC 到达通道拦阻点', () => f.gate() !== undefined)
        const gate = f.gate()!
        f.client.stop(f.collaboration()!.collabId, 'collaboration')
        const s = await stopped(f)
        gate.releaseRequest()
        await f.wait(
          '同宿主返回对应 reply',
          () => f.packets.some((p) => p.gen === gate.packet.gen && p.message.t === 'collaboration.reply' && p.message.requestId === (gate.packet.message as { requestId: string }).requestId),
        )
        expect(f.messages().some((m) => m.content.includes('INFLIGHT_RPC_POST'))).toBe(true)
        gate.releaseControl()
        await reclaimed(f, owned, s)
      } finally {
        response.resolve()
        f.gate()?.releaseRequest()
        f.gate()?.releaseControl()
        await f.close()
      }
    }
  }, 30_000)
})

describe('只读 worker 执行边界、工具伪造拒绝与同批写入隔离', () => {
  test('readonly worker 并行派生与主会话独立写入同时生效，伪造写入/exec/MCP 全被拒且读回原文件', async () => {
    {
      const pending = Promise.withResolvers<void>()
      const f = await collaborationRuntime('ro-parallel', async (call) => {
        if (call.model === 'entry-model') {
          return call.index === 0
            ? {
                tools: [
                  { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '暂停的只读查证' } },
                  { tool: 'write', args: { path: 'independent.txt', content: '在只读 worker 完成前落地' } },
                ],
              }
            : { text: '独立动作完成。' }
        }
        await pending.promise
        return { text: '完整只读意见' }
      })
      try {
        f.client.send({ type: 'input.submit', text: '只读查证与独立步骤' })
        await f.wait('独立动作完成', () => f.requests('entry-model').length === 2)
        expect(readFileSync(join(f.workspace, 'independent.txt'), 'utf8')).toBe('在只读 worker 完成前落地')
      } finally {
        pending.resolve()
        await f.close()
      }
    }

    for (const name of ['write', 'edit', 'exec', 'agent', 'mcp__fake__read'] as const) {
      const f = await collaborationRuntime(`ro-deny-${name}`, (call) => {
        if (call.model === 'entry-model') {
          return call.index === 0
            ? { tool: 'agent', args: { action: 'spawn', name: 'scout', readonly: true, model: { choice: 'spell' }, brief: '只读查证 probe.txt' } }
            : { text: '原工作持有责任。' }
        }
        if (call.index === 0) {
          return { tool: name, args: { path: 'probe.txt', content: '不应写入', old: '原值', new: '改', cmd: 'touch bad.txt', action: 'status' } }
        }
        if (call.index === 1) {
          expect(requestText(call)).toMatch(/不允许|没有开放|未执行|拒绝|不存在|找不到|未知|只读|禁止/)
          return { tool: 'read', args: { path: 'probe.txt' } }
        }
        expect(requestText(call)).toContain('原值')
        return { text: '已合法读取' }
      })
      writeFileSync(join(f.workspace, 'probe.txt'), '原值')
      try {
        f.client.send({ type: 'input.submit', text: '请只读 worker 查证' })
        await f.wait('完成读取', () => f.requests('member-model').length >= 3 && f.manager.runs().every((r) => r.state === 'idle'))
        const memberTools = ((f.requests('member-model')[0]?.body['tools'] as { function?: { name?: string }; name?: string }[] | undefined) ?? [])
          .map((tool) => tool.function?.name ?? tool.name)
        expect(memberTools).toContain('read')
        expect(memberTools).toContain('worktree')
        expect(readFileSync(join(f.workspace, 'probe.txt'), 'utf8')).toBe('原值')
        expect(existsSync(join(f.workspace, 'bad.txt'))).toBe(false)
      } finally {
        await f.close()
      }
    }
  }, 30_000)
})
