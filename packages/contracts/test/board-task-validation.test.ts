import { describe, expect, test } from 'bun:test'
import { isValidMemberSlug, parseBoardMentions, validateBoardTasks } from '../src/conversation/work-coordination.ts'

describe('MAGIC-19 · Board 纯函数契约校验', () => {
  test('isValidMemberSlug 拒绝 all / coordinator 与非法格式，接受 1-32 位 slug', () => {
    expect(isValidMemberSlug('a')).toBe(true)
    expect(isValidMemberSlug('parser')).toBe(true)
    expect(isValidMemberSlug('worker-1_a')).toBe(true)
    expect(isValidMemberSlug('a'.repeat(32))).toBe(true)
    expect(isValidMemberSlug('a'.repeat(33))).toBe(false)
    expect(isValidMemberSlug('all')).toBe(false)
    expect(isValidMemberSlug('coordinator')).toBe(false)
    expect(isValidMemberSlug('')).toBe(false)
    expect(isValidMemberSlug('-bad')).toBe(false)
    expect(isValidMemberSlug('Upper')).toBe(false)
    expect(isValidMemberSlug('has space')).toBe(false)
  })

  test('parseBoardMentions 按边界提取 @name/@coordinator/@all 并忽略邮箱与重复项', () => {
    expect(parseBoardMentions('@parser 请看 #1，顺便通知 @coordinator 和 @all，再问 @parser')).toEqual([
      'parser',
      'coordinator',
      'all',
    ])
    expect(parseBoardMentions('联系 dev@example.com，然后请「@verifier-1」复核。')).toEqual([
      'verifier-1',
    ])
  })

  test('validateBoardTasks 仅检出缺失/重复 id、空 title、缺失依赖与环；允许多任务并行（无审批/路径冲突锁）', () => {
    const invalid = validateBoardTasks([
      { id: '', title: '无名', dependsOn: [] },
      { id: 'a', title: '   ', dependsOn: ['missing-dep'] },
      { id: 'a', title: '重复', dependsOn: [] },
      { id: 'b', title: '自环', dependsOn: ['b'] },
      { id: 'c', title: '互环 1', dependsOn: ['d'] },
      { id: 'd', title: '互环 2', dependsOn: ['c'] },
    ])
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.issues.some(i => i.kind === 'missing-id')).toBe(true)
      expect(invalid.issues.some(i => i.kind === 'duplicate-id' && i.tasks.includes('a'))).toBe(true)
      expect(invalid.issues.some(i => i.kind === 'empty-title' && i.tasks.includes('a'))).toBe(true)
      expect(invalid.issues.some(i => i.kind === 'missing-dependency' && i.tasks.includes('missing-dep'))).toBe(true)
      expect(invalid.issues.some(i => i.kind === 'cycle' && i.tasks.includes('b'))).toBe(true)
      expect(invalid.issues.some(i => i.kind === 'cycle' && i.tasks.includes('c') && i.tasks.includes('d'))).toBe(true)
    }

    const dag = validateBoardTasks([
      { id: 't1', title: '拆分接口', dependsOn: [] },
      { id: 't2', title: '并发单测', dependsOn: [] },
      { id: 't3', title: '集成回归', dependsOn: ['t1', 't2'] },
    ])
    expect(dag.ok).toBe(true)
  })
})
