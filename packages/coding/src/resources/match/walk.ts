/**
 * Tier 3（非 Git 并发遍历 ＋ `.gitignore` 解析）后端。
 *
 * 按广度优先分批遍历目录，沿途解析各层 `.gitignore` 并裁剪忽略目录与 `.git`/`node_modules`，
 * 每次目录读取前后校验起点身份（不跟随符号链接）。
 */

import type { MatchHit } from '@magic/protocol'
import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readText } from '../files.ts'
import { isGitignored, parseGitignore, type GitignoreLayer, type GitignoreRule } from '../gitignore.ts'
import { assertIdentity, assertTarget, inspectTarget } from '../workspace.ts'
import {
  SKIPPED_DIRS,
  TRAVERSAL_CONCURRENCY,
  comparePaths,
  hasDotOrSkippedSegment,
  matchesIncludeFilter,
  sortHitsByPath,
} from './common.ts'
import { grepFilesBounded } from './grep-engine.ts'

/** `.gitignore` 单文件读取上限（防畸形巨文件）。 */
const MAX_GITIGNORE_BYTES = 1024 * 1024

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

export async function globWithWalk(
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

export async function grepWithWalk(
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
