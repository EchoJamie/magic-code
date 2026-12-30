import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const MAX_SYMLINK_HOPS = 40
export const WATCH_ERROR_STAMP_PREFIX = '\0err:'
export const MID_READ_CHANGED_ERROR = '偏好文件在读取期间已改变，请重新读取'

export function isLockBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EAGAIN' || code === 'EWOULDBLOCK'
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/** 与 `SettingsFile.swift` 及 Engine `configStamp` 完全一致的文件指纹。 */
export function preferencesStamp(path: string): string | null {
  try {
    const real = realpathSync(path)
    const stat = statSync(real, { bigint: true })
    return `${real}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`
  } catch {
    return null
  }
}

export function observeWatchStamp(path: string): string | null {
  try {
    const real = realpathSync(path)
    const stat = statSync(real, { bigint: true })
    return `${real}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`
  } catch (error) {
    if (isMissing(error)) return null
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ERR'
    return `${WATCH_ERROR_STAMP_PREFIX}${code}`
  }
}

/** 逐段 POSIX 符号链接展开（零 `mkdirSync` 副作用，不提前折叠 `..`），并归一化已存在前缀的大小写与 firmlink。 */
export function canonicalizePath(inputPath: string): string {
  const abs = isAbsolute(inputPath) ? inputPath : `${process.cwd()}/${inputPath}`
  let requireDir = inputPath.endsWith('/') && abs !== '/'
  try {
    const real = realpathSync(inputPath)
    if (requireDir && !statSync(real).isDirectory()) {
      throw Object.assign(new Error(`路径节点不是目录：${real}`), { code: 'ENOTDIR' })
    }
    return real
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
    // 仅对缺失路径与悬空符号链接进入逐段展开
  }
  let queue = abs.split('/').filter(Boolean)
  let built = '/'
  let hops = 0
  let unresolved = false
  while (queue.length > 0) {
    const part = queue.shift()!
    if (part === '.') continue
    if (part === '..') {
      if (unresolved) {
        throw Object.assign(new Error(`路径父目录不存在或不可遍历：${inputPath}`), { code: 'ENOENT' })
      }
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
    let exists = false
    try {
      const stat = lstatSync(next)
      isLink = stat.isSymbolicLink()
      isDir = stat.isDirectory()
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
      isLink = false
    }
    if (isLink) {
      if (hops >= MAX_SYMLINK_HOPS) {
        throw Object.assign(new Error(`符号链接层数过多（可能存在循环引用）：${inputPath}`), { code: 'ELOOP' })
      }
      let linkTarget: string
      try {
        linkTarget = readlinkSync(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
        unresolved = true
        built = next
        continue
      }
      hops += 1
      const targetParts = linkTarget.split('/').filter(Boolean)
      if (linkTarget.startsWith('/')) built = '/'
      if (queue.length === 0 && linkTarget.endsWith('/') && linkTarget !== '/') requireDir = true
      queue = [...targetParts, ...queue]
      continue
    }
    if (exists) {
      if ((queue.length > 0 || requireDir) && !isDir) {
        throw Object.assign(new Error(`路径节点不是目录：${next}`), { code: 'ENOTDIR' })
      }
      try {
        built = realpathSync(next)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          unresolved = true
          built = next
          continue
        }
        if (code !== 'EACCES') throw error
        built = next
      }
    } else {
      unresolved = true
      built = next
    }
  }
  return built
}
