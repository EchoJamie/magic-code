import { Box, Text } from 'ink'
import { displayWidth, expandTabs, inkWidthBudget, truncateStyled, wrapStyled, type StyledPiece } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS, type ThemeTokens } from '../../theme/tokens.ts'
import { parseMarkdown, type MdBlock, type MdInline } from '@magic/content'
import { CodeBlock } from './CodeBlock.tsx'
import { MermaidView } from './MermaidView.tsx'

export type MarkdownViewProps = {
  readonly source: string
  readonly width?: number | undefined
}

type InlineStyle = {
  readonly color: string | undefined
  readonly bold: boolean
  readonly italic: boolean
  readonly strikethrough: boolean
}

function sameInlineStyle(a: InlineStyle, b: InlineStyle): boolean {
  return (
    a.color === b.color &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strikethrough === b.strikethrough
  )
}

function flattenInline(
  spans: readonly MdInline[],
  theme: ThemeTokens,
  base: InlineStyle,
  breakAsSpace = false,
): readonly StyledPiece<InlineStyle>[] {
  const out: StyledPiece<InlineStyle>[] = []

  const walk = (list: readonly MdInline[], current: InlineStyle): void => {
    for (const span of list) {
      switch (span.kind) {
        case 'text':
          if (span.text !== '') out.push({ text: span.text, style: current })
          break
        case 'strong':
          walk(span.children, { ...current, bold: true })
          break
        case 'em':
          walk(span.children, { ...current, italic: true })
          break
        case 'del':
          walk(span.children, { ...current, color: theme.text.muted, strikethrough: true })
          break
        case 'code':
          if (span.text !== '') {
            out.push({
              text: span.text,
              style: { color: theme.accent.ref, bold: false, italic: false, strikethrough: false },
            })
          }
          break
        case 'link': {
          const label = inlinePlainText(span.children)
          walk(span.children, { ...current, color: theme.accent.ref })
          if (label !== span.href && span.href !== '') {
            out.push({
              text: ` (${span.href})`,
              style: { color: theme.text.muted, bold: false, italic: false, strikethrough: false },
            })
          }
          break
        }
        case 'break':
          out.push({ text: breakAsSpace ? ' ' : '\n', style: current })
          break
      }
    }
  }

  walk(spans, base)
  return out
}

function StyledLine({ pieces }: { readonly pieces: readonly StyledPiece<InlineStyle>[] }) {
  if (pieces.length === 0) return <Text> </Text>
  return (
    <Text>
      {pieces.map((piece, idx) => (
        <Text
          key={idx}
          color={piece.style.color}
          bold={piece.style.bold}
          italic={piece.style.italic}
          strikethrough={piece.style.strikethrough}
        >
          {piece.text}
        </Text>
      ))}
    </Text>
  )
}

function WrappedInline({
  spans,
  width,
  baseBold = false,
  baseColor,
}: {
  readonly spans: readonly MdInline[]
  readonly width: number
  readonly baseBold?: boolean | undefined
  readonly baseColor?: string | undefined
}) {
  const theme = useTheme()
  const base: InlineStyle = {
    color: baseColor ?? theme.text.primary,
    bold: baseBold,
    italic: false,
    strikethrough: false,
  }
  const pieces = flattenInline(spans, theme, base)
  const lines = wrapStyled(pieces, Math.max(1, width), sameInlineStyle)

  if (lines.length === 1) {
    return <StyledLine pieces={lines[0]!} />
  }

  return (
    <Box flexDirection="column">
      {lines.map((line, idx) => (
        <StyledLine key={idx} pieces={line} />
      ))}
    </Box>
  )
}

/**
 * Full Markdown renderer (headings without `#`, borderless GFM tables, `│` blockquotes,
 * indented syntax-highlighted code blocks, Mermaid diagrams, and streaming tolerance).
 */
export function MarkdownView({ source, width = 80 }: MarkdownViewProps) {
  const blocks = parseMarkdown(source)
  if (blocks.length === 0) return null

  return (
    <Box flexDirection="column" gap={1}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} width={width} />
      ))}
    </Box>
  )
}

function BlockView({ block, width }: { readonly block: MdBlock; readonly width: number }) {
  const theme = useTheme()

  switch (block.kind) {
    case 'heading': {
      const color = block.depth <= 2 ? theme.text.primary : theme.accent.brand
      return <WrappedInline spans={block.children} width={width} baseBold baseColor={color} />
    }

    case 'paragraph': {
      if (block.children.length === 0) return <Text> </Text>
      return <WrappedInline spans={block.children} width={width} />
    }

    case 'code': {
      if (block.mermaid) {
        return <MermaidView source={block.code} width={width} />
      }
      return <CodeBlock code={block.code} lang={block.lang} width={width} />
    }

    case 'blockquote': {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color={theme.border.hairline}>{SYMBOLS.quote}</Text>
          <Box flexDirection="column" flexGrow={1}>
            {block.blocks.map((child, idx) => (
              <BlockView key={idx} block={child} width={Math.max(1, width - 2)} />
            ))}
          </Box>
        </Box>
      )
    }

    case 'list': {
      return (
        <Box flexDirection="column">
          {block.items.map((item, idx) => {
            const bullet = item.task
              ? (item.checked ? `[${SYMBOLS.ok}]` : '[ ]')
              : block.ordered
                ? `${block.start + idx}.`
                : '-'
            const bulletWidth = Math.max(2, displayWidth(bullet))
            const itemWidth = Math.max(1, width - bulletWidth - 1)
            return (
              <Box key={idx} flexDirection="row" gap={1}>
                <Box width={bulletWidth} flexShrink={0}>
                  <Text color={item.checked ? theme.semantic.ok : theme.text.muted}>{bullet}</Text>
                </Box>
                <Box flexDirection="column" flexGrow={1}>
                  {item.inline.length > 0 ? (
                    <WrappedInline spans={item.inline} width={itemWidth} />
                  ) : null}
                  {item.blocks.map((sub, subIdx) => (
                    <BlockView key={subIdx} block={sub} width={itemWidth} />
                  ))}
                </Box>
              </Box>
            )
          })}
        </Box>
      )
    }

    case 'table': {
      return <TableView block={block} width={width} />
    }

    case 'hr': {
      return <Text color={theme.border.hairline}>{SYMBOLS.hairline.repeat(Math.max(8, Math.min(width, 40)))}</Text>
    }
  }
}

function inlinePlainText(spans: readonly MdInline[]): string {
  return spans
    .map((span) => {
      if (span.kind === 'text' || span.kind === 'code') return span.text
      if (span.kind === 'break') return ' '
      if (span.kind === 'link') {
        const label = inlinePlainText(span.children)
        return label === span.href ? label : `${label} (${span.href})`
      }
      return inlinePlainText(span.children)
    })
    .join('')
}

/**
 * Borderless GFM table: Flexbox columns + single hairline underline under header.
 * Zero box-drawing corners or vertical pipes.
 */
function TableView({
  block,
  width,
}: {
  readonly block: Extract<MdBlock, { readonly kind: 'table' }>
  readonly width: number
}) {
  const theme = useTheme()
  const colCount = Math.max(
    block.header.length,
    ...block.rows.map((row) => row.length),
  )
  if (colCount === 0) return null

  const colGap = 2
  const naturalWidths = Array.from({ length: colCount }, (_, colIdx) => {
    const headerW = displayWidth(expandTabs(inlinePlainText(block.header[colIdx] ?? [])))
    const rowMax = Math.max(0, ...block.rows.map((row) => displayWidth(expandTabs(inlinePlainText(row[colIdx] ?? [])))))
    return Math.max(3, headerW, rowMax)
  })

  const available = Math.max(colCount * 3, width - colGap * Math.max(0, colCount - 1))
  const totalNatural = naturalWidths.reduce((sum, w) => sum + w, 0)
  const colWidths = totalNatural <= available
    ? naturalWidths
    : naturalWidths.map((w) => Math.max(3, Math.floor((w / totalNatural) * available)))

  const renderRow = (cells: readonly (readonly MdInline[])[], header: boolean, rowKey: string) => (
    <Box key={rowKey} flexDirection="row" gap={colGap}>
      {Array.from({ length: colCount }, (_, colIdx) => {
        const cellWidth = colWidths[colIdx] ?? 6
        const spans = cells[colIdx] ?? []
        const cellBase: InlineStyle = {
          color: header ? theme.text.primary : theme.text.secondary,
          bold: header,
          italic: false,
          strikethrough: false,
        }
        const pieces = truncateStyled(
          flattenInline(spans, theme, cellBase, true),
          cellWidth,
          cellBase,
          sameInlineStyle,
        )
        const cellInkWidth = inkWidthBudget(cellWidth, ...pieces.map((piece) => piece.text))
        return (
          <Box key={colIdx} width={cellInkWidth} flexShrink={0}>
            <Text bold={header} color={cellBase.color} wrap="truncate-end">
              {pieces.map((piece, idx) => (
                <Text
                  key={idx}
                  color={piece.style.color}
                  bold={piece.style.bold}
                  italic={piece.style.italic}
                  strikethrough={piece.style.strikethrough}
                >
                  {piece.text}
                </Text>
              ))}
            </Text>
          </Box>
        )
      })}
    </Box>
  )

  return (
    <Box flexDirection="column">
      {renderRow(block.header, true, 'header')}
      <Box flexDirection="row" gap={colGap}>
        {colWidths.map((w, colIdx) => (
          <Box key={colIdx} width={w} flexShrink={0}>
            <Text color={theme.border.hairline}>{SYMBOLS.hairline.repeat(w)}</Text>
          </Box>
        ))}
      </Box>
      {block.rows.map((row, rowIdx) => renderRow(row, false, `row:${rowIdx}`))}
    </Box>
  )
}
