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

  test('并发防重入覆盖、单会话双 Fork 容量淘汰/拒止、协作子会话 workRoot 联动归档与冷唤醒 pendingWake 取消', () => {
    const delivered = new Map<number, Extract<KernelEvent, { kind: 'btw.state' }>[]>()
    const closedOnExec: { session: string; forkId: string }[] = []
    const btw = createBtwController({
      now: () => 200,
      workRoot: (session) => (session.startsWith('worker-') ? 'collab-root' : session),
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: (_executor, session, forkId) => {
        closedOnExec.push({ session, forkId })
      },
    })

    const { executor: exec1 } = fakeExecutor(1, 's-cap')

    // 1) 同一连接在 r1 尚未结束时重入发送 r2：拒绝覆盖 activeRequestId，后续归档仍能准确结算 r1
    expect(btw.bindFork({ forkId: 'f1', connId: 1, session: 's-cap', executor: exec1, requestId: 'r1' })).toEqual({
      ok: true,
    })
    btw.deliverState(exec1, { forkId: 'f1', requestId: 'r1', state: 'streaming', delta: '有效首字' })
    const reentrant = btw.bindFork({ forkId: 'f1', connId: 1, session: 's-cap', executor: exec1, requestId: 'r2' })
    expect(reentrant.ok).toBe(false)

    // 2) 单会话 2 个活跃流式生成中（conn 1 + conn 2），第 3 个连接尝试加入被拒绝，不静默抹除前两者记忆
    expect(btw.bindFork({ forkId: 'f2', connId: 2, session: 's-cap', executor: exec1, requestId: 'r2-conn2' })).toEqual(
      { ok: true },
    )
    const thirdActive = btw.bindFork({
      forkId: 'f3',
      connId: 3,
      session: 's-cap',
      executor: exec1,
      requestId: 'r3-conn3',
    })
    expect(thirdActive.ok).toBe(false)

    // 当 conn 2 完成当前轮变为空闲后，conn 3 再次请求 -> 淘汰空闲的 f2 并向 conn 2 发送显式 failed 回收通知
    btw.deliverState(exec1, { forkId: 'f2', requestId: 'r2-conn2', state: 'completed' })
    expect(
      btw.bindFork({ forkId: 'f3', connId: 3, session: 's-cap', executor: exec1, requestId: 'r3-conn3' }),
    ).toEqual({ ok: true })
    expect(closedOnExec).toContainEqual({ session: 's-cap', forkId: 'f2' })
    expect(delivered.get(2)?.at(-1)?.data).toMatchObject({
      forkId: 'f2',
      requestId: '',
      state: 'failed',
    })

    // 归档 s-cap：仍在途流式的 conn 1 (r1, beforeFirstToken=false) 与 conn 3 (r3-conn3, beforeFirstToken=true) 均收到准确终态
    btw.dropSession('s-cap', '会话已归档')
    expect(delivered.get(1)?.at(-1)?.data).toMatchObject({
      forkId: 'f1',
      requestId: 'r1',
      state: 'failed',
      beforeFirstToken: false,
      reason: '会话已归档',
    })
    expect(delivered.get(3)?.at(-1)?.data).toMatchObject({
      forkId: 'f3',
      requestId: 'r3-conn3',
      state: 'failed',
      beforeFirstToken: true,
      reason: '会话已归档',
    })

    // 3) 协作主会话 collab-root 归档时，自动清理并通知挂在 worker-sub-1 上的旁路分叉及 pendingWake
    const { executor: workerExec } = fakeExecutor(2, 'worker-sub-1')
    expect(
      btw.bindFork({
        forkId: 'f-worker',
        connId: 4,
        session: 'worker-sub-1',
        executor: workerExec,
        requestId: 'rw-1',
      }),
    ).toEqual({ ok: true })
    const wakeToken = btw.beginPendingWake({
      forkId: 'f-wake',
      connId: 5,
      session: 'worker-sub-2',
      requestId: 'rw-2',
    })
    expect(wakeToken.ok).toBe(true)
    if (!wakeToken.ok) return
    btw.dropSession('collab-root', '协作主会话已归档')
    expect(btw.consumePendingWake('f-wake', wakeToken.token)).toBe(false)
    expect(closedOnExec).toContainEqual({ session: 'worker-sub-1', forkId: 'f-worker' })
    expect(delivered.get(4)?.at(-1)?.data).toMatchObject({
      forkId: 'f-worker',
      requestId: 'rw-1',
      state: 'failed',
      reason: '协作主会话已归档',
    })
    expect(delivered.get(5)?.at(-1)?.data).toMatchObject({
      forkId: 'f-wake',
      requestId: 'rw-2',
      state: 'failed',
      beforeFirstToken: true,
      reason: '协作主会话已归档',
    })

    // 4) 冷唤醒 pendingWake 期间用户主动按 Esc 取消 -> 立即向客户端回传 cancelled 并使旧 wakeToken 失效
    const cancelToken = btw.beginPendingWake({
      forkId: 'f-cancel-wake',
      connId: 6,
      session: 's-cold-2',
      requestId: 'rc-1',
    })
    expect(cancelToken.ok).toBe(true)
    if (!cancelToken.ok) return
    expect(btw.cancelPendingWake(6, 'f-cancel-wake', 'rc-1')).toBe(true)
    expect(btw.consumePendingWake('f-cancel-wake', cancelToken.token)).toBe(false)
    expect(delivered.get(6)?.at(-1)?.data).toMatchObject({
      forkId: 'f-cancel-wake',
      requestId: 'rc-1',
      state: 'cancelled',
      beforeFirstToken: true,
    })
  })

  test('第 2 轮盲测回归：forkTerminated 终态自动回收控制器注册并释放 hasActiveForks 保活锁，淘汰与退役显式标记 forkTerminated', () => {
    const delivered = new Map<number, KernelEvent[]>()
    const btw = createBtwController({
      now: () => 5000,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: () => {},
    })

    const { executor: exec1 } = fakeExecutor(1, 's-term')
    expect(
      btw.bindFork({ forkId: 'f-ttl', connId: 10, session: 's-term', executor: exec1, requestId: 'r-ttl-1' }),
    ).toEqual({ ok: true })
    btw.deliverState(exec1, { forkId: 'f-ttl', requestId: 'r-ttl-1', state: 'completed' })
    expect(btw.hasActiveForks(exec1)).toBe(true)

    // Executor 侧 idleTtlMs 到期推送 forkTerminated: true -> Manager 转发给客户端并立即清理 forksById 以释放保活锁
    btw.deliverState(exec1, {
      forkId: 'f-ttl',
      requestId: '',
      state: 'failed',
      forkTerminated: true,
      reason: '旁路快问长时间无操作，视窗上下文已自动回收',
    })
    expect(btw.hasActiveForks(exec1)).toBe(false)
    expect(delivered.get(10)?.at(-1)?.data).toMatchObject({
      forkId: 'f-ttl',
      requestId: '',
      state: 'failed',
      forkTerminated: true,
    })

    // executorRetired 与 dropSession 推送的终止通知必须携带 forkTerminated: true
    expect(
      btw.bindFork({ forkId: 'f-retire', connId: 11, session: 's-term', executor: exec1, requestId: 'r-ret-1' }),
    ).toEqual({ ok: true })
    btw.executorRetired(exec1, '进程退出')
    expect(delivered.get(11)?.at(-1)?.data).toMatchObject({
      forkId: 'f-retire',
      requestId: 'r-ret-1',
      state: 'failed',
      forkTerminated: true,
      beforeFirstToken: true,
    })
  })

  test('第 4 轮盲测回归：首轮首字前失败或取消立即释放未落轮路由不挂死保活，已落轮空闲路由按 idleTtlMs 自动到期回收', async () => {
    const delivered = new Map<number, KernelEvent[]>()
    const closedOnExec: string[] = []
    const btw = createBtwController({
      now: () => 9000,
      idleTtlMs: 25,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: (_exec, session, forkId) => {
        closedOnExec.push(`${session}:${forkId}`)
      },
    })

    const { executor: exec1 } = fakeExecutor(1, 's-r4')

    // 1. 首轮在首字到达前失败（如 @missing.ts）：SideForkManager 不创建内存分叉，BtwController 必须同步释放 forksById 且不误标 forkTerminated
    expect(
      btw.bindFork({ forkId: 'f-empty-fail', connId: 21, session: 's-r4', executor: exec1, requestId: 'r-1' }),
    ).toEqual({ ok: true })
    expect(btw.hasActiveForks(exec1)).toBe(true)

    btw.deliverState(exec1, {
      forkId: 'f-empty-fail',
      requestId: 'r-1',
      state: 'failed',
      beforeFirstToken: true,
      reason: '找不到文件 missing.ts',
    })
    expect(btw.hasActiveForks(exec1)).toBe(false)
    expect(delivered.get(21)?.at(-1)?.data).toMatchObject({
      forkId: 'f-empty-fail',
      requestId: 'r-1',
      state: 'failed',
      beforeFirstToken: true,
    })
    const lastFailEv = delivered.get(21)?.at(-1)
    expect(lastFailEv?.kind === 'btw.state' ? lastFailEv.data.forkTerminated : undefined).toBeUndefined()

    // 首轮首字前取消同理立即释放
    expect(
      btw.bindFork({ forkId: 'f-empty-cancel', connId: 21, session: 's-r4', executor: exec1, requestId: 'r-2' }),
    ).toEqual({ ok: true })
    btw.deliverState(exec1, {
      forkId: 'f-empty-cancel',
      requestId: 'r-2',
      state: 'cancelled',
      beforeFirstToken: true,
    })
    expect(btw.hasActiveForks(exec1)).toBe(false)

    // 2. 首轮成功落定后，第 2 轮即使首字前失败仍保留第 1 轮上下文（不提前丢弃），并在 idleTtlMs 到期后兜底回收
    expect(
      btw.bindFork({ forkId: 'f-committed', connId: 22, session: 's-r4', executor: exec1, requestId: 'r-c1' }),
    ).toEqual({ ok: true })
    btw.deliverState(exec1, { forkId: 'f-committed', requestId: 'r-c1', state: 'streaming', delta: '答复一' })
    btw.deliverState(exec1, { forkId: 'f-committed', requestId: 'r-c1', state: 'completed' })
    expect(btw.hasActiveForks(exec1)).toBe(true)

    expect(
      btw.bindFork({ forkId: 'f-committed', connId: 22, session: 's-r4', executor: exec1, requestId: 'r-c2' }),
    ).toEqual({ ok: true })
    btw.deliverState(exec1, {
      forkId: 'f-committed',
      requestId: 'r-c2',
      state: 'failed',
      beforeFirstToken: true,
      reason: '材料读取失败',
    })
    expect(btw.hasActiveForks(exec1)).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(btw.hasActiveForks(exec1)).toBe(false)
    expect(closedOnExec).toContain('s-r4:f-committed')
    expect(delivered.get(22)?.at(-1)?.data).toMatchObject({
      forkId: 'f-committed',
      requestId: '',
      state: 'failed',
      forkTerminated: true,
    })
  })

  test('冷唤醒排队不提前销毁旧 Fork、容量拒止保留原 Fork、替换推送 forkTerminated 且空闲淘汰按 LRU 选择', () => {
    let clock = 100
    const delivered = new Map<number, Extract<KernelEvent, { kind: 'btw.state' }>[]>()
    const closedOnExec: string[] = []
    const btw = createBtwController({
      now: () => clock,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: (_exec, session, forkId) => {
        closedOnExec.push(`${session}:${forkId}`)
      },
    })

    const { executor: exec1 } = fakeExecutor(1, 's-lru')
    const { executor: exec2 } = fakeExecutor(2, 's-other')

    // 1. conn 1 在 s-lru 上占住 f1，conn 2 在 s-lru 上占住 f2（均在途）
    expect(btw.bindFork({ forkId: 'f1', connId: 1, session: 's-lru', executor: exec1, requestId: 'r1' })).toEqual({ ok: true })
    clock = 200
    expect(btw.bindFork({ forkId: 'f2', connId: 2, session: 's-lru', executor: exec1, requestId: 'r2' })).toEqual({ ok: true })

    // 2. conn 3 在 s-other 上已有 f3；发起到 s-lru 的 beginPendingWake 不得提前关停 f3
    clock = 300
    expect(btw.bindFork({ forkId: 'f3', connId: 3, session: 's-other', executor: exec2, requestId: 'r3' })).toEqual({ ok: true })
    const wakeTok = btw.beginPendingWake({ forkId: 'f4', connId: 3, session: 's-lru', requestId: 'r4' })
    expect(wakeTok.ok).toBe(true)
    if (!wakeTok.ok) return
    expect(btw.getForConn(3, 'f3')?.forkId).toBe('f3')
    expect(closedOnExec).toEqual([])

    // 3. s-lru 容量已满（2 个在途）时 bindFork(f4) 被拒，不得提前关停 conn 3 的 f3
    expect(btw.consumePendingWake('f4', wakeTok.token)).toBe(true)
    const rejected = btw.bindFork({ forkId: 'f4', connId: 3, session: 's-lru', executor: exec1, requestId: 'r4' })
    expect(rejected.ok).toBe(false)
    expect(btw.getForConn(3, 'f3')?.forkId).toBe('f3')
    expect(closedOnExec).toEqual([])

    // 4. f1 与 f2 均空闲，但 f1 最近一次活动晚于 f2（clock 600 vs 400）-> 淘汰 LRU 的 f2
    clock = 400
    btw.deliverState(exec1, { forkId: 'f2', requestId: 'r2', state: 'completed' })
    clock = 600
    btw.deliverState(exec1, { forkId: 'f1', requestId: 'r1', state: 'completed' })
    clock = 700
    expect(btw.bindFork({ forkId: 'f4', connId: 3, session: 's-lru', executor: exec1, requestId: 'r4' })).toEqual({ ok: true })
    expect(closedOnExec).toEqual(['s-lru:f2', 's-other:f3'])
    expect(delivered.get(2)?.at(-1)?.data).toMatchObject({
      forkId: 'f2',
      state: 'failed',
      forkTerminated: true,
    })
    // conn 3 替换为 f4 后，旧 f3 同步推送 forkTerminated: true
    expect(delivered.get(3)?.at(-1)?.data).toMatchObject({
      forkId: 'f3',
      requestId: 'r3',
      state: 'failed',
      forkTerminated: true,
      beforeFirstToken: true,
    })
  })

  test('重复同 requestId 不销毁在途 Fork、pendingWake 防跨连接劫持且发失败回滚路线并释放保活', () => {
    const delivered = new Map<number, Extract<KernelEvent, { kind: 'btw.state' }>[]>()
    const closedOnExec: string[] = []
    const btw = createBtwController({
      now: () => 1000,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: (_exec, session, forkId) => {
        closedOnExec.push(`${session}:${forkId}`)
      },
    })

    const { executor: exec1 } = fakeExecutor(1, 's-1')
    const { executor: exec2 } = fakeExecutor(2, 's-2')

    // 1. 同一 forkId + 同一 requestId 在途重入必须拒绝，且不得删除运行中路由
    expect(btw.bindFork({ forkId: 'f-dup', connId: 1, session: 's-1', executor: exec1, requestId: 'r-dup' })).toEqual({ ok: true })
    expect(btw.bindFork({ forkId: 'f-dup', connId: 1, session: 's-1', executor: exec1, requestId: 'r-dup' }).ok).toBe(false)
    expect(btw.getForConn(1, 'f-dup')?.activeRequestId).toBe('r-dup')
    expect(btw.hasActiveForks(exec1)).toBe(true)

    // 2. pendingWake 跨连接撞 forkId 拒止且不破坏原连接排队；bindFork 亦不删除他连接 pendingWake
    const wA = btw.beginPendingWake({ forkId: 'f-wake-own', connId: 2, session: 's-2', requestId: 'rw-a' })
    expect(wA.ok).toBe(true)
    if (!wA.ok) return
    expect(btw.beginPendingWake({ forkId: 'f-wake-own', connId: 3, session: 's-2', requestId: 'rw-b' }).ok).toBe(false)
    expect(btw.bindFork({ forkId: 'f-wake-own', connId: 3, session: 's-2', executor: exec2, requestId: 'rw-b' }).ok).toBe(false)
    expect(btw.consumePendingWake('f-wake-own', wA.token)).toBe(true)

    // 3. 同连接连续发起 pendingWake 时，为被覆盖的旧排队请求发送终态 failed
    const wFirst = btw.beginPendingWake({ forkId: 'f-old-w', connId: 4, session: 's-1', requestId: 'ro-1' })
    expect(wFirst.ok).toBe(true)
    const wSecond = btw.beginPendingWake({ forkId: 'f-new-w', connId: 4, session: 's-1', requestId: 'ro-2' })
    expect(wSecond.ok).toBe(true)
    expect(delivered.get(4)?.at(-1)?.data).toMatchObject({
      forkId: 'f-old-w',
      requestId: 'ro-1',
      state: 'failed',
      beforeFirstToken: true,
      forkTerminated: true,
    })

    // 4. 跨会话复用 forkId 仍受 MAX_BTW_FORKS_PER_SESSION 约束，且切换成功时通知旧会话 forkTerminated
    expect(btw.bindFork({ forkId: 'f-cap-2', connId: 5, session: 's-1', executor: exec1, requestId: 'rc-2' })).toEqual({ ok: true })
    expect(btw.bindFork({ forkId: 'f-reuse-s2', connId: 6, session: 's-2', executor: exec2, requestId: 'rs-2' })).toEqual({ ok: true })
    btw.deliverState(exec2, { forkId: 'f-reuse-s2', requestId: 'rs-2', state: 'completed' })
    expect(btw.bindFork({ forkId: 'f-reuse-s2', connId: 6, session: 's-1', executor: exec1, requestId: 'rs-to-s1' }).ok).toBe(false)
    btw.deliverState(exec1, { forkId: 'f-cap-2', requestId: 'rc-2', state: 'completed' })
    expect(btw.bindFork({ forkId: 'f-reuse-s2', connId: 6, session: 's-1', executor: exec1, requestId: 'rs-to-s1' })).toEqual({ ok: true })
    expect(closedOnExec).toContain('s-2:f-reuse-s2')
    expect(delivered.get(6)?.some((e) => e.session === 's-2' && e.data.forkId === 'f-reuse-s2' && e.data.forkTerminated === true)).toBe(true)

    // 5. executor-control 发送失败触发 onBtwSendFailed，释放路由与保活锁
    const failedCalls: string[] = []
    const control = createExecutorControl(() => {}, {
      onBtwSendFailed: (exec, frame) => {
        failedCalls.push(`${frame.forkId}:${frame.requestId}`)
        btw.deliverState(exec, {
          forkId: frame.forkId,
          requestId: frame.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '写通道失败',
        })
      },
    })
    const { executor: brokenExec } = fakeExecutor(9, 's-broken', false)
    brokenExec.link.send = () => false
    expect(btw.bindFork({ forkId: 'f-broken', connId: 7, session: 's-broken', executor: brokenExec, requestId: 'rb-1' })).toEqual({ ok: true })
    control.btwAsk(brokenExec, { t: 'btw.ask', session: 's-broken', forkId: 'f-broken', requestId: 'rb-1', text: 'q' })
    expect(btw.hasActiveForks(brokenExec)).toBe(true)
    brokenExec.run.ready = true
    control.ready(brokenExec)
    expect(failedCalls).toEqual(['f-broken:rb-1'])
    expect(btw.hasActiveForks(brokenExec)).toBe(false)
    expect(delivered.get(7)?.at(-1)?.data).toMatchObject({
      forkId: 'f-broken',
      requestId: 'rb-1',
      state: 'failed',
      beforeFirstToken: true,
    })
  })

  test('beginPendingWake 拒绝同连接在途 Fork 与重复 requestId；bindFork 仅在准入通过后取消同连接陈旧 pendingWakes', () => {
    const delivered = new Map<number, Extract<KernelEvent, { kind: 'btw.state' }>[]>()
    const btw = createBtwController({
      now: () => 2000,
      sendToClient: (connId, event) => {
        const list = delivered.get(connId) ?? []
        list.push(event)
        delivered.set(connId, list)
      },
      closeOnExecutor: () => {},
    })
    const { executor: exec1 } = fakeExecutor(1, 's-pw')
    const { executor: exec2 } = fakeExecutor(2, 's-other')

    // 1. 同连接已有在途 forkId 时，beginPendingWake 必须拒绝且不发送取消
    expect(btw.bindFork({ forkId: 'f-busy', connId: 10, session: 's-pw', executor: exec1, requestId: 'r-busy' })).toEqual({ ok: true })
    expect(btw.beginPendingWake({ forkId: 'f-busy', connId: 10, session: 's-pw', requestId: 'r-next' }).ok).toBe(false)
    expect(delivered.get(10)).toBeUndefined()

    // 2. 同连接同 forkId 重复 requestId 对 pendingWake 必须拒绝，原排队令牌继续有效
    const w1 = btw.beginPendingWake({ forkId: 'f-dup-pw', connId: 11, session: 's-pw', requestId: 'r-dup-pw' })
    expect(w1.ok).toBe(true)
    if (!w1.ok) return
    expect(btw.beginPendingWake({ forkId: 'f-dup-pw', connId: 11, session: 's-pw', requestId: 'r-dup-pw' }).ok).toBe(false)
    expect(btw.bindFork({ forkId: 'f-dup-pw', connId: 11, session: 's-pw', executor: exec1, requestId: 'r-dup-pw' }).ok).toBe(false)
    expect(delivered.get(11)).toBeUndefined()

    // 3. s-pw 容量已满（2 个在途）时，bindFork 拒绝不得提前清空 conn 12 的 pendingWake
    expect(btw.bindFork({ forkId: 'f-busy-2', connId: 13, session: 's-pw', executor: exec1, requestId: 'r-busy-2' })).toEqual({ ok: true })
    const wCap = btw.beginPendingWake({ forkId: 'f-stale-other', connId: 12, session: 's-other', requestId: 'r-so' })
    expect(wCap.ok).toBe(true)
    if (!wCap.ok) return
    expect(btw.bindFork({ forkId: 'f-cap-blocked', connId: 12, session: 's-pw', executor: exec1, requestId: 'r-cb' }).ok).toBe(false)
    expect(delivered.get(12)).toBeUndefined()

    // 4. 准入通过后，bindFork 取消并通知同连接全部陈旧 pendingWakes（含同 forkId 与其他 forkId）
    const wSame = btw.beginPendingWake({ forkId: 'f-hot', connId: 11, session: 's-other', requestId: 'r-hot-old' })
    expect(wSame.ok).toBe(true)
    if (!wSame.ok) return
    expect(btw.bindFork({ forkId: 'f-hot', connId: 11, session: 's-other', executor: exec2, requestId: 'r-hot-new' })).toEqual({ ok: true })
    expect(btw.consumePendingWake('f-dup-pw', w1.token)).toBe(false)
    expect(btw.consumePendingWake('f-hot', wSame.token)).toBe(false)
    const conn11Events = delivered.get(11) ?? []
    expect(conn11Events.some((e) => e.data.forkId === 'f-dup-pw' && e.data.requestId === 'r-dup-pw' && e.data.forkTerminated === true && e.data.beforeFirstToken === true)).toBe(true)
    expect(conn11Events.some((e) => e.data.forkId === 'f-hot' && e.data.requestId === 'r-hot-old' && e.data.forkTerminated === undefined && e.data.beforeFirstToken === true)).toBe(true)
  })
})
