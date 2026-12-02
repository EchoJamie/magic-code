import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Divider } from './Divider.tsx'
import { KeyHints, type KeyHintItem } from './KeyHints.tsx'

export type ConfirmOption = {
  readonly id: string
  readonly label: string
  readonly description?: string | undefined
  readonly inputValue?: string | undefined
  readonly inputPlaceholder?: string | undefined
  readonly acceptInput?: boolean | undefined
}

export type ConfirmCardProps = {
  readonly title: string
  readonly meta?: string | undefined
  readonly width: number
  readonly divider?: boolean | undefined
  readonly compact?: boolean | undefined
  readonly options: readonly ConfirmOption[]
  readonly selectedIndex: number
  readonly note?: string | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
  readonly children?: ReactNode
}

/**
 * Approval/confirmation card container (D8): uses `◆` anchor, optional structured body
 * (e.g. `<WorkGraphView mode="confirm" />`), numbered decision options, and KeyHints.
 */
export function ConfirmCard({
  title,
  meta,
  width,
  divider = true,
  compact = false,
  options,
  selectedIndex,
  note,
  hints,
  children,
}: ConfirmCardProps) {
  const theme = useTheme()
  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, options.length - 1)))

  return (
    <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
      {divider ? <Divider width={width} /> : null}
      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Box flexDirection="row" gap={1}>
          <Text color={theme.semantic.warn} bold>{SYMBOLS.attention}</Text>
          <Text bold color={theme.text.primary}>{title}</Text>
        </Box>
        {meta !== undefined && meta !== '' ? (
          <Text color={theme.text.muted}>{meta}</Text>
        ) : null}
      </Box>
      {children !== undefined ? <Box flexDirection="column">{children}</Box> : null}
      <Box flexDirection="column" paddingX={1}>
        {options.map((option, index) => {
          const selected = index === clampedIndex
          const rowBg = selected && !theme.selectedInverse ? theme.surface.selected : undefined
          const rowInverse = selected && theme.selectedInverse
          const prefix = `${index + 1}. `
          const inputDisplay = option.acceptInput
            ? ` ${option.inputValue && option.inputValue !== '' ? option.inputValue : (option.inputPlaceholder ?? '_')}`
            : ''

          return (
            <Box
              key={option.id}
              flexDirection="row"
              gap={1}
              backgroundColor={rowBg}
            >
              <Box width={1} flexShrink={0}>
                <Text
                  color={selected ? theme.accent.brand : theme.text.subtle}
                  bold={selected}
                  inverse={rowInverse}
                >
                  {selected ? SYMBOLS.cursor : ' '}
                </Text>
              </Box>
              <Text
                color={selected ? theme.text.primary : theme.text.secondary}
                bold={selected}
                inverse={rowInverse}
                backgroundColor={rowBg}
              >
                {`${prefix}${option.label}${inputDisplay}`}
              </Text>
              {option.description !== undefined && option.description !== '' ? (
                <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                  {option.description}
                </Text>
              ) : null}
            </Box>
          )
        })}
      </Box>
      {note !== undefined && note !== '' ? (
        <Box paddingX={1}>
          <Text color={theme.semantic.warn}>{note}</Text>
        </Box>
      ) : null}
      {hints !== undefined && hints.length > 0 ? (
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={Math.max(10, width - 2)} />
        </Box>
      ) : null}
    </Box>
  )
}
