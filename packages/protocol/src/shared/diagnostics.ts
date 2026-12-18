/** 诊断运行设置；与数据路径、模型配置相互独立。 */
export const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]
export type Diagnostics = { readonly debugMode: boolean; readonly logLevel: LogLevel }
export type DiagnosticsChange = Partial<Diagnostics>

export function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.includes(value as LogLevel)
}

export function diagnosticsOf(config: DiagnosticsChange): Diagnostics {
  return { debugMode: config.debugMode ?? false, logLevel: config.logLevel ?? 'info' }
}

export function validDiagnosticsChange(value: unknown): value is DiagnosticsChange {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return (
    (v.debugMode !== undefined || v.logLevel !== undefined) &&
    (v.debugMode === undefined || typeof v.debugMode === 'boolean') &&
    (v.logLevel === undefined || isLogLevel(v.logLevel))
  )
}

/** Parse diagnostic CLI flags before applying or forwarding them. */
export function parseDiagnosticsArgs(argv: readonly string[]): DiagnosticsChange | undefined {
  let debugMode: boolean | undefined
  let logLevel: Diagnostics['logLevel'] | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--debug' || arg === '--no-debug') {
      const value = arg === '--debug'
      if (debugMode !== undefined && debugMode !== value) throw new Error('--debug 与 --no-debug 不能同时使用')
      debugMode = value
    } else if (arg === '--log-level') {
      const value = argv[++i]
      if (!isLogLevel(value)) throw new Error('--log-level 须指定 error / warn / info / debug / trace')
      if (logLevel !== undefined && logLevel !== value) throw new Error('--log-level 不能指定不同等级')
      logLevel = value
    }
  }
  return debugMode === undefined && logLevel === undefined
    ? undefined
    : {
        ...(debugMode === undefined ? {} : { debugMode }),
        ...(logLevel === undefined ? {} : { logLevel }),
      }
}
