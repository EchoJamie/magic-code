/** 真实终端中的完成呈现与思考布局回归。 */

import { describe, expect, test } from 'bun:test'
import type { RunNotice } from '@magic/protocol'
import { event } from './events.ts'
import { FRAME_TIMEOUT_MS } from './render-wait.ts'
import { createStage, showScreen } from './screen.ts'
import { createShell } from '../src/shell.ts'
import { escapeHintOf } from '../src/view.ts'
import { createSpyTransport } from './fakes.ts'

/** 起一个壳，并投一条会话状态（与 `log-presentation.test.ts` 同一份底子）。 */
function live() {
  const stage = createStage()
  stage.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '时区修正' }] })])

  return stage
}

/** 一条通知（只给这一处判据要的那几格）。 */
const notice = (kind: RunNotice['kind'], detail?: string): RunNotice => ({
  id: `${kind}:1`,
  session: 's1',
  kind,
  at: 1_000,
  ...(detail === undefined ? {} : { detail }),
  unread: true,
})

// ══ ① 「那一轮跑完了」那条回执：**不再产出** ═════════════════════════

describe('「跑完了」那条回执', () => {
  test('阅读屏打开期间不冒认主屏呈现，返回原会话后完成已读确认', async () => {
    const { render } = await import('ink'), { createElement: h } = await import('react')
    const { PassThrough } = await import('node:stream')
    const { TuiApp } = await import('../src/components/app.ts')
    const { FakeTty } = await import('./terminal.ts')
    const spy = createSpyTransport(), marks: (readonly string[])[] = []
    let notify: (notice: RunNotice) => void = () => {}
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', notices: listener => { notify = listener }, markRead: ids => marks.push(ids), reopen: async () => {} })
    spy.emit(event('session.state', { active: 's1', sessions: [] }))
    spy.emit(event('model.delta', { channel: 'text', text: '返回后仍可见的原回复' }, { session: 's1' }))
    spy.emit(event('message.assistant', { entry: 100 }, { session: 's1' }))
    spy.emit(event('turn.end', { reason: 'settled' }, { session: 's1' }))
    const stdout = new FakeTty(100, 40)
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
    const app = render(h(TuiApp, { shell }), { stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, maxFps: 0 })
    const waitTick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + FRAME_TIMEOUT_MS
      while (!check() && Date.now() < deadline) await waitTick(5)
      expect(check()).toBe(true)
    }
    try {
      await app.waitUntilRenderFlush(); await waitTick(5)
      stdin.write('\u000f')
      await until(() => stdout.bytes().includes('\u001b[?1049h'))
      notify({ ...notice('done'), source: { session: 's1', entry: 100 } })
      await app.waitUntilRenderFlush(); await waitTick(5)
      expect(marks).toEqual([])
      stdin.write('\u001b')
      await until(() => stdout.bytes().includes('\u001b[?1049l'))
      await app.waitUntilRenderFlush()
      await until(() => JSON.stringify(marks) === JSON.stringify([['done:1']]))
      expect(marks).toEqual([['done:1']])
      const next = { ...notice('done'), id: 'after-disconnect', source: { session: 's1', entry: 100 } }
      shell.disconnected('受控断线')
      notify(next)
      await app.waitUntilRenderFlush(); await waitTick(5)
      expect(marks).toEqual([['done:1']])
      shell.key({ kind: 'ctrl+r' })
      await app.waitUntilRenderFlush()
      await until(() => JSON.stringify(marks) === JSON.stringify([['done:1'], ['after-disconnect']]))
      expect(marks).toEqual([['done:1'], ['after-disconnect']])
    } finally { app.unmount(); shell.dispose(); stdin.destroy() }
  })

  test('实际回复渲染后才确认完成事项；无正文、其他来源和重复通知不误读', async () => {
    const { render } = await import('ink'), { createElement: h } = await import('react')
    const { TuiApp } = await import('../src/components/app.ts')
    const { FakeStdin, FakeTty } = await import('./terminal.ts')
    const spy = createSpyTransport(), marks: (readonly string[])[] = []
    let notify: (notice: RunNotice) => void = () => {}
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', notices: listener => { notify = listener }, markRead: ids => marks.push(ids) })
    spy.emit(event('session.state', { active: 's1', sessions: [] }))
    spy.emit(event('model.delta', { channel: 'text', text: '原回复完整保留' }, { session: 's1' }))
    spy.emit(event('message.assistant', { entry: 100 }, { session: 's1' }))
    spy.emit(event('turn.end', { reason: 'settled' }, { session: 's1' }))
    const done: RunNotice = { ...notice('done', '截短的通知摘要…'), source: { session: 's1', entry: 100 } }
    notify(done)
    expect(marks).toHaveLength(0)
    const stdout = new FakeTty(100, 40)
    const app = render(h(TuiApp, { shell }), { stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new FakeStdin() as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false, maxFps: 0 })
    const waitTick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + FRAME_TIMEOUT_MS
      while (!check() && Date.now() < deadline) await waitTick(5)
      expect(check()).toBe(true)
    }
    try {
      await app.waitUntilRenderFlush()
      await until(() => stdout.bytes().includes('原回复完整保留'))
      expect(stdout.bytes()).toContain('原回复完整保留')
      expect(stdout.bytes()).not.toContain('本轮已完成')
      expect(stdout.bytes()).not.toContain('截短的通知摘要')
      expect(marks).toEqual([[done.id]])
      notify(done)
      notify({ ...done, id: 'other-session', session: 's2' })
      notify({ ...done, id: 'other-source', source: { session: 's2', entry: 100 } })
      notify({ ...done, id: 'empty-turn', source: { session: 's1', event: 101 } })
      notify({ ...done, id: 'missing-entry', source: { session: 's1', entry: 102 } })
      await app.waitUntilRenderFlush(); await waitTick(5)
      expect(marks).toEqual([[done.id]])
      spy.emit(event('model.delta', { channel: 'text', text: '下一轮的完整回复' }, { session: 's1' }))
      spy.emit(event('message.assistant', { entry: 103 }, { session: 's1' }))
      spy.emit(event('turn.end', { reason: 'settled' }, { session: 's1' }))
      notify({ ...done, id: 'next-turn', source: { session: 's1', entry: 103 } })
      await app.waitUntilRenderFlush()
      await until(() => JSON.stringify(marks) === JSON.stringify([[done.id], ['next-turn']]))
      expect(marks).toEqual([[done.id], ['next-turn']])
    } finally { app.unmount(); shell.dispose() }
  })


})

// ══ ② 思考自成一块：上下各留一整行 ═══════════════════════════════════

describe('思考自成一块', () => {
  test('`❯ …` ／ 空行 ／ `∴ Thought …` ／ 空行 ／ 助手正文（顶格，起无记号）——**上下各一整行**', async () => {
    const stage = live()
    stage.type('看看工作区')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('model.delta', { channel: 'thinking', text: '先想一下。' }),
      event('model.delta', { channel: 'text', text: '想好了。' }),
    ])

    const frame = await stage.screen()

    expect(frame.content.map((line) => line.text.trim())).toEqual([
      '❯ 看看工作区',
      '',
      '∴ Thought 0ms',
      '',
      '想好了。',
    ])
  })

  test('**反面**：不带思考的那一轮**一字不动**（没思考就不撑行）', async () => {
    const stage = live()
    stage.type('看看工作区')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([event('model.delta', { channel: 'text', text: '想好了。' })])

    const frame = await stage.screen()

    expect(frame.content.map((line) => line.text.trim())).toEqual(['❯ 看看工作区', '', '想好了。'])
  })

  test('块内紧凑：展开的那条思考**几行紧贴**（查看屏完整展开）', async () => {
    const stage = live()
    stage.type('看看工作区')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('model.delta', { channel: 'thinking', text: '第一行\n第二行' }),
      event('model.delta', { channel: 'text', text: '好。' }),
    ])
    const frame = await showScreen(stage.shell.getView())

    const rows = frame.screen.lines.map((line) => line.trim())
    const at = rows.indexOf('› 看看工作区')

    expect(rows.slice(at, at + 6)).toEqual([
      '› 看看工作区',
      '',
      '│ 第一行',
      '│ 第二行',
      '',
      '好。',
    ])
  })

  test('思考在**尾巴**上时不白留一行（它后面没有块）', async () => {
    const stage = live()
    stage.type('看看工作区')
    stage.press({ kind: 'enter' })
    stage.include()
    stage.feed([
      event('model.delta', { channel: 'text', text: '先看。' }),
      event('model.delta', { channel: 'thinking', text: '再看一眼。' }),
    ])

    const frame = await stage.screen()

    expect(frame.content.map((line) => line.text.trim())).toEqual([
      '❯ 看看工作区',
      '',
      '先看。',
      '',
      '∴ Thinking…',
    ])
  })
})

// ══ ④ P27 逃逸口：**别的会话需要你**——范围收窄不等于看不见 ═══════════════════════

describe('P27 逃逸口（别的会话需要你）', () => {
  test('他处通知进 escapes，不进记录区；空闲右位给一行出口（/resume）', () => {
    const spy = createSpyTransport()
    let notify: (n: RunNotice) => void = () => {}
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', notices: listener => { notify = listener } })
    spy.emit(event('session.state', { active: 's1', sessions: [] }))

    notify({ ...notice('needs-you'), session: 's-other', id: 'ny:1' })
    // 不打扰：记录区一条不加（前后对比），只留一行逃逸。
    const settledBefore = shell.getView().settled.length
    expect(shell.getView().escapes?.length).toBe(1)
    expect(shell.getView().settled.length).toBe(settledBefore)

    // 空闲那一下（打一个字再退掉），右位出现出口。
    shell.key({ kind: 'char', char: 'a' })
    expect(shell.getView().status.hint).not.toContain('/resume')
    shell.key({ kind: 'backspace' })
    expect(shell.getView().status.hint).toContain('s-other 在等你')
    expect(shell.getView().status.hint).toContain('/resume 查看')
  })

  test('同会话通知不进 escapes（原路径不变）；多条报数不刷屏', () => {
    const spy = createSpyTransport()
    let notify: (n: RunNotice) => void = () => {}
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', notices: listener => { notify = listener } })
    spy.emit(event('session.state', { active: 's1', sessions: [] }))
    notify(notice('done'))
    expect(shell.getView().escapes?.length ?? 0).toBe(0)

    notify({ ...notice('needs-you'), session: 's-2', id: 'ny:2' })
    notify({ ...notice('failed'), session: 's-3', id: 'fl:3' })
    expect(shell.getView().escapes?.length).toBe(2)
    // 多条：报数，不列流水（P27 一行最小噪声）。
    expect(escapeHintOf({ escapes: shell.getView().escapes })).toContain('（还有 1 条）')
  })

  test('切到那条会话，它的逃逸就清掉（人到了，提示该退）', () => {
    const spy = createSpyTransport()
    let notify: (n: RunNotice) => void = () => {}
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', notices: listener => { notify = listener } })
    spy.emit(event('session.state', { active: 's1', sessions: [] }))
    notify({ ...notice('needs-you'), session: 's-2', id: 'ny:2' })
    expect(shell.getView().escapes?.length).toBe(1)

    spy.emit(event('session.state', { active: 's-2', sessions: [] }))
    expect(shell.getView().escapes?.length).toBe(0)
  })
})
