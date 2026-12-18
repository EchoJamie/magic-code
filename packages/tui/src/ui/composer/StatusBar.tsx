import { Box, Text } from 'ink'
import type { StatusLineCell, WorkContextSnapshot } from '@magic/protocol'
import stringWidth from 'string-width'
import type { ShellStatus, TargetStatusView } from '../../view.ts'
import { ThemeProvider, useTheme } from '../../theme/context.tsx'
import { resolveTheme, SYMBOLS, type ThemeTokens } from '../../theme/tokens.ts'
import { reasoningText } from '../../boards/capabilities/models.ts'
import { usageLabel } from '../../components/lines.ts'
import { clip } from './TextEditor.tsx'
import { KeyHints, type KeyHintItem } from '../primitives/KeyHints.tsx'

const CELL_GAP = 3
const PREVIEW_SEPARATOR = ' '.repeat(CELL_GAP)

export type StatusBarProps = {
  readonly status: ShellStatus
  readonly columns: number
  readonly cells: readonly StatusLineCell[]
  readonly color: boolean
  readonly workspace: string | null
  readonly branch?: string | null | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
  readonly targetContext?: WorkContextSnapshot | undefined
  readonly targetStatus?: TargetStatusView | null | undefined
}

type StyledCell = {
  readonly kind: StatusLineCell
  readonly text: string
  readonly color: string | undefined
}

function stateAnchorOf(
  state: ShellStatus['state'],
  theme: ThemeTokens,
): { readonly mark: string; readonly label: string; readonly color: string | undefined } {
  switch (state) {
    case 'idle':
      return { mark: SYMBOLS.dot, label: 'Ready', color: theme.semantic.ok }
    case 'working':
    case 'background':
      return { mark: SYMBOLS.dot, label: 'Working', color: theme.accent.brand }
    case 'waiting':
      return { mark: SYMBOLS.attention, label: 'Waiting', color: theme.semantic.warn }
    case 'retrying':
      return { mark: SYMBOLS.dot, label: 'Retrying', color: theme.semantic.warn }
    case 'error':
      return { mark: SYMBOLS.fail, label: 'Error', color: theme.semantic.danger }
    case 'lost':
      return { mark: SYMBOLS.warn, label: 'Offline', color: theme.semantic.danger }
  }
}

function contextColorOf(
  usage: number | null,
  window: number | null,
  theme: ThemeTokens,
): string | undefined {
  if (usage === null || window === null || window <= 0) return theme.accent.ref
  const pct = (usage / window) * 100
  if (pct >= 90) return theme.semantic.danger
  if (pct >= 75) return theme.semantic.warn
  return theme.accent.ref
}

function buildCells(
  status: ShellStatus,
  cells: readonly StatusLineCell[],
  workspace: string | null,
  branch: string | null,
  theme: ThemeTokens,
): readonly StyledCell[] {
  const out: StyledCell[] = []

  for (const kind of cells) {
    if (kind === 'session') {
      const value = status.session ?? 'New session'
      // **不在这里截**——会话名多长由预算说了算（`degradeLeftCells`）：窗口宽就全显示，
      // 挤了才按超长格裁短（曾经硬截 20 列，宽窗口右边全空也照样「…」，U 反馈）。
      if (value !== '') out.push({ kind, text: value, color: theme.text.secondary })
    } else if (kind === 'model') {
      if (status.model !== null && status.model !== '') {
        out.push({ kind, text: status.model, color: theme.accent.brand })
      }
    } else if (kind === 'reasoning') {
      if (status.reasoning !== null && status.reasoning !== '') {
        out.push({ kind, text: status.reasoning, color: theme.text.muted })
      }
    } else if (kind === 'branch') {
      if (branch !== null && branch !== '') {
        const text = branch.startsWith(SYMBOLS.branch) || branch.startsWith('⑂')
          ? branch
          : `${SYMBOLS.branch} ${branch}`
        out.push({ kind, text, color: theme.accent.purple })
      }
    } else if (kind === 'workspace') {
      if (workspace !== null && workspace !== '') {
        out.push({ kind, text: clip(workspace, 24), color: theme.text.muted })
      }
    } else if (kind === 'context') {
      const text = usageLabel(status.usage, status.window)
      if (text !== null && text !== '') {
        out.push({
          kind,
          text: `${text} ctx`,
          color: contextColorOf(status.usage, status.window, theme),
        })
      }
    }
  }

  return out
}

function defaultHintsFor(status: ShellStatus): readonly KeyHintItem[] {
  if (status.state === 'lost') {
    return [
      { key: '/connect', label: '' },
      { key: '^C', label: '' },
    ]
  }
  if (status.state === 'working' || status.state === 'retrying') {
    return [
      { key: 'Esc', label: 'stop' },
      { key: '^O', label: '' },
    ]
  }
  return [
    { key: '^O', label: 'log' },
    { key: '/', label: 'cmd' },
  ]
}

const CELL_DROP_PRIORITY: readonly StatusLineCell[] = [
  'workspace',
  'reasoning',
  'context',
  'branch',
  'session',
  'model',
]

/** 单格的「超长」软上限——超过它，预算挤时先裁短这一格而不是丢掉（会话名这类）。 */
const LONG_CELL_SOFT = 24
/** 裁短的保底列数（再窄也得看得出一两个字）。 */
const MIN_CELL = 4

/** 远端节点名徽标最大显示列数（超出按显示宽度裁短并补省略号，防止 60 列窄终端折行）。 */
const MAX_REMOTE_NODE_NAME_COLS = 16

function degradeLeftCells(
  cells: readonly StyledCell[],
  availableWidth: number,
  separatorWidth: number,
): readonly StyledCell[] {
  if (cells.length === 0 || availableWidth <= separatorWidth) return []
  let kept = [...cells]
  const totalWidth = (items: readonly StyledCell[]) =>
    items.reduce((sum, item) => sum + separatorWidth + stringWidth(item.text), 0)

  // **先裁超长格**——总宽放不下时，把明显超长的那一格（会话名 60 列之类）裁到与其它格
  // **共存**（只裁超出量）；裁完还挤才轮到丢格。曾几何时长会话名在挤的时候被整格丢掉、
  // 短格反而留着——倒挂。
  while (totalWidth(kept) > availableWidth) {
    const longest = kept.reduce((a, b) => (stringWidth(a.text) >= stringWidth(b.text) ? a : b))
    const overflow = totalWidth(kept) - availableWidth
    const target = Math.max(MIN_CELL, stringWidth(longest.text) - overflow)
    if (stringWidth(longest.text) <= LONG_CELL_SOFT || stringWidth(longest.text) <= target) break
    kept[kept.indexOf(longest)] = { ...longest, text: clip(longest.text, target) }
  }

  // **再丢格**——没有超长格可裁还挤（是「格多」不是「格长」），按既有优先序丢。
  while (kept.length > 1 && totalWidth(kept) > availableWidth) {
    let dropIndex = -1
    for (const candidate of CELL_DROP_PRIORITY) {
      const found = kept.findIndex((cell) => cell.kind === candidate)
      if (found !== -1) {
        dropIndex = found
        break
      }
    }
    if (dropIndex === -1) kept.pop()
    else kept.splice(dropIndex, 1)
  }

  const first = kept[0]
  if (first !== undefined && separatorWidth + stringWidth(first.text) > availableWidth) {
    const allowed = availableWidth - separatorWidth
    if (allowed < MIN_CELL) return []
    kept[0] = { ...first, text: clip(first.text, allowed) }
  }

  return kept
}

/**
 * Calm semantic status bar (design spec D7 / I2 / Scenario 1–3 & 8):
 * - Zero `·` separators; uses Flexbox `gap={3}` for breathing room.
 * - Semantic colors (state anchor, `accent.brand` model, `accent.purple` branch,
 *   context escalation ≥75% warn & ≥90% danger).
 * - Never wraps onto 2 lines on narrow terminals (60 cols).
 */
export function StatusBar({
  status,
  columns,
  cells,
  color,
  workspace,
  branch = null,
  hints,
  targetContext,
  targetStatus,
}: StatusBarProps) {
  const activeTheme = useTheme()
  const theme = color ? activeTheme : resolveTheme({ mode: 'no-color' })

  const anchor = stateAnchorOf(status.state, theme)
  const labelWithAmount = status.amount !== null ? `${anchor.label} ${status.amount}` : anchor.label
  const anchorText = `${anchor.mark} ${labelWithAmount}`
  const anchorWidth = stringWidth(anchorText)

  const targetBadge = (() => {
    if (targetContext?.origin.isRemote !== true) return null
    const matchingStatus = targetStatus?.nodeId === targetContext.origin.nodeId ? targetStatus : null
    const suffix = matchingStatus?.state === 'reconnecting'
      ? ' · 重连中'
      : matchingStatus?.state === 'offline'
        ? ' · 离线'
        : ''
    const maxBadgeCols = columns - 2 - anchorWidth - CELL_GAP
    if (maxBadgeCols < 4) return null
    const nameCap = Math.min(MAX_REMOTE_NODE_NAME_COLS, Math.max(2, maxBadgeCols - 2 - stringWidth(suffix)))
    const clippedName = clip(targetContext.origin.nodeName, nameCap)
    const text = clip(`[${clippedName}${suffix}]`, maxBadgeCols)
    if (matchingStatus?.state === 'reconnecting') {
      return { text, color: theme.semantic.warn }
    }
    if (matchingStatus?.state === 'offline') {
      return { text, color: theme.semantic.danger }
    }
    return { text, color: theme.accent.purple }
  })()
  const badgeWidth = targetBadge === null ? 0 : CELL_GAP + stringWidth(targetBadge.text)

  const rightHints = hints ?? defaultHintsFor(status)
  const hintTexts = rightHints
    .map((h) => (h.label ? `${h.key} ${h.label}` : h.key))
    .filter((t) => t !== '')
  const rightWidth = hintTexts.length === 0
    ? 0
    : hintTexts.reduce((sum, t) => sum + stringWidth(t), 0) + Math.max(0, hintTexts.length - 1) * 2 + 2

  const allLeft = buildCells(status, cells, workspace, branch, theme)
  const fullAvailable = Math.max(0, columns - 2 - anchorWidth - badgeWidth)
  const canFitWithRight = rightWidth > 0 && fullAvailable >= rightWidth + (allLeft[0] ? CELL_GAP + stringWidth(allLeft[0].text) : 0)
  const leftBudget = canFitWithRight ? Math.max(0, fullAvailable - rightWidth) : fullAvailable
  const visibleLeft = degradeLeftCells(allLeft, leftBudget, CELL_GAP)
  const visibleLeftWidth = visibleLeft.reduce((sum, item) => sum + CELL_GAP + stringWidth(item.text), 0)
  const fitsWithRight = canFitWithRight && visibleLeftWidth + rightWidth <= fullAvailable

  return (
    <ThemeProvider theme={theme}>
      <Box flexDirection="row" justifyContent="space-between" paddingX={1} width={columns}>
        <Box flexDirection="row" gap={CELL_GAP} flexShrink={1}>
          <Box flexShrink={0}>
            <Text color={anchor.color} bold>{anchor.mark}</Text>
            <Text color={anchor.color}>{` ${labelWithAmount}`}</Text>
          </Box>
          {targetBadge !== null ? (
            <Box flexShrink={0}>
              <Text color={targetBadge.color} bold wrap="truncate-end">{targetBadge.text}</Text>
            </Box>
          ) : null}
          {visibleLeft.map((cell, idx) => (
            <Text key={`${cell.kind}:${idx}`} color={cell.color} wrap="truncate-end">
              {cell.text}
            </Text>
          ))}
        </Box>
        {fitsWithRight ? (
          <Box flexShrink={0}>
            <KeyHints
              items={rightHints.map((item) => ({ key: item.key, label: item.label }))}
              gap={2}
            />
          </Box>
        ) : null}
      </Box>
    </ThemeProvider>
  )
}

/**
 * Cross-platform macOS settings preview generator (design spec D1 / I6):
 * Keeps the exact wire shape expected by `apps/macos/MagicCode/Runtime/NativeSettings.swift`
 * and `packages/tui/test/tui-main-zones.test.tsx`.
 */
export function statusLinePreview(
  config: { readonly cells: readonly StatusLineCell[]; readonly color?: boolean },
  columns: number,
  reduced: boolean,
) {
  const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })
  const colorOn = config.color !== false
  const tint = (value: string | undefined): string | null => (colorOn && value !== undefined ? value : null)

  const status: ShellStatus = {
    state: 'working',
    amount: null,
    session: '设置示例',
    model: 'Spell',
    reasoning: reasoningText({ mode: 'default' }),
    usage: 12400,
    window: 200000,
    hint: '',
  }

  const anchor = stateAnchorOf('working', theme)
  const stateWidth = stringWidth(`${anchor.mark} ${anchor.label}`)
  const available = columns - 2 - stateWidth
  const built = buildCells(status, config.cells, '/示例/项目', '⎇ main', theme)
  const degraded = degradeLeftCells(built, available, PREVIEW_SEPARATOR.length)

  const cellSegments = degraded.map((cell) => ({
    text: `${PREVIEW_SEPARATOR}${cell.text}`,
    color: tint(cell.color),
  }))

  const segments = [
    { text: anchor.mark, dynamic: true },
    { text: ` ${anchor.label}`, color: tint(anchor.color) },
    ...cellSegments,
  ]

  const text = segments.map((s) => s.text).join('')
  const staticColor = tint(anchor.color)
  const colors = Array.from({ length: 10 }, () => (reduced ? staticColor : staticColor))

  return {
    text,
    columns,
    segments,
    colors,
    separator: PREVIEW_SEPARATOR,
    fixed: '',
  }
}
