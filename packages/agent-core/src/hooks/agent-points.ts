import type {
  PermissionContext,
  RecordId,
  SessionId,
  ToolCall,
  TurnEndReason,
  TurnId,
  UserInput,
} from '@magic/protocol'
import type { ToolDefinition, ToolRunResult } from '../tools/registry.ts'
import { createHookRegistry, deepFreezeClone, isPlainObject, runHookChain, runHookChainSync } from './chain.ts'
import type {
  HookContext,
  HookHandle,
  HookPointSpec,
  HookRegistration,
  HookRegistry,
  HookRegistryOptions,
  HookRunInit,
  HookTier,
} from './types.ts'

export const PERMISSION_GATE_HOOK_ORDER = -1000
export const BUSINESS_ALLOWED_HOOK_ORDER = -500
export const MECHANISM_WAIT_HOOK_ORDER = -500
export const RULES_PREFLIGHT_HOOK_ORDER = -300
export const COORDINATION_TOOL_HOOK_ORDER = -100
export const CROSS_TREE_HINT_HOOK_ORDER = -100

const DENY_EXTENSION_TOOL_HOOK = (): never => {
  throw new Error('扩展钩子不允许直接调用工具定义方法')
}

function sanitizeToolDefinitionForExtension(definition: ToolDefinition): ToolDefinition {
  const view: Record<string, unknown> = {
    spec: deepFreezeClone(definition.spec),
    ...(definition.access === undefined ? {} : { access: deepFreezeClone(definition.access) }),
    ...(definition.unavailable === undefined ? {} : { unavailable: definition.unavailable }),
    ...(definition.external === undefined ? {} : { external: deepFreezeClone(definition.external) }),
    ...(definition.via === undefined ? {} : { via: definition.via }),
  }
  Object.defineProperties(view, {
    prepare: { value: DENY_EXTENSION_TOOL_HOOK, enumerable: true, writable: false, configurable: false },
    run: { value: DENY_EXTENSION_TOOL_HOOK, enumerable: true, writable: false, configurable: false },
  })
  return Object.freeze(view) as ToolDefinition
}

export type ToolCallOverride = {
  readonly ok: boolean
  readonly output: string
}

export type AgentHookPointMap = {
  readonly beforeInput: {
    readonly input: {
      readonly input: UserInput | undefined
    }
    readonly result: undefined
  }
  readonly afterUserEntry: {
    readonly input: {
      readonly entry: RecordId
      readonly input: UserInput
      readonly committedText: string
      readonly committedRefs?: readonly string[]
    }
    readonly result: undefined
  }
  readonly beforeIdle: {
    readonly input: {
      readonly session: SessionId
    }
    readonly result: UserInput | undefined
  }
  readonly onSessionClose: {
    readonly input: {
      readonly session: SessionId
    }
    readonly result: undefined
  }
  readonly beforeModelCall: {
    readonly input: {
      readonly session: SessionId
      readonly staticSystem: string
    }
    readonly result: readonly string[]
  }
  readonly beforeToolBatch: {
    readonly input: {
      readonly calls: readonly ToolCall[]
      readonly validCalls: readonly ToolCall[]
    }
    readonly result: undefined
  }
  readonly beforeToolCall: {
    readonly input: {
      readonly call: ToolCall
      readonly definition: ToolDefinition
      readonly callRef: RecordId
      readonly targetPath?: string
      readonly ownNote: boolean
      readonly permissionContext: PermissionContext
    }
    readonly result: ToolCallOverride | undefined
  }
  readonly afterToolCall: {
    readonly input: {
      readonly call: ToolCall
      readonly definition: ToolDefinition
      readonly callRef: RecordId
      readonly targetPath?: string
      readonly ownNote: boolean
    }
    readonly result: ToolRunResult
  }
  readonly afterTurn: {
    readonly input: {
      readonly turn: TurnId
      readonly reason: TurnEndReason
      readonly continues: boolean
    }
    readonly result: undefined
  }
}

export type AgentHookPointName = keyof AgentHookPointMap

export const AGENT_HOOK_SPECS: {
  readonly [K in AgentHookPointName]: HookPointSpec<
    AgentHookPointMap[K]['input'],
    AgentHookPointMap[K]['result']
  >
} = {
  beforeInput: {
    name: 'beforeInput',
    allowStop: true,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        input: input.input === undefined ? undefined : deepFreezeClone(input.input),
      })
    },
  },
  afterUserEntry: {
    name: 'afterUserEntry',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        ...input,
        input: deepFreezeClone(input.input),
        ...(input.committedRefs === undefined ? {} : { committedRefs: deepFreezeClone(input.committedRefs) }),
      })
    },
  },
  beforeIdle: {
    name: 'beforeIdle',
    allowStop: true,
    allowResult: true,
    requireResultOnHandled: true,
    validateResult(value, tier) {
      if (value === undefined) return { ok: true, value: undefined }
      if (!isPlainObject(value) || typeof value['text'] !== 'string' || value['text'].trim() === '') {
        return {
          ok: false,
          reason: 'beforeIdle 的 result 必须是 undefined 或含非空 text 字符串的普通对象',
        }
      }
      if (tier === 'builtin') {
        return { ok: true, value: value as UserInput }
      }
      // 扩展钩子只允许返回纯文本续跑通知，禁止伪造 origin 或 ref/refs/model 等控制字段。
      return {
        ok: true,
        value: {
          text: value['text'],
          ...(typeof value['originId'] === 'string' && value['originId'].trim() !== ''
            ? { originId: value['originId'] }
            : {}),
          notice: true as const,
        },
      }
    },
  },
  onSessionClose: {
    name: 'onSessionClose',
    allowStop: false,
    allowResult: false,
  },
  beforeModelCall: {
    name: 'beforeModelCall',
    allowStop: false,
    allowResult: true,
    validateResult(value) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        return { ok: false, reason: 'beforeModelCall 的 result 必须是字符串数组' }
      }
      return { ok: true, value: [...value] as readonly string[] }
    },
  },
  beforeToolBatch: {
    name: 'beforeToolBatch',
    allowStop: true,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        calls: deepFreezeClone(input.calls),
        validCalls: deepFreezeClone(input.validCalls),
      })
    },
  },
  beforeToolCall: {
    name: 'beforeToolCall',
    allowStop: true,
    allowResult: true,
    requireResultOnHandled: true,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        ...input,
        call: deepFreezeClone(input.call),
        definition: sanitizeToolDefinitionForExtension(input.definition),
        permissionContext: deepFreezeClone(input.permissionContext),
      })
    },
    validateResult(value) {
      if (
        !isPlainObject(value) ||
        typeof value['ok'] !== 'boolean' ||
        typeof value['output'] !== 'string'
      ) {
        return {
          ok: false,
          reason: 'beforeToolCall 的 result 必须是含 boolean ok 与 string output 的普通对象',
        }
      }
      // 仅保留 ok/output，剥离任何多余字段。
      return { ok: true, value: { ok: value['ok'], output: value['output'] } }
    },
  },
  afterToolCall: {
    name: 'afterToolCall',
    allowStop: false,
    allowResult: true,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        ...input,
        call: deepFreezeClone(input.call),
        definition: sanitizeToolDefinitionForExtension(input.definition),
      })
    },
    validateResult(value, tier: HookTier, current: ToolRunResult) {
      if (
        !isPlainObject(value) ||
        typeof value['ok'] !== 'boolean' ||
        typeof value['output'] !== 'string'
      ) {
        return {
          ok: false,
          reason: 'afterToolCall 的 result 必须是含 boolean ok 与 string output 的普通对象',
        }
      }
      if (tier === 'builtin') {
        return { ok: true, value: value as ToolRunResult }
      }
      // 扩展钩子只允许改写 ok/output，禁止伪造或抹除内核控制字段
      // （plan / skill / background / halt / cwd / notExecuted 等）。
      return { ok: true, value: { ...current, ok: value['ok'], output: value['output'] } }
    },
  },
  afterTurn: {
    name: 'afterTurn',
    allowStop: false,
    allowResult: false,
  },
}

export type AgentHookRegistry = {
  readonly registry: HookRegistry
  register<K extends AgentHookPointName>(
    point: K,
    reg: HookRegistration<AgentHookPointMap[K]['input'], AgentHookPointMap[K]['result']>,
  ): HookHandle
  has(point: AgentHookPointName): boolean
  run<K extends AgentHookPointName>(
    point: K,
    init: HookRunInit<AgentHookPointMap[K]['input'], AgentHookPointMap[K]['result']>,
  ): Promise<HookContext<AgentHookPointMap[K]['input'], AgentHookPointMap[K]['result']>>
  runSync<K extends AgentHookPointName>(
    point: K,
    init: HookRunInit<AgentHookPointMap[K]['input'], AgentHookPointMap[K]['result']>,
  ): HookContext<AgentHookPointMap[K]['input'], AgentHookPointMap[K]['result']>
}

export function createAgentHooks(options?: HookRegistryOptions): AgentHookRegistry {
  const registry = createHookRegistry(options)

  return {
    registry,
    register(point, reg) {
      return registry.register(point, reg)
    },
    has(point) {
      return registry.has(point)
    },
    run(point, init) {
      return runHookChain(registry, AGENT_HOOK_SPECS[point], init)
    },
    runSync(point, init) {
      return runHookChainSync(registry, AGENT_HOOK_SPECS[point], init)
    },
  }
}
