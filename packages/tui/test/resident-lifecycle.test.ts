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

test('本机 disconnect 清理 loading/waiting/configPending、managementPending、waitsForSession 与模型保存锁，且离线拒存', async () => {
  const spy = createSpyTransport()
  const stops: string[] = []
  const shell = createShell(spy.transport, {
    magicBase: '/test/.magic',
    reopen: async () => {},
    stop: (session, scope) => { stops.push(`${session}:${scope}`) },
  })

  // 1) 打开模型编辑并发起保存，使 savingEditor / held.pending 置位
  shell.key({ kind: 'paste', text: '/model' })
  shell.key({ kind: 'enter' })
  spy.emit(event('model.catalog', {
    entries: [{ provider: 'alpha', name: 'Alpha', baseURL: 'https://fixture.invalid/v1', protocol: 'chat-completions', auth: 'bearer' }],
    configuredModels: {},
  }))
  shell.key({ kind: 'char', char: 'm' })
  spy.emit(event('provider.catalog', { vendors: [], entries: [{ provider: 'alpha', name: 'Alpha', baseURL: 'https://fixture.invalid/v1', protocol: 'chat-completions', auth: 'bearer' }] }))
  shell.key({ kind: 'enter' }) // provider-detail
  shell.key({ kind: 'enter' }) // model-editor
  const beforeSave = shell.getView().dock
  expect(beforeSave.kind).toBe('picker')
  if (beforeSave.kind === 'picker') {
    const saveIdx = beforeSave.picker.rows.findIndex((row) => row.value === 'save')
    expect(saveIdx).toBeGreaterThanOrEqual(0)
    for (let i = 0; i < saveIdx; i += 1) shell.key({ kind: 'down' })
  }
  shell.key({ kind: 'enter' }) // 置 pending = true, note = '正在保存…'
  const savingDock = shell.getView().dock
  expect(savingDock.kind).toBe('picker')
  if (savingDock.kind === 'picker') expect(savingDock.picker.hint).toContain('正在保存…')

  // 断线后立即释放保存锁并提示草稿保留
  shell.hostGone()
  const afterOfflineDock = shell.getView().dock
  expect(afterOfflineDock.kind).toBe('picker')
  if (afterOfflineDock.kind === 'picker') expect(afterOfflineDock.picker.hint).toContain('Engine 连接已断开')

  // 断线态再次保存应被 offlineGuard 拒绝，不进入 pending 且提示 Engine 未连接
  const cmdCount = spy.commands.length
  shell.key({ kind: 'enter' })
  expect(spy.commands.length).toBe(cmdCount)
  expect(shell.getView().toast?.message).toContain('Engine 未连接')
  const rejectedDock = shell.getView().dock
  if (rejectedDock.kind === 'picker') expect(rejectedDock.picker.hint).not.toContain('正在保存…')

  // 2) 重连后验证 loading / waiting / configPending 与 waitsForSession 在断线时清空
  shell.key({ kind: 'ctrl+r' })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < 6 && shell.getView().dock.kind !== 'input'; i += 1) {
    shell.key({ kind: 'escape' })
  }
  expect(shell.getView().dock.kind).toBe('input')
  shell.key({ kind: 'paste', text: '/config' })
  shell.key({ kind: 'enter' })
  expect(shell.getView().loading?.command).toBe('/config')
  shell.hostGone()
  expect(shell.getView().loading).toBeNull()

  // 晚到的 /config 目录回包不应弹出 config picker（waiting 与 configPending 已清空）
  spy.emit(event('model.catalog', { entries: [], configuredModels: {} }))
  spy.emit(event('mcp.catalog', { servers: [] }))
  spy.emit(event('web.state', { provider: 'local', cantrip: { provider: 'local', model: 'm' } }))
  expect(shell.getView().dock.kind).toBe('input')

  // 3) waitsForSession 在断线时清空：无 sessionId 时挂起 stop-exit，断线重连后迟到 session.state 不触发停止或退出
  shell.key({ kind: 'ctrl+r' })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  spy.emit(event('turn.start', {}))
  shell.key({ kind: 'ctrl+c' }) // 打开 task-interrupt 菜单
  shell.key({ kind: 'char', char: '3' }) // stop-exit -> waitsForSession = 'exit'
  shell.hostGone()
  shell.key({ kind: 'ctrl+r' })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  spy.emit(event('session.state', { active: 's-late', sessions: [{ id: 's-late', title: 'Late', at: 1, archived: false }] }))
  expect(stops).toEqual([])
  expect(shell.getView().leaving).toBe(false)

  // 4) managementPending 与 '正在保存…' flash 在断线时清空，按键立刻恢复
  shell.key({ kind: 'paste', text: '/resume' })
  shell.key({ kind: 'enter' })
  spy.emit(event('session.state', {
    active: 's-late',
    sessions: [{ id: 's-late', title: 'Old', at: 1, archived: false, canArchive: true }],
  }))
  shell.key({ kind: 'ctrl+g' })
  shell.key({ kind: 'down' })
  shell.key({ kind: 'enter' }) // rename prompt
  shell.key({ kind: 'char', char: '2' })
  shell.key({ kind: 'enter' }) // managementPending = 'session.rename', flash = '正在保存…'
  expect(shell.getView().flash).toBe('正在保存…')
  shell.hostGone()
  expect(shell.getView().flash).toBeNull()
  shell.key({ kind: 'escape' })
  expect(shell.getView().dock.kind).not.toBe('prompt')

  shell.dispose()
})

test('managementPending 期间不阻断 task-interrupt 菜单的快捷键与方向/确认键', () => {
  const spy = createSpyTransport()
  const stops: string[] = []
  const shell = createShell(spy.transport, {
    magicBase: '/test/.magic',
    stop: (session, scope) => { stops.push(`${session}:${scope}`) },
  })
  spy.emit(event('session.state', {
    active: 's1',
    sessions: [{ id: 's1', title: 'Old', at: 1, archived: false, canArchive: true }],
  }))
  shell.key({ kind: 'paste', text: '/resume' })
  shell.key({ kind: 'enter' })
  spy.emit(event('session.state', {
    active: 's1',
    sessions: [{ id: 's1', title: 'Old', at: 1, archived: false, canArchive: true }],
  }))
  shell.key({ kind: 'ctrl+g' })
  shell.key({ kind: 'down' })
  shell.key({ kind: 'enter' })
  shell.key({ kind: 'char', char: '2' })
  shell.key({ kind: 'enter' }) // managementPending = 'session.rename'
  expect(shell.getView().flash).toBe('正在保存…')

  spy.emit(event('turn.start', {}))
  shell.key({ kind: 'ctrl+c' }) // 打开 task-interrupt 菜单
  const taskDock = shell.getView().dock
  expect(taskDock.kind).toBe('picker')
  if (taskDock.kind === 'picker') {
    expect(taskDock.picker.source).toBe('task')
    expect(taskDock.picker.selected).toBe(0)
  }

  // 方向键 ↓ / ↑ 应正常移动选中项
  shell.key({ kind: 'down' })
  const movedDown = shell.getView().dock
  if (movedDown.kind === 'picker') expect(movedDown.picker.selected).toBe(1)
  shell.key({ kind: 'up' })
  const movedUp = shell.getView().dock
  if (movedUp.kind === 'picker') expect(movedUp.picker.selected).toBe(0)

  // 数字快捷键 1 应直接触发 stop
  shell.key({ kind: 'char', char: '1' })
  expect(stops).toEqual(['s1:collaboration'])
  shell.dispose()
})
