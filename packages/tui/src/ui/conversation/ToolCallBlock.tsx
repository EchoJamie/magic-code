import { Box, Text } from 'ink'
import { charWidth, displayWidth, truncate } from '../../components/lines.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { looksLikeDiff } from '../../boards/conversation/diff.ts'
import { quietRowHidden, type LogRow } from '../../view.ts'
import { durationLabel, nonEmptyOutputOf } from './helpers.ts'
import { parseUnifiedDiff } from '@magic/content'
import { DiffView } from '../content/DiffView.tsx'

const KEY_ARGS: Readonly<Record<string, readonly string[]>> = {
  '咨询 Arcane': ['question'],
  exec: ['description', 'command', 'cmd'],
  read: ['path'],
  write: ['path'],
  edit: ['path'],
  grep: ['pattern', 'path'],
  glob: ['pattern', 'path'],
  ls: ['path'],
  plan: ['goal', 'action'],
  skill: ['name'],
  web_fetch: ['url'],
  web_search: ['query'],
  history_read: ['entry', 'before'],
  agent: ['action', 'name'],
  board: ['action'],
  background: ['action', 'id'],
  worktree: ['action', 'target', 'branch', 'repo'],
}

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

function extractKeyArgs(row: Extract<LogRow, { readonly kind: 'tool' }>): string {
  const args = row.args
  if (args === null) return row.argsText.trim()

  const keys = KEY_ARGS[row.name] ?? Object.keys(args).filter((k) => isScalar(args[k])).slice(0, 2)
  const picked = keys
    .map((key) => args[key])
    .filter((value): value is string | number | boolean => isScalar(value))
    .map((value) => (typeof value === 'string' ? (value.split('\n', 1)[0] ?? '').trim() : String(value)))
    .filter((value) => value !== '')

  return picked.join('  ')
}

const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function clipMiddle(text: string, maxWidth: number): string {
  const ellipsisWidth = charWidth('…')
  if (maxWidth <= ellipsisWidth + 2 || displayWidth(text) <= maxWidth) return text
  const chars = Array.from(GRAPHEMES.segment(text), (part) => part.segment)
  const budget = maxWidth - ellipsisWidth
  const tailBudget = Math.max(4, Math.floor(budget * 0.45))
  const headBudget = Math.max(4, budget - tailBudget)

  let head = ''
  let headW = 0
  for (const ch of chars) {
    const w = charWidth(ch)
    if (headW + w > headBudget) break
    head += ch
    headW += w
  }

  let tail = ''
  let tailW = 0
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!
    const w = charWidth(ch)
    if (tailW + w > tailBudget) break
    tail = ch + tail
    tailW += w
  }

  return `${head}…${tail}`
}

function summarizeToolResult(row: Extract<LogRow, { readonly kind: 'tool' }>, maxWidth: number, expanded: boolean): string {
  if (row.state === 'rejected') return nonEmptyOutputOf(row.output)[0] ?? 'Rejected'
  if (row.state === 'unexecuted') return nonEmptyOutputOf(row.output)[0] ?? 'Not executed'
  if (row.state === 'interrupted') return 'Stopped — result unconfirmed'
  if (row.state === 'failed') {
    const raw = nonEmptyOutputOf(row.output)[0] ?? 'Failed'
    return expanded ? raw : clipMiddle(raw, maxWidth)
  }

  const lines = nonEmptyOutputOf(row.output)
  const timing = row.elapsedMs !== null ? ` (${durationLabel(row.elapsedMs)})` : ''
  const tailLine = lines[lines.length - 1]?.trim() ?? ''
  if (/^\[已转后台\s.*\]$/.test(tailLine)) return `${tailLine}${timing}`
  if (row.bulk === true) {
    return lines.length === 0 ? `Large output${timing}` : `${lines.length} lines${timing}`
  }
  if (lines.length === 0) return `Done${timing}`
  if (row.name !== 'edit' && looksLikeDiff(lines)) {
    const parsed = parseUnifiedDiff(lines.join('\n'))
    return `+${parsed.added} −${parsed.removed}${timing}`
  }
  if (row.name === 'read' || row.name === 'skill') return `${lines.length} lines${timing}`
  if (row.name === 'ls' || row.name === 'grep' || row.name === 'glob') {
    const last = lines[lines.length - 1] ?? ''
    if (/^\[[^\]]*\]$/.test(last.trim())) return `${last}${timing}`
    return `${lines.length} items${timing}`
  }
  return `${lines[lines.length - 1]}${timing}`
}

export type ToolCallBlockProps = {
  readonly row: Extract<LogRow, { readonly kind: 'tool' }>
  readonly columns: number
  readonly expanded?: boolean | undefined
  readonly lost?: boolean | undefined
}

/**
 * Compact parent-child tool block (`● Tool(arg)` + `  ⎿  summary / Diff`).
 * Keeps running tools static (I5 single animation source lives in `ActivityBar`).
 */
export function ToolCallBlock({ row, columns, expanded = false, lost = false }: ToolCallBlockProps) {
  const theme = useTheme()

  if (quietRowHidden(row) && !expanded) return null

  const running = row.state === 'running'
  const dotColor = running
    ? theme.accent.brand
    : row.state === 'ok'
      ? theme.semantic.ok
      : row.state === 'failed' || row.state === 'rejected'
        ? theme.semantic.danger
        : theme.semantic.warn

  const argText = extractKeyArgs(row)
  const maxArgLen = Math.max(10, columns - 10 - displayWidth(row.name))
  const flatArg = argText.replace(/\s+/g, ' ')
  const displayArg = displayWidth(flatArg) > maxArgLen ? truncate(flatArg, maxArgLen) : argText

  const editOld = row.name === 'edit' && row.state === 'ok' && typeof row.args?.['old'] === 'string' ? row.args['old'] : null
  const editNew = row.name === 'edit' && row.state === 'ok' && typeof row.args?.['new'] === 'string' ? row.args['new'] : null
  const outputLines = nonEmptyOutputOf(row.output)
  const hasUnifiedDiff = outputLines.length > 0 && looksLikeDiff(outputLines)

  const summary = running
    ? (lost ? 'Status unknown' : 'Running…')
    : summarizeToolResult(row, Math.max(16, columns - 9), expanded)

  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Box flexDirection="row">
        <Text color={dotColor} bold>{`${SYMBOLS.dot} `}</Text>
        <Text color={theme.text.primary} bold>{row.name}</Text>
        {displayArg !== '' ? (
          <Text color={theme.text.secondary} wrap="truncate-end">{`(${displayArg})`}</Text>
        ) : null}
      </Box>

      {editOld !== null && editNew !== null ? (
        <Box flexDirection="column">
          <Box flexDirection="row" paddingLeft={2}>
            <Text color={theme.text.subtle}>{`${SYMBOLS.tree}  `}</Text>
            <Text color={theme.text.muted}>{row.elapsedMs !== null ? `Edited (${durationLabel(row.elapsedMs)})` : 'Edited'}</Text>
          </Box>
          <DiffView oldText={editOld} newText={editNew} maxLines={expanded ? 0 : 16} indent={4} showSummary columns={columns - 2} />
        </Box>
      ) : expanded && hasUnifiedDiff ? (
        <Box flexDirection="column">
          <Box flexDirection="row" paddingLeft={2}>
            <Text color={theme.text.subtle}>{`${SYMBOLS.tree}  `}</Text>
            <Text color={theme.text.muted}>{summary}</Text>
          </Box>
          <DiffView unified={outputLines.join('\n')} maxLines={0} indent={4} columns={columns - 2} />
        </Box>
      ) : (
        <Box flexDirection="column">
          <Box flexDirection="row" paddingLeft={2}>
            <Text color={theme.text.subtle}>{`${SYMBOLS.tree}  `}</Text>
            <Text color={row.state === 'failed' || row.state === 'rejected' ? theme.semantic.danger : theme.text.muted} wrap="truncate-end">
              {summary}
            </Text>
          </Box>
          {expanded && outputLines.length > 0 ? (
            <Box flexDirection="column" paddingLeft={5}>
              {outputLines.map((line, idx) => (
                <Text key={idx} color={theme.text.secondary}>{line}</Text>
              ))}
            </Box>
          ) : null}
        </Box>
      )}
    </Box>
  )
}

export type ToolGroupBlockProps = {
  readonly names: readonly string[]
}

/** Compact summary line for collapsed consecutive read-only tool calls. */
export function ToolGroupBlock({ names }: ToolGroupBlockProps) {
  const theme = useTheme()
  if (names.length === 0) return null

  const unique = [...new Set(names)]
  const headline = unique.length === 1
    ? `${unique[0]} x${names.length}`
    : `${names.length} tool calls  (${names.join(', ')})`

  return (
    <Box flexDirection="row" paddingLeft={2}>
      <Text color={theme.semantic.ok}>{`${SYMBOLS.dot} `}</Text>
      <Text color={theme.text.secondary} wrap="truncate-end">{headline}</Text>
    </Box>
  )
}
