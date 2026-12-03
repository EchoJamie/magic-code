/**
 * 规格即测试 · **U20 显示打磨**——用户列的五个差距，逐条落成屏上用例。
 *
 * 出处：`对表.md`·阶段 3「差距清单（用户 2026-09-19）」＋ B7/B8/B9（首站的限度）＋
 * `技术方案.md`·接入「TUI 显示工程」（工具输出渲染是主战场）＋ `界面原型.html`（键盘表 · 场景 2/3）。
 *
 * | # | 差距（用户原话） | 用例在哪 |
 * | --- | --- | --- |
 * | 1 | diff 审阅——改了文件，你看不到改了什么 | `差距 1` |
 * | 2 | 工具输出渲染——只有原始文本 | `差距 2` |
 * | 3 | 进度感——长任务看不出做到哪一步 | `差距 3` |
 * | 4 | 输入框骨架级——无历史 / 多行 / 补全 | `差距 4` |
 * | 5 | 上下文窗口进度（`12.4k/200k`） | `差距 5` |
 *
 * 取景与判据沿用 U24 那一套（真链路 → 真终端 → 读屏与读格）：`createStage()` 起壳，
 * `stage.screen()` 取屏，`frame.cellsOf()` 读每一格的色。**不造 DSL**，判据仍是 `expect`。
 */

import { describe, expect, test } from 'bun:test'
import { PALETTE } from '../src/components/lines.ts'
import { logLines } from '../src/components/log.ts'
import { screenLayout, screenOpened } from '../src/boards/conversation/transcript.ts'
import { resolveTheme } from '../src/theme/tokens.ts'
import { TEST_AT, event } from './events.ts'
import { createStage, showScreen } from './screen.ts'
import type { Frame, Stage } from './screen.ts'

const WIDE = { columns: 200, rows: 40 } as const
const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

/** 起一个壳，并投一条会话状态（② 有标题——多数用例的底子）。 */
function live(): Stage {
  const stage = createStage()
  stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '时区修正' }] })])

  return stage
}

/** 一行的第 `col` 格——行找不到会当场抛（带整屏）。 */
function cellAt(frame: Frame, needle: string, col: number): ReturnType<Frame['cellsOf']>[number] | undefined {
  return frame.cellsOf(frame.rowOf(needle))[col]
}

/** 一行的**正文**（跳过 4 列缩进）——diff 块用它量色。 */
function bodyOf(frame: Frame, needle: string) {
  return frame.cellsOf(frame.rowOf(needle)).slice(4)
}

/**
 * 结果行的**摘要**那半句（`  328ms · 3 项` → `3 项`）。
 *
 * U112 起工具行是两行：**头一行** `▸ <状态位> 工具名(关键参数)`（状态位紧挨身份记号，
 * 2026-10-01 改定，不再挂行尾；`✓` / `×` / `●`…），**第二行**才是 `  耗时 · 摘要`
 * （不带符号——状态位已上了头一行）。故这一支先找头一行（`▸ ` 起头），再取它**下面那一条**，
 * 摘掉耗时那截。
 *
 * 为什么要把耗时那截摘掉：它是**真量出来的**、随事件的 `at` 走（本地钟的差），
 * 拿它进断言就把「摘要成形」这条判据绑死在夹具的时刻上了。耗时本身另有用例
 * （`差距 3` 那两条）。
 */
function resultSummary(frame: Frame): string {
  const head = frame.record.findIndex((row) => row.text.trimStart().startsWith('● '))
  const text = (frame.record[head + 1]?.text ?? '').trim().replace(/^⎿\s+/u, '')

  return text.replace(/\s+\(\d+(?:\.\d+)?(?:ms|s)\)$/u, '')
}

/** 一次 `edit` 的现场：模型说了要改什么，工具把它做成了（或没做成）。 */
function edited(stage: Stage, options: { readonly ok?: boolean } = {}): void {
  stage.feed([
    event('model.delta', { channel: 'text', text: '改一处。' }),
    event(
      'tool.call',
      {
        name: 'edit',
        args: {
          path: 'src/utils/date.ts',
          old: ['function f() {', '  const v = 0', '  return v', '}'].join('\n'),
          new: ['function f() {', '  const v = 1', '  return v', '}'].join('\n'),
        },
      },
      { id: 71 },
    ),
    event(
      'tool.result',
      {
        call: 71,
        ok: options.ok ?? true,
        output: { text: options.ok === false ? '编辑失败：找不到那段原文' : '已替换 1 处（src/utils/date.ts）' },
      },
      { id: 72 }, // 落地在发起之后（`at` 递增——钟是往前走的）
    ),
  ])
}

// ══ 差距 1 · diff 审阅 ═══════════════════════════════════════════════

describe('差距 1 · diff 审阅——改了文件，看得见改了什么', () => {
  test('`edit` 改成了——**就地**给出这一处 diff：`-` 红 · `+` 绿 · 上下文 muted', async () => {
    const stage = live()
    edited(stage)

    const frame = await stage.screen(WIDE)

    expect(frame.has('● edit(src/utils/date.ts)')).toBe(true)

    expect(bodyOf(frame, '-   const v = 0').some((cell) => cell.fg === theme.semantic.danger!.toLowerCase())).toBe(true)
    expect(bodyOf(frame, '+   const v = 1').some((cell) => cell.fg === theme.semantic.ok!.toLowerCase())).toBe(true)
    expect(bodyOf(frame, '    return v').every((cell) => cell.text === ' ' || cell.fg === theme.text.muted!.toLowerCase() || cell.fg === theme.text.subtle!.toLowerCase())).toBe(true)

    expect(frame.record.filter((line) => line.text.includes('const v = 0')).length).toBe(1)
    expect(frame.record.filter((line) => line.text.includes('const v = 1')).length).toBe(1)

    // 底色**铺到行末**——行末空白那几格也是增/删行的底色（曾经 Box 收缩到内容宽，
    // 短行的红绿底停在文本末端，右侧露终端底色）。⚠️ 用 rawCellsOf 的**真末格**量——
    // cellsOf 会裁掉行尾空白，.at(-1) 落在文本尾的词级强调格上。
    expect(frame.rawCellsOf(frame.rowOf('-   const v = 0')).at(-1)?.bg).toBe(theme.surface.diffDel!.toLowerCase())
    expect(frame.rawCellsOf(frame.rowOf('+   const v = 1')).at(-1)?.bg).toBe(theme.surface.diffAdd!.toLowerCase())
  })

  test('**没做成就不给 diff**——那是「打算」，不是发生过的事；报的是缘由', async () => {
    const stage = live()
    edited(stage, { ok: false })

    const frame = await stage.screen(WIDE)

    expect(frame.has('-  const v = 0')).toBe(false)
    expect(frame.has('+  const v = 1')).toBe(false)
    expect(resultSummary(frame)).toBe('编辑失败：找不到那段原文')
  })

  test('改动很长——**折住**并**如实报**还有几行；`ctrl+o` 给全量', async () => {
    const stage = live()
    const old = Array.from({ length: 20 }, (_, at) => `old ${at}`).join('\n')
    const new_ = Array.from({ length: 20 }, (_, at) => `new ${at}`).join('\n')

    stage.feed([
      event('tool.call', { name: 'edit', args: { path: 'a.ts', old, new: new_ } }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: '已替换 1 处（a.ts）' } }, { id: 72 }),
    ])

    const folded = await stage.screen(WIDE)
    expect(folded.has('… +24 lines (Ctrl+O to expand)')).toBe(true)
    expect(folded.has('old 19')).toBe(false)

    const opened = await showScreen(stage.shell.getView(), WIDE)
    const lines = logLines(stage.shell.getView().rows, { columns: WIDE.columns, expanded: true })

    expect(opened.has('… 还有')).toBe(false)
    expect(lines.length).toBe(42)
    expect(lines.some((line) => line.segments.some((piece) => piece.text.includes('old 19')))).toBe(true)
    const rows = [...stage.shell.getView().settled, ...stage.shell.getView().rows]
    const laid = screenLayout(rows, { columns: WIDE.columns, screenRows: WIDE.rows })
    const tail = await showScreen(stage.shell.getView(), WIDE, screenOpened(laid.maxTop))

    expect(tail.has('new 19')).toBe(true)
  })
})

describe('差距 2 · 工具输出渲染——就近渲染已知形态', () => {
  test('失败——结果行**报首行缘由**（不必展开就知道为什么没成）', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'exec', args: { command: 'bun test' } }, { id: 71 }),
      event(
        'tool.result',
        { call: 71, ok: false, output: { text: 'exec 未能执行（信号收掉）：子进程被杀\n第二行别的东西' } },
        { id: 72 },
      ),
    ])

    const frame = await stage.screen(WIDE)

    expect(resultSummary(frame)).toContain('exec 未能执行（信号收掉）：子进程被杀')
    expect(frame.has('第二行别的东西')).toBe(false)
  })

  test('输出本来就是 diff（`exec` 跑 `git diff`）——摘要报增删行数 · 展开逐行着色', async () => {
    const stage = live()
    const diff = ['@@ -1,2 +1,2 @@', ' keep', '-old', '+new'].join('\n')

    stage.feed([
      event('tool.call', { name: 'exec', args: { command: 'git diff' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: diff } }, { id: 72 }),
    ])

    const folded = await stage.screen(WIDE)
    expect(resultSummary(folded)).toBe('+1 −1')

    const opened = await showScreen(stage.shell.getView(), WIDE)
    expect(bodyOf(opened, '-old').every((cell) => cell.fg === PALETTE.danger)).toBe(true)
    expect(bodyOf(opened, '+new').every((cell) => cell.fg === PALETTE.ok)).toBe(true)
  })

  test('列表类——报**项数**（`ls` 的输出一行一项）；**表格保持原文**', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: 'src/\ntest/\nREADME.md' } }, { id: 72 }),
    ])
    expect(resultSummary(await stage.screen(WIDE))).toBe('3 items')

    const table = createStage()
    table.feed([
      event('tool.call', { name: 'exec', args: { command: 'cat t.md' } }, { id: 72 }),
      event('tool.result', { call: 72, ok: true, output: { text: '| a | b |\n| --- | --- |\n| 1 | 2 |' } }, { id: 73 }),
    ])
    // ⚠️ U110：正文那一形去**查看那一屏**量（内联恒折）
    const frame = await showScreen(table.shell.getView(), WIDE)
    // 首站**不渲染表格**（B8 的已知限度）——原样铺，且不上任何语义色
    expect(frame.has('| a | b |')).toBe(true)
    // 工具结果正文**缩进 2 列**（U112；diff 块另走 4 列，不在此处）
    expect(
      frame.cellsOf(frame.rowOf('| a | b |')).slice(2).every((cell) => cell.fg === null || cell.fg === PALETTE.dim),
    ).toBe(true)
  })

  test('空目录 / 无命中——内核的**注**比计数要紧（说的是「结果为空」）', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: '[空目录]' } }, { id: 72 }),
    ])

    expect(resultSummary(await stage.screen(WIDE))).toBe('[空目录]')
  })
})

// ══ 差距 3 · 进度感 ═════════════════════════════════════════════════

describe('差距 3 · 进度感——ActivityBar 单一动效源 + 状态词分明', () => {
  test('工具跑动——ActivityBar 报**整秒耗时**', async () => {
    const stage = live()
    stage.feed([
      event('turn.start', {}, { session: 's1', id: 70 }),
      event('tool.call', { name: 'exec', args: { command: 'sleep 9' } }, { session: 's1', id: 71 }),
    ])

    stage.at(TEST_AT + 71 + 1400)
    const frame = await stage.screen(WIDE)

    expect(frame.has('● exec(sleep 9)')).toBe(true)
    expect(frame.has('1s')).toBe(true)
  })

  test('**没有钟就不报秒数**——ToolCallBlock 本身静态不编耗时', async () => {
    const stage = live()
    stage.feed([event('tool.call', { name: 'exec', args: { command: 'sleep 9' } }, { id: 71 })])

    const frame = await stage.screen(WIDE)

    expect(frame.has('● exec(sleep 9)')).toBe(true)
    expect(frame.has('⎿  Running…')).toBe(true)
    expect(frame.record.some((line) => /\d+(?:\.\d+)?(?:ms|s)\b/.test(line.text))).toBe(false)
  })

  test('**等模型**与**工具在跑**——ActivityBar 显示动作/思考文案，StatusBar 显示 Working', async () => {
    const waiting = live()
    waiting.feed([event('turn.start', {}, { session: 's1' })])
    expect((await waiting.screen(WIDE)).statusLine).toContain('● Working')
    expect((await waiting.screen(WIDE)).has('Thinking…')).toBe(true)

    const running = live()
    running.feed([
      event('turn.start', {}, { session: 's1' }),
      event('tool.call', { name: 'exec', args: { command: 'bun test' } }, { session: 's1', id: 71 }),
    ])
    const frame = await running.screen(WIDE)

    expect(frame.has('bun test…')).toBe(true)
  })
})

describe('差距 4 · 输入框——`shift+回车` 换行 · 多行草稿 · `↑` 历史', () => {
  test('`shift+回车` 换行——草稿两行，**续行缩进 2 列**（与 `❯ ` 同宽）', async () => {
    const stage = live()
    stage.type('第一行')
    stage.press({ kind: 'newline' })
    stage.type('第二行')

    const frame = await stage.screen(WIDE)

    expect(frame.dock.some((line) => line.text.includes('❯ 第一行'))).toBe(true)
    expect(frame.dock.some((line) => line.text.startsWith('   第二行'))).toBe(true) // 内边距 1 ＋ 缩进 2
    expect(frame.dock.some((line) => line.text.includes('❯ 第二行'))).toBe(false)
  })

  test('**回车**把多行草稿原样发出去（记录区里两行都在）', async () => {
    const stage = live()
    stage.type('第一行')
    stage.press({ kind: 'newline' })
    stage.type('第二行')
    stage.press({ kind: 'enter' })
    stage.include()

    const frame = await stage.screen(WIDE)
    const texts = frame.record.map((line) => line.text.trim())

    expect(texts).toContain('❯ 第一行')
    expect(texts).toContain('第二行')
    expect(stage.commands().some((command) => command.type === 'input.submit')).toBe(true)
  })

  test('`↑` 历史——翻出一条**改过之后**再按 `↑`，从末尾重新翻（不卡在历史中间）', async () => {
    const stage = live()
    stage.type('第一句')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([event('turn.end', { reason: 'settled' })])

    stage.press({ kind: 'up' })
    expect((await stage.screen(WIDE)).dock.some((line) => line.text.includes('❯ 第一句'))).toBe(true)

    stage.type('啊') // 改了它——这条就不再是历史里的那一条了
    stage.press({ kind: 'up' })

    const frame = await stage.screen(WIDE)
    expect(frame.dock.some((line) => line.text.includes('❯ 第一句'))).toBe(true)
    expect(frame.dock.some((line) => line.text.includes('第一句啊'))).toBe(false)
  })
})

describe('差距 5 · 上下文窗进度——`12.4k/200k`', () => {
  test('窗总量**拿得到**——④ 报 `12.4k/200k`（原型 · 状态行规格的样例）', async () => {
    const stage = createStage({ contextWindow: 200_000 })
    stage.feed([event('model.usage', { inputTokens: 12_400, outputTokens: 40 })])

    const line = (await stage.screen(WIDE)).statusLine

    expect(line).toContain('12.4k/200k')
  })

  test('窗总量**拿不到**（`D10` 的出口还没合入）——只报已用量，**不编一个总数**', async () => {
    const stage = createStage()
    stage.feed([event('model.usage', { inputTokens: 12_400, outputTokens: 40 })])

    const line = (await stage.screen(WIDE)).statusLine

    expect(line).toContain('12.4k')
    expect(line).not.toContain('12.4k/')
    expect(line).not.toContain('200k')
  })
})

describe('顺带 · 笨重参数的成形', () => {
  test('`edit` / `write` 报**路径**；其余工具的参数原样（不追全量）', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'write', args: { path: 'README.md', content: 'x'.repeat(200) } }, { id: 71 }),
      event('tool.call', { name: 'ls', args: { path: 'src' } }, { id: 72 }),
    ])

    const frame = await stage.screen(WIDE)

    expect(frame.has('● write(README.md)')).toBe(true)
    expect(frame.has('x'.repeat(200))).toBe(false)
    expect(frame.has('● ls(src)')).toBe(true)
  })

  test('流式那几帧参数还不全——照旧看得见（回退到原文片段）', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'toolcall', text: '{"path":"a', name: 'edit', id: 'c1' })])

    const frame = await stage.screen(WIDE)

    expect(frame.has('{"path":"a')).toBe(true)
    // `  ● edit({"path":"a` => 下标 9 起为参数，使用次白 `#cbd5e1`
    expect(cellAt(frame, '{"path":"a', 9)).toMatchObject({ fg: theme.text.secondary!.toLowerCase() })
  })
})
