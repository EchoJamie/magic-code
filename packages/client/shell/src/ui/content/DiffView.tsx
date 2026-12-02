import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { computeReplacementDiff, parseUnifiedDiff, type DiffLine, type DiffModel } from './adapters/diff.ts'

export type DiffViewProps = {
  readonly model?: DiffModel | undefined
  readonly oldText?: string | undefined
  readonly newText?: string | undefined
  readonly unified?: string | undefined
  readonly startLine?: number | undefined
  readonly maxLines?: number | undefined
  readonly indent?: number | undefined
  readonly showSummary?: boolean | undefined
}

/**
 * Unified diff renderer with line numbers, soft red/green row tints, and word-level emphasis.
 */
export function DiffView({
  model,
  oldText,
  newText,
  unified,
  startLine,
  maxLines = 16,
  indent = 2,
  showSummary = false,
}: DiffViewProps) {
  const theme = useTheme()

  const resolved: DiffModel = model !== undefined
    ? model
    : unified !== undefined
      ? parseUnifiedDiff(unified)
      : oldText !== undefined && newText !== undefined
        ? computeReplacementDiff(oldText, newText, { startLine })
        : { lines: [], added: 0, removed: 0 }

  if (resolved.lines.length === 0) return null

  const visibleCount = maxLines > 0 ? Math.min(maxLines, resolved.lines.length) : resolved.lines.length
  const visibleLines = resolved.lines.slice(0, visibleCount)
  const hiddenCount = resolved.lines.length - visibleCount

  const maxLineNo = visibleLines.reduce((max, line) => {
    const candidate = line.newLine ?? line.oldLine ?? 0
    return Math.max(max, candidate)
  }, 0)
  const lineNoWidth = maxLineNo > 0 ? Math.max(2, String(maxLineNo).length) : 0

  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {showSummary ? (
        <Box flexDirection="row" gap={1}>
          <Text color={theme.semantic.ok}>{`+${resolved.added}`}</Text>
          <Text color={theme.semantic.danger}>{`-${resolved.removed}`}</Text>
          <Text color={theme.text.muted}>lines</Text>
        </Box>
      ) : null}
      {visibleLines.map((line, index) => (
        <DiffRowView key={index} line={line} lineNoWidth={lineNoWidth} />
      ))}
      {hiddenCount > 0 ? (
        <Text color={theme.text.muted}>{`… +${hiddenCount} lines (Ctrl+O to expand)`}</Text>
      ) : null}
    </Box>
  )
}

function DiffRowView({ line, lineNoWidth }: { readonly line: DiffLine; readonly lineNoWidth: number }) {
  const theme = useTheme()

  if (line.kind === 'hunk') {
    return <Text color={theme.accent.ref}>{line.text}</Text>
  }

  if (line.kind === 'meta') {
    return <Text color={theme.text.subtle}>{line.text}</Text>
  }

  const lineNo = line.newLine ?? line.oldLine
  const numText = lineNoWidth > 0
    ? (lineNo !== null ? String(lineNo).padStart(lineNoWidth, ' ') : ' '.repeat(lineNoWidth))
    : ''

  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
  const rowBg = line.kind === 'add'
    ? theme.surface.diffAdd
    : line.kind === 'del'
      ? theme.surface.diffDel
      : undefined
  const strongBg = line.kind === 'add'
    ? theme.surface.diffAddStrong
    : line.kind === 'del'
      ? theme.surface.diffDelStrong
      : undefined
  const signColor = line.kind === 'add'
    ? theme.semantic.ok
    : line.kind === 'del'
      ? theme.semantic.danger
      : theme.text.subtle
  const textColor = line.kind === 'context' ? theme.text.muted : theme.text.primary

  return (
    <Box flexDirection="row" backgroundColor={rowBg}>
      {lineNoWidth > 0 ? (
        <Text color={theme.text.subtle} backgroundColor={rowBg}>{`${numText} `}</Text>
      ) : null}
      <Text color={signColor} backgroundColor={rowBg}>{`${sign} `}</Text>
      <Text backgroundColor={rowBg}>
        {line.spans.map((span, idx) => (
          <Text
            key={idx}
            color={textColor}
            backgroundColor={span.emphasized ? (strongBg ?? rowBg) : rowBg}
            bold={span.emphasized && !theme.colorEnabled}
          >
            {span.text}
          </Text>
        ))}
      </Text>
    </Box>
  )
}
