import { mkdirSync, realpathSync, statSync, watch } from 'node:fs'
import { dirname } from 'node:path'
import type { UserPreferences } from '@magic/protocol'
import {
  MID_READ_CHANGED_ERROR,
  WATCH_ERROR_STAMP_PREFIX,
  canonicalizePath,
  isMissing,
  observeWatchStamp,
} from './preferences-store-path.ts'
import { collectWatchSpecs, errorDirKey, watchNameKey } from './preferences-store-watch-specs.ts'

const MAX_WATCH_READ_RETRIES = 5

type Subscriber = {
  readonly onChange: (preferences: UserPreferences, stamp: string | null) => void
  readonly onError?: (error: string) => void
  lastStamp: string | null
  closed: boolean
}

type WatchedDir = {
  readonly watcher: ReturnType<typeof watch>
  readonly dev: bigint
  readonly ino: bigint
  names: Set<string>
  stableTimer?: ReturnType<typeof setTimeout> | undefined
}

export type PreferencesWatcherDeps = {
  readonly path: string
  readonly debounceMs: number
  readonly pollMs: number
  readonly read: () =>
    | { readonly ok: true; readonly preferences: UserPreferences; readonly stamp: string | null }
    | { readonly ok: false; readonly error: string }
  readonly getLastObservedStamp: () => string | null | undefined
  readonly isPureSelfTransition: (fromStamp: string | null, toStamp: string | null) => boolean
}

export type PreferencesWatcher = {
  readonly watch: (
    onChange: (preferences: UserPreferences, stamp: string | null) => void,
    onError?: (error: string) => void,
  ) => () => void
  readonly advanceSelfStamp: (preStamp: string | null, stamp: string) => void
}

function pruneInactiveKeys<T>(map: Map<string, T>, activeDirKeys: ReadonlySet<string>): void {
  for (const key of [...map.keys()]) {
    if (activeDirKeys.has(key)) continue
    let resolvedKey = key
    try { resolvedKey = realpathSync(key) } catch {}
    if (!activeDirKeys.has(resolvedKey)) {
      map.delete(key)
    }
  }
}

/** 创建父目录多路复用热监听控制器（符号链接链跟踪 + 指数退避恢复 + 轮询兜底 + 自身回声抑制）。 */
export function createPreferencesWatcher(deps: PreferencesWatcherDeps): PreferencesWatcher {
  const { path, debounceMs, pollMs, read, getLastObservedStamp, isPureSelfTransition } = deps
  const subscribers = new Set<Subscriber>()
  const primaryDir = dirname(path)
  const watchedDirs = new Map<string, WatchedDir>()
  const dirErrorState = new Map<string, { retries: number; lastError?: string; nextRetryAt: number }>()
  const missingDirRetryAt = new Map<string, number>()

  let watchTimer: ReturnType<typeof setTimeout> | undefined
  let dirRetryTimer: ReturnType<typeof setTimeout> | undefined
  let dirRetryDeadline = 0
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let retryCount = 0
  let watchGeneration = 0

  const safeNotifyError = (sub: Subscriber, error: string): void => {
    try {
      sub.onError?.(error)
    } catch {}
  }

  const safeNotifyChange = (sub: Subscriber, prefs: UserPreferences, stamp: string | null): void => {
    try {
      sub.onChange(prefs, stamp)
    } catch {}
  }

  const notifyWatchError = (error: string): void => {
    for (const sub of [...subscribers]) {
      if (!sub.closed) safeNotifyError(sub, error)
    }
  }

  const scheduleCheck = (delayMs: number): void => {
    if (subscribers.size === 0) return
    if (watchTimer !== undefined) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = undefined
      deliverChange({ advanceDirRetry: false })
    }, delayMs)
    watchTimer.unref?.()
  }

  const scheduleDirRetryAt = (targetTime: number, exact = false): void => {
    if (subscribers.size === 0) return
    if (dirRetryTimer !== undefined && !exact && targetTime >= dirRetryDeadline) return
    if (dirRetryTimer !== undefined && exact && targetTime === dirRetryDeadline) return
    if (dirRetryTimer !== undefined) clearTimeout(dirRetryTimer)
    dirRetryDeadline = targetTime
    const delayMs = Math.max(1, targetTime - Date.now())
    dirRetryTimer = setTimeout(() => {
      dirRetryTimer = undefined
      dirRetryDeadline = 0
      deliverChange({ advanceDirRetry: true })
    }, delayMs)
    dirRetryTimer.unref?.()
  }

  const clearDirErrorState = (realDir: string): void => {
    dirErrorState.delete(realDir)
    missingDirRetryAt.delete(realDir)
    for (const key of [...dirErrorState.keys()]) {
      try {
        if (realpathSync(key) === realDir) dirErrorState.delete(key)
      } catch {}
    }
    for (const key of [...missingDirRetryAt.keys()]) {
      try {
        if (realpathSync(key) === realDir) missingDirRetryAt.delete(key)
      } catch {}
    }
  }

  const closeWatchedDir = (dir: string): void => {
    const entry = watchedDirs.get(dir)
    if (entry === undefined) return
    watchedDirs.delete(dir)
    if (entry.stableTimer !== undefined) {
      clearTimeout(entry.stableTimer)
      entry.stableTimer = undefined
    }
    try { entry.watcher.close() } catch {}
  }

  const closeAllWatchers = (): void => {
    if (watchTimer !== undefined) {
      clearTimeout(watchTimer)
      watchTimer = undefined
    }
    if (dirRetryTimer !== undefined) {
      clearTimeout(dirRetryTimer)
      dirRetryTimer = undefined
      dirRetryDeadline = 0
    }
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    retryCount = 0
    watchGeneration += 1
    dirErrorState.clear()
    missingDirRetryAt.clear()
    for (const dir of [...watchedDirs.keys()]) closeWatchedDir(dir)
  }

  const recordDirWatchError = (dir: string, error: unknown, advanceRetry = true, now = Date.now()): number => {
    const key = errorDirKey(dir)
    const message = error instanceof Error ? error.message : String(error)
    const state = dirErrorState.get(key) ?? { retries: 0, nextRetryAt: 0 }
    dirErrorState.set(key, state)
    if (message !== state.lastError) {
      state.lastError = message
      notifyWatchError(message)
    }
    if (state.retries === 0 || (advanceRetry && now >= state.nextRetryAt)) {
      state.retries = Math.min(state.retries + 1, 6)
      const delay = Math.min(Math.max(debounceMs * 4, 100) * (2 ** (state.retries - 1)), 5_000)
      state.nextRetryAt = now + delay
    } else if (state.nextRetryAt <= now) {
      const delay = Math.min(Math.max(debounceMs * 4, 100) * (2 ** (state.retries - 1)), 5_000)
      state.nextRetryAt = now + delay
    }
    return state.nextRetryAt
  }

  const syncWatchers = (opts?: {
    readonly retryFailed?: boolean
    readonly advanceRetry?: boolean
    readonly eagerProbe?: boolean
  }): ReadonlySet<string> => {
    const failedMessages = new Set<string>()
    const advanceRetry = opts?.advanceRetry !== false
    if (subscribers.size === 0) {
      closeAllWatchers()
      return failedMessages
    }
    const gen = watchGeneration
    const now = Date.now()
    const baseRetryMs = Math.max(debounceMs * 4, 100)
    const { specs, failedDirs, traversalErrors } = collectWatchSpecs(path)
    for (const [dir, entry] of [...watchedDirs.entries()]) {
      const nextNames = specs.get(dir)
      if (nextNames === undefined) {
        closeWatchedDir(dir)
        continue
      }
      try {
        const info = statSync(dir, { bigint: true })
        if (info.dev !== entry.dev || info.ino !== entry.ino) {
          closeWatchedDir(dir)
          continue
        }
      } catch {
        closeWatchedDir(dir)
        continue
      }
      entry.names = nextNames
    }
    let earliestNextRetryAt: number | undefined
    const trackRetryAt = (due: number): void => {
      if (earliestNextRetryAt === undefined || due < earliestNextRetryAt) earliestNextRetryAt = due
    }
    const recordMissingDirRetry = (dir: string): number => {
      const key = errorDirKey(dir)
      const existing = missingDirRetryAt.get(key)
      const due = existing !== undefined && now < existing ? existing : now + baseRetryMs
      missingDirRetryAt.set(key, due)
      return due
    }
    if (opts?.retryFailed === true) {
      for (const failed of failedDirs) {
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        if (isMissing(failed.error)) {
          trackRetryAt(recordMissingDirRetry(failed.dir))
        } else {
          const due = recordDirWatchError(failed.dir, failed.error, advanceRetry, now)
          if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
          failedMessages.add(failed.error instanceof Error ? failed.error.message : String(failed.error))
          trackRetryAt(due)
        }
      }
    }
    for (const [dir, names] of specs.entries()) {
      if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
      if (watchedDirs.has(dir)) continue
      if (opts?.retryFailed === true && opts?.eagerProbe !== true) {
        const key = errorDirKey(dir)
        const errState = dirErrorState.get(key)
        if (errState !== undefined && errState.retries > 0 && now < errState.nextRetryAt) {
          if (errState.lastError !== undefined) failedMessages.add(errState.lastError)
          trackRetryAt(errState.nextRetryAt)
          continue
        }
        const missDue = missingDirRetryAt.get(key)
        if (missDue !== undefined && now < missDue) {
          trackRetryAt(missDue)
          continue
        }
      }
      try {
        const info = statSync(dir, { bigint: true })
        const entry: WatchedDir = {
          watcher: undefined as unknown as ReturnType<typeof watch>,
          dev: info.dev,
          ino: info.ino,
          names,
        }
        const watcher = watch(dir, (_event, filename) => {
          if (watchedDirs.get(dir) !== entry || subscribers.size === 0) return
          if (filename != null && !entry.names.has(watchNameKey(filename.toString()))) return
          syncWatchers()
          scheduleCheck(debounceMs)
        })
        watcher.unref?.()
        watcher.on('error', (error) => {
          if (watchedDirs.get(dir) !== entry) return
          closeWatchedDir(dir)
          const errGen = watchGeneration
          const nextRetryAt = recordDirWatchError(dir, error)
          if (subscribers.size > 0 && watchGeneration === errGen && !watchedDirs.has(dir)) {
            scheduleDirRetryAt(nextRetryAt)
          }
        })
        ;(entry as { watcher: ReturnType<typeof watch> }).watcher = watcher
        watchedDirs.set(dir, entry)
        missingDirRetryAt.delete(dir)
        missingDirRetryAt.delete(errorDirKey(dir))
        const stableMs = Math.max(debounceMs * 8, 500)
        const stableTimer = setTimeout(() => {
          if (watchedDirs.get(dir) === entry) {
            entry.stableTimer = undefined
            clearDirErrorState(dir)
          }
        }, stableMs)
        stableTimer.unref?.()
        entry.stableTimer = stableTimer
      } catch (error) {
        if (opts?.retryFailed === true) {
          if (isMissing(error)) {
            trackRetryAt(recordMissingDirRetry(dir))
          } else {
            const due = recordDirWatchError(dir, error, advanceRetry, now)
            if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
            failedMessages.add(error instanceof Error ? error.message : String(error))
            trackRetryAt(due)
          }
        }
      }
    }
    if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
    const failedDirKeys = new Set(failedDirs.map((failed) => failed.dir))
    const activeTraversalErrors = traversalErrors.filter(
      (item) => watchedDirs.has(item.parent) && !failedDirKeys.has(item.dir),
    )
    if (opts?.retryFailed === true) {
      for (const item of activeTraversalErrors) {
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        if (opts?.eagerProbe !== true) {
          const errState = dirErrorState.get(item.dir)
          if (errState !== undefined && errState.retries > 0 && now < errState.nextRetryAt) {
            if (errState.lastError !== undefined) failedMessages.add(errState.lastError)
            trackRetryAt(errState.nextRetryAt)
            continue
          }
        }
        const due = recordDirWatchError(item.dir, item.error, advanceRetry, now)
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        failedMessages.add(item.error instanceof Error ? item.error.message : String(item.error))
        trackRetryAt(due)
      }
    }
    if (watchedDirs.size > 0) {
      const activeDirKeys = new Set<string>()
      for (const dir of specs.keys()) {
        activeDirKeys.add(dir)
        activeDirKeys.add(errorDirKey(dir))
      }
      for (const failed of failedDirs) {
        activeDirKeys.add(failed.dir)
        activeDirKeys.add(errorDirKey(failed.dir))
      }
      for (const item of activeTraversalErrors) {
        activeDirKeys.add(item.dir)
        activeDirKeys.add(errorDirKey(item.dir))
      }
      pruneInactiveKeys(dirErrorState, activeDirKeys)
      pruneInactiveKeys(missingDirRetryAt, activeDirKeys)
    }
    if (earliestNextRetryAt !== undefined) {
      scheduleDirRetryAt(earliestNextRetryAt, opts?.retryFailed === true)
    } else if (opts?.retryFailed === true && dirRetryTimer !== undefined) {
      clearTimeout(dirRetryTimer)
      dirRetryTimer = undefined
      dirRetryDeadline = 0
    }
    return failedMessages
  }

  const deliverChange = (opts?: { readonly advanceDirRetry?: boolean }): void => {
    if (subscribers.size === 0) return
    const gen = watchGeneration
    syncWatchers({ retryFailed: true, advanceRetry: opts?.advanceDirRetry === true })
    if (subscribers.size === 0 || watchGeneration !== gen) return
    const stamp = observeWatchStamp(path)
    const staleSubs = [...subscribers].filter((sub) => !sub.closed && sub.lastStamp !== stamp)
    if (staleSubs.length === 0) {
      retryCount = 0
      return
    }
    const notifySubs: Subscriber[] = []
    for (const sub of staleSubs) {
      if (isPureSelfTransition(sub.lastStamp, stamp)) {
        sub.lastStamp = stamp
      } else {
        notifySubs.push(sub)
      }
    }
    if (notifySubs.length === 0) {
      retryCount = 0
      return
    }
    const loaded = read()
    if (subscribers.size === 0 || watchGeneration !== gen) return
    if (loaded.ok) {
      retryCount = 0
      for (const sub of notifySubs) {
        if (watchGeneration !== gen) break
        if (sub.closed || sub.lastStamp === loaded.stamp) continue
        if (isPureSelfTransition(sub.lastStamp, loaded.stamp)) {
          sub.lastStamp = loaded.stamp
          continue
        }
        sub.lastStamp = loaded.stamp
        safeNotifyChange(sub, loaded.preferences, loaded.stamp)
      }
      return
    }
    const afterStamp = observeWatchStamp(path)
    const transient = afterStamp !== stamp || loaded.error === MID_READ_CHANGED_ERROR
    if (transient) {
      if (retryCount < MAX_WATCH_READ_RETRIES) {
        retryCount += 1
        scheduleCheck(debounceMs)
        return
      }
      retryCount = 0
      for (const sub of notifySubs) {
        if (watchGeneration !== gen) break
        if (!sub.closed) safeNotifyError(sub, loaded.error)
      }
      if (watchGeneration === gen) scheduleCheck(Math.max(debounceMs * 4, 100))
      return
    }
    retryCount = 0
    for (const sub of notifySubs) {
      if (watchGeneration !== gen) break
      if (!sub.closed) {
        sub.lastStamp = afterStamp
        safeNotifyError(sub, loaded.error)
      }
    }
  }

  const syncWatchersForSubscriber = (sub: Subscriber): void => {
    const gen = watchGeneration
    const deliveredToSub = new Set<string>()
    const origOnError = sub.onError
    if (origOnError !== undefined) {
      ;(sub as { onError?: (error: string) => void }).onError = (message: string) => {
        deliveredToSub.add(message)
        origOnError(message)
      }
    }
    let activeErrors: ReadonlySet<string>
    try {
      activeErrors = syncWatchers({ retryFailed: true, advanceRetry: false, eagerProbe: true })
    } finally {
      if (origOnError !== undefined) {
        ;(sub as { onError?: (error: string) => void }).onError = origOnError
      }
    }
    for (const message of activeErrors) {
      if (sub.closed || subscribers.size === 0 || watchGeneration !== gen) break
      if (!deliveredToSub.has(message)) {
        safeNotifyError(sub, message)
      }
    }
  }

  const watchFile = (
    onChange: (preferences: UserPreferences, stamp: string | null) => void,
    onError?: (error: string) => void,
  ): (() => void) => {
    const currentStamp = observeWatchStamp(path)
    const lastObserved = getLastObservedStamp()
    const sub: Subscriber = {
      onChange,
      ...(onError === undefined ? {} : { onError }),
      lastStamp: lastObserved !== undefined ? lastObserved : currentStamp,
      closed: false,
    }
    const isFirst = subscribers.size === 0
    let gen = watchGeneration
    if (isFirst) {
      let realPrimary: string
      try {
        const targetPrimaryDir = canonicalizePath(primaryDir)
        mkdirSync(targetPrimaryDir, { recursive: true, mode: 0o700 })
        realPrimary = realpathSync(primaryDir)
      } catch (error) {
        safeNotifyError(sub, error instanceof Error ? error.message : String(error))
        return () => {}
      }
      subscribers.add(sub)
      gen = watchGeneration
      syncWatchers()
      if (watchGeneration !== gen || sub.closed) {
        return () => {}
      }
      if (!watchedDirs.has(realPrimary)) {
        subscribers.delete(sub)
        closeAllWatchers()
        safeNotifyError(sub, `无法监听偏好目录（${primaryDir}）`)
        return () => {}
      }
      // 主目录挂接成功后再对非主目录（如符号链接目标目录）补跑错误上报、重放与退避重试
      syncWatchersForSubscriber(sub)
    } else {
      subscribers.add(sub)
      gen = watchGeneration
      syncWatchersForSubscriber(sub)
    }
    if (watchGeneration === gen && subscribers.size > 0 && pollMs > 0 && pollTimer === undefined) {
      pollTimer = setInterval(() => {
        if (subscribers.size === 0 || watchTimer !== undefined) return
        deliverChange({ advanceDirRetry: false })
      }, pollMs)
      pollTimer.unref?.()
    }
    if (watchGeneration === gen && !sub.closed && subscribers.size > 0) {
      const latestStamp = observeWatchStamp(path)
      const waitingOnDirBackoff =
        dirRetryTimer !== undefined &&
        latestStamp !== null &&
        latestStamp.startsWith(WATCH_ERROR_STAMP_PREFIX)
      if (sub.lastStamp !== latestStamp && !waitingOnDirBackoff) {
        scheduleCheck(0)
      }
    }

    return () => {
      if (sub.closed) return
      sub.closed = true
      subscribers.delete(sub)
      if (subscribers.size === 0) closeAllWatchers()
    }
  }

  const advanceSelfStamp = (preStamp: string | null, stamp: string): void => {
    for (const sub of subscribers) {
      if (!sub.closed && (sub.lastStamp === preStamp || isPureSelfTransition(sub.lastStamp, stamp))) {
        sub.lastStamp = stamp
      }
    }
  }

  return {
    watch: watchFile,
    advanceSelfStamp,
  }
}
