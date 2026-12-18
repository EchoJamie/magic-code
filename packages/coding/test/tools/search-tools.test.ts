/**
 * U13 · 搜索与列目录工具 —— `grep` · `glob` · `ls`（工具集 v1）。
 *
 * 判据（任务书 · 退出条件）：**逐工具用例——六个工具各走通一遍**；**危险归类正确**
 * （三件皆轻，照契约冻结行声明）。真文件系统那一趟在 `playground/` 的冒烟脚本里
 * （本包 `test/**` 只许取 `@magic/contracts` ＋ `@magic/faux`）。
 *
 * 本文件钉两件：**参数怎么摆到沙箱**（`mode` 判别式 / 起点 / 上限 / 取消）与
 * **结果怎么成文**（命中一行一条 · 空结果明说 · 取满上限不假装完整）。
 */

import { describe, expect, test } from 'bun:test'
import type { MatchHit } from '@magic/protocol'
import { TOOLSET_V1 } from '@magic/coding'
import { makeFauxSandbox } from '../support/faux/index.ts'
import { SEARCH_MAX_OUTPUT_BYTES, SEARCH_MAX_RESULTS } from '../../src/tools/search-tools.ts'
import { makeToolDeps } from './helpers.ts'

function row(name: string): (typeof TOOLSET_V1)[number] {
  const found = TOOLSET_V1.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`契约里没有 ${name} 行`)
  return found
}

function hit(overrides: Partial<MatchHit> = {}): MatchHit {
  return { path: '/work/proj/src/a.ts', line: 3, column: 7, text: 'const a = 1', ...overrides }
}

// ══ grep ══════════════════════════════════════════════════════════════

describe('grep', () => {
  test('走通：mode=grep ＋ 起点 ＋ 上限交给沙箱，命中成「路径:行号: 原文」', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ hits: [hit(), hit({ path: '/work/proj/b.md', line: 9, text: '# a' })] }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'grep', args: { pattern: 'const', path: 'src' } },
      {},
    )

    expect(sandbox.matches).toHaveLength(1)
    expect(sandbox.matches[0]?.pattern).toBe('const')
    expect(sandbox.matches[0]?.opts.mode).toBe('grep')
    expect(sandbox.matches[0]?.opts.path).toBe('/work/proj/src')
    expect(sandbox.matches[0]?.opts.maxResults).toBe(SEARCH_MAX_RESULTS)

    expect(result.ok).toBe(true)
    expect(result.output).toBe('/work/proj/src/a.ts:3: const a = 1\n/work/proj/b.md:9: # a')
  })

  test('起点缺省在裁决前固定为工作区根', async () => {
    const { runtime, sandbox } = makeToolDeps()

    await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})

    expect(sandbox.matches[0]?.opts.path).toBe('/work/proj')
  })

  test('取消面透传（长搜索可被 Ctrl-C 收掉）', async () => {
    const { runtime, sandbox } = makeToolDeps()
    const controller = new AbortController()

    await runtime.invoke(
      { id: 'c1', name: 'grep', args: { pattern: 'x' } },
      { signal: controller.signal },
    )

    expect(sandbox.matches[0]?.opts.signal).toBe(controller.signal)
  })

  test('无命中 → 明说（空输出会被当成失败）', async () => {
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ hits: [] }) })

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})

    expect(result.ok).toBe(true)
    expect(result.output).toBe('[无命中]')
  })

  test('取满上限 → **不假装完整**（明说可能还有更多）', async () => {
    const many = Array.from({ length: SEARCH_MAX_RESULTS }, (_, index) => hit({ line: index + 1 }))
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ hits: many }) })

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})

    expect(result.output.endsWith(`[命中达到上限 ${SEARCH_MAX_RESULTS}——可能还有更多]`)).toBe(true)
  })

  test('单条命中行超长 → 按字节封顶，不把整行带回', async () => {
    const huge = 'z'.repeat(5 * 1024 * 1024)
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ hits: [hit({ text: huge })] }) })

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})
    const bytes = new TextEncoder().encode(result.output ?? '').byteLength

    expect(bytes).toBeLessThanOrEqual(SEARCH_MAX_OUTPUT_BYTES + 256) // 说明行另算
    expect(result.output).toContain('/work/proj/src/a.ts:3: zzz')
    expect(result.output).toContain(`输出已截断：超过 ${SEARCH_MAX_OUTPUT_BYTES} 字节`)
  })

  test('多条命中累计超字节上限 → 截在边界并说明', async () => {
    const line = 'w'.repeat(10 * 1024)
    const hits = Array.from({ length: 10 }, (_, index) => hit({ line: index + 1, text: line }))
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ hits }) })

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})
    const bytes = new TextEncoder().encode(result.output ?? '').byteLength

    expect(bytes).toBeLessThanOrEqual(SEARCH_MAX_OUTPUT_BYTES + 256)
    expect(result.output).toContain(`输出已截断：超过 ${SEARCH_MAX_OUTPUT_BYTES} 字节`)
  })

  test('无效正则在审批前报参数错误', async () => {
    const failing = {
      ...makeFauxSandbox(),
      match: () => Promise.reject(new Error('正则无效（alpha(）：Invalid regular expression')),
    }
    const { runtime, gate } = makeToolDeps({ sandbox: failing })

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'alpha(' } }, {})

    expect(result.ok).toBe(false)
    expect(result.output).toBe('参数错误：pattern 须为有效的 JavaScript 正则')
    expect(gate.requests).toHaveLength(0)
  })

  test('参数错误：pattern 缺键回显收到的键 / 空串报值错误，都不碰沙箱', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const noPattern = await runtime.invoke({ id: 'c1', name: 'grep', args: { path: 'src' } }, {})
    expect(noPattern.output).toBe('参数错误（grep）：缺少必填字段 pattern；本次收到的键：path；需要字段：pattern')

    const emptyPattern = await runtime.invoke({ id: 'c1b', name: 'grep', args: { pattern: '' } }, {})
    expect(emptyPattern.output).toBe('参数错误：pattern 须为非空字符串')

    const badPath = await runtime.invoke(
      { id: 'c2', name: 'grep', args: { pattern: 'x', path: '' } },
      {},
    )
    expect(badPath.output).toBe('参数错误：path 须为非空字符串')

    expect(sandbox.matches).toEqual([])
  })

  test('路径与模式传反：失败一次说清两个键是什么并给出调用形状（D64）', async () => {
    // 实测：模型把模式塞进 path，沙箱回「不是目录——模式 …」，模型只能再猜。
    // 判据：同一条失败里读得到「pattern 是正则 / path 是可选目录 / 须为目录 /
    // grep(pattern, path?)」，且名分只出现一次（D41 的重复随搜索措辞一并收掉）。
    for (const reason of [
      '搜索失败（/work/proj/a.ts）：不是目录——模式 a.ts',
      '搜索失败（/work/proj/no-such）：目录不存在——模式 x',
    ]) {
      const failing = { ...makeFauxSandbox(), match: () => Promise.reject(new Error(reason)) }
      const { runtime, gate } = makeToolDeps({ sandbox: failing })

      const result = await runtime.invoke(
        { id: 'c1', name: 'grep', args: { pattern: 'src/a.ts', path: 'a.ts' } },
        {},
      )

      expect(result.ok).toBe(false)
      expect(result.output).toContain('pattern 是正则')
      expect(result.output).toContain('path 是可选文件或目录')
      expect(result.output).toContain('grep(pattern, path?)')
      expect(result.output.split('搜索失败').length - 1).toBe(1)
      // 两个键都是串 ⇒ 先走既有权限判定；失败发生在裁决之后（权限路径不变）
      expect(gate.requests).toHaveLength(1)
    }
  })

  test('描述写清 pattern 是正则、path 是可选文件或目录，且与 U129 默认放行一致（D64）', () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'grep')
    const parameters = spec?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined

    expect(parameters?.properties?.['pattern']?.description).toContain('正则')
    expect(parameters?.properties?.['pattern']?.description).toContain('不是路径')
    expect(parameters?.properties?.['path']?.description).toContain('可选文件或目录')
    expect(parameters?.properties?.['path']?.description).toContain('工作区外路径也可直接指定')
    expect(parameters?.properties?.['path']?.description).not.toContain('明确授权')
  })

  test('include 与 context 透传给沙箱，上下文行用 -行号- 格式化，非法参数在审批前报', async () => {
    const { runtime, sandbox, gate } = makeToolDeps({
      sandbox: makeFauxSandbox({
        hits: [
          { path: '/work/proj/src/a.ts', line: 2, text: 'before', context: true },
          hit({ line: 3, text: 'const a = 1' }),
          { path: '/work/proj/src/a.ts', line: 4, text: 'after', context: true },
        ],
      }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'grep', args: { pattern: 'const', path: 'src', include: '*.ts', context: 1 } },
      {},
    )
    expect(result.ok).toBe(true)
    expect(sandbox.matches[0]?.opts.include).toBe('*.ts')
    expect(sandbox.matches[0]?.opts.context).toBe(1)
    expect(result.output).toBe(
      '/work/proj/src/a.ts-2- before\n/work/proj/src/a.ts:3: const a = 1\n/work/proj/src/a.ts-4- after',
    )

    const badInclude = await runtime.invoke({ id: 'c2', name: 'grep', args: { pattern: 'x', include: '' } }, {})
    expect(badInclude.ok).toBe(false)
    expect(badInclude.output).toContain('include 须为非空字符串')

    const badCtx = await runtime.invoke({ id: 'c3', name: 'grep', args: { pattern: 'x', context: -1 } }, {})
    expect(badCtx.ok).toBe(false)
    expect(badCtx.output).toContain('context 须为非负整数')
    expect(gate.requests).toHaveLength(1)
  })

  test('有效调用照旧只经过既有权限判定一次（D64 只改错误文案）', async () => {
    const { runtime, gate } = makeToolDeps()

    const result = await runtime.invoke({ id: 'c1', name: 'grep', args: { pattern: 'x' } }, {})

    expect(result.ok).toBe(true)
    expect(gate.requests).toHaveLength(1)
  })

  test('危险归类＝轻（照契约冻结行声明）', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'grep')

    expect(spec?.summary).toBe(row('grep').summary)
    expect(spec?.danger).toEqual({ level: 'light' })
  })
})

// ══ glob ══════════════════════════════════════════════════════════════

describe('glob', () => {
  test('走通：mode=glob，命中只有路径（无行号）', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({
        hits: [{ path: '/work/proj/src/a.ts' }, { path: '/work/proj/src/b.ts' }],
      }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'glob', args: { pattern: '**/*.ts' } },
      {},
    )

    expect(sandbox.matches[0]?.pattern).toBe('**/*.ts')
    expect(sandbox.matches[0]?.opts.mode).toBe('glob')

    expect(result.ok).toBe(true)
    expect(result.output).toBe('/work/proj/src/a.ts\n/work/proj/src/b.ts')
  })

  test('无命中 → 明说', async () => {
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ hits: [] }) })

    const result = await runtime.invoke({ id: 'c1', name: 'glob', args: { pattern: '**/*.rs' } }, {})

    expect(result.output).toBe('[无命中]')
  })

  test('参数错误：pattern 取不到时回显收到的键', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const empty = await runtime.invoke({ id: 'c1', name: 'glob', args: {} }, {})
    expect(empty.output).toBe('参数错误（glob）：缺少必填字段 pattern；本次没有收到任何参数；需要字段：pattern')

    const misnamed = await runtime.invoke({ id: 'c2', name: 'glob', args: { query: '*.ts' } }, {})
    expect(misnamed.output).toBe('参数错误（glob）：缺少必填字段 pattern；本次收到的键：query；需要字段：pattern')

    expect(sandbox.matches).toEqual([])
  })

  test('描述与 U129 默认放行一致：工作区外路径也可直接指定', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(definition => definition.name === 'glob')?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(parameters?.properties?.['path']?.description).toContain('工作区外路径也可直接指定')
    expect(parameters?.properties?.['path']?.description).not.toContain('明确授权')
  })

  test('危险归类＝轻', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'glob')

    expect(spec?.summary).toBe(row('glob').summary)
    expect(spec?.danger).toEqual({ level: 'light' })
  })
})

// ══ ls ════════════════════════════════════════════════════════════════

describe('ls', () => {
  test('走通：目录带尾斜杠、文件带字节数', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({
        dirs: {
          '/work/proj/src': [
            { name: 'a.ts', kind: 'file', size: 12 },
            { name: 'nested', kind: 'directory' },
          ],
        },
      }),
    })

    const result = await runtime.invoke({ id: 'c1', name: 'ls', args: { path: 'src' } }, {})

    expect(sandbox.lists).toEqual(['/work/proj/src'])
    expect(result.ok).toBe(true)
    expect(result.output).toBe('a.ts  (12 字节)\nnested/')
  })

  test('起点缺省在裁决前固定为工作区根', async () => {
    const { runtime, sandbox } = makeToolDeps()

    await runtime.invoke({ id: 'c1', name: 'ls', args: {} }, {})

    expect(sandbox.lists).toEqual(['/work/proj'])
  })

  test('空目录 → 明说', async () => {
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ dirs: { vacant: [] } }) })

    const result = await runtime.invoke({ id: 'c1', name: 'ls', args: { path: 'vacant' } }, {})

    expect(result.ok).toBe(true)
    expect(result.output).toBe('[空目录]')
  })

  test('沙箱失败（目录不存在 / 是文件）→ ok:false ＋ 沙箱那句**逐字**回填（列目录归文件类）', async () => {
    // `ls` 与 `grep` / `glob` 同在这个文件里，但**归文件类**（U83 · D41 只碰读 / 写 /
    // 列目录 / 编辑）：沙箱那句 `列目录失败（path）：目录不存在` 已是一整句 ⇒ 原样回填。
    // ⚠️ 上面搜索那两支**不在本单的边界内**，它们的措辞一个字不动。
    const reason = '列目录失败（/w/no-such）：目录不存在'
    const failing = {
      ...makeFauxSandbox(),
      list: () => Promise.reject(new Error(reason)),
    }
    const { runtime } = makeToolDeps({ sandbox: failing })

    const result = await runtime.invoke({ id: 'c1', name: 'ls', args: { path: 'no-such' } }, {})

    expect(result.ok).toBe(false)
    expect(result.output).toBe(reason)
    expect(result.output.split('列目录失败').length - 1).toBe(1)
  })

  test('参数错误：path 给了却不成形（不静默当缺省）', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const result = await runtime.invoke({ id: 'c1', name: 'ls', args: { path: 7 } }, {})

    expect(result.output).toBe('参数错误：path 须为非空字符串')
    expect(sandbox.lists).toEqual([])
  })

  test('描述与 U129 默认放行一致：工作区外路径也可直接指定', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(definition => definition.name === 'ls')?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(parameters?.properties?.['path']?.description).toContain('工作区外路径也可直接指定')
    expect(parameters?.properties?.['path']?.description).not.toContain('明确授权')
  })

  test('危险归类＝轻', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'ls')

    expect(spec?.summary).toBe(row('ls').summary)
    expect(spec?.danger).toEqual({ level: 'light' })
  })
})
