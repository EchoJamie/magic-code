/** 验证输入区生命周期与草稿保留；内存渲染不验证终端光标转义。 */

import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { AppView } from '../src/components/app.ts'
import type { ShellView } from '../src/view.ts'
import { createStage } from './screen.ts'
import { event } from './events.ts'

/** Unwrap ThemeProvider + root Box to inspect direct siblings around Viewport / LiveMessages / ComposerArea. */
function childrenOf(view: ShellView, columns = 200, rows = 40): readonly ReactElement[] {
  const themed = AppView({ view, columns, rows, now: null }) as ReactElement<{
    readonly children: ReactElement<{ readonly children: ReactElement[] }>
  }>
  const rootBox = themed.props.children
  const topChildren = rootBox.props.children.filter(Boolean)
  const viewport = topChildren.find((child) => child?.key === 'viewport') as
    | ReactElement<{ readonly children: (ReactElement | null)[] }>
    | undefined
  const viewportChildren = (viewport?.props.children ?? []).filter((c): c is ReactElement => c !== null)
  return [...topChildren, ...viewportChildren]
}

/** 那几个孩子身上的 key（没有 key 的记 `null`——判据要看得见「缺」）。 */
function keysOf(view: ShellView): readonly (string | null)[] {
  return childrenOf(view).map((child) => (child.key === null ? null : String(child.key)))
}

/** 从 live 区开始往后数的稳定锚点 key。 */
function fixedTailOf(view: ShellView): readonly (string | null)[] {
  const keys = keysOf(view)
  const at = keys.indexOf('live')

  return at === -1 ? [] : keys.slice(at)
}

describe('恒在的兄弟节点按 key 配对（真光标不被重挂推着走）', () => {
  test('那几个兄弟**都带 key、且互不相同**', () => {
    const stage = createStage()
    stage.type('查一下登录为什么失败')
    stage.press({ kind: 'enter' })

    const keys = keysOf(stage.shell.getView())

    expect(keys.filter((key) => key === null)).toEqual([])
    expect(new Set(keys).size).toBe(keys.length)
  })

  test('⚠️ **记录区行数变了，那几个 key 逐字不动**（这才是重挂的根子）', () => {
    const stage = createStage()
    stage.type('查一下登录为什么失败')
    stage.press({ kind: 'enter' })

    const before = fixedTailOf(stage.shell.getView())

    stage.feed([event('model.delta', { channel: 'text', id: 'x', text: '正在看。' })])

    const after = fixedTailOf(stage.shell.getView())

    expect([...after]).toEqual([...before])
    expect(before).toContain('live')
    expect(before).toContain('composer-area')
  })

  test('清单出现前／后，那几个 key 也逐字不动（清单那一格自己带 key）', () => {
    const stage = createStage()
    const plan = { steps: [{ text: '第一步', status: 'pending' as const }], notes: '' }

    const before = fixedTailOf(stage.shell.getView())
    stage.feed([event('plan.changed', { entry: 1, plan })])
    const after = fixedTailOf(stage.shell.getView())

    expect(after.filter((key) => key !== 'plan')).toEqual([...before])
    expect(after).toContain('plan')
  })
})
