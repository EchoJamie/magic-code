import { Box, Text } from 'ink'
import { resolveActiveOverlay } from '../../store/overlaySlice.ts'
import { useTheme } from '../../theme/context.tsx'
import type { ShellView } from '../../view.ts'
import { clip } from '../composer/TextEditor.tsx'
import { QuickPick, quickPickHeightOf } from '../primitives/QuickPick.tsx'
import { InlineTranscriptReader, inlineReaderHeightOf } from '../reader/TranscriptScreen.tsx'
import { CompactOverlay, compactOverlayHeight } from './panels/CompactOverlay.tsx'
import { ClusterOverlay, clusterOverlayHeight } from './panels/ClusterOverlay.tsx'
import { ConfigOverlay, configOverlayHeight } from './panels/ConfigOverlay.tsx'
import { McpOverlay, mcpOverlayHeight } from './panels/McpOverlay.tsx'
import { MemoryOverlay, memoryOverlayHeight } from './panels/MemoryOverlay.tsx'
import { ModelManagerOverlay, modelManagerOverlayHeight } from './panels/ModelManagerOverlay.tsx'
import { PathsInfoOverlay, pathsInfoOverlayHeight } from './panels/PathsInfoOverlay.tsx'
import { PendingInputOverlay, pendingInputOverlayHeight } from './panels/PendingInputOverlay.tsx'
import { PsOverlay, psOverlayHeight } from './panels/ps/PsOverlay.tsx'
import { QuestionOverlay, questionOverlayHeight } from './panels/QuestionOverlay.tsx'
import { ResumeOverlay, resumeOverlayHeight } from './panels/ResumeOverlay.tsx'
import { ScheduleOverlay, scheduleOverlayHeight } from './panels/ScheduleOverlay.tsx'
import { StatusLineOverlay, statusLineOverlayHeight } from './panels/StatusLineOverlay.tsx'
import { StatusOverlay, statusOverlayHeight } from './panels/StatusOverlay.tsx'
import { TargetOverlay, targetOverlayHeight } from './panels/TargetOverlay.tsx'
import { WebOverlay, webOverlayHeight } from './panels/WebOverlay.tsx'
import { WorktreeOverlay, worktreeOverlayHeight } from './panels/WorktreeOverlay.tsx'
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
}

/** Exact line-count height matching `<OverlayHost />` for `dockHeightOf` parity. */
export function overlayHeightOf(
  view: ShellView,
  columns: number,
  rows: number,
  maxDraftLines: number,
): number | null {
  const active = resolveActiveOverlay(view)
  if (active === null) return null

  switch (active.kind) {
    case 'secret-auth':
      return secretAuthHeight()
    case 'question-confirm':
      return questionOverlayHeight(active.question, view, rows, columns)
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
    case 'ps':
      return psOverlayHeight(active.picker, view, columns, rows)
    case 'schedule':
      return scheduleOverlayHeight(active.picker, columns, rows)
    case 'config':
      return configOverlayHeight(active.picker, columns, rows)
    case 'statusline':
      return statusLineOverlayHeight(active.picker, columns, rows)
    case 'resume':
      return resumeOverlayHeight(active.picker, columns, rows)
    case 'paths-info':
      return pathsInfoOverlayHeight(active.picker, rows)
    case 'status':
      return statusOverlayHeight(active.picker, rows)
    case 'cluster':
      return clusterOverlayHeight(active.picker, columns, rows)
    case 'target':
      return targetOverlayHeight(active.picker, columns, rows)
    case 'voice-config':
    case 'model-manager':
      return modelManagerOverlayHeight(active.picker, columns, rows)
    case 'mcp':
      return mcpOverlayHeight(active.picker, columns, rows)
    case 'web':
      return webOverlayHeight(active.picker, columns, rows)
    case 'memory':
      return memoryOverlayHeight(active.picker, columns, rows)
    case 'compact':
      return compactOverlayHeight(active.picker, columns, rows)
    case 'pending-input':
      return pendingInputOverlayHeight(active.picker, columns, rows)
    case 'worktree':
      return worktreeOverlayHeight(active.worktrees, active.selectedIndex, columns, rows, active.note)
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
      return inlineReaderHeightOf(active.reader, columns, rows)
    case 'archived':
      return 1
  }
}

/**
 * Central Overlay Host: resolves the active overlay descriptor from `overlaySlice`
 * and renders T3 light quick-picks, T4 mid-tier inline panels, or T5 reader bridge.
 */
export function OverlayHost({
  view,
  columns,
  rows,
  maxDraftLines,
}: OverlayHostProps) {
  const theme = useTheme()
  const active = resolveActiveOverlay(view)
  if (active === null) return null

  switch (active.kind) {
    case 'secret-auth':
      return <SecretAuthOverlay question={active.question} columns={columns} />

    case 'question-confirm':
      return <QuestionOverlay question={active.question} view={view} columns={columns} rows={rows} />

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

    case 'ps':
      return <PsOverlay picker={active.picker} view={view} columns={columns} rows={rows} />
    case 'schedule':
      return <ScheduleOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'config':
      return <ConfigOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'statusline':
      return <StatusLineOverlay picker={active.picker} view={view} columns={columns} rows={rows} />

    case 'resume':
      return <ResumeOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'paths-info':
      return <PathsInfoOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'status':
      return <StatusOverlay picker={active.picker} columns={columns} rows={rows} />
    case 'cluster':
      return <ClusterOverlay picker={active.picker} columns={columns} rows={rows} />
    case 'target':
      return <TargetOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'voice-config':
    case 'model-manager':
      return <ModelManagerOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'mcp':
      return <McpOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'web':
      return <WebOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'memory':
      return <MemoryOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'compact':
      return <CompactOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'pending-input':
      return <PendingInputOverlay picker={active.picker} columns={columns} rows={rows} />

    case 'worktree':
      return (
        <WorktreeOverlay
          title={active.title}
          worktrees={active.worktrees}
          selectedIndex={active.selectedIndex}
          note={active.note}
          columns={columns}
          rows={rows}
        />
      )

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
      return <InlineTranscriptReader reader={active.reader} columns={columns} rows={rows} />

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
