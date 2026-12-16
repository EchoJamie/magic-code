/**
 * `.gitignore` 解析与匹配器（供 Tier 3 非 Git 目录遍历使用）。
 *
 * 支持标准 `.gitignore` 语义：
 * - 空行与 `#` 注释（支持 `\#` 转义字面 `#`）；
 * - 行尾未转义空格裁剪（`\ ` 保留字面空格）；
 * - 否定规则 `!`（支持 `\!` 转义字面 `!`），后命中覆盖先命中，逐层累积（父目录 → 子目录）；
 * - 尾斜杠 `/` 仅匹配目录（被忽略的目录整棵剪枝，不再向下展开）；
 * - 锚定规则（含内部 `/` 或前导 `/`）按 `.gitignore` 所在目录相对路径匹配，否则按基名任意深度匹配；
 * - 通配符 `*`、`?`、双星递归模式（`dir/**`、`**` 前缀或中缀）与字符类 `[...]` / `[!...]`。
 */

export type GitignoreRule = {
  readonly negated: boolean
  readonly dirOnly: boolean
  readonly anchored: boolean
  readonly matcher: RegExp
}

export type GitignoreLayer = {
  readonly baseRel: string
  readonly rules: readonly GitignoreRule[]
}

const REGEX_META = /[.+^${}()|[\]\\]/g

function escapeRegexChar(ch: string): string {
  return ch.replace(REGEX_META, '\\$&')
}

/** 裁剪行尾未转义的 ASCII 空格（保留 `\ `）。 */
function trimTrailingUnescapedSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0
    for (let idx = end - 2; idx >= 0 && line[idx] === '\\'; idx -= 1) {
      slashes += 1
    }
    if (slashes % 2 === 1) break
    end -= 1
  }
  return line.slice(0, end)
}

/** 检查模式中是否包含未转义的 `/`。 */
function containsUnescapedSlash(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') {
      i += 1
      continue
    }
    if (pattern[i] === '/') return true
  }
  return false
}

/** 剥离所有未转义的尾斜杠；有至少一个尾斜杠时返回 `dirOnly: true`。 */
function stripTrailingSlashes(pattern: string): { readonly body: string; readonly dirOnly: boolean } {
  let end = pattern.length
  let dirOnly = false
  while (end > 0 && pattern[end - 1] === '/') {
    let slashes = 0
    for (let idx = end - 2; idx >= 0 && pattern[idx] === '\\'; idx -= 1) {
      slashes += 1
    }
    if (slashes % 2 === 1) break
    dirOnly = true
    end -= 1
  }
  return { body: pattern.slice(0, end), dirOnly }
}

/** 将单个 `[...]` 字符类片段翻译为不匹配 `/` 的正则片段；未闭合则返回 `undefined`。 */
function compileCharClass(pattern: string, start: number): { readonly regex: string; readonly next: number } | undefined {
  let j = start + 1
  if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j += 1
  if (j < pattern.length && pattern[j] === ']') j += 1

  while (j < pattern.length) {
    if (pattern[j] === '\\' && j + 1 < pattern.length) {
      j += 2
      continue
    }
    if (pattern[j] === ']') {
      let inner = pattern.slice(start + 1, j)
      if (inner.startsWith('!')) inner = `^${inner.slice(1)}`
      if (inner === '' || inner === '^') return undefined
      const candidate = `(?!/)[${inner}]`
      try {
        new RegExp(candidate)
        return { regex: candidate, next: j + 1 }
      } catch {
        return undefined
      }
    }
    j += 1
  }
  return undefined
}

function compileGitignorePattern(pattern: string, anchored: boolean): RegExp | undefined {
  if (pattern === '') return undefined

  if (anchored && /^(\*\*\/)*\*\*$/.test(pattern)) {
    return /^.+$/
  }

  let out = '^'
  let i = 0

  if (anchored && pattern.startsWith('**/')) {
    while (pattern.startsWith('**/', i)) i += 3
    if (i === pattern.length) return /^.+$/
    if (pattern.slice(i) === '**') return /^.+$/
    out += '(?:.+/)?'
  }

  while (i < pattern.length) {
    if (anchored && pattern[i] === '/') {
      if (/^(?:\/\*\*)+$/.test(pattern.slice(i))) {
        out += '/.+'
        i = pattern.length
        break
      }
      if (pattern.startsWith('/**/', i)) {
        while (pattern.startsWith('/**/', i)) i += 3
        i += 1 // 消耗尾部 `/`
        out += '/(?:.+/)?'
        continue
      }
      out += '/'
      i += 1
      continue
    }

    const ch = pattern[i]!
    if (ch === '\\') {
      if (i + 1 < pattern.length) {
        out += escapeRegexChar(pattern[i + 1]!)
        i += 2
      } else {
        out += '\\\\'
        i += 1
      }
      continue
    }

    if (ch === '*') {
      out += '[^/]*'
      i += 1
      continue
    }

    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }

    if (ch === '[') {
      const cls = compileCharClass(pattern, i)
      if (cls !== undefined) {
        out += cls.regex
        i = cls.next
        continue
      }
    }

    out += escapeRegexChar(ch)
    i += 1
  }

  out += '$'
  try {
    return new RegExp(out)
  } catch {
    return undefined
  }
}

/** 解析单份 `.gitignore` 文件文本为有序规则列表。 */
export function parseGitignore(content: string): readonly GitignoreRule[] {
  const rules: GitignoreRule[] = []
  const lines = content.split('\n')

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '' || line.startsWith('#')) continue

    const trimmed = trimTrailingUnescapedSpaces(line)
    if (trimmed === '') continue

    let negated = false
    let rest = trimmed
    if (rest.startsWith('!')) {
      negated = true
      rest = rest.slice(1)
      if (rest === '') continue
    }

    const { body, dirOnly } = stripTrailingSlashes(rest)
    if (body === '') continue

    const anchored = containsUnescapedSlash(body)
    const normalized = body.startsWith('/') ? body.slice(1) : body
    if (normalized === '') continue

    const matcher = compileGitignorePattern(normalized, anchored)
    if (matcher === undefined) continue

    rules.push({ negated, dirOnly, anchored, matcher })
  }

  return rules
}

/** 按从外到内、自上而下顺序求值（后命中规则覆盖先命中规则）。 */
export function isGitignored(
  layers: readonly GitignoreLayer[],
  entryRel: string,
  basename: string,
  isDir: boolean,
): boolean {
  let ignored = false
  for (const layer of layers) {
    const relFromLayer = layer.baseRel === ''
      ? entryRel
      : entryRel.slice(layer.baseRel.length + 1)

    for (const rule of layer.rules) {
      if (rule.dirOnly && !isDir) continue
      const target = rule.anchored ? relFromLayer : basename
      if (rule.matcher.test(target)) {
        ignored = !rule.negated
      }
    }
  }
  return ignored
}
