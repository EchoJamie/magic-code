import type { Picker } from '../../../view.ts'
import { InfoCard, type InfoCardRow } from '../../primitives/InfoCard.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'

export type StatusOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [{ key: 'Esc', label: 'back' }]

/**
 * `picker.rows`（label＋meta 两列）直接映射——**开屏时已算好的账**，这里只摆，
 * 不再算一遍（同一个口径在两处各算一套，迟早分叉）。
 */
function cardRows(picker: Picker): readonly InfoCardRow[] {
  return picker.rows.map(row => ({ label: row.label, value: row.meta, ...(row.group === undefined ? {} : { group: row.group }) }))
}

export function statusOverlayHeight(picker: Picker, rows: number): number {
  const compact = rows <= 14
  const infoRows = cardRows(picker)
  const gaps = compact ? 0 : 2
  return 1 + infoRows.length + 1 + gaps
}

/** `/status` 会话信息卡：`<InfoCard>` 纯读——无候选、无操作行，`Esc` 收起（输入区临时被它取代）。 */
export function StatusOverlay({ picker, columns, rows }: StatusOverlayProps) {
  const compact = rows <= 14
  return (
    <InfoCard
      divider={false}
      compact={compact}
      title={picker.title ?? '状态'}
      rows={cardRows(picker)}
      width={columns}
      labelWidth={9}
      hints={HINTS}
    />
  )
}
