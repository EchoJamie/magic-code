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

/** `/memory` Working Notes & Knowledge inline panel with keyword filtering and inline preview. */
export function MemoryOverlay({ picker, columns, rows }: MemoryOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { maxDetailLines: 8 })
  const isKnowledgeSearch = picker.memory?.mode === 'knowledge' || picker.filter !== undefined
  const query = picker.filter ?? ''
  const hints = isKnowledgeSearch
    ? HINTS_SEARCH
    : layout.detail.lines.length > 0
      ? HINTS_DETAIL
      : HINTS_LIST

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Memory'}
      rightHeader={isKnowledgeSearch ? <FilterInput query={query} focused placeholder="_" /> : undefined}
      width={columns}
      hints={hints}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        highlightQuery={isKnowledgeSearch ? query : undefined}
        emptyText={isKnowledgeSearch && query !== '' ? `No notes matching "${query}"` : 'No memory items'}
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
