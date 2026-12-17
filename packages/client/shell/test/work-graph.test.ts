import { afterEach, describe, expect, test } from 'bun:test'
import { createElement as h } from 'react'
import { renderToString } from 'ink'
import type { BoardMessage, CollaborationView } from '@magic/contracts'
import { createShell, type Shell, type ShellOptions } from '../src/shell.ts'
import { AppView, dockHeightOf } from '../src/components/app.ts'
import { logLines } from '../src/components/log.ts'
import {
  collaborationStatus,
  collaborationSummaryText,
  currentMember,
  graphRows,
  memberRows,
  memberState,
  workTabs,
} from '../src/boards/conversation/work-graph.ts'
import { displayWidth } from '../src/components/lines.ts'
import { createSpyTransport } from './fakes.ts'
import { event } from './events.ts'
import { plain, show } from './screen.ts'
import {
  collaborationFixture,
  memberEntries,
  memberMessages,
  memberSessionView,
  originEntries,
} from './work-graph-fixture.ts'

const shells: Shell[] = []
afterEach(() => { for (const shell of shells.splice(0)) shell.dispose() })

export function collaborationStage(options: Omit<ShellOptions, 'magicBase'> = {}) {
  const spy = createSpyTransport()
  let active = 'origin'
  const snapshot = (): CollaborationView => active === 'member' ? memberSessionView : collaborationFixture
  const shell = createShell({
    ...spy.transport,
    send(command) {
      spy.transport.send(command)
      if (command.type === 'collaboration.read') spy.emit(event('collaboration.view', snapshot()))
      if (command.type === 'model.list') {
        spy.emit(event('model.catalog', {
          entries: [{ provider: 'local' }],
          configuredModels: { cantrip: { provider: 'local', model: 'mini' } },
          current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'local', model: 'mini' },
        }))
      }
      if (command.type === 'session.open') {
        active = command.session === 'member' ? 'member' : 'origin'
        spy.emit(event('session.state', { active, sessions: [{ archived: false, id: 'origin', title: '修复回调', at: 0 }, { archived: false, id: 'member', at: 0 }] }, { session: active }))
        spy.emit(event('session.history', {
          session: active,
          done: true,
          entries: active === 'member' ? memberEntries : originEntries,
          ...(active === 'member' ? { messages: memberMessages } : {}),
        }, { session: active }))
        spy.emit(event('collaboration.view', snapshot()))
      }
    },
  }, { magicBase: '/test/.magic', ...options })
  shells.push(shell)
  spy.emit(event('session.state', { active: 'origin', sessions: [{ archived: false, id: 'origin', title: '修复回调', at: 0 }, { archived: false, id: 'member', at: 0 }] }))
  spy.emit(event('collaboration.view', collaborationFixture))
  const key = (kind: 'tab' | 'enter' | 'left' | 'escape' | 'down' | 'up') => shell.key({ kind })
  const pick = (value: string) => {
    const dock = shell.getView().dock
    if (dock.kind !== 'picker') throw new Error('没有选择器')
    const index = dock.picker.rows.findIndex((row) => row.value === value)
    if (index < 0) throw new Error(`找不到 ${value}`)
    for (let i = 0; i < (index - dock.picker.selected + dock.picker.rows.length) % dock.picker.rows.length; i++) key('down')
    key('enter')
  }
  const enter = (member = 'member') => { key('tab'); pick(member) }
  return {
    spy,
    shell,
    key,
    pick,
    enter,
    text: (text: string) => shell.key({ kind: 'paste', text }),
    screen: (columns = 100, rows = 30) => plain(renderToString(h(AppView, { view: shell.getView(), columns, rows }), { columns })),
    view: () => shell.getView(),
  }
}

test('主/子会话状态条与摘要正确呈现 Board、成员角色/worktree 与工作态', () => {
  expect(collaborationSummaryText({ collaboration: undefined, sessionId: 'origin' })).toBeUndefined()
  expect(collaborationSummaryText({ collaboration: { ...collaborationFixture, collabId: undefined }, sessionId: 'origin' })).toBeUndefined()
  expect(collaborationSummaryText({ collaboration: collaborationFixture, sessionId: 'origin' })).toContain('成员 1')
  expect(collaborationSummaryText({ collaboration: collaborationFixture, sessionId: 'origin' })).toContain('任务 0/2')
  expect(collaborationStatus(collaborationStage().view()).state).toBe('working')

  const app = collaborationStage()
  expect(app.screen()).toContain('Swarm')
  expect(app.screen()).toContain('1 workers')

  app.enter()
  const screen = app.screen()
  expect(screen).toContain('@worker')
  expect(screen).toContain('worktree')
  expect(screen).toContain('/ps')
  expect(currentMember(app.view())?.member.name).toBe('worker')
})

test('协调者退出不影响成员态势；worker lastError 仅在成员状态与告警可见', () => {
  const withError: CollaborationView = {
    ...collaborationFixture,
    members: collaborationFixture.members.map(one => one.member.name === 'worker'
      ? {
          ...one,
          member: { ...one.member, state: 'waiting', lastError: 'quota exceeded' },
          runtime: undefined,
          merged: { state: 'waiting', reason: 'quota exceeded' },
        }
      : { ...one, runtime: undefined }),
  }
  const worker = withError.members.find(one => one.member.name === 'worker')!
  expect(memberState(worker)).toBe('等待中：quota exceeded')
  expect(collaborationSummaryText({ collaboration: withError, sessionId: 'origin' })).toContain('告警：@worker')
  const row = memberRows(withError, 'origin').find(r => r.value === 'member')
  expect(row?.tone).toBe('danger')
  expect(row?.mark).toBe('▲')
  // 系统错误不进入看板消息列表
  expect(withError.messages.some(m => m.content.includes('quota exceeded'))).toBe(false)
})

test('协作列表排除当前会话，展示成员、任务看板与 @mention 消息', () => {
  const app = collaborationStage()
  app.key('tab')
  const dock = app.view().dock
  if (dock.kind !== 'picker') throw new Error('没有协作列表')
  expect(dock.picker.rows.some(row => row.value === 'origin')).toBe(false)
  const worker = dock.picker.rows.find(row => row.value === 'member')
  expect(worker?.label).toContain('@worker')
  expect(worker?.label).toContain('检查回调兼容')
  expect(worker?.mark).toBe('●')
  expect(worker?.meta).toContain('worktree')
  expect(dock.picker.rows.some(row => row.value === 'task:t1')).toBe(true)
  expect(dock.picker.rows.some(row => row.value === 'msg:1')).toBe(true)
})

test('Enter 进入子会话：历史分片隔离，board 消息内联展开，草稿独立', () => {
  const app = collaborationStage()
  app.text('整体草稿')
  app.enter()
  const view = app.view()
  expect(view.sessionId).toBe('member')
  expect(view.draft).toBe('')
  expect(view.settled.some(row => row.kind === 'user' && row.text === '按入口要求核对回调。')).toBe(true)
  const transcript = app.screen()
  expect(transcript).toContain('#2 @coordinator')
  expect(transcript).toContain('保留原状态码')

  app.text('只复核这部分')
  app.key('tab')
  app.pick('whole')
  expect(app.view().sessionId).toBe('origin')
  expect(app.view().draft).toBe('整体草稿')
})

test('子会话正文隔离，工具折叠与 Ctrl+O 展开按当前会话', () => {
  const app = collaborationStage()
  app.enter()
  const output = Array.from({ length: 40 }, (_, index) => `行${index} 输出`).join('\n')
  app.spy.emit(event('tool.call', { name: 'exec', args: { command: 'bun test' } }, { id: 70, session: 'member' }))
  app.spy.emit(event('tool.result', { call: 70, ok: true, output: { text: output } }, { id: 270, session: 'member' }))
  const rows = app.view().rows
  expect(rows.some(row => row.kind === 'tool' && row.name === 'exec')).toBe(true)
  const collapsed = logLines(rows, { columns: 100, expanded: false })
  const expanded = logLines(rows, { columns: 100, expanded: true })
  expect(collapsed.some(line => line.segments.some(piece => piece.text.includes('行39')))).toBe(true)
  expect(collapsed.some(line => line.segments.some(piece => piece.text.includes('行20 输出')))).toBe(false)
  expect(expanded.some(line => line.segments.some(piece => piece.text.includes('行20 输出')))).toBe(true)
})

test('协作列表不包含已退役的 constraints / default-model / stop-work 操作', () => {
  const app = collaborationStage()
  app.key('tab')
  const dock = app.view().dock
  if (dock.kind !== 'picker') throw new Error('没有协作列表')
  const values = dock.picker.rows.map(row => row.value)
  expect(values).toEqual(expect.arrayContaining(['member', 'whole', 'task:t1', 'task:t2']))
  for (const gone of ['constraints', 'default-model', 'records', 'discussions', 'stop-member', 'stop-work']) {
    expect(values).not.toContain(gone)
  }
  app.pick('member')
  expect(app.view().sessionId).toBe('member')
  expect(app.view().dock.kind).toBe('input')
})

test('子会话输入发给当前成员，入口输入只发给协调者且不带 legacy shared', () => {
  const app = collaborationStage()
  app.enter()
  app.text('子会话里的一句')
  app.key('enter')
  expect(app.spy.commands.at(-1)).toMatchObject({ type: 'collaboration.input', member: 'member', input: { text: '子会话里的一句' } })
  expect(app.spy.commands.at(-1)).not.toHaveProperty('shared')

  app.key('tab'); app.pick('whole')
  expect(app.view().sessionId).toBe('origin')
  app.text('入口的一句')
  app.key('enter')
  expect(app.spy.commands.at(-1)).toMatchObject({ type: 'collaboration.input', input: { text: '入口的一句' } })
  expect(app.spy.commands.at(-1)).not.toHaveProperty('shared')
  expect(app.spy.commands.at(-1)).not.toHaveProperty('member')
})

test('子会话停止菜单走 worker 档，Esc 走 run 档', () => {
  const stopped: { session: string; scope: string }[] = []
  const app = collaborationStage({ stop: (session, scope) => stopped.push({ session, scope }) })
  app.enter()
  app.spy.emit(event('turn.start', {}, { session: 'member' }))
  app.shell.key({ kind: 'ctrl+c' })
  const picker = app.view().dock
  if (picker.kind !== 'picker') throw new Error('停止菜单没有打开')
  expect(picker.picker.rows[0]?.label).toBe('停止该成员')
  app.key('enter')
  expect(stopped.at(-1)).toEqual({ session: 'member', scope: 'worker' })

  app.spy.emit(event('turn.start', {}, { session: 'member' }))
  app.key('escape')
  expect(stopped.at(-1)).toEqual({ session: 'member', scope: 'run' })
})

test('子会话复用 /model，将 collaboration.configure 指向该成员会话', () => {
  const app = collaborationStage()
  app.enter()
  app.text('/model ')
  app.key('enter')
  const dock = app.view().dock
  if (dock.kind !== 'picker') throw new Error('模型切换器没有打开')
  expect(dock.picker.rows.map(row => row.value)).toEqual(['cantrip', 'spell', 'arcane'])
  app.pick('cantrip')
  expect(app.spy.commands.at(-1)).toMatchObject({ type: 'collaboration.configure', member: 'member', model: { choice: 'cantrip' } })
})

test('实时看板消息追加到子会话正文且同 seq 不重复', () => {
  const app = collaborationStage()
  app.enter()
  const fresh: BoardMessage = {
    collabId: 'work',
    seq: 3,
    sender: 'coordinator',
    content: '@worker 新到的讨论消息：先看这个。',
    mentions: ['worker'],
    createdAt: 9,
  }
  app.spy.emit(event('collaboration.view', { ...memberSessionView, messages: [...memberMessages, fresh] }))
  expect(app.screen()).toContain('新到的讨论消息')
  const rows = [...app.view().settled, ...app.view().rows].filter(row => row.key === 'board:work:3')
  expect(rows).toHaveLength(1)
  app.spy.emit(event('collaboration.view', { ...memberSessionView, messages: [...memberMessages, fresh] }))
  expect([...app.view().settled, ...app.view().rows].filter(row => row.key === 'board:work:3')).toHaveLength(1)
})

test('换到别的会话后旧协作快照不串线；成员事件不混入', () => {
  const app = collaborationStage()
  const rows = app.view().rows
  app.spy.emit(event('model.delta', { channel: 'text', text: '入口自己的内容' }, { session: 'origin' }))
  expect(app.view().rows.length).toBeGreaterThan(rows.length)
  app.spy.emit(event('session.state', { active: 'another', sessions: [{ archived: false, id: 'another', at: 0 }] }))
  app.spy.emit(event('collaboration.view', collaborationFixture))
  expect(app.view().collaboration).toBeUndefined()
  expect(app.view().inputMember).toBeUndefined()
})

test('子会话退出给出主会话恢复命令', () => {
  const app = collaborationStage()
  app.enter()
  const note = app.shell.exitNote()
  expect(note).toContain('恢复此会话')
  expect(note).toContain(`'origin'`)
  expect(note).not.toContain(`'member'`)
})

test('面板式：页签反白、无分隔线，dockHeightOf 与实屏一致', async () => {
  const stage = collaborationStage()
  stage.key('tab')
  const view = stage.view()
  const columns = 100
  const rows = 30
  const frame = await show([view], { columns, rows })
  const dock = frame.dock
  const tabLine = dock.find((line) => line.text.includes('协作看板') && line.text.includes('后台命令'))
  expect(tabLine).toBeDefined()
  const tabs = frame.cellsOf(tabLine!.row)
  const columnOf = (part: string) => displayWidth(tabLine!.text.slice(0, tabLine!.text.indexOf(part)))
  expect(tabs[columnOf('协作看板')]?.bg).toBe('#eef2f7')
  expect(tabs[columnOf('后台命令')]?.bg).toBe(null)
  expect(dock.slice(dock.indexOf(tabLine!)).some((line) => line.text.includes('──'))).toBe(false)
  expect(dock.length).toBe(dockHeightOf(view, columns, rows))
})

test('Tab 切换协作看板与后台命令两页', () => {
  const stage = collaborationStage()
  stage.key('tab')
  const before = stage.view().dock
  if (before.kind !== 'picker') throw new Error('协作那一屏没打开')
  expect(before.picker.tabs).toEqual(workTabs('collaboration'))

  stage.key('tab')
  const after = stage.view().dock
  if (after.kind !== 'picker') throw new Error('后台那一屏没打开')
  expect(after.picker.tabs).toEqual(workTabs('background'))
})

describe('graphRows 与 token 摘要', () => {
  test('graphRows 投影看板任务 DAG 与依赖状态', () => {
    const withUsage: CollaborationView = {
      ...collaborationFixture,
      usage: { calls: 3, reportedCalls: 3, inputTokens: 2000, outputTokens: 1000, totalTokens: 3000 },
    }
    expect(collaborationSummaryText({ collaboration: withUsage, sessionId: 'origin' })).toContain('3k tok')
    const rows = graphRows(withUsage)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.label).toContain('t1 · 回调校验')
    expect(rows[1]!.label).toContain('待前置：t1')
  })
})
