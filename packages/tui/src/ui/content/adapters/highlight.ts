import { common, createLowlight } from 'lowlight'
import type { ThemeTokens } from '../../../theme/tokens.ts'

export type HighlightRole =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'type'
  | 'variable'
  | 'operator'
  | 'punctuation'

export type HighlightToken = {
  readonly text: string
  readonly role: HighlightRole
}

type HastNode = {
  readonly type: string
  readonly value?: string
  readonly properties?: { readonly className?: readonly (string | number)[] }
  readonly children?: readonly HastNode[]
}

const lowlight = createLowlight(common)
const SUPPORTED = new Set(lowlight.listLanguages())

const LANG_ALIASES: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  rb: 'ruby',
  cs: 'csharp',
  'c++': 'cpp',
  'c#': 'csharp',
}

function normalizeLanguage(lang: string | undefined): string | null {
  if (lang === undefined) return null
  const lower = lang.trim().toLowerCase()
  if (lower === '') return null
  const resolved = LANG_ALIASES[lower] ?? lower
  return SUPPORTED.has(resolved) ? resolved : null
}

function roleFromClasses(classes: readonly (string | number)[] | undefined, inherited: HighlightRole): HighlightRole {
  if (classes === undefined) return inherited
  for (const entry of classes) {
    if (typeof entry !== 'string' || !entry.startsWith('hljs-')) continue
    const kind = entry.slice(5)
    if (kind === 'keyword' || kind === 'built_in' || kind === 'meta') return 'keyword'
    if (kind === 'string' || kind === 'regexp' || kind === 'symbol' || kind === 'template-tag') return 'string'
    if (kind === 'number' || kind === 'literal') return 'number'
    if (kind === 'comment' || kind === 'doctag') return 'comment'
    if (kind === 'title' || kind.startsWith('title.') || kind === 'function') return 'function'
    if (kind === 'type' || kind === 'class' || kind === 'built_in') return 'type'
    if (kind === 'variable' || kind === 'params' || kind === 'attr' || kind === 'property') return 'variable'
    if (kind === 'operator') return 'operator'
    if (kind === 'punctuation') return 'punctuation'
  }
  return inherited
}

function pushText(lines: HighlightToken[][], text: string, role: HighlightRole): void {
  const parts = text.split('\n')
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) lines.push([])
    const chunk = parts[i] ?? ''
    if (chunk === '') continue
    const currentLine = lines[lines.length - 1]
    if (currentLine === undefined) continue
    const prev = currentLine[currentLine.length - 1]
    if (prev !== undefined && prev.role === role) {
      currentLine[currentLine.length - 1] = { text: prev.text + chunk, role }
    } else {
      currentLine.push({ text: chunk, role })
    }
  }
}

function walkHast(node: HastNode, role: HighlightRole, lines: HighlightToken[][]): void {
  if (node.type === 'text') {
    if (typeof node.value === 'string' && node.value !== '') {
      pushText(lines, node.value, role)
    }
    return
  }

  const nextRole = roleFromClasses(node.properties?.className, role)
  for (const child of node.children ?? []) {
    walkHast(child, nextRole, lines)
  }
}

/**
 * Syntax-highlight code into per-line semantic tokens using `lowlight`.
 * Falls back cleanly to plain lines when `lang` is absent or unrecognized.
 */
export function highlightCode(
  code: string,
  lang?: string | undefined,
): readonly (readonly HighlightToken[])[] {
  const plainLines = (): readonly (readonly HighlightToken[])[] =>
    code.split('\n').map((line) => (line === '' ? [] : [{ text: line, role: 'plain' }]))

  const normalized = normalizeLanguage(lang)
  if (normalized === null) return plainLines()

  try {
    const root = lowlight.highlight(normalized, code) as unknown as HastNode
    const lines: HighlightToken[][] = [[]]
    walkHast(root, 'plain', lines)
    return lines
  } catch {
    return plainLines()
  }
}

/** Map highlight semantic roles to `ThemeTokens` colors. */
export function roleColor(role: HighlightRole, theme: ThemeTokens): string | undefined {
  switch (role) {
    case 'keyword':
      return theme.accent.purple
    case 'string':
      return theme.semantic.ok
    case 'number':
      return theme.semantic.warn
    case 'comment':
      return theme.text.subtle
    case 'function':
      return theme.accent.ref
    case 'type':
      return theme.accent.brand
    case 'variable':
      return theme.text.secondary
    case 'operator':
    case 'punctuation':
      return theme.text.muted
    case 'plain':
      return theme.text.primary
  }
}
