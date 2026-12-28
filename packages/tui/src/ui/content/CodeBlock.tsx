import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { highlightCode } from '@magic/content'
import { roleColor } from './adapters/highlight.ts'

export type CodeBlockProps = {
  readonly code: string
  readonly lang?: string | undefined
  readonly indent?: number | undefined
}

/**
 * Fence-free indented syntax-highlighted code block (Section 5.2).
 */
export function CodeBlock({ code, lang, indent = 2 }: CodeBlockProps) {
  const theme = useTheme()
  const lines = highlightCode(code, lang)
  const cleanLang = lang?.trim() ?? ''

  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {cleanLang !== '' ? (
        <Text color={theme.text.muted}>{cleanLang}</Text>
      ) : null}
      {lines.map((tokens, lineIdx) => (
        <Text key={lineIdx}>
          {tokens.length === 0
            ? ' '
            : tokens.map((token, tokIdx) => (
                <Text key={tokIdx} color={roleColor(token.role, theme)}>
                  {token.text}
                </Text>
              ))}
        </Text>
      ))}
    </Box>
  )
}
