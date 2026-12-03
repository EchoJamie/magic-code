/**
 * 纯文件系统按需读取 Git 上下文（零子进程、零轮询、零 `fs.watch`）。
 *
 * 严格区分三类 `.git` 形态：
 * - `.git` 为目录：主工作树（`isWorktree = false, isSubmodule = false`）；
 * - `.git` 为文件且 `<gitDir>/commondir` 存在：linked worktree（`isWorktree = true, isSubmodule = false`）；
 * - `.git` 为文件且无 `commondir`：submodule（`isWorktree = false, isSubmodule = true`，`commonDir = gitDir`）。
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { GitContext } from '@magic/contracts'

function firstLine(path: string): string | null {
  const raw = readFileSync(path, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return null
}

function parseHead(gitDir: string): { readonly branch: string | null; readonly shortSha?: string } | null {
  let line: string | null
  try {
    line = firstLine(join(gitDir, 'HEAD'))
  } catch {
    return null
  }
  if (line === null) return null

  const headsPrefix = 'ref: refs/heads/'
  if (line.startsWith(headsPrefix)) {
    return { branch: line.slice(headsPrefix.length) }
  }
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(line)) {
    return { branch: null, shortSha: line.slice(0, 7) }
  }
  if (line.startsWith('ref:')) {
    return { branch: line.replace(/^ref:\s*/, '') }
  }
  if (/^[0-9a-f]{7,}$/i.test(line)) {
    return { branch: null, shortSha: line.slice(0, 7) }
  }
  return { branch: null }
}

/** 从给定目录向上探测所在 Git 工作树与分支读数；找不到或损坏时返回 `null`。 */
export function readGitContext(dir: string, alias?: string): GitContext | null {
  let start: string
  try {
    const real = realpathSync(dir)
    start = statSync(real).isFile() ? dirname(real) : real
  } catch {
    return null
  }

  let cur = start
  while (true) {
    const dotGit = join(cur, '.git')
    let stat: ReturnType<typeof statSync> | undefined
    try {
      stat = statSync(dotGit)
    } catch {
      stat = undefined
    }

    if (stat !== undefined) {
      let gitDir: string
      let commonDir: string
      let isWorktree: boolean
      let isSubmodule: boolean
      let repoName: string

      if (stat.isDirectory()) {
        try {
          gitDir = realpathSync(dotGit)
        } catch {
          return null
        }
        commonDir = gitDir
        isWorktree = false
        isSubmodule = false
        repoName = basename(cur) || cur
      } else if (stat.isFile()) {
        let line: string | null
        try {
          line = firstLine(dotGit)
        } catch {
          return null
        }
        const match = line === null ? null : /^gitdir:\s*(.+)$/i.exec(line)
        if (match === null) return null

        const rawGitDir = match[1]!.trim()
        const resolvedGitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(cur, rawGitDir)
        try {
          gitDir = realpathSync(resolvedGitDir)
        } catch {
          return null
        }

        const commondirFile = join(gitDir, 'commondir')
        if (existsSync(commondirFile)) {
          let rawCommon: string | null
          try {
            rawCommon = firstLine(commondirFile)
          } catch {
            return null
          }
          if (rawCommon === null) return null
          const resolvedCommon = isAbsolute(rawCommon) ? rawCommon : resolve(gitDir, rawCommon)
          try {
            commonDir = realpathSync(resolvedCommon)
          } catch {
            return null
          }
          isWorktree = true
          isSubmodule = false
          repoName = basename(commonDir) === '.git'
            ? (basename(dirname(commonDir)) || dirname(commonDir))
            : (basename(commonDir) || commonDir)
        } else {
          // Submodule 的 .git 文件指向宿主仓 .git/modules/<name>，没有 commondir；
          // 保持 commonDir === gitDir，绝不误回退为宿主仓或混同多个 submodule。
          commonDir = gitDir
          isWorktree = false
          isSubmodule = true
          repoName = basename(cur) || cur
        }
      } else {
        return null
      }

      const head = parseHead(gitDir)
      if (head === null) return null

      return {
        root: start,
        worktreeRoot: cur,
        commonDir,
        repoName,
        branch: head.branch,
        ...(head.shortSha === undefined ? {} : { shortSha: head.shortSha }),
        isWorktree,
        isSubmodule,
        ...(alias === undefined ? {} : { alias }),
      }
    }

    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}
