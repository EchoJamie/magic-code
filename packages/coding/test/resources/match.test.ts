import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MatchHit } from '@magic/protocol'
import type { Sandbox } from '@magic/coding'
import { createSandbox, createWorkspaceService } from '@magic/coding'
import {
  matchIn,
  resetRgProbeCacheForTest,
  setMatchBackendOverrideForTest,
  streamDelimited,
} from '../../src/resources/match.ts'

const roots: string[] = []

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'magic-match-'))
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

function seedTree(root: string): void {
  seed(root, 'a.ts', 'const alpha = 1\n// TODO: 改这里\nconst beta = 2\n')
  seed(root, 'src/b.ts', 'const gamma = 3\n// todo: 小写不该被默认命中\n')
  seed(root, 'src/nested/c.ts', 'export const alpha = 9\n')
  seed(root, 'docs/readme.md', 'alpha 出现在文档里\n')
}

function relativeTo(root: string, hits: readonly MatchHit[]): string[] {
  return hits.map((hit) => hit.path.slice(root.length + 1)).sort()
}

beforeEach(() => {
  setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
})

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

type _FaceMatchesPort = ReturnType<typeof createSandbox> extends Sandbox ? true : never
const _faceProbe: _FaceMatchesPort = true
void _faceProbe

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

  test('起点不存在 → 抛；单文件起点 → 直接搜该文件；非文件非目录 → 抛', async () => {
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

    expect(hits.length).toBeLessThan(3)
  })

  test('执行原语可搜索根外目录，权限由上游裁决', async () => {
    const { box } = freshSandbox()
    const { root: outside } = freshSandbox()
    writeFileSync(join(outside, 'a.txt'), 'needle')
    expect((await box.match('needle', { mode: 'grep', path: outside }))[0]?.path).toBe(join(outside, 'a.txt'))
  })
})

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

describe('match 并发 JS 遍历 + .gitignore', () => {
  test('多层级深树并发遍历遵守嵌套 .gitignore、跳过大文件与二进制文件、支持截断与取消', async () => {
    setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
    const { box, root } = freshSandbox()

    seed(root, '.gitignore', 'target/\n.venv/\ndist/\n*.bin\n')
    seed(root, 'target/a.ts', 'needle target')
    seed(root, '.venv/a.ts', 'needle venv')
    seed(root, 'dist/a.ts', 'needle dist')
    seed(root, 'binary.dat', 'needle\0binary\n')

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
    setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
    const realDir = realpathSync(freshRoot())
    const linkDir = join(realpathSync(freshRoot()), 'symlink-start')
    writeFileSync(join(realDir, 'a.ts'), 'needle')
    symlinkSync(realDir, linkDir)

    await expect(matchIn(linkDir, 'needle', { mode: 'grep' })).rejects.toThrow(/操作目标已改变/)
    await expect(matchIn(linkDir, '**/*.ts', { mode: 'glob' })).rejects.toThrow(/操作目标已改变/)
  })

  test('streamDelimited 跨块多字节 UTF-8、空记录、无尾分隔符与提前停止均正确处理', async () => {
    const utf8 = Buffer.from('头\n\n中文字段-长行' + 'a'.repeat(4096) + '\n尾', 'utf8')
    const chunks: Uint8Array[] = []
    for (let i = 0; i < utf8.length; i += 7) {
      // 复用小切片模拟流跨块切开 UTF-8 字符与长行
      chunks.push(new Uint8Array(utf8.subarray(i, i + 7)))
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const seen: string[] = []
    await streamDelimited(stream, 0x0a, (rec) => {
      seen.push(rec)
      return true
    })
    expect(seen).toEqual(['头', '', '中文字段-长行' + 'a'.repeat(4096), '尾'])

    const earlyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('one\ntwo\nthree\n'))
        controller.close()
      },
    })
    const earlySeen: string[] = []
    await streamDelimited(earlyStream, 0x0a, (rec) => {
      earlySeen.push(rec)
      return rec !== 'two'
    })
    expect(earlySeen).toEqual(['one', 'two'])
  })

  test('多文件 grep 在 overlapping context 与 maxResults 截断时将越界匹配转为 context 行', async () => {
    setMatchBackendOverrideForTest({ rgPath: null, disableGit: true })
    const { box, root } = freshSandbox()
    seed(root, '0-first.txt', 'hit-0')
    seed(root, '1-second.txt', Array.from({ length: 16 }, (_, i) => (i === 9 || i === 11 ? `hit-${i + 1}` : `line-${i + 1}`)).join('\n'))
    const hits = await box.match('hit-', { mode: 'grep', context: 2, maxResults: 2 })
    expect(hits).toEqual([
      { path: join(root, '0-first.txt'), line: 1, column: 1, text: 'hit-0' },
      { path: join(root, '1-second.txt'), line: 8, text: 'line-8', context: true },
      { path: join(root, '1-second.txt'), line: 9, text: 'line-9', context: true },
      { path: join(root, '1-second.txt'), line: 10, column: 1, text: 'hit-10' },
      { path: join(root, '1-second.txt'), line: 11, text: 'line-11', context: true },
      { path: join(root, '1-second.txt'), line: 12, text: 'hit-12', context: true },
    ])
  })
})
