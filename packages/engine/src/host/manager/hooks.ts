import type { EventKind, KernelEvent } from '@magic/protocol'
import {
  createHookRegistry,
  runHookChain,
  runHookChainSync,
  type HookContext,
  type HookHandle,
  type HookPointSpec,
  type HookRegistration,
  type HookRegistry,
  type HookRegistryOptions,
  type HookRunInit,
} from '@magic/agent-core'
import type { Executor } from '../executor-control.ts'
import type { EndKind } from '../facts.ts'

export type EngineHookPointMap = {
  readonly onEngineReady: {
    readonly input: Record<string, never>
    readonly result: undefined
  }
  readonly onEngineStopping: {
    readonly input: {
      readonly why: string
      readonly waitUntil?: (task: Promise<unknown>) => void
    }
    readonly result: undefined
  }
  readonly guardSessionArchive: {
    readonly input: {
      readonly root: string
      readonly session: string
      readonly members: ReadonlySet<string>
    }
    readonly result: undefined
  }
  readonly isExecutorActive: {
    readonly input: { readonly executor: Executor }
    readonly result: undefined
  }
  readonly onSessionArchived: {
    readonly input: { readonly session: string }
    readonly result: undefined
  }
  readonly onSessionRestored: {
    readonly input: { readonly session: string }
    readonly result: undefined
  }
  readonly onExecutorReady: {
    readonly input: { readonly executor: Executor }
    readonly result: undefined
  }
  readonly onExecutorRetired: {
    readonly input: {
      readonly executor: Executor
      readonly reason: string
      readonly kind: EndKind
    }
    readonly result: undefined
  }
  readonly onKernelEvent: {
    readonly input: {
      readonly executor: Executor
      readonly event: KernelEvent
    }
    readonly result: undefined
  }
}

export type EngineHookPointName = keyof EngineHookPointMap

export const ENGINE_HOOK_SPECS: {
  readonly [K in EngineHookPointName]: HookPointSpec<
    EngineHookPointMap[K]['input'],
    EngineHookPointMap[K]['result']
  >
} = {
  onEngineReady: {
    name: 'onEngineReady',
    allowStop: false,
    allowResult: false,
  },
  onEngineStopping: {
    name: 'onEngineStopping',
    allowStop: false,
    allowResult: false,
  },
  guardSessionArchive: {
    name: 'guardSessionArchive',
    allowStop: true,
    allowResult: false,
  },
  isExecutorActive: {
    name: 'isExecutorActive',
    allowStop: true,
    allowResult: false,
  },
  onSessionArchived: {
    name: 'onSessionArchived',
    allowStop: false,
    allowResult: false,
  },
  onSessionRestored: {
    name: 'onSessionRestored',
    allowStop: false,
    allowResult: false,
  },
  onExecutorReady: {
    name: 'onExecutorReady',
    allowStop: false,
    allowResult: false,
  },
  onExecutorRetired: {
    name: 'onExecutorRetired',
    allowStop: false,
    allowResult: false,
  },
  onKernelEvent: {
    name: 'onKernelEvent',
    allowStop: false,
    allowResult: false,
  },
}

export type EngineHookRegistry = {
  readonly registry: HookRegistry
  register<K extends EngineHookPointName>(
    point: K,
    reg: HookRegistration<EngineHookPointMap[K]['input'], EngineHookPointMap[K]['result']>,
  ): HookHandle
  onKernelEvent(
    kinds: readonly EventKind[] | '*',
    reg: HookRegistration<EngineHookPointMap['onKernelEvent']['input'], undefined>,
  ): HookHandle
  has(point: EngineHookPointName): boolean
  run<K extends EngineHookPointName>(
    point: K,
    init: HookRunInit<EngineHookPointMap[K]['input'], EngineHookPointMap[K]['result']>,
  ): Promise<HookContext<EngineHookPointMap[K]['input'], EngineHookPointMap[K]['result']>>
  runSync<K extends EngineHookPointName>(
    point: K,
    init: HookRunInit<EngineHookPointMap[K]['input'], EngineHookPointMap[K]['result']>,
  ): HookContext<EngineHookPointMap[K]['input'], EngineHookPointMap[K]['result']>
}

export function createEngineHooks(options?: HookRegistryOptions): EngineHookRegistry {
  const registry = createHookRegistry(options)

  return {
    registry,
    register(point, reg) {
      return registry.register(point, reg)
    },
    onKernelEvent(kinds, reg) {
      if (kinds === '*') {
        return registry.register('onKernelEvent', reg)
      }
      const allowed = new Set<EventKind>(kinds)
      // 过滤型订阅仅在命中目标事件时才消耗 once，避免被无关事件提前摘除。
      const { once, ...rest } = reg
      let handle: HookHandle | undefined
      handle = registry.register<EngineHookPointMap['onKernelEvent']['input'], undefined>('onKernelEvent', {
        ...rest,
        run(ctx) {
          if (!allowed.has(ctx.input.event.kind)) return
          if (once === true) handle?.unregister()
          return reg.run(ctx)
        },
      })
      return handle
    },
    has(point) {
      return registry.has(point)
    },
    run(point, init) {
      return runHookChain(registry, ENGINE_HOOK_SPECS[point], init)
    },
    runSync(point, init) {
      return runHookChainSync(registry, ENGINE_HOOK_SPECS[point], init)
    },
  }
}
