import { Box, Text, useApp, useInput, usePaste, useStdin, useStdout, useWindowSize } from 'ink'
import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactElement, RefObject } from 'react'
import { useSyncExternalStore } from 'react'
import { roundDuration, durationText } from '../boards/conversation/round.ts'
import { planBlockOf, planBudgetOf, planScrolled } from '../boards/conversation/plan.ts'
import type { PlanBlock } from '../boards/conversation/plan.ts'
import { collaborationStatus } from '../boards/conversation/work-graph.ts'
import { statusLineCellsOf, statusLineColorOf } from '../boards/settings/config.ts'
import { toShellKeys, type ShellKey } from '../input.ts'
export { toShellKeys } from '../input.ts'
import { PULSE_MS } from '../motion.ts'
import { runScreen } from '../screen.ts'
import type { Shell } from '../shell.ts'
import { ThemeProvider } from '../theme/context.tsx'
import { resolveTheme, type ThemeTokens } from '../theme/tokens.ts'
import { ComposerArea } from '../ui/composer/ComposerArea.tsx'
import { COMPLETION_VISIBLE_COUNT } from '../ui/composer/CompletionMenu.tsx'
import { clip, draftHeight } from '../ui/composer/TextEditor.tsx'
import { LiveMessages, SettledMessages } from '../ui/conversation/MessageList.tsx'
import { PlanBar } from '../ui/conversation/PlanBar.tsx'
import { Viewport } from '../ui/primitives/Viewport.tsx'
import type { LogRow, ShellView } from '../view.ts'
import {
  COMMANDS,
  argHintOf,
  presentedNoticeOf,
} from '../view.ts'
import { PALETTE, wrap } from './lines.ts'
import { PickerList, hintLines, pickerBudget, pickerLayout, tabLines, titleLines } from './picker.ts'
import { PromptLine } from './prompt.ts'
import { readerLayout, RecordReader } from './reader.ts'

export type AppViewProps = {
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
  readonly now?: number | null
  readonly pulseAt?: number | null
  readonly theme?: ThemeTokens | undefined
  readonly home?: string | undefined
}

const DEFAULT_THEME = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

/**
 * Main screen pure view (T2):
 * - Settled turns in `<Static>` (scrollback & native copy intact, I3)
 * - Dynamic viewport (`<Viewport>` `maxHeight={rows - 1}`, I4) holding:
 *   LiveMessages -> PlanBar (linear Todo) -> ComposerArea (ContextStrip + ActivityBar +
 *   Divider + TextEditor/Dock + Divider + CompletionMenu + StatusBar + Toast).
 */
export function AppView({
  view,
  columns,
  rows,
  now = null,
  theme = DEFAULT_THEME,
  home,
}: AppViewProps) {
  const safeColumns = Math.max(20, columns || 80)
  const safeRows = Math.max(8, rows || 24)
  const motionNow = view.reducedMotion ? null : now

  const { plan } = liveLayoutOf(view, safeColumns, safeRows)
  const maxDraft = maxDraftLines(safeRows)

  // Reserve space for bottom chrome so live rows never push the composer off-screen.
  const completionCount = view.dock.kind === 'input' && view.completion !== null
    ? Math.min(view.completion.candidates.length, COMPLETION_VISIBLE_COUNT) + 2
    : view.dock.kind === 'picker' && view.dock.picker.source === 'paths'
      ? Math.min(Math.max(1, view.dock.picker.rows.length), COMPLETION_VISIBLE_COUNT) + 2
      : 0
  const contextLines = (view.goal != null ? 1 : 0) +
    (view.background?.unknown === true || (view.background?.commands.length ?? 0) > 0 || (view.collaboration?.collaboration !== undefined && (view.collaboration.members.length > 1 || (view.collaboration.workGraph?.length ?? 0) > 0)) ? 1 : 0) +
    view.queued.length +
    (view.round?.end === null || view.voice != null ? 1 : 0)
  const planLines = plan.height > 0 ? plan.height + 1 : 0
  const reservedBottom = 3 + contextLines + dockHeightOf(view, safeColumns, safeRows) + completionCount + planLines
  const liveMaxRows = Math.max(0, safeRows - 1 - reservedBottom)

  const dockContent = resolveDockOverride(view, safeColumns, safeRows, motionNow)

  return h(
    ThemeProvider,
    { theme, children: undefined },
    h(
      Box,
      { flexDirection: 'column' },
      h(SettledMessages, {
        key: `settled:${view.page}`,
        view,
        columns: safeColumns,
        home,
        now,
        expanded: false,
      }),
      h(
        Viewport,
        { key: 'viewport', columns: safeColumns, rows: safeRows, children: undefined },
        h(LiveMessages, {
          key: 'live',
          view,
          columns: safeColumns,
          home,
          now,
          expanded: false,
          maxRows: liveMaxRows,
        }),
        view.plan.plan !== null && view.plan.plan.steps.length > 0 && plan.height > 0
          ? h(PlanBar, {
              key: 'plan',
              plan: view.plan.plan,
              collapsed: view.planCollapsed,
              top: view.planTop,
              maxVisible: Math.max(1, Math.min(6, safeRows - 10)),
              columns: safeColumns,
            })
          : null,
        h(ComposerArea, {
          key: 'composer-area',
          view,
          columns: safeColumns,
          maxDraftLines: maxDraft,
          maxCompletionRows: Math.max(1, Math.min(COMPLETION_VISIBLE_COUNT, safeRows - 7)),
          statusCells: statusLineCellsOf(view.statusLine),
          statusColor: statusLineColorOf(view.statusLine),
          statusSnapshot: collaborationStatus(view),
          now,
          dockOverride: dockContent.override,
          showEditor: dockContent.showEditor,
          commandSpecs: COMMANDS,
        }),
      ),
    ),
  )
}

function resolveDockOverride(
  view: ShellView,
  columns: number,
  rows: number,
  motionNow: number | null,
): { readonly override: ReactElement | readonly ReactElement[] | null; readonly showEditor: boolean } {
  if (view.question != null && (view.question.kind === 'secret-auth' || view.dock.kind === 'input')) {
    return { override: questionLinesOf(view.question, columns), showEditor: false }
  }

  if (view.dock.kind === 'prompt') {
    return {
      override: h(PromptLine, {
        key: 'prompt',
        prompt: view.dock.prompt,
        columns,
        maxLines: maxDraftLines(rows),
      }),
      showEditor: false,
    }
  }

  if (view.dock.kind === 'picker') {
    if (view.dock.picker.reader !== undefined) {
      return {
        override: h(RecordReader, { key: 'reader', reader: view.dock.picker.reader, columns, rows }),
        showEditor: false,
      }
    }
    if (view.dock.picker.source === 'paths') {
      return { override: null, showEditor: true }
    }
    return {
      override: h(PickerList, { key: 'picker', picker: view.dock.picker, columns, rows, now: motionNow }),
      showEditor: false,
    }
  }

  if (view.archived) {
    return {
      override: h(
        Box,
        { paddingX: 1 },
        h(
          Text,
          { color: PALETTE.warn },
          clip('Archived session   Ctrl+G restore / view draft   /resume switch   Ctrl+O log', columns - 2),
        ),
      ),
      showEditor: false,
    }
  }

  return { override: null, showEditor: true }
}

export function liveLayoutOf(
  view: ShellView,
  columns: number,
  rows: number,
): { readonly plan: PlanBlock; readonly rest: number; readonly roundHeight: number; readonly planGap: number; readonly dockRows: number } {
  const active = view.round !== null && view.round.end === null
  const dockRows = active ? Math.max(4, rows - 3) : rows
  const rest = Math.max(0, rows - 1 - chromeHeightOf(view) - dockHeightOf(view, columns, dockRows))
  const priorContent = view.rows.length > 0 || (view.settled.length > 0 && view.settled.at(-1)?.kind !== 'banner')
  const roundHeight = active && rest > 0 ? (rest >= 5 ? (priorContent ? 3 : 2) : 1) : 0
  const plan = planBlockOf({
    plan: view.plan.plan,
    collapsed: view.planCollapsed,
    top: view.planTop,
    columns,
    budget: planBudgetOf(Math.max(0, rest - roundHeight - 2)),
  })
  const planGap = plan.height > 0
    ? (roundHeight >= 2 || !priorContent ? 1 : 2)
    : !active && view.settled.at(-1)?.kind === 'round' && rest > 0 ? 1 : 0
  return { plan, rest, roundHeight, planGap, dockRows }
}

function descriptionInFragment(text: string): string | undefined {
  const match = /"description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (match === null) return undefined
  try {
    const decoded = JSON.parse(`"${match[1]}"`)
    return typeof decoded === 'string' && decoded.trim() !== '' ? decoded.trim() : undefined
  } catch {
    return undefined
  }
}

function actionOf(row: Extract<LogRow, { kind: 'tool' }>): string {
  const args = row.args
  if (args === null) return descriptionInFragment(row.argsText) ?? row.name
  const description = args['description']
  if (typeof description === 'string' && description.trim() !== '') return description.trim()
  const command = args['command'] ?? args['cmd']
  if (typeof command === 'string') {
    const first = command.split('\n', 1)[0]?.trim() ?? ''
    if (first !== '') return first
  }
  return row.name
}

export function roundLineText(view: ShellView, now: number | null): string | null {
  const round = view.round
  if (round === null || round.end !== null) return null
  const run = view.runs.find((one) => one.session === view.sessionId)
  if (view.status.state === 'lost' || run?.state === 'unknown' || run?.state === 'stopped' || run?.state === 'idle') {
    return '■ 本轮状态待确认'
  }
  const elapsed = roundDuration(round, view.turnDuration, now)
  const clock = elapsed === null ? '' : ` · ${durationText(elapsed)}${view.turnDuration === 'active' ? '（不含等待）' : ''}`
  if (run?.state === 'stopping') return `■ 正在停止${clock}`
  if (round.waiting.length > 0) return `◊ 等待你${clock}`
  const running = view.rows.filter((row): row is Extract<LogRow, { kind: 'tool' }> => row.kind === 'tool' && row.state === 'running')
  if (running.length > 1) return `● ${running.length} 条命令在跑${clock}`
  const current = running[0]
  if (current !== undefined) return `● ${actionOf(current)}${clock}`
  return `● thinking...${elapsed === null ? '' : ` ${Math.floor(elapsed / 1000)}s${view.turnDuration === 'active' ? '（不含等待）' : ''}`}`
}

export function breathingOf(view: ShellView, block: PlanBlock): boolean {
  return view.status.state === 'working' && block.hasRunning
}

function showsExitArmed(view: ShellView): boolean {
  return view.exitArmed
}

function maxDraftLines(rows: number): number {
  return Math.max(1, Math.floor(rows / 2))
}

function questionLinesOf(question: import('../view.ts').QuestionPrompt, columns: number): readonly ReactElement[] {
  const width = Math.max(1, columns)
  if (question.kind === 'secret-auth') {
    const mask = '•'.repeat(Math.min(question.masked, 64))
    return [
      h(Text, { key: 'question:title', color: PALETTE.warn }, clip(`sudo auth   ${question.command}`, width)),
      h(Text, { key: 'question:input', color: PALETTE.warn }, `Password ${mask}${question.busy === true ? ' (verifying…)' : ''}`),
      h(Text, { key: 'question:hint', color: PALETTE.dim }, clip(
        question.error ?? 'Enter confirm   Esc cancel   input never echoed or stored',
        width,
      )),
    ]
  }
  return [
    h(Text, { key: 'question:title', color: PALETTE.user }, clip(`◆ ${question.title}`, width)),
    ...question.summary.slice(0, 6).map((line, index) =>
      h(Text, { key: `question:sum:${index}`, color: PALETTE.dim }, clip(`  ${line}`, width)),
    ),
    ...(question.summary.length > 6
      ? [h(Text, { key: 'question:more', color: PALETTE.dim }, `  … +${question.summary.length - 6} nodes`)]
      : []),
    h(Text, { key: 'question:opt0', color: question.selected === 0 ? PALETTE.user : PALETTE.fg },
      clip(`${question.selected === 0 ? '❯' : ' '} 1. ${question.approveLabel}`, width)),
    h(Text, { key: 'question:opt1', color: question.selected === 1 ? PALETTE.user : PALETTE.fg },
      clip(`${question.selected === 1 ? '❯' : ' '} 2. ${question.feedbackLabel}: ${question.feedback === '' ? '(type changes directly)' : question.feedback}`, width)),
    h(Text, { key: 'question:hint', color: question.note === undefined ? PALETTE.dim : PALETTE.warn },
      clip(question.note ?? 'Enter submit   Type feedback   ↑↓ select   Esc clear', width)),
  ]
}

export function dockHeightOf(view: ShellView, columns: number, rows = Number.POSITIVE_INFINITY): number {
  return dockContentHeightOf(view, columns, rows)
}

function dockContentHeightOf(view: ShellView, columns: number, rows: number): number {
  const flash = view.flash === null ? 0 : 1
  if (view.archived && view.dock.kind === 'input') return 1 + flash
  if (view.question != null && (view.question.kind === 'secret-auth' || view.dock.kind === 'input')) {
    return questionLinesOf(view.question, columns).length + flash
  }

  if (view.dock.kind === 'prompt') {
    const note = view.dock.prompt.note === undefined
      ? 0
      : wrap(view.dock.prompt.note, Math.max(1, columns - 5)).length
    return 1 + draftHeight(view.dock.prompt.display, view.dock.prompt.caret, columns, maxDraftLines(rows)) + note + flash
  }

  if (view.dock.kind === 'picker') {
    if (view.dock.picker.reader !== undefined) {
      return readerLayout(view.dock.picker.reader, columns, rows).height + flash
    }
    if (view.dock.picker.source === 'paths') {
      return draftHeight(view.draft, view.caret, columns, maxDraftLines(rows)) + flash
    }
    const candidates = pickerLayout(
      view.dock.picker,
      pickerBudget(view.dock.picker, columns, rows),
      columns,
    ).height
    const hint = hintLines(view.dock.picker, columns).length
    const title = titleLines(view.dock.picker, columns) + tabLines(view.dock.picker)
    return candidates + hint + title + flash
  }

  const imageStrip = view.refs.some((ref) => ref.kind === 'image') ? 1 : 0
  return (
    draftHeight(view.draft, view.caret, columns, maxDraftLines(rows), argHintOf(view.draft)) +
    imageStrip +
    (view.inputPurpose === 'next' ? 1 : 0) +
    flash
  )
}

const CHROME_LINES = 3

export function chromeHeightOf(view: ShellView): number {
  return CHROME_LINES + (showsExitArmed(view) ? 1 : 0)
}

function flipBytes(rows: number): string {
  return '\n'.repeat(Math.max(1, Math.floor(rows))) + '\u001b[H'
}

// —— 活壳 ——

export type TuiAppProps = {
  readonly shell: Shell
  readonly theme?: ThemeTokens | undefined
  readonly home?: string | undefined
}

const TICK_MS = 200

function useWaitingPulse(state: ShellView['status']['state'], reduced: boolean): number | null {
  const [at, setAt] = useState<number | null>(null)
  useEffect(() => {
    if (reduced || state !== 'waiting') {
      setAt(null)
      return
    }
    setAt(Date.now())
  }, [state, reduced])
  return at
}

function useLiveClock(active: boolean): number | null {
  const [now, setNow] = useState<number | null>(null)
  useEffect(() => {
    if (!active) {
      setNow(null)
      return
    }
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function useFlipOnNewPage(shell: Shell, rows: number, inScreen: RefObject<boolean>): void {
  const { write } = useStdout()
  const flipped = useRef<number | null>(null)
  const height = useRef(rows)

  useEffect(() => {
    height.current = rows
  }, [rows])

  useEffect(() => {
    flipped.current = shell.getView().page
    return shell.subscribe(() => {
      const next = shell.getView()
      if (next.page === flipped.current) return
      flipped.current = next.page
      if (inScreen.current) return
      write(flipBytes(height.current))
    })
  }, [shell, write, inScreen])
}

export function TuiApp({ shell, theme, home }: TuiAppProps) {
  const view = useSyncExternalStore(shell.subscribe, shell.getView)
  const windowSize = useWindowSize()
  const { exit, suspendTerminal, waitUntilRenderFlush } = useApp()
  const { stdout } = useStdout()
  const { stdin } = useStdin()
  const rawColumns = Math.max(20, windowSize.columns || 80)
  const ttyCols = stdout.isTTY === true && typeof stdout.columns === 'number' && stdout.columns > 0 ? stdout.columns : undefined
  const columns = ttyCols !== undefined ? Math.min(rawColumns, ttyCols) : rawColumns
  const rows = Math.max(8, windowSize.rows || 24)
  const { plan } = liveLayoutOf(view, columns, rows)

  const pulseAt = useWaitingPulse(view.status.state, view.reducedMotion)
  const pulsing = pulseAt !== null && Date.now() - pulseAt < PULSE_MS

  // I5: Main conversation uses ActivityBar's isolated internal timer; root clock only ticks
  // for legacy picker panels (`tone === 'run'`) until T4 replaces them.
  const panelRunning = view.dock.kind === 'picker' && !view.reducedMotion && view.dock.picker.rows.some((row) => row.tone === 'run')
  const now = useLiveClock(panelRunning || pulsing)

  const inScreen = useRef(false)
  const presented = useRef(new Set<string>())
  const presentNotice = (shown: ShellView): (() => void) | undefined => {
    if (inScreen.current) return
    const id = presentedNoticeOf(shown)
    if (id === undefined || presented.current.has(id)) return
    let cancelled = false
    void waitUntilRenderFlush().then(() => {
      const current = shell.getView()
      if (cancelled || inScreen.current || current.page !== shown.page || current.sessionId !== shown.sessionId
        || presentedNoticeOf(current) !== id || presented.current.has(id)) return
      if (shell.presented([id])) presented.current.add(id)
    })
    return () => { cancelled = true }
  }
  useEffect(() => presentNotice(view), [view, shell, waitUntilRenderFlush])

  useFlipOnNewPage(shell, rows, inScreen)

  const opening = useRef<ShellView['dock'] | null>(null)
  const openScreen = (): void => {
    if (opening.current !== null) return
    opening.current = shell.getView().dock
    inScreen.current = true

    const reader = shell.getView().dock.kind === 'picker'
      ? (shell.getView().dock as Extract<ShellView['dock'], { readonly kind: 'picker' }>).picker.reader
      : undefined
    let top = reader?.top ?? -1
    const action = false
    const interrupted = false
    void suspendTerminal(async () => {
      try {
        top = await runScreen({
          stdin,
          stdout,
          turnDuration: () => shell.getView().turnDuration,
          read: () => {
            const latest = shell.getView()
            return {
              rows: reader === undefined ? [...latest.settled, ...latest.rows] : latest.dock.kind === 'picker' ? latest.dock.picker.reader?.rows ?? reader.rows : reader.rows,
              columns: stdout.columns ?? columns,
              screenRows: stdout.rows ?? rows,
              title: reader === undefined ? latest.status.session ?? '当前工作' : latest.dock.kind === 'picker' ? latest.dock.picker.reader?.title : reader.title,
              notice: latest.flash ?? undefined,
            }
          },
          subscribe: shell.subscribe,
          startTop: top,
          title: reader?.title ?? shell.getView().status.session ?? '当前工作',
          retry: reader?.key.startsWith('session:') ? () => { shell.key({ kind: 'enter' }) } : undefined,
          attach: (material) => shell.attachMaterial(material),
          exportImage: (material) => shell.exportMaterial(material),
        })
      } finally {
        if (reader !== undefined && !action) {
          shell.key({ kind: 'readerTop', top })
          if (!interrupted) shell.key({ kind: 'escape' })
        }
      }
    }).finally(() => {
      inScreen.current = false
      if (!interrupted) opening.current = null
      const dock = shell.getView().dock
      if (dock.kind === 'picker' && dock.picker.reader !== undefined) openScreen()
      else presentNotice(shell.getView())
    })
  }

  const readerKey = view.dock.kind === 'picker' ? view.dock.picker.reader?.key : undefined
  useEffect(() => {
    if (inScreen.current) return
    const previous = opening.current
    if (previous !== null) {
      const restored = previous === view.dock || (previous.kind === 'picker' && view.dock.kind === 'picker' && previous.picker.reader?.key !== undefined && previous.picker.reader.key === readerKey)
      if (!restored) return
      opening.current = null
      openScreen()
    } else if (readerKey !== undefined) {
      openScreen()
    }
  }, [view.dock, readerKey])

  useEffect(() => {
    if (!view.leaving) return
    const timer = setTimeout(() => exit(), 0)
    return () => clearTimeout(timer)
  }, [view.leaving, exit])

  const feed = (key: ShellKey): void => {
    const effect = shell.key(key.kind === 'up' || key.kind === 'down' ? { ...key, columns: stdout.columns ?? columns } : key)
    if (effect.exit) exit()
    if (effect.screen === true) openScreen()
  }

  useInput((input, key) => {
    if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined
      && (key.upArrow || key.downArrow || key.pageUp || key.pageDown)) {
      const reader = readerLayout(view.dock.picker.reader, columns, rows)
      const step = key.pageUp || key.pageDown ? Math.max(1, reader.height - 2) : 1
      feed({ kind: 'readerTop', top: Math.min(reader.maxTop, Math.max(0, reader.top + (key.upArrow || key.pageUp ? -step : step))) })
      return
    }
    if (key.pageUp === true || key.pageDown === true) {
      if (view.dock.kind === 'picker') {
        const picker = view.dock.picker
        const layout = pickerLayout(picker, pickerBudget(picker, columns, rows), columns)
        feed({
          kind: 'pickerDetailTop',
          top: Math.max(0, Math.min(layout.detailTotal - layout.detailSize, layout.detailTop + (key.pageDown ? 1 : -1) * Math.max(1, layout.detailSize))),
        })
        return
      }
      if (plan.window !== null) {
        feed({ kind: 'planTop', top: planScrolled(plan.window, key.pageDown === true ? 1 : -1) })
      }
      return
    }

    for (const mapped of toShellKeys(input, key)) feed(mapped)
  })

  usePaste((text) => feed({ kind: 'paste', text }))

  return h(AppView, {
    view,
    columns,
    rows,
    now,
    pulseAt: view.reducedMotion ? null : pulseAt,
    theme,
    home,
  })
}
