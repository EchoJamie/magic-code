import type { Picker } from '../../../view.ts'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { QuickPick } from '../../primitives/QuickPick.tsx'
import { pickerNoteOf, pickerRowsToSelectItems, quickPickBudget, quickPickHeightForRows } from './helpers.ts'

export type InputPurposePickProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'cancel' },
]

export function inputPurposeHeight(picker: Picker, columns: number, rows: number): number {
  const items = pickerRowsToSelectItems(picker, { activeBadge: 'selected', cleanDescription: true })
  return quickPickHeightForRows({ items, columns, rows, footerNote: pickerNoteOf(picker.hint) })
}

/** Light-tier `input-purpose` delivery mode selector. */
export function InputPurposePick({ picker, columns, rows }: InputPurposePickProps) {
  const items = pickerRowsToSelectItems(picker, { activeBadge: 'selected', cleanDescription: true })
  const footerNote = pickerNoteOf(picker.hint)
  const compact = rows <= 14
  const visibleCount = quickPickBudget(rows, 2 + (footerNote ? 1 : 0) + 1 + (compact ? 0 : 2))

  return (
    <QuickPick
      divider={false}
      compact={compact}
      title={picker.title ?? 'Input Delivery'}
      items={items}
      selectedIndex={picker.selected}
      visibleCount={visibleCount}
      width={columns}
      footerNote={footerNote}
      hints={HINTS}
    />
  )
}
