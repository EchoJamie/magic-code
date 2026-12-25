import { Box, Text } from 'ink'
import stringWidth from 'string-width'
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
  columns = 80,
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
  const noteRows = question.note && (!scheduleConfirm || columns >= 44) ? 1 : 0
  const sections = 1 + (bodyRows > 0 ? 1 : 0) + 1 + noteRows + 1
  const gaps = compact ? 0 : Math.max(0, sections - 1)
  return 1 + bodyRows + 2 + noteRows + 1 + gaps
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
      ? columns >= 68
        ? '写操作确认 · 取消无副作用'
        : columns >= 52
          ? '写确认'
          : undefined
      : undefined
  const headerReserve = meta === undefined ? 6 : Math.max(12, stringWidth(meta) + 8)
  const title = scheduleConfirm ? clip(question.title, Math.max(8, columns - headerReserve)) : question.title

  const width = Math.max(10, columns - 2)
  const feedbackPrefix = `${question.feedbackLabel}:`
  const feedbackPrefixWidth = stringWidth(feedbackPrefix)
  // ConfirmCard row overhead: paddingX(2) + cursor(1) + gap(1) + "2. "(3) + prefix + space(1).
  const feedbackValueBudget = Math.max(1, columns - 8 - feedbackPrefixWidth)
  const approveLabel = scheduleConfirm ? clip(question.approveLabel, Math.max(1, columns - 7)) : question.approveLabel
  const feedbackPlaceholder = scheduleConfirm && columns < 56
    ? feedbackValueBudget >= 6 ? clip('(取消/调整)', feedbackValueBudget) : '_'
    : scheduleConfirm
      ? clip('(type changes directly)', feedbackValueBudget)
      : '(type changes directly)'
  const feedbackValue = scheduleConfirm
    ? clip(question.feedback, feedbackValueBudget)
    : question.feedback

  const options: readonly ConfirmOption[] = [
    {
      id: 'approve',
      label: approveLabel,
    },
    {
      id: 'feedback',
      label: feedbackPrefix,
      acceptInput: true,
      inputValue: feedbackValue,
      inputPlaceholder: feedbackPlaceholder,
    },
  ]

  const note = question.note && (!scheduleConfirm || columns >= 44)
    ? (scheduleConfirm ? clip(question.note, Math.max(8, width - 2)) : question.note)
    : undefined

  return (
    <ConfirmCard
      divider={false}
      compact={compact}
      title={title}
      meta={meta}
      width={columns}
      options={options}
      selectedIndex={question.selected}
      note={note}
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
