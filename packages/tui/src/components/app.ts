import { Box, useApp, useInput, usePaste, useStdin, useStdout, useWindowSize } from 'ink'
import wrapAnsi from 'wrap-ansi'
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement, RefObject } from 'react'
import { useSyncExternalStore } from 'react'
import type { BtwKey } from '../boards/conversation/btw.ts'
import { roundDuration, durationText } from '../boards/conversation/round.ts'
import { planBlockOf, planBudgetOf } from '../boards/conversation/plan.ts'
import type { PlanBlock } from '../boards/conversation/plan.ts'
import { collaborationStatus } from '../boards/conversation/work-graph.ts'
import { statusLineCellsOf, statusLineColorOf } from '../boards/settings/config.ts'
import { toShellKeys, type ShellKey } from '../input.ts'
export { toShellKeys } from '../input.ts'
import { PULSE_MS } from '../motion.ts'
import { runBtwScreen, parseBtwKeys } from '../btw-screen.ts'
import { runScreen } from '../screen.ts'
import type { Shell } from '../shell.ts'
import { createShellStore, useShellSlice } from '../store/shellStore.ts'
import { overlaySliceEqual, resolveActiveOverlay, selectOverlaySlice } from '../store/overlaySlice.ts'
import { selectStatusSlice, statusSliceEqual } from '../store/statusSlice.ts'
import { ThemeProvider } from '../theme/context.tsx'
import { resolveTheme, SYMBOLS, type ThemeTokens } from '../theme/tokens.ts'
import { ComposerArea } from '../ui/composer/ComposerArea.tsx'
import { contextStripLinesOf } from '../ui/composer/ContextStrip.tsx'
import { COMPLETION_VISIBLE_COUNT } from '../ui/composer/CompletionMenu.tsx'
import { draftHeight } from '../ui/composer/TextEditor.tsx'
import { LiveMessages, SettledMessages } from '../ui/conversation/MessageList.tsx'
import { PlanBar } from '../ui/conversation/PlanBar.tsx'
import { Viewport } from '../ui/primitives/Viewport.tsx'
import type { LogRow, ShellView } from '../view.ts'
import {
  argHintOf,
  canUseBtw,
  commandsForView,
  isTargetOffline,
  presentedNoticeOf,
} from '../view.ts'
import { inlineReaderLayout } from '../ui/reader/TranscriptScreen.tsx'
import { detailWindowOf } from '../ui/overlays/panels/helpers.tsx'
import {
  backgroundDetailLayoutOf,
  boardPreviewWindowOf,
} from '../ui/overlays/panels/ps/psLayout.ts'
import { OverlayHost, overlayHeightOf } from '../ui/overlays/OverlayHost.tsx'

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
  const motionNow = view.spinnerStyle === 'off' ? null : now

  const { plan } = liveLayoutOf(view, safeColumns, safeRows)
  const maxDraft = maxDraftLines(safeRows)

  const activeOverlay = resolveActiveOverlay(view)
  const overlayActive = activeOverlay !== null
  const isPsOverlay = activeOverlay?.kind === 'ps'
    || (activeOverlay?.kind === 'reader' && view.dock.kind === 'picker' && view.dock.picker.source === 'collaboration-records')
  const statusSnapshot = collaborationStatus(view)
  const suppressBusyEsc = overlayActive && (statusSnapshot.state === 'working' || statusSnapshot.state === 'retrying')

  // Reserve space for bottom chrome so live rows never push the composer off-screen.
  const completionCount = view.dock.kind === 'input' && view.completion !== null
    ? Math.min(view.completion.candidates.length, COMPLETION_VISIBLE_COUNT) + 2
    : view.dock.kind === 'picker' && view.dock.picker.source === 'paths'
      ? Math.min(Math.max(1, view.dock.picker.rows.length), COMPLETION_VISIBLE_COUNT) + 2
      : 0
  const contextLines = contextStripLinesOf(view, { hideCollabStrip: isPsOverlay }) +
    (view.round?.end === null || view.voice != null ? 1 : 0)
  const planLines = plan.height
  const reservedBottom = chromeHeightOf(view, safeColumns) + contextLines + dockHeightOf(view, safeColumns, safeRows) + completionCount + planLines
  const liveMaxRows = Math.max(0, safeRows - 1 - reservedBottom)

  const dockContent = resolveDockOverride(view, safeColumns, safeRows, motionNow)
  const effectiveHome = view.targetContext?.origin.isRemote === true ? undefined : home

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
        home: effectiveHome,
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
          home: effectiveHome,
          now,
          expanded: false,
          maxRows: liveMaxRows,
        }),
        view.plan.plan !== null && view.plan.plan.steps.length > 0 && plan.height > 0
          ? h(PlanBar, {
              key: 'plan',
              plan: view.plan.plan,
              block: plan,
              collapsed: view.planCollapsed,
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
          statusSnapshot,
          now,
          dockOverride: dockContent.override,
          showEditor: dockContent.showEditor,
          hideCollabStrip: isPsOverlay,
          hideActivityHints: overlayActive,
          hideStatusHints: isPsOverlay || suppressBusyEsc,
          commandSpecs: commandsForView(view),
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
  if (resolveActiveOverlay(view) !== null) {
    return {
      override: h(OverlayHost, {
        key: 'overlay-host',
        view,
        columns,
        rows,
        maxDraftLines: maxDraftLines(rows),
        motionNow,
      }),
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
  const rest = Math.max(0, rows - 1 - chromeHeightOf(view, columns) - dockHeightOf(view, columns, dockRows))
  const priorContent = view.rows.length > 0 || (view.settled.length > 0 && view.settled.at(-1)?.kind !== 'banner')
  const roundHeight = active && rest > 0 ? (rest >= 5 ? (priorContent ? 3 : 2) : 1) : 0
  const plan = planBlockOf({
    plan: view.plan.plan,
    collapsed: view.planCollapsed,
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
  if (view.status.state === 'lost' || isTargetOffline(view) || run?.state === 'unknown' || run?.state === 'stopped' || run?.state === 'idle') {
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

export function dockHeightOf(view: ShellView, columns: number, rows = Number.POSITIVE_INFINITY): number {
  return dockContentHeightOf(view, columns, rows)
}

function dockContentHeightOf(view: ShellView, columns: number, rows: number): number {
  const overlayLines = overlayHeightOf(
    view,
    columns,
    rows,
    maxDraftLines(rows),
  )
  if (overlayLines !== null) {
    return overlayLines
  }

  const imageStrip = view.refs.some((ref) => ref.kind === 'image') ? 1 : 0
  return (
    draftHeight(view.draft, view.caret, columns, maxDraftLines(rows), argHintOf(view.draft, commandsForView(view))) +
    imageStrip +
    (view.inputPurpose === 'next' ? 1 : 0)
  )
}

const CHROME_LINES = 3

/** 与 `ComposerArea` 底部 `activeToast` / `exitArmed` 渲染完全同源的行高预算（含折行且不去重失配）。 */
function toastHeightOf(view: ShellView, columns?: number): number {
  const message = view.toast?.message ?? view.flash
  if (message !== null && message !== undefined) {
    if (columns === undefined || !Number.isFinite(columns)) return 1
    const textWidth = Math.max(1, columns - 4)
    return Math.max(1, wrapAnsi(message, textWidth, { trim: false, hard: true }).split('\n').length)
  }
  if (showsExitArmed(view)) {
    if (columns === undefined || !Number.isFinite(columns)) return 1
    const textWidth = Math.max(1, columns - 2)
    return Math.max(
      1,
      wrapAnsi(`${SYMBOLS.warn} Press Ctrl+C again to exit`, textWidth, { trim: false, hard: true }).split('\n').length,
    )
  }
  return 0
}

export function chromeHeightOf(view: ShellView, columns?: number): number {
  return CHROME_LINES + toastHeightOf(view, columns)
}

function flipBytes(rows: number): string {
  return '\n'.repeat(Math.max(1, Math.floor(rows))) + '\u001b[H'
}

// —— 活壳 ——

export type ActiveTerminalSuspend = {
  readonly done: Promise<void>
  readonly abort: () => void
}

export type TuiAppProps = {
  readonly shell: Shell
  readonly theme?: ThemeTokens | undefined
  readonly detectedAppearance?: 'dark' | 'light' | undefined
  readonly noColorEnv?: boolean | undefined
  readonly home?: string | undefined
  readonly onSuspendChange?: ((active: ActiveTerminalSuspend | null) => void) | undefined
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

export function TuiApp({ shell, theme, detectedAppearance, noColorEnv, home, onSuspendChange }: TuiAppProps) {
  const store = useMemo(() => createShellStore(shell), [shell])
  const overlaySlice = useShellSlice(store, selectOverlaySlice, overlaySliceEqual)
  const statusSlice = useShellSlice(store, selectStatusSlice, statusSliceEqual)
  const view = useSyncExternalStore(store.subscribe, store.getView)
  const resolvedTheme = useMemo(
    () => theme ?? resolveTheme({
      mode: view.themeMode,
      preset: view.themePreset,
      detected: detectedAppearance,
      noColorEnv,
    }),
    [theme, view.themeMode, view.themePreset, detectedAppearance, noColorEnv],
  )
  const windowSize = useWindowSize()
  const { exit, suspendTerminal, waitUntilRenderFlush } = useApp()
  const { stdout } = useStdout()
  const { stdin } = useStdin()
  const rawColumns = Math.max(20, windowSize.columns || 80)
  const ttyCols = stdout.isTTY === true && typeof stdout.columns === 'number' && stdout.columns > 0 ? stdout.columns : undefined
  const columns = ttyCols !== undefined ? Math.min(rawColumns, ttyCols) : rawColumns
  const rows = Math.max(8, windowSize.rows || 24)

  const pulseAt = useWaitingPulse(statusSlice.status.state, statusSlice.spinnerStyle === 'off')
  const pulsing = pulseAt !== null && Date.now() - pulseAt < PULSE_MS

  // I5: Main conversation uses ActivityBar's isolated internal timer; root clock only ticks
  // for legacy picker panels (`tone === 'run'`) until T4 replaces them.
  const panelRunning = overlaySlice.active !== null && view.dock.kind === 'picker' && statusSlice.spinnerStyle !== 'off' && view.dock.picker.rows.some((row) => row.tone === 'run')
  const now = useLiveClock(panelRunning || pulsing)

  const inScreen = useRef(false)
  const tearingDownRef = useRef(false)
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
    if (tearingDownRef.current || opening.current !== null || inScreen.current) return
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
    }).catch(() => {}).finally(() => {
      inScreen.current = false
      if (!interrupted) opening.current = null
      if (tearingDownRef.current) return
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

  const resolvedThemeRef = useRef(resolvedTheme)
  resolvedThemeRef.current = resolvedTheme
  const columnsRef = useRef(columns)
  columnsRef.current = columns
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  const btwAbortRef = useRef<AbortController | null>(null)
  const btwSyncClosingRef = useRef(false)
  const reopenBtwAfterCloseRef = useRef(false)
  const openScreenAfterCloseRef = useRef(false)

  const isBtwActive = (): boolean =>
    inScreen.current && btwAbortRef.current !== null && !btwSyncClosingRef.current && shell.getBtw() !== null

  const isOtherAltActive = (): boolean => inScreen.current && btwAbortRef.current === null

  const mapShellKeyToBtwKey = (key: ShellKey): BtwKey | null => {
    switch (key.kind) {
      case 'char':
        return { kind: 'text', text: key.char }
      case 'paste':
        return { kind: 'paste', text: key.text }
      case 'enter':
      case 'alt+enter':
        return { kind: 'enter' }
      case 'newline':
        return { kind: 'newline' }
      case 'tab':
        return { kind: 'tab' }
      case 'backspace':
        return { kind: 'backspace' }
      case 'delete':
        return { kind: 'delete' }
      case 'left':
        return { kind: 'left' }
      case 'right':
        return { kind: 'right' }
      case 'lineStart':
        return { kind: 'home' }
      case 'lineEnd':
        return { kind: 'end' }
      case 'up':
        return { kind: 'up' }
      case 'down':
        return { kind: 'down' }
      case 'escape':
        return { kind: 'escape' }
      case 'ctrl+p':
        return { kind: 'ctrl+p' }
      case 'ctrl+n':
        return { kind: 'ctrl+n' }
      case 'ctrl+c':
        return { kind: 'ctrl+c' }
      case 'ctrl+o':
        return { kind: 'ctrl+o' }
      case 'ctrl+v':
        return { kind: 'ctrl+v' }
      default:
        return null
    }
  }

  const btwKeyToMainShellKeys = (key: BtwKey): readonly ShellKey[] => {
    switch (key.kind) {
      case 'text':
        return [...key.text].map((char) => ({ kind: 'char' as const, char }))
      case 'paste':
        return [{ kind: 'paste', text: key.text }]
      case 'enter':
        return [{ kind: 'enter' }]
      case 'newline':
        return [{ kind: 'newline' }]
      case 'tab':
        return [{ kind: 'tab' }]
      case 'backspace':
        return [{ kind: 'backspace' }]
      case 'delete':
        return [{ kind: 'delete' }]
      case 'escape':
        return [{ kind: 'escape' }]
      case 'left':
        return [{ kind: 'left' }]
      case 'right':
        return [{ kind: 'right' }]
      case 'up':
        return [{ kind: 'up' }]
      case 'down':
        return [{ kind: 'down' }]
      case 'home':
      case 'ctrl+a':
        return [{ kind: 'lineStart' }]
      case 'end':
      case 'ctrl+e':
        return [{ kind: 'lineEnd' }]
      case 'ctrl+c':
        return [{ kind: 'ctrl+c' }]
      case 'ctrl+o':
        return [{ kind: 'ctrl+o' }]
      case 'ctrl+p':
        return [{ kind: 'ctrl+p' }]
      case 'ctrl+n':
        return [{ kind: 'ctrl+n' }]
      case 'ctrl+v':
        return [{ kind: 'ctrl+v' }]
      default:
        return []
    }
  }

  const dispatchBtwKeyFromCoalescedChunk = (btwKey: BtwKey): void => {
    if (shell.getBtw() === null) return
    const outcome = shell.btwKey(btwKey, {
      columns: Math.max(1, stdout.columns ?? columnsRef.current),
      screenRows: Math.max(1, stdout.rows ?? rowsRef.current),
    })
    if (outcome === 'close') {
      shell.closeBtw()
      btwSyncClosingRef.current = true
      reopenBtwAfterCloseRef.current = false
      btwAbortRef.current?.abort()
    }
  }

  const openBtwScreen = (): void => {
    const openedForkId = shell.getBtw()?.forkId
    if (tearingDownRef.current || inScreen.current || openedForkId === undefined) return
    inScreen.current = true
    btwSyncClosingRef.current = false
    const abortScreen = new AbortController()
    btwAbortRef.current = abortScreen
    const done = suspendTerminal(async () => {
      try {
        await runBtwScreen({
          stdin,
          stdout,
          shell,
          columns: () => stdout.columns ?? columnsRef.current,
          rows: () => stdout.rows ?? rowsRef.current,
          theme: () => resolvedThemeRef.current,
          signal: abortScreen.signal,
        })
      } finally {
        if (shell.getBtw()?.forkId === openedForkId) shell.closeBtw()
      }
    }).catch(() => {}).finally(() => {
      if (btwAbortRef.current === abortScreen) btwAbortRef.current = null
      btwSyncClosingRef.current = false
      onSuspendChange?.(null)
      inScreen.current = false
      if (tearingDownRef.current) {
        reopenBtwAfterCloseRef.current = false
        openScreenAfterCloseRef.current = false
        return
      }
      if (reopenBtwAfterCloseRef.current && shell.getBtw() !== null) {
        reopenBtwAfterCloseRef.current = false
        openScreenAfterCloseRef.current = false
        openBtwScreen()
        return
      }
      reopenBtwAfterCloseRef.current = false
      if (openScreenAfterCloseRef.current) {
        openScreenAfterCloseRef.current = false
        openScreen()
        return
      }
      if (!abortScreen.signal.aborted) {
        presentNotice(shell.getView())
      }
    })
    onSuspendChange?.({
      done,
      abort: () => {
        tearingDownRef.current = true
        reopenBtwAfterCloseRef.current = false
        openScreenAfterCloseRef.current = false
        abortScreen.abort()
      },
    })
  }

  const feed = (key: ShellKey): void => {
    if (isBtwActive()) {
      const mappedBtw = mapShellKeyToBtwKey(key)
      if (mappedBtw !== null) dispatchBtwKeyFromCoalescedChunk(mappedBtw)
      return
    }
    if (isOtherAltActive()) return
    const effect = shell.key(key.kind === 'up' || key.kind === 'down' ? { ...key, columns: stdout.columns ?? columns } : key)
    if (effect.exit) exit()
    if (effect.btw === true) {
      if (tearingDownRef.current) return
      openScreenAfterCloseRef.current = false
      if (inScreen.current) {
        btwSyncClosingRef.current = false
        reopenBtwAfterCloseRef.current = true
      } else {
        openBtwScreen()
      }
    } else if (effect.screen === true) {
      if (tearingDownRef.current) return
      if (inScreen.current) {
        reopenBtwAfterCloseRef.current = false
        openScreenAfterCloseRef.current = true
      } else {
        openScreen()
      }
    }
  }

  const dispatchCoalescedTail = (tail: string): void => {
    const btwKeys = parseBtwKeys(tail)
    for (const btwKey of btwKeys) {
      if (isBtwActive()) {
        if (btwKey.kind === 'text' && shell.getBtw()?.mode === 'browse') {
          const chars = [...btwKey.text]
          for (let idx = 0; idx < chars.length; idx += 1) {
            if (isBtwActive()) {
              if (shell.getBtw()?.mode === 'compose') {
                dispatchBtwKeyFromCoalescedChunk({ kind: 'text', text: chars.slice(idx).join('') })
                break
              }
              dispatchBtwKeyFromCoalescedChunk({ kind: 'text', text: chars[idx]! })
            } else if (!isOtherAltActive()) {
              feed({ kind: 'paste', text: chars.slice(idx).join('') })
              break
            } else {
              break
            }
          }
        } else {
          dispatchBtwKeyFromCoalescedChunk(btwKey)
        }
      } else if (!isOtherAltActive()) {
        for (const shellKey of btwKeyToMainShellKeys(btwKey)) {
          feed(shellKey)
        }
      }
    }
  }

  useInput((input, key) => {
    if (isOtherAltActive()) return
    if (isBtwActive()) {
      const extKey = key as { readonly home?: boolean; readonly end?: boolean }
      if (key.pageUp === true || key.pageDown === true) {
        dispatchBtwKeyFromCoalescedChunk({ kind: key.pageUp ? 'pageUp' : 'pageDown' })
        return
      }
      if (extKey.home === true) {
        dispatchBtwKeyFromCoalescedChunk({ kind: 'home' })
        return
      }
      if (extKey.end === true) {
        dispatchBtwKeyFromCoalescedChunk({ kind: 'end' })
        return
      }
      if (key.ctrl === true && (input === 'u' || input === 'd' || input === 'k' || input === 'a' || input === 'e')) {
        dispatchBtwKeyFromCoalescedChunk({ kind: `ctrl+${input}` as 'ctrl+u' | 'ctrl+d' | 'ctrl+k' | 'ctrl+a' | 'ctrl+e' })
        return
      }
      if (
        !key.ctrl &&
        !key.meta &&
        !key.escape &&
        !key.return &&
        !key.backspace &&
        !key.delete &&
        !key.tab &&
        !key.upArrow &&
        !key.downArrow &&
        !key.leftArrow &&
        !key.rightArrow &&
        input.length > 0
      ) {
        dispatchCoalescedTail(input)
        return
      }
      for (const mapped of toShellKeys(input, key)) {
        if (isBtwActive()) {
          const mappedBtw = mapShellKeyToBtwKey(mapped)
          if (mappedBtw !== null) dispatchBtwKeyFromCoalescedChunk(mappedBtw)
        } else if (!isOtherAltActive()) {
          feed(mapped)
        }
      }
      return
    }
    if (!key.ctrl && !key.meta && !key.return && !key.escape && input.includes('\r')) {
      const curView = shell.getView()
      if (curView.dock.kind === 'input' && canUseBtw(curView)) {
        const firstCr = input.indexOf('\r')
        const beforeCr = input.slice(0, firstCr)
        if (!beforeCr.includes('\n')) {
          const candidate =
            curView.draft.slice(0, curView.caret) + beforeCr + curView.draft.slice(curView.caret)
          if (/^\s*\/btw(?:\s+|$)/u.test(candidate)) {
            if (beforeCr.length > 0) feed({ kind: 'paste', text: beforeCr })
            feed({ kind: 'enter' })
            let tail = input.slice(firstCr + 1)
            if (tail.startsWith('\n')) tail = tail.slice(1)
            if (tail.length > 0 && isBtwActive()) {
              dispatchCoalescedTail(tail)
            }
            return
          }
        }
      }
    }
    if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined
      && (key.upArrow || key.downArrow || key.pageUp || key.pageDown)) {
      const reader = inlineReaderLayout(view.dock.picker.reader, columns, rows)
      const step = key.pageUp || key.pageDown ? Math.max(1, reader.height - 2) : 1
      feed({ kind: 'readerTop', top: Math.min(reader.maxTop, Math.max(0, reader.top + (key.upArrow || key.pageUp ? -step : step))) })
      return
    }
    if (key.pageUp === true || key.pageDown === true) {
      if (view.dock.kind === 'picker') {
        const picker = view.dock.picker
        if (picker.source === 'collaboration' || picker.source === 'background') {
          feed({ kind: key.pageDown ? 'pageDown' : 'pageUp', rows })
          return
        }
        if (picker.source === 'collaboration-board') {
          const win = boardPreviewWindowOf(picker, view, columns, rows)
          feed({
            kind: 'pickerDetailTop',
            top: Math.max(0, Math.min(win.maxTop, win.start + (key.pageDown ? 1 : -1) * win.step)),
          })
          return
        }
        if (picker.source === 'background-detail') {
          const win = backgroundDetailLayoutOf(picker, columns, rows).detail
          const step = Math.max(1, win.lines.length)
          const maxStart = Math.max(0, win.total - win.lines.length)
          feed({
            kind: 'pickerDetailTop',
            top: Math.max(0, Math.min(maxStart, win.start + (key.pageDown ? 1 : -1) * step)),
          })
          return
        }
        const maxHalf = Math.max(4, Math.floor((Math.max(8, rows) - 1) / 2))
        const detailMax = Math.max(2, Math.min(8, maxHalf - 4))
        const activeDetail = picker.detail !== undefined && picker.detail.length > 0
          ? picker.detail
          : picker.rows[picker.selected]?.detail
        const win = detailWindowOf(activeDetail, picker.detailTop, columns, detailMax)
        const step = Math.max(1, win.lines.length)
        const maxStart = Math.max(0, win.total - win.lines.length)
        feed({
          kind: 'pickerDetailTop',
          top: Math.max(0, Math.min(maxStart, win.start + (key.pageDown ? 1 : -1) * step)),
        })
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
    pulseAt: view.spinnerStyle === 'off' ? null : pulseAt,
    theme: resolvedTheme,
    home,
  })
}
