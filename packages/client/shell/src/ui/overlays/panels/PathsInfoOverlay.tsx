import type { Picker } from '../../../view.ts'
import { InfoCard, type InfoCardRow } from '../../primitives/InfoCard.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'

export type PathsInfoOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

const HINTS: readonly KeyHintItem[] = [{ key: 'Esc', label: 'back' }]

function parseInfoRows(picker: Picker): readonly InfoCardRow[] {
  const sourceLines = picker.detail !== undefined && picker.detail.length > 0
    ? picker.detail
    : picker.rows.filter((row) => row.value !== 'back').map((row) => (row.meta ? `${row.label}：${row.meta}` : row.label))

  const rows: InfoCardRow[] = []
  for (const raw of sourceLines) {
    const line = raw.trim()
    if (line === '') continue
    const colonZh = line.indexOf('：')
    const fullSp = line.indexOf('\u3000')
    const colonEn = line.indexOf(':')
    const sep = colonZh !== -1 ? colonZh : fullSp !== -1 ? fullSp : colonEn
    if (sep > 0 && sep < 24 && !line.slice(0, sep).includes('/')) {
      rows.push({
        label: line.slice(0, sep).trim(),
        value: line.slice(sep + 1).trim(),
      })
    } else {
      rows.push({ label: '', value: line })
    }
  }
  return rows.length > 0 ? rows : [{ label: 'Info', value: 'No path information available' }]
}

export function pathsInfoOverlayHeight(picker: Picker, rows: number): number {
  const compact = rows <= 14
  const infoRows = parseInfoRows(picker)
  const gaps = compact ? 0 : 2
  return 1 + infoRows.length + 1 + gaps
}

/**
 * Pure read-only Data & Workspaces information card (Scenario 6e):
 * uses `<InfoCard>` and eliminates fake `'返回'` list rows.
 */
export function PathsInfoOverlay({ picker, columns, rows }: PathsInfoOverlayProps) {
  const compact = rows <= 14
  const infoRows = parseInfoRows(picker)

  return (
    <InfoCard
      divider={false}
      compact={compact}
      title={picker.title ?? 'Data & Workspaces'}
      rows={infoRows}
      width={columns}
      labelWidth={18}
      hints={HINTS}
    />
  )
}
