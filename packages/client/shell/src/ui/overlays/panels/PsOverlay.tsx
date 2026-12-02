import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker, ShellView } from '../../../view.ts'
import { WorkGraphView, groupNodesByStage } from '../../content/WorkGraphView.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import type { TabItem } from '../../primitives/TabBar.tsx'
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

export type PsOverlayProps = {
  readonly picker: Picker
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
}

const HINTS_TABBED: readonly KeyHintItem[] = [
  { key: 'Tab', label: 'switch tab' },
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open' },
  { key: 'Esc', label: 'close' },
]

const HINTS_DETAIL: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'PgUp/PgDn', label: 'scroll' },
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'back' },
]

function showLiveGraph(picker: Picker, view: ShellView): boolean {
  if (picker.source !== 'collaboration') return false
  const nodes = view.collaboration?.workGraph ?? []
  if (nodes.length === 0) return false
  return !picker.rows.some((row) => row.value.startsWith('node:'))
}

function psLayoutOf(picker: Picker, view: ShellView, columns: number, rows: number) {
  const compact = rows <= 14
  const items = panelRowsToSelectItems(picker, { showStatusRight: true, cleanDescription: true })
  const hasTabs = picker.tabs !== undefined && picker.tabs.length > 0
  const hasGraph = showLiveGraph(picker, view)
  const graphNodes = hasGraph ? (view.collaboration?.workGraph ?? []) : []
  const graphRows = hasGraph
    ? 1 + 1 + groupNodesByStage(graphNodes).length + graphNodes.length + 1 + 2
    : 0
  const maxHalf = Math.max(4, Math.floor((Math.max(8, rows) - 1) / 2))
  const detailMax = picker.detail !== undefined && picker.detail.length > 0
    ? Math.max(2, Math.min(8, maxHalf - 4))
    : 0
  const detail = detailWindowOf(picker.detail, picker.detailTop, columns, detailMax)
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + detail.height + graphRows + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = graphRows + detail.height + listHeight + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, items, hasTabs, hasGraph, graphNodes, detail, noteLines, visibleCount, totalHeight }
}

export function psOverlayHeight(picker: Picker, view: ShellView, columns: number, rows: number): number {
  return psLayoutOf(picker, view, columns, rows).totalHeight
}

/**
 * `/ps` Collaboration DAG & Background Commands mid-tier panel (Scenario 6b):
 * inverted `TabBar`, reusable `<WorkGraphView mode="live" />`, right-aligned member/command rows,
 * and scrollable `DetailPane`.
 */
export function PsOverlay({ picker, view, columns, rows }: PsOverlayProps) {
  const theme = useTheme()
  const layout = psLayoutOf(picker, view, columns, rows)

  const tabs: readonly TabItem[] | undefined = layout.hasTabs
    ? picker.tabs!.map((tab, idx) => ({ id: `tab:${idx}`, label: tab.label }))
    : undefined
  const activeTabIndex = layout.hasTabs ? Math.max(0, picker.tabs!.findIndex((tab) => tab.active)) : 0
  const activeTabId = tabs !== undefined ? tabs[activeTabIndex]?.id : undefined
  const selectedRow = picker.rows[picker.selected]
  const selectedNodeId = selectedRow?.value.startsWith('node:')
    ? selectedRow.value.slice('node:'.length)
    : undefined

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={layout.hasTabs ? undefined : (picker.title ?? 'Active Tasks')}
      tabs={tabs}
      activeTabId={activeTabId}
      rightHeader={layout.hasTabs && picker.title ? (
        <Text color={theme.text.muted}>{picker.title}</Text>
      ) : undefined}
      width={columns}
      hints={layout.hasTabs ? HINTS_TABBED : HINTS_DETAIL}
    >
      {layout.hasGraph ? (
        <WorkGraphView
          nodes={layout.graphNodes}
          mode="live"
          selectedNodeId={selectedNodeId}
          members={view.collaboration?.members}
          authorized={view.collaboration?.workGraphAuthorized === true}
          columns={Math.max(10, columns - 2)}
        />
      ) : null}
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="No active members or background commands"
      />
      {layout.noteLines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
    </InlinePanel>
  )
}
