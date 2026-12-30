import { Box, Text } from 'ink'
import { inkWidthBudget, wrap, wrapStyled } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { computeReplacementDiff, parseUnifiedDiff, type DiffLine, type DiffModel } from '@magic/content'

export type DiffViewProps = {
  readonly model?: DiffModel | undefined
  readonly oldText?: string | undefined
  readonly newText?: string | undefined
  readonly unified?: string | undefined
  readonly startLine?: number | undefined
  readonly maxLines?: number | undefined
  readonly indent?: number | undefined
  readonly showSummary?: boolean | undefined
  /**
   * 可用总宽（**含自己的 `indent`**）——给了它，增删行的底色就**铺到行末**；不给维持
   * 旧行为（Box 收缩到内容宽，短行的红绿底停在文本末端，右侧露终端底色）。
   */
  readonly columns?: number | undefined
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
  columns,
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
        <DiffRowView
          key={index}
          line={line}
          lineNoWidth={lineNoWidth}
          rowWidth={columns === undefined ? undefined : Math.max(1, columns - indent)}
        />
      ))}
      {hiddenCount > 0 ? (
        <Text color={theme.text.muted}>{`… +${hiddenCount} lines (Ctrl+O to expand)`}</Text>
      ) : null}
    </Box>
  )
}

function DiffRowView({
  line,
  lineNoWidth,
  rowWidth,
}: {
  readonly line: DiffLine
  readonly lineNoWidth: number
  readonly rowWidth: number | undefined
}) {
  const theme = useTheme()

  if (line.kind === 'hunk') {
    const wrapped = rowWidth === undefined ? [line.text] : wrap(line.text, rowWidth)
    return wrapped.length === 1 ? (
      <Text color={theme.accent.ref}>{wrapped[0] === '' ? ' ' : wrapped[0]}</Text>
    ) : (
      <Box flexDirection="column">
        {wrapped.map((part, idx) => (
          <Text key={idx} color={theme.accent.ref}>{part === '' ? ' ' : part}</Text>
        ))}
      </Box>
    )
  }

  if (line.kind === 'meta') {
    const wrapped = rowWidth === undefined ? [line.text] : wrap(line.text, rowWidth)
    return wrapped.length === 1 ? (
      <Text color={theme.text.subtle}>{wrapped[0] === '' ? ' ' : wrapped[0]}</Text>
    ) : (
      <Box flexDirection="column">
        {wrapped.map((part, idx) => (
          <Text key={idx} color={theme.text.subtle}>{part === '' ? ' ' : part}</Text>
        ))}
      </Box>
    )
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

  const prefixWidth = (lineNoWidth > 0 ? lineNoWidth + 1 : 0) + 2
  const styledPieces = line.spans.map((span) => ({ text: span.text, style: span.emphasized }))
  const wrappedLines = rowWidth === undefined
    ? [styledPieces]
    : wrapStyled(styledPieces, Math.max(1, rowWidth - prefixWidth))
  const contPrefix = ' '.repeat(prefixWidth)

  const renderVisualLine = (pieces: readonly { readonly text: string; readonly style: boolean }[], idx: number) => {
    const visualWidth = rowWidth === undefined
      ? undefined
      : inkWidthBudget(rowWidth, ...pieces.map((piece) => piece.text))
    return (
      // `width` 按 `inkWidthBudget` 扣减 CJK 模糊标点增量：深浅色满行背景不挤破 CJK 终端边界。
      <Box key={idx} flexDirection="row" backgroundColor={rowBg} width={visualWidth} flexShrink={0}>
        {idx === 0 ? (
          <>
            {lineNoWidth > 0 ? (
              <Text color={theme.text.subtle} backgroundColor={rowBg}>{`${numText} `}</Text>
            ) : null}
            <Text color={signColor} backgroundColor={rowBg}>{`${sign} `}</Text>
          </>
        ) : (
          <Text color={theme.text.subtle} backgroundColor={rowBg}>{contPrefix}</Text>
        )}
        <Text backgroundColor={rowBg}>
          {pieces.length === 0
            ? ' '
            : pieces.map((piece, pIdx) => (
                <Text
                  key={pIdx}
                  color={textColor}
                  backgroundColor={piece.style ? (strongBg ?? rowBg) : rowBg}
                  bold={piece.style && !theme.colorEnabled}
                >
                  {piece.text}
                </Text>
              ))}
        </Text>
      </Box>
    )
  }

  if (wrappedLines.length === 1) {
    return renderVisualLine(wrappedLines[0]!, 0)
  }

  return (
    <Box flexDirection="column">
      {wrappedLines.map(renderVisualLine)}
    </Box>
  )
}
