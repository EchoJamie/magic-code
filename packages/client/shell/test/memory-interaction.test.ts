import { expect, test } from 'bun:test'
import type { Command, NoteState } from '@magic/contracts'
import { createStage } from './screen.ts'
import { event } from './events.ts'

const enter = { kind: 'enter' } as const
function last<T extends Command['type']>(stage: ReturnType<typeof createStage>, type: T): Command & { type: T } {
  return stage.commands().findLast(command => command.type === type) as Command & { type: T }
}
function choose(stage: ReturnType<typeof createStage>, value: string) {
  const view = stage.shell.getView()
  if (view.dock.kind !== 'picker') throw new Error('未打开阅读层')
  const index = view.dock.picker.rows.findIndex(row => row.value === value)
  if (index < 0) throw new Error(`找不到动作 ${value}`)
  const move = index - view.dock.picker.selected
  for (let n = 0; n < Math.abs(move); n++) stage.press({ kind: move > 0 ? 'down' : 'up' })
  stage.press(enter)
}

test('已受理会话引用可沿来源入口读取，始终携带原输入身份', () => {
  const stage = createStage()
  stage.feed([event('session.state', { active: 'target', sessions: [{ id: 'target', at: 1, archived: false }] })])
  stage.type('/memory '); stage.press(enter)
  const request = last(stage, 'memory.read')
  stage.feed([event('memory.state', { requestId: request.requestId, session: 'target', workspace: [], references: [{ inputRef: 'accepted-input', title: '@历史工作', source: 'origin', through: 9, sources: [{ session: 'origin', entry: 7 }] }] })])
  choose(stage, 'reference:0'); choose(stage, 'reference-source:0')
  expect(last(stage, 'memory.source')).toMatchObject({ session: 'target', inputRef: 'accepted-input', source: { session: 'origin', entry: 7 } })
  expect(stage.commands().some(command => command.type === 'input.submit')).toBe(false)
})

function openNotes() {
  const stage = createStage()
  stage.feed([event('session.state', { active: 'notes-session', sessions: [{ id: 'notes-session', title: '中文任务 👩🏽‍💻', at: 1, archived: false }] })])
  stage.type('/memory '); stage.press(enter)
  return stage
}
function deliverNotes(stage: ReturnType<typeof createStage>, notes?: NoteState) {
  const request = last(stage, 'memory.read')
  stage.feed([event('memory.state', { requestId: request.requestId, session: request.session, workspace: [], notes })])
}
function noteState(path = 'MEMORY.md', text = '正文 👩🏽‍💻 é', next?: number): NoteState {
  return { directory: '/isolated/notes', path, status: 'ready', files: [path], page: {
    session: 'notes-session', path, absolute: '/isolated/notes/' + path, text, from: 1,
    through: next === undefined ? 2 : 1, totalLines: next === undefined ? 2 : 9999, complete: next === undefined, next, cursor: 'opaque-version',
    links: [{ kind: 'note', label: '同名主题', path: '子目录/主题.md' }, { kind: 'unavailable', label: '越界位置', target: '../业务.md', reason: '不在本会话笔记范围' }, { kind: 'source', label: '原始交代', source: { session: 'notes-session', entry: 2 } }],
  } }
}
function picker(stage: ReturnType<typeof createStage>) {
  const dock = stage.shell.getView().dock
  if (dock.kind !== 'picker') throw new Error('应在阅读层')
  return dock.picker
}
test('笔记空态与仅主题可辨，读取不查询知识，主题纠正以路径身份入稿和召回', async () => {
  const stage = openNotes()
  deliverNotes(stage, { directory: '/isolated/notes', path: 'MEMORY.md', status: 'entry-missing', files: ['子目录/主题.md'] })
  expect(picker(stage).hint).toContain('尚无入口笔记')
  choose(stage, 'file:子目录/主题.md')
  expect(last(stage, 'memory.read')).toMatchObject({ session: 'notes-session', path: '子目录/主题.md' })
  deliverNotes(stage, noteState('子目录/主题.md'))
  for (const columns of [100, 200]) {
    const screen = await stage.screen({ columns, rows: 40 })
    expect(screen.has('子目录/主题.md')).toBe(true)
    expect(screen.has('修订')).toBe(false)
    expect(screen.has('opaque-version')).toBe(false)
  }
  choose(stage, 'correct-note')
  expect(stage.shell.getView().refs[0]).toMatchObject({ kind: 'note', source: '子目录/主题.md', session: 'notes-session' })
  expect(stage.commands().some(command => command.type === 'input.submit')).toBe(false)
  stage.type(' 请纠正这段'); stage.press(enter)
  const input = last(stage, 'input.submit')
  expect(input.refs?.[0]).toMatchObject({ kind: 'note', source: '子目录/主题.md', session: 'notes-session' })
  stage.press({ kind: 'up' })
  expect(stage.shell.getView().refs[0]).toMatchObject({ kind: 'note', source: '子目录/主题.md', session: 'notes-session' })
})
test('笔记续读带宿主游标，变化不混拼，重新读取与来源往返保持身份', () => {
  const stage = openNotes()
  deliverNotes(stage, noteState('MEMORY.md', '旧片段', 3))
  choose(stage, 'next-note')
  expect(last(stage, 'memory.read')).toMatchObject({ from: 3, cursor: 'opaque-version', path: 'MEMORY.md' })
  deliverNotes(stage, { directory: '/isolated/notes', path: 'MEMORY.md', status: 'changed', files: ['MEMORY.md'] })
  expect(picker(stage).hint).toContain('内容已变化')
  expect(picker(stage).detail).toContain('旧片段')
  expect(picker(stage).rows.some(row => row.value === 'next-note')).toBe(false)
  choose(stage, 'refresh')
  expect(last(stage, 'memory.read').cursor).toBeUndefined()
  expect(last(stage, 'memory.read').from).toBeUndefined()
  deliverNotes(stage, noteState('MEMORY.md', '外部编辑后的当前正文'))
  expect(picker(stage).detail).toContain('外部编辑后的当前正文')
  expect(picker(stage).detail).not.toContain('旧片段')
  choose(stage, 'link:1')
  expect(picker(stage).hint).toContain('不在本会话笔记范围')
  choose(stage, 'link:2')
  expect(last(stage, 'memory.source')).toMatchObject({ path: 'MEMORY.md', source: { session: 'notes-session', entry: 2 } })
  stage.press({ kind: 'escape' })
  expect(picker(stage).detail).toContain('外部编辑后的当前正文')
})
test('笔记读取失败和缺失保留旧内容，迟到主题响应不覆盖返回页', () => {
  const stage = openNotes()
  deliverNotes(stage, noteState())
  choose(stage, 'refresh')
  stage.feed([event('memory.state', { requestId: last(stage, 'memory.read').requestId, workspace: [], session: 'notes-session', error: '读取被拒绝' })])
  expect(picker(stage).detail).toContain('正文 👩🏽‍💻 é')
  expect(picker(stage).hint).toContain('读取被拒绝')
  choose(stage, 'refresh')
  deliverNotes(stage, { directory: '/isolated/notes', path: 'MEMORY.md', status: 'missing', files: [] })
  expect(picker(stage).detail).toContain('正文 👩🏽‍💻 é')
  expect(picker(stage).hint).toContain('文件已不存在')
  choose(stage, 'refresh')
  deliverNotes(stage, { directory: '/isolated/notes', path: 'MEMORY.md', status: 'empty', files: [] })
  expect(picker(stage).detail).toContain('正文 👩🏽‍💻 é')
  expect(picker(stage).hint).toContain('此前已读内容保留')
  choose(stage, 'refresh'); deliverNotes(stage, noteState())
  choose(stage, 'link:0')
  const request = last(stage, 'memory.read')
  stage.press({ kind: 'escape' })
  stage.feed([event('memory.state', { requestId: request.requestId, workspace: [], session: 'notes-session', notes: noteState('子目录/主题.md', '迟到主题') })])
  expect(picker(stage).detail).toContain('正文 👩🏽‍💻 é')
  expect(picker(stage).detail).not.toContain('迟到主题')
})

test('/memory tidy 触发独立笔记整理命令并呈现完成、空态与失败回执', () => {
  const stage = createStage()
  stage.feed([event('session.state', { active: 'tidy-session', sessions: [{ id: 'tidy-session', at: 1, archived: false }] })])
  stage.type('/memory tidy 已完成第一阶段，精简排查细节')
  stage.press(enter)

  const cmd = last(stage, 'memory.tidy')
  expect(cmd).toMatchObject({ type: 'memory.tidy', session: 'tidy-session', focus: '已完成第一阶段，精简排查细节' })
  expect(stage.shell.getView().draft).toBe('')
  expect(stage.shell.getView().flash).toBe('正在整理工作笔记 MEMORY.md…')

  stage.feed([event('memory.tidy.state', { requestId: cmd.requestId, state: 'completed', path: 'MEMORY.md' }, { session: 'tidy-session' })])
  expect(stage.shell.getView().flash).toBeNull()
  expect(stage.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt', text: '已整理工作笔记 MEMORY.md' })

  stage.feed([event('memory.tidy.state', { requestId: 'r2', state: 'no-material', reason: '当前会话尚无工作笔记或记录可整理' }, { session: 'tidy-session' })])
  expect(stage.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt', text: '当前会话尚无工作笔记或记录可整理' })

  stage.feed([event('memory.tidy.state', { requestId: 'r3', state: 'failed', reason: '模型不可用' }, { session: 'tidy-session' })])
  expect(stage.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt', text: '整理工作笔记失败：模型不可用' })
})
