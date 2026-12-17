import { describe, expect, test } from 'bun:test'
import { Box, Text } from 'ink'
import { render } from 'ink-testing-library'
import type { BoardMessage, BoardTask, CollaborationMemberView } from '@magic/contracts'
import { ThemeProvider, useTheme } from '../src/theme/context.tsx'
import {
  detectTerminalAppearance,
  isNoColorEnv,
  parseColorFgBg,
  parseOsc11Response,
} from '../src/theme/detect.ts'
import { MAGIC_WORDMARK, resolveTheme, SYMBOLS } from '../src/theme/tokens.ts'
import { Badge } from '../src/ui/primitives/Badge.tsx'
import { ConfirmCard } from '../src/ui/primitives/ConfirmCard.tsx'
import { Divider } from '../src/ui/primitives/Divider.tsx'
import { FilterInput } from '../src/ui/primitives/FilterInput.tsx'
import { FormField } from '../src/ui/primitives/FormField.tsx'
import { InfoCard } from '../src/ui/primitives/InfoCard.tsx'
import { InlinePanel } from '../src/ui/primitives/InlinePanel.tsx'
import { fitKeyHints, KeyHints } from '../src/ui/primitives/KeyHints.tsx'
import { KeyValue } from '../src/ui/primitives/KeyValue.tsx'
import { QuickPick } from '../src/ui/primitives/QuickPick.tsx'
import { SelectList, selectWindowOf } from '../src/ui/primitives/SelectList.tsx'
import { formatWholeSeconds, Spinner, spinnerFrameAt } from '../src/ui/primitives/Spinner.tsx'
import { TabBar } from '../src/ui/primitives/TabBar.tsx'
import { Toast } from '../src/ui/primitives/Toast.tsx'
import { Viewport } from '../src/ui/primitives/Viewport.tsx'
import { computeReplacementDiff, parseUnifiedDiff } from '../src/ui/content/adapters/diff.ts'
import { highlightCode, roleColor } from '../src/ui/content/adapters/highlight.ts'
import { parseMarkdown } from '../src/ui/content/adapters/marked.ts'
import { CodeBlock } from '../src/ui/content/CodeBlock.tsx'
import { DiffView } from '../src/ui/content/DiffView.tsx'
import { MarkdownView } from '../src/ui/content/MarkdownView.tsx'
import { MermaidView } from '../src/ui/content/MermaidView.tsx'
import { groupTasksByStage, linkedTasksOf, WorkGraphView } from '../src/ui/content/WorkGraphView.tsx'
import { plain } from './screen.ts'

function renderPlain(node: React.ReactElement, mode: 'dark' | 'light' | 'ansi' | 'no-color' = 'dark'): string {
  const ui = render(<ThemeProvider mode={mode}>{node}</ThemeProvider>)
  try {
    return plain(ui.lastFrame() ?? '')
  } finally {
    ui.unmount()
  }
}

function assertNoBoxBordersOrIdeographicPadding(frame: string): void {
  expect(frame).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼]/)
  expect(frame).not.toContain('+---')
  expect(frame).not.toContain('|--')
  expect(frame).not.toContain('　')
}

function makeBoardTask(
  id: string,
  overrides: Partial<BoardTask> = {},
): BoardTask {
  return {
    id,
    collabId: 'collab-1',
    title: `Task ${id}`,
    status: 'pending',
    dependsOn: [],
    updatedAt: 1000,
    ...overrides,
  }
}

describe('T1 Theme tokens, detection, and context', () => {
  test('Crisp Obsidian defaults use finalized high-clarity colors and 3 presets resolve cleanly', () => {
    const obsidian = resolveTheme()
    expect(obsidian.mode).toBe('dark')
    expect(obsidian.preset).toBe('crisp-obsidian')
    expect(obsidian.text.primary).toBe('#EEF2F7')
    expect(obsidian.text.muted).toBe('#94A3B8')
    expect(obsidian.accent.brand).toBe('#38D2E0')

    const warm = resolveTheme({ preset: 'warm-carbon', mode: 'dark' })
    expect(warm.surface.bg).toBe('#161513')
    expect(warm.accent.brand).toBe('#40D0D6')

    const deep = resolveTheme({ preset: 'deep-ink', mode: 'dark' })
    expect(deep.surface.bg).toBe('#0D1117')
    expect(deep.accent.brand).toBe('#39C5CF')

    const light = resolveTheme({ mode: 'light' })
    expect(light.mode).toBe('light')
    expect(light.surface.bg).toBe('#FFFFFF')
    expect(light.text.primary).toBe('#0F172A')

    const ansi = resolveTheme({ mode: 'ansi' })
    expect(ansi.accent.brand).toBe('cyan')
    expect(ansi.selectedInverse).toBe(true)

    const noColor = resolveTheme({ mode: 'no-color' })
    expect(noColor.colorEnabled).toBe(false)
    expect(noColor.text.primary).toBeUndefined()
    expect(noColor.selectedInverse).toBe(true)
  })

  test('resolution precedence: explicit mode > NO_COLOR > detected > dark fallback', () => {
    expect(resolveTheme({ mode: 'auto', noColorEnv: true, detected: 'light' }).mode).toBe('no-color')
    expect(resolveTheme({ mode: 'dark', noColorEnv: true, detected: 'light' }).mode).toBe('dark')
    expect(resolveTheme({ mode: 'auto', detected: 'light' }).mode).toBe('light')
    expect(resolveTheme({ mode: 'auto' }).mode).toBe('dark')
  })

  test('COLORFGBG, OSC 11 (BEL & ST), NO_COLOR, and non-TTY detection fallback', async () => {
    expect(isNoColorEnv({ NO_COLOR: '1' })).toBe(true)
    expect(isNoColorEnv({ TERM: 'dumb' })).toBe(true)
    expect(isNoColorEnv({ NO_COLOR: '' })).toBe(false)

    expect(parseColorFgBg('15;0')).toBe('dark')
    expect(parseColorFgBg('0;default;15')).toBe('light')
    expect(parseColorFgBg('0;7')).toBe('light')
    expect(parseColorFgBg(undefined)).toBeNull()

    expect(parseOsc11Response('\u001b]11;rgb:1111/1414/1a1a\u0007')).toBe('dark')
    expect(parseOsc11Response('\u001b]11;rgb:ffff/ffff/ffff\u001b\\')).toBe('light')
    expect(parseOsc11Response('noise')).toBeNull()

    expect(await detectTerminalAppearance({ env: { COLORFGBG: '0;15' } })).toBe('light')
    expect(await detectTerminalAppearance({ env: {} })).toBe('dark')
  })

  test('ThemeProvider exposes resolved tokens via useTheme() and exports 3-line wordmark', () => {
    function Probe() {
      const theme = useTheme()
      return <Text>{`${theme.mode}:${theme.preset}:${theme.text.primary}`}</Text>
    }
    const frame = renderPlain(<Probe />)
    expect(frame).toBe('dark:crisp-obsidian:#EEF2F7')
    expect(MAGIC_WORDMARK.length).toBe(3)
  })
})

describe('T1 UI primitives', () => {
  test('Divider, Badge, KeyHints (zero ·), KeyValue (zero full-width spaces), Toast, Viewport', () => {
    const hints = [
      { key: 'Enter', label: 'confirm' },
      { key: 'Tab', label: 'switch' },
      { key: 'Esc', label: 'cancel' },
    ]
    expect(fitKeyHints(hints, 25).length).toBe(2)
    expect(fitKeyHints(hints, 24).length).toBe(1)

    const frame = renderPlain(
      <Viewport columns={60} rows={20}>
        <Divider width={20} />
        <Badge label="Cantrip" tone="brand" />
        <KeyHints items={hints} />
        <KeyValue label="Data Dir" value="~/.magic" labelWidth={12} />
        <Toast message="Switched model tier to Spell" tone="ok" />
      </Viewport>,
    )

    assertNoBoxBordersOrIdeographicPadding(frame)
    expect(frame).not.toContain('·')
    expect(frame).toContain('────────────────────')
    expect(frame).toContain('Cantrip')
    expect(frame).toContain('Enter confirm')
    expect(frame).toContain('Data Dir')
    expect(frame).toContain('~/.magic')
    expect(frame).toContain(`${SYMBOLS.ok} Switched model tier to Spell`)
  })

  test('Spinner uses 220ms starburst, whole seconds, and freezes glyph on reducedMotion', () => {
    expect(spinnerFrameAt(0, 'starburst', false)).toBe('·')
    expect(spinnerFrameAt(220, 'starburst', false)).toBe('✢')
    expect(spinnerFrameAt(440, 'starburst', false)).toBe('✳')
    expect(spinnerFrameAt(660, 'starburst', false)).toBe('✶')
    expect(spinnerFrameAt(440, 'starburst', true)).toBe('●')
    expect(spinnerFrameAt(440, 'breathe', false)).toBe('●')
    expect(formatWholeSeconds(4900)).toBe('4s')

    const frame = renderPlain(
      <Spinner active startedAt={1000} now={5800} label="Running tests…" />,
    )
    expect(frame).toContain('✳ Running tests… 4s')
  })

  test('SelectList windows cleanly, shows 1/N index, groups, and empty text', () => {
    expect(selectWindowOf(18, 0, 8)).toEqual({ start: 0, end: 8 })
    expect(selectWindowOf(18, 17, 8)).toEqual({ start: 10, end: 18 })

    const items = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-${idx}`,
      label: `/cmd-${idx}`,
      description: `Description ${idx}`,
      group: idx < 2 ? 'Core' : 'More',
      value: idx,
    }))

    const frame = renderPlain(
      <SelectList items={items} selectedIndex={1} visibleCount={4} showIndex highlightQuery="cmd-1" />,
    )
    assertNoBoxBordersOrIdeographicPadding(frame)
    expect(frame).toContain(`${SYMBOLS.cursor} /cmd-1`)
    expect(frame).toContain('2/12')
    expect(frame).toContain('Core')

    const empty = renderPlain(<SelectList items={[]} selectedIndex={0} emptyText='No matches for "foo"' />)
    expect(empty.trim()).toBe('No matches for "foo"')
  })

  test('TabBar, FilterInput, InlinePanel (including loading), QuickPick, ConfirmCard, FormField secret, InfoCard', () => {
    const tabAnsiFrame = renderPlain(
      <TabBar
        tabs={[{ id: 'dag', label: 'Collaboration · DAG' }, { id: 'bg', label: 'Background', count: 2 }]}
        activeId="dag"
      />,
      'ansi',
    )
    expect(tabAnsiFrame).toContain('Collaboration · DAG')
    expect(tabAnsiFrame).toContain('Background (2)')

    const loadingFrame = renderPlain(
      <InlinePanel
        width={60}
        tabs={[{ id: 'dag', label: 'Collaboration · DAG' }, { id: 'bg', label: 'Background', count: 2 }]}
        activeTabId="dag"
        rightHeader={<FilterInput query="tui" />}
        loading
        loadingLabel="Loading graph…"
        hints={[{ key: 'Esc', label: 'close' }]}
      />,
    )
    assertNoBoxBordersOrIdeographicPadding(loadingFrame)
    expect(loadingFrame).toContain('Collaboration · DAG')
    expect(loadingFrame).toContain('Background (2)')
    expect(loadingFrame).toContain('filter: tui_')
    expect(loadingFrame).toContain('Loading graph…')
    expect(loadingFrame).toContain('Esc close')

    const quickFrame = renderPlain(
      <QuickPick
        title="Switch Model Tier"
        width={60}
        items={[
          { id: 'cantrip', label: 'Cantrip', description: 'fast & light', meta: 'active', value: 'cantrip' },
          { id: 'spell', label: 'Spell', description: 'balanced daily work', value: 'spell' },
        ]}
        selectedIndex={0}
        hints={[{ key: 'Enter', label: 'switch' }, { key: 'Esc', label: 'cancel' }]}
      />,
    )
    expect(quickFrame).toContain('Switch Model Tier')
    expect(quickFrame).toContain(`${SYMBOLS.cursor} Cantrip`)

    const confirmFrame = renderPlain(
      <ConfirmCard
        title="Interrupt Task"
        meta="running"
        width={60}
        options={[
          { id: 'stop', label: 'Stop current turn', description: 'keep session' },
          { id: 'bg', label: 'Move to background' },
        ]}
        selectedIndex={0}
        hints={[{ key: 'Enter', label: 'confirm' }]}
      />,
    )
    expect(confirmFrame).toContain(`${SYMBOLS.attention} Interrupt Task`)
    expect(confirmFrame).toContain('1. Stop current turn')

    const secretFrame = renderPlain(
      <FormField label="API Key" value="sk-super-secret-value" secret focused />,
    )
    expect(secretFrame).toContain('API Key')
    expect(secretFrame).toContain('•••••••••••••••••••••_')
    expect(secretFrame).not.toContain('sk-super-secret-value')

    const infoFrame = renderPlain(
      <InfoCard
        title="Data & Workspaces"
        width={60}
        rows={[
          { label: 'Data Dir', value: '~/.magic' },
          { label: 'Workspace [0]', value: '~/workspace/magic-code (default)' },
        ]}
      />,
    )
    assertNoBoxBordersOrIdeographicPadding(infoFrame)
    expect(infoFrame).toContain('Data & Workspaces')
    expect(infoFrame).toContain('Data Dir')
    expect(infoFrame).toContain('Esc back')
    expect(infoFrame).not.toContain('返回')
  })
})

describe('T1 Content adapters, renderers, and WorkGraphView', () => {
  test('parseMarkdown handles GFM, mermaid, and streaming unclosed syntax literally', () => {
    const partial = parseMarkdown('Hello **unclosed and `tick\n```ts\nconst x = 1')
    expect(partial.some((block) => block.kind === 'code')).toBe(false)
    expect(partial.some((block) => block.kind === 'paragraph')).toBe(true)

    const closed = parseMarkdown([
      '### Title',
      '',
      '> Quoted line',
      '',
      '```mermaid',
      'graph LR',
      '  A --> B',
      '```',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| val1 | val2 |',
    ].join('\n'))
    expect(closed.map((b) => b.kind)).toEqual(['heading', 'blockquote', 'code', 'table'])
    const codeBlock = closed[2]
    expect(codeBlock?.kind === 'code' && codeBlock.mermaid).toBe(true)
  })

  test('highlightCode tokenizes TypeScript and falls back on unknown languages', () => {
    const tsLines = highlightCode('const count = 42 // note', 'ts')
    expect(tsLines[0]?.some((tok) => tok.role === 'keyword')).toBe(true)
    expect(tsLines[0]?.some((tok) => tok.role === 'number')).toBe(true)
    expect(tsLines[0]?.some((tok) => tok.role === 'comment')).toBe(true)

    const theme = resolveTheme()
    expect(roleColor('keyword', theme)).toBe(theme.accent.purple)

    const unknownLines = highlightCode('plain text', 'nonexistent-lang-xyz')
    expect(unknownLines).toEqual([[{ text: 'plain text', role: 'plain' }]])
  })

  test('diff adapter computes word-level emphasis and unified line numbers', () => {
    const model = computeReplacementDiff(
      'const a = 1\nconst b = oldName\nconst c = 3',
      'const a = 1\nconst b = newName\nconst c = 3',
      { startLine: 10 },
    )
    expect(model.added).toBe(1)
    expect(model.removed).toBe(1)
    const delLine = model.lines.find((line) => line.kind === 'del')
    const addLine = model.lines.find((line) => line.kind === 'add')
    expect(delLine?.oldLine).toBe(11)
    expect(addLine?.newLine).toBe(11)
    expect(delLine?.spans.some((s) => s.emphasized && s.text.includes('old'))).toBe(true)
    expect(addLine?.spans.some((s) => s.emphasized && s.text.includes('new'))).toBe(true)

    const unified = parseUnifiedDiff('@@ -42,2 +42,2 @@\n-old\n+new\n ctx')
    expect(unified.lines.find((l) => l.kind === 'del')?.oldLine).toBe(42)
    expect(unified.lines.find((l) => l.kind === 'add')?.newLine).toBe(42)
    expect(unified.lines.find((l) => l.kind === 'context')?.newLine).toBe(43)
  })

  test('MarkdownView renders borderless table, DiffView truncates cleanly, MermaidView falls back to CodeBlock', () => {
    const mdFrame = renderPlain(
      <MarkdownView
        width={70}
        source={[
          '## Plan',
          '',
          '> Check carefully',
          '',
          '| Key | Value |',
          '| --- | --- |',
          '| Mode | Crisp |',
        ].join('\n')}
      />,
    )
    assertNoBoxBordersOrIdeographicPadding(mdFrame)
    expect(mdFrame).not.toContain('##')
    expect(mdFrame).toContain(`${SYMBOLS.quote} Check carefully`)
    expect(mdFrame).toContain('Key')
    expect(mdFrame).toContain('Mode')
    expect(mdFrame).toContain('Crisp')

    const diffFrame = renderPlain(
      <DiffView
        oldText={'a\nb\nc\nd\ne'}
        newText={'a\nx\ny\nz\ne'}
        maxLines={3}
        showSummary
      />,
    )
    expect(diffFrame).toContain('+3 -3 lines')
    expect(diffFrame).toContain('(Ctrl+O to expand)')

    const codeFrame = renderPlain(<CodeBlock code="const x = 1" lang="ts" />)
    expect(codeFrame).toContain('ts')
    expect(codeFrame).toContain('const x = 1')

    const mermaidFallback = renderPlain(
      <MermaidView source={'not a valid mermaid syntax %%%'} width={40} />,
    )
    expect(mermaidFallback).toContain('mermaid')
    expect(mermaidFallback).toContain('not a valid mermaid syntax %%%')
  })

  test('WorkGraphView groups stages, computes linkage, switches live/confirm modes, zero ASCII connectors', () => {
    const tasks: readonly BoardTask[] = [
      makeBoardTask('N1', { status: 'done', title: 'Audit shell' }),
      makeBoardTask('N2', { status: 'done', title: 'Check contracts' }),
      makeBoardTask('N3', {
        dependsOn: ['N1'],
        title: 'Implement theme',
        owner: 'coder-1',
        status: 'in_progress',
      }),
      makeBoardTask('N4', {
        dependsOn: ['N1', 'N2'],
        title: 'Migrate StatusBar',
        note: 'Run integration tests',
      }),
      makeBoardTask('N5', {
        dependsOn: ['N3', 'N4'],
        title: 'Final verify',
      }),
    ]

    const stages = groupTasksByStage(tasks)
    expect(stages.map((s) => s.tasks.map((n) => n.id))).toEqual([
      ['N1', 'N2'],
      ['N3', 'N4'],
      ['N5'],
    ])

    const cyclic: readonly BoardTask[] = [
      makeBoardTask('A', { dependsOn: ['B'] }),
      makeBoardTask('B', { dependsOn: ['A'] }),
    ]
    expect(groupTasksByStage(cyclic).length).toBeGreaterThan(0)

    const linked = linkedTasksOf(tasks, 'N4')
    expect([...linked.upstream].sort()).toEqual(['N1', 'N2'])
    expect([...linked.downstream]).toEqual(['N5'])

    const members: readonly CollaborationMemberView[] = [
      {
        member: {
          collabId: 'collab-1',
          name: 'coder-1',
          sessionId: 'sess-1',
          role: 'coder',
          state: 'working',
          workspaceMode: 'worktree',
          worktreePath: '/tmp/wt-coder-1',
          readonly: false,
          taskId: 'N3',
          readSeq: 1,
          lastPostSeq: 0,
          updatedAt: 1000,
        },
        merged: { state: 'running', action: 'editing' },
      },
    ]
    const messages: readonly BoardMessage[] = [
      { collabId: 'collab-1', seq: 1, sender: 'coordinator', content: '@coder-1 work on N3', mentions: ['coder-1'], createdAt: 1000 },
    ]

    const liveFrame = renderPlain(
      <Box width={96}>
        <WorkGraphView
          mode="live"
          tasks={tasks}
          selectedTaskId="N4"
          members={members}
          messages={messages}
        />
      </Box>,
    )
    assertNoBoxBordersOrIdeographicPadding(liveFrame)
    expect(liveFrame).toContain('Roster (1)')
    expect(liveFrame).toContain('@coder-1')
    expect(liveFrame).toContain('Stage 1 2/2')
    expect(liveFrame).toContain('Stage 2 0/2')
    expect(liveFrame).toContain('root')
    expect(liveFrame).toContain(`${SYMBOLS.arrowLeft} N1 N2`)
    expect(liveFrame).toContain(`${SYMBOLS.arrowUp} upstream`)
    expect(liveFrame).toContain(`${SYMBOLS.arrowDown} downstream`)
    expect(liveFrame).toContain('depends: N1, N2')
    expect(liveFrame).toContain('unlocks: N5')
    expect(liveFrame).toContain('note: Run integration tests')
    expect(liveFrame).toContain('Board (1)')
    expect(liveFrame).toContain('#1 @coordinator')

    const confirmFrame = renderPlain(
      <Box width={96}>
        <WorkGraphView
          mode="confirm"
          tasks={tasks}
          selectedTaskId="N4"
        />
      </Box>,
    )
    assertNoBoxBordersOrIdeographicPadding(confirmFrame)
    expect(confirmFrame).toContain('Stage 1 (2)')
    expect(confirmFrame).toContain('Stage 2 (2)')
    expect(confirmFrame).toContain('Stage 3 (1)')
  })
})
