/**
 * `ConversationService` —— 端口实现（判据 · 中断路径 · 回到等待输入）。
 *
 * 三件事钉在此处：
 * - **公开面**——装配期构造入参 → 端口实现；消费者按契约 `ConversationService` 取用；
 * - **状态转场**——`agent.start` / `agent.state{resumed|waiting}`：干活 / 回到等待输入；
 * - **中断语义**——在途打断以「中止」收束并回到等待；空闲时打断什么都不做
 *   （「空闲时 Ctrl+C ＝ 退出」由外壳发起——本域只保证中断语义正确）。
 *
 * 接线走测试台（`./support/harness.ts`）；脚本与替身同 `loop.test.ts`。
 */

import { describe, expect, test } from 'bun:test'
import type { KernelEvent } from '@magic/protocol'
import type { RecordsService } from '@magic/agent-core'
import type { FauxRecords } from '../support/faux/index.ts'
import { PromptVarsError } from '../../src/conversation/prompt/index.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import type { ConversationDeps, ConversationSession } from '../../src/conversation/service.ts'
import { makeLoopRuntime, makeStage, waitFor, waitUntilIdle } from './support/harness.ts'
import type { Stage } from './support/harness.ts'

/** 事件序列（只取 kind）——状态转场读起来最省事。 */
function kindsOf(stage: Stage, from = 0): readonly string[] {
  return stage.sink.events.slice(from).map((event) => event.kind)
}

/** 状态事件的状态值序（`agent.state` 的载荷）。 */
function statesOf(stage: Stage): readonly string[] {
  return stage.sink.byKind('agent.state').map((event) => event.data.state)
}

/** 端口实现的构造入参——与测试台的替身同源（见 harness 的 `ConversationDeps` 用法）。 */
function depsOf(stage: Stage, overrides: Partial<ConversationDeps> = {}): ConversationDeps {
  const runtime = makeLoopRuntime(stage)

  return {
    session: runtime.session,

    prompt: stage.promptVars,
    gateway: stage.gateway,
    tools: stage.toolDomain,
    records: stage.records,
    sink: stage.sink,
    stamper: stage.stamper,
    now: runtime.now,
    ...overrides,
  }
}

describe('ConversationService · 公开面', () => {
  test('端口实现可按契约取用（结构兼容由编译期钉住）', () => {
    const stage = makeStage()
    // 端口 `ConversationService` 归**会话主面**（`sessions.ts`）；本文件测的是
    // **一条会话的实例**（`ConversationSession`）——单会话那一半。
    const service: ConversationSession = createConversationSession(depsOf(stage))

    expect(typeof service.submit).toBe('function')
    expect(typeof service.interrupt).toBe('function')
  })

  test('提示词注入值缺项——构造期就报错，不静默降级送一份缺环境的提示词', () => {
    const stage = makeStage()

    let thrown: unknown
    try {
      createConversationSession(depsOf(stage, { prompt: { cwd: '  ', shell: '/bin/sh', platform: 'darwin', date: '2026-09-18' } }))
    } catch (error) {
      thrown = error
    }

    expect(thrown instanceof PromptVarsError).toBe(true)
    if (!(thrown instanceof PromptVarsError)) throw new Error('没抛 PromptVarsError')
    expect(thrown.missing).toEqual(['cwd'])
  })
})

describe('ConversationService · 状态转场', () => {
  test('交代一件事——起 · 干活 · 收束 · 回到等待输入', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })
    const service = createConversationSession(depsOf(stage))
    service.submit({ text: '你好' })

    // 端口是 `void`——工作异步跑，但状态转场**当场**发生（外壳据此立刻改界面）
    expect(kindsOf(stage).slice(0, 4)).toEqual(['input.settled','input.pending','agent.start','agent.state'])
    expect(statesOf(stage)).toEqual(['resumed'])

    await waitUntilIdle(stage.sink)

    expect(kindsOf(stage)).toEqual([
      'input.settled', // 持久受理在开工前。
      'input.pending',
      'agent.start',
      'agent.state', // resumed
      'message.user',
      'input.pending', // 原子消费后刷新。
      'turn.start',
      'model.call.start',
      'model.delta',
      'input.settled', // 请求带入有实际响应事实后才确认。
      'input.pending',
      'model.call.end',
      'message.assistant',
      'turn.end',
      'agent.state', // waiting——收束后回到等待输入
    ])
    expect(statesOf(stage)).toEqual(['resumed', 'waiting'])
  })

  test('`agent.start` 只在首次开工前发一次（构造期不发——外壳那时还没订上）', async () => {
    const stage = makeStage({ turns: [{ text: '一' }, { text: '二' }] })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '第一件' })
    await waitUntilIdle(stage.sink)
    service.submit({ text: '第二件' })
    await waitUntilIdle(stage.sink)

    expect(stage.sink.byKind('agent.start')).toHaveLength(1)
    expect(statesOf(stage)).toEqual(['resumed', 'waiting', 'resumed', 'waiting'])
  })
})

describe('ConversationService · 排队', () => {
  test('干活时又来一件——排队，收束后接着跑（一次只干一件）', async () => {
    const stage = makeStage({
      turns: [{ text: '回第一件' }, { text: '回第二件' }],
      stepDelayMs: 1, // 留出「边跑边交代」的窗口
    })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '第一件' })
    service.submit({ text: '第二件', purpose:'next' }) // 明确下一件不混在当前补充。

    await waitUntilIdle(stage.sink)

    // 两件都跑了、按序，且第二件不会另起一段工作（`resumed` 只发过一次）
    expect(stage.sink.byKind('message.user')).toHaveLength(2)
    expect(stage.records.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.content)).toEqual([
      { text: '第一件' },
      { text: '第二件' },
    ])
    expect(statesOf(stage)).toEqual(['resumed', 'waiting'])
    expect(stage.sink.byKind('turn.end').map((event) => event.data.reason)).toEqual([
      'settled',
      'settled',
    ])
  })
})

describe('ConversationService · 中断', () => {
  test('在途打断——本轮以「中止」收束，随后回到等待输入', async () => {
    const stage = makeStage({ turns: [{ text: ['一', '二', '三', '四'] }], stepDelayMs: 2 })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '说点长的' })
    await waitFor(
      () => (stage.sink.byKind('model.delta').length >= 1 ? true : undefined),
      '第一条正文增量',
    )

    service.interrupt()
    await waitUntilIdle(stage.sink)

    expect(stage.sink.byKind('turn.end').map((event) => event.data.reason)).toEqual(['aborted'])
    expect(statesOf(stage)).toEqual(['resumed', 'waiting'])
  })

  test('打断：排队中的交代**保留并标为未执行**——「停下」就是停下，但也不丢', async () => {
    const stage = makeStage({ turns: [{ text: ['一', '二', '三', '四'] }], stepDelayMs: 2 })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '头一件' })
    service.submit({ text: '还没轮到的那件', ref: 'draft-2', purpose:'next' })
    await waitFor(
      () => (stage.sink.byKind('model.delta').length >= 1 ? true : undefined),
      '第一条正文增量',
    )

    service.interrupt()
    await waitUntilIdle(stage.sink)

    // ① **不在停止后继续消费**：排队的第二件没跑（记录里只有第一件）
    expect(stage.records.entries.map((entry) => entry.content)).toEqual([{ text: '头一件' }])
    expect(stage.sink.byKind('turn.end').map((event) => event.data.reason)).toEqual(['aborted'])

    // ② **标为未执行 ＋ 保留**：逐条配对一条终态，且那句话说得出它是什么
    //    （从前那句是「请重新发送」——把一份留着的交代说成了一次丢失，用户得重打一遍）
    const receipts = stage.sink.byKind('input.settled')
    expect(receipts.filter(event=>event.data.ref==='draft-2'&&event.data.stage==='accepted')).toHaveLength(1)
    expect(stage.records.inputs.get('draft-2')).toMatchObject({state:'pending',purpose:'next'})
    const settled = receipts.filter(event=>event.data.ref==='draft-2'&&event.data.ok===false)
    expect(settled).toHaveLength(1)
    expect(settled[0]?.data.ok).toBe(false)
    expect(settled[0]?.data.reason).toContain('未执行')
    expect(settled[0]?.data.reason).not.toContain('请重新发送')
    expect(stage.sink.byKind('error')).toHaveLength(0) // 它不是错误，是「还没轮到」
  })

  test('停下之后接着交代：留着的那几条**不跟着跑**', async () => {
    const stage = makeStage({
      turns: [{ text: ['一', '二', '三', '四'] }, { text: '回新那一件' }],
      stepDelayMs: 2,
    })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '头一件' })
    service.submit({ text: '还没轮到的那件', ref: 'draft-2', purpose:'next' })
    await waitFor(
      () => (stage.sink.byKind('model.delta').length >= 1 ? true : undefined),
      '第一条正文增量',
    )
    service.interrupt()
    await waitUntilIdle(stage.sink)

    // 用户重新交代了一句——**那一条留着的不会跟着走**（要跑只有重新交代这条路）
    service.submit({ text: '重新交代的那一句' })
    await waitUntilIdle(stage.sink)

    expect(
      stage.records.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.content),
    ).toEqual([{ text: '头一件' }, { text: '重新交代的那一句' }])
  })

  test('空闲时打断——什么都不发生（空闲时的 Ctrl+C ＝ 退出，归外壳发起）', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })
    const service = createConversationSession(depsOf(stage))

    service.interrupt()

    expect(stage.sink.events).toEqual([])
    // 打断过之后照常能干活（不是一次性开关）
    service.submit({ text: '你好' })
    await waitUntilIdle(stage.sink)
    expect(stage.sink.byKind('turn.end').map((event) => event.data.reason)).toEqual(['settled'])
  })
})

describe('ConversationService · 兜底', () => {
  test('记录写炸——发 `error` 且回到等待输入（不静默、不挂死）', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })
    const service = createConversationSession(depsOf(stage, { records: brokenRecords(stage.records) }))

    service.submit({ text: '你好' })
    await waitUntilIdle(stage.sink)

    expect(statesOf(stage)).toEqual(['resumed', 'waiting'])
    const errors = stage.sink.byKind('error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.data.message).toContain('库写坏了')
  })
})

describe('ConversationService · inserts 排空、compact 与队列合并边界', () => {
  test('tool halt 后到达的 insert 仍会被 drain 消费，且 compact 不会死锁', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'pause' } }] },
        { text: '已处理插队输入' },
        { text: '压缩摘要' },
      ],
      handlers: {
        exec: async () => {
          await toolGate
          return { ok: true, output: 'halted', halt: true }
        },
      },
    })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '首轮', ref: 'first' })
    await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, '工具已进入执行')

    service.submit({ text: '插队补充', ref: 'ins-1', insert: true })
    const ac = new AbortController()
    let started = false
    const compactPromise = service.compact({ requestId: 'cmp-1' }, ac.signal, () => { started = true })

    releaseTool()
    const compactState = await compactPromise
    await waitUntilIdle(stage.sink)

    expect(stage.records.entries.filter(e => e.kind === 'user').map(e => e.content)).toEqual([
      { text: '首轮' },
      { text: '插队补充' },
    ])
    expect(started || compactState.state === 'no-material' || compactState.state === 'completed').toBe(true)
    expect(compactState.state).not.toBe('failed')
    expect(service.busy()).toBe(false)
  })

  test('mergedExtras 合并前重读账本最新内容：保留编辑后的正文，且改成非纯文本后不再并入', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'hold' } }] },
        { text: '第一轮收束' },
        { text: '处理合并' },
        { text: '处理单独一条' },
      ],
      handlers: {
        exec: async () => {
          await toolGate
          return { ok: true, output: 'ok' }
        },
      },
    })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '初始', ref: 'r0' })
    await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, '首轮工具执行中')

    service.submit({ text: 'head', ref: 'r1' })
    service.submit({ text: 'old-extra', ref: 'r2' })
    service.submit({ text: 'was-mergeable', ref: 'r3' })

    const r2 = stage.records.inputs.get('r2')!
    stage.records.inputs.edit('r2', r2.revision, { text: 'edited-extra' })
    const r3 = stage.records.inputs.get('r3')!
    stage.records.inputs.edit('r3', r3.revision, { text: 'now-notice', notice: true })

    releaseTool()
    await waitUntilIdle(stage.sink)

    const users = stage.records.entries.filter(e => e.kind === 'user').map(e => ('text' in e.content ? e.content.text : ''))
    expect(users).toEqual(['初始', 'head\n\nedited-extra', 'now-notice'])
  })

  test('mergedExtras 已附加后遇到模型报错或中止时，不再回队也不被误标为未执行', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'hold' } }] },
        { text: '第一轮结束' },
        { error: { tier: 'terminal', message: '模型出错' } },
      ],
      handlers: {
        exec: async () => {
          await toolGate
          return { ok: true, output: 'ok' }
        },
      },
    })
    const service = createConversationSession(depsOf(stage))

    service.submit({ text: '开场', ref: 'r0' })
    await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, '首轮工具执行中')
    service.submit({ text: 'head', ref: 'r1' })
    service.submit({ text: 'extra', ref: 'r2' })

    releaseTool()
    await waitUntilIdle(stage.sink)

    expect(stage.records.inputs.get('r2')?.state).toBe('consumed')
    const r2Failures = stage.sink.byKind('input.settled').filter(e => e.data.ref === 'r2' && e.data.ok === false)
    expect(r2Failures).toHaveLength(0)
  })

  test('mergedExtras 首条在落账前被拒绝时，后续合并行放回队首继续执行', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
    let refuseNextHead = false
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'hold' } }] },
        { text: '首轮完成' },
        { text: '后续行完成' },
      ],
      handlers: {
        exec: async () => {
          await toolGate
          return { ok: true, output: 'ok' }
        },
      },
    })
    const service = createConversationSession(depsOf(stage, {
      collaboration: {
        context: async () => undefined,
        consume: async () => false,
        requested: () => {},
        admit: () => {
          if (refuseNextHead) {
            refuseNextHead = false
            return '暂不准入首条'
          }
          return undefined
        },
      },
    }))

    service.submit({ text: '开场', ref: 'r0' })
    await waitFor(() => stage.tools.calls.length === 1 ? true : undefined, '首轮工具执行中')
    service.submit({ text: 'head', ref: 'r1' })
    service.submit({ text: 'extra', ref: 'r2' })
    await waitFor(() => stage.records.inputs.get('r2')?.state === 'pending' ? true : undefined, '两条已排队')
    // 跳过 r0 第二轮收束时的 admit 检查：仅在 r1 的 prepareInput 阶段触发一次拒绝。
    const origGet = stage.records.inputs.get
    stage.records.inputs.get = (ref: string) => {
      if (ref === 'r1') refuseNextHead = true
      const row = origGet(ref)
      return row
    }

    releaseTool()
    await waitUntilIdle(stage.sink)
    stage.records.inputs.get = origGet

    expect(stage.records.inputs.get('r1')?.state).toBe('failed')
    expect(stage.records.inputs.get('r2')?.state).toBe('included')
    expect(stage.records.entries.filter(e => e.kind === 'user').map(e => ('text' in e.content ? e.content.text : ''))).toEqual([
      '开场',
      'extra',
    ])
  })
})

/** 记录桩：写入即炸——验内核自身异常的就近兜底（库坏掉时不许静默）。 */
function brokenRecords(base: FauxRecords): RecordsService {
  return {
    get coverage() { return base.coverage },
    get inputs() { return base.inputs },
    get collaboration() { return base.collaboration },
    get blobs() {
      return base.blobs
    },
    nextId: (): number => base.nextId(),
    allocateTurn: (at) => base.allocateTurn(at),
    endTurn: (...args) => base.endTurn(...args),
    beginStep: (...args) => base.beginStep(...args),
    endStep: (...args) => base.endStep(...args),
    appendEntry: () => {
      throw new Error('库写坏了')
    },
    appendEvent: (event: KernelEvent): void => base.appendEvent(event),
    readEntries: (session, range) => base.readEntries(session, range),
    readEntriesBack: (session, before, limit) => base.readEntriesBack(session, before, limit),
    readEvents: (session) => base.readEvents(session),
    scanInFlight: (session) => base.scanInFlight(session),
    readPlan: (session) => base.readPlan(session),
    writePlan: (session, snapshot) => base.writePlan(session, snapshot),
    listSessions: () => base.listSessions(),
  }
}
