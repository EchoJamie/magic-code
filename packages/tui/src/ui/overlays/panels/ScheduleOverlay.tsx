import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { useTheme } from '../../../theme/context.tsx'
import type { Picker } from '../../../view.ts'
import { clip } from '../../composer/TextEditor.tsx'
import { InlinePanel } from '../../primitives/InlinePanel.tsx'
import type { KeyHintItem } from '../../primitives/KeyHints.tsx'
import { SelectList, type SelectListItem } from '../../primitives/SelectList.tsx'
import type { TabItem } from '../../primitives/TabBar.tsx'
import { DetailPane, NoteLines, computePanelLayout } from './helpers.tsx'

export type ScheduleOverlayProps = {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}

export const SCHEDULE_MAX_DETAIL_LINES = 8

const HINTS_INBOX: readonly KeyHintItem[] = [
  { key: 'Tab', label: 'switch' },
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open' },
  { key: 'm', label: 'archive/unread' },
  { key: 'f', label: 'filter' },
  { key: 'Esc', label: 'close' },
]

const HINTS_SCHEDULES: readonly KeyHintItem[] = [
  { key: 'Tab', label: 'switch' },
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'history' },
  { key: 'p', label: 'pause/resume' },
  { key: 'r', label: 'run now' },
  { key: 'd', label: 'delete' },
  { key: 'Esc', label: 'close' },
]

const HINTS_RUNS: readonly KeyHintItem[] = [
  { key: '↑↓', label: 'select' },
  { key: 'Enter', label: 'open' },
  { key: 'm', label: 'archive/unread' },
  { key: '←/Esc', label: 'back' },
]

export function effectiveSchedulePicker(picker: Picker): Picker {
  if (picker.detail !== undefined && picker.detail.length > 0) return picker
  const rowDetail = picker.rows[picker.selected]?.detail
  if (rowDetail === undefined || rowDetail.length === 0) return picker
  return { ...picker, detail: rowDetail }
}

function statusBadgeOf(picker: Picker, index: number): SelectListItem<string>['badge'] {
  if (picker.source !== 'schedule-list') return undefined
  const row = picker.rows[index]
  if (row?.keep === undefined || row.keep === '') return undefined
  const tone =
    row.tone === 'run'
      ? 'ok'
      : row.tone === 'wait'
        ? 'warn'
        : row.tone === 'danger'
          ? 'danger'
          : 'neutral'
  return { label: row.keep, tone }
}

function scheduleLayoutOf(picker: Picker, columns: number, rows: number) {
  const isLoading = picker.rows.length === 0 && picker.hint?.split('\n')[0]?.trim() === '正在读取…'
  const effective = effectiveSchedulePicker(isLoading ? { ...picker, hint: undefined } : picker)
  const base = computePanelLayout(effective, columns, rows, {
    maxDetailLines: SCHEDULE_MAX_DETAIL_LINES,
    cleanDescription: true,
  })
  const items = picker.source === 'schedule-list'
    ? base.items.map((item, idx) => ({ ...item, badge: statusBadgeOf(picker, idx) }))
    : base.items
  return { ...base, items, isLoading }
}

export function scheduleOverlayHeight(picker: Picker, columns: number, rows: number): number {
  return scheduleLayoutOf(picker, columns, rows).totalHeight
}

/**
 * `/schedule` dual-view inline panel:
 * - Inbox view (`schedule-inbox`, default landing): unread/archived run reports;
 * - Schedules view (`schedule-list`): managed schedules with pause/resume/runNow/delete;
 * - Run history drill-down (`schedule-runs`).
 */
export function ScheduleOverlay({ picker, columns, rows }: ScheduleOverlayProps) {
  const theme = useTheme()
  const layout = scheduleLayoutOf(picker, columns, rows)
  const hasTabs = picker.tabs !== undefined && picker.tabs.length > 0
  const tabs: readonly TabItem[] | undefined = hasTabs
    ? picker.tabs!.map((tab, idx) => ({ id: `tab:${idx}`, label: tab.label }))
    : undefined
  const activeTabIndex = hasTabs ? Math.max(0, picker.tabs!.findIndex((tab) => tab.active)) : 0
  const activeTabId = tabs !== undefined ? tabs[activeTabIndex]?.id : undefined

  const tabsWidth = tabs === undefined
    ? 0
    : tabs.reduce((sum, tab) => sum + stringWidth(` ${tab.label} `), 0) + Math.max(0, tabs.length - 1) * 2
  const rightBudget = Math.max(0, columns - 2 - tabsWidth - 2)
  const rightText =
    hasTabs && picker.title !== undefined && picker.title !== '' && rightBudget >= 4
      ? clip(picker.title, rightBudget)
      : undefined

  const hints =
    picker.source === 'schedule-list'
      ? HINTS_SCHEDULES
      : picker.source === 'schedule-runs'
        ? HINTS_RUNS
        : HINTS_INBOX

  const emptyText = layout.isLoading
    ? '正在读取…'
    : picker.source === 'schedule-list'
      ? '暂无定时任务'
      : picker.source === 'schedule-runs'
        ? '该任务暂无运行记录'
        : picker.title?.includes('已归档')
          ? '暂无已归档报告'
          : '暂无未读报告'

  return (
    <InlinePanel
      divider={false}
      compact={layout.compact}
      title={hasTabs ? undefined : (picker.title ?? '定时任务')}
      tabs={tabs}
      activeTabId={activeTabId}
      rightHeader={rightText !== undefined ? (
        <Box flexShrink={0}>
          <Text color={theme.text.muted} wrap="truncate-end">{rightText}</Text>
        </Box>
      ) : undefined}
      width={columns}
      hints={hints}
    >
      <DetailPane window={layout.detail} />
      <SelectList
        items={layout.items}
        selectedIndex={picker.selected}
        visibleCount={layout.visibleCount}
        emptyText={emptyText}
      />
      <NoteLines lines={layout.noteLines} />
    </InlinePanel>
  )
}
