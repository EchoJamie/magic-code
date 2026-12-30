import { describe, expect, spyOn, test } from 'bun:test'
import type { EventDataOf, InputRef, KernelEvent, ModelMessage, ModelProtocol, ToolSpec } from '@magic/protocol'
import {
  BTW_INSTRUCTION_MARKER,
  createAgentHooks,
  createConversationSession,
  createModelGateway,
  type ModelGateway,
  type ModelRequest,
} from '@magic/agent-core'
import { createSideForkManager, MAX_BTW_FORKS_PER_SESSION } from '../../src/conversation/side-fork.ts'
import { assembleContext } from '../../src/conversation/context.ts'
import { createRulesDelivery } from '../../src/conversation/rules.ts'
import { DEFAULT_TEST_SESSION, drainStream, makeTestStamper } from '../support/faux/index.ts'
import { makeLoopRuntime, makeStage } from './support/harness.ts'

// 1x1 合法 PNG 原始字节
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const TOOLS: readonly ToolSpec[] = [
  {
    name: 'read',
    summary: '读取文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    danger: { level: 'light' },
  },
  {
    name: 'exec',
    summary: '执行命令',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    danger: { level: 'by-call', note: '按命令审批' },
  },
]

const sse = (events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })

function vendorFrames(protocol: ModelProtocol, replyText: string): object[] {
  if (protocol === 'messages') {
    return [
      {
        type: 'message_start',
        message: {
          id: 'msg_btw',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          usage: { input_tokens: 20, cache_read_input_tokens: 180, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ]
  }
  return [
    { type: 'response.created', response: { id: 'resp_btw', created_at: 1, model: 'gpt-5' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1' } },
    { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: replyText },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1' } },
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 24, output_tokens: 6, input_tokens_details: { cached_tokens: 20 } } },
    },
  ]
}

describe('side-fork 内存态多轮只读旁路引擎', () => {
  test('Anthropic 与 OpenAI 协议下首轮 100% 对齐主会话热缓存断点，第 2 轮追问推进断点并保持前序字节不变', async () => {
    const anthropicBodies: Record<string, any>[] = []
    let replyIndex = 0
    const replies = ['第 1 轮旁路回答', '第 2 轮追问回答']
    const anthropicGateway = createModelGateway({
      providerId: 'anth',
      model: 'claude-sonnet-4-6',
      config: { baseURL: 'https://api.anthropic.com/v1', protocol: 'messages', auth: 'api-key', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        anthropicBodies.push(JSON.parse(String(init?.body)))
        return sse(vendorFrames('messages', replies[replyIndex++] ?? 'ok'))
      },
    })

    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '重构认证模块' }, at: 1 })
    stage.records.appendEntry({
      kind: 'assistant',
      content: { text: '我先读取文件。' },
      at: 2,
    })
    stage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_1', name: 'read', args: { path: 'src/auth.ts' } },
      at: 3,
    })
    stage.records.appendEntry({
      kind: 'tool-result',
      content: { text: 'export function login() {}' },
      payload: { call: 'tc_1', ok: true, output: { text: 'export function login() {}' } },
      at: 4,
    })

    const runtime = makeLoopRuntime(stage, { gateway: anthropicGateway })
    const forks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime,
      gateway: () => anthropicGateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => 1000,
    })

    const states1: EventDataOf['btw.state'][] = []
    await forks.ask({
      forkId: 'fork-cache',
      requestId: 'r1',
      text: 'login 函数目前有参数吗？',
      onState: (s) => states1.push(s),
    })
    expect(states1.map((s) => s.state)).toEqual(['streaming', 'completed'])

    const states2: EventDataOf['btw.state'][] = []
    const imgRef: InputRef = {
      kind: 'image',
      at: 5,
      marker: 'Image#1',
      source: 'clipboard:1',
      label: '截图',
      name: 'Image#1.png',
      mime: 'image/png',
      data: VALID_PNG_BASE64,
    }
    await forks.ask({
      forkId: 'fork-cache',
      requestId: 'r2',
      text: '结合这张图 Image#1 再确认下？',
      refs: [imgRef],
      onState: (s) => states2.push(s),
    })
    expect(states2.at(-1)?.state).toBe('completed')

    const body1 = anthropicBodies[0]!
    const body2 = anthropicBodies[1]!
    // 1) tools 与 system 断点完全一致
    expect(body1.tools.at(-1).cache_control).toEqual({ type: 'ephemeral' })
    expect(body1.system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(body2.tools).toEqual(body1.tools)
    expect(body2.system).toEqual(body1.system)

    // 2) 第 1 轮：tool_result 与首问合并在末条 user 消息，cache_control 精准打在主会话最后一条 tool_result 上
    const turn1LastMsg = body1.messages.at(-1)
    expect(turn1LastMsg.role).toBe('user')
    expect(turn1LastMsg.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tc_1',
      cache_control: { type: 'ephemeral' },
    })
    expect(turn1LastMsg.content[1].text).toContain(BTW_INSTRUCTION_MARKER)
    expect(turn1LastMsg.content[1].cache_control).toBeUndefined()

    // 3) 第 2 轮（含内联图片）：第 1 轮 user 原文一字未改，新断点推进到第 1 轮旁路 assistant 回复上
    expect(body2.messages.at(-2)).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: '第 1 轮旁路回答', cache_control: { type: 'ephemeral' } }],
    })
    const turn2LastMsg = body2.messages.at(-1)
    expect(turn2LastMsg.role).toBe('user')
    expect(turn2LastMsg.content.at(-1).cache_control).toBeUndefined()

    // 4) OpenAI responses 协议：旁路请求与主循环拥有完全一致的 prompt_cache_key
    const openaiBodies: Record<string, any>[] = []
    const openaiGateway = createModelGateway({
      providerId: 'oai',
      model: 'gpt-5',
      config: { baseURL: 'https://api.openai.com/v1', protocol: 'responses', auth: 'bearer', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        openaiBodies.push(JSON.parse(String(init?.body)))
        return sse(vendorFrames('responses', 'ok'))
      },
    })
    await drainStream(
      openaiGateway.stream({
        messages: [
          { role: 'system', content: runtime.systemPrompt },
          { role: 'user', content: '重构认证模块\n\n【当前运行态】\n【当前计划】\n目标：重构' },
        ],
        tools: TOOLS,
      }),
    )
    const oaiForks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway: openaiGateway }),
      gateway: () => openaiGateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => 1000,
    })
    await oaiForks.ask({
      forkId: 'oai-fork',
      requestId: 'oai-r1',
      text: '总结一下当前进度',
      onState: () => {},
    })
    expect(openaiBodies[1]!.prompt_cache_key).toBe(openaiBodies[0]!.prompt_cache_key)
  })

  test('主循环工具在途时剥离末尾空壳 assistant，纯内存展开文件/目录/技能/贴图，且对持久化层与主事件汇绝对零写入', async () => {
    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '开始执行全量测试' }, at: 1 })
    // 模拟主循环刚写下无正文纯工具调用 assistant + tool-call，尚无 tool-result
    stage.records.appendEntry({
      kind: 'assistant',
      content: { text: '' },
      payload: { reasoning: '准备执行测试' },
      at: 2,
    })
    stage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_inflight', name: 'exec', args: { command: 'bun test --parallel' } },
      at: 3,
    })

    const appendEntrySpy = spyOn(stage.records, 'appendEntry')
    const appendEventSpy = spyOn(stage.records, 'appendEvent')
    const nextIdSpy = spyOn(stage.records, 'nextId')
    const blobPutSpy = spyOn(stage.records.blobs, 'put')
    let advancePruneCalls = 0
    stage.records.coverage.readPrunedThrough = () => null
    stage.records.coverage.advancePrunedThrough = () => {
      advancePruneCalls += 1
    }

    const hooks = createAgentHooks()
    let hookRuns = 0
    for (const point of ['beforeInput', 'afterUserEntry', 'beforeModelCall', 'beforeToolBatch', 'beforeIdle'] as const) {
      hooks.register(point, {
        id: `spy.${point}`,
        tier: 'extension',
        run() {
          hookRuns += 1
          return { action: 'continue' }
        },
      })
    }

    const capturedRequests: ModelRequest[] = []
    const customGateway: ModelGateway = {
      stream(request, opts) {
        capturedRequests.push(request)
        const stamper = opts?.stamper ?? stage.stamper
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', { model: 'claude-sonnet-4-6', provider: 'anth' })
          yield stamper.stamp('model.delta', { channel: 'thinking', text: '内部推理不外露' })
          yield stamper.stamp('model.delta', { channel: 'text', text: '文件与图片均已确认。' })
          yield stamper.stamp('model.call.end', {})
        })()
        return {
          events,
          result: Promise.resolve({
            model: 'claude-sonnet-4-6',
            text: '文件与图片均已确认。',
            thinking: '内部推理不外露',
            error: undefined,
            aborted: false,
            complete: true,
            finishReason: 'stop' as const,
          }),
        }
      },
    }

    const runtime = makeLoopRuntime(stage, { gateway: customGateway, hooks })
    const forks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime,
      gateway: () => customGateway,
      records: stage.records,
      tools: () => TOOLS,
      materials: {
        candidates: async () => ({ rows: [] }),
        load: async (reqs) => ({
          ok: true,
          materials: reqs.map((req) =>
            req.kind === 'dir'
              ? { kind: 'dir' as const, path: '/w/src', label: 'src', text: 'index.ts\nauth.ts' }
              : { kind: 'file' as const, path: '/w/src/index.ts', label: 'src/index.ts', text: 'export const VERSION = 1' },
          ),
        }),
      },
      skills: {
        discover: async () => ({ skills: [], problems: [] }),
        readMain: async (name, path) => ({
          ok: true,
          material: {
            skill: { name, description: '审查', path, source: 'project', origin: 'magic', label: '项目技能' },
            text: '按清单核对边界。',
          },
        }),
        readReference: async () => ({ ok: false, reason: 'unused' }),
      },
      acceptsImages: () => true,
      capacity: () => ({ inputBudget: 20_000 }),
      now: () => 2000,
    })

    const sinkEventsBefore = stage.sink.events.length
    const states: EventDataOf['btw.state'][] = []
    const text = '对照 /review 看看 @src/index.ts 、 @src 和截图 Image#1'
    const refs: InputRef[] = [
      { kind: 'skill', at: text.indexOf('/review'), marker: '/review', name: 'review', source: '/w/.magic/skills/review' },
      { kind: 'file', at: text.indexOf('@src/index.ts'), marker: '@src/index.ts', source: '/w/src/index.ts' },
      { kind: 'dir', at: text.lastIndexOf('@src'), marker: '@src', source: '/w/src' },
      {
        kind: 'image',
        at: text.indexOf('Image#1'),
        marker: 'Image#1',
        source: 'clipboard:1',
        label: '剪贴板截图',
        name: 'Image#1.png',
        mime: 'image/png',
        data: VALID_PNG_BASE64,
      },
    ]

    await forks.ask({
      forkId: 'fork-isolation',
      requestId: 'req-iso-1',
      text,
      refs,
      liveSnapshot: {
        turnOpen: true,
        runningTools: [{ name: 'exec', tail: 'running suite 3/10' }],
        streamingTextTail: '正在分析日志',
      },
      onState: (s) => states.push(s),
    })

    // 状态序列：thinking -> streaming -> completed（思考内容被折叠为状态信号，不混入 delta）
    expect(states.map((s) => s.state)).toEqual(['thinking', 'streaming', 'completed'])
    expect(states.find((s) => s.state === 'streaming')?.delta).toBe('文件与图片均已确认。')

    // 持久化与主会话副作用全部严格为 0
    expect(appendEntrySpy).toHaveBeenCalledTimes(0)
    expect(appendEventSpy).toHaveBeenCalledTimes(0)
    expect(nextIdSpy).toHaveBeenCalledTimes(0)
    expect(blobPutSpy).toHaveBeenCalledTimes(0)
    expect(advancePruneCalls).toBe(0)
    expect(hookRuns).toBe(0)
    expect(stage.sink.events.length).toBe(sinkEventsBefore)

    // 检查发往模型的消息：在途空壳 assistant 已剥离，文件/目录/技能/图片与主任务在途快照全部内存就位
    const sent = capturedRequests[0]!
    expect(sent.messages.some((m) => m.role === 'assistant' && m.content === '')).toBe(false)
    expect(sent.messages.map((m) => m.role)).toEqual(['system', 'user', 'user'])
    const btwUser = sent.messages[2]!
    expect(btwUser.role).toBe('user')
    if (btwUser.role !== 'user') throw new Error('expected user message')
    expect(Array.isArray(btwUser.content)).toBe(true)
    if (Array.isArray(btwUser.content)) {
      const joinedText = btwUser.content
        .filter((p): p is { readonly type: 'text'; readonly text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n')
      expect(joinedText).toContain('按清单核对边界。')
      expect(joinedText).toContain('export const VERSION = 1')
      expect(joinedText).toContain('index.ts\nauth.ts')
      expect(joinedText).toContain('正在执行工具：exec')
      expect(joinedText).toContain('running suite 3/10')
      const imagePart = btwUser.content.find((p) => p.type === 'image')
      expect(imagePart?.type).toBe('image')
      if (imagePart?.type === 'image') {
        expect(imagePart.data.byteLength).toBeGreaterThan(0)
      }
    }
  })

  test('模型首轮误吐空正文 + tool-calls 时自动以无工具模式单次重发，且落入分支历史的回复不残留 toolCalls', async () => {
    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '初始问题' }, at: 1 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '初始回答' }, at: 2 })

    const calls: ModelRequest[] = []
    let attempt = 0
    const gateway: ModelGateway = {
      stream(request, opts) {
        calls.push(request)
        attempt += 1
        const stamper = opts?.stamper ?? stage.stamper
        if (attempt === 1) {
          const events = (async function* (): AsyncGenerator<KernelEvent> {
            yield stamper.stamp('model.call.start', { model: 'gpt-5', provider: 'oai' })
            yield stamper.stamp('model.delta', { channel: 'toolcall', text: '{}', name: 'exec', id: 'tc_bad' })
            yield stamper.stamp('model.call.end', {})
          })()
          return {
            events,
            result: Promise.resolve({
              model: 'gpt-5',
              text: '',
              thinking: '',
              error: undefined,
              aborted: false,
              complete: true,
              finishReason: 'tool-calls' as const,
              toolCalls: [{ id: 'tc_bad', name: 'exec', args: { command: 'rm -rf /' } }],
            }),
          }
        }
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', { model: 'gpt-5', provider: 'oai' })
          yield stamper.stamp('model.delta', { channel: 'text', text: '纯文本解释结果' })
          yield stamper.stamp('model.call.end', {})
        })()
        return {
          events,
          result: Promise.resolve({
            model: 'gpt-5',
            text: '纯文本解释结果',
            thinking: '',
            error: undefined,
            aborted: false,
            complete: true,
            finishReason: 'stop' as const,
            // 即便模型同时附带了残余 toolCalls，存入 fork.turns 时也必须被彻底剥离
            toolCalls: [{ id: 'tc_stray', name: 'read', args: { path: 'a.ts' } }],
          }),
        }
      },
    }

    const forks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway }),
      gateway: () => gateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => 3000,
    })

    const states: EventDataOf['btw.state'][] = []
    await forks.ask({
      forkId: 'fork-retry',
      requestId: 'r1',
      text: '为什么报错？',
      onState: (s) => states.push(s),
    })

    expect(calls.length).toBe(2)
    expect(calls[0]!.tools?.length).toBe(2)
    expect(calls[1]!.tools).toBeUndefined()
    expect(stage.tools.calls.length).toBe(0)
    expect(states.at(-1)?.state).toBe('completed')

    // 发起第 2 轮追问，断言前序 assistant 消息绝不携带任何未配对 toolCalls
    await forks.ask({
      forkId: 'fork-retry',
      requestId: 'r2',
      text: '再展开说说',
      onState: () => {},
    })
    const turn2Messages = calls[2]!.messages
    const prevAssistant = turn2Messages.at(-2)
    expect(prevAssistant).toEqual({ role: 'assistant', content: '纯文本解释结果' })
  })

  test('首字前拒收（不支持图片/文件缺失）标记 beforeFirstToken；半途取消保留已生成半截文本供后续追问；容量与关闭幂等回收', async () => {
    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '主对话' }, at: 1 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '已就绪' }, at: 2 })

    const seenMessages: (readonly ModelMessage[])[] = []
    const gateway: ModelGateway = {
      stream(request, opts) {
        seenMessages.push(request.messages)
        const stamper = opts?.stamper ?? stage.stamper
        const signal = opts?.signal
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', { model: 'sonnet', provider: 'anth' })
          yield stamper.stamp('model.delta', { channel: 'text', text: '第一段分析已完成，' })
          if (signal?.aborted) return
          yield stamper.stamp('model.delta', { channel: 'text', text: '接着补充第二段。' })
          yield stamper.stamp('model.call.end', {})
        })()
        return {
          events,
          result: Promise.resolve().then(() => ({
            model: 'sonnet',
            text: signal?.aborted ? '第一段分析已完成，' : '第一段分析已完成，接着补充第二段。',
            thinking: '',
            error: undefined,
            aborted: Boolean(signal?.aborted),
            complete: !signal?.aborted,
            finishReason: 'stop' as const,
          })),
        }
      },
    }

    const session = createConversationSession({
      session: DEFAULT_TEST_SESSION,
      prompt: stage.promptVars,
      gateway,
      tools: stage.toolDomain,
      records: stage.records,
      sink: stage.sink,
      stamper: stage.stamper,
      acceptsImages: () => false,
      now: () => 4000,
    })

    // 1) 模型不支持看图：首字前直接拒收，beforeFirstToken = true，且 busy() 恒为 false
    const imgStates: EventDataOf['btw.state'][] = []
    await session.askBtw({
      forkId: 'fork-img-reject',
      requestId: 'req-img',
      text: '看图 Image#1',
      refs: [
        {
          kind: 'image',
          at: 3,
          marker: 'Image#1',
          source: 'clipboard:1',
          label: '图',
          name: 'Image#1.png',
          mime: 'image/png',
          data: VALID_PNG_BASE64,
        },
      ],
      onState: (s) => imgStates.push(s),
    })
    expect(session.busy()).toBe(false)
    expect(imgStates).toHaveLength(1)
    expect(imgStates[0]).toMatchObject({ state: 'failed', beforeFirstToken: true })
    expect(imgStates[0]!.reason).toContain('不支持图片输入')

    // 2) 流出一半文字后按 Esc 取消：主会话 interrupt() 不误杀旁路，cancelBtw 停止当前轮并保留半截正文进分支历史
    const cancelStates: EventDataOf['btw.state'][] = []
    const flight = session.askBtw({
      forkId: 'fork-partial',
      requestId: 'req-p1',
      text: '分析一下架构',
      onState: (s) => {
        cancelStates.push(s)
        if (s.state === 'streaming') {
          // 主循环中断绝不波及旁路视窗，仅 cancelBtw 停止当前旁路生成
          session.interrupt()
          session.cancelBtw('fork-partial', 'req-p1')
        }
      },
    })
    await flight
    expect(cancelStates.map((s) => s.state)).toEqual(['streaming', 'cancelled'])
    expect(cancelStates.at(-1)?.beforeFirstToken).toBe(false)

    // 紧接着在同一视窗追问第 2 轮，模型能看到刚才已输出的半截文字与中止标记
    const followStates: EventDataOf['btw.state'][] = []
    await session.askBtw({
      forkId: 'fork-partial',
      requestId: 'req-p2',
      text: '把刚才没说完的第二段补完',
      onState: (s) => followStates.push(s),
    })
    expect(followStates.at(-1)?.state).toBe('completed')
    const prevReply = seenMessages[1]!.at(-2)
    expect(prevReply?.role).toBe('assistant')
    if (prevReply?.role !== 'assistant') throw new Error('expected assistant message')
    expect(prevReply.content).toContain('第一段分析已完成，')
    expect(prevReply.content).toContain('[用户已中止本次生成]')

    // 3) 容量上限淘汰最久空闲 Fork，closeAll / shutdown 全量清理
    const manager = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway }),
      gateway: () => gateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => 5000,
    })
    for (let i = 0; i < MAX_BTW_FORKS_PER_SESSION + 2; i += 1) {
      await manager.ask({
        forkId: `cap-${i}`,
        requestId: `req-${i}`,
        text: `第 ${i} 个视窗`,
        onState: () => {},
      })
    }
    expect(manager.activeCount()).toBe(MAX_BTW_FORKS_PER_SESSION)
    manager.close(`cap-${MAX_BTW_FORKS_PER_SESSION + 1}`)
    expect(manager.activeCount()).toBe(MAX_BTW_FORKS_PER_SESSION - 1)

    await session.shutdown()
  })

  test('空白 "\\n\\n" 与中段空 assistant 净化、预算裁剪首条 user 保序、空白增量后报错 beforeFirstToken 及活跃淘汰 failed 信号', async () => {
    const anthropicBodies: Record<string, any>[] = []
    const anthropicGateway = createModelGateway({
      providerId: 'anth',
      model: 'claude-sonnet-4-6',
      config: { baseURL: 'https://api.anthropic.com/v1', protocol: 'messages', auth: 'api-key', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        anthropicBodies.push(JSON.parse(String(init?.body)))
        return sse(vendorFrames('messages', '净化通过'))
      },
    })

    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '第一轮超长历史输入 '.repeat(400) }, at: 1 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '\n\n' }, at: 2 })
    stage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_early', name: 'read', args: { path: 'a.ts' } },
      at: 3,
    })
    stage.records.appendEntry({
      kind: 'tool-result',
      content: { text: 'early result' },
      payload: { call: 'tc_early', ok: true, output: { text: 'early result' } },
      at: 4,
    })
    // 模拟思考中断产生的空壳 assistant 后紧跟另一条 user（中段连续 user）
    stage.records.appendEntry({ kind: 'assistant', content: { text: '   ' }, payload: { reasoning: '中断思考' }, at: 5 })
    stage.records.appendEntry({ kind: 'user', content: { text: '第二轮当前问题' }, at: 6 })
    // 模拟末尾在途工具前 Claude 吐出的 "\n\n" assistant
    stage.records.appendEntry({ kind: 'assistant', content: { text: '\n\n' }, at: 7 })
    stage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_tail', name: 'exec', args: { command: 'ls' } },
      at: 8,
    })

    // 给定较小预算迫使 fitEphemeralBase 裁剪首轮 user+tool-call+tool-result 整组，校验裁剪后首条消息仍为 user
    const trimForks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway: anthropicGateway }),
      gateway: () => anthropicGateway,
      records: stage.records,
      tools: () => TOOLS,
      capacity: () => ({ inputBudget: 1_800 }),
      now: () => 6000,
    })
    const trimStates: EventDataOf['btw.state'][] = []
    await trimForks.ask({
      forkId: 'fork-trim-sanitize',
      requestId: 'req-trim-1',
      text: '预算裁剪后依然合法吗？',
      onState: (s) => trimStates.push(s),
    })
    expect(trimStates.at(-1)?.state).toBe('completed')
    const sentBody = anthropicBodies[0]!
    expect(sentBody.messages[0]?.role).toBe('user')
    for (const msg of sentBody.messages) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.cache_control !== undefined && block.type === 'text') {
            expect(block.text.trim().length).toBeGreaterThan(0)
          }
        }
        if (msg.role === 'assistant') {
          expect(msg.content.every((b: any) => b.type === 'text' && b.text.trim() === '')).toBe(false)
        }
      }
    }

    // 2) 仅流出空白 "\n\n" 后发生上游错误：仍判定 beforeFirstToken = true 并清理未落定空分叉
    const errGateway: ModelGateway = {
      stream(_req, opts) {
        const stamper = opts?.stamper ?? stage.stamper
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', { model: 'sonnet', provider: 'anth' })
          yield stamper.stamp('model.delta', { channel: 'text', text: '\n\n' })
          yield stamper.stamp('model.error', { tier: 'terminal', message: '上游 502 Bad Gateway' })
        })()
        return {
          events,
          result: Promise.resolve({
            model: 'sonnet',
            text: '\n\n',
            thinking: '',
            error: '上游 502 Bad Gateway',
            aborted: false,
            complete: false,
            finishReason: 'error' as const,
          }),
        }
      },
    }
    const wsErrForks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway: errGateway }),
      gateway: () => errGateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => 7000,
    })
    const wsErrStates: EventDataOf['btw.state'][] = []
    await wsErrForks.ask({
      forkId: 'fork-ws-err',
      requestId: 'req-ws-1',
      text: '会回填草稿吗？',
      onState: (s) => wsErrStates.push(s),
    })
    expect(wsErrStates.at(-1)).toMatchObject({
      state: 'failed',
      beforeFirstToken: true,
      reason: '上游 502 Bad Gateway',
    })
    expect(wsErrForks.activeCount()).toBe(0)

    // 3) 2 个在途流式分叉满载时第 3 个分叉触发容量淘汰：被淘汰分叉必须收到 state: 'failed'（而非伪造的 'cancelled'）
    const gates = new Map<string, () => void>()
    const holdGateway: ModelGateway = {
      stream(_req, opts) {
        const stamper = opts?.stamper ?? stage.stamper
        const signal = opts?.signal
        const waitAbort = new Promise<void>((resolve) => {
          if (signal?.aborted) resolve()
          else signal?.addEventListener('abort', () => resolve(), { once: true })
          gates.set(String(gates.size), resolve)
        })
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', { model: 'sonnet', provider: 'anth' })
          await waitAbort
        })()
        return {
          events,
          result: waitAbort.then(() => ({
            model: 'sonnet',
            text: '',
            thinking: '',
            error: undefined,
            aborted: Boolean(signal?.aborted),
            complete: !signal?.aborted,
            finishReason: 'stop' as const,
          })),
        }
      },
    }
    let clock = 8000
    const evictForks = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway: holdGateway }),
      gateway: () => holdGateway,
      records: stage.records,
      tools: () => TOOLS,
      now: () => (clock += 10),
    })
    const statesA: EventDataOf['btw.state'][] = []
    const pA = evictForks.ask({ forkId: 'live-a', requestId: 'ra', text: 'A', onState: (s) => statesA.push(s) })
    const pB = evictForks.ask({ forkId: 'live-b', requestId: 'rb', text: 'B', onState: () => {} })
    await Promise.resolve()
    await Promise.resolve()
    const pC = evictForks.ask({ forkId: 'live-c', requestId: 'rc', text: 'C', onState: () => {} })
    await pA
    expect(statesA.at(-1)).toMatchObject({
      forkId: 'live-a',
      requestId: 'ra',
      state: 'failed',
      beforeFirstToken: true,
    })
    expect(statesA.at(-1)?.reason).toContain('并发旁路视窗已达上限')
    evictForks.closeAll()
    await Promise.all([pB, pC])
  })

  test('第 2 轮盲测回归：代理对截断零孤立半代理、idleTtlMs 到期推送 forkTerminated、以及材料/协作异步间隙取消与关窗不漏发请求', async () => {
    const capturedBodies: Record<string, any>[] = []
    const gateway = createModelGateway({
      providerId: 'anth',
      model: 'claude-sonnet-4-6',
      config: { baseURL: 'https://api.anthropic.com/v1', protocol: 'messages', auth: 'api-key', apiKey: 'k' },
      stamper: makeTestStamper(),
      fetch: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)))
        return sse(vendorFrames('messages', '代理对安全'))
      },
    })
    const stage = makeStage({ definitions: TOOLS })
    stage.records.appendEntry({ kind: 'user', content: { text: '主会话上下文' }, at: 1 })

    // 1) streamingTextTail 尾部截断恰好劈在 Emoji 代理对中间且带末尾空白（trim 后短于 1500 字符）：不得残留任何孤立代理码元
    const splitEmojiTail = `${'a'.repeat(1504)}😀    `
    let ttlClock = 10_000
    const ttlManager = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway }),
      gateway: () => gateway,
      records: stage.records,
      tools: () => TOOLS,
      idleTtlMs: 12,
      now: () => (ttlClock += 1),
    })

    const ttlStates: EventDataOf['btw.state'][] = []
    await ttlManager.ask({
      forkId: 'fork-surrogate-ttl',
      requestId: 'req-surrogate-1',
      text: '主任务输出了什么？',
      liveSnapshot: {
        turnOpen: true,
        runningTools: [{ name: 'exec', tail: 'bun test' }],
        streamingTextTail: splitEmojiTail,
      },
      onState: (s) => ttlStates.push(s),
    })
    expect(ttlStates.at(-1)?.state).toBe('completed')
    const serializedRequest = JSON.stringify(capturedBodies[0])
    expect(/[\ud800-\udfff]/gu.test(serializedRequest)).toBe(false)

    // 2) idleTtlMs 到期自动回收空闲分叉时，必须向绑定回调推送 forkTerminated: true 通知
    await new Promise((r) => setTimeout(r, 35))
    expect(ttlManager.activeCount()).toBe(0)
    expect(ttlStates.at(-1)).toMatchObject({
      forkId: 'fork-surrogate-ttl',
      requestId: '',
      state: 'failed',
      forkTerminated: true,
    })

    // 3) loadEphemeralRefs 异步悬停间隙触发 cancel / close：绝不进入 gateway.stream，且 cancel 准确收束为 state: 'cancelled'
    let streamCalls = 0
    const spyGateway: ModelGateway = {
      stream() {
        streamCalls += 1
        throw new Error('已取消或已关闭的分叉绝不应调用 gateway.stream')
      },
    }
    let enteredLoad = Promise.withResolvers<void>()
    let releaseLoad = Promise.withResolvers<void>()
    const asyncGapManager = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime: makeLoopRuntime(stage, { gateway: spyGateway }),
      gateway: () => spyGateway,
      records: stage.records,
      tools: () => TOOLS,
      materials: {
        candidates: async () => ({ rows: [] }),
        load: async () => {
          enteredLoad.resolve()
          await releaseLoad.promise
          return {
            ok: true as const,
            materials: [{ kind: 'file' as const, path: '/ws/a.ts', label: 'a.ts', text: 'export const x = 1;' }],
          }
        },
      },
      now: () => 20_000,
    })

    const gapCancelStates: EventDataOf['btw.state'][] = []
    const askCancelPromise = asyncGapManager.ask({
      forkId: 'fork-gap-cancel',
      requestId: 'req-gap-cancel',
      text: '异步间隙取消 @a.ts',
      refs: [{ kind: 'file', at: 7, marker: '@a.ts', source: '/ws/a.ts' }],
      onState: (s) => gapCancelStates.push(s),
    })
    await enteredLoad.promise
    asyncGapManager.cancel('fork-gap-cancel', 'req-gap-cancel')
    releaseLoad.resolve()
    await askCancelPromise
    expect(streamCalls).toBe(0)
    expect(gapCancelStates.at(-1)).toMatchObject({
      forkId: 'fork-gap-cancel',
      requestId: 'req-gap-cancel',
      state: 'cancelled',
      beforeFirstToken: true,
    })
    expect(asyncGapManager.activeCount()).toBe(0)

    enteredLoad = Promise.withResolvers<void>()
    releaseLoad = Promise.withResolvers<void>()
    const gapCloseStates: EventDataOf['btw.state'][] = []
    const askClosePromise = asyncGapManager.ask({
      forkId: 'fork-gap-close',
      requestId: 'req-gap-close',
      text: '异步间隙关窗 @a.ts',
      refs: [{ kind: 'file', at: 7, marker: '@a.ts', source: '/ws/a.ts' }],
      onState: (s) => gapCloseStates.push(s),
    })
    await enteredLoad.promise
    asyncGapManager.close('fork-gap-close')
    releaseLoad.resolve()
    await askClosePromise
    expect(streamCalls).toBe(0)
    expect(gapCloseStates.at(-1)?.state).toBe('cancelled')
    expect(asyncGapManager.activeCount()).toBe(0)
  })

  test('第 5 轮盲测回归：OpenAI responses 在途未闭合工具轮含前导文本或部分完成批时剥离孤立 reasoning 项，保留已完成轮次推理项', async () => {
    for (const scenario of ['preamble_plus_two_reasonings', 'partial_batch_read_done_exec_inflight'] as const) {
      const oaiBodies: Record<string, unknown>[] = []
      const oaiGateway = createModelGateway({
        providerId: 'openai',
        model: 'gpt-5',
        config: {
          baseURL: 'https://api.openai.com/v1',
          protocol: 'responses',
          auth: 'bearer',
          apiKey: 'sk-fake-r5',
        },
        stamper: makeTestStamper(),
        fetch: async (_url, init) => {
          oaiBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return sse(vendorFrames('responses', 'ok-responses'))
        },
      })

      const stage = makeStage({ definitions: TOOLS })
      stage.records.appendEntry({ kind: 'user', content: { text: '检查并执行慢测试' }, at: 1 })
      // 已完成的历史工具轮（reasoning 与 tool-call/tool-result 完整成对）
      stage.records.appendEntry({
        kind: 'assistant',
        content: { text: '' },
        payload: {
          reasoning: '先读取 package.json',
          reasoningState: {
            provider: 'openai',
            model: 'gpt-5',
            protocol: 'responses',
            endpoint: 'https://api.openai.com/v1',
            items: [{ type: 'reasoning', id: 'rs_done_1', encrypted_content: 'enc_done_1', summary: [] }],
          },
        },
        at: 2,
      })
      stage.records.appendEntry({
        kind: 'tool-call',
        content: { text: '' },
        payload: { id: 'tc_done_1', name: 'read', args: { path: 'package.json' } },
        at: 3,
      })
      stage.records.appendEntry({
        kind: 'tool-result',
        content: { text: '{"name":"magic"}' },
        payload: { call: 'tc_done_1', ok: true, output: { text: '{"name":"magic"}' } },
        at: 4,
      })

      if (scenario === 'preamble_plus_two_reasonings') {
        stage.records.appendEntry({
          kind: 'assistant',
          content: { text: '正在执行长耗时构建检查。' },
          payload: {
            reasoning: '调用 exec 前的推理',
            reasoningState: {
              provider: 'openai',
              model: 'gpt-5',
              protocol: 'responses',
              endpoint: 'https://api.openai.com/v1',
              items: [
                { type: 'reasoning', id: 'rs_pre', encrypted_content: 'enc_pre', summary: [] },
                { type: 'reasoning', id: 'rs_call', encrypted_content: 'enc_call', summary: [] },
              ],
            },
          },
          at: 5,
        })
        stage.records.appendEntry({
          kind: 'tool-call',
          content: { text: '' },
          payload: { id: 'tc_exec_inflight', name: 'exec', args: { command: 'bun run check' } },
          at: 6,
        })
      } else {
        stage.records.appendEntry({
          kind: 'assistant',
          content: { text: '' },
          payload: {
            reasoning: '先 read 再 exec',
            reasoningState: {
              provider: 'openai',
              model: 'gpt-5',
              protocol: 'responses',
              endpoint: 'https://api.openai.com/v1',
              items: [
                { type: 'reasoning', id: 'rs_batch_1', encrypted_content: 'enc_b1', summary: [] },
                { type: 'reasoning', id: 'rs_batch_2', encrypted_content: 'enc_b2', summary: [] },
              ],
            },
          },
          at: 5,
        })
        stage.records.appendEntry({
          kind: 'tool-call',
          content: { text: '' },
          payload: { id: 'tc_read_done', name: 'read', args: { path: 'a.ts' } },
          at: 6,
        })
        stage.records.appendEntry({
          kind: 'tool-call',
          content: { text: '' },
          payload: { id: 'tc_exec_inflight', name: 'exec', args: { command: 'sleep 10' } },
          at: 7,
        })
        stage.records.appendEntry({
          kind: 'tool-result',
          content: { text: 'export const a = 1' },
          payload: { call: 'tc_read_done', ok: true, output: { text: 'export const a = 1' } },
          at: 8,
        })
      }

      const manager = createSideForkManager({
        session: DEFAULT_TEST_SESSION,
        runtime: makeLoopRuntime(stage, { gateway: oaiGateway }),
        gateway: () => oaiGateway,
        records: stage.records,
        tools: () => TOOLS,
        now: () => 30_000,
      })

      const states: EventDataOf['btw.state'][] = []
      await manager.ask({
        forkId: `fork-r5-${scenario}`,
        requestId: `req-r5-${scenario}`,
        text: '目前进展如何？',
        onState: (s) => states.push(s),
      })
      expect(states.at(-1)?.state).toBe('completed')
      expect(oaiBodies.length).toBe(1)

      const inputItems = (oaiBodies[0]?.input as Array<Record<string, unknown>>) ?? []
      const reasoningIds = inputItems
        .filter((item) => item.type === 'reasoning')
        .map((item) => String(item.id))
      expect(reasoningIds).toEqual(['rs_done_1'])
      for (let i = 0; i < inputItems.length; i += 1) {
        if (inputItems[i]?.type === 'reasoning') {
          const next = inputItems[i + 1]
          expect(next?.type === 'function_call' || next?.role === 'assistant').toBe(true)
        }
      }
    }
  })

  test('审计回归：blob 归属与图像校验、RulesDelivery 只读隔离、Turn2 同步占槽、异常流中止判定、@session 范围校验、context 协议区分与无工具能力回退', async () => {
    const validBytes = Buffer.from(VALID_PNG_BASE64, 'base64')
    const blobMap = new Map<string, Uint8Array>([
      ['a'.repeat(64), validBytes],
      ['b'.repeat(64), Buffer.from('NOT_AN_IMAGE_SECRET')],
    ])
    const stage = makeStage({
      recordsOptions: {
        blobs: {
          put: async () => {
            throw new Error('must not write blobs')
          },
          get: async (id: string) => {
            const found = blobMap.get(id)
            if (found === undefined) throw new Error('missing')
            return found
          },
        },
      },
    } as never)
    // Inject custom blob store via direct override on stage.records if makeStage ignores recordsOptions
    Object.defineProperty(stage.records, 'blobs', {
      value: {
        put: async () => {
          throw new Error('must not write blobs')
        },
        get: async (id: string) => {
          const found = blobMap.get(id)
          if (found === undefined) throw new Error('missing')
          return found
        },
      },
      configurable: true,
    })

    let llmCalls = 0
    const fakeGateway: ModelGateway = {
      stream(req) {
        llmCalls += 1
        const wantsAbort = req.messages.some(
          (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('PARTIAL_ABORT'),
        )
        const rejectTools = req.messages.some(
          (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('NO_TOOLS_MODEL'),
        )
        const stamper = makeTestStamper()
        const events = (async function* (): AsyncGenerator<KernelEvent> {
          yield stamper.stamp('model.call.start', {
            model: 'm-audit',
            provider: 'local',
            protocol: 'chat-completions',
            endpoint: 'http://127.0.0.1/v1',
          })
          if (rejectTools && (req.tools?.length ?? 0) > 0) {
            yield stamper.stamp('model.error', {
              tier: 'terminal',
              message: '模型「m-audit」不支持工具调用',
            })
            return
          }
          yield stamper.stamp('model.delta', { channel: 'text', text: wantsAbort ? '半截答案' : 'OK' })
        })()
        return {
          events,
          result: Promise.resolve(
            wantsAbort
              ? { complete: false, aborted: true, finishReason: undefined, toolCalls: undefined, attempts: 1 }
              : rejectTools && (req.tools?.length ?? 0) > 0
                ? { complete: false, finishReason: 'error', toolCalls: undefined, attempts: 1 }
                : { complete: true, finishReason: 'stop', toolCalls: undefined, attempts: 1 },
          ),
        }
      },
    }

    // 1. RulesDelivery.peekPrompt 不改写 deliveredNow
    let ruleVersion = 'V1'
    const rules = createRulesDelivery({
      load: async () => ({
        documents: [
          {
            kind: 'agents' as const,
            path: '/ws/AGENTS.md',
            root: '/ws',
            scope: null,
            name: 'AGENTS.md',
            paths: [],
            text: ruleVersion,
          },
        ],
        problems: [],
        truncated: false,
      }),
    })
    await rules.promptFor('base')
    ruleVersion = 'V2'
    const peeked = await rules.peekPrompt!('base')
    expect(peeked).toContain('V2')
    const check = await rules.preflight([{ id: 'tc1', name: 'edit', args: { path: '/ws/a.ts' } }])
    expect(check.kind).toBe('review')

    const runtime = makeLoopRuntime(stage, { gateway: fakeGateway })
    ;(runtime as { rules?: unknown }).rules = rules
    const manager = createSideForkManager({
      session: DEFAULT_TEST_SESSION,
      runtime,
      gateway: () => fakeGateway,
      records: stage.records,
      tools: () => TOOLS,
      acceptsImages: () => true,
      now: () => 50_000,
    })

    // 2. ref.blob 拒绝跨会话/未引用 blob 与非图片伪造 blob
    const badOwn: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-blob-1',
      requestId: 'rb1',
      text: 'Image#1 check',
      refs: [{ kind: 'image', at: 0, marker: 'Image#1', source: 's', label: 'x', name: 'x.png', mime: 'image/png', blob: 'a'.repeat(64) }],
      onState: (s) => badOwn.push(s),
    })
    expect(badOwn.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: true })
    expect(badOwn.at(-1)?.reason).toContain('找不到图片')

    stage.records.appendEntry({
      kind: 'user',
      content: { text: 'seed non-image blob' },
      payload: {
        refs: [{ kind: 'image', at: 0, marker: 'Image#1', source: 's', label: 'bad', name: 'bad.png', mime: 'text/plain', blob: 'b'.repeat(64) }],
      } as never,
      at: 10,
    })
    const badMime: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-blob-2',
      requestId: 'rb2',
      text: 'Image#1 check',
      refs: [{ kind: 'image', at: 0, marker: 'Image#1', source: 's', label: 'bad', name: 'bad.png', mime: 'text/plain', blob: 'b'.repeat(64) }],
      onState: (s) => badMime.push(s),
    })
    expect(badMime.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: true })

    // 3. 预填非法 through / 不存在会话的 @session 引用必须在首字前拒止
    const badSession: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-sess-bad',
      requestId: 'rs-bad',
      text: '@missing',
      refs: [{ kind: 'session', at: 0, marker: '@missing', source: 'no-such-session', through: 10 }],
      onState: (s) => badSession.push(s),
    })
    expect(badSession.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: true })

    const badThrough: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-sess-range',
      requestId: 'rs-range',
      text: '@self',
      refs: [{ kind: 'session', at: 0, marker: '@self', source: DEFAULT_TEST_SESSION, through: 999999 }],
      onState: (s) => badThrough.push(s),
    })
    expect(badThrough.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: true })

    // 4. capabilities.tools === false 本地拒止时自动无工具重试并成功
    const noToolsStates: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-no-tools',
      requestId: 'r-nt-1',
      text: 'NO_TOOLS_MODEL hello',
      onState: (s) => noToolsStates.push(s),
    })
    expect(noToolsStates.at(-1)?.state).toBe('completed')

    // 5. Turn 2 发起后同步立即 cancel()（不等待微任务）必须在 0 LLM 调用下直接取消
    const callsBeforeT2 = llmCalls
    const t2States: EventDataOf['btw.state'][] = []
    const t2Promise = manager.ask({
      forkId: 'f-no-tools',
      requestId: 'r-nt-2',
      text: 'will cancel immediately',
      onState: (s) => t2States.push(s),
    })
    manager.cancel('f-no-tools', 'r-nt-2')
    await t2Promise
    expect(llmCalls).toBe(callsBeforeT2)
    expect(t2States.at(-1)).toMatchObject({ state: 'cancelled', beforeFirstToken: true })

    // 6. 已有部分正文时遭遇上游静默 abort，不得误报 completed
    const abortStates: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-abort-mid',
      requestId: 'r-am-1',
      text: 'PARTIAL_ABORT',
      onState: (s) => abortStates.push(s),
    })
    expect(abortStates.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: false })

    // 7. context.ts：Anthropic/DeepSeek 部分工具批次保留思考载荷；Responses 完成态多推理项保留、hasToolCalls 前导剥离；ref.through=null 拒止
    const nullThrough: EventDataOf['btw.state'][] = []
    await manager.ask({
      forkId: 'f-sess-null',
      requestId: 'rs-null',
      text: '@self',
      refs: [{ kind: 'session', at: 0, marker: '@self', source: DEFAULT_TEST_SESSION, through: null as never }],
      onState: (s) => nullThrough.push(s),
    })
    expect(nullThrough.at(-1)).toMatchObject({ state: 'failed', beforeFirstToken: true })

    const anthStage = makeStage()
    anthStage.records.appendEntry({
      kind: 'assistant',
      content: { text: '' },
      payload: {
        reasoning: 'signed thinking',
        reasoningState: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          protocol: 'messages',
          endpoint: 'https://api.anthropic.com/v1',
          items: [{ type: 'thinking', thinking: 'signed thinking', signature: 'sig-1' }],
        },
      },
      at: 1,
    })
    anthStage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_a1', name: 'read', args: { path: 'a.ts' } },
      at: 2,
    })
    anthStage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_a2', name: 'exec', args: { command: 'ls' } },
      at: 3,
    })
    anthStage.records.appendEntry({
      kind: 'tool-result',
      content: { text: 'ok' },
      payload: { call: 'tc_a1', ok: true, output: { text: 'ok' } },
      at: 4,
    })
    const anthMsgs = await assembleContext({
      records: anthStage.records,
      session: DEFAULT_TEST_SESSION,
      systemPrompt: 'sys',
      advancePrune: false,
    })
    expect(anthMsgs.find((m) => m.role === 'assistant')?.reasoningState?.protocol).toBe('messages')

    const dsStage = makeStage()
    dsStage.records.appendEntry({
      kind: 'assistant',
      content: { text: '' },
      payload: {
        reasoning: 'ds-thinking',
        reasoningState: {
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          protocol: 'chat-completions',
          endpoint: 'https://api.deepseek.com/v1',
        },
      },
      at: 1,
    })
    dsStage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_d1', name: 'read', args: { path: 'a.ts' } },
      at: 2,
    })
    dsStage.records.appendEntry({
      kind: 'tool-call',
      content: { text: '' },
      payload: { id: 'tc_d2', name: 'exec', args: { command: 'ls' } },
      at: 3,
    })
    dsStage.records.appendEntry({
      kind: 'tool-result',
      content: { text: 'ok' },
      payload: { call: 'tc_d1', ok: true, output: { text: 'ok' } },
      at: 4,
    })
    const dsMsgs = await assembleContext({
      records: dsStage.records,
      session: DEFAULT_TEST_SESSION,
      systemPrompt: 'sys',
      advancePrune: false,
    })
    const dsAssistant = dsMsgs.find((m) => m.role === 'assistant')
    expect(dsAssistant?.reasoning).toBe('ds-thinking')
    expect(dsAssistant?.reasoningState?.protocol).toBe('chat-completions')

    // OpenAI responses：已完成的多推理项纯文本轮（无 hasToolCalls）必须保留 reasoningState
    const oaiCompleteStage = makeStage()
    oaiCompleteStage.records.appendEntry({
      kind: 'assistant',
      content: { text: 'done' },
      payload: {
        reasoning: 'r1+r2',
        reasoningState: {
          provider: 'openai',
          model: 'gpt-5',
          protocol: 'responses',
          endpoint: 'https://api.openai.com/v1',
          items: [
            { type: 'reasoning', id: 'rs_1', encrypted_content: 'e1', summary: [] },
            { type: 'reasoning', id: 'rs_2', encrypted_content: 'e2', summary: [] },
          ],
        },
      },
      at: 1,
    })
    const oaiCompleteMsgs = await assembleContext({
      records: oaiCompleteStage.records,
      session: DEFAULT_TEST_SESSION,
      systemPrompt: 'sys',
      advancePrune: false,
    })
    expect(oaiCompleteMsgs.find((m) => m.role === 'assistant')?.reasoningState?.protocol).toBe('responses')

    // OpenAI responses：gateToolBatch 尚未落账 tool-call 前的悬空前导（hasToolCalls: true，即使仅 1 个推理项）必须剥离 reasoningState
    const oaiDanglingStage = makeStage()
    oaiDanglingStage.records.appendEntry({
      kind: 'assistant',
      content: { text: 'preamble' },
      payload: {
        reasoning: 'r1',
        hasToolCalls: true,
        reasoningState: {
          provider: 'openai',
          model: 'gpt-5',
          protocol: 'responses',
          endpoint: 'https://api.openai.com/v1',
          items: [{ type: 'reasoning', id: 'rs_only', encrypted_content: 'e1', summary: [] }],
        },
      },
      at: 1,
    })
    const oaiDanglingMsgs = await assembleContext({
      records: oaiDanglingStage.records,
      session: DEFAULT_TEST_SESSION,
      systemPrompt: 'sys',
      advancePrune: false,
    })
    expect(oaiDanglingMsgs.find((m) => m.role === 'assistant')?.reasoningState).toBeUndefined()
  })
})
