import type { Picker } from '../../../view.ts'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { QuickPick } from '../../primitives/QuickPick.tsx'
import { pickerRowsToSelectItems, quickPickBudget, quickPickHeightForRows } from './helpers.ts'

export type TaskInterruptPickProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '1-3', label: 'quick pick' },
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'confirm' },
  { key: 'Esc', label: 'resume' },
]

export function taskInterruptHeight(picker: Picker, columns: number, rows: number): number {
  const items = pickerRowsToSelectItems(picker, { cleanDescription: true })
  return quickPickHeightForRows({ items, columns, rows })
}

/** Light-tier numbered `Ctrl+C` in-flight task interrupt selector (Scenario 5b). */
export function TaskInterruptPick({ picker, columns, rows }: TaskInterruptPickProps) {
  const items = pickerRowsToSelectItems(picker, { cleanDescription: true })
  const compact = rows <= 14
  const visibleCount = quickPickBudget(rows, 2 + 1 + (compact ? 0 : 2))

  return (
    <QuickPick
      divider={false}
      compact={compact}
      numbered
      title={picker.title ?? 'Interrupt Task'}
      items={items}
      selectedIndex={picker.selected}
      visibleCount={visibleCount}
      width={columns}
      hints={HINTS}
    />
  )
}
