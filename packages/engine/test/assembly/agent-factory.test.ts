import { describe, expect, test } from 'bun:test'
import type { CollabMember } from '@magic/protocol'
import { READONLY_WORKER_TOOL_NAMES, resolveAgentProfile, WORKER_CORE_TOOLS, WORKER_FORBIDDEN_TOOLS } from '../../src/assembly/agent-assembly/factory.ts'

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

describe('AgentFactory · 两层扁平协作配置解析', () => {
  test('coordinator 启用 background 与 /goal，放行全部工具', () => {
    const coord = resolveAgentProfile({ member: undefined })
    expect(coord.kind).toBe('coordinator')
    expect(coord.enableBackground).toBe(true)
    expect(coord.enableGoal).toBe(true)
    expect(coord.canInvokeExternal).toBe(true)
    expect(coord.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(coord.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
  })

  test('worker 禁用 background / /goal 与 coordinator 专属工具，保留 board 与常规工具', () => {
    const worker = resolveAgentProfile({ member: baseWorker })
    expect(worker.kind).toBe('worker')
    expect(worker.enableBackground).toBe(false)
    expect(worker.enableGoal).toBe(false)
    for (const forbidden of WORKER_FORBIDDEN_TOOLS) {
      expect(worker.toolVisible(forbidden, { isAgentTool: forbidden === 'agent', isNoteTool: false })).toBe(false)
    }
    for (const allowed of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'skill', 'worktree', 'web_fetch', 'web_search']) {
      expect(worker.toolVisible(allowed, { isAgentTool: false, isNoteTool: false })).toBe(true)
    }
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
  })

  test('worker 传入 agentRoles 工具清单时按角色交集裁剪且硬拦禁注册项', () => {
    const worker = resolveAgentProfile({
      member: baseWorker,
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

  test('readonly-worker 严格限于只读工具 + board，禁写与外连 MCP', () => {
    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true } })
    expect(ro.kind).toBe('readonly-worker')
    expect(ro.enableBackground).toBe(false)
    expect(ro.enableGoal).toBe(false)
    expect(ro.canInvokeExternal).toBe(false)
    for (const name of READONLY_WORKER_TOOL_NAMES) {
      expect(ro.toolVisible(name, { isAgentTool: name === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of ['write', 'edit', 'exec', 'agent', 'background', 'mcp__srv__tool']) {
      expect(ro.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }
  })

  test('roleTools 为空数组 [] 时禁用业务工具，仅保留核心协作工具与笔记工具', () => {
    const coord = resolveAgentProfile({ member: undefined, roleTools: [] })
    expect(coord.toolVisible('read', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const blocked of ['exec', 'read', 'write', 'skill', 'worktree', 'board', 'plan', 'history_read', 'agent', 'background', 'mcp__srv__tool']) {
      expect(coord.toolVisible(blocked, { isAgentTool: blocked === 'agent' || blocked === 'board', isNoteTool: false })).toBe(false)
    }

    const worker = resolveAgentProfile({ member: baseWorker, roleTools: [] })
    expect(worker.canInvokeExternal).toBe(false)
    expect(worker.toolVisible('write', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'skill', 'worktree', 'web_fetch', 'web_search', 'agent', 'background', 'mcp__srv__tool']) {
      expect(worker.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }

    const ro = resolveAgentProfile({ member: { ...baseWorker, readonly: true }, roleTools: [] })
    expect(ro.canInvokeExternal).toBe(false)
    expect(ro.toolVisible('read', { isAgentTool: false, isNoteTool: true })).toBe(true)
    for (const core of WORKER_CORE_TOOLS) {
      expect(ro.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
    for (const blocked of READONLY_WORKER_TOOL_NAMES.filter(n => !WORKER_CORE_TOOLS.includes(n))) {
      expect(ro.toolVisible(blocked, { isAgentTool: false, isNoteTool: false })).toBe(false)
    }
    for (const blocked of ['write', 'edit', 'exec', 'agent', 'background', 'mcp__srv__tool']) {
      expect(ro.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }
  })
})
