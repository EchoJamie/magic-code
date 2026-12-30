import { Box, Text } from 'ink'
import { displayWidth, inkWidthBudget } from '../../../../components/lines.ts'
import { useTheme } from '../../../../theme/context.tsx'
import { SYMBOLS, type ThemeTokens } from '../../../../theme/tokens.ts'
import type { Picker } from '../../../../view.ts'
import {
  cleanSingleLine,
  formatTokensCompact,
  formatTokensWithUnit,
  linkedTasksOf,
  scrollWindowForFlatLines,
  type CollabEntry,
  type CollabVisualTone,
} from '../../../../boards/conversation/work-graph-model.ts'
import { clipPsCell as clipCell, type CollabLayout } from './psLayout.ts'

export type PsCollabTabProps = {
  readonly picker: Picker
  readonly layout: CollabLayout
}

function toneColorOf(tone: CollabVisualTone, theme: ThemeTokens): string | undefined {
  switch (tone) {
    case 'ok':
      return theme.semantic.ok
    case 'brand':
      return theme.accent.brand
    case 'warn':
      return theme.semantic.warn
    case 'danger':
      return theme.semantic.danger
    case 'muted':
      return theme.text.muted
  }
}

function pillText(label: string, hasSurface: boolean): string {
  return hasSurface ? ` ${label} ` : `[${label}]`
}

function StageBadge({
  label,
  tone,
}: {
  readonly label: string
  readonly tone: 'ok' | 'brand' | 'neutral'
}) {
  const theme = useTheme()
  const hasSurface = theme.surface.badge !== undefined
  const color = tone === 'ok'
    ? theme.semantic.ok
    : tone === 'brand'
      ? theme.accent.brand
      : theme.text.secondary
  return (
    <Text
      color={color}
      backgroundColor={theme.surface.badge}
      bold={tone === 'brand' && !hasSurface}
    >
      {pillText(label, hasSurface)}
    </Text>
  )
}

function buildDetailLines(entry: CollabEntry | undefined, totalEntries: number, selectedIndex: number, showCounter: boolean): {
  readonly line1Parts: readonly { readonly text: string; readonly tone: 'secondary' | 'muted' | 'danger' | 'brand' }[]
  readonly line2: { readonly prefix?: string; readonly text: string; readonly tone: 'danger' | 'secondary' | 'muted' | 'subtle' | 'brand' }
  readonly counter?: string | undefined
} {
  const counter = showCounter && totalEntries > 0 ? `${selectedIndex + 1}/${totalEntries}` : undefined
  if (entry === undefined) {
    return { line1Parts: [], line2: { text: '', tone: 'subtle' }, counter }
  }
  if (entry.kind === 'return-origin') {
    return {
      line1Parts: [
        { text: '协调者主会话', tone: 'secondary' },
        { text: '负责任务拆解、成员派发、模型调整与最终汇总', tone: 'muted' },
      ],
      line2: { text: '按 Enter 切回协调者主会话（你的输入将发送给协调者）', tone: 'muted' },
      counter,
    }
  }
  if (entry.kind === 'task') {
    const parts: { readonly text: string; readonly tone: 'secondary' | 'muted' | 'danger' | 'brand' }[] = []
    if (entry.worker !== undefined) {
      const m = entry.worker.member
      parts.push({ text: `@${m.name}`, tone: 'secondary' })
      if (m.role !== undefined) parts.push({ text: m.role, tone: 'muted' })
      if (m.readonly) parts.push({ text: '只读', tone: 'muted' })
      if (m.workspaceMode === 'worktree') parts.push({ text: 'worktree', tone: 'muted' })
      if (m.model?.choice !== undefined) parts.push({ text: m.model.choice, tone: 'muted' })
      const tok = formatTokensWithUnit(entry.worker.usage)
      if (tok !== undefined) parts.push({ text: tok, tone: 'muted' })
    } else {
      parts.push({ text: entry.task.owner !== undefined ? `@${entry.task.owner}` : '未分配成员', tone: 'muted' })
    }
    if (entry.task.dependsOn.length > 0) {
      parts.push({ text: `前置 ${entry.task.dependsOn.join(', ')}`, tone: 'muted' })
    }
    if (entry.unlocks.length > 0) {
      parts.push({ text: `解锁 ${entry.unlocks.join(', ')}`, tone: 'muted' })
    }

    const m = entry.worker?.member
    if (m?.lastError !== undefined) {
      return {
        line1Parts: parts,
        line2: { prefix: `${SYMBOLS.warn} `, text: `异常：${cleanSingleLine(m.lastError)}`, tone: 'danger' },
        counter,
      }
    }
    if (entry.task.note !== undefined && entry.task.note.trim() !== '') {
      return {
        line1Parts: parts,
        line2: { text: `备注：${cleanSingleLine(entry.task.note)}`, tone: 'secondary' },
        counter,
      }
    }
    const action = entry.worker?.merged.action ?? entry.worker?.runtime?.action
    if (entry.visual.kind === 'running' && action !== undefined && action.trim() !== '') {
      return {
        line1Parts: parts,
        line2: { prefix: `${SYMBOLS.dot} `, text: `正在执行：${cleanSingleLine(action)}`, tone: 'brand' },
        counter,
      }
    }
    if (entry.latestMessage !== undefined) {
      const badgeText = entry.latestMessage.badge !== undefined ? `${entry.latestMessage.badge}  ` : ''
      return {
        line1Parts: parts,
        line2: { text: `看板 #${entry.latestMessage.seq}：${badgeText}${entry.latestMessage.summary}`, tone: 'secondary' },
        counter,
      }
    }
    if (entry.worker === undefined) {
      const text = entry.blockedBy.length > 0
        ? `等待前置 ${entry.blockedBy.join('、')} 完成后派发`
        : '等待协调者派发执行者'
      return { line1Parts: parts, line2: { text, tone: 'subtle' }, counter }
    }
    const reason = entry.worker.merged.reason
    return {
      line1Parts: parts,
      line2: { text: reason !== undefined ? cleanSingleLine(reason) : entry.visual.label, tone: 'muted' },
      counter,
    }
  }

  const m = entry.worker.member
  const parts: { readonly text: string; readonly tone: 'secondary' | 'muted' | 'danger' | 'brand' }[] = [
    { text: `@${m.name}`, tone: 'secondary' },
  ]
  if (m.role !== undefined) parts.push({ text: m.role, tone: 'muted' })
  if (m.readonly) parts.push({ text: '只读', tone: 'muted' })
  if (m.workspaceMode === 'worktree') parts.push({ text: 'worktree', tone: 'muted' })
  if (m.model?.choice !== undefined) parts.push({ text: m.model.choice, tone: 'muted' })
  const tok = formatTokensWithUnit(entry.worker.usage)
  if (tok !== undefined) parts.push({ text: tok, tone: 'muted' })

  if (m.lastError !== undefined) {
    return {
      line1Parts: parts,
      line2: { prefix: `${SYMBOLS.warn} `, text: `异常：${cleanSingleLine(m.lastError)}`, tone: 'danger' },
      counter,
    }
  }
  const action = entry.worker.merged.action ?? entry.worker.runtime?.action
  if (entry.visual.label === '运行中' && action !== undefined && action.trim() !== '') {
    return {
      line1Parts: parts,
      line2: { prefix: `${SYMBOLS.dot} `, text: `正在执行：${cleanSingleLine(action)}`, tone: 'brand' },
      counter,
    }
  }
  if (entry.latestMessage !== undefined) {
    const badgeText = entry.latestMessage.badge !== undefined ? `${entry.latestMessage.badge}  ` : ''
    return {
      line1Parts: parts,
      line2: { text: `看板 #${entry.latestMessage.seq}：${badgeText}${entry.latestMessage.summary}`, tone: 'secondary' },
      counter,
    }
  }
  const reason = entry.worker.merged.reason
  return {
    line1Parts: parts,
    line2: { text: reason !== undefined ? cleanSingleLine(reason) : entry.visual.label, tone: 'muted' },
    counter,
  }
}

export function PsCollabTab({ picker, layout }: PsCollabTabProps) {
  const theme = useTheme()
  const { model, contentWidth, listHeight, detailGap, stageBarRows, compact } = layout

  if (model.entries.length === 0) {
    const emptyText = picker.ps?.loading === true ? '正在读取协作状态…' : '当前无协作任务或运行中的成员'
    return (
      <Box width={contentWidth}>
        <Text color={theme.text.muted} wrap="truncate-end">{clipCell(emptyText, contentWidth)}</Text>
      </Box>
    )
  }

  const clampedSelected = Math.max(0, Math.min(picker.selected, model.entries.length - 1))
  const selectedEntry = model.entries[clampedSelected]
  const selectedTaskId = selectedEntry?.kind === 'task' ? selectedEntry.task.id : undefined
  const { upstream, downstream } = model.multiStage
    ? linkedTasksOf(model.tasks, selectedTaskId)
    : { upstream: new Set<string>(), downstream: new Set<string>() }
  const doneIds = new Set(model.tasks.filter((t) => t.status === 'done').map((t) => t.id))

  const taskIdColWidth = model.tasks.length > 0
    ? Math.min(10, Math.max(2, ...model.tasks.map((t) => displayWidth(t.id))))
    : 0
  const maxMemberNameCols = model.workers.length > 0
    ? Math.min(14, Math.max(4, ...model.workers.map((w) => displayWidth(`@${w.member.name}`))))
    : 8
  const showFullLink = contentWidth >= 96
  const maxDepsShown = contentWidth >= 96 ? 3 : contentWidth >= 72 ? 2 : 0

  const window = scrollWindowForFlatLines(model.flatLines, clampedSelected, listHeight)
  const visibleLines = model.flatLines.slice(window.start, window.end)
  const hasOverflow = model.flatLines.length > listHeight

  const confirmStop = picker.ps?.confirmStop
  const detail = buildDetailLines(selectedEntry, model.entries.length, clampedSelected, hasOverflow)

  const line1ColorOf = (tone: 'secondary' | 'muted' | 'danger' | 'brand') =>
    tone === 'danger' ? theme.semantic.danger
      : tone === 'brand' ? theme.accent.brand
        : tone === 'secondary' ? theme.text.secondary
          : theme.text.muted

  const line2ColorOf = (tone: 'danger' | 'secondary' | 'muted' | 'subtle' | 'brand') =>
    tone === 'danger' ? theme.semantic.danger
      : tone === 'brand' ? theme.accent.brand
        : tone === 'secondary' ? theme.text.secondary
          : tone === 'subtle' ? theme.text.subtle
            : theme.text.muted

  const renderStageBar = () => {
    if (!model.multiStage || stageBarRows === 0) return null
    const hasSurface = theme.surface.badge !== undefined
    let used = 0
    const pieces: { readonly stage: number; readonly label: string; readonly tone: 'ok' | 'brand' | 'neutral'; readonly sep: boolean }[] = []
    for (let i = 0; i < model.stages.length; i += 1) {
      const bucket = model.stages[i]!
      const label = `Stage ${bucket.stage} ${bucket.doneCount}/${bucket.tasks.length}`
      const allDone = bucket.doneCount === bucket.tasks.length && bucket.tasks.length > 0
      const tone: 'ok' | 'brand' | 'neutral' = allDone ? 'ok' : bucket.doneCount > 0 ? 'brand' : 'neutral'
      const sepWidth = i > 0 ? 3 : 0
      const width = displayWidth(pillText(label, hasSurface))
      if (i > 0 && used + sepWidth + width > contentWidth) break
      used += sepWidth + width
      pieces.push({ stage: bucket.stage, label, tone, sep: i > 0 })
    }
    return (
      <Box flexDirection="column" marginBottom={compact ? 0 : 1}>
        <Box flexDirection="row" width={contentWidth}>
          {pieces.map((p) => (
            <Box key={`stage-pill:${p.stage}`} flexDirection="row" flexShrink={0}>
              {p.sep ? <Text color={theme.text.subtle}>{` ${SYMBOLS.stageSep} `}</Text> : null}
              <StageBadge label={p.label} tone={p.tone} />
            </Box>
          ))}
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" width={contentWidth}>
      {renderStageBar()}

      <Box flexDirection="column" height={listHeight} width={contentWidth}>
        {visibleLines.map((line, idx) => {
          if (line.kind === 'spacer') {
            return <Text key={`sp:${window.start + idx}`}>{' '}</Text>
          }
          if (line.kind === 'header') {
            return (
              <Box key={`hdr:${line.label}:${window.start + idx}`} width={contentWidth}>
                <Text color={line.dim ? theme.text.subtle : theme.text.muted} wrap="truncate-end">
                  {clipCell(line.label, contentWidth)}
                </Text>
              </Box>
            )
          }

          const { entry, entryIndex } = line
          const selected = entryIndex === clampedSelected
          const rowBg = selected && !theme.selectedInverse ? theme.surface.selected : undefined
          const rowInverse = selected && theme.selectedInverse
          const cursorChar = selected ? SYMBOLS.cursor : ' '

          if (entry.kind === 'return-origin') {
            const rightLabel = '协调者会话'
            const rightW = displayWidth(rightLabel)
            const leftMax = Math.max(4, contentWidth - 4 - rightW - 2)
            const leftLabel = clipCell('返回主会话（协调者）', leftMax)
            return (
              <Box key={entry.key} flexDirection="row" justifyContent="space-between" width={inkWidthBudget(contentWidth, leftLabel, rightLabel)} backgroundColor={rowBg}>
                <Box flexDirection="row" flexShrink={0}>
                  <Text color={selected ? theme.accent.brand : theme.text.subtle} bold={selected} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${cursorChar} `}
                  </Text>
                  <Text color={theme.accent.brand} inverse={rowInverse} backgroundColor={rowBg}>{`${SYMBOLS.arrowLeft} `}</Text>
                  <Text color={selected ? theme.text.primary : theme.text.secondary} bold={selected} inverse={rowInverse} backgroundColor={rowBg}>
                    {leftLabel}
                  </Text>
                </Box>
                <Text color={selected ? theme.text.secondary : theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                  {rightLabel}
                </Text>
              </Box>
            )
          }

          if (entry.kind === 'task') {
            const { task, worker, visual, isCurrentSession } = entry
            const isUpstream = upstream.has(task.id)
            const isDownstream = downstream.has(task.id)
            const idText = clipCell(task.id, taskIdColWidth)
            const idPad = ' '.repeat(Math.max(0, taskIdColWidth - displayWidth(idText)))
            const prefixCols = 2 + 2 + taskIdColWidth + 2

            const ownerRaw = worker !== undefined
              ? `@${worker.member.name}`
              : task.owner !== undefined
                ? `@${task.owner}`
                : '未分配'
            const ownerMax = contentWidth < 92 ? 12 : 16
            const ownerText = clipCell(ownerRaw, ownerMax)
            const currentPill = isCurrentSession ? pillText('当前', theme.surface.badge !== undefined) : ''
            const doneTok = !visual.showRowLabel && contentWidth >= 96 ? formatTokensCompact(worker?.usage) : undefined
            const statusText = visual.showRowLabel ? visual.label : (doneTok ?? '')
            const rightCols = (currentPill !== '' ? displayWidth(currentPill) + 2 : 0)
              + displayWidth(ownerText)
              + (statusText !== '' ? 2 + displayWidth(statusText) : 0)

            const depsToShow = model.multiStage && maxDepsShown > 0 && task.dependsOn.length > 0
              ? task.dependsOn.slice(0, maxDepsShown)
              : []
            const extraDeps = model.multiStage && task.dependsOn.length > depsToShow.length
              ? task.dependsOn.length - depsToShow.length
              : 0
            const depStr = depsToShow.length > 0
              ? `  ${SYMBOLS.arrowLeft} ${depsToShow.join(' ')}${extraDeps > 0 ? ` +${extraDeps}` : ''}`
              : ''
            const linkLabel = isUpstream
              ? (showFullLink ? `  ${SYMBOLS.arrowUp} 上游` : `  ${SYMBOLS.arrowUp}`)
              : isDownstream
                ? (showFullLink ? `  ${SYMBOLS.arrowDown} 下游` : `  ${SYMBOLS.arrowDown}`)
                : ''

            let middleCols = displayWidth(depStr) + displayWidth(linkLabel)
            const minTitleCols = Math.min(24, Math.max(8, Math.floor((contentWidth - prefixCols - rightCols - 2) * 0.6)))
            const showMiddle = contentWidth - prefixCols - rightCols - 2 - middleCols >= minTitleCols
            if (!showMiddle) middleCols = 0
            const titleBudget = Math.max(4, contentWidth - prefixCols - rightCols - 2 - middleCols)
            const titleText = clipCell(cleanSingleLine(task.title), titleBudget)

            const titleColor = selected
              ? theme.text.primary
              : visual.kind === 'done'
                ? theme.text.muted
                : theme.text.secondary

            return (
              <Box
                key={entry.key}
                flexDirection="row"
                justifyContent="space-between"
                width={inkWidthBudget(contentWidth, idText, titleText, ownerText, statusText)}
                backgroundColor={rowBg}
              >
                <Box flexDirection="row" flexShrink={0}>
                  <Text color={selected ? theme.accent.brand : theme.text.subtle} bold={selected} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${cursorChar} `}
                  </Text>
                  <Text color={toneColorOf(visual.tone, theme)} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${visual.mark} `}
                  </Text>
                  <Text
                    color={selected ? theme.text.primary : visual.kind === 'done' ? theme.text.subtle : theme.text.muted}
                    bold={selected}
                    inverse={rowInverse}
                    backgroundColor={rowBg}
                  >
                    {`${idText}${idPad}  `}
                  </Text>
                  <Text color={titleColor} bold={selected} inverse={rowInverse} backgroundColor={rowBg}>
                    {titleText}
                  </Text>
                  {showMiddle && depsToShow.length > 0 ? (
                    <Box flexDirection="row" flexShrink={0}>
                      <Text color={theme.text.subtle} inverse={rowInverse} backgroundColor={rowBg}>{`  ${SYMBOLS.arrowLeft}`}</Text>
                      {depsToShow.map((depId) => {
                        const depDone = doneIds.has(depId)
                        const depColor = depDone ? theme.semantic.ok : isUpstream ? theme.accent.brand : theme.text.muted
                        return (
                          <Text key={depId} color={depColor} inverse={rowInverse} backgroundColor={rowBg}>
                            {` ${depId}`}
                          </Text>
                        )
                      })}
                      {extraDeps > 0 ? (
                        <Text color={theme.text.subtle} inverse={rowInverse} backgroundColor={rowBg}>{` +${extraDeps}`}</Text>
                      ) : null}
                    </Box>
                  ) : null}
                  {showMiddle && isUpstream ? (
                    <Text color={theme.semantic.ok} inverse={rowInverse} backgroundColor={rowBg}>{linkLabel}</Text>
                  ) : null}
                  {showMiddle && isDownstream ? (
                    <Text color={theme.accent.purple} inverse={rowInverse} backgroundColor={rowBg}>{linkLabel}</Text>
                  ) : null}
                </Box>
                <Box flexDirection="row" flexShrink={0}>
                  {isCurrentSession ? (
                    <Box flexDirection="row" flexShrink={0}>
                      <Text
                        color={theme.accent.brand}
                        backgroundColor={rowBg ?? theme.surface.badge}
                        inverse={rowInverse}
                      >
                        {currentPill}
                      </Text>
                      <Text backgroundColor={rowBg} inverse={rowInverse}>{'  '}</Text>
                    </Box>
                  ) : null}
                  <Text
                    color={worker?.member.lastError !== undefined ? theme.semantic.danger : isCurrentSession ? theme.accent.brand : visual.kind === 'done' ? theme.text.muted : theme.text.secondary}
                    inverse={rowInverse}
                    backgroundColor={rowBg}
                  >
                    {ownerText}
                  </Text>
                  {statusText !== '' ? (
                    <Text
                      color={visual.showRowLabel ? toneColorOf(visual.tone, theme) : theme.text.muted}
                      inverse={rowInverse}
                      backgroundColor={rowBg}
                    >
                      {`  ${statusText}`}
                    </Text>
                  ) : null}
                </Box>
              </Box>
            )
          }

          // Orphan or pure worker row.
          const { worker, visual, latestMessage, isCurrentSession } = entry
          const m = worker.member
          const nameText = clipCell(`@${m.name}`, maxMemberNameCols)
          const namePad = ' '.repeat(Math.max(0, maxMemberNameCols - displayWidth(nameText)))
          const statusPadWidth = 8
          const statusClipped = clipCell(visual.label, statusPadWidth)
          const statusPad = ' '.repeat(Math.max(0, statusPadWidth - displayWidth(statusClipped)))
          const prefixCols = 2 + 2 + maxMemberNameCols + 2 + statusPadWidth + 2

          const modelText = contentWidth >= 88 ? (m.model?.choice ?? '') : ''
          const tokText = contentWidth >= 80 ? (formatTokensCompact(worker.usage) ?? (m.state === 'stopped' ? '—' : '')) : ''
          const rightText = [modelText, tokText].filter(Boolean).join('  ')
          const rightCols = displayWidth(rightText)
          const snippetBudget = Math.max(4, contentWidth - prefixCols - (rightCols > 0 ? rightCols + 2 : 0))

          const rawSnippet = m.lastError !== undefined
            ? cleanSingleLine(m.lastError)
            : (visual.label === '运行中' && (worker.merged.action ?? worker.runtime?.action))
              ? cleanSingleLine((worker.merged.action ?? worker.runtime?.action)!)
              : latestMessage !== undefined
                ? `看板 #${latestMessage.seq}：${latestMessage.badge ? `${latestMessage.badge} ` : ''}${latestMessage.summary}`
                : visual.label
          const snippetText = clipCell(rawSnippet, snippetBudget)

          return (
            <Box
              key={entry.key}
              flexDirection="row"
              justifyContent="space-between"
              width={inkWidthBudget(contentWidth, nameText, statusClipped, snippetText, rightText)}
              backgroundColor={rowBg}
            >
              <Box flexDirection="row" flexShrink={0}>
                <Text color={selected ? theme.accent.brand : theme.text.subtle} bold={selected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${cursorChar} `}
                </Text>
                <Text color={toneColorOf(visual.tone, theme)} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${visual.mark} `}
                </Text>
                <Text
                  color={m.lastError !== undefined ? theme.semantic.danger : isCurrentSession ? theme.accent.brand : selected ? theme.text.primary : theme.text.secondary}
                  bold={selected}
                  inverse={rowInverse}
                  backgroundColor={rowBg}
                >
                  {`${nameText}${namePad}  `}
                </Text>
                <Text color={toneColorOf(visual.tone, theme)} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${statusClipped}${statusPad}  `}
                </Text>
                <Text
                  color={m.lastError !== undefined ? theme.semantic.danger : selected ? theme.text.primary : theme.text.muted}
                  inverse={rowInverse}
                  backgroundColor={rowBg}
                >
                  {snippetText}
                </Text>
              </Box>
              {rightText !== '' ? (
                <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                  {rightText}
                </Text>
              ) : null}
            </Box>
          )
        })}
      </Box>

      {detailGap > 0 ? <Text>{' '}</Text> : null}

      {confirmStop?.kind === 'member' ? (
        <Box flexDirection="column" height={2} width={contentWidth}>
          <Box width={contentWidth}>
            <Text>{'  '}</Text>
            <Text color={theme.semantic.warn} bold>
              {clipCell(
                `${SYMBOLS.warn} 停止 @${confirmStop.name}？（${confirmStop.hasWorktree ? '将中止其运行，不会删除 worktree 改动' : '将中止其当前运行'}）`,
                Math.max(4, contentWidth - 2),
              )}
            </Text>
          </Box>
          <Box width={contentWidth}>
            <Text>{'  '}</Text>
            <Text color={theme.text.primary} bold>{'y / Enter'}</Text>
            <Text color={theme.text.muted}>{' 确认停止     '}</Text>
            <Text color={theme.text.primary} bold>{'Esc'}</Text>
            <Text color={theme.text.muted}>{' 取消'}</Text>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" height={2} width={contentWidth}>
          {(() => {
            const maxLeft = Math.max(4, contentWidth - 2 - (detail.counter !== undefined ? displayWidth(detail.counter) + 2 : 0))
            let remaining = maxLeft
            const renderedLine1: { readonly key: string; readonly text: string; readonly color: string | undefined }[] = []
            for (let idx = 0; idx < detail.line1Parts.length; idx += 1) {
              if (remaining <= 0) break
              const part = detail.line1Parts[idx]!
              const sep = idx > 0 ? '  ' : ''
              const needed = displayWidth(sep + part.text)
              if (needed <= remaining) {
                remaining -= needed
                renderedLine1.push({ key: `d1:${idx}`, text: sep + part.text, color: line1ColorOf(part.tone) })
              } else {
                const clipped = clipCell(sep + part.text, remaining)
                remaining = 0
                renderedLine1.push({ key: `d1:${idx}`, text: clipped, color: line1ColorOf(part.tone) })
              }
            }
            const line1Width = inkWidthBudget(
              contentWidth,
              ...renderedLine1.map((part) => part.text),
              detail.counter ?? '',
            )
            return (
              <Box flexDirection="row" justifyContent="space-between" width={line1Width}>
                <Box flexDirection="row" flexShrink={1}>
                  <Text>{'  '}</Text>
                  <Text wrap="truncate-end">
                    {renderedLine1.map((part) => (
                      <Text key={part.key} color={part.color}>
                        {part.text}
                      </Text>
                    ))}
                  </Text>
                </Box>
                {detail.counter !== undefined ? (
                  <Text color={theme.text.subtle}>{detail.counter}</Text>
                ) : null}
              </Box>
            )
          })()}
          <Box flexDirection="row" width={contentWidth}>
            <Text>{'  '}</Text>
            <Text color={line2ColorOf(detail.line2.tone)}>
              {clipCell(`${detail.line2.prefix ?? ''}${detail.line2.text}`, Math.max(4, contentWidth - 2))}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  )
}
