import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'

export type FormFieldProps = {
  readonly label: string
  readonly value: string
  readonly labelWidth?: number | undefined
  readonly secret?: boolean | undefined
  readonly focused?: boolean | undefined
  readonly placeholder?: string | undefined
  readonly error?: string | undefined
  readonly hint?: string | undefined
}

/**
 * Form field with secret masking (I7): when `secret` is true, renders `'•'.repeat(value.length)`
 * so raw secrets never appear in terminal output or snapshots.
 */
export function FormField({
  label,
  value,
  labelWidth = 18,
  secret = false,
  focused = false,
  placeholder = '',
  error,
  hint,
}: FormFieldProps) {
  const theme = useTheme()
  const maskedValue = secret ? '•'.repeat(value.length) : value
  const isEmpty = value === ''
  const display = isEmpty ? placeholder : maskedValue
  const rowBg = focused && !theme.selectedInverse ? theme.surface.selected : undefined

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box flexDirection="row" gap={1} backgroundColor={rowBg}>
        <Box width={1} flexShrink={0}>
          <Text color={focused ? theme.accent.brand : theme.text.subtle} bold={focused}>
            {focused ? SYMBOLS.cursor : ' '}
          </Text>
        </Box>
        <Box width={labelWidth} flexShrink={0}>
          <Text color={focused ? theme.text.primary : theme.text.muted} bold={focused}>
            {label}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text color={isEmpty ? theme.text.subtle : theme.text.primary}>
            {`${display}${focused ? '_' : ''}`}
          </Text>
        </Box>
        {hint !== undefined && hint !== '' ? (
          <Text color={theme.text.muted}>{hint}</Text>
        ) : null}
      </Box>
      {error !== undefined && error !== '' ? (
        <Box paddingLeft={3}>
          <Text color={theme.semantic.danger}>{`${SYMBOLS.fail} ${error}`}</Text>
        </Box>
      ) : null}
    </Box>
  )
}
