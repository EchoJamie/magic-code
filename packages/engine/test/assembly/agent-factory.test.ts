import { describe, expect, test } from 'bun:test'
import type { CollabMember } from '@magic/protocol'
import {
  AGENT_TOOL_NAMES,
  PLAN_TOOL_NAMES,
  type ToolAccessPolicy,
  type ToolDefinition,
} from '@magic/agent-core'
import { resolveAgentProfile, WORKER_CORE_TOOLS } from '../../src/assembly/agent-assembly/factory.ts'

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

function mockTool(name: string, access?: ToolAccessPolicy, external = false): ToolDefinition {
  return {
    spec: {
      name,
      summary: name,
      danger: { level: 'light' },
      parameters: { type: 'object', properties: {} },
    },
    ...(access === undefined ? {} : { access }),
    ...(external ? { external: { server: 'srv', tool: name } } : {}),
    prepare: (args) => args,
    run: () => ({ ok: true, output: 'ok' }),
  }
}

const SAMPLE_TOOLS: readonly ToolDefinition[] = [
  mockTool('agent', { coordinatorOnly: true }),
  mockTool('board', { readonlyWorker: true }),
  ...PLAN_TOOL_NAMES.map((name) => mockTool(name, { readonlyWorker: true })),
  mockTool('skill', { readonlyWorker: true }),
  mockTool('web_fetch', { readonlyWorker: true }),
  mockTool('web_search', { readonlyWorker: true }),
  mockTool('read_probe', { readonlyWorker: true }),
  mockTool('write_probe', { readonlyWorker: false }),
  mockTool('coord_only_ext', { coordinatorOnly: true }),
  mockTool('mcp__srv__tool', undefined, true),
]

describe('AgentFactory · 两层扁平协作配置解析（基于 ToolAccessPolicy 元数据）', () => {
  test('coordinator 启用 background 与 /goal，放行全部工具', () => {
    const coord = resolveAgentProfile({ member: undefined, tools: SAMPLE_TOOLS })
    expect(coord.kind).toBe('coordinator')
    expect(coord.enableBackground).toBe(true)
    expect(coord.enableGoal).toBe(true)
    expect(coord.canInvokeExternal).toBe(true)
    for (const def of SAMPLE_TOOLS) {
      expect(coord.toolVisible(def.spec.name, { isAgentTool: AGENT_TOOL_NAMES.includes(def.spec.name as 'agent' | 'board'), isNoteTool: false, access: def.access })).toBe(true)
    }
  })

  test('worker 禁用 background / /goal 与 coordinatorOnly 工具，保留 board 与常规工具', () => {
    const worker = resolveAgentProfile({ member: baseWorker, tools: SAMPLE_TOOLS })
    expect(worker.kind).toBe('worker')
    expect(worker.enableBackground).toBe(false)
    expect(worker.enableGoal).toBe(false)
    expect(worker.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('coord_only_ext', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('read_probe', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('write_probe', { isAgentTool: false, isNoteTool: false })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
  })

  test('worker 传入 agentRoles 工具清单时按角色交集裁剪且硬拦 coordinatorOnly 项', () => {
    const worker = resolveAgentProfile({
      member: baseWorker,
      roleTools: ['read_probe', 'skill', 'agent', 'coord_only_ext'],
      tools: SAMPLE_TOOLS,
    })
    expect(worker.toolVisible('read_probe', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('skill', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('write_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('coord_only_ext', { isAgentTool: false, isNoteTool: false })).toBe(false)
  })

  test('readonly-worker 严格限于 readonlyWorker: true 工具，禁写与外连 MCP', () => {
    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true }, tools: SAMPLE_TOOLS })
    expect(ro.kind).toBe('readonly-worker')
    expect(ro.enableBackground).toBe(false)
    expect(ro.enableGoal).toBe(false)
    expect(ro.canInvokeExternal).toBe(false)
    expect(ro.toolVisible('read_probe', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(ro.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(ro.toolVisible('write_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(ro.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(false)
    expect(ro.toolVisible('coord_only_ext', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(ro.toolVisible('mcp__srv__tool', { isAgentTool: false, isNoteTool: false, external: true })).toBe(false)
  })

  test('roleTools 为空数组 [] 时禁用业务工具，仅保留核心协作工具与笔记工具', () => {
    const coord = resolveAgentProfile({ member: undefined, roleTools: [], tools: SAMPLE_TOOLS })
    expect(coord.toolVisible('write_probe', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const def of SAMPLE_TOOLS) {
      expect(coord.toolVisible(def.spec.name, { isAgentTool: AGENT_TOOL_NAMES.includes(def.spec.name as 'agent' | 'board'), isNoteTool: false })).toBe(false)
    }

    const worker = resolveAgentProfile({ member: baseWorker, roleTools: [], tools: SAMPLE_TOOLS })
    expect(worker.canInvokeExternal).toBe(false)
    expect(worker.toolVisible('write_probe', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    expect(worker.toolVisible('read_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('write_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)

    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true }, roleTools: [], tools: SAMPLE_TOOLS })
    expect(ro.canInvokeExternal).toBe(false)
    expect(ro.toolVisible('read_probe', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(ro.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    expect(ro.toolVisible('read_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(ro.toolVisible('write_probe', { isAgentTool: false, isNoteTool: false })).toBe(false)
  })
})
