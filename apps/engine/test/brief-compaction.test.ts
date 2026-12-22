import { expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  createAgentHooks,
  createConversationSession,
  createToolRuntime,
  createWorkingNotes,
  type EventStamper,
  type ModelGateway,
  type ModelRequest,
} from '@magic/agent-core'
import { createCodingToolExtension, createSandbox, createWorkspaceService, defineToolsetV1 } from '@magic/coding'
import { createRecordsStore, createStamper } from '@magic/engine'
import type { KernelEvent } from '@magic/protocol'
import { createFauxGateway, type FauxTurn } from '@magic/faux'
import { removeDir, tempDir } from './support/stage.ts'

function continuationTurn(request: ModelRequest): FauxTurn {
  const system = request.messages[0]
  if (system?.role !== 'system' || typeof system.content !== 'string' || !system.content.startsWith('这是当前模型的独立接续准备')) {
    return { text: '已处理普通输入' }
  }
  const directory = /只维护自身笔记 (.+)，通常/.exec(system.content)![1]!
  const ranges = [...system.content.matchAll(/，记录 (\d+)（[^\n]+?字符 \[(\d+),(\d+)\)/g)]
    .map(match => ({ entry: Number(match[1]), offset: Number(match[2]), end: Number(match[3]) }))
  const results = request.messages.filter(message => message.role === 'tool')
  if (results.some(result => (result.name === 'write' || result.name === 'edit') && result.ok)) {
    return { text: '本段笔记已保存', thinking: '真实保存已确认' }
  }
  if (results.some(result => !result.ok)) return { text: '本段无法完成' }
  const sources = results.filter(result => result.name === 'history_read')
  if (!sources.length) {
    return {
      thinking: '先取真实材料',
      toolCalls: [
        ...ranges.map(({ entry, offset }) => ({ name: 'history_read', args: { entry, offset } })),
        { name: 'plan', args: { action: 'read' } },
        { name: 'ls', args: { path: directory } },
      ],
    }
  }
  const path = join(directory, 'MEMORY.md')
  const listing = results.find(result => result.name === 'ls')!
  const reads = results.filter(result => result.name === 'read')
  if (listing.output.includes('MEMORY.md') && !reads.length) return { toolCalls: [{ name: 'read', args: { path } }] }
  const next = reads.length ? /下一段 from=(\d+)/.exec(reads.at(-1)!.output) : undefined
  if (next) return { toolCalls: [{ name: 'read', args: { path, from: Number(next[1]) } }] }
  const prior = reads.map(result => result.output.slice(result.output.indexOf('\n') + 1)).join('')
  let content = prior
  for (const source of sources) {
    const page = JSON.parse(source.output) as { text: string; speaker: string; source: { session: string; entry: number; offset: number } }
    const marker = ` [来源](${page.source.session}#${page.source.entry})`
    content = page.source.offset > 0 && content.endsWith(marker)
      ? content.slice(0, -marker.length) + page.text + marker
      : content + (content ? '\n' : '') + `${page.speaker}：${page.text}${marker}`
  }
  return { toolCalls: [{ name: 'write', args: { path, content } }] }
}

function notesFixture(options: {
  turn?: (request: ModelRequest, count: number) => FauxTurn
} = {}) {
  const dir = tempDir('magic-continuation-')
  const session = 'work'
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.serviceFor(session)
  for (const [index, text] of ['用户要求与未验证范围', '已检查输入，焦点未验', '继续核对'].entries()) {
    records.appendEntry({ kind: index % 2 ? 'assistant' : 'user', content: { text }, at: index + 1 })
  }
  const notes = createWorkingNotes(dir, session)
  const stamper: EventStamper = createStamper({ records, session, now: Date.now })
  const events: KernelEvent[] = []
  const requests: ModelRequest[] = []
  const sink = {
    emit(event: KernelEvent) {
      records.appendEvent(event)
      events.push(event)
    },
  }
  const gateway: ModelGateway = {
    stream(request, input) {
      requests.push(structuredClone(request))
      const turn = options.turn?.(request, requests.length) ?? continuationTurn(request)
      return createFauxGateway({ stamper, turns: [turn] }).stream(request, input)
    },
  }
  const workspace = createWorkspaceService({ roots: [dir] })
  const sandbox = createSandbox({ workspace })
  const gate = { decide: async () => 'reject' as const }
  const extension = createCodingToolExtension({ workspace, sandbox, notes, gate, trashAvailable: false })
  const hooks = createAgentHooks()
  hooks.register('beforeToolCall', {
    id: 'test.permission-gate',
    tier: 'builtin',
    order: PERMISSION_GATE_HOOK_ORDER,
    async run(ctx) {
      const decision = await gate.decide()
      return decision === 'reject'
        ? { action: 'stop', status: 'rejected', reason: extension.formatRefusal?.(ctx.input.call, ctx.input.permissionContext) ?? OUTPUT_REJECTED }
        : { action: 'continue' }
    },
  })
  const toolRuntime = createToolRuntime({
    hooks,
    stamper,
    sink: { emit() {} },
    blobs: records.blobs,
    tools: defineToolsetV1(),
    extension,
  })
  const service = createConversationSession({
    session,
    records,
    notes,
    tools: toolRuntime,
    gateway,
    stamper,
    sink,
    capacity: () => ({ inputBudget: 32000, maxOutputTokens: 4096, identity: 'test-current' }),
    context: { nearTokens: 0 },
    prompt: { cwd: dir, shell: '/bin/sh', platform: 'darwin', date: '2026-10-27' },
  })
  return {
    dir,
    session,
    store,
    records,
    notes,
    service,
    requests,
    events,
    compact: (id = 'compact', signal = new AbortController().signal) => service.compact({ requestId: id }, signal, () => {}),
    tidyMemory: (id = 'tidy', focus?: string, signal = new AbortController().signal) =>
      service.tidyMemory({ requestId: id, ...(focus === undefined ? {} : { focus }) }, signal),
    async close() {
      await service.shutdown()
      store.close()
      removeDir(dir)
    },
  }
}

const handoffRequest = (request: ModelRequest) => {
  const last = request.messages.at(-1)
  return last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')
}
const tidyRequest = (request: ModelRequest) => {
  const system = request.messages[0]
  return system?.role === 'system' && typeof system.content === 'string' && system.content.startsWith('你是当前会话工作笔记（MEMORY.md）的整理助手')
}
const handoffMaterial = (request: ModelRequest) => request.messages
  .map(message => message.role === 'tool' ? message.output : typeof message.content === 'string' ? message.content : '')
  .join('\n')

test('同前缀内联压缩：材料原子写入 summary，不覆盖既有 MEMORY.md，保留同前缀 tools', async () => {
  const f = notesFixture({
    turn: request => handoffRequest(request)
      ? { text: '## 目标与当前状态\n继续核对\n## 未完成与下一步\n完成' }
      : { text: '业务答复' },
  })
  try {
    await f.notes.overwrite!('MEMORY.md', '长期工作记忆：保留阶段一结论')
    expect(await f.compact('one')).toMatchObject({ state: 'completed' })
    const handoffs = f.requests.filter(handoffRequest)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.tools?.length).toBeGreaterThan(0)
    expect(f.requests.filter(request => !handoffRequest(request))).toHaveLength(0)

    const noted = await f.notes.read({ path: 'MEMORY.md' })
    expect(noted.page?.text).toBe('长期工作记忆：保留阶段一结论')

    const coverage = f.records.coverage.read()
    expect(coverage.summary).not.toBeNull()
    const allEntries = await Array.fromAsync(f.records.readEntries(f.session))
    const summaryEntry = allEntries.find(entry => entry.id === coverage.summary)
    expect(summaryEntry?.kind).toBe('summary')
    expect(summaryEntry?.content).toEqual({ text: '## 目标与当前状态\n继续核对\n## 未完成与下一步\n完成' })
    expect(summaryEntry?.payload).toMatchObject({ format: 'compaction-v2' })
    expect(allEntries.some(entry => entry.kind === 'user' && entry.payload !== undefined && 'handoff' in entry.payload)).toBe(false)
  } finally {
    await f.close()
  }
})

test('交接材料为空时不提交覆盖，原始记录保留', async () => {
  const f = notesFixture({ turn: request => handoffRequest(request) ? { text: '   ' } : { text: '业务答复' } })
  try {
    const outcome = await f.compact('empty')
    expect(outcome.state).toBe('failed')
    expect(f.records.coverage.read()).toEqual({ summary: null, coveredThrough: null })
  } finally {
    await f.close()
  }
})

test('压缩模型误吐 toolCalls 时自动回退一次无工具重试并成功完成', async () => {
  let handoffAttempts = 0
  const f = notesFixture({
    turn: request => {
      if (!handoffRequest(request)) return { text: '业务答复' }
      handoffAttempts++
      if (handoffAttempts === 1) return { toolCalls: [{ name: 'read', args: { path: 'a.ts' } }] }
      return { text: '## 目标与当前状态\n回退后完成' }
    },
  })
  try {
    expect(await f.compact('fallback')).toMatchObject({ state: 'completed' })
    const handoffs = f.requests.filter(handoffRequest)
    expect(handoffs).toHaveLength(2)
    expect(handoffs[0]!.tools?.length).toBeGreaterThan(0)
    expect(handoffs[1]!.tools).toBeUndefined()
  } finally {
    await f.close()
  }
})

test('连续交接带上一次材料，不丢掉已承接的内容', async () => {
  let text = '## 目标与当前状态\n第一版交接'
  const f = notesFixture({ turn: request => handoffRequest(request) ? { text } : { text: '业务答复' } })
  try {
    expect(await f.compact('one')).toMatchObject({ state: 'completed' })
    text = '## 目标与当前状态\n第二版交接'
    f.records.appendEntry({ kind: 'user', content: { text: '后续要求' }, at: 20 })
    f.records.appendEntry({ kind: 'assistant', content: { text: '后续完成' }, at: 21 })
    expect(await f.compact('two')).toMatchObject({ state: 'completed' })
    const handoffs = f.requests.filter(handoffRequest)
    expect(handoffs).toHaveLength(2)
    expect(handoffMaterial(handoffs[1]!)).toContain('第一版交接')
    expect(handoffMaterial(handoffs[1]!)).toContain('后续要求')
  } finally {
    await f.close()
  }
})

test('主动压缩的重点进入交接请求，不进入业务请求', async () => {
  const f = notesFixture({ turn: request => handoffRequest(request) ? { text: '## 目标与当前状态\n保留重点' } : { text: '业务答复' } })
  try {
    expect(await f.service.compact({ requestId: 'focus', focus: '保留重点' }, new AbortController().signal, () => {})).toMatchObject({ state: 'completed' })
    expect(JSON.stringify(f.requests.find(handoffRequest)!.messages)).toContain('保留重点')
    expect(f.requests.filter(request => !handoffRequest(request))).toHaveLength(0)
  } finally {
    await f.close()
  }
})

test('/memory tidy 独立整理 MEMORY.md，不改动上下文覆盖点', async () => {
  const f = notesFixture({
    turn: request => tidyRequest(request)
      ? { text: '# 长期工作笔记\n## 已完成\n- 第一阶段已验证\n## 进行中\n- 第二阶段' }
      : { text: '业务答复' },
  })
  try {
    await f.notes.overwrite!('MEMORY.md', '第一阶段大量排查日志...\n第二阶段待做')
    const coverageBefore = f.records.coverage.read()
    const result = await f.tidyMemory('tidy-1', '精简第一阶段')
    expect(result).toMatchObject({ requestId: 'tidy-1', state: 'completed', path: 'MEMORY.md', focus: '精简第一阶段' })
    expect(f.requests.filter(tidyRequest)).toHaveLength(1)
    expect(f.requests.find(tidyRequest)!.tools).toBeUndefined()
    expect((await f.notes.read({ path: 'MEMORY.md' })).page?.text).toContain('第一阶段已验证')
    expect(f.records.coverage.read()).toEqual(coverageBefore)
  } finally {
    await f.close()
  }
})
