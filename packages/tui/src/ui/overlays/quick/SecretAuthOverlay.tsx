import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { QuestionPrompt } from '../../../view.ts'
import { clip } from '../../composer/TextEditor.tsx'
import { KeyHints, type KeyHintItem } from '../../primitives/KeyHints.tsx'

type SecretAuthQuestion = Extract<QuestionPrompt, { readonly kind: 'secret-auth' }>

export type SecretAuthOverlayProps = {
  readonly question: SecretAuthQuestion
  readonly columns: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'cancel' },
]

export function secretAuthHeight(): number {
  return 3
}

/**
 * In-place secret credential prompt (I7): receives only `masked` bullet count
 * while raw secret stays strictly in shell closure and zeroes immediately on submit/cancel.
 */
export function SecretAuthOverlay({ question, columns }: SecretAuthOverlayProps) {
  const theme = useTheme()
  const width = Math.max(1, columns - 2)
  const mask = '•'.repeat(Math.min(question.masked, 64))

  return (
    <Box flexDirection="column" width={columns} paddingX={1}>
      <Text color={theme.semantic.warn} bold>
        {clip(`sudo auth ${question.command}`, width)}
      </Text>
      <Text color={theme.semantic.warn}>
        {clip(`Password ${mask}${question.busy === true ? ' (verifying…)' : ''}`, width)}
      </Text>
      {question.error !== undefined && question.error !== '' ? (
        <Text color={theme.semantic.danger}>{clip(question.error, width)}</Text>
      ) : (
        <Box flexDirection="row" gap={2}>
          <KeyHints items={HINTS} maxWidth={Math.max(10, width - 26)} />
          <Text color={theme.text.muted} wrap="truncate-end">input never echoed or stored</Text>
        </Box>
      )}
    </Box>
  )
}
