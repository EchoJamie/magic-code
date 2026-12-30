import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  PREFERENCES_FILE_NAME,
  applyPreferencesPatch,
  formatPreferencesPatchSummary,
  parsePreferences,
  type PreferencesPatch,
  type UserPreferences,
} from '@magic/protocol'
import {
  acquirePreferencesLock,
  acquirePreferencesLockForTarget,
  type HeldLock,
} from './preferences-store-lock.ts'
import {
  MID_READ_CHANGED_ERROR,
  WATCH_ERROR_STAMP_PREFIX,
  canonicalizePath,
  isMissing,
  observeWatchStamp,
  preferencesStamp,
} from './preferences-store-path.ts'
import { createPreferencesWatcher } from './preferences-store-watch.ts'

export { acquirePreferencesLock, preferencesStamp }

export type PreferencesReadResult =
  | {
      readonly ok: true
      readonly path: string
      readonly preferences: UserPreferences
      readonly stamp: string | null
    }
  | {
      readonly ok: false
      readonly path: string
      readonly error: string
    }

export type PreferencesUpdateResult =
  | {
      readonly ok: true
      readonly preferences: UserPreferences
      readonly stamp: string | undefined
      readonly note: string
    }
  | {
      readonly ok: false
      readonly preferences?: UserPreferences
      readonly reason: string
      readonly note: string
    }

export type PreferencesPort = {
  readonly path: string
  readonly read: () => PreferencesReadResult
  readonly update: (patch: PreferencesPatch) => Promise<PreferencesUpdateResult>
  readonly watch?: (
    onChange: (preferences: UserPreferences, stamp: string | null) => void,
    onError?: (error: string) => void,
  ) => () => void
}

const DEFAULT_WATCH_DEBOUNCE_MS = 30
const DEFAULT_WATCH_POLL_MS = 500
const MAX_SELF_STAMPS = 32

type RawRead =
  | { readonly ok: true; readonly raw: Record<string, unknown>; readonly existed: boolean }
  | { readonly ok: false; readonly reason: string; readonly existed: boolean }

type ReadAttempt = {
  readonly result: PreferencesReadResult
  readonly verifiedStamp: string | null | undefined
}

function readRawObject(path: string): RawRead {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) return { ok: true, raw: {}, existed: false }
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `读不到偏好文件（${reason}）`, existed: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '偏好文件不是合法 JSON——请先修好它再改', existed: true }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: '偏好配置根须是对象', existed: true }
  }
  return { ok: true, raw: parsed as Record<string, unknown>, existed: true }
}

function readOnce(path: string): ReadAttempt {
  const watchStamp = observeWatchStamp(path)
  const stamp = watchStamp !== null && watchStamp.startsWith(WATCH_ERROR_STAMP_PREFIX) ? null : watchStamp
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) {
      if (watchStamp !== null && observeWatchStamp(path) !== null) {
        return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
      }
      return { result: { ok: true, path, preferences: {}, stamp: null }, verifiedStamp: null }
    }
    const afterWatchStamp = observeWatchStamp(path)
    if (watchStamp === null || afterWatchStamp !== watchStamp) {
      return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
    }
    const reason = error instanceof Error ? error.message : String(error)
    return { result: { ok: false, path, error: `读不到偏好文件（${reason}）` }, verifiedStamp: watchStamp }
  }

  if (stamp === null || preferencesStamp(path) !== stamp) {
    return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {
      result: { ok: false, path, error: `偏好文件不是合法 JSON，请修复文件后重新读取（${path}）` },
      verifiedStamp: stamp,
    }
  }

  try {
    const validated = parsePreferences(parsed, path)
    return { result: { ok: true, path, preferences: validated.preferences, stamp }, verifiedStamp: stamp }
  } catch (error) {
    return {
      result: { ok: false, path, error: error instanceof Error ? error.message : String(error) },
      verifiedStamp: stamp,
    }
  }
}

/** 创建客户端本机 `preferences.json` 读写与热同步存储（串行写队列 + 0o600 原子替换 + 父目录多路复用监听）。 */
export function createPreferencesStore(input: {
  readonly magicBase: string
  readonly path?: string | undefined
  readonly watchDebounceMs?: number | undefined
  readonly watchPollMs?: number | undefined
}): PreferencesPort {
  const path = input.path ?? join(input.magicBase, PREFERENCES_FILE_NAME)
  const debounceMs = input.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS
  const pollMs = input.watchPollMs ?? DEFAULT_WATCH_POLL_MS
  let writeQueue: Promise<void> = Promise.resolve()
  let lastObservedStamp: string | null | undefined
  const selfTransitions = new Map<string, string | null>()

  const recordSelfTransition = (afterStamp: string, beforeStamp: string | null): void => {
    if (selfTransitions.has(afterStamp)) selfTransitions.delete(afterStamp)
    while (selfTransitions.size >= MAX_SELF_STAMPS) {
      const oldest = selfTransitions.keys().next().value
      if (oldest === undefined) break
      selfTransitions.delete(oldest)
    }
    selfTransitions.set(afterStamp, beforeStamp)
  }

  const isPureSelfTransition = (fromStamp: string | null, toStamp: string | null): boolean => {
    if (toStamp === null) return false
    let cursor: string | null = toStamp
    let steps = 0
    while (cursor !== null && steps < MAX_SELF_STAMPS) {
      if (!selfTransitions.has(cursor)) return false
      const prev: string | null = selfTransitions.get(cursor)!
      if (prev === fromStamp) return true
      cursor = prev
      steps += 1
    }
    return false
  }

  const read = (): PreferencesReadResult => {
    let attempt = readOnce(path)
    for (let retry = 0; retry < 2 && !attempt.result.ok && attempt.result.error === MID_READ_CHANGED_ERROR; retry += 1) {
      attempt = readOnce(path)
    }
    if (attempt.verifiedStamp !== undefined) {
      lastObservedStamp = attempt.verifiedStamp
    }
    return attempt.result
  }

  const watcher = createPreferencesWatcher({
    path,
    debounceMs,
    pollMs,
    read,
    getLastObservedStamp: () => lastObservedStamp,
    isPureSelfTransition,
  })

  const failureResult = (summary: string, reason: string): PreferencesUpdateResult => {
    const current = read()
    return {
      ok: false,
      ...(current.ok ? { preferences: current.preferences } : {}),
      reason,
      note: `${summary}没改成——${reason}`,
    }
  }

  const updateUnlocked = async (patch: PreferencesPatch): Promise<PreferencesUpdateResult> => {
    const summary = formatPreferencesPatchSummary(patch) || '偏好'
    // 加锁前先做只读预检，避免损坏文件在只读目录误报锁错误或替悬空符号链接建父目录。
    const preRead = readRawObject(path)
    if (!preRead.ok) return failureResult(summary, preRead.reason)
    const prePatched = applyPreferencesPatch(preRead.raw, patch, path)
    if (!prePatched.ok) return failureResult(summary, prePatched.reason)

    let lockedTarget: string
    try {
      lockedTarget = canonicalizePath(path)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return failureResult(summary, `写不进偏好文件（${reason}）`)
    }

    let lock: HeldLock
    try {
      lock = await acquirePreferencesLockForTarget(lockedTarget, path)
    } catch (error) {
      const reason = error instanceof Error ? error.message : '偏好文件正在写入或不可写，请稍后重试'
      return failureResult(summary, reason)
    }

    const sameTarget = (): boolean => {
      try {
        return canonicalizePath(path) === lockedTarget
      } catch {
        return false
      }
    }

    let failureReason: string | undefined
    let savedResult: PreferencesUpdateResult | undefined
    try {
      let preStamp: string | null = null
      let raw: RawRead = { ok: false, reason: MID_READ_CHANGED_ERROR, existed: false }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const targetBefore = sameTarget()
        const before = preferencesStamp(lockedTarget)
        const readTry = readRawObject(lockedTarget)
        const after = preferencesStamp(lockedTarget)
        const targetAfter = sameTarget()
        if (!targetBefore || !targetAfter) {
          raw = { ok: false, reason: '偏好文件路径指向已改变，请重试保存', existed: false }
          break
        }
        if (before === after && !(readTry.existed && before === null)) {
          preStamp = before
          raw = readTry
          break
        }
      }
      if (!raw.ok) {
        failureReason = raw.reason
      } else {
        const patched = applyPreferencesPatch(raw.raw, patch, path)
        if (!patched.ok) {
          failureReason = patched.reason
        } else {
          let tempStat: { readonly dev: bigint; readonly ino: bigint; readonly mtimeNs: bigint; readonly size: bigint } | undefined
          try {
            mkdirSync(dirname(lockedTarget), { recursive: true, mode: 0o700 })
            const temp = `${lockedTarget}.tmp-${process.pid}-${randomUUID()}`
            try {
              writeFileSync(temp, `${JSON.stringify(patched.raw, null, 2)}\n`, {
                encoding: 'utf8',
                mode: 0o600,
                flag: 'wx',
              })
              tempStat = statSync(temp, { bigint: true })
              if (!sameTarget() || preferencesStamp(lockedTarget) !== preStamp) {
                try { rmSync(temp, { force: true }) } catch {}
                failureReason = '偏好文件已被外部修改，请重试保存'
              } else {
                renameSync(temp, lockedTarget)
              }
            } catch (error) {
              try { rmSync(temp, { force: true }) } catch {}
              throw error
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            failureReason = `写不进偏好文件（${reason}）`
          }

          if (failureReason === undefined && tempStat !== undefined) {
            // 释放锁前按 (dev, ino, mtimeNs, size) 全量复核；不一致或路径重定向时不污染 lastObservedStamp，也不抑制外部指纹。
            let stamp: string | undefined
            try {
              const realAfter = realpathSync(lockedTarget)
              const afterStat = statSync(realAfter, { bigint: true })
              if (
                afterStat.dev === tempStat.dev &&
                afterStat.ino === tempStat.ino &&
                afterStat.mtimeNs === tempStat.mtimeNs &&
                afterStat.size === tempStat.size
              ) {
                stamp = `${realAfter}:${afterStat.dev}:${afterStat.ino}:${afterStat.mtimeNs}:${afterStat.ctimeNs}:${afterStat.size}`
                if (sameTarget()) {
                  recordSelfTransition(stamp, preStamp)
                  if (
                    lastObservedStamp === undefined ||
                    lastObservedStamp === preStamp ||
                    isPureSelfTransition(lastObservedStamp, stamp)
                  ) {
                    lastObservedStamp = stamp
                  }
                  watcher.advanceSelfStamp(preStamp, stamp)
                }
              }
            } catch {
              stamp = undefined
            }
            savedResult = {
              ok: true,
              preferences: patched.preferences,
              stamp,
              note: `已更新：${summary}${patched.note ? '；' + patched.note : ''}`,
            }
          }
        }
      }
    } finally {
      lock.release()
    }

    if (savedResult !== undefined) return savedResult
    return failureResult(summary, failureReason ?? '偏好文件写入失败')
  }

  const update = (patch: PreferencesPatch): Promise<PreferencesUpdateResult> => {
    const run = writeQueue.then(() => updateUnlocked(patch))
    writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    path,
    read,
    update,
    watch: watcher.watch,
  }
}
