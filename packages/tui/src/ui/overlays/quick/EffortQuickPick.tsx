import type { Picker } from '../../../view.ts'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { QuickPick } from '../../primitives/QuickPick.tsx'
import { pickerNoteOf, pickerRowsToSelectItems, quickPickBudget, quickPickHeightForRows } from './helpers.ts'

export type EffortQuickPickProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'apply' },
  { key: 'Esc', label: 'cancel' },
]

export function effortQuickPickHeight(picker: Picker, columns: number, rows: number): number {
  const items = pickerRowsToSelectItems(picker, { activeBadge: 'active', cleanDescription: true })
  return quickPickHeightForRows({ items, columns, rows, footerNote: pickerNoteOf(picker.hint) })
}

/** Light-tier `/effort` reasoning level quick picker. */
export function EffortQuickPick({ picker, columns, rows }: EffortQuickPickProps) {
  const items = pickerRowsToSelectItems(picker, { activeBadge: 'active', cleanDescription: true })
  const footerNote = pickerNoteOf(picker.hint)
  const compact = rows <= 14
  const visibleCount = quickPickBudget(rows, 2 + (footerNote ? 1 : 0) + 1 + (compact ? 0 : 2))

  return (
    <QuickPick
      divider={false}
      compact={compact}
      title={picker.title ?? 'Reasoning Effort'}
      items={items}
      selectedIndex={picker.selected}
      width={columns}
      visibleCount={visibleCount}
      footerNote={footerNote}
      hints={HINTS}
    />
  )
}
