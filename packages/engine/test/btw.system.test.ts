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
  type ExecutorToManager,
  type KernelEvent,
  type ManagerToClient,
  type ManagerToExecutor,
} from '@magic/protocol'
import {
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
}): ExecutorLauncher {
  return {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      options.onSpawn?.()
      const controller = new AbortController()
      const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const done = Promise.resolve()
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
})
