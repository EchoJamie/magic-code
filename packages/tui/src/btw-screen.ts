/**
 * `/btw` 旁路快问备用屏终端宿主（`CSI ?1049h` / `CSI ?1049l`）。
 *
 * 通过 Ink `suspendTerminal` 独占终端视口：
 * - 不启用任何鼠标捕获（100% 保留终端原生鼠标拖选复制）；
 * - 显式开启 Bracketed Paste（`?2004h`）与 Kitty 键位消歧（`CSI >1u`），退出时对称还原；
 * - 清理时绝不调用 `stdin.pause()`，防止归还主界面后键盘失焦；
 * - 注册 `SIGTERM`/`SIGINT`/`SIGHUP` 与 `finally` 幂等恢复主缓冲与光标。
 */

import { StringDecoder } from 'node:string_decoder'
import { renderBtwFrame, type BtwKey } from './boards/conversation/btw.ts'
import type { Shell } from './shell-types.ts'
import { resolveTheme, type ThemeTokens } from './theme/tokens.ts'

const ENTER_ALT = '\u001b[?1049h'
const EXIT_ALT = '\u001b[?1049l'
const SHOW_CURSOR = '\u001b[?25h'
const ENABLE_PASTE = '\u001b[?2004h'
const DISABLE_PASTE = '\u001b[?2004l'
const ENABLE_KITTY = '\u001b[>1u'
const DISABLE_KITTY = '\u001b[<u'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const DEFAULT_ESCAPE_TIMEOUT_MS = 30
const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function isValidTextCodepoint(n: number): boolean {
  return (
    Number.isInteger(n) &&
    n >= 32 &&
    n !== 0x7f &&
    (n < 0x80 || n > 0x9f) &&
    n <= 0x10ffff &&
    (n < 0xd800 || n > 0xdfff) &&
    (n < 57344 || n > 63743)
  )
}

function trailingPrefixLength(text: string, marker: string): number {
  const maxCheck = Math.min(text.length, marker.length - 1)
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (marker.startsWith(text.slice(-len))) return len
  }
  return 0
}

function mapKittyKeypadPrintable(codepoint: number): string | null {
  if (codepoint >= 57399 && codepoint <= 57408) {
    return String(codepoint - 57399)
  }
  switch (codepoint) {
    case 57409:
      return '.'
    case 57410:
      return '/'
    case 57411:
      return '*'
    case 57412:
      return '-'
    case 57413:
      return '+'
    case 57415:
      return '='
    default:
      return null
  }
}

function mapKittyCsiU(
  codepoint: number,
  modifier: number,
  shiftedCodepoint?: number | undefined,
  baseCodepoint?: number | undefined,
  associatedText?: string | undefined,
): BtwKey | null {
  const modBits = Math.max(0, modifier - 1)
  const shift = (modBits & 1) !== 0
  const alt = (modBits & 2) !== 0
  const ctrl = (modBits & 4) !== 0
  const superOrMeta = (modBits & (8 | 16 | 32)) !== 0
  const capsLock = (modBits & 64) !== 0

  if (codepoint === 27) return { kind: 'escape' }
  if (codepoint === 13 || codepoint === 57414) {
    return shift || alt ? { kind: 'newline' } : { kind: 'enter' }
  }
  if (codepoint === 9 && !ctrl && !alt && !superOrMeta) return { kind: 'tab' }
  if (codepoint === 127 || codepoint === 8) return { kind: 'backspace' }

  if (!ctrl && !alt && !superOrMeta) {
    switch (codepoint) {
      case 57417:
        return { kind: 'left' }
      case 57418:
        return { kind: 'right' }
      case 57419:
        return { kind: 'up' }
      case 57420:
        return { kind: 'down' }
      case 57421:
        return { kind: 'pageUp' }
      case 57422:
        return { kind: 'pageDown' }
      case 57423:
        return { kind: 'home' }
      case 57424:
        return { kind: 'end' }
      case 57426:
        return { kind: 'delete' }
    }
  }

  if (ctrl && !alt && !superOrMeta) {
    let ch: string | undefined
    if (codepoint >= 1 && codepoint <= 26) {
      ch = String.fromCodePoint(codepoint + 96)
    } else if (codepoint >= 32 && codepoint <= 0x7e) {
      ch = String.fromCodePoint(codepoint).toLowerCase()
    } else if (baseCodepoint !== undefined && baseCodepoint >= 32 && baseCodepoint <= 0x7e) {
      ch = String.fromCodePoint(baseCodepoint).toLowerCase()
    }
    if (ch !== undefined) {
      switch (ch) {
        case 'a':
          return { kind: 'ctrl+a' }
        case 'e':
          return { kind: 'ctrl+e' }
        case 'h':
          return { kind: 'backspace' }
        case 'j':
          return { kind: 'newline' }
        case 'm':
          return { kind: 'enter' }
        case 'u':
          return { kind: 'ctrl+u' }
        case 'd':
          return { kind: 'ctrl+d' }
        case 'k':
          return { kind: 'ctrl+k' }
        case 'p':
          return { kind: 'ctrl+p' }
        case 'n':
          return { kind: 'ctrl+n' }
        case 'c':
          return { kind: 'ctrl+c' }
        case 'v':
          return { kind: 'ctrl+v' }
        case 'o':
          return { kind: 'ctrl+o' }
        default:
          return null
      }
    }
    return null
  }

  if (!ctrl && !alt && !superOrMeta) {
    if (associatedText !== undefined && associatedText !== '') {
      let out = ''
      for (const part of associatedText.split(':')) {
        if (part === '') continue
        const n = Number.parseInt(part, 10)
        if (isValidTextCodepoint(n)) out += String.fromCodePoint(n)
      }
      if (out !== '') {
        return { kind: 'text', text: out }
      }
    }
    const keypad = mapKittyKeypadPrintable(codepoint)
    if (keypad !== null) return { kind: 'text', text: keypad }
    if (!isValidTextCodepoint(codepoint)) return null
    if (codepoint >= 97 && codepoint <= 122) {
      const upper = shift !== capsLock
      return { kind: 'text', text: String.fromCodePoint(upper ? codepoint - 32 : codepoint) }
    }
    if (shift && shiftedCodepoint !== undefined && isValidTextCodepoint(shiftedCodepoint)) {
      return { kind: 'text', text: String.fromCodePoint(shiftedCodepoint) }
    }
    const ch = String.fromCodePoint(codepoint)
    return { kind: 'text', text: shift !== capsLock ? ch.toUpperCase() : ch }
  }

  return null
}

function parseCsiModAndEvent(field: string | undefined): {
  readonly mod: number
  readonly eventType: number
} {
  if (field === undefined || field === '') return { mod: 1, eventType: 1 }
  const [modPart, eventPart] = field.split(':')
  const mod = modPart === undefined || modPart === '' ? 1 : Number.parseInt(modPart, 10)
  const eventType = eventPart === undefined || eventPart === '' ? 1 : Number.parseInt(eventPart, 10)
  return {
    mod: Number.isFinite(mod) && mod >= 1 ? mod : 1,
    eventType: Number.isFinite(eventType) ? eventType : 1,
  }
}

function mapCsiSequence(params: string, intermediates: string, finalByte: string): BtwKey | null {
  if (intermediates !== '') return null
  if (finalByte === 'I' || finalByte === 'O') return null

  if (finalByte === 'u') {
    const m = /^(\d+)(?::(\d*))?(?::(\d*))?(?:;(\d*)(?::(\d+))?)?(?:;([\d:]*))?$/.exec(params)
    if (m === null) return null
    const eventType = m[5] === undefined || m[5] === '' ? 1 : Number.parseInt(m[5], 10)
    if (eventType === 3) return null
    const cp = Number.parseInt(m[1]!, 10)
    const shiftedCp = m[2] === undefined || m[2] === '' ? undefined : Number.parseInt(m[2], 10)
    const baseCp = m[3] === undefined || m[3] === '' ? undefined : Number.parseInt(m[3], 10)
    const mod = m[4] === undefined || m[4] === '' ? 1 : Number.parseInt(m[4], 10)
    return mapKittyCsiU(cp, mod, shiftedCp, baseCp, m[6])
  }

  const parts = params === '' ? [] : params.split(';')
  if (finalByte === '~') {
    const keyNum = Number.parseInt((parts[0] ?? '').split(':')[0] ?? '', 10)
    const { mod, eventType } = parseCsiModAndEvent(parts[1])
    if (eventType === 3) return null
    if (keyNum === 27 && parts[2] !== undefined) {
      const cp = Number.parseInt(parts[2].split(':')[0] ?? '', 10)
      return Number.isFinite(cp) ? mapKittyCsiU(cp, mod) : null
    }
    switch (keyNum) {
      case 1:
      case 7:
        return { kind: 'home' }
      case 4:
      case 8:
        return { kind: 'end' }
      case 3:
        return { kind: 'delete' }
      case 5:
        return { kind: 'pageUp' }
      case 6:
        return { kind: 'pageDown' }
      default:
        return null
    }
  }

  if (/^[?>=<]/.test(params)) return null
  if (params !== '' && !/^\d*(?:;\d*(?::\d+)?)?$/.test(params)) return null

  const { mod, eventType } = parseCsiModAndEvent(parts[1])
  if (eventType === 3) return null
  const modBits = Math.max(0, mod - 1)
  const alt = (modBits & 2) !== 0
  const ctrl = (modBits & 4) !== 0

  switch (finalByte) {
    case 'A':
      return { kind: 'up' }
    case 'B':
      return { kind: 'down' }
    case 'C':
      return { kind: 'right' }
    case 'D':
      return { kind: 'left' }
    case 'H':
      return { kind: 'home' }
    case 'F':
      return { kind: 'end' }
    case 'Z':
      return !alt && !ctrl ? { kind: 'tab' } : null
    default:
      return null
  }
}

function mapSs3Sequence(finalByte: string): BtwKey | null {
  switch (finalByte) {
    case 'A':
      return { kind: 'up' }
    case 'B':
      return { kind: 'down' }
    case 'C':
      return { kind: 'right' }
    case 'D':
      return { kind: 'left' }
    case 'H':
      return { kind: 'home' }
    case 'F':
      return { kind: 'end' }
    case 'M':
      return { kind: 'enter' }
    case 'I':
      return { kind: 'tab' }
    default:
      return null
  }
}

function mapC0Control(code: number): BtwKey | null {
  switch (code) {
    case 0x01:
      return { kind: 'ctrl+a' }
    case 0x03:
      return { kind: 'ctrl+c' }
    case 0x04:
      return { kind: 'ctrl+d' }
    case 0x05:
      return { kind: 'ctrl+e' }
    case 0x08:
    case 0x7f:
      return { kind: 'backspace' }
    case 0x09:
      return { kind: 'tab' }
    case 0x0a:
      return { kind: 'newline' }
    case 0x0b:
      return { kind: 'ctrl+k' }
    case 0x0d:
      return { kind: 'enter' }
    case 0x0e:
      return { kind: 'ctrl+n' }
    case 0x0f:
      return { kind: 'ctrl+o' }
    case 0x10:
      return { kind: 'ctrl+p' }
    case 0x15:
      return { kind: 'ctrl+u' }
    case 0x16:
      return { kind: 'ctrl+v' }
    case 0x1b:
      return { kind: 'escape' }
    default:
      return null
  }
}

export type BtwKeyParserOptions = {
  readonly escapeTimeoutMs?: number | undefined
  readonly scheduleFlush?: ((fn: () => void, ms: number) => () => void) | undefined
}

/**
 * 确定性流式解键器：统一解析 Bracketed Paste、ECMA-48 CSI、Kitty CSI-u、SS3、裸 Esc 与多字节 UTF-8 字素，
 * 不依赖 `node:readline` 的 500ms `escapeCodeTimeout` 隐式状态机。
 */
export function createBtwKeyParser(onKey: (key: BtwKey) => void, options?: BtwKeyParserOptions) {
  const escapeTimeoutMs = options?.escapeTimeoutMs ?? DEFAULT_ESCAPE_TIMEOUT_MS
  const scheduleFlush =
    options?.scheduleFlush ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      return () => clearTimeout(timer)
    })

  const utf8Decoder = new StringDecoder('utf8')
  let inPaste = false
  let pasteAcc = ''
  let carry = ''
  let lastWasCarriageReturn = false
  let cancelCarryFlush: (() => void) | null = null

  const clearCarryTimer = (): void => {
    if (cancelCarryFlush !== null) {
      cancelCarryFlush()
      cancelCarryFlush = null
    }
  }

  const emitPlainText = (text: string): void => {
    if (text === '') return
    // eslint-disable-next-line no-control-regex
    const safe = text.replace(/[\u0080-\u009f]/g, '').replace(/[\ud800-\udfff]/gu, '')
    if (safe === '') return
    for (const { segment } of GRAPHEME_SEGMENTER.segment(safe)) {
      if (segment !== '') onKey({ kind: 'text', text: segment })
    }
  }

  const feedNonPaste = (segment: string): void => {
    let i = 0
    let textStart = -1

    const flushPlain = (end: number): void => {
      if (textStart !== -1 && end > textStart) {
        emitPlainText(segment.slice(textStart, end))
      }
      textStart = -1
    }

    while (i < segment.length) {
      const code = segment.charCodeAt(i)
      if (lastWasCarriageReturn) {
        lastWasCarriageReturn = false
        if (code === 0x0a) {
          i += 1
          continue
        }
      }

      if (code === 0x9b) {
        flushPlain(i)
        let j = i + 1
        while (j < segment.length && segment.charCodeAt(j) >= 0x30 && segment.charCodeAt(j) <= 0x3f) {
          j += 1
        }
        const paramsEnd = j
        while (j < segment.length && segment.charCodeAt(j) >= 0x20 && segment.charCodeAt(j) <= 0x2f) {
          j += 1
        }
        const interEnd = j
        if (j < segment.length && segment.charCodeAt(j) >= 0x40 && segment.charCodeAt(j) <= 0x7e) {
          const mapped = mapCsiSequence(
            segment.slice(i + 1, paramsEnd),
            segment.slice(paramsEnd, interEnd),
            segment[j]!,
          )
          if (mapped !== null) onKey(mapped)
          i = j + 1
          continue
        }
        i = j
        continue
      }

      if (code === 0x1b) {
        flushPlain(i)
        const next = segment[i + 1]
        if (next === '[') {
          let j = i + 2
          while (j < segment.length && segment.charCodeAt(j) >= 0x30 && segment.charCodeAt(j) <= 0x3f) {
            j += 1
          }
          const paramsEnd = j
          while (j < segment.length && segment.charCodeAt(j) >= 0x20 && segment.charCodeAt(j) <= 0x2f) {
            j += 1
          }
          const interEnd = j
          if (j < segment.length && segment.charCodeAt(j) >= 0x40 && segment.charCodeAt(j) <= 0x7e) {
            const mapped = mapCsiSequence(
              segment.slice(i + 2, paramsEnd),
              segment.slice(paramsEnd, interEnd),
              segment[j]!,
            )
            if (mapped !== null) onKey(mapped)
            i = j + 1
            continue
          }
          // 已冲刷的不完整 `ESC [` 孤立前缀直接丢弃
          i = j
          continue
        }

        if (next === 'O') {
          const third = segment[i + 2]
          if (third !== undefined && /[A-Za-z]/.test(third)) {
            const mapped = mapSs3Sequence(third)
            if (mapped !== null) onKey(mapped)
            i += 3
            continue
          }
          // 已冲刷的孤立 `ESC O`（如 Alt+Shift+O）忽略
          i += 2
          continue
        }

        if (next === '\r' || next === '\n') {
          onKey({ kind: 'newline' })
          i += 2
          continue
        }

        if (next === '\u007f' || next === '\u0008') {
          onKey({ kind: 'backspace' })
          i += 2
          continue
        }

        if (next !== undefined) {
          const nextCode = segment.charCodeAt(i + 1)
          // 传统终端单字节 Alt+<ASCII 可见字符> 组合键（非第二个 ESC，且非中文等 > 0x7f 字符）
          if (nextCode >= 0x20 && nextCode <= 0x7e) {
            i += 2
            continue
          }
        }

        // 独立裸 Esc（含连续两次 Esc `\x1b\x1b` 的前一个，或 `\x1b你好` 的 Esc）
        onKey({ kind: 'escape' })
        i += 1
        continue
      }

      if (code < 0x20 || code === 0x7f) {
        flushPlain(i)
        // CRLF (`\r\n`) 合并为一次回车（含跨 chunk 分块边界的 `\r` + `\n`）
        if (code === 0x0d) {
          onKey({ kind: 'enter' })
          if (segment[i + 1] === '\n') {
            i += 2
          } else {
            i += 1
            if (i === segment.length) lastWasCarriageReturn = true
          }
          continue
        }
        const mapped = mapC0Control(code)
        if (mapped !== null) onKey(mapped)
        i += 1
        continue
      }

      if (textStart === -1) textStart = i
      i += 1
    }

    flushPlain(segment.length)
  }

  const flushCarry = (): void => {
    clearCarryTimer()
    if (carry === '') return
    const pending = carry
    carry = ''
    if (pending === '\u001b') {
      onKey({ kind: 'escape' })
    } else {
      feedNonPaste(pending)
    }
  }

  const armCarryTimer = (): void => {
    clearCarryTimer()
    if (carry === '' || escapeTimeoutMs < 0) return
    cancelCarryFlush = scheduleFlush(() => {
      cancelCarryFlush = null
      flushCarry()
    }, escapeTimeoutMs)
  }

  const processText = (incoming: string): void => {
    if (incoming === '') {
      if (carry !== '') armCarryTimer()
      return
    }
    let data = carry + incoming
    carry = ''

    while (data.length > 0) {
      if (inPaste) {
        pasteAcc += data
        data = ''
        const endIdx = pasteAcc.indexOf(PASTE_END)
        if (endIdx === -1) {
          return
        }
        const pasted = pasteAcc.slice(0, endIdx).replace(/[\ud800-\udfff]/gu, '')
        data = pasteAcc.slice(endIdx + PASTE_END.length)
        pasteAcc = ''
        inPaste = false
        lastWasCarriageReturn = false
        onKey({ kind: 'paste', text: pasted })
        continue
      }

      const startIdx = data.indexOf(PASTE_START)
      if (startIdx !== -1) {
        feedNonPaste(data.slice(0, startIdx))
        lastWasCarriageReturn = false
        data = data.slice(startIdx + PASTE_START.length)
        inPaste = true
        pasteAcc = ''
        continue
      }

      // 尾部可能是独立裸 Esc 或截断在分块边界上的 `\x1b[200~` / ECMA-48 CSI / SS3 序列
      const pastePrefix = trailingPrefixLength(data, PASTE_START)
      const incompleteEsc = /(?:\u001b(?:\[[\x30-\x3f]*[\x20-\x2f]*|O)?|\u009b[\x30-\x3f]*[\x20-\x2f]*)$/.exec(data)
      const holdLen = Math.max(
        pastePrefix,
        incompleteEsc === null ? 0 : incompleteEsc[0].length,
      )
      if (holdLen > 0) {
        feedNonPaste(data.slice(0, data.length - holdLen))
        lastWasCarriageReturn = false
        carry = data.slice(data.length - holdLen)
        armCarryTimer()
        return
      }

      feedNonPaste(data)
      return
    }
  }

  const push = (chunk: string | Buffer): void => {
    clearCarryTimer()
    const decoded = typeof chunk === 'string' ? chunk : utf8Decoder.write(chunk)
    processText(decoded)
  }

  const close = (): void => {
    clearCarryTimer()
    const remainingUtf8 = utf8Decoder.end()
    if (remainingUtf8 !== '') {
      processText(remainingUtf8)
      clearCarryTimer()
    }
    if (inPaste && pasteAcc !== '') {
      onKey({ kind: 'paste', text: pasteAcc.replace(/[\ud800-\udfff]/gu, '') })
      pasteAcc = ''
      inPaste = false
    } else if (carry !== '') {
      flushCarry()
    }
    lastWasCarriageReturn = false
  }

  return { push, close }
}

export function parseBtwKeys(input: string): readonly BtwKey[] {
  const keys: BtwKey[] = []
  const parser = createBtwKeyParser((key) => {
    const prev = keys.at(-1)
    if (key.kind === 'text' && prev?.kind === 'text') {
      keys[keys.length - 1] = { kind: 'text', text: prev.text + key.text }
    } else {
      keys.push(key)
    }
  })
  parser.push(input)
  parser.close()
  return keys
}

export type BtwScreenHost = {
  readonly stdin: NodeJS.ReadStream
  readonly stdout: NodeJS.WriteStream
  readonly shell: Shell
  readonly columns: () => number
  readonly rows: () => number
  readonly theme?: (() => ThemeTokens) | undefined
  readonly signal?: AbortSignal | undefined
}

export async function runBtwScreen(host: BtwScreenHost): Promise<void> {
  const { stdin, stdout, shell } = host
  let queued: BtwKey[] = []
  let awake: (() => void) | null = null
  let dirty = false
  let closing = false

  const nudge = (): void => {
    dirty = true
    const go = awake
    awake = null
    go?.()
  }

  const parser = createBtwKeyParser((key) => {
    queued.push(key)
    nudge()
  })
  const onData = (chunk: Buffer | string): void => {
    try {
      parser.push(chunk)
    } catch {
      cleanup()
      closing = true
      nudge()
    }
  }
  const onStreamEnd = (): void => {
    cleanup()
    closing = true
    nudge()
  }

  const raw = (on: boolean): void => {
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(on)
  }

  let cleaned = false
  let unsubscribe: (() => void) | undefined

  const signals: readonly NodeJS.Signals[] =
    host.signal === undefined ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : []
  const signalListeners = signals.map((signal) => {
    const handler = (): void => {
      cleanup()
      closing = true
      nudge()
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    }
    process.on(signal, handler)
    return [signal, handler] as const
  })

  const detachSignals = (): void => {
    for (const [signal, handler] of signalListeners) {
      process.off(signal, handler)
    }
  }

  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    detachSignals()
    host.signal?.removeEventListener('abort', onStreamEnd)
    try {
      parser.close()
    } catch {
      // 终端关闭/解析器收尾异常时继续执行其余清理，避免泄漏监听与备用屏状态
    }
    stdin.off('data', onData)
    for (const ev of ['end', 'close', 'error'] as const) stdin.off(ev, onStreamEnd)
    stdout.off('resize', nudge)
    unsubscribe?.()
    try {
      raw(false)
    } catch {
      // 终端已断开（如 EIO）时忽略恢复失败，继续尝试清理其余状态
    }
    // 不得调用 stdin.pause()：Ink resumeInput 不调用 resume()，暂停流会导致回到主屏后无法接收按键。
    try {
      stdout.write(DISABLE_KITTY + DISABLE_PASTE + SHOW_CURSOR + EXIT_ALT)
    } catch {
      // stdout 断开或抛出 EIO 时忽略，避免挂死退出流程
    }
  }

  try {
    try {
      stdout.write(ENTER_ALT + ENABLE_PASTE + ENABLE_KITTY)
      raw(true)
    } catch {
      return
    }
    stdin.resume()
    stdin.on('data', onData)
    for (const ev of ['end', 'close', 'error'] as const) stdin.on(ev, onStreamEnd)
    host.signal?.addEventListener('abort', onStreamEnd, { once: true })
    stdout.on('resize', nudge)
    unsubscribe = shell.subscribe(nudge)

    if (stdin.readableEnded === true || stdin.destroyed === true || host.signal?.aborted === true) {
      closing = true
    }

    for (;;) {
      dirty = false
      if (shell.getBtw() === null) break

      const columns = Math.max(1, stdout.columns ?? host.columns())
      const screenRows = Math.max(1, stdout.rows ?? host.rows())

      const keys = queued
      queued = []
      for (const key of keys) {
        const result = shell.btwKey(key, { columns, screenRows })
        if (result === 'close') {
          closing = true
          break
        }
      }
      if (closing) break

      const btwState = shell.getBtw()
      if (btwState === null) break

      const mainView = shell.getView()
      const theme =
        host.theme?.() ??
        resolveTheme({
          mode: mainView.themeMode,
          preset: mainView.themePreset,
        })

      const frame = renderBtwFrame({
        state: btwState,
        mainView,
        isConnected: mainView.status.state !== 'lost',
        columns,
        screenRows,
        theme,
      })
      try {
        stdout.write(frame.ansi)
      } catch {
        closing = true
        break
      }

      if (dirty || queued.length > 0) continue

      await new Promise<void>((resolve) => {
        awake = resolve
      })
    }
  } finally {
    cleanup()
  }
}
