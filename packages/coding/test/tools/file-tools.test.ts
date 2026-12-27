/**
 * 文件类工具 —— `read` · `write` · `edit`（工具集 v1）。
 *
 * 判据（任务书 · 退出条件）：**逐工具用例——六个工具各走通一遍**（真文件系统在
 * `playground/` 的冒烟脚本里：本包 `test/**` 只许取 `@magic/protocol` ＋ `@magic/faux`）；
 * **`edit` 要覆盖唯一定位 · 失配即报**。
 *
 * 本文件钉的是**本域该做什么**：参数怎么摆、结果怎么成文、失败怎么回填。
 * 「与真沙箱接得上」由冒烟那一趟补（替身无法替代真实沙箱接缝）。
 */

import { describe, expect, test } from 'bun:test'
import type { ReadResult } from '@magic/protocol'
import { TOOLSET_V1 } from '@magic/coding'
import { makeFauxSandbox } from '../support/faux/index.ts'
import { BLOB_THRESHOLD_BYTES } from '@magic/agent-core'
import { EDIT_MAX_READ_BYTES } from '../../src/tools/file-tools.ts'
import { makeToolDeps } from './helpers.ts'

/** 取工具集 v1 的冻结行（断言「声明」时对照用）。 */
function row(name: string): (typeof TOOLSET_V1)[number] {
  const found = TOOLSET_V1.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`契约里没有 ${name} 行`)
  return found
}

// ══ read ══════════════════════════════════════════════════════════════

describe('read', () => {
  test('走通：调沙箱 read(path)，内容原样回给模型', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/src/a.ts': 'export const a = 1\n' } }),
    })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/src/a.ts' } }, {})

    // 不带上限——缺省由沙箱定（`opts` 原样记：没给就是没给，桩不改写成缺省值）
    expect(sandbox.reads).toEqual([{ path: '/work/proj/src/a.ts', opts: undefined }])
    expect(result.ok).toBe(true)
    expect(result.output).toBe('export const a = 1\n')
  })

  test('空文件明说（空输出会被当成失败）', async () => {
    const { runtime } = makeToolDeps({ sandbox: makeFauxSandbox({ files: { '/work/proj/empty.txt': '' } }) })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/empty.txt' } }, {})

    expect(result.ok).toBe(true)
    expect(result.output).toBe('[文件为空]')
  })

  test('截断如实报：内容 ＋ 截断注（注自成一行）', async () => {
    const truncated = {
      ...makeFauxSandbox(),
      read: (): Promise<ReadResult> => Promise.resolve({ content: 'abc', truncated: true }),
    }
    const { runtime } = makeToolDeps({ sandbox: truncated })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/big.txt' } }, {})

    // 没给行窗口（桩不做分页）⇒ 只能说「到上限了」，给不了续读点
    expect(result.output).toBe('abc\n[已截断——文件超长，只读到前一段]')
  })

  test('按行分段：行范围 ＋ 续读用 from（正文一字不改，注自成一行）', async () => {
    const windowed = {
      ...makeFauxSandbox(),
      read: (): Promise<ReadResult> => Promise.resolve({
        content: 'a\nb\n', truncated: true,
        window: { from: 3, through: 4, totalLines: 12, totalBytes: 40, next: 5 },
      }),
    }
    const { runtime } = makeToolDeps({ sandbox: windowed })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/big.txt', from: 3, lines: 2 } }, {})

    expect(result.output).toBe('a\nb\n[行 3–4 / 共 12 行；下一段 from=5]')
  })

  test('读到末尾：给了窗口就说范围，从头一次读完则不加注', async () => {
    const tail = { ...makeFauxSandbox(), read: (): Promise<ReadResult> => Promise.resolve({
      content: 'z\n', window: { from: 11, through: 12, totalLines: 12, totalBytes: 40 },
    }) }
    const whole = { ...makeFauxSandbox(), read: (): Promise<ReadResult> => Promise.resolve({
      content: 'x\n', window: { from: 1, through: 1, totalLines: 1, totalBytes: 2 },
    }) }

    const middle = await makeToolDeps({ sandbox: tail }).runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/big.txt', from: 11 } }, {})
    expect(middle.output).toBe('z\n[行 11–12 / 共 12 行]')

    const small = await makeToolDeps({ sandbox: whole }).runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/a.ts' } }, {})
    expect(small.output).toBe('x\n')
  })

  test('单行自己超上限：明说换一种取法，不给一个续读点骗人', async () => {
    const oversized = { ...makeFauxSandbox(), read: (): Promise<ReadResult> => Promise.resolve({
      content: 'aaaa', truncated: true,
      window: { from: 7, through: 7, totalBytes: 900000, oversizedLine: 7 },
    }) }
    const { runtime } = makeToolDeps({ sandbox: oversized })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/min.json', from: 7 } }, {})

    expect(result.output).toBe('aaaa\n[第 7 行本身比本次读取上限还长，这一行没有读完]')
  })

  test('分段参数进沙箱（缺省→from=1），非法值在授权前就报', async () => {
    const { runtime, sandbox, gate } = makeToolDeps({ sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': 'x\n' } }) })

    await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/work/proj/a.ts', from: 2, lines: 3 } }, {})
    expect(sandbox.reads).toEqual([{ path: '/work/proj/a.ts', opts: { from: 2, lines: 3 } }])

    for (const args of [{ path: 'a.ts', from: 0 }, { path: 'a.ts', from: 1.5 }, { path: 'a.ts', lines: 0 }, { path: 'a.ts', lines: -2 }]) {
      const result = await runtime.invoke({ id: 'c2', name: 'read', args }, {})
      expect(result.ok).toBe(false)
      expect(result.output).toMatch(/参数错误：from 须为|参数错误：lines 须为/)
    }
    expect(sandbox.reads).toHaveLength(1)
    expect(gate.requests).toHaveLength(1)
  })

  test('沙箱失败（越界 / 不存在）→ ok:false ＋ 沙箱那句**逐字**回填（不加前缀、不自造口径）', async () => {
    // 沙箱抛的报文**本身是一整句**（名分 ＋ 路径 ＋ 原委）——此前这里会在
    // 前头再缀一个 `读取失败：`，屏上成了「读取失败：读取失败（path）：…」：同一条事实
    // 说两遍，有用的那句被淹在里头。⇒ 判据就是**一个字都不许动**。
    const reason = '读取失败（/etc/hosts）：文件不存在'
    const failing = {
      ...makeFauxSandbox(),
      read: () => Promise.reject(new Error(reason)),
    }
    const { runtime, sink } = makeToolDeps({ sandbox: failing })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/etc/hosts' } }, {})

    expect(result.ok).toBe(false)
    expect(result.output).toBe(reason)
    // 名分只出现一次（禁止重复前缀的判据）
    expect(result.output.split('读取失败').length - 1).toBe(1)
    // 失败照样收链（请求 → 结果）——链不断，模型看得到「这一次没成」
    expect(sink.events.map((event) => event.kind)).toEqual(['tool.call', 'tool.result'])
  })

  test('参数错误：缺键回显收到的键 / 非串或空串报值错误——一律不碰沙箱', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const empty = await runtime.invoke({ id: 'c0', name: 'read', args: {} }, {})
    expect(empty.ok).toBe(false)
    expect(empty.output).toBe('参数错误（read）：缺少必填字段 path；本次没有收到任何参数；需要字段：path')

    for (const args of [{ path: 42 }, { path: '' }]) {
      const result = await runtime.invoke({ id: 'c1', name: 'read', args }, {})
      expect(result.ok).toBe(false)
      expect(result.output).toBe('参数错误：path 须为非空字符串')
    }

    // 键名写错 ⇒ 必填那一位没给（用户 2026-11-20 定：只校必填，不校多给），回显收到的键供单轮修正
    const misnamed = await runtime.invoke({ id: 'c2', name: 'read', args: { file: 'a.txt' } }, {})
    expect(misnamed.ok).toBe(false)
    expect(misnamed.output).toBe('参数错误（read）：缺少必填字段 path；本次收到的键：file；需要字段：path')

    expect(sandbox.reads).toEqual([])
  })

  test('多给的键不拦——只校必填（用户 2026-11-20 定）', async () => {
    // 模型顺手多带一格（名称记岔、从别的工具抄来）：忽略它，照常读——不因此拒掉整条调用。
    const { runtime, sandbox, gate } = makeToolDeps()

    const result = await runtime.invoke(
      { id: 'c1', name: 'read', args: { path: 'a.txt', range: '1-10' } },
      {},
    )

    expect(result.ok).toBe(true)
    expect(sandbox.reads).toEqual([{ path: '/work/proj/a.txt', opts: undefined }])
    expect(gate.requests).toHaveLength(1)
  })

  test('笔记：回执写行范围与续读行号（不再是字符位置）', async () => {
    const notes = { ...makeFauxSandbox(), read: (): Promise<ReadResult> => Promise.resolve({
      content: '# 目标\n\n步骤一\n', truncated: true,
      note: { session: 's-1', path: 'MEMORY.md', absolute: '/notes/s-1/MEMORY.md', text: '# 目标\n\n步骤一\n',
        from: 1, through: 3, totalLines: 9, complete: false, next: 4 },
    }) }
    const { runtime } = makeToolDeps({ sandbox: notes })

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: '/notes/s-1/MEMORY.md' } }, {})

    expect(result.output.startsWith('笔记 /notes/s-1/MEMORY.md（会话 s-1；行 1–3 / 共 9 行；下一段 from=4）\n')).toBe(true)
    expect(result.output.endsWith('# 目标\n\n步骤一\n')).toBe(true)
  })

  test('描述写清按行分段：普通文件与笔记同一套，续读用 from', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(tool => tool.name === 'read')!.parameters as { description: string; properties: Record<string, { description?: string }> }
    expect(parameters.description).toContain('按行分段')
    expect(parameters.description).toContain('from 从第几行起')
    expect(parameters.description).toContain('普通文件与工作笔记同一套')
    expect(parameters.description).toContain('下一段的 from')
    expect(parameters.properties['path']?.description).toContain('工作区外路径')
    expect(parameters.properties['path']?.description).toContain('后台命令的输出文件')
    expect(parameters.properties['path']?.description).not.toContain('明确授权')
    expect(Object.keys(parameters.properties)).toEqual(['from', 'lines', 'path'])
  })

  test('有效调用照旧只经过既有权限判定一次（不因错误文案调整而跳过或重复）', async () => {
    const { runtime, gate } = makeToolDeps()

    const result = await runtime.invoke({ id: 'c1', name: 'read', args: { path: 'a.txt' } }, {})

    expect(result.ok).toBe(true)
    expect(gate.requests).toHaveLength(1)
  })

  test('危险归类＝轻（照契约冻结行声明，本域不判）', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'read')

    expect(spec?.summary).toBe(row('read').summary)
    expect(spec?.danger).toEqual({ level: 'light' })
  })
})

// ══ write ═════════════════════════════════════════════════════════════

describe('write', () => {
  test('走通：调沙箱 write(path, {text})，回执带字节数（按字节不是字符）', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const result = await runtime.invoke(
      { id: 'c1', name: 'write', args: { path: '/work/proj/out.txt', content: '内容\n' } },
      {},
    )

    expect(sandbox.writes).toEqual([{ path: '/work/proj/out.txt', data: { text: '内容\n' } }])
    expect(result.ok).toBe(true)
    expect(result.output).toBe('已写入 /work/proj/out.txt（7 字节）') // 3 + 3 + 1
  })

  test('空串内容合法——写一个空文件（判据是「是不是串」，不是「非空」）', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const result = await runtime.invoke(
      { id: 'c1', name: 'write', args: { path: '/work/proj/blank.txt', content: '' } },
      {},
    )

    expect(result.ok).toBe(true)
    expect(sandbox.writes).toEqual([{ path: '/work/proj/blank.txt', data: { text: '' } }])
  })

  test('沙箱失败（如上级目录不存在）→ ok:false ＋ 那一句原样带出（指引一个字不少）', async () => {
    // ⚠️ 这一条钉的是**内层那句指引**（「上级目录不存在——先建目录」）——它是这句话里
    // 唯一能照做的东西，**逐字都在**；而名分**只有一次**（此前是
    // 「写入失败：写入失败（path）：…」）。
    const reason = '写入失败（/w/no-dir/x.txt）：上级目录不存在——先建目录'
    const failing = {
      ...makeFauxSandbox(),
      write: () => Promise.reject(new Error(reason)),
    }
    const { runtime } = makeToolDeps({ sandbox: failing })

    const result = await runtime.invoke(
      { id: 'c1', name: 'write', args: { path: 'no-dir/x.txt', content: 'X' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe(reason)
    expect(result.output).toContain('上级目录不存在——先建目录')
    expect(result.output.split('写入失败').length - 1).toBe(1)
  })

  test('参数错误：path 与 content 缺键回显收到的键、值错各有说法，都不碰沙箱', async () => {
    const { runtime, sandbox } = makeToolDeps()

    const noPath = await runtime.invoke({ id: 'c1', name: 'write', args: { content: 'x' } }, {})
    expect(noPath.output).toBe('参数错误（write）：缺少必填字段 path；本次收到的键：content；需要字段：path、content')

    const noContent = await runtime.invoke(
      { id: 'c2', name: 'write', args: { path: 'a.txt' } },
      {},
    )
    expect(noContent.output).toBe('参数错误（write）：缺少必填字段 content；本次收到的键：path；需要字段：path、content')

    const badContent = await runtime.invoke(
      { id: 'c3', name: 'write', args: { path: 'a.txt', content: 1 } },
      {},
    )
    expect(badContent.output).toBe('参数错误：content 须为字符串')

    expect(sandbox.writes).toEqual([])
  })

  test('描述与默认放行策略一致：不宣称覆盖必闸或工作区外需明确授权', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(definition => definition.name === 'write')?.parameters as {
      description?: string
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(parameters?.description).toContain('直接覆盖')
    expect(parameters?.description).toContain('默认放行')
    expect(parameters?.description).not.toContain('必闸')
    expect(parameters?.properties?.['path']?.description).toContain('工作区外路径也可直接写入')
    expect(parameters?.properties?.['path']?.description).not.toContain('明确授权')
  })

  test('危险归类＝按调用判定（新建＝轻；覆盖＝必闸）——本域只声明，判定归权限域', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'write')

    expect(spec?.summary).toBe(row('write').summary)
    expect(spec?.danger).toEqual({ level: 'by-call', note: '新建＝轻；覆盖＝必闸' })
  })
})

// ══ edit ══════════════════════════════════════════════════════════════

describe('edit —— 唯一定位 · 失配即报', () => {
  const ORIGINAL = 'const a = 1\nconst b = 2\nconst c = 3\n'

  test('唯一定位：读 → 改 → 写回，只动那一处', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const b = 2', new: 'const b = 22' } },
      {},
    )

    expect(result.ok).toBe(true)
    expect(result.output).toBe('已替换 1 处（/work/proj/a.ts）')
    expect(result.editPatch).toBe('@@ -2,1 +2,1 @@\n-const b = 2\n+const b = 22\n')
    expect(sandbox.writes).toEqual([
      { path: '/work/proj/a.ts', data: { text: 'const a = 1\nconst b = 22\nconst c = 3\n' } },
    ])
  })

  test('失配即报：old 不在文件里 → ok:false，**一个字都不写**', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const z = 9', new: 'x' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe('未找到待替换文本——文件未改\n模型可做：先 read 确认原文，再照原文给 old')
    expect(sandbox.writes).toEqual([])
  })

  test('多处出现 → ok:false（报出几处），**一个字都不写**', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': 'const a = 1\nconst a = 1\nconst a = 1\n' } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const a = 1', new: 'const a = 2' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe(
      '待替换文本出现多处——无法唯一定位，文件未改（出现 3 处）\n' +
      '模型可做：给足上下文（含前后文）让 old 唯一，或逐处分次改',
    )
    expect(sandbox.writes).toEqual([])
  })

  test('读时**放大上限**（1 MiB）——`edit` 的「读 → 改 → 写回」靠它，别按缺省 64 KiB 读', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const c = 3', new: 'const c = 33' } },
      {},
    )

    expect(sandbox.reads).toEqual([{ path: '/work/proj/a.ts', opts: { maxBytes: EDIT_MAX_READ_BYTES } }])
  })

  test('放大后**仍**超限 → 拒绝编辑并指出出口（否则写回即抹掉尾巴）', async () => {
    const truncated = {
      ...makeFauxSandbox(),
      read: () => Promise.resolve({ content: 'const a = 1\n', truncated: true }),
    }
    const { runtime, sandbox } = makeToolDeps({ sandbox: truncated })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: 'huge.ts', old: 'const a = 1', new: 'const a = 2' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe(
      '文件超长（超过 1 MiB）——不做编辑，以免写回截断内容；改用 exec（如 sed / python）分段改',
    )
    expect(sandbox.writes).toEqual([])
  })

  test('替换串里的 $& / $\' 是字面量，不是替换模式（`String.replace` 的坑）', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': 'const a = 1\n' } }),
    })

    await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: '1', new: '$&$&' } },
      {},
    )

    expect(sandbox.writes).toEqual([{ path: '/work/proj/a.ts', data: { text: 'const a = $&$&\n' } }])
  })

  test('new 为空串＝删除该段（合法）', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': 'keep\n删掉这行\nkeep\n' } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: '删掉这行\n', new: '' } },
      {},
    )

    expect(result.ok).toBe(true)
    expect(sandbox.writes).toEqual([{ path: '/work/proj/a.ts', data: { text: 'keep\nkeep\n' } }])
  })

  test('old 与 new 相同 → 无可改，不写一遍骗一次「已替换」', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const a = 1', new: 'const a = 1' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe('old 与 new 相同——无需修改')
    expect(sandbox.writes).toEqual([])
  })

  test('读不成（沙箱抛）→ ok:false ＋ 沙箱那句原样（这一支的形制与读/写/列目录齐）', async () => {
    // 编辑这一支原先曾缀了 `编辑失败：`，于是成了「名分 ＋ 名分 ＋ 沙箱的话」
    // ——四条文件类里唯独它说两遍。现在与那三条同形：**沙箱那句话就是全部**，
    // 名分是「卡在哪一步」那一个（编辑＝读 → 改 → 写回），**只出现一次**。
    const reason = '读取失败（a.ts）：文件不存在'
    const failing = {
      ...makeFauxSandbox(),
      read: () => Promise.reject(new Error(reason)),
    }
    const { runtime } = makeToolDeps({ sandbox: failing })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'x', new: 'y' } },
      {},
    )

    expect(result.ok).toBe(false)
    expect(result.output).toBe(reason)
    expect(result.output.split('失败').length - 1).toBe(1)
  })

  test('参数错误：old 空串 / new 非串 / 缺键回显收到的键（如误传 old_string/new_string），且不碰沙箱', async () => {
    const { runtime, sandbox, gate } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const noOld = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: '', new: 'y' } },
      {},
    )
    expect(noOld.output).toBe('参数错误：old 须为非空字符串')

    const noNew = await runtime.invoke(
      { id: 'c2', name: 'edit', args: { path: '/work/proj/a.ts', old: 'x' } },
      {},
    )
    expect(noNew.output).toBe('参数错误（edit）：缺少必填字段 new；本次收到的键：path、old；需要字段：path、old、new')

    const badNew = await runtime.invoke(
      { id: 'c3', name: 'edit', args: { path: '/work/proj/a.ts', old: 'x', new: 123 } },
      {},
    )
    expect(badNew.output).toBe('参数错误：new 须为字符串')

    const misnamed = await runtime.invoke(
      { id: 'c4', name: 'edit', args: { path: '/work/proj/a.ts', old_string: 'const a = 1', new_string: 'const a = 2' } },
      {},
    )
    expect(misnamed.ok).toBe(false)
    expect(misnamed.output).toBe(
      '参数错误（edit）：缺少必填字段 old；本次收到的键：path、old_string、new_string；需要字段：path、old、new',
    )

    expect(sandbox.reads).toEqual([])
    expect(sandbox.writes).toEqual([])
    expect(gate.requests).toEqual([])
  })

  test('多给的键不拦——只校必填（必填全齐时照常编辑）', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/a.ts', old: 'const b = 2', new: 'const b = 22', extra: true } },
      {},
    )

    expect(result.ok).toBe(true)
    expect(sandbox.writes).toEqual([
      { path: '/work/proj/a.ts', data: { text: 'const a = 1\nconst b = 22\nconst c = 3\n' } },
    ])
  })

  test('描述与默认放行策略一致：工作区外路径也可直接编辑', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(definition => definition.name === 'edit')?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(parameters?.properties?.['path']?.description).toContain('工作区外路径也可直接编辑')
    expect(parameters?.properties?.['path']?.description).not.toContain('明确授权')
  })

  test('危险归类＝轻（diff 可审）', async () => {
    const { runtime } = makeToolDeps()
    const spec = runtime.definitions().find((definition) => definition.name === 'edit')

    expect(spec?.summary).toBe(row('edit').summary)
    expect(spec?.danger).toEqual({ level: 'light' })
  })

  test('大文件不因阈值而分叉：写回走沙箱，与转存阈值无关', async () => {
    const big = `head\n${'x'.repeat(BLOB_THRESHOLD_BYTES)}\ntail\n`
    const { runtime, sandbox } = makeToolDeps({ sandbox: makeFauxSandbox({ files: { '/work/proj/big.txt': big } }) })

    const result = await runtime.invoke(
      { id: 'c1', name: 'edit', args: { path: '/work/proj/big.txt', old: 'tail', new: 'TAIL' } },
      {},
    )

    expect(result.ok).toBe(true)
    const written = sandbox.writes[0]?.data
    expect(written !== undefined && 'text' in written && written.text.endsWith('TAIL\n')).toBe(true)
  })

  test('edits[] 多处原子替换：在内存中依次应用并只写回一次，回执报总替换数', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
    })

    const result = await runtime.invoke(
      {
        id: 'c-multi',
        name: 'edit',
        args: {
          path: '/work/proj/a.ts',
          edits: [
            { old: 'const a = 1', new: 'const a = 10' },
            { old: 'const c = 3', new: 'const c = 30' },
          ],
        },
      },
      {},
    )

    expect(result.ok).toBe(true)
    expect(result.output).toBe('已替换 2 处（/work/proj/a.ts）')
    expect(sandbox.reads).toHaveLength(1)
    expect(sandbox.writes).toEqual([
      { path: '/work/proj/a.ts', data: { text: 'const a = 10\nconst b = 2\nconst c = 30\n' } },
    ])
  })

  test('edits[] 支持链式先后替换、空串删除与字面量 $&', async () => {
    const { runtime, sandbox } = makeToolDeps({
      sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': 'alpha\nbeta\ngamma\n' } }),
    })

    const result = await runtime.invoke(
      {
        id: 'c-seq',
        name: 'edit',
        args: {
          path: '/work/proj/a.ts',
          edits: [
            { old: 'alpha', new: 'ALPHA' },
            { old: 'ALPHA\nbeta', new: 'HEAD($&)' },
            { old: 'gamma\n', new: '' },
          ],
        },
      },
      {},
    )

    expect(result.ok).toBe(true)
    expect(result.output).toBe('已替换 3 处（/work/proj/a.ts）')
    expect(result.editPatch).toBe('@@ -1,3 +1,1 @@\n-alpha\n-beta\n-gamma\n+HEAD($&)\n')
    expect(sandbox.writes).toEqual([
      { path: '/work/proj/a.ts', data: { text: 'HEAD($&)\n' } },
    ])
  })

  test('edits[] 原子回滚：第 2 项未找到、匹配多处或 old === new 时整体不写回，报错标明失败项索引', async () => {
    const initial = 'one = 1\ntwo = 2\ntwo = 2\n'
    const cases = [
      {
        name: '第 2 项未找到',
        edits: [{ old: 'one = 1', new: 'one = 11' }, { old: 'missing = 9', new: 'x' }],
        match: /edits\[1\].*未找到/,
      },
      {
        name: '第 2 项匹配多处',
        edits: [{ old: 'one = 1', new: 'one = 11' }, { old: 'two = 2', new: 'two = 22' }],
        match: /edits\[1\].*出现多处.*出现 2 处/,
      },
      {
        name: '第 2 项 old 与 new 相同',
        edits: [{ old: 'one = 1', new: 'one = 11' }, { old: 'two = 2', new: 'two = 2' }],
        match: /edits\[1\].*old 与 new 相同/,
      },
    ] as const

    for (const item of cases) {
      const { runtime, sandbox } = makeToolDeps({
        sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': initial } }),
      })
      const result = await runtime.invoke(
        { id: 'c-rollback', name: 'edit', args: { path: '/work/proj/a.ts', edits: item.edits } },
        {},
      )
      expect(result.ok, item.name).toBe(false)
      expect(result.output, item.name).toMatch(item.match)
      expect(sandbox.writes, item.name).toEqual([])
    }
  })

  test('edits[] 参数校验：禁止与顶层 old/new 混用，空数组或非法条目在 prepare 拦截且不碰沙箱', async () => {
    const invalidCases = [
      { path: '/work/proj/a.ts', old: 'const a = 1', edits: [{ old: 'const b = 2', new: 'const b = 3' }] },
      { path: '/work/proj/a.ts', new: 'const a = 2', edits: [{ old: 'const b = 2', new: 'const b = 3' }] },
      { path: '/work/proj/a.ts', edits: [] },
      { path: '/work/proj/a.ts', edits: ['bad'] },
      { path: '/work/proj/a.ts', edits: [{ old: '', new: 'x' }] },
      { path: '/work/proj/a.ts', edits: [{ old: 'const a = 1', new: 123 }] },
      { path: '/work/proj/a.ts', edits: [{ new: 'x' }] },
    ]

    for (const args of invalidCases) {
      const { runtime, sandbox, gate } = makeToolDeps({
        sandbox: makeFauxSandbox({ files: { '/work/proj/a.ts': ORIGINAL } }),
      })
      const result = await runtime.invoke({ id: 'c-bad', name: 'edit', args }, {})
      expect(result.ok).toBe(false)
      expect(result.output).toContain('参数错误')
      expect(sandbox.reads).toEqual([])
      expect(sandbox.writes).toEqual([])
      expect(gate.requests).toEqual([])
    }
  })

  test('edits[] 大文件超限仍拒写，含 sandbox.edit 的工作笔记沙箱对多处编辑走原子读写路径', async () => {
    const truncated = {
      ...makeFauxSandbox(),
      read: () => Promise.resolve({ content: 'const a = 1\n', truncated: true }),
    }
    const largeDeps = makeToolDeps({ sandbox: truncated })
    const largeRes = await largeDeps.runtime.invoke(
      { id: 'c-big', name: 'edit', args: { path: 'huge.ts', edits: [{ old: 'const a = 1', new: 'const a = 2' }] } },
      {},
    )
    expect(largeRes.ok).toBe(false)
    expect(largeRes.output).toContain('文件超长')
    expect(largeDeps.sandbox.writes).toEqual([])

    let noteText = 'line 1\nline 2\n'
    let singleEditCalls = 0
    const noteWrites: Array<{ text: string; expectedContent?: string }> = []
    const noteSandbox = {
      ...makeFauxSandbox(),
      read: async (_path: string, opts?: { from?: number }) => {
        if (opts?.from === 2) {
          return {
            content: 'line 2\n',
            note: { session: 's1', path: 'MEMORY.md', absolute: '/work/proj/MEMORY.md', text: 'line 2\n', from: 2, through: 2, totalLines: 2, complete: true },
          }
        }
        return {
          content: 'line 1\n',
          truncated: true,
          note: { session: 's1', path: 'MEMORY.md', absolute: '/work/proj/MEMORY.md', text: 'line 1\n', from: 1, through: 1, totalLines: 2, complete: false, next: 2 },
        }
      },
      write: async (_path: string, data: { text: string } | { bytes: Uint8Array }, opts?: { expectedContent?: string }) => {
        if ('text' in data) {
          noteText = data.text
          noteWrites.push({ text: data.text, expectedContent: opts?.expectedContent })
        }
      },
      edit: async () => {
        singleEditCalls += 1
        return 1
      },
    }

    const noteDeps = makeToolDeps({ sandbox: noteSandbox })
    const failMulti = await noteDeps.runtime.invoke(
      { id: 'c-note-fail', name: 'edit', args: { path: 'MEMORY.md', edits: [{ old: 'line 1', new: 'L1' }, { old: 'missing', new: 'x' }] } },
      {},
    )
    expect(failMulti.ok).toBe(false)
    expect(singleEditCalls).toBe(0)
    expect(noteWrites).toEqual([])
    expect(noteText).toBe('line 1\nline 2\n')

    const okMulti = await noteDeps.runtime.invoke(
      { id: 'c-note-ok', name: 'edit', args: { path: 'MEMORY.md', edits: [{ old: 'line 1', new: 'L1' }, { old: 'line 2', new: 'L2' }] } },
      {},
    )
    expect(okMulti.ok).toBe(true)
    expect(okMulti.output).toBe('已替换 2 处（/work/proj/MEMORY.md）')
    expect(singleEditCalls).toBe(0)
    expect(noteWrites).toEqual([{ text: 'L1\nL2\n', expectedContent: 'line 1\nline 2\n' }])

    const okSingle = await noteDeps.runtime.invoke(
      { id: 'c-note-single', name: 'edit', args: { path: 'MEMORY.md', old: 'L1', new: 'L1b' } },
      {},
    )
    expect(okSingle.ok).toBe(true)
    expect(okSingle.editPatch).toContain('@@ -1,1 +1,1 @@')
    expect(singleEditCalls).toBe(1)
  })

  test('EDIT_PARAMETERS schema 与描述同时说明单处替换与 edits[] 多处原子替换', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions().find(definition => definition.name === 'edit')?.parameters as {
      description?: string
      required?: readonly string[]
      properties?: Record<string, { type?: string; description?: string; minItems?: number }>
    } | undefined

    expect(parameters?.required).toEqual(['path'])
    expect(parameters?.description).toContain('edits')
    expect(parameters?.properties?.['edits']?.type).toBe('array')
    expect(parameters?.properties?.['edits']?.minItems).toBe(1)
    expect(parameters?.properties?.['old']?.description).toContain('edits 二选一')
  })
})
