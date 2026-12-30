import { sanitizeForDisplay } from '@magic/protocol'
import { Box, Text, renderToString } from 'ink'
import type { ScreenLayout, ScreenState } from '../../boards/conversation/transcript.ts'
import { displayWidth, inkWidthBudget, truncate } from '../../components/lines.ts'
import { rowLines, type LogLine } from '../../components/log.ts'
import { ThemeProvider, useTheme } from '../../theme/context.tsx'
import { resolveTheme, type ThemeMode, type ThemePreset } from '../../theme/tokens.ts'
import type { Picker } from '../../view.ts'
import { Badge } from '../primitives/Badge.tsx'
import { Divider } from '../primitives/Divider.tsx'
import { KeyHints, type KeyHintItem } from '../primitives/KeyHints.tsx'

export type TranscriptScreenProps = {
  readonly title?: string | undefined
  readonly layout: ScreenLayout
  readonly state: ScreenState
  readonly hits: readonly number[]
  readonly columns: number
  readonly bodyHeight?: number | undefined
  readonly footerNote?: string | undefined
}

const TRANSCRIPT_HINTS: readonly KeyHintItem[] = [
  { key: '/', label: 'search' },
  { key: 'n/N', label: 'match' },
  { key: '[ ]', label: 'turn' },
  { key: '{ }', label: 'image' },
  { key: 'v', label: '$EDITOR' },
  { key: 'q/Esc', label: 'back' },
]

const SEARCH_HINTS: readonly KeyHintItem[] = [
  { key: 'Enter', label: 'jump' },
  { key: 'Esc', label: 'cancel' },
]

const INLINE_READER_HINTS: readonly KeyHintItem[] = [
  { key: '↑↓/PgUp/PgDn', label: 'scroll' },
  { key: '←', label: 'back' },
  { key: 'Esc', label: 'close' },
]

function renderLineSegments(
  line: LogLine,
  columns: number,
  lit: boolean,
  userSurface: string | undefined,
  colorEnabled: boolean,
) {
  if (line.segments.length === 0) {
    const bg = !lit && line.background !== undefined && colorEnabled ? userSurface : undefined
    return (
      <Box width={columns} backgroundColor={bg}>
        <Text inverse={lit}>{' '}</Text>
      </Box>
    )
  }

  const plainParts = line.segments.map((piece) => piece.text)
  const textWidth = plainParts.reduce((acc, part) => acc + displayWidth(part), 0)
  const pad = line.background !== undefined ? Math.max(0, columns - textWidth) : 0
  const bg = !lit && line.background !== undefined && colorEnabled ? userSurface : undefined
  const boxWidth = inkWidthBudget(columns, ...plainParts)

  return (
    <Box width={boxWidth} backgroundColor={bg}>
      <Text inverse={lit} wrap="truncate-end">
        {line.segments.map((piece, idx) => (
          <Text
            key={idx}
            color={colorEnabled ? piece.color : undefined}
            bold={piece.bold}
          >
            {piece.text}
          </Text>
        ))}
        {pad > 0 ? ' '.repeat(pad) : ''}
      </Text>
    </Box>
  )
}

/**
 * Full-screen Alt-Screen transcript reader UI (`Ctrl+O`, Scenario 7):
 * reuses Theme tokens, borderless hairlines, inverted search/material highlights,
 * and Flexbox `<KeyHints>` with zero `·` joining or ASCII borders.
 */
export function TranscriptScreen({
  title,
  layout,
  state,
  hits,
  columns,
  bodyHeight,
  footerNote,
}: TranscriptScreenProps) {
  const theme = useTheme()
  const safeCols = Math.max(10, columns)
  const innerWidth = Math.max(4, safeCols - 2)
  const visibleHeight = Math.max(1, bodyHeight ?? layout.height)
  const total = layout.lines.length
  const visibleRows = layout.lines.slice(state.top, state.top + visibleHeight)

  const rangeLabel = total === 0
    ? 'empty'
    : `lines ${state.top + 1}-${Math.min(total, state.top + visibleHeight)} / ${total}`

  const pickedSpot = state.picked === null
    ? undefined
    : layout.materials.find((one) => one.line === state.picked)

  const headerTitle = title !== undefined && title !== ''
    ? `Transcript  ${truncate(sanitizeForDisplay(title).replace(/\s+/g, ' '), Math.max(4, innerWidth - displayWidth(rangeLabel) - 14))}`
    : 'Transcript'

  return (
    <Box flexDirection="column" width={safeCols}>
      <Box flexDirection="row" justifyContent="space-between" paddingX={1} width={inkWidthBudget(safeCols, headerTitle, rangeLabel)}>
        <Text bold color={theme.text.primary} wrap="truncate-end">
          {headerTitle}
        </Text>
        <Box flexShrink={0}>
          <Text color={theme.text.muted}>{rangeLabel}</Text>
        </Box>
      </Box>

      <Divider width={safeCols} />

      <Box flexDirection="column" width={safeCols}>
        {total === 0 ? (
          <Box paddingX={1}>
            <Text color={theme.text.muted}>No transcript entries yet</Text>
          </Box>
        ) : (
          visibleRows.map((line, offset) => {
            const rowIndex = state.top + offset
            const lit = (state.term !== '' && hits.includes(rowIndex)) || state.picked === rowIndex
            return (
              <Box key={`${line.key}:${rowIndex}`} width={safeCols}>
                {renderLineSegments(line, safeCols, lit, theme.surface.user, theme.colorEnabled)}
              </Box>
            )
          })
        )}
      </Box>

      <Divider width={safeCols} />

      <Box flexDirection="row" justifyContent="space-between" paddingX={1} gap={2}>
        {state.asking !== null ? (
          <>
            <Box flexDirection="row" gap={1} flexGrow={1}>
              <Text color={theme.accent.brand} bold>/</Text>
              <Text color={theme.text.primary}>{`${state.asking}▏`}</Text>
            </Box>
            <KeyHints items={SEARCH_HINTS} />
          </>
        ) : pickedSpot !== undefined ? (
          <>
            <Box flexDirection="row" gap={1} flexGrow={1}>
              <Badge label={pickedSpot.image.marker} tone="ref" />
              <Text color={theme.text.primary} wrap="truncate-end">{pickedSpot.image.name}</Text>
            </Box>
            <KeyHints
              items={[
                { key: 'Enter', label: '加入本次输入' },
                { key: 'e', label: '导出原图' },
                { key: '{ }', label: 'image' },
                { key: 'Esc', label: 'back' },
              ]}
            />
          </>
        ) : state.note !== null ? (
          <Text color={theme.semantic.warn} wrap="truncate-end">{state.note}</Text>
        ) : (
          <>
            <Box flexDirection="row" gap={1} flexShrink={1}>
              {state.term !== '' ? (
                <Badge
                  label={`/${state.term} ${hits.length === 0 ? 0 : state.at + 1}/${hits.length}`}
                  tone={hits.length > 0 ? 'brand' : 'warn'}
                />
              ) : null}
              <KeyHints items={TRANSCRIPT_HINTS} maxWidth={innerWidth} />
            </Box>
          </>
        )}
      </Box>

      {footerNote !== undefined && footerNote !== '' ? (
        <Box paddingX={1}>
          <Text color={theme.semantic.warn} wrap="truncate-end">{footerNote}</Text>
        </Box>
      ) : null}
    </Box>
  )
}

/** Render `<TranscriptScreen />` to an ANSI string using the resolved theme tokens. */
export function renderTranscriptScreenAnsi(
  props: TranscriptScreenProps & {
    readonly themeMode?: ThemeMode | undefined
    readonly themePreset?: ThemePreset | undefined
  },
): string {
  const { themeMode = 'dark', themePreset = 'crisp-obsidian', ...screenProps } = props
  const theme = resolveTheme({ mode: themeMode, preset: themePreset })
  return renderToString(
    <ThemeProvider theme={theme}>
      <TranscriptScreen {...screenProps} />
    </ThemeProvider>,
    { columns: screenProps.columns },
  )
}

type InlineReaderData = NonNullable<Picker['reader']>

/** Exact line budget calculation for inline record reader overlays (`session-history`, `collaboration-records`). */
export function inlineReaderLayout(
  reader: InlineReaderData,
  columns: number,
  rows: number,
) {
  const safeCols = Math.max(10, columns)
  const lines = reader.rows.flatMap((row, index) =>
    rowLines(row, { columns: Math.max(4, safeCols - 2), expanded: true, spaced: index > 0 }),
  )
  const budget = Math.max(1, Math.floor(Number.isFinite(rows) ? rows / 2 : 12) - 2)
  const maxTop = Math.max(0, lines.length - budget)
  const top = Math.min(maxTop, Math.max(0, reader.top))
  const visibleLines = lines.slice(top, top + budget)
  return {
    lines: visibleLines,
    top,
    maxTop,
    total: lines.length,
    height: Math.max(1, visibleLines.length) + 2,
  }
}

export function inlineReaderHeightOf(
  reader: InlineReaderData,
  columns: number,
  rows: number,
): number {
  return inlineReaderLayout(reader, columns, rows).height
}

/**
 * Themed inline reader used inside `<OverlayHost />` for archived session previews and
 * collaboration constraint records (`session-history` / `collaboration-records`).
 */
export function InlineTranscriptReader({
  reader,
  columns,
  rows,
}: {
  readonly reader: InlineReaderData
  readonly columns: number
  readonly rows: number
}) {
  const theme = useTheme()
  const safeCols = Math.max(10, columns)
  const innerWidth = Math.max(4, safeCols - 2)
  const layout = inlineReaderLayout(reader, safeCols, rows)
  const range = layout.total === 0
    ? '0 / 0'
    : `${layout.top + 1}–${Math.min(layout.total, layout.top + layout.lines.length)} / ${layout.total}`

  const inlineTitle = truncate(
    sanitizeForDisplay(reader.title).replace(/\s+/g, ' '),
    Math.max(4, innerWidth - displayWidth(range) - 2),
  )

  return (
    <Box flexDirection="column" width={safeCols} paddingX={1}>
      <Box flexDirection="row" justifyContent="space-between" width={inkWidthBudget(innerWidth, inlineTitle, range)}>
        <Text color={theme.text.primary} bold wrap="truncate-end">
          {inlineTitle}
        </Text>
        <Box flexShrink={0}>
          <Text color={theme.text.muted}>{range}</Text>
        </Box>
      </Box>

      {layout.lines.length === 0 ? (
        <Text color={theme.text.muted}>暂无记录</Text>
      ) : (
        layout.lines.map((line, index) => (
          <Text key={`${line.key}:${layout.top + index}`} wrap="truncate-end">
            {line.segments.length === 0
              ? ' '
              : line.segments.map((segment, at) => (
                  <Text
                    key={at}
                    color={theme.colorEnabled ? segment.color : undefined}
                    bold={segment.bold}
                  >
                    {segment.text}
                  </Text>
                ))}
          </Text>
        ))
      )}

      <KeyHints items={INLINE_READER_HINTS} maxWidth={innerWidth} />
    </Box>
  )
}
