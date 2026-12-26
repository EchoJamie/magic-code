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

function trailingPrefixLength(text: string, marker: string): number {
  const maxCheck = Math.min(text.length, marker.length - 1)
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (marker.startsWith(text.slice(-len))) return len
  }
  return 0
}

function mapKittyCsiU(codepoint: number, modifier: number): BtwKey | null {
  const modBits = Math.max(0, modifier - 1)
  const shift = (modBits & 1) !== 0
  const alt = (modBits & 2) !== 0
  const ctrl = (modBits & 4) !== 0

  if (codepoint === 27) return { kind: 'escape' }
  if (codepoint === 13) {
    return shift || alt ? { kind: 'newline' } : { kind: 'enter' }
  }
  if (codepoint === 9 && !ctrl && !alt) return { kind: 'tab' }
  if (codepoint === 127 || codepoint === 8) return { kind: 'backspace' }

  if (ctrl) {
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

/** 流式解键器：前置拦截 Bracketed Paste、焦点上报与 Kitty CSI-u，其余交由 readline 解码。 */
export function createBtwKeyParser(onKey: (key: BtwKey) => void) {
  const stream = new PassThrough()
  emitKeypressEvents(stream)
  stream.on('keypress', (text: string | undefined, key: Key) => {
    const mapped = mapReadlineKey(text, key)
    if (mapped !== null) onKey(mapped)
  })

  let inPaste = false
  let pasteAcc = ''
  let carry = ''

  const feedNonPaste = (segment: string): void => {
    if (segment === '') return
    // 剥离终端焦点上报（DECSET 1004: CSI I / CSI O）避免漏进输入草稿
    const cleaned = segment.replace(/\u001b\[[IO]/g, '')
    if (cleaned === '') return

    const pattern = /\u001b\[(\d+)(?:;(\d+))?u|\u001b\r/g
    let lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(cleaned)) !== null) {
      if (match.index > lastIndex) {
        stream.write(cleaned.slice(lastIndex, match.index))
      }
      if (match[0] === '\u001b\r') {
        onKey({ kind: 'newline' })
      } else {
        const cp = Number.parseInt(match[1]!, 10)
        const mod = match[2] === undefined ? 1 : Number.parseInt(match[2], 10)
        const kittyKey = mapKittyCsiU(cp, mod)
        if (kittyKey !== null) onKey(kittyKey)
      }
      lastIndex = pattern.lastIndex
    }
    if (lastIndex < cleaned.length) {
      stream.write(cleaned.slice(lastIndex))
    }
  }

  const push = (chunk: string | Buffer): void => {
    let data = carry + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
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

      // 尾部可能是截断在分块边界上的 `\x1b[200~` 或 CSI-u 序列
      const pastePrefix = trailingPrefixLength(data, PASTE_START)
      const incompleteCsiU = /\u001b\[\d*(?:;\d*)?$/.exec(data)
      const holdLen = Math.max(
        pastePrefix,
        incompleteCsiU !== null && incompleteCsiU[0].length > 1 ? incompleteCsiU[0].length : 0,
      )
      if (holdLen > 0) {
        feedNonPaste(data.slice(0, data.length - holdLen))
        carry = data.slice(data.length - holdLen)
        return
      }

      feedNonPaste(data)
      return
    }
  }

  const close = (): void => {
    if (inPaste && pasteAcc !== '') {
      onKey({ kind: 'paste', text: pasteAcc })
      pasteAcc = ''
      inPaste = false
    } else if (carry !== '') {
      feedNonPaste(carry)
      carry = ''
    }
    stream.destroy()
  }

  return { push, close }
}

export function parseBtwKeys(input: string): readonly BtwKey[] {
  if (input === '\u001b') return [{ kind: 'escape' }]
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

      const columns = Math.max(20, stdout.columns ?? host.columns())
      const screenRows = Math.max(10, stdout.rows ?? host.rows())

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
