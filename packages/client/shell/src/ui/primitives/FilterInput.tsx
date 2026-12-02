import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'

export type FilterInputProps = {
  readonly query: string
  readonly prefix?: string | undefined
  readonly placeholder?: string | undefined
  readonly focused?: boolean | undefined
}

/** Inline live-filter input indicator displayed at panel header right edge. */
export function FilterInput({
  query,
  prefix = 'filter:',
  placeholder = '_',
  focused = true,
}: FilterInputProps) {
  const theme = useTheme()
  const hasQuery = query !== ''

  return (
    <Box flexDirection="row" gap={1}>
      <Text color={theme.text.muted}>{prefix}</Text>
      <Text color={hasQuery ? theme.text.primary : theme.text.subtle}>
        {hasQuery ? `${query}${focused ? '_' : ''}` : placeholder}
      </Text>
    </Box>
  )
}
