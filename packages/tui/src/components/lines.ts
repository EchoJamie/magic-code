import stringWidth from 'string-width'
import { THEME_PRESETS } from '../theme/tokens.ts'
/**
 * 显示小工具（缺陷轮 II 重画）——外壳自持显示组件的公共部件。
 *
 * 三件：**宽度**（CJK 算 2——折行与截断都靠它）· **折行 / 截断 / 补齐**（记录区的视口
 * 预算与状态行的两段排版都要自己算：铺满窗口之后**行数是我们的账**）· **一行短的时长**。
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

/** 按单个字素计算显示列宽：可打印 ASCII 直返 1，其余字素走有界缓存后回退 `stringWidth`。 */
function charWidth(char: string): number {
  if (char.length === 1) {
    const code = char.charCodeAt(0)
    if (code >= 0x20 && code <= 0x7e) return 1
  }
  const cached = charWidthCache.get(char)
  if (cached !== undefined) return cached
  const width = stringWidth(char)
  if (charWidthCache.size < CHAR_WIDTH_CACHE_LIMIT) charWidthCache.set(char, width)
  return width
}

/** 与 Ink 同源，按完整字素计算列宽。 */
export function displayWidth(text: string): number { return stringWidth(text) }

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

/** 截断到宽度（超了加 `…`）——状态行的窄窗口降级用。 */
export function truncate(text: string, width: number): string {
  if (width <= 0) return ''
  if (displayWidth(text) <= width) return text

  let kept = ''
  let used = 0
  for (const {segment:char} of GRAPHEMES.segment(text)) {
    const size = charWidth(char)
    if (used + size > width - 1) break
    kept += char
    used += size
  }

  return `${kept}…`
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
