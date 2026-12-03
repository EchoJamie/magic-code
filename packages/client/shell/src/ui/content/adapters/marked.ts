import { marked, type Token, type Tokens } from 'marked'

export type MdInline =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'strong'; readonly children: readonly MdInline[] }
  | { readonly kind: 'em'; readonly children: readonly MdInline[] }
  | { readonly kind: 'del'; readonly children: readonly MdInline[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly children: readonly MdInline[]; readonly href: string }
  | { readonly kind: 'break' }

export type MdListItem = {
  readonly task: boolean
  readonly checked: boolean
  readonly inline: readonly MdInline[]
  readonly blocks: readonly MdBlock[]
}

export type MdBlock =
  | { readonly kind: 'heading'; readonly depth: number; readonly children: readonly MdInline[] }
  | { readonly kind: 'paragraph'; readonly children: readonly MdInline[] }
  | { readonly kind: 'code'; readonly lang: string; readonly code: string; readonly mermaid: boolean }
  | { readonly kind: 'blockquote'; readonly blocks: readonly MdBlock[] }
  | {
      readonly kind: 'list'
      readonly ordered: boolean
      readonly start: number
      readonly items: readonly MdListItem[]
    }
  | {
      readonly kind: 'table'
      readonly align: readonly ('left' | 'center' | 'right' | null)[]
      readonly header: readonly (readonly MdInline[])[]
      readonly rows: readonly (readonly (readonly MdInline[])[])[]
    }
  | { readonly kind: 'hr' }

const OPEN_FENCE = /^\s*(`{3,}|~{3,})(.*)$/

/**
 * Split off an unclosed trailing code fence so streaming partial fences render as literal text
 * rather than prematurely swallowing the rest of the stream into a code block.
 */
function splitUnclosedFence(source: string): { readonly closed: string; readonly unclosedTail: string | null } {
  const lines = source.split('\n')
  let activeFence: { readonly char: string; readonly len: number } | null = null
  let openAt = -1

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (activeFence === null) {
      const match = OPEN_FENCE.exec(line)
      if (match !== null) {
        const marker = match[1] ?? ''
        const info = match[2] ?? ''
        // CommonMark: backtick info strings cannot contain backticks.
        if (!(marker.startsWith('`') && info.includes('`'))) {
          activeFence = { char: marker[0] ?? '`', len: marker.length }
          openAt = i
        }
      }
      continue
    }

    const trimmed = line.trim()
    if (
      trimmed.length >= activeFence.len &&
      [...trimmed].every((ch) => ch === activeFence?.char)
    ) {
      activeFence = null
      openAt = -1
    }
  }

  if (activeFence === null || openAt === -1) {
    return { closed: source, unclosedTail: null }
  }

  return {
    closed: lines.slice(0, openAt).join('\n'),
    unclosedTail: lines.slice(openAt).join('\n'),
  }
}

/**
 * Parse Markdown into internal AST blocks via `marked.lexer` (isolated narrow adapter).
 */
export function parseMarkdown(source: string): readonly MdBlock[] {
  if (source === '') return []

  const { closed, unclosedTail } = splitUnclosedFence(source)
  const blocks: MdBlock[] = []

  if (closed !== '') {
    const tokens = marked.lexer(closed, { gfm: true, breaks: false })
    for (const token of tokens) {
      const mapped = mapBlockToken(token)
      if (mapped !== null) blocks.push(mapped)
    }
  }

  if (unclosedTail !== null && unclosedTail !== '') {
    for (const rawLine of unclosedTail.split('\n')) {
      blocks.push({
        kind: 'paragraph',
        children: rawLine === '' ? [] : [{ kind: 'text', text: rawLine }],
      })
    }
  }

  return blocks
}

function mapBlockToken(token: Token): MdBlock | null {
  switch (token.type) {
    case 'space':
      return null
    case 'hr':
      return { kind: 'hr' }
    case 'heading': {
      const heading = token as Tokens.Heading
      return {
        kind: 'heading',
        depth: heading.depth,
        children: mapInlineTokens(heading.tokens, heading.text),
      }
    }
    case 'paragraph': {
      const para = token as Tokens.Paragraph
      return {
        kind: 'paragraph',
        children: mapInlineTokens(para.tokens, para.text),
      }
    }
    case 'text': {
      const txt = token as Tokens.Text
      return {
        kind: 'paragraph',
        children: mapInlineTokens(txt.tokens, txt.text),
      }
    }
    case 'code': {
      const code = token as Tokens.Code
      const lang = (code.lang ?? '').trim().split(/\s+/)[0] ?? ''
      return {
        kind: 'code',
        lang,
        code: code.text,
        mermaid: lang.toLowerCase() === 'mermaid',
      }
    }
    case 'blockquote': {
      const quote = token as Tokens.Blockquote
      const inner: MdBlock[] = []
      for (const child of quote.tokens) {
        const mapped = mapBlockToken(child)
        if (mapped !== null) inner.push(mapped)
      }
      return { kind: 'blockquote', blocks: inner }
    }
    case 'list': {
      const list = token as Tokens.List
      const start = typeof list.start === 'number' ? list.start : 1
      return {
        kind: 'list',
        ordered: list.ordered,
        start,
        items: list.items.map(mapListItem),
      }
    }
    case 'table': {
      const table = token as Tokens.Table
      return {
        kind: 'table',
        align: table.align,
        header: table.header.map((cell) => mapInlineTokens(cell.tokens, cell.text)),
        rows: table.rows.map((row) => row.map((cell) => mapInlineTokens(cell.tokens, cell.text))),
      }
    }
    default: {
      const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw.trimEnd() : ''
      if (raw === '') return null
      return {
        kind: 'paragraph',
        children: [{ kind: 'text', text: raw }],
      }
    }
  }
}

function mapListItem(item: Tokens.ListItem): MdListItem {
  const inline: MdInline[] = []
  const blocks: MdBlock[] = []

  for (const token of item.tokens) {
    if (token.type === 'checkbox') continue
    if (token.type === 'text') {
      const txt = token as Tokens.Text
      inline.push(...mapInlineTokens(txt.tokens, txt.text))
      continue
    }
    if (token.type === 'paragraph' && inline.length === 0 && blocks.length === 0) {
      const para = token as Tokens.Paragraph
      inline.push(...mapInlineTokens(para.tokens, para.text))
      continue
    }
    const mapped = mapBlockToken(token)
    if (mapped !== null) blocks.push(mapped)
  }

  return {
    task: item.task,
    checked: item.checked === true,
    inline,
    blocks,
  }
}

function mapInlineTokens(tokens: readonly Token[] | undefined, fallbackText = ''): readonly MdInline[] {
  if (tokens === undefined || tokens.length === 0) {
    return fallbackText === '' ? [] : [{ kind: 'text', text: fallbackText }]
  }

  const out: MdInline[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'strong': {
        const strong = token as Tokens.Strong
        out.push({ kind: 'strong', children: mapInlineTokens(strong.tokens, strong.text) })
        break
      }
      case 'em': {
        const em = token as Tokens.Em
        out.push({ kind: 'em', children: mapInlineTokens(em.tokens, em.text) })
        break
      }
      case 'del': {
        const del = token as Tokens.Del
        out.push({ kind: 'del', children: mapInlineTokens(del.tokens, del.text) })
        break
      }
      case 'codespan': {
        const code = token as Tokens.Codespan
        out.push({ kind: 'code', text: code.text })
        break
      }
      case 'link': {
        const link = token as Tokens.Link
        out.push({
          kind: 'link',
          children: mapInlineTokens(link.tokens, link.text),
          href: link.href,
        })
        break
      }
      case 'image': {
        const img = token as Tokens.Image
        out.push({ kind: 'text', text: img.text !== '' ? `[image: ${img.text}]` : `[image: ${img.href}]` })
        break
      }
      case 'br':
        out.push({ kind: 'break' })
        break
      case 'escape': {
        const esc = token as Tokens.Escape
        out.push({ kind: 'text', text: esc.text })
        break
      }
      case 'text': {
        const txt = token as Tokens.Text
        if (txt.tokens !== undefined && txt.tokens.length > 0) {
          out.push(...mapInlineTokens(txt.tokens, txt.text))
        } else if (txt.text !== '') {
          out.push({ kind: 'text', text: txt.text })
        }
        break
      }
      default: {
        const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw : ''
        if (raw !== '') out.push({ kind: 'text', text: raw })
      }
    }
  }

  return out
}
