import { Box, Text } from 'ink'
import { renderMermaidGlyph, type GlyphToken } from 'mermaid-glyph'
import { displayWidth } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { CodeBlock } from './CodeBlock.tsx'

export type MermaidViewProps = {
  readonly source: string
  readonly width?: number | undefined
  readonly indent?: number | undefined
}

/**
 * Render a Mermaid diagram using `mermaid-glyph`, falling back cleanly to a highlighted
 * `<CodeBlock lang="mermaid" />` whenever parsing fails or lines overflow `width`.
 */
export function MermaidView({ source, width = 76, indent = 2 }: MermaidViewProps) {
  const theme = useTheme()
  const contentWidth = Math.max(1, width - indent)

  try {
    const result = renderMermaidGlyph(source, {
      width: contentWidth,
      profile: 'unicode',
      overflow: 'source',
    })

    if (result.status !== 'ok' || result.lines.length === 0) {
      return <CodeBlock code={source} lang="mermaid" indent={indent} width={width} />
    }

    for (const line of result.lines) {
      if (displayWidth(line.text) > contentWidth) {
        return <CodeBlock code={source} lang="mermaid" indent={indent} width={width} />
      }
    }

    const tokenColors: Record<GlyphToken, string | undefined> = {
      text: theme.text.primary,
      border: theme.text.muted,
      corner: theme.text.muted,
      line: theme.text.subtle,
      junction: theme.text.subtle,
      arrow: theme.accent.brand,
    }

    return (
      <Box flexDirection="column" paddingLeft={indent}>
        {result.lines.map((line, lineIdx) => (
          <Text key={lineIdx}>
            {line.segments.map((piece, segIdx) => (
              <Text
                key={segIdx}
                color={piece.token !== undefined ? tokenColors[piece.token] : theme.text.primary}
              >
                {piece.text}
              </Text>
            ))}
          </Text>
        ))}
      </Box>
    )
  } catch {
    return <CodeBlock code={source} lang="mermaid" indent={indent} width={width} />
  }
}
