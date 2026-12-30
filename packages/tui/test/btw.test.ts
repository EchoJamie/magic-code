import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { PreparedClipboardImage } from '@magic/protocol'
import {
  createBtwSessionState,
  mainTaskPillOf,
  reduceBtwEvent,
  renderBtwFrame,
  sanitizeBtwMultilineText,
  stepBtwKey,
  type BtwKey,
} from '../src/boards/conversation/btw.ts'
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

  test('盲测回归：裸 Esc 超时冲刷不吞后续按键、跨 chunk UTF-8 多字节解码与 Kitty CSI-u 全子参数支持', () => {
    const emitted: ReturnType<typeof parseBtwKeys>[number][] = []
    let scheduledFn: (() => void) | null = null
    const parser = createBtwKeyParser(
      (k) => emitted.push(k),
      {
        escapeTimeoutMs: 30,
        scheduleFlush: (fn) => {
          scheduledFn = fn
          return () => {
            if (scheduledFn === fn) scheduledFn = null
          }
        },
      },
    )

    // 1. 非 Kitty 终端按下裸 Esc (`\x1b`)，30ms 超时后立即产出 escape，且随后按 `q` 绝不被误合成为 Alt+q 吞掉
    parser.push('\u001b')
    expect(emitted).toEqual([])
    expect(scheduledFn).not.toBeNull()
    scheduledFn!()
    expect(emitted).toEqual([{ kind: 'escape' }])

    parser.push('q')
    expect(emitted).toEqual([{ kind: 'escape' }, { kind: 'text', text: 'q' }])
    emitted.length = 0

    // 2. 跨 Buffer 逐字节拆分的中文与 Emoji（普通输入态 + Bracketed Paste 态）零 U+FFFD 乱码
    const utf8Bytes = Buffer.from('你好🚀')
    for (let i = 0; i < utf8Bytes.length; i += 1) {
      parser.push(utf8Bytes.subarray(i, i + 1))
    }
    expect(emitted.map((k) => (k.kind === 'text' ? k.text : '')).join('')).toBe('你好🚀')
    emitted.length = 0

    const pasteBytes = Buffer.from('\u001b[200~粘贴中文👨‍👩‍👧‍👦\u001b[201~')
    for (let i = 0; i < pasteBytes.length; i += 2) {
      parser.push(pasteBytes.subarray(i, Math.min(pasteBytes.length, i + 2)))
    }
    expect(emitted).toEqual([{ kind: 'paste', text: '粘贴中文👨‍👩‍👧‍👦' }])
    emitted.length = 0

    // 3. Kitty CSI-u 扩展：Shift+Space、CapsLock/NumLock、小键盘回车、按下事件 `:1u` 与抬键事件 `:3u` 过滤
    parser.push(
      [
        '\u001b[32;2u', // Shift+Space -> ' '
        '\u001b[113;65u', // CapsLock + q -> 'Q'
        '\u001b[97:65;65u', // CapsLock + a (with shifted subparam) -> 'A'
        '\u001b[13;2:1u', // Shift+Enter press event -> newline
        '\u001b[13;2:3u', // Shift+Enter release event -> ignored
        '\u001b[1;1:3A', // Up arrow release event -> ignored
        '\u001b[57414u', // Keypad Enter -> enter
        '\u001b[57414;2u', // Shift + Keypad Enter -> newline
        '\u001b[13;129u', // NumLock + Enter -> enter
      ].join(''),
    )
    parser.close()

    expect(emitted).toEqual([
      { kind: 'text', text: ' ' },
      { kind: 'text', text: 'Q' },
      { kind: 'text', text: 'A' },
      { kind: 'newline' },
      { kind: 'enter' },
      { kind: 'newline' },
      { kind: 'enter' },
    ])
  })

  test('盲测回归：主输入 /btw 选图零 paths.identify 写盘、跨轮贴图不撞号、@待加载防误发与外部生命周期突变安全收束', async () => {
    let pasteSeq = 0
    const fakeImages: PreparedClipboardImage[] = [
      {
        ok: true,
        image: {
          name: '剪贴板',
          label: '剪贴板',
          mime: 'image/png',
          bytes: 12,
          fingerprint: 'fp-turn-1',
          dataBase64: Buffer.from('img-turn-1').toString('base64'),
        },
      },
      {
        ok: true,
        image: {
          name: '剪贴板',
          label: '剪贴板',
          mime: 'image/png',
          bytes: 12,
          fingerprint: 'fp-turn-2',
          dataBase64: Buffer.from('img-turn-2').toString('base64'),
        },
      },
    ]

    let statusListener:
      | ((s: { nodeId: string; nodeName: string; state: 'online' | 'reconnecting' | 'offline'; message?: string }) => void)
      | undefined
    const remoteCtx = {
      origin: {
        nodeId: 'remote-1',
        nodeName: 'DevBox',
        isRemote: true,
        dataLocation: '/remote/.magic',
        serviceInstance: 'remote-inst',
      },
      workspace: ['/remote/ws'],
      projectRules: [],
    }
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-regression',
      pasteClipboardImage: async () => fakeImages[pasteSeq++ % fakeImages.length]!,
      targetContext: remoteCtx,
      targetStatus: { nodeId: 'remote-1', nodeName: 'DevBox', state: 'online' },
      target: {
        currentContext: () => remoteCtx,
        currentStatus: () => ({ nodeId: 'remote-1', nodeName: 'DevBox', state: 'online' }),
        subscribeContext: () => () => {},
        subscribeStatus: (fn) => {
          statusListener = fn
          return () => {}
        },
        listWorkspaces: async () => ({ ok: true, workspaces: [] }),
        validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
        switchTarget: async () => ({ ok: true, context: remoteCtx }),
      },
    })
    activateSession(spy)

    // 1. 主输入框拼写 `/btw 看看 @shot.png` 并粘贴 Image#1：选入 @shot.png 时绝不发送写盘的 paths.identify
    typeText(shell, '/btw 看看 @')
    spy.emit(
      event('paths.catalog', {
        query: '',
        rows: [{ path: '/remote/ws/shot.png', display: 'shot.png', kind: 'file', external: false }],
      }),
    )
    shell.key({ kind: 'enter' })
    expect(spy.commands.some((c) => c.type === 'paths.identify')).toBe(false)

    typeText(shell, ' 与 ')
    shell.key({ kind: 'ctrl+v' })
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getView().draft).toBe('/btw 看看 @shot.png 与 Image#1')

    expect(shell.key({ kind: 'enter' })).toEqual({ exit: false, btw: true })
    const ask1 = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    expect(ask1?.type).toBe('btw.ask')
    if (ask1?.type !== 'btw.ask') return

    // 2. 远端节点在流式首字到达前掉线：自动将首轮标为 failed 并回填草稿，按一次 Esc 退回浏览、再按 Esc 关闭退出
    statusListener?.({ nodeId: 'remote-1', nodeName: 'DevBox', state: 'offline', message: '链路中断' })
    expect(shell.getBtw()?.turns[0]?.status).toBe('failed')
    expect(shell.getBtw()?.mode).toBe('compose')
    expect(shell.getBtw()?.draft).toBe('看看 @shot.png 与 Image#1')
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('stay')
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('close')

    // 恢复远端在线，验证跨轮贴图编号递增（Image#1 -> Image#2）、@待加载按 Enter 不误交半截草稿、双按 Esc 强制脱困与切会话收束
    statusListener?.({ nodeId: 'remote-1', nodeName: 'DevBox', state: 'online' })
    pasteSeq = 0
    typeText(shell, '/btw 首轮贴图 ')
    shell.key({ kind: 'ctrl+v' })
    await Promise.resolve()
    await Promise.resolve()
    shell.key({ kind: 'enter' })
    const ask2 = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    if (ask2?.type !== 'btw.ask') return
    spy.emit(event('btw.state', { forkId: ask2.forkId, requestId: ask2.requestId, state: 'streaming', delta: '图1结论' }))
    spy.emit(event('btw.state', { forkId: ask2.forkId, requestId: ask2.requestId, state: 'completed' }))

    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'ctrl+v' }, { columns: 80, screenRows: 24 })
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.draft).toBe('Image#2')

    // 输入 `@rea` 触发待加载 pathPicker（candidates 为空），按 Enter 不得误把半截 `@rea` 当问题发出去
    shell.btwKey({ kind: 'text', text: ' @rea' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.pathPicker?.pending).toBe(true)
    const cmdCountBeforeEnter = spy.commands.length
    shell.btwKey({ kind: 'enter' }, { columns: 80, screenRows: 24 })
    expect(spy.commands.slice(cmdCountBeforeEnter).some((c) => c.type === 'btw.ask')).toBe(false)
    expect(shell.getBtw()?.pathPicker).not.toBeNull()

    // 收起候选后正常发出第 2 轮，测试在途无响应时连按两次 Esc 必定脱困退出
    shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'enter' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.turns.at(-1)?.status).toBe('thinking')
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('stay')
    expect(shell.getBtw()?.note).toBe('正在停止当前生成…')
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('close')
    expect(shell.getBtw()).toBeNull()

    // 主界面外部切换会话时：自动发送旧会话 btw.close 并锁定 terminated，禁止把后续追问串发到旧会话
    typeText(shell, '/btw 会话切换前的问题')
    shell.key({ kind: 'enter' })
    const askBeforeSwitch = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    if (askBeforeSwitch?.type !== 'btw.ask') return
    spy.emit(
      event('btw.state', {
        forkId: askBeforeSwitch.forkId,
        requestId: askBeforeSwitch.requestId,
        state: 'streaming',
        delta: '切换前回答',
      }),
    )
    spy.emit(
      event('btw.state', {
        forkId: askBeforeSwitch.forkId,
        requestId: askBeforeSwitch.requestId,
        state: 'completed',
      }),
    )
    const countBeforeSwitch = spy.commands.length
    activateSession(spy, 'other-session-id')
    expect(spy.commands.slice(countBeforeSwitch)).toContainEqual({
      type: 'btw.close',
      session: TEST_SESSION,
      forkId: askBeforeSwitch.forkId,
    })
    expect(shell.getBtw()?.terminated).toBe(true)
    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.mode).toBe('browse')

    shell.dispose()
  })

  test('盲测回归：极窄极矮终端视口不溢出不滚屏、超长图片材料名裁剪与搜索命中下标越界夹取', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-geom' })
    activateSession(spy)

    typeText(shell, '/btw ')
    shell.attachMaterial({
      marker: 'Image#1',
      source: '/ws/Very-Long-Screenshot.png',
      label: '截图',
      name: 'Very-Long-Screenshot-Filename-2026-12-26-Architecture-Overview-Final.png',
      mime: 'image/png',
      blob: 'blob-long-name',
    })
    typeText(shell, ' 检查几何边界')
    shell.key({ kind: 'enter' })
    const ask = spy.commands.find((c) => c.type === 'btw.ask')
    if (ask?.type !== 'btw.ask') return
    spy.emit(
      event('btw.state', {
        forkId: ask.forkId,
        requestId: ask.requestId,
        state: 'streaming',
        delta: 'needleToken1 needleToken2 needleToken3 needleToken4',
      }),
    )
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'completed' }))

    // 在 20 列窄屏下搜索 `needleToken`（折成 4 行共 4 处命中）并跳到第 4 处命中（state.at === 3），随后拉宽到 100 列（合并为 1 行命中）：底栏必须夹取为 1/1
    shell.btwKey({ kind: 'text', text: '/needleToken' }, { columns: 20, screenRows: 14 })
    shell.btwKey({ kind: 'enter' }, { columns: 20, screenRows: 14 })
    shell.btwKey({ kind: 'home' }, { columns: 20, screenRows: 14 })
    for (let i = 0; i < 3; i += 1) {
      shell.btwKey({ kind: 'text', text: 'n' }, { columns: 20, screenRows: 14 })
    }
    expect(shell.getBtw()?.at).toBeGreaterThan(0)
    const wide = renderBtwFrame({
      state: shell.getBtw()!,
      mainView: shell.getView(),
      isConnected: true,
      columns: 100,
      screenRows: 14,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    expect(plain(wide.ansi)).toContain('/needleToken 1/1')

    // 扫描极端小视口（8x80, 24x16, 6x14, 4x10）：输出物理行数必须严格等于 screenRows，且每行显示宽度 <= columns
    const sgr = /\u001b\[[0-9;?]*[A-Za-z]/g
    for (const mode of ['browse', 'compose'] as const) {
      if (mode === 'compose') shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
      for (const [cols, rows] of [
        [80, 8],
        [16, 24],
        [14, 6],
        [10, 4],
      ] as const) {
        const frame = renderBtwFrame({
          state: shell.getBtw()!,
          mainView: shell.getView(),
          isConnected: true,
          columns: cols,
          screenRows: rows,
          theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
        })
        const rawLines = frame.ansi
          .replace(/^\u001b\[H/, '')
          .replace(/(?:\u001b\[\d+;\d+H)?\u001b\[\?25[hl]$/, '')
          .split('\r\n')
          .map((line) => line.replace(sgr, ''))
        expect(rawLines.length).toBe(rows)
        for (const line of rawLines) {
          expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols)
        }
      }
    }

    shell.dispose()
  })

  test('第 2 轮盲测回归：Kitty CapsLock/NumLock/事件类型与非法码点防御、断连/远端重连/forkTerminated 防静默失忆锁、以及归档实时锁定', async () => {
    // 1. ECMA-48 + Kitty 解键器：CapsLock(65)/NumLock(129) 修饰位、:1/:2/:3 事件类型、双 Esc 零吞键、\x1b+中文、非法 CSI-u 码点零 RangeError
    const keys: BtwKey[] = []
    const timerBox: { fn: (() => void) | null } = { fn: null }
    const parser = createBtwKeyParser((k) => keys.push(k), {
      escapeTimeoutMs: 20,
      scheduleFlush: (fn) => {
        timerBox.fn = fn
        return () => {
          if (timerBox.fn === fn) timerBox.fn = null
        }
      },
    })

    parser.push('\u001b[1;65A\u001b[1;129B\u001b[1;1:1A\u001b[1;1:2B\u001b[1;1:3A\u001b[3;1:1~\u001b[3;1:3~')
    parser.push('\u001b[49:9999999;2u\u001b[9999999u\u001b[55296u\u001b[0;1;20320:22909u')
    parser.push('\u001b你好')
    parser.push('\u001b\u001b')
    timerBox.fn?.()
    parser.push('q')

    expect(keys).toEqual([
      { kind: 'up' },
      { kind: 'down' },
      { kind: 'up' },
      { kind: 'down' },
      { kind: 'delete' },
      { kind: 'text', text: '1' },
      { kind: 'text', text: '你好' },
      { kind: 'escape' },
      { kind: 'text', text: '你' },
      { kind: 'text', text: '好' },
      { kind: 'escape' },
      { kind: 'escape' },
      { kind: 'text', text: 'q' },
    ])

    // 2. 断连重连与 forkTerminated 终止锁：防止静默复用已被销毁的内存 forkId（保证单分支基线冻结与多轮连续性）
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-r2',
      reopen: async () => {},
    })
    activateSession(spy)

    typeText(shell, '/btw 第一轮记住暗号 ALPHA')
    shell.key({ kind: 'enter' })
    const ask1 = spy.commands.find((c) => c.type === 'btw.ask')
    expect(ask1?.type).toBe('btw.ask')
    if (ask1?.type !== 'btw.ask') return
    spy.emit(event('btw.state', { forkId: ask1.forkId, requestId: ask1.requestId, state: 'streaming', delta: '已记住 ALPHA' }))
    spy.emit(event('btw.state', { forkId: ask1.forkId, requestId: ask1.requestId, state: 'completed' }))

    // Executor 推送 forkTerminated: true（如 idleTtlMs 或进程退役）-> 立即锁定 terminated 且禁止再发第 2 轮
    spy.emit(
      event('btw.state', {
        forkId: ask1.forkId,
        requestId: '',
        state: 'failed',
        forkTerminated: true,
        reason: '旁路快问长时间无操作，视窗上下文已自动回收',
      }),
    )
    expect(shell.getBtw()?.terminated).toBe(true)
    expect(shell.getBtw()?.mode).toBe('browse')
    const countAfterTerm = spy.commands.length
    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(spy.commands.slice(countAfterTerm)).toEqual([])
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('close')

    // 重新打开 /btw，完成第 1 轮后模拟本地 Engine 断连并自动重连：仍必须保持 terminated 锁定，防止向新进程偷发旧 forkId
    typeText(shell, '/btw 重连前第1问')
    shell.key({ kind: 'enter' })
    const askReconnect = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    if (askReconnect?.type !== 'btw.ask') return
    spy.emit(
      event('btw.state', {
        forkId: askReconnect.forkId,
        requestId: askReconnect.requestId,
        state: 'streaming',
        delta: '重连前回答',
      }),
    )
    spy.emit(
      event('btw.state', {
        forkId: askReconnect.forkId,
        requestId: askReconnect.requestId,
        state: 'completed',
      }),
    )
    shell.disconnected('Engine 重启')
    expect(shell.getBtw()?.terminated).toBe(true)
    // 即使连接随后自动/手动恢复在线，已失忆的旧旁路视窗也绝不解锁复用旧 forkId
    shell.key({ kind: 'ctrl+r' })
    await Promise.resolve()
    await Promise.resolve()
    activateSession(spy)
    expect(shell.getBtw()?.terminated).toBe(true)
    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })).toBe('close')

    // 3. /btw 打开期间收到 session.changed { archived: true } -> 立即终止旁路视窗且顶栏胶囊显示归档提示
    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    expect(shell.getBtw()?.terminated).toBe(false)
    spy.emit(
      event('session.changed', {
        session: TEST_SESSION,
        archived: true,
        canArchive: false,
        terminalOpen: false,
      }),
    )
    expect(shell.getBtw()?.terminated).toBe(true)
    const archivedFrame = renderBtwFrame({
      state: shell.getBtw()!,
      mainView: shell.getView(),
      isConnected: true,
      columns: 90,
      screenRows: 16,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    expect(plain(archivedFrame.ansi)).toContain('! 当前会话已归档（按 Esc 返回）')

    shell.dispose()
  })

  test('第 3 轮盲测回归：粘贴与直传草稿剥离 ANSI/控制序列防击穿备用屏、stdin EOF 自动收束退出、以及 Kitty CSI-u 1..26 控制码点/物理布局键/跨块 CRLF/超长关联文本解析', async () => {
    // 1. Kitty CSI-u 1..26 控制码点、modifyOtherKeys、非拉丁键盘物理布局键、C1/DEL 拦截、跨块 CRLF 合并与超长 associatedText 零栈溢出
    expect(parseBtwKeys('\u001b[22;5u')).toEqual([{ kind: 'ctrl+v' }])
    expect(parseBtwKeys('\u001b[27;5;3~')).toEqual([{ kind: 'ctrl+c' }])
    expect(parseBtwKeys('\u001b[1089::99;5u')).toEqual([{ kind: 'ctrl+c' }])
    expect(parseBtwKeys('\u001b[155u')).toEqual([])
    expect(parseBtwKeys('\u001b[97;1;127u')).toEqual([{ kind: 'text', text: 'a' }])
    expect(parseBtwKeys('\u001b[200~a\ud800b\u001b[201~')).toEqual([{ kind: 'paste', text: 'ab' }])

    const hugeAssoc = Array.from({ length: 70_000 }, () => '97').join(':')
    const hugeKeys = parseBtwKeys(`\u001b[0;1;${hugeAssoc}u`)
    expect(hugeKeys.length).toBe(1)
    expect(hugeKeys[0]?.kind === 'text' ? hugeKeys[0].text.length : 0).toBe(70_000)

    const splitCrlf: BtwKey[] = []
    const crlfParser = createBtwKeyParser((k) => splitCrlf.push(k))
    crlfParser.push('a\r')
    crlfParser.push('\nb')
    crlfParser.close()
    expect(splitCrlf).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'enter' },
      { kind: 'text', text: 'b' },
    ])

    // 2. Bracketed Paste 与内存直传草稿携带 `\x1b[?1049l` / `\x1b[2J` / `\x08` 时彻底净化，绝不击穿备用屏或错位
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-r3' })
    activateSession(spy)

    let st = createBtwSessionState({ session: TEST_SESSION, forkId: 'f-r3-sanitize' })
    for (const key of parseBtwKeys('\u001b[200~log: \u001b[?1049l\u001b[2JMAIN\u0008!\u001b[201~')) {
      st = stepBtwKey(st, key, {
        columns: 80,
        screenRows: 24,
        skills: [],
        reservedCommands: new Set(['/btw']),
      }).state
    }
    expect(st.draft).toBe('log: MAIN!')
    const pastedFrame = renderBtwFrame({
      state: st,
      mainView: shell.getView(),
      isConnected: true,
      columns: 80,
      screenRows: 16,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    expect(pastedFrame.ansi).not.toContain('\u001b[?1049l')
    expect(pastedFrame.ansi).not.toContain('\u001b[2J')
    expect(pastedFrame.ansi).not.toContain('\u0008')

    // 即使调用方绕过 stepBtwKey 直接向 state.draft 塞入原始 ESC 序列，renderBtwFrame 亦不得向 stdout 直写转义字节
    const rawDraftFrame = renderBtwFrame({
      state: { ...st, draft: 'err \u001b[?1049l\u001b[2J end', caret: 0 },
      mainView: shell.getView(),
      isConnected: true,
      columns: 80,
      screenRows: 16,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    expect(rawDraftFrame.ansi).not.toContain('\u001b[?1049l')
    expect(rawDraftFrame.ansi).not.toContain('\u001b[2J')

    // 3. runBtwScreen 在 stdin EOF / destroy 时立即还原备用屏并自然退出（不死锁）
    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => fakeStdin,
    }) as unknown as NodeJS.ReadStream
    const written: string[] = []
    const fakeStdout = Object.assign(new EventEmitter(), {
      columns: 80,
      rows: 24,
      write: (chunk: string | Uint8Array) => {
        written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      },
    }) as unknown as NodeJS.WriteStream

    const running = runBtwScreen({
      stdin: fakeStdin,
      stdout: fakeStdout,
      shell,
      columns: () => 80,
      rows: () => 24,
    })
    await Promise.resolve()
    fakeStdin.end()
    fakeStdin.destroy()
    await running
    expect(written.join('')).toContain('\u001b[?1049l')

    shell.dispose()
  })

  test('第 4 轮盲测回归：失败原因、图片/技能标签、模型名、候选弹窗与草稿全链路净化终端转义序列及孤立代理码元', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/tmp/magic-btw-r4' })
    activateSession(spy)

    const evilPayload = 'ERR\u001b[?1049l\u001b[2J\u001b]52;c;ZXY=\u0007\u009b31m\u0008\u2028\u2029\ud800🚀END'
    const baseView = shell.getView()
    const poisonedMainView = {
      ...baseView,
      status: {
        ...baseView.status,
        state: 'working' as const,
        model: `m-${evilPayload}`,
      },
      rows: [
        ...baseView.rows,
        {
          kind: 'tool' as const,
          key: 't-evil',
          call: 1,
          name: `bash_${evilPayload}`,
          argsText: '',
          args: null,
          state: 'running' as const,
          elapsedMs: null,
          startedAt: 1,
          output: [],
        },
      ],
    }

    const state = {
      ...createBtwSessionState({
        session: TEST_SESSION,
        forkId: 'f-r4-escape',
        model: `model_${evilPayload}`,
        initialTurn: {
          requestId: 'r-evil-1',
          questionText: `Q_${evilPayload}`,
          images: [
            {
              marker: `Image#1_${evilPayload}`,
              name: `pic_${evilPayload}.png`,
              mime: 'image/png',
              blob: 'b1' as never,
              source: 'clip',
              label: `lbl_${evilPayload}`,
            },
          ],
          skills: [{ name: `sk_${evilPayload}`, source: '/s', label: `sl_${evilPayload}` }],
          submittedDraft: { text: 'Q', refs: [] },
          status: 'failed',
          answerText: `A_${evilPayload}`,
          reason: `Upstream 502: ${evilPayload}`,
        },
      }),
      mode: 'compose' as const,
      draft: `draft_${evilPayload}`,
      caret: 2,
      refs: [
        {
          kind: 'image' as const,
          marker: `Image#1_${evilPayload}`,
          source: 'clip',
          label: `badge_${evilPayload}`,
          name: 'a.png',
          mime: 'image/png',
          data: 'AAAA',
          start: 0,
          end: 5,
        },
      ],
      note: `note_${evilPayload}`,
      pathPicker: {
        anchor: { start: 0, end: 1 },
        query: `q_${evilPayload}`,
        selected: 0,
        pending: false,
        candidates: [
          {
            id: 'p1',
            kind: 'file' as const,
            display: `file_${evilPayload}.ts`,
            source: 'f.ts',
            meta: `meta_${evilPayload}`,
          },
        ],
      },
    }

    const frame = renderBtwFrame({
      state,
      mainView: poisonedMainView,
      isConnected: true,
      columns: 100,
      screenRows: 28,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })

    expect(frame.ansi).not.toContain('\u001b[?1049l')
    expect(frame.ansi).not.toContain('\u001b[2J')
    expect(frame.ansi).not.toContain('\u001b]52')
    expect(frame.ansi).not.toContain('\u009b')
    expect(frame.ansi).not.toContain('\u0008')
    expect(frame.ansi).not.toContain('\u2028')
    expect(frame.ansi).not.toContain('\u2029')
    expect(/[\ud800-\udfff]/u.test(frame.ansi)).toBe(false)
    expect(frame.ansi).toContain('🚀')

    shell.dispose()
  })

  test('第 5 轮盲测回归：搜索态硬件光标对齐、同源帧预算拒止小图加超长文本与 JSON 转义膨胀、空草稿终止收起及异步贴图防重开 compose', async () => {
    // 1. 浏览态 `/` 搜索输入必须输出精确硬件光标位置并显标
    const spy = createSpyTransport()
    let resolveClip: ((res: PreparedClipboardImage) => void) | null = null
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-r5',
      pasteClipboardImage: () =>
        new Promise<PreparedClipboardImage>((resolve) => {
          resolveClip = resolve
        }),
    })
    activateSession(spy)

    const searchState = {
      ...createBtwSessionState({
        session: TEST_SESSION,
        forkId: 'f-r5-search',
        initialTurn: {
          requestId: 'r-1',
          questionText: 'Q',
          images: [],
          skills: [],
          submittedDraft: { text: 'Q', refs: [] },
          status: 'completed',
          answerText: 'Hello 中文搜索目标',
        },
      }),
      mode: 'browse' as const,
      asking: '中文',
    }
    const searchFrame = renderBtwFrame({
      state: searchState,
      mainView: shell.getView(),
      isConnected: true,
      columns: 80,
      screenRows: 24,
      theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
    })
    const cursorMatch = /\u001b\[(\d+);(\d+)H\u001b\[\?25h$/.exec(searchFrame.ansi)
    expect(cursorMatch).not.toBeNull()
    expect(Number(cursorMatch?.[1])).toBe(24)
    // ` ` (1) + `/ 中文` (6 列) + 1-based (1) = 8
    expect(Number(cursorMatch?.[2])).toBe(8)

    // 2. 同源帧预算校验：100B 小截图 + 8.3 MiB 文本 或 JSON 转义膨胀超 8 MiB 文本必须在发送前拒止并保留草稿
    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    shell.btwKey({ kind: 'ctrl+v' }, { columns: 80, screenRows: 24 })
    resolveClip!({
      ok: true,
      image: {
        name: '剪贴板',
        label: '剪贴板',
        mime: 'image/png',
        bytes: 64,
        fingerprint: 'fp-tiny-r5',
        dataBase64: 'A'.repeat(100),
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    shell.btwKey({ kind: 'paste', text: 'X'.repeat(8.3 * 1024 * 1024) }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'enter' }, { columns: 80, screenRows: 24 })
    expect(spy.commands.some((c) => c.type === 'btw.ask')).toBe(false)
    expect(shell.getBtw()?.turns.length).toBe(0)
    expect(shell.getBtw()?.draft.length).toBeGreaterThan(8 * 1024 * 1024)
    expect(shell.getBtw()?.note).toContain('太长')

    // 清空草稿测试 JSON 转义膨胀（5 MiB 引号序列化后 > 10 MiB）
    shell.btwKey({ kind: 'ctrl+u' }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'paste', text: '"'.repeat(5 * 1024 * 1024) }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'enter' }, { columns: 80, screenRows: 24 })
    expect(spy.commands.some((c) => c.type === 'btw.ask')).toBe(false)
    expect(shell.getBtw()?.turns.length).toBe(0)
    expect(shell.getBtw()?.note).toContain('太长')
    shell.closeBtw()

    // 3. 空草稿 compose 态断连后收起为 browse，且挂起中的异步 Ctrl+V 取图回调绝不强开 compose 或抹除终止提示
    typeText(shell, '/btw 第一问')
    shell.key({ kind: 'enter' })
    const ask = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    expect(ask?.type).toBe('btw.ask')
    if (ask?.type !== 'btw.ask') return
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'streaming', delta: '答复' }))
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'completed' }))

    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.mode).toBe('compose')
    shell.btwKey({ kind: 'ctrl+v' }, { columns: 80, screenRows: 24 })
    shell.disconnected('Engine 重启')
    expect(shell.getBtw()?.terminated).toBe(true)
    expect(shell.getBtw()?.mode).toBe('browse')
    const termNote = shell.getBtw()?.note
    expect(termNote).toContain('Engine 重启')

    resolveClip!({
      ok: true,
      image: {
        name: '剪贴板',
        label: '剪贴板',
        mime: 'image/png',
        bytes: 16,
        fingerprint: 'fp-late-r5',
        dataBase64: 'AAAA',
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.terminated).toBe(true)
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(shell.getBtw()?.note).toBe(termNote)

    shell.dispose()
  })

  test('C1/Bidi 净化、紧凑视口搜索光标、浏览态批量搜索净化、DA/私有 CSI 过滤、EIO 清理与异步贴图/复制守卫', async () => {
    // 1. 8-bit C1 控制串、7-bit+\u009c ST、OSC 嵌套 ESC、未闭合 OSC 与 Bidi 覆写剥离
    const poisoned =
      'A\u009d52;c;ZXY=\u0007B\u0090q\u009cC\u0098x\u009cD\u009ey\u009cE\u009fz\u009cF\u001b]0;hi\u001bX!\u009cG\u202eREV\u2066ISO\u2069H\u001b]0;unterminated'
    const cleaned = sanitizeBtwMultilineText(poisoned)
    expect(cleaned).toBe('ABCDEFGREVISOH')

    // 2. 紧凑视口（40x6、7x10）下浏览态 `/` 搜索仍输出硬件光标定位
    const spy = createSpyTransport()
    let resolveClip: ((res: PreparedClipboardImage) => void) | null = null
    let resolveCopy: (() => void) | null = null
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-r6',
      pasteClipboardImage: () =>
        new Promise<PreparedClipboardImage>((resolve) => {
          resolveClip = resolve
        }),
      copyText: () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve
        }),
    })
    activateSession(spy)

    const searchState = {
      ...createBtwSessionState({
        session: TEST_SESSION,
        forkId: 'f-r6-compact',
        initialTurn: {
          requestId: 'r-1',
          questionText: 'Q',
          images: [],
          skills: [],
          submittedDraft: { text: 'Q', refs: [] },
          status: 'completed',
          answerText: 'target',
        },
      }),
      mode: 'browse' as const,
      asking: 'tar',
    }
    for (const [cols, rows] of [
      [40, 6],
      [7, 10],
    ] as const) {
      const frame = renderBtwFrame({
        state: searchState,
        mainView: shell.getView(),
        isConnected: true,
        columns: cols,
        screenRows: rows,
        theme: resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' }),
      })
      expect(/\u001b\[\d+;\d+H\u001b\[\?25h$/.test(frame.ansi)).toBe(true)
    }

    // 3. 浏览态批量 text 遇到 `/` 后对其余字符执行 sanitizeBtwInlineText
    const browseState = { ...searchState, asking: null }
    const nextBrowse = stepBtwKey(browseState, { kind: 'text', text: '/foo\u0008\r\n\u001b[2J' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    }).state
    expect(nextBrowse.asking).not.toBeNull()
    expect(nextBrowse.asking).toContain('foo')
    expect(nextBrowse.asking).not.toMatch(/[\u0008\r\n\u001b]/)

    // 4. parseBtwKeys 拒收 DA1/DA2/私有 CSI，支持 Kitty Ctrl+H/J/M 与 8-bit \x9bA，剥离 C1 纯文本
    expect(parseBtwKeys('\u001b[?62;22c\u001b[>0;276;0c\u001b[0c\u001b[?1A\u001b[>1B')).toEqual([])
    expect(parseBtwKeys('\u001b[104;5u\u001b[106;5u\u001b[109;5u')).toEqual([
      { kind: 'backspace' },
      { kind: 'newline' },
      { kind: 'enter' },
    ])
    expect(parseBtwKeys('\u009bA')).toEqual([{ kind: 'up' }])
    expect(parseBtwKeys('a\u0085\u0090b')).toEqual([{ kind: 'text', text: 'ab' }])

    // 5. runBtwScreen 在 cleanup 阶段 stdout.write 抛 EIO 时不抛出未捕获异常
    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => fakeStdin,
    }) as unknown as NodeJS.ReadStream
    const fakeStdout = Object.assign(new EventEmitter(), {
      columns: 80,
      rows: 24,
      write: (chunk: string | Uint8Array) => {
        const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        if (str.includes('\u001b[?1049l')) throw new Error('EIO: simulated hangup')
        return true
      },
    }) as unknown as NodeJS.WriteStream
    const screenDone = runBtwScreen({
      stdin: fakeStdin,
      stdout: fakeStdout,
      shell,
      columns: () => 80,
      rows: () => 24,
    })
    await Promise.resolve()
    fakeStdin.end()
    fakeStdin.destroy()
    await expect(screenDone).resolves.toBeUndefined()

    // 6. 异步 Ctrl+V 在用户按 Esc 切回 browse 后落地不得强切 compose；异步 copyText 在 terminated 后落地不得覆盖终止提示
    typeText(shell, '/btw 问题')
    shell.key({ kind: 'enter' })
    const ask = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    if (ask?.type !== 'btw.ask') return
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'streaming', delta: '答复' }))
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'completed' }))
    shell.btwKey({ kind: 'text', text: 'i' }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'ctrl+v' }, { columns: 80, screenRows: 24 })
    shell.btwKey({ kind: 'escape' }, { columns: 80, screenRows: 24 })
    expect(shell.getBtw()?.mode).toBe('browse')
    resolveClip!({
      ok: true,
      image: { name: '剪贴板', label: '剪贴板', mime: 'image/png', bytes: 16, fingerprint: 'fp-r6', dataBase64: 'AAAA' },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.mode).toBe('browse')
    expect(shell.getBtw()?.draft).toBe('')

    shell.btwKey({ kind: 'text', text: 'y' }, { columns: 80, screenRows: 24 })
    shell.disconnected('连接中断')
    const termNote = shell.getBtw()?.note
    resolveCopy!()
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.terminated).toBe(true)
    expect(shell.getBtw()?.note).toBe(termNote)

    shell.dispose()
  })

  test('终态防复活、@查询清空旧候选、浏览态 i 后缀续传、EIO 建屏清理、复制失败报错与断连状态优先级', async () => {
    // 1. reduceBtwEvent 拒绝在 terminated 后或已终态轮次上复活状态并保留终止提示
    const baseState = createBtwSessionState({
      session: TEST_SESSION,
      forkId: 'f-term-guard',
      initialTurn: {
        requestId: 'r-g1',
        questionText: 'Q',
        images: [],
        skills: [],
        submittedDraft: { text: 'Q', refs: [] },
        status: 'failed',
        reason: '已中止',
        answerText: 'partial',
      },
    })
    const terminatedState = { ...baseState, terminated: true, note: '主界面已切换会话，当前旁路分支已停止（按 Esc 返回）' }
    expect(
      reduceBtwEvent(terminatedState, event('btw.state', { forkId: 'f-term-guard', requestId: 'r-g1', state: 'streaming', delta: 'late' })),
    ).toBe(terminatedState)
    expect(
      reduceBtwEvent(terminatedState, event('btw.state', { forkId: 'f-term-guard', requestId: 'r-g1', state: 'cancelled' })),
    ).toBe(terminatedState)
    expect(
      reduceBtwEvent(baseState, event('btw.state', { forkId: 'f-term-guard', requestId: 'r-g1', state: 'streaming', delta: 'late' })),
    ).toBe(baseState)

    // 2. syncPopupsAfterEdit 在 @ 查询词变化时清空旧 candidates，使立即 Enter 命中 pending 守卫
    const withStaleCandidates = {
      ...createBtwSessionState({ session: TEST_SESSION, forkId: 'f-stale-cand' }),
      draft: '@',
      caret: 1,
      pathPicker: {
        anchor: { start: 0, end: 1 },
        query: '',
        selected: 0,
        pending: false,
        candidates: [{ id: 'c1', kind: 'file' as const, display: 'README.md', source: 'README.md', meta: 'file' }],
      },
    }
    const typedZ = stepBtwKey(withStaleCandidates, { kind: 'text', text: 'z' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    })
    expect(typedZ.state.pathPicker?.query).toBe('z')
    expect(typedZ.state.pathPicker?.pending).toBe(true)
    expect(typedZ.state.pathPicker?.candidates).toEqual([])
    const pressedEnter = stepBtwKey(typedZ.state, { kind: 'enter' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    })
    expect(pressedEnter.state.draft).toBe('@z')
    expect(pressedEnter.state.note).toContain('正在读取路径候选')

    // 3. 浏览态单块 text 'ihello' 切入 compose 并保留后续文本 'hello'
    const browseReady = {
      ...baseState,
      turns: [{ ...baseState.turns[0]!, status: 'completed' as const }],
      mode: 'browse' as const,
    }
    const entered = stepBtwKey(browseReady, { kind: 'text', text: 'ihello' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    })
    expect(entered.state.mode).toBe('compose')
    expect(entered.state.draft).toBe('hello')

    // 4. 双按 Esc 在 copyText 解析覆盖 note 后仍凭 cancelRequestedId 强制关闭
    const inFlight = {
      ...baseState,
      turns: [{ ...baseState.turns[0]!, status: 'streaming' as const }],
      mode: 'browse' as const,
    }
    const firstEsc = stepBtwKey(inFlight, { kind: 'escape' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    })
    expect(firstEsc.state.cancelRequestedId).toBe('r-g1')
    expect(firstEsc.effects).toEqual([{ type: 'cancel', requestId: 'r-g1' }])
    const noteOverwritten = { ...firstEsc.state, note: '✓ 已复制最新回答' }
    const secondEsc = stepBtwKey(noteOverwritten, { kind: 'escape' }, {
      columns: 80,
      screenRows: 24,
      skills: [],
      reservedCommands: new Set(['/btw']),
    })
    expect(secondEsc.effects).toEqual([{ type: 'close' }])

    // 5. runBtwScreen 在 ENTER_ALT / 帧写入抛 EIO 时安全退出不泄漏信号监听
    const spy = createSpyTransport()
    let rejectCopy: ((err: Error) => void) | null = null
    const shell = createShell(spy.transport, {
      magicBase: '/tmp/magic-btw-r7',
      copyText: () =>
        new Promise<void>((_res, rej) => {
          rejectCopy = rej
        }),
    })
    activateSession(spy)
    typeText(shell, '/btw')
    shell.key({ kind: 'enter' })
    const beforeListeners = process.listenerCount('SIGTERM')
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => fakeStdin,
    }) as unknown as NodeJS.ReadStream
    const throwingStdout = Object.assign(new EventEmitter(), {
      columns: 80,
      rows: 24,
      write: () => {
        throw new Error('EIO: broken tty')
      },
    }) as unknown as NodeJS.WriteStream
    await expect(
      runBtwScreen({ stdin: fakeStdin, stdout: throwingStdout, shell, columns: () => 80, rows: () => 24 }),
    ).resolves.toBeUndefined()
    expect(process.listenerCount('SIGTERM')).toBe(beforeListeners)

    // 6. mainTaskPillOf 在断连后残留 choice-input question 时优先显示断连
    const disconnectedWithQuestion = {
      ...shell.getView(),
      status: { ...shell.getView().status, state: 'lost' as const },
      question: {
        kind: 'choice-input' as const,
        requestId: 'q1',
        title: '确认',
        prompt: '继续？',
        options: [],
      },
    }
    expect(mainTaskPillOf(disconnectedWithQuestion as never, false).text).toContain('Engine 连接已断开')

    // 7. 在途流式期间 handleCopy 失败仍展示错误提示；同会话 session.state archived:true 立即终止旁路
    typeText(shell, '/btw 流式复制报错校验')
    shell.key({ kind: 'enter' })
    const ask = [...spy.commands].reverse().find((c) => c.type === 'btw.ask')
    if (ask?.type !== 'btw.ask') return
    spy.emit(event('btw.state', { forkId: ask.forkId, requestId: ask.requestId, state: 'streaming', delta: '已有部分文字' }))
    shell.btwKey({ kind: 'text', text: 'y' }, { columns: 80, screenRows: 24 })
    rejectCopy!(new Error('pbcopy failed'))
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.getBtw()?.note).toContain('复制失败')

    spy.emit(
      event('session.state', {
        active: TEST_SESSION,
        sessions: [{ id: TEST_SESSION, title: '主任务重构', archived: true, at: 1_700_000_000_001 }],
      }),
    )
    expect(shell.getBtw()?.terminated).toBe(true)

    // 8. 已处于 terminated 状态时，后续 session.changed(archived:true) 不覆盖原终止提示
    const spy2 = createSpyTransport()
    const shell2 = createShell(spy2.transport, { magicBase: '/tmp/magic-btw-r8' })
    activateSession(spy2)
    typeText(shell2, '/btw 断连后再收归档通知')
    shell2.key({ kind: 'enter' })
    shell2.disconnected('连接中断')
    const disconnectedNote = shell2.getBtw()?.note
    expect(shell2.getBtw()?.terminated).toBe(true)
    expect(disconnectedNote).toContain('连接中断')
    spy2.emit(
      event('session.changed', {
        session: TEST_SESSION,
        archived: true,
        canArchive: false,
        terminalOpen: false,
      }),
    )
    expect(shell2.getBtw()?.note).toBe(disconnectedNote)

    shell2.dispose()
    shell.dispose()
  })
})
