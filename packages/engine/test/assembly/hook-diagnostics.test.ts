import { describe, expect, test } from 'bun:test'
import { PERMISSION_GATE_HOOK_ORDER, type EngineCodingExtension, type HookDiagnostic } from '@magic/agent-core'
import { attachShell, createFauxGateway } from '@magic/faux'
import type { SessionId } from '@magic/protocol'
import { createAgentSession } from '../../src/assembly/agent-assembly/session.ts'
import { createRecordsStore } from '../../src/data/index.ts'
import { loadConfig } from '../../src/state/index.ts'
import { eventsOfKind, magicAt, makeEngineStage } from '../support/faux-stage.ts'

describe('assembly · 会话钩子诊断转发', () => {
  test('onHookDiagnostic 接收扩展钩子 warn 诊断（throw 与非法返回），且不向会话流发射 error 内核事件', async () => {
    const diagnostics: HookDiagnostic[] = []
    const stage = makeEngineStage()
    const assembly = stage.assemble({
      coding: {
        codingSession: () => ({
          tools: [],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (baseText) => baseText,
          tailBlocks: [],
          registerHooks(hooks) {
            hooks.register('beforeToolCall', {
              id: 'coding.permission-gate',
              tier: 'builtin',
              order: PERMISSION_GATE_HOOK_ORDER,
              run: () => ({ action: 'continue' }),
            })
            hooks.register('beforeModelCall', {
              id: 'ext.throws',
              tier: 'extension',
              order: 1,
              run() {
                throw new Error('extension boom')
              },
            })
            hooks.register('beforeModelCall', {
              id: 'ext.invalid',
              tier: 'extension',
              order: 2,
              run: () => ({ action: 'continue', result: 'not-an-array' as unknown as readonly string[] }),
            })
          },
        }),
      },
      onHookDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic)
      },
      modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
    })
    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('触发扩展钩子诊断')
      expect(eventsOfKind(shell.events, 'error')).toEqual([])
      expect(diagnostics.map((d) => ({ level: d.level, code: d.code, point: d.point, hookId: d.hookId, tier: d.tier }))).toEqual([
        { level: 'warn', code: 'hook.extension.error', point: 'beforeModelCall', hookId: 'ext.throws', tier: 'extension' },
        { level: 'warn', code: 'hook.extension.invalid', point: 'beforeModelCall', hookId: 'ext.invalid', tier: 'extension' },
      ])
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })

  test('assemble({ registerSessionHooks }) 在全部内置钩子（含 agent.*）之后挂载扩展钩子，且 shutdown 仅触发一次 onSessionClose', async () => {
    const stage = makeEngineStage()
    let registeredSession: SessionId | undefined
    let beforeToolIds: string[] = []
    let beforeIdleIds: string[] = []
    let closeCount = 0
    const assembly = stage.assemble({
      registerSessionHooks(hooks, { session }) {
        registeredSession = session
        hooks.register('beforeToolCall', {
          id: 'ext.after-gate',
          tier: 'extension',
          order: -9999,
          run: () => ({ action: 'continue' }),
        })
        beforeToolIds = hooks.registry.list('beforeToolCall').map((reg) => reg.id)
        beforeIdleIds = hooks.registry.list('beforeIdle').map((reg) => reg.id)
        hooks.register('onSessionClose', {
          id: 'ext.non-once-close',
          tier: 'extension',
          order: 0,
          run() {
            closeCount += 1
          },
        })
      },
      modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
    })
    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('检查会话钩子注册')
      expect(registeredSession).toBe(assembly.session)
      expect(beforeToolIds[0]).toBe('coding.permission-gate')
      expect(beforeToolIds.at(-1)).toBe('ext.after-gate')
      expect(beforeIdleIds).toContain('agent.collaboration-wait')
      await assembly.shutdown()
      expect(closeCount).toBe(1)
    } finally {
      shell.dispose()
      assembly.close()
      stage.dispose()
    }
  })

  test('opened.close() 与 service.shutdown() 无论先后或并发（含 order -2000 异步 builtin），onSessionClose 仅执行一次且双方均等待落定', async () => {
    async function runOrder(
      order: 'close-then-shutdown' | 'shutdown-then-close' | 'concurrent-close-first' | 'concurrent-shutdown-first',
      hookOrder: number,
      tier: 'builtin' | 'extension',
    ): Promise<{ closeCount: number; finishedBeforeReturn: boolean }> {
      const stage = makeEngineStage()
      const magic = magicAt(stage.root)
      const recordsStore = createRecordsStore({ dataDir: magic.base, workspace: [stage.workspace], busyTimeoutMs: 5_000 })
      const loaded = loadConfig({ path: stage.configPath, magic })
      const stubCoding: EngineCodingExtension = {
        workspace: {
          create: ({ roots }) => ({
            roots: () => roots,
            declaredRoots: () => roots,
            defaultRoot: () => roots[0]!,
            resolve: (path) => ({ absolute: path, root: roots[0]! }),
          }),
        },
        git: { readContext: () => null },
        rules: { create: () => ({ load: async () => ({ documents: [], problems: [], truncated: false }) }) },
        materials: {
          create: () => ({
            candidates: async () => ({ rows: [], truncated: false }),
            load: async () => ({ ok: true as const, materials: [] }),
          }),
        },
        createSession: () => ({
          tools: [],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (baseText) => baseText,
          tailBlocks: [],
        }),
      }
      const workspace = stubCoding.workspace.create({ roots: [stage.workspace] })
      const controller = new AbortController()
      let closeCount = 0
      let finished = false
      let releaseClose!: () => void
      const closeGate = new Promise<void>((resolve) => { releaseClose = resolve })
      const sessionId = `sess-${order}-${hookOrder}` as SessionId
      const opened = createAgentSession({
        session: sessionId,
        magic,
        coding: stubCoding,
        context: undefined,
        prompt: { platform: 'darwin', date: '2026-09-18' },
        webSource: undefined,
        modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
        collaboration: undefined,
        collaborationChanged: undefined,
        loaded,
        recordsStore,
        workspace,
        isolation: undefined,
        sudoAuth: undefined,
        sink: { emit: () => {} },
        now: () => 1,
        signal: controller.signal,
        network: { env: {}, close: async () => {} } as never,
        projectRules: stubCoding.rules.create({ workspace }),
        skills: { discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false as const, reason: 'none' }), readReference: async () => ({ ok: false as const, reason: 'none' }) },
        materials: stubCoding.materials.create({ workspace, home: stage.root }),
        mcpTools: () => [],
        setTitle: undefined,
        goal: undefined,
        registerSessionHooks(hooks) {
          hooks.register('onSessionClose', {
            id: `ext.close-once-check-${hookOrder}`,
            tier,
            order: hookOrder,
            async run() {
              closeCount += 1
              if (order.startsWith('concurrent-')) await closeGate
              finished = true
            },
          })
        },
        model: {
          create: () => undefined,
          cantrip: () => ({ failure: 'none', identity: 'none' }),
          canDistill: () => false,
          connections: () => 1,
          webSource: () => ({ ok: false, reason: 'none' }),
        },
      })
      try {
        if (order === 'close-then-shutdown') {
          await opened.close()
          await opened.service.shutdown()
          return { closeCount, finishedBeforeReturn: finished }
        }
        if (order === 'shutdown-then-close') {
          await opened.service.shutdown()
          await opened.close()
          return { closeCount, finishedBeforeReturn: finished }
        }
        let secondReturnedEarly = false
        if (order === 'concurrent-close-first') {
          const p1 = Promise.resolve(opened.close())
          const p2 = opened.service.shutdown().then(() => {
            if (!finished) secondReturnedEarly = true
          })
          await Promise.resolve()
          await Promise.resolve()
          releaseClose()
          await Promise.all([p1, p2])
        } else {
          const p1 = opened.service.shutdown()
          await Promise.resolve()
          await Promise.resolve()
          const p2 = Promise.resolve(opened.close()).then(() => {
            if (!finished) secondReturnedEarly = true
          })
          releaseClose()
          await Promise.all([p1, p2])
        }
        return { closeCount, finishedBeforeReturn: finished && !secondReturnedEarly }
      } finally {
        recordsStore.close()
        stage.dispose()
      }
    }

    expect(await runOrder('close-then-shutdown', 0, 'extension')).toEqual({ closeCount: 1, finishedBeforeReturn: true })
    expect(await runOrder('shutdown-then-close', 0, 'extension')).toEqual({ closeCount: 1, finishedBeforeReturn: true })
    expect(await runOrder('concurrent-close-first', 0, 'extension')).toEqual({ closeCount: 1, finishedBeforeReturn: true })
    expect(await runOrder('concurrent-shutdown-first', -2000, 'builtin')).toEqual({ closeCount: 1, finishedBeforeReturn: true })
    expect(await runOrder('concurrent-close-first', -2000, 'builtin')).toEqual({ closeCount: 1, finishedBeforeReturn: true })
  })

  test('assembly.shutdown() 必须等待在途轮次/工具排空完成后再触发 onSessionClose', async () => {
    const timeline: string[] = []
    let toolStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => { toolStarted = resolve })
    let releaseTool!: () => void
    const toolGate = new Promise<void>((resolve) => { releaseTool = resolve })
    const stage = makeEngineStage()
    const assembly = stage.assemble({
      coding: {
        codingSession: () => ({
          tools: [
            {
              spec: {
                name: 'slow_tool',
                summary: 'slow',
                parameters: { type: 'object', properties: {} },
                danger: { level: 'light' },
              },
              prepare: (args) => args,
              async run() {
                timeline.push('tool:start')
                toolStarted()
                await toolGate
                timeline.push('tool:end')
                return { ok: true, output: 'done' }
              },
            },
          ],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (baseText) => baseText,
          tailBlocks: [],
        }),
      },
      registerSessionHooks(hooks) {
        hooks.register('onSessionClose', {
          id: 'ext.order-check-close',
          tier: 'extension',
          order: 0,
          run() {
            timeline.push('session:close')
          },
        })
      },
      modelGateway: (stamper) =>
        createFauxGateway({
          stamper,
          turns: [{ toolCalls: [{ name: 'slow_tool', args: {} }] }, { text: 'finished' }],
        }),
    })
    const shell = attachShell(assembly.shell)
    try {
      const submitPromise = shell.submit('触发在途工具并关闭')
      await startedPromise
      const shutdownPromise = assembly.shutdown()
      await Promise.resolve()
      await Promise.resolve()
      // 工具仍在运行时，onSessionClose 绝不能抢跑触发。
      expect(timeline).toEqual(['tool:start'])
      releaseTool()
      await Promise.all([submitPromise, shutdownPromise])
      expect(timeline).toEqual(['tool:start', 'tool:end', 'session:close'])
    } finally {
      shell.dispose()
      assembly.close()
      stage.dispose()
    }
  })
})
