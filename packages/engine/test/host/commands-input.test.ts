/** 输入管理命令（commands-input）：撤回成功不附带冗余 note，冲突与编辑回执语义准确。 */
import { expect, test } from 'bun:test'
import { makeFauxRecords } from '@magic/faux'
import type { ClientToManager, KernelEvent } from '@magic/protocol'
import type { Link, Wire } from '../../src/index.ts'
import type { ClientConn } from '../../src/host/connections.ts'
import { installInputCommands } from '../../src/host/manager/commands-input.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'

function makeHarness() {
  const records = makeFauxRecords()
  const sent: Wire[] = []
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
    store: {
      serviceFor: () => records,
      collaboration: {
        collabForSession: () => undefined,
        listMembers: () => [],
      },
      blobs: records.blobs,
    },
  } as unknown as ManagerContext
  const { handleInputManage } = installInputCommands(ctx)
  const pendingEvents = (): readonly Extract<KernelEvent, { readonly kind: 'input.pending' }>[] =>
    sent.flatMap((wire) =>
      wire.t === 'ev' && wire.event.kind === 'input.pending'
        ? [wire.event as Extract<KernelEvent, { readonly kind: 'input.pending' }>]
        : [],
    )
  return { records, conn, handleInputManage, pendingEvents }
}

test('withdraw 成功将账本迁至 withdrawn 且不发送冗余 note；单条与多条均如此', async () => {
  const { records, conn, handleInputManage, pendingEvents } = makeHarness()
  records.inputs.accept({ text: '第一条', ref: 'q1' }, 1)
  records.inputs.accept({ text: '第二条', ref: 'q2' }, 2)

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(records.inputs.get('q1')?.state).toBe('withdrawn')
  const first = pendingEvents().at(-1)!
  expect(first.data.note).toBeUndefined()
  expect('note' in first.data).toBe(false)
  expect(first.data.inputs.map((one) => one.ref)).toEqual(['q2'])

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q2', revision: 0 })
  expect(records.inputs.get('q2')?.state).toBe('withdrawn')
  const second = pendingEvents().at(-1)!
  expect(second.data.note).toBeUndefined()
  expect('note' in second.data).toBe(false)
  expect(second.data.inputs).toEqual([])
})

test('withdraw 竞态冲突（已消费或 revision 变化）仍发送冲突提示 note', async () => {
  const { records, conn, handleInputManage, pendingEvents } = makeHarness()
  records.inputs.accept({ text: '已消费输入', ref: 'q1' }, 1)
  records.inputs.consume('q1', 0, { kind: 'user', at: 2, content: { text: '已消费输入' } })

  await handleInputManage(conn, { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(records.inputs.get('q1')?.state).toBe('consumed')
  const conflict = pendingEvents().at(-1)!
  expect(conflict.data.note).toBe('输入已消费或已改变，未撤回')
})

test('edit 成功与冲突仍保留对应 note 供前端以 toast 呈现', async () => {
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
})
