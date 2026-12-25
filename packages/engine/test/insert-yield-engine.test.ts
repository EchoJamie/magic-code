import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineCodingExtension, EventStamper } from '@magic/agent-core'
import { createFauxGateway } from '@magic/faux'
import type { BackgroundChange, BackgroundFinish, BackgroundView, KernelEvent, SessionId } from '@magic/protocol'
import { createAgentSession } from '../src/assembly/agent-assembly/session.ts'
import { backgroundNoticeText } from '../src/assembly/agent-assembly/events.ts'
import { createRecordsStore } from '../src/data/index.ts'
import { newRunRecord } from '../src/host/facts.ts'
import { createEngineHooks } from '../src/host/manager/hooks.ts'
import { installKeepAlive } from '../src/host/manager/keep-alive.ts'
import type { ManagerContext } from '../src/host/manager/context.ts'
import type { Executor } from '../src/host/executor-control.ts'
import { loadConfig } from '../src/state/index.ts'
import { magicAt } from './support/faux-stage.ts'

function withTempStore(fn: (ctx: { dir: string; store: ReturnType<typeof createRecordsStore> }) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'magic-iy-engine-'))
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

function makeStubCoding(capture: {
  deliver?: (finish: BackgroundChange, ref: string) => boolean
  changed?: (view: BackgroundView) => void
  onClose?: () => Promise<void>
}): EngineCodingExtension {
  return {
    workspace: {
      create: ({ roots }) => ({
        roots: () => roots,
        declaredRoots: () => roots,
        defaultRoot: () => roots[0]!,
        resolve: (p) => ({ absolute: p, identity: null }),
      }),
    },
    git: { readContext: () => null },
    rules: { create: () => ({ load: async () => ({ documents: [], problems: [], truncated: false }) }) },
    materials: { create: () => ({ candidates: async () => ({ rows: [], truncated: false }), load: async () => ({ ok: true as const, materials: [] }) }) },
    createSession(input) {
      capture.deliver = input.deliverBackground
      capture.changed = input.backgroundStateChanged
      return {
        tools: [],
        gate: { decide: async () => 'approve' as const },
        toolExtension: {},
        ownNoteCall: () => false,
        promptSections: () => [],
        formatRules: (base) => base,
        tailBlocks: [],
        close: () => capture.onClose?.(),
      }
    },
  }
}

describe('keepalive.background and backgroundNoticeText for tool runs', () => {
  test('keepalive.background stays active for stopping and unconfirmed states', () =>
    withTempStore(({ store }) => {
      const hooks = createEngineHooks()
      installKeepAlive({
        now: () => 1_000,
        store,
        executors: new Set<Executor>(),
        diagnosticLog: { write: () => {} },
        identity: { pid: 1, generation: 1 },
        hooks,
        keepAliveMs: 1_000,
        compactions: { active: () => false },
        connections: { watching: () => [] },
        runStops: { escalateStop: async () => {} },
      } as unknown as ManagerContext)

      for (const state of ['running', 'stopping', 'unconfirmed'] as const) {
        const run = newRunRecord({ gen: 1, executionId: 'e1', session: 's1', startedAt: 1, explicit: false })
        run.backgroundView = {
          commands: [{ execution: 'e1', session: 's1', id: 'bg-1', command: 'web_fetch', outputPath: '/tmp/a', state }],
          waiting: [],
        }
        const res = hooks.runSync('isExecutorActive', {
          sessionId: 's1',
          input: { executor: { run } as unknown as Executor },
        })
        expect(res.status).toBe('handled')
        res.runFinalliesSync()
      }
    }))

  test('backgroundNoticeText uses tool wording without 退出码读不到 / exit null', () => {
    const done = backgroundNoticeText({
      kind: 'tool',
      tool: 'web_fetch',
      id: 'bg-1',
      command: 'https://example.com/a',
      outputPath: '/tmp/bg-1.log',
      ok: true,
      exit: null,
    })
    expect(done).toContain('〔后台工具完成了〕bg-1（工具 web_fetch）')
    expect(done).not.toContain('退出码读不到')
    expect(done).not.toContain('exit null')

    const userStopped = backgroundNoticeText({
      kind: 'tool',
      tool: 'mcp__gh__issues',
      id: 'bg-2',
      command: 'gh/issues',
      outputPath: '/tmp/bg-2.log',
      ok: false,
      exit: null,
      stopped: true,
      stoppedBy: 'user',
    })
    expect(userStopped).toContain('〔后台工具已停掉〕')
    expect(userStopped).toContain('用户主动停止')

    const unconfirmed = backgroundNoticeText({
      kind: 'tool',
      tool: 'web_search',
      id: 'bg-3',
      command: 'query',
      outputPath: '/tmp/bg-3.log',
      state: 'unconfirmed',
      stoppedBy: 'model',
      reason: 'timeout',
    })
    expect(unconfirmed).toContain('〔后台工具停止未确认〕bg-3（web_search）')
  })

  test('entries.ts validates optional kind/tool on background notices and accepts legacy records', () =>
    withTempStore(({ store }) => {
      const svc = store.serviceFor('s-entry')
      const toolFinish: BackgroundFinish = {
        kind: 'tool',
        tool: 'web_fetch',
        id: 'bg-1',
        command: 'https://example.com',
        outputPath: '/tmp/bg-1.log',
        ok: true,
        exit: null,
      }
      const id1 = svc.appendEntry({
        kind: 'user',
        at: 1,
        content: { text: 'notice' },
        payload: { notice: true, background: toolFinish },
      })
      const id2 = svc.appendEntry({
        kind: 'user',
        at: 2,
        content: { text: 'legacy' },
        payload: {
          notice: true,
          background: { id: 'bg-0', command: 'echo hi', outputPath: '/tmp/bg-0.log', ok: true, exit: 0 },
        },
      })
      expect(id1).toBeNumber()
      expect(id2).toBeNumber()
    }))
})

describe('session.ts cantripStamper and shutdown/close lifecycle safety', () => {
  test('model.cantrip receives pure in-memory stamper without allocating SQLite record IDs', () =>
    withTempStore(async ({ dir, store }) => {
      const session = 's-cantrip' as SessionId
      store.serviceFor(session)
      const events: KernelEvent[] = []
      const capture: { deliver?: (finish: BackgroundChange, ref: string) => boolean; changed?: (view: BackgroundView) => void } = {}
      const coding = makeStubCoding(capture)
      const workspace = coding.workspace.create({ roots: [dir] })
      const controller = new AbortController()
      let capturedCantripStamper: EventStamper | undefined
      const loaded = loadConfig({ magic: magicAt(dir) })

      const opened = createAgentSession({
        session,
        magic: magicAt(dir),
        coding,
        context: undefined,
        prompt: { platform: 'darwin', date: '2026-12-25' },
        webSource: {
          fetchPage: async () => ({ ok: true, url: 'https://example.com', title: 't', markdown: '# body' }),
          search: async () => ({ ok: true, results: [] }),
        },
        modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
        collaboration: undefined,
        collaborationChanged: undefined,
        loaded,
        recordsStore: store,
        workspace,
        isolation: undefined,
        sudoAuth: undefined,
        sink: { emit: (e) => events.push(e) },
        now: () => 100,
        signal: controller.signal,
        network: { env: {}, close: async () => {} } as never,
        projectRules: coding.rules.create({ workspace }),
        skills: { discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false as const, reason: 'none' }), readReference: async () => ({ ok: false as const, reason: 'none' }) },
        materials: coding.materials.create({ workspace, home: dir }),
        mcpTools: () => [],
        setTitle: undefined,
        goal: undefined,
        model: {
          create: () => undefined,
          cantrip: (stamper) => {
            capturedCantripStamper = stamper
            return { failure: 'skip', identity: 'test' }
          },
          canDistill: () => true,
          connections: () => 1,
          webSource: () => ({ ok: true, web: { fetchPage: async () => ({ ok: true, url: 'https://example.com', title: 't', markdown: '# body' }), search: async () => ({ ok: true, results: [] }) }, provider: 'fake', scope: 'fake' }),
        },
      })

      const idBefore = store.serviceFor(session).nextId()
      await opened.tools.invoke({ id: 'w1', name: 'web_fetch', args: { url: 'https://example.com', prompt: 'what?' } }, {})
      const idAfter = store.serviceFor(session).nextId()

      expect(capturedCantripStamper).toBeDefined()
      const s1 = capturedCantripStamper!.stamp('model.call.start', { model: 'm', provider: 'p' })
      const s2 = capturedCantripStamper!.stamp('model.call.start', { model: 'm', provider: 'p' })
      expect(s1.id).toBe(1)
      expect(s2.id).toBe(2)
      // Only the 2 tool events allocated SQLite IDs; cantrip stamper did not consume any extra IDs.
      expect(idAfter - idBefore).toBe(3)
      await opened.close()
    }))

  for (const mode of ['service.shutdown', 'opened.close'] as const) {
    test(`standalone ${mode} records stoppedBy:scope during onSessionClose and blocks late post-close callbacks`, () =>
      withTempStore(async ({ dir, store }) => {
        const session = `s-close-${mode}` as SessionId
        const svcRecords = store.serviceFor(session)
        const emitted: KernelEvent[] = []
        let deliverAcceptedDuringClose = false
        const capture: {
          deliver?: (finish: BackgroundChange, ref: string) => boolean
          changed?: (view: BackgroundView) => void
          onClose?: () => Promise<void>
        } = {}
        capture.onClose = async () => {
          // Simulate a ToolRun settling inside the bounded onSessionClose window (without lifetime.abort()).
          deliverAcceptedDuringClose = capture.deliver?.({
            kind: 'tool',
            tool: 'web_fetch',
            id: 'bg-scope',
            command: 'https://example.com',
            outputPath: '/tmp/bg-scope.log',
            ok: false,
            exit: null,
            stopped: true,
            stoppedBy: 'scope',
          }, 'bg:scope') ?? false
        }
        const coding = makeStubCoding(capture)
        const workspace = coding.workspace.create({ roots: [dir] })
        const controller = new AbortController()
        const loaded = loadConfig({ magic: magicAt(dir) })

        const opened = createAgentSession({
          session,
          magic: magicAt(dir),
          coding,
          context: undefined,
          prompt: { platform: 'darwin', date: '2026-12-25' },
          webSource: undefined,
          modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
          collaboration: undefined,
          collaborationChanged: undefined,
          loaded,
          recordsStore: store,
          workspace,
          isolation: undefined,
          sudoAuth: undefined,
          sink: { emit: (e) => emitted.push(e) },
          now: () => 200,
          signal: controller.signal,
          network: { env: {}, close: async () => {} } as never,
          projectRules: coding.rules.create({ workspace }),
          skills: { discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false as const, reason: 'none' }), readReference: async () => ({ ok: false as const, reason: 'none' }) },
          materials: coding.materials.create({ workspace, home: dir }),
          mcpTools: () => [],
          setTitle: undefined,
          goal: undefined,
          model: {
            create: () => undefined,
            cantrip: () => ({ failure: 'none', identity: 'none' }),
            canDistill: () => false,
            connections: () => 1,
            webSource: () => ({ ok: false, reason: 'none' }),
          },
        })

        if (mode === 'service.shutdown') {
          await opened.service.shutdown()
        } else {
          await opened.close()
        }

        expect(deliverAcceptedDuringClose).toBe(true)
        const row = svcRecords.inputs.get('bg:scope')
        expect(row?.state).toBe('pending')
        expect(row?.reason).toBe('执行范围已停止；后台终态仅记录')
        expect(row?.input.background).toMatchObject({ kind: 'tool', stoppedBy: 'scope' })
        // Never spawn a new turn during opened.close().
        expect(emitted.some((e) => e.kind === 'turn.start')).toBe(false)

        // Late callbacks after close must be safely dropped with zero errors.
        const countBefore = emitted.length
        expect(capture.deliver?.({
          kind: 'tool',
          tool: 'web_fetch',
          id: 'bg-late',
          command: 'late',
          outputPath: '/tmp/late.log',
          ok: true,
          exit: null,
        }, 'bg:late')).toBe(false)
        capture.changed?.({ commands: [], waiting: [] })
        expect(emitted).toHaveLength(countBefore)
        expect(svcRecords.inputs.get('bg:late')).toBeUndefined()
      }))
  }

  test('CommandRun settling after onSessionClose still persists stoppedBy:scope while store is open, and returns false safely after store.close()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magic-iy-engine-cmd-'))
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    let closed = false
    const closeStore = () => {
      if (closed) return
      closed = true
      store.close()
    }
    try {
      const session = 's-close-cmd-reap' as SessionId
      const svcRecords = store.serviceFor(session)
      const emitted: KernelEvent[] = []
      const capture: {
        deliver?: (finish: BackgroundChange, ref: string) => boolean
        changed?: (view: BackgroundView) => void
        onClose?: () => Promise<void>
      } = {}
      const coding = makeStubCoding(capture)
      const workspace = coding.workspace.create({ roots: [dir] })
      const controller = new AbortController()
      const loaded = loadConfig({ magic: magicAt(dir) })

      const opened = createAgentSession({
        session,
        magic: magicAt(dir),
        coding,
        context: undefined,
        prompt: { platform: 'darwin', date: '2026-12-25' },
        webSource: undefined,
        modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
        collaboration: undefined,
        collaborationChanged: undefined,
        loaded,
        recordsStore: store,
        workspace,
        isolation: undefined,
        sudoAuth: undefined,
        sink: { emit: (e) => emitted.push(e) },
        now: () => 300,
        signal: controller.signal,
        network: { env: {}, close: async () => {} } as never,
        projectRules: coding.rules.create({ workspace }),
        skills: { discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false as const, reason: 'none' }), readReference: async () => ({ ok: false as const, reason: 'none' }) },
        materials: coding.materials.create({ workspace, home: dir }),
        mcpTools: () => [],
        setTitle: undefined,
        goal: undefined,
        model: {
          create: () => undefined,
          cantrip: () => ({ failure: 'none', identity: 'none' }),
          canDistill: () => false,
          connections: () => 1,
          webSource: () => ({ ok: false, reason: 'none' }),
        },
      })

      await opened.close()

      // Simulate parallel ProcessLedger/reap() completing after onSessionClose while recordsStore is still open.
      const accepted = capture.deliver?.({
        id: 'bg-cmd-reap',
        command: 'sleep 60',
        outputPath: '/tmp/bg-cmd-reap.log',
        ok: false,
        exit: null,
        stopped: true,
        stoppedBy: 'scope',
      }, 'bg:cmd-reap')
      expect(accepted).toBe(true)
      const row = svcRecords.inputs.get('bg:cmd-reap')
      expect(row?.state).toBe('pending')
      expect(row?.reason).toBe('执行范围已停止；后台终态仅记录')
      expect(row?.input.background).toMatchObject({ id: 'bg-cmd-reap', stoppedBy: 'scope' })
      expect(emitted.some((e) => e.kind === 'turn.start')).toBe(false)

      // Once recordsStore closes, late CommandRun delivery must swallow the closed-DB error and return false.
      closeStore()
      const afterDbClose = capture.deliver?.({
        id: 'bg-cmd-after-db',
        command: 'sleep 60',
        outputPath: '/tmp/bg-cmd-after-db.log',
        ok: false,
        exit: null,
        stopped: true,
        stoppedBy: 'scope',
      }, 'bg:cmd-after-db')
      expect(afterDbClose).toBe(false)
    } finally {
      closeStore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
