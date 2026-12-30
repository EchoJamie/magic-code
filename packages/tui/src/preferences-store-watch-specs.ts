import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { MAX_SYMLINK_HOPS, canonicalizePath } from './preferences-store-path.ts'

const DARWIN_SYSTEM_ROOT_LINKS = new Set(['/var', '/tmp', '/etc'])

export type WatchSpecs = {
  readonly specs: Map<string, Set<string>>
  readonly failedDirs: readonly { readonly dir: string; readonly error: unknown }[]
  readonly traversalErrors: readonly { readonly dir: string; readonly parent: string; readonly error: unknown }[]
}

export function watchNameKey(name: string): string {
  return process.platform === 'darwin' ? name.toLowerCase() : name
}

export function errorDirKey(dir: string): string {
  try { return realpathSync(dir) } catch {}
  try { return canonicalizePath(dir) } catch {}
  const suffix: string[] = []
  let current = dir
  for (;;) {
    const parent = dirname(current)
    if (parent === current) break
    suffix.unshift(basename(current))
    current = parent
    try {
      return join(realpathSync(current), ...suffix)
    } catch {}
  }
  return dir
}

/** 收集目标路径及其符号链接链上所有需监听的父目录与文件名过滤集合。 */
export function collectWatchSpecs(inputPath: string): WatchSpecs {
  const specs = new Map<string, Set<string>>()
  const failedDirs: Array<{ readonly dir: string; readonly error: unknown }> = []
  const seenFailedDirs = new Set<string>()
  const traversalErrors: Array<{ readonly dir: string; readonly parent: string; readonly error: unknown }> = []
  const seenTraversalKeys = new Set<string>()

  const recordFailedDir = (dir: string, error: unknown): void => {
    const key = errorDirKey(dir)
    if (!seenFailedDirs.has(key)) {
      seenFailedDirs.add(key)
      failedDirs.push({ dir: key, error })
    }
  }

  const recordTraversalError = (target: string, error: unknown): void => {
    const key = errorDirKey(target)
    if (!seenTraversalKeys.has(key)) {
      seenTraversalKeys.add(key)
      traversalErrors.push({ dir: key, parent: errorDirKey(dirname(target)), error })
    }
  }

  const addSpec = (targetPath: string): void => {
    let current = targetPath
    for (;;) {
      const parent = dirname(current)
      const child = basename(current)
      let parentExists = false
      try {
        parentExists = statSync(parent).isDirectory()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
          parentExists = false
        } else {
          recordFailedDir(parent, error)
          break
        }
      }
      if (parentExists) {
        try {
          const realParent = realpathSync(parent)
          let names = specs.get(realParent)
          if (names === undefined) {
            names = new Set<string>()
            specs.set(realParent, names)
          }
          names.add(watchNameKey(child))
        } catch (error) {
          recordFailedDir(parent, error)
        }
        break
      }
      if (parent === current) break
      current = parent
    }
  }

  addSpec(inputPath)
  const startPath = isAbsolute(inputPath) ? inputPath : `${process.cwd()}/${inputPath}`
  let queue = startPath.split('/').filter(Boolean)
  let built = '/'
  let hops = 0
  let unresolved = false
  while (queue.length > 0) {
    const part = queue.shift()!
    if (part === '.') continue
    if (part === '..') {
      if (unresolved) break
      if (built !== '/') {
        const idx = built.lastIndexOf('/')
        built = idx <= 0 ? '/' : built.slice(0, idx)
      }
      continue
    }
    const next = built === '/' ? `/${part}` : `${built}/${part}`
    if (unresolved) {
      built = next
      continue
    }
    let isLink = false
    let isDir = false
    try {
      const stat = lstatSync(next)
      isLink = stat.isSymbolicLink()
      isDir = stat.isDirectory()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
        recordTraversalError(next, error)
      }
      unresolved = true
      built = next
      continue
    }
    if (isLink) {
      if (hops < MAX_SYMLINK_HOPS) {
        if (dirname(next) !== '/' || !(process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_LINKS.has(next))) {
          addSpec(next)
        }
        let linkTarget: string
        try {
          linkTarget = readlinkSync(next)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
            recordTraversalError(next, error)
          }
          unresolved = true
          built = next
          continue
        }
        hops += 1
        const targetParts = linkTarget.split('/').filter(Boolean)
        if (linkTarget.startsWith('/')) built = '/'
        queue = [...targetParts, ...queue]
        continue
      }
      unresolved = true
      built = next
      break
    }
    if (queue.length > 0 && !isDir) {
      unresolved = true
      built = next
      break
    }
    built = next
  }
  addSpec(built)
  return { specs, failedDirs, traversalErrors }
}
