import { describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PREFERENCES_FILE_NAME, type SettingsAction, type SettingsSnapshot, type UserPreferences } from '@magic/protocol'
import { acquirePreferencesLock, createPreferencesStore } from '@magic/tui'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const COMPILE_INPUTS = [
  'SettingsWire',
  'SettingsFile',
  'SettingsValidation',
  'SettingsModels',
  'NativeSettings',
  'NativeWire',
  'Diagnostics',
  'PrivateFiles',
  'ObserverConnection',
].map((name) => `apps/macos/MagicCode/Runtime/${name}.swift`)

let compiledHarness: Promise<{ readonly binary: string; readonly metadata: string }> | undefined

async function ensureSwiftHarness() {
  return (compiledHarness ??= (async () => {
    const hash = createHash('sha256')
    for (const file of [...COMPILE_INPUTS, 'apps/macos/MagicCodeTests/SettingsHarness.swift']) {
      hash.update(readFileSync(join(REPO_ROOT, file)))
    }
    const binary = join(tmpdir(), `magic-settings-test-${hash.digest('hex').slice(0, 16)}`)
    const metaDir = mkdtempSync(join(tmpdir(), 'magic-prefs-interop-meta-'))
    process.on('exit', () => rmSync(metaDir, { recursive: true, force: true }))
    const metadata = join(metaDir, 'settings-data.json')
    writeFileSync(metadata, JSON.stringify({ vendors: [], preview: { separator: ' · ', cells: [], segments: [], colors: [], reducedColors: [] } }))
    if (!existsSync(binary)) {
      const files = COMPILE_INPUTS.map((name) => join(REPO_ROOT, name))
      const incoming = `${binary}.tmp-${process.pid}-${randomUUID()}`
      const build = Bun.spawn(
        ['/usr/bin/xcrun', 'swiftc', '-parse-as-library', ...files, join(REPO_ROOT, 'apps/macos/MagicCodeTests/SettingsHarness.swift'), '-o', incoming],
        {
          env: { ...process.env, DEVELOPER_DIR: process.env['DEVELOPER_DIR'] ?? '/Applications/Xcode.app/Contents/Developer' },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [code, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()])
      if (code !== 0) {
        try { rmSync(incoming, { force: true }) } catch {}
        throw new Error(`Swift SettingsHarness 编译失败：${stderr}`)
      }
      renameSync(incoming, binary)
    }
    return { binary, metadata }
  })())
}

async function runSwiftPrefs(input: {
  readonly home: string
  readonly base: string
  readonly configPath: string
  readonly stamp?: string | null
  readonly action?: SettingsAction
}): Promise<{ readonly saved: boolean; readonly snapshot?: SettingsSnapshot; readonly error?: string }> {
  const { binary, metadata } = await ensureSwiftHarness()
  const proc = Bun.spawn([binary, metadata], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  proc.stdin.write(JSON.stringify({ request: crypto.randomUUID(), ...input }))
  proc.stdin.end()
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (code !== 0) throw new Error(`Swift SettingsHarness 失败：${stderr || stdout}`)
  return JSON.parse(stdout) as { saved: boolean; snapshot?: SettingsSnapshot; error?: string }
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error(`等待超时：${label}`)
}

describe.skipIf(process.platform !== 'darwin')('Swift NativeSettings ↔ TS PreferencesStore 跨端互通', () => {
  test('macOS SettingsFile 原子写入实时触发 TUI watch 且与 TS 共用 Darwin O_EXLOCK 互斥锁', async () => {
    const home = mkdtempSync(join(tmpdir(), 'magic-prefs-interop-'))
    const base = join(home, '.magic')
    const configPath = join(base, 'config.json')
    const prefsPath = join(base, PREFERENCES_FILE_NAME)
    mkdirSync(base, { recursive: true })
    writeFileSync(configPath, '{}')

    const store = createPreferencesStore({ magicBase: base, watchDebounceMs: 15 })
    const watched: UserPreferences[] = []
    const unwatch = store.watch?.((prefs) => watched.push(prefs))

    try {
      const readRes = await runSwiftPrefs({ home, base, configPath })
      const prefsStamp = readRes.snapshot?.preferencesStamp ?? null

      // 1) Swift 保存后，TS PreferencesStore.watch() 实时收到变更
      const saved = await runSwiftPrefs({
        home,
        base,
        configPath,
        stamp: prefsStamp,
        action: {
          type: 'prefs.set',
          inputMode: 'insert',
          motionStyle: 'breathe',
          theme: { preset: 'warm-carbon', mode: 'light' },
          voice: true,
        },
      })
      expect(saved.saved).toBe(true)

      await waitUntil(() => watched.length >= 1, 'TUI watch 收到 Swift 原子保存')
      expect(watched.at(-1)).toEqual({
        inputMode: 'insert',
        motion: { style: 'breathe' },
        theme: { preset: 'warm-carbon', mode: 'light' },
        experimental: { voice: true },
      })

      // 2) TS 持有 O_EXLOCK 期间，Swift SettingsFile 互斥等待并在超时前拒绝写入
      const nextStamp = saved.snapshot?.preferencesStamp ?? null
      const lock = await acquirePreferencesLock(prefsPath)
      try {
        const blocked = await runSwiftPrefs({
          home,
          base,
          configPath,
          stamp: nextStamp,
          action: { type: 'prefs.set', motionStyle: 'off' },
        })
        expect(blocked.saved).toBe(false)
        expect(blocked.error).toContain('正在写入')
      } finally {
        lock.release()
      }

      // 释放锁后 Swift 写入成功，且 TUI watch 继续收到最新偏好
      const afterRelease = await runSwiftPrefs({
        home,
        base,
        configPath,
        stamp: nextStamp,
        action: { type: 'prefs.set', motionStyle: 'off' },
      })
      expect(afterRelease.saved).toBe(true)
      await waitUntil(() => watched.some((p) => p.motion?.style === 'off'), '释放锁后 Swift 写入触发 watch')
    } finally {
      unwatch?.()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  test('符号链接 preferences.json 经 Swift 原子保存后仍保留链接且触发 TUI watch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'magic-prefs-sym-interop-'))
    const base = join(home, '.magic')
    const externalDir = join(home, 'dotfiles')
    const configPath = join(base, 'config.json')
    const realPrefs = join(externalDir, 'preferences.json')
    const linkPrefs = join(base, PREFERENCES_FILE_NAME)
    mkdirSync(base, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(configPath, '{}')
    writeFileSync(realPrefs, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
    symlinkSync(realPrefs, linkPrefs)

    const store = createPreferencesStore({ magicBase: base, watchDebounceMs: 15 })
    const watched: UserPreferences[] = []
    const unwatch = store.watch?.((prefs) => watched.push(prefs))
    try {
      const readRes = await runSwiftPrefs({ home, base, configPath })
      const saved = await runSwiftPrefs({
        home,
        base,
        configPath,
        stamp: readRes.snapshot?.preferencesStamp ?? null,
        action: { type: 'prefs.set', inputMode: 'insert', motionStyle: 'breathe' },
      })
      expect(saved.saved).toBe(true)
      expect(lstatSync(linkPrefs).isSymbolicLink()).toBe(true)
      expect(JSON.parse(readFileSync(realPrefs, 'utf8'))).toEqual({
        inputMode: 'insert',
        motion: { style: 'breathe' },
      })
      await waitUntil(() => watched.some((p) => p.inputMode === 'insert' && p.motion?.style === 'breathe'), 'Swift 写符号链接目标触发 TUI watch')
    } finally {
      unwatch?.()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)
})
