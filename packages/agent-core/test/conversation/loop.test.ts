/**
 * 主循环 —— `agentLoop`（判据 · 主循环与上下文）。
 *
 * 判据逐条钉在此处：
 * - **Faux 全链**——调用 → 工具 → 回填 → 收束，走通一轮与多轮；
 * - **中断**——在途打断：流停止 · 本轮以 `turn.end{reason:'aborted'}` 收束；
 * - **同轮多工具**——按序逐个；一个被拒只影响该调用（以「拒绝」回填），其余照常；
 * - **提示词装配**——四段 ＋ 环境注入块齐；注入三项对。
 *
 * 接线走**测试台**（`./support/harness.ts`）——其中的工具域替身与真装配同形
 * （铸 `tool.call` → 问闸门 → 执行 → 铸 `tool.result`）。
 */

import { describe, expect, test } from 'bun:test'
import { agentLoop } from '../../src/conversation/agent-loop.ts'
import type { InputOutcome, LoopRuntime } from '../../src/conversation/agent-loop.ts'
import { buildSystemPrompt } from '../../src/conversation/prompt/index.ts'
import { PROMPT_VARS, makeLoopRuntime, makeStage, waitFor } from './support/harness.ts'
import type { Stage } from './support/harness.ts'

/** 一个不打断的信号——多数用例只关心跑完。 */
function idleSignal(): AbortSignal {
  return new AbortController().signal
}

/**
 * 跑一串轮并等它收场——用例的开场白。
 *
 * ⚠️ 收场类型为 `InputOutcome`（`TurnEndReason` ＋ 一种**没开轮的** `rejected`：
 * 显式选定的技能取不到时这一条压根不跑）。纯文本交代**永远取不到** `rejected`——
 * 这个函数只喂 `{ text }`，故它那三种轮次收场的断言语义一字未变。
 */
function run(runtime: LoopRuntime, text: string, signal = idleSignal()): Promise<InputOutcome> {
  return agentLoop(runtime, { text }, signal)
}

/** 事件序列（只取 kind）——「顺序对不对」的断言读起来最省事。 */
function kindsOf(stage: Stage): readonly string[] {
  return stage.sink.events.map((event) => event.kind)
}

/** 某次模型请求里各消息的角色序。 */
function rolesOf(stage: Stage, requestIndex: number): readonly string[] {
  return (stage.gateway.requests[requestIndex]?.messages ?? []).map((message) => message.role)
}

describe('主循环 · Faux 全链', () => {
  test('推理用时按思考片段至下一段正文的事件时间计算', async () => {
    const stage = makeStage({ turns: [{ thinking: '比较两组结果', text: '结论' }] })
    const runtime = makeLoopRuntime(stage)
    const stream = runtime.gateway.stream.bind(runtime.gateway)
    const gateway = {
      stream(...args: Parameters<typeof stream>) {
        const response = stream(...args)
        async function* events() {
          for await (const event of response.events) {
            if (event.kind === 'model.delta') yield { ...event, at: event.data.channel === 'thinking' ? 100 : 2200 }
            else yield event
          }
        }
        return { ...response, events: events() }
      },
    }
    await run({ ...runtime, gateway }, '请比较')
    expect(stage.records.entries.find(entry => entry.kind === 'assistant')?.payload).toMatchObject({ reasoningMs: 2100 })
  })

  test('一轮：调用 → 工具 → 回填 → 收束（事件序列与条目逐条对得上）', async () => {
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'ls' } }] }, // 第一轮：模型要调工具
        { text: '跑完了' }, // 第二轮：收束
      ],
    })

    const outcome = await run(makeLoopRuntime(stage), '看下目录')

    expect(outcome).toBe('settled')

    // —— 过程流：两轮，每轮以 turn.start / turn.end 包住 ——
    expect(kindsOf(stage)).toEqual([
      'message.user', // 轮外（输入先于轮）
      'turn.start',
      'model.call.start',
      'model.delta', // 工具名
      'model.delta', // 参数 JSON
      'model.call.end',
      'message.assistant',
      'tool.call', // 工具域替身铸
      'tool.result',
      'turn.end',
      'turn.start',
      'model.call.start',
      'model.delta', // 正文
      'model.call.end',
      'message.assistant',
      'turn.end',
    ])

    expect(stage.sink.byKind('turn.end').map((e) => e.data)).toEqual([
      { reason: 'settled', continues: true },
      { reason: 'settled' },
    ])

    // —— 内容流：四类条目按序落账（工具条目成对，为重放真源）——
    expect(stage.records.entries.map((entry) => entry.kind)).toEqual([
      'user',
      'assistant',
      'tool-call',
      'tool-result',
      'assistant',
    ])

    // —— 回填**送达模型**（循环写给模型看的证据）——
    expect(stage.gateway.requests).toHaveLength(2)
    expect(rolesOf(stage, 1)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(stage.gateway.requests[1]?.messages.findLast(message => message.role === 'tool')).toMatchObject({
      role: 'tool',
      name: 'exec',
      ok: true,
      output: '跑了 ls', // 配对键与助手侧同一（见 context.ts 文件头注 1）
    })

    // 工具规格随每次调用送模型（`ToolRuntime.definitions()` 的去处）
    expect(stage.gateway.requests[0]?.tools?.map((tool) => tool.name)).toEqual(['exec'])

    // —— 链引用：询问带的 `callRef` 指向那次 `tool.call` 事件（三参必填的那一件）——
    expect(stage.gate.requests[0]?.callRef).toBe(stage.sink.byKind('tool.call')[0]?.id)
  })

  test('多轮：两次交代各走一串轮，上下文接着长（条目是唯一真源）', async () => {
    const stage = makeStage({
      turns: [{ text: '好' }, { toolCalls: [{ name: 'exec', args: { command: 'pwd' } }] }, { text: '完事了' }],
    })
    const runtime = makeLoopRuntime(stage)

    expect(await run(runtime, '第一件')).toBe('settled')
    expect(await run(runtime, '第二件')).toBe('settled')

    // 第二次交代的第一轮：把**前面几轮的内容**原样带上（由条目重建，不是另存一份）
    expect(rolesOf(stage, 1)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(stage.gateway.requests[1]?.messages[1]).toEqual({ role: 'user', content: '第一件' })
    expect(stage.gateway.requests[1]?.messages[2]).toEqual({ role: 'assistant', content: '好' })

    // 第二次交代的工具回填同样送达
    expect(rolesOf(stage, 2)).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'tool'])

    // 轮号跨批次续着走（阶段 2 恢复要按记录重建同一串）
    expect(stage.stamper.turns).toEqual([1, undefined, 2, undefined, 3, undefined])
  })

  test('轮起止由对话域调 `beginTurn`——轮外事件 `turn` 为 `null`', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })

    await run(makeLoopRuntime(stage), '你好')

    // 模型层被测试钉死不调 beginTurn——接上时得自己调
    expect(stage.stamper.turns).toEqual([1, undefined])
    // 输入在轮外；轮内事件都带本轮号
    expect(stage.sink.byKind('message.user')[0]?.turn).toBeNull()
    expect(stage.sink.byKind('turn.start')[0]?.turn).toBe(1)
    expect(stage.sink.byKind('model.delta')[0]?.turn).toBe(1)
    expect(stage.sink.byKind('turn.end')[0]?.turn).toBe(1)
  })
})

describe('主循环 · 工具结果的两样输出', () => {
  test('条目载荷与该次 `tool.result` 事件的 `output` **同物**；条目正文＝面向模型的那份', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'ls' } }] }, { text: '完事了' }],
    })

    await run(makeLoopRuntime(stage), '看下目录')

    const recorded = stage.records.entries.find((entry) => entry.kind === 'tool-result')
    const event = stage.sink.byKind('tool.result')[0]
    if (event === undefined) throw new Error('没铸 `tool.result` 事件')

    // 记录侧形态：条目载荷 ≡ 事件 `output`（契约：两者同物——重放真源，不各记一份）
    expect(recorded?.payload).toEqual({ ok: event.data.ok, output: event.data.output })
    // 面向模型的正文：工具域截好的那份（送给模型的就是它）
    expect(recorded?.content).toEqual({ text: '跑了 ls' })
    expect(stage.gateway.requests[1]?.messages.findLast(message => message.role === 'tool')).toMatchObject({ output: '跑了 ls' })
  })

  test('大输出：记录侧落 blob（全量）· 面向模型侧取文本——条目与事件**不分叉**', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'ls -R' } }] }, { text: '完事了' }],
      handlers: { exec: () => ({ ok: true, output: '目录太长，只给前几行' }) },
      // 工具域把输出转成记录形态——大则落 blob（真工具域的活；替身照此模拟）。
      // 回调要到循环跑起来才被调用，那时 `stage` 已赋好值，闭包取值没问题
      record: async (text) => ({ blob: await stage.records.blobs.put(text) }),
    })

    await run(makeLoopRuntime(stage), '看下目录')

    const recorded = stage.records.entries.find((entry) => entry.kind === 'tool-result')
    const [event] = stage.sink.byKind('tool.result')
    if (event === undefined) throw new Error('没铸 `tool.result` 事件')

    // 记录形态是 blob 引用——若把面向模型的文本当内联记，条目与事件在此当场分叉
    expect('blob' in event.data.output).toBe(true)
    expect(recorded?.payload).toEqual({ ok: true, output: event.data.output })

    // 面向模型侧仍取文本（给模型看的），不因记录侧落了 blob 而变成引用
    expect(recorded?.content).toEqual({ text: '目录太长，只给前几行' })
    expect(stage.gateway.requests[1]?.messages.findLast(message => message.role === 'tool')).toMatchObject({
      output: '目录太长，只给前几行',
    })
  })
})

describe('主循环 · 提示词装配', () => {
  test('首条消息是系统提示词——四段 ＋ 环境注入块齐，注入三项对', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })

    await run(makeLoopRuntime(stage), '你好')

    const first = stage.gateway.requests[0]?.messages[0]
    expect(first?.role).toBe('system')

    const prompt = first?.role === 'system' ? first.content : ''
    for (const heading of ['## 身份', '## 行为规范', '## 工具使用指引', '## 权限姿态', '## 环境']) {
      expect(prompt).toContain(heading)
    }

    // 注入三项（`cwd` / `platform` / `date`）值取自构造入参，非就地取材
    expect(prompt).toContain('工作目录：/w')
    expect(prompt).toContain('平台：darwin')
    expect(prompt).toContain('日期：2026-09-18')

    // 逐字节即部件产物——循环不加工系统提示词
    expect(prompt).toBe(buildSystemPrompt(PROMPT_VARS))
  })
})

describe('主循环 · 同轮多工具', () => {
  test('串行发起——多条 exec 命令按调用序严格串行执行；回填按调用序', async () => {
    const timeline: string[] = []
    let active = 0
    let maxConcurrent = 0
    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'exec', args: { command: 'a' } },
            { name: 'exec', args: { command: 'b' } },
            { name: 'exec', args: { command: 'c' } },
          ],
        },
        { text: '都跑完了' },
      ],
      handlers: {
        exec: async (call) => {
          const command = String(call.args.command)
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          timeline.push(`开始 ${command}`)
          await new Promise((resolve) => setTimeout(resolve, 0))
          timeline.push(`结束 ${command}`)
          active -= 1
          return { ok: true, output: `跑了 ${command}` }
        },
      },
    })

    expect(await run(makeLoopRuntime(stage), '三件事')).toBe('settled')

    expect(maxConcurrent).toBe(1)
    expect(timeline).toEqual([
      '开始 a',
      '结束 a',
      '开始 b',
      '结束 b',
      '开始 c',
      '结束 c',
    ])

    // 三次调用各铸一条 `tool.call`（同轮多次，按序）
    expect(stage.sink.byKind('tool.call').map((e) => e.data.args['command'])).toEqual(['a', 'b', 'c'])

    // 回填按序进上下文——三条工具消息，次序即调用序
    const tools = (stage.gateway.requests[1]?.messages ?? []).filter((m) => m.role === 'tool')
    expect(tools.map((m) => (m.role === 'tool' ? m.output : ''))).toEqual([
      '跑了 a',
      '跑了 b',
      '跑了 c',
    ])

    // 三次调用的配对键两两同一（助手侧 `ToolCall.id` ≡ 工具侧 `callId`），且互不串位
    const assistant = (stage.gateway.requests[1]?.messages ?? [])[2]
    const ids = assistant?.role === 'assistant' ? (assistant.toolCalls ?? []).map((c) => c.id) : []
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
    expect(tools.map((m) => (m.role === 'tool' ? m.callId : ''))).toEqual(ids)
  })

  test('一个被拒只影响该调用——以「拒绝」回填，其余照常执行', async () => {
    const stage = makeStage({
      turns: [
        {
          toolCalls: [
            { name: 'exec', args: { command: 'a' } },
            { name: 'exec', args: { command: 'b' } },
            { name: 'exec', args: { command: 'c' } },
          ],
        },
        { text: '好' },
      ],
      // 扮闸门：只有中间那个拒绝
      auto: (call) => (call.args['command'] === 'b' ? 'reject' : 'approve'),
    })

    expect(await run(makeLoopRuntime(stage), '三件事')).toBe('settled')

    // 被拒者不执行；其余两个照常（阶段 1 全人工门：每个调用都问过）
    expect(stage.gate.requests.map((r) => r.call.args['command'])).toEqual(['a', 'b', 'c'])
    expect(stage.tools.calls.map((c) => c.args['command'])).toEqual(['a', 'c'])

    // 三条回填各归各位：拒绝以 `ok:false` 回填，不串位、不吞掉整轮
    const tools = (stage.gateway.requests[1]?.messages ?? []).filter((m) => m.role === 'tool')
    expect(tools.map((m) => (m.role === 'tool' ? [m.ok, m.output] : []))).toEqual([
      [true, '跑了 a'],
      [false, '已拒绝：exec'],
      [true, '跑了 c'],
    ])

    // 结果条目同样是三条（拒绝也落账——记录里看得到「问过、被拒了」）
    expect(stage.records.entries.filter((e) => e.kind === 'tool-result')).toHaveLength(3)
  })
})

describe('主循环 · 中断', () => {
  test('在途打断（模型流）：流停止 · 本轮以「中止」收束 · 半截正文不落账', async () => {
    const stage = makeStage({
      turns: [{ text: ['一', '二', '三', '四'] }],
      stepDelayMs: 2, // 给消费方留出打断的窗口
    })
    const controller = new AbortController()

    const running = run(makeLoopRuntime(stage), '说点长的', controller.signal)

    // 扮外壳：见到第一条正文增量就按 Ctrl+C
    await waitFor(
      () => (stage.sink.byKind('model.delta').length >= 1 ? true : undefined),
      '第一条正文增量',
    )
    controller.abort()

    expect(await running).toBe('aborted')

    // 流停止——四段只出来了一部分（不是跑完才停）
    expect(stage.sink.byKind('model.delta').length).toBeLessThan(4)

    // 本轮以「中止」收束
    expect(stage.sink.byKind('turn.end').map((e) => e.data)).toEqual([{ reason: 'aborted' }])

    // 半截流式消息**丢弃**（技术方案 · 恢复：未完成流式消息丢弃、记中止）
    expect(stage.records.entries.map((e) => e.kind)).toEqual(['user'])
    expect(stage.sink.byKind('message.assistant')).toHaveLength(0)
  })

  test('在途打断（执行中命令）：工具侧收 `signal` · 本轮以「中止」收束 · 结果照落账', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'sleep 100' } }] }],
      handlers: {
        // 长命令：一直等着被中止（真沙箱的 `signal` 语义——取消即返回，不抛）
        exec: (_call, opts) =>
          new Promise((resolve) => {
            const finish = (): void => resolve({ ok: false, output: '已中止' })
            if (opts.signal?.aborted === true) finish()
            else opts.signal?.addEventListener('abort', finish, { once: true })
          }),
      },
    })
    const controller = new AbortController()

    const running = run(makeLoopRuntime(stage), '跑个长命令', controller.signal)

    await waitFor(
      () => (stage.sink.byKind('tool.call').length >= 1 ? true : undefined),
      '工具跑起来',
    )
    controller.abort()

    expect(await running).toBe('aborted')
    expect(stage.sink.byKind('turn.end').map((e) => e.data)).toEqual([{ reason: 'aborted' }])

    // 中止的调用**照落账**（工具—结果成对）——记录不缺口；
    // 「有调用无结果」的在途标记留给「进程被杀」那一路（阶段 2 恢复的判据）
    expect(stage.records.entries.map((e) => e.kind)).toEqual([
      'user',
      'assistant',
      'tool-call',
      'tool-result',
    ])

    // 被中止的那一轮不再开下一轮（回到等待输入）
    expect(stage.gateway.requests).toHaveLength(1)
  })

  test('开跑前已中止——不发任何模型调用（不白起一轮）', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })
    const controller = new AbortController()
    controller.abort()

    expect(await run(makeLoopRuntime(stage), '你好', controller.signal)).toBe('aborted')

    expect(stage.gateway.requests).toHaveLength(0)
    expect(kindsOf(stage)).toEqual([]) // 执行前中止，不消费、不请求。
  })
})

describe('主循环 · 收场与兜底', () => {
  test('模型终态错误——本轮以「错误」收束，半截正文不落账（退避重发归阶段 2）', async () => {
    const stage = makeStage({
      turns: [{ text: '半截正文', error: { tier: 'terminal', message: '内容策略' } }],
    })

    expect(await run(makeLoopRuntime(stage), '你好')).toBe('error')

    expect(kindsOf(stage)).toEqual([
      'message.user',
      'turn.start',
      'model.call.start',
      'model.delta',
      'model.error', // 模型域铸（出错即终结，其后无 call.end）
      'turn.end',
    ])
    expect(stage.sink.byKind('turn.end').map((e) => e.data)).toEqual([{ reason: 'error' }])
    expect(stage.records.entries.map((e) => e.kind)).toEqual(['user'])
  })

  test('工具抛异常——以失败回填，不炸掉整轮（端口承诺「结果，不是异常」）', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'x' } }] }, { text: '知道了' }],
      handlers: {
        exec: () => {
          throw new Error('桩炸了')
        },
      },
    })

    expect(await run(makeLoopRuntime(stage), '跑一下')).toBe('settled')

    expect(stage.gateway.requests[1]?.messages.findLast(message => message.role === 'tool')).toMatchObject({ role: 'tool', ok: false })
    const last = stage.gateway.requests[1]?.messages.findLast(message => message.role === 'tool')
    expect(last?.role === 'tool' ? last.output : '').toContain('桩炸了')

    // 异常照落账（也是 `tool-result` 条目——模型下一轮看得到「这次没成」）
    expect(stage.records.entries.map((e) => e.kind)).toEqual([
      'user',
      'assistant',
      'tool-call',
      'tool-result',
      'assistant',
    ])
    const callEntry = stage.records.entries.find(e => e.kind === 'tool-call')
    const resultEntry = stage.records.entries.find(e => e.kind === 'tool-result')
    expect((resultEntry?.payload as { call?: string } | undefined)?.call).toBe(
      (callEntry?.payload as { id?: string } | undefined)?.id,
    )
  })

  test('非调用方中止导致 result.aborted 时视为流中断错误，不把半截回复记作 settled', async () => {
    const stage = makeStage()
    const runtime = makeLoopRuntime(stage, {
      gateway: {
        stream: () => ({
          events: (async function* () {
            yield stage.stamper.stamp('model.call.start', { model: 'fake' })
            yield stage.stamper.stamp('model.delta', { channel: 'text', text: '半截回答' })
          })(),
          result: Promise.resolve({
            model: 'fake',
            text: '半截回答',
            thinking: '',
            toolCalls: [],
            aborted: true,
            complete: true,
          }),
        }),
      },
    })

    const outcome = await run(runtime, '你好')
    expect(outcome).toBe('error')
    expect(stage.sink.byKind('error')).toHaveLength(1)
    expect(stage.sink.byKind('turn.end').map(e => e.data)).toEqual([{ reason: 'error' }])
    expect(stage.records.entries.filter(e => e.kind === 'assistant')).toHaveLength(0)
  })

  test('批前 withhold 与中止补账均在 tool-result 载荷保留 call id', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'ls' } }, { name: 'exec', args: { command: 'pwd' } }] }],
    })
    const runtime = makeLoopRuntime(stage, {
      collaboration: {
        context: async () => undefined,
        consume: async () => false,
        requested: () => {},
        admit: (call) => call ? '禁止执行' : undefined,
      },
    })

    await run(runtime, '跑两条')
    const callIds = stage.records.entries.filter(e => e.kind === 'tool-call').map(e => (e.payload as { id?: string }).id)
    const resultCalls = stage.records.entries.filter(e => e.kind === 'tool-result').map(e => (e.payload as { call?: string }).call)
    expect(resultCalls).toEqual(callIds)

    const abortedStage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'ls' } }, { name: 'exec', args: { command: 'pwd' } }] }],
    })
    const controller = new AbortController()
    let calls = 0
    const abortedRuntime = makeLoopRuntime(abortedStage, {
      collaboration: {
        context: async () => undefined,
        consume: async () => {
          calls += 1
          if (calls === 2) controller.abort()
          return false
        },
        requested: () => {},
        admit: () => undefined,
      },
    })
    expect(await (await import('../../src/conversation/agent-loop.ts')).agentLoop(abortedRuntime, { text: '中止批' }, controller.signal)).toBe('aborted')
    const abortedCallIds = abortedStage.records.entries.filter(e => e.kind === 'tool-call').map(e => (e.payload as { id?: string }).id)
    const abortedResultCalls = abortedStage.records.entries.filter(e => e.kind === 'tool-result').map(e => (e.payload as { call?: string }).call)
    expect(abortedResultCalls).toEqual(abortedCallIds)
  })
})

describe('主循环 · 大负载落 blob', () => {
  test('超阈值正文转 blob（条目存引用）——装配时解析回文本', async () => {
    // 阈值 4：用户那句（4 字）内联、助手那句（5 字）超限转 blob——两边都验到
    const stage = makeStage({ turns: [{ text: '很长的正文' }, { text: '收到' }] })
    const runtime = makeLoopRuntime(stage, { blobThreshold: 4 })

    expect(await run(runtime, '说点长的')).toBe('settled')

    // 写侧：超阈值即转 blob——条目里只有引用（规则 ②：大负载落 blob）
    // ⚠️ 别用 `expect.any(...)` 断活对象：bun 的 `toMatchObject` 会把断言结果**回写**进
    // received（此处曾把 blob 引用写成 `"[object ExpectAny]"`，下一轮装配当场取不到 blob）
    expect(stage.records.entries[0]?.content).toEqual({ text: '说点长的' })
    expect(stage.records.entries[1]?.kind).toBe('assistant')
    expect('blob' in (stage.records.entries[1]?.content ?? {})).toBe(true)

    // 全文在 blob 里等着被取回（条目只存引用，正文不重复落库）
    expect(stage.records.blobRefs).toHaveLength(1)
    const [ref] = stage.records.blobRefs
    if (ref === undefined) throw new Error('助手正文没落 blob')
    expect(new TextDecoder().decode(await stage.records.blobs.get(ref))).toBe('很长的正文')

    // 读侧：下一次调用把引用解析回文本（上下文里看得见原文）
    expect(await run(runtime, '接着说')).toBe('settled')
    expect(stage.gateway.requests[1]?.messages[1]).toEqual({ role: 'user', content: '说点长的' })
    expect(stage.gateway.requests[1]?.messages[2]).toEqual({
      role: 'assistant',
      content: '很长的正文',
    })
  })
})

// ══ 空 assistant 条目 ══════════════════════════════════════════════

describe('主循环 · 空 assistant 条目', () => {
  /** 条目 kind 序列（记录域桩留痕）。 */
  const entryKinds = (stage: Stage): readonly string[] => stage.records.entries.map((row) => row.kind)

  test('整轮**什么都没产出**（无正文 · 无思考 · 无工具）——不落 `assistant` 条目、不发事件', async () => {
    const stage = makeStage({ turns: [{ text: '' }] })

    await run(makeLoopRuntime(stage), '说点什么')

    // 只有用户那一条；`message.assistant` 也没发（事件与条目**同进同退**）
    expect(entryKinds(stage)).toEqual(['user'])
    expect(kindsOf(stage)).not.toContain('message.assistant')
  })

  test('**有工具调用时那条条目必须落**——它是上下文配对的锚', async () => {
    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'exec', args: { command: 'ls' } }] }, { text: '好' }],
    })

    await run(makeLoopRuntime(stage), '跑一下 ls')

    // 条目：user → assistant（锚）→ tool-call → tool-result → assistant
    expect(entryKinds(stage)).toEqual(['user', 'assistant', 'tool-call', 'tool-result', 'assistant'])
    expect(kindsOf(stage)).toContain('message.assistant')

    // **锚的实证**：第二次模型调用的上下文里，工具往返整段都在
    // （若误删空条目护栏，这里会退化成只有 system ＋ user）
    expect(rolesOf(stage, 1)).toEqual(['system', 'user', 'assistant', 'tool'])
  })

  test('纯只读工具批（read + grep）并发执行、按发起序落账', async () => {
    let active = 0
    let maxConcurrent = 0
    let releaseBoth!: () => void
    const bothEntered = new Promise<void>((resolve) => { releaseBoth = resolve })
    const raceTimeout = () => Promise.race([bothEntered, new Promise<void>((resolve) => setTimeout(resolve, 100))])

    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'read', args: { path: 'a.ts' } }, { name: 'grep', args: { pattern: 'x' } }] },
        { text: '读完了' },
      ],
      definitions: [
        { name: 'read', summary: '读', parameters: {}, danger: { level: 'light' }, readOnly: true },
        { name: 'grep', summary: '搜', parameters: {}, danger: { level: 'light' }, readOnly: true },
      ],
      handlers: {
        read: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          if (active === 2) releaseBoth()
          await raceTimeout()
          active -= 1
          return { ok: true, output: 'read-ok' }
        },
        grep: async () => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)
          if (active === 2) releaseBoth()
          await raceTimeout()
          active -= 1
          return { ok: true, output: 'grep-ok' }
        },
      },
    })

    expect(await run(makeLoopRuntime(stage), '同时读和搜')).toBe('settled')
    expect(maxConcurrent).toBe(2)
    const results = stage.records.entries.filter((entry) => entry.kind === 'tool-result')
    expect(results.map((entry) => (entry.content as { text?: string })?.text)).toEqual(['read-ok', 'grep-ok'])
  })
})
