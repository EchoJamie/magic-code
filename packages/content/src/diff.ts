import { diffLines, diffWordsWithSpace, formatPatch, OMIT_HEADERS, parsePatch, structuredPatch } from 'diff'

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

/** 只记录最终改动的行，笔记端口以被替换的片段及其起始行提供内容。 */
export function editPatch(before: string, after: string, startLine = 1): string {
  const patch = structuredPatch('', '', before, after, undefined, undefined, { context: 0 })
  for (const hunk of patch.hunks) {
    hunk.oldStart += startLine - 1
    hunk.newStart += startLine - 1
  }
  return patch.hunks.length ? formatPatch(patch, OMIT_HEADERS) : ''
}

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

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/m

export function hasUnifiedHunk(text: string): boolean {
  return HUNK_HEADER.test(text)
}

function fileHeader(line: Omit<DiffLine, 'spans'>, i: number, rows: Omit<DiffLine, 'spans'>[]) {
  return line.kind === 'meta' && line.text.startsWith('--- ') && rows[i + 1]?.text.startsWith('+++ ')
}

/** 从文件头开始切片，跳过命令回执。裸 hunk 保留为无路径的变更。 */
export function parseUnifiedFiles(text: string) {
  const entries = unifiedEntries(text)
  const git = /^diff --git /m.test(text)
  const starts: number[] = []
  entries.forEach((line, i) => {
    if (git ? line.kind === 'meta' && line.text.startsWith('diff --git ') : fileHeader(line, i, entries)) starts.push(i)
  })
  if (!starts.length) starts.push(0)
  return starts.map((start, i) => {
    const file = entries.slice(start, starts[i + 1])
    // 仅用 diff 解码文件头中的 Git 转义路径，正文允许含未写完的 hunk。
    const index = file.findIndex(fileHeader)
    const info = index >= 0 ? parsePatch(file[index]!.text + '\n' + file[index + 1]!.text)[0] : undefined
    const path = info?.newFileName === '/dev/null' ? info.oldFileName?.replace(/^a\//, '') : info?.newFileName?.replace(/^b\//, '')
    return { path, model: buildDiffModel(file) }
  })
}

export function parseUnifiedDiff(text: string): DiffModel {
  return buildDiffModel(unifiedEntries(text))
}

function unifiedEntries(text: string) {
  const entries: Omit<DiffLine, 'spans'>[] = []
  let oldLine = 0, newLine = 0, oldEnd = 0, newEnd = 0
  for (const line of splitLinesPreservingBody(text)) {
    const header = HUNK_HEADER.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[3])
      oldEnd = oldLine + Number(header[2] ?? 1)
      newEnd = newLine + Number(header[4] ?? 1)
      entries.push({ kind: 'hunk', text: line, oldLine: null, newLine: null })
      continue
    }

    // hunk 范围内的 --- 与 +++ 是代码行，消耗完两侧行数后才可能是文件头。
    const inHunk = oldLine < oldEnd || newLine < newEnd
    const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line[0] === ' ' ? 'context' : 'meta'
    if (kind === 'meta' || (!inHunk && (line.startsWith('+++') || line.startsWith('---')))) {
      entries.push({ kind: 'meta', text: line, oldLine: null, newLine: null })
    } else {
      entries.push({
        kind, text: line.slice(1),
        oldLine: inHunk && kind !== 'add' ? oldLine++ : null,
        newLine: inHunk && kind !== 'del' ? newLine++ : null,
      })
    }
  }
  return entries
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
