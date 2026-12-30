import { describe, expect, test } from 'bun:test'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import { wrapColumn, wrapSpansColumn } from '../src/components/column-wrap.ts'
import { PALETTE, displayWidth } from '../src/components/lines.ts'
import { LogRowView, rowLines } from '../src/components/log.ts'
import { verticalCaretMove } from '../src/store/composerSlice.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { TextEditor, composerLayout } from '../src/ui/composer/TextEditor.tsx'
import { DiffView } from '../src/ui/content/DiffView.tsx'
import { MessageList } from '../src/ui/conversation/MessageList.tsx'
import { ToolCallBlock } from '../src/ui/conversation/ToolCallBlock.tsx'
import { UserMessage } from '../src/ui/conversation/UserMessage.tsx'
import { createView, type LogRow } from '../src/view.ts'
import { createStage, plain } from './screen.ts'
import { screenOf } from './terminal.ts'

const THEME = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

function renderAnsi(node: React.ReactElement, columns: number): string {
  return renderToString(h(ThemeProvider, { theme: THEME, children: undefined }, node), { columns })
}

function renderPlain(node: React.ReactElement, columns: number): string {
  return plain(renderAnsi(node, columns))
}

async function renderVtLines(node: React.ReactElement, columns: number, rows = 12): Promise<readonly string[]> {
  const screen = await screenOf(renderAnsi(node, columns), { columns, rows })
  expect(screen.wrapped.every((wrapped) => !wrapped)).toBe(true)
  return screen.lines.filter((line) => line !== '')
}

function lineText(line: { readonly segments: readonly { readonly text: string }[] }): string {
  return line.segments.map((piece) => piece.text).join('')
}

function highlightedText(layout: ReturnType<typeof composerLayout>): string {
  return layout.rows
    .flatMap((row) => (row.spans ?? []).map((span) => row.text.slice(span.start, span.end)))
    .join('')
}

describe('column-wrap core helper (ANSI + spans + tabs)', () => {
  test('column-wraps mixed CJK and English without premature space breaks', () => {
    const wrapped = wrapColumn('这里是一段中文 veryLongEnglishIdentifier', 20)
    expect(wrapped).toEqual(['这里是一段中文 veryL', 'ongEnglishIdentifier'])
    for (const line of wrapped) {
      expect(displayWidth(line)).toBeLessThanOrEqual(20)
    }
  })

  test('preserves ANSI SGR styling across wrapped lines without counting escape bytes as columns', () => {
    const input = '\u001b[31;1m这里是一段报错 veryLongErrorMessage\u001b[0m tail'
    const wrapped = wrapColumn(input, 20)

    expect(wrapped.length).toBe(2)
    expect(wrapped[0]).toBe('\u001b[31;1m这里是一段报错 veryL\u001b[0m')
    expect(wrapped[1]).toBe('\u001b[31;1mongErrorMessage\u001b[0m tail')
    for (const line of wrapped) {
      expect(displayWidth(line)).toBeLessThanOrEqual(20)
    }
    expect(plain(wrapped.join(''))).toBe('这里是一段报错 veryLongErrorMessage tail')
  })

  test('expands tabs from initialColumn and wraps tabs accurately with ANSI present', () => {
    const wrapped = wrapColumn('\u001b[32m\tabcdefghij\u001b[0m', 10, 10, 4)
    expect(wrapped).toEqual(['\u001b[32m    abcdef\u001b[0m', '\u001b[32mghij\u001b[0m'])
    expect(wrapped.every((line) => !line.includes('\t'))).toBe(true)
    expect(wrapped.every((line) => displayWidth(line) <= 10)).toBe(true)
  })

  test('wrapSpansColumn preserves word-level emphasis across wrapped rows', () => {
    const spans = [
      { text: '中文说明 ', emphasized: false },
      { text: 'veryLongModifiedSymbol', emphasized: true },
      { text: ' end', emphasized: false },
    ]
    const rows = wrapSpansColumn(spans, 14)

    expect(rows).toEqual([
      [
        { text: '中文说明 ', emphasized: false },
        { text: 'veryL', emphasized: true },
      ],
      [{ text: 'ongModifiedSym', emphasized: true }],
      [
        { text: 'bol', emphasized: true },
        { text: ' end', emphasized: false },
      ],
    ])
    for (const row of rows) {
      expect(displayWidth(row.map((s) => s.text).join(''))).toBeLessThanOrEqual(14)
    }
  })

  test('normalizes CRLF and strips bare CR in both wrapColumn and wrapSpansColumn', () => {
    expect(wrapColumn('hello\r\nworld\r!', 10)).toEqual(['hello', 'world!'])
    expect(wrapColumn('\u001b[31mhello\r\nworld\r!\u001b[0m', 10)).toEqual([
      '\u001b[31mhello\u001b[0m',
      '\u001b[31mworld!\u001b[0m',
    ])
    expect(wrapSpansColumn([{ text: 'hello\r\nworld\r!', emphasized: true }], 10)).toEqual([
      [{ text: 'hello', emphasized: true }],
      [{ text: 'world!', emphasized: true }],
    ])
  })

  test('handles colon SGR, semicolon truecolor zero channels, compound resets, private CSI, and OSC 8 (BEL & ST)', () => {
    // Colon-separated truecolor & underline style SGR must stay intact as zero-width escapes.
    expect(wrapColumn('\u001b[38:2::255:0:0mhello world\u001b[0m', 6)).toEqual([
      '\u001b[38:2::255:0:0mhello \u001b[0m',
      '\u001b[38:2::255:0:0mworld\u001b[0m',
    ])
    expect(wrapColumn('\u001b[4:3mabcdefgh\u001b[0m', 5)).toEqual([
      '\u001b[4:3mabcde\u001b[0m',
      '\u001b[4:3mfgh\u001b[0m',
    ])
    expect(wrapSpansColumn([{ text: '\u001b[38:2::255:0:0mhello world\u001b[0m', emphasized: false }], 6)).toEqual([
      [{ text: '\u001b[38:2::255:0:0mhello \u001b[0m', emphasized: false }],
      [{ text: '\u001b[38:2::255:0:0mworld\u001b[0m', emphasized: false }],
    ])

    // Semicolon-separated truecolor/256-color with 0 RGB/index channels must NOT be mistaken for SGR 0 reset.
    expect(wrapColumn('\u001b[38;2;255;0;0mabcdefgh\u001b[0m', 5)).toEqual([
      '\u001b[38;2;255;0;0mabcde\u001b[0m',
      '\u001b[38;2;255;0;0mfgh\u001b[0m',
    ])
    expect(wrapColumn('\u001b[38;5;0mabcdefgh\u001b[0m', 5)).toEqual([
      '\u001b[38;5;0mabcde\u001b[0m',
      '\u001b[38;5;0mfgh\u001b[0m',
    ])

    // Compound SGR resets (`31;0m`, `1;0;32m`, `00m`) clear prior styles without stale replay.
    expect(wrapColumn('\u001b[31mabc\u001b[31;0mdefghijklmnop', 6)).toEqual([
      '\u001b[31mabc\u001b[31;0mdef',
      'ghijkl',
      'mnop',
    ])
    expect(wrapColumn('\u001b[1;0;32mabcdefgh\u001b[00mijk', 5)).toEqual([
      '\u001b[1;0;32mabcde\u001b[0m',
      '\u001b[32mfgh\u001b[00mij',
      'k',
    ])

    // Private CSI ending in `m` (e.g. modifyOtherKeys `\u001b[>4;2m`) is not treated as SGR styling.
    expect(wrapColumn('\u001b[>4;2mabcdefgh', 5)).toEqual([
      '\u001b[>4;2mabcde',
      'fgh',
    ])

    // OSC 8 hyperlinks with both BEL and ST terminators close and reopen cleanly across wrapped lines.
    expect(wrapColumn('\u001b]8;;https://example.com\u0007clickhere\u001b]8;;\u0007', 5)).toEqual([
      '\u001b]8;;https://example.com\u0007click\u001b]8;;\u0007',
      '\u001b]8;;https://example.com\u0007here\u001b]8;;\u0007',
    ])
    expect(wrapColumn('\u001b]8;;https://example.com\u001b\\clickhere\u001b]8;;\u001b\\', 5)).toEqual([
      '\u001b]8;;https://example.com\u001b\\click\u001b]8;;\u001b\\',
      '\u001b]8;;https://example.com\u001b\\here\u001b]8;;\u001b\\',
    ])
  })
})

describe('composer column wrap, caret geometry, refSpansOf, tabs & ZWJ', () => {
  test('fills full line width for mixed CJK + English without premature space wrap', () => {
    // columns=24 -> content width = 22: `❯ `(2) + `这里是一段中文`(14) + ` `(1) + `veryL`(5) = 22
    const draft = '这里是一段中文 veryLongEnglishToken'
    const layout = composerLayout(draft, draft.length, 24)

    expect(layout.rows.map((row) => row.prefix + row.text)).toEqual([
      '❯ 这里是一段中文 veryL',
      'ongEnglishToken',
    ])
    expect(layout.caretRow).toBe(1)
    expect(layout.caretCol).toBe(15)

    // Rendered through Ink, no secondary wrap occurs and the exact pre-wrapped rows appear.
    const rendered = renderPlain(
      <TextEditor draft={draft} caret={draft.length} tone="idle" columns={24} />,
      24,
    )
    expect(rendered.split('\n')).toEqual([' ❯ 这里是一段中文 veryL', ' ongEnglishToken'])
  })

  test('exact caret positioning across wrapped lines including exact boundary and CJK overflow', async () => {
    const draft = '这里是一段中文 veryLongEnglishToken'
    // Before 'v' (index 8): col = 2 + 14 + 1 = 17 on row 0
    expect(composerLayout(draft, 8, 24)).toMatchObject({ caretRow: 0, caretCol: 17 })
    // End of row 0 after 'L' (index 13): col = 22 on row 0
    expect(composerLayout(draft, 13, 24)).toMatchObject({ caretRow: 0, caretCol: 22 })
    // First char of row 1 after 'o' (index 14): col = 1 on row 1
    expect(composerLayout(draft, 14, 24)).toMatchObject({ caretRow: 1, caretCol: 1 })
    // End of row 1 (index 28): col = 15 on row 1
    expect(composerLayout(draft, draft.length, 24)).toMatchObject({ caretRow: 1, caretCol: 15 })

    // Wide CJK glyph pushed to next row when only 1 column remains on row 0:
    // `❯ `(2) + `这里是一段中文`(14) + ` `(1) + `1234`(4) = 21 cols -> `中`(2) wraps to row 1.
    const cjkOverflow = '这里是一段中文 1234中文'
    const atBeforeCjk = composerLayout(cjkOverflow, 12, 24)
    expect(atBeforeCjk.rows.map((r) => r.prefix + r.text)).toEqual([
      '❯ 这里是一段中文 1234',
      '中文',
    ])
    expect(atBeforeCjk).toMatchObject({ caretRow: 0, caretCol: 21 })
    expect(composerLayout(cjkOverflow, 13, 24)).toMatchObject({ caretRow: 1, caretCol: 2 })
    expect(composerLayout(cjkOverflow, 14, 24)).toMatchObject({ caretRow: 1, caretCol: 4 })

    // Verify true terminal cursor coordinates through Ink + VT model.
    const stage = createStage()
    stage.type(draft)
    const endFrame = await stage.screen({ columns: 24, rows: 14 })
    const row1 = endFrame.rowOf('ongEnglishToken')
    expect(endFrame.screen.cursor).toEqual({ x: 1 + 15, y: row1 })

    for (let i = 0; i < 14; i += 1) stage.press({ kind: 'left' })
    const afterOFrame = await stage.screen({ columns: 24, rows: 14 })
    expect(afterOFrame.screen.cursor).toEqual({ x: 1 + 1, y: row1 })

    stage.press({ kind: 'left' })
    const endRow0Frame = await stage.screen({ columns: 24, rows: 14 })
    expect(endRow0Frame.screen.cursor).toEqual({ x: 1 + 22, y: row1 - 1 })

    // Vertical caret navigation aligns cleanly across column-wrapped rows.
    const movedUp = verticalCaretMove(draft, [], draft.length, 24, -1, null)
    expect(movedUp).not.toBeNull()
    expect(composerLayout(draft, movedUp!.caret, 24).caretRow).toBe(0)
  })

  test('refSpansOf splits inline refs across column-wrapped lines, including with tabs and NFD', () => {
    // Mixed CJK + space + path: column wrap splits the ref across rows instead of pushing it whole.
    const draft = `${'字'.repeat(15)} @src/login.ts`
    const layout = composerLayout(draft, draft.length, 40, Number.POSITIVE_INFINITY, [
      { start: 16, end: 29 },
    ])

    expect(layout.rows.map((row) => row.prefix + row.text)).toEqual([
      `❯ ${'字'.repeat(15)} @src/`,
      'login.ts',
    ])
    expect(layout.rows[0]?.spans).toEqual([{ start: 16, end: 21 }])
    expect(layout.rows[1]?.spans).toEqual([{ start: 0, end: 8 }])
    expect(highlightedText(layout)).toBe('@src/login.ts')

    // Ref preceded by NFD combining character, ZWJ emoji, and tab, wrapped across multiple rows.
    const nfd = 'e\u0301'
    const zwj = '👩‍💻'
    const marker = '@packages/tui/src/ui/composer/TextEditor.tsx'
    const prefixText = `${nfd}${zwj}\t`
    const complex = `${prefixText}${marker} 尾`
    const complexLayout = composerLayout(complex, complex.length, 26, Number.POSITIVE_INFINITY, [
      { start: prefixText.length, end: prefixText.length + marker.length },
    ])

    expect(complexLayout.rows.length).toBeGreaterThan(2)
    expect(highlightedText(complexLayout)).toBe(marker)
    for (const row of complexLayout.rows) {
      for (const span of row.spans ?? []) {
        expect(span.start).toBeGreaterThanOrEqual(0)
        expect(span.end).toBeLessThanOrEqual(row.text.length)
      }
    }

    // Multiline draft where both line 0 and line 1 wrap and line 1 carries a wrapped ref.
    const line0 = '第一行中文 veryLongPrefixWord'
    const line1Prefix = '第二行 '
    const line1Ref = '@src/components/column-wrap.ts'
    const multiline = `${line0}\n${line1Prefix}${line1Ref}`
    const refStart = line0.length + 1 + line1Prefix.length
    const multiLayout = composerLayout(multiline, multiline.length, 24, Number.POSITIVE_INFINITY, [
      { start: refStart, end: refStart + line1Ref.length },
    ])
    expect(highlightedText(multiLayout)).toBe(line1Ref)
    expect(multiLayout.caretRow).toBe(multiLayout.rows.length - 1)
    expect(multiLayout.caretCol).toBe(displayWidth(multiLayout.rows.at(-1)?.text ?? ''))
  })

  test('tabs across wrap boundaries and ZWJ emojis stay aligned with caret geometry', () => {
    // Tab on wrapped second line uses physical-line column stops consistently for wrap and caret.
    // columns=16 -> width=14; `❯ 123456789012` fills 14 cols; `ab` is physical cols 14..15;
    // `\t` at col 16 expands to 8 spaces -> row 1 is `ab        X` (11 cols).
    const wrappedTabDraft = '123456789012ab\tX'
    const wrappedTab = composerLayout(wrappedTabDraft, wrappedTabDraft.length, 16)
    expect(wrappedTab.rows.map((r) => r.prefix + r.text)).toEqual([
      '❯ 123456789012',
      'ab        X',
    ])
    expect(wrappedTab.caretRow).toBe(1)
    expect(wrappedTab.caretCol).toBe(11)

    // Tab split right across the wrap boundary (col 12 -> 4 spaces -> 2 on row 0, 2 on row 1).
    const splitTabDraft = '1234567890\tY'
    const splitTab = composerLayout(splitTabDraft, 11, 16)
    expect(splitTab.rows.map((r) => r.prefix + r.text)).toEqual(['❯ 1234567890  ', '  Y'])
    expect(splitTab.caretRow).toBe(1)
    expect(splitTab.caretCol).toBe(2)
    expect(composerLayout(splitTabDraft, splitTabDraft.length, 16)).toMatchObject({
      caretRow: 1,
      caretCol: 3,
    })

    // ZWJ family emoji + NFD combining accent + CJK + English wrapped cleanly.
    const family = '👨‍👩‍👧‍👦'
    const mixedEmoji = `${family}e\u0301 中文 veryLongWord`
    const emojiLayout = composerLayout(mixedEmoji, mixedEmoji.length, 16)
    // width=14: `❯ `(2) + family(2) + `é`(1) + ` `(1) + `中文`(4) + ` `(1) + `ver`(3) = 14
    expect(emojiLayout.rows.map((r) => r.prefix + r.text)).toEqual([
      `❯ ${family}é 中文 ver`,
      'yLongWord',
    ])
    expect(emojiLayout.caretRow).toBe(1)
    expect(emojiLayout.caretCol).toBe(9)
    // Caret right after `e\u0301` -> `❯ `(2) + family(2) + `é`(1) = 5
    expect(composerLayout(mixedEmoji, family.length + 2, 16)).toMatchObject({
      caretRow: 0,
      caretCol: 5,
    })
  })
})

describe('log.ts command output & diff line column wrapping', () => {
  test('long mixed CJK+English tool command output column-wraps to viewport width with hanging indent', () => {
    const output = '这里是一段很长的命令输出 veryLongCommandOutputToken tail'
    const row: LogRow = {
      kind: 'tool',
      key: 'tool:1',
      call: 1,
      name: 'exec',
      argsText: '',
      args: { command: 'echo test' },
      state: 'ok',
      elapsedMs: 12,
      startedAt: 0,
      output: [output],
    }

    const lines = rowLines(row, { columns: 32, expanded: true, spaced: false })
    const outLines = lines.filter((line) => line.key.startsWith('r:out:0:'))

    // 4-space RESULT_INDENT + 28 content cols = 32 cols:
    // `这里是一段很长的命令输出`(24) + ` `(1) + `ver`(3) = 28 cols on row 0
    expect(outLines.map(lineText)).toEqual([
      '    这里是一段很长的命令输出 ver',
      '    yLongCommandOutputToken tail',
    ])
    for (const line of outLines) {
      expect(displayWidth(lineText(line))).toBeLessThanOrEqual(32)
      expect(line.segments.every((segment) => segment.color === PALETTE.dim)).toBe(true)
    }

    // Rendered through LogRowView + Ink, no Ink word-wrap fallback occurs.
    const rendered = renderPlain(
      <LogRowView row={row} columns={32} expanded spaced={false} />,
      32,
    )
    expect(rendered).toContain('    这里是一段很长的命令输出 ver')
    expect(rendered).toContain('    yLongCommandOutputToken tail')
  })

  test('command output with ANSI escape sequences preserves colors and never tints hanging indent', () => {
    const ansiLine = '\u001b[31m中文报错 veryLongErrorIdentifier\u001b[0m ok'
    const row: LogRow = {
      kind: 'tool',
      key: 'tool:ansi',
      call: 2,
      name: 'exec',
      argsText: '',
      args: { command: 'check' },
      state: 'ok',
      elapsedMs: 5,
      startedAt: 0,
      output: [ansiLine],
    }

    const lines = rowLines(row, { columns: 22, expanded: true, spaced: false })
    const outLines = lines.filter((line) => line.key.startsWith('r:out:0:'))

    // 4 indent + 18 content cols: `中文报错`(8) + ` `(1) + `veryLongE`(9) = 18
    expect(outLines.length).toBe(2)
    expect(outLines[0]?.segments[0]?.text).toBe('    ')
    expect(outLines[0]?.segments[1]?.text).toBe('\u001b[31m中文报错 veryLongE\u001b[0m')
    expect(outLines[1]?.segments[0]?.text).toBe('    ')
    expect(outLines[1]?.segments[1]?.text).toBe('\u001b[31mrrorIdentifier\u001b[0m ok')
    for (const line of outLines) {
      expect(displayWidth(lineText(line))).toBeLessThanOrEqual(22)
    }
  })

  test('edit diff and unified diff lines column-wrap to viewport width while preserving diff colors', () => {
    const oldLine = '这里是一段旧中文注释 veryLongOriginalIdentifierName'
    const newLine = '这里是一段新中文注释 veryLongReplacementIdentifierNameTail'
    const editRow: LogRow = {
      kind: 'tool',
      key: 'tool:edit',
      call: 3,
      name: 'edit',
      argsText: '',
      args: { path: 'src/demo.ts', old: oldLine, new: newLine },
      state: 'ok',
      elapsedMs: 10,
      startedAt: 0,
      output: ['ok'],
    }

    const lines = rowLines(editRow, { columns: 32, expanded: false, spaced: false })
    const delLines = lines.filter((line) => line.key.startsWith('r:d:0:'))
    const addLines = lines.filter((line) => line.key.startsWith('r:d:1:'))

    // 4-space indent + 28 content cols: `-`(1) + `这里是一段旧中文注释`(20) + ` `(1) + `veryLo`(6) = 28
    expect(delLines.map(lineText)).toEqual([
      '    -这里是一段旧中文注释 veryLo',
      '    ngOriginalIdentifierName',
    ])
    expect(addLines.map(lineText)).toEqual([
      '    +这里是一段新中文注释 veryLo',
      '    ngReplacementIdentifierNameT',
      '    ail',
    ])
    for (const line of delLines) {
      expect(displayWidth(lineText(line))).toBeLessThanOrEqual(32)
      expect(line.segments.every((segment) => segment.color === PALETTE.danger)).toBe(true)
    }
    for (const line of addLines) {
      expect(displayWidth(lineText(line))).toBeLessThanOrEqual(32)
      expect(line.segments.every((segment) => segment.color === PALETTE.ok)).toBe(true)
    }

    // Re-evaluating at a wider viewport width re-wraps cleanly (cache includes columns).
    const wideLines = rowLines(editRow, { columns: 80, expanded: false, spaced: false })
    expect(wideLines.filter((line) => line.key.startsWith('r:d:0:')).map(lineText)).toEqual([
      `    -${oldLine}`,
    ])

    // Unified diff from exec output also column-wraps with colors preserved.
    const unifiedRow: LogRow = {
      kind: 'tool',
      key: 'tool:gitdiff',
      call: 4,
      name: 'exec',
      argsText: '',
      args: { command: 'git diff' },
      state: 'ok',
      elapsedMs: 15,
      startedAt: 0,
      output: ['@@ -1,1 +1,1 @@', `-${oldLine}`, `+${newLine}`],
    }
    const unifiedLines = rowLines(unifiedRow, { columns: 32, expanded: true, spaced: false })
    const uAddLines = unifiedLines.filter((line) => line.key.startsWith('r:d:2:'))
    expect(uAddLines.map(lineText)).toEqual([
      '    +这里是一段新中文注释 veryLo',
      '    ngReplacementIdentifierNameT',
      '    ail',
    ])
    expect(uAddLines.every((line) => line.segments.every((s) => s.color === PALETTE.ok))).toBe(true)

    // Folded diff summary line wraps cleanly when columns are narrow.
    const manyOld = Array.from({ length: 20 }, (_, i) => `old ${i}`).join('\n')
    const manyNew = Array.from({ length: 20 }, (_, i) => `new ${i}`).join('\n')
    const foldedRow: LogRow = {
      kind: 'tool',
      key: 'tool:edit-fold',
      call: 6,
      name: 'edit',
      argsText: '',
      args: { path: 'src/long.ts', old: manyOld, new: manyNew },
      state: 'ok',
      elapsedMs: 10,
      startedAt: 0,
      output: ['ok'],
    }
    const foldedNotice = rowLines(foldedRow, { columns: 24, expanded: false, spaced: false })
      .filter((line) => line.key.startsWith('r:dfold:'))
    expect(foldedNotice.length).toBeGreaterThan(1)
    for (const line of foldedNotice) {
      expect(displayWidth(lineText(line))).toBeLessThanOrEqual(24)
      expect(line.segments.every((s) => s.color === PALETTE.faint)).toBe(true)
    }
  })
})

describe('main conversation components column wrap (UserMessage, Output, ToolCallBlock, DiffView)', () => {
  test('UserMessage column-wraps mixed CJK+English without premature space break', () => {
    // columns=24 -> contentWidth = 20: `这里是一段中文`(14) + ` `(1) + `veryL`(5) = 20
    const rendered = renderPlain(
      <UserMessage text="这里是一段中文 veryLongEnglishWord" columns={24} />,
      24,
    )
    expect(rendered.split('\n')).toEqual([
      ' ❯ 这里是一段中文 veryL',
      '   ongEnglishWord',
    ])
  })

  test('MessageList output rows and expanded ToolCallBlock output column-wrap without word-wrap gaps', () => {
    const outputRow: LogRow = {
      kind: 'output',
      key: 'out:1',
      lines: ['这里是一段命令输出 veryLongOutputWord'],
    }
    const view = { ...createView(), rows: [outputRow] }
    const msgRendered = renderPlain(<MessageList view={view} columns={26} />, 26)
    // paddingLeft=2 -> contentWidth = 24: `这里是一段命令输出`(18) + ` `(1) + `veryL`(5) = 24
    expect(msgRendered.split('\n')).toEqual([
      '  这里是一段命令输出 veryL',
      '  ongOutputWord',
    ])

    const toolRow: LogRow = {
      kind: 'tool',
      key: 'tool:exp',
      call: 5,
      name: 'exec',
      argsText: '',
      args: { command: 'echo' },
      state: 'ok',
      elapsedMs: 1,
      startedAt: 0,
      output: ['这里是一段工具输出 veryLongToolOutputWord'],
    }
    // outer paddingLeft=2 + inner paddingLeft=5 = 7 -> contentWidth = 24 at columns=31
    const toolRendered = renderPlain(<ToolCallBlock row={toolRow} columns={31} expanded />, 31)
    expect(toolRendered).toContain('       这里是一段工具输出 veryL')
    expect(toolRendered).toContain('       ongToolOutputWord')
  })

  test('DiffView column-wraps long mixed CJK+English diff lines and aligns continuation gutter', () => {
    // columns=30, indent=4 -> rowWidth=26; no line numbers -> gutter `+ ` (2) -> textWidth=24
    // `这里是一段新注释`(16) + ` `(1) + `veryLon`(7) = 24
    const rendered = renderPlain(
      <DiffView
        oldText="这里是一段旧注释 veryLongOldToken"
        newText="这里是一段新注释 veryLongNewToken"
        indent={4}
        columns={30}
      />,
      30,
    )
    expect(rendered).toContain('    - 这里是一段旧注释 veryLon')
    expect(rendered).toContain('      gOldToken')
    expect(rendered).toContain('    + 这里是一段新注释 veryLon')
    expect(rendered).toContain('      gNewToken')

    // Unified diff with line numbers aligns continuation rows beneath the numbered gutter
    // and handles empty added lines cleanly.
    const numbered = renderPlain(
      <DiffView
        unified={[
          '@@ -10,2 +10,3 @@',
          '-旧内容 veryLongDeletedToken',
          '+新内容 veryLongInsertedToken',
          '+',
          ' 保留行',
        ].join('\n')}
        indent={2}
        columns={26}
      />,
      26,
    )
    // columns=26, indent=2 -> rowWidth=24; lineNoWidth=2 -> gutter `10 + ` (5) -> textWidth=19
    // `新内容`(6) + ` `(1) + `veryLongInse`(12) = 19
    expect(numbered).toContain('  10 + 新内容 veryLongInse')
    expect(numbered).toContain('       rtedToken')
    expect(numbered).toContain('  11 +')
  })

  test('UserMessage and DiffView handle CRLF and narrow widths cleanly on VT without prefix wipe or secondary wrap', async () => {
    const crlfUser = await renderVtLines(<UserMessage text={'hello\r\nworld'} columns={20} />, 20)
    expect(crlfUser).toEqual([' ❯ hello', '   world'])

    const crlfDiff = await renderVtLines(
      <DiffView oldText={'hello world\r\nsecond'} newText={'hello there\r\nsecond'} indent={2} columns={24} />,
      24,
    )
    expect(crlfDiff).toEqual(['  - hello world', '  + hello there', '    second'])

    // Narrow UserMessage (columns=10 -> contentWidth=6) wraps cleanly in 2 rows without Ink re-wrap.
    const narrowUser = await renderVtLines(<UserMessage text="abcdefghij" columns={10} />, 10)
    expect(narrowUser).toEqual([' ❯ abcdef', '   ghij'])

    // Narrow DiffView (columns=10, indent=4 -> rowWidth=6, textWidth=4) never overflows 10 cols.
    const narrowDiff = await renderVtLines(
      <DiffView oldText="abcdefghij" newText="abcdefghik" indent={4} columns={10} />,
      10,
    )
    expect(narrowDiff.every((line) => displayWidth(line) <= 10)).toBe(true)
    expect(narrowDiff[0]).toBe('    - abcd')
    expect(narrowDiff[1]).toBe('      efgh')
    expect(narrowDiff[2]).toBe('      ij')

    // Source tabs in DiffView align to column 0 regardless of line-number digit width.
    const tabbedDiff = renderPlain(
      <DiffView
        unified={['@@ -100,1 +100,1 @@', '-\told', '+\tnew'].join('\n')}
        indent={2}
        columns={30}
      />,
      30,
    )
    expect(tabbedDiff).toContain('  100 -         old')
    expect(tabbedDiff).toContain('  100 +         new')
  })
})
