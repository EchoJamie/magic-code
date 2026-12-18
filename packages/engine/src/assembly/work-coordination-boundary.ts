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
  return createCoreCollaborationBoundary({
    records: input.records,
    session: input.session,
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.accessOf === undefined ? {} : { accessOf: input.accessOf }),
    ...(input.ownNoteCall === undefined ? {} : { ownNoteCall: input.ownNoteCall }),
    ...(input.toolExtension === undefined ? {} : { toolExtension: input.toolExtension }),
    ...(input.model === undefined ? {} : { model: input.model }),
    changed: input.changed,
    now: input.now,
  })
}
