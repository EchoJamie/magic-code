/**
 * 视图模型（缺陷轮 II 重画）——**事件 → 一屏**的判据。
 *
 * 逐类覆盖：流式三通道 · 工具链（跑 / 完 / 被拒）· 回执与输出 ·
 * 状态行五态 · 会话与重建。取景一律走**真归约**（`reduce`），不手搓视图对象。
 */

import { describe, expect, test } from 'bun:test'
import type { Entry, PendingInputView } from '@magic/protocol'
import {
  HINT_IDLE,
  HINT_WORKING,
  appendEcho,
  appendOutput,
  appendReceipt,
  createView,
  isSessionRow,
  rebuild,
  reduce,
} from '../src/view.ts'
import type { LogRow, ShellView } from '../src/view.ts'
import { event } from './events.ts'

const viewed = (events: readonly Parameters<typeof reduce>[1][], from: ShellView = createView()): ShellView =>
  // 逐条归约（写成箭头而不是直接传 `reduce`：那支现在还有一个可省的第三参，
  //  `Array.reduce` 会把**下标**塞进去）
  events.reduce((view, event) => reduce(view, event), from)

/**
 * 屏上的全部行（**定局那侧 ＋ 本轮**）。
 *
 * 第 21 轮起行分两侧：回执 / 命令输出 / 重建的内容走「定局」（写一次即入 scrollback），
 * 只有还在流式的那些留在本轮。断言「屏上有没有」时两处一起看。
 *
 * ⚠️ **不含启动字标**（TUI Banner）——**原锚**是「`settled` ＋ `rows` 原样」；
 * **为何变**：字标现在恒在 `settled[0]`（启动印一次，见 `src/banner.ts`）；
 * **新锚**是把那一行滤掉：本文件断言的全是**记录区的内容与骨架**
 * （「进了什么 / 重建回来什么 / 会话之间怎么切」），字标是**开局就在那儿**的装帧、
 * 不属于任何一条会话内容——它自己的判据在 `banner.test.ts`。
 * 不滤的话，「记录区什么都不进」那类句子全要被一个恒在的装饰行顶红。
 */
const onScreen = (view: ShellView): readonly LogRow[] =>
  [...view.settled, ...view.rows].filter((row) => row.kind !== 'banner')

/** 一屏里的记录行 kind（断言骨架用）。 */
const kindsOf = (view: ShellView): readonly string[] => onScreen(view).map((row) => row.kind)

const rowAt = (view: ShellView, index: number): LogRow | undefined => onScreen(view)[index]

// ══ 流式 ═════════════════════════════════════════════════════════════

describe('流式（model.delta 三通道）', () => {
  test('正文与思考各成块——交替出现即分块', () => {
    const view = viewed([
      event('model.delta', { channel: 'text', text: '先看' }),
      event('model.delta', { channel: 'text', text: '一下。' }),
      event('model.delta', { channel: 'thinking', text: '想' }),
      event('model.delta', { channel: 'text', text: '好。' }),
    ])

    expect(kindsOf(view)).toEqual(['assistant', 'thinking', 'assistant'])
    expect(rowAt(view, 0)).toMatchObject({ text: '先看一下。' })
    expect(rowAt(view, 1)).toMatchObject({ text: '想' })
  })

  test('工具调用增量按供应商侧 id 分组——同轮两次调用不成一行', () => {
    const view = viewed([
      event('model.delta', { channel: 'toolcall', name: 'ls', id: 'c1', text: '{"path"' }),
      event('model.delta', { channel: 'toolcall', name: 'ls', id: 'c1', text: ':"."}' }),
      event('model.delta', { channel: 'toolcall', name: 'read', id: 'c2', text: '{"path":"a"}' }),
    ])

    const tools = view.rows.filter((row) => row.kind === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ name: 'ls', argsText: '{"path":"."}' })
    expect(tools[1]).toMatchObject({ name: 'read' })
  })

  test('无 id 的增量并进最老的未配对工具行', () => {
    const view = viewed([
      event('model.delta', { channel: 'toolcall', name: 'ls', text: '{"a"' }),
      event('model.delta', { channel: 'toolcall', text: ':1}' }),
    ])

    expect(onScreen(view)).toHaveLength(1)
    expect(rowAt(view, 0)).toMatchObject({ argsText: '{"a":1}' })
  })
})

// ══ 工具链 ═══════════════════════════════════════════════════════════

describe('工具链（call → 询问 → 裁决 → 结果）', () => {
  test('`tool.call` 认领流式前情并落定参数——call 与 id 同指', () => {
    const view = viewed([
      event('model.delta', { channel: 'toolcall', name: 'ls', id: 'tc1', text: '{"path":"."}' }),
      event('tool.call', { name: 'ls', args: { path: '.' } }, { id: 71 }),
    ])

    expect(onScreen(view)).toHaveLength(1)
    expect(rowAt(view, 0)).toMatchObject({ kind: 'tool', call: 71, name: 'ls', state: 'running' })
  })

  test('结果落定——`ok: false` 记失败，输出按行摊开', () => {
    const view = viewed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.result', { call: 71, ok: false, output: { text: '第一行\n第二行' } }, { id: 72 }),
    ])

    expect(rowAt(view, 0)).toMatchObject({ state: 'failed', output: ['第一行', '第二行'] })
  })

  test('被拒的裁决把工具行记成「未执行」', () => {
    const view = viewed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.decision', { call: 71, decision: 'reject', decider: 'user', elapsedMs: 900 }),
      event('tool.result', { call: 71, ok: false, output: { text: '（未获批准，未执行）' } }),
    ])

    // 被拒＝**未执行**（与「失败」两码事）；耗时走**墙钟**（发起 → 落地），
    // 不是裁决耗时（`tool.decision.elapsedMs` 是「提示 → 答复」那一段——第 22 轮改）
    expect(rowAt(view, 0)).toMatchObject({ state: 'rejected' })
  })

  test('规约扣下的调用记成「未执行」——**认结果带来的那一位，不认文案**（不报耗时）', () => {
    // 两个事件错开四个 id（`at` 跟着 id 走）：旧画法在这儿算得出一个 `4ms`——
    // 那只是「两个事件背靠背发出」的间隔，不是这次调用的账（当时画成 `✗ 4ms · 未执行`）
    //
    // 文案**故意换一句**（2026-09-20 三轮裁）：判据若还压在正文首行上，这条用例当场红——
    // 「未执行」四个字只是给人看的，说这一笔是什么状态的是 `notExecuted` 那一位
    // （产生处写：`@magic/agent-core 对话层` 的 `withholds`）。
    const view = viewed([
      event('tool.call', { name: 'write', args: { path: 'src/a' } }, { id: 71 }),
      event(
        'tool.result',
        { call: 71, ok: false, notExecuted: true, output: { text: '扣住了 · 换个说法也行\n（为什么、怎么办）' } },
        { id: 75 },
      ),
    ])

    expect(rowAt(view, 0)).toMatchObject({ state: 'unexecuted', elapsedMs: null })
    // 正文照收——屏上只取**首行**那一句，后头那段展开（`ctrl+o`）看得到
    expect(rowAt(view, 0)).toMatchObject({ output: ['扣住了 · 换个说法也行', '（为什么、怎么办）'] })
  })

  test('**正文里写着「未执行」不算数**：真跑过、失败了的照旧画失败并保留耗时', () => {
    // 本轮的真反例（真 app/Faux 在 `app/test/rules.test.ts` 里咬住它）：`exec` 真跑了一次、
    // 真写下了文件、真 `exit 1`，只是它的输出第一行恰好是「未执行后续步骤：…」。
    // 旧判据（首行以「未执行」起头）把这一笔画成了「没跑」——耗时被抹掉、叉也换了。
    const view = viewed([
      event('tool.call', { name: 'exec', args: { command: 'run.sh' } }, { id: 81 }),
      event(
        'tool.result',
        { call: 81, ok: false, output: { text: '未执行后续步骤：前一步已经写入，但校验失败\n\n[exit 1]' } },
        { id: 85 },
      ),
    ])

    expect(rowAt(view, 0)).toMatchObject({ state: 'failed', elapsedMs: 4 })

    // 对照：真失败换成一句不相干的话，结论一字不变（耗时与叉都只看 `ok`）
    const plain = viewed([
      event('tool.call', { name: 'write', args: { path: 'src/a' } }, { id: 91 }),
      event('tool.result', { call: 91, ok: false, output: { text: '写入失败：磁盘满' } }, { id: 95 }),
    ])
    expect(rowAt(plain, 0)).toMatchObject({ state: 'failed', elapsedMs: 4 })
  })

  test('外部工具——注册名不照抄到记录行上，写成 `服务器 / 工具`', () => {
    // 注册名（`mcp__fake__echo`）是**编码**（跨服务器唯一）；给人看的是 `服务器 / 工具`。
    // 流式那一路（模型还没报完名字）与 `tool.call` 那一路都要同一个写法。
    const streamed = viewed([
      event('model.delta', { channel: 'toolcall', name: 'mcp__fake__echo', id: 'tc1', text: '{"text"' }),
    ])
    expect(rowAt(streamed, 0)).toMatchObject({ name: 'fake / echo' })

    const called = viewed([
      event('model.delta', { channel: 'toolcall', name: 'mcp__fake__echo', id: 'tc1', text: '{"text"' }),
      event('tool.call', { name: 'mcp__fake__echo', args: { text: 'x' } }, { id: 71 }),
    ])
    expect(rowAt(called, 0)).toMatchObject({ name: 'fake / echo', call: 71 })

    // 内置工具名照旧（`exec` 就写 `exec`）
    const builtin = viewed([event('tool.call', { name: 'exec', args: { command: 'ls' } }, { id: 72 })])
    expect(rowAt(builtin, 0)).toMatchObject({ name: 'exec' })
  })

  /**
   * ⚠️ **渲染判据**：早期曾仅留 blob 引用——`output` 里留着
   * `（大块转存 blob_7）` 那串**引用本身**，屏上也就把它原样印给了用户（导致
   * 用户读成「有个转储文件」）。现在引用**一个字都不上屏**，且**先前流式攒下的正文
   * 不再被它换掉**——大块那一行因此仍带着正文（展开才出的那条既有路径照旧画得出来）。
   */
  test('大块转存——引用不落进显示行，流式攒下的正文留着', () => {
    const view = viewed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.output.delta', { call: 71, channel: 'stdout', text: '第一行\n第二行' }),
      event('tool.result', { call: 71, ok: true, output: { blob: 'blob_7' } }),
    ])

    const row = rowAt(view, 0)
    expect(row).toMatchObject({ output: ['第一行', '第二行'], bulk: true })
    expect(JSON.stringify(row)).not.toContain('大块转存')
  })

  /**
   * **不流式的工具**（`read` 那一类）转存之后行里没有正文——那也说「大块」，
   * 只是没有行数可报（`bulk` 到位、`output` 是空的）。限度如实记，见 `view.ts` 那条注。
   */
  test('大块转存而没攒下正文——仍是「大块」，正文一份都没有（不编）', () => {
    const view = viewed([
      event('tool.call', { name: 'read', args: {} }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { blob: 'blob_7' } }),
    ])

    expect(rowAt(view, 0)).toMatchObject({ output: [], bulk: true })
  })

  /** 内联那一支**一个字不动**：正文照旧是结果正文（不被大块那一支改动碰到）。 */
  test('内联结果照旧——正文取结果正文，不带大块那一位', () => {
    const view = viewed([
      event('tool.call', { name: 'ls', args: {} }, { id: 72 }),
      event('tool.result', { call: 72, ok: true, output: { text: '小结果' } }),
    ])

    expect(rowAt(view, 0)).toMatchObject({ output: ['小结果'] })
    expect(rowAt(view, 0)).not.toHaveProperty('bulk')
  })

  /**
   * **重建那一屏也不印内部 id**（工单 ① 点名的那两处之一，`contentTextOf`）。
   *
   * 走到那一支的是**长正文**的条目：越过 8192 字符的用户交代 / 助手正文（写侧转存）。
   * 原先屏上落的是 `（大块转存 <sha256>）`——与工具结果那一路同一种病。
   */
  test('重建：长正文的条目**不印那串引用**（说「长、没铺全」）', () => {
    const entries: readonly Entry[] = [
      { id: 1, kind: 'user', content: { blob: 'blob_long' }, at: 0 },
      { id: 2, kind: 'assistant', content: { blob: 'blob_long2' }, at: 1 },
      { id: 3, kind: 'user', content: { text: '短的那条照旧' }, at: 2 },
    ]

    const view = rebuild(createView(), entries)
    const said = onScreen(view).map((row) => JSON.stringify(row)).join('\\n')

    expect(said).not.toContain('大块转存')
    expect(said).not.toContain('blob_long')
    expect(said).toContain('（这一条很长，屏幕上没铺全）')
    // 短的那条一个字不动
    expect(said).toContain('短的那条照旧')
  })

  test('执行输出增量按行攒——末行继续接', () => {
    const view = viewed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.output.delta', { call: 71, channel: 'stdout', text: 'a\nb' }),
      event('tool.output.delta', { call: 71, channel: 'stdout', text: 'c\nd' }),
    ])

    expect(rowAt(view, 0)).toMatchObject({ output: ['a', 'bc', 'd'] })
  })
})


// ══ 状态行 ═══════════════════════════════════════════════════════════

describe('状态行（五态固定词）', () => {
  test('空闲 → 工作中 → 空闲：状态词与右位提示同起同落', () => {
    const idle = createView()
    expect(idle.status).toMatchObject({ state: 'idle', hint: HINT_IDLE })

    const working = reduce(idle, event('turn.start', {}))
    expect(working.status).toMatchObject({ state: 'working', hint: HINT_WORKING })

    const done = reduce(working, event('turn.end', { reason: 'settled' }))
    expect(done.status).toMatchObject({ state: 'idle', hint: HINT_IDLE })
  })

  test('退避重试——状态词换掉，右位报「几秒后重发」', () => {
    const view = reduce(createView(), event('model.retry', { attempt: 2, delayMs: 1600, tier: 'transient' }))

    expect(view.status.state).toBe('retrying')
    expect(view.status.amount).toBe('2/3')
    expect(view.status.hint).toContain('1.6s')
  })

  test('退避重试三点复位与异常 maxAttempts 回退 RETRY_MAX=3', () => {
    const zeroMax = reduce(createView(), event('model.retry', { attempt: 2, delayMs: 800, maxAttempts: 0, tier: 'transient' }))
    expect(zeroMax.status.amount).toBe('2/3')

    const customMax = reduce(createView(), event('model.retry', { attempt: 2, delayMs: 800, maxAttempts: 5, tier: 'transient' }))
    expect(customMax.status.amount).toBe('2/5')

    const afterUser = reduce(customMax, event('message.user', { entry: 10 }))
    expect(afterUser.status).toMatchObject({ state: 'working', amount: null, hint: HINT_WORKING })

    const afterStart = reduce(customMax, event('model.call.start', { model: 'm', provider: 'p' }))
    expect(afterStart.status).toMatchObject({ state: 'working', amount: null, hint: HINT_WORKING })

    const afterDelta = reduce(customMax, event('model.delta', { channel: 'text', text: 'hi' }))
    expect(afterDelta.status).toMatchObject({ state: 'working', amount: null, hint: HINT_WORKING })
  })

  test('模型名与用量随事件更新——③ 与 ④ 各自到位', () => {
    const view = viewed([
      event('model.call.start', { choice: 'cantrip', model: 'MiniMax-M3', provider: 'minimax' }),
      event('model.usage', { inputTokens: 3100, outputTokens: 40 }),
    ])

    expect(view.status.model).toBe('Cantrip')
    expect(view.status.usage).toBe(3100)
  })

  test('出错 ⇒ `▲ 出错`；再开工 ⇒ 回「工作中」', () => {
    const failed = reduce(createView(), event('model.error', { tier: 'terminal', message: '停' }))
    expect(failed.status.state).toBe('error')

    const again = reduce(failed, event('turn.start', {}))
    expect(again.status.state).toBe('working')
  })

  test('**一次性的事走 Toast**——换模型成功＝瞬态 Toast，不进状态行与记录区', () => {
    const view = reduce(
      createView(),
      event('model.switched', { choice: 'cantrip', ok: true, provider: 'minimax-m2', model: 'MiniMax-M2' }),
    )

    expect(onScreen(view)).toHaveLength(0)
    expect(view.toast?.message).toContain('Cantrip')
    expect(view.toast?.tone).toBe('ok')
    expect(view.status.model).toBe('Cantrip')
  })
})

// ══ 会话与重建 ═══════════════════════════════════════════════════════

describe('会话与重建', () => {
  const state = (active: string, sessions: readonly { id: string; title?: string }[]) =>
    event('session.state', {
      active,
      sessions: sessions.map((row) => ({ archived: false, id: row.id, at: 0, ...(row.title === undefined ? {} : { title: row.title }) })),
    })

  test('目录与当前会话落进视图——② 显示标题', () => {
    const view = reduce(createView(), state('s1', [{ id: 's1', title: '时区修正' }]))

    expect(view.status.session).toBe('时区修正')
    expect(view.catalog.map((row) => row.id)).toEqual(['s1'])
  })

  test('没有标题的会话——② 不编一个出来（屏上显示「新会话」由渲染层兜）', () => {
    const view = reduce(createView(), state('s1', [{ id: 's1' }]))

    expect(view.status.session).toBeNull()
    expect(view.catalog).toHaveLength(1)
  })

  test('**换了会话 ⇒ 记录区清空**（换一条＝换一屏，重建随后铺上）', () => {
    const before = reduce(appendEcho(createView(), '甲的事'), state('s1', [{ id: 's1' }]))
    const after = reduce(before, state('s2', [{ id: 's1' }, { id: 's2' }]))

    expect(after.rows).toEqual([])
    expect(after.sessionId).toBe('s2')
  })

  test('同一会话再报一次（问目录 / 改名）**不清屏**', () => {
    const before = reduce(appendEcho(createView(), '甲的事'), state('s1', [{ id: 's1' }]))
    const again = reduce(before, state('s1', [{ id: 's1', title: '改过的' }]))

    expect(again.rows).toHaveLength(1)
  })

  test('重建：条目配对成行（工具两条并一行）、屏上痕迹不回', () => {
    const entries: readonly Entry[] = [
      { id: 1, kind: 'user', content: { text: '看看有什么' }, at: 0 },
      { id: 2, kind: 'assistant', content: { text: '我列一下。' }, at: 1 },
      { id: 3, kind: 'tool-call', content: { text: '' }, payload: { id: 'call-fixture-1', name: 'ls', args: { path: '.' } }, at: 2 },
      { id: 4, kind: 'tool-result', content: { text: 'a.txt\nb.txt' }, payload: { ok: true, output: { text: 'a.txt\nb.txt' } }, at: 3 },
      { id: 5, kind: 'assistant', content: { text: '两个文件。' }, at: 4 },
    ]

    const view = rebuild(createView(), entries)

    expect(kindsOf(view)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(rowAt(view, 2)).toMatchObject({ kind: 'tool', name: 'ls', output: ['a.txt', 'b.txt'], state: 'ok' })
    expect(view.rows.every(isSessionRow)).toBe(true)
  })

  test('重建也认「未执行」——同一条结果，切了会话回来长一个样（不退回「失败」）', () => {
    // 条目载荷与事件数据**是同一份东西**（`ToolResultPayload` 对齐 `EventDataOf['tool.result']`），
    // 故重建这一路读的就是产生处写下的那一位——两路同判不靠再对一遍文案
    const entries: readonly Entry[] = [
      { id: 1, kind: 'assistant', content: { text: '我先写。' }, at: 0 },
      { id: 2, kind: 'tool-call', content: { text: '' }, payload: { id: 'call-fixture-2', name: 'write', args: { path: 'src/a' } }, at: 1 },
      {
        id: 3,
        kind: 'tool-result',
        content: { text: '扣住了 · 换个说法也行' },
        payload: { ok: false, notExecuted: true, output: { text: '扣住了 · 换个说法也行' } },
        at: 2,
      },
      { id: 4, kind: 'tool-call', content: { text: '' }, payload: { id: 'call-fixture-3', name: 'exec', args: { command: 'run.sh' } }, at: 3 },
      {
        id: 5,
        kind: 'tool-result',
        content: { text: '未执行后续步骤：前一步已经写入，但校验失败' },
        payload: { ok: false, output: { text: '未执行后续步骤：前一步已经写入，但校验失败' } },
        at: 4,
      },
    ]

    const view = rebuild(createView(), entries)

    // 事件那一路与重建这一路**同判**——否则切回一条旧会话，同一行会从「没跑」变回「失败」，
    // 屏上的样子取决于从哪条路进来，那不成话
    expect(rowAt(view, 1)).toMatchObject({ kind: 'tool', state: 'unexecuted', elapsedMs: null })
    // 对照：正文同样以「未执行」起头、**没带那一位**的那笔，重建回来照旧是失败
    expect(rowAt(view, 2)).toMatchObject({ kind: 'tool', state: 'failed' })
  })

  test('重建不吃屏上痕迹——回执与命令输出不进', () => {
    const withTraces = appendOutput(appendReceipt(createView(), '已切到 #2'), '可用命令', ['/help　这张表'])
    const view = rebuild(withTraces, [{ id: 1, kind: 'user', content: { text: '重新来' }, at: 0 }])

    expect(kindsOf(view)).toEqual(['user'])
  })
})

// ══ 屏上痕迹 ═════════════════════════════════════════════════════════

describe('屏上痕迹（不落库 · 不重建）', () => {
  test('回执行有 `·` 标记；命令输出是无标记的 dim 块', () => {
    const view = appendOutput(appendReceipt(createView(), '已切到 #2'), '可用命令', ['/help　这张表'])

    expect(rowAt(view, 0)).toMatchObject({ kind: 'receipt', text: '已切到 #2' })
    expect(rowAt(view, 1)).toMatchObject({ kind: 'output', lines: ['可用命令', '/help　这张表'] })
    expect(isSessionRow(rowAt(view, 0) as LogRow)).toBe(false)
    expect(isSessionRow(rowAt(view, 1) as LogRow)).toBe(false)
  })
})

// ══ 补：回显配平 · 陌生引用 · 错误分档 · 折叠与收拢 ═══════════════════

describe('队列条与并入上屏', () => {
  test('`message.user`——排队条整组上屏：合并成一条记录行，条目从队列摘除', () => {
    const queued = { ...createView(), queued: [
      { ref: 'a', text: '看下目录' },
      { ref: 'b', text: '再看配置' },
    ] }

    const paired = reduce(queued, event('message.user', { entry: 7, refs: ['a', 'b'] }))
    const userRows = paired.rows.filter(row => row.kind === 'user')
    expect(userRows).toHaveLength(1)
    expect(userRows[0]).toMatchObject({ kind: 'user', text: '看下目录\n\n再看配置', entry: 7, inputRef: 'a' })
    expect(paired.queued).toEqual([])
  })

  test('没有排队条可配（重建场景）——**不编一行出来**', () => {
    const view = reduce(createView(), event('message.user', { entry: 7 }))

    expect(onScreen(view)).toEqual([])
  })

  test('陌生 call 的结果 / 裁决——静默忽略（不炸、不新建行）', () => {
    const view = viewed([
      event('tool.result', { call: 999, ok: true, output: { text: 'x' } }),
      event('tool.decision', { call: 998, decision: 'approve', decider: 'user', elapsedMs: 1 }),
    ])

    expect(onScreen(view)).toEqual([])
  })
})

describe('监听端上屏（他端提交的用户输入）', () => {
  /** 账本视图的一行——`input.pending` 扇出来的那个形状（受理态缺 `entry`）。 */
  const pending = (ref: string, text: string, extra: Partial<PendingInputView> = {}): PendingInputView => ({
    ref,
    input: { text },
    purpose: 'current',
    at: 1,
    revision: 0,
    state: 'pending',
    ...extra,
  })

  const userRows = (view: ShellView) => view.rows.filter((row) => row.kind === 'user')

  test('本端没有排队行、refs 命中账本视图 ⇒ 按 ref 取回正文上屏', () => {
    const view = reduce(
      { ...createView(), pendingInputs: [pending('r-remote', '把日志调成 debug')] },
      event('message.user', { entry: 7, refs: ['r-remote'] }),
    )

    expect(userRows(view)).toHaveLength(1)
    expect(userRows(view)[0]).toMatchObject({
      kind: 'user',
      key: 'user.7',
      text: '把日志调成 debug',
      entry: 7,
      echoed: false,
    })
  })

  test('事件没带 refs（旧内核）⇒ 改按条目号配对', () => {
    const view = reduce(
      { ...createView(), pendingInputs: [pending('r-remote', '按条目号找我', { state: 'consumed', entry: 9 })] },
      event('message.user', { entry: 9 }),
    )

    expect(userRows(view)).toHaveLength(1)
    expect(userRows(view)[0]).toMatchObject({ text: '按条目号找我', entry: 9 })
  })

  test('同一条目重复投递 ⇒ 只上一行（不重复铺）', () => {
    const base = { ...createView(), pendingInputs: [pending('r-remote', '别铺两遍')] }
    const once = reduce(base, event('message.user', { entry: 8, refs: ['r-remote'] }))
    const twice = reduce(once, event('message.user', { entry: 8, refs: ['r-remote'] }))

    expect(userRows(twice)).toHaveLength(1)
  })

  test('本端排队行优先——自己说的那句照原路走，不串到远端正文上', () => {
    const view = reduce(
      {
        ...createView(),
        queued: [{ ref: 'r-local', text: '我自己说的' }],
        pendingInputs: [pending('r-local', '不该用这条')],
      },
      event('message.user', { entry: 5, refs: ['r-local'] }),
    )

    expect(userRows(view)[0]).toMatchObject({ text: '我自己说的', inputRef: 'r-local' })
    expect(view.queued).toEqual([])
  })

  test('账本视图里也没有 ⇒ 仍不编一行', () => {
    const view = reduce(createView(), event('message.user', { entry: 7, refs: ['r-unknown'] }))

    expect(onScreen(view)).toEqual([])
  })

  test('内核自己的 `notice` 投递不算用户说的话', () => {
    const view = reduce(
      { ...createView(), pendingInputs: [pending('r-notice', '后台命令跑完了', { input: { text: '后台命令跑完了', notice: true } })] },
      event('message.user', { entry: 6, refs: ['r-notice'] }),
    )

    expect(userRows(view)).toHaveLength(0)
    expect(view.unresolvedUserMessages).toEqual([])
  })

  test('切会话清空 pendingInputs 与未补全记录；有 refs 时不按 entry 兜底防跨会话串行', () => {
    const s1 = {
      ...createView(),
      sessionId: 's1',
      pendingInputs: [pending('r-s1', '旧会话密文', { state: 'consumed', entry: 7 })],
      unresolvedUserMessages: [{ entry: 3, refs: ['r-old'] }],
    }

    // 切换失败带 note 不应误清
    const failedSwitch = reduce(
      s1,
      event('session.state', { active: 's1', sessions: [], note: '切换失败' }, { session: 's1' }),
    )
    expect(failedSwitch.pendingInputs).toHaveLength(1)
    expect(failedSwitch.unresolvedUserMessages).toHaveLength(1)

    // 切到 s2：清空旧会话账本与未补全记录
    const s2 = reduce(
      s1,
      event('session.state', { active: 's2', sessions: [{ id: 's2', at: 2, archived: false }] }, { session: 's2' }),
    )
    expect(s2.pendingInputs).toEqual([])
    expect(s2.unresolvedUserMessages).toEqual([])

    // 即使 pendingInputs 残留同 entry=7 的旧 ref，带 refs 的 message.user 仅按 ref 匹配、绝不串出旧文本
    const crossBleedGuard = reduce(
      {
        ...createView(),
        sessionId: 's2',
        pendingInputs: [pending('r-s1', '旧会话密文', { state: 'consumed', entry: 7 })],
      },
      event('message.user', { entry: 7, refs: ['r-s2'] }, { session: 's2' }),
    )
    expect(userRows(crossBleedGuard)).toEqual([])
    expect(crossBleedGuard.unresolvedUserMessages).toEqual([{ entry: 7, refs: ['r-s2'] }])

    // /clear (turn: 'new') 与从空白打开 (turn: 'open') 同样清空
    const cleared = reduce(s1, event('session.state', { active: '', sessions: [] }), { turn: 'new' })
    expect(cleared.pendingInputs).toEqual([])
    expect(cleared.unresolvedUserMessages).toEqual([])
    const opened = reduce(
      { ...createView(), pendingInputs: [pending('r-stale', '旧缓存')] },
      event('session.state', { active: 's3', sessions: [{ id: 's3', at: 3, archived: false }] }),
      { turn: 'open' },
    )
    expect(opened.pendingInputs).toEqual([])
  })

  test('队列合并混合本端与他端 refs：按 refs 原序拼装且不丢远端正文，忽略 notice', () => {
    const view = reduce(
      {
        ...createView(),
        queued: [
          {
            ref: 'r-local',
            text: '本端完整正文',
            images: [{ marker: 'Image#1', name: 'a.png', mime: 'image/png', blob: 'b1', source: '/a.png', label: 'a.png' }],
          },
        ],
        pendingInputs: [
          pending('r-local', '被截断的预览', { truncated: true, textBytes: 9999 }),
          pending('r-remote-before', '他端第一句', {
            input: {
              text: '他端第一句',
              refs: [{ kind: 'image', at: 0, marker: 'Image#2', name: 'b.png', mime: 'image/png', blob: 'b2', source: '/b.png', label: 'b.png' }],
            },
          }),
          pending('r-notice', '后台跑完了', { input: { text: '后台跑完了', notice: true } }),
          pending('r-remote-after', '他端第三句'),
        ],
      },
      event('message.user', { entry: 12, refs: ['r-remote-before', 'r-local', 'r-notice', 'r-remote-after'] }),
    )

    expect(userRows(view)).toHaveLength(1)
    expect(userRows(view)[0]).toMatchObject({
      kind: 'user',
      key: 'user.12',
      entry: 12,
      inputRef: 'r-local',
      text: '他端第一句\n\n本端完整正文\n\n他端第三句',
    })
    expect(userRows(view)[0]!.images?.map((one) => one.blob)).toEqual(['b2', 'b1'])
    expect(view.queued).toEqual([])
  })

  test('多条远端 refs 按 event.data.refs 原序组合，且截断条目追加明确截断提示', () => {
    const view = reduce(
      {
        ...createView(),
        pendingInputs: [
          pending('r-first-in-ledger', '应当排第二'),
          pending('r-second-in-ledger', '应当排第一的长文前缀', { truncated: true, textBytes: 12345 }),
          pending('r-third-no-bytes', '无字节数截断', { truncated: true }),
        ],
      },
      event('message.user', { entry: 15, refs: ['r-second-in-ledger', 'r-first-in-ledger', 'r-third-no-bytes'] }),
    )

    expect(userRows(view)).toHaveLength(1)
    expect(userRows(view)[0]!.text).toBe(
      '应当排第一的长文前缀…（已截断，共 12345 字节，重开会话查看全文）\n\n应当排第二\n\n无字节数截断…（已截断，重开会话查看全文）',
    )
  })

  test('迟到 input.pending 补全：按 ref 与旧内核按 entry 补齐原位、去重、跳过 notice，并支持混合迟到原地补齐', () => {
    // 1) message.user 先于 input.pending 到达，中间穿插 model.delta；迟到 input.pending 按 refs 顺序补回原位并带截断提示
    const afterUser = reduce(createView(), event('message.user', { entry: 20, refs: ['r-2', 'r-1'] }))
    expect(userRows(afterUser)).toEqual([])
    const afterDelta = reduce(afterUser, event('model.delta', { channel: 'text', text: '收到' }))
    const afterPending = reduce(
      afterDelta,
      event('input.pending', {
        inputs: [
          pending('r-1', '第二段', { state: 'consumed', entry: 20 }),
          pending('r-2', '第一段预览', { state: 'consumed', entry: 20, truncated: true, textBytes: 9001 }),
        ],
      }),
    )
    expect(afterPending.rows.map((r) => r.kind)).toEqual(['user', 'assistant'])
    expect(userRows(afterPending)[0]).toMatchObject({
      entry: 20,
      text: '第一段预览…（已截断，共 9001 字节，重开会话查看全文）\n\n第二段',
    })
    expect(afterPending.unresolvedUserMessages).toEqual([])
    // 再次到达同份 input.pending 不重复铺行
    const afterRepeat = reduce(afterPending, event('input.pending', { inputs: afterPending.pendingInputs }))
    expect(userRows(afterRepeat)).toHaveLength(1)

    // 2) 旧内核无 refs 迟到按 entry 补全；notice 迟到不铺行且清理未补全记录
    const legacyWaiting = reduce(createView(), event('message.user', { entry: 21 }))
    const legacyNotice = reduce(createView(), event('message.user', { entry: 22 }))
    const legacyFilled = reduce(
      legacyWaiting,
      event('input.pending', { inputs: [pending('r-21', '旧内核正文', { state: 'consumed', entry: 21 })] }),
    )
    expect(userRows(legacyFilled)).toHaveLength(1)
    expect(userRows(legacyFilled)[0]).toMatchObject({ entry: 21, text: '旧内核正文' })

    const noticeFilled = reduce(
      legacyNotice,
      event('input.pending', {
        inputs: [pending('r-22', '后台任务完成', { state: 'consumed', entry: 22, input: { text: '后台任务完成', notice: true } })],
      }),
    )
    expect(userRows(noticeFilled)).toEqual([])
    expect(noticeFilled.unresolvedUserMessages).toEqual([])

    // 3) 混合本端 + 迟到远端：先上本端，再由迟到 input.pending 原地补齐远端正文（不重复建行）
    const mixedPartial = reduce(
      { ...createView(), queued: [{ ref: 'r-loc', text: '本端先说' }] },
      event('message.user', { entry: 23, refs: ['r-loc', 'r-rem'] }),
    )
    expect(userRows(mixedPartial)).toHaveLength(1)
    expect(userRows(mixedPartial)[0]).toMatchObject({ entry: 23, text: '本端先说', inputRef: 'r-loc' })
    const mixedDone = reduce(
      mixedPartial,
      event('input.pending', { inputs: [pending('r-rem', '他端后到', { state: 'consumed', entry: 23 })] }),
    )
    expect(userRows(mixedDone)).toHaveLength(1)
    expect(userRows(mixedDone)[0]).toMatchObject({ entry: 23, text: '本端先说\n\n他端后到', inputRef: 'r-loc' })
    expect(mixedDone.unresolvedUserMessages).toEqual([])

    // 4) rebuild 清空未补全记录，后续迟到 input.pending 不重复铺行
    const beforeRebuild = reduce(createView(), event('message.user', { entry: 24, refs: ['r-24'] }))
    const rebuilt = rebuild(beforeRebuild, [{ id: 24, kind: 'user', at: 1, content: { text: '历史里的完整全文' } } as Entry])
    expect(rebuilt.unresolvedUserMessages).toEqual([])
    const afterRebuiltPending = reduce(
      rebuilt,
      event('input.pending', { inputs: [pending('r-24', '历史里的完整全文', { state: 'consumed', entry: 24 })] }),
    )
    expect(userRows(afterRebuiltPending)).toEqual([])
    expect(afterRebuiltPending.settled.filter((r) => r.kind === 'user')).toHaveLength(1)

    // 5) 跨会话 input.pending 在纯 reduce() 中被过滤，不污染 pendingInputs 也不触发补全
    const s1Waiting = reduce(
      { ...createView(), sessionId: 's1' },
      event('message.user', { entry: 25, refs: ['r-25'] }, { session: 's1' }),
    )
    const afterOtherSession = reduce(
      s1Waiting,
      event('input.pending', { inputs: [pending('r-25', '他会话数据', { state: 'consumed', entry: 25 })] }, { session: 's2' }),
    )
    expect(afterOtherSession).toBe(s1Waiting)
  })

  test('turn.end 之后迟到 input.pending 按原锚点插回 settled 并递增 page（含部分混合行原地更新与多轮排序）', () => {
    // 1) Turn 1 已定局 -> Turn 2 先到 message.user(30) + assistant + turn.end -> Turn 3 开始 -> Turn 2 迟到 input.pending
    let view = createView()
    view = reduce(view, event('session.state', { active: 's1', sessions: [{ id: 's1', at: 1, archived: false }] }, { session: 's1' }), { turn: 'new' })
    view = { ...view, queued: [{ ref: 'r-t1', text: '第一轮问题' }] }
    view = reduce(view, event('message.user', { entry: 10, refs: ['r-t1'] }, { session: 's1' }))
    view = reduce(view, event('model.delta', { channel: 'text', text: '第一轮回答' }, { session: 's1' }))
    view = reduce(view, event('turn.end', { reason: 'settled' }, { session: 's1' }))
    const pageBeforeTurn2 = view.page

    // Turn 2: message.user 先到（无 pendingInputs），随后流式回答并定局
    view = reduce(view, event('message.user', { entry: 20, refs: ['r-t2'] }, { session: 's1' }))
    view = reduce(view, event('model.delta', { channel: 'text', text: '第二轮回答' }, { session: 's1' }))
    view = reduce(view, event('turn.end', { reason: 'settled' }, { session: 's1' }))

    // Turn 3 已在 live rows 中开始
    view = { ...view, queued: [{ ref: 'r-t3', text: '第三轮问题' }] }
    view = reduce(view, event('message.user', { entry: 30, refs: ['r-t3'] }, { session: 's1' }))
    expect(view.page).toBe(pageBeforeTurn2)

    // Turn 2 的 input.pending 迟到：插入到 settled 中第一轮与第二轮回答之间，递增 page，不污染 Turn 3 rows
    const afterLateT2 = reduce(
      view,
      event('input.pending', { inputs: [pending('r-t2', '第二轮问题', { state: 'consumed', entry: 20 })] }, { session: 's1' }),
    )
    expect(afterLateT2.page).toBe(pageBeforeTurn2 + 1)
    expect(afterLateT2.settled.map((r) => (r.kind === 'user' || r.kind === 'assistant' ? `${r.kind}:${r.text}` : r.kind))).toEqual([
      'banner',
      'user:第一轮问题',
      'assistant:第一轮回答',
      'user:第二轮问题',
      'assistant:第二轮回答',
    ])
    expect(afterLateT2.rows.map((r) => (r.kind === 'user' ? r.text : r.kind))).toEqual(['第三轮问题'])

    // 2) 空屏（settled 为空）先到 message.user + model.delta + turn.end，再迟到 input.pending ⇒ 插到 settled[0] 并递增 page
    let emptyStart = reduce(createView(), event('message.user', { entry: 40, refs: ['r-40'] }))
    emptyStart = reduce(emptyStart, event('model.delta', { channel: 'text', text: '首轮回答' }))
    emptyStart = reduce(emptyStart, event('turn.end', { reason: 'settled' }))
    const pageBeforeEmpty = emptyStart.page
    const emptyFilled = reduce(
      emptyStart,
      event('input.pending', { inputs: [pending('r-40', '首轮问题', { state: 'consumed', entry: 40 })] }),
    )
    expect(emptyFilled.page).toBe(pageBeforeEmpty + 1)
    expect(emptyFilled.rows).toEqual([])
    expect(emptyFilled.settled.map((r) => (r.kind === 'user' || r.kind === 'assistant' ? `${r.kind}:${r.text}` : r.kind))).toEqual([
      'user:首轮问题',
      'assistant:首轮回答',
    ])

    // 3) 活轮内补全（settled 末行即锚点，尚未 turn.end）⇒ 插入 rows[0] 且不无谓递增 page
    let liveTurn = reduce(
      createView(),
      event('session.state', { active: 's1', sessions: [{ id: 's1', at: 1, archived: false }] }, { session: 's1' }),
      { turn: 'new' },
    )
    const livePage = liveTurn.page
    liveTurn = reduce(liveTurn, event('message.user', { entry: 41, refs: ['r-41'] }, { session: 's1' }))
    liveTurn = reduce(liveTurn, event('model.delta', { channel: 'text', text: '活轮回答' }, { session: 's1' }))
    const liveFilled = reduce(
      liveTurn,
      event('input.pending', { inputs: [pending('r-41', '活轮问题', { state: 'consumed', entry: 41 })] }, { session: 's1' }),
    )
    expect(liveFilled.page).toBe(livePage)
    expect(liveFilled.rows.map((r) => (r.kind === 'user' || r.kind === 'assistant' ? `${r.kind}:${r.text}` : r.kind))).toEqual([
      'user:活轮问题',
      'assistant:活轮回答',
    ])

    // 4) 部分混合行先定局到 settled，随后迟到 input.pending 原地更新 settled 并递增 page
    let partialSettled = reduce(
      { ...createView(), queued: [{ ref: 'r-p-loc', text: '本端先落' }] },
      event('message.user', { entry: 42, refs: ['r-p-loc', 'r-p-rem'] }),
    )
    partialSettled = reduce(partialSettled, event('turn.end', { reason: 'settled' }))
    const pageBeforePatch = partialSettled.page
    const patched = reduce(
      partialSettled,
      event('input.pending', { inputs: [pending('r-p-rem', '远端补齐', { state: 'consumed', entry: 42 })] }),
    )
    expect(patched.page).toBe(pageBeforePatch + 1)
    expect(patched.settled.filter((r) => r.kind === 'user')).toHaveLength(1)
    expect(patched.settled.find((r) => r.kind === 'user')).toMatchObject({
      entry: 42,
      text: '本端先落\n\n远端补齐',
      inputRef: 'r-p-loc',
    })
  })
})

describe('错误分档（措辞进记录区）', () => {
  test('三档各说各的话，且状态行转 `▲ 出错`', () => {
    const tiers = ['transient', 'context-limit', 'terminal'] as const

    for (const tier of tiers) {
      const view = reduce(createView(), event('model.error', { tier, message: '炸了' }))
      expect(view.status.state).toBe('error')
      expect(rowAt(view, 0)).toMatchObject({ kind: 'receipt' })
    }

    expect(rowAt(reduce(createView(), event('model.error', { tier: 'transient', message: 'x' })), 0)).toMatchObject({
      text: '模型错误（瞬时）：x',
    })
    expect(rowAt(reduce(createView(), event('model.error', { tier: 'context-limit', message: 'x' })), 0)).toMatchObject({
      text: '模型错误（超限）：x',
    })
    expect(
      rowAt(
        reduce(
          createView(),
          event('model.error', {
            tier: 'transient',
            provider: 'cantrip',
            model: 'qwen3-coder-plus',
            message: 'HTTP 404（404 Not Found）：上游返回了 HTML 错误页',
          }),
        ),
        0,
      ),
    ).toMatchObject({
      text: '模型错误（瞬时 · cantrip/qwen3-coder-plus）：HTTP 404（404 Not Found）：上游返回了 HTML 错误页',
    })
    expect(
      rowAt(reduce(createView(), event('model.error', { tier: 'transient', provider: '', model: '   ', message: 'x' })), 0),
    ).toMatchObject({
      text: '模型错误（瞬时）：x',
    })
  })

  test('内核自身异常（`error`）——同样进记录区当回执，不占状态行', () => {
    const view = reduce(createView(), event('error', { message: '装配错了' }))

    expect(rowAt(view, 0)).toMatchObject({ kind: 'receipt', text: '内核异常：装配错了' })
    expect(view.status.state).toBe('error')
  })
})

describe('待消费输入回执路由（input.pending note 分级处理与 withdrawnRefs 摘除）', () => {
  test('撤回成功、空白与旧版撤回文案（含旧版未撤回）静默忽略；withdrawnRefs 摘除队列且不写 settled', () => {
    const base = createView()

    for (const note of [
      undefined,
      '',
      '   ',
      '\n\t',
      '已撤回未消费输入',
      ' 已撤回未消费输入 ',
      '输入已消费或已改变，未撤回',
      ' 输入已消费或已改变，未撤回 ',
    ]) {
      const next = reduce(base, event('input.pending', { inputs: [], ...(note === undefined ? {} : { note }) }))
      expect(next.settled).toEqual([])
      expect(next.toast).toBeNull()
    }

    const withQueued = { ...base, queued: [{ ref: 'q1', text: '第一条' }, { ref: 'q2', text: '第二条' }] }
    const afterWithdraw = reduce(withQueued, event('input.pending', { inputs: [], withdrawnRefs: ['q1'] }))
    expect(afterWithdraw.queued.map((one) => one.ref)).toEqual(['q2'])
    expect(afterWithdraw.settled).toEqual([])
    expect(afterWithdraw.toast).toBeNull()

    const saved = reduce(base, event('input.pending', { inputs: [], note: '已保存未消费输入' }))
    expect(saved.settled).toEqual([])
    expect(saved.toast).toEqual({ message: '已保存未消费输入', tone: 'ok' })

    const editConflict = reduce(base, event('input.pending', { inputs: [], note: '输入已消费或已改变，未修改' }))
    expect(editConflict.settled).toEqual([])
    expect(editConflict.toast).toEqual({ message: '输入已消费或已改变，未修改', tone: 'warn' })

    const unknown = reduce(base, event('input.pending', { inputs: [], note: '其他临时说明' }))
    expect(unknown.settled).toEqual([])
    expect(unknown.toast).toEqual({ message: '其他临时说明', tone: 'info' })

    const editError = reduce(base, event('input.pending', { inputs: [], note: '未修改输入：所选笔记已不可读取；原稿保留' }))
    expect(editError.toast).toEqual({ message: '未修改输入：所选笔记已不可读取；原稿保留', tone: 'danger' })
    expect(editError.settled).toEqual([expect.objectContaining({ kind: 'receipt', text: '未修改输入：所选笔记已不可读取；原稿保留' })])

    const unavailable = reduce(base, event('input.pending', { inputs: [], note: '当前执行者不可用，输入保留在待办' }))
    expect(unavailable.toast).toEqual({ message: '当前执行者不可用，输入保留在待办', tone: 'danger' })
    expect(unavailable.settled).toEqual([expect.objectContaining({ kind: 'receipt', text: '当前执行者不可用，输入保留在待办' })])

    const sideEffect = reduce(base, event('input.pending', { inputs: [], note: '已重试——它可能已执行过一部分，重新送达' }))
    expect(sideEffect.toast).toEqual({ message: '已重试——它可能已执行过一部分，重新送达', tone: 'warn' })
    expect(sideEffect.settled).toEqual([expect.objectContaining({ kind: 'receipt', text: '已重试——它可能已执行过一部分，重新送达' })])
  })
})
