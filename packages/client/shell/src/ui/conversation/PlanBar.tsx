import { Box, Text } from 'ink'
import type { PlanNote } from '@magic/contracts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { useEffectiveWidth } from '../primitives/Viewport.tsx'

export type PlanBarProps = {
  readonly plan: PlanNote | null
  readonly collapsed: boolean
  readonly top?: number | undefined
  readonly maxVisible?: number | undefined
  readonly columns: number
}

/**
 * Linear single-session Todo bar (distinct from DAG `WorkGraphView`).
 * Shows `Plan  <goal>  done/total` and collapsible step list toggled by `Ctrl+T`.
 */
export function PlanBar({
  plan,
  collapsed,
  top = 0,
  maxVisible = 6,
  columns,
}: PlanBarProps) {
  const theme = useTheme()
  const safeColumns = useEffectiveWidth(columns)
  if (plan === null || plan.steps.length === 0) return null

  const doneCount = plan.steps.filter((s) => s.status === 'completed').length
  const totalCount = plan.steps.length
  const visibleCount = Math.max(1, Math.min(maxVisible, totalCount))
  const clampedTop = Math.max(0, Math.min(top, Math.max(0, totalCount - visibleCount)))
  const shown = collapsed ? [] : plan.steps.slice(clampedTop, clampedTop + visibleCount)
  const hiddenAbove = collapsed ? 0 : clampedTop
  const hiddenBelow = collapsed ? 0 : Math.max(0, totalCount - (clampedTop + shown.length))

  return (
    <Box flexDirection="column" width={safeColumns} paddingX={2}>
      <Box flexDirection="row" justifyContent="space-between">
        <Box flexDirection="row" gap={2} flexGrow={1}>
          <Text bold color={theme.accent.brand}>Plan</Text>
          {plan.goal !== '' ? (
            <Text color={theme.text.primary} wrap="truncate-end">{plan.goal}</Text>
          ) : null}
          <Text color={theme.text.muted}>{`${doneCount}/${totalCount}`}</Text>
        </Box>
        <Box flexShrink={0}>
          <Text color={theme.text.muted}>
            {collapsed ? 'Ctrl+T ▸' : 'Ctrl+T ▾'}
          </Text>
        </Box>
      </Box>

      {!collapsed && hiddenAbove > 0 ? (
        <Text color={theme.text.subtle}>{`  … +${hiddenAbove} above (PgUp)`}</Text>
      ) : null}

      {shown.map((step, idx) => {
        const isDone = step.status === 'completed'
        const isDoing = step.status === 'in_progress'
        const glyph = isDone ? SYMBOLS.ok : isDoing ? SYMBOLS.dot : SYMBOLS.idle
        const glyphColor = isDone ? theme.semantic.ok : isDoing ? theme.accent.brand : theme.text.subtle
        const textColor = isDone ? theme.text.muted : isDoing ? theme.text.primary : theme.text.secondary

        return (
          <Box key={`${clampedTop + idx}:${step.text}`} flexDirection="row" gap={1} paddingLeft={2}>
            <Text color={glyphColor}>{glyph}</Text>
            <Text color={textColor} bold={isDoing} wrap="truncate-end">{step.text}</Text>
          </Box>
        )
      })}

      {!collapsed && hiddenBelow > 0 ? (
        <Text color={theme.text.subtle}>{`  … +${hiddenBelow} more (PgDn)`}</Text>
      ) : null}
    </Box>
  )
}
