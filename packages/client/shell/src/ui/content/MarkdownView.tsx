import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { parseMarkdown, type MdBlock, type MdInline } from './adapters/marked.ts'
import { CodeBlock } from './CodeBlock.tsx'
import { MermaidView } from './MermaidView.tsx'

export type MarkdownViewProps = {
  readonly source: string
  readonly width?: number | undefined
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
      return (
        <Text bold color={color}>
          <InlineList spans={block.children} baseBold baseColor={color} />
        </Text>
      )
    }

    case 'paragraph': {
      if (block.children.length === 0) return <Text> </Text>
      return (
        <Text color={theme.text.primary}>
          <InlineList spans={block.children} />
        </Text>
      )
    }

    case 'code': {
      if (block.mermaid) {
        return <MermaidView source={block.code} width={width} />
      }
      return <CodeBlock code={block.code} lang={block.lang} />
    }

    case 'blockquote': {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color={theme.border.hairline}>{SYMBOLS.quote}</Text>
          <Box flexDirection="column" flexGrow={1}>
            {block.blocks.map((child, idx) => (
              <BlockView key={idx} block={child} width={Math.max(10, width - 2)} />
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
            return (
              <Box key={idx} flexDirection="row" gap={1}>
                <Box width={Math.max(2, stringWidth(bullet))} flexShrink={0}>
                  <Text color={item.checked ? theme.semantic.ok : theme.text.muted}>{bullet}</Text>
                </Box>
                <Box flexDirection="column" flexGrow={1}>
                  {item.inline.length > 0 ? (
                    <Text color={theme.text.primary}>
                      <InlineList spans={item.inline} />
                    </Text>
                  ) : null}
                  {item.blocks.map((sub, subIdx) => (
                    <BlockView key={subIdx} block={sub} width={Math.max(10, width - 4)} />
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
 * Borderless GFM table (Section 5.2): Flexbox columns + single hairline underline under header.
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
    const headerW = stringWidth(inlinePlainText(block.header[colIdx] ?? []))
    const rowMax = Math.max(0, ...block.rows.map((row) => stringWidth(inlinePlainText(row[colIdx] ?? []))))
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
        return (
          <Box key={colIdx} width={cellWidth} flexShrink={0}>
            <Text bold={header} color={header ? theme.text.primary : theme.text.secondary} wrap="truncate-end">
              <InlineList spans={spans} baseBold={header} baseColor={header ? theme.text.primary : theme.text.secondary} />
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

function InlineList({
  spans,
  baseBold = false,
  baseColor,
}: {
  readonly spans: readonly MdInline[]
  readonly baseBold?: boolean | undefined
  readonly baseColor?: string | undefined
}) {
  const theme = useTheme()
  const fallbackColor = baseColor ?? theme.text.primary

  return (
    <>
      {spans.map((span, idx) => {
        switch (span.kind) {
          case 'text':
            return (
              <Text key={idx} bold={baseBold} color={fallbackColor}>
                {span.text}
              </Text>
            )
          case 'strong':
            return (
              <Text key={idx} bold color={fallbackColor}>
                <InlineList spans={span.children} baseBold baseColor={fallbackColor} />
              </Text>
            )
          case 'em':
            return (
              <Text key={idx} italic bold={baseBold} color={fallbackColor}>
                <InlineList spans={span.children} baseBold={baseBold} baseColor={fallbackColor} />
              </Text>
            )
          case 'del':
            return (
              <Text key={idx} strikethrough bold={baseBold} color={theme.text.muted}>
                <InlineList spans={span.children} baseBold={baseBold} baseColor={theme.text.muted} />
              </Text>
            )
          case 'code':
            return (
              <Text key={idx} color={theme.accent.ref}>
                {span.text}
              </Text>
            )
          case 'link': {
            const label = inlinePlainText(span.children)
            return (
              <Text key={idx}>
                <InlineList spans={span.children} baseBold={baseBold} baseColor={theme.accent.ref} />
                {label !== span.href && span.href !== '' ? (
                  <Text color={theme.text.muted}>{` (${span.href})`}</Text>
                ) : null}
              </Text>
            )
          }
          case 'break':
            return <Text key={idx}>{'\n'}</Text>
        }
      })}
    </>
  )
}
