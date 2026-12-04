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

describe('A5 & A6 · /goal 顶栏展示、命令三态与 composer argHint', () => {
  test('A6：草稿命中 /goal 时在光标后呈现 [<condition> | clear]，输入参数后隐去，账与屏同源', () => {
    expect(argHintOf('/goal')).toBe('[<condition> | clear]')
    expect(argHintOf('/goal ')).toBe('[<condition> | clear]')
    expect(argHintOf('/goal 完成重构')).toBeUndefined()

    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }))

    shell.key({ kind: 'paste', text: '/goal' })
    const hintedView = shell.getView()
    const hintedScreen = plain(renderToString(h(AppView, { view: hintedView, columns: 100, rows: 30 }), { columns: 100 }))
    expect(hintedScreen).toContain('/goal [<condition> | clear]')

    shell.key({ kind: 'paste', text: ' 跑完回归' })
    const typedScreen = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(typedScreen).toContain('/goal 跑完回归')
    expect(typedScreen).not.toContain('[<condition> | clear]')
  })

  test('A5：/goal 三态（裸命令仅本地提示不发模型；设目标后独立顶栏出现且不占 plan.goal；clear 后隐去）', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }))

    // 裸 /goal 回车 → 仅本地用法提示，不触发模型回合，保留原草稿供继续补充
    shell.key({ kind: 'paste', text: '/goal ' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.filter(c => c.type === 'goal.set' || (c.type === 'input.submit' && c.local !== true))).toHaveLength(0)
    expect(shell.getView().draft).toBe('/goal ')
    expect(shell.getView().toast).toMatchObject({ message: '认得的用法：/goal <目标> · /goal clear' })

    // 先设置个体计划笔记 plan.goal（plan.changed），确认二者互不覆盖
    spy.emit(event('plan.changed', {
      entry: 10,
      plan: { goal: '节点个人计划', notes: '', steps: [{ text: '写代码', status: 'in_progress' }] },
    }, { session: 's1' }))
    // 在保留的 `/goal ` 后补全目标并发送
    shell.key({ kind: 'paste', text: '完成全量迁移并过测试' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.set' && c.text === '完成全量迁移并过测试')).toBe(true)

    const screenBeforeGoal = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    spy.emit(event('goal.changed', {
      goal: { text: '完成全量迁移并过测试', setAt: Date.now() - 5_000 },
    }))
    const screenWithGoal = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(screenWithGoal).toContain('Goal')
    expect(screenWithGoal).toContain('完成全量迁移并过测试')
    expect(screenWithGoal).toContain('/goal clear')
    expect(screenWithGoal.split('\n').some(l => l.includes('Goal') && l.includes('/goal clear'))).toBe(true)
    expect(screenWithGoal).toContain('节点个人计划')
    expect(dockHeightOf(shell.getView(), 100, 30)).toBe(1)
    expect(screenWithGoal.split('\n').length).toBe(screenBeforeGoal.split('\n').length + 1)

    // /goal clear 解除后独立顶栏隐去，plan.goal 原样保留
    shell.key({ kind: 'paste', text: '/goal clear' })
    shell.key({ kind: 'enter' })
    expect(spy.commands.some(c => c.type === 'goal.clear')).toBe(true)
    spy.emit(event('goal.changed', { goal: null }))
    const screenAfterClear = plain(renderToString(h(AppView, { view: shell.getView(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(screenAfterClear.split('\n').some(l => l.includes('Goal') && l.includes('/goal clear'))).toBe(false)
    expect(shell.getView().goal).toBeNull()
    expect(screenAfterClear).toContain('节点个人计划')
  })
})
