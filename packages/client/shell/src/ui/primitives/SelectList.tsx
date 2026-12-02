import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Badge, type BadgeTone } from './Badge.tsx'

export type SelectListItem<T = string> = {
  readonly id: string
  readonly label: string
  readonly description?: string | undefined
  readonly meta?: string | undefined
  readonly badge?: { readonly label: string; readonly tone?: BadgeTone | undefined } | undefined
  readonly mark?: string | undefined
  readonly markTone?: 'brand' | 'ok' | 'warn' | 'danger' | 'muted' | undefined
  readonly group?: string | undefined
  readonly disabled?: boolean | undefined
  readonly value: T
}

export type SelectWindow = {
  readonly start: number
  readonly end: number
}

/** Pure scroll-window calculation centered on keeping `selectedIndex` visible. */
export function selectWindowOf(total: number, selectedIndex: number, visibleCount = 8): SelectWindow {
  if (total <= 0) return { start: 0, end: 0 }
  const count = Math.max(1, Math.min(visibleCount, total))
  const clamped = Math.max(0, Math.min(selectedIndex, total - 1))
  const half = Math.floor(count / 2)
  let start = Math.max(0, clamped - half)
  if (start + count > total) start = Math.max(0, total - count)
  return { start, end: start + count }
}

export type SelectListProps<T = string> = {
  readonly items: readonly SelectListItem<T>[]
  readonly selectedIndex: number
  readonly visibleCount?: number | undefined
  readonly showIndex?: boolean | undefined
  readonly highlightQuery?: string | undefined
  readonly numbered?: boolean | undefined
  readonly emptyText?: string | undefined
  readonly labelWidth?: number | undefined
  readonly paddingX?: number | undefined
}

/**
 * Unified focusable list (I9): renders `❯` cursor + full-row `surface.selected` highlight,
 * group headings via blank line + muted title, and Flexbox column alignment.
 */
export function SelectList<T>({
  items,
  selectedIndex,
  visibleCount = 8,
  showIndex = false,
  highlightQuery,
  numbered = false,
  emptyText = 'No items',
  labelWidth,
  paddingX = 1,
}: SelectListProps<T>) {
  const theme = useTheme()

  if (items.length === 0) {
    return (
      <Box paddingX={paddingX}>
        <Text color={theme.text.muted}>{emptyText}</Text>
      </Box>
    )
  }

  const clampedIndex = Math.max(0, Math.min(selectedIndex, items.length - 1))
  const { start, end } = selectWindowOf(items.length, clampedIndex, visibleCount)
  const visible = items.slice(start, end)
  const computedLabelWidth = labelWidth ?? Math.min(
    36,
    Math.max(
      12,
      ...visible.map((item, idx) => {
        const prefix = numbered ? `${start + idx + 1}. ` : ''
        return stringWidth(prefix + item.label)
      }),
    ),
  )

  const markColorOf = (tone: SelectListItem<T>['markTone']): string | undefined => {
    if (tone === 'brand') return theme.accent.brand
    if (tone === 'ok') return theme.semantic.ok
    if (tone === 'warn') return theme.semantic.warn
    if (tone === 'danger') return theme.semantic.danger
    return theme.text.muted
  }

  let previousGroup: string | undefined

  return (
    <Box flexDirection="column" paddingX={paddingX}>
      {visible.map((item, offset) => {
        const absoluteIndex = start + offset
        const selected = absoluteIndex === clampedIndex
        const groupHeader = item.group !== undefined && item.group !== previousGroup ? item.group : undefined
        previousGroup = item.group

        const rowBg = selected && !theme.selectedInverse ? theme.surface.selected : undefined
        const rowInverse = selected && theme.selectedInverse
        const prefix = numbered ? `${absoluteIndex + 1}. ` : ''
        const indexText = showIndex && offset === 0 ? `${clampedIndex + 1}/${items.length}` : undefined
        const rightText = indexText ?? item.meta

        return (
          <Box key={item.id} flexDirection="column">
            {groupHeader !== undefined ? (
              <Box marginTop={offset === 0 ? 0 : 1}>
                <Text color={theme.text.muted}>{`  ${groupHeader}`}</Text>
              </Box>
            ) : null}
            <Box
              flexDirection="row"
              justifyContent="space-between"
              backgroundColor={rowBg}
            >
              <Box flexDirection="row" gap={1} flexGrow={1}>
                <Box width={1} flexShrink={0}>
                  <Text
                    color={selected ? theme.accent.brand : theme.text.subtle}
                    bold={selected}
                    inverse={rowInverse}
                  >
                    {selected ? SYMBOLS.cursor : ' '}
                  </Text>
                </Box>
                {item.mark !== undefined ? (
                  <Box width={2} flexShrink={0}>
                    <Text color={markColorOf(item.markTone)} inverse={rowInverse}>
                      {item.mark}
                    </Text>
                  </Box>
                ) : null}
                <Box width={computedLabelWidth} flexShrink={0}>
                  <HighlightedLabel
                    text={prefix + item.label}
                    query={highlightQuery}
                    selected={selected}
                    disabled={item.disabled === true}
                    inverse={rowInverse}
                    backgroundColor={rowBg}
                  />
                </Box>
                {item.description !== undefined && item.description !== '' ? (
                  <Box flexGrow={1}>
                    <Text
                      color={selected ? theme.text.secondary : theme.text.muted}
                      inverse={rowInverse}
                      backgroundColor={rowBg}
                      wrap="truncate-end"
                    >
                      {item.description}
                    </Text>
                  </Box>
                ) : null}
              </Box>
              <Box flexDirection="row" gap={1} flexShrink={0}>
                {item.badge !== undefined ? (
                  <Badge label={item.badge.label} tone={item.badge.tone} />
                ) : null}
                {rightText !== undefined && rightText !== '' ? (
                  <Text
                    color={selected ? theme.text.secondary : theme.text.muted}
                    inverse={rowInverse}
                    backgroundColor={rowBg}
                  >
                    {rightText}
                  </Text>
                ) : null}
              </Box>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}

function HighlightedLabel({
  text,
  query,
  selected,
  disabled,
  inverse,
  backgroundColor,
}: {
  readonly text: string
  readonly query?: string | undefined
  readonly selected: boolean
  readonly disabled: boolean
  readonly inverse: boolean
  readonly backgroundColor?: string | undefined
}) {
  const theme = useTheme()
  const baseColor = disabled
    ? theme.text.subtle
    : selected
      ? theme.text.primary
      : theme.text.secondary

  if (query === undefined || query === '') {
    return (
      <Text
        color={baseColor}
        bold={selected}
        inverse={inverse}
        backgroundColor={backgroundColor}
        wrap="truncate-end"
      >
        {text}
      </Text>
    )
  }

  const lower = text.toLowerCase()
  const needle = query.toLowerCase()
  const matchAt = lower.indexOf(needle)
  if (matchAt === -1) {
    return (
      <Text
        color={baseColor}
        bold={selected}
        inverse={inverse}
        backgroundColor={backgroundColor}
        wrap="truncate-end"
      >
        {text}
      </Text>
    )
  }

  const before = text.slice(0, matchAt)
  const hit = text.slice(matchAt, matchAt + query.length)
  const after = text.slice(matchAt + query.length)

  return (
    <Text inverse={inverse} backgroundColor={backgroundColor} wrap="truncate-end">
      {before !== '' ? <Text color={baseColor} bold={selected}>{before}</Text> : null}
      <Text color={theme.accent.brand} bold>{hit}</Text>
      {after !== '' ? <Text color={baseColor} bold={selected}>{after}</Text> : null}
    </Text>
  )
}
