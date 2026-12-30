/** 语音输入——外壳这一头：开、收、插字、取消。采音与转写在注入的那一条后面。 */

import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createShell } from '../src/shell.ts'
import type { VoiceInput } from '../src/shell.ts'
import { startVoice, startVoiceHotkey } from '../src/voice.ts'
import { event, TEST_SESSION } from './events.ts'
import { createSpyTransport } from './fakes.ts'

/**
 * 假的语音那一条——记下 `stop` / `cancel` 各叫了几次，并把两种结局交回给用例。
 *
 * 它**只**替身「采音与转写」（那是本机能力，测试里不该真开麦克风）；
 * 外壳那一头的状态、插入与取消**走的都是真代码**。
 */
function fakeVoice(): {
  readonly voice: VoiceInput
  readonly calls: { starts: number; stops: number; cancels: number; listens: number }
  readonly say: (text: string) => void
  readonly fail: (code: string, message?: string) => void
  /** 模拟「右 ⌥ 被按了一下」（来自本机监听，不走终端）。 */
  readonly press: () => void
} {
  const calls = { starts: 0, stops: 0, cancels: 0, listens: 0 }
  let handlers: Parameters<VoiceInput['start']>[0] | null = null
  let tap: ((phase: 'down' | 'up') => void) | null = null
  return {
    calls,
    voice: {
      start: (next) => {
        calls.starts += 1
        handlers = next
        return {
          stop: () => { calls.stops += 1 },
          cancel: () => { calls.cancels += 1 },
        }
      },
      listen: (onTap) => {
        calls.listens += 1
        tap = onTap
        return () => { tap = null }
      },
    },
    say: (text) => { handlers?.onFinal(text) },
    fail: (code, message) => { handlers?.onError(code, message) },
    // 一次轻点＝两半（`down` 先、`up` 后）——与真助手同一形。
    press: () => { tap?.('down'); tap?.('up') },
  }
}

describe('语音输入', () => {
  test('轻点一次开录，文字插在插入点，回车前不发送', () => {
    const voice = fakeVoice()
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', voice: voice.voice })

    shell.key({ kind: 'voice' })
    expect(shell.getView().voice).toEqual({ state: 'recording' })

    voice.say('把按钮改成蓝色')
    // 插在**插入点**：原有正文一字不丢，插入点落在新字之后。
    expect(shell.getView().draft).toBe('把按钮改成蓝色')
    expect(shell.getView().caret).toBe(7)
    expect(shell.getView().voice).toBeNull()
    // **没有发送**：交代只在回车那一刻出队。
    expect(spy.commands.filter((command) => command.type === 'input.submit')).toHaveLength(0)

    shell.dispose()
  })

  test('转写在语音设置内返回，退出表单后保留原文和插入点', () => {
    const voice = fakeVoice()
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', voice: voice.voice })
    shell.key({ kind: 'voice' })
    shell.key({ kind: 'voice' })
    for (const char of '/config ') shell.key({ kind: 'char', char })
    shell.key({ kind: 'enter' })
    spy.emit(event('model.catalog', { entries: [] }))
    spy.emit(event('mcp.catalog', { servers: [] }))
    spy.emit(event('web.state', {}))
    for (const char of '语音') shell.key({ kind: 'char', char })
    shell.key({ kind: 'enter' })
    expect(shell.getView().dock).toMatchObject({ kind: 'picker', picker: { source: 'voice-config' } })

    const text = ' 原样转写。 '
    voice.say(text)
    shell.key({ kind: 'escape' })
    shell.key({ kind: 'escape' })
    expect(shell.getView()).toMatchObject({ dock: { kind: 'input' }, voice: null, draft: text, caret: text.length })
    shell.dispose()
  })

  test('右 ⌥ 那一下来自本机监听：按下就开录，与终端编码无关', () => {
    const voice = fakeVoice()
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic', voice: voice.voice })
    // 与 `run.ts` 那一跳同形：按键从本机监听来，落到同一个 `toggleVoice`。
    // 一次轻点报**两半**——只有松开那一半（且拿了焦点）才算，这里略去闸门
    // （准入规则在 `focus.test.ts`，这一条只量「从监听到草稿」那条链）。
    const stop = voice.voice.listen((phase) => { if (phase === 'up') shell.key({ kind: 'voice' }) })

    voice.press()
    expect(shell.getView().voice).toEqual({ state: 'recording' })

    voice.say('做个语音键的回归')
    expect(shell.getView().draft).toBe('做个语音键的回归')
    expect(shell.getView().voice).toBeNull()
    expect(voice.calls.listens).toBe(1)

    stop()
    shell.dispose()
  })

  test('说完再点一次＝收尾（转写中再点不叠第二次），结果照旧落到草稿', () => {
    const voice = fakeVoice()
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic', voice: voice.voice })

    shell.key({ kind: 'voice' })
    shell.key({ kind: 'voice' })
    expect(voice.calls.stops).toBe(1)
    expect(shell.getView().voice).toEqual({ state: 'transcribing' })

    shell.key({ kind: 'voice' })
    expect(voice.calls.starts).toBe(1)

    voice.say('跑一遍测试')
    expect(shell.getView().draft).toBe('跑一遍测试')
    expect(shell.getView().voice).toBeNull()

    shell.dispose()
  })

  test('录音中按 Esc＝取消这一次：草稿不动，也不插字', () => {
    const voice = fakeVoice()
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic', voice: voice.voice })

    shell.key({ kind: 'voice' })
    shell.key({ kind: 'escape' })

    expect(voice.calls.cancels).toBe(1)
    expect(shell.getView().voice).toBeNull()
    expect(shell.getView().draft).toBe('')

    voice.say('不该出现的字')
    expect(shell.getView().draft).toBe('')

    shell.dispose()
  })

  test('转写中 Esc 优先取消语音，不向运行中的任务发送停止命令', () => {
    const voice = fakeVoice()
    const spy = createSpyTransport()
    const stops: string[] = []
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', voice: voice.voice, stop: id => { stops.push(id) } })
    spy.emit(event('session.state', { active: TEST_SESSION, sessions: [{ archived: false, id: TEST_SESSION, at: 0, title: '测试' }] }))
    spy.emit(event('turn.start', {}))
    shell.key({ kind: 'voice' })
    shell.key({ kind: 'voice' })
    shell.key({ kind: 'escape' })
    voice.say('迟到的结果')
    expect(voice.calls.cancels).toBe(1)
    expect(shell.getView().voice).toBeNull()
    expect(shell.getView().draft).toBe('')
    expect(stops).toEqual([])
    shell.key({ kind: 'escape' })
    expect(stops).toEqual([TEST_SESSION])
    shell.dispose()
  })

  test('失败给一句能照做的话，并退出录音态', () => {
    const voice = fakeVoice()
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic', voice: voice.voice })

    shell.key({ kind: 'voice' })
    voice.fail('denied')

    expect(shell.getView().voice).toBeNull()
    expect(shell.getView().draft).toBe('')
    const said = [...shell.getView().settled, ...shell.getView().rows]
      .map((row) => (row.kind === 'receipt' ? row.text : ''))
      .join('\n')
    expect(said).toContain('系统设置')

    shell.dispose()
  })

  test('没有语音那一条时按键无害（这台机器上不提供入口）', () => {
    const shell = createShell(createSpyTransport().transport, { magicBase: '/test/.magic' })

    shell.key({ kind: 'voice' })
    expect(shell.getView().voice ?? null).toBeNull()

    shell.dispose()
  })

  test('startVoice 在二进制尚未解析时调用 stop 不拉起进程也不悬停', async () => {
    let resolveBinary!: (value: { path: string }) => void
    let spawned = 0
    const finals: string[] = []
    const errors: string[] = []

    const session = startVoice(
      {
        onFinal: (text) => finals.push(text),
        onError: (code) => errors.push(code),
      },
      {
        directory: '/tmp/magic-voice-unused',
        ensureBinary: () => new Promise((resolve) => { resolveBinary = resolve }),
        spawn: (() => {
          spawned += 1
          throw new Error('should not spawn after stop')
        }) as never,
      },
    )

    session.stop()
    resolveBinary({ path: '/tmp/magic-voice-unused/magic-voice' })
    await Promise.resolve()
    await Promise.resolve()

    expect(spawned).toBe(0)
    expect(finals).toEqual([''])
    expect(errors).toEqual([])
  })

  test('startVoice 与 startVoiceHotkey 捕获 spawn error 事件而不触发未处理异常', async () => {
    const makeFakeChild = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: EventEmitter & { write: () => void }
        stdout: EventEmitter & { setEncoding: () => void }
        stderr: EventEmitter & { setEncoding: () => void; resume: () => void }
        kill: () => void
      }
      child.stdin = Object.assign(new EventEmitter(), { write: () => {} })
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} })
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {}, resume: () => {} })
      child.kill = () => {}
      return child
    }

    const voiceChild = makeFakeChild()
    const errors: Array<{ code: string; message?: string }> = []
    startVoice(
      {
        onFinal: () => {},
        onError: (code, message) => errors.push({ code, message }),
      },
      {
        directory: '/tmp/magic-voice-unused',
        ensureBinary: async () => ({ path: '/nonexistent/magic-voice' }),
        spawn: (() => voiceChild) as never,
      },
    )

    const hotkeyChild = makeFakeChild()
    const stopHotkey = startVoiceHotkey(
      () => {},
      {
        directory: '/tmp/magic-voice-unused',
        ensureBinary: async () => ({ path: '/nonexistent/magic-voice' }),
        spawn: (() => hotkeyChild) as never,
      },
    )

    await Promise.resolve()
    await Promise.resolve()
    voiceChild.stdin.emit('error', new Error('EPIPE'))
    hotkeyChild.stdin.emit('error', new Error('EPIPE'))
    voiceChild.emit('error', new Error('ENOENT'))
    hotkeyChild.emit('error', new Error('ENOENT'))
    stopHotkey()

    expect(errors).toEqual([{ code: 'spawn', message: 'ENOENT' }])
  })
})
