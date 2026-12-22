import type { SessionId, TurnOrigin } from '@magic/protocol'

export type HookTier = 'builtin' | 'extension'

export type HookTraceOutcome =
  | 'continue'
  | 'rejected'
  | 'handled'
  | 'skipped-error'
  | 'skipped-invalid'

export type HookTraceEntry = {
  readonly hookId: string
  readonly tier: HookTier
  readonly outcome: HookTraceOutcome
  readonly elapsedMs: number
  readonly reason?: string
}

export type HookRejection = {
  readonly reason: string
  readonly by: string
  readonly tier: HookTier
  readonly meta?: unknown
}

export type HookStatus = 'running' | 'rejected' | 'handled' | 'completed'

export type HookContext<TInput = unknown, TResult = unknown> = {
  readonly point: string
  readonly sessionId?: SessionId
  readonly origin?: TurnOrigin
  readonly originId?: string
  readonly signal?: AbortSignal
  readonly env?: Readonly<Record<string, string>>
  readonly input: TInput
  status: HookStatus
  result: TResult
  rejection?: HookRejection
  readonly notes: string[]
  readonly trace: HookTraceEntry[]
  onFinally(cleanup: () => void | Promise<void>): void
  runFinallies(): Promise<void>
  runFinalliesSync(): void
}

export type HookOutcome<TResult = unknown> =
  | {
      readonly action: 'continue'
      readonly result?: TResult
      readonly note?: string
      readonly unregister?: true
    }
  | {
      readonly action: 'stop'
      readonly status: 'rejected' | 'handled'
      readonly reason?: string
      readonly result?: TResult
      readonly meta?: unknown
      readonly unregister?: true
    }

export type HookValidationResult<TResult> =
  | { readonly ok: true; readonly value: TResult }
  | { readonly ok: false; readonly reason: string }

export type HookPointSpec<TInput = unknown, TResult = unknown> = {
  readonly name: string
  readonly allowStop: boolean
  readonly allowResult: boolean
  readonly requireResultOnHandled?: boolean
  readonly sanitizeInputForExtension?: (input: TInput) => TInput
  readonly validateResult?: (
    value: unknown,
    tier: HookTier,
    current: TResult,
  ) => HookValidationResult<TResult>
  // 类型锚点在编译期保留 TInput 关联，运行时不存在该属性。
  readonly __inputType?: TInput
}

export type HookRegistration<TInput = unknown, TResult = unknown> = {
  readonly id: string
  readonly tier: HookTier
  readonly order?: number
  readonly once?: true
  readonly run: (
    ctx: HookContext<TInput, TResult>,
  ) => HookOutcome<TResult> | void | Promise<HookOutcome<TResult> | void>
}

export type HookHandle = {
  readonly id: string
  readonly point: string
  unregister(): void
}

export type HookDiagnosticCode =
  | 'hook.extension.error'
  | 'hook.extension.invalid'
  | 'hook.builtin.violation'
  | 'hook.finally.error'

export type HookDiagnostic = {
  readonly level: 'warn' | 'error'
  readonly code: HookDiagnosticCode
  readonly point: string
  readonly hookId: string
  readonly tier: HookTier
  readonly reason: string
  readonly error?: unknown
}

export class BuiltinHookViolationError extends Error {
  readonly point: string
  readonly hookId: string
  readonly reason: string

  constructor(point: string, hookId: string, reason: string, cause?: unknown) {
    super(
      `内置钩子违反契约 [${point}:${hookId}]：${reason}`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'BuiltinHookViolationError'
    this.point = point
    this.hookId = hookId
    this.reason = reason
  }
}

export type HookRegistryOptions = {
  readonly strict?: boolean
  readonly onDiagnostic?: (diagnostic: HookDiagnostic) => void
  readonly now?: () => number
}

export type HookRunInit<TInput, TResult> = {
  readonly input: TInput
  readonly sessionId?: SessionId
  readonly origin?: TurnOrigin
  readonly originId?: string
  readonly signal?: AbortSignal
  readonly env?: Readonly<Record<string, string>>
} & (undefined extends TResult
  ? { readonly result?: TResult }
  : { readonly result: TResult })

export interface HookRegistry {
  register<TInput = unknown, TResult = unknown>(
    point: string,
    reg: HookRegistration<TInput, TResult>,
  ): HookHandle
  has(point: string): boolean
  list(point: string): readonly HookRegistration<unknown, unknown>[]
}
