/**
 * `/btw` 旁路快问备用屏终端宿主（`CSI ?1049h` / `CSI ?1049l`）。
 *
 * 通过 Ink `suspendTerminal` 独占终端视口：
 * - 不启用任何鼠标捕获（100% 保留终端原生鼠标拖选复制）；
 * - 显式开启 Bracketed Paste（`?2004h`）与 Kitty 键位消歧（`CSI >1u`），退出时对称还原；
 * - 清理时绝不调用 `stdin.pause()`，防止归还主界面后键盘失焦；
 * - 注册 `SIGTERM`/`SIGINT`/`SIGHUP` 与 `finally` 幂等恢复主缓冲与光标。
 */

import { emitKeypressEvents, type Key } from 'node:readline'
import { PassThrough } from 'node:stream'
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
    if (codepoint >= 32 && codepoint < 57344) {
      const ch = String.fromCodePoint(codepoint).toLowerCase()
      switch (ch) {
        case 'a':
          return { kind: 'ctrl+a' }
        case 'e':
          return { kind: 'ctrl+e' }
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
      const cps = associatedText
        .split(':')
        .map((part) => Number.parseInt(part, 10))
        .filter((n) => Number.isFinite(n) && n >= 32 && (n < 57344 || n > 63743))
      if (cps.length > 0) {
        return { kind: 'text', text: String.fromCodePoint(...cps) }
      }
    }
    const keypad = mapKittyKeypadPrintable(codepoint)
    if (keypad !== null) return { kind: 'text', text: keypad }
    if (codepoint >= 57344 && codepoint <= 63743) return null
    if (codepoint >= 32 && codepoint <= 0x10ffff) {
      if (codepoint >= 97 && codepoint <= 122) {
        const upper = shift !== capsLock
        return { kind: 'text', text: String.fromCodePoint(upper ? codepoint - 32 : codepoint) }
      }
      if (shift && shiftedCodepoint !== undefined && shiftedCodepoint >= 32) {
        return { kind: 'text', text: String.fromCodePoint(shiftedCodepoint) }
      }
      const ch = String.fromCodePoint(codepoint)
      return { kind: 'text', text: shift !== capsLock ? ch.toUpperCase() : ch }
    }
  }

  return null
}

function mapReadlineKey(text: string | undefined, key: Key): BtwKey | null {
  if (key.ctrl === true) {
    switch (key.name) {
      case 'a':
        return { kind: 'ctrl+a' }
      case 'e':
        return { kind: 'ctrl+e' }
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

  if (key.meta === true && (key.name === 'return' || key.name === 'enter')) {
    return { kind: 'newline' }
  }
  if (key.shift === true && (key.name === 'return' || key.name === 'enter')) {
    return { kind: 'newline' }
  }
  if (key.name === 'enter') {
    // Node readline maps bare '\n' to key.name === 'enter' and '\r' to key.name === 'return'.
    return { kind: 'newline' }
  }
  if (key.name === 'return') {
    return { kind: 'enter' }
  }
  if (key.name === 'tab' && !key.meta) return { kind: 'tab' }

  switch (key.name) {
    case 'up':
      return { kind: 'up' }
    case 'down':
      return { kind: 'down' }
    case 'left':
      return { kind: 'left' }
    case 'right':
      return { kind: 'right' }
    case 'home':
      return { kind: 'home' }
    case 'end':
      return { kind: 'end' }
    case 'pageup':
      return { kind: 'pageUp' }
    case 'pagedown':
      return { kind: 'pageDown' }
    case 'backspace':
      return { kind: 'backspace' }
    case 'delete':
      return { kind: 'delete' }
    case 'escape':
      return { kind: 'escape' }
  }

  if (
    key.meta === true ||
    key.sequence?.includes('\u001b') === true ||
    text === undefined ||
    /[\x00-\x1f\x7f]/.test(text)
  ) {
    return null
  }
  return { kind: 'text', text }
}

export type BtwKeyParserOptions = {
  readonly escapeTimeoutMs?: number | undefined
  readonly scheduleFlush?: ((fn: () => void, ms: number) => () => void) | undefined
}

/** 流式解键器：前置拦截 Bracketed Paste、焦点上报与 Kitty CSI-u，其余交由 readline 解码。 */
export function createBtwKeyParser(onKey: (key: BtwKey) => void, options?: BtwKeyParserOptions) {
  const escapeTimeoutMs = options?.escapeTimeoutMs ?? DEFAULT_ESCAPE_TIMEOUT_MS
  const scheduleFlush =
    options?.scheduleFlush ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      return () => clearTimeout(timer)
    })

  const utf8Decoder = new StringDecoder('utf8')
  const stream = new PassThrough()
  emitKeypressEvents(stream)
  stream.on('keypress', (text: string | undefined, key: Key) => {
    const mapped = mapReadlineKey(text, key)
    if (mapped !== null) onKey(mapped)
  })

  let inPaste = false
  let pasteAcc = ''
  let carry = ''
  let cancelCarryFlush: (() => void) | null = null

  const clearCarryTimer = (): void => {
    if (cancelCarryFlush !== null) {
      cancelCarryFlush()
      cancelCarryFlush = null
    }
  }

  const feedNonPaste = (segment: string): void => {
    if (segment === '') return
    // 剥离终端焦点上报（DECSET 1004: CSI I / CSI O）与 Kitty 抬键事件（:3）避免漏进输入草稿
    const cleaned = segment
      .replace(/\u001b\[[IO]/g, '')
      .replace(/\u001b\[\d+(?::\d*)*;\d*:3[A-Za-z~]/g, '')
    if (cleaned === '') return

    const pattern =
      /\u001b\[(\d+)(?::(\d*))?(?::(\d*))?(?:;(\d*)(?::(\d+))?)?(?:;([\d:]*))?u|\u001b\r/g
    let lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(cleaned)) !== null) {
      if (match.index > lastIndex) {
        stream.write(cleaned.slice(lastIndex, match.index))
      }
      if (match[0] === '\u001b\r') {
        onKey({ kind: 'newline' })
      } else {
        const eventType =
          match[5] === undefined || match[5] === '' ? 1 : Number.parseInt(match[5], 10)
        if (eventType !== 3) {
          const cp = Number.parseInt(match[1]!, 10)
          const shiftedCp =
            match[2] === undefined || match[2] === '' ? undefined : Number.parseInt(match[2], 10)
          const mod =
            match[4] === undefined || match[4] === '' ? 1 : Number.parseInt(match[4], 10)
          const kittyKey = mapKittyCsiU(cp, mod, shiftedCp, match[6])
          if (kittyKey !== null) onKey(kittyKey)
        }
      }
      lastIndex = pattern.lastIndex
    }
    if (lastIndex < cleaned.length) {
      stream.write(cleaned.slice(lastIndex))
    }
  }

  const flushCarry = (): void => {
    clearCarryTimer()
    if (carry === '') return
    const pending = carry
    carry = ''
    if (pending === '\u001b') {
      // 直接发出 escape，绕开 node:readline 内置的 500ms escapeCodeTimeout，避免吞掉紧随其后的按键（如 q）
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
        const pasted = pasteAcc.slice(0, endIdx)
        data = pasteAcc.slice(endIdx + PASTE_END.length)
        pasteAcc = ''
        inPaste = false
        onKey({ kind: 'paste', text: pasted })
        continue
      }

      const startIdx = data.indexOf(PASTE_START)
      if (startIdx !== -1) {
        feedNonPaste(data.slice(0, startIdx))
        data = data.slice(startIdx + PASTE_START.length)
        inPaste = true
        pasteAcc = ''
        continue
      }

      // 尾部可能是独立裸 Esc 或截断在分块边界上的 `\x1b[200~` / CSI / SS3 序列
      const pastePrefix = trailingPrefixLength(data, PASTE_START)
      const incompleteEsc = /\u001b(?:\[[0-9;:<=>?]*|O)?$/.exec(data)
      const holdLen = Math.max(
        pastePrefix,
        incompleteEsc === null ? 0 : incompleteEsc[0].length,
      )
      if (holdLen > 0) {
        feedNonPaste(data.slice(0, data.length - holdLen))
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
      onKey({ kind: 'paste', text: pasteAcc })
      pasteAcc = ''
      inPaste = false
    } else if (carry !== '') {
      flushCarry()
    }
    stream.destroy()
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
    parser.push(chunk)
  }

  const raw = (on: boolean): void => {
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(on)
  }

  let cleaned = false
  let unsubscribe: (() => void) | undefined

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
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
    parser.close()
    stdin.off('data', onData)
    stdout.off('resize', nudge)
    unsubscribe?.()
    raw(false)
    // 不得调用 stdin.pause()：Ink resumeInput 不调用 resume()，暂停流会导致回到主屏后无法接收按键。
    stdout.write(DISABLE_KITTY + DISABLE_PASTE + SHOW_CURSOR + EXIT_ALT)
  }

  stdout.write(ENTER_ALT + ENABLE_PASTE + ENABLE_KITTY)
  raw(true)
  stdin.resume()
  stdin.on('data', onData)
  stdout.on('resize', nudge)
  unsubscribe = shell.subscribe(nudge)

  try {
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
      stdout.write(frame.ansi)

      if (dirty || queued.length > 0) continue

      await new Promise<void>((resolve) => {
        awake = resolve
      })
    }
  } finally {
    cleanup()
  }
}
