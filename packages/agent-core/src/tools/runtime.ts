import type { EntryReference, OutputDelta, PermissionContext, RecordId, ToolCall, TurnOrigin } from '@magic/protocol'
import type { AgentHookRegistry } from '../hooks/agent-points.ts'
import type { AsyncToolBackgroundHost, BlobStore, EventSink, EventStamper, WaitYieldTrigger } from '../ports.ts'
import type { ToolDefinition } from './registry.ts'

export type ToolInvokeOptions = {
  readonly entry?: EntryReference
  readonly origin?: TurnOrigin
  readonly originId?: string
  readonly signal?: AbortSignal
  readonly onOutput?: (delta: OutputDelta) => void
}

export type ToolExecutionHookContext = {
  readonly call: ToolCall
  readonly definition: ToolDefinition
  readonly callRef: RecordId
  readonly opts: ToolInvokeOptions
}

export type PreparedToolCall = {
  readonly call?: ToolCall
  readonly targetPath?: string
  readonly ownNote?: boolean
  readonly context?: Readonly<Record<string, unknown>>
  readonly release?: () => void | Promise<void>
}

export type ToolRuntimeExtension = {
  readonly prepare?: (ctx: ToolExecutionHookContext) => PreparedToolCall | undefined | Promise<PreparedToolCall | undefined>
  readonly permissionContext?: () => PermissionContext
  readonly formatRefusal?: (call: ToolCall, context: PermissionContext) => string | undefined
}

export type ToolRuntimeOptions = {
  readonly hooks?: AgentHookRegistry | undefined
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly blobs: BlobStore
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
  readonly extension?: ToolRuntimeExtension | undefined
  readonly insertWake?: WaitYieldTrigger | undefined
  readonly asyncToolBackground?: AsyncToolBackgroundHost | undefined
  readonly yieldGraceMs?: number | undefined
  readonly now?: (() => number) | undefined
}
