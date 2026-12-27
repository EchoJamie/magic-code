import { expect, test } from 'bun:test'
import type { Entry, ToolCallPayload } from '@magic/protocol'
import { richBlocks, richHistory } from '../src/host/rich.ts'
import { boardDiagram } from '../src/host/rich-diagram.ts'

test('富文保留内联样式、证据坐标、表格及跨行代码着色', () => {
  const blocks = richBlocks([
    '# 检查', '', '**结论** 见 `a50b6cf8-ef0e-4356-b812-986ec59d7ee1#42`。', '', '> 提醒', '', '1. 第一项', '',
    '| 项目 | 结果 |', '|---|---|', '| [报告](https://example.test) | 完成 |', '',
    '```ts', '/* 第一行', '第二行 */', 'const n = 42', '```',
  ].join('\n'))
  expect(blocks.map(b => b.kind)).toEqual(['heading', 'prose', 'callout', 'list', 'table', 'code'])
  expect(blocks[1]).toMatchObject({
    spans: [{ text: '结论', bold: true }, { text: ' 见 ' }, { evidenceRef: { sessionId: 'a50b6cf8-ef0e-4356-b812-986ec59d7ee1', entryId: 42 } }, { text: '。' }],
  })
  expect(richBlocks('org/repo#42 PR#33 file.ts#10')).toEqual([{ kind: 'prose', spans: [{ text: 'org/repo#42 PR#33 file.ts#10' }] }])
  expect(richBlocks('[原文](legacy-session#17)')).toEqual([
    { kind: 'prose', spans: [{ text: '原文', evidenceRef: { sessionId: 'legacy-session', entryId: 17 } }] },
  ])
  expect(blocks[3]).toMatchObject({ ordinal: 1 })
  expect(blocks[4]).toMatchObject({ rows: [
    [[{ text: '项目' }], [{ text: '结果' }]],
    [[{ text: '报告', href: 'https://example.test' }], [{ text: '完成' }]],
  ] })
  expect(blocks[5]).toMatchObject({ lines: [
    [{ role: 'comment' }], [{ role: 'comment' }], [{ role: 'keyword' }, { text: ' n = ' }, { role: 'number' }],
  ] })
})

test('Unified 保留行号，Split 对齐替换与不等长增删，词级差异叠加语法着色', () => {
  const [block] = richBlocks([
    '```diff', '--- a/a.ts', '+++ b/a.ts', '@@ -41,3 +41,2 @@', '-const x = 42', '-fn()',
    '+const x = 0', ' end', '```',
  ].join('\n'))
  if (block?.kind !== 'diff') throw Error('未识别变更')
  expect(block.patch).toMatchObject({ path: 'a.ts', added: 1, removed: 2 })
  const lines = block.patch.lines.slice(3)
  expect(lines.map(line => [line.row, line.oldLine, line.newLine])).toEqual([
    [3, 41, undefined], [4, 42, undefined], [3, undefined, 41], [5, 43, 42],
  ])
  expect(lines[2]?.tokens.filter(t => t.changed)).toEqual([{ text: '0', role: 'number', changed: true }])
})

test('Mermaid 与 Board 投影可按依赖方向绘制，非流程图保留原文', () => {
  const [block] = richBlocks('```mermaid\ngraph LR\nA[开始] -->|进入| B{审批}\n```')
  if (block?.kind !== 'diagram') throw Error('未识别流程图')
  const { width, nodes, edges } = block.diagram
  expect(nodes[0]!.x).toBeLessThan(nodes[1]!.x)
  expect(nodes[1]!.x + nodes[1]!.width / 2).toBeLessThanOrEqual(width)
  expect(edges[0]?.points.length).toBeGreaterThanOrEqual(2)
  expect(edges[0]?.labelAt?.x).toBeGreaterThan(nodes[0]!.x)
  expect(richBlocks('```mermaid\nsequenceDiagram\n```')[0]).toMatchObject({ kind: 'code', lines: [[{ text: 'sequenceDiagram' }]] })
  const board = boardDiagram([
    { id: 'b', title: '后续', status: 'pending', blocked: true, dependsOn: ['a'] },
    { id: 'a', title: '准备', status: 'in_progress', blocked: false, dependsOn: [] },
  ])
  expect(board?.edges[0]).toMatchObject({ source: 'a', target: 'b', hasArrowEnd: true })
})

function call(id: number, name: string, args: ToolCallPayload['args']): Entry {
  return { id, at: id * 10, kind: 'tool-call', content: { text: '' }, payload: { id: String(id), name, args } }
}
function result(id: number, call: number, ok = true): Entry {
  const output = { text: 'output ' + call }
  return { id, at: id * 10, kind: 'tool-result', content: output, payload: { call: String(call), ok, output } }
}

test('并行读与测试乱序完成仍按调用顺序成组，写操作独立出卡且失败不伪造变更', () => {
  const rows = richHistory([
    call(1, 'read', { path: 'a.ts' }), call(2, 'exec', { command: 'bun test' }), result(3, 2, false), result(4, 1),
    call(5, 'edit', { path: 'a.ts', edits: [{ old: 'old', new: 'new' }, { old: 'x', new: 'y' }] }), result(6, 5),
    call(7, 'write', { path: 'a.ts', content: 'x' }), result(8, 7, false),
  ])
  expect(rows).toHaveLength(3)
  expect(rows[0]?.activity).toMatchObject({
    inspections: 1, tests: 1, elapsedMs: 30, failed: true,
    steps: [{ resultId: 4, output: 'output 1' }, { resultId: 3, output: 'output 2' }],
  })
  const patch = rows[1]?.activity?.steps[0]?.patch
  expect(patch).toMatchObject({ path: 'a.ts', added: 2, removed: 2 })
  expect(patch?.lines.map(line => line.row)).toEqual([0, 0, 1, 1])
  expect(rows[2]?.activity?.steps[0]?.patch).toBeUndefined()
})

test('工具摘要保留搜索范围，仅执行测试命令时计入测试数', () => {
  const rows = richHistory([
    call(1, 'grep', { path: 'src', pattern: 'test' }), result(2, 1),
    call(3, 'exec', { command: 'pytest -q' }), result(4, 3),
    call(5, 'exec', { command: 'echo test' }), result(6, 5),
    call(7, 'exec', { command: 'mkdir test' }), result(8, 7),
  ])
  expect(rows.map(row => row.activity?.tests)).toEqual([1, 0, 0])
  expect(rows[0]?.activity?.steps[0]?.detail).toBe('test in src')
})

test('用户引用依位置转成 Chip，保留推理、通知、交接身份，不把系统文本冒充为用户', () => {
  const rows = richHistory([
    {
      id: 1, at: 1, kind: 'user', content: { text: '@main.ts 请核查' },
      payload: { refs: [{ kind: 'file', source: '/src/main.ts', label: 'main.ts', at: 0, marker: '@main.ts' }] },
    },
    { id: 2, at: 2, kind: 'user', content: { text: '后台完成' }, payload: { notice: true } },
    { id: 3, at: 3, kind: 'user', content: { text: '交接' }, payload: { handoff: true } },
    { id: 4, at: 4, kind: 'assistant', content: { text: '完成' }, payload: { reasoning: '检查文件', reasoningMs: 2100 } },
  ])
  expect(rows.map(row => row.kind)).toEqual(['user', 'notice', 'handoff', 'assistant'])
  expect(rows[0]).toMatchObject({ blocks: [{ spans: [{ text: '请核查' }] }], refs: [{ label: 'main.ts' }] })
  expect(rows[3]).toMatchObject({ reasoning: '检查文件', reasoningMs: 2100 })
})
