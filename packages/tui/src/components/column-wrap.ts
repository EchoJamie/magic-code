import { displayWidth, expandTabs, tabWidth, wrap } from './lines.ts'

const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' })

/** Matches CSI (including SGR), OSC (BEL or ST terminated), and 2-byte ESC sequences. */
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g

const SGR_RESET = '\u001b[0m'

type AnsiState = {
  sgr: string[]
  linkOpen: string
  linkClose: string
}

function graphemeWidth(char: string): number {
  if (char.length === 1) {
    const code = char.charCodeAt(0)
    if (code >= 0x20 && code <= 0x7e) return 1
  }
  return displayWidth(char)
}

function updateAnsiState(state: AnsiState, seq: string): void {
  if (seq.startsWith('\u001b[') && seq.endsWith('m')) {
    const params = seq.slice(2, -1)
    if (params === '' || params === '0') {
      state.sgr = []
      return
    }
    const parts = params.split(';')
    if (parts.every((part) => part === '' || part === '0')) {
      state.sgr = []
      return
    }
    if (parts[0] === '' || parts[0] === '0') {
      state.sgr = [seq]
      return
    }
    state.sgr.push(seq)
    return
  }

  if (seq.startsWith('\u001b]8;')) {
    const terminator = seq.endsWith('\u001b\\') ? '\u001b\\' : '\u0007'
    const body = seq.slice(4, seq.length - terminator.length)
    const sep = body.indexOf(';')
    const url = sep >= 0 ? body.slice(sep + 1) : ''
    if (url === '') {
      state.linkOpen = ''
      state.linkClose = ''
    } else {
      state.linkOpen = seq
      state.linkClose = `\u001b]8;;${terminator}`
    }
  }
}

function ansiClose(state: AnsiState): string {
  return `${state.linkClose}${state.sgr.length > 0 ? SGR_RESET : ''}`
}

function ansiReopen(state: AnsiState): string {
  return `${state.sgr.join('')}${state.linkOpen}`
}

/**
 * Column-wrap text using the shared `lines.ts` column-width ruler while preserving
 * ANSI SGR/OSC styling across wrapped line boundaries and expanding tabs from `initialColumn`.
 */
export function wrapColumn(
  text: string,
  width: number,
  followingWidth = width,
  initialColumn = 0,
): readonly string[] {
  if (width <= 0) return [text]
  const nextWidth = Math.max(1, followingWidth)

  if (!text.includes('\u001b')) {
    if (!text.includes('\t')) return wrap(text, width, nextWidth)
    const expanded =
      initialColumn === 0
        ? expandTabs(text, 0)
        : text
            .split('\n')
            .map((raw) => expandTabs(raw, initialColumn))
            .join('\n')
    return wrap(expanded, width, nextWidth)
  }

  const lines: string[] = []
  const state: AnsiState = { sgr: [], linkOpen: '', linkClose: '' }

  for (const raw of text.split('\n')) {
    let line = ansiReopen(state)
    let used = 0
    let physicalCol = initialColumn

    const pushGrapheme = (char: string, size: number): void => {
      const budget = lines.length === 0 ? width : nextWidth
      if (used + size > budget && used > 0) {
        lines.push(line + ansiClose(state))
        line = ansiReopen(state)
        used = 0
      }
      line += char
      used += size
      physicalCol += size
    }

    const pushPlain = (chunk: string): void => {
      for (const { segment: char } of GRAPHEMES.segment(chunk)) {
        if (char === '\t') {
          const spaces = tabWidth(physicalCol)
          for (let i = 0; i < spaces; i += 1) pushGrapheme(' ', 1)
        } else {
          pushGrapheme(char, graphemeWidth(char))
        }
      }
    }

    ANSI_ESCAPE_RE.lastIndex = 0
    let cursor = 0
    for (let match = ANSI_ESCAPE_RE.exec(raw); match !== null; match = ANSI_ESCAPE_RE.exec(raw)) {
      if (match.index > cursor) pushPlain(raw.slice(cursor, match.index))
      const seq = match[0]
      line += seq
      updateAnsiState(state, seq)
      cursor = match.index + seq.length
    }
    if (cursor < raw.length) pushPlain(raw.slice(cursor))

    lines.push(line + ansiClose(state))
  }

  return lines
}

/**
 * Column-wrap styled spans (e.g. word-level diff spans) to `width`, preserving per-span
 * attributes, tab alignment from `initialColumn`, and any embedded ANSI escapes.
 */
export function wrapSpansColumn<T extends { readonly text: string }>(
  spans: readonly T[],
  width: number,
  initialColumn = 0,
): readonly (readonly T[])[] {
  if (width <= 0 || spans.length === 0) return [spans]

  const rows: T[][] = []
  let currentRow: T[] = []
  let currentSpan: T | null = null
  let currentText = ''
  let used = 0
  let physicalCol = initialColumn
  const state: AnsiState = { sgr: [], linkOpen: '', linkClose: '' }

  const flushSpan = (): void => {
    if (currentSpan !== null && currentText !== '') {
      currentRow.push({ ...currentSpan, text: currentText })
    }
    currentSpan = null
    currentText = ''
  }

  const appendToSpan = (template: T, piece: string): void => {
    if (currentSpan !== template) {
      flushSpan()
      currentSpan = template
    }
    currentText += piece
  }

  const finishRow = (reopenForTemplate: T | null): void => {
    const close = ansiClose(state)
    if (close !== '') {
      if (currentSpan !== null) {
        currentText += close
      } else if (currentRow.length > 0) {
        const last = currentRow[currentRow.length - 1]!
        currentRow[currentRow.length - 1] = { ...last, text: last.text + close }
      }
    }
    flushSpan()
    rows.push(currentRow)
    currentRow = []
    used = 0
    const reopen = ansiReopen(state)
    if (reopen !== '' && reopenForTemplate !== null) {
      appendToSpan(reopenForTemplate, reopen)
    }
  }

  const pushGrapheme = (template: T, char: string, size: number): void => {
    if (used + size > width && used > 0) {
      finishRow(template)
    }
    appendToSpan(template, char)
    used += size
    physicalCol += size
  }

  const pushPlain = (template: T, chunk: string): void => {
    for (const { segment: char } of GRAPHEMES.segment(chunk)) {
      if (char === '\n') {
        finishRow(template)
        physicalCol = initialColumn
      } else if (char === '\t') {
        const spaces = tabWidth(physicalCol)
        for (let i = 0; i < spaces; i += 1) pushGrapheme(template, ' ', 1)
      } else {
        pushGrapheme(template, char, graphemeWidth(char))
      }
    }
  }

  for (const span of spans) {
    if (!span.text.includes('\u001b')) {
      pushPlain(span, span.text)
      continue
    }
    ANSI_ESCAPE_RE.lastIndex = 0
    let cursor = 0
    for (let match = ANSI_ESCAPE_RE.exec(span.text); match !== null; match = ANSI_ESCAPE_RE.exec(span.text)) {
      if (match.index > cursor) pushPlain(span, span.text.slice(cursor, match.index))
      const seq = match[0]
      appendToSpan(span, seq)
      updateAnsiState(state, seq)
      cursor = match.index + seq.length
    }
    if (cursor < span.text.length) pushPlain(span, span.text.slice(cursor))
  }

  finishRow(null)
  return rows
}
