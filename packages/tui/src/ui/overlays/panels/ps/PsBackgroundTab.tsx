import { Box, Text } from 'ink'
import { displayWidth, inkWidthBudget } from '../../../../components/lines.ts'
import { useTheme } from '../../../../theme/context.tsx'
import { SYMBOLS } from '../../../../theme/tokens.ts'
import type { Picker, ShellView } from '../../../../view.ts'
import { backgroundStateLabel, backgroundToolTag, isBackgroundTool } from '../../../../boards/conversation/background.ts'
import { cleanSingleLine, clipPreserveIndent } from '../../../../boards/conversation/work-graph-model.ts'
import { selectWindowOf } from '../../../primitives/SelectList.tsx'
import {
  backgroundDetailLayoutOf,
  clipPsCell as clipCell,
  type BackgroundLayout,
} from './psLayout.ts'

export type PsBackgroundTabProps = {
  readonly picker: Picker
  readonly view: ShellView
  readonly layout: BackgroundLayout
}

export function PsBackgroundTab({ picker, view, layout }: PsBackgroundTabProps) {
  const theme = useTheme()
  const { contentWidth, unknownBannerRows, listHeight, detailGap } = layout
  const commands = view.background?.commands ?? []

  if (commands.length === 0) {
    return (
      <Box flexDirection="column" width={contentWidth}>
        {unknownBannerRows > 0 ? (
          <Text color={theme.semantic.warn}>{clipCell(`${SYMBOLS.warn} 状态待确认，保留最近已知命令`, contentWidth)}</Text>
        ) : null}
        <Text color={theme.text.muted}>{clipCell('当前无运行中的后台命令', contentWidth)}</Text>
      </Box>
    )
  }

  const clamped = Math.max(0, Math.min(picker.selected, commands.length - 1))
  const window = selectWindowOf(commands.length, clamped, listHeight)
  const visible = commands.slice(window.start, window.end)
  const selected = commands[clamped]!
  const confirmStop = picker.ps?.confirmStop
  const hasOverflow = commands.length > listHeight
  const counter = hasOverflow ? `${clamped + 1}/${commands.length}` : undefined

  const selectedIsTool = isBackgroundTool(selected)
  const selectedToolTag = backgroundToolTag(selected)
  const detailLine1Raw = `ID ${selected.id}${selectedToolTag ? `  ${selectedToolTag}` : ''}  归属 ${selected.member ? `@${selected.member}` : '主会话'}  会话 ${selected.session}  状态 ${backgroundStateLabel(selected)}`
  const detailLine2Raw = `${selectedIsTool ? '结果路径' : '输出'}  ${cleanSingleLine(selected.outputPath)}`

  return (
    <Box flexDirection="column" width={contentWidth}>
      {unknownBannerRows > 0 ? (
        <Text color={theme.semantic.warn}>{clipCell(`${SYMBOLS.warn} 状态待确认，保留最近已知命令`, contentWidth)}</Text>
      ) : null}

      <Box flexDirection="column" height={listHeight} width={contentWidth}>
        {visible.map((cmd, offset) => {
          const absIdx = window.start + offset
          const isSelected = absIdx === clamped
          const rowBg = isSelected && !theme.selectedInverse ? theme.surface.selected : undefined
          const rowInverse = isSelected && theme.selectedInverse
          const cursorChar = isSelected ? SYMBOLS.cursor : ' '
          const mark = cmd.state === 'unconfirmed' ? SYMBOLS.fail : cmd.state === 'stopping' ? SYMBOLS.warn : SYMBOLS.dot
          const markColor = cmd.state === 'unconfirmed' ? theme.semantic.danger : cmd.state === 'stopping' ? theme.semantic.warn : theme.accent.brand
          const ownerText = cmd.member ? `@${cmd.member}` : '主会话'
          const stateText = backgroundStateLabel(cmd)
          const rawToolTag = backgroundToolTag(cmd)
          const toolTag = rawToolTag !== undefined ? clipCell(rawToolTag, contentWidth >= 90 ? 24 : 16) : undefined
          const ownerPart = contentWidth >= 78 ? `${ownerText}  ` : ''
          const showToolTag = toolTag !== undefined
            && contentWidth >= 60
            && displayWidth(`${toolTag}  ${cmd.id}  ${ownerPart}${stateText}`) <= contentWidth - 14
          const rightText = `${showToolTag ? `${toolTag}  ` : ''}${cmd.id}  ${ownerPart}${stateText}`
          const rightCols = displayWidth(rightText)
          const cmdBudget = Math.max(4, contentWidth - 4 - rightCols - 2)
          const cmdText = clipCell(cleanSingleLine(cmd.command), cmdBudget)

          return (
            <Box
              key={`${cmd.execution}:${cmd.session}:${cmd.id}`}
              flexDirection="row"
              justifyContent="space-between"
              width={inkWidthBudget(contentWidth, cmdText, rightText)}
              backgroundColor={rowBg}
            >
              <Box flexDirection="row" flexShrink={0}>
                <Text color={isSelected ? theme.accent.brand : theme.text.subtle} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${cursorChar} `}
                </Text>
                <Text color={markColor} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${mark} `}
                </Text>
                <Text color={isSelected ? theme.text.primary : theme.text.secondary} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {cmdText}
                </Text>
              </Box>
              <Box flexDirection="row" flexShrink={0}>
                {showToolTag ? (
                  <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${toolTag}  `}
                  </Text>
                ) : null}
                <Text color={isSelected ? theme.text.secondary : theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${cmd.id}  `}
                </Text>
                {contentWidth >= 78 ? (
                  <Text color={theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                    {`${ownerText}  `}
                  </Text>
                ) : null}
                <Text color={markColor} inverse={rowInverse} backgroundColor={rowBg}>
                  {stateText}
                </Text>
              </Box>
            </Box>
          )
        })}
      </Box>

      {detailGap > 0 ? <Text>{' '}</Text> : null}

      {confirmStop?.kind === 'background' ? (
        <Box flexDirection="column" height={2} width={contentWidth}>
          <Box width={contentWidth}>
            <Text>{'  '}</Text>
            <Text color={theme.semantic.warn} bold>
              {clipCell(`${SYMBOLS.warn} 停止${confirmStop.isTool ? '后台工具' : '后台命令'} ${confirmStop.id}？（${confirmStop.isTool ? '终止后不可恢复' : '进程终止后不可恢复'}）`, Math.max(4, contentWidth - 2))}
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
            const detailLine1 = clipCell(detailLine1Raw, Math.max(4, contentWidth - 2 - (counter ? displayWidth(counter) + 2 : 0)))
            return (
              <Box flexDirection="row" justifyContent="space-between" width={inkWidthBudget(contentWidth, detailLine1, counter ?? '')}>
                <Box flexDirection="row" flexShrink={0}>
                  <Text>{'  '}</Text>
                  <Text color={theme.text.muted}>
                    {detailLine1}
                  </Text>
                </Box>
                {counter !== undefined ? <Text color={theme.text.subtle}>{counter}</Text> : null}
              </Box>
            )
          })()}
          <Box width={contentWidth}>
            <Text>{'  '}</Text>
            <Text color={theme.text.secondary}>
              {clipCell(detailLine2Raw, Math.max(4, contentWidth - 2))}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  )
}

export function PsBackgroundDetail({
  picker,
  columns,
  rows,
}: {
  readonly picker: Picker
  readonly columns: number
  readonly rows: number
}) {
  const theme = useTheme()
  const layout = backgroundDetailLayoutOf(picker, columns, rows)
  const { contentWidth, detail, detailGap } = layout
  const clamped = Math.max(0, Math.min(picker.selected, Math.max(0, picker.rows.length - 1)))

  return (
    <Box flexDirection="column" width={contentWidth}>
      {detail.height > 0 ? (
        <Box flexDirection="column" width={contentWidth}>
          {detail.lines.map((line, idx) => (
            <Box key={`bgd:${detail.start + idx}`} width={contentWidth}>
              <Text>{'  '}</Text>
              <Text color={theme.text.secondary}>{clipPreserveIndent(line, Math.max(4, contentWidth - 2))}</Text>
            </Box>
          ))}
          {detail.hasScrollHint ? (
            <Box width={contentWidth}>
              <Text>{'  '}</Text>
              <Text color={theme.text.muted}>
                {`${detail.start + 1}-${detail.start + detail.lines.length}/${detail.total}行  PgUp/PgDn scroll`}
              </Text>
            </Box>
          ) : null}
        </Box>
      ) : null}

      {detailGap > 0 ? <Text>{' '}</Text> : null}

      <Box flexDirection="column" width={contentWidth}>
        {picker.rows.map((row, idx) => {
          const isSelected = idx === clamped
          const rowBg = isSelected && !theme.selectedInverse ? theme.surface.selected : undefined
          const rowInverse = isSelected && theme.selectedInverse
          const isDanger = row.tone === 'danger'
          const rightText = row.meta
          const labelBudget = Math.max(4, contentWidth - 2 - (rightText ? displayWidth(rightText) + 2 : 0))
          const labelText = clipCell(row.label, labelBudget)
          return (
            <Box
              key={row.value}
              flexDirection="row"
              justifyContent="space-between"
              width={inkWidthBudget(contentWidth, labelText, rightText)}
              backgroundColor={rowBg}
            >
              <Box flexDirection="row" flexShrink={0}>
                <Text color={isSelected ? theme.accent.brand : theme.text.subtle} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {`${isSelected ? SYMBOLS.cursor : ' '} `}
                </Text>
                <Text color={isDanger ? theme.semantic.danger : isSelected ? theme.text.primary : theme.text.secondary} bold={isSelected} inverse={rowInverse} backgroundColor={rowBg}>
                  {labelText}
                </Text>
              </Box>
              {rightText !== '' ? (
                <Text color={isDanger ? theme.semantic.danger : theme.text.muted} inverse={rowInverse} backgroundColor={rowBg}>
                  {rightText}
                </Text>
              ) : null}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}
