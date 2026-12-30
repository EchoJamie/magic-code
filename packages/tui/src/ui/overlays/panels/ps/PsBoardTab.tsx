import { Box, Text } from 'ink'
import { displayWidth, inkWidthBudget } from '../../../../components/lines.ts'
import { useTheme } from '../../../../theme/context.tsx'
import { SYMBOLS, type ThemeTokens } from '../../../../theme/tokens.ts'
import type { Picker } from '../../../../view.ts'
import {
  clipPreserveIndent,
  formatClockTime,
  formatRelativeTime,
  tokenizeBoardInline,
  type BoardBadgeTone,
} from '../../../../boards/conversation/work-graph-model.ts'
import { selectWindowOf } from '../../../primitives/SelectList.tsx'
import { boardPreviewWindowFromLayout, clipPsCell as clipCell, type BoardLayout } from './psLayout.ts'

export type PsBoardTabProps = {
  readonly picker: Picker
  readonly layout: BoardLayout
  readonly nowMs?: number | undefined
}

function badgeColorOf(tone: BoardBadgeTone | undefined, theme: ThemeTokens): string | undefined {
  switch (tone) {
    case 'ok':
      return theme.semantic.ok
    case 'brand':
      return theme.accent.brand
    case 'warn':
      return theme.semantic.warn
    case 'ref':
      return theme.accent.ref
    default:
      return theme.text.muted
  }
}

function InlineBoardText({
  text,
  baseColor,
  bold = false,
}: {
  readonly text: string
  readonly baseColor: string | undefined
  readonly bold?: boolean | undefined
}) {
  const theme = useTheme()
  const tokens = tokenizeBoardInline(text)
  return (
    <Text>
      {tokens.map((tok, idx) => (
        <Text
          key={idx}
          color={tok.kind === 'seq' ? theme.accent.ref : tok.kind === 'mention' ? theme.accent.brand : baseColor}
          bold={bold || tok.kind === 'seq' || tok.kind === 'mention'}
        >
          {tok.text}
        </Text>
      ))}
    </Text>
  )
}

export function PsBoardTab({ picker, layout, nowMs }: PsBoardTabProps) {
  const theme = useTheme()
  const { board, contentWidth, listHeight, previewGap, previewHeight, previewBodyMax } = layout
  const filter = picker.ps?.boardFilter ?? 'all'

  if (board.items.length === 0) {
    const emptyText = filter === 'key'
      ? '暂无关键消息，按 f 查看全部'
      : '看板暂无协作消息'
    return (
      <Box width={contentWidth}>
        <Text color={theme.text.muted}>{clipCell(emptyText, contentWidth)}</Text>
      </Box>
    )
  }

  const clamped = Math.max(0, Math.min(picker.selected, board.items.length - 1))
  const window = selectWindowOf(board.items.length, clamped, listHeight)
  const visible = board.items.slice(window.start, window.end)
  const selected = board.items[clamped]!
  const hasSurface = theme.surface.badge !== undefined
  const referenceNow = nowMs ?? Math.max(...board.items.map((m) => m.createdAt), Date.now())

  const seqColWidth = Math.max(3, ...visible.map((m) => displayWidth(`#${m.seq}`)))
  const senderColWidth = Math.min(14, Math.max(4, ...visible.map((m) => displayWidth(`@${m.sender}`))))
  const showMentions = contentWidth >= 92
  const mentionColWidth = showMentions
    ? Math.min(
        14,
        Math.max(
          0,
          ...visible.map((m) =>
            m.mentions.length > 0 ? displayWidth(`→ @${m.mentions[0]}${m.mentions.length > 1 ? '+' : ''}`) : 0,
          ),
        ),
      )
    : 0
  const hasAnyBadge = visible.some((m) => m.badge !== undefined)
  const badgeColWidth = hasAnyBadge ? 6 : 0

  const previewWin = boardPreviewWindowFromLayout(picker, layout)
  const previewSlice = previewWin.lines.slice(previewWin.start, previewWin.start + previewBodyMax)
  const rangeText = previewWin.total > previewBodyMax
    ? `${previewWin.start + 1}-${Math.min(previewWin.total, previewWin.start + previewSlice.length)}/${previewWin.total}行`
    : `${previewWin.total}行`

  const headerMentions = selected.mentions.length > 0
    ? ` → ${selected.mentions.map((m) => `@${m}`).join(' ')}`
    : ''
  const headerBadge = selected.badge !== undefined ? `  ${hasSurface ? selected.badge : `[${selected.badge}]`}` : ''
  const headerLeftRaw = `#${selected.seq}  @${selected.sender}${headerMentions}${headerBadge}  ${formatClockTime(selected.createdAt)}`
  const headerLeft = clipCell(headerLeftRaw, Math.max(4, contentWidth - 2 - displayWidth(rangeText) - 2))

  return (
    <Box flexDirection="column" width={contentWidth}>
      <Box flexDirection="column" height={listHeight} width={contentWidth}>
        {visible.map((msg, offset) => {
          const absIdx = window.start + offset
          const isSelected = absIdx === clamped
          const rowBg = isSelected && !theme.selectedInverse ? theme.surface.selected : undefined
          const rowInverse = isSelected && theme.selectedInverse
          const cursorChar = isSelected ? SYMBOLS.cursor : ' '

          const seqText = `#${msg.seq}`
          const seqPad = ' '.repeat(Math.max(0, seqColWidth - displayWidth(seqText)))

          const badgeText = msg.badge !== undefined
            ? (hasSurface ? ` ${msg.badge} ` : `[${msg.badge}]`)
            : ''
          const badgePad = hasAnyBadge
            ? ' '.repeat(Math.max(0, badgeColWidth - displayWidth(badgeText)))
            : ''

          const senderText = clipCell(`@${msg.sender}`, senderColWidth)
          const senderPad = ' '.repeat(Math.max(0, senderColWidth - displayWidth(senderText)))

          const mentionRaw = showMentions && msg.mentions.length > 0
            ? `→ @${msg.mentions[0]}${msg.mentions.length > 1 ? '+' : ''}`
            : ''
          const mentionText = showMentions && mentionColWidth > 0 ? clipCell(mentionRaw, mentionColWidth) : ''
          const mentionPad = showMentions && mentionColWidth > 0
            ? ' '.repeat(Math.max(0, mentionColWidth - displayWidth(mentionText)))
            : ''

          const timeText = formatRelativeTime(msg.createdAt, referenceNow)
          const prefixCols = 2
            + seqColWidth + 2
            + (hasAnyBadge ? badgeColWidth + 1 : 0)
            + senderColWidth + 1
            + (mentionColWidth > 0 ? mentionColWidth + 2 : 1)
          const timeCols = displayWidth(timeText)
          const summaryBudget = Math.max(4, contentWidth - prefixCols - timeCols - 2)
          const summaryText = clipCell(msg.summary, summaryBudget)

          return (
            <Box
              key={`bm:${msg.seq}`}
              flexDirection="row"
              justifyContent="space-between"
              width={inkWidthBudget(contentWidth, senderText, mentionText, summaryText, timeText)}
              backgroundColor={rowBg}
            >
              <Box flexDirection="row" flexShrink={0}>
                <Text color={isSelected ? theme.accent.brand : theme.text.subtle} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${cursorChar} `}
                </Text>
                <Text color={isSelected ? theme.text.primary : theme.accent.ref} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${seqText}${seqPad}  `}
                </Text>
                {hasAnyBadge ? (
                  <Box flexDirection="row" flexShrink={0}>
                    {msg.badge !== undefined ? (
                      <Text
                        color={badgeColorOf(msg.badgeTone, theme)}
                        backgroundColor={rowBg ?? theme.surface.badge}
                        inverse={rowInverse}
                      >
                        {badgeText}
                      </Text>
                    ) : null}
                    <Text inverse={rowInverse} backgroundColor={rowBg}>{`${badgePad} `}</Text>
                  </Box>
                ) : null}
                <Text color={isSelected ? theme.text.primary : theme.text.secondary} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${senderText}${senderPad} `}
                </Text>
                {mentionColWidth > 0 ? (
                  <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${mentionText}${mentionPad}  `}
                  </Text>
                ) : (
                  <Text inverse={rowInverse} backgroundColor={rowBg}>{' '}</Text>
                )}
                <Text color={isSelected ? theme.text.primary : theme.text.secondary} inverse={rowInverse} backgroundColor={rowBg}>
                  {summaryText}
                </Text>
              </Box>
              <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                {timeText}
              </Text>
            </Box>
          )
        })}
      </Box>

      {previewGap > 0 ? <Text>{' '}</Text> : null}

      <Box flexDirection="column" height={previewHeight} width={contentWidth}>
        <Box flexDirection="row" justifyContent="space-between" width={inkWidthBudget(contentWidth, headerLeft, rangeText)}>
          <Box flexDirection="row" flexShrink={0}>
            <Text>{'  '}</Text>
            <InlineBoardText text={headerLeft} baseColor={theme.text.muted} />
          </Box>
          <Text color={theme.text.muted}>{rangeText}</Text>
        </Box>
        {Array.from({ length: previewBodyMax }, (_, idx) => {
          const line = previewSlice[idx]
          if (line === undefined) {
            return (
              <Box key={`pv-empty:${idx}`} width={contentWidth}>
                <Text>{' '}</Text>
              </Box>
            )
          }
          const clippedLine = clipPreserveIndent(line.text, Math.max(4, contentWidth - 2))
          const baseColor = line.heading ? theme.text.primary : theme.text.secondary
          return (
            <Box key={`pv:${previewWin.start + idx}`} width={contentWidth}>
              <Text>{'  '}</Text>
              {line.code ? (
                <Text color={theme.text.secondary}>{clippedLine}</Text>
              ) : (
                <InlineBoardText text={clippedLine} baseColor={baseColor} bold={line.heading === true} />
              )}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}
