/**
 * Tier 2（Git 仓内回落）后端 —— 利用 `git ls-files` 枚举候选文件，再以受限并发过滤。
 *
 * 自动遵守嵌套 `.gitignore`、`.git/info/exclude` 与全局排除；当起点不在 Git 仓库内、
 * `git` 不可用或被测试显式禁用时返回 `null`，交由上层回落 Tier 3。
 */

import type { MatchHit } from '@magic/protocol'
import { join } from 'node:path'
import { cleanGitEnv } from '../worktree/git-cli.ts'
import {
  TRAVERSAL_CONCURRENCY,
  comparePaths,
  drainText,
  getMatchBackendOverride,
  hasDotOrSkippedSegment,
  hasSkippedSegment,
  isSafeRegularFile,
  killProcessSafely,
  matchesIncludeFilter,
} from './common.ts'
import { grepFilesBounded } from './grep-engine.ts'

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
  if (getMatchBackendOverride()?.disableGit === true) return { aborted: false, files: null }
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

export async function globWithGit(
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

export async function grepWithGit(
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
