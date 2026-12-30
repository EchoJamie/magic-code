import { Box, Text } from 'ink'
import { wrap } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import type { LogRow } from '../../view.ts'

export type ThinkingBlockProps = {
  readonly row: Extract<LogRow, { readonly kind: 'thinking' }>
  readonly expanded?: boolean | undefined
  readonly now?: number | null | undefined
  readonly lost?: boolean | undefined
  readonly columns?: number | undefined
}

function formatThoughtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * Reasoning block: flowing state shows `∴ Thinking…`, settled state collapses to
 * `∴ Thought 2.4s`, and expanded mode (Ctrl+O) reveals full lines with `│` margin.
 */
export function ThinkingBlock({ row, expanded = false, now = null, lost = false, columns }: ThinkingBlockProps) {
  const theme = useTheme()
  if (row.text.trim() === '') return null

  const flowing = row.flowing && !lost
  const endAt = flowing ? now : row.lastAt
  const elapsedMs = row.startedAt !== null && endAt !== null && endAt >= row.startedAt
    ? endAt - row.startedAt
    : null

  const headerText = flowing
    ? elapsedMs === null
      ? 'Thinking…'
      : `Thinking… ${Math.floor(elapsedMs / 1000)}s`
    : elapsedMs === null
      ? 'Thought'
      : `Thought ${formatThoughtDuration(elapsedMs)}`

  const rawBodyLines = expanded
    ? row.text.replace(/^\n+|\n+$/g, '').split('\n')
    : []
  const bodyWidth = columns === undefined ? undefined : Math.max(1, columns - 4)
  const bodyLines = bodyWidth === undefined
    ? rawBodyLines
    : rawBodyLines.flatMap((line) => (line === '' ? [''] : wrap(line, bodyWidth)))

  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Box flexDirection="row" gap={1}>
        <Text color={flowing ? theme.accent.brand : theme.text.muted}>{SYMBOLS.thinking}</Text>
        <Text color={theme.text.muted}>{headerText}</Text>
      </Box>
      {bodyLines.map((line, idx) => (
        <Box key={idx} flexDirection="row" gap={1}>
          <Text color={theme.border.hairline}>{SYMBOLS.quote}</Text>
          <Text color={theme.text.secondary}>{line === '' ? ' ' : line}</Text>
        </Box>
      ))}
    </Box>
  )
}
