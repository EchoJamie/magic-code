import { Box, Text } from 'ink'
import { CONFIG_SPACE_TOGGLES } from '../../../boards/settings/config.ts'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker } from '../../../view.ts'
import { FilterInput } from '../../primitives/FilterInput.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList, type SelectListItem } from '../../primitives/SelectList.tsx'
import {
  cleanMeta,
  inlinePanelHeightOf,
  panelVisibleBudget,
  pickerNoteOf,
  selectListHeightOf,
  wrappedNoteLines,
} from './helpers.tsx'

export type ConfigOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'navigate' },
  { key: 'Enter', label: 'open / toggle' },
  { key: 'Type', label: 'filter' },
  { key: 'Esc', label: 'close' },
]

function actionCueFor(value: string, filtering: boolean): string | undefined {
  if (filtering || !CONFIG_SPACE_TOGGLES.has(value)) return undefined
  return value === 'voice' ? 'Space 开关' : 'Space'
}

function configItemsOf(picker: Picker): readonly SelectListItem<string>[] {
  const filtering = (picker.filter ?? '') !== ''
  return picker.rows.map((row, idx) => ({
    id: `${row.value}:${idx}`,
    label: row.label,
    description: cleanMeta(row.meta),
    meta: actionCueFor(row.value, filtering),
    group: row.group,
    value: row.value,
  }))
}

function configLayoutOf(picker: Picker, columns: number, rows: number) {
  const compact = rows <= 14
  const items = configItemsOf(picker)
  const noteLines = wrappedNoteLines(pickerNoteOf(picker.hint), columns)
  const chromeRows = 2 + (compact ? 0 : 2) + noteLines.length
  const visibleCount = panelVisibleBudget(items, picker.selected, rows, chromeRows)
  const listHeight = selectListHeightOf(items, picker.selected, visibleCount)
  const bodyRows = listHeight + noteLines.length
  const totalHeight = inlinePanelHeightOf({ bodyRows, hasHints: true, compact })
  return { compact, items, noteLines, visibleCount, totalHeight }
}

export function configOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return configLayoutOf(picker, columns, rows).totalHeight
}

/** `/config` Settings inline panel (Scenario 6a): live filter + grouped key/value switches. */
export function ConfigOverlay({ picker, columns, rows }: ConfigOverlayProps) {
  const theme = useTheme()
  const layout = configLayoutOf(picker, columns, rows)
  const query = picker.filter ?? ''

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'Settings'}
      rightHeader={<FilterInput query={query} focused placeholder="_" />}
      width={columns}
      hints={HINTS}
    >
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        highlightQuery={query}
        emptyText={query !== '' ? `No settings matching "${query}"` : 'No settings available'}
      />
      {layout.noteLines.map((line, idx) => (
        <Box key={`note:${idx}`} paddingX={1}>
          <Text color={theme.text.muted}>{line}</Text>
        </Box>
      ))}
    </InlinePanel>
  )
}
