import type { OutputDelta, PermissionContext, RefusalKind } from '@magic/protocol'
import {
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  createAgentHooks,
  createToolRuntime,
  type AgentHookRegistry,
  type BlobStore,
  type ToolDefinition,
  type ToolRuntime,
  type ToolRuntimeExtension,
} from '@magic/agent-core'
import {
  makeFauxPermissionGate,
  makeFauxRecords,
  makeFauxSink,
  makeTestStamper,
  type FauxDecider,
  type FauxPermissionGate,
  type FauxRecords,
  type FauxSink,
  type TestStamper,
} from '../support/faux/index.ts'

export const ROOT = '/work/proj'
export const SESSION = 's1'

export type ToolDepsOptions = {
  readonly decider?: FauxDecider | 'manual'
  readonly noGate?: boolean
  readonly hooks?: AgentHookRegistry
  readonly tools?: readonly ToolDefinition[]
  readonly blobs?: BlobStore
  readonly refusal?: RefusalKind
  readonly extension?: ToolRuntimeExtension
  readonly permissionContext?: PermissionContext
}

export type ToolDeps = {
  readonly stamper: TestStamper
  readonly gate: FauxPermissionGate
  readonly hooks: AgentHookRegistry
  readonly sink: FauxSink
  readonly records: FauxRecords
  readonly runtime: ToolRuntime
}

export function makeToolDeps(options: ToolDepsOptions = {}): ToolDeps {
  const stamper = makeTestStamper({ session: SESSION })
  const gate =
    options.decider === 'manual'
      ? makeFauxPermissionGate()
      : makeFauxPermissionGate({
          ...(options.refusal === undefined ? {} : { refusal: options.refusal }),
          ...(options.refusal === undefined ? { auto: options.decider ?? 'approve' } : {}),
        })
  const sink = makeFauxSink()
  const records = makeFauxRecords()
  const hooks = options.hooks ?? createAgentHooks()
  const ctx: PermissionContext = options.permissionContext ?? {
    roots: [ROOT],
    declaredRoots: [ROOT],
    defaultRoot: ROOT,
  }

  const extension: ToolRuntimeExtension = {
    permissionContext: () => ctx,
    ...options.extension,
  }

  if (!options.noGate) {
    hooks.register('beforeToolCall', {
      id: 'test.permission-gate',
      tier: 'builtin',
      order: PERMISSION_GATE_HOOK_ORDER,
      async run(hookCtx) {
        const decision = await gate.decide(
          hookCtx.input.call,
          hookCtx.input.permissionContext,
          hookCtx.input.callRef,
          hookCtx.signal,
        )
        if (decision === 'reject') {
          const customRefusal = extension.formatRefusal?.(hookCtx.input.call, hookCtx.input.permissionContext)
          return { action: 'stop', status: 'rejected', reason: customRefusal ?? OUTPUT_REJECTED }
        }
        return { action: 'continue' }
      },
    })
  }

  const runtime = createToolRuntime({
    hooks,
    sink,
    stamper,
    blobs: options.blobs ?? records.blobs,
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    extension,
  })

  return { stamper, gate, hooks, sink, records, runtime }
}

export async function waitFor<T>(probe: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const found = probe()
    if (found !== undefined) return found
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(`等不到：${what}`)
}

export function collector(): {
  readonly deltas: readonly OutputDelta[]
  readonly push: (delta: OutputDelta) => void
} {
  const deltas: OutputDelta[] = []
  return {
    get deltas(): readonly OutputDelta[] {
      return deltas
    },
    push: (d) => deltas.push(d),
  }
}
