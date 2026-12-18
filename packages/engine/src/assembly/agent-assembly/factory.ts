import type { CollabMember } from '@magic/protocol'
import {
  WORKER_CORE_TOOLS,
  resolveAgentProfile as resolveCoreAgentProfile,
  type AgentProfile,
  type AgentProfileKind,
  type ToolAccessPolicy,
  type ToolDefinition,
  type ToolVisibilityContext,
} from '@magic/agent-core'

export { WORKER_CORE_TOOLS }
export type { AgentProfile, AgentProfileKind, ToolVisibilityContext }

export const COORDINATOR_ONLY_TOOL_NAMES: readonly string[] = ['agent', 'background']
export const WORKER_FORBIDDEN_TOOLS: readonly string[] = [...COORDINATOR_ONLY_TOOL_NAMES]

export const READONLY_WORKER_TOOL_NAMES: readonly string[] = [
  'read',
  'grep',
  'glob',
  'ls',
  'history_read',
  'plan',
  'skill',
  'worktree',
  'web_fetch',
  'web_search',
  'board',
]

const COORDINATOR_ONLY_SET = new Set(COORDINATOR_ONLY_TOOL_NAMES)
const READONLY_SET = new Set(READONLY_WORKER_TOOL_NAMES)

export function defaultToolAccessOf(name: string): ToolAccessPolicy {
  return {
    ...(COORDINATOR_ONLY_SET.has(name) ? { coordinatorOnly: true } : {}),
    ...(READONLY_SET.has(name) ? { readonlyWorker: true } : {}),
  }
}

export function resolveAgentProfile(input: {
  readonly member?: CollabMember | undefined
  readonly roleTools?: readonly string[] | undefined
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
}): AgentProfile {
  const base = resolveCoreAgentProfile(input)
  if (input.tools !== undefined) return base
  return {
    ...base,
    toolVisible: (name, context) =>
      base.toolVisible(name, {
        ...context,
        access: context.access ?? defaultToolAccessOf(name),
      }),
  }
}
