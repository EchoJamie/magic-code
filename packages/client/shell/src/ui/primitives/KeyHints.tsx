import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { useTheme } from '../../theme/context.tsx'

export type KeyHintItem = {
  readonly key: string
  readonly label: string
}

export type KeyHintsProps = {
  readonly items: readonly KeyHintItem[]
  readonly gap?: number | undefined
  readonly maxWidth?: number | undefined
}

/**
 * Filter key hint items from left to right so the row never wraps past `maxWidth`.
 */
export function fitKeyHints(
  items: readonly KeyHintItem[],
  maxWidth: number | undefined,
  gap = 2,
): readonly KeyHintItem[] {
  if (maxWidth === undefined) return items
  const kept: KeyHintItem[] = []
  let used = 0

  for (const item of items) {
    const labelWidth = item.label === '' ? 0 : 1 + stringWidth(item.label)
    const itemWidth = stringWidth(item.key) + labelWidth
    const nextWidth = kept.length === 0 ? itemWidth : used + gap + itemWidth
    if (nextWidth > maxWidth) break
    kept.push(item)
    used = nextWidth
  }

  return kept
}

/**
 * Unified keyboard hint bar (`Key` bold primary + `action` muted, spaced by Flexbox `gap`).
 * Never joins hints with `·`.
 */
export function KeyHints({ items, gap = 2, maxWidth }: KeyHintsProps) {
  const theme = useTheme()
  const visible = fitKeyHints(items, maxWidth, gap)
  if (visible.length === 0) return null

  return (
    <Box flexDirection="row" gap={gap}>
      {visible.map((item) => (
        <Box key={`${item.key}:${item.label}`} flexDirection="row" flexShrink={0}>
          <Text bold color={theme.text.primary}>{item.key}</Text>
          {item.label !== '' ? (
            <Text color={theme.text.muted}>{` ${item.label}`}</Text>
          ) : null}
        </Box>
      ))}
    </Box>
  )
}
