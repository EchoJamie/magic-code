import { Box, Text, measureElement, useCursor } from 'ink'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import stringWidth from 'string-width'
import wrapAnsi from 'wrap-ansi'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { expandTabs } from '../../components/lines.ts'
import type { DraftRef } from '../../components/inline.ts'
import { Badge } from '../primitives/Badge.tsx'

export type ComposerTone = 'idle' | 'working' | 'waiting' | 'retrying'

export const PLACEHOLDER_LOST = 'Offline — connection unavailable'

export function placeholderOf(tone: ComposerTone): string {
  switch (tone) {
    case 'idle':
      return 'Type a message or / for commands…'
    case 'working':
    case 'waiting':
    case 'retrying':
      return ''
  }
}

const PAD = 1
const PROMPT = `${SYMBOLS.cursor} `
const INDENT = '  '
const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function contentWidthOf(columns: number): number {
  return Math.max(1, columns - 2 * PAD)
}

function wrapVisual(text: string, width: number): readonly string[] {
  return wrapAnsi(text, width, { trim: false, hard: true }).split('\n')
}

function widthOf(text: string): number {
  return stringWidth(text)
}

export function inkWidth(text: string): number {
  return widthOf(text)
}

/**
 * Truncate text to `width` using `string-width` (same ruler as Ink & `wrap-ansi`).
 */
export function clip(text: string, width: number): string {
  if (width <= 0) return ''
  const flat = text.replace(/\s+/g, ' ')
  if (widthOf(flat) <= width) return flat

  let kept = ''
  let used = 0
  for (const piece of GRAPHEMES.segment(flat)) {
    const size = widthOf(piece.segment)
    if (used + size > width - 1) break
    kept += piece.segment
    used += size
  }

  return `${kept}…`
}

type ComposerRow = {
  readonly prefix: string
  readonly text: string
  readonly notice: boolean
  readonly hint?: string
  readonly spans?: readonly { readonly start: number; readonly end: number }[]
}

export type ComposerLayout = {
  readonly rows: readonly ComposerRow[]
  readonly caretRow: number | null
  readonly caretCol: number
}

/**
 * Pure visual-line layout & true-cursor coordinate calculator (Section 6.3).
 * Uses `expandTabs` + `.normalize()` + `wrap-ansi` + `string-width` so CJK IME,
 * ZWJ emojis, Tabs, and wrapped multiline drafts align identically with Ink.
 */
export function composerLayout(
  draft: string,
  caret: number | null,
  columns: number,
  maxLines: number = Number.POSITIVE_INFINITY,
  refs: readonly { readonly start: number; readonly end: number }[] = [],
  hint?: string | undefined,
): ComposerLayout {
  const width = contentWidthOf(columns)
  const rows: ComposerRow[] = []
  let caretRow: number | null = null
  let caretCol = 0

  if (draft === '') {
    rows.push({ prefix: PROMPT, text: '', notice: false })
    if (caret !== null) {
      caretRow = 0
      caretCol = widthOf(PROMPT)
    }
  } else {
    const at = caret === null ? -1 : Math.max(0, Math.min(caret, draft.length))
    const before = at === -1 ? '' : draft.slice(0, at)
    const caretLine = before === '' ? 0 : before.split('\n').length - 1
    const caretInLine = caretLine === 0 ? before.length : before.length - (before.lastIndexOf('\n') + 1)
    let lineStart = 0

    draft.split('\n').forEach((line, index) => {
      const prefix = index === 0 ? PROMPT : INDENT
      const source = prefix + line
      const wrapped = wrapVisual(source, width)
      const spans = refSpansOf(source, wrapped, refs, lineStart, prefix.length)

      if (index === caretLine) {
        const offset = widthOf(expandTabs((prefix + line.slice(0, caretInLine)).normalize(), 0, widthOf))
        let used = 0
        wrapped.forEach((row, rowAt) => {
          const size = widthOf(row)
          if (caretRow === null && offset <= used + size) {
            caretRow = rows.length + rowAt
            caretCol = offset - used
          }
          used += size
        })

        if (caretRow === null && wrapped.length > 0) {
          caretRow = rows.length + wrapped.length - 1
          caretCol = widthOf(wrapped[wrapped.length - 1] ?? '')
        }
      }

      wrapped.forEach((row, rowAt) => {
        const onRow = spans[rowAt]
        rows.push(
          rowAt === 0
            ? {
                prefix,
                text: row.slice(prefix.length),
                notice: false,
                spans: onRow?.map((span) => ({
                  start: span.start - prefix.length,
                  end: span.end - prefix.length,
                })),
              }
            : { prefix: '', text: row, notice: false, spans: onRow },
        )
      })

      lineStart += line.length + 1
    })
  }

  if (hint !== undefined && rows.length > 0) {
    const last = rows[rows.length - 1]
    if (last !== undefined) {
      const displayHint = last.text === '' || last.text.endsWith(' ') ? hint : ` ${hint}`
      rows[rows.length - 1] = { ...last, hint: displayHint }
    }
  }

  const total = rows.length
  const budget = Math.max(1, Math.floor(maxLines))
  let start = 0
  let count = total
  let notices = true

  if (total > budget) {
    count = 0
    for (let size = Math.min(total, budget); size >= 1; size -= 1) {
      const from = Math.min(Math.max((caretRow ?? total - 1) - size + 1, 0), total - size)
      const used = size + (from > 0 ? 1 : 0) + (from + size < total ? 1 : 0)

      if (used <= budget) {
        start = from
        count = size
        break
      }
    }

    if (count === 0) {
      start = Math.min(Math.max(caretRow ?? total - 1, 0), total - 1)
      count = 1
      notices = false
    }
  }

  const shown = rows.slice(start, start + count)
  const foldedAbove = start
  const foldedBelow = total - (start + count)

  return {
    rows: [
      ...(notices && foldedAbove > 0
        ? [{ prefix: '', text: `… +${foldedAbove} lines above`, notice: true }]
        : []),
      ...shown,
      ...(notices && foldedBelow > 0
        ? [{ prefix: '', text: `… +${foldedBelow} lines below`, notice: true }]
        : []),
    ],
    caretRow: caretRow === null ? null : caretRow - start + (notices && foldedAbove > 0 ? 1 : 0),
    caretCol,
  }
}

export function draftHeight(
  draft: string,
  caret: number | null,
  columns: number,
  maxLines: number = Number.POSITIVE_INFINITY,
  hint?: string,
): number {
  return composerLayout(draft, caret, columns, maxLines, [], hint).rows.length
}

function refSpansOf(
  source: string,
  wrapped: readonly string[],
  refs: readonly { readonly start: number; readonly end: number }[],
  lineStart: number,
  headLength: number,
): readonly (readonly { readonly start: number; readonly end: number }[] | undefined)[] {
  const none = (): readonly undefined[] => wrapped.map(() => undefined)
  if (refs.length === 0) return none()

  const body = source.normalize()
  const normalizedAt = (at: number): number => source.slice(0, at).normalize().length

  const spans: { readonly start: number; readonly end: number }[] = []
  for (const ref of refs) {
    const start = headLength + ref.start - lineStart
    const end = headLength + ref.end - lineStart
    if (end <= headLength || start >= source.length) continue

    const from = normalizedAt(Math.max(headLength, Math.min(start, source.length)))
    const to = normalizedAt(Math.max(headLength, Math.min(end, source.length)))
    if (to > from) spans.push({ start: from, end: to })
  }

  if (spans.length === 0) return none()

  const rows: (readonly { readonly start: number; readonly end: number }[] | undefined)[] = []
  let cursor = 0

  for (const row of wrapped) {
    const at = body.indexOf(row, cursor)
    if (at < 0) return none()

    const hits = spans
      .map((span) => ({
        start: Math.max(span.start, at) - at,
        end: Math.min(span.end, at + row.length) - at,
      }))
      .filter((span) => span.end > span.start && span.start >= 0 && span.end <= row.length)

    rows.push(hits.length === 0 ? undefined : hits)
    cursor = at + row.length
  }

  return rows
}

export function stepLeft(text: string, at: number): number {
  const stop = Math.max(0, Math.min(at, text.length))
  let previous = 0
  for (const piece of GRAPHEMES.segment(text.slice(0, stop))) {
    const end = piece.index + piece.segment.length
    if (end >= stop) break
    previous = end
  }
  return previous
}

export function stepRight(text: string, at: number): number {
  const from = Math.max(0, Math.min(at, text.length))
  for (const piece of GRAPHEMES.segment(text.slice(from))) return from + piece.segment.length
  return from
}

export function leftSpan(text: string, at: number): readonly [number, number] {
  return [stepLeft(text, at), Math.max(0, Math.min(at, text.length))]
}

export function rightSpan(text: string, at: number): readonly [number, number] {
  const from = Math.max(0, Math.min(at, text.length))
  return [from, stepRight(text, from)]
}

export function lineSpan(text: string, at: number): readonly [number, number] {
  const stop = Math.max(0, Math.min(at, text.length))
  const next = text.indexOf('\n', stop)
  return [text.lastIndexOf('\n', stop - 1) + 1, next === -1 ? text.length : next]
}

export type TextEditorProps = {
  readonly draft: string
  readonly caret: number | null
  readonly refs?: readonly (DraftRef | { readonly start: number; readonly end: number })[] | undefined
  readonly hint?: string | undefined
  readonly tone: ComposerTone
  readonly maxLines?: number | undefined
  readonly columns: number
  readonly placeholder?: string | undefined
}

type Anchor = { readonly x: number; readonly y: number }

type ImageDraftRef = Extract<DraftRef, { readonly kind: 'image' }>

function isImageRef(ref: unknown): ref is ImageDraftRef {
  return typeof ref === 'object' && ref !== null && 'kind' in ref && (ref as { readonly kind?: unknown }).kind === 'image'
}

/**
 * Multi-line IME-safe text editor with true terminal cursor positioning and ref highlighting.
 */
export function TextEditor({
  draft,
  caret,
  refs = [],
  tone,
  maxLines = Number.POSITIVE_INFINITY,
  columns,
  placeholder,
  hint,
}: TextEditorProps): ReactElement {
  const theme = useTheme()
  const promptColor = tone === 'idle' ? theme.accent.brand : theme.text.muted
  const box = useRef(null)
  const { setCursorPosition } = useCursor()
  const [anchor, setAnchor] = useState<Anchor | null>(null)

  useEffect(() => {
    const found = measureElement(box.current as never)
    setAnchor((previous) =>
      previous !== null && previous.x === found.x && previous.y === found.y
        ? previous
        : { x: found.x, y: found.y },
    )
  })

  const layout = composerLayout(draft, caret, columns, maxLines, refs, hint)
  const spot = caret === null || layout.caretRow === null || anchor === null
    ? undefined
    : { x: anchor.x + PAD + layout.caretCol, y: anchor.y + layout.caretRow }
  setCursorPosition(spot)

  const imageRefs: readonly ImageDraftRef[] = refs.filter(isImageRef)

  return (
    <Box flexDirection="column">
      {imageRefs.length > 0 ? (
        <Box flexDirection="row" gap={1} paddingX={PAD} flexWrap="wrap">
          {imageRefs.map((img) => (
            <Badge
              key={`${img.marker}:${img.start}`}
              label={img.label ? `${img.marker} ${img.label}` : img.marker}
              tone="brand"
            />
          ))}
        </Box>
      ) : null}
      <Box ref={box} paddingX={PAD} flexDirection="column">
        {layout.rows.map((row, at) => {
          if (row.notice) {
            return (
              <Text key={`n:${at}`} color={theme.text.muted}>
                {row.text}
              </Text>
            )
          }

          return (
            <Text key={`d:${at}`}>
              {row.prefix === '' ? null : (
                <Text color={promptColor} bold={tone === 'idle'}>
                  {row.prefix}
                </Text>
              )}
              {row.text === '' ? (
                <Text color={draft === '' && at === 0 ? theme.text.subtle : theme.text.primary}>
                  {draft === '' && at === 0 ? (placeholder ?? placeholderOf(tone)) : ' '}
                </Text>
              ) : (
                <RefText text={row.text} spans={row.spans} />
              )}
              {row.hint !== undefined ? (
                <Text color={theme.text.muted}>{row.hint}</Text>
              ) : null}
            </Text>
          )
        })}
      </Box>
    </Box>
  )
}

function RefText({
  text,
  spans,
}: {
  readonly text: string
  readonly spans?: readonly { readonly start: number; readonly end: number }[] | undefined
}) {
  const theme = useTheme()
  if (spans === undefined || spans.length === 0) {
    return <Text color={theme.text.primary}>{text}</Text>
  }

  const pieces: ReactElement[] = []
  let cursor = 0
  spans.forEach((span, index) => {
    if (span.start > cursor) {
      pieces.push(
        <Text key={`p:${index}`} color={theme.text.primary}>
          {text.slice(cursor, span.start)}
        </Text>,
      )
    }
    pieces.push(
      <Text key={`r:${index}`} color={theme.accent.ref}>
        {text.slice(span.start, span.end)}
      </Text>,
    )
    cursor = span.end
  })
  if (cursor < text.length) {
    pieces.push(
      <Text key="tail" color={theme.text.primary}>
        {text.slice(cursor)}
      </Text>,
    )
  }

  return <>{pieces}</>
}
