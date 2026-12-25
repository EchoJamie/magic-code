import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { QuestionPrompt, ShellView } from '../../../view.ts'
import { clip } from '../../composer/TextEditor.tsx'
import { WorkGraphView, groupTasksByStage } from '../../content/WorkGraphView.tsx'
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
  { key: 'Esc', label: 'cancel' },
]

const SCHEDULE_CONFIRM_PREFIX = '确认定时任务：'

function isScheduleConfirmQuestion(question: ChoiceQuestion): boolean {
  return question.title.startsWith(SCHEDULE_CONFIRM_PREFIX)
}

export function questionOverlayHeight(
  question: ChoiceQuestion,
  view: ShellView,
  rows: number,
): number {
  const compact = rows <= 14
  const scheduleConfirm = isScheduleConfirmQuestion(question)
  const tasks = scheduleConfirm ? [] : (view.collaboration?.tasks ?? [])
  const maxSummaryLines = scheduleConfirm ? 8 : 6
  const bodyRows = tasks.length > 0
    ? (() => {
        const stages = groupTasksByStage(tasks)
        return 1 + stages.length + tasks.length + 1
      })()
    : Math.min(question.summary.length, maxSummaryLines) + (question.summary.length > maxSummaryLines ? 1 : 0)
  const sections = 1 + (bodyRows > 0 ? 1 : 0) + 1 + (question.note ? 1 : 0) + 1
  const gaps = compact ? 0 : Math.max(0, sections - 1)
  return 1 + bodyRows + 2 + (question.note ? 1 : 0) + 1 + gaps
}

export function QuestionOverlay({ question, view, columns, rows }: QuestionOverlayProps) {
  const theme = useTheme()
  const compact = rows <= 14
  const scheduleConfirm = isScheduleConfirmQuestion(question)
  const tasks = scheduleConfirm ? [] : (view.collaboration?.tasks ?? [])
  const stages = tasks.length > 0 ? groupTasksByStage(tasks) : []
  const maxSummaryLines = scheduleConfirm ? 8 : 6
  const meta = tasks.length > 0
    ? `${tasks.length} tasks  ${stages.length} stages`
    : scheduleConfirm
      ? '写操作确认 · 取消无副作用'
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
      {tasks.length > 0 ? (
        <WorkGraphView
          tasks={tasks}
          mode="confirm"
          members={view.collaboration?.members}
          messages={view.collaboration?.messages}
          columns={width}
        />
      ) : question.summary.length > 0 ? (
        <Box flexDirection="column" paddingX={2}>
          {question.summary.slice(0, maxSummaryLines).map((line, index) => (
            <Text key={`sum:${index}`} color={theme.text.secondary}>
              {clip(line, Math.max(1, width - 2))}
            </Text>
          ))}
          {question.summary.length > maxSummaryLines ? (
            <Text color={theme.text.muted}>{`... (+${question.summary.length - maxSummaryLines} more)`}</Text>
          ) : null}
        </Box>
      ) : null}
    </ConfirmCard>
  )
}
