import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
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
  readonly loading?: boolean | undefined
  readonly loadingLabel?: string | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
  readonly rightHeader?: ReactNode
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
  loading = false,
  loadingLabel = 'Loading…',
  hints,
  rightHeader,
}: QuickPickProps<T>) {
  const theme = useTheme()

  return (
    <Box flexDirection="column" width={width} gap={1}>
      <Divider width={width} />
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
        />
      )}
      {hints !== undefined && hints.length > 0 ? (
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={Math.max(10, width - 2)} />
        </Box>
      ) : null}
    </Box>
  )
}
