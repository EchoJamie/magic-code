import { diffLines, diffWordsWithSpace } from 'diff'

export type DiffSpan = {
  readonly text: string
  readonly emphasized: boolean
}

export type DiffLineKind = 'context' | 'add' | 'del' | 'hunk' | 'meta'

export type DiffLine = {
  readonly kind: DiffLineKind
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
  readonly spans: readonly DiffSpan[]
}

export type DiffModel = {
  readonly lines: readonly DiffLine[]
  readonly added: number
  readonly removed: number
}

const DEFAULT_CONTEXT = 3

function splitLinesPreservingBody(text: string): readonly string[] {
  if (text === '') return []
  const lines = text.split('\n')
  return lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
}

function wordSpansForPair(
  oldLine: string,
  newLine: string,
): { readonly oldSpans: readonly DiffSpan[]; readonly newSpans: readonly DiffSpan[] } {
  const parts = diffWordsWithSpace(oldLine, newLine)
  const oldSpans: DiffSpan[] = []
  const newSpans: DiffSpan[] = []

  for (const part of parts) {
    if (part.added) {
      newSpans.push({ text: part.value, emphasized: true })
    } else if (part.removed) {
      oldSpans.push({ text: part.value, emphasized: true })
    } else {
      oldSpans.push({ text: part.value, emphasized: false })
      newSpans.push({ text: part.value, emphasized: false })
    }
  }

  return { oldSpans, newSpans }
}

/**
 * Compute line + inline word-level diff between `oldText` and `newText`.
 * Line numbers are populated only when `startLine` is explicitly known.
 */
export function computeReplacementDiff(
  oldText: string,
  newText: string,
  options: { readonly contextLines?: number | undefined; readonly startLine?: number | undefined } = {},
): DiffModel {
  if (oldText === newText) return { lines: [], added: 0, removed: 0 }

  const contextLines = options.contextLines ?? DEFAULT_CONTEXT
  const baseLine = options.startLine ?? null
  const chunks = diffLines(oldText, newText)

  type RawEntry = {
    readonly kind: 'context' | 'add' | 'del'
    readonly text: string
    readonly oldLine: number | null
    readonly newLine: number | null
  }

  const raw: RawEntry[] = []
  let oldCursor = baseLine ?? 1
  let newCursor = baseLine ?? 1

  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx]
    if (chunk === undefined) continue
    const lines = splitLinesPreservingBody(chunk.value)

    if (chunk.added) {
      for (const line of lines) {
        raw.push({
          kind: 'add',
          text: line,
          oldLine: null,
          newLine: baseLine === null ? null : newCursor,
        })
        newCursor += 1
      }
      continue
    }

    if (chunk.removed) {
      for (const line of lines) {
        raw.push({
          kind: 'del',
          text: line,
          oldLine: baseLine === null ? null : oldCursor,
          newLine: null,
        })
        oldCursor += 1
      }
      continue
    }

    const isFirst = idx === 0
    const isLast = idx === chunks.length - 1
    const keepStart = isFirst ? Math.max(0, lines.length - contextLines) : 0
    const keepEnd = isLast ? Math.min(lines.length, contextLines) : lines.length

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      const inRange = (isFirst || isLast)
        ? i >= keepStart && i < keepEnd
        : i < contextLines || i >= lines.length - contextLines

      if (inRange) {
        raw.push({
          kind: 'context',
          text: line,
          oldLine: baseLine === null ? null : oldCursor,
          newLine: baseLine === null ? null : newCursor,
        })
      }
      oldCursor += 1
      newCursor += 1
    }
  }

  return buildDiffModel(raw)
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/m

export function hasUnifiedHunk(text: string): boolean {
  return HUNK_HEADER.test(text)
}

/**
 * Parse unified diff text (e.g. `git diff`) with real hunk line numbers and word emphasis.
 */
export function parseUnifiedDiff(rawText: string): DiffModel {
  if (rawText === '') return { lines: [], added: 0, removed: 0 }

  type RawEntry = {
    readonly kind: DiffLineKind
    readonly text: string
    readonly oldLine: number | null
    readonly newLine: number | null
  }

  const entries: RawEntry[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false

  for (const line of splitLinesPreservingBody(rawText)) {
    const hunkMatch = HUNK_HEADER.exec(line)
    if (hunkMatch !== null) {
      inHunk = true
      oldLine = Number.parseInt(hunkMatch[1] ?? '1', 10)
      newLine = Number.parseInt(hunkMatch[2] ?? '1', 10)
      entries.push({ kind: 'hunk', text: line, oldLine: null, newLine: null })
      continue
    }

    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('\\')) {
      entries.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
      continue
    }

    if (line.startsWith('+')) {
      entries.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: inHunk ? newLine : null })
      if (inHunk) newLine += 1
      continue
    }

    if (line.startsWith('-')) {
      entries.push({ kind: 'del', text: line.slice(1), oldLine: inHunk ? oldLine : null, newLine: null })
      if (inHunk) oldLine += 1
      continue
    }

    if (line.startsWith(' ')) {
      entries.push({
        kind: 'context',
        text: line.slice(1),
        oldLine: inHunk ? oldLine : null,
        newLine: inHunk ? newLine : null,
      })
      if (inHunk) {
        oldLine += 1
        newLine += 1
      }
      continue
    }

    entries.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
  }

  return buildDiffModel(entries)
}

function buildDiffModel(
  entries: readonly {
    readonly kind: DiffLineKind
    readonly text: string
    readonly oldLine: number | null
    readonly newLine: number | null
  }[],
): DiffModel {
  const out: DiffLine[] = []
  let added = 0
  let removed = 0
  let i = 0

  while (i < entries.length) {
    const current = entries[i]
    if (current === undefined) break

    if (current.kind === 'del') {
      const dels: typeof entries[number][] = []
      while (i < entries.length && entries[i]?.kind === 'del') {
        dels.push(entries[i]!)
        i += 1
      }
      const adds: typeof entries[number][] = []
      while (i < entries.length && entries[i]?.kind === 'add') {
        adds.push(entries[i]!)
        i += 1
      }

      const pairedCount = Math.min(dels.length, adds.length)
      const delSpansList: (readonly DiffSpan[])[] = dels.map((entry) => [{ text: entry.text, emphasized: false }])
      const addSpansList: (readonly DiffSpan[])[] = adds.map((entry) => [{ text: entry.text, emphasized: false }])

      for (let p = 0; p < pairedCount; p += 1) {
        const delItem = dels[p]!
        const addItem = adds[p]!
        const { oldSpans, newSpans } = wordSpansForPair(delItem.text, addItem.text)
        delSpansList[p] = oldSpans
        addSpansList[p] = newSpans
      }

      for (let d = 0; d < dels.length; d += 1) {
        const entry = dels[d]!
        removed += 1
        out.push({
          kind: 'del',
          oldLine: entry.oldLine,
          newLine: entry.newLine,
          text: entry.text,
          spans: delSpansList[d] ?? [{ text: entry.text, emphasized: false }],
        })
      }
      for (let a = 0; a < adds.length; a += 1) {
        const entry = adds[a]!
        added += 1
        out.push({
          kind: 'add',
          oldLine: entry.oldLine,
          newLine: entry.newLine,
          text: entry.text,
          spans: addSpansList[a] ?? [{ text: entry.text, emphasized: false }],
        })
      }
      continue
    }

    if (current.kind === 'add') added += 1
    out.push({
      kind: current.kind,
      oldLine: current.oldLine,
      newLine: current.newLine,
      text: current.text,
      spans: [{ text: current.text, emphasized: false }],
    })
    i += 1
  }

  return { lines: out, added, removed }
}
