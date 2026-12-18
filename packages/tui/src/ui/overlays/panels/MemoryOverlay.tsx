import type { Picker } from '../../../view.ts'
import { FilterInput } from '../../primitives/FilterInput.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type MemoryOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS_LIST: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open' },
  { key: 'Esc', label: 'back' },
]

const HINTS_DETAIL: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'PgUp/PgDn', label: 'scroll' },
  { key: 'Enter', label: 'select' },
  { key: 'Esc', label: 'back' },
]

const HINTS_SEARCH: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Type', label: 'filter' },
  { key: 'Enter', label: 'open' },
  { key: 'Esc', label: 'back' },
]

export function memoryOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { maxDetailLines: 8 }).totalHeight
}

/** `/memory` Working Notes inline panel with inline preview. */
export function MemoryOverlay({ picker, columns, rows }: MemoryOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { maxDetailLines: 8 })
  const isFilterable = picker.filter !== undefined
  const query = picker.filter ?? ''
  const hints = isFilterable
    ? HINTS_SEARCH
    : layout.detail.lines.length > 0
      ? HINTS_DETAIL
      : HINTS_LIST

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Memory'}
      rightHeader={isFilterable ? <FilterInput query={query} focused placeholder="_" /> : undefined}
      width={columns}
      hints={hints}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        highlightQuery={isFilterable ? query : undefined}
        emptyText={isFilterable && query !== '' ? `No notes matching "${query}"` : 'No memory items'}
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
