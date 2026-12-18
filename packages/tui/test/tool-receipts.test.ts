/**
 * 规格即测试 · **一个字形只答一件事**（U112 · 2026-10-01 用户两条裁定）。
 *
 * ① **状态位挪到身份记号右边**——`▸ ● exec(…)` / `▸ ✓ read(…)` / `▸ × exec(…)`。
 *    由头（用户原话）：一列工具行是**沿左边缘竖着扫**的，状态挂右端**扫不动**、
 *    且那个位置**随参数长短左右飘**。
 *
 * ② **`·` 只做分隔符**——它原先兼着「回执行的身份记号」这一职，**一个字形答两件事**，
 *    违反这一套的第一条规矩。拆法：**回执不给记号**，靠**缩进一级 ＋ 弱色**与助手正文分开；
 *    **收拢的工具组同理**（`●` 在这一套里只有一个语义位：进行中）。
 *
 * 这一支量的是**屏**（真链路真终端）——与 `motion.test.ts` 同一套取景。
 */

import { describe, expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import { createElement as h } from 'react'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme, SYMBOLS } from '../src/theme/tokens.ts'
import { ToolGroupBlock } from '../src/ui/conversation/ToolCallBlock.tsx'
import { event } from './events.ts'
import { createStage, plain } from './screen.ts'

const SCREEN = { columns: 100, rows: 40 } as const
const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

function renderGroup(names: readonly string[]): string {
  const ui = render(h(ThemeProvider, { mode: 'dark', children: h(ToolGroupBlock, { names }) }))
  try {
    return plain(ui.lastFrame() ?? '')
  } finally {
    ui.unmount()
  }
}

describe('工具行 · ● + 语义色与 ⎿ 子行', () => {
  test('成：`● read(a.txt)`——语义绿 `●`', async () => {
    const stage = createStage()
    stage.feed([
      event('tool.call', { name: 'read', args: { path: 'a.txt' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: true, output: { text: '一行' } }, { id: 72 }),
    ])

    const frame = await stage.screen(SCREEN)
    const row = frame.rowOf('● read(a.txt)')
    const cells = frame.cellsOf(row)

    expect(cells[2]).toMatchObject({ text: SYMBOLS.dot, fg: theme.semantic.ok!.toLowerCase() })
    expect(cells.at(-1)?.text).toBe(')')
    expect(frame.textAt(row).trimEnd()).toBe('  ● read(a.txt)')
  })

  test('败：`● exec(make test)`——语义红 `●` + ⎿ 失败摘要', async () => {
    const stage = createStage()
    stage.feed([
      event('tool.call', { name: 'exec', args: { command: 'make test' } }, { id: 71 }),
      event('tool.result', { call: 71, ok: false, output: { text: '没有这个目标' } }, { id: 72 }),
    ])

    const frame = await stage.screen(SCREEN)
    const row = frame.rowOf('● exec(make test)')

    expect(frame.cellsOf(row)[2]).toMatchObject({ text: SYMBOLS.dot, fg: theme.semantic.danger!.toLowerCase() })
    expect(frame.has('⎿  没有这个目标')).toBe(true)
  })
})

describe('换模型走 Toast 与工具组收拢零 `·`', () => {
  test('换模型反馈走底部 Toast（不污染对话记录流，且无 `·`）', async () => {
    const stage = createStage()
    stage.feed([event('model.switched', { choice: 'cantrip', ok: true, model: 'MiniMax-M2', provider: 'minimax' })])

    const frame = await stage.screen(SCREEN)
    expect(frame.has('Switched model tier to Cantrip')).toBe(true)
    expect(frame.record.some((line) => line.text.includes('Switched model'))).toBe(false)
    expect(frame.screen.lines.some((line) => line.includes('·'))).toBe(false)
  })

  test('收拢的工具组使用逗号分隔，不含 `·`', () => {
    const text = renderGroup(['ls', 'read'])

    expect(text).toContain('2 tool calls  (ls, read)')
    expect(text).not.toContain('·')
  })
})
