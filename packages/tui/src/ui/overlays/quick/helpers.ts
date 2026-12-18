import type { Picker } from '../../../view.ts'
import { quickPickHeightOf } from '../../primitives/QuickPick.tsx'
import type { SelectListItem } from '../../primitives/SelectList.tsx'

/** Clean inline metadata separators (`·` -> double space) for T3 light overlays (I2). */
export function cleanMeta(text: string | undefined): string | undefined {
  if (text === undefined || text === '') return undefined
  return text.replace(/\s*·\s*/gu, '  ')
}

/** Extract non-keyhint domain note from `picker.hint` (avoiding duplicate key bars). */
export function pickerNoteOf(hint: string | undefined): string | undefined {
  if (hint === undefined || hint === '') return undefined
  const filtered = hint
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^(?:↑↓|Enter\s+confirm)/u.test(line))
  return filtered.length > 0 ? filtered.join('  ') : undefined
}

/** Shared visible list budget inside compact viewports. */
export function quickPickBudget(rows: number, chromeCount: number): number {
  const half = Math.max(3, Math.floor((Math.max(8, rows) - 1) / 2))
  return Math.max(1, Math.min(8, half - chromeCount))
}

export function pickerRowsToSelectItems(
  picker: Picker,
  options: { readonly activeBadge?: string | undefined; readonly cleanDescription?: boolean | undefined } = {},
): readonly SelectListItem<string>[] {
  return picker.rows.map((row, idx) => ({
    id: `${row.value}:${idx}`,
    label: row.label,
    description: options.cleanDescription ? cleanMeta(row.meta) : row.meta,
    badge: row.current ? { label: options.activeBadge ?? 'active', tone: 'ok' as const } : undefined,
    value: row.value,
  }))
}

export function quickPickHeightForRows(options: {
  readonly items: readonly SelectListItem<unknown>[]
  readonly columns: number
  readonly rows: number
  readonly footerNote?: string | undefined
  readonly hasHints?: boolean | undefined
}): number {
  const compact = options.rows <= 14
  const chromeBase = 2 + (options.footerNote ? 1 : 0) + (options.hasHints !== false ? 1 : 0) + (compact ? 0 : 2)
  const visibleCount = quickPickBudget(options.rows, chromeBase)
  return quickPickHeightOf({
    items: options.items,
    visibleCount,
    width: options.columns,
    footerNote: options.footerNote,
    hasHints: options.hasHints !== false,
    divider: false,
    compact,
  })
}
