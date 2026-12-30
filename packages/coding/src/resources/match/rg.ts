/**
 * Tier 1（PATH `rg`）后端 —— 探测 `rg` 二进制并以流式 `--files` / `--json` 执行匹配。
 *
 * 当 `rg` 不可用或因 JS 正则特性（如环视/反向引用）零命中报错时返回 `null`，交由上层回落 Tier 2/3。
 */

import type { MatchHit } from '@magic/protocol'
import { isAbsolute, join } from 'node:path'
import {
  MAX_GREP_FILE_BYTES,
  drainText,
  getMatchBackendOverride,
  hasDotOrSkippedSegment,
  hasSkippedSegment,
  isSafeRegularFile,
  killProcessSafely,
  matchesIncludeFilter,
  relativeFromStart,
  sortHitsByPath,
  streamDelimited,
  stripCarriageReturn,
} from './common.ts'

type RgProbeCache = {
  readonly pathEnv: string
  readonly rgPath: string | null
}

let rgProbeCache: RgProbeCache | undefined

/** 仅用于测试：清空 `rg` PATH 探测缓存。 */
export function resetRgProbeCacheForTest(): void {
  rgProbeCache = undefined
}

/** 探测 PATH 上的 `rg` 二进制（按 `PATH` 缓存）。 */
export function resolveRgBinary(): string | null {
  const override = getMatchBackendOverride()
  if (override?.rgPath !== undefined) return override.rgPath
  const pathEnv = process.env.PATH ?? ''
  if (rgProbeCache !== undefined && rgProbeCache.pathEnv === pathEnv) {
    return rgProbeCache.rgPath
  }
  const resolved = Bun.which('rg', { PATH: pathEnv }) ?? null
  rgProbeCache = { pathEnv, rgPath: resolved }
  return resolved
}

function isSimplePositiveGlob(pattern: string): boolean {
  return (
    pattern !== '' &&
    !pattern.startsWith('!') &&
    !pattern.startsWith('/') &&
    !pattern.startsWith('./') &&
    !pattern.includes('..') &&
    !pattern.includes('\\') &&
    !pattern.includes('[') &&
    !pattern.includes('{')
  )
}

function safeRgGlobForModeGlob(pattern: string): string | undefined {
  if (!isSimplePositiveGlob(pattern)) return undefined
  if (pattern.startsWith('**/')) return pattern
  return `/${pattern}`
}

function safeRgIncludeGlob(include: string): string | undefined {
  if (!isSimplePositiveGlob(include)) return undefined
  return include.includes('/') ? `/${include}` : include
}

async function runRgStream(
  args: readonly string[],
  delimiter: number,
  signal: AbortSignal | undefined,
  onRecord: (record: string) => 'continue' | 'stop' | Promise<'continue' | 'stop'>,
  hasHits: () => boolean,
): Promise<'ok' | 'aborted' | 'fallback'> {
  const rgPath = resolveRgBinary()
  if (rgPath === null) return 'fallback'

  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    proc = Bun.spawn([rgPath, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    })
  } catch {
    if (getMatchBackendOverride()?.rgPath === undefined) rgProbeCache = undefined
    return 'fallback'
  }

  let aborted = false
  let stoppedEarly = false
  const onAbort = (): void => {
    aborted = true
    killProcessSafely(proc)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()

  try {
    const stderrPromise = drainText(proc.stderr)
    await streamDelimited(proc.stdout, delimiter, async (record) => {
      if (aborted || signal?.aborted) return false
      const next = await onRecord(record)
      if (next === 'stop') {
        stoppedEarly = true
        killProcessSafely(proc)
        return false
      }
      return true
    })

    if (aborted || stoppedEarly || signal?.aborted) {
      killProcessSafely(proc)
      await proc.exited.catch(() => {})
      await stderrPromise.catch(() => {})
      return aborted || signal?.aborted ? 'aborted' : 'ok'
    }

    const [exitCode] = await Promise.all([proc.exited, stderrPromise])
    if (exitCode !== 0 && exitCode !== 1 && !hasHits()) {
      return 'fallback'
    }
    return 'ok'
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function globWithRg(
  start: string,
  pattern: string,
  glob: Bun.Glob,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[] | null> {
  const args = ['--files', '--null', '--no-config', '--glob=!.git', '--glob=!node_modules']
  const userGlob = safeRgGlobForModeGlob(pattern)
  if (userGlob !== undefined) args.push(`--glob=${userGlob}`)
  args.push('--', start)

  const hits: MatchHit[] = []
  const status = await runRgStream(
    args,
    0x00,
    signal,
    async (rawPath) => {
      if (rawPath === '') return 'continue'
      const absPath = isAbsolute(rawPath) ? rawPath : join(start, rawPath)
      const rel = relativeFromStart(start, absPath).replace(/^\.\//, '')
      if (rel === '' || rel.startsWith('../')) return 'continue'
      if (hasDotOrSkippedSegment(rel)) return 'continue'
      if (!glob.match(rel)) return 'continue'
      if (!(await isSafeRegularFile(absPath))) return 'continue'

      hits.push({ path: absPath })
      return hits.length >= limit ? 'stop' : 'continue'
    },
    () => hits.length > 0,
  )

  return status === 'fallback' ? null : sortHitsByPath(hits)
}

type RgTextField = { readonly text?: string; readonly bytes?: string }

function extractRgFieldText(field: RgTextField | undefined): string | undefined {
  if (field === undefined) return undefined
  if (typeof field.text === 'string') return field.text
  if (typeof field.bytes === 'string') {
    const buf = Buffer.from(field.bytes, 'base64')
    if (buf.includes(0)) return undefined
    return buf.toString('utf8')
  }
  return undefined
}

function extractRgLineText(field: RgTextField | undefined): string | undefined {
  const raw = extractRgFieldText(field)
  if (raw === undefined || raw.includes('\0')) return undefined
  const withoutLf = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  return stripCarriageReturn(withoutLf)
}

function byteOffsetToUtf16Column(lineText: string, byteOffset: number): number {
  if (byteOffset <= 0) return 1
  const buf = Buffer.from(lineText, 'utf8')
  const clamped = Math.min(byteOffset, buf.length)
  return buf.subarray(0, clamped).toString('utf8').length + 1
}

type RgJsonMessage = {
  readonly type?: string
  readonly data?: {
    readonly path?: RgTextField
    readonly lines?: RgTextField
    readonly line_number?: number
    readonly submatches?: ReadonlyArray<{ readonly start?: number }>
  }
}

export async function grepWithRg(
  start: string,
  pattern: string,
  regex: RegExp,
  includeGlob: Bun.Glob | undefined,
  includePattern: string | undefined,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[] | null> {
  const args = [
    '--json',
    '--hidden',
    '--case-sensitive',
    '--no-config',
    '--max-filesize',
    String(MAX_GREP_FILE_BYTES),
    '--max-count',
    String(limit),
    '--glob=!.git',
    '--glob=!node_modules',
  ]
  if (ctx > 0) args.push('--context', String(ctx))
  if (includePattern !== undefined) {
    const rgInclude = safeRgIncludeGlob(includePattern)
    if (rgInclude !== undefined) args.push(`--glob=${rgInclude}`)
  }
  args.push('--', pattern, start)

  let matchCount = 0
  let limitReached = false
  let lastAcceptedFile = ''
  let lastAcceptedLine = 0
  const hits: MatchHit[] = []

  const status = await runRgStream(
    args,
    0x0a,
    signal,
    (line) => {
      const trimmed = line.trim()
      if (trimmed === '') return 'continue'

      let msg: RgJsonMessage
      try {
        msg = JSON.parse(trimmed) as RgJsonMessage
      } catch {
        return 'continue'
      }

      if (msg.type === 'begin' || msg.type === 'end') {
        return limitReached ? 'stop' : 'continue'
      }

      if (msg.type !== 'match' && msg.type !== 'context') return 'continue'
      const data = msg.data
      if (data === undefined || typeof data.line_number !== 'number') return 'continue'

      const rawPath = extractRgFieldText(data.path)
      if (rawPath === undefined) return 'continue'
      const absPath = isAbsolute(rawPath) ? rawPath : join(start, rawPath)
      const rel = relativeFromStart(start, absPath).replace(/^\.\//, '')
      if (rel === '' || rel.startsWith('../') || hasSkippedSegment(rel)) return 'continue'
      if (!matchesIncludeFilter(start, absPath, includeGlob, includePattern, false)) return 'continue'

      const lineText = extractRgLineText(data.lines)
      if (lineText === undefined) return 'continue'

      if (msg.type === 'context') {
        if (limitReached && (absPath !== lastAcceptedFile || data.line_number > lastAcceptedLine + ctx)) {
          return 'stop'
        }
        hits.push({ path: absPath, line: data.line_number, text: lineText, context: true })
        return 'continue'
      }

      if (limitReached) return 'stop'

      const found = regex.exec(lineText)
      const column = found !== null
        ? found.index + 1
        : byteOffsetToUtf16Column(lineText, data.submatches?.[0]?.start ?? 0)
      hits.push({ path: absPath, line: data.line_number, column, text: lineText })
      matchCount += 1

      if (matchCount >= limit) {
        limitReached = true
        lastAcceptedFile = absPath
        lastAcceptedLine = data.line_number
        if (ctx === 0) return 'stop'
      }
      return 'continue'
    },
    () => hits.length > 0,
  )

  return status === 'fallback' ? null : hits
}
