import { Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'

export type DividerProps = {
  readonly width: number
  readonly color?: string | undefined
}

/** Hairline horizontal rule (`─`) reserved exclusively for composer/panel boundaries. */
export function Divider({ width, color }: DividerProps) {
  const theme = useTheme()
  const line = SYMBOLS.hairline.repeat(Math.max(1, width))
  return <Text color={color ?? theme.border.hairline}>{line}</Text>
}
