import type { EventKind, KernelEvent } from '@magic/protocol'
import {
  createHookRegistry,
  deepFreezeClone,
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

const denyExecutorAccess = (): never => {
  throw new Error('扩展钩子禁止直接操作执行者连接')
}

function createDeniedLink(): Executor['link'] {
  const denied: Record<string, unknown> = {}
  Object.defineProperties(denied, {
    closed: { get: denyExecutorAccess, enumerable: true, configurable: false },
    send: { value: denyExecutorAccess, writable: false, enumerable: true, configurable: false },
    close: { value: denyExecutorAccess, writable: false, enumerable: true, configurable: false },
    onMessage: { value: denyExecutorAccess, writable: false, enumerable: true, configurable: false },
    onClose: { value: denyExecutorAccess, writable: false, enumerable: true, configurable: false },
  })
  return Object.freeze(denied) as Executor['link']
}

const DENIED_LINK = createDeniedLink()
const DENIED_HANDLE = Object.freeze(Object.create(null))

/** 为扩展钩子构造只读执行者快照，剥离连接与宿主控制句柄。 */
function sanitizeExecutorForExtension(executor: Executor): Executor {
  const view: Record<string, unknown> = {
    gen: executor.gen,
    executionId: executor.executionId,
    run: deepFreezeClone(executor.run),
    exited: executor.exited,
    ...(executor.writerConn === undefined ? {} : { writerConn: executor.writerConn }),
    ...(executor.lastWakeAt === undefined ? {} : { lastWakeAt: executor.lastWakeAt }),
  }
  Object.defineProperties(view, {
    link: { value: DENIED_LINK, writable: false, enumerable: true, configurable: false },
    ledger: { value: DENIED_HANDLE, writable: false, enumerable: true, configurable: false },
    network: { value: DENIED_HANDLE, writable: false, enumerable: true, configurable: false },
    spawned: { value: DENIED_HANDLE, writable: false, enumerable: true, configurable: false },
    diagnostic: { value: denyExecutorAccess, writable: false, enumerable: true, configurable: false },
  })
  return Object.freeze(view) as Executor
}

function createReadOnlySet<T>(source: ReadonlySet<T>): ReadonlySet<T> {
  const copy = new Set<T>(source)
  const denyMutate = (): never => {
    throw new TypeError('扩展钩子禁止修改只读集合')
  }
  Object.defineProperties(copy, {
    add: { value: denyMutate, writable: false, enumerable: false, configurable: false },
    delete: { value: denyMutate, writable: false, enumerable: false, configurable: false },
    clear: { value: denyMutate, writable: false, enumerable: false, configurable: false },
  })
  return Object.freeze(copy)
}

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
    sanitizeInputForExtension: () => Object.freeze({}),
  },
  onEngineStopping: {
    name: 'onEngineStopping',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension(input) {
      const safe: Record<string, unknown> = { why: input.why }
      if (input.waitUntil !== undefined) {
        const origWaitUntil = input.waitUntil
        Object.defineProperty(safe, 'waitUntil', {
          value: (task: Promise<unknown>) => origWaitUntil(task),
          writable: false,
          enumerable: true,
          configurable: false,
        })
      }
      return Object.freeze(safe) as EngineHookPointMap['onEngineStopping']['input']
    },
  },
  guardSessionArchive: {
    name: 'guardSessionArchive',
    allowStop: true,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        root: input.root,
        session: input.session,
        members: createReadOnlySet(input.members),
      })
    },
  },
  isExecutorActive: {
    name: 'isExecutorActive',
    allowStop: true,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({ executor: sanitizeExecutorForExtension(input.executor) })
    },
  },
  onSessionArchived: {
    name: 'onSessionArchived',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension: (input) => Object.freeze({ session: input.session }),
  },
  onSessionRestored: {
    name: 'onSessionRestored',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension: (input) => Object.freeze({ session: input.session }),
  },
  onExecutorReady: {
    name: 'onExecutorReady',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({ executor: sanitizeExecutorForExtension(input.executor) })
    },
  },
  onExecutorRetired: {
    name: 'onExecutorRetired',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        executor: sanitizeExecutorForExtension(input.executor),
        reason: input.reason,
        kind: input.kind,
      })
    },
  },
  onKernelEvent: {
    name: 'onKernelEvent',
    allowStop: false,
    allowResult: false,
    sanitizeInputForExtension(input) {
      return Object.freeze({
        executor: sanitizeExecutorForExtension(input.executor),
        event: deepFreezeClone(input.event),
      })
    },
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
