import type { OutputDelta, PermissionContext, RecordId, ToolCall, ToolResult } from '@magic/protocol'
import type { ToolRuntime } from '../ports.ts'
import { toContent } from './blobs.ts'
import { toolCallEvent, toolOutputDeltaEvent, toolResultEvent } from './events.ts'
import {
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_INVALID_ARGS,
  OUTPUT_REJECTED,
  crashedOutput,
  unknownToolOutput,
} from './messages.ts'
import { createRegistry } from './registry.ts'
import type { ToolDefinition, ToolRegistry, ToolRunResult } from './registry.ts'
import type { PreparedToolCall, ToolInvokeOptions, ToolRuntimeOptions } from './runtime.ts'
import { reasonOf, refused } from './toolkit.ts'

const ABORTED = Symbol('aborted')

const DEFAULT_PERMISSION_CONTEXT: PermissionContext = {
  roots: [],
  declaredRoots: [],
  defaultRoot: '/',
}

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

export function createToolRuntime(options: ToolRuntimeOptions): ToolRuntime {
  const sourceOf = (): readonly ToolDefinition[] =>
    typeof options.tools === 'function' ? options.tools() : (options.tools ?? [])
  const registryOf = (): ToolRegistry => createRegistry(sourceOf())

  registryOf()

  const contextOf = (): PermissionContext => options.extension?.permissionContext?.() ?? DEFAULT_PERMISSION_CONTEXT

  const readPathOf = (call: ToolCall, prepared?: PreparedToolCall): string | undefined => {
    if (prepared?.targetPath !== undefined) return prepared.targetPath
    const path = call.args['path']
    return typeof path === 'string' ? path : undefined
  }

  const execute = async (
    call: ToolCall,
    definition: ToolDefinition,
    opts: ToolInvokeOptions,
    onOutput: (delta: OutputDelta) => void,
    prepared?: PreparedToolCall,
  ): Promise<ToolRunResult> => {
    let finish: (() => void) | undefined
    try {
      if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
      finish = options.beginExecution?.(call)
      let outcome = await definition.run(call.args, {
        ...(opts.entry === undefined ? {} : { entry: opts.entry }),
        signal: opts.signal,
        onOutput,
        ...(prepared?.context === undefined ? {} : { extensions: prepared.context }),
      })
      if (prepared?.afterExecute !== undefined) {
        outcome = await prepared.afterExecute(outcome)
      }
      return outcome
    } catch (error) {
      return refused(crashedOutput(reasonOf(error)))
    } finally {
      try {
        await prepared?.release?.()
      } finally {
        finish?.()
      }
    }
  }

  const settle = async (
    call: ToolCall,
    definition: ToolDefinition | undefined,
    callRef: RecordId,
    opts: ToolInvokeOptions,
    onOutput: (delta: OutputDelta) => void,
    onPrepared: (nextCall: ToolCall, prepared: PreparedToolCall | undefined) => void,
  ): Promise<ToolRunResult> => {
    if (opts.signal?.aborted === true) return refused(OUTPUT_CANCELED_BEFORE_RUN)
    if (definition === undefined) return refused(unknownToolOutput(call.name))
    if (call.invalid === true || typeof call.args !== 'object' || call.args === null || Array.isArray(call.args)) {
      return refused(OUTPUT_INVALID_ARGS)
    }
    try {
      call = { ...call, args: definition.prepare(call.args) }
    } catch (error) {
      return refused(reasonOf(error))
    }
    if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)

    let prepared: PreparedToolCall | undefined
    try {
      prepared = await options.extension?.prepare?.({ call, definition, callRef, opts })
      const nextCall = prepared?.call ?? call
      const asked: ToolCall = {
        ...nextCall,
        external: definition.external,
        ...(definition.via === undefined ? {} : { via: definition.via }),
      }
      onPrepared(asked, prepared)

      const permCtx = contextOf()
      let decision: 'approve' | 'reject' | typeof ABORTED
      if (prepared?.skipGate === true) {
        decision = 'approve'
      } else if (options.gate === undefined) {
        options.sink.emit(
          options.stamper.stamp('tool.decision', {
            call: callRef,
            decision: 'approve',
            decider: 'auto',
            elapsedMs: 0,
          }),
        )
        decision = 'approve'
      } else {
        decision = await raceAbort(options.gate.decide(asked, permCtx, callRef, opts.signal), opts.signal)
      }

      if (decision === ABORTED) {
        await prepared?.release?.()
        return refused(OUTPUT_CANCELED_BEFORE_RUN)
      }
      if (decision === 'reject') {
        await prepared?.release?.()
        const customRefusal = options.extension?.formatRefusal?.(asked, permCtx)
        return refused(customRefusal ?? OUTPUT_REJECTED)
      }

      return execute(asked, definition, opts, onOutput, prepared)
    } catch (error) {
      await prepared?.release?.()
      throw error
    }
  }

  return {
    definitions: () => registryOf().definitions,

    validate(call: ToolCall): string | undefined {
      const definition = registryOf().get(call.name)
      if (definition === undefined) return unknownToolOutput(call.name)
      if (call.invalid === true || typeof call.args !== 'object' || call.args === null || Array.isArray(call.args)) {
        return OUTPUT_INVALID_ARGS
      }
      try {
        definition.prepare(structuredClone(call.args))
        return undefined
      } catch (error) {
        return reasonOf(error)
      }
    },

    async invoke(call: ToolCall, opts: ToolInvokeOptions): Promise<ToolResult> {
      const callEvent = toolCallEvent(options.stamper, call)
      options.sink.emit(callEvent)
      const callRef = callEvent.id

      const onOutput = (delta: OutputDelta): void => {
        options.sink.emit(toolOutputDeltaEvent(options.stamper, callRef, delta))
        opts.onOutput?.(delta)
      }

      const registry = registryOf()
      const definition = registry.get(call.name)
      let outcome: ToolRunResult
      let activeCall = call
      let prepared: PreparedToolCall | undefined
      try {
        activeCall = { ...call, args: structuredClone(call.args) }
        outcome = await settle(activeCall, definition, callRef, opts, onOutput, (nextCall, prep) => {
          activeCall = nextCall
          prepared = prep
        })
      } catch (error) {
        outcome = refused(crashedOutput(reasonOf(error)))
      }

      const content = await toContent(outcome.output, options.blobs)
      options.sink.emit(toolResultEvent(options.stamper, callRef, outcome.ok, content, outcome.cwd))

      const readCoverage = definition?.access?.readCoverage
      const readPath = outcome.ok && readCoverage !== undefined ? readPathOf(activeCall, prepared) : undefined
      const read = readPath === undefined || readCoverage === undefined ? undefined : { path: readPath, covers: readCoverage }

      return {
        ok: outcome.ok,
        output: outcome.output,
        callRef,
        content,
        ...(read === undefined ? {} : { read }),
        ...(outcome.skill === undefined ? {} : { skill: outcome.skill }),
        ...(outcome.plan === undefined ? {} : { plan: outcome.plan }),
        ...(outcome.halt === true ? { halt: true as const } : {}),
        ...(outcome.background === undefined ? {} : { background: outcome.background }),
        ...(outcome.cwd === undefined ? {} : { cwd: outcome.cwd }),
        ...(call.id === '' ? {} : { call: call.id }),
      }
    },
  }
}
