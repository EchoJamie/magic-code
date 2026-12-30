/**
 * `match` 共享常量、路径/模式校验、后端覆盖位与子进程流读取原语。
 *
 * 处于 `match/` 子模块依赖图的底层叶节点，供 Tier 1/2/3 与受限并发 grep 引擎共同复用。
 */

import type { MatchHit } from '@magic/protocol'
import { lstat, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { assertTarget } from '../workspace.ts'

/** 命中上限缺省——条（实现级常量；`grep` 的「输出截断」按它）。 */
export const DEFAULT_MAX_RESULTS = 200

/**
 * 单个文件的搜索上限——字节。
 *
 * 超过即**跳过**（不截读）：截读会让大文件尾部的命中静默消失，而「跳过」至少是同一套
 * 名额规则下的行为（`maxResults` 只管命中数，不管扫了多少）。8 MiB 远超任何源码文件。
 */
export const MAX_GREP_FILE_BYTES = 8 * 1024 * 1024

/** Tier 2 / Tier 3 文件读取与目录遍历并发上限。 */
export const TRAVERSAL_CONCURRENCY = 16

/** 搜索跳过的目录名——按**段**比（任意一层叫这个名字即跳）。 */
export const SKIPPED_DIRS = new Set(['.git', 'node_modules'])

export type MatchBackendOverride = {
  /** 覆盖 `rg` 可执行文件路径；`null` 强制禁用 Tier 1；`undefined` 恢复自动探测。 */
  readonly rgPath?: string | null
  /** `true` 时跳过 Tier 2（Git），直接进入 Tier 3，便于在任意目录下单测 Tier 3。 */
  readonly disableGit?: boolean
}

let backendOverride: MatchBackendOverride | undefined

/** 读取当前测试覆盖配置（内部使用）。 */
export function getMatchBackendOverride(): MatchBackendOverride | undefined {
  return backendOverride
}

/** 仅用于测试：覆盖后端探测策略，验证 Tier 1 / Tier 2 / Tier 3 行为。 */
export function setMatchBackendOverrideForTest(override: MatchBackendOverride | undefined): void {
  backendOverride = override
}

export function normalizeStartPath(start: string): string {
  return start.length > 1 && start.endsWith('/') ? start.slice(0, -1) : start
}

export function relativeFromStart(start: string, absPath: string): string {
  if (start === '/') return absPath.startsWith('/') ? absPath.slice(1) : absPath
  const prefix = `${start}/`
  return absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath
}

export function compileRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern)
  } catch (error) {
    throw new Error(
      `正则无效（${pattern}）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function compileGlob(pattern: string, label: '模式无效' | '包含模式无效'): Bun.Glob {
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
export async function assertDirectory(absolute: string, pattern: string): Promise<void> {
  let info: Awaited<ReturnType<typeof stat>>

  try {
    info = await stat(absolute)
  } catch {
    throw new Error(`搜索失败（${absolute}）：目录不存在——模式 ${pattern}`)
  }

  if (!info.isDirectory()) throw new Error(`搜索失败（${absolute}）：不是目录——模式 ${pattern}`)
}

/** 正有限数取正，否则回落缺省（同 `sandbox.ts` 的 `positiveOr` 口径）。 */
export function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback
}

export function hasSkippedSegment(relPath: string): boolean {
  return relPath.split('/').some((segment) => SKIPPED_DIRS.has(segment))
}

export function hasDotOrSkippedSegment(relPath: string): boolean {
  return relPath.split('/').some((segment) => segment.startsWith('.') || SKIPPED_DIRS.has(segment))
}

export function matchesIncludeFilter(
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

export function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function sortHitsByPath(hits: MatchHit[]): MatchHit[] {
  return hits.sort((left, right) => comparePaths(left.path, right.path))
}

/** 行尾 `\r`（CRLF 文件）去掉——命中文本就是那一行，不该夹一个不可见字符。 */
export function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** 确认路径在磁盘上是常规文件且自身及祖先均无符号链接。 */
export async function isSafeRegularFile(absPath: string): Promise<boolean> {
  try {
    const info = await lstat(absPath)
    if (info.isSymbolicLink() || !info.isFile()) return false
    assertTarget(absPath)
    return true
  } catch {
    return false
  }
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

export async function drainText(stream: ReadableStream<Uint8Array> | null, maxBytes = 8192): Promise<string> {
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

export function killProcessSafely(proc: Bun.Subprocess<any, any, any>): void {
  try {
    proc.kill()
  } catch {
    // 进程已结束
  }
}
