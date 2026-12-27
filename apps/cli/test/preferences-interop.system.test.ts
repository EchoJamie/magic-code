import { describe, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PREFERENCES_FILE_NAME, type SettingsAction, type CompanionResult, type CompanionSettings, type UserPreferences } from '@magic/protocol'
import { acquirePreferencesLock, createPreferencesStore } from '@magic/tui'

async function runPrefs({ home, stamp, action }: {
  home: string
  stamp?: string | null
  action?: SettingsAction
}): Promise<CompanionResult> {
  const request = crypto.randomUUID()
  const message: CompanionSettings = action
    ? { t: 'companion.settings.apply', request, stamp: stamp ?? null, action }
    : { t: 'companion.settings.read', request }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../engine/src/engine.ts'), 'settings', '--home', home, '--preferences', '--stdin'], {
    env: { HOME: home, PATH: process.env.PATH },
    stdin: new Blob([JSON.stringify(message)]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (!stdout) throw new Error(stderr)
  const result = JSON.parse(stdout) as CompanionResult
  expect(code).toBe(result.error ? 1 : 0)
  expect(result).toMatchObject({ t: 'companion.result', request })
  expect(result.snapshot).toBeUndefined()
  return result
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error(`等待超时：${label}`)
}

describe('magic-engine settings --preferences 与 TUI 偏好互通', () => {
  test('短进程原子写入触发 TUI watch，遵守同一把文件锁', async () => {
    const home = mkdtempSync(join(tmpdir(), 'magic-prefs-interop-'))
    const base = join(home, '.magic')
    const prefsPath = join(base, PREFERENCES_FILE_NAME)
    mkdirSync(base, { recursive: true })

    const store = createPreferencesStore({ magicBase: base, watchDebounceMs: 15 })
    const watched: UserPreferences[] = []
    const unwatch = store.watch?.((prefs) => watched.push(prefs))

    try {
      const readRes = await runPrefs({ home })
      const prefsStamp = readRes.preferencesStamp ?? null

      const saved = await runPrefs({
        home,
        stamp: prefsStamp,
        action: {
          type: 'prefs.set',
          inputMode: 'insert',
          motionStyle: 'breathe',
          theme: { preset: 'warm-carbon', mode: 'light' },
          voice: true,
        },
      })
      expect(saved.error).toBeUndefined()

      await waitUntil(() => watched.length >= 1, 'TUI watch 收到短进程原子保存')
      expect(watched.at(-1)).toEqual({
        inputMode: 'insert',
        motion: { style: 'breathe' },
        theme: { preset: 'warm-carbon', mode: 'light' },
        experimental: { voice: true },
      })

      const nextStamp = saved.preferencesStamp ?? null
      const lock = await acquirePreferencesLock(prefsPath)
      try {
        const blocked = await runPrefs({
          home,
          stamp: nextStamp,
          action: { type: 'prefs.set', motionStyle: 'off' },
        })
        expect(blocked.error).toContain('正在写入')
      } finally {
        lock.release()
      }

      const afterRelease = await runPrefs({
        home,
        stamp: nextStamp,
        action: { type: 'prefs.set', motionStyle: 'off' },
      })
      expect(afterRelease.error).toBeUndefined()
      await waitUntil(() => watched.some((p) => p.motion?.style === 'off'), '释放锁后短进程写入触发 watch')
    } finally {
      unwatch?.()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  test('符号链接 preferences.json 经短进程原子保存后仍保留链接且触发 TUI watch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'magic-prefs-sym-interop-'))
    const base = join(home, '.magic')
    const externalDir = join(home, 'dotfiles')
    const realPrefs = join(externalDir, 'preferences.json')
    const linkPrefs = join(base, PREFERENCES_FILE_NAME)
    mkdirSync(base, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(realPrefs, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
    symlinkSync(realPrefs, linkPrefs)

    const store = createPreferencesStore({ magicBase: base, watchDebounceMs: 15 })
    const watched: UserPreferences[] = []
    const unwatch = store.watch?.((prefs) => watched.push(prefs))
    try {
      const readRes = await runPrefs({ home })
      const saved = await runPrefs({
        home,
        stamp: readRes.preferencesStamp ?? null,
        action: { type: 'prefs.set', inputMode: 'insert', motionStyle: 'breathe' },
      })
      expect(saved.error).toBeUndefined()
      expect(lstatSync(linkPrefs).isSymbolicLink()).toBe(true)
      expect(JSON.parse(readFileSync(realPrefs, 'utf8'))).toEqual({
        inputMode: 'insert',
        motion: { style: 'breathe' },
      })
      await waitUntil(() => watched.some((p) => p.inputMode === 'insert' && p.motion?.style === 'breathe'), '短进程写符号链接目标触发 TUI watch')
    } finally {
      unwatch?.()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)
})
