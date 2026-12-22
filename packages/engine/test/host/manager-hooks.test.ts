import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import { BuiltinHookViolationError, type HookDiagnostic } from '@magic/agent-core'
import { createRecordsStore } from '../../src/data/index.ts'
import { newRunRecord, refresh, type RunRecord } from '../../src/host/facts.ts'
import { createSessionManagement } from '../../src/host/session-management.ts'
import { ENGINE_HOOK_SPECS, createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installKeepAlive } from '../../src/host/manager/keep-alive.ts'
import { installLifecycle } from '../../src/host/manager/lifecycle.ts'
import { installStopping } from '../../src/host/manager/lifecycle-stopping.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import type { ClientConn } from '../../src/host/connections.ts'

function withTempStore(fn: (ctx: { dir: string; store: ReturnType<typeof createRecordsStore> }) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'magic-engine-hooks-'))
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const cleanup = () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const out = fn({ dir, store })
    if (out instanceof Promise) return out.finally(cleanup)
    cleanup()
  } catch (error) {
    cleanup()
    throw error
  }
}

function makeExecutor(gen: number, session: string | null, overrides?: Partial<RunRecord>) {
  const sent: unknown[] = []
  let closed = false
  const run = newRunRecord({ gen, executionId: `exec-${gen}`, session, startedAt: 1_000, explicit: false })
  run.ready = true
  run.connected = true
  run.everConnected = true
  Object.assign(run, overrides)
  const executor = {
    gen,
    executionId: `exec-${gen}`,
    run,
    exited: false,
    link: {
      get closed() {
        return closed
      },
      send: (frame: unknown) => {
        sent.push(frame)
        return true
      },
      close: () => {
        closed = true
      },
    },
  } as unknown as Executor
  return { executor, sent }
}

function makeLifecycleCtx(options: {
  dir: string
  store: ReturnType<typeof createRecordsStore>
  hooks?: ReturnType<typeof createEngineHooks>
  now?: () => number
  onPublish?: (executor: Executor, event: KernelEvent) => void
  onNotify?: (session: string, kind: string, fact: string | number, detail?: string) => void
  onRefreshMcp?: () => void
  onControlObserve?: (executor: Executor, servers: unknown) => void
  onCollabFailed?: (session: string, reason: string) => void
  onCollabSettled?: (session: string, turn?: number) => void
  onCollabChanged?: () => void
  onAfterEnd?: (run: RunRecord) => void
  onCompactionsClose?: () => Promise<void>
  onLifecycleShutdown?: () => Promise<void>
  compactionActive?: (session: string) => boolean
  watching?: (executor: Executor) => ClientConn[]
}) {
  const hooks = options.hooks ?? createEngineHooks()
  const now = options.now ?? (() => 1_000)
  const executors = new Set<Executor>()
  const lastRuns = new Map<string, RunRecord>()
  const stopContent = new WeakMap<RunRecord, { entry?: number; event?: number; error?: string; stop?: KernelEvent }>()
  const collaborationInputs = new Map<string, { conn: ClientConn; session: string; target: string; ref?: string }>()
  const events: string[] = []
  const ctx = {
    options: {
      magic: { home: options.dir, base: options.dir },
      lifecycle: {
        closeAdmission: () => {},
        shutdown: () => options.onLifecycleShutdown?.() ?? Promise.resolve(),
        affected: async () => [],
      },
    },
    paths: { dir: options.dir, socket: join(options.dir, 's.sock'), record: join(options.dir, 'm.json'), runs: join(options.dir, 'r.json') },
    now,
    stopGraceMs: 50,
    stopKillMs: 25,
    keepAliveMs: 1_000,
    hooks,
    store: options.store,
    executors,
    lastRuns,
    environments: new Map(),
    closingEnvironments: new Set(),
    connections: {
      clients: new Map<number, ClientConn>(),
      syncTarget: () => {},
      retrySnapshot: () => {},
      publish: (executor: Executor, event: KernelEvent) => {
        events.push(`publish:${event.kind}`)
        options.onPublish?.(executor, event)
      },
      detach: () => {},
      watching: (executor: Executor) => options.watching?.(executor) ?? [],
      close: () => {},
    },
    sessions: {
      workRoot: (s: string) => options.store.collaboration.collabForSession(s)?.collabId ?? s,
      isArchived: (s: string) => options.store.isSessionArchived(s),
    },
    compactions: {
      active: (s: string) => options.compactionActive?.(s) ?? false,
      close: () => options.onCompactionsClose?.() ?? Promise.resolve(),
    },
    control: {
      ready: () => {},
      observe: (executor: Executor, servers: unknown) => {
        events.push('control.observe')
        options.onControlObserve?.(executor, servers)
      },
      retire: () => {},
    },
    collaboration: {
      settled: async (session: string, turn?: number) => {
        events.push(`collab.settled:${session}`)
        options.onCollabSettled?.(session, turn)
      },
      failed: async (session: string, reason: string) => {
        events.push(`collab.failed:${session}:${reason}`)
        options.onCollabFailed?.(session, reason)
      },
      changed: () => {
        events.push('collab.changed')
        options.onCollabChanged?.()
      },
      shutdown: () => {},
      executorExited: async () => {},
    },
    diagnosticLog: { write: () => {}, close: async () => {} },
    identity: { protocol: 1, version: '0', source: '/src', serviceInstance: 'svc', base: options.dir },
    stopReports: new Map(),
    stopGenerations: new WeakMap(),
    collaborationStopVersions: new Map(),
    stopContent,
    questionRequests: new Map(),
    collaborationInputs,
    settledRuns: new WeakSet(),
    nextStopGeneration: 1,
    nextStopRequest: -1,
    stopped: false,
    storeClosed: false,
    admissionClosed: false,
    shutdownInFlight: undefined,
    probe: setInterval(() => {}, 60_000),
    server: { stop: () => {} },
    cluster: { close: async () => {} },
    router: { close: () => {} },
    remoteWorks: { close: () => {} },
    native: { changed: () => {}, close: () => {} },
    unsubscribeCluster: () => {},
    closeConfigWatch: async () => {},
    closePreferencesWatch: async () => {},
    closeNetworkWatch: async () => {},
    settle: () => {},
    liveOf: (session: string) => [...executors].find(e => e.run.ended === undefined && e.run.session === session),
    bindEnvironment: () => {},
    deliver: () => {},
    saveRuns: () => {},
    pushRuns: () => {},
    publishBackground: () => {},
    clearTurnNotice: () => { events.push('notice.clear') },
    clearSessionQuestion: () => { events.push('question.clear') },
    notify: (session: string, kind: string, fact: string | number, detail?: string) => {
      events.push(`notify:${kind}:${fact}`)
      options.onNotify?.(session, kind, fact, detail)
    },
    notifyStop: async () => { events.push('notifyStop') },
    refreshMcpProjection: () => {
      events.push('mcp.refresh')
      options.onRefreshMcp?.()
    },
    afterEnd: (run: RunRecord) => {
      events.push('afterEnd')
      options.onAfterEnd?.(run)
    },
    releaseEnvironments: () => {},
  } as unknown as ManagerContext
  clearInterval(ctx.probe)
  return { ctx, hooks, executors, lastRuns, stopContent, collaborationInputs, events }
}

describe('EngineHookRegistry', () => {
  test('暴露全部 9 个 Engine 钩子点及准确契约（Gate/Consumer）', () => {
    expect(Object.keys(ENGINE_HOOK_SPECS).sort()).toEqual([
      'guardSessionArchive',
      'isExecutorActive',
      'onEngineReady',
      'onEngineStopping',
      'onExecutorReady',
      'onExecutorRetired',
      'onKernelEvent',
      'onSessionArchived',
      'onSessionRestored',
    ])
    expect(ENGINE_HOOK_SPECS.guardSessionArchive).toMatchObject({ allowStop: true, allowResult: false })
    expect(ENGINE_HOOK_SPECS.isExecutorActive).toMatchObject({ allowStop: true, allowResult: false })
    for (const name of [
      'onEngineReady',
      'onEngineStopping',
      'onSessionArchived',
      'onSessionRestored',
      'onExecutorReady',
      'onExecutorRetired',
      'onKernelEvent',
    ] as const) {
      expect(ENGINE_HOOK_SPECS[name]).toMatchObject({ allowStop: false, allowResult: false })
    }
  })

  test('onKernelEvent 支持按事件类型过滤、通配 * 与命中后才消耗 once', () => {
    const hooks = createEngineHooks()
    const seen: string[] = []
    hooks.onKernelEvent(['turn.end'], {
      id: 'filtered-once',
      tier: 'extension',
      once: true,
      run({ input }) {
        seen.push(`once:${input.event.kind}`)
      },
    })
    hooks.onKernelEvent('*', {
      id: 'wildcard',
      tier: 'extension',
      run({ input }) {
        seen.push(`all:${input.event.kind}`)
      },
    })
    const { executor } = makeExecutor(1, 's1')
    const dispatch = (kind: KernelEvent['kind'], id: number) =>
      hooks.runSync('onKernelEvent', {
        sessionId: 's1',
        input: {
          executor,
          event: { id, at: id, turn: 1, session: 's1', kind, data: {} } as unknown as KernelEvent,
        },
      })

    dispatch('model.delta', 1)
    expect(seen).toEqual(['all:model.delta'])
    dispatch('turn.end', 2)
    expect(seen).toEqual(['all:model.delta', 'once:turn.end', 'all:turn.end'])
    dispatch('turn.end', 3)
    expect(seen).toEqual(['all:model.delta', 'once:turn.end', 'all:turn.end', 'all:turn.end'])
  })

  test('onEngineReady 异步链按 tier/order 顺序执行且拒绝非法返回值', async () => {
    const hooks = createEngineHooks()
    const order: string[] = []
    hooks.register('onEngineReady', {
      id: 'ext',
      tier: 'extension',
      order: -1000,
      run: async () => { order.push('ext') },
    })
    hooks.register('onEngineReady', {
      id: 'builtin-late',
      tier: 'builtin',
      order: 10,
      run: async () => { order.push('builtin-late') },
    })
    hooks.register('onEngineReady', {
      id: 'builtin-early',
      tier: 'builtin',
      order: -10,
      run: async () => { order.push('builtin-early') },
    })

    const res = await hooks.run('onEngineReady', { input: {} })
    expect(res.status).toBe('completed')
    expect(order).toEqual(['builtin-early', 'builtin-late', 'ext'])
  })
})

describe('createSessionManagement 钩子与同步不变量', () => {
  test('guardSessionArchive 同步执行无事件循环让出，并支持内置门禁与自定义拒绝', () => withTempStore(({ store }) => {
    const hooks = createEngineHooks()
    store.createSession('s1', 100)
    store.attention.put({
      id: 'att-1',
      session: 's1',
      kind: 'done',
      fact: '1',
      at: 100,
      unread: true,
      deliveredTo: [],
      detail: '完成',
    })
    const events: string[] = []
    const live = makeExecutor(1, 's1')
    let useLive = false
    const mgmt = createSessionManagement({
      store,
      now: () => 200,
      liveOf: () => (useLive ? live.executor : undefined),
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      hooks,
      changed: data => events.push(`changed:${data.archived}`),
    })

    hooks.register('onSessionArchived', {
      id: 'test.archived',
      tier: 'extension',
      run: ({ input }) => { events.push(`archived:${input.session}:${store.isSessionArchived(input.session)}`) },
    })
    hooks.register('onSessionRestored', {
      id: 'test.restored',
      tier: 'extension',
      run: ({ input }) => { events.push(`restored:${input.session}:${store.isSessionArchived(input.session)}`) },
    })

    // 活跃执行者阻止归档
    useLive = true
    live.executor.run.busy = true
    refresh(live.executor.run, 150)
    expect(mgmt.canArchive('s1')).toBe(false)
    expect(mgmt.manageSession({ session: 's1', action: 'archive' }).ok).toBe(false)
    expect(store.isSessionArchived('s1')).toBe(false)

    // 回到空闲后允许归档；同步完成清理 attention + 触发 onSessionArchived；重复归档幂等不重发
    live.executor.run.busy = false
    refresh(live.executor.run, 160)
    let microtaskRan = false
    queueMicrotask(() => { microtaskRan = true })
    const archiveResult = mgmt.manageSession({ session: 's1', action: 'archive' })
    expect(microtaskRan).toBe(false)
    expect(archiveResult).toMatchObject({ ok: true, archived: true })
    expect(store.attention.list({ sessions: ['s1'] })).toEqual([])
    expect(events).toEqual(['archived:s1:true', 'changed:true'])

    // 重复归档不重复触发 onSessionArchived
    expect(mgmt.manageSession({ session: 's1', action: 'archive' })).toMatchObject({ ok: true, archived: true })
    expect(events).toEqual(['archived:s1:true', 'changed:true', 'changed:true'])

    // 恢复触发 onSessionRestored；重复恢复幂等不重发
    expect(mgmt.manageSession({ session: 's1', action: 'restore' })).toMatchObject({ ok: true, archived: false })
    expect(events).toEqual(['archived:s1:true', 'changed:true', 'changed:true', 'restored:s1:false', 'changed:false'])
    expect(mgmt.manageSession({ session: 's1', action: 'restore' })).toMatchObject({ ok: true, archived: false })
    expect(events.filter(e => e.startsWith('restored:'))).toHaveLength(1)
  }))

  test('guardSessionArchive 拒绝返回 Promise 的异步钩子（保持同步契约）', () => withTempStore(({ store }) => {
    const diagnostics: HookDiagnostic[] = []
    const hooks = createEngineHooks({ strict: false, onDiagnostic: d => diagnostics.push(d) })
    store.createSession('s1', 100)
    const mgmt = createSessionManagement({
      store,
      now: () => 200,
      liveOf: () => undefined,
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      hooks,
      changed: () => {},
    })
    hooks.register('guardSessionArchive', {
      id: 'async-builtin',
      tier: 'builtin',
      run: async () => ({ action: 'continue' }),
    })
    expect(mgmt.canArchive('s1')).toBe(false)
    expect(diagnostics.some(d => d.code === 'hook.builtin.violation')).toBe(true)
  }))
})

describe('installKeepAlive 钩子化', () => {
  test('内置四项保活与扩展 isExecutorActive 均阻止回收，全部空闲后按宽限回收', () => withTempStore(({ dir, store }) => {
    store.createSession('s1', 100)
    let clock = 1_000
    let compacting = false
    const { ctx, hooks, executors } = makeLifecycleCtx({
      dir,
      store,
      now: () => clock,
      compactionActive: () => compacting,
    })
    installKeepAlive(ctx)

    const { executor, sent } = makeExecutor(1, 's1')
    executors.add(executor)

    // 1. run.busy 保活
    executor.run.busy = true
    ctx.keepAliveSweep()
    clock = 3_000
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    // 2. background running 保活
    executor.run.busy = false
    executor.run.backgroundView = {
      commands: [{ id: 'bg1', execution: executor.executionId, session: 's1', command: 'sleep', state: 'running' }],
      waiting: [],
    } as unknown as RunRecord['backgroundView']
    ctx.keepAliveSweep()
    clock = 6_000
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    // 3. compaction 保活
    executor.run.backgroundView = undefined
    compacting = true
    ctx.keepAliveSweep()
    clock = 9_000
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    // 4. pending input 保活
    compacting = false
    store.serviceFor('s1').inputs.accept({ text: 'queued', ref: 'q1' }, clock)
    ctx.keepAliveSweep()
    clock = 12_000
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    // 5. 外部扩展（模拟 /loop）保活
    store.serviceFor('s1').inputs.dequeue('q1', 0)
    store.serviceFor('s1').inputs.consume('q1', 1, { kind: 'user', at: clock, content: { text: 'queued' } })
    let loopActive = true
    const handle = hooks.register('isExecutorActive', {
      id: 'loop.keepalive',
      tier: 'extension',
      run: () => (loopActive ? { action: 'stop', status: 'handled', reason: 'loop-active' } : { action: 'continue' }),
    })
    ctx.keepAliveSweep()
    clock = 15_000
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    // 全部放开后宽限到期触发 bye 回收
    loopActive = false
    handle.unregister()
    ctx.keepAliveSweep()
    clock = 16_500
    ctx.runStops = { escalateStop: async () => {} } as unknown as ManagerContext['runStops']
    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(true)
    expect(sent.some(msg => (msg as { t?: string }).t === 'bye')).toBe(true)
  }))
})

describe('installLifecycle 与 installStopping 钩子化', () => {
  test('RunRecord 核心事实与 connections.publish 先于 onKernelEvent，且旁路快速路径不触发链', () => withTempStore(({ dir, store }) => {
    store.createSession('s1', 100)
    const { ctx, hooks, executors, events } = makeLifecycleCtx({ dir, store })
    installLifecycle(ctx)

    const { executor } = makeExecutor(1, 's1')
    executors.add(executor)

    const observations: Array<{ kind: string; turnActive: boolean; lastTurn?: string }> = []
    hooks.onKernelEvent('*', {
      id: 'observer',
      tier: 'extension',
      run({ input }) {
        events.push(`hook:${input.event.kind}`)
        observations.push({
          kind: input.event.kind,
          turnActive: input.executor.run.turnActive,
          lastTurn: input.executor.run.lastTurn,
        })
      },
    })

    ctx.onEvent(executor, { id: 1, at: 1_001, turn: 1, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    expect(events.indexOf('publish:turn.start')).toBeLessThan(events.indexOf('hook:turn.start'))
    expect(observations[0]).toEqual({ kind: 'turn.start', turnActive: true, lastTurn: undefined })

    ctx.onEvent(executor, { id: 2, at: 1_002, turn: 1, session: 's1', kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    expect(observations[1]).toEqual({ kind: 'turn.end', turnActive: false, lastTurn: 'settled' })

    // background.state 快速路径不走 onKernelEvent
    const beforeFastPath = observations.length
    ctx.onEvent(executor, { id: 3, at: 1_003, turn: null, session: 's1', kind: 'background.state', data: { commands: [], waiting: [] } } as unknown as KernelEvent)
    expect(observations).toHaveLength(beforeFastPath)

    // 协作私聊路由 input.settled 早返不走 onKernelEvent
    const sentToOwner: unknown[] = []
    ctx.collaborationInputs.set('private-ref', {
      conn: { id: 9, target: executor, link: { send: (m: unknown) => { sentToOwner.push(m); return true }, closed: false } } as unknown as ClientConn,
      session: 's1',
      target: 's1',
      ref: 'owner-ref',
    })
    ctx.onEvent(executor, { id: 4, at: 1_004, turn: null, session: 's1', kind: 'input.settled', data: { ref: 'private-ref', stage: 'accepted' } } as unknown as KernelEvent)
    expect(observations).toHaveLength(beforeFastPath)
    expect(sentToOwner).toHaveLength(2)
  }))

  test('manager.notices (-100) 先于 manager.collaboration (0) 运行，避免重复上报协作失败；model.call.start 与 mcp.catalog 正常落账', async () => withTempStore(async ({ dir, store }) => {
    store.createSession('s1', 100)
    store.collaboration.ensureCoordinator({
      collabId: 's1',
      sessionId: 's1',
      model: { protocol: 'chat-completions', endpoint: 'https://x', choice: 'cantrip', provider: 'p', model: 'm' },
      at: 100,
    })
    const collabFailed: Array<{ session: string; reason: string }> = []
    const { ctx, executors, events } = makeLifecycleCtx({
      dir,
      store,
      onCollabFailed: (session, reason) => collabFailed.push({ session, reason }),
    })
    installLifecycle(ctx)

    const { executor } = makeExecutor(1, 's1')
    executors.add(executor)

    ctx.onEvent(executor, {
      id: 1,
      at: 100,
      turn: 1,
      session: 's1',
      kind: 'model.call.start',
      data: { model: 'real-model', provider: 'real-provider' },
    } as unknown as KernelEvent)
    const [sessionMeta] = await store.listSessions({ ids: ['s1'] })
    expect(sessionMeta).toMatchObject({ model: 'real-model', modelProvider: 'real-provider' })

    ctx.onEvent(executor, {
      id: 2,
      at: 101,
      turn: null,
      session: 's1',
      kind: 'mcp.catalog',
      data: { servers: [] },
    } as unknown as KernelEvent)
    expect(events).toContain('control.observe')
    expect(events).toContain('mcp.refresh')

    // error 先写入 stopContent.error（manager.notices -100），随后的 turn.end(error) 不应再次触发协作兜底 failed
    ctx.onEvent(executor, { id: 3, at: 102, turn: 1, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    ctx.onEvent(executor, { id: 4, at: 103, turn: 1, session: 's1', kind: 'error', data: { message: 'boom' } } as unknown as KernelEvent)
    expect(collabFailed).toEqual([{ session: 's1', reason: 'boom' }])
    ctx.onEvent(executor, { id: 5, at: 104, turn: 1, session: 's1', kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
    expect(collabFailed).toEqual([{ session: 's1', reason: 'boom' }])
  }))

  test('onExecutorReady 与 onExecutorRetired 触发且包含崩溃通知与 MCP 刷新；onEngineStopping 按序收尾', async () => withTempStore(async ({ dir, store }) => {
    store.createSession('s1', 100)
    const calls: string[] = []
    const { ctx, hooks, executors, events } = makeLifecycleCtx({
      dir,
      store,
      onCompactionsClose: async () => { calls.push('compactions.close') },
      onLifecycleShutdown: async () => { calls.push('lifecycle.shutdown') },
    })
    installLifecycle(ctx)
    const realAfterEnd = ctx.afterEnd
    ctx.afterEnd = (run) => {
      events.push('afterEnd')
      realAfterEnd(run)
    }

    hooks.register('onExecutorReady', {
      id: 'test.ready',
      tier: 'extension',
      run: ({ input }) => { calls.push(`ready:${input.executor.gen}:${input.executor.run.ready}`) },
    })
    hooks.register('onExecutorRetired', {
      id: 'test.retired',
      tier: 'extension',
      run: ({ input }) => { calls.push(`retired:${input.executor.gen}:${input.kind}:${input.reason}`) },
    })
    hooks.register('onEngineStopping', {
      id: 'test.stopping',
      tier: 'extension',
      run: async ({ input }) => { calls.push(`stopping:${input.why}`) },
    })

    const { executor } = makeExecutor(7, 's1', { ready: false })
    executors.add(executor)
    ctx.onExecutorMessage(executor, { t: 'ready' })
    expect(calls).toContain('ready:7:true')

    ctx.retire(executor, 'unexpected exit')
    expect(calls).toContain('retired:7:crashed:unexpected exit')
    expect(events).toContain('mcp.refresh')
    expect(events.some(e => e.startsWith('notify:failed:7@'))).toBe(true)
    expect(events.indexOf('mcp.refresh')).toBeLessThan(events.indexOf('afterEnd'))

    await ctx.shutdown('test-exit')
    expect(calls.slice(-3)).toEqual(['compactions.close', 'lifecycle.shutdown', 'stopping:test-exit'])
  }))

  test('内置 hook 违约在 strict 模式下抛出 BuiltinHookViolationError', () => withTempStore(({ dir, store }) => {
    const hooks = createEngineHooks({ strict: true })
    const { ctx } = makeLifecycleCtx({ dir, store, hooks })
    installLifecycle(ctx)
    hooks.register('onExecutorReady', {
      id: 'bad-builtin',
      tier: 'builtin',
      run: () => { throw new Error('broken builtin') },
    })
    const { executor } = makeExecutor(1, null, { ready: false })
    expect(() => ctx.onExecutorMessage(executor, { t: 'ready' })).toThrow(BuiltinHookViolationError)
  }))

  test('模拟 /loop 订阅者在不改动管理者代码的情况下接入 6 个钩子点', () => withTempStore(({ dir, store }) => {
    store.createSession('s1', 100)
    const hooks = createEngineHooks()
    let loopArmed = true
    const trace: string[] = []

    const mgmt = createSessionManagement({
      store,
      now: () => 100,
      liveOf: () => undefined,
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      hooks,
      changed: () => {},
    })
    const { ctx, executors } = makeLifecycleCtx({ dir, store, hooks })
    installKeepAlive(ctx)
    installLifecycle(ctx)

    hooks.register('guardSessionArchive', {
      id: 'loop.archive-guard',
      tier: 'extension',
      run: () => (loopArmed
        ? { action: 'stop', status: 'rejected', reason: '仍有活跃 /loop 定时任务' }
        : { action: 'continue' }),
    })
    hooks.register('isExecutorActive', {
      id: 'loop.keepalive',
      tier: 'extension',
      run: () => (loopArmed
        ? { action: 'stop', status: 'handled', reason: 'loop-armed' }
        : { action: 'continue' }),
    })
    hooks.register('onSessionArchived', {
      id: 'loop.pause-on-archive',
      tier: 'extension',
      run: ({ input }) => { trace.push(`pause:${input.session}`) },
    })
    hooks.register('onSessionRestored', {
      id: 'loop.resume-on-restore',
      tier: 'extension',
      run: ({ input }) => { trace.push(`resume:${input.session}`) },
    })
    hooks.register('onExecutorRetired', {
      id: 'loop.detach-on-retire',
      tier: 'extension',
      run: ({ input }) => { trace.push(`detach:${input.executor.gen}:${input.kind}`) },
    })
    hooks.onKernelEvent(['turn.end'], {
      id: 'loop.tick-after-turn',
      tier: 'extension',
      run: ({ input }) => { trace.push(`tick:${input.event.session}`) },
    })

    const { executor } = makeExecutor(1, 's1')
    executors.add(executor)

    expect(mgmt.canArchive('s1')).toBe(false)
    ctx.onEvent(executor, { id: 1, at: 101, turn: 1, session: 's1', kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    expect(trace).toEqual(['tick:s1'])

    ctx.keepAliveSweep()
    expect(executor.run.stopping).toBe(false)

    ctx.retire(executor, 'done')
    expect(trace).toEqual(['tick:s1', 'detach:1:crashed'])

    loopArmed = false
    expect(mgmt.manageSession({ session: 's1', action: 'archive' }).ok).toBe(true)
    expect(mgmt.manageSession({ session: 's1', action: 'restore' }).ok).toBe(true)
    expect(trace).toEqual(['tick:s1', 'detach:1:crashed', 'pause:s1', 'resume:s1'])
  }))

  test('installStopping 与 lifecycle 集成：shutdown 调用 onEngineStopping 且超时不卡死', async () => withTempStore(async ({ dir, store }) => {
    const hooks = createEngineHooks()
    const { ctx } = makeLifecycleCtx({
      dir,
      store,
      hooks,
      onLifecycleShutdown: () => new Promise<void>(() => { /* 模拟永不返回的扩展收尾 */ }),
    })
    installStopping(ctx)
    const startedAt = Date.now()
    await ctx.shutdown('timeout-test')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  }))
})
