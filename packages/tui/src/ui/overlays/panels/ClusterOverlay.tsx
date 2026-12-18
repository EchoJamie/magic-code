import type { Picker } from '../../../view.ts'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList } from '../../primitives/SelectList.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type ClusterOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS_MAIN: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'action / peer' },
  { key: 'Esc', label: 'close' },
]

const HINTS_PEER: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'apply' },
  { key: '←/Esc', label: 'back' },
]

export function clusterOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return computePanelLayout(picker, columns, rows, { cleanDescription: false, maxDetailLines: 8 }).totalHeight
}

/** `/cluster` 引擎集群互联与热插拔面板：展示本机监听、五态对端连接及配对管理动作。 */
export function ClusterOverlay({ picker, columns, rows }: ClusterOverlayProps) {
  const layout = computePanelLayout(picker, columns, rows, { cleanDescription: false, maxDetailLines: 8 })
  const hints = picker.source === 'cluster-peer' ? HINTS_PEER : HINTS_MAIN

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={picker.title ?? '引擎集群互联'}
      width={columns}
      hints={hints}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText="暂无集群节点"
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
