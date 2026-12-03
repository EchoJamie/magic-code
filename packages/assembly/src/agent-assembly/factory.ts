import { CONSULTATION_TOOL_NAMES, type AgentIdentity, type WorkNode } from '@magic/contracts'

export type AgentProfileKind = 'main' | 'dag-worker' | 'delegate' | 'consultation'

/** 子 Agent（dag-worker / delegate）共同禁止注册与调用的工具（造/控权、工作树切换与后台归主会话唯一）。 */
export const WORKER_FORBIDDEN_TOOLS = [
  'background_stop',
  'background_wait',
  'create_agent',
  'stop_agent',
  'worktree_create',
  'worktree_switch',
  'worktree_leave',
  'worktree_remove',
] as const

/** DAG worker 禁止注册与调用的工具（D8：background 类工具不注册，造/控权归图与协调者）。 */
export const DAG_WORKER_FORBIDDEN_TOOLS = WORKER_FORBIDDEN_TOOLS

/** 通用委派成员（delegate）额外禁止工作图工具（无工作图结构，不可查看或编辑图）。 */
export const DELEGATE_FORBIDDEN_TOOLS = [...WORKER_FORBIDDEN_TOOLS, 'work_graph'] as const

/** DAG worker 保底核心工具（节点白名单配置时仍可用，确保能读材、记笔记、查工作树、通信与交付）。 */
export const DAG_WORKER_CORE_TOOLS = [
  'agent_list',
  'send_message',
  'deliver_work',
  'respond_task',
  'work_graph',
  'worktree_list',
  'plan_read',
  'plan_update',
  'history_read',
  'source_read',
] as const

const MAIN_FORBIDDEN_TOOLS = new Set<string>(['deliver_work', 'respond_task'])
const FORBIDDEN_SET = new Set<string>(DAG_WORKER_FORBIDDEN_TOOLS)
const DELEGATE_FORBIDDEN_SET = new Set<string>(DELEGATE_FORBIDDEN_TOOLS)
const CORE_SET = new Set<string>(DAG_WORKER_CORE_TOOLS)

export type AgentProfile = {
  readonly kind: AgentProfileKind
  readonly enableBackground: boolean
  readonly enableGoal: boolean
  readonly workNode?: WorkNode | undefined
  readonly canInvokeExternal: boolean
  readonly toolVisible: (name: string, context: { readonly isAgentTool: boolean; readonly isKnowledgeTool: boolean; readonly isNoteTool: boolean }) => boolean
}

export function resolveAgentProfile(input: {
  readonly identity: AgentIdentity | undefined
  readonly workNode: WorkNode | undefined
  readonly consulting: boolean
  readonly roleTools?: readonly string[] | undefined
  readonly originRoleTools?: readonly string[] | undefined
}): AgentProfile {
  const { identity, workNode, consulting, roleTools, originRoleTools } = input

  if (consulting) {
    return {
      kind: 'consultation',
      enableBackground: false,
      enableGoal: false,
      canInvokeExternal: false,
      toolVisible: (name, ctx) => {
        if (name === 'source_read') return true
        if (ctx.isKnowledgeTool) return name !== 'knowledge_update'
        return CONSULTATION_TOOL_NAMES.includes(name)
          && (originRoleTools === undefined || originRoleTools.includes(name))
      },
    }
  }

  if (identity !== undefined && workNode !== undefined) {
    const nodeTools = workNode.instantiateSpec.tools
    return {
      kind: 'dag-worker',
      enableBackground: false,
      enableGoal: false,
      workNode,
      canInvokeExternal: true,
      toolVisible: (name, ctx) => {
        if (FORBIDDEN_SET.has(name)) return false
        if (ctx.isNoteTool) return true
        if (CORE_SET.has(name)) return true
        if (nodeTools.length > 0) {
          return nodeTools.includes(name) && (roleTools === undefined || roleTools.includes(name))
        }
        // tools 为空数组时继承常规 worker 默认工具集（除禁注册项与全局知识写入外按角色规则放行）
        if (ctx.isKnowledgeTool) return name !== 'knowledge_update'
        if (ctx.isAgentTool) return true
        return roleTools === undefined || roleTools.includes(name)
      },
    }
  }

  const isDelegate = identity !== undefined
    && identity.collaborationId !== undefined
    && identity.createdBy !== undefined

  if (isDelegate) {
    return {
      kind: 'delegate',
      enableBackground: false,
      enableGoal: false,
      canInvokeExternal: true,
      toolVisible: (name, ctx) => {
        if (DELEGATE_FORBIDDEN_SET.has(name)) return false
        if (ctx.isNoteTool || name === 'source_read') return true
        if (name === 'plan_read' || name === 'plan_update') return true
        if (ctx.isKnowledgeTool) return name !== 'knowledge_update'
        if (roleTools === undefined || roleTools.includes(name)) return true
        return ctx.isAgentTool
      },
    }
  }

  return {
    kind: 'main',
    enableBackground: true,
    enableGoal: true,
    canInvokeExternal: true,
    toolVisible: (name, ctx) => {
      if (MAIN_FORBIDDEN_TOOLS.has(name)) return false
      if (ctx.isNoteTool || name === 'source_read') return true
      if (name === 'plan_read' || name === 'plan_update') return true
      if (ctx.isKnowledgeTool) return true
      if (roleTools === undefined || roleTools.includes(name)) return true
      if ((name === 'background_stop' || name === 'background_wait') && roleTools.includes('exec')) return true
      return ctx.isAgentTool
    },
  }
}
