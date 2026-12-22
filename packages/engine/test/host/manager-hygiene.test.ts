import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRecordsStore } from '../../src/data/index.ts'
import { createEngineHooks } from '../../src/host/manager/hooks.ts'
import { installCommands } from '../../src/host/manager/commands.ts'
import { installLifecycle } from '../../src/host/manager/lifecycle.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import type { ClientConn } from '../../src/host/connections.ts'
import type { CollaborationNativeGroup } from '../../src/host/work-coordination-native.ts'

test('dropConnection 清理该连接的 collaborationInputs，input.rejected 清理匹配目标会话的登记', () => {
  const dir = mkdtempSync(join(tmpdir(), 'magic-mgr-hygiene-'))
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  try {
    const collaborationInputs = new Map<string, { conn: ClientConn; session: string; target: string; ref?: string }>()
    const collaborationStopVersions = new Map<string, { signature: string; gen: number }>()
    const droppedClients: number[] = []
    const rejectedCalls: Array<{ session: string; ref: string; reason: string; kind: string }> = []
    const fakeStore = {
      serviceFor: (session: string) => ({
        inputs: {
          rejectPending: (ref: string, reason: string, kind: string) => {
            rejectedCalls.push({ session, ref, reason, kind })
          },
        },
      }),
      collaboration: {
        collabForSession: () => undefined,
        listMembers: () => [],
      },
      worktrees: store.worktrees,
    }

    const ctx = {
      options: { magic: { home: dir, base: dir } },
      paths: { dir, socket: join(dir, 's.sock'), record: join(dir, 'm.json'), runs: join(dir, 'r.json') },
      now: () => 1_000,
      stopGraceMs: 10,
      stopKillMs: 10,
      store: fakeStore,
      executors: new Set<Executor>(),
      lastRuns: new Map(),
      environments: new Map(),
      closingEnvironments: new Set(),
      connections: {
        clients: new Map(),
        dropClient: (id: number) => { droppedClients.push(id) },
        watching: () => [],
      },
      sessions: { workRoot: (s: string) => s, isArchived: () => false, manageSession: () => { throw new Error('unused') } },
      mcpCatalog: [],
      compactions: {},
      control: {},
      collaboration: {},
      collaborationInputs,
      questionRequests: new Map(),
      diagnosticLog: { write: () => {} },
      identity: { protocol: 1, version: '0', source: '/src', serviceInstance: 'svc', base: dir },
      hooks: createEngineHooks(),
      stopReports: new Map(),
      stopGenerations: new WeakMap(),
      stopContent: new WeakMap(),
      collaborationStopVersions,
      nextStopGeneration: 1,
      nextStopRequest: -1,
      liveOf: () => undefined,
      deliver: () => {},
      saveRuns: () => {},
      pushRuns: () => {},
      gateway: { unregisterLocalConn: () => {} },
      native: { changed: () => {} },
      settledRuns: new WeakSet(),
      storeClosed: false,
    } as unknown as ManagerContext

    installCommands(ctx)
    installLifecycle(ctx)

    const conn1 = { id: 1, link: { send: () => true, closed: false } } as unknown as ClientConn
    const conn2 = { id: 2, link: { send: () => true, closed: false } } as unknown as ClientConn
    collaborationInputs.set('ref-conn1', { conn: conn1, session: 's1', target: 't1', ref: 'ref-conn1' })
    collaborationInputs.set('ref-conn2-match', { conn: conn2, session: 's2', target: 't2', ref: 'ref-conn2-match' })
    collaborationInputs.set('ref-conn2-other', { conn: conn2, session: 's2', target: 't3', ref: 'ref-conn2-other' })

    // dropConnection 仅清理断开连接 1 的登记
    ctx.dropConnection(1)
    expect(droppedClients).toEqual([1])
    expect(collaborationInputs.has('ref-conn1')).toBe(false)
    expect(collaborationInputs.has('ref-conn2-match')).toBe(true)
    expect(collaborationInputs.has('ref-conn2-other')).toBe(true)

    const execT2 = {
      gen: 1,
      executionId: 'e-t2',
      run: { session: 't2', ended: undefined },
    } as unknown as Executor

    // 跨会话 input.rejected 忽略，不清理登记也不写账
    ctx.onExecutorMessage(execT2, { t: 'input.rejected', session: 't3', ref: 'ref-conn2-other', reason: 'cross', kind: 'closing' })
    expect(rejectedCalls).toEqual([])
    expect(collaborationInputs.has('ref-conn2-other')).toBe(true)

    // 匹配会话的 input.rejected 落账并清理对应 collaborationInputs
    ctx.onExecutorMessage(execT2, { t: 'input.rejected', session: 't2', ref: 'ref-conn2-match', reason: 'closing', kind: 'closing' })
    expect(rejectedCalls).toEqual([{ session: 't2', ref: 'ref-conn2-match', reason: 'closing', kind: 'closing' }])
    expect(collaborationInputs.has('ref-conn2-match')).toBe(false)
    expect(collaborationInputs.has('ref-conn2-other')).toBe(true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workStopGeneration 将 collaborationStopVersions 限制在 500 条并按插入序淘汰最旧键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'magic-stop-cap-'))
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  try {
    const collaborationStopVersions = new Map<string, { signature: string; gen: number }>()
    const ctx = {
      options: { magic: { home: dir, base: dir } },
      paths: { dir, socket: join(dir, 's.sock'), record: join(dir, 'm.json'), runs: join(dir, 'r.json') },
      now: () => 1_000,
      stopGraceMs: 10,
      stopKillMs: 10,
      store,
      executors: new Set<Executor>(),
      lastRuns: new Map(),
      environments: new Map(),
      closingEnvironments: new Set(),
      connections: { clients: new Map(), watching: () => [] },
      sessions: { workRoot: (s: string) => s, isArchived: () => false },
      control: {},
      collaboration: {},
      diagnosticLog: { write: () => {} },
      identity: { protocol: 1, version: '0', source: '/src', serviceInstance: 'svc', base: dir },
      hooks: createEngineHooks(),
      stopReports: new Map(),
      stopGenerations: new WeakMap(),
      stopContent: new WeakMap(),
      collaborationStopVersions,
      questionRequests: new Map(),
      collaborationInputs: new Map(),
      nextStopGeneration: 1,
      nextStopRequest: -1,
      liveOf: () => undefined,
      deliver: () => {},
      saveRuns: () => {},
      pushRuns: () => {},
      settledRuns: new WeakSet(),
      storeClosed: false,
    } as unknown as ManagerContext

    installLifecycle(ctx)

    const groupOf = (id: string): CollaborationNativeGroup => ({
      collabId: id,
      members: [{ name: 'coordinator', sessionId: id, state: 'waiting' }],
    } as unknown as CollaborationNativeGroup)

    for (let i = 0; i < 505; i++) {
      ctx.workStopGeneration(`collab-${i}`, groupOf(`collab-${i}`))
    }

    expect(collaborationStopVersions.size).toBe(500)
    expect(collaborationStopVersions.has('collab-0')).toBe(false)
    expect(collaborationStopVersions.has('collab-4')).toBe(false)
    expect(collaborationStopVersions.has('collab-5')).toBe(true)
    expect(collaborationStopVersions.has('collab-504')).toBe(true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
