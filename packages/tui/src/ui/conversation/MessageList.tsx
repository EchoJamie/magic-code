import { Box, Static, Text } from 'ink'
import type { ReactElement } from 'react'
import { useTheme } from '../../theme/context.tsx'
import { roundSummary } from '../../boards/conversation/round.ts'
import { wrapColumn } from '../../components/column-wrap.ts'
import { branchLabelOf, type LogRow, type ShellView } from '../../view.ts'
import { needsSpacer, rowDrawn, spacerEnd, spacerWalk } from '../../components/log.ts'
import { wrap } from '../../components/lines.ts'
import { AssistantMessage } from './AssistantMessage.tsx'
import { ThinkingBlock } from './ThinkingBlock.tsx'
import { ToolCallBlock, ToolGroupBlock } from './ToolCallBlock.tsx'
import { UserMessage } from './UserMessage.tsx'
import { WelcomeHeader } from './WelcomeHeader.tsx'

const StaticList = Static as unknown as (props: {
  readonly key?: string
  readonly items: readonly LogRow[]
  readonly children: (item: LogRow, index: number) => ReactElement
}) => ReactElement

export type MessageListProps = {
  readonly view: ShellView
  readonly columns: number
  readonly home?: string | undefined
  readonly now?: number | null | undefined
  readonly expanded?: boolean | undefined
}

export function SettledMessages({
  view,
  columns,
  home,
  now = null,
  expanded = false,
}: MessageListProps) {
  const lost = view.status.state === 'lost'
  const settledItems = columns >= 12
    ? view.settled
    : view.settled.filter((row) => row.kind !== 'banner')

  return (
    <StaticList key={`static:${view.page}`} items={settledItems}>
      {(row: LogRow, index: number) => (
        <LogRowItem
          key={row.key}
          row={row}
          view={view}
          columns={columns}
          home={home}
          spaced={needsSpacer(settledItems, index, expanded)}
          now={now}
          lost={lost}
          expanded={expanded}
        />
      )}
    </StaticList>
  )
}

export function LiveMessages({
  view,
  columns,
  home,
  now = null,
  expanded = false,
  maxRows,
}: MessageListProps & { readonly maxRows?: number | undefined }) {
  const lost = view.status.state === 'lost'
  const settledItems = columns >= 12
    ? view.settled
    : view.settled.filter((row) => row.kind !== 'banner')

  const { flags: liveSpacerFlags } = spacerWalk(
    view.rows,
    expanded,
    spacerEnd(settledItems, expanded),
  )

  const drawnIndices: number[] = []
  for (let i = 0; i < view.rows.length; i += 1) {
    const row = view.rows[i]
    if (row !== undefined && rowDrawn(row, expanded)) drawnIndices.push(i)
  }

  const visibleStart = maxRows !== undefined && maxRows > 0 && drawnIndices.length > maxRows
    ? (drawnIndices[drawnIndices.length - maxRows] ?? 0)
    : 0

  if (maxRows !== undefined && maxRows <= 0) return null

  return (
    <Box
      flexDirection="column"
      {...(maxRows !== undefined ? { maxHeight: maxRows, overflowY: 'hidden' as const } : {})}
    >
      {view.rows.slice(visibleStart).map((row, sliceIdx) => {
        const index = visibleStart + sliceIdx
        return (
          <LogRowItem
            key={row.key}
            row={row}
            view={view}
            columns={columns}
            home={home}
            spaced={liveSpacerFlags[index] === true}
            now={now}
            lost={lost}
            expanded={expanded}
          />
        )
      })}
    </Box>
  )
}

/**
 * Main conversation stream:
 * - Settled turns stay in Ink `<Static>` for native terminal scrollback & selection (I3).
 * - Live in-progress rows render inline below `<Static>` with clean 1-line block spacing.
 */
export function MessageList(props: MessageListProps) {
  return (
    <Box flexDirection="column">
      <SettledMessages {...props} />
      <LiveMessages {...props} />
    </Box>
  )
}

function LogRowItem({
  row,
  view,
  columns,
  home,
  spaced,
  now,
  lost,
  expanded,
}: {
  readonly row: LogRow
  readonly view: ShellView
  readonly columns: number
  readonly home?: string | undefined
  readonly spaced: boolean
  readonly now: number | null
  readonly lost: boolean
  readonly expanded: boolean
}): ReactElement {
  if (!rowDrawn(row, expanded)) {
    return <Box key={row.key} />
  }

  return (
    <Box flexDirection="column">
      {spaced ? <Text> </Text> : null}
      <RowBody
        row={row}
        view={view}
        columns={columns}
        home={home}
        now={now}
        lost={lost}
        expanded={expanded}
      />
    </Box>
  )
}

function RowBody({
  row,
  view,
  columns,
  home,
  now,
  lost,
  expanded,
}: {
  readonly row: LogRow
  readonly view: ShellView
  readonly columns: number
  readonly home?: string | undefined
  readonly now: number | null
  readonly lost: boolean
  readonly expanded: boolean
}) {
  const theme = useTheme()

  switch (row.kind) {
    case 'banner':
      return (
        <WelcomeHeader
          columns={columns}
          modelLabel={view.status.model}
          workspace={view.workspace}
          home={home}
          branch={branchLabelOf(view.gitState)}
        />
      )

    case 'user':
      return (
        <UserMessage
          text={row.text}
          columns={columns}
          images={row.images}
          skills={row.skills}
        />
      )

    case 'assistant':
      return <AssistantMessage text={row.text} columns={columns} />

    case 'thinking':
      return <ThinkingBlock row={row} columns={columns} expanded={expanded} now={now} lost={lost} />

    case 'tool':
      return <ToolCallBlock row={row} columns={columns} expanded={expanded} lost={lost} />

    case 'toolgroup':
      return <ToolGroupBlock names={row.names} />

    case 'round': {
      const summary = roundSummary(row.timing, view.turnDuration)
      if (summary === null) return null
      const wrapped = wrap(summary, Math.max(1, columns - 2))
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {wrapped.map((line, idx) => (
            <Text key={idx} color={theme.text.muted}>{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
      )
    }

    case 'output': {
      const lines = row.lines.filter((line) => line.trim() !== '')
      if (lines.length === 0) return null
      const contentWidth = Math.max(1, columns - 2)
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {lines.flatMap((line, idx) =>
            wrapColumn(line, contentWidth).map((part, partIdx) => (
              <Text key={`${idx}:${partIdx}`} color={theme.text.secondary}>{part === '' ? ' ' : part}</Text>
            )),
          )}
        </Box>
      )
    }

    case 'receipt': {
      const color = row.tone === 'warn'
        ? theme.semantic.warn
        : row.tone === 'info'
          ? theme.accent.brand
          : theme.text.muted
      const wrapped = wrap(row.text, Math.max(1, columns - 2))
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {wrapped.map((line, idx) => (
            <Text key={idx} color={color} bold={row.tone !== undefined}>{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
      )
    }
  }
}
