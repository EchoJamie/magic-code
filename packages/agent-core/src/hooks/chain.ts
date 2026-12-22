import type { TurnOrigin, UserInput } from '@magic/protocol'
import {
  BuiltinHookViolationError,
  type HookContext,
  type HookDiagnostic,
  type HookHandle,
  type HookPointSpec,
  type HookRegistration,
  type HookRegistry,
  type HookRegistryOptions,
  type HookRunInit,
  type HookTier,
} from './types.ts'

type StoredHook = {
  readonly reg: HookRegistration<unknown, unknown>
  readonly seq: number
  active: boolean
  unregister(): void
}

type InternalRegistry = {
  readonly strict: boolean
  readonly onDiagnostic: ((diagnostic: HookDiagnostic) => void) | undefined
  readonly now: () => number
  snapshot(point: string): readonly StoredHook[]
}

const REGISTRY_INTERNALS = new WeakMap<HookRegistry, InternalRegistry>()

const FAIL_CLOSED_REASON = '内置安全或准入钩子执行异常，已保守拒绝执行'

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function defaultStrict(): boolean {
  return typeof process !== 'undefined' && process.env['NODE_ENV'] === 'test'
}

function tierRank(tier: HookTier): number {
  return tier === 'builtin' ? 0 : 1
}

function compareHooks(a: StoredHook, b: StoredHook): number {
  const tierDiff = tierRank(a.reg.tier) - tierRank(b.reg.tier)
  if (tierDiff !== 0) return tierDiff
  const orderDiff = (a.reg.order ?? 0) - (b.reg.order ?? 0)
  if (orderDiff !== 0) return orderDiff
  return a.seq - b.seq
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : String(error)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 递归克隆并冻结常见值（含环引用保护），避免扩展钩子通过引用篡改调用方状态。 */
export function deepFreezeClone<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value as object)) return seen.get(value as object) as T
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as unknown as T
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0) as unknown as T
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    const copyBytes = new Uint8Array(view.byteLength)
    copyBytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    if (view instanceof DataView) {
      return new DataView(copyBytes.buffer) as unknown as T
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(view)) {
      return Buffer.from(copyBytes.buffer) as unknown as T
    }
    const Ctor = view.constructor as new (buffer: ArrayBuffer) => ArrayBufferView
    return new Ctor(copyBytes.buffer) as unknown as T
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>()
    seen.set(value, copy)
    for (const [k, v] of value.entries()) {
      copy.set(deepFreezeClone(k, seen), deepFreezeClone(v, seen))
    }
    return copy as unknown as T
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>()
    seen.set(value, copy)
    for (const item of value.values()) {
      copy.add(deepFreezeClone(item, seen))
    }
    return copy as unknown as T
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (let i = 0; i < value.length; i += 1) {
      copy.push(deepFreezeClone(value[i], seen))
    }
    return Object.freeze(copy) as unknown as T
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    seen.set(value, copy)
    for (const key of Object.keys(value)) {
      copy[key] = deepFreezeClone(value[key], seen)
    }
    return Object.freeze(copy) as T
  }
  return value
}

/**
 * 解析本轮执行来源：显式 origin 优先；无输入视为协作唤醒；后台变更或内核 notice 归为 background。
 */
export function resolveTurnOrigin(input: UserInput | undefined): TurnOrigin {
  if (input === undefined) return 'collaboration'
  if (input.origin !== undefined) return input.origin
  return input.background !== undefined || input.notice === true ? 'background' : 'user'
}

export function createHookRegistry(options?: HookRegistryOptions): HookRegistry {
  const buckets = new Map<string, StoredHook[]>()
  let nextSeq = 0

  const snapshot = (point: string): readonly StoredHook[] => {
    const list = buckets.get(point)
    if (!list || list.length === 0) return []
    return [...list].sort(compareHooks)
  }

  const registry: HookRegistry = {
    register<TInput = unknown, TResult = unknown>(
      point: string,
      reg: HookRegistration<TInput, TResult>,
    ): HookHandle {
      let bucket = buckets.get(point)
      if (!bucket) {
        bucket = []
        buckets.set(point, bucket)
      }
      if (bucket.some((entry) => entry.active && entry.reg.id === reg.id)) {
        throw new Error(`钩子重复注册：[${point}] 已存在活跃 id "${reg.id}"`)
      }

      const entry: StoredHook = {
        reg: reg as HookRegistration<unknown, unknown>,
        seq: nextSeq++,
        active: true,
        unregister() {
          if (!entry.active) return
          entry.active = false
          const current = buckets.get(point)
          if (!current) return
          const index = current.indexOf(entry)
          if (index >= 0) current.splice(index, 1)
          if (current.length === 0) buckets.delete(point)
        },
      }
      bucket.push(entry)

      return {
        id: reg.id,
        point,
        unregister: () => entry.unregister(),
      }
    },

    has(point: string): boolean {
      const bucket = buckets.get(point)
      return bucket !== undefined && bucket.length > 0
    },

    list(point: string): readonly HookRegistration<unknown, unknown>[] {
      return snapshot(point).map((entry) => entry.reg)
    },
  }

  REGISTRY_INTERNALS.set(registry, {
    strict: options?.strict ?? defaultStrict(),
    onDiagnostic: options?.onDiagnostic,
    now: options?.now ?? defaultNow,
    snapshot,
  })

  return registry
}

type ValidatedOutcome<TResult> =
  | {
      readonly ok: true
      readonly action: 'continue'
      readonly hasResult: boolean
      readonly result: TResult | undefined
      readonly note: string | undefined
      readonly unregister: boolean
    }
  | {
      readonly ok: true
      readonly action: 'stop'
      readonly status: 'rejected' | 'handled'
      readonly reason: string
      readonly hasResult: boolean
      readonly result: TResult | undefined
      readonly hasMeta: boolean
      readonly meta: unknown
      readonly note: string | undefined
      readonly unregister: boolean
    }
  | {
      readonly ok: false
      readonly reason: string
    }

function validateOutcome<TInput, TResult>(
  spec: HookPointSpec<TInput, TResult>,
  raw: unknown,
  tier: HookTier,
  currentResult: TResult,
): ValidatedOutcome<TResult> {
  const isPureConsumer = !spec.allowStop && !spec.allowResult

  if (isPureConsumer) {
    if (raw === undefined) {
      return {
        ok: true,
        action: 'continue',
        hasResult: false,
        result: undefined,
        note: undefined,
        unregister: false,
      }
    }
    if (!isPlainObject(raw)) {
      return { ok: false, reason: '纯消费型钩子只能返回 undefined 或普通对象 { action: "continue" }' }
    }
    if (raw['action'] !== 'continue') {
      return { ok: false, reason: '纯消费型钩子的 action 必须为 "continue"' }
    }
    if (raw['result'] !== undefined) {
      return { ok: false, reason: '纯消费型钩子不允许返回 result' }
    }
    if (raw['note'] !== undefined && typeof raw['note'] !== 'string') {
      return { ok: false, reason: 'note 必须是字符串' }
    }
    if (raw['unregister'] !== undefined && raw['unregister'] !== true) {
      return { ok: false, reason: 'unregister 仅允许为 true' }
    }
    return {
      ok: true,
      action: 'continue',
      hasResult: false,
      result: undefined,
      note: raw['note'] as string | undefined,
      unregister: raw['unregister'] === true,
    }
  }

  if (!isPlainObject(raw)) {
    return { ok: false, reason: '门禁或变换型钩子必须返回非空普通对象' }
  }

  const action = raw['action']
  if (action !== 'continue' && action !== 'stop') {
    return { ok: false, reason: 'action 必须为 "continue" 或 "stop"' }
  }
  if (raw['note'] !== undefined && typeof raw['note'] !== 'string') {
    return { ok: false, reason: 'note 必须是字符串' }
  }
  if (raw['unregister'] !== undefined && raw['unregister'] !== true) {
    return { ok: false, reason: 'unregister 仅允许为 true' }
  }

  const hasResult = raw['result'] !== undefined
  let nextResult: TResult | undefined
  if (hasResult) {
    if (!spec.allowResult) {
      return { ok: false, reason: '当前钩子点不允许修改 result' }
    }
    if (spec.validateResult !== undefined) {
      const checked = spec.validateResult(raw['result'], tier, currentResult)
      if (!checked.ok) return { ok: false, reason: checked.reason }
      nextResult = checked.value
    } else {
      nextResult = raw['result'] as TResult
    }
  }

  const note = raw['note'] as string | undefined
  const unregister = raw['unregister'] === true

  if (action === 'continue') {
    return { ok: true, action: 'continue', hasResult, result: nextResult, note, unregister }
  }

  if (!spec.allowStop) {
    return { ok: false, reason: '当前钩子点不允许 stop' }
  }
  const status = raw['status']
  if (status !== 'rejected' && status !== 'handled') {
    return { ok: false, reason: 'stop 必须指定 status 为 "rejected" 或 "handled"' }
  }
  if (status === 'rejected') {
    if (typeof raw['reason'] !== 'string' || raw['reason'].trim() === '') {
      return { ok: false, reason: 'rejected 状态必须提供非空 string reason' }
    }
  } else {
    if (raw['reason'] !== undefined && typeof raw['reason'] !== 'string') {
      return { ok: false, reason: 'reason 必须是字符串' }
    }
    if (spec.requireResultOnHandled === true && !hasResult) {
      return { ok: false, reason: 'handled 状态必须提供合法 result' }
    }
  }

  // meta 仅对 builtin 钩子开放，避免 extension 伪造内核控制语义。
  const hasMeta = tier === 'builtin' && raw['meta'] !== undefined
  return {
    ok: true,
    action: 'stop',
    status,
    reason: (raw['reason'] as string | undefined) ?? '',
    hasResult,
    result: nextResult,
    hasMeta,
    meta: hasMeta ? raw['meta'] : undefined,
    note,
    unregister,
  }
}

type RegisteredCleanup = {
  readonly fn: () => void | Promise<void>
  readonly hookId: string
  readonly tier: HookTier
}

type ContextRunner<TInput, TResult> = {
  readonly ctx: HookContext<TInput, TResult>
  setActiveHook(hook: { readonly id: string; readonly tier: HookTier } | undefined): void
}

function createContextRunner<TInput, TResult>(
  spec: HookPointSpec<TInput, TResult>,
  init: HookRunInit<TInput, TResult>,
  internal: InternalRegistry,
): ContextRunner<TInput, TResult> {
  const cleanups: RegisteredCleanup[] = []
  let activeHook: { readonly id: string; readonly tier: HookTier } | undefined

  const emitFinallyError = (entry: RegisteredCleanup, reason: string, error?: unknown): void => {
    internal.onDiagnostic?.({
      level: 'error',
      code: 'hook.finally.error',
      point: spec.name,
      hookId: entry.hookId,
      tier: entry.tier,
      reason,
      ...(error === undefined ? {} : { error }),
    })
  }

  const ctx: HookContext<TInput, TResult> = {
    point: spec.name,
    ...(init.sessionId === undefined ? {} : { sessionId: init.sessionId }),
    ...(init.origin === undefined ? {} : { origin: init.origin }),
    ...(init.originId === undefined ? {} : { originId: init.originId }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
    ...(init.env === undefined ? {} : { env: init.env }),
    input: init.input,
    status: 'running',
    result: init.result as TResult,
    notes: [],
    trace: [],
    onFinally(cleanup) {
      cleanups.push({
        fn: cleanup,
        hookId: activeHook?.id ?? 'caller',
        tier: activeHook?.tier ?? 'builtin',
      })
    },
    async runFinallies() {
      const pending = cleanups.splice(0, cleanups.length).reverse()
      for (const entry of pending) {
        try {
          await entry.fn()
        } catch (error) {
          emitFinallyError(entry, errorMessageOf(error), error)
        }
      }
    },
    runFinalliesSync() {
      const pending = cleanups.splice(0, cleanups.length).reverse()
      for (const entry of pending) {
        try {
          const outcome = entry.fn()
          if (isThenable(outcome)) {
            emitFinallyError(entry, '同步链清理函数不允许返回 Promise')
          }
        } catch (error) {
          emitFinallyError(entry, errorMessageOf(error), error)
        }
      }
    },
  }

  return {
    ctx,
    setActiveHook(hook) {
      activeHook = hook
    },
  }
}

function resolveInternal(registry: HookRegistry): InternalRegistry {
  const existing = REGISTRY_INTERNALS.get(registry)
  if (existing !== undefined) return existing
  return {
    strict: defaultStrict(),
    onDiagnostic: undefined,
    now: defaultNow,
    snapshot: (point) =>
      registry.list(point).map((reg, seq) => ({
        reg,
        seq,
        active: true,
        unregister() {
          // 非 createHookRegistry 构造的兜底注册表无逐项句柄，跳过卸载。
        },
      })),
  }
}

function applyOutcome<TInput, TResult>(
  ctx: HookContext<TInput, TResult>,
  entry: StoredHook,
  validated: Exclude<ValidatedOutcome<TResult>, { readonly ok: false }>,
  elapsedMs: number,
): boolean {
  if (validated.hasResult) {
    ctx.result = validated.result as TResult
  }
  if (validated.note !== undefined) {
    ctx.notes.push(validated.note)
  }
  if (validated.unregister) {
    entry.unregister()
  }
  if (validated.action === 'stop') {
    ctx.status = validated.status
    if (validated.status === 'rejected') {
      ctx.rejection = validated.hasMeta
        ? { reason: validated.reason, by: entry.reg.id, tier: entry.reg.tier, meta: validated.meta }
        : { reason: validated.reason, by: entry.reg.id, tier: entry.reg.tier }
    }
    ctx.trace.push({
      hookId: entry.reg.id,
      tier: entry.reg.tier,
      outcome: validated.status,
      elapsedMs,
      ...(validated.reason === '' ? {} : { reason: validated.reason }),
    })
    return true
  }
  ctx.trace.push({
    hookId: entry.reg.id,
    tier: entry.reg.tier,
    outcome: 'continue',
    elapsedMs,
  })
  return false
}

function handleFailure<TInput, TResult>(
  spec: HookPointSpec<TInput, TResult>,
  ctx: HookContext<TInput, TResult>,
  entry: StoredHook,
  kind: 'error' | 'invalid',
  reason: string,
  elapsedMs: number,
  internal: InternalRegistry,
  error?: unknown,
): boolean {
  const { reg } = entry
  if (reg.tier === 'extension') {
    ctx.trace.push({
      hookId: reg.id,
      tier: reg.tier,
      outcome: kind === 'error' ? 'skipped-error' : 'skipped-invalid',
      elapsedMs,
      reason,
    })
    internal.onDiagnostic?.({
      level: 'warn',
      code: kind === 'error' ? 'hook.extension.error' : 'hook.extension.invalid',
      point: spec.name,
      hookId: reg.id,
      tier: reg.tier,
      reason,
      ...(error === undefined ? {} : { error }),
    })
    return false
  }

  if (internal.strict) {
    throw new BuiltinHookViolationError(spec.name, reg.id, reason, error)
  }

  internal.onDiagnostic?.({
    level: 'error',
    code: 'hook.builtin.violation',
    point: spec.name,
    hookId: reg.id,
    tier: reg.tier,
    reason,
    ...(error === undefined ? {} : { error }),
  })

  if (spec.allowStop) {
    ctx.status = 'rejected'
    ctx.rejection = { reason: FAIL_CLOSED_REASON, by: reg.id, tier: reg.tier }
    ctx.trace.push({
      hookId: reg.id,
      tier: reg.tier,
      outcome: 'rejected',
      elapsedMs,
      reason: FAIL_CLOSED_REASON,
    })
    return true
  }

  ctx.trace.push({
    hookId: reg.id,
    tier: reg.tier,
    outcome: kind === 'error' ? 'skipped-error' : 'skipped-invalid',
    elapsedMs,
    reason,
  })
  return false
}

function finalizeOutcome<TInput, TResult>(
  spec: HookPointSpec<TInput, TResult>,
  ctx: HookContext<TInput, TResult>,
  entry: StoredHook,
  raw: unknown,
  elapsedMs: number,
  internal: InternalRegistry,
): boolean {
  const validated = validateOutcome(spec, raw, entry.reg.tier, ctx.result)
  if (!validated.ok) {
    return handleFailure(spec, ctx, entry, 'invalid', validated.reason, elapsedMs, internal)
  }
  return applyOutcome(ctx, entry, validated, elapsedMs)
}

export async function runHookChain<TInput, TResult>(
  registry: HookRegistry,
  spec: HookPointSpec<TInput, TResult>,
  init: HookRunInit<TInput, TResult>,
): Promise<HookContext<TInput, TResult>> {
  const internal = resolveInternal(registry)
  const runner = createContextRunner(spec, init, internal)
  const { ctx } = runner
  // 启动时定格有序快照，避免执行期注册/卸载破坏遍历确定性。
  const snapshot = internal.snapshot(spec.name)

  try {
    for (const entry of snapshot) {
      const start = internal.now()
      let raw: unknown
      let threw = false
      let caughtError: unknown

      const isExtension = entry.reg.tier === 'extension'
      const savedInput = ctx.input
      const savedResult = ctx.result
      const savedTrace = ctx.trace
      const savedNotes = ctx.notes
      const savedStatus = ctx.status
      const savedRejection = ctx.rejection
      runner.setActiveHook({ id: entry.reg.id, tier: entry.reg.tier })
      try {
        if (isExtension) {
          const mutableCtx = ctx as {
            input: TInput
            result: TResult
            trace: HookContext<TInput, TResult>['trace']
            notes: string[]
          }
          if (spec.sanitizeInputForExtension !== undefined) {
            mutableCtx.input = spec.sanitizeInputForExtension(savedInput)
          }
          mutableCtx.result = deepFreezeClone(savedResult)
          mutableCtx.trace = deepFreezeClone(savedTrace) as HookContext<TInput, TResult>['trace']
          mutableCtx.notes = deepFreezeClone(savedNotes) as string[]
        }
        raw = await entry.reg.run(ctx as HookContext<unknown, unknown>)
      } catch (error) {
        threw = true
        caughtError = error
      } finally {
        if (isExtension) {
          const mutableCtx = ctx as {
            input: TInput
            result: TResult
            trace: HookContext<TInput, TResult>['trace']
            notes: string[]
            status: HookContext<TInput, TResult>['status']
            rejection?: HookContext<TInput, TResult>['rejection']
          }
          mutableCtx.input = savedInput
          mutableCtx.result = savedResult
          mutableCtx.trace = savedTrace
          mutableCtx.notes = savedNotes
          mutableCtx.status = savedStatus
          if (savedRejection === undefined) {
            delete mutableCtx.rejection
          } else {
            mutableCtx.rejection = savedRejection
          }
        }
        runner.setActiveHook(undefined)
        if (entry.reg.once === true) entry.unregister()
      }

      const elapsedMs = Math.max(0, internal.now() - start)
      const stopped = threw
        ? handleFailure(
            spec,
            ctx,
            entry,
            'error',
            errorMessageOf(caughtError),
            elapsedMs,
            internal,
            caughtError,
          )
        : finalizeOutcome(spec, ctx, entry, raw, elapsedMs, internal)

      if (stopped) return ctx
    }

    ctx.status = 'completed'
    return ctx
  } catch (error) {
    // 严格模式抛出时调用方无法拿到 ctx，必须在此兜底执行已注册的清理。
    await ctx.runFinallies()
    throw error
  }
}

export function runHookChainSync<TInput, TResult>(
  registry: HookRegistry,
  spec: HookPointSpec<TInput, TResult>,
  init: HookRunInit<TInput, TResult>,
): HookContext<TInput, TResult> {
  const internal = resolveInternal(registry)
  const runner = createContextRunner(spec, init, internal)
  const { ctx } = runner
  const snapshot = internal.snapshot(spec.name)

  try {
    for (const entry of snapshot) {
      const start = internal.now()
      let raw: unknown
      let threw = false
      let caughtError: unknown

      const isExtension = entry.reg.tier === 'extension'
      const savedInput = ctx.input
      const savedResult = ctx.result
      const savedTrace = ctx.trace
      const savedNotes = ctx.notes
      const savedStatus = ctx.status
      const savedRejection = ctx.rejection
      runner.setActiveHook({ id: entry.reg.id, tier: entry.reg.tier })
      try {
        if (isExtension) {
          const mutableCtx = ctx as {
            input: TInput
            result: TResult
            trace: HookContext<TInput, TResult>['trace']
            notes: string[]
          }
          if (spec.sanitizeInputForExtension !== undefined) {
            mutableCtx.input = spec.sanitizeInputForExtension(savedInput)
          }
          mutableCtx.result = deepFreezeClone(savedResult)
          mutableCtx.trace = deepFreezeClone(savedTrace) as HookContext<TInput, TResult>['trace']
          mutableCtx.notes = deepFreezeClone(savedNotes) as string[]
        }
        raw = entry.reg.run(ctx as HookContext<unknown, unknown>)
      } catch (error) {
        threw = true
        caughtError = error
      } finally {
        if (isExtension) {
          const mutableCtx = ctx as {
            input: TInput
            result: TResult
            trace: HookContext<TInput, TResult>['trace']
            notes: string[]
            status: HookContext<TInput, TResult>['status']
            rejection?: HookContext<TInput, TResult>['rejection']
          }
          mutableCtx.input = savedInput
          mutableCtx.result = savedResult
          mutableCtx.trace = savedTrace
          mutableCtx.notes = savedNotes
          mutableCtx.status = savedStatus
          if (savedRejection === undefined) {
            delete mutableCtx.rejection
          } else {
            mutableCtx.rejection = savedRejection
          }
        }
        runner.setActiveHook(undefined)
        if (entry.reg.once === true) entry.unregister()
      }

      const elapsedMs = Math.max(0, internal.now() - start)
      const stopped = threw
        ? handleFailure(
            spec,
            ctx,
            entry,
            'error',
            errorMessageOf(caughtError),
            elapsedMs,
            internal,
            caughtError,
          )
        : isThenable(raw)
          ? handleFailure(
              spec,
              ctx,
              entry,
              'invalid',
              '同步链不允许返回 Promise',
              elapsedMs,
              internal,
            )
          : finalizeOutcome(spec, ctx, entry, raw, elapsedMs, internal)

      if (stopped) return ctx
    }

    ctx.status = 'completed'
    return ctx
  } catch (error) {
    ctx.runFinalliesSync()
    throw error
  }
}
