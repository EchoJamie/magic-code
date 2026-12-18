import { MCP_TOOL_PREFIX, type CollabMember } from '@magic/protocol'
import type { ToolAccessPolicy, ToolDefinition } from '../tools/registry.ts'

export type AgentProfileKind = 'coordinator' | 'worker' | 'readonly-worker'

export type ToolVisibilityContext = {
  readonly isAgentTool: boolean
  readonly isNoteTool: boolean
  readonly access?: ToolAccessPolicy | undefined
  readonly external?: boolean | undefined
}

export type AgentProfile = {
  readonly kind: AgentProfileKind
  readonly enableBackground: boolean
  readonly enableGoal: boolean
  readonly canInvokeExternal: boolean
  readonly toolVisible: (name: string, context: ToolVisibilityContext) => boolean
}

export const WORKER_CORE_TOOLS: readonly string[] = ['board', 'plan', 'history_read']

export function resolveAgentProfile(input: {
  readonly member?: CollabMember | undefined
  readonly roleTools?: readonly string[] | undefined
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
}): AgentProfile {
  const resolveMap = (): ReadonlyMap<string, ToolDefinition> => {
    const list = typeof input.tools === 'function' ? input.tools() : (input.tools ?? [])
    return new Map(list.map((def) => [def.spec.name, def]))
  }

  const isWorker = input.member !== undefined && input.member.name !== 'coordinator'
  if (!isWorker) {
    return {
      kind: 'coordinator',
      enableBackground: true,
      enableGoal: true,
      canInvokeExternal: true,
      toolVisible: (name, context) => {
        if (context.isNoteTool) return true
        if (input.roleTools === undefined) return true
        return input.roleTools.includes(name)
      },
    }
  }

  if (input.member.readonly) {
    const roleSet = input.roleTools === undefined ? undefined : new Set(input.roleTools)
    return {
      kind: 'readonly-worker',
      enableBackground: false,
      enableGoal: false,
      canInvokeExternal: false,
      toolVisible: (name, context) => {
        if (context.isNoteTool) return true
        const def = resolveMap().get(name)
        const access = context.access ?? def?.access
        const isExternal = context.external ?? (def?.external !== undefined || name.startsWith(MCP_TOOL_PREFIX))
        if (isExternal || access?.coordinatorOnly === true || access?.readonlyWorker !== true) return false
        if (roleSet === undefined) return true
        return WORKER_CORE_TOOLS.includes(name) || roleSet.has(name)
      },
    }
  }

  const allowedRoleTools =
    input.roleTools === undefined ? undefined : new Set([...input.roleTools, ...WORKER_CORE_TOOLS])

  return {
    kind: 'worker',
    enableBackground: false,
    enableGoal: false,
    canInvokeExternal:
      allowedRoleTools === undefined
        ? true
        : [...allowedRoleTools].some((n) => n.startsWith(MCP_TOOL_PREFIX) || resolveMap().get(n)?.external !== undefined),
    toolVisible: (name, context) => {
      if (context.isNoteTool) return true
      const def = resolveMap().get(name)
      const access = context.access ?? def?.access
      const isExternal = context.external ?? (def?.external !== undefined || name.startsWith(MCP_TOOL_PREFIX))
      if (access?.coordinatorOnly === true) return false
      if (allowedRoleTools !== undefined) {
        return allowedRoleTools.has(name)
      }
      if (context.isAgentTool && access === undefined) return false
      return isExternal || access !== undefined || !context.isAgentTool
    },
  }
}
