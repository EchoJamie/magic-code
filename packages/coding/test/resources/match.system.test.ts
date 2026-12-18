/**
 * match 三层策略中的真实进程与 Git 仓边界测试（Tier 1 rg · Tier 2 git · 三层一致性对照）。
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
  resetRgProbeCacheForTest,
  resolveRgBinary,
  setMatchBackendOverrideForTest,
} from '../../src/resources/match.ts'

const roots: string[] = []
const waitMs = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'magic-match-sys-'))
  roots.push(root)
  return root
}

function freshSandbox(): { box: Sandbox; root: string } {
  const workspace = createWorkspaceService({ roots: [freshRoot()] })
  return { box: createSandbox({ workspace }), root: workspace.defaultRoot() }
}

function seed(root: string, relative: string, content: string): string {
  const absolute = join(root, relative)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content)
  return absolute
}

function relativeTo(root: string, hits: readonly MatchHit[]): string[] {
  return hits.map((hit) => hit.path.slice(root.length + 1)).sort()
}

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
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20_000))
    }
  }
  process.exit(matchedAny ? 0 : 1)
}
`
  writeFileSync(rgPath, script)
  chmodSync(rgPath, 0o755)
  return { rgPath, logPath }
}

function seedSharedRepoTree(root: string): void {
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
}

afterEach(() => {
  setMatchBackendOverrideForTest(undefined)
  resetRgProbeCacheForTest()
})

process.on('exit', () => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // 清理失败不影响判定
    }
  }
})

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

    const ctxTruncated = await box.match('hit', { mode: 'grep', context: 1, maxResults: 1 })
    expect(ctxTruncated).toEqual([
      { path: join(root, 'a.txt'), line: 1, text: 'line1', context: true },
      { path: join(root, 'a.txt'), line: 2, column: 1, text: 'hit1' },
      { path: join(root, 'a.txt'), line: 3, text: 'line3', context: true },
    ])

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
          await waitMs(5)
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

    seed(root, 'untracked.ts', 'const needle = "untracked"\n')
    seed(root, 'sub/ignored-in-sub.ts', 'const needle = "sub-ignored"\n')
    seed(root, 'sub/override.log', 'needle override\n')
    seed(root, 'local-excluded.ts', 'const needle = "local-excluded"\n')
    writeFileSync(join(root, '.git/info/exclude'), 'local-excluded.ts\n')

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

describe('match 三层一致性对照（Tier 1 rg · Tier 2 git · Tier 3 walk）', () => {
  type TierKind = 'tier1-rg' | 'tier2-git' | 'tier3-walk'

  async function runSuiteUnderTier(tier: TierKind) {
    const { box, root } = freshSandbox()
    seedSharedRepoTree(root)

    if (tier === 'tier2-git') {
      initGitRepo(root)
      runGitSync(root, 'add', '.gitignore', 'a.ts', 'src/b.ts')
      runGitSync(root, 'commit', '-m', 'partial track')
    }

    if (tier === 'tier1-rg') {
      const binDir = freshRoot()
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
