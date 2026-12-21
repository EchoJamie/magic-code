/**
 * 匹配原语 —— `match`（**grep / glob 共用一条底**；三层执行策略）。
 *
 * 按优先级自动降级（零内置 `rg` 二进制，保持单包轻量）：
 * 1. **Tier 1（PATH `rg`）**：探测本机 `PATH` 中的 `rg`（按 `PATH` 缓存，测试可覆盖），
 *    利用 ripgrep 原生并发遍历与 `.gitignore` 过滤（`--files` / `--json`）；
 *    若 `rg` 因 JS 正则特性（如环视/反向引用）无法解析而零命中失败，自动回落下一层；
 * 2. **Tier 2（Git 仓内回落）**：若起点位于 Git 仓库内（`git rev-parse --show-toplevel`），
 *    使用 `git ls-files -z --cached --others --exclude-standard` 列出已跟踪与未跟踪且未忽略的文件
 *    （自动遵守嵌套 `.gitignore`、`.git/info/exclude` 与全局排除），再以受限并发按 JS 正则/Glob 过滤；
 * 3. **Tier 3（非 Git 并发遍历 + `.gitignore` 解析）**：受限并发 JS 目录遍历，
 *    沿途逐层解析 `.gitignore` 并裁剪忽略目录。
 *
 * 三层共用同一套起点身份校验（`assertTarget` / `assertIdentity`）、不跟随符号链接、
 * 始终跳过 `.git` 与 `node_modules`、`maxResults` 截断口径与 `AbortSignal` 取消语义（返回已收结果、不抛）。
 */

import type { MatchHit, MatchOptions } from '@magic/protocol'
import type { Dirent } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { readText } from './files.ts'
import { isGitignored, parseGitignore, type GitignoreLayer, type GitignoreRule } from './gitignore.ts'
import { assertIdentity, assertTarget, inspectTarget } from './workspace.ts'

/** 命中上限缺省——条（实现级常量；`grep` 的「输出截断」按它）。 */
const DEFAULT_MAX_RESULTS = 200

/**
 * 单个文件的搜索上限——字节。
 *
 * 超过即**跳过**（不截读）：截读会让大文件尾部的命中静默消失，而「跳过」至少是同一套
 * 名额规则下的行为（`maxResults` 只管命中数，不管扫了多少）。8 MiB 远超任何源码文件。
 */
const MAX_GREP_FILE_BYTES = 8 * 1024 * 1024

/** `.gitignore` 单文件读取上限（防畸形巨文件）。 */
const MAX_GITIGNORE_BYTES = 1024 * 1024

/** Tier 2 / Tier 3 文件读取与目录遍历并发上限。 */
const TRAVERSAL_CONCURRENCY = 16

/** 搜索跳过的目录名——按**段**比（任意一层叫这个名字即跳）。 */
const SKIPPED_DIRS = new Set(['.git', 'node_modules'])

/** Git 子进程需清理的环境变量（避免 pre-commit 等宿主环境串扰临时仓库查询）。 */
const CLEAN_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const

export type MatchBackendOverride = {
  /** 覆盖 `rg` 可执行文件路径；`null` 强制禁用 Tier 1；`undefined` 恢复自动探测。 */
  readonly rgPath?: string | null
  /** `true` 时跳过 Tier 2（Git），直接进入 Tier 3，便于在任意目录下单测 Tier 3。 */
  readonly disableGit?: boolean
}

type RgProbeCache = {
  readonly pathEnv: string
  readonly rgPath: string | null
}

let rgProbeCache: RgProbeCache | undefined
let backendOverride: MatchBackendOverride | undefined

/** 仅用于测试：覆盖后端探测策略，验证 Tier 1 / Tier 2 / Tier 3 行为。 */
export function setMatchBackendOverrideForTest(override: MatchBackendOverride | undefined): void {
  backendOverride = override
}

/** 仅用于测试：清空 `rg` PATH 探测缓存。 */
export function resetRgProbeCacheForTest(): void {
  rgProbeCache = undefined
}

/** 探测 PATH 上的 `rg` 二进制（按 `PATH` 缓存）。 */
export function resolveRgBinary(): string | null {
  if (backendOverride?.rgPath !== undefined) return backendOverride.rgPath
  const pathEnv = process.env.PATH ?? ''
  if (rgProbeCache !== undefined && rgProbeCache.pathEnv === pathEnv) {
    return rgProbeCache.rgPath
  }
  const resolved = Bun.which('rg', { PATH: pathEnv }) ?? null
  rgProbeCache = { pathEnv, rgPath: resolved }
  return resolved
}

/** 匹配一趟——起点已由调用方解析（绝对 · 落根内）。 */
export async function matchIn(
  start: string,
  pattern: string,
  opts: MatchOptions,
): Promise<readonly MatchHit[]> {
  const normalizedStart = normalizeStartPath(start)
  const limit = positiveOr(opts.maxResults, DEFAULT_MAX_RESULTS)

  assertTarget(normalizedStart)

  if (opts.mode === 'glob') {
    await assertDirectory(normalizedStart, pattern)
    const glob = compileGlob(pattern, '模式无效')
    const startTarget = inspectTarget(normalizedStart)
    if (opts.signal?.aborted) {
      assertIdentity(startTarget)
      return []
    }
    const hits = await runGlobTiers(normalizedStart, pattern, glob, limit, opts.signal)
    assertIdentity(startTarget)
    return hits
  }

  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(normalizedStart)
  } catch {
    throw new Error(`搜索失败（${normalizedStart}）：路径不存在——模式 ${pattern}`)
  }

  if (!info.isFile() && !info.isDirectory()) {
    throw new Error(`搜索失败（${normalizedStart}）：既不是文件也不是目录——模式 ${pattern}`)
  }

  const regex = compileRegex(pattern)
  const includeGlob = opts.include === undefined ? undefined : compileGlob(opts.include, '包含模式无效')
  const ctx = opts.context !== undefined && Number.isSafeInteger(opts.context) && opts.context > 0 ? opts.context : 0
  const startTarget = inspectTarget(normalizedStart)

  if (opts.signal?.aborted) {
    assertIdentity(startTarget)
    return []
  }

  const hits = info.isFile()
    ? await grepSingleFile(normalizedStart, regex, includeGlob, ctx, limit, opts.signal)
    : await runGrepTiers(normalizedStart, pattern, regex, includeGlob, opts.include, ctx, limit, opts.signal)

  assertIdentity(startTarget)
  return hits
}

function normalizeStartPath(start: string): string {
  return start.length > 1 && start.endsWith('/') ? start.slice(0, -1) : start
}

function relativeFromStart(start: string, absPath: string): string {
  if (start === '/') return absPath.startsWith('/') ? absPath.slice(1) : absPath
  const prefix = `${start}/`
  return absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath
}

function compileRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern)
  } catch (error) {
    throw new Error(
      `正则无效（${pattern}）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function compileGlob(pattern: string, label: '模式无效' | '包含模式无效'): Bun.Glob {
  try {
    return new Bun.Glob(pattern)
  } catch (error) {
    throw new Error(
      `${label}（${pattern}）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * 起点必须**立得住**——不存在 / 不是目录即抛。
 *
 * 与「坏的子目录跳过」不矛盾：起点是调用方点的名，点错了该响亮说；树深处的意外是另一回事。
 */
async function assertDirectory(absolute: string, pattern: string): Promise<void> {
  let info: Awaited<ReturnType<typeof stat>>

  try {
    info = await stat(absolute)
  } catch {
    throw new Error(`搜索失败（${absolute}）：目录不存在——模式 ${pattern}`)
  }

  if (!info.isDirectory()) throw new Error(`搜索失败（${absolute}）：不是目录——模式 ${pattern}`)
}

/** 正有限数取正，否则回落缺省（同 `sandbox.ts` 的 `positiveOr` 口径）。 */
function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback
}

function hasSkippedSegment(relPath: string): boolean {
  return relPath.split('/').some((segment) => SKIPPED_DIRS.has(segment))
}

function hasDotOrSkippedSegment(relPath: string): boolean {
  return relPath.split('/').some((segment) => segment.startsWith('.') || SKIPPED_DIRS.has(segment))
}

function matchesIncludeFilter(
  start: string,
  file: string,
  includeGlob: Bun.Glob | undefined,
  includePattern: string | undefined,
  singleFile: boolean,
): boolean {
  if (includeGlob === undefined) return true
  if (singleFile) return includeGlob.match(basename(file))
  const rel = relativeFromStart(start, file)
  return (
    includeGlob.match(rel) ||
    (includePattern !== undefined && !includePattern.includes('/') && includeGlob.match(basename(file)))
  )
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sortHitsByPath(hits: MatchHit[]): MatchHit[] {
  return hits.sort((left, right) => comparePaths(left.path, right.path))
}

// ══ 分层调度 ═════════════════════════════════════════════════════════════

async function runGlobTiers(
  start: string,
  pattern: string,
  glob: Bun.Glob,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[]> {
  const tier1 = await globWithRg(start, pattern, glob, limit, signal)
  if (tier1 !== null) return tier1
  if (signal?.aborted) return []

  const tier2 = await globWithGit(start, glob, limit, signal)
  if (tier2 !== null) return tier2
  if (signal?.aborted) return []

  return globWithWalk(start, glob, limit, signal)
}

async function runGrepTiers(
  start: string,
  pattern: string,
  regex: RegExp,
  includeGlob: Bun.Glob | undefined,
  includePattern: string | undefined,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[]> {
  const tier1 = await grepWithRg(start, pattern, regex, includeGlob, includePattern, ctx, limit, signal)
  if (tier1 !== null) return tier1
  if (signal?.aborted) return []

  const tier2 = await grepWithGit(start, regex, includeGlob, includePattern, ctx, limit, signal)
  if (tier2 !== null) return tier2
  if (signal?.aborted) return []

  return grepWithWalk(start, regex, includeGlob, includePattern, ctx, limit, signal)
}

// ══ Tier 1：PATH `rg` ════════════════════════════════════════════════════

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

/** 逐段流式读取子进程 stdout（按 `\0` 或 `\n` 切分，避免多字节 UTF-8 跨块截断与长行二次方拼接）。 */
export async function streamDelimited(
  stdout: ReadableStream<Uint8Array>,
  delimiter: number,
  onRecord: (record: string) => boolean | Promise<boolean>,
): Promise<void> {
  const reader = stdout.getReader()
  const pendingChunks: Buffer[] = []
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue

      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      let offset = 0
      while (true) {
        const sepIdx = chunk.indexOf(delimiter, offset)
        if (sepIdx === -1) break
        let record: string
        if (pendingChunks.length === 0) {
          record = chunk.subarray(offset, sepIdx).toString('utf8')
        } else {
          if (sepIdx > offset) pendingChunks.push(chunk.subarray(offset, sepIdx))
          record = (pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks)).toString('utf8')
          pendingChunks.length = 0
        }
        offset = sepIdx + 1
        if (!(await onRecord(record))) {
          await reader.cancel().catch(() => {})
          return
        }
      }
      if (offset < chunk.length) {
        pendingChunks.push(Buffer.from(chunk.subarray(offset)))
      }
    }

    if (pendingChunks.length > 0) {
      const tail = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks)
      await onRecord(tail.toString('utf8'))
    }
  } finally {
    reader.releaseLock()
  }
}

async function drainText(stream: ReadableStream<Uint8Array> | null, maxBytes = 8192): Promise<string> {
  if (stream === null) return ''
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value === undefined || total >= maxBytes) continue
      const remaining = maxBytes - total
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(Buffer.from(slice))
      total += slice.byteLength
    }
  } catch {
    // 忽略取消或关闭期间的流异常
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

function killProcessSafely(proc: Bun.Subprocess<any, any, any>): void {
  try {
    proc.kill()
  } catch {
    // 进程已结束
  }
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
    if (backendOverride?.rgPath === undefined) rgProbeCache = undefined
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

async function globWithRg(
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

async function grepWithRg(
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

// ══ Tier 2：Git 仓内回落（`git ls-files`）══════════════════════════════

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const key of CLEAN_GIT_ENV_KEYS) delete env[key]
  env['GIT_TERMINAL_PROMPT'] = '0'
  return env
}

async function runGitCommand(
  gitBin: string,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{ readonly aborted: boolean; readonly exitCode: number; readonly stdout: string }> {
  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    proc = Bun.spawn([gitBin, ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: cleanGitEnv(),
    })
  } catch {
    return { aborted: false, exitCode: 127, stdout: '' }
  }

  let aborted = false
  const onAbort = (): void => {
    aborted = true
    killProcessSafely(proc)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()

  try {
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      drainText(proc.stderr),
      proc.exited,
    ])
    return { aborted: aborted || signal?.aborted === true, exitCode, stdout }
  } catch {
    return { aborted: aborted || signal?.aborted === true, exitCode: 1, stdout: '' }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

async function listGitCandidateFiles(
  start: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly aborted: boolean; readonly files: readonly string[] | null }> {
  if (backendOverride?.disableGit === true) return { aborted: false, files: null }
  const gitBin = Bun.which('git')
  if (gitBin === null) return { aborted: false, files: null }

  const rev = await runGitCommand(gitBin, start, ['rev-parse', '--show-toplevel'], signal)
  if (rev.aborted) return { aborted: true, files: null }
  if (rev.exitCode !== 0 || rev.stdout.trim() === '') return { aborted: false, files: null }

  const ls = await runGitCommand(
    gitBin,
    start,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    signal,
  )
  if (ls.aborted) return { aborted: true, files: null }
  if (ls.exitCode !== 0) return { aborted: false, files: null }

  const seen = new Set<string>()
  for (const rel of ls.stdout.split('\0')) {
    if (rel === '' || hasSkippedSegment(rel)) continue
    seen.add(rel)
  }
  return { aborted: false, files: [...seen].sort(comparePaths) }
}

/** 确认路径在磁盘上是常规文件且自身及祖先均无符号链接。 */
async function isSafeRegularFile(absPath: string): Promise<boolean> {
  try {
    const info = await lstat(absPath)
    if (info.isSymbolicLink() || !info.isFile()) return false
    assertTarget(absPath)
    return true
  } catch {
    return false
  }
}

async function globWithGit(
  start: string,
  glob: Bun.Glob,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[] | null> {
  const listed = await listGitCandidateFiles(start, signal)
  if (listed.aborted) return []
  if (listed.files === null) return null

  const matchedPaths = listed.files
    .filter((rel) => !hasDotOrSkippedSegment(rel) && glob.match(rel))
    .map((rel) => join(start, rel))

  const hits: MatchHit[] = []
  for (let i = 0; i < matchedPaths.length && hits.length < limit; i += TRAVERSAL_CONCURRENCY) {
    if (signal?.aborted) break
    const batch = matchedPaths.slice(i, i + TRAVERSAL_CONCURRENCY)
    const checks = await Promise.all(batch.map((absPath) => isSafeRegularFile(absPath)))
    for (let j = 0; j < batch.length && hits.length < limit; j += 1) {
      if (checks[j]) hits.push({ path: batch[j]! })
    }
  }
  return hits
}

async function grepWithGit(
  start: string,
  regex: RegExp,
  includeGlob: Bun.Glob | undefined,
  includePattern: string | undefined,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[] | null> {
  const listed = await listGitCandidateFiles(start, signal)
  if (listed.aborted) return []
  if (listed.files === null) return null

  const absFiles = listed.files
    .map((rel) => join(start, rel))
    .filter((absPath) => matchesIncludeFilter(start, absPath, includeGlob, includePattern, false))

  const result = await grepFilesBounded(absFiles, regex, ctx, limit, signal)
  return result.hits
}

// ══ Tier 3：非 Git 并发遍历 ＋ `.gitignore` 解析 ════════════════════════

type DirTask = {
  readonly dirAbs: string
  readonly dirRel: string
  readonly layers: readonly GitignoreLayer[]
}

type ExploredDir = {
  readonly childDirs: readonly DirTask[]
  readonly files: readonly { readonly absPath: string; readonly relPath: string }[]
}

async function readGitignoreRules(dirAbs: string): Promise<readonly GitignoreRule[]> {
  try {
    const file = join(dirAbs, '.gitignore')
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_GITIGNORE_BYTES) return []
    const result = await readText(inspectTarget(file), info.size)
    if (result.truncated) return []
    return parseGitignore(result.content)
  } catch {
    return []
  }
}

async function exploreDirectory(task: DirTask, signal: AbortSignal | undefined): Promise<ExploredDir> {
  if (signal?.aborted) return { childDirs: [], files: [] }

  let dirents: Dirent[]
  try {
    const target = inspectTarget(assertTarget(task.dirAbs))
    dirents = await readdir(task.dirAbs, { withFileTypes: true })
    assertIdentity(target)
  } catch {
    return { childDirs: [], files: [] }
  }

  const sorted = [...dirents].sort((left, right) => comparePaths(left.name, right.name))
  const hasGitignore = sorted.some((entry) => entry.name === '.gitignore' && entry.isFile())
  let nextLayers = task.layers
  if (hasGitignore) {
    const rules = await readGitignoreRules(task.dirAbs)
    if (rules.length > 0) {
      nextLayers = [...task.layers, { baseRel: task.dirRel, rules }]
    }
  }

  const childDirs: DirTask[] = []
  const files: { readonly absPath: string; readonly relPath: string }[] = []

  for (const entry of sorted) {
    if (signal?.aborted) break

    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      const entryRel = task.dirRel === '' ? entry.name : `${task.dirRel}/${entry.name}`
      if (isGitignored(nextLayers, entryRel, entry.name, true)) continue
      childDirs.push({
        dirAbs: join(task.dirAbs, entry.name),
        dirRel: entryRel,
        layers: nextLayers,
      })
    } else if (entry.isFile()) {
      const entryRel = task.dirRel === '' ? entry.name : `${task.dirRel}/${entry.name}`
      if (isGitignored(nextLayers, entryRel, entry.name, false)) continue
      files.push({ absPath: join(task.dirAbs, entry.name), relPath: entryRel })
    }
  }

  return { childDirs, files }
}

async function globWithWalk(
  start: string,
  glob: Bun.Glob,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[]> {
  const hits: MatchHit[] = []
  const queue: DirTask[] = [{ dirAbs: start, dirRel: '', layers: [] }]

  while (queue.length > 0 && hits.length < limit && !signal?.aborted) {
    const batch = queue.splice(0, TRAVERSAL_CONCURRENCY)
    const explored = await Promise.all(batch.map((task) => exploreDirectory(task, signal)))

    for (const dirResult of explored) {
      for (const file of dirResult.files) {
        if (signal?.aborted || hits.length >= limit) break
        if (hasDotOrSkippedSegment(file.relPath)) continue
        if (!glob.match(file.relPath)) continue
        hits.push({ path: file.absPath })
      }
      if (hits.length >= limit || signal?.aborted) break
      for (const child of dirResult.childDirs) queue.push(child)
    }
  }

  return sortHitsByPath(hits)
}

async function grepWithWalk(
  start: string,
  regex: RegExp,
  includeGlob: Bun.Glob | undefined,
  includePattern: string | undefined,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[]> {
  const hits: MatchHit[] = []
  let matchCount = 0
  const queue: DirTask[] = [{ dirAbs: start, dirRel: '', layers: [] }]

  while (queue.length > 0 && matchCount < limit && !signal?.aborted) {
    const batch = queue.splice(0, TRAVERSAL_CONCURRENCY)
    const explored = await Promise.all(batch.map((task) => exploreDirectory(task, signal)))

    const batchFiles: string[] = []
    for (const dirResult of explored) {
      for (const file of dirResult.files) {
        if (matchesIncludeFilter(start, file.absPath, includeGlob, includePattern, false)) {
          batchFiles.push(file.absPath)
        }
      }
      for (const child of dirResult.childDirs) queue.push(child)
    }

    if (batchFiles.length === 0) continue

    const waveResult = await grepFilesBounded(batchFiles, regex, ctx, limit - matchCount, signal)
    for (const hit of waveResult.hits) hits.push(hit)
    matchCount += waveResult.matchCount
  }

  return hits
}

// ══ 共享逐行正文搜索（单文件 ＋ Tier 2/3 受限并发 grep）════════════════════

async function grepSingleFile(
  file: string,
  regex: RegExp,
  includeGlob: Bun.Glob | undefined,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<readonly MatchHit[]> {
  if (signal?.aborted) return []
  if (!matchesIncludeFilter(file, file, includeGlob, undefined, true)) return []
  const text = await candidateText(file)
  if (text === undefined || signal?.aborted) return []
  return collectFileGrepHits(file, text, regex, ctx, limit).hits
}

type FileGrepItem = {
  readonly file: string
  readonly hits: readonly MatchHit[]
  readonly matchCount: number
}

function trimHitsToMatches(hits: readonly MatchHit[], remaining: number, ctx: number): MatchHit[] {
  const out: MatchHit[] = []
  let keptMatches = 0
  let cutoffLine = -Infinity
  for (const hit of hits) {
    const line = hit.line
    if (hit.context !== true) {
      if (keptMatches < remaining) {
        out.push(hit)
        keptMatches += 1
        if (line !== undefined) cutoffLine = line
      } else if (ctx > 0 && line !== undefined && line <= cutoffLine + ctx) {
        out.push({ path: hit.path, line, text: hit.text, context: true })
      } else {
        break
      }
    } else if (keptMatches < remaining || (ctx > 0 && line !== undefined && line <= cutoffLine + ctx)) {
      out.push(hit)
    } else {
      break
    }
  }
  return out
}

async function grepFilesBounded(
  files: readonly string[],
  regex: RegExp,
  ctx: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly hits: MatchHit[]; readonly matchCount: number }> {
  if (files.length === 0 || limit <= 0 || signal?.aborted) {
    return { hits: [], matchCount: 0 }
  }

  let nextIdx = 0
  let commitIdx = 0
  let matchCount = 0
  let stopped = false
  const completed = new Map<number, FileGrepItem>()
  const hits: MatchHit[] = []
  const waiters = new Set<() => void>()

  const wakeWaiters = (): void => {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }

  const waitForWindow = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stopped || signal?.aborted || nextIdx - commitIdx < TRAVERSAL_CONCURRENCY) {
        resolve()
        return
      }
      waiters.add(resolve)
    })

  const drain = (): void => {
    const prevCommit = commitIdx
    while (completed.has(commitIdx)) {
      const item = completed.get(commitIdx)!
      completed.delete(commitIdx)
      commitIdx += 1

      if (stopped || signal?.aborted || item.matchCount === 0) continue

      const remaining = limit - matchCount
      if (remaining <= 0) {
        stopped = true
        continue
      }

      if (item.matchCount <= remaining) {
        for (const hit of item.hits) hits.push(hit)
        matchCount += item.matchCount
      } else {
        for (const hit of trimHitsToMatches(item.hits, remaining, ctx)) hits.push(hit)
        matchCount += remaining
      }

      if (matchCount >= limit) stopped = true
    }
    if (stopped || commitIdx !== prevCommit) wakeWaiters()
  }

  const onAbort = (): void => {
    wakeWaiters()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const worker = async (): Promise<void> => {
    while (!stopped && !signal?.aborted) {
      if (nextIdx >= files.length) return
      if (nextIdx - commitIdx >= TRAVERSAL_CONCURRENCY) {
        await waitForWindow()
        continue
      }
      const idx = nextIdx
      nextIdx += 1

      const file = files[idx]!
      let item: FileGrepItem = { file, hits: [], matchCount: 0 }
      try {
        const remaining = limit - matchCount
        const text = remaining > 0 ? await candidateText(file) : undefined
        if (!stopped && !signal?.aborted && text !== undefined && remaining > 0) {
          const fileResult = collectFileGrepHits(file, text, regex, ctx, remaining)
          item = {
            file,
            hits: fileResult.hits,
            matchCount: fileResult.matchCount,
          }
        }
      } finally {
        completed.set(idx, item)
        drain()
      }
      if (stopped || signal?.aborted) return
    }
  }

  try {
    const workerCount = Math.min(TRAVERSAL_CONCURRENCY, files.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { hits, matchCount }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    wakeWaiters()
  }
}

function collectFileGrepHits(
  file: string,
  text: string,
  regex: RegExp,
  ctx: number,
  limit: number,
): { readonly hits: MatchHit[]; readonly matchCount: number } {
  const lines = text.split('\n')
  const hits: MatchHit[] = []

  if (ctx === 0) {
    let matchCount = 0
    for (let index = 0; index < lines.length; index += 1) {
      const line = stripCarriageReturn(lines[index] ?? '')
      // 逐行 `exec`（无 `g` 标志——不带 lastIndex 状态，逐行独立判定）
      const found = regex.exec(line)
      if (found === null) continue

      hits.push({ path: file, line: index + 1, column: found.index + 1, text: line })
      matchCount += 1
      if (matchCount >= limit) break
    }
    return { hits, matchCount }
  }

  const matched: Array<{ index: number; column: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripCarriageReturn(lines[index] ?? '')
    const found = regex.exec(line)
    if (found === null) continue
    matched.push({ index, column: found.index + 1 })
    if (matched.length >= limit) break
  }
  if (matched.length === 0) return { hits: [], matchCount: 0 }

  const matchByIndex = new Map(matched.map((item) => [item.index, item.column]))
  const visibleIndices = new Set<number>()
  for (const item of matched) {
    const from = Math.max(0, item.index - ctx)
    const through = Math.min(lines.length - 1, item.index + ctx)
    for (let idx = from; idx <= through; idx += 1) visibleIndices.add(idx)
  }

  for (const idx of [...visibleIndices].sort((a, b) => a - b)) {
    const lineText = stripCarriageReturn(lines[idx] ?? '')
    const col = matchByIndex.get(idx)
    if (col !== undefined) {
      hits.push({ path: file, line: idx + 1, column: col, text: lineText })
    } else {
      hits.push({ path: file, line: idx + 1, text: lineText, context: true })
    }
  }

  return { hits, matchCount: matched.length }
}

/** 候选文件的文本——过大 / 符号链接 / 疑似二进制 / 读不出，一律 `undefined`（跳过）。 */
async function candidateText(file: string): Promise<string | undefined> {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) return undefined
    if (info.size > MAX_GREP_FILE_BYTES) return undefined

    const result = await readText(inspectTarget(file), info.size)
    if (result.truncated) return undefined
    const text = result.content
    // 含 NUL ＝ 二进制（`grep -I` 的老判据）——按行匹配二进制只会吐一堆乱码
    return text.includes('\0') ? undefined : text
  } catch {
    return undefined
  }
}

/** 行尾 `\r`（CRLF 文件）去掉——命中文本就是那一行，不该夹一个不可见字符。 */
function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}
