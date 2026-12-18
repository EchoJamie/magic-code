import { Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'

export type BadgeTone = 'neutral' | 'brand' | 'ref' | 'purple' | 'ok' | 'warn' | 'danger'

export type BadgeProps = {
  readonly label: string
  readonly tone?: BadgeTone | undefined
  readonly bold?: boolean | undefined
  readonly padded?: boolean | undefined
}

/** Semantic pill badge backed by `theme.surface.badge` when color is enabled. */
export function Badge({ label, tone = 'neutral', bold = false, padded = true }: BadgeProps) {
  const theme = useTheme()
  const colorMap: Record<BadgeTone, string | undefined> = {
    neutral: theme.text.secondary,
    brand: theme.accent.brand,
    ref: theme.accent.ref,
    purple: theme.accent.purple,
    ok: theme.semantic.ok,
    warn: theme.semantic.warn,
    danger: theme.semantic.danger,
  }

  return (
    <Text
      color={colorMap[tone]}
      backgroundColor={theme.surface.badge}
      bold={bold}
    >
      {padded ? ` ${label} ` : label}
    </Text>
  )
}
