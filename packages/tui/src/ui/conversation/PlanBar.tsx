import { Box, Text } from 'ink'
import type { PlanNote } from '@magic/protocol'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { PLAN_INDENT, type PlanBlock, type PlanBlockRow } from '../../boards/conversation/plan.ts'

export type PlanBarProps = {
  readonly plan: PlanNote | null
  /** **账层的块**——`planBlockOf` 的产出，本组件只画不算（滑窗与高度都在账层）。 */
  readonly block: PlanBlock
  readonly collapsed: boolean
}

/**
 * Linear single-session Todo bar (distinct from `/ps` collaboration panel).
 * Header `Plan  done/total  Ctrl+T` plus goal row and one row per step.
 *
 * ⚠️ **本组件不数行、不折行、不截断、不取窗**（2026-12-04 返修）：行账只有
 * `planBlockOf` 一处（滑窗以当前步骤为中心；步骤是陈述短句，一行就是一步）。
 * 上一版自己切片、每步强画一行、自己造溢出提示——账与屏分家，矮终端上动态区
 * 行数超预算，Ink 重绘残影把前后两帧拼进同一行，屏上出现交错碎片。
 * glyph 与文字的间隔是**字符拼**的：flex 的 gap 会在窄屏被 yoga 压成 0。
 * 头行只放短件（Plan · N/M · 把手）——goal 长句在表头行，头行**恒一行**。
 */
export function PlanBar({ plan, block, collapsed }: PlanBarProps) {
  const theme = useTheme()
  if (plan === null || plan.steps.length === 0 || block.height === 0) return null

  const doneCount = plan.steps.filter((step) => step.status === 'completed').length

  return (
    <Box flexDirection="column" paddingX={2}>
      <Text>{' '}</Text>
      <Box flexDirection="row" gap={1}>
        <Text bold color={theme.accent.brand}>{'Plan'}</Text>
        <Text color={theme.text.muted}>{`${doneCount}/${plan.steps.length}`}</Text>
        <Text color={theme.text.muted}>{collapsed ? 'Ctrl+T ▸' : 'Ctrl+T ▾'}</Text>
      </Box>
      {block.rows.map((row) => (
        <PlanLine key={row.kind === 'goal' ? 'plan:goal' : `plan:${row.at}`} row={row} />
      ))}
    </Box>
  )
}

function PlanLine({ row }: { readonly row: PlanBlockRow }) {
  const theme = useTheme()

  if (row.kind === 'goal') {
    return (
      <Text bold color={theme.text.primary} wrap="truncate-end">{row.text}</Text>
    )
  }

  const isDone = row.status === 'completed'
  const isDoing = row.status === 'in_progress'
  const glyph = isDone ? SYMBOLS.ok : isDoing ? SYMBOLS.dot : SYMBOLS.idle
  const glyphColor = isDone ? theme.semantic.ok : isDoing ? theme.accent.brand : theme.text.subtle
  const textColor = isDone ? theme.text.muted : isDoing ? theme.text.primary : theme.text.secondary

  // 「方块 ＋ 空格」是**字符拼**的（`MARK_WIDTH`）：flex 的 gap 会在窄屏被 yoga 压成 0。
  // 步骤是陈述短句、**不折**（用户定稿：字符可控，不为超宽养折行机器）——
  // `truncate-end` 只是布局保险：内容放得下时一个字不动，真超宽时保住高度账。
  return (
    <Box paddingLeft={PLAN_INDENT}>
      <Box flexShrink={0}>
        <Text color={glyphColor}>{`${glyph} `}</Text>
      </Box>
      <Text color={textColor} bold={isDoing} wrap="truncate-end">{row.text}</Text>
    </Box>
  )
}
