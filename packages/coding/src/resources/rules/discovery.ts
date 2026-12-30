/**
 * 规约发现与目录扫描 —— 目录规约、规则目录递归遍历与用户补充来源归位扫描。
 *
 * 只读扫描：跟随符号链接前先经白名单与访问环双重闸门，所有非缺席类 I/O 异常统一上报诊断并置截断位。
 */

import type { ProjectRule, RulesProblem } from '@magic/protocol'
import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { isInside } from '../workspace.ts'
import {
  gone,
  presenceOf,
  reasonOf,
  relativeTo,
  sameFile,
  tryLook,
  unscanned,
  type Presence,
} from './fs-helpers.ts'
import {
  DIRECTORY_DOCS,
  candidateOf,
  type Candidate,
  type Marks,
  type Source,
  type SourceBook,
} from './types.ts'

// ══ ① 目录规约 ════════════════════════════════════════════════════════

export type DirectoryDocs = (dir: string, root: string, rootIndex: number) => Promise<readonly Candidate[]>

/** 同一个目录只判一次——根一级与目标祖先目录常命中同一目录。 */
export function memoDirectoryDocs(problems: RulesProblem[]): DirectoryDocs {
  const memo = new Map<string, readonly Candidate[]>()

  return async (dir, root, rootIndex) => {
    const cached = memo.get(dir)
    if (cached !== undefined) return cached

    const found = await directoryDocsOf(dir, root, rootIndex, problems)
    memo.set(dir, found)
    return found
  }
}

/**
 * 某个目录的目录规约——`AGENTS.md` 优先；两条入口指同一份实体时只读一次；
 * 两份不同实体时采 `AGENTS.md`，并明确上报未采用的兼容文档。
 */
async function directoryDocsOf(
  dir: string,
  root: string,
  rootIndex: number,
  problems: RulesProblem[],
): Promise<readonly Candidate[]> {
  const present: {
    readonly name: string
    readonly file: string
    readonly kind: ProjectRule['kind']
    readonly presence: Presence
  }[] = []

  for (const name of DIRECTORY_DOCS) {
    const file = join(dir, name)
    const presence = await presenceOf(file)
    if (presence.kind === 'absent') continue
    present.push({ name, file, kind: name === 'AGENTS.md' ? 'agents' : 'claude-md', presence })
  }

  const first = present[0]
  if (first === undefined) return []

  const said = (name: string): string => {
    const relativeDir = relativeTo(root, dir)
    return relativeDir === '' ? name : `${relativeDir}${sep}${name}`
  }

  // 项在但目标不可读（断链/权限）：保留原生占位并报错，禁止同目录兼容文档悄悄接管
  if (first.presence.kind === 'unreadable') {
    const others = present.slice(1).map((entry) => entry.name)
    problems.push({
      path: first.file,
      kind: 'error',
      message:
        `这一份取不到（断链或目标不可读）——${first.presence.reason}` +
        (others.length === 0 ? '' : `。按「${first.name} 优先」，同目录的 ${others.join(' / ')} 不接管`),
    })

    return [candidateOf(first.kind, first.file, root, dir, rootIndex, said(first.name))]
  }

  if (present.length === 1) {
    return [candidateOf(first.kind, first.file, root, dir, rootIndex, said(first.name))]
  }

  const second = present[1] as (typeof present)[number]

  // 软链接指向同实体：只读一次（按优先级保留原生入口）
  if (await sameFile(first.file, second.file)) {
    return [candidateOf(first.kind, first.file, root, dir, rootIndex, said(first.name))]
  }

  problems.push({
    path: dir,
    kind: 'choice',
    message:
      `同目录两份不同实体：采用 ${first.name}，未采用 ${second.name}——` +
      `要一并加载，请把 ${second.file} 写进配置的 rules.sources`,
  })

  return [candidateOf(first.kind, first.file, root, dir, rootIndex, said(first.name))]
}

// ══ ② 规则目录 ════════════════════════════════════════════════════════

/**
 * 递归收集一个规则目录下的 `*.md`：`name` 相对所属根，`ruleKey` 相对规则目录（用于同根同名判定）。
 * 目录不存在属常态静默返回；存在但不可读则报错并置完整性截断标记。
 */
export async function scanRulesDir(
  dir: string,
  root: string,
  kind: ProjectRule['kind'],
  rootIndex: number,
  problems: RulesProblem[],
  allowed: (real: string) => boolean,
  marks: Marks,
): Promise<readonly Candidate[]> {
  const isDir = await tryLook(dir, '目录读不动', async () => (await stat(dir)).isDirectory(), problems, marks)
  if (isDir.kind !== 'ok' || !isDir.value) return []

  const label = relativeTo(root, dir)

  return (await walkMarkdown(dir, allowed, problems, marks)).map((file) =>
    candidateOf(
      kind,
      file,
      root,
      root,
      rootIndex,
      `${label}${sep}${relativeTo(dir, file)}`,
      relativeTo(dir, file),
    ),
  )
}

/**
 * 递归遍历目录收集 `*.md` 并按字典序稳定排序。
 * 跟随符号链接，但下探前受白名单（`allowed`）、环检测（`visited`）与最大深度（32）约束。
 */
async function walkMarkdown(
  dir: string,
  allowed: (real: string) => boolean,
  problems: RulesProblem[],
  marks: Marks,
): Promise<readonly string[]> {
  const found: string[] = []
  await walk(dir, found, new Set<string>(), problems, allowed, marks)

  return found.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

async function walk(
  dir: string,
  found: string[],
  visited: Set<string>,
  problems: RulesProblem[],
  allowed: (real: string) => boolean,
  marks: Marks,
  depth = 0,
): Promise<void> {
  if (depth > 32) {
    problems.push({ path: dir, kind: 'error', message: '目录层级过深（超过 32 层）——已停在这一层，不再往下' })
    marks.truncated = true
    return
  }

  const resolved = await tryLook(dir, '目录读不动', async () => await realpath(dir), problems, marks)
  if (resolved.kind !== 'ok') return
  const real = resolved.value

  if (!allowed(real)) {
    problems.push({
      path: dir,
      kind: 'error',
      message:
        `指向工作区之外的目录（真身 ${real}）——没进去。要读它，` +
        `请把这个真身也写进配置的 rules.linkSources`,
    })
    return
  }

  if (visited.has(real)) {
    problems.push({ path: dir, kind: 'error', message: `目录循环——又绕回 ${real}，只读一次、不再往下` })
    return
  }
  visited.add(real)

  const read = await tryLook(dir, '目录读不动', async () => await readdir(dir, { withFileTypes: true }), problems, marks)
  if (read.kind !== 'ok') return
  const entries: Dirent[] = read.value

  for (const entry of entries) {
    marks.signal?.throwIfAborted()
    const child = join(dir, entry.name)

    // 类型按 `stat` 判定（跟随链接），因为 Dirent 对符号链接既非目录也非文件
    let kind: 'file' | 'directory' | 'other' = 'other'
    try {
      const info = await stat(child)
      kind = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
    } catch (error) {
      // `*.md` 断链/不可读时仍记入候选并报错，确保原生占位有效、阻止兼容规则静默顶替
      if (entry.name.endsWith('.md')) {
        problems.push({
          path: child,
          kind: 'error',
          message: `这一份取不到（断链或目标不可读）——${reasonOf(error)}`,
        })
        found.push(child)
      } else if (!gone(error)) {
        // 非 `.md` 条目可能是目录或目录链接；遇到非缺席错误说明其下可能漏扫，须上报并置截断位
        unscanned(problems, marks, child, '这一项读不动', error)
      }
      continue
    }

    if (kind === 'directory') await walk(child, found, visited, problems, allowed, marks, depth + 1)
    else if (kind === 'file' && entry.name.endsWith('.md')) found.push(child)
  }
}

// ══ ③ 补充来源 ════════════════════════════════════════════════════════

/**
 * 归位用户配置的来源名册（`sources` / `linkSources`）：要求绝对路径并校验可达性。
 *
 * `sources` 是待加载材料，任一条归位失败均置 `marks.truncated = true`；
 * `linkSources` 仅是链接读取许可，归位失败仅报诊断，不影响本趟材料完整性。
 */
export async function resolveSources(
  raw: readonly string[],
  book: SourceBook,
  problems: RulesProblem[],
  marks: Marks,
): Promise<readonly Source[]> {
  const resolved: Source[] = []
  const material = book === 'sources'

  for (const [index, entry] of raw.entries()) {
    marks.signal?.throwIfAborted()
    const at = `rules.${book} 第 ${index + 1} 条`

    if (!isAbsolute(entry)) {
      problems.push({
        path: entry,
        kind: 'error',
        message: `${at}须是绝对路径——相对串的基准是进程当前目录，换个地方启动就指到别处去了`,
      })
      if (material) marks.truncated = true
      continue
    }

    let real: string
    try {
      real = await realpath(entry)
    } catch (error) {
      problems.push({ path: entry, kind: 'error', message: `${at}不存在或不可达——${reasonOf(error)}` })
      if (material) marks.truncated = true
      continue
    }

    try {
      resolved.push({ real, isDir: (await stat(real)).isDirectory() })
    } catch (error) {
      problems.push({ path: entry, kind: 'error', message: `${at}取不到状态——${reasonOf(error)}` })
      if (material) marks.truncated = true
    }
  }

  return resolved
}

/**
 * 扫描用户点名的补充来源：目录递归收其下 `*.md`，文件直接作为规则候选。
 * 落在某工作区根内则归该根；根外则作为全局补充来源（`root` / `scope` 为 `null`）。
 */
export async function scanSource(
  source: Source,
  roots: readonly string[],
  rootIndex: number,
  problems: RulesProblem[],
  marks: Marks,
): Promise<readonly Candidate[]> {
  const home = roots.find((root) => isInside(source.real, root)) ?? null
  const inside = (real: string): boolean => isInside(real, source.real)
  const files = source.isDir ? await walkMarkdown(source.real, inside, problems, marks) : [source.real]

  return files.map((file) => {
    const name = home === null ? file : relativeTo(home, file)
    return candidateOf('source', file, home, home, rootIndex, name)
  })
}
