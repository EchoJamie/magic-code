/**
 * 规格即测试 · **左下那一片**（U24）——状态行规格 ＋ 裁决卡 ＋ 输入接管 ＋ slash 两种走法。
 *
 * 与 `log-presentation.test.ts` 同一套取景（真链路 → 真终端 → 读屏与读格），出处同一份
 * `界面原型.html`（一 · 状态行规格；三 · 交互逻辑的「裁决与输入接管」「slash 的两种走法」）。
 *
 * 为什么这几条也要上屏量：
 * - **状态行**——「左半四格次序恒定」「右位独立、不推动左半」「窄窗从右往左省」都是**位置**的话，
 *   位置只在屏上；
 * - **裁决卡**——「不套框」「必闸类 `a` **划掉**」是**色与重量**的话（划掉是 `strikethrough`，
 *   纯文本里与一个字没区别）；
 * - **接管**——「看得见 / 草稿不丢 / 不静默吞键」都是**用户此刻看见什么**，不是视图字段。
 */

import { describe, expect, test } from 'bun:test'
import { event } from './events.ts'
import { createStage } from './screen.ts'
import type { Frame } from './screen.ts'
import { collaborationFixture } from './work-graph-fixture.ts'

const WIDE = { columns: 200, rows: 40 } as const

/**
 * **输入行那句话**在不在这几行里——问的是「占位换成了哪一句」。
 *
 * ⚠️ 为什么不直接 `includes('› 等你的答复')`：空草稿时落点曾是**画出来的那一格空格**
 * （`inverse` 空格，用户 2026-09-20 定的落点），帧上因此是**两个空格**。
 * **U31 之后那一格不画了**（改摆真终端光标，见本节末那条注），帧上只剩一个空格——
 * 但这一条**不动**：归一空白再比，锚的仍是「占位是哪一句」，与光标落在哪一格无关
 * （日后挪光标不必再来改这几条）。
 *
 * ⚠️ **原锚**：`line.text.includes('› 等你的答复')`（光标原先在占位**之后**，`› ` 与占位相邻）。
 * **为何变**：光标挪到占位之前 ⇒ 中间多一格（U31 起那格不再画，归一后同样成立）。
 * **新锚**：归一空白之后再比——锚的仍是**那句话**。
 */
const saysInComposer = (frame: Frame, text: string): boolean =>
  frame.dock.some((line) => line.text.replace(/\s+/gu, ' ').includes(`❯ ${text}`))

// ══ 五 · 状态行（栏位固定，不随状态漂）═══════════════════════════════

describe('状态行 · 栏位固定', () => {
  test('左半各格**次序恒定**——① 状态 · ② 会话 · 上下文占用', async () => {
    const stage = createStage()
    stage.feed([
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '记录查询优化' }] }),
      event('model.call.start', { choice: 'cantrip', model: 'MiniMax-M3', provider: 'minimax' }),
      event('model.usage', { inputTokens: 3100, outputTokens: 40 }),
    ])

    const line = (await stage.screen(WIDE)).statusLine

    // ⚠️ **U112 改的那一格**：默认那一条（`STATUS_LINE_DEFAULT`）＝「会话名 · 上下文占用」，
    //    **模型那一格不再默认摆出来**（设计：默认那条不放配置回显，用户自己勾才算）。故
    //    ② 之后是上下文占用——「次序恒定」这条规格不变，只是那一列里少了一格。
    expect(line.startsWith(' ● Ready')).toBe(true) // ① 永远在第 ① 位（它是视觉锚）
    expect(line.indexOf('● Ready')).toBeLessThan(line.indexOf('记录查询优化'))
    expect(line.indexOf('记录查询优化')).toBeLessThan(line.indexOf('3.1k'))
  })

  /**
   * 阶段 3 批 2 · **接 D10 的读数**——④ 那格的**分母**。
   *
   * 钉的规格＝原型状态行的 ④：`3.1k/200k`（`对表.md`·差距 5「用量显示成 `已用/总量`」）。
   * 分母的来处是条目表的答复（`model.catalog`）——**当前那条**声明的 `contextWindow`。
   */
  test('④ 用量报 `已用/总量`——分母取自答复里**当前选择**的有效输入预算（D10）', async () => {
    // **原锚**（U30/D10）：分母取 `entries` 里**当前那条**的 `contextWindow`。
    // **为何变**（U41 返修）：那一格是**该连接默认模型**的数，而当前选中可以是同一条连接下
    //   的**另一个模型**——照它取就是拿错型号（复核点名）；答复另带**按 `current` 算**的
    //   `currentInputBudget`（与出站 / 用量 / 压缩同源，模型域一次解析）。
    // **新锚**：`currentInputBudget`。下面那行的 `contextWindow` 故意留着——
    //   它**不该**被用上（用例里那个 999k 从不露面）。
    const stage = createStage()
    stage.feed([event('model.usage', { inputTokens: 3100, outputTokens: 40 })])
    stage.feed([
      event('model.catalog', {
        entries: [
          { provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } },  },
          { provider: 'local', cache: { snapshot: { provider: 'local', scope: 'fixture', fetchedAt: 1, models: [{ id: 'qwen3' }] } }, },
        ],
        current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'deepseek-reasoner' },
        currentInputBudget: 200_000,
      }),
    ])

    const frame = await stage.screen(WIDE)
    expect(frame.statusLine).toContain('3.1k/200k')
    expect(frame.statusLine).not.toContain('999k') // 默认行那一格与当前选择无关
  })

  test('**没声明就不编**——条目没给窗总量时，④ 只报已用量', async () => {
    const stage = createStage()
    stage.feed([event('model.usage', { inputTokens: 3100, outputTokens: 40 })])
    stage.feed([
      event('model.catalog', {
        entries: [{ provider: 'local', cache: { snapshot: { provider: 'local', scope: 'fixture', fetchedAt: 1, models: [{ id: 'qwen3' }] } }, }],
        current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'local', model: 'qwen3' },
      }),
    ])

    const line = (await stage.screen(WIDE)).statusLine

    expect(line).toContain('3.1k')
    expect(line).not.toContain('3.1k/') // 没有分母——**不编一个 200k 出来**
  })

  test('五态固定词——**量挂在状态后面**（第几件 / 第几次）', async () => {
    const idle = createStage()
    expect((await idle.screen(WIDE)).statusLine).toContain('● Ready')

    const working = createStage()
    working.feed([event('turn.start', {})])
    expect((await working.screen(WIDE)).statusLine).toContain('● Working')

    const waiting = createStage()
    waiting.feed([
      event('collaboration.view', {
        ...collaborationFixture,
        members: collaborationFixture.members.map((member, index) =>
          index === 1
            ? {
                ...member,
                member: { ...member.member, state: 'waiting', lastError: '等待确认' },
                runtime: undefined,
                merged: { state: 'waiting', reason: '等待确认' },
              }
            : member,
        ),
      }),
    ])
    expect((await waiting.screen(WIDE)).statusLine).toContain('◆ Waiting')

    const retrying = createStage()
    retrying.feed([
      event('turn.start', {}),
      event('model.retry', { attempt: 2, delayMs: 1600, tier: 'transient' }),
    ])
    expect((await retrying.screen(WIDE)).statusLine).toContain('● Retrying 2/3')

    const broken = createStage()
    broken.feed([event('model.error', { tier: 'terminal', message: '没了' })])
    expect((await broken.screen(WIDE)).statusLine).toContain('× Error')
  })

  test('**一次性的事不进状态行**——换模型反馈走底部 Toast，不污染状态行与对话流', async () => {
    const stage = createStage()
    stage.feed([event('model.switched', { choice: 'cantrip', ok: true, model: 'MiniMax-M2', provider: 'minimax' })])

    const frame = await stage.screen(WIDE)

    expect(frame.statusLine).not.toContain('Switched model')
    expect(frame.has('Switched model tier to Cantrip')).toBe(true)
    expect(frame.record.some((line) => line.text.includes('Switched model'))).toBe(false)
  })
})

// ══ 八 · slash 两种走法 ══════════════════════════════════════════════

describe('slash 的两种走法', () => {
  test('纯输出型（`/help`）——输出进记录区 · **命令本身不回显**', async () => {
    const stage = createStage()
    stage.type('/help ')
    stage.press({ kind: 'enter' })

    const frame = await stage.screen(WIDE)

    expect(frame.record.some((line) => line.text.trim() === '使用帮助')).toBe(true) // 输出进去了
    expect(frame.record.filter((line) => line.text.trim().startsWith('❯ ')).map((line) => line.text.trim())).toEqual(['❯ /help'])
    expect(frame.record.some((line) => line.text.includes('/help'))).toBe(true)
  })

  test('交互配置型（`/resume`）——回车**什么都不进记录区**，只在左下开选择器', async () => {
    const stage = createStage()
    stage.feed([
      event('session.state', {
        active: 's1',
        sessions: [
          { archived: false, id: 's1', at: 0, title: '记录查询优化' },
          { archived: false, id: 's2', at: 0, title: '修复时区处理' },
        ],
      }),
    ])

    stage.type('/resume ')
    stage.press({ kind: 'enter' })
    stage.feed([
      event('session.state', {
        active: 's1',
        sessions: [
          { archived: false, id: 's1', at: 0, title: '记录查询优化' },
          { archived: false, id: 's2', at: 0, title: '修复时区处理' },
        ],
      }),
    ])

    const frame = await stage.screen(WIDE)

    expect(frame.content.map((line) => line.text.trim())).toEqual(['❯ /resume']) // 记录区只留命令回显
    expect(frame.dock.some((line) => line.text.includes('❯ 记录查询优化'))).toBe(true) // 选择器开在左下
    expect(frame.has('正在用')).toBe(true) // 当前那条有标记
    expect(frame.dock.map((line) => line.text).join('\n')).toContain('↑↓ select  Type filter  Enter resume  Tab scope  Ctrl+G actions  Esc close')
    expect(frame.statusLine).not.toContain('Esc back')
  })

  test('提交之后**候选收起**（D23）——打字的伴生不该跟着提交留下', async () => {
    const stage = createStage()
    stage.type('/status')
    expect((await stage.screen(WIDE)).has('查看会话信息面板')).toBe(true)

    stage.type(' ')
    stage.press({ kind: 'enter' })

    const frame = await stage.screen(WIDE)

    expect(frame.has('查看会话信息面板')).toBe(false) // 候选收起
    expect(frame.has('Tab complete')).toBe(false) // 候选提示收起
    expect(frame.statusLine).toContain('/ cmd') // 回常态
  })

  test('选定了——**答复到了才**留**一行**回执', async () => {
    const stage = createStage()
    const catalog = [
      event('session.state', {
        active: 's1',
        sessions: [
          { archived: false, id: 's1', at: 0, title: '记录查询优化' },
          { archived: false, id: 's2', at: 0, title: '修复时区处理' },
        ],
      }),
    ]
    stage.feed(catalog)
    stage.type('/resume ')
    stage.press({ kind: 'enter' })
    stage.feed(catalog)
    stage.press({ kind: 'down' })
    stage.press({ kind: 'enter' })

    const before = await stage.screen(WIDE)
    expect(before.content.map((line) => line.text.trim())).toEqual(['❯ /resume'])
    expect(saysInComposer(before, 'Type a message or / for commands…')).toBe(true) // 收起了

    stage.feed([
      event('session.state', {
        active: 's2',
        sessions: [
          { archived: false, id: 's1', at: 0, title: '记录查询优化' },
          { archived: false, id: 's2', at: 0, title: '修复时区处理' },
        ],
      }),
    ])

    await stage.screen(WIDE)

    // 2026-12-04：切换反馈走 Toast（覆盖式），记录区不落行
    expect(stage.shell.getView().toast).toMatchObject({ message: '已切到 修复时区处理', tone: 'info' })
  })

  test('`esc` 取消——**不留痕迹**（记录区与回执都没有）', async () => {
    const stage = createStage()
    const catalog = [
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '记录查询优化' }] }),
    ]
    stage.feed(catalog)
    stage.type('/resume ')
    stage.press({ kind: 'enter' })
    stage.feed(catalog)

    stage.press({ kind: 'escape' })
    const frame = await stage.screen(WIDE)

    expect(frame.content.map((line) => line.text.trim())).toEqual(['❯ /resume']) // 没有回执
    expect(frame.dock.some((line) => line.text.includes('›  记录查询优化'))).toBe(false) // 选择器收起
    expect(saysInComposer(frame, 'Type a message or / for commands…')).toBe(true)
  })
})

describe('输入行 · 光标落在哪', () => {
  test('**空草稿**：真光标在 `❯ ` 之后、**占位之前**——不在灰字后面', async () => {
    const stage = createStage()
    const frame = await stage.screen(WIDE)
    const row = frame.rowOf('Type a message or / for commands…')

    expect(frame.screen.cursor).toEqual({ x: 3, y: row })
    expect(frame.rawCellsOf(row).some((cell) => cell.inverse)).toBe(false)
    expect(frame.textAt(row).endsWith('Type a message or / for commands…')).toBe(true)
  })

  test('**有草稿**：真光标仍在**末尾**（正在打的那一处）——这一路不动', async () => {
    const stage = createStage()
    stage.type('打了一半')
    const frame = await stage.screen(WIDE)
    const row = frame.rowOf('打了一半')

    expect(frame.screen.cursor).toEqual({ x: 11, y: row })
    expect(frame.rawCellsOf(row).some((cell) => cell.inverse)).toBe(false)
  })

  test('候选开着时回车先补全（U133）——只有斜杠的交代不会发出去', async () => {
    const stage = createStage()
    stage.type('/c')

    const opened = await stage.screen(WIDE)
    expect(opened.has('Tab complete')).toBe(true) // 候选真的开着

    stage.press({ kind: 'down' })
    stage.press({ kind: 'enter' })

    const frame = await stage.screen(WIDE)
    const input = frame.dock.map((line) => line.text).join('\n')

    expect(input).toMatch(/\/(connect|clear|compact|cluster)/) // 补成了「命令名 ＋ 空格」
    expect(frame.has('Tab complete')).toBe(false) // 候选收起
    expect(stage.commands().some((command) => command.type === 'input.submit')).toBe(false)
  })

  test('候选开着时只对前缀补全——命令名打完就直接执行（U133 · U134）', async () => {
    const prefix = createStage()
    prefix.type('/h')
    expect((await prefix.screen(WIDE)).has('Tab complete')).toBe(true)
    prefix.press({ kind: 'enter' })
    expect(prefix.shell.getView().draft).toBe('/help ')
    expect(prefix.commands().some((command) => command.type === 'input.submit')).toBe(false)

    const full = createStage()
    full.type('/help')
    full.press({ kind: 'enter' })
    expect(full.shell.getView().draft).toBe('')

    const fuzzy = createStage()
    fuzzy.type('/hlp')
    expect((await fuzzy.screen(WIDE)).has('Tab complete')).toBe(true)
    fuzzy.press({ kind: 'enter' })
    expect(fuzzy.commands()).toContainEqual(expect.objectContaining({ type: 'input.submit', text: '/hlp' }))
  })

  test('输入裸 `/` 浏览全量列表并选中 `/model` 回车直接执行（符合 Enter run 提示）', () => {
    const stage = createStage()
    stage.type('/')
    const candidates = stage.shell.getView().completion?.candidates ?? []
    const modelIndex = candidates.findIndex((one) => one.name === '/model')
    expect(modelIndex).toBeGreaterThan(-1)
    for (let i = 0; i < modelIndex; i += 1) {
      stage.press({ kind: 'down' })
    }
    stage.press({ kind: 'enter' })
    expect(stage.shell.getView().draft).toBe('')
    expect(stage.commands()).toContainEqual({ type: 'model.list' })
  })
})
