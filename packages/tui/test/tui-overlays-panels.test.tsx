import { describe, expect, test } from 'bun:test'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import { createVoiceEditor } from '../src/boards/settings/voice-config.ts'
import { dockHeightOf } from '../src/components/app.ts'
import { resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { OverlayHost, overlayHeightOf } from '../src/ui/overlays/OverlayHost.tsx'
import { WorktreeOverlay, worktreeOverlayHeight, type WorktreeEntry } from '../src/ui/overlays/panels/WorktreeOverlay.tsx'
import { createView, openPicker, type Picker, type PickerRow, type QuestionPrompt, type ShellView } from '../src/view.ts'
import { plain } from './screen.ts'
import { collaborationFixture } from './work-graph-fixture.ts'

const THEME = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

function renderHost(view: ShellView, columns: number, rows = 36): {
  readonly text: string
  readonly lineCount: number
} {
  const raw = renderToString(
    h(
      ThemeProvider,
      { theme: THEME, children: undefined },
      h(OverlayHost, {
        view,
        columns,
        rows,
        maxDraftLines: 8,
        motionNow: 0,
      }),
    ),
    { columns },
  )
  return { text: plain(raw), lineCount: raw.split('\n').length }
}

function assertCleanPanelFrame(text: string): void {
  expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼│┃]/u)
  expect(text).not.toMatch(/\+---|\|--/)
  expect(text).not.toContain('\u3000')
}

const SAMPLE_ROWS: readonly PickerRow[] = [
  { label: 'Alpha Item', meta: 'detail one', current: true, value: 'alpha', group: 'Primary' },
  { label: 'Beta Item', meta: 'detail two', current: false, value: 'beta', group: 'Primary' },
]

function viewWithPicker(picker: Picker, patch: Partial<ShellView> = {}): ShellView {
  return { ...openPicker(createView(), picker), ...patch }
}

describe('T4 · exhaustive overlay resolution (zero legacy-picker)', () => {
  const ALL_SOURCES: readonly Picker['source'][] = [
    'paths',
    'model-choice',
    'model-reasoning',
    'skills',
    'task',
    'input-purpose',
    'collaboration',
    'background',
    'background-detail',
    'collaboration-records',
    'config',
    'voice-config',
    'statusline',
    'session',
    'session-actions',
    'session-history',
    'paths-info',
    'model',
    'model-detail',
    'model-manual',
    'model-editor',
    'models-dev',
    'provider',
    'provider-detail',
    'vendor',
    'mcp',
    'web',
    'memory',
    'compact-status',
    'input-pending',
    'input-detail',
    'worktree',
    'schedule-inbox',
    'schedule-list',
    'schedule-runs',
  ]

  test('all Picker.source values map directly to typed non-legacy descriptors', () => {
    for (const source of ALL_SOURCES) {
      const view = viewWithPicker({ source, rows: SAMPLE_ROWS, selected: 0, filter: source === 'paths' ? '' : undefined })
      const resolved = resolveActiveOverlay(view)
      if (source === 'paths') {
        expect(resolved).toBeNull()
      } else {
        expect(resolved).not.toBeNull()
        expect(resolved?.kind).toBeDefined()
        expect((resolved as { kind: string }).kind).not.toBe('legacy-picker')
      }
    }
  })
})

describe('T4 · all mid-tier inline panels render border-free with height parity across 100 and 60 columns', () => {
  test('QuestionOverlay renders clean summary without legacy WorkGraphView and matches height budget', () => {
    const question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> = {
      kind: 'choice-input',
      requestId: 'q-confirm',
      session: 'origin',
      title: 'Confirm Action',
      summary: ['Summary line 1', 'Summary line 2'],
      approveLabel: 'Approve',
      feedbackLabel: 'Feedback / constraint',
      selected: 0,
      feedback: '',
      note: 'Proceed after confirmation.',
    }
    const base = createView()
    const view: ShellView = {
      ...base,
      question,
      collaboration: collaborationFixture,
    }
    for (const columns of [100, 60]) {
      const { text, lineCount } = renderHost(view, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('Confirm Action')
      expect(text).toContain('Summary line 1')
      expect(text).not.toContain('Stage 1')
      expect(lineCount).toBe(overlayHeightOf(view, columns, 36, 8)!)
      expect(dockHeightOf(view, columns, 36)).toBeGreaterThanOrEqual(lineCount)
    }
  })

  test('PsOverlay, ConfigOverlay, StatusLineOverlay, ResumeOverlay, and PathsInfoOverlay', () => {
    const cases: readonly { readonly name: string; readonly view: ShellView; readonly needle: string }[] = [
      {
        name: 'PsOverlay (collaboration)',
        view: viewWithPicker(
          {
            source: 'collaboration',
            rows: [
              { label: 't1 回调校验', meta: '', current: false, value: 'task:t1' },
              { label: 't2 补充复核', meta: '', current: false, value: 'task:t2' },
            ],
            selected: 0,
          },
          { collaboration: collaborationFixture },
        ),
        needle: '协作',
      },
      {
        name: 'ConfigOverlay',
        view: viewWithPicker({
          source: 'config',
          title: 'Settings',
          filter: 'mod',
          rows: SAMPLE_ROWS,
          selected: 0,
          hint: 'Use Enter to open',
        }),
        needle: 'Settings',
      },
      {
        name: 'Voice settings',
        view: viewWithPicker(createVoiceEditor().picker(createView(), 3)),
        needle: '转写后端',
      },
      {
        name: 'StatusLineOverlay',
        view: viewWithPicker({
          source: 'statusline',
          title: '状态栏定制',
          rows: [
            { label: '会话名', meta: '显示当前会话标题', current: true, value: 'session' },
            { label: '分支', meta: 'Git 分支与 worktree', current: false, value: 'branch' },
          ],
          selected: 0,
        }),
        needle: 'Preview',
      },
      {
        name: 'ResumeOverlay',
        view: viewWithPicker({
          source: 'session',
          title: 'Resume Session',
          filter: '',
          rows: SAMPLE_ROWS,
          detail: ['User prompt line', 'Assistant response preview line'],
          selected: 0,
        }),
        needle: 'Resume Session',
      },
      {
        name: 'PathsInfoOverlay',
        view: viewWithPicker({
          source: 'paths-info',
          title: 'Data & Workspaces',
          rows: [{ label: '返回', meta: '', current: false, value: 'back' }],
          detail: ['/Users/demo/.magic', '/Users/demo/workspace/app'],
          selected: 0,
        }),
        needle: 'Data & Workspaces',
      },
    ]

    for (const entry of cases) {
      for (const columns of [100, 60]) {
        const { text, lineCount } = renderHost(entry.view, columns, 36)
        assertCleanPanelFrame(text)
        expect(text).toContain(entry.needle)
        expect(lineCount).toBe(overlayHeightOf(entry.view, columns, 36, 8)!)
      }
    }
  })

  test('ModelManagerOverlay, McpOverlay, WebOverlay, MemoryOverlay, CompactOverlay, and PendingInputOverlay', () => {
    const cases: readonly { readonly name: string; readonly view: ShellView; readonly needle: string }[] = [
      {
        name: 'ModelManagerOverlay',
        view: viewWithPicker({
          source: 'models-dev',
          title: 'Models Catalog',
          filter: 'claude',
          rows: [{ label: 'claude-sonnet-4', meta: 'anthropic · 200k', current: true, value: 'claude-sonnet-4' }],
          detail: ['Provider: Anthropic', 'Context: 200,000 tokens'],
          selected: 0,
        }),
        needle: 'Models Catalog',
      },
      {
        name: 'McpOverlay',
        view: viewWithPicker({
          source: 'mcp',
          title: 'MCP Servers',
          rows: [{ label: 'github', meta: '可用 · stdio · 12 件工具', current: false, value: 'github' }],
          selected: 0,
          hint: 'github（stdio）· 可用\nEsc back',
        }),
        needle: 'Esc back',
      },
      {
        name: 'WebOverlay',
        view: viewWithPicker({
          source: 'web',
          title: 'Web Search & Fetch',
          rows: [{ label: 'deepseek', meta: '当前 · official', current: true, value: 'deepseek' }],
          selected: 0,
          hint: 'Search uses this connection',
        }),
        needle: 'Web Search & Fetch',
      },
      {
        name: 'MemoryOverlay (notes filter + preview)',
        view: viewWithPicker({
          source: 'memory',
          title: '工作笔记',
          memory: { mode: 'work' },
          filter: 'auth',
          rows: SAMPLE_ROWS,
          detail: ['MEMORY.md', '/tmp/.magic/MEMORY.md', 'Prefer token rotation tests'],
          selected: 0,
          hint: '本文件已读完整 · PgUp/PgDn 滚动',
        }),
        needle: 'filter: auth',
      },
      {
        name: 'CompactOverlay',
        view: viewWithPicker({
          source: 'compact-status',
          title: '本会话压缩请求',
          rows: [{ label: '正在整理笔记 · 查询结果', meta: '', current: false, value: 'query:req-1' }],
          selected: 0,
        }),
        needle: '本会话压缩请求',
      },
      {
        name: 'PendingInputOverlay',
        view: viewWithPicker({
          source: 'input-detail',
          title: '当前补充',
          detail: ['状态：待带入', 'Please check failing lint step too'],
          rows: [
            { label: '返回', meta: '', current: false, value: 'back' },
            { label: '撤回未消费输入', meta: '', current: false, value: 'withdraw:ref-1' },
          ],
          selected: 0,
        }),
        needle: 'Please check failing lint step too',
      },
    ]

    for (const entry of cases) {
      for (const columns of [100, 60]) {
        const { text, lineCount } = renderHost(entry.view, columns, 36)
        assertCleanPanelFrame(text)
        expect(text).toContain(entry.needle)
        expect(lineCount).toBe(overlayHeightOf(entry.view, columns, 36, 8)!)
      }
    }
  })

  test('WorktreeOverlay renders worktree entries with badge and matches height budget across 100 and 60 columns', () => {
    const worktrees: readonly WorktreeEntry[] = [
      { name: 'main', branch: 'main', path: '/workspace/magic-code', current: true },
      { name: 'tui-overhaul', branch: 'feat/tui-overhaul', path: '/workspace/.magic/wt/tui', occupiedBy: 'session-2' },
    ]
    for (const columns of [100, 60]) {
      const raw = renderToString(
        h(
          ThemeProvider,
          { theme: THEME, children: undefined },
          h(WorktreeOverlay, {
            worktrees,
            selectedIndex: 0,
            note: 'Switch branch or clean idle worktrees',
            columns,
            rows: 36,
          }),
        ),
        { columns },
      )
      const text = plain(raw)
      assertCleanPanelFrame(text)
      expect(text).toContain('Git Worktrees')
      expect(text).toContain('current')
      expect(raw.split('\n').length).toBe(
        worktreeOverlayHeight(worktrees, 0, columns, 36, 'Switch branch or clean idle worktrees'),
      )
    }
  })
})
