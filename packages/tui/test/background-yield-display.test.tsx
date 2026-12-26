import { describe, expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import { ThemeProvider } from '../src/theme/context.tsx'
import { backgroundDoneText } from '../src/view/row-helpers.ts'
import { backgroundDetailModel } from '../src/boards/conversation/background.ts'
import { PsBackgroundTab } from '../src/ui/overlays/panels/ps/PsBackgroundTab.tsx'
import { backgroundLayoutOf } from '../src/ui/overlays/panels/ps/psLayout.ts'
import { logLines } from '../src/components/log.ts'
import { ToolCallBlock } from '../src/ui/conversation/ToolCallBlock.tsx'
import { createView, type LogRow, type Picker } from '../src/view.ts'
import { plain } from './screen.ts'

function renderDark(node: React.ReactElement): { readonly plainText: string; readonly raw: string } {
  const ui = render(<ThemeProvider mode="dark">{node}</ThemeProvider>)
  try {
    const raw = ui.lastFrame() ?? ''
    return { plainText: plain(raw), raw }
  } finally {
    ui.unmount()
  }
}

describe('TUI background tool wording and trailing [已转后台 ...] summary priority', () => {
  test('backgroundDoneText and backgroundDetailModel use tool wording without 退出码读不到 / exit 未知', () => {
    const doneText = backgroundDoneText({
      kind: 'tool',
      tool: 'web_fetch',
      id: 'bg-3',
      command: 'https://example.com/a',
      outputPath: '/tmp/bg-3.log',
      ok: true,
      exit: null,
    })
    expect(doneText).toContain('bg-3 完成了')
    expect(doneText).toContain('工具 web_fetch')
    expect(doneText).not.toContain('退出码读不到')

    const detail = backgroundDetailModel(
      {
        kind: 'tool',
        tool: 'web_fetch',
        id: 'bg-3',
        execution: 'e1',
        session: 's1',
        command: 'https://example.com/a',
        outputPath: '/tmp/bg-3.log',
      },
      {
        commands: [],
        waiting: [],
        result: {
          target: { execution: 'e1', session: 's1', id: 'bg-3' },
          outcome: {
            ok: true,
            note: '已完成',
            finish: {
              kind: 'tool',
              tool: 'web_fetch',
              id: 'bg-3',
              command: 'https://example.com/a',
              outputPath: '/tmp/bg-3.log',
              ok: true,
              exit: null,
            },
          },
        },
      },
    )
    expect(detail.title).toBe('后台工具 bg-3')
    expect(detail.rows[0]?.label).toBe('复制完整结果路径')
    const joined = detail.detail.join('\n')
    expect(joined).toContain('已完成')
    expect(joined).toContain('工具 web_fetch')
    expect(joined).toContain('结果路径  /tmp/bg-3.log')
    expect(joined).not.toContain('exit 未知')
  })

  test('ToolCallBlock and log.ts both prioritize trailing [已转后台 ...] ahead of bulk and diff', () => {
    const diffWithBgTail: Extract<LogRow, { readonly kind: 'tool' }> = {
      kind: 'tool',
      key: 'tool:1',
      call: 1,
      name: 'exec',
      argsText: '',
      args: { description: 'git diff' },
      state: 'ok',
      elapsedMs: 1500,
      startedAt: 0,
      bulk: true,
      output: [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '+line added',
        '-line removed',
        '[已转后台 bg-7 · /repo]',
      ],
    }

    const block = renderDark(<ToolCallBlock row={diffWithBgTail} columns={100} />)
    expect(block.plainText).toContain('[已转后台 bg-7 · /repo]')
    expect(block.plainText).not.toContain('lines')
    expect(block.plainText).not.toContain('+1 −1')

    const ctrlOLines = logLines([diffWithBgTail], { columns: 100, expanded: false })
      .map((line) => line.segments.map((s) => s.text).join(''))
      .join('\n')
    expect(ctrlOLines).toContain('[已转后台 bg-7 · /repo]')
    expect(ctrlOLines).not.toContain('大块输出')
  })

  test('PsBackgroundTab distinguishes tool runs from commands and backgroundDetailModel uses tool finish wording even when finish.kind is omitted', () => {
    const view = {
      ...createView(),
      background: {
        commands: [
          {
            id: 'bg-1',
            execution: 'e1',
            session: 's1',
            command: 'sleep 10',
            outputPath: '/tmp/bg-1.log',
            state: 'running' as const,
          },
          {
            id: 'bg-2',
            kind: 'tool' as const,
            tool: 'web_fetch',
            execution: 'e1',
            session: 's1',
            command: 'https://example.com',
            outputPath: '/tmp/bg-2.log',
            state: 'running' as const,
          },
        ],
        waiting: [],
      },
    }
    const picker: Picker = {
      source: 'background',
      rows: [],
      selected: 1,
    }
    const layout = backgroundLayoutOf(view, 100, 24)
    const rendered = renderDark(<PsBackgroundTab picker={picker} view={view} layout={layout} />)
    const lines = rendered.plainText.split('\n')
    const cmdLine = lines.find((line) => line.includes('bg-1')) ?? ''
    const toolLine = lines.find((line) => line.includes('bg-2') && line.includes('https://example.com')) ?? ''
    expect(cmdLine).toContain('运行中')
    expect(cmdLine).not.toContain('工具')
    expect(toolLine).toContain('工具 web_fetch')
    expect(toolLine).toContain('运行中')
    expect(rendered.plainText).toContain('结果路径 /tmp/bg-2.log')

    const detail = backgroundDetailModel(
      {
        kind: 'tool',
        tool: 'web_fetch',
        id: 'bg-2',
        execution: 'e1',
        session: 's1',
        command: 'https://example.com',
        outputPath: '/tmp/bg-2.log',
      },
      {
        commands: [],
        waiting: [],
        result: {
          target: { execution: 'e1', session: 's1', id: 'bg-2' },
          outcome: {
            ok: true,
            note: '已结束',
            finish: {
              id: 'bg-2',
              command: 'https://example.com',
              outputPath: '/tmp/bg-2.log',
              ok: true,
              exit: null,
            },
          },
        },
      },
    )
    const joined = detail.detail.join('\n')
    expect(joined).toContain('结果  已完成 · 工具 web_fetch')
    expect(joined).not.toContain('exit 未知')
    expect(detail.rows[0]?.label).toBe('复制完整结果路径')
    expect(joined).toContain('结果路径  /tmp/bg-2.log')
  })

  test('backgroundDetailModel uses isTool for copy button and path prefix when only finish.kind is tool', () => {
    const detail = backgroundDetailModel(
      {
        id: 'bg-9',
        execution: 'e1',
        session: 's1',
        command: 'https://example.com/only-finish',
        outputPath: '/tmp/bg-9.log',
      },
      {
        commands: [],
        waiting: [],
        result: {
          target: { execution: 'e1', session: 's1', id: 'bg-9' },
          outcome: {
            ok: true,
            note: '已完成',
            finish: {
              kind: 'tool',
              tool: 'mcp__docs__find',
              id: 'bg-9',
              command: 'https://example.com/only-finish',
              outputPath: '/tmp/bg-9.log',
              ok: true,
              exit: null,
            },
          },
        },
      },
    )
    expect(detail.title).toBe('后台工具 bg-9')
    expect(detail.rows[0]?.label).toBe('复制完整结果路径')
    expect(detail.detail.join('\n')).toContain('结果路径  /tmp/bg-9.log')
  })
})
