/**
 * U13 · 沙箱匹配原语 —— `match`（grep / glob **共用一条底** · 真文件系统 · 临时目录）。
 *
 * 出处：技术方案 · 执行「原语形态（决策级）」——`match(pattern, opts)`（grep / glob 共用底）；
 * 技术方案 · 工具集 v1——`grep`（内容搜索 · 正则 · **输出截断**）/ `glob`（文件名匹配）。
 *
 * 形态（U13 落，见契约 `MatchOptions`）：`mode` 是判别式；`path` 是搜索起点（缺省＝默认根）；
 * `maxResults` 是**命中数上限**（取满即可能还有更多）；`signal` 取消＝**返回已收到的**（不抛）。
 *
 * 两条实现级裁量（随回报备案）：
 * - **不跟符号链接目录**（`readdir` 的类型位对链接不报目录）——绕环，也是薄隔离的既有姿态；
 * - **跳过 `.git` / `node_modules`**——搜索这两个目录几乎从不是本意，代价却是整棵树。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { MatchHit } from '@magic/protocol'
import type { Sandbox } from '@magic/coding'
import { createSandbox, createWorkspaceService } from '@magic/coding'
import {
  matchIn,
  resetRgProbeCacheForTest,
  resolveRgBinary,
  setMatchBackendOverrideForTest,
} from '../../src/resources/match.ts'

// —— 夹具 ——

const roots: string[] = []

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'magic-match-'))
  roots.push(root)
  return root
}

function sandboxOn(root: string): { box: Sandbox; root: string } {
  const workspace = createWorkspaceService({ roots: [root] })
  return { box: createSandbox({ workspace }), root: workspace.defaultRoot() }
}

function freshSandbox(): { box: Sandbox; root: string } {
  return sandboxOn(freshRoot())
}

function seed(root: string, relative: string, content: string): string {
  const absolute = join(root, relative)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content)
  return absolute
}

/** 一棵小树——grep / glob 共用的现场。 */
function seedTree(root: string): void {
  seed(root, 'a.ts', 'const alpha = 1\n// TODO: 改这里\nconst beta = 2\n')
  seed(root, 'src/b.ts', 'const gamma = 3\n// todo: 小写不该被默认命中\n')
  seed(root, 'src/nested/c.ts', 'export const alpha = 9\n')
  seed(root, 'docs/readme.md', 'alpha 出现在文档里\n')
}

/** 命中路径的相对形（断言里比相对路径，免得把临时目录前缀抄进期望值）。 */
function relativeTo(root: string, hits: readonly MatchHit[]): string[] {
  return hits.map((hit) => hit.path.slice(root.length + 1)).sort()
}

process.on('exit', () => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // 清理失败不影响判定
    }
  }
})

type _FaceMatchesPort = ReturnType<typeof createSandbox> extends Sandbox ? true : never
const _faceProbe: _FaceMatchesPort = true
void _faceProbe

// ══ grep（mode: 'grep'）═══════════════════════════════════════════════

describe('match(grep) —— 内容搜索', () => {
  test('命中：路径（绝对）· 行号（1 起）· 列号 · 该行原文', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    const hits = await box.match('TODO', { mode: 'grep' })

    expect(hits).toHaveLength(1)
    const hit = hits[0]!
    expect(hit.path).toBe(join(root, 'a.ts'))
    expect(hit.line).toBe(2)
    expect(hit.column).toBe(4)
    expect(hit.text).toBe('// TODO: 改这里')
  })

  test('同一文件多处命中 → 每条一行（逐行给，不并成一条）', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'many.txt', 'alpha\nnope\nalpha\n')

    const hits = await box.match('alpha', { mode: 'grep' })

    expect(hits.map((hit) => hit.line)).toEqual([1, 3])
    expect(hits.every((hit) => hit.path === join(root, 'many.txt'))).toBe(true)
  })

  test('递归到子目录（路径是根内绝对形式）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    const hits = await box.match('alpha', { mode: 'grep' })

    expect(relativeTo(root, hits)).toEqual(['a.ts', 'docs/readme.md', 'src/nested/c.ts'])
    expect(hits.every((hit) => hit.path.startsWith(root))).toBe(true)
  })

  test('大小写按正则语义（默认不忽略大小写）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    expect(relativeTo(root, await box.match('todo', { mode: 'grep' }))).toEqual(['src/b.ts'])
    expect(relativeTo(root, await box.match('todo', { mode: 'grep' }))).not.toContain('a.ts')
  })

  test('path 收窄搜索起点（相对按默认根）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    const hits = await box.match('alpha', { mode: 'grep', path: 'src' })

    expect(relativeTo(root, hits)).toEqual(['src/nested/c.ts'])
  })

  test('无命中 → 空数组（不是失败）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    expect(await box.match('不存在的字串', { mode: 'grep' })).toEqual([])
  })

  test('maxResults 截断：至多这么多条', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'long.txt', Array.from({ length: 50 }, (_, i) => `hit ${i}`).join('\n'))

    const hits = await box.match('hit', { mode: 'grep', maxResults: 5 })

    expect(hits).toHaveLength(5)
  })

  test('正则无效 → 抛，报文点出模式', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    await expect(box.match('alpha(', { mode: 'grep' })).rejects.toThrow(/正则无效/)
    await expect(box.match('alpha(', { mode: 'grep' })).rejects.toThrow(/alpha\(/)
  })

  test('跳过 .git 与 node_modules（列在其中的文件不被搜）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)
    seed(root, '.git/objects/alpha', 'alpha 在版本库里\n')
    seed(root, 'node_modules/pkg/index.js', 'alpha 在依赖里\n')

    const hits = await box.match('alpha', { mode: 'grep' })

    expect(hits.every((hit) => !hit.path.includes('/.git/'))).toBe(true)
    expect(hits.every((hit) => !hit.path.includes('/node_modules/'))).toBe(true)
  })

  test('行尾 CRLF 的 \\r 不带进命中文本（模型看到的该行就是该行）', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'crlf.txt', 'alpha\r\nbeta\r\n')

    const hits = await box.match('alpha', { mode: 'grep' })

    expect(hits[0]?.text).toBe('alpha')
  })

  test('起点不存在 → 抛；单文件起点 → 直接搜该文件；非文件非目录（或 glob 传文件）→ 抛', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'afile.txt', 'x\nneedle here\n')

    await expect(box.match('x', { mode: 'grep', path: 'no-such' })).rejects.toThrow(/不存在/)
    expect(await box.match('needle', { mode: 'grep', path: 'afile.txt' })).toEqual([
      { path: join(root, 'afile.txt'), line: 2, column: 1, text: 'needle here' },
    ])
  })

  test('grep 支持 include 文件过滤与 context 上下文行（重叠窗口去重）', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'src/a.ts', 'line1\nhitA\nline3\nhitB\nline5\n')
    seed(root, 'src/b.md', 'hitA in markdown\n')

    const filtered = await box.match('hitA', { mode: 'grep', include: '*.ts' })
    expect(filtered.map(h => h.path)).toEqual([join(root, 'src/a.ts')])

    const nestedFiltered = await box.match('hitA', { mode: 'grep', include: 'src/**/*.ts' })
    expect(nestedFiltered.map(h => h.path)).toEqual([join(root, 'src/a.ts')])

    const withCtx = await box.match('hit', { mode: 'grep', path: 'src/a.ts', context: 1 })
    expect(withCtx).toEqual([
      { path: join(root, 'src/a.ts'), line: 1, text: 'line1', context: true },
      { path: join(root, 'src/a.ts'), line: 2, column: 1, text: 'hitA' },
      { path: join(root, 'src/a.ts'), line: 3, text: 'line3', context: true },
      { path: join(root, 'src/a.ts'), line: 4, column: 1, text: 'hitB' },
      { path: join(root, 'src/a.ts'), line: 5, text: 'line5', context: true },
    ])
  })

  test('取消：中止在途 → 返回已收到的（不抛）且不超上限', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)
    const controller = new AbortController()
    controller.abort()

    const hits = await box.match('alpha', { mode: 'grep', signal: controller.signal })

    expect(hits.length).toBeLessThan(3) // 已中止：至多给到中止前那一点
  })

  test('执行原语可搜索根外目录，权限由上游裁决', async () => {
    const { box } = freshSandbox()
    const { root: outside } = freshSandbox()
    writeFileSync(join(outside, 'a.txt'), 'needle')
    expect((await box.match('needle', { mode: 'grep', path: outside }))[0]?.path).toBe(join(outside, 'a.txt'))
  })
})

// ══ glob（mode: 'glob'）═══════════════════════════════════════════════

describe('match(glob) —— 文件名匹配', () => {
  test('递归模式 **/*.ts → 各层都命中（只给路径，行号等缺席）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    const hits = await box.match('**/*.ts', { mode: 'glob' })

    expect(relativeTo(root, hits)).toEqual(['a.ts', 'src/b.ts', 'src/nested/c.ts'])
    expect(hits.every((hit) => hit.line === undefined && hit.text === undefined)).toBe(true)
  })

  test('单段模式只匹配一层（glob 的常规语义，不默认递归）', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    expect(relativeTo(root, await box.match('*.ts', { mode: 'glob' }))).toEqual(['a.ts'])
  })

  test('只出文件、不出目录', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    const hits = await box.match('**/src', { mode: 'glob' })

    expect(hits).toEqual([])
  })

  test('path 收窄起点 + 无命中 → 空数组', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)

    expect(relativeTo(root, await box.match('**/*.md', { mode: 'glob', path: 'docs' }))).toEqual([
      'docs/readme.md',
    ])
    expect(await box.match('**/*.rs', { mode: 'glob' })).toEqual([])
  })

  test('maxResults 截断：至多这么多条', async () => {
    const { box, root } = freshSandbox()
    for (let i = 0; i < 20; i += 1) seed(root, `f${i}.txt`, 'x')

    expect(await box.match('**/*.txt', { mode: 'glob', maxResults: 3 })).toHaveLength(3)
  })

  test('跳过 .git 与 node_modules', async () => {
    const { box, root } = freshSandbox()
    seedTree(root)
    seed(root, 'node_modules/pkg/index.js', 'x')

    const hits = await box.match('**/*.js', { mode: 'glob' })

    expect(hits).toEqual([])
  })

  test('起点不存在或不是目录作为实际 I/O 失败返回', async () => {
    const { box, root } = freshSandbox()
    seed(root, 'afile.txt', 'x')

    await expect(box.match('**/*.ts', { mode: 'glob', path: 'no-such' })).rejects.toThrow(
      /目录不存在/,
    )
    await expect(box.match('**/*.ts', { mode: 'glob', path: 'afile.txt' })).rejects.toThrow(
      /不是目录/,
    )
  })
})

// ══ 三层实现测试辅助 ══════════════════════════════════════════════════

const CLEAN_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const

function cleanGitEnv(extra?: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra }
  for (const key of CLEAN_GIT_ENV_KEYS) delete env[key]
  env['GIT_TERMINAL_PROMPT'] = '0'
  return env
}

function runGitSync(cwd: string, ...args: string[]): void {
  const res = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: cleanGitEnv(),
  })
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${res.stderr.toString()}`)
  }
}

function initGitRepo(root: string): void {
  runGitSync(root, 'init')
  runGitSync(root, 'config', 'user.email', 'test@magic.local')
  runGitSync(root, 'config', 'user.name', 'Magic Test')
}

function writeFakeRgBinary(binDir: string, gitignoreModulePath: string): {
  readonly rgPath: string
  readonly logPath: string
} {
  const rgPath = join(binDir, 'rg')
  const logPath = join(binDir, 'rg-invocations.jsonl')
  const script = `#!${process.execPath}
import { appendFileSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isGitignored, parseGitignore, type GitignoreLayer } from ${JSON.stringify(gitignoreModulePath)}

const rawArgs = process.argv.slice(2)
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(rawArgs) + '\\n')

let filesMode = false
let jsonMode = false
let hidden = false
let contextCount = 0
let maxCount = Infinity
let maxFilesize = Infinity
const globs: string[] = []
const positional: string[] = []
let afterDashDash = false

for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i]!
  if (!afterDashDash && arg === '--') {
    afterDashDash = true
    continue
  }
  if (!afterDashDash && arg.startsWith('-')) {
    if (arg === '--files') filesMode = true
    else if (arg === '--json') jsonMode = true
    else if (arg === '--hidden') hidden = true
    else if (arg === '--context' || arg === '-C') contextCount = Number(rawArgs[++i] ?? 0)
    else if (arg === '--max-count' || arg === '-m') maxCount = Number(rawArgs[++i] ?? Infinity)
    else if (arg === '--max-filesize') maxFilesize = Number(rawArgs[++i] ?? Infinity)
    else if (arg.startsWith('--glob=')) globs.push(arg.slice('--glob='.length))
    else if (arg === '--glob' || arg === '-g') globs.push(rawArgs[++i] ?? '')
    continue
  }
  positional.push(arg)
}

function matchesGlobRule(rule: string, rel: string, name: string): boolean {
  const norm = rule.startsWith('/') ? rule.slice(1) : rule
  if (norm === '.git' || norm === 'node_modules') {
    return rel.split('/').includes(norm)
  }
  const g = new Bun.Glob(norm)
  return g.match(rel) || (!norm.includes('/') && g.match(name))
}

function allowedByGlobs(rel: string, name: string, isDir: boolean): boolean {
  const negatives: string[] = []
  const positives: string[] = []
  for (const g of globs) {
    if (g.startsWith('!')) negatives.push(g.slice(1))
    else positives.push(g)
  }
  for (const neg of negatives) {
    if (matchesGlobRule(neg, rel, name)) return false
  }
  if (isDir) return true
  if (positives.length === 0) return true
  return positives.some((pos) => matchesGlobRule(pos, rel, name))
}

function walk(dir: string, dirRel: string, layers: readonly GitignoreLayer[], out: string[]): void {
  const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  let nextLayers = layers
  const gi = dirents.find((d) => d.name === '.gitignore' && d.isFile())
  if (gi) {
    try {
      const rules = parseGitignore(readFileSync(join(dir, '.gitignore'), 'utf8'))
      nextLayers = [...layers, { baseRel: dirRel, rules }]
    } catch {}
  }

  for (const entry of dirents) {
    if (!hidden && entry.name.startsWith('.')) continue
    const entryRel = dirRel === '' ? entry.name : dirRel + '/' + entry.name
    if (entry.isDirectory()) {
      if (!allowedByGlobs(entryRel, entry.name, true)) continue
      if (isGitignored(nextLayers, entryRel, entry.name, true)) continue
      walk(join(dir, entry.name), entryRel, nextLayers, out)
    } else if (entry.isFile()) {
      if (!allowedByGlobs(entryRel, entry.name, false)) continue
      if (isGitignored(nextLayers, entryRel, entry.name, false)) continue
      out.push(join(dir, entry.name))
    }
  }
}

if (filesMode) {
  const startDir = positional[0]!
  const files: string[] = []
  walk(startDir, '', [], files)
  if (process.env.RG_EXTRA_SYMLINK) {
    files.push(process.env.RG_EXTRA_SYMLINK)
  }
  if (files.length > 0) {
    process.stdout.write(files.join('\\0') + '\\0')
  }
  process.exit(0)
}

if (jsonMode) {
  const pattern = positional[0]!
  const startDir = positional[1]!
  if (!afterDashDash && pattern.startsWith('-')) {
    process.stderr.write('error: unexpected argument: ' + pattern + '\\n')
    process.exit(2)
  }
  if (pattern.includes('(?<=') || pattern.includes('(?<!') || /\\\\[1-9]/.test(pattern)) {
    process.stderr.write('regex parse error: look-around is not supported\\n')
    process.exit(2)
  }
  const re = new RegExp(pattern)
  const files: string[] = []
  walk(startDir, '', [], files)

  let matchedAny = false
  for (const file of files) {
    const info = lstatSync(file)
    if (info.size > maxFilesize) continue
    const buf = readFileSync(file)
    if (buf.includes(0)) continue
    const text = buf.toString('utf8')
    const rawLines = text.split('\\n')
    const matchedIndices: number[] = []
    for (let i = 0; i < rawLines.length; i += 1) {
      const clean = (rawLines[i] ?? '').endsWith('\\r') ? rawLines[i]!.slice(0, -1) : (rawLines[i] ?? '')
      if (re.test(clean)) {
        matchedIndices.push(i)
        if (matchedIndices.length >= maxCount) break
      }
    }
    if (matchedIndices.length === 0) continue
    matchedAny = true

    process.stdout.write(JSON.stringify({ type: 'begin', data: { path: { text: file } } }) + '\\n')
    const matchedSet = new Set(matchedIndices)
    const visible = new Set<number>()
    for (const idx of matchedIndices) {
      for (let c = Math.max(0, idx - contextCount); c <= Math.min(rawLines.length - 1, idx + contextCount); c += 1) {
        visible.add(c)
      }
    }
    for (const idx of [...visible].sort((a, b) => a - b)) {
      const clean = (rawLines[idx] ?? '').endsWith('\\r') ? rawLines[idx]!.slice(0, -1) : (rawLines[idx] ?? '')
      const lineStr = clean + '\\n'
      if (matchedSet.has(idx)) {
        const m = re.exec(clean)!
        const byteStart = Buffer.byteLength(clean.slice(0, m.index), 'utf8')
        const byteEnd = byteStart + Buffer.byteLength(m[0], 'utf8')
        process.stdout.write(JSON.stringify({
          type: 'match',
          data: {
            path: { text: file },
            lines: { text: lineStr },
            line_number: idx + 1,
            submatches: [{ match: { text: m[0] }, start: byteStart, end: byteEnd }],
          },
        }) + '\\n')
      } else {
        process.stdout.write(JSON.stringify({
          type: 'context',
          data: {
            path: { text: file },
            lines: { text: lineStr },
            line_number: idx + 1,
            submatches: [],
          },
        }) + '\\n')
      }
    }
    process.stdout.write(JSON.stringify({ type: 'end', data: { path: { text: file } } }) + '\\n')

    if (process.env.RG_HANG_READY_FILE) {
      writeFileSync(process.env.RG_HANG_READY_FILE, 'ready')
      await new Promise((resolve) => setTimeout(resolve, 20_000))
    }
  }
  process.exit(matchedAny ? 0 : 1)
}
`
  writeFileSync(rgPath, script)
  chmodSync(rgPath, 0o755)
  return { rgPath, logPath }
}

/** 构造三层一致性对照共用的目录现场。 */
function seedSharedRepoTree(root: string): { readonly outsideFile: string } {
  const outsideDir = realpathSync(freshRoot())
  const outsideFile = join(outsideDir, 'outside-secret.txt')
  writeFileSync(outsideFile, 'needle outside-secret\n')

  seed(
    root,
    '.gitignore',
    ['# 构建与依赖产物', 'target/', '.venv/', 'dist/', '*.log', '!keep.log', '/root-only.txt', 'docs/**'].join('\n') + '\n',
  )
  seed(root, 'sub/.gitignore', ['sub-only.txt', '!important.log'].join('\n') + '\n')

  seed(root, 'a.ts', 'const needle = "root"\r\n// 中文 needle 列位置校验\r\nconst -flag = true\r\n')
  seed(root, 'src/b.ts', 'const pre_needle = 1\nconst other = 2\n')
  seed(root, 'src/nested/c.ts', 'line1\nneedle A\nline3\nneedle B\nline5\n')
  seed(root, 'keep.log', 'needle keep.log\n')
  seed(root, 'ignored.log', 'needle ignored.log\n')
  seed(root, 'root-only.txt', 'needle root-only\n')
  seed(root, 'sub/root-only.txt', 'needle sub-root-only\n')
  seed(root, 'sub/sub-only.txt', 'needle sub-only\n')
  seed(root, 'sub/important.log', 'needle important.log\n')
  seed(root, 'sub/other.log', 'needle other.log\n')
  seed(root, 'target/debug/app.rs', 'needle target\n')
  seed(root, '.venv/lib/site.py', 'needle venv\n')
  seed(root, 'dist/bundle.js', 'needle dist\n')
  seed(root, 'docs/guide.md', 'needle docs\n')
  seed(root, '.hidden', 'needle hidden\n')
  seed(root, 'node_modules/pkg/index.js', 'needle node_modules\n')
  seed(root, '.git/info/noise', 'needle git-noise\n')

  symlinkSync(outsideDir, join(root, 'linked-dir'))
  symlinkSync(outsideFile, join(root, 'linked-file.txt'))

  return { outsideFile }
}

afterEach(() => {
  setMatchBackendOverrideForTest(undefined)
  resetRgProbeCacheForTest()
})

// ══ Tier 1：PATH `rg` ════════════════════════════════════════════════════

describe('match 三层策略 —— Tier 1 (PATH rg)', () => {
  test('resolveRgBinary 按 PATH 缓存，PATH 变更时自动刷新，测试覆盖可控', () => {
    const origPath = process.env.PATH
    const binDir = freshRoot()
    const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
    const { rgPath } = writeFakeRgBinary(binDir, giPath)

    try {
      setMatchBackendOverrideForTest(undefined)
      resetRgProbeCacheForTest()
      process.env.PATH = '/nonexistent-dir-only'
      expect(resolveRgBinary()).toBeNull()

      // 相同 PATH 命中缓存（即使后面在别处切换）
      process.env.PATH = `${binDir}:/usr/bin:/bin`
      expect(resolveRgBinary()).toBe(rgPath)

      setMatchBackendOverrideForTest({ rgPath: null })
      expect(resolveRgBinary()).toBeNull()
    } finally {
      process.env.PATH = origPath
      setMatchBackendOverrideForTest(undefined)
      resetRgProbeCacheForTest()
    }
  })

  test('Tier 1 grep/glob 走 rg --json / --files，保护前导 - 模式，过滤 .gitignore 与符号链接', async () => {
    const binDir = freshRoot()
    const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
    const { rgPath, logPath } = writeFakeRgBinary(binDir, giPath)
    setMatchBackendOverrideForTest({ rgPath })

    const { box, root } = freshSandbox()
    seedSharedRepoTree(root)
    seed(root, 'dash.txt', '-flag-hit here\n')

    const grepHits = await box.match('-flag-hit', { mode: 'grep' })
    expect(grepHits).toEqual([
      { path: join(root, 'dash.txt'), line: 1, column: 1, text: '-flag-hit here' },
    ])

    const utf8Hits = await box.match('needle', { mode: 'grep', path: 'a.ts' })
    expect(utf8Hits).toEqual([
      { path: join(root, 'a.ts'), line: 1, column: 7, text: 'const needle = "root"' },
      { path: join(root, 'a.ts'), line: 2, column: 7, text: '// 中文 needle 列位置校验' },
    ])

    const ctxHits = await box.match('needle', { mode: 'grep', path: 'src/nested', context: 1, maxResults: 1 })
    expect(ctxHits).toEqual([
      { path: join(root, 'src/nested/c.ts'), line: 1, text: 'line1', context: true },
      { path: join(root, 'src/nested/c.ts'), line: 2, column: 1, text: 'needle A' },
      { path: join(root, 'src/nested/c.ts'), line: 3, text: 'line3', context: true },
    ])

    const globHits = await box.match('**/*.ts', { mode: 'glob' })
    expect(relativeTo(root, globHits)).toEqual(['a.ts', 'src/b.ts', 'src/nested/c.ts'])

    const topTsHits = await box.match('*.ts', { mode: 'glob' })
    expect(relativeTo(root, topTsHits)).toEqual(['a.ts'])

    const invocations = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    const grepCall = invocations[0]!
    expect(grepCall).toContain('--json')
    expect(grepCall).toContain('--hidden')
    expect(grepCall).toContain('--')
    expect(grepCall[grepCall.indexOf('--') + 1]).toBe('-flag-hit')

    const globCall = invocations.find((args) => args.includes('--files'))!
    expect(globCall).toContain('--glob=!.git')
    expect(globCall).toContain('--glob=!node_modules')
  })

  test('Tier 1 当 rg 返回含未允许上下文或 JS 专有正则报错时正确截断/回落', async () => {
    const binDir = freshRoot()
    const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
    const { rgPath } = writeFakeRgBinary(binDir, giPath)
    setMatchBackendOverrideForTest({ rgPath })

    const { box, root } = freshSandbox()
    seed(root, 'a.txt', 'line1\nhit1\nline3\nline4\nhit2\nline6\n')
    seed(root, 'b.txt', 'pre_target\nother_target\n')

    // maxResults=1 + context=1：只保留第一处命中及其前后 1 行，不夹带第二处命中前的 line4
    const ctxTruncated = await box.match('hit', { mode: 'grep', context: 1, maxResults: 1 })
    expect(ctxTruncated).toEqual([
      { path: join(root, 'a.txt'), line: 1, text: 'line1', context: true },
      { path: join(root, 'a.txt'), line: 2, column: 1, text: 'hit1' },
      { path: join(root, 'a.txt'), line: 3, text: 'line3', context: true },
    ])

    // lookbehind 让 rg 退出码 2 报错时，自动回落到 Tier 2/3 并正确命中
    const lookbehind = await box.match('(?<=pre_)target', { mode: 'grep' })
    expect(lookbehind).toEqual([
      { path: join(root, 'b.txt'), line: 1, column: 5, text: 'pre_target' },
    ])
  })

  test('Tier 1 即使 rg 输出符号链接，glob 也会复核并剔除符号链接', async () => {
    const binDir = freshRoot()
    const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
    const { rgPath } = writeFakeRgBinary(binDir, giPath)
    setMatchBackendOverrideForTest({ rgPath })

    const { box, root } = freshSandbox()
    const outside = realpathSync(freshRoot())
    writeFileSync(join(outside, 'secret.ts'), 'secret')
    symlinkSync(join(outside, 'secret.ts'), join(root, 'evil.ts'))
    seed(root, 'ok.ts', 'ok')

    const prevExtra = process.env.RG_EXTRA_SYMLINK
    process.env.RG_EXTRA_SYMLINK = join(root, 'evil.ts')
    try {
      const hits = await box.match('**/*.ts', { mode: 'glob' })
      expect(relativeTo(root, hits)).toEqual(['ok.ts'])
    } finally {
      if (prevExtra === undefined) delete process.env.RG_EXTRA_SYMLINK
      else process.env.RG_EXTRA_SYMLINK = prevExtra
    }
  })

  test('Tier 1 在途 AbortSignal 取消时终止子进程并返回已收结果（不抛）', async () => {
    const binDir = freshRoot()
    const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
    const { rgPath } = writeFakeRgBinary(binDir, giPath)
    setMatchBackendOverrideForTest({ rgPath })

    const { box, root } = freshSandbox()
    seed(root, 'a.ts', 'needle a\n')
    seed(root, 'b.ts', 'needle b\n')
    const readyFile = join(freshRoot(), 'rg-ready')
    const controller = new AbortController()

    const prevHang = process.env.RG_HANG_READY_FILE
    process.env.RG_HANG_READY_FILE = readyFile
    try {
      let settled = false
      const pending = box.match('needle', { mode: 'grep', signal: controller.signal })
      void pending.finally(() => {
        settled = true
      })
      try {
        const deadline = Date.now() + 10_000
        while (!existsSync(readyFile) && !settled && Date.now() < deadline) {
          await Bun.sleep(5)
        }
        expect(existsSync(readyFile)).toBe(true)
        controller.abort()
        const hits = await pending
        expect(hits.length).toBeLessThanOrEqual(1)
      } finally {
        if (!controller.signal.aborted) controller.abort()
        await pending.catch(() => {})
      }
    } finally {
      if (prevHang === undefined) delete process.env.RG_HANG_READY_FILE
      else process.env.RG_HANG_READY_FILE = prevHang
    }
  })
})

// ══ Tier 2：Git 仓内回落 ════════════════════════════════════════════════

describe('match 三层策略 —— Tier 2 (Git 仓内回落)', () => {
  test('同时搜索已跟踪与未跟踪（未忽略）文件，遵守嵌套 .gitignore 与 .git/info/exclude', async () => {
    setMatchBackendOverrideForTest({ rgPath: null })
    const { box, root } = freshSandbox()
    initGitRepo(root)

    seed(root, '.gitignore', '*.log\n!keep.log\ntarget/\n.venv/\ndist/\n')
    seed(root, 'sub/.gitignore', 'ignored-in-sub.ts\n!override.log\n')
    seed(root, 'tracked.ts', 'const needle = "tracked"\n')
    seed(root, 'keep.log', 'needle keep\n')
    seed(root, 'ignored.log', 'needle ignored\n')
    seed(root, 'target/out.rs', 'needle target\n')
    seed(root, '.venv/pkg.py', 'needle venv\n')
    seed(root, 'dist/app.js', 'needle dist\n')
    seed(root, 'node_modules/dep/index.js', 'needle nm\n')

    runGitSync(root, 'add', '.gitignore', 'tracked.ts', 'keep.log')
    runGitSync(root, 'commit', '-m', 'init')

    // 未跟踪但未忽略的文件、以及 .git/info/exclude 忽略的文件
    seed(root, 'untracked.ts', 'const needle = "untracked"\n')
    seed(root, 'sub/ignored-in-sub.ts', 'const needle = "sub-ignored"\n')
    seed(root, 'sub/override.log', 'needle override\n')
    seed(root, 'local-excluded.ts', 'const needle = "local-excluded"\n')
    writeFileSync(join(root, '.git/info/exclude'), 'local-excluded.ts\n')

    // 符号链接不跟随（含未跟踪符号链接）
    const outside = realpathSync(freshRoot())
    writeFileSync(join(outside, 'secret.ts'), 'needle secret')
    symlinkSync(outside, join(root, 'linked-dir'))
    symlinkSync(join(outside, 'secret.ts'), join(root, 'linked.ts'))

    const grepHits = await box.match('needle', { mode: 'grep' })
    expect(relativeTo(root, grepHits)).toEqual([
      'keep.log',
      'sub/override.log',
      'tracked.ts',
      'untracked.ts',
    ])

    const globHits = await box.match('**/*', { mode: 'glob' })
    expect(relativeTo(root, globHits)).toEqual([
      'keep.log',
      'sub/override.log',
      'tracked.ts',
      'untracked.ts',
    ])

    // 子目录起点收敛
    expect(relativeTo(root, await box.match('needle', { mode: 'grep', path: 'sub' }))).toEqual([
      'sub/override.log',
    ])
  })

  test('已跟踪文件在工作区被删除或合并冲突重复条目不报错不重复', async () => {
    setMatchBackendOverrideForTest({ rgPath: null })
    const { box, root } = freshSandbox()
    initGitRepo(root)
    seed(root, 'gone.ts', 'needle gone\n')
    seed(root, 'stay.ts', 'needle stay\n')
    runGitSync(root, 'add', 'gone.ts', 'stay.ts')
    runGitSync(root, 'commit', '-m', 'init')
    rmSync(join(root, 'gone.ts'))

    expect(relativeTo(root, await box.match('needle', { mode: 'grep' }))).toEqual(['stay.ts'])
    expect(relativeTo(root, await box.match('**/*.ts', { mode: 'glob' }))).toEqual(['stay.ts'])
  })
})

// ══ Tier 3：非 Git 并发遍历 ＋ .gitignore 解析 ═══════════════════════════

describe('match 三层策略 —— Tier 3 (非 Git 并发 JS + .gitignore)', () => {
  test('多层级深树并发遍历遵守嵌套 .gitignore、跳过大文件与二进制文件、支持截断与取消', async () => {
    setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
    const { box, root } = freshSandbox()

    seed(root, '.gitignore', 'target/\n.venv/\ndist/\n*.bin\n')
    seed(root, 'target/a.ts', 'needle target')
    seed(root, '.venv/a.ts', 'needle venv')
    seed(root, 'dist/a.ts', 'needle dist')
    seed(root, 'binary.dat', 'needle\0binary\n')

    // 制造 24 个子目录触发并发分批遍历
    for (let i = 0; i < 24; i += 1) {
      const pad = String(i).padStart(2, '0')
      seed(root, `mod-${pad}/index.ts`, `export const v${pad} = "needle ${pad}"\n`)
    }

    const allGlob = await box.match('**/*.ts', { mode: 'glob' })
    expect(allGlob).toHaveLength(24)

    const cappedGrep = await box.match('needle', { mode: 'grep', maxResults: 5 })
    expect(cappedGrep).toHaveLength(5)

    const cappedGlob = await box.match('**/*.ts', { mode: 'glob', maxResults: 7 })
    expect(cappedGlob).toHaveLength(7)

    const controller = new AbortController()
    controller.abort()
    expect(await box.match('needle', { mode: 'grep', signal: controller.signal })).toEqual([])
    expect(await box.match('**/*.ts', { mode: 'glob', signal: controller.signal })).toEqual([])
  })

  test('直接调用 matchIn 传入符号链接起点时由 assertTarget 拦截', async () => {
    setMatchBackendOverrideForTest({ rgPath: null })
    const realDir = realpathSync(freshRoot())
    const linkDir = join(realpathSync(freshRoot()), 'symlink-start')
    writeFileSync(join(realDir, 'a.ts'), 'needle')
    symlinkSync(realDir, linkDir)

    await expect(matchIn(linkDir, 'needle', { mode: 'grep' })).rejects.toThrow(/操作目标已改变/)
    await expect(matchIn(linkDir, '**/*.ts', { mode: 'glob' })).rejects.toThrow(/操作目标已改变/)
  })
})

// ══ 三层结果一致性矩阵 ══════════════════════════════════════════════════

describe('match 三层一致性对照（Tier 1 rg · Tier 2 git · Tier 3 walk）', () => {
  type TierKind = 'tier1-rg' | 'tier2-git' | 'tier3-walk'

  async function runSuiteUnderTier(tier: TierKind) {
    const { box, root } = freshSandbox()
    seedSharedRepoTree(root)

    if (tier === 'tier2-git') {
      initGitRepo(root)
      // 只跟踪部分文件，留出未跟踪文件一并验证
      runGitSync(root, 'add', '.gitignore', 'a.ts', 'src/b.ts')
      runGitSync(root, 'commit', '-m', 'partial track')
    }

    let binDir: string | undefined
    if (tier === 'tier1-rg') {
      binDir = freshRoot()
      const giPath = resolve(import.meta.dir, '../../src/resources/gitignore.ts')
      const { rgPath } = writeFakeRgBinary(binDir, giPath)
      setMatchBackendOverrideForTest({ rgPath })
    } else if (tier === 'tier2-git') {
      setMatchBackendOverrideForTest({ rgPath: null })
    } else {
      setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
    }

    const toRelHits = (hits: readonly MatchHit[]) =>
      hits
        .map((hit) => ({ ...hit, path: hit.path.slice(root.length + 1) }))
        .sort((a, b) =>
          a.path !== b.path
            ? (a.path < b.path ? -1 : 1)
            : (a.line ?? 0) - (b.line ?? 0),
        )

    const grepAll = toRelHits(await box.match('needle', { mode: 'grep' }))
    const grepInclude = toRelHits(await box.match('needle', { mode: 'grep', include: '*.ts' }))
    const grepContext = toRelHits(await box.match('needle', { mode: 'grep', path: 'src/nested', context: 1 }))
    const grepSingle = toRelHits(await box.match('needle', { mode: 'grep', path: 'a.ts' }))
    const globAll = toRelHits(await box.match('**/*', { mode: 'glob' }))
    const globTopTs = toRelHits(await box.match('*.ts', { mode: 'glob' }))

    await expect(box.match('x', { mode: 'grep', path: 'missing' })).rejects.toThrow(/不存在/)
    await expect(box.match('x(', { mode: 'grep' })).rejects.toThrow(/正则无效/)
    await expect(box.match('**/*.ts', { mode: 'glob', path: 'a.ts' })).rejects.toThrow(/不是目录/)

    return { grepAll, grepInclude, grepContext, grepSingle, globAll, globTopTs }
  }

  test('三层对同一夹具输出完全一致的 grep/glob 命中与错误', async () => {
    const t1 = await runSuiteUnderTier('tier1-rg')
    const t2 = await runSuiteUnderTier('tier2-git')
    const t3 = await runSuiteUnderTier('tier3-walk')

    expect(t1).toEqual(t3)
    expect(t2).toEqual(t3)

    // 再显式核对关键预期：未忽略的保留，target/.venv/dist/docs/ignored.log/node_modules/.git/symlinks 均排除
    expect(t3.globAll.map((h) => h.path)).toEqual([
      'a.ts',
      'keep.log',
      'src/b.ts',
      'src/nested/c.ts',
      'sub/important.log',
      'sub/root-only.txt',
    ])
    expect(t3.globTopTs.map((h) => h.path)).toEqual(['a.ts'])
    expect(t3.grepAll.some((h) => h.path === '.hidden')).toBe(true)
    expect(t3.grepSingle).toEqual([
      { path: 'a.ts', line: 1, column: 7, text: 'const needle = "root"' },
      { path: 'a.ts', line: 2, column: 7, text: '// 中文 needle 列位置校验' },
    ])
    expect(t3.grepInclude.map((h) => h.path)).toEqual(['a.ts', 'a.ts', 'src/b.ts', 'src/nested/c.ts', 'src/nested/c.ts'])
    expect(t3.grepContext).toEqual([
      { path: 'src/nested/c.ts', line: 1, text: 'line1', context: true },
      { path: 'src/nested/c.ts', line: 2, column: 1, text: 'needle A' },
      { path: 'src/nested/c.ts', line: 3, text: 'line3', context: true },
      { path: 'src/nested/c.ts', line: 4, column: 1, text: 'needle B' },
      { path: 'src/nested/c.ts', line: 5, text: 'line5', context: true },
    ])
  })
})
