/**
 * 统一 `question` 交互组件（`secret-auth` 并入 sudoAuth ＋ `choice-input` 开工确认）。
 */
import { describe, expect, test } from 'bun:test'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import type { QuestionAnswer, QuestionRequest } from '@magic/protocol'
import { AppView } from '../src/components/app.ts'
import { createShell, type QuestionFeed } from '../src/shell.ts'
import { createSpyTransport } from './fakes.ts'
import { plain } from './screen.ts'

function questionRig() {
  const spy = createSpyTransport()
  const listeners = new Set<(e: { readonly kind: 'request'; readonly question: QuestionRequest } | { readonly kind: 'settled'; readonly requestId: string }) => void>()
  const answers: QuestionAnswer[] = []
  const question: QuestionFeed = {
    subscribe: l => { listeners.add(l) },
    answer: a => { answers.push(a) },
  }
  const shell = createShell(spy.transport, {
    magicBase: '/tmp/magic',
    question,
  })
  return {
    shell,
    answers,
    latest: () => shell.getView(),
    emitQuestion: (q: QuestionRequest) => { for (const l of listeners) l({ kind: 'request', question: q }) },
    settle: (requestId: string) => { for (const l of listeners) l({ kind: 'settled', requestId }) },
  }
}

describe('统一 question 交互组件', () => {
  test('choice-input：渲染节点摘要、默认 Enter 发 approve、直接打字回车发 feedback、Esc 只清建议不销毁卡片', () => {
    const rig = questionRig()
    rig.emitQuestion({
      kind: 'choice-input',
      requestId: 'q-1',
      session: 's-1',
      title: '开工确认（工作图 · 2 个节点）',
      summary: ['n1 · 写接口（验收：单测过）', 'n2 · 写实现（验收：集成过）'],
      approveLabel: '同意并开始执行',
      feedbackLabel: '提出调整建议',
    })

    const screen = plain(renderToString(h(AppView, { view: rig.latest(), columns: 100, rows: 30 })))
    expect(screen).toContain('开工确认（工作图 · 2 个节点）')
    expect(screen).toContain('n1 · 写接口')
    expect(screen).toContain('同意并开始执行')
    expect(screen).toContain('提出调整建议')

    // 直接打字自动聚焦反馈行；Esc 清空反馈回到选项 0 但不销毁卡片
    rig.shell.key({ kind: 'char', char: '拆' })
    rig.shell.key({ kind: 'char', char: '细' })
    expect(rig.latest().question).toMatchObject({ kind: 'choice-input', selected: 1, feedback: '拆细' })
    rig.shell.key({ kind: 'escape' })
    expect(rig.latest().question).toMatchObject({ kind: 'choice-input', selected: 0, feedback: '' })
    expect(rig.answers).toHaveLength(0)

    // Ctrl+O 等面板快捷键放行，不卡死交互
    expect(rig.shell.key({ kind: 'ctrl+o' })).toEqual({ exit: false, screen: true })
    expect(rig.latest().question?.requestId).toBe('q-1')

    // 默认选项 Enter → 发送 approve 并撤下卡片
    rig.shell.key({ kind: 'enter' })
    expect(rig.answers).toEqual([{ kind: 'choice-input', requestId: 'q-1', action: 'approve' }])
    expect(rig.latest().question).toBeNull()

    // 另一张卡直接打字 + Enter → 发送 feedback
    rig.emitQuestion({
      kind: 'choice-input',
      requestId: 'q-2',
      session: 's-1',
      title: '开工确认（工作图 · 1 个节点）',
      summary: ['n1 · 写接口（验收：单测过）'],
      approveLabel: '同意并开始执行',
      feedbackLabel: '提出调整建议',
    })
    rig.shell.key({ kind: 'char', char: '加' })
    rig.shell.key({ kind: 'char', char: '测' })
    rig.shell.key({ kind: 'enter' })
    expect(rig.answers.at(-1)).toEqual({ kind: 'choice-input', requestId: 'q-2', action: 'feedback', text: '加测' })
    expect(rig.latest().question).toBeNull()
  })

  test('secret-auth（sudo 并入）：遮罩不回显、Enter 发 secret、Esc 发 cancelled 解除阻塞', () => {
    const rig = questionRig()
    rig.emitQuestion({ kind: 'secret-auth', requestId: 'q-sudo-1', command: 'sudo ls /root' })

    rig.shell.key({ kind: 'char', char: 'a' })
    rig.shell.key({ kind: 'char', char: 'b' })
    const screen = plain(renderToString(h(AppView, { view: rig.latest(), columns: 100, rows: 30 }), { columns: 100 }))
    expect(screen).toContain('sudo auth sudo ls /root')
    expect(screen).toContain('Password ••')
    expect(screen).not.toContain('ab')

    rig.shell.key({ kind: 'escape' })
    expect(rig.answers).toEqual([{ kind: 'secret-auth', requestId: 'q-sudo-1', cancelled: true }])
    expect(rig.latest().question).toBeNull()

    rig.emitQuestion({ kind: 'secret-auth', requestId: 'q-sudo-2', command: 'sudo id' })
    rig.shell.key({ kind: 'char', char: 'p' })
    rig.shell.key({ kind: 'char', char: 'w' })
    rig.shell.key({ kind: 'enter' })
    expect(rig.answers.at(-1)).toEqual({ kind: 'secret-auth', requestId: 'q-sudo-2', secret: 'pw' })
    expect(rig.latest().question).toMatchObject({ kind: 'secret-auth', busy: true })

    rig.settle('q-sudo-2')
    expect(rig.latest().question).toBeNull()

    rig.emitQuestion({ kind: 'secret-auth', requestId: 'q-sudo-3', command: 'sudo true' })
    rig.shell.key({ kind: 'enter' })
    expect(rig.latest().question).toMatchObject({ kind: 'secret-auth', busy: true })
    rig.shell.key({ kind: 'escape' })
    expect(rig.answers.at(-1)).toEqual({ kind: 'secret-auth', requestId: 'q-sudo-3', cancelled: true })
    expect(rig.latest().question).toBeNull()
  })
})
