import { describe, expect, test } from 'bun:test'
import type { AgentIdentity, WorkNode } from '@magic/contracts'
import {
  DAG_WORKER_CORE_TOOLS,
  DAG_WORKER_FORBIDDEN_TOOLS,
  DELEGATE_FORBIDDEN_TOOLS,
  resolveAgentProfile,
} from '../src/agent-assembly/factory.ts'

const baseIdentity: AgentIdentity = {
  agentId: 'agent-1',
  sessionId: 's-worker',
  name: 'worker:n1',
  role: '',
  model: {
    protocol: 'chat-completions',
    endpoint: 'https://models.example/v1',
    choice: 'cantrip',
    provider: 'test',
    model: 'entry',
  },
  workspace: ['/w'],
  collaborationId: 'c1',
  createdBy: 'coord-1',
  reachability: 'active',
  at: 1,
}

function workNodeOf(tools: readonly string[]): WorkNode {
  return {
    nodeId: 'n1',
    collaborationId: 'c1',
    scope: '实现接口',
    expects: '测试通过',
    state: 'working',
    dependsOn: [],
    assignee: { agentId: 'agent-1', agentSession: 's-worker', delegationId: 1 },
    at: 1,
    instantiateSpec: { tools },
  }
}

describe('AgentFactory · 模板化装配解析（D8）', () => {
  test('dag-worker 禁 background 与 /goal，并硬拦截禁注册工具', () => {
    const profile = resolveAgentProfile({
      identity: baseIdentity,
      workNode: workNodeOf([]),
      consulting: false,
    })
    expect(profile.kind).toBe('dag-worker')
    expect(profile.enableBackground).toBe(false)
    expect(profile.enableGoal).toBe(false)
    for (const forbidden of DAG_WORKER_FORBIDDEN_TOOLS) {
      expect(profile.toolVisible(forbidden, { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    }
    // tools 为空数组时继承常规 worker 默认工具集
    for (const allowed of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'web_fetch', 'web_search', 'skill']) {
      expect(profile.toolVisible(allowed, { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    }
    for (const core of DAG_WORKER_CORE_TOOLS) {
      expect(profile.toolVisible(core, { isAgentTool: core.startsWith('agent_') || ['send_message', 'deliver_work', 'respond_task', 'work_graph'].includes(core), isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    }
    expect(profile.toolVisible('worktree_list', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    for (const wtMut of ['worktree_create', 'worktree_switch', 'worktree_leave', 'worktree_remove']) {
      expect(profile.toolVisible(wtMut, { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    }
    expect(profile.toolVisible('knowledge_read', { isAgentTool: false, isKnowledgeTool: true, isNoteTool: false })).toBe(true)
    expect(profile.toolVisible('knowledge_update', { isAgentTool: false, isKnowledgeTool: true, isNoteTool: false })).toBe(false)
  })

  test('dag-worker 配置节点白名单 tools 时仅放行白名单＋保底核心工具，且禁注册项依然被硬拦', () => {
    const profile = resolveAgentProfile({
      identity: baseIdentity,
      workNode: workNodeOf(['read', 'grep', 'create_agent', 'background_wait']),
      consulting: false,
    })
    expect(profile.toolVisible('read', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(profile.toolVisible('grep', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(profile.toolVisible('write', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(profile.toolVisible('exec', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(profile.toolVisible('send_message', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(profile.toolVisible('deliver_work', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(profile.toolVisible('plan_update', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    // 即使节点显式写了禁注册工具，依然硬拦截
    expect(profile.toolVisible('create_agent', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(profile.toolVisible('stop_agent', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(profile.toolVisible('background_wait', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
  })

  test('main 模板启用 background 与 /goal 动态 hook，并屏蔽 worker 专用工具；delegate 对齐子执行者边界', () => {
    const main = resolveAgentProfile({
      identity: undefined,
      workNode: undefined,
      consulting: false,
    })
    expect(main.kind).toBe('main')
    expect(main.enableBackground).toBe(true)
    expect(main.enableGoal).toBe(true)
    expect(main.toolVisible('create_agent', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(main.toolVisible('stop_agent', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(main.toolVisible('deliver_work', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(main.toolVisible('respond_task', { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(false)

    const delegate = resolveAgentProfile({
      identity: baseIdentity,
      workNode: undefined,
      consulting: false,
      roleTools: ['read', 'exec', ...DELEGATE_FORBIDDEN_TOOLS],
    })
    expect(delegate.kind).toBe('delegate')
    expect(delegate.enableBackground).toBe(false)
    expect(delegate.enableGoal).toBe(false)
    for (const forbidden of DELEGATE_FORBIDDEN_TOOLS) {
      expect(delegate.toolVisible(forbidden, { isAgentTool: forbidden === 'create_agent' || forbidden === 'stop_agent' || forbidden === 'work_graph', isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    }
    expect(delegate.toolVisible('knowledge_read', { isAgentTool: false, isKnowledgeTool: true, isNoteTool: false })).toBe(true)
    expect(delegate.toolVisible('knowledge_update', { isAgentTool: false, isKnowledgeTool: true, isNoteTool: false })).toBe(false)
    for (const allowed of ['agent_list', 'agent_output', 'send_message', 'deliver_work', 'respond_task']) {
      expect(delegate.toolVisible(allowed, { isAgentTool: true, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    }
  })

  test('consultation 模板保持只读咨询边界', () => {
    const consult = resolveAgentProfile({
      identity: { ...baseIdentity, purpose: 'consultation' },
      workNode: undefined,
      consulting: true,
    })
    expect(consult.kind).toBe('consultation')
    expect(consult.enableBackground).toBe(false)
    expect(consult.enableGoal).toBe(false)
    expect(consult.canInvokeExternal).toBe(false)
    expect(consult.toolVisible('read', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(true)
    expect(consult.toolVisible('write', { isAgentTool: false, isKnowledgeTool: false, isNoteTool: false })).toBe(false)
    expect(consult.toolVisible('knowledge_update', { isAgentTool: false, isKnowledgeTool: true, isNoteTool: false })).toBe(false)
  })
})
