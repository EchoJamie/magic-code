/**
 * `/btw` 旁路只读快问系统回归（Layer 2）：
 * - 主任务长耗时工具执行期间并行多轮 `/btw`（含 `@文件` 与内联 base64 图片）、实时在途快照注入与 100% 零落盘（SQLite + blobs/）；
 * - 多客户端按连接定向隔离、断连自动中止上游流、冷会话按需唤醒及已归档会话零唤醒拒止。
 */

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { BTW_INSTRUCTION_MARKER, type ToolDefinition } from '@magic/agent-core'
import {
  CONFIG_FILE_NAME,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClusterNodeId,
  type ClusterPeerStatus,
  type ExecutorToManager,
  type KernelEvent,
  type ManagerToClient,
  type ManagerToExecutor,
  type Wire,
  type WorkContextSnapshot,
} from '@magic/protocol'
import { createClusterGateway } from '../src/host/cluster-gateway.ts'
import { createClientConnections } from '../src/host/connections.ts'
import type { ManagerContext } from '../src/host/manager/context.ts'
import type { Link } from '../src/host/wire.ts'
import {
  createProcessLauncher,
  createRecordsStore,
  runExecutor,
  runPathsOf,
  softwareSource,
  startManager,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
} from '../src/index.ts'
import {
  FAST_TIMINGS,
  connectRawClient,
  connectRawObserver,
  createTempMagic,
  pairTwoNodes,
  runCleanups,
  startNode,
  type CleanupStack,
} from './support/cluster.ts'
import { readDatabase } from './support/faux-stage.ts'
import { connectManager, localLinks, reservePort, waitUntil, type ManagerClient } from './support/runtime.ts'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      /* best-effort cleanup */
    }
  }
})

function isTitleCall(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body['messages'])
    ? (body['messages'] as { readonly role?: unknown; readonly content?: unknown }[])
    : []
  return messages.some(
    (one) =>
      one.role === 'system' &&
      typeof one.content === 'string' &&
      one.content.startsWith('根据这次编码会话'),
  )
}

function extractRequestText(body: Record<string, unknown>): string {
  const messages = (body['messages'] as readonly Record<string, unknown>[] | undefined) ?? []
  return messages
    .map((m) => {
      const content = m['content']
      if (typeof content === 'string') return content
      if (Array.isArray(content)) {
        return content
          .map((part: Record<string, unknown>) =>
            part['type'] === 'text' ? String(part['text'] ?? '') : `[${String(part['type'])}]`,
          )
          .join('')
      }
      return ''
    })
    .join('\n')
}

function sseResponse(model: string, chunks: readonly string[]): Response {
  const frame = (delta: Record<string, unknown>, finish?: string) =>
    `data: ${JSON.stringify({
      id: `cmpl-${crypto.randomUUID()}`,
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model,
      choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
    })}\n\n`

  let payload = frame({ role: 'assistant', reasoning_content: '旁路只读推理中' })
  for (const text of chunks) {
    payload += frame({ content: text })
  }
  payload += frame({}, 'stop')
  payload += 'data: [DONE]\n\n'
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function sseToolCallResponse(model: string, name: string, args: Record<string, unknown>): Response {
  const frame = (delta: Record<string, unknown>, finish?: string) =>
    `data: ${JSON.stringify({
      id: `cmpl-${crypto.randomUUID()}`,
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model,
      choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
    })}\n\n`

  let payload = frame({
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: 'call_slow_audit_1',
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  })
  payload += frame({}, 'tool_calls')
  payload += 'data: [DONE]\n\n'
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function createRealExecutorLauncher(options: {
  readonly tools?: readonly ToolDefinition[]
  readonly onSpawn?: () => void
  readonly beforeRun?: (request: ExecutorSpawn) => Promise<void> | void
}): ExecutorLauncher {
  return {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      options.onSpawn?.()
      const controller = new AbortController()
      const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const done = Promise.resolve()
        .then(() => options.beforeRun?.(request))
        .then(() =>
          runExecutor({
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
                tools: options.tools ?? [],
                gate: { decide: async () => 'approve' as const, answer: () => {}, cancelAll: () => {} },
                toolExtension: {},
                ownNoteCall: () => false,
                promptSections: () => [],
                formatRules: (base) => base,
                tailBlocks: [],
              }),
            },
          }),
        )
        .then(
          (outcome) => (outcome.kind === 'ok' ? '执行实例已释放' : outcome.reason),
          (error) => `执行实例失败：${error instanceof Error ? error.message : String(error)}`,
        )

      return {
        link,
        onExit(listener) {
          void done.then(listener)
        },
        cancel() {
          controller.abort()
        },
      }
    },
  }
}

describe('/btw 旁路只读快问跨组件系统回归', () => {
  test('主任务慢工具执行期间并行多轮 /btw（@文件 + 内联图片）：实时感知在途工具、不阻塞主任务、SQLite 与磁盘零残留', async () => {
    const toolEntered = Promise.withResolvers<void>()
    const releaseTool = Promise.withResolvers<void>()

    const slowTool: ToolDefinition = {
      spec: {
        name: 'slow_audit',
        summary: '模拟长耗时代码扫描工具',
        parameters: {
          type: 'object',
          properties: { target: { type: 'string' } },
          required: ['target'],
        },
        danger: { level: 'light' },
        readOnly: true,
      },
      prepare: (args) => args,
      async run(args) {
        toolEntered.resolve()
        await releaseTool.promise
        return {
          ok: true,
          output: `扫描完成: ${String((args as { target?: unknown }).target ?? '')}`,
        }
      },
    }

    const btwHttpRequests: Record<string, unknown>[] = []
    let mainCallCount = 0

    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) {
          return sseResponse(model, ['自动会话标题'])
        }
        const fullText = extractRequestText(body)

        if (fullText.includes(BTW_INSTRUCTION_MARKER)) {
          btwHttpRequests.push(body)
          const turnNumber = btwHttpRequests.length
          return sseResponse(model, [`旁路第${turnNumber}轮回答：`, `已读指南与贴图`])
        }

        mainCallCount += 1
        if (mainCallCount === 1) {
          return sseToolCallResponse(model, 'slow_audit', { target: 'packages/core' })
        }
        return sseResponse(model, ['主任务全部扫描已收尾。'])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-1-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const guidePath = join(realWs, 'GUIDE.md')
    writeFileSync(guidePath, 'GUIDE_SECRET_TOKEN_42: 架构分层约定', 'utf8')

    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-local',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-main' },
        },
      }),
      'utf8',
    )

    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({ tools: [slowTool] }),
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 150,
      stopKillMs: 150,
      keepAliveMs: 2_000,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)

    const clients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of clients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    const client = await connectManager(paths.socket, { cwd: realWs })
    expect(client).toBeDefined()
    if (client === undefined) return
    clients.push(client)

    const events: KernelEvent[] = []
    let activeSession = ''
    client.onTarget((next) => {
      if (next) activeSession = next
    })
    client.onEvent((ev) => {
      events.push(ev)
      if (ev.session && activeSession === '') {
        activeSession = ev.session
      }
    })

    // 1. 发起主任务，等待主任务进入 slow_audit 慢工具阻塞期
    client.send({
      type: 'input.submit',
      ref: 'main-input-1',
      text: '开始执行全量审计',
      purpose: 'current',
    })
    await toolEntered.promise
    await waitUntil(() => activeSession !== '', '主会话建立')

    // 此时主任务仍未结束（turn.end 尚未发出）
    expect(events.some((e) => e.kind === 'turn.end')).toBe(false)

    // 2. 主任务慢工具阻塞期间，并行发起第一轮 /btw（带 @GUIDE.md + 内联 base64 图片）
    const forkId = 'fork-busy-1'
    client.send({
      type: 'btw.ask',
      session: activeSession,
      forkId,
      requestId: 'btw-req-1',
      text: '慢工具跑着的时候帮我看下 @GUIDE.md 和 Image#1',
      refs: [
        {
          kind: 'file',
          at: 13,
          marker: '@GUIDE.md',
          source: guidePath,
        },
        {
          kind: 'image',
          at: 25,
          marker: 'Image#1',
          source: '剪贴板',
          label: '剪贴板',
          name: '剪贴板',
          mime: 'image/png',
          data: PNG_BASE64,
        },
      ],
    })

    await waitUntil(
      () =>
        events.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'btw-req-1' && e.data.state === 'completed',
        ),
      '/btw 第一轮在主工具阻塞期间流式完成',
    )
    // 主任务此时依然在阻塞等待 slow_audit，证明 /btw 完全并行不排队
    expect(events.some((e) => e.kind === 'turn.end')).toBe(false)

    // 校验第一轮 /btw HTTP 请求：包含在途 slow_audit 实时快照、@GUIDE.md 原文与多模态图片，且工具定义与主会话前缀一致但无任何工具调用产生
    expect(btwHttpRequests).toHaveLength(1)
    const req1Text = extractRequestText(btwHttpRequests[0]!)
    expect(req1Text).toContain('GUIDE_SECRET_TOKEN_42')
    expect(req1Text).toContain('slow_audit')
    expect(req1Text).toContain('[image_url]')

    // 3. 在同一 forkId 上发起第二轮追问，验证多轮内存上下文衔接
    client.send({
      type: 'btw.ask',
      session: activeSession,
      forkId,
      requestId: 'btw-req-2',
      text: '基于刚才第一轮的结论再总结一句 SECRET_FOLLOWUP_99',
    })

    await waitUntil(
      () =>
        events.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'btw-req-2' && e.data.state === 'completed',
        ),
      '/btw 第二轮追问完成',
    )
    expect(btwHttpRequests).toHaveLength(2)
    const req2Text = extractRequestText(btwHttpRequests[1]!)
    expect(req2Text).toContain('旁路第1轮回答：已读指南与贴图')
    expect(req2Text).toContain('SECRET_FOLLOWUP_99')

    // 4. 关闭 /btw 视窗，释放慢工具，主任务正常收束
    client.send({ type: 'btw.close', session: activeSession, forkId })
    releaseTool.resolve()

    await waitUntil(() => events.some((e) => e.kind === 'turn.end'), '主任务正常收尾')

    const btwDeltas1 = events
      .filter(
        (e): e is Extract<KernelEvent, { kind: 'btw.state' }> =>
          e.kind === 'btw.state' && e.data.requestId === 'btw-req-1' && e.data.state === 'streaming',
      )
      .map((e) => e.data.delta ?? '')
      .join('')
    expect(btwDeltas1).toBe('旁路第1轮回答：已读指南与贴图')

    // 5. 硬核落盘审计：SQLite 与图片存储目录零 /btw 痕迹
    const db = readDatabase(join(magic.base, 'records.db'))
    try {
      const allEntriesJson = JSON.stringify(db.entries)
      const allEventsJson = JSON.stringify(db.events)
      expect(allEntriesJson).not.toContain('btw-req-')
      expect(allEntriesJson).not.toContain('SECRET_FOLLOWUP_99')
      expect(allEntriesJson).not.toContain('旁路第1轮回答')
      expect(allEventsJson).not.toContain('btw.state')
      expect(allEventsJson).not.toContain('SECRET_FOLLOWUP_99')
      expect(db.events.some((e) => e.kind === 'btw.state')).toBe(false)
    } finally {
      db.close()
    }

    const mediaDir = join(magic.base, 'records.db')
    expect(existsSync(mediaDir)).toBe(true)
    // 确认整个数据目录下未因 /btw 内存贴图产生任何 CAS 文件
    const dataEntries = readdirSync(magic.base)
    for (const entryName of dataEntries) {
      if (entryName.startsWith('records.db') || entryName === CONFIG_FILE_NAME || entryName === 'logs') continue
      const subPath = join(magic.base, entryName)
      if (statSync(subPath).isDirectory()) {
        expect(readdirSync(subPath)).toEqual([])
      }
    }
  })

  test('多客户端按连接隔离、断连自动中止上游流、冷会话按需唤醒与归档会话零唤醒拒止', async () => {
    const holdStreamStarted = Promise.withResolvers<void>()
    const holdStreamAborted = Promise.withResolvers<void>()
    let shouldHoldNextBtw = false

    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) {
          return sseResponse(model, ['自动会话标题'])
        }
        const fullText = extractRequestText(body)

        if (fullText.includes(BTW_INSTRUCTION_MARKER) && shouldHoldNextBtw) {
          shouldHoldNextBtw = false
          req.signal.addEventListener('abort', () => holdStreamAborted.resolve(), { once: true })
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder()
              const firstChunk = `data: ${JSON.stringify({
                id: 'cmpl-hold-1',
                object: 'chat.completion.chunk',
                created: 1_700_000_000,
                model,
                choices: [{ index: 0, delta: { role: 'assistant', content: '半截流式回答…' } }],
              })}\n\n`
              controller.enqueue(encoder.encode(firstChunk))
              holdStreamStarted.resolve()
              req.signal.addEventListener(
                'abort',
                () => {
                  try {
                    controller.close()
                  } catch {}
                },
                { once: true },
              )
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }

        if (fullText.includes(BTW_INSTRUCTION_MARKER)) {
          const sawColdFact = fullText.includes('PERSISTED_FACT_777')
          return sseResponse(model, [sawColdFact ? '冷唤醒命中历史事实777' : '普通旁路回答'])
        }

        return sseResponse(model, ['已记录主会话事实 PERSISTED_FACT_777'])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-2-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)

    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-local',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-main' },
        },
      }),
      'utf8',
    )

    let spawnCount = 0
    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({
        onSpawn: () => {
          spawnCount += 1
        },
      }),
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 120,
      stopKillMs: 120,
      probeIntervalMs: 25,
      keepAliveMs: 80,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)

    const clients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of clients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    // 1. Client A 建立主会话并落盘一轮历史
    const clientA = await connectManager(paths.socket, { cwd: realWs })
    expect(clientA).toBeDefined()
    if (clientA === undefined) return
    clients.push(clientA)

    const eventsA: KernelEvent[] = []
    let sessionId = ''
    clientA.onTarget((next) => {
      if (next) sessionId = next
    })
    clientA.onEvent((ev) => {
      eventsA.push(ev)
      if (ev.session && sessionId === '') sessionId = ev.session
    })

    clientA.send({
      type: 'input.submit',
      ref: 'seed-1',
      text: '请记住 PERSISTED_FACT_777',
      purpose: 'current',
    })
    await waitUntil(() => sessionId !== '' && eventsA.some((e) => e.kind === 'turn.end'), '首轮主会话落定')

    // 2. Client B 同时连接到同一会话观察；Client A 发起悬停流式 /btw
    const clientB = await connectManager(paths.socket, { cwd: realWs, session: sessionId })
    expect(clientB).toBeDefined()
    if (clientB === undefined) return
    clients.push(clientB)

    const eventsB: KernelEvent[] = []
    clientB.onEvent((ev) => eventsB.push(ev))

    shouldHoldNextBtw = true
    clientA.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'fork-client-a',
      requestId: 'req-hold-a',
      text: '只有 Client A 能看到的旁路提问',
    })

    await holdStreamStarted.promise
    await waitUntil(
      () =>
        eventsA.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'req-hold-a' && e.data.state === 'streaming',
        ),
      'Client A 收到流式增量',
    )
    // Client B 不得收到任何来自 Client A 的 btw.state
    expect(eventsB.some((e) => e.kind === 'btw.state')).toBe(false)

    // 3. 断开 Client A：Manager 自动向 Executor 发 btw.close 并立即 abort 上游 HTTP 流
    clientA.close()
    await holdStreamAborted.promise

    // 4. 断开 Client B，等待 keepAliveMs (80ms) 到期使 Executor 自然空闲回收进入冷态
    clientB.close()
    await waitUntil(() => started.manager.executors().length === 0, 'Executor 空闲回收进入冷态')

    // 5. Client C 连接至冷会话并直接发起 /btw -> Manager 按需唤醒新 Executor 并携带历史事实回答
    const spawnsBeforeColdBtw = spawnCount
    const clientC = await connectManager(paths.socket, { cwd: realWs, session: sessionId })
    expect(clientC).toBeDefined()
    if (clientC === undefined) return
    clients.push(clientC)

    const eventsC: KernelEvent[] = []
    clientC.onEvent((ev) => eventsC.push(ev))

    clientC.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'fork-cold-c',
      requestId: 'req-cold-c',
      text: '冷会话唤醒后复述刚才记住的编号',
    })

    await waitUntil(
      () =>
        eventsC.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'req-cold-c' && e.data.state === 'completed',
        ),
      '冷会话唤醒并完成 /btw',
    )
    expect(spawnCount).toBeGreaterThan(spawnsBeforeColdBtw)
    const coldAnswer = eventsC
      .filter(
        (e): e is Extract<KernelEvent, { kind: 'btw.state' }> =>
          e.kind === 'btw.state' && e.data.requestId === 'req-cold-c' && e.data.state === 'streaming',
      )
      .map((e) => e.data.delta ?? '')
      .join('')
    expect(coldAnswer).toBe('冷唤醒命中历史事实777')

    // 关闭旁路分叉并断开 Client C，让 Executor 再次退回冷态后归档该会话
    clientC.send({ type: 'btw.close', session: sessionId, forkId: 'fork-cold-c' })
    clientC.close()
    await waitUntil(() => started.manager.executors().length === 0, '二次退回冷态')

    const store = createRecordsStore({ dataDir: magic.base, workspace: [realWs] })
    try {
      store.setSessionArchived(sessionId, true)
    } finally {
      store.close()
    }

    // 6. 对已归档冷会话发送 btw.ask：必须直接返回 failed + beforeFirstToken: true 且零会话 Executor 派生
    const clientD = await connectManager(paths.socket, { cwd: realWs })
    expect(clientD).toBeDefined()
    if (clientD === undefined) return
    clients.push(clientD)

    const spawnsBeforeArchived = spawnCount
    const eventsD: KernelEvent[] = []
    clientD.onEvent((ev) => eventsD.push(ev))

    clientD.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'fork-archived-d',
      requestId: 'req-archived-d',
      text: '向已归档会话发起旁路提问',
    })

    const archivedFailure = await waitUntil(
      () =>
        eventsD.find(
          (e): e is Extract<KernelEvent, { kind: 'btw.state' }> =>
            e.kind === 'btw.state' && e.data.requestId === 'req-archived-d' && e.data.state === 'failed',
        ),
      '已归档会话立即拒止 btw.ask',
    )
    expect(archivedFailure.data.beforeFirstToken).toBe(true)
    expect(archivedFailure.data.reason).toContain('归档')
    expect(spawnCount).toBe(spawnsBeforeArchived)
    expect(started.manager.executors().some((e) => e.session === sessionId)).toBe(false)
  })

  test('冷唤醒竞态与多窗口写位保护：瞬时关窗不残留幽灵进程，旁路冷唤醒不抢夺兄弟窗口写锁，且热态 paths.list/skills.list 零写 records_meta', async () => {
    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) {
          return sseResponse(model, ['自动标题'])
        }
        const fullText = extractRequestText(body)
        if (fullText.includes(BTW_INSTRUCTION_MARKER)) {
          return sseResponse(model, ['只读观察者旁路回答'])
        }
        return sseResponse(model, ['主写窗口正常推进完成'])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-3-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    writeFileSync(join(realWs, 'README.md'), '# hello', 'utf8')

    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-local',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-main' },
        },
      }),
      'utf8',
    )

    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({}),
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 120,
      stopKillMs: 120,
      probeIntervalMs: 25,
      keepAliveMs: 80,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)

    const clients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of clients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    // 1. 建立会话并在热态 Executor 上调用 paths.list / skills.list，验证事件 id===0 且不递增 SQLite records_meta.next_id
    const seedClient = await connectManager(paths.socket, { cwd: realWs })
    expect(seedClient).toBeDefined()
    if (seedClient === undefined) return
    clients.push(seedClient)

    const seedEvents: KernelEvent[] = []
    let sessionId = ''
    seedClient.onTarget((next) => {
      if (next) sessionId = next
    })
    seedClient.onEvent((ev) => {
      seedEvents.push(ev)
      if (ev.session && sessionId === '') sessionId = ev.session
    })
    seedClient.send({ type: 'input.submit', ref: 'seed-main', text: '初始化主会话', purpose: 'current' })
    await waitUntil(() => sessionId !== '' && seedEvents.some((e) => e.kind === 'turn.end'), '初始化主会话完成')

    const readMetaNextId = (): string | undefined => {
      const db = readDatabase(join(magic.base, 'records.db'))
      try {
        return db.meta.find((row) => row.key === 'next_id')?.value
      } finally {
        db.close()
      }
    }

    const nextIdBeforeReadCatalogs = readMetaNextId()
    seedEvents.length = 0
    seedClient.send({ type: 'paths.list', query: '' })
    seedClient.send({ type: 'skills.list' })
    await waitUntil(
      () =>
        seedEvents.some((e) => e.kind === 'paths.catalog') &&
        seedEvents.some((e) => e.kind === 'skills.catalog'),
      '热态收到 paths.catalog 与 skills.catalog',
    )
    expect(seedEvents.find((e) => e.kind === 'paths.catalog')?.id).toBe(0)
    expect(seedEvents.find((e) => e.kind === 'skills.catalog')?.id).toBe(0)
    expect(readMetaNextId()).toBe(nextIdBeforeReadCatalogs)

    // 断开使会话退回冷态
    seedClient.close()
    await waitUntil(() => started.manager.executors().length === 0, '退回冷态')

    // 2. 两个终端窗口同时打开该冷态空闲会话
    const window1 = await connectManager(paths.socket, { cwd: realWs, session: sessionId })
    const window2 = await connectManager(paths.socket, { cwd: realWs, session: sessionId })
    expect(window1).toBeDefined()
    expect(window2).toBeDefined()
    if (window1 === undefined || window2 === undefined) return
    clients.push(window1, window2)

    const events1: KernelEvent[] = []
    const events2: KernelEvent[] = []
    const lines2: string[] = []
    window1.onEvent((e) => events1.push(e))
    window2.onEvent((e) => events2.push(e))
    window2.onLine((line) => lines2.push(line))

    // 2a. Window 1 先测试同一拍冷唤醒 btw.ask + 立即 btw.close：不得残留幽灵 Executor
    window1.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'ghost-fork',
      requestId: 'ghost-req',
      text: '刚打开立即关窗',
    })
    window1.send({ type: 'btw.close', session: sessionId, forkId: 'ghost-fork' })
    await waitUntil(() => started.manager.executors().length === 0, '瞬时关窗零幽灵进程')

    // 2b. Window 1 正常发起只读 /btw 冷唤醒：不得向 Window 2 刷占用提示，也不得抢占主会话写锁
    window1.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'observer-fork',
      requestId: 'observer-req',
      text: '只读看一眼架构',
    })
    await waitUntil(
      () =>
        events1.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'observer-req' && e.data.state === 'completed',
        ),
      'Window 1 只读旁路完成',
    )
    expect(lines2).toEqual([])

    // Window 2 此时发送正常主会话输入：必须成功接管写位并完成轮次，零报错拦截
    window2.send({
      type: 'input.submit',
      ref: 'w2-write-1',
      text: 'Window 2 继续推进主任务',
      purpose: 'current',
    })
    await waitUntil(() => events2.some((e) => e.kind === 'turn.end'), 'Window 2 主任务提交并完成')
    expect(lines2).toEqual([])
  })

  test('第 2 轮盲测回归：冷唤醒全库 20 表绝对零写入、--model 覆盖透传、只读观察者 input.settled 拒执回执、冷态活跃 Worktree 路径解析与 Cluster 远端防幽灵失败帧', async () => {
    const recordedModels: Array<{ readonly model: string; readonly isBtw: boolean }> = []
    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) {
          return sseResponse(model, ['冷唤醒回归标题'])
        }
        const isBtw = extractRequestText(body).includes(BTW_INSTRUCTION_MARKER)
        recordedModels.push({ model, isBtw })
        return sseResponse(model, [isBtw ? `旁路[${model}]` : `主线[${model}]`])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-r2-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    const wtDir = join(root, 'wt-active')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    mkdirSync(wtDir, { recursive: true })
    const realWs = realpathSync(ws)
    const realWt = realpathSync(wtDir)
    writeFileSync(join(realWs, 'main-only.ts'), 'export const MAIN = 1;\n', 'utf8')
    writeFileSync(join(realWt, 'worktree-only.ts'), 'export const WT = 2;\n', 'utf8')

    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-r2',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-pro' },
        },
      }),
      'utf8',
    )

    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({}),
      coding: {
        materialsProvider: {
          create: ({ workspace }) => ({
            candidates: async () => {
              const activeRoot = workspace.roots()[0] ?? realWs
              const entries = readdirSync(activeRoot)
              return {
                rows: entries.map((name) => ({
                  path: join(activeRoot, name),
                  display: name,
                  kind: 'file' as const,
                  external: false,
                })),
              }
            },
            load: async () => ({ ok: true as const, materials: [] }),
          }),
        },
      },
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 120,
      stopKillMs: 120,
      probeIntervalMs: 25,
      keepAliveMs: 80,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)

    const clients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of clients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    // 建立主会话并等待标题生成彻底落盘后退回冷态
    const seed = await connectManager(paths.socket, { cwd: realWs })
    expect(seed).toBeDefined()
    if (seed === undefined) return
    clients.push(seed)
    let sessionId = ''
    const seedEvs: KernelEvent[] = []
    seed.onTarget((t) => {
      if (t) sessionId = t
    })
    seed.onEvent((e) => {
      seedEvs.push(e)
      if (e.session && sessionId === '') sessionId = e.session
    })
    seed.send({ type: 'input.submit', ref: 'r2-seed', text: '建立基线会话', purpose: 'current' })
    await waitUntil(() => sessionId !== '' && seedEvs.some((e) => e.kind === 'turn.end'), '基线会话完成')
    await new Promise((r) => setTimeout(r, 80))
    seed.close()
    await waitUntil(() => started.manager.executors().length === 0, '基线退回冷态')

    // 为该冷会话登记一个活跃 Git Worktree，验证冷态观察面 paths.list 命中活跃 Worktree 根
    {
      const tempStore = createRecordsStore({ dataDir: magic.base, workspace: [realWs] })
      try {
        const proj = tempStore.worktrees.ensureProject({
          id: 'proj-wt-1',
          primaryRoot: realWs,
          name: 'proj',
          now: 1000,
        })
        const wtRec = tempStore.worktrees.upsertWorktree({
          id: 'wt-1',
          projectId: proj.id,
          repoCommonDir: join(realWs, '.git'),
          repoName: 'ws',
          alias: 'wt-active',
          path: realWt,
          branch: 'feat/wt',
          managed: true,
          ownerWorkRoot: sessionId,
          createdAt: 1000,
          updatedAt: 1000,
          state: 'active',
        })
        tempStore.worktrees.setSessionActiveWorktree(sessionId, wtRec.id)
      } finally {
        tempStore.close()
      }
    }

    const snapshotAllSqliteTables = (): Record<string, unknown[]> => {
      const db = new Database(join(magic.base, 'records.db'), { readonly: true })
      try {
        const names = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map((r) => r.name)
        const snap: Record<string, unknown[]> = {}
        for (const name of names) {
          snap[name] = db.query(`SELECT * FROM "${name}"`).all()
        }
        return snap
      } finally {
        db.close()
      }
    }

    // 1) 冷会话带 `--model arcane` (`switch: { choice: 'arcane' }`) 连接，执行 paths.list + /btw + btw.close：
    //    - paths.catalog 命中活跃 Worktree 下的 `worktree-only.ts`；
    //    - /btw 使用 `m-pro`（arcane）而非旧的 `m-main`；
    //    - 全库 20 张 SQLite 表（含 events / records_meta / runs / sessions）快照 100% 零差异！
    recordedModels.length = 0
    const win1 = await connectManager(paths.socket, {
      cwd: realWs,
      session: sessionId,
      switch: { choice: 'arcane' },
    })
    expect(win1).toBeDefined()
    if (win1 === undefined) return
    clients.push(win1)
    const ev1: KernelEvent[] = []
    win1.onEvent((e) => ev1.push(e))
    await waitUntil(() => ev1.some((e) => e.kind === 'session.history' && e.data.done), 'win1 历史加载完成')

    const beforeColdBtw = snapshotAllSqliteTables()
    expect(Object.keys(beforeColdBtw).length).toBeGreaterThanOrEqual(20)

    ev1.length = 0
    win1.send({ type: 'paths.list', query: '' })
    win1.send({
      type: 'btw.ask',
      session: sessionId,
      forkId: 'fork-r2-cold',
      requestId: 'req-r2-cold',
      text: '冷唤醒全表零写入与 --model 校验',
    })
    await waitUntil(
      () =>
        ev1.some((e) => e.kind === 'paths.catalog') &&
        ev1.some((e) => e.kind === 'btw.state' && e.data.requestId === 'req-r2-cold' && e.data.state === 'completed'),
      '冷唤醒 /btw 与 paths.catalog 完成',
    )
    const pathsEv = ev1.find((e): e is Extract<KernelEvent, { kind: 'paths.catalog' }> => e.kind === 'paths.catalog')
    expect(pathsEv?.data.rows.map((r) => r.display)).toContain('worktree-only.ts')

    win1.send({ type: 'btw.close', session: sessionId, forkId: 'fork-r2-cold' })
    await new Promise((r) => setTimeout(r, 30))
    const afterColdBtw = snapshotAllSqliteTables()
    expect(afterColdBtw).toEqual(beforeColdBtw)

    // 2) 被动观察窗口 win2 连接浏览同一会话：不得劫持 writerConn；win1 紧接着发送主任务 input.submit 必须沿用 `m-pro` 并正常完成！
    const win2 = await connectManager(paths.socket, { cwd: realWs, session: sessionId })
    expect(win2).toBeDefined()
    if (win2 === undefined) return
    clients.push(win2)
    const ev2: KernelEvent[] = []
    win2.onEvent((e) => ev2.push(e))
    await waitUntil(() => ev2.some((e) => e.kind === 'session.history' && e.data.done), 'win2 历史加载完成')

    ev1.length = 0
    win1.send({
      type: 'input.submit',
      ref: 'win1-main-submit',
      text: '继续推进主线并使用 arcane 模型',
      purpose: 'current',
    })
    await waitUntil(() => ev1.some((e) => e.kind === 'turn.end'), 'win1 主线提交正常完成')
    expect(recordedModels).toEqual([
      { model: 'm-pro', isBtw: true },
      { model: 'm-pro', isBtw: false },
    ])

    // 此时 win1 持有活跃 Executor 写位，只读观察者 win2 尝试提交主任务输入时必须收到明确的 input.settled { ok: false, keepDraft: true }
    ev2.length = 0
    win2.send({
      type: 'input.submit',
      ref: 'win2-readonly-blocked',
      text: '只读窗口误提交',
      purpose: 'current',
    })
    await waitUntil(
      () =>
        ev2.some(
          (e) =>
            e.kind === 'input.settled' &&
            e.data.ref === 'win2-readonly-blocked' &&
            e.data.ok === false,
        ),
      '只读窗口收到 input.settled 拒执回执',
    )

    // 3) Cluster 远端节点 /btw：重入 btw.ask 拒止不覆盖在途 requestId，远端退役推送 forkTerminated 后切换 target 零幽灵失败帧
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r2c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r2c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    writeFileSync(
      join(magicEntry.base, CONFIG_FILE_NAME),
      JSON.stringify({ dataDir: magicEntry.base, workspaceRoots: [wsEntry], providers: {} }),
      'utf8',
    )
    writeFileSync(
      join(magicWorker.base, CONFIG_FILE_NAME),
      JSON.stringify({ dataDir: magicWorker.base, workspaceRoots: [wsWorker], providers: {} }),
      'utf8',
    )

    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryNode', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerNode',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(
      clusterCleanups,
      entryNode,
      workerNode,
      `127.0.0.1:${portWorker}`,
      'WorkerNode',
    )

    const rawClient = await connectRawClient(clusterCleanups, runPathsOf(magicEntry, '/tmp').socket)
    rawClient.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
    })
    await waitUntil(() => rawClient.received.some((m) => m.t === 'welcome'), 'cluster remote welcome')
    rawClient.send({
      t: 'cmd',
      gen: null,
      cmd: { type: 'input.submit', ref: 'cluster-init', text: '建立远端会话', purpose: 'current' },
    })
    await waitUntil(
      () =>
        rawClient.received.some(
          (m) => m.t === 'ev' && m.event.kind === 'input.settled' && m.event.data.ref === 'cluster-init',
        ),
      'cluster remote session created',
    )
    const remoteTarget = [...rawClient.received]
      .reverse()
      .find((m): m is Extract<ManagerToClient, { t: 'target' }> => m.t === 'target' && m.session !== null)
    const remoteSession = remoteTarget!.session!
    const workerSpawn = workerNode.spawns.find((s) => s.session === remoteSession) ?? workerNode.spawns.at(-1)!

    rawClient.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: remoteSession,
        forkId: 'fork-cluster-1',
        requestId: 'req-cluster-1',
        text: '远端第1问',
      },
    })
    await waitUntil(
      () => workerSpawn.received.some((m) => m.t === 'btw.ask' && m.requestId === 'req-cluster-1'),
      'worker 收到 btw.ask',
    )
    workerSpawn.emit({
      t: 'btw.state',
      payload: { forkId: 'fork-cluster-1', requestId: 'req-cluster-1', state: 'streaming', delta: '半截回答' },
    })
    // 重入发送 req-cluster-2 被 Worker 拒止，不得覆盖 Entry 侧记录的在途 req-cluster-1
    rawClient.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: remoteSession,
        forkId: 'fork-cluster-1',
        requestId: 'req-cluster-2',
        text: '重入误发',
      },
    })
    await waitUntil(
      () =>
        rawClient.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.requestId === 'req-cluster-2' &&
            m.event.data.state === 'failed',
        ),
      '重入请求被拒止',
    )

    // 远端 Worker Executor 退役：客户端收到针对在途 req-cluster-1 的 forkTerminated 终态；随后切换 target 到本地绝不再补发幽灵 btw.state
    workerSpawn.exit('远端进程退出')
    await waitUntil(
      () =>
        rawClient.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.requestId === 'req-cluster-1' &&
            m.event.data.forkTerminated === true,
        ),
      '客户端收到远端退役 forkTerminated 通知',
    )
    const countBeforeSwitch = rawClient.received.length
    rawClient.send({ t: 'target.switch', requestId: 'sw-local', workspace: wsEntry })
    await waitUntil(
      () => rawClient.received.some((m) => m.t === 'target.switched' && m.requestId === 'sw-local'),
      '切换回本地节点',
    )
    const ghostBtwStates = rawClient.received
      .slice(countBeforeSwitch)
      .filter((m) => m.t === 'ev' && m.event.kind === 'btw.state')
    expect(ghostBtwStates).toEqual([])
  })

  test('第 3 轮盲测回归：失效 Worktree 冷态 /btw 零写库、含 pending 待办冷会话保活按期回收、协作子成员切模刷新旁路、热态 model.list 零写 records_meta、runtime.read 隔离空闲旁路及 Cluster 拒执 session.open 状态同步', async () => {
    const btwModels: string[] = []
    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) return sseResponse(model, ['第3轮回归标题'])
        const isBtw = extractRequestText(body).includes(BTW_INSTRUCTION_MARKER)
        if (isBtw) btwModels.push(model)
        return sseResponse(model, [isBtw ? `旁路[${model}]` : `主线[${model}]`])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-r3-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const vanishedWtPath = join(root, 'wt-deleted-on-disk')

    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    const writeCfg = (extraTag?: string) => {
      writeFileSync(
        join(magic.base, CONFIG_FILE_NAME),
        JSON.stringify({
          dataDir: magic.base,
          workspaceRoots: [realWs],
          providers: {
            local: {
              protocol: 'chat-completions',
              baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
              apiKey: 'sk-test-r3',
              ...(extraTag === undefined ? {} : { name: extraTag }),
            },
          },
          models: {
            default: { provider: 'local', model: 'm-main' },
            cantrip: { provider: 'local', model: 'm-fast' },
            spell: { provider: 'local', model: 'm-main' },
            arcane: { provider: 'local', model: 'm-pro' },
          },
          defaultTier: 'spell',
        }),
        'utf8',
      )
    }
    writeCfg()

    let reconcileCalls = 0
    const liveSpawned = new Map<string, { readonly session: string | null; readonly readonlyWake: boolean }>()
    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      coding: {
        createWorkspaceIsolation: ({ store, now }) => ({
          promptInfo: (input) => ({
            primaryRoot: input.primaryRoot,
            activeRoot: input.activeRoot,
            git: input.git,
            ...(input.alias === undefined ? {} : { alias: input.alias }),
            ...(input.managed === undefined ? {} : { managed: input.managed }),
          }),
          list: async ({ primaryRoot, activeRoot }) => ({
            primaryRoot,
            activeRoot: activeRoot ?? primaryRoot,
            activeWorktreeId: null,
            multiRepo: false,
            repos: [],
            worktrees: [],
          }),
          reconcileSession: async ({ session, primaryRoot }) => {
            reconcileCalls += 1
            const wtId = store.getSessionActiveWorktree(session)
            const wt = wtId === null ? undefined : store.getWorktree(wtId)
            if (wt !== undefined && !existsSync(wt.path)) {
              store.markWorktreeRemoved(wt.id, now())
              store.setSessionActiveWorktree(session, null)
              return {
                activeRoot: primaryRoot,
                worktreeId: null,
                git: null,
                fallbackReason: '原工作树已不存在，已自动回到主工作区',
              }
            }
            return { activeRoot: wt?.path ?? primaryRoot, worktreeId: wt?.id ?? null, git: null }
          },
        }),
      },
      launch: {
        spawn(request: ExecutorSpawn): ExecutorSpawned {
          liveSpawned.set(request.executionId, {
            session: request.session,
            readonlyWake: request.readonlyWake === true,
          })
          const inner = createRealExecutorLauncher({}).spawn(request)
          return {
            ...inner,
            onExit(fn) {
              inner.onExit((why) => {
                liveSpawned.delete(request.executionId)
                fn(why)
              })
            },
          }
        },
      },
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 100,
      stopKillMs: 100,
      probeIntervalMs: 25,
      keepAliveMs: 80,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)

    const clients: ManagerClient[] = []
    const observerCleanups: CleanupStack = []
    cleanups.push(async () => {
      await runCleanups(observerCleanups)
      for (const c of clients) c.close()
      started.manager.stop('r3 done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    const sVanish = 's-r3-wt-vanish'
    const sPending = 's-r3-pending-keepalive'
    const sCollabRoot = 's-r3-collab-root'
    const sCollabSub = 's-r3-collab-sub'
    {
      const store = createRecordsStore({ dataDir: magic.base, workspace: [realWs] })
      try {
        for (const sid of [sVanish, sPending, sCollabRoot, sCollabSub]) {
          store.createSession(sid, 1000)
          store.anchorSessionWorkspace(sid, [realWs])
          store.setSessionModel(sid, 'm-main', 'local')
          const svc = store.serviceFor(sid)
          svc.appendEntry({ kind: 'user', content: { text: `历史提问 ${sid}` }, at: 1001 })
          svc.appendEntry({ kind: 'assistant', content: { text: `历史回答 ${sid}` }, at: 1002 })
        }

        // 1) sVanish 绑定一个磁盘上已不存在的活跃 Worktree
        const proj = store.worktrees.ensureProject({
          id: 'proj-vanish',
          primaryRoot: realWs,
          name: 'ws',
          now: 1000,
        })
        store.worktrees.upsertWorktree({
          id: 'wt-vanished',
          projectId: proj.id,
          repoCommonDir: join(realWs, '.git'),
          repoName: 'ws',
          alias: 'wt-vanished',
          path: vanishedWtPath,
          branch: 'feat/gone',
          managed: true,
          ownerWorkRoot: sVanish,
          state: 'active',
          createdAt: 1000,
          updatedAt: 1000,
        })
        store.worktrees.setSessionActiveWorktree(sVanish, 'wt-vanished')

        // 2) sPending 含有一条未消费的 pending 输入账本行
        store.serviceFor(sPending).inputs.accept(
          { ref: 'pending-r3-1', text: '排队未消费消息', purpose: 'next' },
          1005,
        )

        // 3) 协作组 + stopped 子成员
        store.collaboration.ensureCoordinator({ collabId: sCollabRoot, sessionId: sCollabRoot, at: 1000 })
        store.collaboration.registerWorker({
          collabId: sCollabRoot,
          name: 'reviewer',
          sessionId: sCollabSub,
          workspaceMode: 'inherit',
          at: 1001,
        })
        store.collaboration.updateMemberState(sCollabSub, { state: 'stopped', at: 1002 })
      } finally {
        store.close()
      }
    }

    const snapshotAllSqliteTables = (): Record<string, unknown[]> => {
      const db = new Database(join(magic.base, 'records.db'), { readonly: true })
      try {
        const names = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map((r) => r.name)
        const snap: Record<string, unknown[]> = {}
        for (const name of names) snap[name] = db.query(`SELECT * FROM "${name}"`).all()
        return snap
      } finally {
        db.close()
      }
    }

    // A) 失效 Worktree 冷态 /btw + 配置热重载：绝不触发写库的 reconcile，全库 20 表 100% 零改动
    const beforeVanish = snapshotAllSqliteTables()
    const cVanish = (await connectManager(paths.socket, { cwd: realWs, session: sVanish }))!
    clients.push(cVanish)
    const evVanish: KernelEvent[] = []
    cVanish.onEvent((e) => evVanish.push(e))
    await waitUntil(() => evVanish.some((e) => e.kind === 'session.history' && e.data.done), 'sVanish 历史加载')

    cVanish.send({
      type: 'btw.ask',
      session: sVanish,
      forkId: 'fork-vanish',
      requestId: 'req-vanish',
      text: '失效工作树冷态快问',
    })
    await waitUntil(
      () => evVanish.some((e) => e.kind === 'btw.state' && e.data.requestId === 'req-vanish' && e.data.state === 'completed'),
      '失效工作树 /btw 完成',
    )
    // 触发一次 config.json 变更热重载，验证 readonlyWake 仍不写 records_meta 或 events
    writeCfg('reloaded-provider')
    await new Promise((r) => setTimeout(r, 70))
    cVanish.send({ type: 'btw.close', session: sVanish, forkId: 'fork-vanish' })
    expect(reconcileCalls).toBe(0)
    expect(snapshotAllSqliteTables()).toEqual(beforeVanish)

    // 紧接着在只有空闲 readonlyWake 存活期间检查 native.runtime.read：canChangeData 应为 true 且 mcp 不含旁路幽灵会话
    const obs = await connectRawObserver(observerCleanups, started.manager, magic.base)
    obs.send({
      t: 'native.runtime.read',
      request: 'rt-r3-1',
    })
    await waitUntil(
      () => obs.received.some((m) => 'request' in m && m.request === 'rt-r3-1'),
      '收到 native.runtime.read 响应',
    )
    const rtReply = obs.received.find((m) => 'request' in m && m.request === 'rt-r3-1') as
      | { readonly canChangeData?: boolean; readonly mcp?: readonly unknown[] }
      | undefined
    expect(rtReply?.canChangeData).toBe(true)
    expect(rtReply?.mcp).toEqual([])
    obs.close()

    // B) 热态会话下发送 model.list 不推进 records_meta.next_id，且正常恢复 sVanish 时 reconcile 仍能执行并下发回退通知
    cVanish.send({ type: 'input.submit', ref: 'resume-vanish', text: '恢复主会话', purpose: 'current' })
    await waitUntil(() => evVanish.some((e) => e.kind === 'turn.end'), 'sVanish 主会话恢复完成')
    expect(reconcileCalls).toBeGreaterThanOrEqual(1)
    expect(
      evVanish.some(
        (e) => e.kind === 'worktree.catalog' && e.data.note?.includes('原工作树已不存在'),
      ),
    ).toBe(true)

    const metaBeforeModelList = snapshotAllSqliteTables()['records_meta']
    evVanish.length = 0
    cVanish.send({ type: 'model.list' })
    await waitUntil(() => evVanish.some((e) => e.kind === 'model.catalog'), '热态收到 model.catalog')
    expect(snapshotAllSqliteTables()['records_meta']).toEqual(metaBeforeModelList)
    cVanish.close()

    // C) 含 pending 输入账本行的冷会话 sPending 执行 /btw 并断连后，readonlyWake 进程在 keepAliveMs 后正常回收（零僵尸残留）
    const cPending = (await connectManager(paths.socket, { cwd: realWs, session: sPending }))!
    clients.push(cPending)
    const evPending: KernelEvent[] = []
    cPending.onEvent((e) => evPending.push(e))
    cPending.send({
      type: 'btw.ask',
      session: sPending,
      forkId: 'fork-pending',
      requestId: 'req-pending',
      text: '检查待办会话保活回收',
    })
    await waitUntil(
      () => evPending.some((e) => e.kind === 'btw.state' && e.data.requestId === 'req-pending' && e.data.state === 'completed'),
      'sPending /btw 完成',
    )
    cPending.send({ type: 'btw.close', session: sPending, forkId: 'fork-pending' })
    cPending.close()
    await waitUntil(
      () => ![...liveSpawned.values()].some((x) => x.session === sPending),
      '含 pending 待办冷会话的 readonlyWake 进程按期回收',
    )

    // D) 协作子成员冷态 /btw 缓存 readonlyWake 后执行 /model 切到 arcane，再次打开 /btw 立即使用新模型 m-pro
    btwModels.length = 0
    const cSub = (await connectManager(paths.socket, { cwd: realWs, session: sCollabSub }))!
    clients.push(cSub)
    const evSub: KernelEvent[] = []
    cSub.onEvent((e) => evSub.push(e))
    await waitUntil(() => evSub.some((e) => e.kind === 'session.history' && e.data.done), '子成员历史加载')

    cSub.send({
      type: 'btw.ask',
      session: sCollabSub,
      forkId: 'fork-sub-1',
      requestId: 'req-sub-1',
      text: '切模前第1次快问',
    })
    await waitUntil(
      () => evSub.some((e) => e.kind === 'btw.state' && e.data.requestId === 'req-sub-1' && e.data.state === 'completed'),
      '子成员切模前 /btw 完成',
    )
    cSub.send({ type: 'btw.close', session: sCollabSub, forkId: 'fork-sub-1' })

    evSub.length = 0
    cSub.send({ type: 'model.switch', choice: 'arcane' })
    await waitUntil(
      () =>
        evSub.some(
          (e) =>
            e.kind === 'collaboration.view' &&
            e.data.members.some((m) => m.member.name === 'reviewer' && m.member.model?.model === 'm-pro'),
        ),
      '子成员模型配置已更新为 m-pro',
    )

    cSub.send({
      type: 'btw.ask',
      session: sCollabSub,
      forkId: 'fork-sub-2',
      requestId: 'req-sub-2',
      text: '切模后第2次快问',
    })
    await waitUntil(
      () => evSub.some((e) => e.kind === 'btw.state' && e.data.requestId === 'req-sub-2' && e.data.state === 'completed'),
      '子成员切模后 /btw 完成',
    )
    expect(btwModels).toEqual(['m-main', 'm-pro'])
    cSub.send({ type: 'btw.close', session: sCollabSub, forkId: 'fork-sub-2' })
    cSub.close()

    // E) Cluster 远端 session.open 被拒时不提前抹除 Entry openBtwFork，且切回协作主会话时 Worker 正确回收子成员 Fork
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r3c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r3c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    writeFileSync(
      join(magicEntry.base, CONFIG_FILE_NAME),
      JSON.stringify({ dataDir: magicEntry.base, workspaceRoots: [wsEntry], providers: {} }),
      'utf8',
    )
    writeFileSync(
      join(magicWorker.base, CONFIG_FILE_NAME),
      JSON.stringify({ dataDir: magicWorker.base, workspaceRoots: [wsWorker], providers: {} }),
      'utf8',
    )

    // 在 Worker 预置协作主会话 + 子会话
    {
      const wStore = createRecordsStore({ dataDir: magicWorker.base, workspace: [wsWorker] })
      try {
        for (const sid of ['w-collab-root', 'w-collab-sub']) {
          wStore.createSession(sid, 1000)
          wStore.anchorSessionWorkspace(sid, [wsWorker])
          wStore.serviceFor(sid).appendEntry({ kind: 'user', content: { text: sid }, at: 1001 })
        }
        wStore.collaboration.ensureCoordinator({ collabId: 'w-collab-root', sessionId: 'w-collab-root', at: 1000 })
        wStore.collaboration.registerWorker({
          collabId: 'w-collab-root',
          name: 'helper',
          sessionId: 'w-collab-sub',
          workspaceMode: 'inherit',
          at: 1001,
        })
        wStore.collaboration.updateMemberState('w-collab-sub', { state: 'stopped', at: 1002 })
      } finally {
        wStore.close()
      }
    }

    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryR3', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerR3',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(
      clusterCleanups,
      entryNode,
      workerNode,
      `127.0.0.1:${portWorker}`,
      'WorkerR3',
    )

    const rawClient = await connectRawClient(clusterCleanups, runPathsOf(magicEntry, '/tmp').socket)
    rawClient.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w-collab-root',
    })
    await waitUntil(() => rawClient.received.some((m) => m.t === 'welcome'), 'cluster r3 welcome')

    // 连接选在 w-collab-root 上，对子会话 w-collab-sub 发起 /btw
    rawClient.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: 'w-collab-sub',
        forkId: 'fork-r3-sub',
        requestId: 'req-r3-sub-1',
        text: '子成员跨节点快问',
      },
    })
    await waitUntil(
      () => workerNode.spawns.some((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'fork-r3-sub')),
      'worker 收到子成员 btw.ask',
    )
    const subSpawn = workerNode.spawns.find((s) =>
      s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'fork-r3-sub'),
    )!

    // 1) 发送不存在会话的 session.open（被 Worker 拒绝）：Worker 未关闭 fork-r3-sub，切回本地时 Entry 仍须发出 forkTerminated 结算
    rawClient.send({ t: 'cmd', gen: null, cmd: { type: 'session.open', session: 'non-existent-session' } })
    await waitUntil(
      () => rawClient.received.some((m) => m.t === 'line' && m.text.includes('不可达')),
      'Worker 拒绝不可达 session.open',
    )
    expect(subSpawn.received.some((m) => m.t === 'btw.close' && m.forkId === 'fork-r3-sub')).toBe(false)

    // 2) 发送 session.open('w-collab-root') 切回主会话：Worker retarget 必须自动向 subSpawn 下发 btw.close 回收子成员 Fork
    rawClient.send({ t: 'cmd', gen: null, cmd: { type: 'session.open', session: 'w-collab-root' } })
    await waitUntil(
      () => subSpawn.received.some((m) => m.t === 'btw.close' && m.forkId === 'fork-r3-sub'),
      'Worker 在切回协作主会话时自动回收子成员 Fork',
    )
  }, 20_000)

  test('第 4 轮盲测回归：stdio MCP 冷态 /btw 零写 runs 且崩溃回收子进程、全局 mcpCatalog 隔离、环境变量 API Key 透传防串扰、未就绪成员切模与 Cluster 协作主会话重绑不断链', async () => {
    // --- Part A: stdio MCP + 真实子进程冷态 /btw 零写 SQLite runs 表 + SIGKILL 崩溃回收 MCP 子进程 + mcpCatalog 隔离 ---
    const mcpRoot = mkdtempSync(join(tmpdir(), 'magic-btw-r4-mcp-'))
    const mcpHome = join(mcpRoot, 'home')
    const mcpWs = join(mcpRoot, 'ws')
    mkdirSync(mcpHome, { recursive: true })
    mkdirSync(mcpWs, { recursive: true })
    const realMcpWs = realpathSync(mcpWs)
    const mcpMagic = resolveMagicHome({ MAGIC_HOME: undefined }, mcpHome)
    mkdirSync(mcpMagic.base, { recursive: true })

    const mcpPidFile = join(mcpRoot, 'mcp.pid')
    const mcpScript = join(mcpRoot, 'mini-mcp.cjs')
    writeFileSync(
      mcpScript,
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(mcpPidFile)}, String(process.pid));
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mini-mcp', version: '1.0.0' },
          },
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] },
        }) + '\\n');
      }
    } catch {}
  }
});
setInterval(() => {}, 10000);
`,
      'utf8',
    )

    const mcpProviderServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.method === 'GET') return Response.json({ object: 'list', data: [] })
        const body = (await req.json()) as Record<string, unknown>
        return sseResponse(String(body['model']), ['MCP_COLD_BTW_OK'])
      },
    })
    cleanups.push(() => mcpProviderServer.stop(true))

    const writeMcpCfg = (tag: string) => {
      writeFileSync(
        join(mcpMagic.base, CONFIG_FILE_NAME),
        JSON.stringify({
          providers: {
            local: {
              name: `Local-${tag}`,
              protocol: 'chat-completions',
              baseURL: `http://127.0.0.1:${mcpProviderServer.port}/v1`,
              apiKey: 'sk-mcp-local',
            },
          },
          models: {
            default: { provider: 'local', model: 'm-main' },
            spell: { provider: 'local', model: 'm-main' },
          },
          defaultTier: 'spell',
          mcp: {
            servers: {
              mini: { command: process.execPath, args: [mcpScript] },
            },
          },
        }),
        'utf8',
      )
    }
    writeMcpCfg('v1')

    const sMcpCold = 's-r4-mcp-cold'
    {
      const tempStore = createRecordsStore({ dataDir: mcpMagic.base, workspace: [realMcpWs] })
      try {
        tempStore.createSession(sMcpCold, 1000)
        tempStore.anchorSessionWorkspace(sMcpCold, [realMcpWs])
        tempStore.setSessionModel(sMcpCold, 'm-main', 'local')
        const svc = tempStore.serviceFor(sMcpCold)
        svc.appendEntry({ kind: 'user', content: { text: '你好' }, at: 1001 })
        svc.appendEntry({ kind: 'assistant', content: { text: '世界' }, at: 1002 })
        tempStore.runs.upsert({
          id: 'hist-run-r4',
          session: sMcpCold,
          state: 'stopped',
          startedAt: 1000,
          updatedAt: 1005,
          endedAt: 1005,
          stopReason: 'completed',
          exitCode: 0,
          turn: 1,
          step: 1,
          workspace: [realMcpWs],
        })
      } finally {
        tempStore.close()
      }
    }

    const readSqliteSnapshot = (baseDir: string) => {
      const db = new Database(join(baseDir, 'records.db'), { readonly: true })
      try {
        const dataVersion = (db.query('PRAGMA data_version').get() as { data_version: number }).data_version
        const tables = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map((r) => r.name)
        const rows: Record<string, unknown[]> = {}
        for (const t of tables) rows[t] = db.query(`SELECT * FROM "${t}"`).all()
        return { dataVersion, rows }
      } finally {
        db.close()
      }
    }

    const mcpPaths = runPathsOf(mcpMagic, '/tmp')
    const realLauncher = createProcessLauncher()
    const childHandles: ExecutorSpawned[] = []
    let trackedMcpPid: number | undefined
    const mcpStarted = await startManager({
      paths: mcpPaths,
      magic: mcpMagic,
      launch: {
        claim: (id, link) => realLauncher.claim?.(id, link) ?? false,
        spawn(req) {
          const sp = realLauncher.spawn(req)
          childHandles.push(sp)
          return sp
        },
      },
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 100,
      stopKillMs: 100,
      probeIntervalMs: 25,
      keepAliveMs: 5_000,
    })
    if (mcpStarted.role !== 'manager') throw new Error(`expected manager, got ${mcpStarted.role}`)
    const mcpClients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of mcpClients) c.close()
      mcpStarted.manager.stop('r4 mcp done')
      await mcpStarted.manager.waitUntilExit()
      if (trackedMcpPid !== undefined) {
        try {
          process.kill(trackedMcpPid, 'SIGKILL')
        } catch {
          /* already reaped */
        }
      }
      rmSync(mcpPaths.dir, { recursive: true, force: true })
      rmSync(mcpRoot, { recursive: true, force: true })
    })

    const snapBeforeMcpBtw = readSqliteSnapshot(mcpMagic.base)
    const cMcp = await connectManager(mcpPaths.socket, { cwd: realMcpWs, session: sMcpCold })
    expect(cMcp).toBeDefined()
    if (cMcp === undefined) return
    mcpClients.push(cMcp)
    const mcpEvs: KernelEvent[] = []
    cMcp.onEvent((e) => mcpEvs.push(e))
    cMcp.send({
      type: 'btw.ask',
      session: sMcpCold,
      forkId: 'f-r4-mcp',
      requestId: 'req-r4-mcp-1',
      text: '验证带 stdio MCP 冷态旁路零写 runs 表',
    })
    await waitUntil(
      () =>
        mcpEvs.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'req-r4-mcp-1' && e.data.state === 'completed',
        ),
      'stdio MCP 冷态 /btw 完成',
    )
    // 触发配置热重载并等待超过 RUNS_SAVE_MS（200ms），验证只读旁路实例绝不污染全局 mcpCatalog 或写 runs 表
    writeMcpCfg('v2')
    await new Promise((r) => setTimeout(r, 260))

    expect(existsSync(mcpPidFile)).toBe(true)
    trackedMcpPid = Number(readFileSync(mcpPidFile, 'utf8').trim())
    expect(trackedMcpPid).toBeGreaterThan(0)

    const cColdObserver = await connectManager(mcpPaths.socket, { cwd: realMcpWs, session: sMcpCold })
    expect(cColdObserver).toBeDefined()
    if (cColdObserver === undefined) return
    mcpClients.push(cColdObserver)
    // MCP 由 Engine 主进程统一托管：无论冷态 /btw 是否启动或崩溃，全局目录均由 Manager 维持 available。
    expect(cColdObserver.mcp.find((m) => m.server === 'mini')?.state.status).toBe('available')
    const obsEvs: KernelEvent[] = []
    cColdObserver.onEvent((e) => obsEvs.push(e))
    cColdObserver.send({ type: 'mcp.list' })
    await waitUntil(() => obsEvs.some((e) => e.kind === 'mcp.catalog'), '冷会话 mcp.list 返回')
    const mcpListEv = obsEvs.findLast(
      (e): e is Extract<KernelEvent, { kind: 'mcp.catalog' }> => e.kind === 'mcp.catalog',
    )
    expect(mcpListEv?.data.servers.find((s) => s.server === 'mini')?.state.status).toBe('available')

    const snapDuringMcpBtw = readSqliteSnapshot(mcpMagic.base)
    expect(snapDuringMcpBtw).toEqual(snapBeforeMcpBtw)

    // 强杀 readonlyWake 子进程（模拟 OOM / SIGKILL 崩溃），验证不影响 Engine 托管的共享 stdio MCP 且 SQLite 仍零写入；
    // 停止 Engine Manager 后共享 stdio MCP 子进程才被彻底回收。
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(childHandles.length).toBe(1)
    childHandles[0]!.kill?.()
    await waitUntil(() => mcpStarted.manager.executors().length === 0, '崩溃 readonlyWake 已退场')
    expect(isPidAlive(trackedMcpPid!)).toBe(true)
    await new Promise((r) => setTimeout(r, 240))
    expect(readSqliteSnapshot(mcpMagic.base)).toEqual(snapBeforeMcpBtw)
    mcpStarted.manager.stop('r4 mcp verify reap')
    await mcpStarted.manager.waitUntilExit()
    await waitUntil(() => !isPidAlive(trackedMcpPid!), 'Engine 退出后共享 stdio MCP 子进程已被回收', 4_000)

    // --- Part B: 环境变量 API Key 冷态 /btw 透传与 WorkEnvironment 隔离 + 协作子成员未就绪切模与 --model 保护 ---
    const envRoot = mkdtempSync(join(tmpdir(), 'magic-btw-r4-env-'))
    const envHome = join(envRoot, 'home')
    const envWs = join(envRoot, 'ws')
    mkdirSync(envHome, { recursive: true })
    mkdirSync(envWs, { recursive: true })
    const realEnvWs = realpathSync(envWs)
    const envMagic = resolveMagicHome({ MAGIC_HOME: undefined }, envHome)
    mkdirSync(envMagic.base, { recursive: true })

    let holdHttpMcpInit = false
    let releaseHttpMcpInit: (() => void) | undefined
    let onHttpMcpInitEntered: (() => void) | undefined
    const httpMcpServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.method !== 'POST') return new Response('ok', { status: 200 })
        const msg = (await req.json()) as { id?: unknown; method?: string }
        if (msg.method === 'initialize') {
          onHttpMcpInitEntered?.()
          if (holdHttpMcpInit) {
            await new Promise<void>((r) => {
              releaseHttpMcpInit = r
            })
          }
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-mcp', version: '1.0.0' },
            },
          })
        }
        if (msg.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })
        }
        return new Response(null, { status: 202 })
      },
    })
    cleanups.push(() => {
      holdHttpMcpInit = false
      releaseHttpMcpInit?.()
      httpMcpServer.stop(true)
    })

    const authCalls: Array<{ auth: string; model: string }> = []
    const envLlmServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.method === 'GET') return Response.json({ object: 'list', data: [] })
        const auth = req.headers.get('authorization') ?? 'MISSING'
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'])
        authCalls.push({ auth, model })
        return sseResponse(model, [`MODEL=${model};AUTH=${auth}`])
      },
    })
    cleanups.push(() => envLlmServer.stop(true))

    writeFileSync(
      join(envMagic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        providers: {
          openai: {
            name: 'OpenAI',
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${envLlmServer.port}/v1`,
            auth: 'bearer',
            apiKeyEnv: 'OPENAI_API_KEY',
          },
        },
        models: {
          default: { provider: 'openai', model: 'm-main' },
          cantrip: { provider: 'openai', model: 'm-fast' },
          spell: { provider: 'openai', model: 'm-main' },
          arcane: { provider: 'openai', model: 'm-pro' },
        },
        defaultTier: 'spell',
        mcp: {
          servers: {
            httpMcp: { url: `http://127.0.0.1:${httpMcpServer.port}/mcp` },
          },
        },
      }),
      'utf8',
    )

    const sEnvResume = 's-r4-env-resume'
    const sCollabRoot = 's-r4-collab-root'
    const sCollabSub1 = 's-r4-collab-sub1'
    const sCollabSub2 = 's-r4-collab-sub2'
    {
      const tempStore = createRecordsStore({ dataDir: envMagic.base, workspace: [realEnvWs] })
      try {
        for (const sid of [sEnvResume, sCollabRoot, sCollabSub1, sCollabSub2]) {
          tempStore.createSession(sid, 1000)
          tempStore.anchorSessionWorkspace(sid, [realEnvWs])
          tempStore.setSessionModel(sid, 'm-main', 'openai')
          const svc = tempStore.serviceFor(sid)
          svc.appendEntry({ kind: 'user', content: { text: `seed ${sid}` }, at: 1001 })
          svc.appendEntry({ kind: 'assistant', content: { text: `ans ${sid}` }, at: 1002 })
        }
        tempStore.collaboration.ensureCoordinator({ collabId: sCollabRoot, sessionId: sCollabRoot, at: 1000 })
        tempStore.collaboration.updateMemberState(sCollabRoot, { state: 'waiting', at: 1002 })
        tempStore.collaboration.registerWorker({
          collabId: sCollabRoot,
          name: 'sub1',
          sessionId: sCollabSub1,
          workspaceMode: 'inherit',
          at: 1001,
        })
        tempStore.collaboration.updateMemberState(sCollabSub1, { state: 'waiting', at: 1002 })
        tempStore.collaboration.registerWorker({
          collabId: sCollabRoot,
          name: 'sub2',
          sessionId: sCollabSub2,
          workspaceMode: 'inherit',
          at: 1001,
        })
        tempStore.collaboration.updateMemberState(sCollabSub2, { state: 'waiting', at: 1002 })
      } finally {
        tempStore.close()
      }
    }

    const envPaths = runPathsOf(envMagic, '/tmp')
    let holdSub1Run = false
    let releaseSub1Run: (() => void) | undefined
    let onSub1RunEntered: (() => void) | undefined
    const baseEnvLauncher = createRealExecutorLauncher({
      beforeRun: async (request) => {
        if (holdSub1Run && request.session === sCollabSub1 && request.readonlyWake === true) {
          onSub1RunEntered?.()
          await new Promise<void>((resolve) => {
            releaseSub1Run = resolve
          })
        }
      },
    })
    cleanups.push(() => {
      holdSub1Run = false
      releaseSub1Run?.()
    })
    const spawnedEnvRecords: Array<{ session: string | null; readonlyWake: boolean; env: Record<string, string> }> = []
    const envStarted = await startManager({
      paths: envPaths,
      magic: envMagic,
      launch: {
        spawn(request: ExecutorSpawn): ExecutorSpawned {
          spawnedEnvRecords.push({
            session: request.session,
            readonlyWake: request.readonlyWake === true,
            env: { ...request.environment },
          })
          return baseEnvLauncher.spawn(request)
        },
      },
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 100,
      stopKillMs: 100,
      probeIntervalMs: 25,
      keepAliveMs: 80,
    })
    if (envStarted.role !== 'manager') throw new Error(`expected manager, got ${envStarted.role}`)
    const envClients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of envClients) c.close()
      envStarted.manager.stop('r4 env done')
      await envStarted.manager.waitUntilExit()
      rmSync(envPaths.dir, { recursive: true, force: true })
      rmSync(envRoot, { recursive: true, force: true })
    })

    // 1) --resume 冷态会话在无明文 apiKey、仅依赖客户端环境变量 MAGIC_OPENAI_API_KEY 时，btw.ask 正常透传环境且不污染后续真实写者环境
    const cObserver = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sEnvResume,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-observer-env' },
    })
    expect(cObserver).toBeDefined()
    if (cObserver === undefined) return
    envClients.push(cObserver)
    const obsBtwEvs: KernelEvent[] = []
    cObserver.onEvent((e) => obsBtwEvs.push(e))
    cObserver.send({
      type: 'btw.ask',
      session: sEnvResume,
      forkId: 'f-env-obs',
      requestId: 'r-env-obs-1',
      text: '环境变量密钥旁路快问',
    })
    await waitUntil(
      () =>
        obsBtwEvs.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'r-env-obs-1' && e.data.state === 'completed',
        ),
      '环境变量密钥冷态 /btw 完成',
    )
    expect(authCalls.some((c) => c.auth === 'Bearer sk-observer-env')).toBe(true)
    cObserver.send({ type: 'btw.close', session: sEnvResume, forkId: 'f-env-obs' })

    // 紧接着真实写者以另一套密钥连接并提交主任务（涵盖普通会话与未归档协作会话）
    const cWriterNorm = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sEnvResume,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-real-writer-norm' },
    })
    expect(cWriterNorm).toBeDefined()
    if (cWriterNorm === undefined) return
    envClients.push(cWriterNorm)
    const writerNormEvs: KernelEvent[] = []
    cWriterNorm.onEvent((e) => writerNormEvs.push(e))
    cWriterNorm.send({ type: 'input.submit', ref: 'w-norm-1', text: '真实写者推进主任务', purpose: 'current' })
    await waitUntil(() => writerNormEvs.some((e) => e.kind === 'turn.end'), '普通会话真实写者完成')
    expect(
      spawnedEnvRecords.find((r) => r.session === sEnvResume && !r.readonlyWake)?.env['MAGIC_OPENAI_API_KEY'],
    ).toBe('sk-real-writer-norm')

    // 未归档协作会话同样先做冷态 /btw、退场后再由真实写者提交
    cObserver.send({
      type: 'btw.ask',
      session: sCollabSub1,
      forkId: 'f-env-collab',
      requestId: 'r-env-collab-1',
      text: '协作子成员旁路快问',
    })
    await waitUntil(
      () =>
        obsBtwEvs.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'r-env-collab-1' && e.data.state === 'completed',
        ),
      '协作子成员冷态 /btw 完成',
    )
    cObserver.send({ type: 'btw.close', session: sCollabSub1, forkId: 'f-env-collab' })
    cObserver.close()
    cWriterNorm.close()
    await waitUntil(() => envStarted.manager.executors().length === 0, '前置执行者全部退场')

    const cWriterCollab = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sCollabRoot,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-real-writer-collab' },
    })
    expect(cWriterCollab).toBeDefined()
    if (cWriterCollab === undefined) return
    envClients.push(cWriterCollab)
    const writerCollabEvs: KernelEvent[] = []
    cWriterCollab.onEvent((e) => writerCollabEvs.push(e))
    cWriterCollab.send({ type: 'input.submit', ref: 'w-collab-1', text: '真实协作写者执行', purpose: 'current' })
    await waitUntil(() => writerCollabEvs.some((e) => e.kind === 'turn.end'), '协作会话真实写者完成')
    expect(
      spawnedEnvRecords.find((r) => r.session === sCollabRoot && !r.readonlyWake)?.env['MAGIC_OPENAI_API_KEY'],
    ).toBe('sk-real-writer-collab')
    cWriterCollab.close()
    await waitUntil(() => envStarted.manager.executors().length === 0, '协作写者退场')

    // 2) 协作子成员在 !ready 但已有活跃排队 /btw 时切换模型（pendingConfigures 保序刷新），且不篡改显式 --model cantrip 窗口
    let sub1RunEnteredResolve!: () => void
    const sub1RunEnteredPromise = new Promise<void>((r) => {
      sub1RunEnteredResolve = r
    })
    onSub1RunEntered = sub1RunEnteredResolve
    holdSub1Run = true

    const cSub1A = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sCollabSub1,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-sub-key' },
    })
    const cSub1B = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sCollabSub1,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-sub-key' },
    })
    expect(cSub1A && cSub1B).toBeDefined()
    if (cSub1A === undefined || cSub1B === undefined) return
    envClients.push(cSub1A, cSub1B)
    const sub1Evs: KernelEvent[] = []
    cSub1A.onEvent((e) => sub1Evs.push(e))

    cSub1A.send({
      type: 'btw.ask',
      session: sCollabSub1,
      forkId: 'f-preready-sub1',
      requestId: 'r-preready-1',
      text: '未就绪期间切模验证',
    })
    await sub1RunEnteredPromise
    cSub1B.send({ type: 'model.switch', choice: 'arcane' })
    await new Promise((r) => setTimeout(r, 40))
    holdSub1Run = false
    onSub1RunEntered = undefined
    releaseSub1Run?.()

    await waitUntil(
      () =>
        sub1Evs.some(
          (e) => e.kind === 'btw.state' && e.data.requestId === 'r-preready-1' && e.data.state === 'completed',
        ),
      '未就绪切模后的首轮 /btw 完成',
    )
    const streamedPreReady = sub1Evs
      .filter((e): e is Extract<KernelEvent, { kind: 'btw.state' }> => e.kind === 'btw.state')
      .map((e) => e.data.delta ?? '')
      .join('')
    expect(streamedPreReady).toContain('MODEL=m-pro')
    cSub1A.send({ type: 'btw.close', session: sCollabSub1, forkId: 'f-preready-sub1' })

    const cSub2Override = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sCollabSub2,
      switch: { choice: 'cantrip' },
      environment: { MAGIC_OPENAI_API_KEY: 'sk-sub-key' },
    })
    const cSub2Default = await connectManager(envPaths.socket, {
      cwd: realEnvWs,
      session: sCollabSub2,
      environment: { MAGIC_OPENAI_API_KEY: 'sk-sub-key' },
    })
    expect(cSub2Override && cSub2Default).toBeDefined()
    if (cSub2Override === undefined || cSub2Default === undefined) return
    envClients.push(cSub2Override, cSub2Default)
    const sub2Evs: KernelEvent[] = []
    cSub2Override.onEvent((e) => sub2Evs.push(e))

    cSub2Override.send({
      type: 'btw.ask',
      session: sCollabSub2,
      forkId: 'f-ov-before',
      requestId: 'r-ov-1',
      text: '验证显式 --model cantrip',
    })
    await waitUntil(
      () =>
        sub2Evs.some((e) => e.kind === 'btw.state' && e.data.requestId === 'r-ov-1' && e.data.state === 'completed'),
      '显式 --model cantrip 首问完成',
    )
    cSub2Override.send({ type: 'btw.close', session: sCollabSub2, forkId: 'f-ov-before' })
    cSub2Default.send({ type: 'model.switch', choice: 'arcane' })
    await new Promise((r) => setTimeout(r, 50))
    sub2Evs.length = 0
    cSub2Override.send({
      type: 'btw.ask',
      session: sCollabSub2,
      forkId: 'f-ov-after',
      requestId: 'r-ov-2',
      text: '验证默认切模后 --model cantrip 仍被保持',
    })
    await waitUntil(
      () =>
        sub2Evs.some((e) => e.kind === 'btw.state' && e.data.requestId === 'r-ov-2' && e.data.state === 'completed'),
      '显式 --model cantrip 次问完成',
    )
    const streamedOverrideAfter = sub2Evs
      .filter((e): e is Extract<KernelEvent, { kind: 'btw.state' }> => e.kind === 'btw.state')
      .map((e) => e.data.delta ?? '')
      .join('')
    expect(streamedOverrideAfter).toContain('MODEL=m-fast')

    // --- Part C: Cluster 远端协作主会话唤醒广播 `{ t: 'target', session: S_root }` 时不误擦除子成员 openBtwFork ---
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r4c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r4c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    for (const [m, w] of [
      [magicEntry, wsEntry],
      [magicWorker, wsWorker],
    ] as const) {
      writeFileSync(
        join(m.base, CONFIG_FILE_NAME),
        JSON.stringify({ dataDir: m.base, workspaceRoots: [w], providers: {} }),
        'utf8',
      )
    }
    {
      const workerStore = createRecordsStore({ dataDir: magicWorker.base, workspace: [wsWorker] })
      try {
        workerStore.createSession('w4-root', 1000)
        workerStore.anchorSessionWorkspace('w4-root', [wsWorker])
        workerStore.createSession('w4-sub', 1001)
        workerStore.anchorSessionWorkspace('w4-sub', [wsWorker])
        workerStore.collaboration.ensureCoordinator({ collabId: 'w4-root', sessionId: 'w4-root', at: 1000 })
        workerStore.collaboration.updateMemberState('w4-root', { state: 'waiting', at: 1003 })
        workerStore.collaboration.registerWorker({
          collabId: 'w4-root',
          name: 'worker-1',
          sessionId: 'w4-sub',
          workspaceMode: 'inherit',
          at: 1002,
        })
        workerStore.collaboration.updateMemberState('w4-sub', { state: 'waiting', at: 1003 })
      } finally {
        workerStore.close()
      }
    }

    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryR4', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerR4',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(
      clusterCleanups,
      entryNode,
      workerNode,
      `127.0.0.1:${portWorker}`,
      'WorkerR4',
    )

    const rawClient = await connectRawClient(clusterCleanups, runPathsOf(magicEntry, '/tmp').socket)
    rawClient.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w4-root',
    })
    await waitUntil(() => rawClient.received.some((m) => m.t === 'welcome'), 'cluster r4 welcome')

    // 客户端停留在 w4-root 视图并对子成员 w4-sub 发起 /btw
    rawClient.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: 'w4-sub',
        forkId: 'fork-r4-sub',
        requestId: 'req-r4-sub-1',
        text: '聚焦子成员快问期间主会话唤醒',
      },
    })
    await waitUntil(
      () => workerNode.spawns.some((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'fork-r4-sub')),
      'Worker 收到子成员 btw.ask',
    )

    // 另一客户端向 w4-root 投递主任务，促使 Worker 向观察 w4-root 的连接推送 `{ t: 'target', gen, session: 'w4-root' }`
    const workerLocalWriter = await connectManager(runPathsOf(magicWorker, '/tmp').socket, {
      cwd: wsWorker,
      session: 'w4-root',
    })
    expect(workerLocalWriter).toBeDefined()
    if (workerLocalWriter === undefined) return
    clusterCleanups.push(() => workerLocalWriter.close())
    workerLocalWriter.send({ type: 'input.submit', ref: 'w4-kick', text: '唤醒主会话执行者', purpose: 'current' })
    await waitUntil(
      () => rawClient.received.some((m) => m.t === 'target' && m.session === 'w4-root' && m.gen !== null),
      'Entry 收到主会话绑定 target 帧',
    )

    // 模拟远端 Worker 掉线：Entry 必须仍保有 openBtwFork 并向客户端合成推送 forkTerminated: true 的结算事件
    await workerNode.stop()
    await waitUntil(
      () =>
        rawClient.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.forkId === 'fork-r4-sub' &&
            m.event.data.forkTerminated === true,
        ),
      'WSS 断链后客户端收到子成员 forkTerminated 结算事件',
    )
  }, 30_000)

  test('第 5 轮盲测回归：Cluster Entry 同步首轮未落定失败清理且前置被拒新 forkId 不覆写已落定旧 Fork', async () => {
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r5c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r5c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    for (const [m, w] of [
      [magicEntry, wsEntry],
      [magicWorker, wsWorker],
    ] as const) {
      writeFileSync(
        join(m.base, CONFIG_FILE_NAME),
        JSON.stringify({ dataDir: m.base, workspaceRoots: [w], providers: {} }),
        'utf8',
      )
    }
    {
      const workerStore = createRecordsStore({ dataDir: magicWorker.base, workspace: [wsWorker] })
      try {
        workerStore.createSession('w5-active', 1000)
        workerStore.anchorSessionWorkspace('w5-active', [wsWorker])
        workerStore.createSession('w5-archived', 1001)
        workerStore.anchorSessionWorkspace('w5-archived', [wsWorker])
        workerStore.setSessionArchived('w5-archived', true)
      } finally {
        workerStore.close()
      }
    }

    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryR5', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerR5',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(
      clusterCleanups,
      entryNode,
      workerNode,
      `127.0.0.1:${portWorker}`,
      'WorkerR5',
    )

    const entrySocket = runPathsOf(magicEntry, '/tmp').socket

    // 场景 1：首轮在 Worker 侧 beforeFirstToken 失败/取消后，Entry 自动清除未落定 Fork，切回本地零幽灵 forkTerminated
    const client1 = await connectRawClient(clusterCleanups, entrySocket)
    client1.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w5-active',
    })
    await waitUntil(() => client1.received.some((m) => m.t === 'welcome'), 'cluster r5 c1 welcome')

    client1.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: 'w5-archived',
        forkId: 'fork-r5-uncommitted',
        requestId: 'req-r5-uncommitted',
        text: '首轮前置失败测试',
      },
    })
    await waitUntil(
      () =>
        client1.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.forkId === 'fork-r5-uncommitted' &&
            m.event.data.state === 'failed' &&
            m.event.data.beforeFirstToken === true,
        ),
      'client1 收到首轮未落定失败',
    )
    const countBeforeSwitch = client1.received.length
    client1.send({ t: 'target.switch', requestId: 'sw-r5-local', workspace: wsEntry })
    await waitUntil(
      () => client1.received.some((m) => m.t === 'target.switched' && m.requestId === 'sw-r5-local'),
      'client1 切回本地完成',
    )
    const ghostEvents = client1.received
      .slice(countBeforeSwitch)
      .filter(
        (m) =>
          m.t === 'ev' &&
          m.event.kind === 'btw.state' &&
          m.event.data.forkId === 'fork-r5-uncommitted' &&
          m.event.data.forkTerminated === true,
      )
    expect(ghostEvents).toEqual([])

    // 场景 2：已落定 fork-r5-committed 存活期间，同连接发新 fork-r5-bad 命中归档会话被 Worker 前置拒止，
    // WSS 断链时仍精确通知 fork-r5-committed 终止且对 fork-r5-bad 零幽灵帧
    const client2 = await connectRawClient(clusterCleanups, entrySocket)
    client2.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w5-active',
    })
    await waitUntil(() => client2.received.some((m) => m.t === 'welcome'), 'cluster r5 c2 welcome')

    client2.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: 'w5-active',
        forkId: 'fork-r5-committed',
        requestId: 'req-r5-c1',
        text: '建立已落定远端旁路',
      },
    })
    await waitUntil(
      () => workerNode.spawns.some((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'fork-r5-committed')),
      'Worker 收到 fork-r5-committed',
    )
    const activeSpawn = workerNode.spawns.find((s) =>
      s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'fork-r5-committed'),
    )!
    activeSpawn.emit({
      t: 'btw.state',
      payload: {
        forkId: 'fork-r5-committed',
        requestId: 'req-r5-c1',
        state: 'streaming',
        delta: '已返回首字',
      },
    })
    activeSpawn.emit({
      t: 'btw.state',
      payload: {
        forkId: 'fork-r5-committed',
        requestId: 'req-r5-c1',
        state: 'completed',
      },
    })
    await waitUntil(
      () =>
        client2.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.forkId === 'fork-r5-committed' &&
            m.event.data.state === 'completed',
        ),
      'client2 收到 fork-r5-committed completed',
    )

    client2.send({
      t: 'cmd',
      gen: null,
      cmd: {
        type: 'btw.ask',
        session: 'w5-archived',
        forkId: 'fork-r5-bad',
        requestId: 'req-r5-bad',
        text: '前置校验被拒的新 forkId',
      },
    })
    await waitUntil(
      () =>
        client2.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.forkId === 'fork-r5-bad' &&
            m.event.data.state === 'failed' &&
            m.event.data.beforeFirstToken === true,
        ),
      'client2 收到 fork-r5-bad 前置失败',
    )
    expect(activeSpawn.received.some((m) => m.t === 'btw.close' && m.forkId === 'fork-r5-committed')).toBe(false)

    const beforeDisconnectIdx = client2.received.length
    await workerNode.stop()
    await waitUntil(
      () =>
        client2.received
          .slice(beforeDisconnectIdx)
          .some(
            (m) =>
              m.t === 'ev' &&
              m.event.kind === 'btw.state' &&
              m.event.data.forkId === 'fork-r5-committed' &&
              m.event.data.forkTerminated === true,
          ),
      '断链后仍通知 fork-r5-committed 终止',
    )
    const badGhostAfterDrop = client2.received
      .slice(beforeDisconnectIdx)
      .filter(
        (m) =>
          m.t === 'ev' &&
          m.event.kind === 'btw.state' &&
          m.event.data.forkId === 'fork-r5-bad' &&
          m.event.data.forkTerminated === true,
      )
    expect(badGhostAfterDrop).toEqual([])
  }, 30_000)

  test('冷唤醒并发同会话绑定不静默丢单，Cluster 替换即清旧 Fork、拒收复用保活旧 Fork 且发送失败不误清映射', async () => {
    // 1. 冷会话并发 btw.ask + 同会话 input.submit（触发 connections.bind 递增 selectionRevision）仍正常完成
    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) return sseResponse(model, ['标题'])
        if (extractRequestText(body).includes(BTW_INSTRUCTION_MARKER)) {
          return sseResponse(model, ['并发冷唤醒答复'])
        }
        return sseResponse(model, ['主任务完成'])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-r6-')))
    const home = join(root, 'home')
    const ws = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-local',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-main' },
        },
      }),
      'utf8',
    )
    const seedStore = createRecordsStore({ dataDir: magic.base, workspace: [realWs] })
    try {
      seedStore.createSession('s-r6-cold', 1000)
      seedStore.anchorSessionWorkspace('s-r6-cold', [realWs])
      seedStore.setSessionModel('s-r6-cold', 'm-main', 'local')
      seedStore.serviceFor('s-r6-cold').appendEntry({
        kind: 'user',
        content: { text: 'seed' },
        at: 1001,
      })
    } finally {
      seedStore.close()
    }

    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({}),
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 120,
      stopKillMs: 120,
      probeIntervalMs: 25,
      keepAliveMs: 200,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)
    const localClients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of localClients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    const client = await connectManager(paths.socket, { cwd: realWs, session: 's-r6-cold' })
    expect(client).toBeDefined()
    if (client === undefined) return
    localClients.push(client)
    const localEvs: KernelEvent[] = []
    client.onEvent((ev) => localEvs.push(ev))
    client.send({ type: 'btw.ask', session: 's-r6-cold', forkId: 'f-r6-race', requestId: 'req-r6-race', text: '冷态并发问' })
    client.send({ type: 'input.submit', ref: 'r6-main', text: '同会话并发主输入', purpose: 'current' })
    await waitUntil(
      () =>
        localEvs.some((e) => e.kind === 'btw.state' && e.data.forkId === 'f-r6-race' && e.data.state === 'completed') &&
        localEvs.some((e) => e.kind === 'turn.end'),
      '并发冷唤醒 btw.ask 与 input.submit 均完成',
    )

    // 2. Cluster：F2 替换 F1 后 F2 首字前失败不留幽灵 F1；复用 F1 命中归档会话被拒仍保留断链终止通知
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r6c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r6c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    for (const [m, w] of [
      [magicEntry, wsEntry],
      [magicWorker, wsWorker],
    ] as const) {
      writeFileSync(join(m.base, CONFIG_FILE_NAME), JSON.stringify({ dataDir: m.base, workspaceRoots: [w], providers: {} }), 'utf8')
    }
    const wStore = createRecordsStore({ dataDir: magicWorker.base, workspace: [wsWorker] })
    try {
      wStore.createSession('w6-active', 1000)
      wStore.anchorSessionWorkspace('w6-active', [wsWorker])
      wStore.createSession('w6-archived', 1001)
      wStore.anchorSessionWorkspace('w6-archived', [wsWorker])
      wStore.setSessionArchived('w6-archived', true)
    } finally {
      wStore.close()
    }
    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryR6', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerR6',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(clusterCleanups, entryNode, workerNode, `127.0.0.1:${portWorker}`, 'WorkerR6')
    const entrySocket = runPathsOf(magicEntry, '/tmp').socket

    // 2a. F2 替换 F1 后 F2 首字前失败：F1 即时收到 forkTerminated，切回本地不再重复下发幽灵终止
    const cReplace = await connectRawClient(clusterCleanups, entrySocket)
    cReplace.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w6-active',
    })
    await waitUntil(() => cReplace.received.some((m) => m.t === 'welcome'), 'cReplace welcome')
    cReplace.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w6-active', forkId: 'F1', requestId: 'r1', text: 'first' } })
    await waitUntil(() => workerNode.spawns.some((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'F1')), 'F1 on worker')
    const wSpawn = workerNode.spawns.find((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'F1'))!
    wSpawn.emit({ t: 'btw.state', payload: { forkId: 'F1', requestId: 'r1', state: 'streaming', delta: 'ok' } })
    wSpawn.emit({ t: 'btw.state', payload: { forkId: 'F1', requestId: 'r1', state: 'completed' } })
    await waitUntil(() => cReplace.received.some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkId === 'F1' && m.event.data.state === 'completed'), 'F1 completed')

    cReplace.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w6-active', forkId: 'F2', requestId: 'r2', text: 'replace' } })
    await waitUntil(() => cReplace.received.some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkId === 'F1' && m.event.data.forkTerminated === true), 'F1 terminated on replace')
    wSpawn.emit({ t: 'btw.state', payload: { forkId: 'F2', requestId: 'r2', state: 'failed', beforeFirstToken: true, reason: 'bad' } })
    await waitUntil(() => cReplace.received.some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkId === 'F2' && m.event.data.state === 'failed'), 'F2 failed')

    const beforeSwitch = cReplace.received.length
    cReplace.send({ t: 'target.switch', requestId: 'sw-r6-local', workspace: wsEntry })
    await waitUntil(() => cReplace.received.some((m) => m.t === 'target.switched' && m.requestId === 'sw-r6-local'), 'sw-r6-local done')
    const ghostAfterSwitch = cReplace.received.slice(beforeSwitch).filter((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkTerminated === true)
    expect(ghostAfterSwitch).toEqual([])

    // 2b. 已落定 F1-keep 复用同一 forkId 请求已归档会话被拒：断链时仍通知 F1-keep 终止
    const cReuse = await connectRawClient(clusterCleanups, entrySocket)
    cReuse.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w6-active',
    })
    await waitUntil(() => cReuse.received.some((m) => m.t === 'welcome'), 'cReuse welcome')
    cReuse.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w6-active', forkId: 'F1-keep', requestId: 'rk1', text: 'first' } })
    await waitUntil(() => wSpawn.received.some((m) => m.t === 'btw.ask' && m.forkId === 'F1-keep'), 'F1-keep on worker')
    wSpawn.emit({ t: 'btw.state', payload: { forkId: 'F1-keep', requestId: 'rk1', state: 'streaming', delta: 'ok' } })
    wSpawn.emit({ t: 'btw.state', payload: { forkId: 'F1-keep', requestId: 'rk1', state: 'completed' } })
    await waitUntil(() => cReuse.received.some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkId === 'F1-keep' && m.event.data.state === 'completed'), 'F1-keep completed')

    cReuse.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w6-archived', forkId: 'F1-keep', requestId: 'rk-bad', text: 'bad' } })
    await waitUntil(() => cReuse.received.some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.requestId === 'rk-bad' && m.event.data.state === 'failed'), 'rk-bad failed')

    const beforeDrop = cReuse.received.length
    await workerNode.stop()
    await waitUntil(
      () => cReuse.received.slice(beforeDrop).some((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkId === 'F1-keep' && m.event.data.forkTerminated === true),
      '断链后仍通知被保留的 F1-keep 终止',
    )
  }, 30_000)

  test('分离保活执行器接续提交无 spawn.duplicate、Cluster 重复 requestId 与跨会话复用不复活幽灵、冷 /worktree leave 退役旧旁路及多根观察保留副根', async () => {
    // 1. 分离活执行器（writerConn === undefined）：窗口 A 断开后窗口 B 提交 input.submit 不撞 spawn.duplicate
    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/models')) {
          return Response.json({ object: 'list', data: [] })
        }
        const body = (await req.json()) as Record<string, unknown>
        const model = String(body['model'] ?? 'm-main')
        if (isTitleCall(body)) return sseResponse(model, ['标题'])
        return sseResponse(model, ['答复完成'])
      },
    })
    cleanups.push(() => llmServer.stop(true))

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-btw-sys-r7-')))
    const home = join(root, 'home')
    const ws1 = join(root, 'ws1')
    const ws2 = join(root, 'ws2')
    const wtDir = join(root, 'wt-active')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    mkdirSync(wtDir, { recursive: true })
    writeFileSync(join(ws2, 'secondary-root-file.txt'), 'SUB_ROOT_OK', 'utf8')
    const realWs1 = realpathSync(ws1)
    const realWs2 = realpathSync(ws2)
    const realWtDir = realpathSync(wtDir)
    const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(
      join(magic.base, CONFIG_FILE_NAME),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [realWs1, realWs2],
        providers: {
          local: {
            protocol: 'chat-completions',
            baseURL: `http://127.0.0.1:${llmServer.port}/v1`,
            apiKey: 'sk-test-local',
          },
        },
        models: {
          default: { provider: 'local', model: 'm-main' },
          cantrip: { provider: 'local', model: 'm-fast' },
          spell: { provider: 'local', model: 'm-main' },
          arcane: { provider: 'local', model: 'm-main' },
        },
      }),
      'utf8',
    )

    // 预置多根会话 + 活跃 worktree，校验冷 observation 保留副根目录 ws2
    const seedStore = createRecordsStore({ dataDir: magic.base, workspace: [realWs1, realWs2] })
    try {
      seedStore.createSession('s-multi-wt', 1000)
      seedStore.anchorSessionWorkspace('s-multi-wt', [realWs1, realWs2])
      const proj = seedStore.worktrees.ensureProject({ id: 'p-r7', primaryRoot: realWs1, name: 'ws1', now: 1000 })
      const wt = seedStore.worktrees.upsertWorktree({
        id: 'wt-r7',
        projectId: proj.id,
        repoCommonDir: join(realWs1, '.git'),
        repoName: 'ws1',
        alias: 'wt-r7',
        path: realWtDir,
        branch: 'feat/r7',
        managed: true,
        ownerWorkRoot: 's-multi-wt',
        createdAt: 1000,
        updatedAt: 1000,
        state: 'active',
      })
      seedStore.worktrees.setSessionActiveWorktree('s-multi-wt', wt.id)
    } finally {
      seedStore.close()
    }

    const paths = runPathsOf(magic, tmpdir())
    const started = await startManager({
      paths,
      magic,
      launch: createRealExecutorLauncher({}),
      coding: {
        materialsProvider: {
          create: ({ workspace }) => ({
            candidates: async () => ({
              rows: workspace.roots().map((r) => ({
                path: r,
                display: r,
                kind: 'directory' as const,
                external: false,
              })),
            }),
            load: async () => ({ ok: true as const, materials: [] }),
          }),
        },
      },
      clusterTimings: FAST_TIMINGS,
      stopGraceMs: 120,
      stopKillMs: 120,
      probeIntervalMs: 25,
      keepAliveMs: 2_000,
    })
    if (started.role !== 'manager') throw new Error(`expected manager, got ${started.role}`)
    const localClients: ManagerClient[] = []
    cleanups.push(async () => {
      for (const c of localClients) c.close()
      started.manager.stop('test done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    })

    const obsClient = await connectManager(paths.socket, { cwd: realWs1, session: 's-multi-wt' })
    expect(obsClient).toBeDefined()
    if (obsClient === undefined) return
    localClients.push(obsClient)
    const obsEvs: KernelEvent[] = []
    obsClient.onEvent((ev) => obsEvs.push(ev))
    obsClient.send({ type: 'paths.list', query: join(realWs2, 'secondary-root-file.txt') })
    await waitUntil(
      () => obsEvs.some((e) => e.kind === 'paths.catalog'),
      '收到多根冷观察 paths.catalog',
    )
    const pathCat = obsEvs.find((e): e is Extract<KernelEvent, { kind: 'paths.catalog' }> => e.kind === 'paths.catalog')!
    expect(pathCat.data.rows.map((r) => r.path)).toEqual([realWtDir, realWs1, realWs2])
    obsClient.close()

    const winA = await connectManager(paths.socket, { cwd: realWs1 })
    expect(winA).toBeDefined()
    if (winA === undefined) return
    localClients.push(winA)
    const evsA: KernelEvent[] = []
    let detachedSession = ''
    winA.onTarget((s) => {
      if (s) detachedSession = s
    })
    winA.onEvent((e) => {
      evsA.push(e)
      if (e.session && detachedSession === '') detachedSession = e.session
    })
    winA.send({ type: 'input.submit', ref: 'a-1', text: '建立会话', purpose: 'current' })
    await waitUntil(() => detachedSession !== '' && evsA.some((e) => e.kind === 'turn.end'), 'winA 首轮完成')
    winA.close()
    await new Promise((r) => setTimeout(r, 80))
    expect(started.manager.executors().some((e) => e.session === detachedSession)).toBe(true)

    const winB = await connectManager(paths.socket, { cwd: realWs1, session: detachedSession })
    expect(winB).toBeDefined()
    if (winB === undefined) return
    localClients.push(winB)
    const evsB: KernelEvent[] = []
    const linesB: string[] = []
    winB.onEvent((e) => evsB.push(e))
    winB.onLine((l) => linesB.push(l))
    winB.send({ type: 'input.submit', ref: 'b-1', text: '接续主输入', purpose: 'current' })
    await waitUntil(
      () =>
        evsB.some((e) => e.kind === 'input.settled' && e.data.ref === 'b-1' && e.data.ok === true) &&
        evsB.some((e) => e.kind === 'turn.end'),
      'winB 成功接续分离保活执行器',
    )
    expect(linesB.some((l) => l.includes('无法启动执行进程'))).toBe(false)

    // 2. Cluster：重复 requestId 拒止不破坏在途 Fork；跨会话复用 post-bindFork 失败不复活死 S1 幽灵
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const magicEntry = createTempMagic(clusterCleanups, 'btw-r7c', 'entry')
    const magicWorker = createTempMagic(clusterCleanups, 'btw-r7c', 'worker')
    const wsEntry = join(magicEntry.home, 'ws-entry')
    const wsWorker = join(magicWorker.home, 'ws-worker')
    mkdirSync(wsEntry, { recursive: true })
    mkdirSync(wsWorker, { recursive: true })
    mkdirSync(magicEntry.base, { recursive: true })
    mkdirSync(magicWorker.base, { recursive: true })
    for (const [m, w] of [
      [magicEntry, wsEntry],
      [magicWorker, wsWorker],
    ] as const) {
      writeFileSync(join(m.base, CONFIG_FILE_NAME), JSON.stringify({ dataDir: m.base, workspaceRoots: [w], providers: {} }), 'utf8')
    }
    const wStore = createRecordsStore({ dataDir: magicWorker.base, workspace: [wsWorker] })
    try {
      for (const sid of ['w7-s1', 'w7-s2']) {
        wStore.createSession(sid, 1000)
        wStore.anchorSessionWorkspace(sid, [wsWorker])
      }
    } finally {
      wStore.close()
    }
    const portWorker = await reservePort()
    const entryNode = await startNode(clusterCleanups, magicEntry, { nodeName: 'EntryR7', timings: FAST_TIMINGS })
    const workerNode = await startNode(clusterCleanups, magicWorker, {
      nodeName: 'WorkerR7',
      listenPort: portWorker,
      timings: FAST_TIMINGS,
    })
    const { nodeB } = await pairTwoNodes(clusterCleanups, entryNode, workerNode, `127.0.0.1:${portWorker}`, 'WorkerR7')
    const entrySocket = runPathsOf(magicEntry, '/tmp').socket

    const client = await connectRawClient(clusterCleanups, entrySocket)
    client.send({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: wsWorker,
      workspace: wsWorker,
      nodeId: nodeB,
      session: 'w7-s1',
    })
    await waitUntil(() => client.received.some((m) => m.t === 'welcome'), 'r7 cluster welcome')

    client.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w7-s1', forkId: 'F-r7', requestId: 'req-dup', text: 'first' } })
    await waitUntil(() => workerNode.spawns.some((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'F-r7')), 'F-r7 on worker')
    const spawnS1 = workerNode.spawns.find((s) => s.received.some((m) => m.t === 'btw.ask' && m.forkId === 'F-r7'))!
    client.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w7-s1', forkId: 'F-r7', requestId: 'req-dup', text: 'dup' } })
    await waitUntil(
      () =>
        client.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.requestId === 'req-dup' &&
            m.event.data.state === 'failed',
        ),
      '重复 requestId 被 Entry 即时拒止',
    )
    spawnS1.emit({ t: 'btw.state', payload: { forkId: 'F-r7', requestId: 'req-dup', state: 'streaming', delta: 'still alive' } })
    spawnS1.emit({ t: 'btw.state', payload: { forkId: 'F-r7', requestId: 'req-dup', state: 'completed' } })
    await waitUntil(
      () =>
        client.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.requestId === 'req-dup' &&
            m.event.data.state === 'completed',
        ),
      '原始在途请求正常完成',
    )

    // 跨会话复用 F-r7：Worker bindFork 销毁 w7-s1 发 forkTerminated，随后 w7-s2 首字前失败，不得复活 w7-s1 幽灵
    client.send({ t: 'cmd', gen: null, cmd: { type: 'btw.ask', session: 'w7-s2', forkId: 'F-r7', requestId: 'req-s2', text: 'move' } })
    await waitUntil(
      () =>
        client.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.session === 'w7-s1' &&
            m.event.data.forkId === 'F-r7' &&
            m.event.data.forkTerminated === true,
        ),
      'Worker 通知旧 w7-s1 分支已回收',
    )
    const spawnS2 = workerNode.spawns.find((s) => s.received.some((m) => m.t === 'btw.ask' && m.requestId === 'req-s2'))!
    spawnS2.emit({ t: 'btw.state', payload: { forkId: 'F-r7', requestId: 'req-s2', state: 'failed', beforeFirstToken: true, reason: 'bad' } })
    await waitUntil(
      () =>
        client.received.some(
          (m) =>
            m.t === 'ev' &&
            m.event.kind === 'btw.state' &&
            m.event.data.requestId === 'req-s2' &&
            m.event.data.state === 'failed',
        ),
      'w7-s2 首字前失败',
    )
    const beforeSwitch = client.received.length
    client.send({ t: 'target.switch', requestId: 'sw-r7-local', workspace: wsEntry })
    await waitUntil(() => client.received.some((m) => m.t === 'target.switched' && m.requestId === 'sw-r7-local'), 'sw-r7-local done')
    const ghostAfterSwitch = client.received
      .slice(beforeSwitch)
      .filter((m) => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkTerminated === true)
    expect(ghostAfterSwitch).toEqual([])
  }, 30_000)

  test('Cluster 网关：迟到的旧会话/旧请求 streaming/completed 不得抹除 F1.previous 或误删并发新 F2', async () => {
    const clusterCleanups: CleanupStack = []
    cleanups.push(() => runCleanups(clusterCleanups))
    const gwMagic = createTempMagic(clusterCleanups, 'btw-late', 'entry')
    mkdirSync(gwMagic.base, { recursive: true })
    const store = createRecordsStore({ dataDir: gwMagic.base, workspace: [gwMagic.home] })
    clusterCleanups.push(() => store.close())

    const selfId = 'a'.repeat(64)
    const peerId = 'b'.repeat(64)
    const peerStatus: ClusterPeerStatus = {
      nodeId: peerId,
      name: 'worker',
      paired: true,
      state: 'online',
      enabled: true,
    }
    const localCtx: WorkContextSnapshot = {
      origin: {
        nodeId: selfId,
        nodeName: 'local',
        dataLocation: gwMagic.base,
        serviceInstance: 'lsvc',
        isRemote: false,
      },
      workspace: [gwMagic.home],
      projectRules: [],
    }
    const conns = createClientConnections(() => {})
    let remoteEnd!: Link<Wire>
    const gw = createClusterGateway({
      options: { magic: gwMagic },
      now: () => 50_000,
      stopped: false,
      store,
      connections: conns,
      nodeName: 'local',
      identity: {
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: softwareSource(),
        serviceInstance: 'lsvc',
        base: gwMagic.base,
        nodeId: selfId,
      },
      diagnosticLog: { write() {} },
      currentRevision: () => 1,
      runsView: () => [],
      detachForSwitch: () => {},
      async switchLocalTarget(
        conn: { readonly link: Link<ManagerToClient> },
        hooks: {
          onBeforeAttach?: (ctx: WorkContextSnapshot) => void
          onAfterAttach?: (ctx: WorkContextSnapshot) => void
        },
      ) {
        hooks.onBeforeAttach?.(localCtx)
        conn.link.send({ t: 'target', gen: 1, session: null })
        hooks.onAfterAttach?.(localCtx)
        return { ok: true as const, context: localCtx }
      },
      cluster: {
        getSelfNodeId: () => selfId,
        getPeer: (id: ClusterNodeId) => (id === peerId ? peerStatus : undefined),
        getProjection: () => ({
          nodeId: selfId,
          listen: { enabled: false, host: '127.0.0.1', port: 0 },
          listening: false,
          peers: [peerStatus],
        }),
        onPeerState: () => () => {},
        onPeerConnectionReplaced: () => () => {},
        reconnectNow: async () => {},
      },
      router: {
        openStream: async () => {
          const [a, b] = localLinks<Wire, Wire>()
          remoteEnd = b
          b.onMessage((m) => {
            if (m.t === 'hello') {
              b.send({
                t: 'welcome',
                identity: {
                  protocol: NATIVE_PROTOCOL,
                  version: SOFTWARE_VERSION,
                  source: softwareSource(),
                  serviceInstance: 'rsvc',
                  base: '/r/.magic',
                  nodeId: peerId,
                },
                conn: 1,
                base: '/r/.magic',
                mcp: [],
                revision: 1,
                runs: [],
                notices: [],
                workContext: {
                  origin: {
                    nodeId: peerId,
                    nodeName: 'worker',
                    dataLocation: '/r/.magic',
                    serviceInstance: 'rsvc',
                    isRemote: true,
                  },
                  workspace: ['/r/ws'],
                  projectRules: [],
                },
              } as unknown as Wire)
            }
          })
          return { ok: true, streamId: 'st-late', link: a }
        },
        callRpc: async () => ({ ok: false, code: 'PEER_OFFLINE', error: 'unused' }),
      },
    } as unknown as ManagerContext)
    clusterCleanups.push(() => gw.close())

    const [clientEnd, serverEnd] = localLinks<Wire, Wire>()
    const clientReceived: Wire[] = []
    clientEnd.onMessage((m) => clientReceived.push(m))

    const helloRes = await gw.handlePreClientHello(serverEnd, {
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      cwd: gwMagic.home,
      nodeId: peerId,
    })
    expect(helloRes.action).toBe('remote-attached')
    if (helloRes.action !== 'remote-attached') return
    const { conn } = helloRes

    // 1. F1 在 s1 上提交一轮（R1）
    await gw.handleClientMessage(conn, {
      t: 'cmd',
      gen: null,
      cmd: { type: 'btw.ask', session: 's1', forkId: 'F1', requestId: 'R1', text: 'turn 1' },
    })
    remoteEnd.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: 50_001,
        session: 's1',
        kind: 'btw.state',
        data: { forkId: 'F1', requestId: 'R1', state: 'streaming', delta: 'ok' },
      },
    } as unknown as Wire)
    remoteEnd.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: 50_002,
        session: 's1',
        kind: 'btw.state',
        data: { forkId: 'F1', requestId: 'R1', state: 'completed' },
      },
    } as unknown as Wire)

    // 2. 切会话复用 F1 发起 R2 (s2)，同时开立并发新 F2 (s2, R3)
    await gw.handleClientMessage(conn, {
      t: 'cmd',
      gen: null,
      cmd: { type: 'btw.ask', session: 's2', forkId: 'F1', requestId: 'R2', text: 'move s2' },
    })
    await gw.handleClientMessage(conn, {
      t: 'cmd',
      gen: null,
      cmd: { type: 'btw.ask', session: 's2', forkId: 'F2', requestId: 'R3', text: 'other fork' },
    })

    // 3. 迟到的旧 F1/R1 (s1) streaming 与 completed 帧抵达：不得清除 F1.previous，也不得删除 F2
    remoteEnd.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: 50_003,
        session: 's1',
        kind: 'btw.state',
        data: { forkId: 'F1', requestId: 'R1', state: 'streaming', delta: 'stale' },
      },
    } as unknown as Wire)
    remoteEnd.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: 50_004,
        session: 's1',
        kind: 'btw.state',
        data: { forkId: 'F1', requestId: 'R1', state: 'completed' },
      },
    } as unknown as Wire)

    // 4. R2 首字前失败 -> F1 应回滚至 s1 (previous)，且 F2 仍保留在 openBtwForks
    remoteEnd.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: 50_005,
        session: 's2',
        kind: 'btw.state',
        data: { forkId: 'F1', requestId: 'R2', state: 'failed', beforeFirstToken: true, reason: 'pre-bind fail' },
      },
    } as unknown as Wire)

    const beforeSwitch = clientReceived.length
    await gw.handleClientMessage(conn, {
      t: 'target.switch',
      requestId: 'sw-late',
      workspace: gwMagic.home,
    })
    await waitUntil(
      () => clientReceived.some((m) => m.t === 'target.switched' && m.requestId === 'sw-late'),
      'sw-late 完成',
    )
    const terminated = clientReceived
      .slice(beforeSwitch)
      .filter((m): m is Extract<Wire, { t: 'ev' }> => m.t === 'ev' && m.event.kind === 'btw.state' && m.event.data.forkTerminated === true)
      .map((m) => ({ session: m.event.session, forkId: m.event.kind === 'btw.state' ? m.event.data.forkId : '' }))
    expect(terminated).toContainEqual({ session: 's1', forkId: 'F1' })
    expect(terminated).toContainEqual({ session: 's2', forkId: 'F2' })
  })
})
