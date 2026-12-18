import { Box, Text } from 'ink'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker, ShellView } from '../../../view.ts'
import { WorkGraphView, groupTasksByStage } from '../../content/WorkGraphView.tsx'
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

function showLiveBoard(picker: Picker, view: ShellView): boolean {
  if (picker.source !== 'collaboration') return false
  const tasks = view.collaboration?.tasks ?? []
  const workers = (view.collaboration?.members ?? []).filter(m => m.member.name !== 'coordinator')
  const messages = view.collaboration?.messages ?? []
  if (tasks.length === 0 && workers.length === 0 && messages.length === 0) return false
  return !picker.rows.some((row) => row.value.startsWith('task:')) || workers.length > 0 || messages.length > 0
}

function boardRowsHeight(
  picker: Picker,
  view: ShellView,
  hasBoard: boolean,
): number {
  if (!hasBoard) return 0
  const tasks = view.collaboration?.tasks ?? []
  const workers = (view.collaboration?.members ?? []).filter(m => m.member.name !== 'coordinator')
  const messages = (view.collaboration?.messages ?? []).slice(-4)
  const selectedRow = picker.rows[picker.selected]
  const selectedTaskId = selectedRow?.value.startsWith('task:')
    ? selectedRow.value.slice('task:'.length)
    : undefined
  const selectedTask = selectedTaskId === undefined ? undefined : tasks.find(t => t.id === selectedTaskId)

  let children = 0
  let total = 0
  if (workers.length > 0) {
    children += 1
    total += 1 + workers.length
  }
  if (tasks.length > 0) {
    children += 2
    total += 1 + groupTasksByStage(tasks).length + tasks.length
    if (selectedTask !== undefined) {
      children += 1
      total += 1 + (selectedTask.note !== undefined ? 1 : 0)
    }
  }
  if (messages.length > 0) {
    children += 1
    total += 1 + messages.length
  }
  if (children === 0) return 1
  return total + Math.max(0, children - 1)
}

function psLayoutOf(picker: Picker, view: ShellView, columns: number, rows: number) {
  const compact = rows <= 14
  const items = panelRowsToSelectItems(picker, { showStatusRight: true, cleanDescription: true })
  const hasTabs = picker.tabs !== undefined && picker.tabs.length > 0
  const hasBoard = showLiveBoard(picker, view)
  const tasks = hasBoard ? (view.collaboration?.tasks ?? []) : []
  const boardRows = boardRowsHeight(picker, view, hasBoard)
  const maxHalf = Math.max(4, Math.floor((Math.max(8, rows) - 1) / 2))
  const detailMax = picker.detail !== undefined && picker.detail.length > 0
    ? Math.max(2, Math.min(8, maxHalf - 4))
    : 0
  const detail = detailWindowOf(picker.detail, picker.detailTop, columns, detailMax)
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + detail.height + boardRows + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = boardRows + detail.height + listHeight + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, items, hasTabs, hasBoard, tasks, detail, noteLines, visibleCount, totalHeight }
}

export function psOverlayHeight(picker: Picker, view: ShellView, columns: number, rows: number): number {
  return psLayoutOf(picker, view, columns, rows).totalHeight
}

export function PsOverlay({ picker, view, columns, rows }: PsOverlayProps) {
  const theme = useTheme()
  const layout = psLayoutOf(picker, view, columns, rows)

  const tabs: readonly TabItem[] | undefined = layout.hasTabs
    ? picker.tabs!.map((tab, idx) => ({ id: `tab:${idx}`, label: tab.label }))
    : undefined
  const activeTabIndex = layout.hasTabs ? Math.max(0, picker.tabs!.findIndex((tab) => tab.active)) : 0
  const activeTabId = tabs !== undefined ? tabs[activeTabIndex]?.id : undefined
  const selectedRow = picker.rows[picker.selected]
  const selectedTaskId = selectedRow?.value.startsWith('task:')
    ? selectedRow.value.slice('task:'.length)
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
      {layout.hasBoard ? (
        <WorkGraphView
          tasks={layout.tasks}
          mode="live"
          selectedTaskId={selectedTaskId}
          members={view.collaboration?.members}
          messages={view.collaboration?.messages}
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
