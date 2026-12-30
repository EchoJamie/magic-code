import { expect, mock, test } from 'bun:test'
import { editPatch } from '@magic/content'
import { CONTROL_FRAME_BUDGET_BYTES, type Entry, type ToolCallPayload } from '@magic/protocol'
import { createRecordsStore } from '../src/data/index.ts'
import { richBlocks, richHistory } from '../src/host/rich.ts'
import { boardDiagram } from '../src/host/rich-diagram.ts'
import { readRichHistory } from '../src/host/rich-history.ts'
import { tempDir, removeDir } from './support/faux-stage.ts'

test('富文保留内联样式、表格及跨行代码着色', () => {
  const blocks = richBlocks([
    '# 检查', '', '**结论** 见 `a50b6cf8-ef0e-4356-b812-986ec59d7ee1#42`。', '', '> 提醒', '', '1. 第一项', '',
    '| 项目 | 结果 |', '|---|---|', '| [报告](https://example.test) | 完成 |', '',
    '```ts', '/* 第一行', '第二行 */', 'const n = 42', '```',
  ].join('\n'))
  expect(blocks.map(b => b.kind)).toEqual(['heading', 'prose', 'callout', 'list', 'table', 'code'])
  expect(blocks[1]).toEqual({
    kind: 'prose', spans: [{ text: '结论', bold: true }, { text: ' 见 ' }, { text: 'a50b6cf8-ef0e-4356-b812-986ec59d7ee1#42', code: true }, { text: '。' }],
  })
  const text = 'a50b6cf8-ef0e-4356-b812-986ec59d7ee1#42 org/repo#42 PR#33 file.ts#10'
  expect(richBlocks(text)).toEqual([{ kind: 'prose', spans: [{ text }] }])
  expect(richBlocks('[原文](legacy-session#17)')).toEqual([
    { kind: 'prose', spans: [{ text: '原文', href: 'legacy-session#17' }] },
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
  expect(board?.edges[0]?.hasArrowEnd).toBe(true)
  expect(board!.nodes[1]!.x).toBeLessThan(board!.nodes[0]!.x)
})

function call(id: number, name: string, args: ToolCallPayload['args']): Entry {
  return { id, at: id * 10, kind: 'tool-call', content: { text: '' }, payload: { id: String(id), name, args } }
}
function result(id: number, call: number, ok = true): Entry {
  const output = { text: 'output ' + call }
  return { id, at: id * 10, kind: 'tool-result', content: output, payload: { call: String(call), ok, output } }
}

test('代码围栏和命令结果按文件分卡，删除文件保留旧路径与行号', () => {
  const text = [
    'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-one', '+two',
    'diff --git a/b.ts b/b.ts', '--- a/b.ts', '+++ b/b.ts', '@@ -42 +42 @@', '-before', '+after',
    'diff --git "a/\\344\\270\\255.ts" "b/\\344\\270\\255.ts"', '--- "a/\\344\\270\\255.ts"', '+++ /dev/null', '@@ -3 +0,0 @@', '-gone',
  ].join('\n')
  const output = { text: '[退出 0 · /project]\n' + text }
  const [row] = richHistory([
    call(1, 'exec', { command: 'git diff' }),
    { id: 2, at: 20, kind: 'tool-result', content: output, payload: { call: '1', ok: true, output } },
  ])
  const blocks = richBlocks(['```diff', text, '```'].join('\n'))
  expect(row?.blocks).toEqual(blocks)
  expect(blocks.map(block => block.kind === 'diff' && [block.patch.path, block.patch.lines.at(-1)?.newLine, block.patch.lines.at(-1)?.oldLine]))
    .toEqual([['a.ts', 1, undefined], ['b.ts', 42, undefined], ['中.ts', undefined, 3]])
})

test('hunk 内以双减号和双加号开头的代码仍属于当前文件', () => {
  const blocks = richBlocks([
    '```diff', '--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '--- old', '+++ new', ' same',
    '--- a/y', '+++ b/y', '@@ -1 +1 @@', '-x', '+y', '```',
  ].join('\n'))
  expect(blocks.map(block => block.kind === 'diff' && [block.patch.path, block.patch.added, block.patch.removed]))
    .toEqual([['x', 1, 1], ['y', 1, 1]])
  if (blocks[0]?.kind !== 'diff') throw Error('缺少文件变更')
  expect(blocks[0].patch.lines.slice(3)).toMatchObject([
    { kind: 'del', oldLine: 1 }, { kind: 'add', newLine: 1 }, { kind: 'context', oldLine: 2, newLine: 2 },
  ])
})

test('并行读与测试乱序完成仍按调用顺序成组，写操作独立出卡且失败不伪造变更', () => {
  const rows = richHistory([
    call(1, 'read', { path: 'a.ts' }), call(2, 'exec', { command: 'bun test' }), result(3, 2, false), result(4, 1),
    call(5, 'edit', { path: 'a.ts', edits: [{ old: 'old', new: 'new' }, { old: 'x', new: 'y' }] }),
    { id: 6, at: 60, kind: 'tool-result', content: { text: 'ok' }, payload: {
      call: '5', ok: true, output: { text: 'ok' }, editPatch: '@@ -41 +41 @@\n-old\n+new\n@@ -55 +55 @@\n-x\n+y\n',
    } },
    call(7, 'write', { path: 'a.ts', content: 'x' }), result(8, 7, false),
  ])
  expect(rows).toHaveLength(3)
  expect(rows[0]?.activity).toMatchObject({
    inspections: 1, tests: 1, elapsedMs: 30, failed: true,
    steps: [{ output: 'output 1' }, { output: 'output 2' }],
  })
  const block = rows[1]?.blocks[0]
  if (block?.kind !== 'diff') throw Error('缺少编辑变更')
  const patch = block.patch
  expect(patch).toMatchObject({ path: 'a.ts', added: 2, removed: 2 })
  expect(patch.lines.filter(line => line.kind !== 'hunk').map(line => [line.row, line.oldLine ?? line.newLine]))
    .toEqual([[1, 41], [1, 41], [3, 55], [3, 55]])
  expect(rows[2]?.blocks).toEqual([])
})

test('并行工具批次跨越多页时，复用倒序读到的正文和结果并保留翻页边界', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const records = store.serviceFor('batch')
    records.appendEntry({ kind: 'user', at: 1, content: { blob: await store.blobs.put('开始') } })
    const calls = Array.from({ length: 50 }, (_, i) => String(i))
    const ids = calls.map(id => records.appendEntry({ kind: 'tool-call', at: 2, content: { text: '' },
      payload: { id, name: 'read', args: { path: id } } }))
    for (const call of calls.toReversed()) {
      const output = call === '0' ? { blob: await store.blobs.put('结果 0') } : { text: '结果 ' + call }
      records.appendEntry({ kind: 'tool-result', at: 3, content: { text: '' }, payload: { call, ok: true, output } })
    }
    const reader = { ...store, readEntries: mock(store.readEntries) }
    const page = await readRichHistory(reader, 'batch')
    expect(page.before).toBe(ids[0])
    expect(page.rich).toHaveLength(1)
    expect(page.rich[0]?.activity?.steps.map(step => step.output)).toEqual(calls.map(id => '结果 ' + id))
    const first = await readRichHistory(reader, 'batch', page.before)
    expect(first.rich[0]?.blocks).toEqual([{ kind: 'prose', spans: [{ text: '开始' }] }])
    expect(reader.readEntries).not.toHaveBeenCalled()
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('协作消息和当场拒绝的工具穿插在同批调用中，翻页后结果仍属于原调用', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const records = store.serviceFor('mixed')
    const call = (id: string) => records.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
      payload: { id, name: 'read', args: { path: id } } })
    const result = (call: string) => records.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' },
      payload: { call, ok: call !== 'b', output: { text: '结果 ' + call } } })
    call('a')
    store.collaboration.ensureCoordinator({ collabId: 'mixed', sessionId: 'mixed', at: 1 })
    store.collaboration.registerWorker({ collabId: 'mixed', name: 'worker', sessionId: 'child', workspaceMode: 'inherit', readonly: false, at: 1 })
    store.collaboration.postMessage({ collabId: 'mixed', sender: 'worker', content: '@coordinator 请暂停', at: 1 })
    store.collaboration.consumeBoard('mixed', { at: 1 })
    call('b')
    result('b')
    call('c')
    result('a')
    result('c')
    for (let i = 0; i < 44; i++) records.appendEntry({ kind: 'user', at: 3 + i, content: { text: '继续' } })
    const page = await readRichHistory(store, 'mixed')
    const older = page.before ? await readRichHistory(store, 'mixed', page.before) : { rich: [] }
    const rows = [...older.rich, ...page.rich]
    expect(rows.filter(row => row.kind === 'agent-message')).toHaveLength(1)
    expect(rows.flatMap(row => row.activity?.steps.map(step => [step.detail, step.output]) ?? []))
      .toEqual([['a', '结果 a'], ['b', '结果 b'], ['c', '结果 c']])
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('大量并行读取共用一条预览预算，结果均可在帧内查看', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const records = store.serviceFor('reads')
    const calls = Array.from({ length: 64 }, (_, i) => String(i))
    for (const id of calls) records.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
      payload: { id, name: 'read', args: { path: id } } })
    for (const call of calls) records.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' },
      payload: { call, ok: true, output: { text: call + '\n结果'.repeat(3000) } } })
    const page = await readRichHistory(store, 'reads')
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(CONTROL_FRAME_BUDGET_BYTES)
    expect(page.rich[0]?.activity?.steps.map(step => step.output?.split('\n')[0])).toEqual(calls)
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('同批并行变更按帧分开时，向前翻页仍能按调用取回各自的结果和 Diff', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const session = 'diff'
    const records = store.serviceFor(session)
    for (const id of ['a', 'b']) {
      records.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
        payload: { id, name: 'exec', args: { command: 'git diff ' + id } } })
    }
    for (const call of ['b', 'a']) {
      const output = { text: `--- a/${call}\n+++ b/${call}\n@@ -0,0 +1 @@\n+${call.repeat(260_000)}` }
      records.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' }, payload: { call, ok: true, output } })
    }
    const last = await readRichHistory(store, session)
    const readEntries = mock(store.readEntries)
    const first = await readRichHistory({ ...store, readEntries }, session, last.before)
    expect(last.rich).toHaveLength(1)
    expect(first.before).toBeUndefined()
    expect([...first.rich, ...last.rich].map(row => [
      row.activity?.steps[0]?.detail, row.activity?.steps[0]?.ok,
      row.blocks[0]?.kind === 'diff' && row.blocks[0].patch.path,
    ])).toEqual([['git diff a', true, 'a'], ['git diff b', true, 'b']])
    expect(readEntries.mock.calls.map(([, range]) => range?.from)).toEqual([last.before])
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('单个着色变更超过帧预算时保留文件、完整统计与标明截断的预览', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const records = store.serviceFor('large')
    const original = 'const value = before(123)\n'.repeat(2500)
    const changed = original.replaceAll('before', 'after')
    records.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
      payload: { id: 'a', name: 'edit', args: { path: 'big.ts', old: original, new: changed } } })
    records.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' },
      payload: { call: 'a', ok: true, output: { text: 'ok' }, editPatch: editPatch(original, changed) } })
    const page = await readRichHistory(store, 'large')
    const block = page.rich[0]?.blocks[0]
    if (block?.kind !== 'diff') throw Error('缺少变更预览')
    expect(block.patch).toMatchObject({ path: 'big.ts', added: 2500, removed: 2500, truncated: true })
    expect(block.patch.lines.length).toBeGreaterThan(1)
    expect(block.patch.lines.length).toBeLessThan(5000)
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('超长单行编辑先计算完整增删统计，多文件变更共用活动预览预算', async () => {
  const dataDir = tempDir()
  const store = createRecordsStore({ dataDir, workspace: [dataDir] })
  try {
    const records = store.serviceFor('long')
    const body = 'x'.repeat(520_000)
    records.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
      payload: { id: 'a', name: 'edit', args: { path: 'line.txt', edits: [{ old: 'A', new: 'B' }, { old: 'Z', new: 'Y' }] } } })
    records.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' },
      payload: { call: 'a', ok: true, output: { text: 'ok' }, editPatch: editPatch('A' + body + 'Z', 'B' + body + 'Y') } })
    const single = await readRichHistory(store, 'long')
    expect(single.rich[0]?.blocks[0]).toMatchObject({ patch: { added: 1, removed: 1, truncated: true } })

    const files = store.serviceFor('many')
    const text = Array.from({ length: 72 }, (_, i) =>
      `diff --git a/${i}.ts b/${i}.ts\n--- a/${i}.ts\n+++ b/${i}.ts\n@@ -0,0 +1,220 @@\n${'+a\n'.repeat(220)}`).join('')
    files.appendEntry({ kind: 'tool-call', at: 1, content: { text: '' },
      payload: { id: 'b', name: 'exec', args: { command: 'git diff' } } })
    files.appendEntry({ kind: 'tool-result', at: 2, content: { text: '' }, payload: { call: 'b', ok: true, output: { text } } })
    const page = await readRichHistory(store, 'many')
    expect(page.rich[0]?.blocks).toHaveLength(72)
    expect(page.rich[0]?.blocks.every(block => block.kind === 'diff' && block.patch.truncated &&
      block.patch.lines.some(line => line.kind === 'add'))).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(CONTROL_FRAME_BUDGET_BYTES)
  } finally {
    store.close()
    removeDir(dataDir)
  }
})

test('批量替换的删除行引用原文件位置，新增行引用最后写入的位置', () => {
  const edits = [{ old: 'c', new: 'C' }, { old: 'a', new: 'a\nnew' }, { old: 'd', new: 'D' }]
  const [row] = richHistory([
    call(1, 'edit', { path: 'file.txt', edits }),
    { id: 2, at: 20, kind: 'tool-result', content: { text: 'ok' },
      payload: { call: '1', ok: true, output: { text: 'ok' }, editPatch: editPatch('a\nb\nc\nd\n', 'a\nnew\nb\nC\nD\n') } },
  ])
  const block = row?.blocks[0]
  if (block?.kind !== 'diff') throw Error('缺少编辑变更')
  const lines = block.patch.lines
  expect(lines.filter(line => line.kind === 'del').map(line => line.oldLine)).toEqual([3, 4])
  expect(lines.filter(line => line.kind === 'add').map(line => line.newLine)).toEqual([2, 4, 5])
})

test('批量替换抵消时仅保留编辑步骤，不展示中间变更', () => {
  const [row] = richHistory([
    call(1, 'edit', { path: 'file.txt', edits: [{ old: 'a', new: 'A' }, { old: 'A', new: 'a' }] }),
    { id: 2, at: 20, kind: 'tool-result', content: { text: 'ok' },
      payload: { call: '1', ok: true, output: { text: 'ok' }, editPatch: editPatch('a', 'a') } },
  ])
  expect(row?.blocks).toEqual([])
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

test('工具时间线不展示历史查证的编号和回执，命令日志保留原文', () => {
  const output = { text: '#27 【助手】\n原始记录' }
  const rows = richHistory([
    call(1, 'history_read', { entry: 27, offset: 6 }),
    { id: 2, at: 20, kind: 'tool-result', content: output, payload: { call: '1', ok: true, output } },
    call(3, 'history_read', { before: 27 }), result(4, 3, false),
    call(5, 'exec', { command: 'echo test' }), result(6, 5),
  ])
  const steps = rows[0]!.activity!.steps
  expect(steps.map(step => step.detail)).toEqual(['', ''])
  expect(steps[0]?.output).toBeUndefined()
  expect(steps[1]?.ok).toBe(false)
  expect(steps[1]?.output).toBeUndefined()
  expect(rows[1]!.activity!.steps[0]).toMatchObject({ detail: 'echo test', output: 'output 5' })
})

test('工具步骤沿用服务器和工具的显示名', () => {
  const rows = richHistory([call(1, 'mcp__docs__search', {}), result(2, 1)])
  expect(rows[0]?.activity?.steps[0]?.name).toBe('docs / search')
})

test('协作和计划的内部回执不当作命令日志，保留失败原因', () => {
  const rows = richHistory([
    call(1, 'agent', { action: 'spawn', name: 'reviewer', brief: '核查变更' }), result(2, 1),
    call(3, 'schedule', { action: 'inspect', id: 'daily' }), result(4, 3),
    call(5, 'board', { action: 'read', since: 33 }), result(6, 5),
    call(7, 'plan', { action: 'read' }), result(8, 7, false),
    call(9, 'plan', { action: 'update', steps: [] }),
    { id: 10, at: 100, kind: 'tool-result', content: { text: '更新计划' },
      payload: { call: '9', ok: true, output: { text: '更新计划' }, plan: { steps: [], notes: '更新计划' } } },
    call(11, 'board', { action: 'tasks', op: 'clear' }), result(12, 11),
  ])
  const steps = rows.map(row => row.activity!.steps[0]!)
  expect(steps.map(step => step.output)).toEqual([undefined, undefined, undefined, 'output 7', '更新计划', undefined])
  expect(steps.map(step => step.detail)).toEqual(['spawn @reviewer', 'inspect', 'read', 'read', 'update (0 steps)', 'tasks:clear'])
})

test('会话材料使用人读标签，旧协作消息保留原文但不使用内部编号作署名', () => {
  const rows = richHistory([
    { id: 1, at: 1, kind: 'user', content: { text: '@项目梳理 继续' },
      payload: { refs: [{ kind: 'session', source: 'private-session', through: 20, label: '项目梳理', text: '', at: 0, marker: '@项目梳理' }] } },
    { id: 2, at: 2, kind: 'agent-message', content: { text: '已完成' },
      payload: { messageId: 1, collaborationId: 'group', senderId: 'legacy-agent' } },
  ])
  expect(rows[0]?.refs).toEqual([{ kind: 'session', label: '项目梳理' }])
  expect(rows[1]?.sender).toBeUndefined()
  expect(rows[1]?.blocks).toEqual([{ kind: 'prose', spans: [{ text: '已完成' }] }])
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

test('用户气泡按正文顺序还原能力和删除行引用，不把用户手写的同名文字当作标签', () => {
  const quote = 'src/main.ts:41\n> return old\n'
  const [row] = richHistory([{
    id: 1, at: 1, kind: 'user', content: { text: '@a\n' + quote + '代码走查\n    代码走查\n' },
    payload: {
      refs: [{ kind: 'file', source: '/a', label: 'a', at: 0, marker: '@a' }],
      annotations: [
        { kind: 'capability', at: 0, length: 0, label: '目标监督' },
        { kind: 'line', at: 3, length: quote.length, label: 'main.ts:41' },
        { kind: 'capability', at: 3 + quote.length, length: 5, label: '代码走查' },
      ],
    },
  }])
  expect(row?.refs?.map(ref => ref.label)).toEqual(['目标监督', 'a', 'main.ts:41', '代码走查'])
  expect(row?.blocks).toMatchObject([{ spans: [{ text: '    代码走查\n' }] }])
})

test('句中引用转成标签时保留后续正文换行', () => {
  const [row] = richHistory([{
    id: 1, at: 1, kind: 'user', content: { text: '请看 @a\n    第一项' },
    payload: { refs: [{ kind: 'file', source: '/a', label: 'a', at: 3, marker: '@a' }] },
  }])
  expect(row?.blocks).toMatchObject([{ spans: [{ text: '请看 \n    第一项' }] }])
})
