import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConfigError,
  configStamp,
  editPreferencesFile,
  loadPreferences,
  parsePreferences,
  setPreferences,
  stateRevisionPathOf,
} from '../../src/state/index.ts'

const scraps: string[] = []
afterEach(() => {
  for (const dir of scraps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ground() {
  const root = mkdtempSync(join(tmpdir(), 'magic-prefs-'))
  scraps.push(root)
  const base = join(root, '.magic')
  mkdirSync(base, { recursive: true })
  return {
    magic: { home: root, base },
    path: join(base, 'preferences.json'),
    configPath: join(base, 'config.json'),
  }
}

describe('preferences.json 读写与原子保存', () => {
  test('缺失时返回空默认对象，未知顶层键保留，坏字段类型显式报错', () => {
    const g = ground()
    const missing = loadPreferences({ magic: g.magic })
    expect(missing.path).toBe(g.path)
    expect(missing.stamp).toBeNull()
    expect(missing.preferences).toEqual({})

    writeFileSync(g.path, JSON.stringify({
      future: { kept: true },
      statusLine: { cells: ['session', 'branch'], color: false },
      theme: { preset: 'warm-carbon', mode: 'dark' },
      motion: { style: 'dots' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true },
    }))
    const loaded = loadPreferences({ magic: g.magic })
    expect(loaded.preferences).toEqual({
      statusLine: { cells: ['session', 'branch'], color: false },
      theme: { preset: 'warm-carbon', mode: 'dark' },
      motion: { style: 'dots' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true },
    })

    expect(() => parsePreferences([], g.path)).toThrow(ConfigError)
    expect(() => parsePreferences({ motion: { style: 'bogus' } }, g.path)).toThrow('motion.style')
    expect(() => parsePreferences({ statusLine: { cells: ['bad'] } }, g.path)).toThrow('statusLine.cells')
    expect(() => parsePreferences({ statusLine: { cells: [], color: 'false' } }, g.path)).toThrow('statusLine.color')
    expect(() => parsePreferences({ theme: { preset: 'unknown' } }, g.path)).toThrow('theme.preset')
    expect(() => parsePreferences({ theme: { mode: 'sepia' } }, g.path)).toThrow('theme.mode')
    expect(() => parsePreferences({ turnDuration: 'slow' }, g.path)).toThrow('turnDuration')
    expect(() => parsePreferences({ inputMode: 'fast' }, g.path)).toThrow('inputMode')
    expect(() => parsePreferences({ experimental: { voice: 'yes' } }, g.path)).toThrow('experimental.voice')
  })

  test('0o600 原子写入，expectedStamp 冲突拒绝，损坏 JSON 或非对象根拒绝覆盖', async () => {
    const g = ground()
    const first = await setPreferences({
      path: g.path,
      expectedStamp: null,
      request: {
        statusLine: { cells: ['workspace', 'model'], color: false },
        motionStyle: 'off',
        turnDuration: 'active',
        inputMode: 'insert',
        theme: { preset: 'deep-ink', mode: 'dark' },
        voice: true,
      },
    })
    expect(first).toEqual({ ok: true })
    expect(statSync(g.path).mode & 0o777).toBe(0o600)

    const stamp = configStamp(g.path)
    expect(stamp).not.toBeNull()

    const conflict = await setPreferences({
      path: g.path,
      expectedStamp: null,
      request: { motionStyle: 'dots' },
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.reason).toContain('修改')

    // 恢复默认键时会剔除默认值并清理空段
    const reset = await setPreferences({
      path: g.path,
      expectedStamp: stamp,
      request: {
        motionStyle: 'starburst',
        turnDuration: 'elapsed',
        inputMode: 'queue',
        theme: { preset: 'crisp-obsidian', mode: 'auto' },
        voice: false,
      },
    })
    expect(reset).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({
      statusLine: { cells: ['workspace', 'model'], color: false },
    })

    // 损坏 JSON 与非对象根拒绝写入，原文件一字不动
    const broken = '{ broken-json'
    writeFileSync(g.path, broken)
    expect(() => loadPreferences({ magic: g.magic })).toThrow('合法 JSON')
    const brokenOutcome = await setPreferences({
      path: g.path,
      expectedStamp: configStamp(g.path),
      request: { motionStyle: 'dots' },
    })
    expect(brokenOutcome.ok).toBe(false)
    expect(readFileSync(g.path, 'utf8')).toBe(broken)

    writeFileSync(g.path, '[]')
    const arrayOutcome = await editPreferencesFile({
      path: g.path,
      expectedStamp: configStamp(g.path),
      update: raw => ({ ok: true, raw }),
    })
    expect(arrayOutcome.ok).toBe(false)
    expect(readFileSync(g.path, 'utf8')).toBe('[]')
  })

  test('editPreferencesFile 与 setPreferences 绝不创建或改写 state-revision.json', async () => {
    const g = ground()
    const revPath = stateRevisionPathOf(g.configPath)
    expect(existsSync(revPath)).toBe(false)
    expect(existsSync(stateRevisionPathOf(g.path))).toBe(false)

    await setPreferences({ path: g.path, expectedStamp: null, request: { motionStyle: 'dots' } })
    expect(existsSync(revPath)).toBe(false)
    expect(existsSync(stateRevisionPathOf(g.path))).toBe(false)

    const sentinelRevision = JSON.stringify({ revision: 7, lastKnownGood: 'sha256-sentinel', updatedAt: 12345 })
    writeFileSync(revPath, sentinelRevision)
    const outcome = await editPreferencesFile({
      path: g.path,
      expectedStamp: configStamp(g.path),
      update: raw => ({ ok: true, raw: { ...raw, turnDuration: 'active' } }),
    })
    expect(outcome).toEqual({ ok: true })
    expect(readFileSync(revPath, 'utf8')).toBe(sentinelRevision)
  })

  test('部分更新 theme（仅改 preset 或仅改 mode）保留另一字段不互删，单项回默认保留另一项', async () => {
    const g = ground()
    expect(await setPreferences({ path: g.path, expectedStamp: null, request: { theme: { preset: 'warm-carbon' } } })).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ theme: { preset: 'warm-carbon' } })

    expect(await setPreferences({ path: g.path, expectedStamp: configStamp(g.path), request: { theme: { mode: 'light' } } })).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ theme: { preset: 'warm-carbon', mode: 'light' } })

    expect(await setPreferences({ path: g.path, expectedStamp: configStamp(g.path), request: { theme: { preset: 'crisp-obsidian' } } })).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ theme: { mode: 'light' } })

    expect(await setPreferences({ path: g.path, expectedStamp: configStamp(g.path), request: { theme: { mode: 'auto' } } })).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({})
  })
})
