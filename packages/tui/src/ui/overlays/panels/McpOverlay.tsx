import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type McpOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open / reconnect' },
  { key: 'Esc', label: 'back' },
]

export function mcpOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { cleanDescription: false }).totalHeight
}

/** `/mcp` MCP Servers & Tools inline panel: preserves live status/reason notes and Esc back affordance. */
export function McpOverlay({ picker, columns, rows }: McpOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { cleanDescription: false })

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? 'MCP Servers'}
      width={columns}
      hints={HINTS}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="No MCP servers configured"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
