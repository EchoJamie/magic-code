/**
 * 规约作用域、目标归位、白名单、同源去重键与优先级排序。
 */

import { dirname } from 'node:path'
import type { WorkspaceService } from '../../ports.ts'
import { matchesPattern } from '../patterns.ts'
import { isInside } from '../workspace.ts'
import { isDirectory, relativeTo } from './fs-helpers.ts'
import type { Loaded, Place, Source } from './types.ts'

/**
 * 物理同源去重身份——真路径 ＋ 实际范围（根 ＋ 作用目录）。
 *
 * 同一份物理文件若被软链到不同作用域（如根 `AGENTS.md` 与 `src/AGENTS.md`），
 * 各自管辖不同目录，须保留为两条规则；仅同一作用域重复命中同一物理文件时去重。
 */
export function identityOf(real: string, root: string | null, scope: string | null): string {
  // 使用转义 NUL 分隔：避免路径含空格导致拼接碰撞，同时不在源码中嵌入裸控制字节
  return [real, root ?? '', scope ?? ''].join('\u0000')
}

/**
 * 目标路径归位——沿用工作区统一解析规则（相对按默认根、绝对须落根内）。
 *
 * 同时兼容声明根（如 macOS `/tmp/proj`）与规范根（`/private/tmp/proj`）；
 * 越界目标返回 `undefined`（交由执行闸门拦截，规约层不越权处理）。
 */
export function placeTarget(
  raw: string,
  workspace: WorkspaceService,
  roots: readonly string[],
  declared: readonly string[],
): Place | undefined {
  let absolute: string
  let root: string

  try {
    const resolved = workspace.resolve(raw)
    absolute = resolved.absolute
    if (resolved.root === undefined) return undefined
    root = resolved.root
  } catch {
    return undefined
  }

  const declaredRoot = declared[roots.indexOf(root)] ?? root
  const real =
    declaredRoot === root || isInside(absolute, root)
      ? absolute
      : isInside(absolute, declaredRoot)
        ? root + absolute.slice(declaredRoot.length)
        : absolute

  return { root, absolute: real, relative: relativeTo(root, real) }
}

/**
 * 计算目标所在目录到所属根（含根）的祖先目录链，由外向内返回。
 *
 * 目标本身是目录时从其自身起算；严格停在所属根，不向上穿透到家目录或上级仓库。
 */
export async function ancestorDirs(absolute: string, root: string): Promise<readonly string[]> {
  const chain: string[] = []
  let current = (await isDirectory(absolute)) ? absolute : dirname(absolute)

  for (let guard = 0; guard < 256; guard += 1) {
    if (!isInside(current, root)) break
    chain.push(current)
    if (current === root) break

    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return chain.reverse()
}

/** 白名单——注册的工作区根之内或用户显式允许的来源落点；其余一律不读。 */
export function isAllowed(
  real: string,
  roots: readonly string[],
  declared: readonly string[],
  sources: readonly Source[],
): boolean {
  if (roots.some((root) => isInside(real, root))) return true
  if (declared.some((root) => isInside(real, root))) return true

  return sources.some((source) => (source.isDir ? isInside(real, source.real) : real === source.real))
}

/**
 * 判断一条带条件规则是否适用于某个已归位目标——先比对所属根，再比对 `paths` 模式。
 *
 * 有根规则仅匹配所属根内的根相对路径（避免跨根误伤同名目录）；
 * 根外用户补充来源（`root === null`）同时匹配绝对路径与根相对路径。
 */
export function applies(entry: Loaded, place: Place): boolean {
  const bases =
    entry.rule.root === null
      ? [place.absolute, place.relative]
      : place.root === entry.rule.root
        ? [place.relative]
        : []

  return bases.some((base) => entry.conditions.some((pattern) => matchesPattern(pattern, base)))
}

export function compareLoaded(left: Loaded, right: Loaded): number {
  const [leftRoot = 0, leftDepth = 0, leftKind = 0, leftName = ''] = left.order
  const [rightRoot = 0, rightDepth = 0, rightKind = 0, rightName = ''] = right.order

  return (
    leftRoot - rightRoot ||
    leftDepth - rightDepth ||
    leftKind - rightKind ||
    (leftName < rightName ? -1 : leftName > rightName ? 1 : 0)
  )
}
