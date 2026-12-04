import { expect, test } from 'bun:test'
import { TEST_AT, event } from './events.ts'
import { createStage } from './screen.ts'

/**
 * `/status` 会话信息面板（2026-12-04 用户定稿，取代 11-22 的输出块设计）：
 *
 * - **面板不是输出块**——`/status` 把输入区临时换成只读卡，按键归屏、`Esc` 收起；
 *   状态快照**不落记录区**（落进去就是一份过时的假档案）；
 * - **内容是 session info**：会话名 · 完整 id（独占一行，可整段复制）· 工作区 ·
 *   最后一次压缩（时间 · 重点 · 触发方式）——状态行已有的（模型/用量/思考档）不进卡；
 * - **成功是默认态**——压缩不说「已完成」，失败才点名；
 * - **新会话如实降级**——「新会话」＋启动根，id 与压缩两行省略。
 */

const AT = TEST_AT + 900

const clockOf = (at: number): string => {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

const entries = [
  { provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [] } } },
]

function sessionStage() {
  const stage = createStage({ workspaceRoots: ['/Users/jamie/namespace/github/magic-code'] })
  stage.feed([
    event('session.state', { active: 'a1b2c3d4e5f6a7b8', sessions: [{ archived: false, id: 'a1b2c3d4e5f6a7b8', title: '修复时区处理…', at: 1, workspace: ['/Users/jamie/namespace/github/magic-code'] }] }),
    event('model.catalog', { entries, configuredModels: { cantrip: { provider: 'minimax', model: 'MiniMax-M3' } } }),
  ])
  return stage
}

function openStatus(stage: ReturnType<typeof sessionStage>) {
  stage.type('/status')
  stage.press({ kind: 'enter' })
  const view = stage.shell.getView()
  if (view.dock.kind !== 'picker' || view.dock.picker.source !== 'status') throw new Error('没有开出状态面板')
  return view.dock.picker
}

/** 行查找——断言只认「标签 → 值」，不认行序（面板行的增减不该牵连全部用例）。 */
function valueOf(picker: ReturnType<typeof openStatus>, label: string): string | undefined {
  return picker.rows.find(row => row.label === label)?.meta
}

test('面板取代输入区；记录区不再落输出块', () => {
  const stage = sessionStage()
  const picker = openStatus(stage)
  expect(picker.title).toBe('状态')
  const settled = stage.shell.getView().settled
  expect(settled.some(row => row.kind === 'output')).toBe(false)
})

test('有会话：会话名 / 完整 id（可整段复制）/ 锚定工作区；模型与用量不再进卡', () => {
  const picker = openStatus(sessionStage())
  expect(valueOf(picker, '会话名')).toBe('修复时区处理…')
  expect(valueOf(picker, '会话 id')).toBe('a1b2c3d4e5f6a7b8')
  expect(valueOf(picker, '工作区')).toBe('/Users/jamie/namespace/github/magic-code')
  expect(picker.rows.some(row => row.label === '模型')).toBe(false)
  expect(picker.rows.some(row => row.meta.startsWith('输入'))).toBe(false)
})

test('压缩行：时间 · 重点 · 触发方式；成功不说状态，失败才点名', () => {
  const stage = sessionStage()
  stage.feed([event('compact.state', { requestId: 'r1', trigger: 'slash', focus: '认证模块', state: 'completed' }, { id: 900, turn: null, session: 'a1b2c3d4e5f6a7b8' })])
  expect(valueOf(openStatus(stage), '压缩')).toBe(`${clockOf(AT)} · 重点 认证模块 · Slash`)

  const failed = sessionStage()
  failed.feed([event('compact.state', { requestId: 'r1', trigger: 'auto', focus: '认证模块', state: 'failed', reason: '额度不足' }, { id: 900, turn: null, session: 'a1b2c3d4e5f6a7b8' })])
  expect(valueOf(openStatus(failed), '压缩')).toBe(`${clockOf(AT)} · 重点 认证模块 · Auto · 失败`)
})

test('压缩只说最后一次；旧账没记触发方式就只说时间与重点（不猜 requestId 形态）', () => {
  const stage = sessionStage()
  stage.feed([
    event('compact.state', { requestId: 'r1', trigger: 'slash', focus: '旧重点', state: 'completed' }, { id: 900, turn: null, session: 'a1b2c3d4e5f6a7b8' }),
    event('compact.state', { requestId: 'r2', state: 'completed' }, { id: 901, turn: null, session: 'a1b2c3d4e5f6a7b8' }),
  ])
  const meta = valueOf(openStatus(stage), '压缩')
  expect(meta).not.toContain('旧重点')
  expect(meta?.startsWith(clockOf(TEST_AT + 901))).toBe(true)
  expect(meta).not.toContain('slash')
  expect(meta).not.toContain('Auto')
})

test('新会话：如实「新会话」＋启动根；id 与压缩两行省略', () => {
  const stage = createStage({ workspaceRoots: ['/Users/jamie/namespace/github/magic-code'] })
  const picker = openStatus(stage)
  expect(valueOf(picker, '会话名')).toBe('新会话')
  expect(valueOf(picker, '工作区')).toBe('/Users/jamie/namespace/github/magic-code')
  expect(picker.rows.some(row => row.label === '会话 id')).toBe(false)
  expect(picker.rows.some(row => row.label === '压缩')).toBe(false)
})

test('多根工作区全列（联合作用域）；旧账缺席＝整行不出现', () => {
  const stage = createStage({ workspaceRoots: ['/a'] })
  stage.feed([
    event('session.state', { active: 'a1b2c3d4e5f6a7b8', sessions: [{ archived: false, id: 'a1b2c3d4e5f6a7b8', title: '修复时区处理…', at: 1, workspace: ['/a', '/b'] }] }),
    event('model.catalog', { entries, configuredModels: { cantrip: { provider: 'minimax', model: 'MiniMax-M3' } } }),
  ])
  expect(valueOf(openStatus(stage), '工作区')).toBe('/a ＋ /b')

  // 列加上之前落账的会话没有 workspace 字段＝无法知道，不编
  const legacy = createStage({ workspaceRoots: ['/a'] })
  legacy.feed([
    event('session.state', { active: 'a1b2c3d4e5f6a7b8', sessions: [{ archived: false, id: 'a1b2c3d4e5f6a7b8', title: '修复时区处理…', at: 1 }] }),
    event('model.catalog', { entries, configuredModels: { cantrip: { provider: 'minimax', model: 'MiniMax-M3' } } }),
  ])
  expect(valueOf(openStatus(legacy), '工作区')).toBeUndefined()
})

test('Esc 收起回输入行', () => {
  const stage = sessionStage()
  openStatus(stage)
  stage.press({ kind: 'escape' })
  expect(stage.shell.getView().dock.kind).toBe('input')
})
