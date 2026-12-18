import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { Divider } from './Divider.tsx'
import { KeyHints, type KeyHintItem } from './KeyHints.tsx'
import { KeyValue } from './KeyValue.tsx'

export type InfoCardRow = {
  readonly label: string
  readonly value: string
  readonly group?: string | undefined
}

export type InfoCardProps = {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly rows: readonly InfoCardRow[]
  readonly width: number
  readonly divider?: boolean | undefined
  readonly compact?: boolean | undefined
  readonly labelWidth?: number | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
}

const DEFAULT_HINTS: readonly KeyHintItem[] = [{ key: 'Esc', label: 'back' }]

/**
 * Pure read-only information card (Section 6.2 `PathsInfoOverlay`):
 * eliminates fake `{ value: 'back', label: '返回' }` list items.
 */
export function InfoCard({
  title,
  subtitle,
  rows,
  width,
  divider = true,
  compact = false,
  labelWidth = 16,
  hints = DEFAULT_HINTS,
}: InfoCardProps) {
  const theme = useTheme()
  let previousGroup: string | undefined

  return (
    <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
      {divider ? <Divider width={width} /> : null}
      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Text bold color={theme.text.primary}>{title}</Text>
        {subtitle !== undefined && subtitle !== '' ? (
          <Text color={theme.text.muted}>{subtitle}</Text>
        ) : null}
      </Box>
      <Box flexDirection="column" paddingX={2}>
        {rows.map((row, idx) => {
          const groupHeader = row.group !== undefined && row.group !== previousGroup ? row.group : undefined
          previousGroup = row.group
          return (
            <Box key={`${row.label}:${idx}`} flexDirection="column">
              {groupHeader !== undefined ? (
                <Box marginTop={idx === 0 ? 0 : 1}>
                  <Text color={theme.text.muted}>{groupHeader}</Text>
                </Box>
              ) : null}
              <KeyValue label={row.label} value={row.value} labelWidth={labelWidth} />
            </Box>
          )
        })}
      </Box>
      <Box paddingX={1}>
        <KeyHints items={hints} maxWidth={Math.max(10, width - 2)} />
      </Box>
    </Box>
  )
}
