import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type WebOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'apply' },
  { key: 'Esc', label: 'back' },
]

export function webOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { activeBadge: 'active' }).totalHeight
}

/** `/web` Web Search & Fetch provider configuration inline panel. */
export function WebOverlay({ picker, columns, rows }: WebOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { activeBadge: 'active' })

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Web Search & Fetch'}
      width={columns}
      hints={HINTS}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="No eligible providers available"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
