import { expect, test } from 'bun:test'
import { createShell } from '../src/shell.ts'
import { createSpyTransport } from './fakes.ts'
import { event } from './events.ts'

test('执行者已核销后保留未发送草稿与记录（在飞工具标失败）', () => {
  const spy = createSpyTransport()
  let detached: (why: string) => void = () => {}
  const shell = createShell(spy.transport, { magicBase: '/test/.magic', detached: (listener) => { detached = listener } })
  for (const char of '未发送草稿') shell.key({ kind: 'char', char })
  spy.emit(event('turn.start', {}))
  spy.emit(event('tool.call', { name: 'exec', args: { command: 'echo fixture' } }, { id: 71 }))
  expect(shell.getView().dock.kind).toBe('input')
  detached('执行者已退出')
  expect(shell.getView().dock.kind).toBe('input')
  expect(shell.getView().draft).toBe('未发送草稿')
  expect(shell.getView().status.state).toBe('idle')
  expect(shell.getView().settled.some((row) => row.kind === 'tool' && row.state === 'failed')).toBe(true)
  shell.dispose()
})

test('App退出留屏且不自动重开，明确ctrl+r成功后仍不自动发送草稿', async () => {
  const spy = createSpyTransport()
  let opens = 0
  const shell = createShell(spy.transport, {
    magicBase: '/test/.magic',
    reopen: async () => { opens++ },
    pasteClipboardImage: async () => ({
      ok: true,
      image: { fingerprint: 'fixture-ref', mime: 'image/png', name: '剪贴板', label: '剪贴板', bytes: 67, dataBase64: 'AQID' },
    }),
  })
  for (const char of '继续之前先检查') shell.key({ kind: 'char', char })
  shell.key({ kind: 'ctrl+v' })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  spy.emit(event('plan.changed', { entry: 1, plan: { steps: [{ text: '保留原计划', status: 'in_progress' }], notes: '' } }))
  const { draft, refs, plan } = shell.getView()
  expect(refs).toHaveLength(1)
  shell.hostGone()
  shell.key({ kind: 'enter' })
  expect(opens).toBe(0)
  expect(spy.commands).toHaveLength(0)
  expect(shell.getView().draft).toBe(draft)
  // 2026-12-04：断线拦截降 Toast——草稿在输入框里自证，不再落记录区
  expect(shell.getView().toast).toMatchObject({ message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连' })
  expect(shell.getView().status.hint).toContain('/connect')
  shell.key({ kind: 'ctrl+r' })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(opens).toBe(1)
  expect(shell.getView().draft).toBe(draft)
  expect(shell.getView().refs).toEqual(refs)
  expect(shell.getView().plan).toEqual(plan)
  expect(shell.getView().flash).toBeNull()
  expect(spy.commands.filter((command) => command.type === 'input.submit')).toHaveLength(0)
  shell.key({ kind: 'enter' })
  expect(spy.commands.filter((command) => command.type === 'input.submit')).toHaveLength(1)
  shell.dispose()
})

test('断线时 slash 先问连接：不留半开面板，草稿还原，结果进记录区', () => {
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
  shell.hostGone()
  shell.key({ kind: 'paste', text: '/ps' })
  shell.key({ kind: 'enter' })
  // 面板不打开（断线时先判连接），草稿原样留着，说明原因的是 Toast（数秒即逝）
  expect(shell.getView().dock.kind).toBe('input')
  expect(shell.getView().draft).toBe('/ps')
  expect(shell.getView().toast).toMatchObject({ message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连' })
  expect(spy.commands.some(command => command.type === 'collaboration.read' || command.type === 'background.list')).toBe(false)
  shell.dispose()
})

test('执行者收束不收走本地阅读层，也不把已记录命令误还为未发送稿', () => {
  const spy = createSpyTransport()
  let detach: (why: string) => void = () => {}
  const shell = createShell(spy.transport, { magicBase: '/test/.magic', detached: listener => { detach = listener } })
  shell.releaseInput()
  shell.key({kind:'paste',text:'/resume '})
  shell.key({kind:'enter'})
  spy.emit(event('session.state', {active:'',sessions:[]}))
  expect(shell.getView().dock.kind).toBe('picker')
  detach('执行者已退出')
  expect(shell.getView().dock.kind).toBe('picker')
  expect(shell.getView().draft).toBe('')
  shell.key({kind:'escape'})
  expect(shell.getView().draft).toBe('')
  shell.key({kind:'ctrl+p'})
  expect(shell.getView().draft).toBe('/resume ')
  shell.dispose()
})
