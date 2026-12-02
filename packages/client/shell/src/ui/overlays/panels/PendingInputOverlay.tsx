import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type PendingInputOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open / confirm' },
  { key: 'Esc', label: 'back' },
]

export function pendingInputOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { maxDetailLines: 8 }).totalHeight
}

/** Pending queued inputs list & action confirmation card (`input-pending`, `input-detail`). */
export function PendingInputOverlay({ picker, columns, rows }: PendingInputOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { maxDetailLines: 8 })

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Pending Inputs'}
      width={columns}
      hints={HINTS}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="No pending inputs"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
