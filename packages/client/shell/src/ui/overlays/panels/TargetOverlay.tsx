import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type TargetOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS_NODE: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'choose' },
  { key: 'Esc', label: 'close' },
]

const HINTS_WORKSPACE: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'switch' },
  { key: '←/Esc', label: 'back' },
]

export function targetOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { cleanDescription: false, maxDetailLines: 6 }).totalHeight
}

/** `/target` 跨节点工作目标切换面板：先选在线节点，再选近期工作区或手动输入远端路径。 */
export function TargetOverlay({ picker, columns, rows }: TargetOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { cleanDescription: false, maxDetailLines: 6 })
  const hints = picker.source === 'target-workspace' ? HINTS_WORKSPACE : HINTS_NODE

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? '切换工作节点与工作区'}
      width={columns}
      hints={hints}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="暂无可选目标"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
