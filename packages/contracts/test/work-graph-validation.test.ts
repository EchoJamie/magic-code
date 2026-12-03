import { describe, expect, test } from 'bun:test'
import { validateWorkGraph, type WorkNode } from '../src/conversation/work-node.ts'

const node = (
  nodeId: string,
  opts: Partial<Pick<WorkNode, 'dependsOn' | 'expects' | 'state'>> & {
    readonly readPaths?: readonly string[]
    readonly writePaths?: readonly string[]
  } = {},
): WorkNode => ({
  nodeId,
  collaborationId: 'c1',
  scope: `范围 ${nodeId}`,
  expects: opts.expects ?? `验收 ${nodeId}`,
  state: opts.state ?? 'working',
  dependsOn: opts.dependsOn ?? [],
  at: 1,
  instantiateSpec: {
    tools: ['read', 'write'],
    ...(opts.readPaths === undefined ? {} : { readPaths: opts.readPaths }),
    ...(opts.writePaths === undefined ? {} : { writePaths: opts.writePaths }),
  },
})

describe('validateWorkGraph · 工作图单一真源预检', () => {
  test('缺失依赖、自环、多跳环、空 expects 均检出并阻断', () => {
    const res = validateWorkGraph([
      node('a', { expects: '   ', dependsOn: ['missing-dep'] }),
      node('b', { dependsOn: ['b'] }),
      node('c', { dependsOn: ['d'] }),
      node('d', { dependsOn: ['c'] }),
    ])
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.kind === 'missing-expects' && i.nodes.includes('a'))).toBe(true)
    expect(res.issues.some(i => i.kind === 'missing-dependency' && i.nodes.includes('missing-dep'))).toBe(true)
    expect(res.issues.some(i => i.kind === 'cycle' && i.nodes.includes('b'))).toBe(true)
    expect(res.issues.some(i => i.kind === 'cycle' && i.nodes.includes('c') && i.nodes.includes('d'))).toBe(true)
  })

  test('无传递依赖的并行节点：写-写重叠、目录前缀与通配符重叠、读-写重叠均检出', () => {
    const ww = validateWorkGraph([
      node('a', { writePaths: ['src/auth/login.ts'] }),
      node('b', { writePaths: ['./src/auth/'] }),
    ])
    expect(ww.ok).toBe(false)
    expect(ww.issues[0]?.kind).toBe('path-conflict')

    const glob = validateWorkGraph([
      node('a', { writePaths: ['packages/host/src/**'] }),
      node('b', { readPaths: ['packages/host/src/manager.ts'] }),
    ])
    expect(glob.ok).toBe(false)
    expect(glob.issues[0]?.kind).toBe('path-conflict')
  })

  test('读-读不冲突；经 dependsOn（含多跳传递依赖）排序后不再报并行冲突；已 pass 节点不阻塞', () => {
    const rr = validateWorkGraph([
      node('a', { readPaths: ['src/shared.ts'], writePaths: ['src/a.ts'] }),
      node('b', { readPaths: ['src/shared.ts'], writePaths: ['src/b.ts'] }),
    ])
    expect(rr.ok).toBe(true)

    // a → mid → c（传递依赖消除 c 对 a 的写-写冲突）
    const ordered = validateWorkGraph([
      node('a', { writePaths: ['src/shared.ts'] }),
      node('mid', { dependsOn: ['a'], writePaths: ['src/mid.ts'] }),
      node('c', { dependsOn: ['mid'], readPaths: ['src/shared.ts'], writePaths: ['src/shared.ts'] }),
    ])
    expect(ordered.ok).toBe(true)

    const withPass = validateWorkGraph([
      node('a', { state: 'pass', writePaths: ['src/shared.ts'] }),
      node('b', { state: 'working', writePaths: ['src/shared.ts'] }),
    ])
    expect(withPass.ok).toBe(true)
  })
})
