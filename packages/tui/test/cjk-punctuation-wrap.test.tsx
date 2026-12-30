import { describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import { createElement as h } from 'react'
import { renderToString } from 'ink'
import stringWidth from 'string-width'
import { MARKS } from '../src/boards/conversation/marks.ts'
import { screenLayout, screenOpened } from '../src/boards/conversation/transcript.ts'
import {
  charWidth,
  displayWidth,
  expandTabs,
  inkWidthBudget,
  truncate,
  truncateStyled,
  wrap,
  wrapStyled,
} from '../src/components/lines.ts'
import { LogRowView, rowLines } from '../src/components/log.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { MAGIC_WORDMARK, SYMBOLS } from '../src/theme/tokens.ts'
import { clip, inkWidth } from '../src/ui/composer/TextEditor.tsx'
import { DiffView } from '../src/ui/content/DiffView.tsx'
import { MarkdownView } from '../src/ui/content/MarkdownView.tsx'
import { MermaidView } from '../src/ui/content/MermaidView.tsx'
import { AssistantMessage } from '../src/ui/conversation/AssistantMessage.tsx'
import { ThinkingBlock } from '../src/ui/conversation/ThinkingBlock.tsx'
import { ToolCallBlock } from '../src/ui/conversation/ToolCallBlock.tsx'
import { UserMessage } from '../src/ui/conversation/UserMessage.tsx'
import { renderTranscriptScreenAnsi } from '../src/ui/reader/TranscriptScreen.tsx'
import type { LogRow } from '../src/view.ts'
import { plain } from './screen.ts'

const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const STRIP_ANSI_KEEP_SPACES_RE =
  /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)|[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g

/** 严格模拟按东亚模糊宽（EAW=A 占 2 列）渲染的 CJK 终端宽度。 */
const cjkTerminalWidth = (text: string): number => stringWidth(text, { ambiguousIsNarrow: false })

function renderNoColor(node: React.ReactElement, columns: number): readonly string[] {
  const rendered = renderToString(
    h(ThemeProvider, { mode: 'no-color', children: node }),
    { columns },
  )
  return plain(rendered).split('\n')
}

/**
 * 深色主题真彩渲染并保留行尾带背景色的填充空格：
 * 若背景 `<Box width={columns}>` 未扣除 CJK 模糊标点增量，行尾带底色空格会把
 * CJK 终端的真实渲染列数推过屏宽，必须在不裁尾空白的前提下验证。
 */
function renderDarkRawLines(node: React.ReactElement, columns: number): readonly string[] {
  const previousLevel = chalk.level
  chalk.level = 3
  try {
    const rendered = renderToString(
      h(ThemeProvider, { mode: 'dark', children: node }),
      { columns },
    )
    return rendered.replace(STRIP_ANSI_KEEP_SPACES_RE, '').split('\n')
  } finally {
    chalk.level = previousLevel
  }
}

describe('CJK 东亚模糊标点宽度标尺与 UI 符号隔离', () => {
  test('中文引号、省略号与破折号按 2 列计，且 charWidth 与 displayWidth 口径一致', () => {
    const widePunctuation = [
      '\u201c', // “
      '\u201d', // ”
      '\u2018', // ‘
      '\u2019', // ’
      '\u2026', // …
      '\u2025', // ‥
      '\u2014', // —
      '\u2013', // –
      '\u2015', // ―
      '\u203b', // ※
    ]

    for (const ch of widePunctuation) {
      expect(stringWidth(ch)).toBe(1)
      expect(cjkTerminalWidth(ch)).toBe(2)
      expect(charWidth(ch)).toBe(2)
      expect(displayWidth(ch)).toBe(2)
    }

    // 带组合音标的标点同样按 2 列计
    expect(charWidth('“\u0301')).toBe(2)
    expect(displayWidth('“\u0301')).toBe(2)

    // ANSI SGR（含冒号分隔参数与波浪下划线）及 OSC 8（BEL / ESC\ / C1 ST）序列不计入可见宽度
    expect(displayWidth('\u001b[31m“中文”——测试…\u001b[39m')).toBe(18)
    expect(displayWidth('\u001b[38:2::255:0:0m“你好”\u001b[0m')).toBe(8)
    expect(displayWidth('\u001b[4:3m“测试”\u001b[4:0m')).toBe(8)
    expect(displayWidth('\u001b]8;;https://example.com/a—b\u0007链接\u001b]8;;\u0007')).toBe(4)
    expect(displayWidth('\u001b]8;;https://example.com\u009c“链”\u001b]8;;\u009c')).toBe(6)
  })

  test('MARKS、SYMBOLS、框线、块字符、项目符号与数学/希腊符号保持 1 列，不被误放大', () => {
    for (const mark of Object.values(MARKS)) {
      expect(charWidth(mark)).toBe(1)
      expect(displayWidth(mark)).toBe(1)
    }

    const symbolGlyphs = [
      SYMBOLS.cursor,
      SYMBOLS.dot,
      SYMBOLS.idle,
      SYMBOLS.tree,
      SYMBOLS.thinking,
      SYMBOLS.attention,
      SYMBOLS.ok,
      SYMBOLS.fail,
      SYMBOLS.warn,
      SYMBOLS.hairline,
      SYMBOLS.quote,
      SYMBOLS.branch,
      SYMBOLS.stageSep,
      SYMBOLS.arrowLeft,
      SYMBOLS.arrowUp,
      SYMBOLS.arrowDown,
      ...SYMBOLS.spinnerFrames,
      ...SYMBOLS.dotsFrames,
    ]
    for (const glyph of symbolGlyphs) {
      expect(charWidth(glyph)).toBe(1)
      expect(displayWidth(glyph)).toBe(1)
    }

    const boxAndChrome = '─│┌┐└┘├┤┬┴┼╭╮╰╯═║⎿●○▸❯•·±−×÷≤≥≠∞αβπ'
    for (const { segment } of GRAPHEMES.segment(boxAndChrome)) {
      expect(charWidth(segment)).toBe(1)
    }
    expect(displayWidth(boxAndChrome)).toBe([...boxAndChrome].length)

    // 品牌字标块字符保持 28 列原宽
    for (const line of MAGIC_WORDMARK) {
      expect(displayWidth(line)).toBe(28)
    }
  })

  test('混合中文、模糊标点、UI 记号与组合 emoji 时 displayWidth 恒等于逐字素 charWidth 之和', () => {
    const samples = [
      '“你好”与‘世界’——以及……',
      '● “配置” ▸ 路径 — 完成…',
      '👩‍💻“代码”🇨🇳👍🏽e\u0301',
      '─│┌┐└┘⎿●○▸❯·“测试”',
    ]

    for (const sample of samples) {
      const sum = Array.from(GRAPHEMES.segment(sample), ({ segment }) => charWidth(segment)).reduce(
        (acc, w) => acc + w,
        0,
      )
      expect(displayWidth(sample)).toBe(sum)
      expect(displayWidth(sample)).toBeGreaterThanOrEqual(stringWidth(sample))
    }
  })
})

describe('wrap / truncate / expandTabs / wrapStyled 在 CJK 模糊标点下的自洽性', () => {
  test('wrap 折行含中文双引号、单引号、破折号与省略号的正文，双口径均不溢出', () => {
    const prose =
      '中文正文测试：这里包含“左双引号和右双引号”、‘单引号’、破折号——说明以及省略号……用来检验每一行在宽屏和窄屏下都不会溢出终端边界。'

    for (const width of [20, 32, 40, 60, 80]) {
      const lines = wrap(prose, width)
      expect(lines.length).toBeGreaterThan(1)
      expect(lines.join('')).toBe(prose)

      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(width)
        expect(stringWidth(line)).toBeLessThanOrEqual(width)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  test('wrap 支持首行与续行不同预算（悬挂缩进），且不把单字素拆坏', () => {
    const text = '  “首行包含中文引号和破折号——测试续行宽度扣减是否严格受控”……结尾'
    const lines = wrap(text, 24, 22)

    expect(lines.length).toBeGreaterThan(1)
    expect(displayWidth(lines[0]!)).toBeLessThanOrEqual(24)
    expect(cjkTerminalWidth(lines[0]!)).toBeLessThanOrEqual(24)
    for (const rest of lines.slice(1)) {
      expect(displayWidth(rest)).toBeLessThanOrEqual(22)
      expect(cjkTerminalWidth(rest)).toBeLessThanOrEqual(22)
    }
  })

  test('wrap 在极窄宽度与组合 emoji 下稳定折行且不死循环', () => {
    expect(wrap('“你好”', 2)).toEqual(['“', '你', '好', '”'])
    expect(wrap('“你”', 1)).toEqual(['“', '你', '”'])
    expect(wrap('a“你”b', 3)).toEqual(['a“', '你', '”b'])

    const emojiMix = '👩‍💻“测试”🇨🇳—ok…'
    for (const width of [4, 6, 8]) {
      const lines = wrap(emojiMix, width)
      expect(lines.join('')).toBe(emojiMix)
      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(width)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })

  test('expandTabs 与 wrap 展开 Tab 时按 CJK 模糊标点双宽推进制表位', () => {
    // “ (2) + 中 (2) + ” (2) = 6 列 -> 下一制表位 8 列（补 2 个空格）
    expect(expandTabs('“中”\tX')).toBe('“中”  X')
    // —— (4 列) -> 下一制表位 8 列（补 4 个空格）
    expect(expandTabs('——\tX')).toBe('——    X')
    // UI 符号 ● (1 列) -> 下一制表位 8 列（补 7 个空格）
    expect(expandTabs('●\tX')).toBe('●       X')
    // 组合 emoji (2) + “ (2) + a (1) + ” (2) = 7 列 -> 补 1 个空格
    expect(expandTabs('👩‍💻“a”\tX')).toBe('👩‍💻“a” X')
    // 换行重置列号
    expect(expandTabs('“a”\n\tb')).toBe('“a”\n        b')

    const wrapped = wrap('“中”\tXYZ', 8)
    expect(wrapped).toEqual(['“中”  ', 'XYZ'])
    for (const line of wrapped) {
      expect(displayWidth(line)).toBeLessThanOrEqual(8)
      expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(8)
    }
  })

  test('truncate 计入省略号自身双宽，任意宽度下结果均不超预算', () => {
    expect(truncate('“你好”', 8)).toBe('“你好”')
    expect(truncate('“你好”世界', 8)).toBe('“你好…')
    expect(displayWidth('“你好…')).toBe(8)
    expect(cjkTerminalWidth('“你好…')).toBe(8)

    expect(truncate('abcdef', 5)).toBe('abc…')
    expect(displayWidth('abc…')).toBe(5)
    expect(truncate('abcdef', 2)).toBe('…')
    expect(truncate('abcdef', 1)).toBe('a')
    expect(truncate('“你好”', 1)).toBe('')
    expect(truncate('anything', 0)).toBe('')

    const longText = '检查“核心配置”——含单引号‘值’、省略号……与👩‍💻状态'
    for (let width = 0; width <= 30; width += 1) {
      const cut = truncate(longText, width)
      expect(displayWidth(cut)).toBeLessThanOrEqual(width)
      expect(stringWidth(cut)).toBeLessThanOrEqual(width)
      expect(cjkTerminalWidth(cut)).toBeLessThanOrEqual(width)
    }
  })

  test('TextEditor.clip 与 truncate 同源：压缩空白并按双宽省略号截断，任意宽度下不超预算', () => {
    expect(clip('abcdef', 5)).toBe('abc…')
    expect(displayWidth(clip('abcdef', 5))).toBeLessThanOrEqual(5)
    expect(inkWidth(clip('abcdef', 5))).toBeLessThanOrEqual(5)

    expect(clip('ab', 1)).toBe('a')
    expect(displayWidth(clip('ab', 1))).toBeLessThanOrEqual(1)
    expect(clip('中文', 1)).toBe('')
    expect(clip('hello\n\tworld   foo bar', 10)).toBe('hello wo…')
    expect(displayWidth(clip('hello\n\tworld   foo bar', 10))).toBeLessThanOrEqual(10)

    const samples = [
      'abcdef',
      'hello world foo bar',
      '中文\n\t“标题”——状态\t说明……',
      '👩‍💻 “检查” — 进度…',
    ]
    for (const sample of samples) {
      for (let width = 0; width <= 30; width += 1) {
        const cut = clip(sample, width)
        expect(displayWidth(cut)).toBeLessThanOrEqual(width)
        expect(inkWidth(cut)).toBeLessThanOrEqual(width)
        expect(stringWidth(cut)).toBeLessThanOrEqual(width)
        expect(cjkTerminalWidth(cut)).toBeLessThanOrEqual(width)
      }
    }
  })

  test('wrapStyled 与 truncateStyled 跨行保留样式且严格受限于预算', () => {
    const wrapped = wrapStyled(
      [
        { text: '前缀“', style: 'plain' },
        { text: '加粗中文”——说明', style: 'bold' },
        { text: '\t尾巴…', style: 'muted' },
      ],
      12,
    )
    for (const line of wrapped) {
      const joined = line.map((piece) => piece.text).join('')
      expect(displayWidth(joined)).toBeLessThanOrEqual(12)
      expect(cjkTerminalWidth(joined)).toBeLessThanOrEqual(12)
    }
    expect(wrapped.some((line) => line.some((piece) => piece.style === 'bold'))).toBe(true)

    const cut = truncateStyled(
      [
        { text: '“核心”', style: 'bold' },
        { text: '长描述文本', style: 'plain' },
      ],
      10,
      'plain',
    )
    const cutText = cut.map((piece) => piece.text).join('')
    expect(cutText).toBe('“核心”…')
    expect(displayWidth(cutText)).toBeLessThanOrEqual(10)
    expect(cjkTerminalWidth(cutText)).toBeLessThanOrEqual(10)

    // truncateStyled 展开 Tab 后按显示宽度截断，不会因 \t 算 0 列而超宽
    const tabCut = truncateStyled(
      [
        { text: '“a”\t', style: 'code' },
        { text: '长尾巴文本', style: 'plain' },
      ],
      10,
      'plain',
    )
    const tabCutText = tabCut.map((piece) => piece.text).join('')
    expect(tabCutText).not.toContain('\t')
    expect(displayWidth(tabCutText)).toBeLessThanOrEqual(10)
    expect(cjkTerminalWidth(tabCutText)).toBeLessThanOrEqual(10)
  })

  test('inkWidthBudget 仅扣减 CJK 模糊标点增量，对纯 ASCII 与 UI 符号零缩水', () => {
    expect(inkWidthBudget(80, '● status  ─ border')).toBe(80)
    expect(inkWidthBudget(80, '标题“引号”…', '说明—')).toBe(76)
  })
})

describe('TUI 正文与记录区组件渲染在 CJK 模糊标点下零溢出且保持缩进', () => {
  const chineseProse =
    '中文正文测试：这里包含“左双引号和右双引号”以及‘单引号’和“另一对引号”——还有省略号……用来填满终端宽度并验证续行缩进不贴边。'

  test('AssistantMessage / MarkdownView 预折中文正文（含段落、加粗、列表、引用与表格），每行不超宽且保持 2 列缩进', () => {
    for (const columns of [40, 60, 80]) {
      const lines = renderNoColor(h(AssistantMessage, { text: chineseProse, columns }), columns)
      expect(lines.length).toBeGreaterThan(1)
      for (const line of lines) {
        expect(line.startsWith('  ')).toBe(true)
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(columns)
      }
    }

    const richMarkdown = [
      '## 标题“核心”——总览',
      '',
      '包含 **“粗体引号”** 与 `code` 以及“普通引号”和省略号……的一段较长中文说明文本。',
      '',
      '> 引用块中的“双引号”与——破折号在窄屏下折行后仍对齐。',
      '',
      '- 列表第一项包含“中文引号”与‘单引号’以及更多汉字确保触发折行测试。',
      '',
      '| 字段 | 说明 |',
      '| --- | --- |',
      '| “配置” | 包含“引号”的表格单元说明文字 |',
    ].join('\n')

    const mdLines = renderNoColor(h(MarkdownView, { source: richMarkdown, width: 48 }), 48)
    for (const line of mdLines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(48)
      expect(stringWidth(line)).toBeLessThanOrEqual(48)
    }
    // 表格分隔线保持完整横线（不被双宽误缩水）
    expect(mdLines.some((line) => line.includes('────'))).toBe(true)
  })

  test('UserMessage 含中文引号正文按 CJK 宽度折行，每行保持 ❯ / 缩进且不溢出', () => {
    for (const columns of [40, 80]) {
      const lines = renderNoColor(h(UserMessage, { text: chineseProse, columns }), columns)
      expect(lines.length).toBeGreaterThan(1)
      expect(lines[0]?.startsWith(` ${SYMBOLS.cursor} `)).toBe(true)
      for (const rest of lines.slice(1)) {
        expect(rest.startsWith('   ')).toBe(true)
      }
      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(columns)
      }
    }
  })

  test('ThinkingBlock 展开态含中文引号与破折号时预折行且保持 │ 缩进', () => {
    const row: Extract<LogRow, { readonly kind: 'thinking' }> = {
      kind: 'thinking',
      key: 'th-cjk',
      text: chineseProse,
      flowing: false,
      startedAt: 0,
      lastAt: 1200,
    }
    const lines = renderNoColor(h(ThinkingBlock, { row, expanded: true, columns: 48 }), 48)
    const body = lines.slice(1)
    expect(body.length).toBeGreaterThan(1)
    for (const line of body) {
      expect(line.startsWith(`  ${SYMBOLS.quote} `)).toBe(true)
      expect(displayWidth(line)).toBeLessThanOrEqual(48)
      expect(stringWidth(line)).toBeLessThanOrEqual(48)
    }
  })

  test('log.ts rowLines 助手与用户行在 80 / 40 / 20 列窄屏下均不超过 CJK 终端宽度', () => {
    const rows: readonly LogRow[] = [
      { kind: 'assistant', key: 'a-cjk', text: chineseProse },
      { kind: 'user', key: 'u-cjk', text: chineseProse, echoed: true },
    ]

    for (const columns of [20, 40, 80]) {
      for (const row of rows) {
        const lines = rowLines(row, { columns, expanded: false })
        expect(lines.length).toBeGreaterThan(1)
        for (const line of lines) {
          const text = line.segments.map((piece) => piece.text).join('')
          expect(displayWidth(text)).toBeLessThanOrEqual(columns)
          expect(stringWidth(text)).toBeLessThanOrEqual(columns)
          expect(cjkTerminalWidth(text)).toBeLessThanOrEqual(columns)
        }
      }
    }
  })

  test('ToolCallBlock 失败摘要含破折号与省略号时不超出终端宽度', () => {
    const row: Extract<LogRow, { readonly kind: 'tool' }> = {
      kind: 'tool',
      key: 'tool-cjk',
      call: 1,
      name: 'write',
      argsText: '',
      args: { path: '/tmp/测试“路径”/子目录/很长的文件名配置说明.json' },
      state: 'failed',
      output: [
        '写入失败（/var/folders/z9/测试“路径”/deep/nested/dir/file.txt）：上级目录不存在——请先创建目录再重试',
      ],
      elapsedMs: 12,
      startedAt: 0,
    }

    const lines = renderNoColor(h(ToolCallBlock, { row, columns: 80 }), 80)
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80)
      expect(stringWidth(line)).toBeLessThanOrEqual(80)
    }

    // 非失败态摘要、展开态输出、超窄列宽（20 列）与双空格拼接参数均不溢出
    const okRow: Extract<LogRow, { readonly kind: 'tool' }> = {
      kind: 'tool',
      key: 'tool-ok-cjk',
      call: 2,
      name: 'exec',
      argsText: '',
      args: { description: '执行“检查”', command: 'echo “中文”——测试超长命令参数' },
      state: 'ok',
      output: ['执行结果：包含“中文引号”和——破折号以及更多内容确保超过四十列宽度的输出文本'],
      elapsedMs: 5,
      startedAt: 0,
    }
    for (const columns of [20, 40]) {
      for (const expanded of [false, true]) {
        const rendered = renderNoColor(h(ToolCallBlock, { row: okRow, columns, expanded }), columns)
        for (const line of rendered) {
          expect(displayWidth(line)).toBeLessThanOrEqual(columns)
          expect(stringWidth(line)).toBeLessThanOrEqual(columns)
        }
      }
    }

    // 超窄列宽下的失败中截同样不超宽
    const narrowFailed = renderNoColor(h(ToolCallBlock, { row, columns: 15 }), 15)
    for (const line of narrowFailed) {
      expect(displayWidth(line)).toBeLessThanOrEqual(15)
      expect(stringWidth(line)).toBeLessThanOrEqual(15)
    }

    // 多空格与 Tab 的失败摘要及参数不把未折叠空白透传给 Ink 造成二次截断或制表位溢出
    const spacedFailRow: Extract<LogRow, { readonly kind: 'tool' }> = {
      kind: 'tool',
      key: 'tool-space-tab',
      call: 3,
      name: 'exec',
      argsText: '',
      args: { command: 'echo\t\t\t“你好”' },
      state: 'failed',
      output: ['错误：a        b        c\t\td        e'],
      elapsedMs: 4,
      startedAt: 0,
    }
    for (const columns of [30, 40]) {
      const rendered = renderNoColor(h(ToolCallBlock, { row: spacedFailRow, columns }), columns)
      for (const line of rendered) {
        expect(line).not.toContain('\t')
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
      }
    }
    const logSpacedFail = rowLines(spacedFailRow, { columns: 30, expanded: false })
    expect(logSpacedFail).toHaveLength(2)
    for (const line of logSpacedFail) {
      const text = line.segments.map((s) => s.text).join('')
      expect(text).not.toContain('\t')
      expect(displayWidth(text)).toBeLessThanOrEqual(30)
    }
  })

  test('深色真彩模式下 UserMessage、LogRowView 与 TranscriptScreen 满行底色不溢出 CJK 终端宽度', () => {
    for (const columns of [40, 80]) {
      const userLines = renderDarkRawLines(h(UserMessage, { text: chineseProse, columns }), columns)
      expect(userLines.length).toBeGreaterThan(1)
      for (const line of userLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(columns)
      }

      const userRow: LogRow = { kind: 'user', key: 'u-dark', text: chineseProse, echoed: true }
      const logViewLines = renderDarkRawLines(
        h(LogRowView, { row: userRow, columns, expanded: false, spaced: false }),
        columns,
      )
      for (const line of logViewLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
        expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(columns)
      }

      const layout = screenLayout([userRow], { columns, screenRows: 16 })
      const prevLevel = chalk.level
      chalk.level = 3
      let transcriptRawLines: readonly string[] = []
      try {
        transcriptRawLines = renderTranscriptScreenAnsi({
          title: '“会话”——全文查看',
          layout,
          state: screenOpened(0),
          hits: [],
          columns,
          bodyHeight: 8,
          themeMode: 'dark',
        })
          .replace(STRIP_ANSI_KEEP_SPACES_RE, '')
          .split('\n')
      } finally {
        chalk.level = prevLevel
      }
      for (const line of transcriptRawLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(columns)
        expect(stringWidth(line)).toBeLessThanOrEqual(columns)
      }
    }
  })

  test('log.ts 折叠思考、工具头、结果摘要与失败中截保持单行不拆出孤立符号', () => {
    const thinkingRow: LogRow = {
      kind: 'thinking',
      key: 'th-ascii',
      text: 'a'.repeat(60),
      flowing: false,
      startedAt: 0,
      lastAt: 10,
    }
    const thinkingLines = rowLines(thinkingRow, { columns: 40, expanded: false })
    expect(thinkingLines).toHaveLength(1)
    expect(displayWidth(thinkingLines[0]!.segments.map((s) => s.text).join(''))).toBeLessThanOrEqual(40)

    const toolOkRow: LogRow = {
      kind: 'tool',
      key: 't-ascii',
      call: 1,
      name: 'exec',
      argsText: '',
      args: { command: 'a'.repeat(60) },
      state: 'ok',
      output: ['b'.repeat(60)],
      elapsedMs: 12,
      startedAt: 0,
    }
    const toolOkLines = rowLines(toolOkRow, { columns: 40, expanded: false })
    // 头部 1 行 + 耗时摘要 1 行，不再把 `)` 或 `…` 折成第 2 行
    expect(toolOkLines).toHaveLength(2)
    for (const line of toolOkLines) {
      expect(displayWidth(line.segments.map((s) => s.text).join(''))).toBeLessThanOrEqual(40)
    }

    const toolFailRow: LogRow = {
      kind: 'tool',
      key: 't-fail-cjk',
      call: 2,
      name: 'write',
      argsText: '',
      args: { path: 'a.txt' },
      state: 'failed',
      output: ['写入失败（/tmp/测试“路径”/子目录/配置.json）：上级目录不存在——先建目录'],
      elapsedMs: 12,
      startedAt: 0,
    }
    const toolFailLines = rowLines(toolFailRow, { columns: 50, expanded: false })
    expect(toolFailLines).toHaveLength(2)
    for (const line of toolFailLines) {
      expect(displayWidth(line.segments.map((s) => s.text).join(''))).toBeLessThanOrEqual(50)
    }
  })

  test('MarkdownView 代码块、Mermaid 降级代码块与深色 DiffView 在 CJK 模糊标点下均不溢出', () => {
    const fenced = '```ts\nconst msg = "这里是一段代码注释中的“中文引号”——用来检查代码块是否超宽"\n```'
    const codeLines = renderNoColor(h(MarkdownView, { source: fenced, width: 36 }), 36)
    expect(codeLines.length).toBeGreaterThan(2)
    for (const line of codeLines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(36)
      expect(stringWidth(line)).toBeLessThanOrEqual(36)
    }

    const badMermaid = 'invalid %%% “中文引号”——用来检查 Mermaid 降级代码块在窄屏下不溢出'
    const mermaidLines = renderNoColor(h(MermaidView, { source: badMermaid, width: 28 }), 28)
    for (const line of mermaidLines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(28)
      expect(stringWidth(line)).toBeLessThanOrEqual(28)
    }

    const diffLines = renderDarkRawLines(
      h(DiffView, {
        oldText: '旧值：“中文引号”——原文本……用来检查深色底色与折行宽度',
        newText: '新值：“中文引号”——改后文本……用来检查深色底色与折行宽度',
        indent: 4,
        columns: 40,
      }),
      40,
    )
    expect(diffLines.length).toBeGreaterThan(2)
    for (const line of diffLines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40)
      expect(stringWidth(line)).toBeLessThanOrEqual(40)
      expect(cjkTerminalWidth(line)).toBeLessThanOrEqual(40)
    }
  })
})
