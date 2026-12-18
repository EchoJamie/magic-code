import { describe, expect, test } from 'bun:test'
import type { CollabMember } from '@magic/protocol'
import {
  WORKER_CORE_TOOLS,
  defineTool,
  resolveAgentProfile,
  type ToolAccessPolicy,
  type ToolDefinition,
} from '@magic/agent-core'

function mockTool(name: string, access?: ToolAccessPolicy): ToolDefinition {
  return defineTool({
    spec: { name, summary: name, parameters: { type: 'object', properties: {}, additionalProperties: false }, danger: { level: 'light' } },
    ...(access === undefined ? {} : { access }),
    prepare: args => args,
    run: async () => ({ ok: true, output: '' }),
  })
}

const SAMPLE_TOOLS: readonly ToolDefinition[] = [
  mockTool('agent', { coordinatorOnly: true }),
  mockTool('board', { readonlyWorker: true }),
  mockTool('plan', { readonlyWorker: true }),
  mockTool('history_read', { readonlyWorker: true }),
  mockTool('skill', { readonlyWorker: true }),
  mockTool('web_fetch', { readonlyWorker: true }),
  mockTool('web_search', { readonlyWorker: true }),
  mockTool('read', { readonlyWorker: true, readCoverage: 'exact' }),
  mockTool('ls', { readonlyWorker: true, readCoverage: 'exact' }),
  mockTool('grep', { readonlyWorker: true, readCoverage: 'subtree' }),
  mockTool('glob', { readonlyWorker: true }),
  mockTool('worktree', { readonlyWorker: true }),
  mockTool('write', { readonlyWorker: false }),
  mockTool('edit', { readonlyWorker: false }),
  mockTool('exec', { readonlyWorker: false }),
  mockTool('background', { coordinatorOnly: true }),
]

const baseWorker: CollabMember = {
  collabId: 'coord-sess',
  name: 'parser',
  sessionId: 'worker-sess',
  state: 'working',
  workspaceMode: 'inherit',
  readonly: false,
  readSeq: 0,
  lastPostSeq: 0,
  updatedAt: 1,
}

describe('协作角色解析 · 基于 ToolAccessPolicy 元数据（零硬编码工具集）', () => {
  test('coordinator 启用 background 与 /goal，放行全部工具', () => {
    const coord = resolveAgentProfile({ member: undefined, tools: SAMPLE_TOOLS })
    expect(coord.kind).toBe('coordinator')
    expect(coord.enableBackground).toBe(true)
    expect(coord.enableGoal).toBe(true)
    expect(coord.canInvokeExternal).toBe(true)
    expect(coord.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(coord.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
  })

  test('worker 按 ToolDefinition.access 禁用 coordinatorOnly 工具，保留 board 与常规工具', () => {
    const worker = resolveAgentProfile({ member: baseWorker, tools: SAMPLE_TOOLS })
    expect(worker.kind).toBe('worker')
    expect(worker.enableBackground).toBe(false)
    expect(worker.enableGoal).toBe(false)
    for (const forbidden of ['agent', 'background']) {
      expect(worker.toolVisible(forbidden, { isAgentTool: forbidden === 'agent', isNoteTool: false })).toBe(false)
    }
    for (const allowed of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'skill', 'worktree', 'web_fetch', 'web_search']) {
      expect(worker.toolVisible(allowed, { isAgentTool: false, isNoteTool: false })).toBe(true)
    }
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
  })

  test('worker 传入 roleTools 清单时按角色交集裁剪且拦截 coordinatorOnly', () => {
    const worker = resolveAgentProfile({
      member: baseWorker,
      tools: SAMPLE_TOOLS,
      roleTools: ['read', 'grep', 'agent', 'background', 'worktree'],
    })
    expect(worker.toolVisible('read', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('grep', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('worktree', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('write', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('background', { isAgentTool: false, isNoteTool: false })).toBe(false)
  })

  test('readonly-worker 严格按 access.readonlyWorker === true 准入，禁写与外连 MCP', () => {
    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true }, tools: SAMPLE_TOOLS })
    expect(ro.kind).toBe('readonly-worker')
    expect(ro.enableBackground).toBe(false)
    expect(ro.enableGoal).toBe(false)
    expect(ro.canInvokeExternal).toBe(false)

    const readonlyTools = SAMPLE_TOOLS.filter(t => t.access?.readonlyWorker === true).map(t => t.spec.name)
    for (const name of readonlyTools) {
      expect(ro.toolVisible(name, { isAgentTool: name === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of ['write', 'edit', 'exec', 'agent', 'background', 'mcp__srv__tool']) {
      expect(ro.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }
  })

  test('roleTools 为空数组 [] 时禁用业务工具，仅保留核心协作工具与笔记工具', () => {
    const coord = resolveAgentProfile({ member: undefined, tools: SAMPLE_TOOLS, roleTools: [] })
    expect(coord.toolVisible('read', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const blocked of ['exec', 'read', 'write', 'skill', 'worktree', 'board', 'plan', 'history_read', 'agent', 'background', 'mcp__srv__tool']) {
      expect(coord.toolVisible(blocked, { isAgentTool: blocked === 'agent' || blocked === 'board', isNoteTool: false })).toBe(false)
    }

    const worker = resolveAgentProfile({ member: baseWorker, tools: SAMPLE_TOOLS, roleTools: [] })
    expect(worker.canInvokeExternal).toBe(false)
    expect(worker.toolVisible('write', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'skill', 'worktree', 'web_fetch', 'web_search', 'agent', 'background', 'mcp__srv__tool']) {
      expect(worker.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }

    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true }, tools: SAMPLE_TOOLS, roleTools: [] })
    expect(ro.canInvokeExternal).toBe(false)
    expect(ro.toolVisible('read', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(ro.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of ['read', 'ls', 'grep', 'glob', 'skill', 'web_fetch', 'web_search', 'worktree', 'write', 'edit', 'exec', 'agent', 'background', 'mcp__srv__tool']) {
      expect(ro.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }
  })
})
