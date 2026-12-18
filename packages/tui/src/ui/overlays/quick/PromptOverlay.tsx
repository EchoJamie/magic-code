import { Box, Text } from 'ink'
import { wrap } from '../../../components/lines.ts'
import { useTheme } from '../../../theme/context.tsx'
import type { PromptState } from '../../../view.ts'
import { TextEditor, draftHeight } from '../../composer/TextEditor.tsx'
import { KeyHints, type KeyHintItem } from '../../primitives/KeyHints.tsx'

export type PromptOverlayProps = {
  readonly prompt: PromptState
  readonly columns: number
  readonly maxLines: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'cancel' },
]

export function promptOverlayHeight(prompt: PromptState, columns: number, maxLines: number): number {
  const noteLines = prompt.note === undefined ? 0 : wrap(prompt.note, Math.max(8, columns - 4)).length
  return 1 + draftHeight(prompt.display, prompt.caret, columns, maxLines) + noteLines + 1
}

/**
 * Single-line / masked-secret quick prompt overlay replacing legacy `PromptLine`.
 * Uses `TextEditor` (IME/true-cursor kernel) with zero ideographic space padding (I2).
 */
export function PromptOverlay({ prompt, columns, maxLines }: PromptOverlayProps) {
  const theme = useTheme()
  const noteLines = prompt.note === undefined ? [] : wrap(prompt.note, Math.max(8, columns - 4))

  return (
    <Box flexDirection="column" width={columns}>
      <Box paddingX={1}>
        <Text color={theme.text.primary} bold>{prompt.label}</Text>
      </Box>
      <TextEditor
        draft={prompt.display}
        caret={prompt.caret}
        tone="idle"
        maxLines={maxLines}
        columns={columns}
        placeholder={prompt.placeholder}
      />
      {noteLines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
      <Box paddingX={1}>
        <KeyHints items={HINTS} maxWidth={Math.max(10, columns - 2)} />
      </Box>
    </Box>
  )
}
