/**
 * 规约模块通用文件系统、路径与扫描入口错误处理工具。
 *
 * 严格区分「不存在（`ENOENT` / `ENOTDIR`）」与「看不了（权限 / 路径 / 环等）」：
 * 前者视为正常缺席，后者必须记录具体诊断并置完整性截断标记（`marks.truncated = true`）。
 */

import type { RulesProblem } from '@magic/protocol'
import { lstat, realpath, stat } from 'node:fs/promises'
import { sep } from 'node:path'
import { isInside } from '../workspace.ts'
import type { Marks } from './types.ts'

/**
 * 相对路径写法——分隔符按平台（用于抬头与 `paths` 比对基准）。
 *
 * 当 `base` 是文件系统根目录（`/`）时它本身自带尾部 `sep`，不能直接切 `base.length + 1`。
 */
export function relativeTo(base: string, file: string): string {
  if (file === base) return ''
  if (!isInside(file, base)) return file

  const prefix = base.endsWith(sep) ? base : base + sep
  return file.slice(prefix.length)
}

/** `tryLook` 的三种结果。 */
export type Looked<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed' }

/**
 * 扫描入口统一判定：
 * - `ok`：成功读到值；
 * - `absent`：目标本身不存在（`ENOENT` / `ENOTDIR`），静默返回；
 * - `failed`：该看的地方没看成（权限 / 路径 / 环等），报具体诊断并置 `marks.truncated = true`。
 */
export async function tryLook<T>(
  at: string,
  what: string,
  attempt: () => Promise<T>,
  problems: RulesProblem[],
  marks: Marks,
): Promise<Looked<T>> {
  try {
    return { kind: 'ok', value: await attempt() }
  } catch (error) {
    if (gone(error)) return { kind: 'absent' }
    unscanned(problems, marks, at, what, error)
    return { kind: 'failed' }
  }
}

/**
 * 判断文件系统错误是否表示「不存在」（`ENOENT` / `ENOTDIR`）。
 * 其余错误（权限、路径过长、符号链接环等）均视为「没看成」。
 */
export function gone(error: unknown): boolean {
  const code = (error as { readonly code?: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** 扫描入口「没看成」的统一落笔：记录具体诊断并置完整性截断标记。 */
export function unscanned(problems: RulesProblem[], marks: Marks, at: string, what: string, error: unknown): void {
  problems.push({ path: at, kind: 'error', message: `${what}：${reasonOf(error)}` })
  marks.truncated = true
}

/**
 * 目录中某个文件名的在场状态（判据基于目录项本身）：
 * - `absent`：项不存在，或不是文件文档（目录 / 指向目录的链接 / 非普通文件）；
 * - `file`：项存在且目标为普通文件（含指向文件的链接）；
 * - `unreadable`：项存在但目标不可达（断链 / 无权限等），保留原生占位并报错。
 */
export type Presence =
  | { readonly kind: 'file' | 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string }

export async function presenceOf(path: string): Promise<Presence> {
  try {
    // 使用 `lstat` 不跟随链接：确保断链仍被识别为「项在」，防止兼容文件静默接管原生占位
    if ((await lstat(path)).isDirectory()) return { kind: 'absent' }
  } catch {
    return { kind: 'absent' }
  }

  try {
    return (await stat(path)).isFile() ? { kind: 'file' } : { kind: 'absent' }
  } catch (error) {
    return { kind: 'unreadable', reason: reasonOf(error) }
  }
}

export async function tryRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** 判断两条路径是否指向同一物理文件（软链接指向同实体）。 */
export async function sameFile(left: string, right: string): Promise<boolean> {
  const leftReal = await tryRealpath(left)
  const rightReal = await tryRealpath(right)

  return leftReal !== undefined && leftReal === rightReal
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
