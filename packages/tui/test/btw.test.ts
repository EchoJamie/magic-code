import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { PreparedClipboardImage } from '@magic/protocol'
import { renderBtwFrame } from '../src/boards/conversation/btw.ts'
import { createBtwKeyParser, parseBtwKeys, runBtwScreen } from '../src/btw-screen.ts'
import { createShell, type QuestionFeed, type Shell } from '../src/shell.ts'
import type { QuestionFeedEvent } from '../src/shell-types.ts'
import { resolveTheme } from '../src/theme/tokens.ts'
import { argHintOf, canUseBtw, commandsForView, matchCommands } from '../src/view.ts'
import { event, TEST_SESSION } from './events.ts'
import { createSpyTransport } from './fakes.ts'
import { plain } from './screen.ts'

function typeText(shell: Shell, text: string): void {
  for (const ch of text) {
    shell.key({ kind: 'char', char: ch })
  }
}

function activateSession(spy: ReturnType<typeof createSpyTransport>, session = TEST_SESSION): void {
  spy.emit(
    event('session.state', {
      active: session,
      sessions: [{ id: session, title: '主任务重构', archived: false, at: 1_700_000_000_000 }],
    }),
  )
}

describe('/btw 旁路只读快问（动态入口显隐 · 前置拦截 · 多轮双焦点视窗）', () => {
  test('动态入口显隐：空白未开始窗口与已归档会话隐藏 /btw 且静默不执行；活跃会话正常暴露', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-test' })

    // 1. 空白未开始窗口（sessionId === null）
    const blank = shell.getView()
    expect(canUseBtw(blank)).toBe(false)
    expect(commandsForView(blank).some((c) => c.name === '/btw')).toBe(false)
    expect(matchCommands('/', [], true, commandsForView(blank)).some((c) => c.name === '/btw')).toBe(false)
    expect(argHintOf('/btw', commandsForView(blank))).toBeUndefined()

    typeText(shell, '/btw 你好')
    expect(shell.getView().completion).toBeNull()
    const blankSubmit = shell.key({ kind: 'enter' })
    expect(blankSubmit).toEqual({ exit: false })
    expect(shell.getBtw()).toBeNull()
    expect(shell.getView().draft).toBe('/btw 你好')
    expect(spy.commands.some((c) => c.type === 'btw.ask' || c.type === 'input.submit')).toBe(false)

    // 清空草稿后切入已落定活跃会话
    shell.key({ kind: 'ctrl+c' })
    activateSession(spy)

    const active = shell.getView()
    expect(canUseBtw(active)).toBe(true)
    expect(commandsForView(active).some((c) => c.name === '/btw')).toBe(true)
    expect(argHintOf('/btw', commandsForView(active))).toBe('[问题 · 支持 @文件 与贴图]')

    typeText(shell, '/bt')
    expect(shell.getView().completion?.candidates.map((c) => c.name)).toContain('/btw')
    shell.key({ kind: 'ctrl+c' })

    // 2. 已归档会话（archived === true）
    spy.emit(
      event('session.changed', {
        session: TEST_SESSION,
        archived: true,
        canArchive: false,
        terminalOpen: false,
      }),
    )
    const archived = shell.getView()
    expect(canUseBtw(archived)).toBe(false)
    expect(commandsForView(archived).some((c) => c.name === '/btw')).toBe(false)
    expect(argHintOf('/btw', commandsForView(archived))).toBeUndefined()

    shell.dispose()
  })

  test('命令前置拦截：不污染主会话记录、不发 input.submit(local)，并精确平移 @文件 引用偏移', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-test' })
    activateSession(spy)

    // 在主输入框输入 `/btw 解释 @` 并通过路径补全选入 `src/index.ts`
    typeText(shell, '/btw 解释 @')
    spy.emit(
      event('paths.catalog', {
        query: '',
        rows: [{ path: '/ws/src/index.ts', display: 'src/index.ts', kind: 'file', external: false }],
      }),
    )
    shell.key({ kind: 'enter' }) // 选入路径候选 -> `/btw 解释 @src/index.ts`
    typeText(shell, ' 的导出面')

    const beforeSubmit = shell.getView()
    expect(beforeSubmit.draft).toBe('/btw 解释 @src/index.ts 的导出面')
    expect(beforeSubmit.refs).toHaveLength(1)
    expect(beforeSubmit.refs[0]?.start).toBe('/btw 解释 '.length)

    const baselineCommands = spy.commands.length
    const baselineSettled = beforeSubmit.settled.length
    const baselineRows = beforeSubmit.rows.length

    const effect = shell.key({ kind: 'enter' })
    expect(effect).toEqual({ exit: false, btw: true })

    // 主会话零污染：不回显、不发 input.submit、草稿已清空
    const afterSubmit = shell.getView()
    expect(afterSubmit.draft).toBe('')
    expect(afterSubmit.refs).toEqual([])
    expect(afterSubmit.settled.length).toBe(baselineSettled)
    expect(afterSubmit.rows.length).toBe(baselineRows)

    const newCommands = spy.commands.slice(baselineCommands)
    expect(newCommands.some((c) => c.type === 'input.submit')).toBe(false)
    expect(newCommands).toHaveLength(1)
    const askCmd = newCommands[0]!
    expect(askCmd.type).toBe('btw.ask')
    if (askCmd.type !== 'btw.ask') return

    expect(askCmd.session).toBe(TEST_SESSION)
    expect(askCmd.text).toBe('解释 @src/index.ts 的导出面')
    expect(askCmd.refs).toEqual([
      {
        kind: 'file',
        at: '解释 '.length,
        marker: '@src/index.ts',
        source: '/ws/src/index.ts',
      },
    ])

    const btw = shell.getBtw()
    expect(btw).not.toBeNull()
    expect(btw?.mode).toBe('browse')
    expect(btw?.turns).toHaveLength(1)
    expect(btw?.turns[0]?.status).toBe('thinking')

    shell.dispose()
  })

  test('裸 /btw 直接进入编辑焦点，空态按 Esc 发送 btw.close 退出即焚', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-test' })
    activateSession(spy)

    typeText(shell, '/btw')
    const effect = shell.key({ kind: 'enter' })
    expect(effect).toEqual({ exit: false, btw: true })
    expect(spy.commands.some((c) => c.type === 'btw.ask')).toBe(false)

    const btw = shell.getBtw()
    expect(btw?.mode).toBe('compose')
    expect(btw?.turns).toHaveLength(0)

    const step = shell.btwKey({ kind: 'escape' }, { columns: 100, screenRows: 28 })
    expect(step).toBe('close')
    expect(shell.getBtw()).toBeNull()
    expect(spy.commands.at(-1)?.type).toBe('btw.close')

    shell.dispose()
  })

  test('多轮双焦点交互：流式停止、@文件补全、Ctrl+V 内存贴图、同 forkId 追问、复制、搜索与首字前失败回填', async () => {
    const copied: string[] = []
    const fakeImage: PreparedClipboardImage = {
      ok: true,
      image: {
        name: '剪贴板',
        label: '剪贴板',
        mime: 'image/png',
        bytes: 16,
        fingerprint: 'fp-img-1',
        dataBase64: Buffer.from('fake-png-content').toString('base64'),
      },
    }
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-test',
      copyText: async (text) => {
        copied.push(text)
      },
      pasteClipboardImage: async () => fakeImage,
    })
    activateSession(spy)

    typeText(shell, '/btw 第一问：当前模块边界是什么？')
    expect(shell.key({ kind: 'enter' })).toEqual({ exit: false, btw: true })

    const ask1 = spy.commands.find((c) => c.type === 'btw.ask')
    expect(ask1?.type).toBe('btw.ask')
    if (ask1?.type !== 'btw.ask') return

    // 流式生成中按 `i` 不切入追问，提示先按 Esc 停止；按 Esc 先发 btw.cancel 而不关窗
    spy.emit(
      event('btw.state', {
        forkId: ask1.forkId,
        requestId: ask1.requestId,
        state: 'streaming',
        delta: '当前模块分为 protocol、agent-core 与 tui 三层，含关键字 needleTarget。',
        model: 'claude-sonnet-4-5',
      }),
    )
    expect(shell.btwKey({ kind: 'text', text: 'i' }, { columns: 100, screenRows: 28 })).toBe('stay')
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(shell.getBtw()?.note).toContain('仍在生成中')

    expect(shell.btwKey({ kind: 'escape' }, { columns: 100, screenRows: 28 })).toBe('stay')
    const cancelCmd = spy.commands.at(-1)
    expect(cancelCmd).toEqual({
      type: 'btw.cancel',
      session: TEST_SESSION,
      forkId: ask1.forkId,
      requestId: ask1.requestId,
    })

    // 收到 completed 终态后，按 `i` 切入编辑焦点追问第二轮（含 @文件 + Ctrl+V 贴图）
    spy.emit(
      event('btw.state', {
        forkId: ask1.forkId,
        requestId: ask1.requestId,
        state: 'completed',
        model: 'claude-sonnet-4-5',
      }),
    )

    expect(shell.btwKey({ kind: 'text', text: 'i' }, { columns: 100, screenRows: 28 })).toBe('stay')
    expect(shell.getBtw()?.mode).toBe('compose')

    shell.btwKey({ kind: 'text', text: '再结合 @' }, { columns: 100, screenRows: 28 })
    expect(spy.commands.some((c) => c.type === 'paths.list' && c.query === '')).toBe(true)
    spy.emit(
      event('paths.catalog', {
        query: '',
        rows: [{ path: '/ws/README.md', display: 'README.md', kind: 'file', external: false }],
      }),
    )
    expect(shell.getBtw()?.pathPicker?.candidates).toHaveLength(1)
    // Enter 选入 @README.md，且不触发写盘的 paths.identify
    shell.btwKey({ kind: 'enter' }, { columns: 100, screenRows: 28 })
    expect(spy.commands.some((c) => c.type === 'paths.identify')).toBe(false)
    expect(shell.getBtw()?.draft).toBe('再结合 @README.md ')

    // Ctrl+V 内存贴图
    shell.btwKey({ kind: 'ctrl+v' }, { columns: 100, screenRows: 28 })
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.draft).toBe('再结合 @README.md Image#1')
    expect(shell.getBtw()?.refs.map((r) => r.kind)).toEqual(['file', 'image'])

    // 发送第二轮追问：复用同一个 forkId
    shell.btwKey({ kind: 'enter' }, { columns: 100, screenRows: 28 })
    const ask2 = spy.commands.at(-1)
    expect(ask2?.type).toBe('btw.ask')
    if (ask2?.type !== 'btw.ask') return
    expect(ask2.forkId).toBe(ask1.forkId)
    expect(ask2.requestId).not.toBe(ask1.requestId)
    expect(ask2.refs?.map((r) => r.kind)).toEqual(['file', 'image'])

    // 模拟第二轮在首字前失败（beforeFirstToken: true） -> 自动回填草稿与引用并回到编辑焦点
    spy.emit(
      event('btw.state', {
        forkId: ask2.forkId,
        requestId: ask2.requestId,
        state: 'failed',
        reason: '上游速率限制 429',
        beforeFirstToken: true,
      }),
    )
    expect(shell.getBtw()?.mode).toBe('compose')
    expect(shell.getBtw()?.draft).toBe('再结合 @README.md Image#1')
    expect(shell.getBtw()?.refs.map((r) => r.kind)).toEqual(['file', 'image'])

    // Esc 退回浏览焦点（草稿仍保留），测试 `/` 搜索与 `y` / `Y` 复制
    shell.btwKey({ kind: 'escape' }, { columns: 100, screenRows: 28 })
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(shell.getBtw()?.draft).toBe('再结合 @README.md Image#1')

    shell.btwKey({ kind: 'text', text: '/needleTarget' }, { columns: 100, screenRows: 28 })
    expect(shell.getBtw()?.asking).toBe('needleTarget')
    shell.btwKey({ kind: 'enter' }, { columns: 100, screenRows: 28 })
    expect(shell.getBtw()?.term).toBe('needleTarget')

    shell.btwKey({ kind: 'text', text: 'y' }, { columns: 100, screenRows: 28 })
    await Promise.resolve()
    expect(copied[0]).toContain('needleTarget')

    shell.btwKey({ kind: 'text', text: 'Y' }, { columns: 100, screenRows: 28 })
    await Promise.resolve()
    expect(copied[1]).toContain('### Q1:')
    expect(copied[1]).toContain('### Q2:')

    shell.dispose()
  })

  test('顶栏主任务状态胶囊：实时反映主任务工具运行与待确认提示，不强制摧毁旁路草稿', () => {
    const questionListeners = new Set<(ev: QuestionFeedEvent) => void>()
    const questionFeed: QuestionFeed = {
      subscribe(listener) {
        questionListeners.add(listener)
      },
      answer() {},
    }
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-test',
      question: questionFeed,
    })
    activateSession(spy)

    // 主任务进入工具运行中
    spy.emit(event('turn.start', {}))
    const toolCall = event('tool.call', { name: 'bash', args: { command: 'bun test' } })
    spy.emit(toolCall)

    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    shell.btwKey({ kind: 'text', text: '正在编写的重要追问草稿' }, { columns: 100, screenRows: 24 })

    for (const mode of ['dark', 'light', 'ansi', 'no-color'] as const) {
      for (const columns of [100, 60]) {
        const rendered = renderBtwFrame({
          state: shell.getBtw()!,
          mainView: shell.getView(),
          isConnected: true,
          columns,
          screenRows: 24,
          theme: resolveTheme({ mode, preset: 'crisp-obsidian' }),
        })
        const text = plain(rendered.ansi)
        expect(text).toContain('/btw')
        expect(text).toContain('主任务：正在执行 bash')
        expect(text).toContain('正在编写的重要追问草稿')
        expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼]/u)
        expect(text).not.toContain('\u3000')
      }
    }

    // 主任务弹出待确认请求：顶栏切换为琥珀色提醒，且不关闭 /btw、不丢草稿
    for (const listener of questionListeners) {
      listener({
        kind: 'request',
        question: {
          kind: 'choice-input',
          requestId: 'q-1',
          session: TEST_SESSION,
          title: '确认执行高风险命令',
          summary: ['rm -rf dist'],
          approveLabel: '允许',
          feedbackLabel: '拒绝并说明',
        },
      })
    }

    expect(shell.getBtw()?.draft).toBe('正在编写的重要追问草稿')
    const warnFrame = renderBtwFrame({
      state: shell.getBtw()!,
      mainView: shell.getView(),
      isConnected: true,
      columns: 100,
      screenRows: 24,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    expect(plain(warnFrame.ansi)).toContain('主任务等待确认（按 Esc 返回处理）')

    shell.dispose()
  })

  test('流式解键器与 runBtwScreen：支持分块 Bracketed Paste、Kitty Shift+Enter，零鼠标捕获且不 pause stdin', async () => {
    const parsed: ReturnType<typeof parseBtwKeys>[number][] = []
    const parser = createBtwKeyParser((k) => parsed.push(k))
    // 跨 chunk 拆分的 Bracketed Paste + Kitty Shift+Enter (`CSI 13;2u`) + 焦点上报剥离 (`CSI I`)
    parser.push('\u001b[I\u001b[20')
    parser.push('0~第一行\r\n第二行\u001b[20')
    parser.push('1~\u001b[13;2u尾行\r')
    parser.close()

    expect(parsed).toEqual([
      { kind: 'paste', text: '第一行\r\n第二行' },
      { kind: 'newline' },
      { kind: 'text', text: '尾' },
      { kind: 'text', text: '行' },
      { kind: 'enter' },
    ])

    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-test' })
    activateSession(spy)
    typeText(shell, '/btw 测试备用屏生命周期')
    shell.key({ kind: 'enter' })

    const chunks: string[] = []
    let paused = false
    const rawModes: boolean[] = []

    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawModes.push(mode)
      },
      pause() {
        paused = true
        return this
      },
    }) as unknown as NodeJS.ReadStream

    const stdout = Object.assign(new EventEmitter(), {
      columns: 100,
      rows: 24,
      write(data: string | Uint8Array) {
        chunks.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'))
        return true
      },
    }) as unknown as NodeJS.WriteStream

    const running = runBtwScreen({
      stdin,
      stdout,
      shell,
      columns: () => 100,
      rows: () => 24,
    })

    await Promise.resolve()
    stdin.write('q')
    await running
    shell.closeBtw()

    const combined = chunks.join('')
    expect(combined).toContain('\u001b[?1049h')
    expect(combined).toContain('\u001b[?1049l')
    // 绝不启用鼠标捕获（保留原生鼠标拖选复制）
    expect(combined).not.toContain('\u001b[?1000h')
    expect(combined).not.toContain('\u001b[?1002h')
    expect(combined).not.toContain('\u001b[?1006h')
    expect(rawModes).toEqual([true, false])
    expect(paused).toBe(false)
    expect(spy.commands.at(-1)?.type).toBe('btw.close')

    shell.dispose()
  })
})
