import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve as resolvePath, sep } from 'node:path'
import type { FileIdentity, ResolvedPath } from '@magic/protocol'

/**
 * `absolute` 是否落在 `root` 内（含根自身）——按段边界判定，不认字符串前缀相邻。
 */
export function isInside(absolute: string, root: string): boolean {
  if (absolute === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return absolute.startsWith(prefix)
}

/** 解析目标与已有祖先，包括尚未创建的文件；不作权限决断。 */
export function resolveTarget(absolute: string, links = 0): string {
  if (links > 40) throw new Error(`符号链接循环：${absolute}`)
  try {
    return realpathSync(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return absolute
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    if (lstatSync(absolute).isSymbolicLink()) {
      return resolveTarget(resolvePath(dirname(absolute), readlinkSync(absolute)), links + 1)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const parent = dirname(absolute)
  if (parent === absolute) return absolute
  return resolvePath(resolveTarget(parent, links), absolute.slice(parent.length + (parent === sep ? 0 : 1)))
}

/** 执行一致性检查：目标不能在裁决后被链接重定向；不是路径准入。 */
export function assertTarget(absolute: string): string {
  if (resolveTarget(absolute) !== absolute) throw new Error(`操作目标已改变：${absolute}`)
  return absolute
}

/** 文件身份用于核对本次目标，不能用它推导权限。 */
export function identityOf(info: { dev: bigint; ino: bigint }): FileIdentity {
  return { dev: String(info.dev), ino: String(info.ino) }
}

export function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

export function inspectTarget(absolute: string): ResolvedPath {
  const identity = (path: string): FileIdentity | undefined => {
    try {
      return identityOf(statSync(path, { bigint: true }))
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
      throw error
    }
  }
  const parentIdentity = identity(dirname(absolute))
  return { absolute, identity: identity(absolute) ?? null, ...(parentIdentity === undefined ? {} : { parentIdentity }) }
}

export function assertIdentity(target: ResolvedPath): void {
  assertTarget(target.absolute)
  if (target.identity == null) return
  const actual = identityOf(statSync(target.absolute, { bigint: true }))
  if (!sameIdentity(actual, target.identity)) throw new Error(`操作目标已改变：${target.absolute}`)
}
