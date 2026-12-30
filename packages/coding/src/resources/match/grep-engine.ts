/**
 * 共享逐行正文搜索引擎 —— 单文件 grep 与 Tier 2 / Tier 3 受限并发按序聚合。
 *
 * 保持结果严格按输入文件序提交，同时用滑动窗口限制在途读文件并发度，避免大仓库
 * 一次打开过多句柄或在达到 `maxResults` 后继续空跑后续文件。
 */

import type { MatchHit } from '@magic/protocol'
import { lstat } from 'node:fs/promises'
import { readText } from '../files.ts'
import { inspectTarget } from '../workspace.ts'
import {
  MAX_GREP_FILE_BYTES,
  TRAVERSAL_CONCURRENCY,
  matchesIncludeFilter,
  stripCarriageReturn,
} from './common.ts'

type FileGrepItem = {
  readonly file: string
  readonly hits: readonly MatchHit[]
  readonly matchCount: number
}

export async function grepSingleFile(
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

export async function grepFilesBounded(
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
