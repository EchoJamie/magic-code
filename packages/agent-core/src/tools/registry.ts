import type {
  BackgroundFinish,
  BackgroundWait,
  EntryReference,
  ExternalToolRef,
  OutputDelta,
  PlanNote,
  ToolCall,
  ToolSpec,
  UsedSkill,
} from '@magic/protocol'

/** 协作准入与只读覆盖元数据（独立于并发执行标记 `spec.readOnly`）。 */
export type ToolAccessPolicy = {
  readonly coordinatorOnly?: boolean
  readonly readonlyWorker?: boolean
  readonly admitWorker?: (call: ToolCall) => string | undefined
  readonly readCoverage?: 'exact' | 'subtree'
}

/** 通用工具执行上下文；业务扩展上下文由扩展钩子通过 `extensions` 注入。 */
export type ToolRunContext = {
  readonly entry?: EntryReference
  readonly signal: AbortSignal | undefined
  readonly onOutput: ((delta: OutputDelta) => void) | undefined
  readonly extensions?: Readonly<Record<string, unknown>>
}

export type ToolRunResult = {
  readonly editPatch?: string
  readonly ok: boolean
  readonly output: string
  readonly cwd?: string
  readonly skill?: UsedSkill
  readonly plan?: PlanNote | null
  readonly halt?: true
  readonly background?: BackgroundWait | BackgroundFinish
  readonly notExecuted?: true
}

export type ToolBackgroundablePolicy = {
  readonly detachOnInsert: true
  readonly graceMs?: number
  readonly describe?: (args: Readonly<Record<string, unknown>>) => string
}

export type ToolDefinition = {
  readonly spec: ToolSpec
  readonly access?: ToolAccessPolicy
  readonly backgroundable?: ToolBackgroundablePolicy
  readonly unavailable?: string
  readonly prepare: (args: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
  readonly run: (
    args: Readonly<Record<string, unknown>>,
    ctx: ToolRunContext,
  ) => ToolRunResult | Promise<ToolRunResult>
  readonly external?: ExternalToolRef
  readonly via?: string
}

export function defineTool<A extends Readonly<Record<string, unknown>>>(
  definition: Omit<ToolDefinition, 'prepare' | 'run'> & {
    readonly prepare: (args: Readonly<Record<string, unknown>>) => A
    readonly run: (args: A, ctx: ToolRunContext) => ToolRunResult | Promise<ToolRunResult>
  },
): ToolDefinition {
  return Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(definition),
    run: {
      value: (args: Readonly<Record<string, unknown>>, ctx: ToolRunContext) => definition.run(args as A, ctx),
      enumerable: true,
      configurable: false,
      writable: false,
    },
  }) as ToolDefinition
}

export type ToolRegistry = {
  readonly definitions: readonly ToolSpec[]
  get(name: string): ToolDefinition | undefined
}

export function createRegistry(definitions: readonly ToolDefinition[]): ToolRegistry {
  const table = new Map<string, ToolDefinition>()

  for (const definition of definitions) {
    const { name } = definition.spec

    if (name.trim() === '') {
      throw new Error('工具定义缺少名称——name 须为非空字符串')
    }
    if (table.has(name)) {
      throw new Error(`工具重名：「${name}」——注册不覆盖，重名即拒`)
    }

    table.set(name, definition)
  }

  return {
    definitions: [...table.values()]
      .filter((definition) => definition.unavailable === undefined)
      .map((definition) => definition.spec),
    get: (name) => table.get(name),
  }
}
