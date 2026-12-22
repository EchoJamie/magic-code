import { expect, test } from 'bun:test'
import { CONTROL_FRAME_BUDGET_BYTES } from '@magic/protocol'
import type { Wire } from '@magic/protocol'
import { controlLink } from '../../src/host/control-plane.ts'
import type { Link } from '../../src/host/wire.ts'

/** 记账用假连接——只验「门面写了什么」，不碰真 socket。 */
function fakeLink(): { readonly sent: Wire[]; readonly link: Link } {
  const sent: Wire[] = []
  const link: Link = {
    send(message) { sent.push(message); return true },
    onMessage() {},
    onClose() {},
    close() {},
    get closed() { return false },
  }
  return { sent, link }
}

const big = (size = CONTROL_FRAME_BUDGET_BYTES + 1024): string => 'x'.repeat(size)

test('小消息原样通过', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const message: Wire = { t: 'line', text: 'ok' }
  expect(control.send(message)).toBe(true)
  expect(sent).toEqual([message])
})

test('目录超预算 → 减半并带 truncated，连接不变', () => {
  const { sent, link } = fakeLink()
  const faults: string[] = []
  const control = controlLink(link, event => faults.push(event))
  const sessions = Array.from({ length: 100 }, (_, index) => ({
    id: `s-${index}`, at: index, archived: false, title: 'x'.repeat(20 * 1024),
  }))
  const message = {
    t: 'ev', gen: null, event: {
      id: 0, turn: null, at: 0, session: 's-0', kind: 'session.state',
      data: { active: 's-0', sessions },
    },
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  const event = (sent[0] as any).event
  expect(event.data.sessions.length).toBeLessThan(100)
  expect(event.data.truncated).toBe(true)
  expect(faults).toEqual(['control.frame.reduced'])
})

test('历史终止帧降级后仍是 done:true', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const entries = Array.from({ length: 20 }, (_, index) => ({
    id: index, kind: 'assistant', content: { text: big(80 * 1024) }, at: index,
  }))
  const message = {
    t: 'ev', gen: null, event: {
      id: 0, turn: null, at: 0, session: 's', kind: 'session.history',
      data: { session: 's', entries, done: true },
    },
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  const data = (sent[0] as any).event.data
  expect(data.done).toBe(true)
  expect(data.truncated).toBe(true)
})

test('welcome 超预算 → 先剥提醒再剥运行行，永不拒发', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const message = {
    t: 'welcome', identity: {}, conn: 1, base: '/tmp', mcp: [],
    runs: Array.from({ length: 40 }, (_, index) => ({ session: `s-${index}`, padding: big(64 * 1024) })),
    notices: Array.from({ length: 20 }, (_, index) => ({ id: `n-${index}`, detail: big(64 * 1024) })),
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  expect((sent[0] as any).notices.length).toBeLessThanOrEqual(20)
  expect((sent[0] as any).runs.length).toBeLessThan(40)
})

test('降不动的超大消息 → 拒发这一帧、连接保持', () => {
  const { sent, link } = fakeLink()
  const faults: { event: string; data: Record<string, unknown> }[] = []
  const control = controlLink(link, (event, data) => faults.push({ event, data }))
  const message = { t: 'unknown.kind', payload: big() } as unknown as Wire

  expect(control.send(message)).toBe(false)
  expect(sent).toEqual([])
  expect(faults[0]).toMatchObject({ event: 'control.frame.rejected' })
})

test('错误原因截短后仍送达——不能因为太长就把「发生了什么」整帧丢掉', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const message = { t: 'native.error', reason: big() } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  expect(String((sent[0] as { reason?: unknown }).reason).length).toBeLessThan(big().length)
})

test('导出原图（5 MiB 内 base64）超过 1 MiB 控制帧目标仍完整透传，不截断也不拒发', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const data = 'A'.repeat(6_990_508)
  const message = {
    t: 'ev',
    gen: null,
    event: {
      id: 0,
      turn: null,
      at: 0,
      session: 's1',
      kind: 'image.exported',
      data: { blob: 'b1', name: 'shot.png', mime: 'image/png', data },
    },
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  expect((sent[0] as { event: { data: { data: string } } }).event.data.data.length).toBe(6_990_508)
})

test('超 1 MiB 的 native.sessions.result 按目录半裁降级并标记 total / truncated，不静默丢帧', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const sessions = Array.from({ length: 240 }, (_, i) => ({
    id: `s-${i}`,
    title: `T${i}-` + 'X'.repeat(5_500),
    at: 1_000 + i,
    workspace: ['/tmp/ws'],
    state: 'idle',
    canArchive: true,
    terminalOpen: false,
  }))
  const message = {
    t: 'native.sessions.result',
    request: 'req-big-sessions',
    serviceInstance: 'svc-1',
    sessions,
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  const out = sent[0] as unknown as { sessions: unknown[]; total?: number; truncated?: boolean }
  expect(out.sessions.length).toBeGreaterThan(0)
  expect(out.sessions.length).toBeLessThan(240)
  expect(out.total).toBe(240)
  expect(out.truncated).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)
})

test('input.pending 超预算半裁降级后仍完整保留 withdrawnRefs 与 omitted', () => {
  const { sent, link } = fakeLink()
  const control = controlLink(link)
  const inputs = Array.from({ length: 24 }, (_, i) => ({
    ref: `r-${i}`,
    purpose: 'current',
    at: i,
    state: 'pending',
    revision: 0,
    input: { text: big(64 * 1024), ref: `r-${i}` },
  }))
  const message = {
    t: 'ev',
    gen: null,
    event: {
      id: 0,
      turn: null,
      at: 0,
      session: 's1',
      kind: 'input.pending',
      data: { inputs, withdrawnRefs: ['w-1'] },
    },
  } as unknown as Wire

  expect(control.send(message)).toBe(true)
  expect(sent).toHaveLength(1)
  const data = (sent[0] as unknown as { event: { data: { inputs: unknown[]; omitted?: number; withdrawnRefs?: string[] } } }).event.data
  expect(data.omitted).toBeGreaterThan(0)
  expect(data.withdrawnRefs).toEqual(['w-1'])
})
