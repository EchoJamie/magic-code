import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  deriveDefaultAlias,
  managedWorktreePath,
  projectIdOf,
  resolveUniqueAlias,
  sanitizeWorktreeAlias,
} from '../../src/resources/worktree/paths.ts'

describe('worktree/paths · 扁平安全路径与 alias 规则', () => {
  test('projectIdOf 生成稳定 slug-hash8 格式', () => {
    const id1 = projectIdOf('/Users/alice/workspace/magic')
    const id2 = projectIdOf('/Users/alice/workspace/magic')
    expect(id1).toBe(id2)
    expect(id1).toMatch(/^magic-[a-f0-9]{8}$/)
    expect(id1).not.toBe(projectIdOf('/Users/alice/workspace/magic-other'))
  })

  test('sanitizeWorktreeAlias 将斜杠与空白折叠为连字符并限制长度', () => {
    expect(sanitizeWorktreeAlias('feat/work-graph-goal')).toBe('feat-work-graph-goal')
    expect(sanitizeWorktreeAlias('  Fix/Bugs  -- UI.. ')).toBe('fix-bugs-ui')
    const long = 'a'.repeat(80)
    expect(sanitizeWorktreeAlias(long).length).toBeLessThanOrEqual(48)
    expect(() => sanitizeWorktreeAlias('')).toThrow()
    expect(() => sanitizeWorktreeAlias('.')).toThrow()
    expect(() => sanitizeWorktreeAlias('..')).toThrow()
    expect(() => sanitizeWorktreeAlias('///')).toThrow()
  })

  test('deriveDefaultAlias 单仓取 branch，多仓取 repoName-branch', () => {
    expect(deriveDefaultAlias({ repoName: 'magic-code', branch: 'feat/work-graph-goal', multiRepo: false }))
      .toBe('feat-work-graph-goal')
    expect(deriveDefaultAlias({ repoName: 'magic-code', branch: 'feat/work-graph-goal', multiRepo: true }))
      .toBe('magic-code-feat-work-graph-goal')
  })

  test('resolveUniqueAlias 冲突时追加 -2/-3 并守住 48 字符上限', () => {
    const taken = new Set(['feat-x', 'feat-x-2'])
    expect(resolveUniqueAlias('feat-x', taken)).toBe('feat-x-3')
    expect(resolveUniqueAlias('feat-x', new Set(), (a) => a === 'feat-x')).toBe('feat-x-2')

    const maxBase = 'x'.repeat(48)
    const next = resolveUniqueAlias(maxBase, new Set([maxBase]))
    expect(next.length).toBeLessThanOrEqual(48)
    expect(next).toMatch(/-2$/)
  })

  test('managedWorktreePath 固定落在 <magicBase>/worktrees/<projectId>/<alias>', () => {
    const path = managedWorktreePath('/tmp/magic-home', 'magic-12345678', 'magic-code/feat/x')
    expect(path).toBe(join('/tmp/magic-home', 'worktrees', 'magic-12345678', 'magic-code-feat-x'))
  })
})
