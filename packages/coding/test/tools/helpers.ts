import { resolve } from 'node:path'
import type { OutputDelta, RefusalKind, SudoPlan } from '@magic/protocol'
import {
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  createAgentHooks,
  createToolRuntime,
  type AgentHookRegistry,
  type BlobStore,
  type PermissionGate,
  type ToolDefinition,
  type ToolRuntime,
  type ToolRuntimeExtension,
} from '@magic/agent-core'
import {
  createCodingToolExtension,
  defineToolsetV1,
  type BackgroundRuns,
  type SudoAuth,
  type WorkspaceService,
} from '@magic/coding'
import {
  makeFauxPermissionGate,
  makeFauxRecords,
  makeFauxSandbox,
  makeFauxSink,
  makeTestStamper,
  type FauxDecider,
  type FauxExecScript,
  type FauxPermissionGate,
  type FauxRecords,
  type FauxSandbox,
  type FauxSink,
  type TestStamper,
} from '../support/faux/index.ts'

export const ROOT = '/work/proj'
export const SESSION = 's1'

export type ToolDepsOptions = {
  readonly exec?: FauxExecScript
  readonly decider?: FauxDecider | 'manual'
  readonly tools?: readonly ToolDefinition[]
  readonly blobs?: BlobStore
  readonly sandbox?: FauxSandbox
  readonly background?: BackgroundRuns
  readonly trashAvailable?: boolean
  readonly refusal?: RefusalKind
  readonly sudo?: SudoPlan
  readonly sudoAuth?: SudoAuth
}

export type ToolDeps = {
  readonly stamper: TestStamper
  readonly sandbox: FauxSandbox
  readonly gate: FauxPermissionGate
  readonly sink: FauxSink
  readonly records: FauxRecords
  readonly workspace: WorkspaceService
  readonly runtime: ToolRuntime
}

const ABORTED = Symbol('aborted')

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof ABORTED> {
  if (signal === undefined) return promise
  if (signal.aborted) return ABORTED
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export function makeGateHooks(gate: PermissionGate, extension?: ToolRuntimeExtension): AgentHookRegistry {
  const hooks = createAgentHooks()
  hooks.register('beforeToolCall', {
    id: 'test.permission-gate',
    tier: 'builtin',
    order: PERMISSION_GATE_HOOK_ORDER,
    async run(ctx) {
      const isAborted = (): boolean => ctx.signal?.aborted === true
      if (isAborted()) {
        return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN }
      }
      const decision = await raceAbort(
        gate.decide(ctx.input.call, ctx.input.permissionContext, ctx.input.callRef, ctx.signal),
        ctx.signal,
      )
      if (decision === ABORTED || isAborted()) {
        return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN }
      }
      if (decision === 'reject') {
        return {
          action: 'stop',
          status: 'rejected',
          reason: extension?.formatRefusal?.(ctx.input.call, ctx.input.permissionContext) ?? OUTPUT_REJECTED,
        }
      }
      return { action: 'continue' }
    },
  })
  return hooks
}

export function makeToolDeps(options: ToolDepsOptions = {}): ToolDeps {
  const stamper = makeTestStamper({ session: SESSION })
  const sandbox =
    options.sandbox ??
    makeFauxSandbox({
      sessionCwd: ROOT,
      ...(options.exec === undefined ? {} : { exec: options.exec }),
    })
  const gate =
    options.decider === 'manual'
      ? makeFauxPermissionGate()
      : makeFauxPermissionGate({
          ...(options.refusal === undefined ? {} : { refusal: options.refusal }),
          ...(options.sudo === undefined ? {} : { sudo: options.sudo }),
          ...(options.refusal === undefined ? { auto: options.decider ?? 'approve' } : {}),
        })
  const sink = makeFauxSink()
  const records = makeFauxRecords()
  const workspace: WorkspaceService = {
    roots: () => [ROOT],
    declaredRoots: () => [ROOT],
    defaultRoot: () => ROOT,
    resolve(path) {
      const absolute = resolve(ROOT, path)
      return { absolute, ...(absolute === ROOT || absolute.startsWith(`${ROOT}/`) ? { root: ROOT } : {}) }
    },
  }

  const extension = createCodingToolExtension({
    sandbox,
    workspace,
    gate,
    ...(options.background === undefined ? {} : { background: options.background }),
    trashAvailable: options.trashAvailable ?? false,
    ...(options.sudoAuth === undefined ? {} : { sudoAuth: options.sudoAuth }),
  })

  const runtime = createToolRuntime({
    hooks: makeGateHooks(gate, extension),
    sink,
    stamper,
    blobs: options.blobs ?? records.blobs,
    tools: [...defineToolsetV1(), ...(options.tools ?? [])],
    extension,
  })

  return { stamper, sandbox, gate, sink, records, workspace, runtime }
}

export function execCall(
  command: string,
  id = 'call_1',
): { id: string; name: 'exec'; args: Record<string, unknown> } {
  return { id, name: 'exec', args: { command, description: '测试命令' } }
}

export function execCallWith(
  args: Record<string, unknown>,
  id = 'call_1',
): { id: string; name: 'exec'; args: Record<string, unknown> } {
  return { id, name: 'exec', args: { description: '测试命令', ...args } }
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
