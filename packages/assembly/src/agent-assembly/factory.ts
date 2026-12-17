import {
  COORDINATOR_ONLY_TOOL_NAMES,
  READONLY_WORKER_TOOL_NAMES,
  type CollabMember,
} from '@magic/contracts'

export type AgentProfileKind = 'coordinator' | 'worker' | 'readonly-worker'

export type AgentProfile = {
  readonly kind: AgentProfileKind
  readonly enableBackground: boolean
  readonly enableGoal: boolean
  readonly canInvokeExternal: boolean
  readonly toolVisible: (name: string, context: { readonly isAgentTool: boolean; readonly isNoteTool: boolean }) => boolean
}

export const WORKER_FORBIDDEN_TOOLS: readonly string[] = [...COORDINATOR_ONLY_TOOL_NAMES]

export const WORKER_CORE_TOOLS: readonly string[] = ['board', 'plan', 'history_read']

const ALL_WORKER_SAFE_DEFAULTS = new Set([
  'exec',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'ls',
  'skill',
  'worktree_list',
  'web_fetch',
  'web_search',
  ...WORKER_CORE_TOOLS,
])

export function resolveAgentProfile(input: {
  readonly member?: CollabMember | undefined
  readonly roleTools?: readonly string[] | undefined
}): AgentProfile {
  const isWorker = input.member !== undefined && input.member.name !== 'coordinator'
  if (!isWorker) {
    return {
      kind: 'coordinator',
      enableBackground: true,
      enableGoal: true,
      canInvokeExternal: true,
      toolVisible: (name, context) => {
        if (context.isNoteTool) return true
        if (input.roleTools === undefined || input.roleTools.length === 0) return true
        return input.roleTools.includes(name)
      },
    }
  }

  if (input.member.readonly) {
    const allowedReadonly = new Set(
      input.roleTools !== undefined && input.roleTools.length > 0
        ? READONLY_WORKER_TOOL_NAMES.filter(n => n === 'board' || n === 'history_read' || n === 'plan' || input.roleTools!.includes(n))
        : READONLY_WORKER_TOOL_NAMES,
    )
    return {
      kind: 'readonly-worker',
      enableBackground: false,
      enableGoal: false,
      canInvokeExternal: false,
      toolVisible: (name, context) => {
        if (context.isNoteTool) return true
        if (WORKER_FORBIDDEN_TOOLS.includes(name)) return false
        return allowedReadonly.has(name)
      },
    }
  }

  const allowedRoleTools = input.roleTools === undefined || input.roleTools.length === 0
    ? undefined
    : new Set([...input.roleTools, ...WORKER_CORE_TOOLS])

  return {
    kind: 'worker',
    enableBackground: false,
    enableGoal: false,
    canInvokeExternal: allowedRoleTools === undefined ? true : [...allowedRoleTools].some(n => n.startsWith('mcp__')),
    toolVisible: (name, context) => {
      if (context.isNoteTool) return true
      if (WORKER_FORBIDDEN_TOOLS.includes(name)) return false
      if (allowedRoleTools !== undefined) return allowedRoleTools.has(name)
      if (context.isAgentTool) return name === 'board'
      return ALL_WORKER_SAFE_DEFAULTS.has(name) || name.startsWith('mcp__')
    },
  }
}
