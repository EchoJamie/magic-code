import { Box, Text } from 'ink'
import { wrap } from '../../../components/lines.ts'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker } from '../../../view.ts'
import { selectWindowOf, type SelectListItem } from '../../primitives/SelectList.tsx'
import { cleanMeta, pickerNoteOf } from '../quick/helpers.ts'

export { cleanMeta, pickerNoteOf }

/**
 * Exact vertical row count matching `<SelectList />` (including group headers and `marginTop`).
 */
export function selectListHeightOf(
  items: readonly SelectListItem<unknown>[],
  selectedIndex: number,
  visibleCount: number,
): number {
  if (items.length === 0) return 1
  const clamped = Math.max(0, Math.min(selectedIndex, items.length - 1))
  const { start, end } = selectWindowOf(items.length, clamped, visibleCount)
  const visible = items.slice(start, end)
  let total = 0
  let previousGroup: string | undefined
  for (let offset = 0; offset < visible.length; offset += 1) {
    const item = visible[offset]!
    if (item.group !== undefined && item.group !== previousGroup) {
      total += offset === 0 ? 1 : 2
    }
    previousGroup = item.group
    total += 1
  }
  return total
}

/** Exact vertical row count matching `<InlinePanel divider={false} />`. */
export function inlinePanelHeightOf(options: {
  readonly bodyRows: number
  readonly hasHints: boolean
  readonly compact: boolean
  readonly divider?: boolean | undefined
}): number {
  const { bodyRows, hasHints, compact, divider = false } = options
  const sections = (divider ? 1 : 0) + 1 + 1 + (hasHints ? 1 : 0)
  const gaps = compact ? 0 : Math.max(0, sections - 1)
  return (divider ? 1 : 0) + 1 + bodyRows + (hasHints ? 1 : 0) + gaps
}

/** Compute bounded list visible count inside a mid-tier panel so dock never exceeds viewport. */
export function panelVisibleBudget(
  items: readonly SelectListItem<unknown>[],
  selectedIndex: number,
  rows: number,
  chromeRows: number,
): number {
  const maxHalf = Math.max(2, Math.floor((Math.max(8, rows) - 1) / 2))
  const available = Math.max(1, maxHalf - chromeRows)
  let count = Math.min(items.length, available)
  while (count > 1 && selectListHeightOf(items, selectedIndex, count) > available) {
    count -= 1
  }
  return Math.max(1, count)
}

/** Wrap note text with the exact column budget used by panel footers. */
export function wrappedNoteLines(note: string | undefined, columns: number): readonly string[] {
  if (note === undefined || note === '') return []
  return wrap(note, Math.max(8, columns - 2))
}

/** Flatten and wrap scrollable `picker.detail` lines to `columns - 2`. */
export function wrappedDetailLines(detail: readonly string[] | undefined, columns: number): readonly string[] {
  if (detail === undefined || detail.length === 0) return []
  const width = Math.max(10, columns - 2)
  return detail.flatMap((line) => (line === '' ? [''] : wrap(line, width)))
}

export type DetailWindow = {
  readonly lines: readonly string[]
  readonly total: number
  readonly start: number
  readonly hasScrollHint: boolean
  readonly height: number
}

export function detailWindowOf(
  detail: readonly string[] | undefined,
  detailTop: number | undefined,
  columns: number,
  maxLines: number,
): DetailWindow {
  const all = wrappedDetailLines(detail, columns)
  if (all.length === 0 || maxLines <= 0) {
    return { lines: [], total: 0, start: 0, hasScrollHint: false, height: 0 }
  }
  if (all.length <= maxLines) {
    return { lines: all, total: all.length, start: 0, hasScrollHint: false, height: all.length }
  }
  const visible = Math.max(1, maxLines - 1)
  const maxStart = Math.max(0, all.length - visible)
  const start = Math.max(0, Math.min(detailTop ?? 0, maxStart))
  return {
    lines: all.slice(start, start + visible),
    total: all.length,
    start,
    hasScrollHint: true,
    height: visible + 1,
  }
}

export function DetailPane({
  window: win,
  title,
}: {
  readonly window: DetailWindow
  readonly title?: string | undefined
}) {
  const theme = useTheme()
  if (win.lines.length === 0) return null

  return (
    <Box flexDirection="column" paddingX={1}>
      {title !== undefined && title !== '' ? (
        <Text color={theme.text.muted} bold>{title}</Text>
      ) : null}
      {win.lines.map((line, idx) => (
        <Text key={`detail:${win.start + idx}`} color={theme.text.secondary}>
          {line === '' ? ' ' : line}
        </Text>
      ))}
      {win.hasScrollHint ? (
        <Text color={theme.text.muted}>
          {`Lines ${win.start + 1}-${win.start + win.lines.length} of ${win.total}  PgUp/PgDn scroll`}
        </Text>
      ) : null}
    </Box>
  )
}

function toneToMarkTone(tone: Picker['rows'][number]['tone']): SelectListItem<string>['markTone'] {
  if (tone === 'run') return 'brand'
  if (tone === 'wait') return 'warn'
  if (tone === 'danger') return 'danger'
  if (tone === 'idle') return 'muted'
  return undefined
}

export function panelRowsToSelectItems(
  picker: Picker,
  options: {
    readonly activeBadge?: string | undefined
    readonly showStatusRight?: boolean | undefined
    readonly cleanDescription?: boolean | undefined
  } = {},
): readonly SelectListItem<string>[] {
  return picker.rows.map((row, idx) => {
    const meta = options.cleanDescription !== false ? cleanMeta(row.meta) : row.meta
    const hasMeta = meta !== undefined && meta !== ''
    return {
      id: `${row.value}:${idx}`,
      label: row.label,
      description: options.showStatusRight === true ? undefined : meta,
      meta: options.showStatusRight === true && hasMeta ? meta : undefined,
      mark: row.mark,
      markTone: toneToMarkTone(row.tone),
      group: row.group,
      dim: row.faint,
      active: row.current,
      badge: row.current && options.activeBadge !== undefined
        ? { label: options.activeBadge, tone: 'ok' as const }
        : undefined,
      value: row.value,
    }
  })
}

export type PanelLayout = {
  readonly compact: boolean
  readonly items: readonly SelectListItem<string>[]
  readonly detail: DetailWindow
  readonly noteLines: readonly string[]
  readonly visibleCount: number
  readonly totalHeight: number
}

/** Shared bounded geometry calculation for mid-tier inline panels with optional detail & notes. */
export function computePanelLayout(
  picker: Picker,
  columns: number,
  rows: number,
  options: {
    readonly activeBadge?: string | undefined
    readonly showStatusRight?: boolean | undefined
    readonly cleanDescription?: boolean | undefined
    readonly maxDetailLines?: number | undefined
  } = {},
): PanelLayout {
  const compact = rows <= 14
  const items = panelRowsToSelectItems(picker, options)
  const maxHalf = Math.max(4, Math.floor((Math.max(8, rows) - 1) / 2))
  const maxDetail = options.maxDetailLines ?? 6
  const detailMax = picker.detail !== undefined && picker.detail.length > 0 && maxDetail > 0
    ? Math.max(2, Math.min(maxDetail, maxHalf - 4))
    : 0
  const detail = detailWindowOf(picker.detail, picker.detailTop, columns, detailMax)
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + detail.height + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = detail.height + listHeight + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, items, detail, noteLines, visibleCount, totalHeight }
}

/** Render wrapped panel footer notes using muted theme tokens. */
export function NoteLines({ lines }: { readonly lines: readonly string[] }) {
  const theme = useTheme()
  return (
    <>
      {lines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
    </>
  )
}
