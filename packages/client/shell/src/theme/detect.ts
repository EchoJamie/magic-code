/**
 * Terminal appearance and color-capability detection (`COLORFGBG` + 40ms OSC 11 query).
 * Falls back cleanly to `'dark'` on timeout or non-TTY streams without blocking startup.
 */

const OSC_11_QUERY = '\u001b]11;?\u0007'
const DEFAULT_OSC_TIMEOUT_MS = 40

/** True when `NO_COLOR` is set (non-empty) or `TERM=dumb`. */
export function isNoColorEnv(env: Record<string, string | undefined> = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return true
  return env.TERM === 'dumb'
}

/**
 * Parse `COLORFGBG` (e.g. `15;0` or `0;default;15`) into `'dark' | 'light' | null`.
 * Standard ANSI background indices: 0..6 and 8 are dark; 7 and 9..15 are light.
 */
export function parseColorFgBg(value: string | undefined): 'dark' | 'light' | null {
  if (value === undefined || value.trim() === '') return null
  const parts = value.split(';').map((part) => part.trim()).filter((part) => part !== '')
  const last = parts[parts.length - 1]
  if (last === undefined) return null
  const bg = Number.parseInt(last, 10)
  if (!Number.isFinite(bg) || bg < 0 || bg > 15) return null
  return bg === 7 || bg >= 9 ? 'light' : 'dark'
}

/**
 * Parse an OSC 11 terminal background color response (`\x1b]11;rgb:RRRR/GGGG/BBBB[\x07|\x1b\\]`).
 * Supports 1-to-4 hex digit channel encodings and classifies luminance using Rec. 709 luma.
 */
export function parseOsc11Response(chunk: string): 'dark' | 'light' | null {
  const match = /\u001b\]11;rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\u0007|\u001b\\)/.exec(chunk)
  if (match === null) return null

  const rHex = match[1]
  const gHex = match[2]
  const bHex = match[3]
  if (rHex === undefined || gHex === undefined || bHex === undefined) return null

  const normalizeChannel = (hex: string): number => {
    const max = (1 << (hex.length * 4)) - 1
    return Number.parseInt(hex, 16) / max
  }

  const r = normalizeChannel(rHex)
  const g = normalizeChannel(gHex)
  const b = normalizeChannel(bHex)
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luminance > 0.5 ? 'light' : 'dark'
}

export type DetectAppearanceOptions = {
  readonly stdin?: NodeJS.ReadStream | undefined
  readonly stdout?: NodeJS.WriteStream | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly timeoutMs?: number | undefined
}

/**
 * Detect whether the host terminal uses a dark or light background.
 * Checks `COLORFGBG` synchronously first, then sends a bounded 40ms OSC 11 probe on TTYs.
 */
export async function detectTerminalAppearance(
  options: DetectAppearanceOptions = {},
): Promise<'dark' | 'light'> {
  const env = options.env ?? process.env
  const fromEnv = parseColorFgBg(env.COLORFGBG)
  if (fromEnv !== null) return fromEnv

  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  if (stdin.isTTY !== true || stdout.isTTY !== true || typeof stdin.setRawMode !== 'function') {
    return 'dark'
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_OSC_TIMEOUT_MS
  const wasRaw = stdin.isRaw === true

  return await new Promise<'dark' | 'light'>((resolve) => {
    let settled = false
    let buffer = ''

    const finish = (appearance: 'dark' | 'light'): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stdin.off('data', onData)
      if (!wasRaw) {
        try {
          stdin.setRawMode(false)
        } catch {
          // Ignore teardown errors if stream already closed.
        }
      }
      resolve(appearance)
    }

    const onData = (data: Buffer | string): void => {
      buffer += typeof data === 'string' ? data : data.toString('utf8')
      const parsed = parseOsc11Response(buffer)
      if (parsed !== null) finish(parsed)
    }

    const timer = setTimeout(() => finish('dark'), timeoutMs)

    try {
      if (!wasRaw) stdin.setRawMode(true)
      stdin.on('data', onData)
      stdout.write(OSC_11_QUERY)
    } catch {
      finish('dark')
    }
  })
}
