import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'

export type ToastTone = 'ok' | 'warn' | 'danger' | 'info'

export type ToastProps = {
  readonly message: string
  readonly tone?: ToastTone | undefined
  readonly hint?: string | undefined
}

/** Transient bottom feedback line (model switch, clipboard copy, validation error). */
export function Toast({ message, tone = 'ok', hint }: ToastProps) {
  const theme = useTheme()
  const glyphMap: Record<ToastTone, string> = {
    ok: SYMBOLS.ok,
    warn: SYMBOLS.warn,
    danger: SYMBOLS.fail,
    info: SYMBOLS.dot,
  }
  const colorMap: Record<ToastTone, string | undefined> = {
    ok: theme.semantic.ok,
    warn: theme.semantic.warn,
    danger: theme.semantic.danger,
    info: theme.accent.brand,
  }

  return (
    <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
      <Box flexDirection="row" gap={1}>
        <Text color={colorMap[tone]} bold>{glyphMap[tone]}</Text>
        <Text color={theme.text.primary}>{message}</Text>
      </Box>
      {hint !== undefined && hint !== '' ? (
        <Text color={theme.text.muted}>{hint}</Text>
      ) : null}
    </Box>
  )
}
