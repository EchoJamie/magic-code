/**
 * 计划与历史分页、多轮简报连续压缩、主动压缩控制器与在途打断确定性测试。
 */

import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import type { KernelEvent } from '@magic/protocol'
import {
  createConversationSession,
  createMaterialReader,
  createWorkingNotes,
  type EventStamper,
  type ModelGateway,
  type ModelRequest,
} from '@magic/agent-core'
import { createFauxGateway, attachShell, makeFauxToolRuntime, type FauxTurn } from '@magic/faux'
import {
  createCompactController,
  createRecordsStore,
  createStamper,
  type Assembly,
} from '../../src/index.ts'
import {
  eventsOfKind,
  makeEngineStage,
  readDatabase,
  removeDir,
  tempDir,
} from '../support/faux-stage.ts'

const coreToolsSession = () => ({
  tools: [],
  gate: {
    decide: async () => 'approve' as const,
    answer: () => {},
    cancelAll: () => {},
  },
  toolExtension: {},
  ownNoteCall: () => false,
  promptSections: () => [],
  formatRules: (baseText: string) => baseText,
  tailBlocks: [],
})

const textOf = (request: ModelRequest) =>
  request.messages.map((message) => (message.role === 'tool' ? message.output : message.content)).join('\n')

function makeConditionWaiter() {
  const listeners = new Set<() => void>()
  return {
    notify() {
      for (const resolve of listeners) resolve()
    },
    async wait(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
      if (check()) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(onNotify)
          reject(new Error(`等待超时：${label}`))
        }, timeoutMs)
        const onNotify = () => {
          if (!check()) return
          clearTimeout(timer)
          listeners.delete(onNotify)
          resolve()
        }
        listeners.add(onNotify)
        queueMicrotask(onNotify)
      })
    },
  }
}

describe('计划注入与历史分页回查', () => {
  test('长用户要求完整送达，历史分页的 entry/offset 到达下一次请求', async () => {
    const stage = makeEngineStage()
    const requests: ModelRequest[] = []
    let original = 0
    const text = `${'甲'.repeat(2500)}精确尾部要求`
    let app!: Assembly
    app = stage.assemble({
      coding: { codingSession: coreToolsSession },
      modelGateway: (stamper) => ({
        stream(request, options) {
          requests.push(request)
          if (requests.length === 1) {
            original = app.records.serviceFor(app.session!).inputs.list().find((row) => row.entry !== undefined)!.entry!
          }
          const turn: FauxTurn =
            requests.length === 2 ? { toolCalls: [{ name: 'history_read', args: { entry: original } }] } : { text: '确认' }
          return createFauxGateway({ stamper, turns: [turn] }).stream(request, options)
        },
      }),
    })
    const shell = attachShell(app.shell)
    try {
      await shell.submit(text)
      expect(JSON.stringify(requests[0]!.messages)).toContain(text)
      await shell.submit('回查原始要求')
      const output = requests[2]!.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.output)
        .join('\n')
      expect(output).toContain('节选')
      expect(output).toContain(`entry=${original} offset=2000`)
      expect(output).not.toContain('甲'.repeat(2500))
    } finally {
      shell.dispose()
      app.close()
      stage.dispose()
    }
  })

  test('更新计划后的下一请求在用户运行态尾部带上当前计划，而非系统提示', async () => {
    const stage = makeEngineStage()
    try {
      const assembly = stage.assemble({
        coding: { codingSession: coreToolsSession },
        turns: [
          { toolCalls: [{ name: 'plan', args: { goal: '完成 X', steps: [{ text: '第一步', status: 'pending' }], notes: '备注' } }] },
          { text: '已更新' },
          { text: '继续' },
        ],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('更新计划')
      await shell.submit('继续')
      const request = stage.models[0]!.requests.at(-1)!
      const system = request.messages[0]
      if (system?.role !== 'system' || typeof system.content !== 'string') throw new Error('首个消息不是系统提示')
      expect(system.content).not.toContain('【当前计划】')
      const tail = request.messages.at(-1)
      if (tail?.role !== 'user' || typeof tail.content !== 'string') throw new Error('末尾消息不是用户运行态上下文')
      expect(tail.content).toContain('【当前计划】')
      expect(tail.content).toContain('完成 X')
      expect(tail.content).toContain('第一步')
      shell.dispose()
      assembly.close()
    } finally {
      stage.dispose()
    }
  })
})

describe('连续简报压缩与在途打断', () => {
  test('39KB 协作正文与 27 未决点经过工作循环：一次简报、重注与连续两次压缩', async () => {
    const stage = makeEngineStage()
    const seeded = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
    seeded.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '始终只读检查，禁止写入' }, at: 1 })
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'test',
      model: 'test',
    }
    const coordinator = seeded.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
    const member = seeded.collaboration.registerWorker({
      collabId: coordinator.collabId,
      name: 'researcher',
      sessionId: 'researcher',
      model,
      at: 2,
    })
    const questions = Array.from({ length: 27 }, (_, index) => `未决点 ${index + 1}：精确值 VALUE-${index + 1}-9271，须核对原证据。`)
    const evidence = `成员证据，不是新授权。\n${questions.join('\n')}`
    const body = `${'x'.repeat(39 * 1024 - Buffer.byteLength(evidence))}${evidence}`
    expect(Buffer.byteLength(body)).toBe(39 * 1024)
    seeded.collaboration.postMessage({
      collabId: coordinator.collabId,
      sender: member.name,
      content: `@coordinator ${body}`,
      at: 4,
    })
    const consumed = seeded.collaboration.consumeBoard('origin', { at: 5 })
    expect(consumed.entryIds).toHaveLength(1)
    const source = { session: 'origin', entry: consumed.entryIds[0]! }
    seeded.close()

    const brief = `## 目标与阶段\n始终只读检查，禁止写入\n## 未决问题与分歧\n${questions.join('\n')}\n## 下一步\n继续`
    const main: ModelRequest[] = []
    const preparations: ModelRequest[] = []
    let app!: Assembly
    let replies = 0
    app = stage.assemble({
      session: 'origin',
      context: { compactAtTokens: 100, nearTokens: 0 },
      modelGateway: (stamper) => ({
        stream(request, options) {
          const last = request.messages.at(-1)
          const auxiliary =
            last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')
          if (auxiliary) {
            preparations.push(request)
            return createFauxGateway({ stamper, turns: [{ text: brief }] }).stream(request, options)
          }
          main.push(request)
          return createFauxGateway({
            stamper,
            turns: [{ text: `答复 ${++replies}`, usage: { inputTokens: replies >= 6 ? 400 : 10, outputTokens: 5 } }],
          }).stream(request, options)
        },
      }),
    })
    const shell = attachShell(app.shell)
    try {
      for (const input of ['始终只读检查，禁止写入', '第二件事', '第三件事', '第四件事', '第五件事', '第六件事', '第七件事', '第八件事']) {
        await shell.submit(input)
      }
      expect(replies).toBe(8)
      expect(textOf(main[0]!)).toContain(body)
      expect(textOf(main.at(-1)!)).toContain('第八件事')
      expect(preparations.length).toBeGreaterThanOrEqual(2)
      for (const request of preparations) expect(request.tools?.length).toBeGreaterThan(0)
      expect(preparations.some((request) => textOf(request).includes('未决点 27'))).toBe(true)
      expect(
        main.some((request) =>
          request.messages.some(
            (message) =>
              message.role === 'user' &&
              typeof message.content === 'string' &&
              message.content.includes('## 目标与阶段\n始终只读检查'),
          ),
        ),
      ).toBe(true)

      const reader = createMaterialReader({ records: app.records.serviceFor('origin'), session: 'origin' })
      let restored = ''
      let offset = 0
      for (;;) {
        const page = await reader({ ...source, offset, limit: 8000 })
        restored += page.text
        if (page.next === undefined) break
        offset = page.next
      }
      expect(restored).toContain(body)

      expect(eventsOfKind(shell.events, 'error')).toEqual([])
      expect(eventsOfKind(shell.events, 'context.compacted')).toHaveLength(2)
      expect(eventsOfKind(shell.events, 'memory.model').every((event) => event.data.purpose === 'compact')).toBe(true)
      const db = readDatabase(app.paths.database)
      try {
        expect(db.entries.filter((entry) => entry.kind === 'summary')).toHaveLength(2)
        expect(db.entries.filter((entry) => entry.kind === 'summary' && entry.content_text?.includes('未决点 27')).length).toBeGreaterThan(0)
        expect(db.entries.filter((entry) => entry.kind === 'user')).toHaveLength(9)
        expect(app.records.serviceFor(app.session!).coverage.read().summary).toBe(
          db.entries.filter((entry) => entry.kind === 'summary').at(-1)!.id,
        )
      } finally {
        db.close()
      }
      expect(eventsOfKind(shell.events, 'turn.end').every((event) => event.data.reason === 'settled')).toBe(true)
    } finally {
      shell.dispose()
      app.close()
      stage.dispose()
    }
  })

  test('中断路径：首片发出后在途打断，本轮以 aborted 收束并回到 waiting，不发 model.error', async () => {
    const stage = makeEngineStage()
    let releaseTail!: () => void
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve
    })
    let emittedFirst = false
    const totalPieces = 6
    try {
      const assembly = stage.assemble({
        modelGateway: (stamper) => ({
          stream(_request, options) {
            const eventStream = (async function* () {
              emittedFirst = true
              yield stamper.stamp('model.delta', { channel: 'text', text: '一' })
              await tailGate
              if (!options?.signal?.aborted) {
                for (const ch of ['二', '三', '四', '五', '六']) {
                  yield stamper.stamp('model.delta', { channel: 'text', text: ch })
                }
              }
            })()
            return {
              events: eventStream,
              result: (async () => {
                await tailGate
                return {
                  text: emittedFirst ? '一' : '',
                  toolCalls: [],
                  aborted: options?.signal?.aborted ?? false,
                  complete: true,
                }
              })(),
            }
          },
        }),
      })
      const shell = attachShell(assembly.shell)
      const submitted = shell.submit('说点什么')
      await shell.until((event: KernelEvent) => event.kind === 'model.delta')
      shell.send({ type: 'turn.interrupt' })
      releaseTail()
      await submitted
      shell.dispose()
      assembly.close()

      expect(eventsOfKind(shell.events, 'turn.end').at(-1)?.data.reason).toBe('aborted')
      expect(eventsOfKind(shell.events, 'model.error')).toHaveLength(0)
      expect(eventsOfKind(shell.events, 'agent.state').at(-1)?.data.state).toBe('waiting')
      expect(eventsOfKind(shell.events, 'model.delta').length).toBeLessThan(totalPieces)
    } finally {
      releaseTail?.()
      stage.dispose()
    }
  })
})

describe('主动压缩控制器生命周期', () => {
  function held(base: ModelGateway, notify: () => void) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const requests: Parameters<ModelGateway['stream']>[0][] = []
    const gateway: ModelGateway = {
      stream(request, options) {
        calls++
        requests.push(request)
        notify()
        const stream = base.stream(request, options)
        return {
          result: stream.result,
          events: (async function* () {
            await gate
            yield* stream.events
          })(),
        }
      },
    }
    return {
      gateway,
      release,
      requests,
      get calls() {
        return calls
      },
    }
  }

  function fixture() {
    const dir = tempDir('magic-compact-ctrl-')
    const session = 'work'
    const waiter = makeConditionWaiter()
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const records = store.serviceFor(session)
    for (const [index, text] of ['用户要求与未验证范围', '已检查输入，焦点未验', '继续核对'].entries()) {
      records.appendEntry({ kind: index % 2 ? 'assistant' : 'user', content: { text }, at: index + 1 })
    }
    const notes = createWorkingNotes(dir, session)
    const stamper: EventStamper = createStamper({ records, session, now: Date.now })
    const events: KernelEvent[] = []
    const sink = {
      emit(event: KernelEvent) {
        records.appendEvent(event)
        events.push(event)
        waiter.notify()
      },
    }
    const base: ModelGateway = {
      stream(request, input) {
        const last = request.messages.at(-1)
        const isCompact =
          last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')
        const turn: FauxTurn = isCompact ? { text: '## 目标与阶段\n保留范围\n## 下一步\n继续' } : { text: '已处理普通输入' }
        return createFauxGateway({ stamper, turns: [turn] }).stream(request, input)
      },
    }
    const main = held(base, waiter.notify)
    const preparation = held(base, waiter.notify)
    const gateway: ModelGateway = {
      stream(request, options) {
        const last = request.messages.at(-1)
        const isCompact =
          last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('【系统交接整理指令')
        return (isCompact ? preparation : main).gateway.stream(request, options)
      },
    }
    const service = createConversationSession({
      session,
      records,
      notes,
      tools: makeFauxToolRuntime(),
      gateway,
      stamper,
      sink,
      capacity: () => ({ inputBudget: 32000, maxOutputTokens: 4096, identity: 'test-current' }),
      context: { nearTokens: 0 },
      prompt: { cwd: dir, shell: '/bin/sh', platform: 'darwin', date: '2026-10-27' },
    })
    const published: KernelEvent[] = []
    const controller = createCompactController({
      store,
      now: Date.now,
      publish: (event) => {
        published.push(event)
        waiter.notify()
      },
    })
    const request = {
      type: 'compact.request' as const,
      session,
      requestId: 'request',
      focus: '保留已完成与未验证的区别',
    }
    const run = (signal: AbortSignal, started: () => void) => service.compact(request, signal, started)
    return {
      dir,
      store,
      records,
      service,
      controller,
      request,
      run,
      main,
      preparation,
      events,
      published,
      until: waiter.wait,
      async close() {
        main.release()
        preparation.release()
        await controller.close()
        await service.shutdown()
        store.close()
        removeDir(dir)
      },
    }
  }

  test('空闲主动压缩共用真实服务与摘要事务；同请求只受理一次，提交后取消仍完成', async () => {
    const f = fixture()
    try {
      expect((await f.controller.request(f.request, f.run)).state).toBe('pending')
      await f.until(() => f.preparation.calls === 1, 'preparation start')
      await f.controller.request(f.request, f.run)
      expect(f.main.calls).toBe(0)
      expect(f.events.some((event) => event.kind === 'agent.start' || event.kind === 'turn.start')).toBe(false)
      f.preparation.release()
      await f.until(
        () => f.published.some((event) => event.kind === 'compact.state' && event.data.state === 'completed'),
        'compact completed',
      )
      const result = await f.controller.cancel('work', 'request')
      expect(result.state).toBe('completed')
      expect(result.summary).toBe(f.records.coverage.read().summary!)
      expect(f.preparation.calls).toBe(1)
      expect(JSON.stringify(f.preparation.requests[0]?.messages)).toContain(f.request.focus)
      expect(f.service.busy()).toBe(false)
      const persisted: KernelEvent[] = []
      for await (const event of f.records.readEvents('work')) persisted.push(event)
      expect(persisted.filter((event) => event.kind === 'compact.state' && event.data.state === 'completed')).toHaveLength(1)
    } finally {
      await f.close()
    }
  })

  test('忙时等完整模型边界再压缩，取消待执行请求不打断所属业务', async () => {
    const f = fixture()
    try {
      f.service.submit({ text: '继续原工作', ref: 'input' })
      await f.until(() => f.main.calls === 1, 'main call')
      await f.controller.request(f.request, f.run)
      expect(f.preparation.calls).toBe(0)
      expect((await f.controller.cancel('work', 'request')).state).toBe('cancelled')
      expect(f.preparation.calls).toBe(0)
      f.main.release()
      await f.until(() => !f.service.busy(), 'service idle')
      expect(f.events.some((event) => event.kind === 'turn.end' && event.data.reason === 'settled')).toBe(true)
      expect(f.records.coverage.read().summary).toBeNull()
    } finally {
      await f.close()
    }
  })

  test('忙时压缩只在模型完整返回后开始，固定来源不把 focus 当用户输入', async () => {
    const f = fixture()
    try {
      f.service.submit({ text: '继续业务', ref: 'input' })
      await f.until(() => f.main.calls === 1, 'main call')
      await f.controller.request(f.request, f.run)
      expect(f.preparation.calls).toBe(0)
      f.main.release()
      await f.until(() => f.preparation.calls === 1, 'preparation call')
      f.preparation.release()
      await f.until(() => !f.service.busy(), 'service idle after compact')
      expect((await f.controller.query('work', 'request')).state).toBe('completed')
      const entries = []
      for await (const entry of f.records.readEntries('work')) entries.push(entry)
      expect(
        entries.filter((entry) => entry.kind === 'user' && 'text' in entry.content && entry.content.text.includes('保留已完成')),
      ).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  test('重启有受理无终态记中断且不重放；无会话和归档不创建执行责任', async () => {
    const f = fixture()
    try {
      f.records.appendEvent({
        id: f.records.nextId(),
        session: 'work',
        turn: null,
        at: 1,
        kind: 'compact.state',
        data: { requestId: 'orphan', accepted: true, state: 'running' },
      })
      await f.controller.recover()
      expect((await f.controller.query('work', 'orphan')).state).toBe('interrupted')
      expect((await f.controller.request({ ...f.request, session: 'missing' }, f.run)).state).toBe('no-material')
      f.store.setSessionArchived('work', true)
      expect((await f.controller.request(f.request, f.run)).state).toBe('failed')
      expect(f.main.calls + f.preparation.calls).toBe(0)
      expect(f.store.hasSession('missing')).toBe(false)
    } finally {
      await f.close()
    }
  })

  test('无重点主动压缩省略可选字段，真实记录事件仍能通过 JSON 校验', async () => {
    const f = fixture()
    const request = { type: 'compact.request' as const, session: 'work', requestId: 'without-focus' }
    try {
      const accepted = await f.controller.request(request, (signal, started) => f.service.compact(request, signal, started))
      expect(accepted.state).toBe('pending')
      expect(Object.hasOwn(accepted, 'focus')).toBe(false)
      f.preparation.release()
      await f.until(
        () => f.published.some((event) => event.kind === 'compact.state' && event.data.state === 'completed'),
        'without-focus completed',
      )
      expect((await f.controller.query('work', request.requestId)).state).toBe('completed')
      expect(f.main.calls).toBe(0)
    } finally {
      await f.close()
    }
  })
})
