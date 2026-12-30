import type { OutputDelta, PermissionContext, RecordId, ToolCall, ToolResult } from '@magic/protocol'
import type { AgentHookPointMap } from '../hooks/agent-points.ts'
import type { HookContext } from '../hooks/types.ts'
import type { ToolRuntime } from '../ports.ts'
import { createYieldGraceWaiter, safeNotifyYielded, safePending, type YieldGraceWaiter } from '../yield-wait.ts'
import { toContent } from './blobs.ts'
import { toolCallEvent, toolOutputDeltaEvent, toolResultEvent } from './events.ts'
import {
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_INVALID_ARGS,
  OUTPUT_REJECTED,
  crashedOutput,
  detachedToolOutput,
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

function isAbortedRejection(meta: unknown): boolean {
  return (meta as { readonly aborted?: boolean } | undefined)?.aborted === true
}

async function runCleanup(fn: (() => void | Promise<void>) | undefined): Promise<void> {
  if (fn === undefined) return
  try {
    await fn()
  } catch {
    // 清理异常必须隔离，避免中断后续 LIFO 释放。
  }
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
    let beforeCtx: HookContext<AgentHookPointMap['beforeToolCall']['input'], AgentHookPointMap['beforeToolCall']['result']> | undefined
    let afterCtx: HookContext<AgentHookPointMap['afterToolCall']['input'], AgentHookPointMap['afterToolCall']['result']> | undefined
    try {
      prepared = await options.extension?.prepare?.({ call, definition, callRef, opts })
      const nextCall = prepared?.call ?? call
      const asked: ToolCall = {
        ...nextCall,
        external: definition.external,
        ...(definition.via === undefined ? {} : { via: definition.via }),
      }
      onPrepared(asked, prepared)
      // 在进入 beforeToolCall 链前冻结执行参数副本，防止钩子篡改已通过预校验与权限裁决的参数。
      const execArgs = structuredClone(asked.args)

      const permCtx = contextOf()
      if (options.hooks?.has('beforeToolCall')) {
        const hookPromise = options.hooks.run('beforeToolCall', {
          ...(opts.entry?.sessionId === undefined ? {} : { sessionId: opts.entry.sessionId }),
          ...(opts.origin === undefined ? {} : { origin: opts.origin }),
          ...(opts.originId === undefined ? {} : { originId: opts.originId }),
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
          input: {
            call: asked,
            definition,
            callRef,
            ...(prepared?.targetPath === undefined ? {} : { targetPath: prepared.targetPath }),
            ownNote: prepared?.ownNote === true,
            permissionContext: permCtx,
          },
          result: undefined,
        })
        const raced = await raceAbort(hookPromise, opts.signal)
        if (raced === ABORTED) {
          // 钩子若未响应中止信号，仍要在其落定后补跑清理，避免资源泄漏。
          void hookPromise.then((ctx) => ctx.runFinallies(), () => {})
          return refused(OUTPUT_CANCELED_BEFORE_RUN)
        }
        beforeCtx = raced
      } else {
        if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
        options.sink.emit(
          options.stamper.stamp('tool.decision', {
            call: callRef,
            decision: 'approve',
            decider: 'auto',
            elapsedMs: 0,
          }),
        )
      }

      if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
      if (beforeCtx?.status === 'rejected') {
        if (beforeCtx.rejection?.tier === 'builtin' && isAbortedRejection(beforeCtx.rejection.meta)) {
          return refused(OUTPUT_CANCELED_BEFORE_RUN)
        }
        return {
          ok: false,
          output: beforeCtx.rejection?.reason ?? OUTPUT_REJECTED,
          notExecuted: true,
        }
      }
      if (beforeCtx?.status === 'handled') {
        if (beforeCtx.result === undefined) {
          return { ok: false, output: OUTPUT_REJECTED, notExecuted: true }
        }
        return { ok: beforeCtx.result.ok, output: beforeCtx.result.output }
      }

      let rawOutcome: ToolRunResult
      const canDetach =
        definition.backgroundable?.detachOnInsert === true &&
        prepared?.release === undefined &&
        options.asyncToolBackground !== undefined &&
        options.insertWake !== undefined
      if (!canDetach) {
        try {
          if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
          rawOutcome = await definition.run(execArgs, {
            ...(opts.entry === undefined ? {} : { entry: opts.entry }),
            signal: opts.signal,
            onOutput,
            ...(prepared?.context === undefined ? {} : { extensions: prepared.context }),
          })
        } catch (error) {
          rawOutcome = refused(crashedOutput(reasonOf(error)))
        }
      } else {
        if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
        const now = options.now ?? Date.now
        const startedAt = now()
        const taskController = new AbortController()
        let detached = false
        let adopting = false
        const onTurnAbort = (): void => {
          if (!detached && !adopting) taskController.abort()
        }
        opts.signal?.addEventListener('abort', onTurnAbort, { once: true })
        const guardedOnOutput = (delta: OutputDelta): void => {
          if (detached) return
          onOutput(delta)
        }
        const runPromise: Promise<ToolRunResult> = (async () => {
          try {
            return await definition.run(execArgs, {
              ...(opts.entry === undefined ? {} : { entry: opts.entry }),
              signal: taskController.signal,
              onOutput: guardedOnOutput,
              ...(prepared?.context === undefined ? {} : { extensions: prepared.context }),
            })
          } catch (error) {
            return refused(crashedOutput(reasonOf(error)))
          }
        })()
        const taskDone = runPromise.then((outcome) => ({ kind: 'finished' as const, outcome }))
        let yieldAttempted = false
        let yieldWaiter: YieldGraceWaiter | undefined
        const isTurnAborted = (): boolean => opts.signal?.aborted === true
        try {
          for (;;) {
            if (yieldAttempted || isTurnAborted()) {
              rawOutcome = await runPromise
              break
            }
            const activeWaiter = yieldWaiter ?? (yieldWaiter = createYieldGraceWaiter({
              trigger: options.insertWake!,
              startedAt,
              now,
              graceMsOverride: options.yieldGraceMs ?? definition.backgroundable?.graceMs,
            }))
            const next = await Promise.race([
              taskDone,
              activeWaiter.promise,
            ])
            if (next.kind === 'finished') {
              rawOutcome = next.outcome
              break
            }
            activeWaiter.dispose()
            yieldWaiter = undefined
            if (isTurnAborted()) {
              rawOutcome = await runPromise
              break
            }
            if (!safePending(options.insertWake!)) continue
            let label = definition.spec.name
            if (definition.backgroundable?.describe !== undefined) {
              try {
                const described = definition.backgroundable.describe(execArgs)
                if (typeof described === 'string' && described.trim() !== '') label = described
              } catch {
                label = definition.spec.name
              }
            }
            let adopted: { readonly ok: true; readonly id: string; readonly outputPath: string } | { readonly ok: false; readonly reason: string }
            adopting = true
            try {
              adopted = await options.asyncToolBackground!.adoptToolTask({
                tool: definition.spec.name,
                label,
                startedAt,
                promise: runPromise.then((res) => ({ ok: res.ok, output: res.output })),
                cancel: () => taskController.abort(),
              })
            } catch (error) {
              adopted = { ok: false, reason: reasonOf(error) }
            }
            if (!adopted.ok) {
              adopting = false
              if (isTurnAborted()) taskController.abort()
              yieldAttempted = true
              continue
            }
            detached = true
            adopting = false
            opts.signal?.removeEventListener('abort', onTurnAbort)
            safeNotifyYielded(options.insertWake!)
            // 绝不写入 ToolRunResult.background，避免 assertEntryShape 拒绝非 BackgroundWait/BackgroundFinish 载荷。
            rawOutcome = {
              ok: true,
              output: detachedToolOutput(definition.spec.name, adopted.id, adopted.outputPath),
            }
            break
          }
        } finally {
          adopting = false
          yieldWaiter?.dispose()
          opts.signal?.removeEventListener('abort', onTurnAbort)
        }
      }

      if (options.hooks?.has('afterToolCall')) {
        afterCtx = await options.hooks.run('afterToolCall', {
          ...(opts.entry?.sessionId === undefined ? {} : { sessionId: opts.entry.sessionId }),
          ...(opts.origin === undefined ? {} : { origin: opts.origin }),
          ...(opts.originId === undefined ? {} : { originId: opts.originId }),
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
          input: {
            call: asked,
            definition,
            callRef,
            ...(prepared?.targetPath === undefined ? {} : { targetPath: prepared.targetPath }),
            ownNote: prepared?.ownNote === true,
          },
          result: rawOutcome,
        })
        return afterCtx.result
      }
      return rawOutcome
    } finally {
      await runCleanup(() => afterCtx?.runFinallies())
      await runCleanup(() => beforeCtx?.runFinallies())
      await runCleanup(() => prepared?.release?.())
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
      const readCoverage = definition?.access?.readCoverage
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
      options.sink.emit(
        toolResultEvent(options.stamper, callRef, outcome.ok, content, outcome.cwd, outcome.notExecuted),
      )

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
        ...(outcome.editPatch === undefined ? {} : { editPatch: outcome.editPatch }),
        ...(outcome.halt === true ? { halt: true as const } : {}),
        ...(outcome.background === undefined ? {} : { background: outcome.background }),
        ...(outcome.cwd === undefined ? {} : { cwd: outcome.cwd }),
        ...(outcome.notExecuted === true ? { notExecuted: true as const } : {}),
        ...(call.id === '' ? {} : { call: call.id }),
      }
    },
  }
}
