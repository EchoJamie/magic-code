import { Box, Text } from 'ink'
import type { ReactElement } from 'react'
import { PickerList, hintLines, pickerBudget, pickerLayout, tabLines, titleLines } from '../../components/picker.ts'
import { readerLayout, RecordReader } from '../../components/reader.ts'
import { resolveActiveOverlay } from '../../store/overlaySlice.ts'
import { useTheme } from '../../theme/context.tsx'
import type { QuestionPrompt, ShellView } from '../../view.ts'
import { clip } from '../composer/TextEditor.tsx'
import { QuickPick, quickPickHeightOf } from '../primitives/QuickPick.tsx'
import { EffortQuickPick, effortQuickPickHeight } from './quick/EffortQuickPick.tsx'
import { InputPurposePick, inputPurposeHeight } from './quick/InputPurposePick.tsx'
import { ModelQuickPick, modelQuickPickHeight } from './quick/ModelQuickPick.tsx'
import { PromptOverlay, promptOverlayHeight } from './quick/PromptOverlay.tsx'
import { SecretAuthOverlay, secretAuthHeight } from './quick/SecretAuthOverlay.tsx'
import { SkillsQuickPick, skillsQuickPickHeight } from './quick/SkillsQuickPick.tsx'
import { TaskInterruptPick, taskInterruptHeight } from './quick/TaskInterruptPick.tsx'

export type OverlayHostProps = {
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
  readonly maxDraftLines: number
  readonly motionNow: number | null
  readonly renderChoiceQuestion: (
    question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }>,
    columns: number,
  ) => readonly ReactElement[]
}

/** Exact line-count height matching `<OverlayHost />` for `dockHeightOf` parity. */
export function overlayHeightOf(
  view: ShellView,
  columns: number,
  rows: number,
  maxDraftLines: number,
  choiceQuestionLines: (
    question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }>,
    columns: number,
  ) => number,
): number | null {
  const active = resolveActiveOverlay(view)
  if (active === null) return null

  switch (active.kind) {
    case 'secret-auth':
      return secretAuthHeight()
    case 'question-confirm':
      return choiceQuestionLines(active.question, columns)
    case 'prompt':
      return promptOverlayHeight(active.prompt, columns, maxDraftLines)
    case 'model-choice':
      return modelQuickPickHeight(active.picker, columns, rows)
    case 'model-reasoning':
      return effortQuickPickHeight(active.picker, columns, rows)
    case 'skills':
      return skillsQuickPickHeight(active.picker, columns, rows)
    case 'task-interrupt':
      return taskInterruptHeight(active.picker, columns, rows)
    case 'input-purpose':
      return inputPurposeHeight(active.picker, columns, rows)
    case 'loading':
      return quickPickHeightOf({
        items: [],
        visibleCount: 1,
        width: columns,
        loading: true,
        hasHints: true,
        divider: false,
        compact: rows <= 14,
      })
    case 'reader':
      return readerLayout(active.reader, columns, rows).height
    case 'legacy-picker': {
      const candidates = pickerLayout(
        active.picker,
        pickerBudget(active.picker, columns, rows),
        columns,
      ).height
      const hint = hintLines(active.picker, columns).length
      const title = titleLines(active.picker, columns) + tabLines(active.picker)
      return candidates + hint + title
    }
    case 'archived':
      return 1
  }
}

/**
 * Central Overlay Host: resolves the active overlay descriptor from `overlaySlice`
 * and renders T3 light quick-picks, async loading placeholders, or T4/T5 bridges.
 */
export function OverlayHost({
  view,
  columns,
  rows,
  maxDraftLines,
  motionNow,
  renderChoiceQuestion,
}: OverlayHostProps) {
  const theme = useTheme()
  const active = resolveActiveOverlay(view)
  if (active === null) return null

  switch (active.kind) {
    case 'secret-auth':
      return <SecretAuthOverlay question={active.question} columns={columns} />

    case 'question-confirm':
      return <>{renderChoiceQuestion(active.question, columns)}</>

    case 'prompt':
      return <PromptOverlay prompt={active.prompt} columns={columns} maxLines={maxDraftLines} />

    case 'model-choice':
      return <ModelQuickPick picker={active.picker} columns={columns} rows={rows} />

    case 'model-reasoning':
      return <EffortQuickPick picker={active.picker} columns={columns} rows={rows} />

    case 'skills':
      return <SkillsQuickPick picker={active.picker} columns={columns} rows={rows} />

    case 'task-interrupt':
      return <TaskInterruptPick picker={active.picker} columns={columns} rows={rows} />

    case 'input-purpose':
      return <InputPurposePick picker={active.picker} columns={columns} rows={rows} />

    case 'loading':
      return (
        <QuickPick
          divider={false}
          compact={rows <= 14}
          title={active.loading.command}
          loading
          loadingLabel={active.loading.label}
          items={[]}
          selectedIndex={0}
          width={columns}
          hints={[{ key: 'Esc', label: 'cancel' }]}
        />
      )

    case 'reader':
      return <RecordReader reader={active.reader} columns={columns} rows={rows} />

    case 'legacy-picker':
      return <PickerList picker={active.picker} columns={columns} rows={rows} now={motionNow} />

    case 'archived':
      return (
        <Box paddingX={1}>
          <Text color={theme.semantic.warn}>
            {clip('Archived session   Ctrl+G restore / view draft   /resume switch   Ctrl+O log', Math.max(1, columns - 2))}
          </Text>
        </Box>
      )
  }
}
