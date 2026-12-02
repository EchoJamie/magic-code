/** TUI Banner：当前两种终端验收规格下的资源、位置、颜色与交互。规格来源：文档库品牌视觉/TUI Banner 设计.md。 */

import { describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import { createElement as h } from 'react'
import type { Entry } from '@magic/contracts'
import {
  MAGIC_WORDMARK,
  resolveTheme,
} from '../src/theme/tokens.ts'
import { AppView } from '../src/components/app.ts'
import { createShell } from '../src/shell.ts'
import type { ShellView } from '../src/view.ts'
import { event } from './events.ts'
import { blankRuns } from './invariants.ts'
import { createStage, show } from './screen.ts'
import type { Frame } from './screen.ts'
import { createSpyTransport } from './fakes.ts'
import { record } from './terminal.ts'

/** 记录区的**前几行**（字标那一块在这儿）——取景那几处都从这条进。 */
const headOf = (frame: Frame, count: number): readonly string[] =>
  frame.record.slice(0, count).map((line) => line.text)

/**
 * 字标**画幅**的首行在记录区的第几行——**块首那一行是留白**（⑩：字标自成一块）。
 *
 * 写成字面量而不是「找第一行含 `█` 的」：那一行**必须**是这个位置（前面正好一行留白），
 * 找出来的话就把⑩那条判据绕过去了。
 */
const ART_FROM = 1

/** 字标**画幅**那几行（块首那行留白跳过）。 */
const artOf = (frame: Frame, count: number): readonly string[] =>
  headOf(frame, ART_FROM + count).slice(ART_FROM)

/** 字标**画幅**首行在屏上的行号（读格用）。 */
const artRow = (frame: Frame): number => frame.record[ART_FROM]?.row ?? 0

const BANNER_INDENT = '  '
const WORDMARK_ON_SCREEN = MAGIC_WORDMARK.map((line) => `${BANNER_INDENT}${line}`.replace(/\s+$/u, ''))

/** 起一个壳，取一帧。 */
const frameAt = async (columns: number, rows = 40): Promise<Frame> =>
  createStage().screen({ columns, rows })

// ══ ① 宽与 60 列窄窗 ⇒ 精修圆角半块字标 + 右侧环境摘要 ═════════════════

describe('① 精修圆角半块字标 `MAGIC` + 环境摘要', () => {
  test('84 列及 60 列窄窗均完整保留 3 行圆角半块 `MAGIC`（左留 2 列白）', async () => {
    for (const cols of [100, 60]) {
      const frame = await frameAt(cols)
      const lines = artOf(frame, 3)

      expect(lines[0]).toBe(WORDMARK_ON_SCREEN[0])
      expect(lines[1]?.startsWith(WORDMARK_ON_SCREEN[1]!)).toBe(true)
      expect(lines[1]).toContain('Magic Code')
      expect(lines[2]).toBe(WORDMARK_ON_SCREEN[2])
    }
  })
})

// ══ ④ 位置与时机 ═══════════════════════════════════════════════════

describe('④ 记录区最前面 · 启动印一次', () => {
  test('`settled[0]` 就是字标——**记录区的最前面**那一块', () => {
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic' })

    expect(shell.getView().settled[0]?.kind).toBe('banner')
  })

  test('**印一次**——一整趟跑下来，记录区里只有一行字标', () => {
    const stage = createStage()
    stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲' }] })])
    stage.type('跑一下')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('turn.start', {}),
      event('model.delta', { channel: 'text', text: '好。' }),
      event('turn.end', { reason: 'settled' }),
    ])

    const view = stage.shell.getView()
    const all = [...view.settled, ...view.rows]

    expect(all.filter((row) => row.kind === 'banner')).toHaveLength(1)
    expect(view.settled[0]?.kind).toBe('banner') // 而且还在最前面
    expect(view.settled.length).toBeGreaterThan(1) // 后面确实长了东西出来（防空转）
  })

  test('**内联随内容滚动**——内容一多，字标滚进 scrollback，不再占着窗口', async () => {
    const stage = createStage()
    stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '长会话' }] })])
    const entries: Entry[] = Array.from({ length: 40 }, (_unused, index) => ({
      id: index + 1,
      kind: 'user' as const,
      content: { text: `第 ${index + 1} 句` },
      at: index,
    }))
    stage.feed([event('session.history', { session: 's1', entries, done: true })])

    const frame = await stage.screen({ columns: 200, rows: 40 })
    const lines = frame.screen.lines
    const at = lines.findIndex((line) => line.includes('█'))

    expect(at).toBeGreaterThanOrEqual(0) // 它确实画过（在 scrollback 里）
    // 而**当前这一屏**（最后 24 行）里已经没有它了——「避免长期挤占对话空间」
    expect(at).toBeLessThan(lines.length - 24)
  })
})

// ══ ⑤ 接续那条路也印 ═══════════════════════════════════════════════

describe('⑤ 接续（重建）之后仍在最前面', () => {
  test('`session.history` 收齐 ⇒ `rebuild` 换掉整个记录区——**字标要回来**', () => {
    const stage = createStage()
    stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲' }] })])

    const entries: Entry[] = [
      { id: 1, kind: 'user', content: { text: '看看有什么' }, at: 0 },
      { id: 2, kind: 'assistant', content: { text: '列一下。' }, at: 1 },
    ]
    stage.feed([event('session.history', { session: 's1', entries, done: true })])

    const view = stage.shell.getView()

    expect(view.settled[0]?.kind).toBe('banner')
    expect(view.settled).toHaveLength(3) // 字标 ＋ 那两条——**重建的内容一条不少**
    expect(view.settled.filter((row) => row.kind === 'banner')).toHaveLength(1)
  })

  // ⚠️ **本条 2026-09-24 按新行为改写**（U43 · 缺陷 D28 乙的裁定）：原句是
  //    『换会话（记录区清空重来）——字标照旧在最前面』，钉的是 `settled` 里有**新种的一条字标**
  //    （`toHaveLength(1)` ＋ `settled[0].kind === 'banner'`）。裁定『换会话不重印』之后，
  //    那一条正是要它**不在**的东西——**判据没删，换成了它的反面**：
  //    ① 这一页里**一条字标都没有**；② 而**屏上仍只有一份**（开机印的那一份）。
  test('换会话（记录区清空重来）——**不种新字标**，屏上仍是开机那一份', async () => {
    const stage = createStage()
    // ⚠️ **逐帧录**（`show(views)` 而不是一帧一屏）：这一句的下半问的是「屏幕上累计印了几份」，
    //    单帧取景只看得到「这一页里有没有字标」——那正是本单要它没有的那一件
    //    （`describe('④')` 里「内联随内容滚动」那条同此：时机类的话只在帧序里现形）
    const views: ShellView[] = [stage.shell.getView()]
    stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲' }] })])
    views.push(stage.shell.getView())
    stage.feed([event('session.state', { active: 's2', sessions: [{ archived: false, id: 's2', at: 0, title: '乙' }] })])
    views.push(stage.shell.getView())

    const view = stage.shell.getView()

    // 这一页**清空重来**（内容由随后读回来的历史铺），而**字标不在它上面**
    expect(view.settled).toHaveLength(0)
    expect(view.page).toBeGreaterThan(0) // 确实另开了一页（防空转）

    // 屏上仍是**一份**：开机印的那一份
    const frame = await show(views, { columns: 100, rows: 40 })
    expect(frame.screen.lines.filter((line) => line === WORDMARK_ON_SCREEN[0])).toHaveLength(1)
  })
})

// ══ ⑥ 配色 ═════════════════════════════════════════════════════════

describe('⑥ 配色', () => {
  const colorsOf = (frame: Frame, from: number, to: number): readonly (string | null)[] => {
    const row = artRow(frame)

    return [
      ...new Set(
        frame
          .cellsOf(row)
          .slice(from, to)
          .filter((cell) => cell.text.trim() !== '')
          .map((cell) => cell.fg),
      ),
    ]
  }

  test('**`MAGIC` 品牌雾青 `#38D2E0` · 主文字 `#EEF2F7`**', async () => {
    const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })
    const frame = await frameAt(100)
    const secondRow = artRow(frame) + 1

    expect(colorsOf(frame, 2, 30)).toEqual([theme.accent.brand!.toLowerCase()])
    const summaryCells = frame.cellsOf(secondRow).slice(32).filter((c) => c.text.trim() !== '')
    expect(summaryCells.some((c) => c.fg === theme.text.primary!.toLowerCase())).toBe(true)
  })

  test('**不强制铺底色**——字标每一格的背景都是终端自己的', async () => {
    const frame = await frameAt(100)
    const row = artRow(frame)

    expect(frame.cellsOf(row).every((cell) => cell.bg === null)).toBe(true)
  })

  test('**无色终端整块用默认前景**——一个色码都不发，名字仍然完整', async () => {
    const view = createShell(createSpyTransport().transport, { magicBase: '/test/.magic' }).getView()
    const bytes = await bytesAt(view, 100, 0)

    expect(bytes).not.toMatch(/\u001b\[[0-9;]*m/)
    expect(bytes).toContain(MAGIC_WORDMARK[0])
  })

  test('两档**分得开**——有色的那串字节与无色那串不是一回事', async () => {
    const view = createShell(createSpyTransport().transport, { magicBase: '/test/.magic' }).getView()
    const colored = await bytesAt(view, 100, 3)
    const dull = await bytesAt(view, 100, 0)

    expect(colored).toMatch(/\u001b\[[0-9;]*m/)
    expect(dull).not.toMatch(/\u001b\[[0-9;]*m/)
    expect(colored).not.toBe(dull)
  })
})

// ══ ⑦ 静态 ═════════════════════════════════════════════════════════

describe('⑦ 静态', () => {
  test('wordmark 行无额外杂音且环境摘要独立在右侧', async () => {
    const frame = await frameAt(100)
    const lines = artOf(frame, 3)

    expect(lines[0]).toBe(`  ${MAGIC_WORDMARK[0]}`)
    expect(lines[1]).toContain('Magic Code')
    expect(lines[2]).toBe(`  ${MAGIC_WORDMARK[2].trimEnd()}`)
  })

  test('字标本身不加动效、不加重、不换色底', async () => {
    const frame = await frameAt(100)
    const row = artRow(frame)
    const cells = frame.cellsOf(row)

    expect(cells.every((cell) => cell.bold === false)).toBe(true)
    expect(cells.every((cell) => cell.strikethrough === false)).toBe(true)
    expect(cells.every((cell) => cell.bg === null)).toBe(true)
  })

  test('**字标是死的常量**——同一列数取几帧，一个字节都不差（没有钟、没有随机）', async () => {
    const stage = createStage()
    const first = await stage.screen({ columns: 100, rows: 40 })
    const second = await stage.screen({ columns: 100, rows: 40 })

    expect(artOf(first, 3)).toEqual(artOf(second, 3))
  })
})

// ══ ⑧ 圆角半块字标不退化为 ASCII ════════════════════════════════════

describe('⑧ 圆角半块字标不切换 ASCII', () => {
  test('60 列到 200 列始终使用圆角半块字符而非 `#` ASCII', async () => {
    for (const cols of [200, 100, 60]) {
      const frame = await frameAt(cols)
      const firstLine = artOf(frame, 1)[0] ?? ''
      expect(firstLine).toContain('█')
      expect(firstLine).not.toContain('#')
    }
  })
})

// ══ ⑨ 左缩进 2 列（全宽与极窄档一致）══════════════════════════════════

describe('⑨ 左缩进 2 列——两版同一个性格', () => {
  test('字标每一行前面就是那 2 列留白', async () => {
    const frame = await frameAt(100)
    const art = artOf(frame, 3)

    expect(art.every((line) => line.startsWith(BANNER_INDENT))).toBe(true)
    expect(BANNER_INDENT).toBe('  ')
    expect(art[0]?.slice(2, 3)).toBe('█')
  })

  test('**两版的左边缘在同一列上**——96 列与 40 列画出来，字标都从第 3 列起', async () => {
    const firstInk = async (columns: number): Promise<number> => {
      const frame = await frameAt(columns)
      return frame.cellsOf(artRow(frame)).findIndex((cell) => cell.text.trim() !== '')
    }

    expect(await firstInk(96)).toBe(2)
    expect(await firstInk(40)).toBe(2)
  })
})

// ══ ⑩ 自成一块（前后各一行留白）══════════════════════════════════════

describe('⑩ 字标**自成一块**——前后各一行留白', () => {
  test('块＝前留白 ＋ 3 行字标 ＋ 后留白', async () => {
    const frame = await frameAt(100)
    const texts = headOf(frame, 6)

    expect(texts[0]?.trim()).toBe('')
    expect(texts.slice(1, 4).join('')).toContain('█')
    expect(texts[4]?.trim()).toBe('')
    expect(texts).toHaveLength(5)
  })

  test('留白**不叠**：字标之后紧接用户消息时，中间只有一行空', async () => {
    const stage = createStage()
    stage.type('第一句')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('turn.start', {}),
      event('model.delta', { channel: 'text', text: '答一' }),
      event('turn.end', { reason: 'settled' }),
    ])

    const frame = await stage.screen({ columns: 100, rows: 40 })
    const texts = headOf(frame, 7)

    expect(texts.slice(1, 4).join('')).toContain('█')
    expect(texts[4]?.trim()).toBe('')
    expect(texts[5]).toContain('❯ 第一句')
    expect(blankRuns(frame.screen)).toEqual([])
  })
})

async function bytesAt(view: ShellView, columns: number, level: 0 | 3): Promise<string> {
  const restore = chalk.level
  chalk.level = level
  try {
    return await record([h(AppView, { key: 'banner', view, columns, rows: 40 })], { columns, rows: 40 })
  } finally {
    chalk.level = restore
  }
}
