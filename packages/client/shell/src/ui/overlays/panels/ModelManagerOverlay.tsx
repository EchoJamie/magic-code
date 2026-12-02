import type { Picker } from '../../../view.ts'
import { FilterInput } from '../../primitives/FilterInput.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type ModelManagerOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS_BASE: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open / save' },
  { key: 'Esc', label: 'back' },
]

const HINTS_FILTERABLE: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Type', label: 'filter' },
  { key: 'Enter', label: 'select' },
  { key: 'Esc', label: 'back' },
]

function fallbackTitleOf(source: Picker['source']): string {
  switch (source) {
    case 'model':
      return 'Models'
    case 'model-detail':
      return 'Model Details'
    case 'model-editor':
      return 'Edit Model'
    case 'model-manual':
      return 'Manual Model ID'
    case 'models-dev':
      return 'Model Catalog'
    case 'provider':
      return 'Providers'
    case 'provider-detail':
      return 'Provider Details'
    case 'vendor':
      return 'Add Provider'
    default:
      return 'Models & Providers'
  }
}

export function modelManagerOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { activeBadge: 'active' }).totalHeight
}

/**
 * `/model manage` / `/connect` Multi-level Model & Provider Manager inline panel:
 * covers `model`, `model-detail`, `model-manual`, `model-editor`, `models-dev`, `provider`,
 * `provider-detail`, and `vendor`.
 */
export function ModelManagerOverlay({ picker, columns, rows }: ModelManagerOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { activeBadge: 'active' })
  const hasFilter = picker.filter !== undefined

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? fallbackTitleOf(picker.source)}
      rightHeader={hasFilter ? <FilterInput query={picker.filter ?? ''} focused placeholder="_" /> : undefined}
      width={columns}
      hints={hasFilter ? HINTS_FILTERABLE : HINTS_BASE}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        availableWidth={columns}
        highlightQuery={hasFilter ? picker.filter : undefined}
        emptyText={hasFilter && picker.filter !== '' ? `No matches for "${picker.filter}"` : 'No items'}
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
