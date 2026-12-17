/**
 * A5 & A6 · `/goal` 独立顶栏、行内参数提示（`argHintOf`）与 `plan.goal` 解耦验收。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { createElement as h } from 'react'
import { renderToString } from 'ink'
import { createShell, type Shell } from '../src/shell.ts'
import { AppView, dockHeightOf } from '../src/components/app.ts'
import { argHintOf } from '../src/view.ts'
import { createSpyTransport } from './fakes.ts'
import { event } from './events.ts'
import { plain } from './screen.ts'

const shells: Shell[] = []
afterEach(() => { for (const shell of shells.splice(0)) shell.dispose() })

describe('A5 & A6 · /goal 顶栏展示、命令四态与 composer argHint', () => {
  test('A6：草稿命中 /goal 时在光标后呈现 [<condition> | pause | stop]，输入参数后隐去，账与屏同源', () => {
    expect(argHintOf('/goal')).toBe('[<condition> | pause | stop]')
    expect(argHintOf('/goal ')).toBe('[<condition> | pause | stop]')
    expect(argHintOf('/goal 完成重构')).toBeUndefined()

    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }))

    shell.key({ kind: 'paste', text: '/goal' })
    const hintedView = shell.getView()
    const hintedScreen = plain(renderToString(h(AppView, { view: hintedView, columns: 100, rows: 30 }), { columns: 100 }))
    expect(hintedScreen).toContain('/goal [<condition> | pause | stop]')

    shell.key({ kind: 'paste', text: ' 跑完回归' })
    const typedScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(typedScreen).toContain('/goal 跑完回归')
    expect(typedScreen).not.toContain('[<condition> | pause | stop]')
  })

  test('A5：/goal 完整交互（空未启用提示；空白会话设目标直发；active 查询耗时；pause 冻结；paused→/goal 恢复；stop 隐去）', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)

    // 1) 未设定 goal 时输入裸 /goal 回车 → 仅本地用法提示，不开启 goal，保留草稿
    shell.key({ kind: 'paste', text: '/goal ' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.filter(c => c.type === 'goal.set' || (c.type === 'input.submit' && c.local !== true))).toHaveLength(0)
    expect(shell.getView().draft).toBe('/goal ')
    expect(shell.getView().toast).toMatchObject({ message: '认得的用法：/goal <目标> · /goal pause · /goal stop' })

    // 2) 在尚未建会话的空闲期也可直接补全目标并发送 goal.set（不要求先发普通聊天）
    shell.key({ kind: 'paste', text: '完成全量迁移并过测试' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.set' && c.text === '完成全量迁移并过测试')).toBe(true)

    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }))
    spy.emit(event('plan.changed', {
      entry: 10,
      plan: { goal: '节点个人计划', notes: '', steps: [{ text: '写代码', status: 'in_progress' }] },
    }, { session: 's1' }))

    const screenBeforeGoal = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    const startAt = Date.now() - 5_000
    spy.emit(event('goal.changed', {
      goal: { text: '完成全量迁移并过测试', setAt: startAt, status: 'active', elapsedMs: 0, activeSince: startAt },
    }))
    const screenWithGoal = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(screenWithGoal).toContain('Goal')
    expect(screenWithGoal).toContain('完成全量迁移并过测试')
    expect(screenWithGoal).toContain('5s · /goal pause · /goal stop')
    expect(screenWithGoal.split('\n').some(l => l.includes('Goal') && l.includes('/goal pause') && l.includes('/goal stop'))).toBe(true)
    expect(screenWithGoal).toContain('节点个人计划')
    expect(dockHeightOf(shell.getView(), 100, 30)).toBe(1)
    expect(screenWithGoal.split('\n').length).toBe(screenBeforeGoal.split('\n').length + 1)

    // 3) active 时输入空 `/goal` 回车 → 展示当前目标与真实耗时，清空草稿，不发 goal.pause/stop/resume
    const beforeEmptyInspect = spy.commands.filter(c => c.type.startsWith('goal.')).length
    shell.key({ kind: 'paste', text: '/goal' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.filter(c => c.type.startsWith('goal.')).length).toBe(beforeEmptyInspect)
    expect(shell.getView().draft).toBe('')
    const inspectScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(inspectScreen).toContain('/goal 状态')
    expect(inspectScreen).toContain('进行中')

    // 4) `/goal pause` → 发送 goal.pause；顶栏冻结显示已暂停时长与恢复提示
    shell.key({ kind: 'paste', text: '/goal pause' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.pause' && c.session === 's1')).toBe(true)
    spy.emit(event('goal.changed', {
      goal: { text: '完成全量迁移并过测试', setAt: startAt, status: 'paused', elapsedMs: 12_000, activeSince: null },
    }))
    const pausedScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(pausedScreen).toContain('Goal ⏸')
    expect(pausedScreen).toContain('已暂停 12s · /goal 恢复 · /goal stop')

    // 5) paused 时输入空 `/goal` 回车 → 触发 goal.resume 恢复运行
    shell.key({ kind: 'paste', text: '/goal' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.resume' && c.session === 's1')).toBe(true)

    // 6) `/goal stop` 解除后独立顶栏隐去，plan.goal 原样保留
    shell.key({ kind: 'paste', text: '/goal stop' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.stop' && c.session === 's1')).toBe(true)
    spy.emit(event('goal.changed', { goal: null }))
    const screenAfterStop = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(screenAfterStop.split('\n').some(l => l.includes('Goal') && l.includes('/goal stop'))).toBe(false)
    expect(shell.getView().goal).toBeNull()
    expect(screenAfterStop).toContain('节点个人计划')
  })

  test('会话切换（/clear、/resume、session.state 切会话）清空旧 view.goal；接回后由 goal.changed 恢复且不产生重复回执；空白开张与拒切保留当前 goal', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)

    // 1) 空白页通过 /goal 开张，随后首个 session.state(null -> s1, turn=null) 到来时必须保留 view.goal
    const startAt = Date.now() - 3_000
    shell.key({ kind: 'paste', text: '/goal 完成目标 A' })
    shell.key({ kind: 'enter' })
    spy.emit(event('goal.changed', {
      goal: { text: '完成目标 A', setAt: startAt, status: 'active', elapsedMs: 0, activeSince: startAt },
    }, { session: 's1' }))
    expect(shell.getView().goal?.text).toBe('完成目标 A')

    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 1 }] }, { session: 's1' }))
    expect(shell.getView().sessionId).toBe('s1')
    expect(shell.getView().goal?.text).toBe('完成目标 A')

    // 2) 运行中 /clear 被拒（note !== undefined）不清空当前 goal
    shell.key({ kind: 'paste', text: '/clear' })
    shell.key({ kind: 'enter' })
    spy.emit(event('session.state', {
      active: 's1',
      sessions: [{ archived: false, id: 's1', at: 1 }],
      note: '正在跑一轮',
    }, { session: 's1' }))
    expect(shell.getView().goal?.text).toBe('完成目标 A')

    // 3) 正常 /clear（turn='new'）立即清空 view.goal，顶栏隐去
    shell.key({ kind: 'paste', text: '/clear' })
    shell.key({ kind: 'enter' })
    spy.emit(event('session.state', { active: '', sessions: [{ archived: false, id: 's1', at: 1 }] }, { session: '' }))
    expect(shell.getView().sessionId).toBeNull()
    expect(shell.getView().goal).toBeNull()
    const clearedScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(clearedScreen).not.toContain('完成目标 A')

    // 4) 通过 /resume 选择 s2，切回后收到 s2 的 goal.changed（无 lastVerdict），无重复回执
    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 1 }, { archived: false, id: 's2', at: 2 }] }, { session: 's1' }))
    spy.emit(event('goal.changed', {
      goal: { text: '目标一', setAt: startAt, status: 'active', elapsedMs: 0, activeSince: startAt },
    }, { session: 's1' }))
    expect(shell.getView().goal?.text).toBe('目标一')

    shell.key({ kind: 'paste', text: '/resume' })
    shell.key({ kind: 'enter' })
    spy.emit(event('session.state', {
      active: 's1',
      sessions: [{ archived: false, id: 's1', at: 1, title: '会话一' }, { archived: false, id: 's2', at: 2, title: '会话二' }],
    }, { session: 's1' }))
    shell.key({ kind: 'down' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'session.open' && c.session === 's2')).toBe(true)

    // session.open 答复 session.state(active='s2') 时先清掉 s1 残留的 view.goal
    spy.emit(event('session.state', {
      active: 's2',
      sessions: [{ archived: false, id: 's1', at: 1, title: '会话一' }, { archived: false, id: 's2', at: 2, title: '会话二' }],
    }, { session: 's2' }))
    expect(shell.getView().sessionId).toBe('s2')
    expect(shell.getView().goal).toBeNull()

    // 随后 history.read 补发 s2 的持久化 paused goal（不带 lastVerdict，不写重复回执）
    const receiptsBeforeHydrate = shell.getView().settled.filter(r => r.kind === 'receipt').length
    spy.emit(event('session.history', { session: 's2', entries: [], done: true }, { session: 's2' }))
    spy.emit(event('goal.changed', {
      goal: { text: '目标二（暂停中）', setAt: startAt, status: 'paused', elapsedMs: 42_000, activeSince: null },
    }, { session: 's2' }))
    expect(shell.getView().goal).toEqual({
      text: '目标二（暂停中）',
      setAt: startAt,
      status: 'paused',
      elapsedMs: 42_000,
      activeSince: null,
    })
    expect(shell.getView().settled.filter(r => r.kind === 'receipt').length).toBe(receiptsBeforeHydrate)
    const resumedScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(resumedScreen).toContain('Goal ⏸')
    expect(resumedScreen).toContain('目标二（暂停中）')

    // 5) 切换到无目标的 s3（即使没有 turn 标记，switched===true）：旧 view.goal 必须清零
    spy.emit(event('session.state', {
      active: 's3',
      sessions: [{ archived: false, id: 's3', at: 3, title: '无目标会话' }],
    }, { session: 's3' }))
    expect(shell.getView().sessionId).toBe('s3')
    expect(shell.getView().goal).toBeNull()
  })
})
