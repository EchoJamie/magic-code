import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { wrap } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { Divider } from './Divider.tsx'
import { KeyHints, type KeyHintItem } from './KeyHints.tsx'
import { SelectList, type SelectListItem } from './SelectList.tsx'
import { Spinner } from './Spinner.tsx'

export type QuickPickProps<T = string> = {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly items: readonly SelectListItem<T>[]
  readonly selectedIndex: number
  readonly width: number
  readonly visibleCount?: number | undefined
  readonly numbered?: boolean | undefined
  readonly showIndex?: boolean | undefined
  readonly highlightQuery?: string | undefined
  readonly emptyText?: string | undefined
  readonly loading?: boolean | undefined
  readonly loadingLabel?: string | undefined
  readonly footerNote?: string | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
  readonly divider?: boolean | undefined
  readonly compact?: boolean | undefined
  readonly labelWidth?: number | undefined
  readonly rightHeader?: ReactNode
}

/**
 * Pure row-count calculator matching `<QuickPick />` vertical layout deterministically.
 */
export function quickPickHeightOf(options: {
  readonly items: readonly SelectListItem<unknown>[]
  readonly visibleCount: number
  readonly width: number
  readonly loading?: boolean | undefined
  readonly footerNote?: string | undefined
  readonly hasHints: boolean
  readonly divider?: boolean | undefined
  readonly compact?: boolean | undefined
}): number {
  const { items, visibleCount, width, loading = false, footerNote, hasHints, divider = true, compact = false } = options
  const noteLines = footerNote !== undefined && footerNote !== ''
    ? wrap(footerNote, Math.max(8, width - 2)).length
    : 0
  const bodyRows = loading
    ? 1
    : items.length === 0
      ? 1
      : Math.min(visibleCount, items.length)
  const sections = 2 + (noteLines > 0 ? 1 : 0) + (hasHints ? 1 : 0) + (divider ? 1 : 0)
  const gapRows = compact ? 0 : Math.max(0, sections - 1)
  return (divider ? 1 : 0) + 1 + bodyRows + noteLines + (hasHints ? 1 : 0) + gapRows
}

/**
 * Light-tier in-place quick-select overlay (D8): compact header, SelectList, and KeyHints.
 */
export function QuickPick<T>({
  title,
  subtitle,
  items,
  selectedIndex,
  width,
  visibleCount = 8,
  numbered = false,
  showIndex = false,
  highlightQuery,
  emptyText,
  loading = false,
  loadingLabel = 'Loading…',
  footerNote,
  hints,
  divider = true,
  compact = false,
  labelWidth,
  rightHeader,
}: QuickPickProps<T>) {
  const theme = useTheme()
  const noteLines = footerNote !== undefined && footerNote !== ''
    ? wrap(footerNote, Math.max(8, width - 2))
    : []

  return (
    <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
      {divider ? <Divider width={width} /> : null}
      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Box flexDirection="row" gap={2}>
          <Text bold color={theme.text.primary}>{title}</Text>
          {subtitle !== undefined && subtitle !== '' ? (
            <Text color={theme.text.muted}>{subtitle}</Text>
          ) : null}
        </Box>
        {rightHeader !== undefined ? <Box flexShrink={0}>{rightHeader}</Box> : null}
      </Box>
      {loading ? (
        <Box paddingX={1}>
          <Spinner active label={loadingLabel} />
        </Box>
      ) : (
        <SelectList
          items={items}
          selectedIndex={selectedIndex}
          visibleCount={visibleCount}
          numbered={numbered}
          showIndex={showIndex}
          highlightQuery={highlightQuery}
          emptyText={emptyText}
          labelWidth={labelWidth}
        />
      )}
      {noteLines.length > 0 ? (
        <Box flexDirection="column" paddingX={1}>
          {noteLines.map((line, idx) => (
            <Text key={idx} color={theme.text.muted}>{line}</Text>
          ))}
        </Box>
      ) : null}
      {hints !== undefined && hints.length > 0 ? (
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={Math.max(10, width - 2)} />
        </Box>
      ) : null}
    </Box>
  )
}
