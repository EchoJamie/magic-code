import stringWidth from 'string-width'
import { THEME_PRESETS } from '../theme/tokens.ts'
/**
 * 显示小工具——外壳自持显示组件的公共部件。
 *
 * 三件：**宽度**（CJK 与东亚模糊正文标点算 2——折行与截断都靠它）· **折行 / 截断 / 补齐**
 * （记录区的视口预算与状态行的两段排版都要自己算：铺满窗口之后**行数是我们的账**）· **一行短的时长**。
 *
 * 为什么自己算折行：终端也会折，但那样**视口预算就数不准**（记录区只渲染视口内的行，
 * 数错一行就少一行）。宽度自己算、行自己折，Ink 拿到的就是不折的确定行。
 */

const CRISP = THEME_PRESETS['crisp-obsidian'].dark

/** 高清晰语义色板（对齐 Crisp Obsidian Token，消除旧 One Dark 灰暗偏色）。 */
export const PALETTE = {
  fg: CRISP.text.primary!.toLowerCase(),
  dim: CRISP.text.secondary!.toLowerCase(),
  faint: CRISP.text.muted!.toLowerCase(),
  user: CRISP.accent.brand!.toLowerCase(),
  tool: CRISP.accent.ref!.toLowerCase(),
  ok: CRISP.semantic.ok!.toLowerCase(),
  warn: CRISP.semantic.warn!.toLowerCase(),
  danger: CRISP.semantic.danger!.toLowerCase(),
  /** 分隔点 / 更弱的痕。 */
  ghost: CRISP.text.subtle!.toLowerCase(),
  /** 底色（选中行与反白页签）。 */
  select: CRISP.surface.selected!.toLowerCase(),
  tabOn: CRISP.surface.tabActive!.toLowerCase(),
  tabText: CRISP.text.onAccent!.toLowerCase(),
} as const

const CHAR_WIDTH_CACHE_LIMIT = 4096
const charWidthCache = new Map<string, number>()

/**
 * Unicode East Asian Ambiguous (`EAW=A`) 中日韩正文标点：
 * `string-width` 缺省按窄字符（1 列）计，而 CJK 终端/字体常按双宽（2 列）绘制，
 * 导致行尾溢出被终端贴边强折、破坏行高账目与留残影。
 * 刻意排除框线（`─`/`│`/`┌` 等）、几何与状态记号（`●`/`○`/`▸`/`❯`/`·`/`•`/`×` 等）、
 * 块字符、箭头与希腊/数学符号，确保 UI 边框与状态栏维持 1 列不缩水。
 */
function isCjkAmbiguousPunctuation(code: number): boolean {
  if (code < 0x2013 || code > 0x203b) return false
  return (
    (code >= 0x2013 && code <= 0x2015) || // – — ―
    code === 0x2018 || // ‘
    code === 0x2019 || // ’
    code === 0x201c || // “
    code === 0x201d || // ”
    code === 0x2025 || // ‥
    code === 0x2026 || // …
    code === 0x203b    // ※
  )
}

const CJK_AMBIGUOUS_PUNCTUATION_RE = /[\u2013-\u2015\u2018\u2019\u201c\u201d\u2025\u2026\u203b]/
const ANSI_ESCAPE_RE =
  /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)|[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g

/**
 * 按单个字素计算显示列宽：可打印 ASCII 直返 1，CJK 模糊正文标点按 2 列计，
 * 其余字素走有界缓存后回退 `stringWidth`（UI 框线与记号保持 1 列）。
 */
export function charWidth(char: string): number {
  if (char.length === 1) {
    const code = char.charCodeAt(0)
    if (code >= 0x20 && code <= 0x7e) return 1
    if (isCjkAmbiguousPunctuation(code)) return 2
  }
  const cached = charWidthCache.get(char)
  if (cached !== undefined) return cached
  const width = CJK_AMBIGUOUS_PUNCTUATION_RE.test(char)
    ? stringWidth(char, { ambiguousIsNarrow: false })
    : stringWidth(char)
  if (charWidthCache.size < CHAR_WIDTH_CACHE_LIMIT) charWidthCache.set(char, width)
  return width
}

/** 与 `charWidth` 同源，按完整字素计算列宽（自动忽略 ANSI 转义序列）。 */
export function displayWidth(text: string): number {
  if (text.length === 0) return 0
  if (!CJK_AMBIGUOUS_PUNCTUATION_RE.test(text)) return stringWidth(text)
  const plain =
    text.includes('\u001b') || text.includes('\u009b') || text.includes('\u009d')
      ? text.replace(ANSI_ESCAPE_RE, '')
      : text
  if (plain.length === 0) return 0
  if (!CJK_AMBIGUOUS_PUNCTUATION_RE.test(plain)) return stringWidth(plain)
  let width = 0
  for (const { segment } of GRAPHEMES.segment(plain)) {
    width += charWidth(segment)
  }
  return width
}

/**
 * 将期望的视觉列宽（`displayWidth` 口径）换算成 Ink Flexbox 容器的 `width`：
 * Ink 内部按 `string-width`（东亚模糊标点算 1 列）补白对齐；扣除行内文本的额外 CJK 宽度后，
 * `justifyContent="space-between"` 既不会把右栏挤出 CJK 终端右边界，也不会在窄宽终端下溢出。
 */
export function inkWidthBudget(targetWidth: number, ...texts: readonly string[]): number {
  let extra = 0
  for (const text of texts) {
    if (text === '' || !CJK_AMBIGUOUS_PUNCTUATION_RE.test(text)) continue
    extra += Math.max(0, displayWidth(text) - stringWidth(text))
  }
  return Math.max(1, targetWidth - extra)
}

/**
 * **一张制表位几列**——终端把 `\t` 渲染成「走到下一个 8 列的整数倍」的那一段空白
 * （`wrap-ansi` 里也是这个数：`TAB_SIZE = 8`）。
 */
const TAB_SIZE = 8

/** 从第 `column` 列打一个 `\t`，它会推进几列。 */
export function tabWidth(column: number): number {
  return TAB_SIZE - (column % TAB_SIZE)
}

/**
 * 字素分段器（`Intl.Segmenter`）——展开 Tab 时**按字素一步一步量**。
 *
 * ⚠️ **不能逐码点量**（2026-09-22 · 独立复核退回②）：`👩‍💻` 是**一个字素、三个码点**，
 * 拆开量（2 ＋ 0 ＋ 2）会把它算成 4 列，而排版那一支（`string-width` / Ink / 终端）算 2 列
 * ⇒ 制表位跟着算错、插入点偏出去。本仓已有的做法就是这个分段器（`composer.ts` 的 `clip`
 * 同款）——**复用既有量法，不另建 Unicode 宽度框架**。
 */
const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' })

/**
 * **按终端的规矩展开 Tab**：`\t` ⇒ 到下一张制表位的空格（`column` ＝ 这段文字从第几列起）。
 *
 * 为什么非展不可（2026-09-22 · Tab 多行重印那一条）：**同一个 `\t` 在三处量出了三个宽度**
 * ——我们这支 `charWidth` 算 1 列 · Ink 那一支的 `string-width` 算 **0 列** · 而终端（与
 * `wrap-ansi`）按制表位**展成空格**。记录区那些按宽度**补齐到屏宽**的行，于是比终端以为的
 * 短一截：终端多出来的那几列**自己折了一行**，应用的行数账目就少一行 ⇒ 上一帧擦不干净、
 * 正文重印（贴含 Tab 的多行代码提交后就是这一条）。
 *
 * 展开只发生在**显示层**：草稿、模型请求与持久记录里的原文一字不动（Tab 仍是 Tab），
 * 屏上按「终端实际会画成什么样」来量、来折。
 *
 * `measure` 是「**一段文字**占几列」那把尺子，**按字素喂**（见上）——本文件的 `wrap` 用
 * `displayWidth`（记录区那一支）；输入行那一支与 `wrap-ansi` 同源（`string-width`），
 * 故它传自己那把（**一把尺子量到底**，别混）。
 */
export function expandTabs(
  text: string,
  column = 0,
  measure: (piece: string) => number = charWidth,
): string {
  let out = ''
  let at = column

  for (const piece of GRAPHEMES.segment(text)) {
    const segment = piece.segment
    if (segment === '\t') {
      const size = tabWidth(at)
      out += ' '.repeat(size)
      at += size
      continue
    }

    // **换行把制表位归零**（终端如此：制表位是按**物理行**的列算的）
    if (segment === '\n') {
      out += segment
      at = 0
      continue
    }

    out += segment
    at += measure(segment)
  }

  return out
}

/** 折行——按显示宽度切（不切在字符中间；超长单词硬切）。Tab 按终端规矩展开后再折。 */
export function wrap(text: string, width: number, followingWidth = width): readonly string[] {
  if (width <= 0) return [text]

  const lines: string[] = []

  for (const raw of text.split('\n')) {
    let line = ''
    let used = 0

    const pushGrapheme = (char: string, size: number): void => {
      if (used + size > (lines.length === 0 ? width : followingWidth) && line !== '') {
        lines.push(line)
        line = ''
        used = 0
      }
      line += char
      used += size
    }

    for (const { segment: char } of GRAPHEMES.segment(raw)) {
      if (char === '\t') {
        const spaces = tabWidth(used)
        for (let i = 0; i < spaces; i += 1) pushGrapheme(' ', 1)
      } else {
        pushGrapheme(char, charWidth(char))
      }
    }

    lines.push(line)
  }

  return lines
}

/** 截断到宽度（超了加 `…`，并按 `charWidth('…')` 预留宽度，确保结果总宽不超过 `width`）。 */
export function truncate(text: string, width: number): string {
  if (width <= 0) return ''
  if (displayWidth(text) <= width) return text

  const ellipsis = '…'
  const ellipsisWidth = charWidth(ellipsis)
  if (width < ellipsisWidth) {
    let kept = ''
    let used = 0
    for (const { segment: char } of GRAPHEMES.segment(text)) {
      const size = charWidth(char)
      if (used + size > width) break
      kept += char
      used += size
    }
    return kept
  }

  let kept = ''
  let used = 0
  for (const { segment: char } of GRAPHEMES.segment(text)) {
    const size = charWidth(char)
    if (used + size > width - ellipsisWidth) break
    kept += char
    used += size
  }

  return `${kept}${ellipsis}`
}

export type StyledPiece<S> = {
  readonly text: string
  readonly style: S
}

/**
 * 按显示列宽折行并保留样式段（展开 Tab、按字素切分、合并相邻同样式字素）。
 * 预折后的每一行均满足 `stringWidth(line) <= displayWidth(line) <= width`，
 * 因此 Ink 不会二次折行，CJK 终端也不会因模糊标点双宽而溢出。
 */
export function wrapStyled<S>(
  pieces: readonly StyledPiece<S>[],
  width: number,
  sameStyle: (a: S, b: S) => boolean = Object.is,
): readonly (readonly StyledPiece<S>[])[] {
  if (pieces.length === 0) return [[]]
  if (width <= 0) return [pieces]

  const lines: StyledPiece<S>[][] = []
  let current: { text: string; readonly style: S }[] = []
  let used = 0

  const flush = (): void => {
    lines.push(current)
    current = []
    used = 0
  }

  const append = (char: string, style: S): void => {
    const last = current[current.length - 1]
    if (last !== undefined && sameStyle(last.style, style)) {
      last.text += char
    } else {
      current.push({ text: char, style })
    }
  }

  const pushGrapheme = (char: string, size: number, style: S): void => {
    if (used + size > width && used > 0) {
      flush()
    }
    append(char, style)
    used += size
  }

  for (const piece of pieces) {
    if (piece.text === '') continue
    const parts = piece.text.split('\n')
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      if (partIndex > 0) flush()
      const part = parts[partIndex]!
      for (const { segment: char } of GRAPHEMES.segment(part)) {
        if (char === '\t') {
          const spaces = tabWidth(used)
          for (let i = 0; i < spaces; i += 1) pushGrapheme(' ', 1, piece.style)
        } else {
          pushGrapheme(char, charWidth(char), piece.style)
        }
      }
    }
  }

  lines.push(current)
  return lines
}

/**
 * 按显示列宽截断样式段（先按制表位展开 Tab，超宽时末尾追加 `…` 并计入其自身宽度，确保不超出 `width`）。
 */
export function truncateStyled<S>(
  pieces: readonly StyledPiece<S>[],
  width: number,
  ellipsisStyle: S,
  sameStyle: (a: S, b: S) => boolean = Object.is,
): readonly StyledPiece<S>[] {
  if (width <= 0 || pieces.length === 0) return []

  const expanded: StyledPiece<S>[] = []
  let totalWidth = 0
  for (const piece of pieces) {
    const text = piece.text.includes('\t') ? expandTabs(piece.text, totalWidth) : piece.text
    expanded.push({ text, style: piece.style })
    totalWidth += displayWidth(text)
  }
  if (totalWidth <= width) return expanded

  const ellipsis = '…'
  const ellipsisWidth = charWidth(ellipsis)
  const budget = width < ellipsisWidth ? width : width - ellipsisWidth

  const out: { text: string; readonly style: S }[] = []
  let used = 0

  const append = (char: string, style: S): void => {
    const last = out[out.length - 1]
    if (last !== undefined && sameStyle(last.style, style)) {
      last.text += char
    } else {
      out.push({ text: char, style })
    }
  }

  outer: for (const piece of expanded) {
    for (const { segment: char } of GRAPHEMES.segment(piece.text)) {
      const size = charWidth(char)
      if (used + size > budget) break outer
      append(char, piece.style)
      used += size
    }
  }

  if (width >= ellipsisWidth) {
    append(ellipsis, ellipsisStyle)
  }

  return out
}

/** 毫秒 → 人读（`0.6s` / `800ms`）。 */
export function durationLabel(elapsedMs: number): string {
  return elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : `${elapsedMs}ms`
}

/** token 数 → 人读（`3.1k` / `12.4k`）。 */
export function tokenLabel(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
}

/** 窗总量 → 人读（`200k`）——**不带小数**：分母是给人一个尺度，不是量出来的细读数。 */
export function windowLabel(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens)
}

/**
 * 状态行 ④ 的用量——**有分母才写分母**（`12.4k/200k`）。
 *
 * 分母（上下文窗总量）由内核侧提供；**拿不到就只报已用量**（`12.4k`），
 * **不编一个 200k** —— 「拿不到的不编」在这条上是硬规矩（状态行相关读数均遵循此约定）。
 */
export function usageLabel(used: number | null, window: number | null): string | null {
  if (used === null) return null

  return window === null ? tokenLabel(used) : `${tokenLabel(used)}/${windowLabel(window)}`
}

/** 是否是可录入的字符（控制键、转义序列不算——整段粘贴算）。 */
export function isPrintable(input: string): boolean {
  if (input === '') return false

  for (const char of input) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return false
  }

  return true
}
