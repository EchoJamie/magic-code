import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PREFERENCES_FILE_NAME } from '@magic/protocol'
import { acquirePreferencesLock, createPreferencesStore, preferencesStamp } from '../src/preferences-store.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'magic-prefs-store-'))
  const base = join(root, '.magic')
  return {
    root,
    base,
    path: join(base, PREFERENCES_FILE_NAME),
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('createPreferencesStore 层 1 读写与原子保存', () => {
  test('文件缺失返回空默认对象与 null 指纹', () => {
    const g = setup()
    try {
      const store = createPreferencesStore({ magicBase: g.base })
      expect(store.read()).toEqual({ ok: true, path: g.path, preferences: {}, stamp: null })
      expect(preferencesStamp(g.path)).toBeNull()
    } finally {
      g.close()
    }
  })

  test('update 以 0o600 原子写盘、保留未知顶层键并清理回到默认值的已知字段', async () => {
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, JSON.stringify({ futureKey: { keep: 1 }, experimental: { other: true } }))
      const store = createPreferencesStore({ magicBase: g.base })

      const saved = await store.update({
        statusLine: { cells: ['workspace', 'model'], color: false },
        theme: { preset: 'warm-carbon', mode: 'dark' },
        motionStyle: 'dots',
        turnDuration: 'active',
        inputMode: 'insert',
        voice: true,
      })
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      expect(saved.stamp).toBeDefined()
      expect(saved.stamp).toBe(preferencesStamp(g.path) ?? undefined)
      expect(saved.note).toBe('已更新：状态行 · 主题 · 动效图标 · 本轮耗时 · 输入方式 · 语音输入')
      expect(statSync(g.path).mode & 0o777).toBe(0o600)

      const rawAfterSave = JSON.parse(readFileSync(g.path, 'utf8')) as Record<string, unknown>
      expect(rawAfterSave).toEqual({
        futureKey: { keep: 1 },
        statusLine: { cells: ['workspace', 'model'], color: false },
        theme: { preset: 'warm-carbon', mode: 'dark' },
        motion: { style: 'dots' },
        turnDuration: 'active',
        inputMode: 'insert',
        experimental: { other: true, voice: true },
      })

      const reset = await store.update({
        theme: { preset: 'crisp-obsidian', mode: 'auto' },
        motionStyle: 'starburst',
        turnDuration: 'elapsed',
        inputMode: 'queue',
        voice: false,
      })
      expect(reset.ok).toBe(true)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({
        futureKey: { keep: 1 },
        statusLine: { cells: ['workspace', 'model'], color: false },
        experimental: { other: true },
      })
    } finally {
      g.close()
    }
  })

  test('启用已保存的转写服务只需切换后端，换址清除文件密钥并在回执提示', async () => {
    const g = setup()
    try {
      const store = createPreferencesStore({ magicBase: g.base })
      const openai = { baseURL: 'https://asr.invalid/v1', model: 'asr', apiKey: 'test-voice-secret' }
      await store.update({ voiceConfig: { openai } })
      const switched = await store.update({ voice: true, voiceConfig: { backend: 'openai' } })
      expect(switched).toMatchObject({ ok: true, preferences: { voice: { backend: 'openai', openai } } })
      const changed = await store.update({ voiceConfig: { openai: { baseURL: 'http://localhost:8000/v1' } } })
      expect(changed.ok).toBe(true)
      expect(changed.note).toContain('已清除旧 API Key')
      expect(changed.note).not.toContain(openai.apiKey)
      expect(readFileSync(g.path, 'utf8')).not.toContain(openai.apiKey)
    } finally {
      g.close()
    }
  })

  test('并发快速 update 在进程内串行执行，不丢失任何字段', async () => {
    const g = setup()
    try {
      const store = createPreferencesStore({ magicBase: g.base })
      const results = await Promise.all([
        store.update({ motionStyle: 'dots' }),
        store.update({ theme: { preset: 'deep-ink' } }),
        store.update({ theme: { mode: 'light' } }),
        store.update({ turnDuration: 'active' }),
        store.update({ inputMode: 'insert' }),
        store.update({ voice: true }),
      ])
      expect(results.every((r) => r.ok)).toBe(true)
      const loaded = store.read()
      expect(loaded).toMatchObject({
        ok: true,
        preferences: {
          motion: { style: 'dots' },
          theme: { preset: 'deep-ink', mode: 'light' },
          turnDuration: 'active',
          inputMode: 'insert',
          experimental: { voice: true },
        },
      })
    } finally {
      g.close()
    }
  })

  test('坏 JSON 或非法字段读时显式返回错误，写时拒写且不覆盖原文件', async () => {
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, '{bad json')
      const store = createPreferencesStore({ magicBase: g.base })

      const badRead = store.read()
      expect(badRead.ok).toBe(false)
      if (!badRead.ok) expect(badRead.error).toContain('合法 JSON')

      const badUpdate = await store.update({ motionStyle: 'off' })
      expect(badUpdate.ok).toBe(false)
      if (!badUpdate.ok) expect(badUpdate.reason).toContain('合法 JSON')
      expect(readFileSync(g.path, 'utf8')).toBe('{bad json')

      writeFileSync(g.path, JSON.stringify({ motion: { style: 'invalid' } }))
      const badFieldRead = store.read()
      expect(badFieldRead.ok).toBe(false)
      if (!badFieldRead.ok) expect(badFieldRead.error).toContain('motion.style')

      const badFieldUpdate = await store.update({ theme: { mode: 'dark' } })
      expect(badFieldUpdate.ok).toBe(false)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ motion: { style: 'invalid' } })

      // 修改同一个已损坏字段也必须拒写，绝不能用补丁值静默覆盖原文件
      const sameFieldMotion = await store.update({ motionStyle: 'off' })
      expect(sameFieldMotion.ok).toBe(false)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ motion: { style: 'invalid' } })

      writeFileSync(g.path, JSON.stringify({ statusLine: 'corrupt' }))
      const sameFieldStatusLine = await store.update({ statusLine: { cells: ['session'] } })
      expect(sameFieldStatusLine.ok).toBe(false)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ statusLine: 'corrupt' })

      writeFileSync(g.path, JSON.stringify({ inputMode: 123 }))
      const sameFieldInputMode = await store.update({ inputMode: 'insert' })
      expect(sameFieldInputMode.ok).toBe(false)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ inputMode: 123 })
    } finally {
      g.close()
    }
  })

  test('符号链接 preferences.json 更新时保留链接并原子写入目标文件', async () => {
    const g = setup()
    try {
      const targetDir = join(g.root, 'dotfiles')
      const targetPath = join(targetDir, 'preferences.json')
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(targetPath, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      symlinkSync(targetPath, g.path)

      const store = createPreferencesStore({ magicBase: g.base })
      const updated = await store.update({ inputMode: 'insert', turnDuration: 'active' })
      expect(updated.ok).toBe(true)
      expect(lstatSync(g.path).isSymbolicLink()).toBe(true)
      expect(JSON.parse(readFileSync(targetPath, 'utf8'))).toEqual({
        motion: { style: 'dots' },
        inputMode: 'insert',
        turnDuration: 'active',
      })
      expect(statSync(targetPath).mode & 0o777).toBe(0o600)
    } finally {
      g.close()
    }
  })

  test('写入失败返回可排查错误且不改写现有文件权限内容，非法补丁不建悬空目录', async () => {
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      const store = createPreferencesStore({ magicBase: g.base })

      const invalidPatch = await store.update({ motionStyle: 'bogus' as never })
      expect(invalidPatch.ok).toBe(false)
      if (!invalidPatch.ok) {
        expect(invalidPatch.preferences).toEqual({ motion: { style: 'dots' } })
        expect(invalidPatch.note).toContain('没改成')
      }
      expect(statSync(g.path).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ motion: { style: 'dots' } })

      // 非法补丁在加锁前即拒绝，不得替悬空符号链接创建目标父目录
      const gDangling = setup()
      try {
        const missingTargetDir = join(gDangling.root, 'missing-target-dir')
        const missingTarget = join(missingTargetDir, 'preferences.json')
        mkdirSync(gDangling.base, { recursive: true })
        symlinkSync(missingTarget, gDangling.path)
        const danglingStore = createPreferencesStore({ magicBase: gDangling.base })
        const rejected = await danglingStore.update({ inputMode: 'bogus' as never })
        expect(rejected.ok).toBe(false)
        expect(existsSync(missingTargetDir)).toBe(false)
      } finally {
        gDangling.close()
      }

      // 真实写盘失败（只读目录）返回错误且保留原文件内容与 0o600 权限
      if (process.getuid?.() !== 0) {
        chmodSync(g.base, 0o500)
        try {
          const writeFailed = await store.update({ inputMode: 'insert' })
          expect(writeFailed.ok).toBe(false)
          if (!writeFailed.ok) expect(writeFailed.note).toContain('没改成')
        } finally {
          chmodSync(g.base, 0o700)
        }
        expect(statSync(g.path).mode & 0o777).toBe(0o600)
        expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({ motion: { style: 'dots' } })
      }
    } finally {
      g.close()
    }
  })

  test('经符号链接父目录的悬空相对符号链接按 POSIX 逐段解析并写入正确目标', async () => {
    const g = setup()
    try {
      const realParent = join(g.root, 'real', 'a', 'b')
      const linkBase = join(g.root, 'link-base')
      const expectedTarget = join(g.root, 'real', 'a', 'other', 'missing.json')
      mkdirSync(realParent, { recursive: true })
      symlinkSync(realParent, linkBase, 'dir')
      symlinkSync('../other/missing.json', join(linkBase, PREFERENCES_FILE_NAME))

      const store = createPreferencesStore({ magicBase: linkBase })
      const updated = await store.update({ inputMode: 'insert' })
      expect(updated.ok).toBe(true)
      expect(lstatSync(join(linkBase, PREFERENCES_FILE_NAME)).isSymbolicLink()).toBe(true)
      expect(realpathSync(expectedTarget)).toBe(join(realpathSync(g.root), 'real', 'a', 'other', 'missing.json'))
      expect(JSON.parse(readFileSync(expectedTarget, 'utf8'))).toEqual({ inputMode: 'insert' })
    } finally {
      g.close()
    }
  })

  test('只读目录下的损坏偏好文件在加锁前即返回损坏错误，而非锁权限错误', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, '{bad json', { mode: 0o600 })
      const store = createPreferencesStore({ magicBase: g.base })
      chmodSync(g.base, 0o500)
      try {
        const res = await store.update({ inputMode: 'insert' })
        expect(res.ok).toBe(false)
        if (!res.ok) {
          expect(res.reason).toContain('JSON')
        }
      } finally {
        chmodSync(g.base, 0o700)
      }
      expect(readFileSync(g.path, 'utf8')).toBe('{bad json')
    } finally {
      g.close()
    }
  })

  test('大小写不敏感文件系统上缺失文件经不同大小写父目录路径仍归一化为真实目录大小写', async () => {
    const g = setup()
    try {
      const mixedDir = join(g.root, 'MixedCaseDir')
      mkdirSync(mixedDir, { recursive: true })
      const lowerDir = join(g.root, 'mixedcasedir')
      if (!existsSync(lowerDir)) return
      const realDir = realpathSync(mixedDir)
      const store = createPreferencesStore({ magicBase: lowerDir })
      const res = await store.update({ inputMode: 'insert' })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.stamp?.startsWith(`${realDir}/${PREFERENCES_FILE_NAME}:`)).toBe(true)
      }
    } finally {
      g.close()
    }
  })

  test('符号链接环在 update 中显式报 ELOOP，在 watch 中不崩溃退出', async () => {
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      const linkA = join(g.base, PREFERENCES_FILE_NAME)
      const linkB = join(g.base, 'loop-b.json')
      symlinkSync(linkB, linkA)
      symlinkSync(linkA, linkB)
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 40 })
      const res = await store.update({ inputMode: 'insert' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toMatch(/ELOOP|循环|层数|too many levels/i)
      }
      const stop = store.watch?.(() => {}, () => {})
      stop?.()
    } finally {
      g.close()
    }
  })

  test('缺失目录或普通文件后接 `..` 的路径被拒绝且不误改同名目标文件', async () => {
    const g = setup()
    try {
      mkdirSync(g.base, { recursive: true })
      const target = join(g.base, 'target.json')
      const regFile = join(g.base, 'not-a-dir')
      writeFileSync(target, JSON.stringify({ inputMode: 'queue' }), { mode: 0o600 })
      writeFileSync(regFile, 'plain', { mode: 0o600 })

      symlinkSync(`${g.base}/missing-dir/../target.json`, g.path)
      const store = createPreferencesStore({ magicBase: g.base })
      const missingParent = await store.update({ inputMode: 'insert' })
      expect(missingParent.ok).toBe(false)
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ inputMode: 'queue' })

      rmSync(g.path)
      symlinkSync(`${regFile}/../target.json`, g.path)
      const nonDirParent = await store.update({ inputMode: 'insert' })
      expect(nonDirParent.ok).toBe(false)
      if (!nonDirParent.ok) {
        expect(nonDirParent.reason).toMatch(/ENOTDIR|不是目录/)
      }
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ inputMode: 'queue' })
    } finally {
      g.close()
    }
  })

  test('不可遍历目录保留 EACCES 而非伪装 ENOENT，普通文件带尾斜杠显式报 ENOTDIR', async () => {
    const g = setup()
    const noExecDir = join(g.root, 'no-exec')
    const regFile = join(g.root, 'plain-file')
    const target = join(g.root, 'target.json')
    try {
      mkdirSync(noExecDir, { recursive: true })
      writeFileSync(regFile, 'plain', { mode: 0o600 })
      writeFileSync(target, JSON.stringify({ inputMode: 'queue' }), { mode: 0o600 })

      let trailingErr: unknown
      try {
        await acquirePreferencesLock(`${regFile}/`)
      } catch (error) {
        trailingErr = error
      }
      expect((trailingErr as NodeJS.ErrnoException | undefined)?.code).toBe('ENOTDIR')

      if (process.getuid?.() !== 0) {
        chmodSync(noExecDir, 0o000)
        let accessErr: unknown
        try {
          await acquirePreferencesLock(`${noExecDir}/link/../target.json`)
        } catch (error) {
          accessErr = error
        }
        expect((accessErr as NodeJS.ErrnoException | undefined)?.code).toBe('EACCES')
        expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ inputMode: 'queue' })
      }
    } finally {
      try { chmodSync(noExecDir, 0o700) } catch {}
      g.close()
    }
  })
})
