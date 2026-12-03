import { Box } from 'ink'
import { MarkdownView } from '../content/MarkdownView.tsx'

export type AssistantMessageProps = {
  readonly text: string
  readonly columns: number
}

/**
 * Assistant markdown response block (left-aligned with 2-column indent, zero leading glyph).
 */
export function AssistantMessage({ text, columns }: AssistantMessageProps) {
  const trimmed = text.replace(/^\n+|\n+$/g, '')
  if (trimmed.trim() === '') return null

  return (
    <Box flexDirection="column" paddingLeft={2}>
      <MarkdownView source={trimmed} width={Math.max(20, columns - 2)} />
    </Box>
  )
}
