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
import { stat } from 'node:fs/promises'
import {
  DEFAULT_MAX_RESULTS,
  assertDirectory,
  compileGlob,
  compileRegex,
  normalizeStartPath,
  positiveOr,
} from './match/common.ts'
import { globWithGit, grepWithGit } from './match/git.ts'
import { grepSingleFile } from './match/grep-engine.ts'
import { globWithRg, grepWithRg } from './match/rg.ts'
import { globWithWalk, grepWithWalk } from './match/walk.ts'
import { assertIdentity, assertTarget, inspectTarget } from './workspace.ts'

export {
  setMatchBackendOverrideForTest,
  streamDelimited,
  type MatchBackendOverride,
} from './match/common.ts'
export { resetRgProbeCacheForTest, resolveRgBinary } from './match/rg.ts'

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
