import { Box } from 'ink'
import type { CompletionState, Picker } from '../../view.ts'
import { KeyHints, type KeyHintItem } from '../primitives/KeyHints.tsx'
import { SelectList, type SelectListItem } from '../primitives/SelectList.tsx'

export const COMPLETION_VISIBLE_COUNT = 8

export type CompletionMenuProps = {
  readonly completion?: CompletionState | null | undefined
  readonly pathPicker?: Picker | null | undefined
  readonly draft?: string | undefined
  readonly columns: number
  readonly maxVisible?: number | undefined
}

/**
 * Below-input completion menu (Scenario 4a & 4b):
 * - Typing `/` opens the full scrollable Slash command list (8 visible rows, `1/N` index)
 *   directly beneath the composer bottom hairline, narrowing dynamically as the user types.
 * - `@` path/session references render cleanly in the same slot with `file`/`session` tags.
 */
export function CompletionMenu({
  completion,
  pathPicker,
  draft = '',
  columns,
  maxVisible = COMPLETION_VISIBLE_COUNT,
}: CompletionMenuProps) {
  const visibleCount = Math.max(1, maxVisible)
  const listGap = visibleCount <= 4 ? 0 : 1

  if (pathPicker != null && pathPicker.source === 'paths') {
    const items: SelectListItem<string>[] = pathPicker.rows.map((row, idx) => ({
      id: `${row.value}:${idx}`,
      label: row.label,
      meta: row.meta || 'file',
      value: row.value,
    }))

    const hints: readonly KeyHintItem[] = [
      { key: '↑↓', label: 'select' },
      { key: 'Tab', label: 'insert' },
      { key: 'Esc', label: 'close' },
    ]

    return (
      <Box flexDirection="column" width={columns} gap={listGap}>
        <SelectList
          items={items}
          selectedIndex={pathPicker.selected}
          visibleCount={visibleCount}
          showIndex={items.length > visibleCount}
          highlightQuery={pathPicker.filter}
          emptyText='No matching files or sessions'
          labelWidth={Math.max(18, Math.floor(columns * 0.65))}
        />
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={Math.max(10, columns - 2)} />
        </Box>
      </Box>
    )
  }

  if (completion == null || completion.candidates.length === 0) return null

  const trimmed = draft.trim()
  const query = trimmed.startsWith('/') && trimmed.length > 1 ? trimmed : undefined
  const isRootSlash = trimmed === '/'

  const items: SelectListItem<string>[] = completion.candidates.map((spec) => ({
    id: spec.name,
    label: spec.name,
    description: spec.summary,
    value: spec.name,
  }))

  const hints: readonly KeyHintItem[] = isRootSlash
    ? [
        { key: '↑↓', label: 'browse all' },
        { key: 'Type', label: 'filter' },
        { key: 'Tab', label: 'complete' },
        { key: 'Enter', label: 'run' },
        { key: 'Esc', label: 'close' },
      ]
    : [
        { key: '↑↓', label: 'select' },
        { key: 'Tab', label: 'complete' },
        { key: 'Enter', label: 'run' },
        { key: 'Esc', label: 'close' },
      ]

  return (
    <Box flexDirection="column" width={columns} gap={listGap}>
      <SelectList
        items={items}
        selectedIndex={completion.selected}
        visibleCount={visibleCount}
        showIndex
        highlightQuery={query}
        labelWidth={Math.min(22, Math.max(14, ...items.map((i) => i.label.length + 2)))}
      />
      <Box paddingX={1}>
        <KeyHints items={hints} maxWidth={Math.max(10, columns - 2)} />
      </Box>
    </Box>
  )
}
