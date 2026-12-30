import { Box, Text } from 'ink'
import { wrapStyled } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { highlightCode } from '@magic/content'
import { roleColor } from './adapters/highlight.ts'

export type CodeBlockProps = {
  readonly code: string
  readonly lang?: string | undefined
  readonly indent?: number | undefined
  readonly width?: number | undefined
}

/**
 * Fence-free indented syntax-highlighted code block.
 */
export function CodeBlock({ code, lang, indent = 2, width }: CodeBlockProps) {
  const theme = useTheme()
  const lines = highlightCode(code, lang)
  const cleanLang = lang?.trim() ?? ''
  const codeWidth = width === undefined ? undefined : Math.max(1, width - indent)

  const renderLines = codeWidth === undefined
    ? lines.map((tokens) => tokens.map((token) => ({ text: token.text, style: token.role })))
    : lines.flatMap((tokens) =>
        tokens.length === 0
          ? [[]]
          : wrapStyled(
              tokens.map((token) => ({ text: token.text, style: token.role })),
              codeWidth,
            ),
      )

  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {cleanLang !== '' ? (
        <Text color={theme.text.muted}>{cleanLang}</Text>
      ) : null}
      {renderLines.map((tokens, lineIdx) => (
        <Text key={lineIdx}>
          {tokens.length === 0
            ? ' '
            : tokens.map((token, tokIdx) => (
                <Text key={tokIdx} color={roleColor(token.style, theme)}>
                  {token.text}
                </Text>
              ))}
        </Text>
      ))}
    </Box>
  )
}
