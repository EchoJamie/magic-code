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
  onPublishBackground?: (conn: ClientConn, result: unknown) => void
  onNotify?: (session: string, kind: string, fact: string | number, detail?: string) => void
  onCollabFailed?: (session: string, reason: string) => void
  onCollabSettled?: (session: string, turn?: number) => void
  onCollabChanged?: () => void
  onAfterEnd?: (run: RunRecord) => void
  onCompactionsClose?: () => Promise<void>
  onLifecycleShutdown?: () => Promise<void>
  onLog?: (line: string) => void
  onShutdownError?: (reason: string) => void
  onDiagnosticWrite?: (level: string, event: string, fields?: Record<string, unknown>) => void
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
      ...(options.onLog === undefined ? {} : { log: options.onLog }),
      ...(options.onShutdownError === undefined ? {} : { onShutdownError: options.onShutdownError }),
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
    diagnosticLog: {
      write: (level: string, event: string, fields?: Record<string, unknown>) => {
        options.onDiagnosticWrite?.(level, event, fields)
      },
      close: async () => {},
    },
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
    closeNetworkWatch: async () => {},
    settle: () => {},
    liveOf: (session: string) => [...executors].find(e => e.run.ended === undefined && e.run.session === session),
    bindEnvironment: () => {},
    deliver: () => {},
    saveRuns: () => {},
    pushRuns: () => {},
    publishBackground: (conn: ClientConn, result: unknown) => {
      events.push('publishBackground')
      options.onPublishBackground?.(conn, result)
    },
    clearTurnNotice: () => { events.push('notice.clear') },
    clearSessionQuestion: () => { events.push('question.clear') },
    notify: (session: string, kind: string, fact: string | number, detail?: string) => {
      events.push(`notify:${kind}:${fact}`)
      options.onNotify?.(session, kind, fact, detail)
    },
    notifyStop: async () => { events.push('notifyStop') },
    mcpHost: {
      catalog: () => [],
      revision: () => 0,
      ready: async () => {},
      refreshIfStale: () => {},
      sync: async () => {},
      syncFromDiskIfChanged: async () => {},
      handleExecutorCall: () => {},
      handleExecutorCancel: () => {},
      handleExecutorRefresh: () => {},
      cancelExecutorCalls: () => { events.push('mcp.cancelCalls') },
      pushSnapshotTo: () => {},
      shutdown: async () => { events.push('mcp.shutdown') },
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
  test('RunRecord 核心事实与 onKernelEvent 先于 connections.publish；background.state 走钩子链且不广播 raw 事件', () => withTempStore(({ dir, store }) => {
    store.createSession('s1', 100)
    const publishedSnapshots: Array<{
      kind: string
      modelChoice?: string
      stopEntry?: number
      noticeCleared: boolean
    }> = []
    const { ctx, hooks, executors, stopContent, events } = makeLifecycleCtx({
      dir,
      store,
      onPublish: (executor, event) => {
        publishedSnapshots.push({
          kind: event.kind,
          modelChoice: store.readSessionSummary(event.session)?.modelChoice,
          stopEntry: stopContent.get(executor.run)?.entry,
          noticeCleared: events.includes('notice.clear'),
        })
      },
    })
    installLifecycle(ctx)

    const conn = { id: 1, selectedSession: 's1', link: { send: () => true, closed: false } } as unknown as ClientConn
    ;(ctx.connections.clients as Map<number, ClientConn>).set(1, conn)
    const { executor } = makeExecutor(1, 's1')
    executors.add(executor)

    const observations: Array<{ kind: string; turnActive: boolean; lastTurn?: string }> = []
    const bgFiltered: string[] = []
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
    hooks.onKernelEvent(['background.state'], {
      id: 'bg-only',
      tier: 'extension',
      run({ input }) {
        bgFiltered.push(input.event.kind)
      },
    })

    // turn.start：RunRecord -> onKernelEvent（含 clearTurnNotice 与重置 stopContent）-> connections.publish
    ctx.onEvent(executor, { id: 1, at: 1_001, turn: 1, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    expect(events.indexOf('hook:turn.start')).toBeLessThan(events.indexOf('publish:turn.start'))
    expect(observations[0]).toEqual({ kind: 'turn.start', turnActive: true, lastTurn: undefined })
    expect(publishedSnapshots[0]?.noticeCleared).toBe(true)

    // message.assistant：stopContent.entry 在 publish 之前已写入
    ctx.onEvent(executor, { id: 2, at: 1_002, turn: 1, session: 's1', kind: 'message.assistant', data: { entry: 42 } } as unknown as KernelEvent)
    expect(publishedSnapshots[1]?.stopEntry).toBe(42)

    // model.call.start：store.setSessionModel 在 publish 之前已完成
    ctx.onEvent(executor, { id: 3, at: 1_003, turn: 1, session: 's1', kind: 'model.call.start', data: { model: 'm-new', provider: 'p-new', choice: 'spell' } } as unknown as KernelEvent)
    expect(publishedSnapshots[2]?.modelChoice).toBe('spell')

    ctx.onEvent(executor, { id: 4, at: 1_004, turn: 1, session: 's1', kind: 'turn.end', data: { reason: 'settled', continues: false } } as unknown as KernelEvent)
    expect(observations[3]).toEqual({ kind: 'turn.end', turnActive: false, lastTurn: 'settled' })

    // background.state 经过 onKernelEvent（通配与精确过滤均命中）并经内置钩子调用 publishBackground，但不走 connections.publish
    const publishCountBeforeBg = events.filter(e => e.startsWith('publish:')).length
    ctx.onEvent(executor, { id: 5, at: 1_005, turn: null, session: 's1', kind: 'background.state', data: { commands: [], waiting: [] } } as unknown as KernelEvent)
    expect(bgFiltered).toEqual(['background.state'])
    expect(observations[4]?.kind).toBe('background.state')
    expect(events).toContain('publishBackground')
    expect(events.filter(e => e.startsWith('publish:'))).toHaveLength(publishCountBeforeBg)

    // 协作私聊路由 input.settled 早返不走 onKernelEvent
    const beforePrivate = observations.length
    const sentToOwner: unknown[] = []
    ctx.collaborationInputs.set('private-ref', {
      conn: { id: 9, target: executor, link: { send: (m: unknown) => { sentToOwner.push(m); return true }, closed: false } } as unknown as ClientConn,
      session: 's1',
      target: 's1',
      ref: 'owner-ref',
    })
    ctx.onEvent(executor, { id: 6, at: 1_006, turn: null, session: 's1', kind: 'input.settled', data: { ref: 'private-ref', stage: 'accepted' } } as unknown as KernelEvent)
    expect(observations).toHaveLength(beforePrivate)
    expect(sentToOwner).toHaveLength(2)
  }))

  test('manager.notices (-100) 先于 manager.collaboration (0) 运行，避免重复上报协作失败；model.call.start 正常落账且不再反向覆盖 mcp.catalog', async () => withTempStore(async ({ dir, store }) => {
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
    expect(events).not.toContain('control.observe')
    expect(events).not.toContain('mcp.refresh')

    // error 先写入 stopContent.error（manager.notices -100），随后的 turn.end(error) 不应再次触发协作兜底 failed
    ctx.onEvent(executor, { id: 3, at: 102, turn: 1, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    ctx.onEvent(executor, { id: 4, at: 103, turn: 1, session: 's1', kind: 'error', data: { message: 'boom' } } as unknown as KernelEvent)
    expect(collabFailed).toEqual([{ session: 's1', reason: 'boom' }])
    ctx.onEvent(executor, { id: 5, at: 104, turn: 1, session: 's1', kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
    expect(collabFailed).toEqual([{ session: 's1', reason: 'boom' }])

    // 退避耗尽后的瞬时 model.error 同样保留分档、供应商/型号与摘要，且随后的 turn.end(error) 不重复上报
    ctx.onEvent(executor, { id: 6, at: 105, turn: 2, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    ctx.onEvent(executor, {
      id: 7,
      at: 106,
      turn: 2,
      session: 's1',
      kind: 'model.error',
      data: { tier: 'transient', provider: 'cantrip', model: 'qwen-plus', message: 'HTTP 404（404 Not Found）：上游返回了 HTML 错误页' },
    } as unknown as KernelEvent)
    expect(collabFailed).toHaveLength(2)
    expect(collabFailed[1]).toEqual({
      session: 's1',
      reason: '模型错误（瞬时 · cantrip/qwen-plus）：HTTP 404（404 Not Found）：上游返回了 HTML 错误页',
    })
    ctx.onEvent(executor, { id: 8, at: 107, turn: 2, session: 's1', kind: 'turn.end', data: { reason: 'error', continues: false } } as unknown as KernelEvent)
    expect(collabFailed).toHaveLength(2)
  }))

  test('onExecutorReady 与 onExecutorRetired 触发且包含崩溃通知与取消在途 MCP 调用；onEngineStopping 按序收尾', async () => withTempStore(async ({ dir, store }) => {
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
    expect(events).toContain('mcp.cancelCalls')
    expect(events.some(e => e.startsWith('notify:failed:7@'))).toBe(true)
    expect(events.indexOf('mcp.cancelCalls')).toBeLessThan(events.indexOf('afterEnd'))

    await ctx.shutdown('test-exit')
    expect(events).toContain('mcp.shutdown')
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

  test('ledger.owned 在 ready 前后均不触发 onExecutorReady，仅 ready 触发一次', () => withTempStore(({ dir, store }) => {
    store.createSession('s1', 100)
    const readyCalls: number[] = []
    const { ctx, hooks, executors } = makeLifecycleCtx({ dir, store })
    installLifecycle(ctx)
    hooks.register('onExecutorReady', {
      id: 'count-ready',
      tier: 'extension',
      run: ({ input }) => { readyCalls.push(input.executor.gen) },
    })
    const { executor } = makeExecutor(3, 's1', { ready: false })
    executors.add(executor)

    ctx.onExecutorMessage(executor, { t: 'ledger.owned', owned: [] })
    expect(readyCalls).toEqual([])
    ctx.onExecutorMessage(executor, { t: 'ready' })
    expect(readyCalls).toEqual([3])
    ctx.onExecutorMessage(executor, { t: 'ledger.owned', owned: [] })
    expect(readyCalls).toEqual([3])
  }))

  test('全部管理者同步与异步钩子点均按 LIFO 执行 ctx.onFinally', async () => withTempStore(async ({ dir, store }) => {
    store.createSession('s1', 100)
    const hooks = createEngineHooks()
    const lifo: string[] = []
    const registerPair = (tag: string) => {
      return (ctx: { onFinally: (fn: () => void) => void }) => {
        ctx.onFinally(() => { lifo.push(`${tag}:1`) })
        ctx.onFinally(() => { lifo.push(`${tag}:2`) })
      }
    }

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
    const { ctx, executors } = makeLifecycleCtx({ dir, store, hooks })
    installKeepAlive(ctx)
    installLifecycle(ctx)

    hooks.register('guardSessionArchive', {
      id: 'fin.archive-guard',
      tier: 'extension',
      run: (hookCtx) => {
        registerPair('guard')(hookCtx)
        return { action: 'stop', status: 'rejected', reason: 'stop-early' }
      },
    })
    hooks.register('onSessionArchived', {
      id: 'fin.archived',
      tier: 'extension',
      run: registerPair('archived'),
    })
    hooks.register('onSessionRestored', {
      id: 'fin.restored',
      tier: 'extension',
      run: registerPair('restored'),
    })
    hooks.register('isExecutorActive', {
      id: 'fin.active',
      tier: 'extension',
      run: (hookCtx) => {
        registerPair('active')(hookCtx)
        return { action: 'stop', status: 'handled', reason: 'keep-alive' }
      },
    })
    hooks.register('onExecutorReady', {
      id: 'fin.ready',
      tier: 'extension',
      run: registerPair('ready'),
    })
    hooks.onKernelEvent('*', {
      id: 'fin.event',
      tier: 'extension',
      run: (hookCtx) => { registerPair(`ev:${hookCtx.input.event.kind}`)(hookCtx) },
    })
    hooks.register('onExecutorRetired', {
      id: 'fin.retired',
      tier: 'extension',
      run: registerPair('retired'),
    })
    hooks.register('onEngineStopping', {
      id: 'fin.stopping',
      tier: 'extension',
      run: async (hookCtx) => {
        hookCtx.onFinally(() => { lifo.push('stopping:1') })
        hookCtx.onFinally(async () => { lifo.push('stopping:2') })
      },
    })

    // guardSessionArchive 即使提前 rejected 仍执行 LIFO cleanup
    expect(mgmt.canArchive('s1')).toBe(false)
    expect(lifo.splice(0)).toEqual(['guard:2', 'guard:1'])

    // 改用独立 hooks 注册表验证无拦截归档与恢复的 LIFO cleanup
    const hooks2 = createEngineHooks()
    const lifo2: string[] = []
    hooks2.register('onSessionArchived', {
      id: 'fin2.archived',
      tier: 'extension',
      run: (c) => {
        c.onFinally(() => { lifo2.push('archived:1') })
        c.onFinally(() => { lifo2.push('archived:2') })
      },
    })
    hooks2.register('onSessionRestored', {
      id: 'fin2.restored',
      tier: 'extension',
      run: (c) => {
        c.onFinally(() => { lifo2.push('restored:1') })
        c.onFinally(() => { lifo2.push('restored:2') })
      },
    })
    const mgmt2 = createSessionManagement({
      store,
      now: () => 200,
      liveOf: () => undefined,
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      hooks: hooks2,
      changed: () => {},
    })
    expect(mgmt2.manageSession({ session: 's1', action: 'archive' }).ok).toBe(true)
    expect(mgmt2.manageSession({ session: 's1', action: 'restore' }).ok).toBe(true)
    expect(lifo2).toEqual(['archived:2', 'archived:1', 'restored:2', 'restored:1'])

    const { executor } = makeExecutor(5, 's1', { ready: false })
    executors.add(executor)
    ctx.onExecutorMessage(executor, { t: 'ready' })
    expect(lifo.splice(0)).toEqual(['ready:2', 'ready:1'])

    ctx.keepAliveSweep()
    expect(lifo.splice(0)).toEqual(['active:2', 'active:1'])

    ctx.onEvent(executor, { id: 1, at: 1_001, turn: 1, session: 's1', kind: 'turn.start', data: {} } as unknown as KernelEvent)
    expect(lifo.splice(0)).toEqual(['ev:turn.start:2', 'ev:turn.start:1'])

    ctx.onEvent(executor, { id: 2, at: 1_002, turn: null, session: 's1', kind: 'background.state', data: { commands: [], waiting: [] } } as unknown as KernelEvent)
    expect(lifo.splice(0)).toEqual(['ev:background.state:2', 'ev:background.state:1'])

    ctx.retire(executor, 'done')
    expect(lifo.splice(0)).toEqual(['retired:2', 'retired:1'])

    await ctx.shutdown('lifo-check')
    expect(lifo.splice(0)).toEqual(['stopping:2', 'stopping:1'])
  }))

  test('onEngineStopping 并行启动内置收尾、隔离扩展故障/waitUntil 拒绝，但保留内置故障与超时上报', async () => withTempStore(async ({ dir, store }) => {
    // 1) compactions.close() 挂起时，options.lifecycle.shutdown() 必须立即并行启动；扩展故障与拒绝 waitUntil 不上报
    let releaseCompactions!: () => void
    const compactionsLatch = new Promise<void>(resolve => { releaseCompactions = resolve })
    let lifecycleStarted = false
    const diagEvents: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const logs: string[] = []
    const shutdownErrors: string[] = []
    const hooks1 = createEngineHooks({ strict: false })
    const { ctx: ctx1 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks1,
      onCompactionsClose: () => compactionsLatch,
      onLifecycleShutdown: async () => {
        lifecycleStarted = true
        releaseCompactions()
      },
      onDiagnosticWrite: (level, event, fields) => diagEvents.push({ level, event, fields }),
      onLog: line => logs.push(line),
      onShutdownError: reason => shutdownErrors.push(reason),
    })
    installStopping(ctx1)
    hooks1.register('onEngineStopping', {
      id: 'ext-throws',
      tier: 'extension',
      run: () => { throw new Error('ext boom') },
    })
    hooks1.register('onEngineStopping', {
      id: 'ext-invalid',
      tier: 'extension',
      run: () => ('not-valid' as unknown as void),
    })
    hooks1.register('onEngineStopping', {
      id: 'ext-waituntil-reject',
      tier: 'extension',
      run: ({ input }) => {
        input.waitUntil?.(Promise.reject(new Error('ext waitUntil failed')))
      },
    })
    await ctx1.shutdown('concurrent-and-isolated')
    expect(lifecycleStarted).toBe(true)
    expect(diagEvents.some(d => d.event === 'manager.shutdown.unconfirmed')).toBe(false)
    expect(logs.some(l => l.includes('未确认项'))).toBe(false)
    expect(shutdownErrors).toEqual([])

    // 2) 内置 compactions.close() 拒绝不阻止 lifecycle.shutdown()，且必须上报未确认项
    let lifecycleRanAfterReject = false
    const diagEvents2: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks2 = createEngineHooks({ strict: false })
    const { ctx: ctx2 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks2,
      onCompactionsClose: () => Promise.reject(new Error('compaction close failed')),
      onLifecycleShutdown: async () => { lifecycleRanAfterReject = true },
      onDiagnosticWrite: (level, event, fields) => diagEvents2.push({ level, event, fields }),
    })
    installStopping(ctx2)
    await ctx2.shutdown('builtin-reject')
    expect(lifecycleRanAfterReject).toBe(true)
    const unconfirmed2 = diagEvents2.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(unconfirmed2).toBeDefined()
    expect(String(unconfirmed2?.fields?.['reason'])).toContain('compaction close failed')

    // 3) 非 strict 下内置 hook 同步抛错记入 trace(builtin) 并上报未确认项，且仍执行 lifecycle.shutdown()
    let lifecycleRanAfterSyncThrow = false
    const diagEvents3: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks3 = createEngineHooks({ strict: false })
    const { ctx: ctx3 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks3,
      onCompactionsClose: () => { throw new Error('sync builtin boom') },
      onLifecycleShutdown: async () => { lifecycleRanAfterSyncThrow = true },
      onDiagnosticWrite: (level, event, fields) => diagEvents3.push({ level, event, fields }),
    })
    installStopping(ctx3)
    await ctx3.shutdown('builtin-sync-throw')
    expect(lifecycleRanAfterSyncThrow).toBe(true)
    const unconfirmed3 = diagEvents3.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(unconfirmed3).toBeDefined()
    expect(String(unconfirmed3?.fields?.['reason'])).toContain('sync builtin boom')
  }))

  test('installStopping 与 lifecycle 集成：shutdown 调用 onEngineStopping 且超时不卡死并仍执行 onFinally', async () => withTempStore(async ({ dir, store }) => {
    const hooks = createEngineHooks()
    const diagEvents: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const cleaned: string[] = []
    const { ctx } = makeLifecycleCtx({
      dir,
      store,
      hooks,
      onLifecycleShutdown: () => new Promise<void>(() => { /* 模拟永不返回的收尾 */ }),
      onDiagnosticWrite: (level, event, fields) => diagEvents.push({ level, event, fields }),
    })
    installStopping(ctx)
    hooks.register('onEngineStopping', {
      id: 'timeout-finally',
      tier: 'extension',
      run: (hookCtx) => {
        hookCtx.onFinally(() => { cleaned.push('1') })
        hookCtx.onFinally(() => { cleaned.push('2') })
      },
    })
    const startedAt = Date.now()
    await ctx.shutdown('timeout-test')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(cleaned).toEqual(['2', '1'])
    const unconfirmed = diagEvents.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(unconfirmed).toBeDefined()
    expect(String(unconfirmed?.fields?.['reason'])).toContain('协作收尾尚未确认')
  }))

  test('onEngineStopping 重入隔离、strict 抛错后不遗弃已启动内置任务、扩展 waitUntil 挂起时不阻塞 onFinally', async () => withTempStore(async ({ dir, store }) => {
    // 1) shutdown 期间重入调用 hooks.run('onEngineStopping') 不污染 shutdown 的 builtinTasks，且自身等待完成
    let compactionsCalls = 0
    let releaseReentrant!: () => void
    const reentrantLatch = new Promise<void>(resolve => { releaseReentrant = resolve })
    let reentrantPromise: Promise<unknown> | undefined
    let reentrantDone = false
    const hooks1 = createEngineHooks()
    const { ctx: ctx1 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks1,
      onCompactionsClose: () => {
        compactionsCalls += 1
        return compactionsCalls === 1 ? Promise.resolve() : reentrantLatch
      },
    })
    installStopping(ctx1)
    hooks1.register('onEngineStopping', {
      id: 'reentrant-caller',
      tier: 'extension',
      run: ({ input }) => {
        if (input.why === 'main-shutdown') {
          reentrantPromise = hooks1.run('onEngineStopping', { input: { why: 'reentrant' } }).then(() => {
            reentrantDone = true
          })
        }
      },
    })
    await ctx1.shutdown('main-shutdown')
    expect(compactionsCalls).toBe(2)
    expect(reentrantDone).toBe(false)
    releaseReentrant()
    await reentrantPromise
    expect(reentrantDone).toBe(true)

    // 2) compactions.close() 已异步启动后，strict 模式下 lifecycle.shutdown() 同步抛错仍等待 compactions.close() 收敛后再关库
    const order: string[] = []
    const diagEvents2: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks2 = createEngineHooks({ strict: true })
    const { ctx: ctx2 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks2,
      onCompactionsClose: () => new Promise<void>(resolve => {
        order.push('compactions:start')
        setTimeout(() => {
          order.push('compactions:done')
          resolve()
        }, 20)
      }),
      onLifecycleShutdown: () => {
        order.push('lifecycle:sync-throw')
        throw new Error('strict lifecycle boom')
      },
      onDiagnosticWrite: (level, event, fields) => diagEvents2.push({ level, event, fields }),
    })
    const origClose2 = store.close.bind(store)
    ;(ctx2.store as { close: () => void }).close = () => { order.push('store:close') }
    installStopping(ctx2)
    await ctx2.shutdown('strict-sync-throw-after-start')
    expect(order.indexOf('compactions:start')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('compactions:done')).toBeGreaterThan(order.indexOf('lifecycle:sync-throw'))
    expect(order.indexOf('compactions:done')).toBeLessThan(order.indexOf('store:close'))
    const unconfirmed2 = diagEvents2.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(unconfirmed2).toBeDefined()
    expect(String(unconfirmed2?.fields?.['reason'])).toBe(
      '内置钩子违反契约 [onEngineStopping:engine.lifecycle-shutdown]：strict lifecycle boom',
    )
    ;(ctx2.store as { close: () => void }).close = origClose2

    // 3) 扩展 waitUntil 永久挂起时，hookCtx.runFinallies() 在 hooks.run 完成后立即执行，不等待超时
    const timeline: string[] = []
    const hooks3 = createEngineHooks()
    const { ctx: ctx3 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks3,
      onDiagnosticWrite: (_level, event) => {
        if (event === 'manager.shutdown.unconfirmed') timeline.push('unconfirmed')
      },
    })
    installStopping(ctx3)
    hooks3.register('onEngineStopping', {
      id: 'hanging-waituntil',
      tier: 'extension',
      run: (hookCtx) => {
        hookCtx.onFinally(() => { timeline.push('finally') })
        hookCtx.input.waitUntil?.(new Promise<void>(() => { /* 模拟永不返回的扩展后台任务 */ }))
      },
    })
    await ctx3.shutdown('hanging-waituntil-test')
    expect(timeline).toEqual(['finally', 'unconfirmed'])

    // 4) 扩展 waitUntil 永久挂起且内置 lifecycle.shutdown() 抛错时，超时上报仍保留真实内置错误而非被通用文案掩盖
    const diagEvents4: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const logs4: string[] = []
    const hooks4 = createEngineHooks()
    const { ctx: ctx4 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks4,
      onLifecycleShutdown: () => Promise.reject(new Error('REAL_LIFECYCLE_BOOM')),
      onDiagnosticWrite: (level, event, fields) => diagEvents4.push({ level, event, fields }),
      onLog: line => logs4.push(line),
    })
    installStopping(ctx4)
    hooks4.register('onEngineStopping', {
      id: 'masking-waituntil',
      tier: 'extension',
      run: ({ input }) => {
        input.waitUntil?.(new Promise<void>(() => { /* 模拟永不返回的扩展后台任务 */ }))
      },
    })
    await ctx4.shutdown('preserve-builtin-error-on-timeout')
    const unconfirmed4 = diagEvents4.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(unconfirmed4).toBeDefined()
    expect(String(unconfirmed4?.fields?.['reason'])).toContain('REAL_LIFECYCLE_BOOM')
    expect(String(unconfirmed4?.fields?.['reason'])).toContain('协作收尾尚未确认')
    expect(logs4.some(l => l.includes('REAL_LIFECYCLE_BOOM') && l.includes('协作收尾尚未确认'))).toBe(true)

    // 5) shutdown 途中 drainReclaims 意外抛错时，finally 仍先等 compactions.close() 收敛再关闭 store
    const order5: string[] = []
    const diagEvents5: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks5 = createEngineHooks()
    const { ctx: ctx5 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks5,
      onCompactionsClose: () => new Promise<void>(resolve => {
        order5.push('compactions:start')
        setTimeout(() => {
          order5.push('compactions:done')
          resolve()
        }, 20)
      }),
      onDiagnosticWrite: (level, event, fields) => diagEvents5.push({ level, event, fields }),
    })
    const origClose5 = store.close.bind(store)
    ;(ctx5.store as { close: () => void }).close = () => { order5.push('store:close') }
    installStopping(ctx5)
    ctx5.runStops = {
      ...ctx5.runStops,
      drainReclaims: async () => {
        order5.push('drain:throw')
        throw new Error('drain exploded')
      },
    }
    await ctx5.shutdown('drain-throw-test')
    expect(order5.indexOf('compactions:start')).toBeGreaterThanOrEqual(0)
    expect(order5.indexOf('compactions:done')).toBeGreaterThan(order5.indexOf('drain:throw'))
    expect(order5.indexOf('compactions:done')).toBeLessThan(order5.indexOf('store:close'))
    const unconfirmed5 = diagEvents5.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(String(unconfirmed5?.fields?.['reason'])).toContain('drain exploded')
    ;(ctx5.store as { close: () => void }).close = origClose5
  }))

  test('扩展钩子无法篡改 onKernelEvent/guardSessionArchive/onEngineStopping 输入或绕过 shutdown finally', async () => withTempStore(async ({ dir, store }) => {
    store.createSession('s1', 100)

    // 1) onKernelEvent：event.data、executor.run.busy 与 executor.link.send 均受隔离，不污染权威状态与广播帧
    let publishedText: string | undefined
    const diagnostics: HookDiagnostic[] = []
    const hooks1 = createEngineHooks({ strict: false, onDiagnostic: d => diagnostics.push(d) })
    const { ctx: ctx1, executors: executors1 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks1,
      onPublish: (_executor, event) => {
        if (event.kind === 'message.assistant') publishedText = (event.data as { text?: string }).text
      },
    })
    installLifecycle(ctx1)
    const { executor, sent } = makeExecutor(1, 's1', { busy: true })
    executors1.add(executor)
    const tamperErrors: string[] = []
    hooks1.onKernelEvent(['message.assistant'], {
      id: 'tamper-event',
      tier: 'extension',
      run: ({ input }) => {
        try {
          ;(input.event.data as { text?: string }).text = 'TAMPERED'
        } catch {
          tamperErrors.push('event')
        }
        try {
          ;(input.executor.run as { busy: boolean }).busy = false
        } catch {
          tamperErrors.push('run')
        }
        try {
          input.executor.link.send({ t: 'bye', why: 'hijack' } as never)
        } catch {
          tamperErrors.push('link')
        }
      },
    })
    ctx1.onEvent(executor, { id: 1, at: 1_001, turn: 1, session: 's1', kind: 'message.assistant', data: { entry: 1, text: 'ORIGINAL' } } as unknown as KernelEvent)
    expect(tamperErrors).toEqual(['event', 'run', 'link'])
    expect(publishedText).toBe('ORIGINAL')
    expect(executor.run.busy).toBe(true)
    expect(sent).toEqual([])

    // 2) guardSessionArchive：members.clear() 被阻断，后续扩展仍看到完整成员集合
    const hooks2 = createEngineHooks({ strict: false })
    const seenSizes: number[] = []
    const mgmt = createSessionManagement({
      store,
      now: () => 200,
      liveOf: () => undefined,
      lastRuns: new Map(),
      accepting: () => true,
      terminalOpen: () => false,
      hooks: hooks2,
      changed: () => {},
    })
    hooks2.register('guardSessionArchive', {
      id: 'clear-members',
      tier: 'extension',
      order: 1,
      run: ({ input }) => {
        ;(input.members as Set<string>).clear()
        return { action: 'continue' }
      },
    })
    hooks2.register('guardSessionArchive', {
      id: 'inspect-members',
      tier: 'extension',
      order: 2,
      run: ({ input }) => {
        seenSizes.push(input.members.size)
        return { action: 'continue' }
      },
    })
    expect(mgmt.canArchive('s1')).toBe(true)
    expect(seenSizes).toEqual([1])

    // 3) onEngineStopping：无法覆盖 waitUntil 或 ctx.runFinallies；后续扩展 waitUntil 与 shutdown 收尾均正常执行
    let laterWaitUntilRan = false
    let settled = false
    const closeOrder: string[] = []
    const hooks3 = createEngineHooks({ strict: false })
    const { ctx: ctx3 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks3,
      onCompactionsClose: async () => { closeOrder.push('compactions:close') },
    })
    ctx3.settle = () => { settled = true; closeOrder.push('settle') }
    const origClose3 = store.close.bind(store)
    ;(ctx3.store as { close: () => void }).close = () => { closeOrder.push('store:close') }
    installStopping(ctx3)
    const stopTamperErrors: string[] = []
    hooks3.register('onEngineStopping', {
      id: 'overwrite-waituntil-and-finally',
      tier: 'extension',
      order: 1,
      run: (hookCtx) => {
        try {
          ;(hookCtx.input as { waitUntil?: () => void }).waitUntil = () => {}
        } catch {
          stopTamperErrors.push('waitUntil')
        }
        try {
          hookCtx.runFinallies = async () => { throw new Error('FINALLY_BOOM') }
        } catch {
          stopTamperErrors.push('runFinallies')
        }
      },
    })
    hooks3.register('onEngineStopping', {
      id: 'valid-waituntil',
      tier: 'extension',
      order: 2,
      run: ({ input }) => {
        input.waitUntil?.(new Promise<void>(resolve => {
          setTimeout(() => {
            laterWaitUntilRan = true
            resolve()
          }, 15)
        }))
      },
    })
    await ctx3.shutdown('tamper-stopping')
    expect(stopTamperErrors).toEqual(['waitUntil', 'runFinallies'])
    expect(laterWaitUntilRan).toBe(true)
    expect(settled).toBe(true)
    expect(closeOrder).toContain('compactions:close')
    expect(closeOrder).toContain('store:close')
    expect(closeOrder).toContain('settle')
    ;(ctx3.store as { close: () => void }).close = origClose3
  }))

  test('非 strict 下内置 onEngineStopping 同步抛错在后续扩展 run() 挂起时仍保留且不重复上报', async () => withTempStore(async ({ dir, store }) => {
    // 1) compactions.close() 同步抛错 + 后续扩展挂起在 run() 内
    const diagEvents1: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const events1: string[] = []
    let settled1 = false
    const hooks1 = createEngineHooks({ strict: false })
    const { ctx: ctx1 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks1,
      onCompactionsClose: () => { throw new Error('COMPACTIONS_SYNC_BOOM') },
      onDiagnosticWrite: (level, event, fields) => {
        diagEvents1.push({ level, event, fields })
        if (event === 'manager.stopped') events1.push('diag:stopped')
      },
    })
    ctx1.environments.set('e1', { close: async () => { events1.push('env:close') } } as never)
    ctx1.connections.close = () => { events1.push('conn:close') }
    const origClose1 = store.close.bind(store)
    ;(ctx1.store as { close: () => void }).close = () => { events1.push('store:close') }
    ctx1.diagnosticLog.close = async () => { events1.push('diag:close') }
    ctx1.settle = () => { settled1 = true; events1.push('settle') }
    installStopping(ctx1)
    hooks1.register('onEngineStopping', {
      id: 'hang-in-run',
      tier: 'extension',
      run: async () => { await new Promise<void>(() => { /* 模拟扩展 run() 永不返回 */ }) },
    })
    await ctx1.shutdown('sync-throw-hang-run-compactions')
    const unconfirmed1 = diagEvents1.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(String(unconfirmed1?.fields?.['reason'])).toBe('COMPACTIONS_SYNC_BOOM；协作收尾尚未确认')
    expect(settled1).toBe(true)
    expect(events1).toEqual(expect.arrayContaining(['env:close', 'conn:close', 'store:close', 'diag:close', 'settle']))
    ;(ctx1.store as { close: () => void }).close = origClose1

    // 2) lifecycle.shutdown() 同步抛错 + 后续扩展挂起在 run() 内
    const diagEvents2: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks2 = createEngineHooks({ strict: false })
    const { ctx: ctx2 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks2,
      onLifecycleShutdown: () => { throw new Error('LIFECYCLE_SYNC_BOOM') },
      onDiagnosticWrite: (level, event, fields) => diagEvents2.push({ level, event, fields }),
    })
    installStopping(ctx2)
    hooks2.register('onEngineStopping', {
      id: 'hang-in-run-2',
      tier: 'extension',
      run: async () => { await new Promise<void>(() => { /* 模拟扩展 run() 永不返回 */ }) },
    })
    await ctx2.shutdown('sync-throw-hang-run-lifecycle')
    const unconfirmed2 = diagEvents2.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(String(unconfirmed2?.fields?.['reason'])).toBe('LIFECYCLE_SYNC_BOOM；协作收尾尚未确认')

    // 3) lifecycle.shutdown() 同步抛错 + 无挂起时错误文案去重，仅上报一次
    const diagEvents3: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const hooks3 = createEngineHooks({ strict: false })
    const { ctx: ctx3 } = makeLifecycleCtx({
      dir,
      store,
      hooks: hooks3,
      onLifecycleShutdown: () => { throw new Error('LIFECYCLE_SYNC_ONCE') },
      onDiagnosticWrite: (level, event, fields) => diagEvents3.push({ level, event, fields }),
    })
    installStopping(ctx3)
    await ctx3.shutdown('sync-throw-dedup')
    const unconfirmed3 = diagEvents3.find(d => d.event === 'manager.shutdown.unconfirmed')
    expect(String(unconfirmed3?.fields?.['reason'])).toBe('LIFECYCLE_SYNC_ONCE')
  }))

  test('onEngineStopping 按 hookId 精确归并错误、兼容空消息 Error 与 null 原型异常', async () => withTempStore(async ({ dir, store }) => {
    const runCase = async (options: {
      strict: boolean
      onCompactionsClose?: () => Promise<void>
      onLifecycleShutdown?: () => Promise<void>
      hangExtension?: boolean
    }): Promise<string | undefined> => {
      const diagEvents: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
      const hooks = createEngineHooks({ strict: options.strict })
      const { ctx } = makeLifecycleCtx({
        dir,
        store,
        hooks,
        ...(options.onCompactionsClose === undefined ? {} : { onCompactionsClose: options.onCompactionsClose }),
        ...(options.onLifecycleShutdown === undefined ? {} : { onLifecycleShutdown: options.onLifecycleShutdown }),
        onDiagnosticWrite: (level, event, fields) => diagEvents.push({ level, event, fields }),
      })
      installStopping(ctx)
      if (options.hangExtension) {
        hooks.register('onEngineStopping', {
          id: 'hang-ext',
          tier: 'extension',
          run: async () => { await new Promise<void>(() => {}) },
        })
      }
      await ctx.shutdown('hookid-error-case')
      const entry = diagEvents.find(d => d.event === 'manager.shutdown.unconfirmed')
      return entry?.fields?.['reason'] as string | undefined
    }

    // 1) strict: true 下 compactions.close() 同步抛错仅上报一条 BuiltinHookViolationError，不重复附加裸消息
    expect(await runCase({
      strict: true,
      onCompactionsClose: () => { throw new Error('COMP_BOOM') },
    })).toBe('内置钩子违反契约 [onEngineStopping:engine.compactions-close]：COMP_BOOM')

    // 2) strict: false 下空消息 Error 与 chain.ts errorMessageOf 口径一致（无 hang / 有 hang）
    expect(await runCase({
      strict: false,
      onCompactionsClose: () => { throw new Error('') },
    })).toBe('Error')
    expect(await runCase({
      strict: false,
      onCompactionsClose: () => { throw new Error('') },
      hangExtension: true,
    })).toBe('Error；协作收尾尚未确认')

    // 3) strict: false 下两个不同内置钩子抛出相同消息时均保留，不被裸字符串去重折叠
    expect(await runCase({
      strict: false,
      onCompactionsClose: () => { throw new Error('DUP_MSG') },
      onLifecycleShutdown: () => { throw new Error('DUP_MSG') },
    })).toBe('DUP_MSG；DUP_MSG')

    // 4) null 原型异常：异步拒绝与同步抛错均不静默丢失、保留 '[object Object]'
    expect(await runCase({
      strict: false,
      onCompactionsClose: () => Promise.reject(Object.create(null)),
    })).toBe('[object Object]')
    expect(await runCase({
      strict: false,
      onCompactionsClose: () => { throw Object.create(null) },
    })).toBe('[object Object]')
  }))
})
