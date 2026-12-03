import type { Picker } from '../../../view.ts'
import type { WorktreeEntry } from '../../../store/overlaySlice.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList, type SelectListItem } from '../../primitives/SelectList.tsx'
import {
  cleanMeta,
  inlinePanelHeightOf,
  panelVisibleBudget,
  pickerNoteOf,
  selectListHeightOf,
  wrappedNoteLines,
  NoteLines,
} from './helpers.tsx'

export type { WorktreeEntry }

export type WorktreeOverlayProps = {
  readonly title?: string | undefined
  readonly worktrees: readonly WorktreeEntry[]
  readonly selectedIndex: number
  readonly note?: string | undefined
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'copy path' },
  { key: 'Esc', label: 'close' },
]

function worktreeItemsOf(worktrees: readonly WorktreeEntry[]): readonly SelectListItem<string>[] {
  return worktrees.map((wt) => ({
    id: wt.path,
    label: wt.name,
    description: `${wt.branch}  ${wt.path}`,
    badge: wt.current
      ? { label: 'current', tone: 'ok' as const }
      : wt.occupiedBy !== undefined && wt.occupiedBy !== ''
        ? { label: wt.occupiedBy, tone: 'warn' as const }
        : undefined,
    value: wt.path,
  }))
}

export function worktreeEntriesFromPicker(picker: Picker): readonly WorktreeEntry[] {
  return picker.rows.map((row) => ({
    name: row.label,
    branch: cleanMeta(row.meta) ?? '',
    path: row.value,
    current: row.current,
  }))
}

export function worktreeOverlayHeight(
  worktrees: readonly WorktreeEntry[],
  selectedIndex: number,
  columns: number,
  rows: number,
  note?: string,
): number {
  const compact = rows <= 14
  const items = worktreeItemsOf(worktrees)
  const noteLines = wrappedNoteLines(pickerNoteOf(note), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + noteLines.length
  const visibleCount = panelVisibleBudget(items, selectedIndex, rows, chromeRows)
  const listHeight = selectListHeightOf(items, selectedIndex, visibleCount)
  return inlinePanelHeightOf({ bodyRows: listHeight + noteLines.length, hasHints: true, compact })
}

/** `/wt` Worktree list & switcher inline panel. */
export function WorktreeOverlay({
  title = 'Git Worktrees',
  worktrees,
  selectedIndex,
  note,
  columns,
  rows,
}: WorktreeOverlayProps) {
  const compact = rows <= 14
  const items = worktreeItemsOf(worktrees)
  const noteLines = wrappedNoteLines(pickerNoteOf(note), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + noteLines.length
  const visibleCount = panelVisibleBudget(items, selectedIndex, rows, chromeRows)

  return (
    <InlinePanel
      divider={false}
      compact={compact}
      title={title}
      width={columns}
      hints={HINTS}
    >
      <SelectList
        items={items}
        selectedIndex={selectedIndex}
        visibleCount={visibleCount}
        emptyText="No worktrees found"
      />
      <NoteLines lines={noteLines} />
    </InlinePanel>
  )
}
