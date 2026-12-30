/** 输入管理命令（commands-input）：覆盖 withdraw / edit / retry / continue / consume 全分支回执语义。 */
import { expect, mock, test } from 'bun:test'
import { makeFauxRecords } from '@magic/faux'
import type { ClientToManager, Command, KernelEvent } from '@magic/protocol'
import type { Link, Wire } from '../../src/index.ts'
import type { ClientConn } from '../../src/host/connections.ts'
import { createClientConnections } from '../../src/host/connections.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import { newRunRecord, refresh } from '../../src/host/facts.ts'
import { installInputCommands } from '../../src/host/manager/commands-input.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'

function makeHarness(options: { readonly spawnAvailable?: boolean; readonly live?: Executor } = {}) {
  const records = makeFauxRecords()
  const sent: Wire[] = []
  const delivered: Command[] = []
  const bound: ClientConn[] = []
  const pushRuns = mock(() => {})
  const fakeExecutor = { executionId: 'exec-1' } as unknown as Executor
  const link: Link<ClientToManager> = {
    send: (message) => {
      sent.push(message)
      return true
    },
    onMessage() {},
    onClose() {},
    close() {},
    get closed() {
      return false
    },
  }
  const conn = {
    selectedSession: 's-1',
    link,
    cwd: '/w',
    environment: {},
    localEnvironment: {},
  } as unknown as ClientConn
  const ctx = {
    now: () => 100,
    pushRuns,
    store: {
      serviceFor: () => records,
      hasSession: () => false,
      listSessions: async () => [],
      collaboration: {
        collabForSession: () => undefined,
        listMembers: () => [],
      },
      blobs: records.blobs,
    },
    liveOf: () => options.live,
    spawn: () => (options.spawnAvailable === false ? undefined : fakeExecutor),
    connections: {
      bind: (c: ClientConn) => { bound.push(c) },
    },
    collaborationInputs: new Map(),
    deliver: (_executor: Executor, command: Command) => { delivered.push(command) },
  } as unknown as ManagerContext
  const { handleInputManage } = installInputCommands(ctx)
  const pendingEvents = (): readonly Extract<KernelEvent, { readonly kind: 'input.pending' }>[] =>
    sent.flatMap((wire) =>
      wire.t === 'ev' && wire.event.kind === 'input.pending'
        ? [wire.event as Extract<KernelEvent, { readonly kind: 'input.pending' }>]
        : [],
    )
  return { records, conn, handleInputManage, pendingEvents, delivered, bound, pushRuns }
}

test('终端撤回伴侣输入时，仅成功撤回才结束发送回执', async () => {
  const settle = mock(() => {})
  const live = { companionInputs: new Map([['q1', settle]]) } as unknown as Executor
  const { records, conn, handleInputManage } = makeHarness({ live })
  records.inputs.accept({ text: '继续', ref: 'q1' }, 1)
  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 1 })
  expect(settle).not.toHaveBeenCalled()
  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(settle).toHaveBeenCalledWith('输入已撤回')
})

test('withdraw 成功将账本迁至 withdrawn、附带 withdrawnRefs 且不发送 note；单条与多条均如此', async () => {
  const { records, conn, handleInputManage, pendingEvents, pushRuns } = makeHarness()
  records.inputs.accept({ text: '第一条', ref: 'q1' }, 1)
  records.inputs.accept({ text: '第二条', ref: 'q2' }, 2)

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(records.inputs.get('q1')?.state).toBe('withdrawn')
  const first = pendingEvents().at(-1)!
  expect(first.data.note).toBeUndefined()
  expect('note' in first.data).toBe(false)
  expect(first.data.withdrawnRefs).toEqual(['q1'])
  expect(first.data.inputs.map((one) => one.ref)).toEqual(['q2'])

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q2', revision: 0 })
  expect(records.inputs.get('q2')?.state).toBe('withdrawn')
  const second = pendingEvents().at(-1)!
  expect(second.data.note).toBeUndefined()
  expect('note' in second.data).toBe(false)
  expect(second.data.withdrawnRefs).toEqual(['q2'])
  expect(second.data.inputs).toEqual([])
  expect(pushRuns).toHaveBeenCalledTimes(2)
})

test('withdraw 插入胜出（已消费或 revision 变化）时不附带 withdrawnRefs 且不发送任何 note', async () => {
  const { records, conn, handleInputManage, pendingEvents, pushRuns } = makeHarness()
  records.inputs.accept({ text: '已消费输入', ref: 'q1' }, 1)
  records.inputs.consume('q1', 0, { kind: 'user', at: 2, content: { text: '已消费输入' } })

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(records.inputs.get('q1')?.state).toBe('consumed')
  const event = pendingEvents().at(-1)!
  expect(event.data.note).toBeUndefined()
  expect('note' in event.data).toBe(false)
  expect(event.data.withdrawnRefs).toBeUndefined()
  expect('withdrawnRefs' in event.data).toBe(false)
  expect(pushRuns).not.toHaveBeenCalled()
})

test('edit 覆盖成功、版本冲突、跨会话笔记校验与图片物化失败 catch 路径', async () => {
  const { records, conn, handleInputManage, pendingEvents } = makeHarness()
  records.inputs.accept({ text: '原文', ref: 'q1' }, 1)

  await handleInputManage(conn, {
    type: 'input.manage',
    action: 'edit',
    ref: 'q1',
    revision: 0,
    input: { text: '改后' },
  })
  expect(records.inputs.get('q1')?.input.text).toBe('改后')
  expect(pendingEvents().at(-1)?.data.note).toBe('已保存未消费输入')

  await handleInputManage(conn, {
    type: 'input.manage',
    action: 'edit',
    ref: 'q1',
    revision: 0,
    input: { text: '过期修改' },
  })
  expect(pendingEvents().at(-1)?.data.note).toBe('输入已消费或已改变，未修改')

  // 跨会话 note 引用校验失败 -> catch 产出 `未修改输入：...`
  await handleInputManage(conn, {
    type: 'input.manage',
    action: 'edit',
    ref: 'q1',
    revision: 1,
    input: {
      text: '引用错会话笔记',
      refs: [{ kind: 'note', at: 0, marker: '@note', source: 'MEMORY.md', session: 'other-session' }],
    },
  })
  expect(pendingEvents().at(-1)?.data.note).toBe('未修改输入：纠正对象与发送目标不一致')

  // 非法图片数据物化失败 -> catch 产出 `未修改输入：...`
  await handleInputManage(conn, {
    type: 'input.manage',
    action: 'edit',
    ref: 'q1',
    revision: 1,
    input: {
      text: 'Image#1',
      refs: [{
        kind: 'image',
        at: 0,
        marker: 'Image#1',
        name: 'bad.png',
        mime: 'image/png',
        source: '/tmp/bad.png',
        label: 'bad.png',
        data: Buffer.from('not-a-valid-image').toString('base64'),
      }],
    },
  })
  expect(pendingEvents().at(-1)?.data.note).toStartWith('未修改输入：')
})

test('retry 覆盖 executing 副作用警告、pending 失败、rejected、非法状态、版本冲突与执行者不可用', async () => {
  const { records, conn, handleInputManage, pendingEvents, delivered, pushRuns } = makeHarness()

  // 1) failedFrom === 'executing'
  records.inputs.accept({ text: 'exec-fail', ref: 'r-exec' }, 1)
  records.inputs.dequeue('r-exec', 0)
  records.inputs.fail('r-exec', '意外退出')
  const execRow = records.inputs.get('r-exec')!
  await handleInputManage(conn, { type: 'input.manage', action: 'retry', ref: 'r-exec', revision: execRow.revision })
  expect(pendingEvents().at(-1)?.data.note).toBe('已重试——它可能已执行过一部分，重新送达')
  expect(delivered.at(-1)).toMatchObject({ type: 'input.manage', action: 'consume', ref: 'r-exec' })

  // 2) failedFrom === 'pending'
  records.inputs.accept({ text: 'pend-fail', ref: 'r-pend' }, 2)
  records.inputs.fail('r-pend', '前置失败')
  const pendRow = records.inputs.get('r-pend')!
  await handleInputManage(conn, { type: 'input.manage', action: 'retry', ref: 'r-pend', revision: pendRow.revision })
  expect(pendingEvents().at(-1)?.data.note).toBe('已重试，重新送达')

  // 3) rejected
  records.inputs.reject({ text: 'rej-item', ref: 'r-rej' }, '待办已满', 3, 'capacity')
  const rejRow = records.inputs.get('r-rej')!
  await handleInputManage(conn, { type: 'input.manage', action: 'retry', ref: 'r-rej', revision: rejRow.revision })
  expect(pendingEvents().at(-1)?.data.note).toBe('已重新受理，重新送达')

  // 4) pending 状态不可 retry
  records.inputs.accept({ text: 'still-pending', ref: 'r-wait' }, 4)
  await handleInputManage(conn, { type: 'input.manage', action: 'retry', ref: 'r-wait', revision: 0 })
  expect(pendingEvents().at(-1)?.data.note).toBe('只有失败或被拒的输入才能重试——待办里的直接点「立即消费」')

  // 5) revision 过期
  await handleInputManage(conn, { type: 'input.manage', action: 'retry', ref: 'r-wait', revision: 99 })
  expect(pendingEvents().at(-1)?.data.note).toBe('输入已消费或已改变，未重试')
  expect(pushRuns).toHaveBeenCalledTimes(3)

  // 6) 执行者不可用
  const noExec = makeHarness({ spawnAvailable: false })
  noExec.records.inputs.reject({ text: 'no-exec', ref: 'r-none' }, '待办已满', 5, 'capacity')
  await noExec.handleInputManage(noExec.conn, { type: 'input.manage', action: 'retry', ref: 'r-none', revision: 0 })
  expect(noExec.pendingEvents().at(-1)?.data.note).toBe('当前执行者不可用，输入保留在待办')
  expect(noExec.delivered).toEqual([])
})

test('continue 与 consume 覆盖正常送达（无 note）、状态冲突与执行者不可用', async () => {
  const { records, conn, handleInputManage, pendingEvents, delivered } = makeHarness()
  records.inputs.accept({ text: 'c1', ref: 'c1' }, 1)

  await handleInputManage(conn, { type: 'input.manage', action: 'continue', ref: 'c1', revision: 0 })
  expect(pendingEvents().at(-1)?.data.note).toBeUndefined()
  expect(delivered.at(-1)).toMatchObject({ type: 'input.manage', action: 'consume', ref: 'c1', revision: 0 })

  await handleInputManage(conn, { type: 'input.manage', action: 'consume', ref: 'c1', revision: 0 })
  expect(pendingEvents().at(-1)?.data.note).toBeUndefined()
  expect(delivered).toHaveLength(2)

  // 版本过期
  await handleInputManage(conn, { type: 'input.manage', action: 'continue', ref: 'c1', revision: 9 })
  expect(pendingEvents().at(-1)?.data.note).toBe('输入已消费或已改变，未继续')

  // 执行者不可用
  const noExec = makeHarness({ spawnAvailable: false })
  noExec.records.inputs.accept({ text: 'c2', ref: 'c2' }, 2)
  await noExec.handleInputManage(noExec.conn, { type: 'input.manage', action: 'consume', ref: 'c2', revision: 0 })
  expect(noExec.pendingEvents().at(-1)?.data.note).toBe('当前执行者不可用，输入保留在待办')
  expect(noExec.delivered).toEqual([])
})

test('input.manage consume 唤醒空闲会话时同步绑定同会话空闲监听者并遵守只读语义', async () => {
  const records = makeFauxRecords()
  records.inputs.accept({ text: '继续执行待办', ref: 'c-wake' }, 1)
  const connections = createClientConnections(() => {})
  const mkLink = (): Link<ClientToManager> => ({
    send: () => true,
    onMessage() {},
    onClose() {},
    close() {},
    get closed() { return false },
  })
  const writer = connections.create({ link: mkLink(), cwd: '/w', switch: undefined, selectedSession: 's-1', source: 'tui-a' })
  const watcher = connections.create({ link: mkLink(), cwd: '/w', switch: undefined, selectedSession: 's-1', source: 'tui-b' })
  connections.accept(writer)
  connections.accept(watcher)

  const run = newRunRecord({ gen: 1, session: 's-1', startedAt: 1, explicit: true })
  refresh(run, 1)
  const spawned = {
    gen: 1,
    executionId: 'exec-wake',
    run,
    exited: false,
    link: { send: () => true, onMessage() {}, onClose() {}, close() {}, get closed() { return false } },
  } as unknown as Executor

  const ctx = {
    now: () => 100,
    pushRuns: () => {},
    store: {
      serviceFor: () => records,
      collaboration: { collabForSession: () => undefined, listMembers: () => [] },
      blobs: records.blobs,
    },
    liveOf: () => undefined,
    spawn: () => spawned,
    connections,
    collaborationInputs: new Map(),
    deliver: () => {},
    stopped: false,
  } as unknown as ManagerContext

  const { handleInputManage } = installInputCommands(ctx)
  await handleInputManage(writer, { type: 'input.manage', action: 'consume', ref: 'c-wake', revision: 0 })

  expect(writer.target).toBe(spawned)
  expect(spawned.writerConn).toBe(writer.id)
  expect(writer.readonlyObserver).toBeUndefined()
  expect(watcher.target).toBe(spawned)
  expect(watcher.readonlyObserver).toBe(true)
})
