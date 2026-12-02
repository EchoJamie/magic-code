import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { QuestionPrompt, ShellView } from '../../../view.ts'
import { clip } from '../../composer/TextEditor.tsx'
import { WorkGraphView, groupNodesByStage } from '../../content/WorkGraphView.tsx'
import { ConfirmCard, type ConfirmOption } from '../../primitives/ConfirmCard.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'

type ChoiceQuestion = Extract<QuestionPrompt, { readonly kind: 'choice-input' }>

export type QuestionOverlayProps = {
  readonly question: ChoiceQuestion
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'submit' },
  { key: 'Type', label: 'feedback' },
  { key: 'Esc', label: 'clear' },
]

export function questionOverlayHeight(
  question: ChoiceQuestion,
  view: ShellView,
  rows: number,
): number {
  const compact = rows <= 14
  const workNodes = view.collaboration?.workGraph ?? []
  const bodyRows = workNodes.length > 0
    ? (() => {
        const stages = groupNodesByStage(workNodes)
        return 1 + 1 + stages.length + workNodes.length + 1 + 2
      })()
    : Math.min(question.summary.length, 6) + (question.summary.length > 6 ? 1 : 0)
  const sections = 1 + (bodyRows > 0 ? 1 : 0) + 1 + (question.note ? 1 : 0) + 1
  const gaps = compact ? 0 : Math.max(0, sections - 1)
  return 1 + bodyRows + 2 + (question.note ? 1 : 0) + 1 + gaps
}

/**
 * WorkGraph DAG approval & choice confirmation card (Scenario 6d):
 * reuses `<ConfirmCard>` + `<WorkGraphView mode="confirm" />` when DAG nodes exist,
 * otherwise displays structured summary items cleanly.
 */
export function QuestionOverlay({ question, view, columns, rows }: QuestionOverlayProps) {
  const theme = useTheme()
  const compact = rows <= 14
  const workNodes = view.collaboration?.workGraph ?? []
  const stages = workNodes.length > 0 ? groupNodesByStage(workNodes) : []
  const meta = workNodes.length > 0
    ? `${workNodes.length} nodes  ${stages.length} stages`
    : undefined

  const options: readonly ConfirmOption[] = [
    {
      id: 'approve',
      label: question.approveLabel,
    },
    {
      id: 'feedback',
      label: `${question.feedbackLabel}:`,
      acceptInput: true,
      inputValue: question.feedback,
      inputPlaceholder: '(type changes directly)',
    },
  ]

  const width = Math.max(10, columns - 2)

  return (
    <ConfirmCard
      divider={false}
      compact={compact}
      title={question.title}
      meta={meta}
      width={columns}
      options={options}
      selectedIndex={question.selected}
      note={question.note}
      hints={HINTS}
    >
      {workNodes.length > 0 ? (
        <WorkGraphView
          nodes={workNodes}
          mode="confirm"
          members={view.collaboration?.members}
          authorized={view.collaboration?.workGraphAuthorized === true}
          columns={width}
        />
      ) : question.summary.length > 0 ? (
        <Box flexDirection="column" paddingX={2}>
          {question.summary.slice(0, 6).map((line, index) => (
            <Text key={`sum:${index}`} color={theme.text.secondary}>
              {clip(line, Math.max(1, width - 2))}
            </Text>
          ))}
          {question.summary.length > 6 ? (
            <Text color={theme.text.muted}>{`… +${question.summary.length - 6} nodes`}</Text>
          ) : null}
        </Box>
      ) : null}
    </ConfirmCard>
  )
}
