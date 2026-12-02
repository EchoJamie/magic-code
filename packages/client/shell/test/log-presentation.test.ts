/**
 * 规格即测试 · **记录区**（U24）——`界面原型.html` 的组件规格表与密度/悬挂两条，
 * 逐条落成用例。
 *
 * ## 为什么这一层是「屏」，不是「视图对象」
 *
 * 仓里八百多条测的是**视图对象怎么变**；而规格表写的多半是**用户看得见的那一屏**：
 * 「助手标记绿」「工具只换色、不加粗不放大」「正文与所有折行都从第 N+1 列起」——
 * 这些话在视图对象里**一个字都读不出来**（视图那侧只有 `segments[0].color` 与 `hang` 两个字段，
 * 它们对了不等于屏上对了）。故这一轮的用例走**真链路、真终端**：
 *
 * ```
 * 事件 ──createShell──▶ 视图 ──AppView──▶ Ink ──字节──▶ @xterm/headless ──▶ 屏幕矩阵 ＋ 每格的色与重量
 * ```
 *
 * 取景在 `screen.ts`；判据仍是 `bun:test` 的 `expect`（**不另造断言 DSL**）。
 *
 * ## ⚠️ 色是**显式拧开**的
 *
 * `show()` 把 `chalk` 拧到真彩档才画——测试进程默认 0 档、**一个色码都不发**，
 * 那时候量到的「全默认色」不是「代码没上色」，是**没开色**。理由见 `screen.ts`。
 *
 * 对应规格：`界面原型.html` · 一 · 组件规格（表的五行）· 三 · 交互逻辑（标记与悬挂缩进 · 密度 ·
 * 记录区的三类行）。
 */

import { describe, expect, test } from 'bun:test'
import type { Entry } from '@magic/contracts'
import { displayWidth } from '../src/components/lines.ts'
import { event } from './events.ts'
import { createStage, showScreen } from './screen.ts'
import type { Cell, Frame } from './screen.ts'

/** 起一个壳，并投一条会话状态（② 有标题、目录非空——多数用例的底子）。 */
function live() {
  const stage = createStage()
  stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '时区修正' }] })])

  return stage
}

/** 一行的第 `col` 格——行找不到会当场抛（带整屏），故这里只可能「列号出界」。 */
function cellAt(frame: Frame, needle: string, col: number): Cell | undefined {
  return frame.cellsOf(frame.rowOf(needle))[col]
}

/**
 * 助手那条正文——**整行**（U112：`⏺ ` 标记退场，正文顶格起，行首不再有占位的格子）。
 *
 * 宽字符占两格（右半是空串），故「正文从第几列起」用**格子的下标**算。
 */
function bodyCells(frame: Frame, needle: string): readonly Cell[] {
  return frame.cellsOf(frame.rowOf(needle))
}

// ══ 一 · 组件规格表：行的标记与颜色 ═══════════════════════════════════

import { resolveTheme } from '../src/theme/tokens.ts'

const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

describe('组件规格 · 行的标记与颜色', () => {
  test('用户行——`❯` 起头 · 标记青 · 正文亮白 · **整行**淡青背景（铺到右缘）', async () => {
    const stage = live()
    stage.type('看看这个工作区里有什么')
    stage.press({ kind: 'enter' })
    stage.include()
    const frame = await stage.screen()
    const row = frame.rowOf('❯ 看看这个工作区里有什么')
    const cells = frame.cellsOf(row)

    expect(cells[1]).toMatchObject({ text: '❯', fg: theme.accent.brand!.toLowerCase() })
    expect(cells[3]).toMatchObject({ text: '看', fg: theme.text.primary!.toLowerCase() })
    expect(cells.every((cell) => cell.bg === theme.surface.user!.toLowerCase())).toBe(true)

    const full = frame.rawCellsOf(row)
    expect(full).toHaveLength(frame.screen.columns)
    expect(full.every((cell) => cell.bg === theme.surface.user!.toLowerCase())).toBe(true)
    expect(full.at(-1)?.bg).toBe(theme.surface.user!.toLowerCase())
  })

  test('助手行——**不带标记**（缩进 2 列起）· 正文亮白清晰', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'text', text: '我先列一下。' })])

    const frame = await stage.screen()

    expect(cellAt(frame, '我先列一下。', 2)).toMatchObject({ text: '我', fg: theme.text.primary!.toLowerCase() })
    expect(bodyCells(frame, '我先列一下。').filter((c) => c.text.trim() !== '').every((cell) => cell.fg === theme.text.primary!.toLowerCase())).toBe(true)
  })

  test('工具行——`●` 语义绿 · 名加粗 · 参数次白 · 缩进 2 列', async () => {
    const stage = live()
    stage.feed([
      event('model.delta', { channel: 'text', text: '先读一遍。' }),
      event('tool.call', { name: 'ls', args: { path: '.' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: '14 项' } }, {}),
    ])

    const frame = await stage.screen()
    const toolMark = cellAt(frame, '● ls(.)', 2)

    expect(cellAt(frame, '● ls(.)', 0)).toMatchObject({ text: ' ' })
    expect(toolMark).toMatchObject({
      text: '●',
      fg: theme.semantic.ok!.toLowerCase(),
      bold: true,
      width: 1,
    })
    expect(cellAt(frame, '● ls(.)', 4)).toMatchObject({ text: 'l', fg: theme.text.primary!.toLowerCase() })
    expect(cellAt(frame, '● ls(.)', 7)).toMatchObject({ text: '.', fg: theme.text.secondary!.toLowerCase() })
  })

  test('工具结果——`⎿` 子行 · 缩进 · 次要文本色；查看屏展开正文与 diff', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: 'README.md\npackages' } }, { id: 72 }),
    ])
    const inline = await stage.screen()
    const inlineHead = inline.rowOf('● ls')
    expect(inline.textAt(inlineHead)).not.toContain('README.md')
    expect(inline.rowOf('⎿  2 items (1ms)')).toBeGreaterThan(inlineHead)

    const frame = await showScreen(stage.shell.getView())
    const body = frame.cellsOf(frame.rowOf('README.md'))
    expect(body.slice(0, 4).every((cell) => cell.text === ' ')).toBe(true)
    expect(body[4]?.text).toBe('R')

    const diff = live()
    diff.feed([
      event('tool.call', { name: 'edit', args: { path: 'a.ts', old: 'let a = 1', new: 'let a = 2' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: '改好了' } }, { id: 72 }),
    ])
    const diffFrame = await showScreen(diff.shell.getView())
    const added = diffFrame.cellsOf(diffFrame.rowOf('+let a = 2'))
    expect(added.slice(0, 4).every((cell) => cell.text === ' ')).toBe(true)
    expect(added[4]?.text).toBe('+')
  })

  test('扣下的调用——**没跑**那行不打失败的叉、也不报耗时（2026-09-20 二轮裁）', async () => {
    const stage = live()
    stage.feed([
      event('tool.call', { name: 'write', args: { path: 'src/a.ts' } }, { id: 71 }),
      event(
        'tool.result',
        {
          call: 71,
          ok: false,
          notExecuted: true,
          output: {
            text:
              '未执行 · 规约已更新，重新审视后再操作\n' +
              '这个目标上刚发现新的项目规约（src/AGENTS.md），已送入上下文——请照新规约复核这次调用，' +
              '然后重新提出；这一次没有任何副作用发生。',
          },
        },
        { id: 75 },
      ),
    ])

    const frame = await stage.screen()
    const said = frame.textAt(frame.rowOf('未执行 · 规约已更新，重新审视后再操作'))

    expect(said).not.toContain('ms')
    expect(said).not.toContain('✗')
    const head = frame.cellsOf(frame.rowOf('● write(src/a.ts)'))
    expect(head[2]).toMatchObject({ text: '●', fg: theme.semantic.warn!.toLowerCase(), bold: true })
    const opened = await showScreen(stage.shell.getView())
    expect(opened.has('已送入上下文')).toBe(true)
  })

  test('记录 / 换模型 Toast——落底部瞬态提示，不写进对话流', async () => {
    const stage = live()
    stage.feed([event('model.switched', { choice: 'cantrip', ok: true, model: 'MiniMax-M2', provider: 'minimax' })])

    const frame = await stage.screen()
    expect(frame.has('Switched model tier to Cantrip')).toBe(true)
    expect(frame.record.some((line) => line.text.includes('Switched model'))).toBe(false)
  })

  test('命令输出——**无标记** · 整块 secondary `#cbd5e1`', async () => {
    const stage = live()
    stage.type('/help ')
    stage.press({ kind: 'enter' })

    const frame = await stage.screen()
    const row = frame.rowOf('使用帮助')
    const cells = frame.cellsOf(row)

    expect(cells[2]).toMatchObject({ text: '使', fg: theme.text.secondary!.toLowerCase() })
    expect(cells.filter((c) => c.text.trim() !== '').every((cell) => cell.fg === theme.text.secondary!.toLowerCase())).toBe(true)
    expect(frame.textAt(frame.rowOf('查看记录或接回工作'))).toMatch(/^\s+\/resume/)
    expect(frame.record.some((line) => line.text.includes('使用帮助'))).toBe(true)
  })
})

describe('标记与悬挂缩进', () => {
  test('助手——缩进 2 列 ⇒ 正文与**所有折行**都从第 3 列起', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'text', text: '甲'.repeat(140) })])

    const frame = await stage.screen({ columns: 200, rows: 40 })
    const head = frame.rowOf('甲')
    const tail = frame.textAt(head + 1)

    expect(frame.textAt(head).startsWith('  甲')).toBe(true)
    expect(tail.startsWith('  甲')).toBe(true)
    expect(tail.startsWith('   甲')).toBe(false)
  })

  test('用户——`❯ ` 占 2 列（含 1 格左内边距共 3 列）⇒ 整段淡青背景不断裂', async () => {
    const stage = live()
    stage.type('乙'.repeat(140))
    stage.press({ kind: 'enter' })
    stage.include()
    const frame = await stage.screen({ columns: 200, rows: 40 })
    const head = frame.rowOf('❯ 乙')
    const tail = frame.textAt(head + 1)

    expect(tail.startsWith('   乙')).toBe(true)
    expect(frame.cellsOf(head + 1).every((cell) => cell.bg === theme.surface.user!.toLowerCase())).toBe(true)
  })

  test('折行的续行**不暗**——沿用正文亮白 `#eef2f7`（用户与助手）', async () => {
    const stage = live()
    stage.type('丙'.repeat(140))
    stage.press({ kind: 'enter' })
    stage.include()
    const frame = await stage.screen({ columns: 200, rows: 40 })
    const tail = frame.cellsOf(frame.rowOf('❯ 丙') + 1)
    const body = tail.filter((cell) => cell.text.trim() !== '')

    expect(body.length).toBeGreaterThan(10)
    expect(body.every((cell) => cell.fg === theme.text.primary!.toLowerCase())).toBe(true)
    expect(tail.some((cell) => cell.fg === theme.text.muted!.toLowerCase())).toBe(false)
  })

  test('折行的续行**不暗**——沿用正文亮白（助手）', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'text', text: '丁'.repeat(140) })])

    const frame = await stage.screen({ columns: 200, rows: 40 })
    const tail = frame.cellsOf(frame.rowOf('丁') + 1)

    expect(tail.filter((cell) => cell.text.trim() !== '').every((cell) => cell.fg === theme.text.primary!.toLowerCase())).toBe(true)
    expect(tail.some((cell) => cell.fg === theme.text.muted!.toLowerCase())).toBe(false)
  })

  test('工具——缩进一级 ⇒ 长参数截断保护不溢出终端宽度', async () => {
    const stage = live()
    stage.feed([event('tool.call', { name: 'read', args: { path: '丙'.repeat(140) } }, { id: 71 })])

    const frame = await stage.screen({ columns: 200, rows: 40 })
    const head = frame.rowOf('● read(')
    const text = frame.textAt(head)
    expect(text.startsWith('  ● read(')).toBe(true)
    expect(text).toContain('…')
    expect(text.length).toBeGreaterThan(10)
    const tool = stage.shell.getView().rows.find(row => row.kind === 'tool')
    expect(tool?.kind === 'tool' && tool.args).toEqual({ path: '丙'.repeat(140) })
  })
})

describe('密度（记录区块间空行）', () => {
  test('**块之间留一整行 · 块内紧凑**', async () => {
    const stage = live()
    stage.type('第一句')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([event('model.delta', { channel: 'text', text: '答一' }), event('turn.end', { reason: 'settled' })])
    stage.type('第二句')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([event('model.delta', { channel: 'text', text: '答二' }), event('turn.end', { reason: 'settled' })])

    const frame = await stage.screen()
    const texts = frame.content.map((line) => line.text.trim())

    expect(texts).toEqual(['❯ 第一句', '', '答一', '', '❯ 第二句', '', '答二'])
  })

  test('**用户之后直接是工具**（模型一句话都没说就调工具）——照样留一行', async () => {
    const stage = live()
    stage.type('改个文件')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('turn.start', {}),
      event('model.delta', { channel: 'text', text: '   ' }),
      event('tool.call', { name: 'write', args: { path: 'note.txt' } }, { id: 71 }),
    ])

    const frame = await stage.screen()
    const texts = frame.content.map((line) => line.text.trim())

    expect(texts).toEqual(['❯ 改个文件', '', '● write(note.txt)', '⎿  Running…'])
  })

  test('思考**默认折一行**（`ctrl+o` 才展开）——分层靠标记与明暗，不靠空行', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'thinking', text: '第一行\n第二行\n第三行' })])

    const folded = await stage.screen()
    expect(folded.content.map((line) => line.text.trim())).toEqual(['∴ Thinking…'])

    const opened = await showScreen(stage.shell.getView())
    const rows = opened.screen.lines.map((line) => line.trim())
    const at = rows.indexOf('│ 第一行')
    expect(rows.slice(at, at + 3)).toEqual(['│ 第一行', '│ 第二行', '│ 第三行'])
  })

  test('**空内容不渲染**——只发工具调用、不吐正文的那一轮不出一行', async () => {
    const stage = live()
    stage.type('跑一下')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('turn.start', {}),
      event('model.delta', { channel: 'text', text: '   ' }),
      event('tool.call', { name: 'ls', args: {} }, { id: 71 }),
    ])

    const frame = await stage.screen()
    const texts = frame.content.map((line) => line.text.trim())

    expect(texts.filter((t) => t === '').length).toBe(1)
    expect(texts).toEqual(['❯ 跑一下', '', '● ls', '⎿  Running…'])
  })
})

describe('记录区的三类行（后两类不重建）', () => {
  test('会话内容随重建回来 · **命令输出与回执不回**', async () => {
    const stage = live()

    stage.type('/help ')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([event('model.switched', { choice: 'cantrip', ok: true, model: 'MiniMax-M2', provider: 'minimax' })])

    const before = await stage.screen()
    expect(before.has('使用帮助')).toBe(true)
    expect(before.has('Switched model tier to Cantrip')).toBe(true)

    const entries: readonly Entry[] = [
      { id: 1, kind: 'user', content: { text: '看看有什么' }, at: 0 },
      { id: 2, kind: 'assistant', content: { text: '好。' }, at: 1 },
    ]
    stage.feed([event('session.state', { active: 's2', sessions: [{ archived: false, id: 's2', at: 0, title: '乙的事' }] })])
    stage.feed([event('session.history', { session: 's2', entries, done: true })])

    const after = await stage.screen()

    expect(after.content.map((line) => line.text.trim())).toEqual(['❯ 看看有什么', '', '好。'])
    expect(after.has('使用帮助')).toBe(false)
    expect(after.has('已选择')).toBe(false)
  })
})

describe('失败那一行——保头也保尾', () => {
  const failure = (path: string, reason = '上级目录不存在——先建目录') => [
    event('tool.call', { name: 'write', args: { path } }, { id: 71 }),
    event(
      'tool.result',
      { call: 71, ok: false, output: { text: `写入失败（${path}）：${reason}` } },
      { id: 75 },
    ),
  ]

  const verdictOf = (line: string): string => line.trim().replace(/^⎿\s+/u, '')

  test('长路径——**尾部那句指引在折叠态也读得到**（中段省掉、留 `…`）', async () => {
    const stage = live()
    stage.feed(failure('/var/folders/z9/qq6xk2pj7d7g0v_8tqp1hlz80000gn/T/u93-no-dir/u93-new.txt'))

    const frame = await stage.screen({ columns: 100, rows: 40 })
    const line = frame.textAt(frame.rowOf('写入失败'))
    const said = verdictOf(line)

    const head = frame.cellsOf(frame.rowOf('● write('))
    expect(head[2]).toMatchObject({ text: '●', fg: theme.semantic.danger!.toLowerCase() })
    expect(said).toContain('写入失败')
    expect(said).toContain('…')
    expect(said.endsWith('上级目录不存在——先建目录')).toBe(true)
    expect(said).not.toContain('\n')
    expect(displayWidth(line)).toBeLessThanOrEqual(frame.screen.columns)
  })

  test('短路径——那一行**逐字未变**（反面：不为长路径改掉短的那一形）', async () => {
    const stage = live()
    stage.feed(failure('note.txt'))

    const frame = await stage.screen({ columns: 100, rows: 40 })
    const line = frame.textAt(frame.rowOf('写入失败'))

    expect(verdictOf(line)).toBe('写入失败（note.txt）：上级目录不存在——先建目录')
    expect(verdictOf(line)).not.toContain('…')
  })

  test('反面 · **被扣下**那一支的尺子没动（要害在头里，中截会把它挤掉）', async () => {
    const stage = live()
    // 首行是「未执行 · …」那一句（`conversation/src/rules.ts` 定的），这里撑长它看裁法
    const said = `未执行 · 规约已更新，重新审视后再操作${'（补充说明）'.repeat(8)}`
    stage.feed([
      event('tool.call', { name: 'write', args: { path: 'note.txt' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: false, output: { text: said }, notExecuted: true }, {}),
    ])

    const frame = await stage.screen({ columns: 100, rows: 40 })
    const line = frame.textAt(frame.rowOf('未执行'))

    expect(line).toContain('未执行 · 规约已更新') // 头照旧读得出
    // **仍然只留头**：中截那一形收在原文的尾巴上，这一支收在 `…` 上
    expect(line.endsWith('…')).toBe(true)
    expect(line.split('（补充说明）').length - 1).toBeLessThan(8) // 尾巴那几段没跟进来
  })
})
