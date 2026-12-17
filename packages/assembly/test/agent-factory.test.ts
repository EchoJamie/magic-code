import { describe, expect, test } from 'bun:test'
import { READONLY_WORKER_TOOL_NAMES, type CollabMember } from '@magic/contracts'
import { resolveAgentProfile, WORKER_CORE_TOOLS, WORKER_FORBIDDEN_TOOLS } from '../src/agent-assembly/factory.ts'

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
    for (const allowed of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'skill', 'worktree_list', 'web_fetch', 'web_search']) {
      expect(worker.toolVisible(allowed, { isAgentTool: false, isNoteTool: false })).toBe(true)
    }
    for (const core of WORKER_CORE_TOOLS) {
      expect(worker.toolVisible(core, { isAgentTool: core === 'board', isNoteTool: false })).toBe(true)
    }
  })

  test('worker 传入 agentRoles 工具清单时按角色交集裁剪且硬拦禁注册项', () => {
    const worker = resolveAgentProfile({
      member: baseWorker,
      roleTools: ['read', 'grep', 'agent', 'background_wait', 'worktree_create'],
    })
    expect(worker.toolVisible('read', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('grep', { isAgentTool: false, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('board', { isAgentTool: true, isNoteTool: false })).toBe(true)
    expect(worker.toolVisible('write', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('agent', { isAgentTool: true, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('background_wait', { isAgentTool: false, isNoteTool: false })).toBe(false)
    expect(worker.toolVisible('worktree_create', { isAgentTool: false, isNoteTool: false })).toBe(false)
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
    for (const blocked of ['write', 'edit', 'exec', 'agent', 'mcp__srv__tool', 'worktree_create']) {
      expect(ro.toolVisible(blocked, { isAgentTool: blocked === 'agent', isNoteTool: false })).toBe(false)
    }
  })
})
