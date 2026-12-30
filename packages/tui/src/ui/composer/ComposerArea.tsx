import { Box, Text } from 'ink'
import type { ReactElement } from 'react'
import type { StatusLineCell } from '@magic/protocol'
import type { ShellView } from '../../view.ts'
import { argHintOf, branchLabelOf, commandsForView } from '../../view.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Divider } from '../primitives/Divider.tsx'
import { Toast } from '../primitives/Toast.tsx'
import { useEffectiveWidth } from '../primitives/Viewport.tsx'
import { ActivityBar } from './ActivityBar.tsx'
import { COMPLETION_VISIBLE_COUNT, CompletionMenu } from './CompletionMenu.tsx'
import { ContextStrip } from './ContextStrip.tsx'
import { StatusBar } from './StatusBar.tsx'
import { PLACEHOLDER_LOST, TextEditor, placeholderOf, type ComposerTone } from './TextEditor.tsx'

export type ComposerAreaProps = {
  readonly view: ShellView
  readonly columns: number
  readonly maxDraftLines: number
  readonly maxCompletionRows?: number | undefined
  readonly statusCells: readonly StatusLineCell[]
  readonly statusColor: boolean
  readonly statusSnapshot: ShellView['status']
  readonly now?: number | null | undefined
  readonly dockOverride?: ReactElement | readonly ReactElement[] | null | undefined
  readonly showEditor?: boolean | undefined
  readonly hideCollabStrip?: boolean | undefined
  readonly hideActivityHints?: boolean | undefined
  readonly hideStatusHints?: boolean | undefined
}

function toneOf(view: ShellView): ComposerTone {
  if (view.status.state === 'retrying') return 'retrying'
  if (view.status.state === 'working') {
    const runningTool = view.rows.some((row) => row.kind === 'tool' && row.state === 'running')
    return runningTool ? 'working' : 'waiting'
  }
  return 'idle'
}

export function ComposerArea({
  view,
  columns,
  maxDraftLines,
  maxCompletionRows = COMPLETION_VISIBLE_COUNT,
  statusCells,
  statusColor,
  statusSnapshot,
  now = null,
  dockOverride = null,
  showEditor = true,
  commandSpecs,
  hideCollabStrip = false,
  hideActivityHints = false,
  hideStatusHints = false,
}: ComposerAreaProps & {
  readonly commandSpecs?: readonly { readonly name: string; readonly summary?: string; readonly argHint?: string }[] | undefined
}) {
  const theme = useTheme()
  const safeWidth = useEffectiveWidth(columns)
  const tone = toneOf(view)
  const placeholder = view.status.state === 'lost' ? PLACEHOLDER_LOST : placeholderOf(tone)
  const isPathPicker = view.dock.kind === 'picker' && view.dock.picker.source === 'paths'
  const showCompletion = view.dock.kind === 'input' && view.completion !== null

  const activeToast = view.toast ?? (view.flash !== null ? { message: view.flash, tone: 'warn' as const } : null)

  return (
    <Box flexDirection="column" width={safeWidth} flexShrink={0}>
      <ContextStrip view={view} columns={safeWidth} hideCollabStrip={hideCollabStrip} />
      <ActivityBar view={view} columns={safeWidth} now={now} hideHints={hideActivityHints} />

      {/* 两道边用 `border.edge`——比 hairline 亮一档的边界线（线是「面」的替代：与记录区
          的分界靠这两条线本身；hairline 被 markdown 引用/思考块标记共用，不跟着提亮）。 */}
      <Divider width={safeWidth} color={theme.border.edge} />

      <Box flexDirection="column" width={safeWidth}>
        {dockOverride !== null ? dockOverride : null}
        {showEditor ? (
          <Box flexDirection="column">
            {view.inputPurpose === 'next' ? (
              <Box paddingX={1}>
                <Text color={theme.text.muted}>Queued for next turn</Text>
              </Box>
            ) : null}
            <TextEditor
              draft={view.draft}
              caret={view.caret}
              refs={view.refs}
              tone={tone}
              placeholder={placeholder}
              hint={argHintOf(view.draft, (commandSpecs as never) ?? commandsForView(view))}
              maxLines={maxDraftLines}
              columns={safeWidth}
            />
          </Box>
        ) : null}
      </Box>

      <Divider width={safeWidth} color={theme.border.edge} />

      {showCompletion || isPathPicker ? (
        <CompletionMenu
          completion={view.completion}
          pathPicker={isPathPicker ? view.dock.picker : null}
          draft={view.draft}
          columns={safeWidth}
          maxVisible={maxCompletionRows}
        />
      ) : null}

      <StatusBar
        status={statusSnapshot}
        columns={safeWidth}
        cells={statusCells}
        color={statusColor}
        workspace={view.workspace}
        branch={branchLabelOf(view.gitState)}
        targetContext={view.targetContext}
        targetStatus={view.targetStatus}
        hints={hideStatusHints ? [] : undefined}
      />

      {activeToast !== null ? (
        <Toast message={activeToast.message} tone={activeToast.tone} />
      ) : view.exitArmed ? (
        <Box paddingX={1}>
          <Text color={theme.text.muted}>{`${SYMBOLS.warn} Press Ctrl+C again to exit`}</Text>
        </Box>
      ) : null}
    </Box>
  )
}
