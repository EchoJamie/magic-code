import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PREFERENCES_FILE_NAME, type UserPreferences } from '@magic/protocol'
import { acquirePreferencesLock, createPreferencesStore } from '../src/preferences-store.ts'

async function waitUntil(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error(`等待超时：${label}`)
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'magic-prefs-watch-'))
  const base = join(root, '.magic')
  return {
    root,
    base,
    path: join(base, PREFERENCES_FILE_NAME),
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('preferences.json 热监听与跨进程锁', () => {
  test('多窗口热同步：A 写入后抑制自身回声，B 自动感知全部字段变化，目录初始不存在亦可监听', async () => {
    const g = setup()
    const storeA = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15 })
    const storeB = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15 })
    const seenA: UserPreferences[] = []
    const seenB: UserPreferences[] = []
    const errorsB: string[] = []

    const stopA = storeA.watch?.((prefs) => seenA.push(prefs))
    const stopB = storeB.watch?.(
      (prefs) => seenB.push(prefs),
      (err) => errorsB.push(err),
    )

    try {
      const updated = await storeA.update({
        statusLine: { cells: ['model', 'workspace'], color: false },
        theme: { preset: 'warm-carbon', mode: 'light' },
        motionStyle: 'breathe',
        turnDuration: 'active',
        inputMode: 'insert',
        voice: true,
      })
      expect(updated.ok).toBe(true)

      await waitUntil(() => seenB.length >= 1, 'storeB 收到 storeA 的偏好变更')
      expect(seenB.at(-1)).toEqual({
        statusLine: { cells: ['model', 'workspace'], color: false },
        theme: { preset: 'warm-carbon', mode: 'light' },
        motion: { style: 'breathe' },
        turnDuration: 'active',
        inputMode: 'insert',
        experimental: { voice: true },
      })

      // 等待超过防抖窗口，验证 storeA 不会收到自身写入回声
      await Bun.sleep(80)
      expect(seenA).toEqual([])

      // 模拟外部原子替换（如 macOS SettingsFile.swift）
      const temp = `${g.path}.external-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'queue', motion: { style: 'off' } }), { mode: 0o600 })
      renameSync(temp, g.path)
      await waitUntil(() => seenB.some((p) => p.motion?.style === 'off'), 'storeB 感知外部原子替换')

      // 损坏触发 onError，修复后再次触发 onChange
      writeFileSync(g.path, '{corrupt')
      await waitUntil(() => errorsB.length >= 1, 'storeB 收到坏 JSON 错误')
      expect(errorsB.at(-1)).toContain('合法 JSON')

      writeFileSync(g.path, JSON.stringify({ theme: { preset: 'deep-ink' } }))
      await waitUntil(() => seenB.some((p) => p.theme?.preset === 'deep-ink'), 'storeB 恢复热同步')

      // 删除文件后重置为空默认
      rmSync(g.path)
      await waitUntil(() => seenB.length >= 4 && Object.keys(seenB.at(-1)!).length === 0, 'storeB 感知删除')
    } finally {
      stopA?.()
      stopB?.()
      g.close()
    }
  })

  test('跨进程锁互斥：持锁期间另一进程等待并在释放后完成增量写入不丢键', async () => {
    const g = setup()
    const entry = resolve(import.meta.dir, '../src/preferences-store.ts')
    let lock: Awaited<ReturnType<typeof acquirePreferencesLock>> | undefined
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      const store = createPreferencesStore({ magicBase: g.base })
      await store.update({ motionStyle: 'dots' })

      lock = await acquirePreferencesLock(g.path)
      const readyMarker = join(g.root, 'child-ready')
      let childFinished = false
      child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs';
           import { createPreferencesStore } from ${JSON.stringify(entry)};
           const store = createPreferencesStore({ magicBase: ${JSON.stringify(g.base)} });
           writeFileSync(${JSON.stringify(readyMarker)}, 'ready');
           const res = await store.update({ inputMode: 'insert' });
           if (!res.ok) throw new Error(res.reason);`,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      const exited = child.exited.then((code) => {
        childFinished = true
        return code
      })

      await waitUntil(() => existsSync(readyMarker), '子进程就绪准备争锁')
      await Bun.sleep(100)
      expect(childFinished).toBe(false)

      lock.release()
      lock = undefined
      expect(await exited).toBe(0)
      child = undefined
      expect(JSON.parse(readFileSync(g.path, 'utf8'))).toEqual({
        motion: { style: 'dots' },
        inputMode: 'insert',
      })
    } finally {
      lock?.release()
      if (child !== undefined) {
        try { child.kill() } catch {}
        try { await child.exited } catch {}
      }
      g.close()
    }
  })

  test('同一 store 多订阅者互不饿死，read→watch 间隙外部写入可补发，符号链接跨目录目标变化可感知', async () => {
    const g = setup()
    try {
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15 })
      const sub1: UserPreferences[] = []
      const sub2: UserPreferences[] = []

      const stop1 = store.watch?.((prefs) => sub1.push(prefs))
      const stop2 = store.watch?.((prefs) => sub2.push(prefs))
      try {
        mkdirSync(g.base, { recursive: true })
        const temp = `${g.path}.multi-tmp`
        writeFileSync(temp, JSON.stringify({ inputMode: 'insert' }), { mode: 0o600 })
        renameSync(temp, g.path)

        await waitUntil(() => sub1.length >= 1 && sub2.length >= 1, '两个订阅者均收到变更')
        expect(sub1.at(-1)).toEqual({ inputMode: 'insert' })
        expect(sub2.at(-1)).toEqual({ inputMode: 'insert' })
      } finally {
        stop1?.()
        stop2?.()
      }

      // read() 与 watch() 之间的外部写入立即补发
      const catchupStore = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15 })
      expect(catchupStore.read().ok).toBe(true)
      writeFileSync(g.path, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      const caughtUp: UserPreferences[] = []
      const stopCatchup = catchupStore.watch?.((prefs) => caughtUp.push(prefs))
      try {
        await waitUntil(() => caughtUp.some((p) => p.turnDuration === 'active'), 'read→watch 间隙写入补发')
      } finally {
        stopCatchup?.()
      }

      // 符号链接指向外部目录文件时，外部原子替换目标文件仍触发 watch
      const gSym = setup()
      let stopSym: (() => void) | undefined
      try {
        const externalDir = join(gSym.root, 'external')
        const realPath = join(externalDir, 'preferences.json')
        mkdirSync(gSym.base, { recursive: true })
        mkdirSync(externalDir, { recursive: true })
        writeFileSync(realPath, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
        symlinkSync(realPath, gSym.path)
        const symStore = createPreferencesStore({ magicBase: gSym.base, watchDebounceMs: 15 })
        const symSeen: UserPreferences[] = []
        stopSym = symStore.watch?.((prefs) => symSeen.push(prefs))
        const symTemp = `${realPath}.ext-tmp`
        writeFileSync(symTemp, JSON.stringify({ motion: { style: 'breathe' }, inputMode: 'insert' }), { mode: 0o600 })
        renameSync(symTemp, realPath)
        await waitUntil(() => symSeen.some((p) => p.motion?.style === 'breathe' && p.inputMode === 'insert'), '跨目录符号链接目标原子替换触发 watch')
      } finally {
        stopSym?.()
        gSym.close()
      }
    } finally {
      g.close()
    }
  })

  test('悬空符号链接目标目录事后创建可自动挂接监听，且单个订阅者抛错不阻断其余订阅者', async () => {
    const g = setup()
    const targetDir = join(g.root, 'late-dir')
    const targetFile = join(targetDir, 'preferences.json')
    mkdirSync(g.base, { recursive: true })
    symlinkSync(targetFile, g.path)

    const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15 })
    const seen: UserPreferences[] = []
    const stopThrowing = store.watch?.(() => {
      throw new Error('subscriber-boom')
    })
    const stopHealthy = store.watch?.((prefs) => seen.push(prefs))
    try {
      mkdirSync(targetDir, { recursive: true })
      const temp = `${targetFile}.tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', motion: { style: 'dots' } }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.motion?.style === 'dots'), '悬空符号链接目标目录建立后健康订阅者收到通知')
    } finally {
      stopThrowing?.()
      stopHealthy?.()
      g.close()
    }
  })

  test('第二个订阅者在目录异常时挂接失败不影响第一个订阅者后续恢复接收变更', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    mkdirSync(g.base, { recursive: true })
    const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 40 })
    const sub1: UserPreferences[] = []
    const sub1Errors: string[] = []
    const sub2Errors: string[] = []
    const stop1 = store.watch?.(
      (prefs) => sub1.push(prefs),
      (err) => sub1Errors.push(err),
    )
    try {
      // 以 0o000 的新目录替换原目录（移走旧目录避免 inode 复用），事件驱动等待旧 watcher 清理并报告监听错误
      renameSync(g.base, `${g.base}.old`)
      mkdirSync(g.base, { mode: 0o000 })
      await waitUntil(() => sub1Errors.length >= 1, '旧 watcher 已清理且目录监听进入异常退避')
      const stop2 = store.watch?.(() => {}, (err) => sub2Errors.push(err))
      expect(sub2Errors.length).toBeGreaterThanOrEqual(1)
      stop2?.()

      chmodSync(g.base, 0o700)
      const temp = `${g.path}.recover-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp, g.path)
      await waitUntil(() => sub1.some((p) => p.inputMode === 'insert' && p.turnDuration === 'active'), '首个订阅者仍保留轮询并恢复接收变更')
    } finally {
      try { chmodSync(g.base, 0o700) } catch {}
      stop1?.()
      g.close()
    }
  })

  test('未送达的外部写入被同 store update() 合并后仍推送给 watch() 订阅者，纯自身写入仍抑制回声', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 300, watchPollMs: 500 })
      const seen: UserPreferences[] = []
      stop = store.watch?.((prefs) => seen.push(prefs))

      // 外部写入 S2 后，趁防抖窗口未触发立即执行本地 update() 合并出 S3
      const temp = `${g.path}.ext-merge-tmp`
      writeFileSync(temp, JSON.stringify({ motion: { style: 'off' } }), { mode: 0o600 })
      renameSync(temp, g.path)
      const merged = await store.update({ inputMode: 'insert' })
      expect(merged.ok).toBe(true)

      await waitUntil(
        () => seen.some((p) => p.motion?.style === 'off' && p.inputMode === 'insert'),
        'watch() 收到包含未观测外部变更的合并快照',
      )
      const countAfterMerge = seen.length

      // 纯自身写入（中间无外部变更）不触发多余回声（同时覆盖防抖与安全轮询）
      const pureSelf = await store.update({ turnDuration: 'active' })
      expect(pureSelf.ok).toBe(true)
      await Bun.sleep(560)
      expect(seen.length).toBe(countAfterMerge)
    } finally {
      stop?.()
      g.close()
    }
  })

  test('符号链接 magicBase 重定向时即使关闭轮询也可通过 fs.watch 立即感知', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      const dirA = join(g.root, 'dir-a')
      const dirB = join(g.root, 'dir-b')
      const linkBase = join(g.root, 'link-magic')
      const linkNext = join(g.root, 'link-magic-next')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      writeFileSync(join(dirA, PREFERENCES_FILE_NAME), JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      writeFileSync(join(dirB, PREFERENCES_FILE_NAME), JSON.stringify({ motion: { style: 'breathe' } }), { mode: 0o600 })
      symlinkSync(dirA, linkBase, 'dir')

      const store = createPreferencesStore({ magicBase: linkBase, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      stop = store.watch?.((prefs) => seen.push(prefs))
      await Bun.sleep(100)

      symlinkSync(dirB, linkNext, 'dir')
      renameSync(linkNext, linkBase)
      await waitUntil(() => seen.some((p) => p.motion?.style === 'breathe'), '符号链接目录重定向触发 fs.watch')
    } finally {
      stop?.()
      g.close()
    }
  })

  test('悬空 magicBase 目录符号链接支持 watch() 建目录并感知后续写入', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      const missingTargetDir = join(g.root, 'dangling-target')
      const linkBase = join(g.root, 'dangling-magic')
      symlinkSync(missingTargetDir, linkBase, 'dir')

      const store = createPreferencesStore({ magicBase: linkBase, watchDebounceMs: 15, watchPollMs: 100 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      stop = store.watch?.(
        (prefs) => seen.push(prefs),
        (err) => errors.push(err),
      )
      expect(errors).toEqual([])
      expect(existsSync(missingTargetDir)).toBe(true)

      const targetFile = join(missingTargetDir, PREFERENCES_FILE_NAME)
      const temp = `${targetFile}.tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.turnDuration === 'active'), '悬空 magicBase 符号链接创建后感知写入')
    } finally {
      stop?.()
      g.close()
    }
  })

  test('watchPollMs 为 0 时目录监听暂态失败仍通过退避重试自动恢复', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const dirA = join(g.root, 'retry-a')
    const dirBad = join(g.root, 'retry-bad')
    const linkBase = join(g.root, 'retry-link')
    const linkNext = join(g.root, 'retry-link-next')
    let stop: (() => void) | undefined
    try {
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirBad, { mode: 0o000 })
      writeFileSync(join(dirA, PREFERENCES_FILE_NAME), JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      symlinkSync(dirA, linkBase, 'dir')

      const store = createPreferencesStore({ magicBase: linkBase, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      stop = store.watch?.(
        (prefs) => seen.push(prefs),
        (err) => errors.push(err),
      )
      await Bun.sleep(100)

      symlinkSync(dirBad, linkNext, 'dir')
      renameSync(linkNext, linkBase)
      await waitUntil(() => errors.length >= 1, '切换到不可监听目录后触发错误回调并进入退避重试')

      chmodSync(dirBad, 0o700)
      const targetFile = join(dirBad, PREFERENCES_FILE_NAME)
      const temp = `${targetFile}.tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', motion: { style: 'dots' } }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.motion?.style === 'dots'), '关闭轮询时退避重试仍自动恢复接收变更')
    } finally {
      try { chmodSync(dirBad, 0o700) } catch {}
      stop?.()
      g.close()
    }
  })

  test('大小写不敏感文件系统上目标文件叶名大小写不同仍通过 fs.watch 即时感知', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      const realTarget = join(g.root, 'Target.json')
      writeFileSync(realTarget, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      const lowerTarget = join(g.root, 'target.json')
      if (!existsSync(lowerTarget)) return
      symlinkSync(lowerTarget, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      stop = store.watch?.((prefs) => seen.push(prefs))
      await Bun.sleep(100)

      const temp = `${realTarget}.case-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', motion: { style: 'breathe' } }), { mode: 0o600 })
      renameSync(temp, realTarget)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.motion?.style === 'breathe'), '叶名大小写差异仍触发 fs.watch')
    } finally {
      stop?.()
      g.close()
    }
  })

  test('初始 watch() 遇到健康主目录但符号链接目标目录不可监听时（watchPollMs=0）仍上报错误并退避恢复', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const targetDir = join(g.root, 'unreadable-target')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { mode: 0o000 })
      symlinkSync(targetFile, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      stop = store.watch?.(
        (prefs) => seen.push(prefs),
        (err) => errors.push(err),
      )
      expect(errors.length).toBeGreaterThanOrEqual(1)

      chmodSync(targetDir, 0o700)
      const temp = `${targetFile}.init-recover-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.turnDuration === 'active'), '非主目录初始失败后退避重试自动恢复')
    } finally {
      try { chmodSync(targetDir, 0o700) } catch {}
      stop?.()
      g.close()
    }
  })

  test('自身写入后在防抖窗口内被外部立即删除时（null -> S1 -> null）仍向 watch 投递空默认', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 60, watchPollMs: 0 })
      const seen: Array<{ readonly prefs: UserPreferences; readonly stamp: string | null }> = []
      stop = store.watch?.((prefs, stamp) => seen.push({ prefs, stamp }))
      await Bun.sleep(100)

      const updated = await store.update({ inputMode: 'insert' })
      expect(updated.ok).toBe(true)
      unlinkSync(g.path)

      await waitUntil(() => seen.some((entry) => entry.stamp === null && Object.keys(entry.prefs).length === 0), '外部立即删除后投递空默认对象')
    } finally {
      stop?.()
      g.close()
    }
  })

  test('非主目录已处于失败态时新加入的第二个订阅者立即收到错误且不重复通知首个订阅者', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const targetDir = join(g.root, 'shared-unreadable-target')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    let stop1: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { mode: 0o000 })
      symlinkSync(targetFile, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 50, watchPollMs: 0 })
      const errors1: string[] = []
      const errors2: string[] = []
      stop1 = store.watch?.(() => {}, (err) => errors1.push(err))
      expect(errors1.length).toBe(1)

      stop2 = store.watch?.(() => {}, (err) => errors2.push(err))
      expect(errors2.length).toBe(1)
      expect(errors2[0]).toBe(errors1[0])
      expect(errors1.length).toBe(1)
    } finally {
      try { chmodSync(targetDir, 0o700) } catch {}
      stop2?.()
      stop1?.()
      g.close()
    }
  })

  test('onError 中重入调用 stop() 时立即终止 syncWatchers 且不泄漏 watcher 或跳过后续目录重建', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const midDir = join(g.root, 'reentrant-mid')
    const targetDir = join(g.root, 'reentrant-target')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    const link2 = join(midDir, 'link2.json')
    const linkSwap = join(g.base, 'prefs-swap.tmp')
    let stop: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(midDir, { recursive: true })
      mkdirSync(targetDir, { recursive: true })
      symlinkSync(targetFile, link2)
      symlinkSync(link2, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 20, watchPollMs: 0 })
      let errCount = 0
      stop = store.watch?.(
        () => {},
        () => {
          errCount += 1
          stop?.()
        },
      )
      await Bun.sleep(100)

      chmodSync(midDir, 0o000)
      symlinkSync(link2, linkSwap)
      renameSync(linkSwap, g.path)
      await waitUntil(() => errCount >= 1, 'onError 触发并重入调用 stop()')

      chmodSync(midDir, 0o700)
      rmSync(g.base, { recursive: true, force: true })
      expect(existsSync(g.base)).toBe(false)

      stop2 = store.watch?.(() => {}, () => {})
      expect(existsSync(g.base)).toBe(true)
    } finally {
      try { chmodSync(midDir, 0o700) } catch {}
      stop2?.()
      stop?.()
      g.close()
    }
  })

  test('watchedDirs 为空但仍有活跃订阅者时，新加入订阅者仍重放失败态错误且不重复通知旧订阅者', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const targetDir = join(g.root, 'replay-zero-watched-target')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    const baseOld = join(g.root, 'base-old')
    let stop1: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { mode: 0o000 })
      symlinkSync(targetFile, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 60, watchPollMs: 0 })
      const errors1: string[] = []
      const errors2: string[] = []
      stop1 = store.watch?.(() => {}, (err) => errors1.push(err))
      expect(errors1.length).toBe(1)

      renameSync(g.base, baseOld)
      mkdirSync(g.base, { mode: 0o000 })
      await waitUntil(() => errors1.length >= 2, 'base 替换为不可读目录后 syncWatchers 清空 watchedDirs 并上报错误')

      chmodSync(g.base, 0o700)
      rmSync(g.base, { recursive: true, force: true })
      renameSync(baseOld, g.base)

      const beforeSub2 = errors1.length
      stop2 = store.watch?.(() => {}, (err) => errors2.push(err))
      expect(errors2.length).toBe(1)
      expect(errors2[0]).toBe(errors1[0])
      expect(errors1.length).toBe(beforeSub2)
    } finally {
      try { chmodSync(g.base, 0o700) } catch {}
      try { chmodSync(targetDir, 0o700) } catch {}
      stop2?.()
      stop1?.()
      g.close()
    }
  })

  test('符号链接环（ELOOP，stamp 为 null）不与文件缺失混淆，删除坏链接后仍投递空默认', async () => {
    const g = setup()
    const loopA = join(g.root, 'loop-watch-a.json')
    const loopB = join(g.root, 'loop-watch-b.json')
    const loopSwap = join(g.base, 'prefs-loop-swap.tmp')
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, JSON.stringify({ inputMode: 'insert' }), { mode: 0o600 })
      symlinkSync(loopB, loopA)
      symlinkSync(loopA, loopB)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 20, watchPollMs: 40 })
      const seen: Array<{ readonly prefs: UserPreferences; readonly stamp: string | null }> = []
      const errors: string[] = []
      stop = store.watch?.(
        (prefs, stamp) => seen.push({ prefs, stamp }),
        (err) => errors.push(err),
      )
      await Bun.sleep(100)

      symlinkSync(loopA, loopSwap)
      renameSync(loopSwap, g.path)
      await waitUntil(() => errors.length === 1, 'ELOOP 错误上报一次')
      await Bun.sleep(120)
      expect(errors.length).toBe(1)

      unlinkSync(g.path)
      await waitUntil(() => seen.some((entry) => entry.stamp === null && Object.keys(entry.prefs).length === 0), '删除坏链接后仍投递空默认对象')
    } finally {
      stop?.()
      g.close()
    }
  })

  test('失败态非主目录连续接入多个订阅者时不提前加速指数退避', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const targetDir = join(g.root, 'backoff-target')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    const stops: Array<() => void> = []
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { mode: 0o000 })
      symlinkSync(targetFile, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      for (let i = 0; i < 6; i += 1) {
        const stop = store.watch?.(
          (prefs) => {
            if (i === 0) seen.push(prefs)
          },
          (err) => {
            if (i === 0) errors.push(err)
          },
        )
        if (stop !== undefined) stops.push(stop)
      }
      expect(errors.length).toBe(1)

      chmodSync(targetDir, 0o700)
      const temp = `${targetFile}.backoff-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert' && p.turnDuration === 'active'), '多订阅者接入后仍按正常退避快速恢复', 1_500)
    } finally {
      try { chmodSync(targetDir, 0o700) } catch {}
      for (const stop of stops) stop()
      g.close()
    }
  })

  test('已观测健康快照后目录进入退避期时，新订阅者不打断退避且不重复触发读错误', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const targetDir = join(g.root, 'join-during-backoff')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    let stop1: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(targetFile, JSON.stringify({ inputMode: 'insert' }), { mode: 0o600 })
      symlinkSync(targetFile, g.path)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      expect(store.read().ok).toBe(true)
      const seen1: UserPreferences[] = []
      const seen2: UserPreferences[] = []
      const errors1: string[] = []
      const errors2: string[] = []
      stop1 = store.watch?.((prefs) => seen1.push(prefs), (err) => errors1.push(err))
      await Bun.sleep(100)

      chmodSync(targetDir, 0o000)
      const triggerSwap = join(g.base, 'trigger-swap')
      symlinkSync(targetFile, triggerSwap)
      renameSync(triggerSwap, g.path)
      await waitUntil(() => errors1.length >= 1, '目标目录不可读后触发退避错误')

      stop2 = store.watch?.((prefs) => seen2.push(prefs), (err) => errors2.push(err))
      await Bun.sleep(40)
      expect(errors2.length).toBe(1)

      chmodSync(targetDir, 0o700)
      const temp = `${targetFile}.recover-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'queue', turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp, targetFile)
      await waitUntil(
        () =>
          seen1.some((p) => p.turnDuration === 'active') &&
          seen2.some((p) => p.turnDuration === 'active'),
        '双订阅者按正常退避快速恢复并同步变更',
        1_500,
      )
    } finally {
      try { chmodSync(targetDir, 0o700) } catch {}
      stop2?.()
      stop1?.()
      g.close()
    }
  })

  test('重指离开失败目录后清理旧退避状态，切换至新失败目录按短延迟抢占重试', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const dirA = join(g.root, 'retarget-a')
    const dirB = join(g.root, 'retarget-b')
    const dirC = join(g.root, 'retarget-c')
    const fileA = join(dirA, PREFERENCES_FILE_NAME)
    const fileB = join(dirB, PREFERENCES_FILE_NAME)
    const fileC = join(dirC, PREFERENCES_FILE_NAME)
    let swapSeq = 0
    const retargetTo = (target: string): void => {
      swapSeq += 1
      const swap = join(g.base, `retarget-swap-${swapSeq}`)
      symlinkSync(target, swap)
      renameSync(swap, g.path)
    }
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(dirA, { mode: 0o000 })
      mkdirSync(dirB, { recursive: true })
      writeFileSync(fileB, JSON.stringify({ inputMode: 'insert' }), { mode: 0o600 })
      mkdirSync(dirC, { recursive: true })
      writeFileSync(fileC, JSON.stringify({ inputMode: 'queue' }), { mode: 0o600 })
      chmodSync(dirC, 0o000)

      retargetTo(fileA)
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      stop = store.watch?.((prefs) => seen.push(prefs), (err) => errors.push(err))
      expect(errors.length).toBe(1)

      // 等待 dirA 的指数退避推进到较长间隔
      await Bun.sleep(450)

      const beforeDirC = errors.length
      retargetTo(fileC)
      await waitUntil(() => errors.length > beforeDirC, '重指到新失败目录 dirC 后上报错误', 1_000)
      chmodSync(dirC, 0o700)
      await waitUntil(() => seen.some((p) => p.inputMode === 'queue'), 'dirC 按短延迟抢占重试并投递变更', 1_000)

      retargetTo(fileB)
      await waitUntil(() => seen.some((p) => p.inputMode === 'insert'), '切回健康目录 dirB 后投递变更并清理旧退避状态', 1_000)

      const beforeReturn = errors.length
      retargetTo(fileA)
      // 新订阅触发一次同步探测。只有旧退避已清除，原订阅才会再次收到同一目录的错误。
      const stopProbe = store.watch?.(() => {})
      stopProbe?.()
      expect(errors.length).toBeGreaterThan(beforeReturn)

      chmodSync(dirA, 0o700)
      const tempA = `${fileA}.tmp`
      writeFileSync(tempA, JSON.stringify({ motion: { style: 'off' } }), { mode: 0o600 })
      renameSync(tempA, fileA)
      await waitUntil(() => seen.some((p) => p.motion?.style === 'off'), 'dirA 恢复后按初始短退避快速投递变更', 1_000)
    } finally {
      try { chmodSync(dirA, 0o700) } catch {}
      try { chmodSync(dirB, 0o700) } catch {}
      try { chmodSync(dirC, 0o700) } catch {}
      stop?.()
      g.close()
    }
  })

  test('主目录退避恢复期间新加入的第二个订阅者不丢失，恢复后与首个订阅者同步收到变更', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const baseOld = join(g.root, 'base-retry-join-old')
    let stop1: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 40 })
      const seen1: UserPreferences[] = []
      const seen2: UserPreferences[] = []
      const errors1: string[] = []
      const errors2: string[] = []
      stop1 = store.watch?.((prefs) => seen1.push(prefs), (err) => errors1.push(err))

      renameSync(g.base, baseOld)
      mkdirSync(g.base, { mode: 0o000 })
      await waitUntil(() => errors1.length >= 1, '主目录不可读后进入退避重试并上报错误', 1_000)

      stop2 = store.watch?.((prefs) => seen2.push(prefs), (err) => errors2.push(err))
      expect(errors2.length).toBeGreaterThanOrEqual(1)
      expect(errors2[0]).not.toContain('无法监听偏好目录')

      chmodSync(g.base, 0o700)
      const temp = `${g.path}.retry-join-tmp`
      writeFileSync(temp, JSON.stringify({ inputMode: 'insert', motion: { style: 'breathe' } }), { mode: 0o600 })
      renameSync(temp, g.path)
      await waitUntil(
        () =>
          seen1.some((p) => p.inputMode === 'insert' && p.motion?.style === 'breathe') &&
          seen2.some((p) => p.inputMode === 'insert' && p.motion?.style === 'breathe'),
        '主目录恢复后新旧两个订阅者同步收到变更',
        1_500,
      )
    } finally {
      try { chmodSync(g.base, 0o700) } catch {}
      stop2?.()
      stop1?.()
      g.close()
    }
  })

  test('只读缺执行权限目录（0o400）下的子目录与文件在 watchPollMs=0 时仍上报错误并退避恢复', async () => {
    if (process.getuid?.() === 0) return
    const g = setup()
    const locked = join(g.root, 'locked-exec')
    const subDir = join(locked, 'sub', 'deep')
    const targetFile = join(subDir, PREFERENCES_FILE_NAME)
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      mkdirSync(subDir, { recursive: true })
      writeFileSync(targetFile, JSON.stringify({ inputMode: 'insert', turnDuration: 'active' }), { mode: 0o600 })
      symlinkSync(targetFile, g.path)
      chmodSync(locked, 0o400)

      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seen: UserPreferences[] = []
      const errors: string[] = []
      stop = store.watch?.((prefs) => seen.push(prefs), (err) => errors.push(err))
      expect(errors.length).toBe(1)

      chmodSync(locked, 0o700)
      await waitUntil(
        () => seen.some((p) => p.inputMode === 'insert' && p.turnDuration === 'active'),
        '0o400 父目录恢复执行权限后在 watchPollMs=0 下自动恢复并投递变更',
        1_500,
      )
    } finally {
      try { chmodSync(locked, 0o700) } catch {}
      stop?.()
      g.close()
    }
  })

  test('read() 后若外部先写入再由同 store update() 合并，后续 watch() 仍补发该外部变更', async () => {
    const g = setup()
    let stop: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(g.path, JSON.stringify({ motion: { style: 'dots' } }), { mode: 0o600 })
      const store = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 40 })
      expect(store.read().ok).toBe(true)

      const extTemp = `${g.path}.ext-merge-tmp`
      writeFileSync(extTemp, JSON.stringify({ motion: { style: 'off' } }), { mode: 0o600 })
      renameSync(extTemp, g.path)

      const updated = await store.update({ inputMode: 'insert' })
      expect(updated.ok).toBe(true)

      const seen: UserPreferences[] = []
      stop = store.watch?.((prefs) => seen.push(prefs))
      await waitUntil(
        () => seen.some((p) => p.motion?.style === 'off' && p.inputMode === 'insert'),
        'watch() 挂载后补发被 update() 合并的未观测外部写入',
        1_000,
      )
    } finally {
      stop?.()
      g.close()
    }
  })

  test('路径途经普通文件替换为目录在 watchPollMs=0 下可恢复，且 onError 重入 stop()+watch() 不串扰新代', async () => {
    const g = setup()
    const notADir = join(g.root, 'not-a-dir')
    const subDir = join(notADir, 'sub')
    const nestedFile = join(subDir, PREFERENCES_FILE_NAME)
    let stopFile: (() => void) | undefined
    try {
      mkdirSync(g.base, { recursive: true })
      writeFileSync(notADir, 'regular-file', { mode: 0o600 })
      symlinkSync(nestedFile, g.path)

      const storeFile = createPreferencesStore({ magicBase: g.base, watchDebounceMs: 15, watchPollMs: 0 })
      const seenFile: UserPreferences[] = []
      stopFile = storeFile.watch?.((prefs) => seenFile.push(prefs))
      await Bun.sleep(50)

      unlinkSync(notADir)
      mkdirSync(subDir, { recursive: true })
      const fileTmp = `${nestedFile}.tmp`
      writeFileSync(fileTmp, JSON.stringify({ inputMode: 'insert' }), { mode: 0o600 })
      renameSync(fileTmp, nestedFile)
      await waitUntil(
        () => seenFile.some((p) => p.inputMode === 'insert'),
        '普通文件替换为目录后在 watchPollMs=0 下自动恢复监听并投递变更',
        1_500,
      )
    } finally {
      stopFile?.()
      g.close()
    }

    if (process.getuid?.() === 0) return
    const g2 = setup()
    const targetDir = join(g2.root, 'reentrant-new-gen')
    const targetFile = join(targetDir, PREFERENCES_FILE_NAME)
    let stop1: (() => void) | undefined
    let stop2: (() => void) | undefined
    try {
      mkdirSync(g2.base, { recursive: true })
      mkdirSync(targetDir, { recursive: true })
      symlinkSync(targetFile, g2.path)

      const store = createPreferencesStore({ magicBase: g2.base, watchDebounceMs: 15, watchPollMs: 0 })
      // 在读取与订阅之间写入，让首轮检查在 stop1 赋值后触发，不依赖系统监听的首个事件。
      expect(store.read().ok).toBe(true)
      writeFileSync(targetFile, '{}', { mode: 0o600 })
      const seen1: UserPreferences[] = []
      const seen2: UserPreferences[] = []
      const errors2: string[] = []
      let reentered = false
      stop1 = store.watch?.(
        (prefs) => seen1.push(prefs),
        () => {
          if (reentered) return
          reentered = true
          stop1?.()
          stop2 = store.watch?.(
            (prefs) => seen2.push(prefs),
            (err) => errors2.push(err),
          )
        },
      )
      chmodSync(targetDir, 0o000)
      await waitUntil(() => reentered, '触发 onError 重入 stop1()+watch()', 1_000)
      expect(errors2.length).toBe(1)

      chmodSync(targetDir, 0o700)
      const temp2 = `${targetFile}.tmp`
      writeFileSync(temp2, JSON.stringify({ turnDuration: 'active' }), { mode: 0o600 })
      renameSync(temp2, targetFile)
      await waitUntil(
        () => seen2.some((p) => p.turnDuration === 'active'),
        '重入新建订阅者正常恢复接收变更',
        1_500,
      )
      expect(seen1.length).toBe(0)
    } finally {
      try { chmodSync(targetDir, 0o700) } catch {}
      stop2?.()
      stop1?.()
      g2.close()
    }
  })
})
