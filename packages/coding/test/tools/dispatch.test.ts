/**
 * U06 · 分发回环 —— 机制的第二件（分发：请求 → 闸门 → 执行 → 回填）。
 *
 * 判据（任务书 · 退出条件）——
 * ① **分发回环**：请求 → 闸门 → 执行 → 结果走通一遍，四件事各留其痕；
 * ② **闸门不可绕过**：`invoke` 内必经 `PermissionGate.decide`；拒绝则该调用以「拒绝」回填、
 *    **不执行**；
 * ③ **危险归类**：本域只声明 `by-call`，**不替权限域判**——故用例反钉「本域没往闸门塞结论」。
 *
 * 事件链口径（契约 · 三个 id 各有空间）——`tool.call` / `tool.output.delta` / `tool.result`
 * 三处的 `call` 同指**该次 `tool.call` 事件的 id**；`ToolCall.id`（供应商侧）只用于回填配对，
 * 与它**不是一串**。用例两处都钉。
 */

import { describe, expect, test } from 'bun:test'
import type { ToolResult } from '@magic/protocol'
import type { ToolRuntime as ToolRuntimePort } from '@magic/agent-core'
import { TRANSIENT_EVENT_KINDS } from '@magic/protocol'
import { FIXED_AT } from '../support/faux/index.ts'
import { execCall, makeToolDeps, ROOT, SESSION } from './helpers.ts'

describe('分发回环：请求 → 闸门 → 执行 → 结果', () => {
  test('批准 → 执行 → 回填：三件事各留其痕，返回值照终值', async () => {
    const deps = makeToolDeps({ exec: { 'ls -a': { ok: true, exit: 0, stdout: 'a\nb\n', stderr: '' } } })

    const outcome = await deps.runtime.invoke(execCall('ls -a'), {})

    // ① 真的执行了——命令原样交沙箱
    expect(deps.sandbox.execs.map((e) => e.cmd)).toEqual(['ls -a'])

    // ② 回填给调用方（循环据以喂模型）
    expect(outcome.ok).toBe(true)
    expect(outcome.output).toBe('[退出 0 · /work/proj]\na\nb\n')

    // ③ 事件链——请求 → 结果，同一条链
    expect(deps.sink.events.map((e) => e.kind)).toEqual(['tool.call', 'tool.result'])
    const call = deps.sink.byKind('tool.call')[0]
    const result = deps.sink.byKind('tool.result')[0]
    if (call === undefined || result === undefined) throw new Error('请求 / 结果两个事件没发全')

    expect(call.data).toEqual({ name: 'exec', args: { description: '测试命令', command: 'ls -a' } })
    expect(result.data.call).toBe(call.id)
    expect(result.data.ok).toBe(true)
    expect(result.data.output).toEqual({ text: '[退出 0 · /work/proj]\na\nb\n' })

    // ④ 信封照铸造器——会话 / 轮 / 时间由铸造器盖，本域**不自取时钟**
    //    （对的是铸造器桩的固定时钟：若本域自己 `Date.now()`，这一条当场红）
    expect(call.session).toBe(SESSION)
    expect(call.at).toBe(FIXED_AT)
    expect(result.at).toBe(FIXED_AT)
  })

  test('链引用＝该次 tool.call 事件的 id——与供应商侧调用 id 不是一串', async () => {
    const deps = makeToolDeps()

    const outcome = await deps.runtime.invoke(execCall('ls', 'call_vendor_9'), {})

    const call = deps.sink.byKind('tool.call')[0]
    if (call === undefined) throw new Error('请求事件没发')

    expect(outcome.callRef).toBe(call.id)
    expect(outcome.callRef).not.toBe('call_vendor_9')

    // 闸门拿到的是**链引用**（第四件必填——不设哨兵兜底）
    expect(deps.gate.requests[0]?.callRef).toBe(call.id)
  })

  test('闸门在路径内：问在前、执行在后；决策时执行体一次都没碰', async () => {
    const order: string[] = []
    const deps = makeToolDeps({
      decider: () => {
        order.push('decide')
        return 'approve'
      },
      exec: () => {
        order.push('exec')
        return { ok: true, exit: 0, stdout: '', stderr: '' }
      },
    })

    await deps.runtime.invoke(execCall('ls'), {})

    expect(order).toEqual(['decide', 'exec'])
  })

  test('闸门拿到的根视图＝工作区给的纯数据（端口不进端口）', async () => {
    const deps = makeToolDeps()

    await deps.runtime.invoke(execCall('ls'), {})

    // **两张表都给**（U22）：执行域的落点判据是「规范形 ＋ 声明原形」，闸门那一侧要与它同源
    // ——桩里两张表逐字相同（测试根没有软链），真装配里 macOS 的 `/tmp` 与 `/private/tmp` 才分得开
    expect(deps.gate.requests[0]?.ctx).toEqual({
      roots: [ROOT],
      declaredRoots: [ROOT],
      defaultRoot: ROOT,
    })
    // 纯数据——不许夹带端口（工作区 / 沙箱的成员一个都不能有）
    expect(Object.keys(deps.gate.requests[0]?.ctx ?? {}).sort()).toEqual([
      'declaredRoots',
      'defaultRoot',
      'roots',
    ])
  })

  test('本域不替权限域判：危险结论不进闸门调用', async () => {
    const deps = makeToolDeps()

    // 一条命令、一份参数——闸门收到的只有调用本身与上下文，没有“轻重”之类的判定
    await deps.runtime.invoke(execCall('rm -rf build'), {})

    expect(Object.keys(deps.gate.requests[0] ?? {}).sort()).toEqual(['call', 'callRef', 'ctx'])
  })

  test('拒绝 → 以「拒绝」回填、不执行；链照样收尾（请求 → 结果）', async () => {
    const deps = makeToolDeps({ decider: 'reject' })

    const outcome = await deps.runtime.invoke(execCall('rm -rf build'), {})

    expect(deps.gate.requests).toHaveLength(1) // 问了
    expect(deps.sandbox.execs).toHaveLength(0) // 但没执行
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toBe('已拒绝——未执行')

    expect(deps.sink.events.map((e) => e.kind)).toEqual(['tool.call', 'tool.result'])
    const result = deps.sink.byKind('tool.result')[0]
    expect(result?.data.ok).toBe(false)
    expect(result?.data.output).toEqual({ text: '已拒绝——未执行' })
    expect(result?.data.call).toBe(deps.sink.byKind('tool.call')[0]?.id)
  })

  test('未注册的工具直接失败，不创建授权', async () => {
    const deps = makeToolDeps()

    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'nope', args: {} }, {})

    expect(deps.gate.requests).toHaveLength(0)
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('未注册')
    expect(deps.sink.byKind('tool.result')[0]?.data.call).toBe(outcome.callRef)
  })

  test('命令写在别的键里：报「缺 command」，并把收到的键摆出来；多给的键不拦', async () => {
    // 用户 2026-11-20 定：只校必填，不校多给。故这里不再有「未声明字段」——
    // 命令写在 `cmd` 里就是**没给 command**，回执把收到的键摆出来供它改。
    const deps = makeToolDeps()

    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'exec', args: { description: '测试命令', cmd: 'ls' } }, {})

    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('本次收到的键')
    expect(outcome.output).toContain('cmd')
    expect(deps.gate.requests).toHaveLength(0)
    expect(deps.sandbox.execs).toHaveLength(0)
  })

  test('一个参数都没有 / 只给了别的键：把收到的键摆出来', async () => {
    const empty = await makeToolDeps().runtime.invoke({ id: 'c1', name: 'exec', args: {} }, {})
    expect(empty.output).toBe('参数错误：exec 要的是 command（命令写在 command 里）；本次没有收到任何参数；未执行')

    // `cwd` 已不是参数（用户 2026-11-20 定）：多带它不拦、也不参与执行——但 command 仍必填
    const cwdOnly = await makeToolDeps().runtime.invoke({ id: 'c2', name: 'exec', args: { description: '测试命令', cwd: 'src' } }, {})
    expect(cwdOnly.ok).toBe(false)
    expect(cwdOnly.output).toContain('本次收到的键')
  })

  test('参数解析不出直接失败，不创建授权', async () => {
    const deps = makeToolDeps()

    const outcome = await deps.runtime.invoke(
      { id: 'c1', name: 'exec', args: { description: '测试命令',}, invalid: true },
      {},
    )

    expect(deps.gate.requests).toHaveLength(0)
    expect(deps.sandbox.execs).toHaveLength(0) // 解析不出的调用不执行
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('参数解析不出')
  })

  test('只有合法调用进入唯一权限闸门', async () => {
    const cases = [
      { id: 'c1', name: 'exec', args: { description: '测试命令', command: 'ls' } },
      { id: 'c2', name: 'nope', args: {} },
      { id: 'c3', name: 'exec', args: { description: '测试命令', command: 42 } },
      { id: 'c4', name: 'exec', args: { description: '测试命令',}, invalid: true },
    ]

    for (const call of cases) {
      const deps = makeToolDeps()
      await deps.runtime.invoke(call, {})
      expect(deps.gate.requests).toHaveLength(call.id === 'c1' ? 1 : 0)
    }
  })

  test('工具自己抛错 → 以失败回填（炸掉循环不是工具域该干的事）', async () => {
    const deps = makeToolDeps({
      tools: [
        {
          spec: { name: 'boom', summary: '炸', parameters: {}, danger: { level: 'light' } },
          prepare: args => args,
    run: () => {
            throw new Error('执行体炸了')
          },
        },
      ],
    })

    const outcome = await deps.runtime.invoke({ id: 'c1', name: 'boom', args: {} }, {})

    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('执行体炸了')
    expect(deps.sink.byKind('tool.result')[0]?.data.ok).toBe(false)
  })

  test('端口面：返回的就是契约 ToolResult——三件齐备，且不自造补充', async () => {
    const deps = makeToolDeps()

    // 编译期探针——工具域的实现**即**契约端口（U11 装配按端口注入各域）。
    // 第 1 轮的「结构超集」已随契约补锚撤掉：本域不再有第二套形态。
    const port: ToolRuntimePort = deps.runtime
    const result: ToolResult = await port.invoke(execCall('ls'), {})

    expect(result.ok).toBe(true)
    // 事实行每次都带：退出状态 ＋ 实际工作目录（模型不必猜「我刚才在哪跑」）
    expect(result.output).toBe('[退出 0 · /work/proj]')

    // 键集钉死：契约四件之外**不许再多**（`call` 是 2026-11-17 契约补的模型调用引用）
    expect(Object.keys(result).sort()).toEqual(['call', 'callRef', 'content', 'ok', 'output'])

    // 定义面照端口出（默认集＝工具集 v1 七件——U13 到站后；阶段 1 的「仅 exec」作废）
    expect(port.definitions().map((d) => d.name)).toEqual([
      'exec',
      'read',
      'write',
      'edit',
      'grep',
      'glob',
      'ls',
    ])
  })

  test('两处 callRef 是同一次调用的同一个 id；content 与事件同物（第 2 轮契约补锚核对）', async () => {
    const deps = makeToolDeps()

    const outcome = await deps.runtime.invoke(execCall('ls'), {})

    const call = deps.sink.byKind('tool.call')[0]
    const result = deps.sink.byKind('tool.result')[0]
    const request = deps.gate.requests[0]
    if (call === undefined || result === undefined || request === undefined) {
      throw new Error('请求 / 询问 / 结果三者没发全')
    }

    // ① 条目侧的来处（`ToolResult.callRef`）＝ 询问侧的来处（`decide` 第三参）＝ `tool.call` 的 id
    //    ——**同一次调用、同一个 id**，四事件才串得成一条链
    expect(outcome.callRef).toBe(request.callRef)
    expect(outcome.callRef).toBe(call.id)

    // ② `content` 与 `tool.result` 事件的 `output` **同物**（不是「值相等」，是同一个）
    //    ——各造一份就会在重放时分叉
    expect(result.data.output).toBe(outcome.content)
  })

  test('瞬时增量不进持久面——扇出照契约的不落库清单判别', async () => {
    const deps = makeToolDeps({
      exec: (_cmd, opts) => {
        opts.onOutput?.({ channel: 'stdout', text: '走' })
        return { ok: true, exit: 0, stdout: '走', stderr: '' }
      },
    })

    await deps.runtime.invoke(execCall('x'), {})

    // 扮装配的扇出：持久类落库，瞬时类只推送（契约 · 规则 ①）
    expect(TRANSIENT_EVENT_KINDS).toContain('tool.output.delta')
    for (const event of deps.sink.events) {
      if (!TRANSIENT_EVENT_KINDS.includes(event.kind)) deps.records.appendEvent(event)
    }

    expect(deps.records.events.map((e) => e.kind)).toEqual(['tool.call', 'tool.result'])
  })
})

// ══ U77 · 删除那一类被内核拒时：回执要指路 ═══════════════════════════

/**
 * 设计 · 权限「`rm` 直接拒，指路 `trash`」（**本单权威**）：
 *
 * > **`rm` 那类 ⇒ 直接拒**（**不是"问"**），**回执里告诉模型用什么**……
 * > **不要只说"拒绝"。**
 *
 * 而 `shred` / `srm` 是另一支：**它要的就是不可逆**——**回执不给替代**。
 *
 * ## 为什么在工具域钉这一条
 *
 * **拒这件事**归权限域（它答 `reject`），**怎么说**归本域（`messages.ts`）。
 * 两件分得开，是因为「用户拒」与「内核拒」**要说的不是同一句话**：
 * 前者是用户的决定（停下问清），后者得**告诉模型该用什么**——只拒不说，
 * 它只会换着花样再试。本域判断这件事的唯一依据是**闸门给的 `refusalOf`**（契约那一口），
 * 它自己不解析命令（域间不 import）。
 */
describe('内核拒的那一笔：回执指路（用户拒的那一笔照旧）', () => {
  test('`irreversible` ＋ 这台机器有 `trash` ⇒ 说清为什么 ＋ 指路', async () => {
    const deps = makeToolDeps({ refusal: 'irreversible', trashAvailable: true })

    const outcome = await deps.runtime.invoke(execCall('rm -rf build'), {})

    expect(deps.sandbox.execs, '拒＝**一步都不跑**').toHaveLength(0)
    expect(deps.sink.byKind('tool.result')[0]?.data.ok).toBe(false)
    // 为什么（不可逆）＋ 用什么（`trash`，进废纸篓、能捞回）
    expect(outcome.output).toContain('不可逆')
    expect(outcome.output).toContain('trash')
    expect(outcome.output).toContain('废纸篓')
  })

  test('`irreversible` ＋ 这台机器**没有** `trash` ⇒ **如实说**，不许指一个跑不了的命令', async () => {
    const deps = makeToolDeps({ refusal: 'irreversible', trashAvailable: false })

    const outcome = await deps.runtime.invoke(execCall('rm -rf build'), {})

    expect(outcome.output).toContain('这台机器上没有 `trash`')
    // **不许**再指它（工单：指一个跑不了的命令比不指更坏）
    expect(outcome.output).not.toContain('改用 `trash`')
  })

  test('**用户拒的那一笔照旧**那句泛泛的——两种"拒"分得开', async () => {
    const deps = makeToolDeps({ decider: 'reject' }) // 替身闸门没给 `refusalOf`（＝人答的）

    const outcome = await deps.runtime.invoke(execCall('rm -rf build'), {})

    expect(outcome.output).toBe('已拒绝——未执行')
  })

  test('回执的**首行**要能独立读（被拒的工具在屏上折叠成一行）', async () => {
    const deps = makeToolDeps({ refusal: 'irreversible', trashAvailable: true })

    const outcome = await deps.runtime.invoke(execCall('rm -rf build'), {})
    const first = outcome.output.split('\n')[0] ?? ''

    // 首行同时带上「为什么」与「用什么」——屏上那一行取的就是它
    expect(first).toContain('不可逆')
    expect(first).toContain('trash')
  })
})


describe('exec 的 description：必填，最多 50 字', () => {
  test('缺 / 空 ⇒ 说清怎么写，不执行、不请求闸门', async () => {
    for (const args of [{ command: 'ls' }, { command: 'ls', description: '' }, { command: 'ls', description: '   ' }]) {
      const deps = makeToolDeps()
      const outcome = await deps.runtime.invoke({ id: 'c1', name: 'exec', args }, {})
      expect(outcome.ok).toBe(false)
      expect(outcome.output).toContain('description 必填')
      expect(deps.gate.requests).toHaveLength(0)
      expect(deps.sandbox.execs).toHaveLength(0)
    }
  })

  test('50 字整好通过，51 字当场拒——按字（码点）数，不按字节', async () => {
    const fifty = '一'.repeat(50)
    const ok = makeToolDeps()
    expect((await ok.runtime.invoke({ id: 'c1', name: 'exec', args: { command: 'ls', description: fifty } }, {})).ok).toBe(true)

    const tooLong = makeToolDeps()
    const outcome = await tooLong.runtime.invoke({ id: 'c2', name: 'exec', args: { command: 'ls', description: `${fifty}多` } }, {})
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('最多 50 字')
    expect(tooLong.sandbox.execs).toHaveLength(0)
  })
})

describe('D58 · 无效调用不产生授权与执行', () => {
  test('错误字段、参数形态、类型和组合均直接回填失败，原始调用与结果配对', async () => {
    const cases = [
      ['exec', { cmd: 'echo wrong' }], ['exec', {}], ['exec', { command: '  ' }], ['exec', { command: 1 }],
      ...([0, -1, '5', false, Infinity] as const).map(timeoutMs => ['exec', { command: 'echo test', timeoutMs }]),
      ['exec', { command: 'echo test', cwd: 'src' }], ['exec', { command: 'echo test', description: '' }],
      ['exec', { command: 'echo test', description: '一'.repeat(51) }], ['exec', { command: 'echo test', description: 3 }],
      ['exec', { command: 'echo test', background: 'true' }], ['exec', { command: 'echo test', description: '测试命令', background: true, timeoutMs: 3 }],
      ['exec', null], ['exec', []], ['exec', 'bad'], ['missing', {}],
      ['read', {}], ['write', { path: 'file', content: 3 }], ['edit', { path: 'file', old: 'text', new: 3 }],
      ['grep', { pattern: '[' }], ['ls', { path: false }],
    ] as const
    for (const [name, args] of cases) {
      const deps = makeToolDeps()
      const outcome = await deps.runtime.invoke({ id: 'invalid', name: name as string, args: args as never }, {})
      expect(outcome.ok).toBe(false)
      expect(deps.gate.requests).toHaveLength(0)
      expect(deps.sandbox.execs).toHaveLength(0)
      expect(deps.sink.byKind('tool.call')).toHaveLength(1)
      expect(deps.sink.byKind('tool.result')).toHaveLength(1)
      expect(deps.sink.byKind('tool.result')[0]?.data.call).toBe(outcome.callRef)
    }
  })

  test('审批期间外部修改原参数，执行仍消费已批准的命令', async () => {
    const args: Record<string, unknown> = { command: 'echo approved', description: '测试命令' }
    const deps = makeToolDeps({ decider: () => { args.command = 'echo changed'; return 'approve' } })
    const outcome = await deps.runtime.invoke({ id: 'one', name: 'exec', args }, {})
    expect(outcome.ok).toBe(true)
    expect(deps.sandbox.execs[0]?.cmd).toBe('echo approved')
    expect(deps.gate.requests).toHaveLength(1)
  })

  test('准备时到达取消，既不审批也不执行', async () => {
    const controller = new AbortController()
    let ran = false
    const deps = makeToolDeps({ tools: [{
      spec: { name: 'prepared', summary: '', parameters: {}, danger: { level: 'light' } },
      prepare(args) { controller.abort(); return args },
      run() { ran = true; return { ok: true, output: '' } },
    }] })
    expect((await deps.runtime.invoke({ id: 'one', name: 'prepared', args: {} }, { signal: controller.signal })).ok).toBe(false)
    expect(deps.gate.requests).toHaveLength(0)
    expect(ran).toBe(false)
  })

  test('validate 纯参数预校验：合法返回 undefined，不合法返回报错且不碰闸门与沙箱', () => {
    const deps = makeToolDeps()
    expect(deps.runtime.validate?.({ id: 'c1', name: 'edit', args: { path: 'a.ts', old: 'a', new: 'b' } })).toBeUndefined()
    expect(deps.runtime.validate?.({ id: 'c2', name: 'edit', args: { path: 'a.ts', old_string: 'a', new_string: 'b' } })).toContain('缺少必填字段 old')
    expect(deps.runtime.validate?.({ id: 'c3', name: 'nope', args: {} })).toContain('未注册的工具')
    expect(deps.runtime.validate?.({ id: 'c4', name: 'exec', args: {}, invalid: true })).toContain('参数解析不出')
    expect(deps.gate.requests).toHaveLength(0)
    expect(deps.sandbox.execs).toHaveLength(0)
  })
})
