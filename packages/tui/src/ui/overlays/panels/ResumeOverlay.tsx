import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker } from '../../../view.ts'
import { FilterInput } from '../../primitives/FilterInput.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import {
  DetailPane,
  detailWindowOf,
  inlinePanelHeightOf,
  panelRowsToSelectItems,
  panelVisibleBudget,
  pickerNoteOf,
  selectListHeightOf,
  wrappedNoteLines,
} from './helpers.tsx'

export type ResumeOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS_SESSION: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Type', label: 'filter' },
  { key: 'Enter', label: 'resume' },
  { key: 'Tab', label: 'scope' },
  { key: 'Ctrl+G', label: 'actions' },
  { key: 'Esc', label: 'close' },
]

const HINTS_ACTIONS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'back' },
]

function resumeLayoutOf(picker: Picker, columns: number, rows: number) {
  const compact = rows <= 14
  const isSessionList = picker.source === 'session'
  const isHistory = picker.source === 'session-history'
  const items = panelRowsToSelectItems(picker, {
    activeBadge: isSessionList ? '正在用' : undefined,
    cleanDescription: true,
  })
  const maxHalf = Math.max(4, Math.floor((Math.max(8, rows) - 1) / 2))
  const detailMax = picker.detail !== undefined && picker.detail.length > 0
    ? Math.max(2, Math.min(isHistory ? 10 : 6, maxHalf - 4))
    : 0
  const detail = detailWindowOf(picker.detail, picker.detailTop, columns, detailMax)
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + detail.height + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = listHeight + detail.height + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, isSessionList, isHistory, items, detail, noteLines, visibleCount, totalHeight }
}

export function resumeOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return resumeLayoutOf(picker, columns, rows).totalHeight
}

/**
 * `/resume` Session & Actions inline panel (Scenario 6c):
 * live filter, workspace-grouped list with active badge, and inline detail preview.
 */
export function ResumeOverlay({ picker, columns, rows }: ResumeOverlayProps) {
  const theme = useTheme()
  const layout = resumeLayoutOf(picker, columns, rows)
  const query = picker.filter ?? ''

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Resume Session'}
      rightHeader={layout.isSessionList ? <FilterInput query={query} focused placeholder="_" /> : undefined}
      width={columns}
      hints={layout.isSessionList ? HINTS_SESSION : HINTS_ACTIONS}
    >
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        highlightQuery={layout.isSessionList ? query : undefined}
        emptyText={query !== '' ? `No sessions matching "${query}"` : 'No sessions yet'}
      />
      <DetailPane window={layout.detail} />
      {layout.noteLines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
    </InlinePanel>
  )
}
