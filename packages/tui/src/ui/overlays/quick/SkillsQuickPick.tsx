import stringWidth from 'string-width'
import type { Picker } from '../../../view.ts'
import { FilterInput } from '../../primitives/FilterInput.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { QuickPick } from '../../primitives/QuickPick.tsx'
import { pickerNoteOf, pickerRowsToSelectItems, quickPickBudget, quickPickHeightForRows } from './helpers.ts'

export type SkillsQuickPickProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Type', label: 'filter' },
  { key: 'Enter', label: 'insert' },
  { key: 'Esc', label: 'cancel' },
]

export function skillsQuickPickHeight(picker: Picker, columns: number, rows: number): number {
  const items = pickerRowsToSelectItems(picker, { cleanDescription: true })
  return quickPickHeightForRows({ items, columns, rows, footerNote: pickerNoteOf(picker.hint) })
}

/** Light-tier `/skills` live-filterable quick picker. */
export function SkillsQuickPick({ picker, columns, rows }: SkillsQuickPickProps) {
  const items = pickerRowsToSelectItems(picker, { cleanDescription: true })
  const footerNote = pickerNoteOf(picker.hint)
  const compact = rows <= 14
  const visibleCount = quickPickBudget(rows, 2 + (footerNote ? 1 : 0) + 1 + (compact ? 0 : 2))
  const query = picker.filter ?? ''
  const widest = items.reduce((max, item) => Math.max(max, stringWidth(item.label)), 12)
  const labelWidth = Math.min(Math.max(12, widest), Math.max(12, columns - 14))

  return (
    <QuickPick
      divider={false}
      compact={compact}
      title={picker.title ?? 'Skills'}
      rightHeader={<FilterInput query={query} focused placeholder="type to filter" />}
      items={items}
      selectedIndex={picker.selected}
      visibleCount={visibleCount}
      showIndex
      highlightQuery={query}
      emptyText={query !== '' ? 'No matching skills' : 'No skills available'}
      labelWidth={labelWidth}
      width={columns}
      footerNote={footerNote}
      hints={HINTS}
    />
  )
}
