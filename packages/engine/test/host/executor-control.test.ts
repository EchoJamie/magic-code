/** 控制面待确认请求的生命周期：ready 前排队并补发、退出/收代就地落定、排队期撤销即时收口。 */
import { expect, test } from 'bun:test'
import type { ManagerToExecutor } from '../../src/index.ts'
import { newRunRecord, refresh } from '../../src/index.ts'
import type { AgentModelConfig } from '@magic/protocol'
import { createExecutorControl, sendToExecutor, type Executor } from '../../src/host/executor-control.ts'

function fakeExecutor(ready: boolean): { readonly executor: Executor; readonly sent: ManagerToExecutor[] } {
  const sent: ManagerToExecutor[] = []
  const run = newRunRecord({ gen: 1, session: 's', startedAt: 1, explicit: false })
  refresh(run, 1)
  if (ready) run.ready = true
  const executor: Executor = {
    ledger: { list: () => [] } as never,
    network: {} as never,
    gen: 1, executionId: 'g1', run,
    spawned: { onExit: () => () => {}, cancel: () => {}, kill: () => {} } as never,
    exited: false,
    link: { send: message => { sent.push(message as ManagerToExecutor); return true }, onMessage() {}, onClose() {}, close() {}, get closed() { return false } },
    diagnostic: () => {},
  }
  return { executor, sent }
}

const model: AgentModelConfig = { provider: 'p', model: 'm', choice: 'spell' } as AgentModelConfig

test('未就绪的换模排队，ready 时刻补发（此前既不排队也无超时）', async () => {
  const { executor, sent } = fakeExecutor(false)
  const control = createExecutorControl(() => {})
  const configuring = control.configure(executor, model)
  expect(sent).toHaveLength(0)
  executor.run.ready = true // 真实流程：lifecycle 的 ready 分支先置位，再走补发口
  control.ready(executor)
  expect(sent).toHaveLength(1)
  const frame = sent[0] as unknown as { readonly t: string; readonly requestId: string }
  if (frame.t !== 'collaboration.configure') throw new Error(`补发的不是换模帧：${frame.t}`)
  control.configured(executor, { t: 'collaboration.configured', requestId: frame.requestId, result: { ok: true } } as never)
  await expect(configuring).resolves.toBeUndefined()
})

test('未就绪排队的压缩在执行者退出时就地拒绝（不再悬挂）', async () => {
  const { executor, sent } = fakeExecutor(false)
  const control = createExecutorControl(() => {})
  const state = control.compact(executor, { requestId: 'c1' }, new AbortController().signal, () => {})
  expect(sent).toHaveLength(0)
  control.exited(executor)
  await expect(state).rejects.toThrow('执行实例已结束')
})

test('排队期撤销：压缩立即落定为 cancelled，不等 ready 也不等退出', async () => {
  const { executor, sent } = fakeExecutor(false)
  const control = createExecutorControl(() => {})
  const controller = new AbortController()
  const state = control.compact(executor, { requestId: 'c1' }, controller.signal, () => {})
  controller.abort()
  await expect(state).resolves.toMatchObject({ requestId: 'c1', state: 'cancelled' })
  // 撤销后 ready 不再补发
  control.ready(executor)
  expect(sent).toHaveLength(0)
})

test('收代同样落定排队中的压缩与换模队列条目', async () => {
  const { executor } = fakeExecutor(false)
  const control = createExecutorControl(() => {})
  const state = control.compact(executor, { requestId: 'c2' }, new AbortController().signal, () => {})
  const configuring = control.configure(executor, model)
  control.retire(executor, '子进程退出（0）')
  await expect(state).rejects.toThrow('本次压缩中断')
  await expect(configuring).rejects.toThrow('成员配置结果未确认')
})

test('ready 前经 sendToExecutor 发送的 cmd 帧按序排队，ready 后补发且仅发一次', () => {
  const { executor, sent } = fakeExecutor(false)
  const control = createExecutorControl(() => {})

  sendToExecutor(executor, { t: 'cmd', cmd: { type: 'git.refresh' } })
  sendToExecutor(executor, { t: 'cmd', cmd: { type: 'worktree.list' } })
  expect(sent).toHaveLength(0)

  executor.run.ready = true
  control.ready(executor)
  expect(sent).toEqual([
    { t: 'cmd', cmd: { type: 'git.refresh' } },
    { t: 'cmd', cmd: { type: 'worktree.list' } },
  ])

  control.ready(executor)
  expect(sent).toHaveLength(2)
})

test('同 gen 不同 executor 实例的 cmd 队列互相隔离，exited / retire 清空未就绪队列', () => {
  const first = fakeExecutor(false)
  const second = fakeExecutor(false)
  const control = createExecutorControl(() => {})

  sendToExecutor(first.executor, { t: 'cmd', cmd: { type: 'git.refresh' } })
  sendToExecutor(second.executor, { t: 'cmd', cmd: { type: 'worktree.list' } })

  control.exited(first.executor)
  first.executor.run.ready = true
  control.ready(first.executor)
  expect(first.sent).toHaveLength(0)

  second.executor.run.ready = true
  control.ready(second.executor)
  expect(second.sent).toEqual([{ t: 'cmd', cmd: { type: 'worktree.list' } }])

  const third = fakeExecutor(false)
  sendToExecutor(third.executor, { t: 'cmd', cmd: { type: 'git.refresh' } })
  control.retire(third.executor, '已停止')
  third.executor.run.ready = true
  control.ready(third.executor)
  expect(third.sent).toHaveLength(0)
})

test('ready 前 sendToExecutor 放行 bye 帧以立即取消装配，ended 后不再发送', () => {
  const { executor, sent } = fakeExecutor(false)
  sendToExecutor(executor, { t: 'bye', why: '成员启动超时' })
  expect(sent).toEqual([{ t: 'bye', why: '成员启动超时' }])

  executor.run.ended = { at: 2, why: '已退出', kind: 'aborted' }
  sendToExecutor(executor, { t: 'bye', why: '重复停止' })
  expect(sent).toHaveLength(1)
})

test('ready 前 settings/diagnostics 请求按执行者排队，ready 后按序补发，exited/retire 就地拒绝', async () => {
  const first = fakeExecutor(false)
  const second = fakeExecutor(false)
  const control = createExecutorControl(() => {})

  const diag = control.settings(first.executor, undefined, false, { debugMode: true, logLevel: 'debug' })
  const inspect = control.settings(first.executor, undefined, true)
  const sync = control.settings(first.executor)
  const reconnect = control.settings(first.executor, 'srv-a')
  const secondSync = control.settings(second.executor)

  expect(first.sent).toHaveLength(0)
  expect(second.sent).toHaveLength(0)

  // second 退出不误伤同 gen 的 first 队列
  control.retire(second.executor, '预热让位')
  await expect(secondSync).rejects.toThrow('设置受理未确认')

  first.executor.run.ready = true
  control.ready(first.executor)
  expect(first.sent.map(m => m.t)).toEqual([
    'diagnostics.sync',
    'settings.inspect',
    'settings.sync',
    'settings.reconnect',
  ])
  for (const msg of first.sent) {
    const req = (msg as { readonly request: string }).request
    control.synced(first.executor, { t: 'settings.synced', request: req, note: `ok:${msg.t}`, mcp: [] })
  }
  await expect(diag).resolves.toBe('ok:diagnostics.sync')
  await expect(inspect).resolves.toBe('ok:settings.inspect')
  await expect(sync).resolves.toBe('ok:settings.sync')
  await expect(reconnect).resolves.toBe('ok:settings.reconnect')

  const third = fakeExecutor(false)
  const pendingThird = control.settings(third.executor, undefined, false, { debugMode: false, logLevel: 'info' })
  control.exited(third.executor)
  await expect(pendingThird).rejects.toThrow('设置受理未确认')
})

test('排队期撤销 compact 清除内部登记，tidyMemory 支持就绪前 abort 与 ready 补发前剔除', async () => {
  const { executor, sent } = fakeExecutor(false)
  const control = createExecutorControl(() => {})

  const compactAbort = new AbortController()
  const compactPromise = control.compact(executor, { requestId: 'c-abort' }, compactAbort.signal, () => {
    throw new Error('已撤销的压缩不应触发 started')
  })
  compactAbort.abort()
  await expect(compactPromise).resolves.toMatchObject({ requestId: 'c-abort', state: 'cancelled' })
  // 迟到回执与 started 都不应命中已撤销登记
  control.compactStarted(executor, 'c-abort')
  control.compactResult(executor, 'c-abort', { requestId: 'c-abort', state: 'completed' } as never)

  const tidyAbort = new AbortController()
  const tidyPromise = control.tidyMemory(executor, { requestId: 't-abort', focus: 'notes' }, tidyAbort.signal)
  tidyAbort.abort()
  await expect(tidyPromise).rejects.toThrow('本次笔记整理中断')

  const liveTidy = control.tidyMemory(executor, { requestId: 't-live' }, new AbortController().signal)
  executor.run.ready = true
  control.ready(executor)
  expect(sent).toEqual([{ t: 'memory.tidy', request: { requestId: 't-live' } }])
  control.tidyResult(executor, 't-live', { requestId: 't-live', state: 'completed' })
  await expect(liveTidy).resolves.toEqual({ requestId: 't-live', state: 'completed' })
})

test('未就绪排队的 settings/diagnostics 请求不提前启动超时计时，ready 补发后才起表并在回执或 retire 时清表', async () => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  type FakeTimer = { readonly id: number; readonly ms: number; readonly fn: () => void; cleared: boolean }
  const timers: FakeTimer[] = []
  let nextTimerId = 1

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number) => {
    const entry: FakeTimer = { id: nextTimerId++, ms: ms ?? 0, fn: () => fn(), cleared: false }
    timers.push(entry)
    return entry.id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    const found = timers.find(t => t.id === (handle as unknown as number))
    if (found) found.cleared = true
  }) as typeof clearTimeout

  try {
    const { executor, sent } = fakeExecutor(false)
    const control = createExecutorControl(() => {})

    const diag = control.settings(executor, undefined, false, { debugMode: true, logLevel: 'debug' })
    const sync = control.settings(executor)
    // ready 之前仅排队，未发帧也不起超时表（防止慢 MCP 启动期 diagnostics 5s 超时提前爆掉）
    expect(sent).toHaveLength(0)
    expect(timers).toHaveLength(0)

    executor.run.ready = true
    control.ready(executor)
    expect(sent.map(m => m.t)).toEqual(['diagnostics.sync', 'settings.sync'])
    expect(timers.map(t => t.ms)).toEqual([5_000, 30_000])
    expect(timers.every(t => !t.cleared)).toBe(true)

    for (const msg of sent) {
      const req = (msg as { readonly request: string }).request
      control.synced(executor, { t: 'settings.synced', request: req, note: `ack:${msg.t}`, mcp: [] })
    }
    await expect(diag).resolves.toBe('ack:diagnostics.sync')
    await expect(sync).resolves.toBe('ack:settings.sync')
    expect(timers.every(t => t.cleared)).toBe(true)

    // 已就绪发出的请求在超时触发时拒绝，在 retire 时立清定时器并拒绝
    const timedOut = control.settings(executor)
    const timeoutEntry = timers.at(-1)!
    expect(timeoutEntry.ms).toBe(30_000)
    timeoutEntry.fn()
    await expect(timedOut).rejects.toThrow('执行者未确认设置受理')

    const retiring = control.settings(executor)
    const retireTimer = timers.at(-1)!
    control.retire(executor, '停止收代')
    expect(retireTimer.cleared).toBe(true)
    await expect(retiring).rejects.toThrow('设置受理未确认')
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
})
