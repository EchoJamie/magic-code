import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type CompactOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'back' },
]

export function compactOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows).totalHeight
}

/** `/compact` Session Compaction status & cancellation inline panel. */
export function CompactOverlay({ picker, columns, rows }: CompactOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows)

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Compaction'}
      width={columns}
      hints={HINTS}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="No compaction requests"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
