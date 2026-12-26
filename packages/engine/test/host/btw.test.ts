import { describe, expect, test } from 'bun:test'
import type { EventDataOf, KernelEvent } from '@magic/protocol'
import { newRunRecord, refresh, type ManagerToExecutor } from '../../src/index.ts'
import {
  BTW_MAX_CHUNK_CHARS,
  createBtwController,
  createBtwStreamSender,
  splitBtwDelta,
} from '../../src/host/btw.ts'
import { createExecutorControl, type Executor } from '../../src/host/executor-control.ts'
import { READONLY_COMMANDS } from '../../src/host/manager/commands-read.ts'

function fakeExecutor(gen: number, session: string, ready = true): {
  readonly executor: Executor
  readonly sent: ManagerToExecutor[]
} {
  const sent: ManagerToExecutor[] = []
  const run = newRunRecord({ gen, session, startedAt: 1, explicit: false })
  refresh(run, 1)
  run.ready = ready
  const executor: Executor = {
    ledger: { list: () => [] } as never,
    network: {} as never,
    gen,
    executionId: `${gen}-exec`,
    run,
    spawned: { onExit: () => () => {}, cancel: () => {}, kill: () => {} } as never,
    exited: false,
    link: {
      send: (message) => {
        sent.push(message as ManagerToExecutor)
        return true
      },
      onMessage() {},
      onClose() {},
      close() {},
      get closed() {
        return false
      },
    },
    diagnostic: () => {},
  }
  return { executor, sent }
}

describe('Engine 旁路快问路由、流式节流与冷唤醒排队', () => {
  test('READONLY_COMMANDS 放行 btw.ask / btw.cancel / btw.close 供只读观察终端并发使用', () => {
    expect(READONLY_COMMANDS.has('btw.ask')).toBe(true)
    expect(READONLY_COMMANDS.has('btw.cancel')).toBe(true)
    expect(READONLY_COMMANDS.has('btw.close')).toBe(true)
  })

  test('splitBtwDelta 与 createBtwStreamSender：超长块不劈裂 Emoji 代理对，终态前强制保序冲刷缓冲', () => {
    // 构造恰好卡在边界上的 Emoji 代理对（占 2 个 UTF-16 码元）
    const boundaryText = `${'a'.repeat(5)}😀${'b'.repeat(4)}`
    const parts = splitBtwDelta(boundaryText, 6)
    expect(parts.join('')).toBe(boundaryText)
    // 第 1 块退让到 5 个 'a'，绝不留孤立高位代理项
    expect(parts[0]).toBe('aaaaa')
    expect(parts[1]?.startsWith('😀')).toBe(true)

    const emitted: EventDataOf['btw.state'][] = []
    const sender = createBtwStreamSender({
      forkId: 'f-stream',
      requestId: 'r-stream',
      flushMs: 60_000,
      emit: (payload) => emitted.push(payload),
    })

    sender.onState({ forkId: 'f-stream', requestId: 'r-stream', state: 'thinking', model: 'sonnet' })
    sender.onState({ forkId: 'f-stream', requestId: 'r-stream', state: 'streaming', delta: '前半句，', model: 'sonnet' })
    sender.onState({ forkId: 'f-stream', requestId: 'r-stream', state: 'streaming', delta: '后半句。', model: 'sonnet' })
    // 尚未触发定时器，流式增量暂留在缓冲中
    expect(emitted.map((e) => e.state)).toEqual(['thinking'])

    // 终态到达时先保序冲刷已合并的 streaming 帧，再发 completed
    sender.onState({ forkId: 'f-stream', requestId: 'r-stream', state: 'completed', model: 'sonnet' })
    expect(emitted).toEqual([
      { forkId: 'f-stream', requestId: 'r-stream', state: 'thinking', model: 'sonnet' },
      { forkId: 'f-stream', requestId: 'r-stream', state: 'streaming', delta: '前半句，后半句。', model: 'sonnet' },
      { forkId: 'f-stream', requestId: 'r-stream', state: 'completed', model: 'sonnet' },
    ])

    // 超大单块立即冲刷且每帧 <= BTW_MAX_CHUNK_CHARS
    const hugeEmitted: EventDataOf['btw.state'][] = []
    const hugeSender = createBtwStreamSender({
      forkId: 'f-huge',
      requestId: 'r-huge',
      flushMs: 60_000,
      emit: (payload) => hugeEmitted.push(payload),
    })
    const giant = '中'.repeat(BTW_MAX_CHUNK_CHARS * 2 + 100)
    hugeSender.onState({ forkId: 'f-huge', requestId: 'r-huge', state: 'streaming', delta: giant })
    expect(hugeEmitted.length).toBe(3)
    expect(hugeEmitted.every((e) => (e.delta?.length ?? 0) <= BTW_MAX_CHUNK_CHARS)).toBe(true)
    expect(hugeEmitted.map((e) => e.delta).join('')).toBe(giant)
  })

  test('createBtwController：连接级定向投递、跨连接防劫持、单连接单 Fork 自动替换与断连/退役自毁', () => {
    const delivered = new Map<number, Extract<KernelEvent, { kind: 'btw.state' }>[]>()
    const closedOnExec: { gen: number; session: string; forkId: string }[] = []
    const btw = createBtwController({
      now: () => 100,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: (executor, session, forkId) => {
        closedOnExec.push({ gen: executor.gen, session, forkId })
      },
    })

    const { executor: exec1 } = fakeExecutor(1, 's-1')
    const { executor: exec2 } = fakeExecutor(2, 's-2')

    // 连接 1 绑定 fork-a
    expect(btw.bindFork({ forkId: 'fork-a', connId: 1, session: 's-1', executor: exec1, requestId: 'r1' })).toEqual({
      ok: true,
    })
    expect(btw.hasActiveForks(exec1)).toBe(true)

    // 连接 2 试图复用连接 1 的 fork-a 被硬拒绝，也无法越权关闭连接 1 的视窗
    expect(
      btw.bindFork({ forkId: 'fork-a', connId: 2, session: 's-1', executor: exec1, requestId: 'r-hijack' }).ok,
    ).toBe(false)
    expect(btw.getForConn(2, 'fork-a')).toBeUndefined()
    expect(btw.closeFork('fork-a', 2)).toBe(false)

    // 状态严格只投递给连接 1
    btw.deliverState(exec1, { forkId: 'fork-a', requestId: 'r1', state: 'streaming', delta: '答复' })
    expect(delivered.get(1)?.length).toBe(1)
    expect(delivered.get(2)).toBeUndefined()

    // 连接 1 新开 fork-b 时自动关闭旧 fork-a
    expect(btw.bindFork({ forkId: 'fork-b', connId: 1, session: 's-1', executor: exec1, requestId: 'r2' })).toEqual({
      ok: true,
    })
    expect(closedOnExec).toEqual([{ gen: 1, session: 's-1', forkId: 'fork-a' }])

    // 连接 2 在 exec2 上发起 fork-c（尚未流出任何 token），随后 exec2 异常退场：客户端立即收到 beforeFirstToken=true 的失败通知
    expect(btw.bindFork({ forkId: 'fork-c', connId: 2, session: 's-2', executor: exec2, requestId: 'r-c1' })).toEqual({
      ok: true,
    })
    expect(btw.hasActiveForks(exec2)).toBe(true)
    btw.executorRetired(exec2, '进程退出')
    expect(btw.hasActiveForks(exec2)).toBe(false)
    expect(delivered.get(2)?.at(-1)?.data).toMatchObject({
      forkId: 'fork-c',
      requestId: 'r-c1',
      state: 'failed',
      beforeFirstToken: true,
    })

    // 连接 1 断开时立即回收 fork-b 并解除保活占用
    btw.dropConn(1)
    expect(btw.hasActiveForks(exec1)).toBe(false)
    expect(closedOnExec.at(-1)).toEqual({ gen: 1, session: 's-1', forkId: 'fork-b' })
  })

  test('executor-control：冷活跃会话 ready 前排队 btw.ask，支持就绪前取消/关窗剔除，ready 后保序补发', () => {
    const { executor, sent } = fakeExecutor(1, 's-cold', false)
    const control = createExecutorControl(() => {})

    control.btwAsk(executor, {
      t: 'btw.ask',
      session: 's-cold',
      forkId: 'fork-1',
      requestId: 'req-1',
      text: '将被就绪前取消的问题',
    })
    control.btwAsk(executor, {
      t: 'btw.ask',
      session: 's-cold',
      forkId: 'fork-2',
      requestId: 'req-2',
      text: '将被就绪前关窗的问题',
    })
    control.btwAsk(executor, {
      t: 'btw.ask',
      session: 's-cold',
      forkId: 'fork-3',
      requestId: 'req-3',
      text: '等待 ready 后真正发送的问题',
    })
    expect(sent).toHaveLength(0)

    expect(control.btwCancel(executor, { t: 'btw.cancel', session: 's-cold', forkId: 'fork-1', requestId: 'req-1' })).toBe(
      true,
    )
    control.btwClose(executor, { t: 'btw.close', session: 's-cold', forkId: 'fork-2' })

    executor.run.ready = true
    control.ready(executor)
    expect(sent).toEqual([
      {
        t: 'btw.ask',
        session: 's-cold',
        forkId: 'fork-3',
        requestId: 'req-3',
        text: '等待 ready 后真正发送的问题',
      },
    ])
  })
})
