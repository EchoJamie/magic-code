import { describe, expect, test } from 'bun:test'
import {
  ARCHIVED_NOTE,
  ConfigError,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  WIRE_MESSAGE_BUDGET_BYTES,
  applyPreferencesPatch,
  assertHostIdentity,
  formatPreferencesPatchSummary,
  frameKindOf,
  mcpNoticesOf,
  messageBudgetOf,
  parseDiagnosticsArgs,
  parsePreferences,
  resolveVoiceApiKey,
  resumeLineText,
  sanitizePreferences,
  settingsAction,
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
    expect(() => parsePreferences({ motion: { style: ['off'] } }, path)).toThrow('motion.style')
    expect(() => parsePreferences({ theme: { preset: ['warm-carbon'] } }, path)).toThrow('theme.preset')
    expect(() => parsePreferences({ theme: { mode: ['dark'] } }, path)).toThrow('theme.mode')
    expect(() => parsePreferences({ statusLine: { cells: [['session']] } }, path)).toThrow('statusLine.cells')
    expect(() => parsePreferences({ statusLine: { cells: ['session', 'session'] } }, path)).toThrow('重复')
  })

  test('applyPreferencesPatch / formatPreferencesPatchSummary / sanitizePreferences 纯规约与脱敏投影', () => {
    const path = '/tmp/.magic/preferences.json'
    const first = applyPreferencesPatch(
      { future: { kept: true }, experimental: { otherFlag: 1 } },
      {
        statusLine: { cells: ['workspace', 'model'], color: false },
        theme: { preset: 'warm-carbon', mode: 'dark' },
        motionStyle: 'dots',
        turnDuration: 'active',
        inputMode: 'insert',
        voice: true,
      },
      path,
    )
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.raw).toEqual({
      future: { kept: true },
      statusLine: { cells: ['workspace', 'model'], color: false },
      theme: { preset: 'warm-carbon', mode: 'dark' },
      motion: { style: 'dots' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { otherFlag: 1, voice: true },
    })
    expect(first.preferences).toEqual({
      statusLine: { cells: ['workspace', 'model'], color: false },
      theme: { preset: 'warm-carbon', mode: 'dark' },
      motion: { style: 'dots' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true },
    })

    const reset = applyPreferencesPatch(
      first.raw,
      {
        theme: { preset: 'crisp-obsidian', mode: 'auto' },
        motionStyle: 'starburst',
        turnDuration: 'elapsed',
        inputMode: 'queue',
        voice: false,
      },
      path,
    )
    expect(reset.ok).toBe(true)
    if (!reset.ok) return
    expect(reset.raw).toEqual({
      future: { kept: true },
      statusLine: { cells: ['workspace', 'model'], color: false },
      experimental: { otherFlag: 1 },
    })

    const bad = applyPreferencesPatch({}, { motionStyle: 'invalid' as never }, path)
    expect(bad.ok).toBe(false)
    expect(applyPreferencesPatch({}, { turnDuration: 'bogus' as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { inputMode: 'bogus' as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { voice: 'false' as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { statusLine: null as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { statusLine: { cells: 'bad' } as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { theme: null as never }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, { statusLine: { cells: ['session', 'session'] } }, path).ok).toBe(false)
    expect(applyPreferencesPatch({}, null as never, path).ok).toBe(false)
    expect(applyPreferencesPatch(null as never, { motionStyle: 'off' }, path).ok).toBe(false)
    expect(applyPreferencesPatch([] as never, { motionStyle: 'off' }, path).ok).toBe(false)
    expect(applyPreferencesPatch('bad' as never, { motionStyle: 'off' }, path).ok).toBe(false)
    expect(applyPreferencesPatch({ motion: 'invalid' }, { motionStyle: 'off' }, path).ok).toBe(false)
    expect(applyPreferencesPatch({ statusLine: 'corrupt' }, { statusLine: { cells: ['session'] } }, path).ok).toBe(false)

    expect(settingsAction({ type: 'prefs.set', motionStyle: ['off'] })).toBe(false)
    expect(settingsAction({ type: 'prefs.set', theme: { preset: ['warm-carbon'] } })).toBe(false)
    expect(settingsAction({ type: 'prefs.set', theme: { mode: ['dark'] } })).toBe(false)
    expect(settingsAction({ type: 'prefs.set', statusLine: { cells: [['session']] } })).toBe(false)
    expect(settingsAction({ type: 'prefs.set', statusLine: { cells: ['session', 'session'] } })).toBe(false)
    expect(settingsAction({ type: 'prefs.set', motionStyle: 'off', inputMode: 'insert', statusLine: { cells: ['session'] } })).toBe(true)

    expect(
      formatPreferencesPatchSummary({
        statusLine: { cells: ['session'] },
        theme: { preset: 'deep-ink' },
        motionStyle: 'off',
        turnDuration: 'active',
        inputMode: 'insert',
        voice: true,
      }),
    ).toBe('状态行 · 主题 · 动效图标 · 本轮耗时 · 输入方式 · 语音输入')

    const sanitized = sanitizePreferences({
      statusLine: { cells: ['session', 'model'], color: false },
      theme: { preset: 'deep-ink', mode: 'light' },
      motion: { style: 'breathe' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true, extraSecret: 'LEAK_SENTINEL' },
      voice: { openai: { apiKey: 'SECRET_SENTINEL' } },
    } as never)
    expect(sanitized).toEqual({
      statusLine: { cells: ['session', 'model'], color: false },
      theme: { preset: 'deep-ink', mode: 'light' },
      motion: { style: 'breathe' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true },
      voice: { backend: 'system', openai: { keyConfigured: true, keySource: 'config' } },
    })
    expect(JSON.stringify(sanitized)).not.toContain('SENTINEL')
    expect(sanitizePreferences(null as never)).toEqual({})
    expect(sanitizePreferences({
      statusLine: { cells: ['session', 'session'], color: 'yes' },
      theme: { preset: ['warm-carbon'], mode: 'invalid' },
      motion: { style: ['off'] },
      turnDuration: 'slow',
      inputMode: 'fast',
      experimental: { voice: 'true' },
    } as never)).toEqual({})
  })

  test('系统端侧仍校验保留的服务配置，启用 OpenAI 时要求地址和模型', () => {
    for (const openai of [
      null, 'local', { model: ' ' }, { language: 1 }, { apiKey: 'sentinel\n' }, { apiKey: 'sentinel密钥' },
      ...['file:///tmp', 'https://user:sentinel@example.com', 'http://localhost?', 'https://example.com/#'].map(baseURL => ({ baseURL })),
      ...[999, 300001, 1500.5, '1000', Infinity].map(timeoutMs => ({ timeoutMs })),
    ]) {
      expect(() => parsePreferences({ voice: { backend: 'system', openai } }, '')).toThrow(ConfigError)
      const result = applyPreferencesPatch({}, { voiceConfig: { openai } } as never, '')
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).not.toContain('sentinel')
    }
    for (const openai of [null, 'local', { language: 1 }, { timeoutMs: '1000' }]) {
      expect(settingsAction({ type: 'prefs.set', voiceConfig: { openai } })).toBe(false)
    }
    const blank = { voiceConfig: { openai: { model: ' ' } } }
    expect(settingsAction({ type: 'prefs.set', ...blank })).toBe(true)
    expect(applyPreferencesPatch({}, blank, '')).toMatchObject({ ok: false, reason: expect.stringContaining('voice.openai.model') })
    for (const voice of [{ backend: 'other' }, { backend: 'openai' }, { backend: 'openai', openai: { model: 'test' } }]) {
      expect(() => parsePreferences({ voice }, '')).toThrow(ConfigError)
    }
    expect(settingsAction({ type: 'prefs.set', voiceConfig: { backend: 'openai', openai: { apiKey: null } } })).toBe(true)
  })

  test('转写地址归一化、清除与凭据来源一致，切回默认值移除空段', () => {
    const env = { MAGIC_VOICE_API_KEY: 'env-key' }
    const openai = { baseURL: 'https://example.com/v1/', apiKey: 'file-key', model: ' asr ', language: 'zh', timeoutMs: 300000 }
    const raw = { voice: { backend: 'openai', openai } }
    const same = applyPreferencesPatch(raw, { voiceConfig: { backend: 'system', openai: {
      baseURL: 'https://example.com/v1', timeoutMs: null, language: '',
    } } }, '')
    if (!same.ok) throw new Error(same.reason)
    expect(same.raw.voice).toEqual({ backend: 'system', openai: { baseURL: 'https://example.com/v1', model: 'asr', apiKey: 'file-key' } })
    expect(resolveVoiceApiKey(same.preferences.voice?.openai, env)).toBe('file-key')
    const replaced = applyPreferencesPatch(raw, { voiceConfig: { openai: { baseURL: 'https://new.test', apiKey: 'new-key' } } }, '')
    expect(replaced).toMatchObject({ ok: true, preferences: { voice: { openai: { apiKey: 'new-key' } } } })
    const cleared = applyPreferencesPatch(same.raw, { voiceConfig: { openai: { baseURL: null, model: null } } }, '')
    expect(cleared).toMatchObject({ ok: true, raw: {} })
    if (!cleared.ok) throw new Error(cleared.reason)
    expect(cleared.raw).not.toHaveProperty('voice')
    expect(cleared.note).toContain('已清除旧 API Key')
    expect(resolveVoiceApiKey(undefined, env)).toBe('env-key')
    expect(sanitizePreferences({ voice: { backend: 'system' } }, env).voice?.openai).toEqual({ keyConfigured: true, keySource: 'env' })
    expect(resolveVoiceApiKey(undefined, {})).toBeUndefined()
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
