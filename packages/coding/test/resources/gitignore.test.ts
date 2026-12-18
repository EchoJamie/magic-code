import { describe, expect, test } from 'bun:test'
import { isGitignored, parseGitignore, type GitignoreLayer } from '../../src/resources/gitignore.ts'

function evalRules(gitignore: string, entryRel: string, isDir: boolean): boolean {
  const parts = entryRel.split('/')
  const name = parts[parts.length - 1] ?? entryRel
  const layers: GitignoreLayer[] = [{ baseRel: '', rules: parseGitignore(gitignore) }]
  return isGitignored(layers, entryRel, name, isDir)
}

describe('gitignore 解析与匹配', () => {
  test('忽略空行、# 注释与行尾未转义空格；保留 \\#、\\! 与 \\ 空格', () => {
    const content = [
      '',
      '# 这是注释',
      '   # 前导空格不是注释',
      '\\#literal.txt',
      '\\!bang.txt',
      'trimmed.txt   ',
      'kept\\   ',
    ].join('\n')

    expect(evalRules(content, '# 这是注释', false)).toBe(false)
    expect(evalRules(content, '   # 前导空格不是注释', false)).toBe(true)
    expect(evalRules(content, '#literal.txt', false)).toBe(true)
    expect(evalRules(content, '!bang.txt', false)).toBe(true)
    expect(evalRules(content, 'trimmed.txt', false)).toBe(true)
    expect(evalRules(content, 'trimmed.txt   ', false)).toBe(false)
    expect(evalRules(content, 'kept ', false)).toBe(true)
  })

  test('尾斜杠仅匹配目录，不匹配同名常规文件', () => {
    const content = 'target/\n.venv/\ndist/\n'

    expect(evalRules(content, 'target', true)).toBe(true)
    expect(evalRules(content, 'nested/target', true)).toBe(true)
    expect(evalRules(content, 'target', false)).toBe(false)
    expect(evalRules(content, '.venv', true)).toBe(true)
    expect(evalRules(content, 'dist', true)).toBe(true)
    expect(evalRules(content, 'dist', false)).toBe(false)
  })

  test('否定规则 !：后命中覆盖先命中，且支持 * / !*/ / !*.ts 白名单写法', () => {
    const basic = '*.log\n!keep.log\nkeep.log\n'
    expect(evalRules(basic, 'a.log', false)).toBe(true)
    expect(evalRules(basic, 'keep.log', false)).toBe(true)

    const reinclude = '*.log\n!keep.log\n'
    expect(evalRules(reinclude, 'a.log', false)).toBe(true)
    expect(evalRules(reinclude, 'sub/a.log', false)).toBe(true)
    expect(evalRules(reinclude, 'keep.log', false)).toBe(false)
    expect(evalRules(reinclude, 'sub/keep.log', false)).toBe(false)

    const whitelist = '*\n!*/\n!*.ts\n'
    expect(evalRules(whitelist, 'src', true)).toBe(false)
    expect(evalRules(whitelist, 'src/app.ts', false)).toBe(false)
    expect(evalRules(whitelist, 'src/app.js', false)).toBe(true)
  })

  test('锚定规则与双星 ** 通配符', () => {
    const content = [
      '/root-only.txt',
      'logs/*.log',
      '**/cache/*.tmp',
      'a/**/b/**/c.txt',
      'docs/**',
      'item-[!a].txt',
    ].join('\n')

    expect(evalRules(content, 'root-only.txt', false)).toBe(true)
    expect(evalRules(content, 'sub/root-only.txt', false)).toBe(false)

    expect(evalRules(content, 'logs/app.log', false)).toBe(true)
    expect(evalRules(content, 'logs/deep/app.log', false)).toBe(false)
    expect(evalRules(content, 'sub/logs/app.log', false)).toBe(false)

    expect(evalRules(content, 'cache/x.tmp', false)).toBe(true)
    expect(evalRules(content, 'sub/cache/x.tmp', false)).toBe(true)

    expect(evalRules(content, 'a/b/c.txt', false)).toBe(true)
    expect(evalRules(content, 'a/1/b/2/3/c.txt', false)).toBe(true)
    expect(evalRules(content, 'sub/a/b/c.txt', false)).toBe(false)

    expect(evalRules(content, 'docs', true)).toBe(false)
    expect(evalRules(content, 'docs/readme.md', false)).toBe(true)
    expect(evalRules(content, 'docs/sub/page.md', false)).toBe(true)

    expect(evalRules(content, 'item-b.txt', false)).toBe(true)
    expect(evalRules(content, 'item-a.txt', false)).toBe(false)
  })

  test('嵌套层叠（父目录与子目录 .gitignore 逐层求值）', () => {
    const layers: GitignoreLayer[] = [
      { baseRel: '', rules: parseGitignore('*.log\nsub/local.txt\n') },
      { baseRel: 'sub', rules: parseGitignore('!important.log\n/only-sub.txt\n') },
    ]

    expect(isGitignored(layers, 'sub/app.log', 'app.log', false)).toBe(true)
    expect(isGitignored(layers, 'sub/important.log', 'important.log', false)).toBe(false)
    expect(isGitignored(layers, 'sub/local.txt', 'local.txt', false)).toBe(true)
    expect(isGitignored(layers, 'sub/only-sub.txt', 'only-sub.txt', false)).toBe(true)
    expect(isGitignored(layers, 'sub/deep/only-sub.txt', 'only-sub.txt', false)).toBe(false)
  })
})
