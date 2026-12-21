import { describe, expect, test } from 'bun:test'
import { createRegistry, defineTool } from '../../src/tools/registry.ts'

describe('defineTool 属性描述符保留', () => {
  test('保留动态 unavailable getter，不提前求值且随状态切换', () => {
    let reason: string | undefined = '未配置服务'
    let reads = 0
    const tool = defineTool({
      spec: {
        name: 'dynamic_probe',
        summary: '动态可用性测试工具',
        parameters: { type: 'object', properties: {} },
        danger: { level: 'light' },
      },
      get unavailable() {
        reads += 1
        return reason
      },
      prepare: (args) => args,
      run: () => ({ ok: true, output: 'ok' }),
    })

    expect(reads).toBe(0)
    expect(tool.unavailable).toBe('未配置服务')
    expect(createRegistry([tool]).definitions).toEqual([])

    reason = undefined
    expect(tool.unavailable).toBeUndefined()
    expect(createRegistry([tool]).definitions.map((spec) => spec.name)).toEqual(['dynamic_probe'])

    reason = '配额耗尽'
    expect(tool.unavailable).toBe('配额耗尽')
    expect(createRegistry([tool]).definitions).toEqual([])
  })
})
