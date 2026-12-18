import type {
  AgentModelConfig,
  CollabMember,
  SessionId,
  Timestamp,
  ToolCall,
} from '@magic/protocol'
import {
  createCollaborationBoundary as createCoreCollaborationBoundary,
  type CollaborationBoundaryHandle,
  type CollaborationRecords,
  type ToolAccessPolicy,
  type ToolDefinition,
} from '@magic/agent-core'
import { defaultToolAccessOf } from './agent-assembly/factory.ts'

export type { CollaborationBoundaryHandle }

export function createCollaborationBoundary(input: {
  readonly records: CollaborationRecords
  readonly session: SessionId
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
  readonly accessOf?: ((name: string) => ToolAccessPolicy | undefined) | undefined
  readonly ownNoteCall?: ((call: ToolCall) => boolean) | undefined
  readonly toolExtension?: ((call: ToolCall, member: CollabMember) => string | undefined) | undefined
  readonly model?: (() => AgentModelConfig | undefined) | undefined
  readonly changed: () => void
  readonly now: () => Timestamp
}): CollaborationBoundaryHandle {
  const lookupAccess = (name: string): ToolAccessPolicy | undefined => {
    const direct = input.accessOf?.(name)
    if (direct !== undefined) return direct
    const defs = typeof input.tools === 'function' ? input.tools() : input.tools
    const found = defs?.find((def) => def.spec.name === name)?.access
    if (found !== undefined) return found
    return input.tools === undefined ? defaultToolAccessOf(name) : undefined
  }

  return createCoreCollaborationBoundary({
    records: input.records,
    session: input.session,
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    accessOf: lookupAccess,
    ...(input.ownNoteCall === undefined ? {} : { ownNoteCall: input.ownNoteCall }),
    toolExtension: (call, member) => {
      const custom = input.toolExtension?.(call, member)
      if (custom !== undefined) return custom
      if (member.name !== 'coordinator' && call.name === 'worktree') {
        const action = typeof call.args?.['action'] === 'string' ? call.args['action'].trim() : undefined
        if (action !== 'list') {
          return `扁平两层协作约束：worker 仅允许 worktree(action: "list")，不允许「worktree(${action ?? '未指定'})」`
        }
      }
      return undefined
    },
    ...(input.model === undefined ? {} : { model: input.model }),
    changed: input.changed,
    now: input.now,
  })
}
