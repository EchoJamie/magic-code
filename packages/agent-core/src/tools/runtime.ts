import type { EntryReference, OutputDelta, PermissionContext, RecordId, ToolCall } from '@magic/protocol'
import type { BlobStore, EventSink, EventStamper, PermissionGate } from '../ports.ts'
import type { ToolDefinition, ToolRunResult } from './registry.ts'

export type ToolInvokeOptions = {
  readonly entry?: EntryReference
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
  readonly skipGate?: boolean
  readonly targetPath?: string
  readonly context?: Readonly<Record<string, unknown>>
  readonly afterExecute?: (outcome: ToolRunResult) => ToolRunResult | Promise<ToolRunResult>
  readonly release?: () => void | Promise<void>
}

export type ToolRuntimeExtension = {
  readonly prepare?: (ctx: ToolExecutionHookContext) => PreparedToolCall | undefined | Promise<PreparedToolCall | undefined>
  readonly permissionContext?: () => PermissionContext
  readonly formatRefusal?: (call: ToolCall, context: PermissionContext) => string | undefined
}

export type ToolRuntimeOptions = {
  readonly beginExecution?: ((call: ToolCall) => () => void) | undefined
  readonly gate?: PermissionGate | undefined
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly blobs: BlobStore
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
  readonly extension?: ToolRuntimeExtension | undefined
}
