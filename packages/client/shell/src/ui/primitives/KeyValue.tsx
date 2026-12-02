import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'

export type KeyValueProps = {
  readonly label: string
  readonly value: string
  readonly labelWidth?: number | undefined
  readonly labelColor?: string | undefined
  readonly valueColor?: string | undefined
  readonly boldValue?: boolean | undefined
}

/** Flexbox two-column key/value row without full-width space padding. */
export function KeyValue({
  label,
  value,
  labelWidth = 18,
  labelColor,
  valueColor,
  boldValue = false,
}: KeyValueProps) {
  const theme = useTheme()
  return (
    <Box flexDirection="row" gap={2}>
      <Box width={labelWidth} flexShrink={0}>
        <Text color={labelColor ?? theme.text.muted} wrap="truncate-end">{label}</Text>
      </Box>
      <Box flexGrow={1}>
        <Text color={valueColor ?? theme.text.primary} bold={boldValue}>{value}</Text>
      </Box>
    </Box>
  )
}
