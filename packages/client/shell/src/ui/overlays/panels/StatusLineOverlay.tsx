import { Box, Text } from 'ink'
import { statusLineCellsOf, statusLineColorOf } from '../../../boards/settings/config.ts'
import { useTheme } from '../../../theme/context.tsx'
import { branchLabelOf, type Picker, type ShellView } from '../../../view.ts'
import { StatusBar } from '../../composer/StatusBar.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import {
  inlinePanelHeightOf,
  panelRowsToSelectItems,
  panelVisibleBudget,
  pickerNoteOf,
  selectListHeightOf,
  wrappedNoteLines,
} from './helpers.tsx'

export type StatusLineOverlayProps = {
  readonly picker: Picker
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'toggle' },
  { key: 'Esc', label: 'back' },
]

function statusLineLayoutOf(picker: Picker, columns: number, rows: number) {
  const compact = rows <= 14
  const items = panelRowsToSelectItems(picker, { activeBadge: 'ON', cleanDescription: true })
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const previewRows = 2
  const chromeRows = 2 + (compact ? 0 : 2) + previewRows + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = previewRows + listHeight + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, items, noteLines, visibleCount, totalHeight }
}

export function statusLineOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return statusLineLayoutOf(picker, columns, rows).totalHeight
}

/** `/config` -> Status Bar customization panel with live `<StatusBar />` preview strip. */
export function StatusLineOverlay({ picker, view, columns, rows }: StatusLineOverlayProps) {
  const theme = useTheme()
  const layout = statusLineLayoutOf(picker, columns, rows)

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Status Bar'}
      width={columns}
      hints={HINTS}
    >
      <Box flexDirection="column">
        <Box paddingX={1}>
          <Text color={theme.text.muted}>Preview</Text>
        </Box>
        <StatusBar
          status={view.status}
          columns={columns}
          cells={statusLineCellsOf(view.statusLine)}
          color={statusLineColorOf(view.statusLine)}
          workspace={view.workspace}
          branch={branchLabelOf(view.gitState)}
          hints={[]}
        />
      </Box>
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
      />
      {layout.noteLines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
    </InlinePanel>
  )
}
