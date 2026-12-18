import { describe, expect, test } from 'bun:test'
import {
  ARCHIVED_NOTE,
  ConfigError,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  WIRE_MESSAGE_BUDGET_BYTES,
  assertHostIdentity,
  frameKindOf,
  mcpNoticesOf,
  messageBudgetOf,
  parseDiagnosticsArgs,
  parsePreferences,
  resumeLineText,
  wireOf,
  type EngineResult,
} from '../src/index.ts'

describe('protocol 迁入共享零 I/O 纯函数', () => {
  test('parseDiagnosticsArgs 解析开关与日志级别并拦截冲突写法', () => {
    expect(parseDiagnosticsArgs([])).toBeUndefined()
    expect(parseDiagnosticsArgs(['--debug', '--log-level', 'trace'])).toEqual({
      debugMode: true,
      logLevel: 'trace',
    })
    expect(parseDiagnosticsArgs(['--no-debug'])).toEqual({ debugMode: false })
    expect(() => parseDiagnosticsArgs(['--debug', '--no-debug'])).toThrow('--debug 与 --no-debug 不能同时使用')
    expect(() => parseDiagnosticsArgs(['--log-level', 'verbose'])).toThrow('--log-level')
    expect(() => parseDiagnosticsArgs(['--log-level', 'info', '--log-level', 'debug'])).toThrow('不同等级')
  })

  test('parsePreferences 零 I/O 校验字段并以 ConfigError 拒绝非法输入', () => {
    const path = '/tmp/.magic/preferences.json'
    const ok = parsePreferences(
      {
        future: { kept: true },
        statusLine: { cells: ['session', 'branch'], color: false },
        theme: { preset: 'warm-carbon', mode: 'dark' },
        motion: { style: 'dots' },
        turnDuration: 'active',
        inputMode: 'insert',
        experimental: { voice: true },
      },
      path,
    )
    expect(ok).toEqual({
      path,
      preferences: {
        statusLine: { cells: ['session', 'branch'], color: false },
        theme: { preset: 'warm-carbon', mode: 'dark' },
        motion: { style: 'dots' },
        turnDuration: 'active',
        inputMode: 'insert',
        experimental: { voice: true },
      },
    })
    expect(() => parsePreferences([], path)).toThrow(ConfigError)
    expect(() => parsePreferences({ motion: { style: 'bogus' } }, path)).toThrow('motion.style')
    expect(() => parsePreferences({ turnDuration: 'slow' }, path)).toThrow('turnDuration')
  })

  test('wireOf / frameKindOf / messageBudgetOf 编解码与预算计算', () => {
    const helloLine = JSON.stringify({
      t: 'hello',
      role: 'client',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: '/helper',
      cwd: '/tmp/proj',
      diagnostics: { debugMode: false, logLevel: 'warn' },
    })
    const parsedHello = wireOf(helloLine)
    expect(parsedHello?.t).toBe('hello')
    expect(frameKindOf(parsedHello!)).toBe('hello')
    expect(messageBudgetOf(parsedHello)).toBe(WIRE_MESSAGE_BUDGET_BYTES)

    expect(
      wireOf(
        JSON.stringify({
          t: 'hello',
          role: 'client',
          protocol: NATIVE_PROTOCOL,
          version: SOFTWARE_VERSION,
          source: '/helper',
          cwd: '/tmp/proj',
          diagnostics: { logLevel: 'nope' },
        }),
      ),
    ).toBeUndefined()

    const bigImageCmd = wireOf(
      JSON.stringify({
        t: 'cmd',
        gen: 1,
        cmd: {
          type: 'input.submit',
          text: 'pic',
          refs: [{ kind: 'image', at: 0, marker: '@a.png', source: '/a.png', name: 'a.png', mime: 'image/png', data: 'a'.repeat(4096) }],
        },
      }),
    )
    expect(messageBudgetOf(bigImageCmd)).toBe(WIRE_MESSAGE_BUDGET_BYTES + 4096)
  })

  test('assertHostIdentity 零 I/O 校验协议、来源、数据根与实例代次', () => {
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: '/helper/magic-engine',
      serviceInstance: 'svc-1',
      base: '/tmp/magic-home/.magic/',
    }
    expect(() => assertHostIdentity(identity, { source: '/helper/magic-engine', base: '/tmp/magic-home/.magic', serviceInstance: 'svc-1' })).not.toThrow()
    expect(() => assertHostIdentity({ ...identity, protocol: NATIVE_PROTOCOL - 1 }, { source: identity.source })).toThrow('协议不兼容')
    expect(() => assertHostIdentity({ ...identity, base: 'relative/.magic' }, { source: identity.source })).toThrow('服务信息不完整')
    expect(() => assertHostIdentity(identity, { source: identity.source, base: '/tmp/other/.magic' })).toThrow('数据实例不匹配')
    expect(() => assertHostIdentity(identity, { source: identity.source, serviceInstance: 'svc-2' })).toThrow('Engine 实例不一致')

    const res: EngineResult = { state: 'ready', base: '/tmp/.magic', alive: true }
    expect(res.state).toBe('ready')
  })

  test('ARCHIVED_NOTE / resumeLineText / mcpNoticesOf 使用 magic doctor 提示', () => {
    expect(resumeLineText({ status: 'matched', query: 's1', session: 's1', archived: false })).toBeUndefined()
    expect(resumeLineText({ status: 'archived', query: 's1', session: 's1' })).toContain(ARCHIVED_NOTE)
    expect(resumeLineText({ status: 'missing', query: 'abc' })).toContain('没有这条会话：abc')
    expect(
      resumeLineText({
        status: 'ambiguous',
        query: 'ab',
        candidates: [{ id: 'abcdef123456', title: '测试', at: 1, archived: false }],
      }),
    ).toContain('abcdef12（测试）')

    const notices = mcpNoticesOf([
      { server: 'broken', state: { status: 'unavailable', reason: 'timeout' }, rejected: 0 },
      { server: 'weird', state: { status: 'ready' }, rejected: 2 },
    ])
    expect(notices[0]).toContain('broken')
    expect(notices[1]).toContain('magic doctor')
    expect(notices[1]).not.toContain('--check')
  })
})
