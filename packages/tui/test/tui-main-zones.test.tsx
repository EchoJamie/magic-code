import { describe, expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import type { PlanNote } from '@magic/protocol'
import { ThemeProvider } from '../src/theme/context.tsx'
import { MAGIC_WORDMARK, resolveTheme } from '../src/theme/tokens.ts'
import { COMMANDS, commandsForView, createView, reduce } from '../src/view.ts'
import { createShell } from '../src/shell.ts'
import { WelcomeHeader } from '../src/ui/conversation/WelcomeHeader.tsx'
import { UserMessage } from '../src/ui/conversation/UserMessage.tsx'
import { ThinkingBlock } from '../src/ui/conversation/ThinkingBlock.tsx'
import { ToolCallBlock, ToolGroupBlock } from '../src/ui/conversation/ToolCallBlock.tsx'
import { AssistantMessage } from '../src/ui/conversation/AssistantMessage.tsx'
import { PlanBar } from '../src/ui/conversation/PlanBar.tsx'
import { planBlockOf } from '../src/boards/conversation/plan.ts'
import { TextEditor, composerLayout } from '../src/ui/composer/TextEditor.tsx'
import { CompletionMenu } from '../src/ui/composer/CompletionMenu.tsx'
import { ActivityBar } from '../src/ui/composer/ActivityBar.tsx'
import { StatusBar, statusLinePreview } from '../src/ui/composer/StatusBar.tsx'
import { ComposerArea } from '../src/ui/composer/ComposerArea.tsx'
import { createSpyTransport } from './fakes.ts'
import { event } from './events.ts'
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

function assertCleanGeometry(text: string): void {
  expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼]/)
  expect(text).not.toContain('+---')
  expect(text).not.toContain('|--')
  expect(text).not.toContain('　')
}

describe('T2 main-screen zones and invariants', () => {
  test('WelcomeHeader renders intact 3-line rounded MAGIC wordmark + right env summary at 84 cols and 60 cols', () => {
    const wide = renderDark(
      <WelcomeHeader
        columns={84}
        version="v0.3.0"
        modelLabel="Claude Opus 4 · max"
        workspace="/Users/echo/repo/magic-code"
        home="/Users/echo"
        branch="feat/tui-overhaul"
      />,
    )
    assertCleanGeometry(wide.plainText)
    for (const line of MAGIC_WORDMARK) {
      expect(wide.plainText).toContain(line)
    }
    expect(wide.plainText).toContain('Magic Code')
    expect(wide.plainText).toContain('v0.3.0')
    expect(wide.plainText).toContain('Claude Opus 4 · max')
    expect(wide.plainText).toContain('~/repo/magic-code')
    expect(wide.plainText).toContain('feat/tui-overhaul')

    const wideBuilt = renderDark(<WelcomeHeader columns={84} build="202612210623" modelLabel="Spell" />)
    expect(wideBuilt.plainText).toContain('v0.3.0 (202612210623)')

    const narrow60 = renderDark(
      <WelcomeHeader
        columns={60}
        build="202612210623"
        modelLabel="Claude Opus 4 · max"
        workspace="/Users/echo/repo/magic-code"
        home="/Users/echo"
        branch="feat/tui-overhaul"
      />,
    )
    assertCleanGeometry(narrow60.plainText)
    for (const line of MAGIC_WORDMARK) {
      expect(narrow60.plainText).toContain(line)
    }
    expect(narrow60.plainText).toContain('Magic Code')
    expect(narrow60.plainText).toContain('v0.3.0')
    expect(narrow60.plainText).not.toContain('202612210623')

    const compact = renderDark(<WelcomeHeader columns={32} build="202612210623" modelLabel="Spell" />)
    expect(compact.plainText).toContain('MAGIC')
    expect(compact.plainText).toContain('Magic Code')
    expect(compact.plainText).toContain('v0.3.0')
    expect(compact.plainText).not.toContain('202612210623')

    const devWide = renderDark(<WelcomeHeader columns={84} build="" modelLabel="Spell" />)
    expect(devWide.plainText).toContain('v0.3.0')
    expect(devWide.plainText).not.toContain('(dev)')

    const tiny = renderDark(<WelcomeHeader columns={10} />)
    expect(tiny.plainText.trim()).toBe('')
  })

  test('UserMessage, ThinkingBlock, ToolCallBlock, ToolGroupBlock, AssistantMessage render semantic blocks without borders', () => {
    const user = renderDark(
      <UserMessage
        text={'检查这段状态\n是否兼容'}
        columns={60}
        images={[{
          marker: '[Image#1]',
          name: 'mock.png',
          mime: 'image/png',
          blob: 'b1' as never,
          source: '/tmp/mock.png',
          label: 'mock.png',
        }]}
        skills={[{ name: 'check', source: 'workspace' } as never]}
      />,
    )
    assertCleanGeometry(user.plainText)
    expect(user.plainText).toContain('❯ 检查这段状态')
    expect(user.plainText).toContain('  是否兼容')
    expect(user.plainText).toContain('[Image#1]')
    expect(user.plainText).toContain('/check')

    const thinkingFlowing = renderDark(
      <ThinkingBlock
        row={{
          key: 't1',
          kind: 'thinking',
          text: 'Comparing theme contrast...',
          flowing: true,
          startedAt: 1000,
          lastAt: 3400,
        }}
        now={3400}
      />,
    )
    expect(thinkingFlowing.plainText).toContain('∴ Thinking… 2s')
    expect(thinkingFlowing.plainText).not.toContain('Comparing theme contrast')

    const thinkingExpanded = renderDark(
      <ThinkingBlock
        row={{
          key: 't2',
          kind: 'thinking',
          text: 'Line A\nLine B',
          flowing: false,
          startedAt: 1000,
          lastAt: 3400,
        }}
        expanded
      />,
    )
    expect(thinkingExpanded.plainText).toContain('∴ Thought 2.4s')
    expect(thinkingExpanded.plainText).toContain('│ Line A')
    expect(thinkingExpanded.plainText).toContain('│ Line B')

    const editTool = renderDark(
      <ToolCallBlock
        row={{
          key: 'tool1',
          kind: 'tool',
          call: 1,
          name: 'edit',
          argsText: '',
          args: { path: 'src/view.ts', old: 'const a = 1', new: 'const a = 2' },
          state: 'ok',
          output: [],
          elapsedMs: 120,
          startedAt: 1000,
        }}
        columns={80}
      />,
    )
    assertCleanGeometry(editTool.plainText)
    expect(editTool.plainText).toContain('● edit(src/view.ts)')
    expect(editTool.plainText).toContain('⎿  Edited')

    const runningTool = renderDark(
      <ToolCallBlock
        row={{
          key: 'tool2',
          kind: 'tool',
          call: 2,
          name: 'exec',
          argsText: '',
          args: { command: 'bun test' },
          state: 'running',
          output: [],
          elapsedMs: null,
          startedAt: 1000,
        }}
        columns={80}
      />,
    )
    // I5: ToolCallBlock itself must not spin or animate starburst glyphs
    expect(runningTool.plainText).toContain('● exec(bun test)')
    expect(runningTool.plainText).toContain('⎿  Running…')
    expect(runningTool.plainText).not.toMatch(/[✢✳✶]/)

    const failedLong = renderDark(
      <ToolCallBlock
        row={{
          key: 'tool3',
          kind: 'tool',
          call: 3,
          name: 'write',
          argsText: '',
          args: { path: 'very/deep/nested/note.txt' },
          state: 'failed',
          output: ['Write failed (very/deep/nested/subdirectory/tree/note.txt): parent missing — create directory first'],
          elapsedMs: null,
          startedAt: 1000,
        }}
        columns={60}
      />,
    )
    expect(failedLong.plainText).toContain('Write failed')
    expect(failedLong.plainText).toContain('…')
    expect(failedLong.plainText).toContain('create directory first')

    const group = renderDark(<ToolGroupBlock names={['read', 'grep', 'read']} />)
    expect(group.plainText).toContain('3 tool calls')
    expect(group.plainText).toContain('read, grep, read')

    const assistant = renderDark(
      <AssistantMessage
        text={'Heading\n\n- item one\n\n```ts\nconst ok = true\n```'}
        columns={72}
      />,
    )
    assertCleanGeometry(assistant.plainText)
    expect(assistant.plainText).toContain('Heading')
    expect(assistant.plainText).toContain('const ok = true')
  })

  test('PlanBar renders linear single-session steps with collapse toggle (no pager)', () => {
    const plan: PlanNote = {
      goal: 'Ship T2 zones',
      notes: '',
      steps: [
        { text: 'Step 1 theme', status: 'completed' },
        { text: 'Step 2 composer', status: 'in_progress' },
        { text: 'Step 3 status bar', status: 'pending' },
        { text: 'Step 4 toast', status: 'pending' },
      ],
    }

    const block = planBlockOf({ plan, collapsed: false, budget: 7 })
    const expanded = renderDark(<PlanBar plan={plan} block={block} collapsed={false} />)
    assertCleanGeometry(expanded.plainText)
    expect(expanded.plainText).toContain('Plan')
    expect(expanded.plainText).toContain('Ship T2 zones')
    expect(expanded.plainText).toContain('1/4')
    expect(expanded.plainText).toContain('Ctrl+T ▾')
    // 滑窗方案没有翻页提示——步骤短句一行一步，放不下时窗跟当前步骤走
    expect(expanded.plainText).not.toContain('PgUp')
    expect(expanded.plainText).not.toContain('PgDn')
    expect(expanded.plainText).toContain('Step 1 theme')
    expect(expanded.plainText).toContain('Step 4 toast')

    const folded = planBlockOf({ plan, collapsed: true, budget: 6 })
    const collapsed = renderDark(<PlanBar plan={plan} block={folded} collapsed />)
    expect(collapsed.plainText).toContain('Ctrl+T ▸')
    expect(collapsed.plainText).not.toContain('Step 2 composer')
  })

  test('TextEditor preserves IME NFC, ZWJ emoji, tab expansion, and wrapped true-cursor coordinates', () => {
    const layout = composerLayout('\té👍\u200D🚀', 4, 40)
    expect(layout.caretRow).toBe(0)
    expect(layout.caretCol).toBeGreaterThanOrEqual(4)

    const wrapped = composerLayout('abcdefghij1234567890', 15, 16)
    expect(wrapped.rows.length).toBeGreaterThan(1)
    expect(wrapped.caretRow).toBe(1)

    const editor = renderDark(
      <TextEditor
        draft="/model "
        caret={7}
        refs={[]}
        tone="idle"
        placeholder="Type a message or / for commands…"
        hint="[preset|auto]"
        maxLines={4}
        columns={60}
      />,
    )
    expect(editor.plainText).toContain('❯ /model [preset|auto]')
  })

  test('CompletionMenu shows full scrollable `/` list (8 rows, 1/N index), live filtering, and `@` paths', () => {
    const shell = createShell(createSpyTransport().transport, { magicBase: '/tmp/magic-test-home' })
    shell.key({ kind: 'char', char: '/' })
    const snap = shell.getView()
    const visibleCount = commandsForView(snap).length
    expect(visibleCount).toBe(COMMANDS.length - 1)
    expect(snap.completion?.candidates.length).toBe(visibleCount)

    const rootMenu = renderDark(
      <CompletionMenu completion={snap.completion} draft={snap.draft} columns={80} />,
    )
    assertCleanGeometry(rootMenu.plainText)
    expect(rootMenu.plainText).toContain(`1/${visibleCount}`)
    expect(rootMenu.plainText).toContain('browse all')

    // Arrow down navigates across the full list (past old 6-item cap)
    for (let i = 0; i < 8; i += 1) {
      shell.key({ kind: 'down' })
    }
    const scrolled = shell.getView()
    expect(scrolled.completion?.selected).toBe(8)

    const scrolledMenu = renderDark(
      <CompletionMenu completion={scrolled.completion} draft={scrolled.draft} columns={80} />,
    )
    expect(scrolledMenu.plainText).toContain(`9/${visibleCount}`)

    // Dynamic filtering narrows the list
    shell.key({ kind: 'char', char: 'm' })
    shell.key({ kind: 'char', char: 'o' })
    const filtered = shell.getView()
    expect(filtered.completion?.candidates.some((c) => c.name === '/model')).toBe(true)
    expect(filtered.completion?.candidates.length).toBeLessThan(visibleCount)
    shell.dispose()

    const pathsMenu = renderDark(
      <CompletionMenu
        pathPicker={{
          source: 'paths',
          filter: 'app',
          selected: 0,
          rows: [
            { value: 'src/app.ts', label: 'src/app.ts', meta: 'file', current: false, oneLine: true },
            { value: 'sess-1', label: 'Refactor UI', meta: 'session', current: false, oneLine: true },
          ],
        }}
        columns={80}
      />,
    )
    expect(pathsMenu.plainText).toContain('src/app.ts')
    expect(pathsMenu.plainText).toContain('session')
  })

  test('ActivityBar renders single starburst spinner with whole-second clock and honors spinner styles', () => {
    const base = createView({ spinnerStyle: 'starburst' })
    const started = reduce(base, event('turn.start', {}, { turn: 1 }))
    const active = reduce(started, event('model.delta', { channel: 'text', text: 'working' }, { turn: 1 }))
    const startedAt = active.round?.start ?? 0

    const frame = renderDark(<ActivityBar view={active} columns={80} now={startedAt + 5000} />)
    assertCleanGeometry(frame.plainText)
    expect(frame.plainText).toMatch(/[·✢✳✶]/)
    expect(frame.plainText).toContain('5s')

    // 「呼吸」＝静态点（不动）；「无动效」＝图标整个收起，只剩文字与秒数
    const breatheView = { ...active, spinnerStyle: 'breathe' as const }
    const breatheFrame = renderDark(<ActivityBar view={breatheView} columns={80} now={startedAt + 5000} />)
    expect(breatheFrame.plainText).toContain('●')
    expect(breatheFrame.plainText).toContain('5s')

    const offView = { ...active, spinnerStyle: 'off' as const }
    const offFrame = renderDark(<ActivityBar view={offView} columns={80} now={startedAt + 5000} />)
    expect(offFrame.plainText).not.toMatch(/[·✢✳✶●]/)
    expect(offFrame.plainText).toContain('5s')
  })

  test('长会话名在宽窗口下**完整显示**——截断只由预算说了算（曾经硬截 20 列）', () => {
    const view = createView()
    const LONG = '会'.repeat(50)
    const bar = renderDark(
      <StatusBar
        status={{ ...view.status, state: 'idle', session: LONG }}
        columns={120}
        cells={['session']}
        color
        workspace={null}
      />,
    )
    // 120 列的窗口，右边明明空着——会话名一字不截
    expect(bar.plainText).toContain(LONG)
    expect(bar.plainText).not.toContain('…')

    // 窄屏仍不折行：放不下就裁到放得下（先裁超长格，再丢格）
    const narrow = renderDark(
      <StatusBar
        status={{ ...view.status, state: 'idle', session: LONG }}
        columns={40}
        cells={['session']}
        color
        workspace={null}
      />,
    )
    expect(narrow.plainText.split('\n')).toHaveLength(1)
    expect(narrow.plainText).not.toContain(LONG)
    expect(narrow.plainText).toContain('…')
  })

  test('StatusBar separates semantic cells via Flexbox gap (zero `·`), colors context warnings, stays single-line at 60 cols, and keeps statusLinePreview contract', () => {
    const theme = resolveTheme()
    const view = createView()
    const normal = renderDark(
      <StatusBar
        status={{ ...view.status, state: 'idle', session: 'feat', model: 'Opus', reasoning: 'high', usage: 20_000, window: 200_000 }}
        columns={100}
        cells={['session', 'model', 'reasoning', 'branch', 'context']}
        color
        workspace="/repo"
        branch="main"
      />,
    )
    expect(normal.plainText).not.toContain('·')
    expect(normal.plainText).toContain('● Ready')
    expect(normal.plainText).toContain('Opus')
    expect(normal.plainText).toContain('high')
    expect(normal.plainText).toContain('20.0k/200k ctx')
    expect(normal.plainText).toContain('^O log  / cmd')

    const retrying = renderDark(
      <StatusBar
        status={{ ...view.status, state: 'retrying', amount: '#2' }}
        columns={80}
        cells={['model']}
        color
        workspace="/repo"
      />,
    )
    expect(retrying.plainText).toContain('● Retrying #2')

    // Context warn >=75% & danger >=90%
    const warn = renderDark(
      <StatusBar
        status={{ ...view.status, usage: 160_000, window: 200_000 }}
        columns={100}
        cells={['context']}
        color
        workspace="/repo"
      />,
    )
    expect(warn.plainText).toContain('160.0k/200k ctx')
    expect(theme.semantic.warn).toBe('#FBBF24')

    // 60 cols stays single non-wrapping line and keeps highest-priority `model` cell visible
    const narrow = renderDark(
      <StatusBar
        status={{ ...view.status, state: 'working', session: '这是一个非常长的中文会话标题用来测试裁剪', model: 'Spell', reasoning: 'max', usage: 184_000, window: 200_000 }}
        columns={60}
        cells={['session', 'branch', 'model', 'reasoning', 'context']}
        color
        workspace="/repo"
        branch="feat/tui-overhaul"
      />,
    )
    const nonEmptyLines = narrow.plainText.split('\n').filter((line) => line.trim() !== '')
    expect(nonEmptyLines.length).toBe(1)
    expect(narrow.plainText).toContain('Spell')

    const preview = statusLinePreview({ cells: ['model', 'branch', 'context'], color: true }, 80, false)
    expect(preview.separator).toBe('   ')
    expect(preview.segments[0]).toEqual({ text: '●', dynamic: true })
    expect(preview.segments[1]?.text).toBe(' Working')
    expect(preview.colors.length).toBe(10)
    expect(preview.text).not.toContain('·')
  })

  test('model.switched updates bottom Toast without polluting conversation settled rows', () => {
    const view = createView()
    const next = reduce(
      view,
      event('model.switched', {
        ok: true,
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        choice: 'spell',
        reasoning: { mode: 'default' },
        inputBudget: 200_000,
      } as never),
    )

    expect(next.toast?.tone).toBe('ok')
    expect(next.toast?.message).toContain('Switched model')
    expect(next.rows.some((r) => r.kind === 'receipt')).toBe(false)

    const area = renderDark(
      <ComposerArea
        view={next}
        columns={80}
        maxDraftLines={6}
        statusCells={['model', 'context']}
        statusColor
        statusSnapshot={next.status}
      />,
    )
    expect(area.plainText).toContain('Switched model')
  })
})
