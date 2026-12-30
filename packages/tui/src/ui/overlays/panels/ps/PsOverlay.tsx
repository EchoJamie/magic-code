/**
 * Single-surface `/ps` Collaboration, Board & Background overlay.
 * Left-aligned with optical width cap (`<= 116` cols content), zero duplicate focus cursors,
 * zero layout shift, and context-sensitive KeyHints.
 */
import { Box, Text } from 'ink'
import { displayWidth, inkWidthBudget } from '../../../../components/lines.ts'
import { useTheme } from '../../../../theme/context.tsx'
import { SYMBOLS } from '../../../../theme/tokens.ts'
import type { Picker, ShellView } from '../../../../view.ts'
import {
  buildBoardMessages,
  buildCollabModel,
  buildPsTabs,
  cleanSingleLine,
  isWorkerStoppable,
  type PsTabId,
} from '../../../../boards/conversation/work-graph-model.ts'
import { KeyHints, type KeyHintItem } from '../../../primitives/KeyHints.tsx'
import { TabBar, type TabItem } from '../../../primitives/TabBar.tsx'
import { PsBackgroundDetail, PsBackgroundTab } from './PsBackgroundTab.tsx'
import { PsBoardTab } from './PsBoardTab.tsx'
import { PsCollabTab } from './PsCollabTab.tsx'
import {
  backgroundLayoutOf,
  boardLayoutOf,
  clipPsCell as clipCell,
  collabLayoutOf,
  psBoardPreviewMaxLines,
  psBudgetOf,
  psContentWidth,
  psOverlayHeight,
} from './psLayout.ts'

export { psBoardPreviewMaxLines, psContentWidth, psOverlayHeight }

export type PsOverlayProps = {
  readonly picker: Picker
  readonly view: ShellView
  readonly columns: number
  readonly rows: number
}

function buildRightSummary(
  activeTab: PsTabId,
  picker: Picker,
  view: ShellView,
  contentWidth: number,
  tabsWidth: number,
) {
  const rightBudget = contentWidth - tabsWidth - 2
  if (rightBudget < 6) return [] as readonly { readonly text: string; readonly tone: 'danger' | 'brand' | 'warn' | 'muted' }[]

  if (activeTab === 'collaboration') {
    const model = buildCollabModel(view.collaboration, view.sessionId)
    const parts: { readonly text: string; readonly tone: 'danger' | 'brand' | 'warn' | 'muted' }[] = []
    if (model.errorCount > 0) parts.push({ text: `${SYMBOLS.warn} ${model.errorCount} 异常`, tone: 'danger' })
    if (model.isWorkerSession && model.currentWorkerName !== undefined) {
      parts.push({ text: `当前 @${model.currentWorkerName}`, tone: 'brand' })
    }
    if (model.totalTasks > 0) parts.push({ text: `${model.doneTasks}/${model.totalTasks} 完成`, tone: 'muted' })
    if (model.runningWorkers > 0) parts.push({ text: `${model.runningWorkers} 运行中`, tone: 'muted' })
    if (model.pendingReviewCount > 0 && contentWidth >= 90) {
      parts.push({ text: `${model.pendingReviewCount} 待验收`, tone: 'muted' })
    }
    if (model.totalTokens !== undefined && contentWidth >= 90) {
      parts.push({ text: model.totalTokens, tone: 'muted' })
    }
    const fitted: { readonly text: string; readonly tone: 'danger' | 'brand' | 'warn' | 'muted' }[] = []
    let used = 0
    for (const part of parts) {
      const gap = fitted.length > 0 ? 2 : 0
      const w = displayWidth(part.text)
      if (used + gap + w > rightBudget) break
      used += gap + w
      fitted.push(part)
    }
    return fitted
  }

  if (activeTab === 'collaboration-board') {
    const filter = picker.ps?.boardFilter ?? 'all'
    const board = buildBoardMessages(view.collaboration, filter)
    if (filter === 'key') {
      const text = clipCell(`仅关键 (${board.filtered}/${board.total})`, rightBudget)
      return [{ text, tone: 'brand' as const }]
    }
    const text = contentWidth >= 84 ? '全部消息  按最新排序' : '全部'
    return displayWidth(text) <= rightBudget ? [{ text, tone: 'muted' as const }] : []
  }

  if (view.background?.unknown) {
    const text = '状态待确认'
    return displayWidth(text) <= rightBudget ? [{ text, tone: 'warn' as const }] : []
  }
  const bgCount = view.background?.commands.length ?? 0
  if (bgCount === 0) return []
  const text = `${bgCount} 条运行中`
  return displayWidth(text) <= rightBudget ? [{ text, tone: 'muted' as const }] : []
}

function buildHints(picker: Picker, view: ShellView, contentWidth: number): readonly KeyHintItem[] {
  if (picker.source === 'background-detail') {
    const hasScroll = (picker.detail?.length ?? 0) > 0
    return [
      { key: '↑↓', label: 'select' },
      { key: 'Enter', label: 'confirm' },
      ...(hasScroll ? [{ key: 'PgUp/PgDn', label: 'scroll' }] : []),
      { key: '←/Esc', label: 'back' },
    ]
  }
  if (picker.ps?.confirmStop != null) {
    return [
      { key: 'y/Enter', label: 'confirm stop' },
      { key: 'Esc', label: 'cancel' },
    ]
  }
  if (picker.source === 'collaboration') {
    const model = buildCollabModel(view.collaboration, view.sessionId)
    if (model.entries.length === 0) {
      return [
        { key: 'Tab', label: 'switch' },
        { key: 'Esc', label: 'close' },
      ]
    }
    const selected = model.entries[Math.max(0, Math.min(picker.selected, model.entries.length - 1))]
    if (selected?.kind === 'return-origin') {
      return [
        { key: 'Tab', label: 'switch' },
        { key: '↑↓', label: 'select' },
        { key: 'Enter', label: 'switch' },
        { key: 'Esc', label: 'close' },
      ]
    }
    const worker = selected?.kind === 'task' || selected?.kind === 'member' ? selected.worker : undefined
    const hasSession = worker !== undefined
    const canStop = worker !== undefined && isWorkerStoppable(worker)
    const canCopyWt = worker?.member.worktreePath !== undefined && worker.member.worktreePath !== ''
    return [
      { key: 'Tab', label: 'switch' },
      { key: '↑↓', label: 'select' },
      ...(hasSession ? [{ key: 'Enter', label: worker.member.sessionId === view.sessionId ? 'close' : 'open' }] : []),
      ...(canStop ? [{ key: 'x', label: 'stop' }] : []),
      ...(canCopyWt ? [{ key: 'c', label: 'copy wt' }] : []),
      { key: 'Esc', label: 'close' },
    ]
  }
  if (picker.source === 'collaboration-board') {
    const filter = picker.ps?.boardFilter ?? 'all'
    const board = buildBoardMessages(view.collaboration, filter)
    if (board.items.length === 0) {
      return [
        { key: 'Tab', label: 'switch' },
        ...(filter === 'key' ? [{ key: 'f', label: 'all' }] : []),
        { key: 'Esc', label: 'close' },
      ]
    }
    if (contentWidth < 94) {
      return [
        { key: 'Tab', label: 'switch' },
        { key: '↑↓', label: 'select' },
        { key: 'Enter', label: 'open' },
        { key: 'f', label: filter === 'key' ? 'all' : 'key' },
        { key: 'g', label: 'jump' },
        { key: 'c', label: 'copy' },
        { key: 'Esc', label: 'close' },
      ]
    }
    return [
      { key: 'Tab', label: 'switch' },
      { key: '↑↓', label: 'select' },
      { key: 'PgUp/PgDn', label: 'scroll' },
      { key: 'Enter', label: 'full view' },
      { key: 'f', label: filter === 'key' ? 'all' : 'key only' },
      { key: 'g', label: 'jump' },
      { key: 'c', label: 'copy' },
      { key: 'Esc', label: 'close' },
    ]
  }
  // Background tab.
  const commands = view.background?.commands ?? []
  if (commands.length === 0) {
    return [
      { key: 'Tab', label: 'switch' },
      { key: 'Esc', label: 'close' },
    ]
  }
  const cmd = commands[Math.max(0, Math.min(picker.selected, commands.length - 1))]
  const canStop = cmd !== undefined && !view.background?.unknown && cmd.state !== 'stopping'
  return [
    { key: 'Tab', label: 'switch' },
    { key: '↑↓', label: 'select' },
    { key: 'Enter', label: 'details' },
    { key: 'c', label: 'copy path' },
    ...(canStop ? [{ key: 'x', label: 'stop' }] : []),
    { key: 'Esc', label: 'close' },
  ]
}

function fitPsHints(
  items: readonly KeyHintItem[],
  maxWidth: number,
  gap = 2,
): readonly KeyHintItem[] {
  if (items.length <= 1) return items
  const widthOf = (item: KeyHintItem) =>
    displayWidth(item.key) + (item.label === '' ? 0 : 1 + displayWidth(item.label))
  const tail = items.at(-1)!
  const tailWidth = widthOf(tail)
  if (tailWidth > maxWidth) return []
  const kept: KeyHintItem[] = []
  let used = 0
  for (let i = 0; i < items.length - 1; i += 1) {
    const item = items[i]!
    const w = widthOf(item)
    const nextUsed = kept.length === 0 ? w : used + gap + w
    if (nextUsed + gap + tailWidth > maxWidth) break
    kept.push(item)
    used = nextUsed
  }
  return [...kept, tail]
}

export function PsOverlay({ picker, view, columns, rows }: PsOverlayProps) {
  const theme = useTheme()
  const { compact } = psBudgetOf(rows)
  const contentWidth = psContentWidth(columns)
  const outerWidth = contentWidth + 2
  const hints = fitPsHints(buildHints(picker, view, contentWidth), contentWidth)

  if (picker.source === 'background-detail') {
    const rawStatus = cleanSingleLine(picker.hint ?? '')
    const statusText = rawStatus === '' ? '' : clipCell(rawStatus, Math.max(4, Math.floor(contentWidth * 0.55)))
    const titleMax = Math.max(4, contentWidth - (statusText !== '' ? displayWidth(statusText) + 2 : 0))
    const titleText = clipCell(picker.title ?? '后台命令', titleMax)
    return (
      <Box flexDirection="column" width={outerWidth} gap={compact ? 0 : 1}>
        <Box flexDirection="row" justifyContent="space-between" paddingX={1} width={inkWidthBudget(outerWidth, titleText, statusText)}>
          <Text bold color={theme.text.primary}>{titleText}</Text>
          {statusText !== '' ? (
            <Text color={theme.text.muted}>{statusText}</Text>
          ) : null}
        </Box>
        <Box paddingX={1}>
          <PsBackgroundDetail picker={picker} columns={columns} rows={rows} />
        </Box>
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={contentWidth} />
        </Box>
      </Box>
    )
  }

  const activeTab: PsTabId = picker.source === 'collaboration-board'
    ? 'collaboration-board'
    : picker.source === 'background'
      ? 'background'
      : 'collaboration'

  const tabDescriptors = buildPsTabs(view.collaboration, view.background)
  const tabs: readonly TabItem[] = tabDescriptors.map((tab) => ({
    id: tab.id,
    label: tab.label,
    count: tab.count,
  }))
  const tabsWidth = tabs.reduce((sum, tab) => {
    const label = tab.count !== undefined ? `${tab.label} (${tab.count})` : tab.label
    return sum + displayWidth(` ${label} `)
  }, 0) + Math.max(0, tabs.length - 1) * 2

  const summaryParts = buildRightSummary(activeTab, picker, view, contentWidth, tabsWidth)
  const rightSlot = summaryParts.length > 0 ? (
    <Box flexDirection="row" gap={2} flexShrink={0}>
      {summaryParts.map((part, idx) => (
        <Text
          key={idx}
          color={
            part.tone === 'danger' ? theme.semantic.danger
              : part.tone === 'brand' ? theme.accent.brand
                : part.tone === 'warn' ? theme.semantic.warn
                  : theme.text.muted
          }
        >
          {part.text}
        </Text>
      ))}
    </Box>
  ) : undefined

  const body = activeTab === 'collaboration-board'
    ? <PsBoardTab picker={picker} layout={boardLayoutOf(picker, view, columns, rows)} />
    : activeTab === 'background'
      ? <PsBackgroundTab picker={picker} view={view} layout={backgroundLayoutOf(view, columns, rows)} />
      : <PsCollabTab picker={picker} layout={collabLayoutOf(view, columns, rows)} />

  const tabBarWidth = inkWidthBudget(
    outerWidth,
    ...tabs.map((tab) => (tab.count !== undefined ? ` ${tab.label} (${tab.count}) ` : ` ${tab.label} `)),
    ...summaryParts.map((part) => part.text),
  )

  return (
    <Box flexDirection="column" width={outerWidth} gap={compact ? 0 : 1}>
      <TabBar tabs={tabs} activeId={activeTab} rightSlot={rightSlot} width={tabBarWidth} />
      <Box paddingX={1}>{body}</Box>
      <Box paddingX={1}>
        <KeyHints items={hints} maxWidth={contentWidth} />
      </Box>
    </Box>
  )
}
