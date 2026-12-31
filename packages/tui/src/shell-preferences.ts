/**
 * 会话壳偏好设置管理：视图快照导出、偏好投影回写、串行落盘队列及文件热重载代次协调。
 */
import {
  applyPreferencesPatch,
  formatPreferencesPatchSummary,
  publicVoiceConfig,
  type UserPreferences,
} from '@magic/protocol'
import type { ConfigControllerDeps } from './controllers/config-controller.ts'
import type { PreferencesPort, PreferencesUpdateResult } from './preferences-store.ts'
import { isOverlayRoute } from './store/overlaySlice.ts'
import { appendReceipt, picked, type ShellView, type ToastState } from './view.ts'

export type ShellPreferencesDeps = {
  readonly preferences?: PreferencesPort | undefined
  readonly initialVoiceConfig?: UserPreferences['voice'] | undefined
  readonly isDisposed: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly buildStatusLineView: (next: ShellView, selected: number) => ShellView
  readonly refreshedConfigView: (next: ShellView) => ShellView
  readonly setInputMode: (mode: NonNullable<UserPreferences['inputMode']>) => void
}

export type ShellPreferences = {
  readonly applyToView: (prefs: UserPreferences, note?: string, explicitThemeMode?: boolean) => void
  readonly update: ConfigControllerDeps['updatePreferences']
  readonly startWatch: () => void
  readonly clearPending: () => void
  readonly stopWatch: () => void
}

/** 从当前视图与内存语音配置抽取可打补丁的最小偏好快照（无持久化存储时兜底使用）。 */
export function snapshotPreferencesFromView(
  view: ShellView,
  inMemoryVoice: UserPreferences['voice'],
): UserPreferences {
  return {
    ...(view.statusLine === undefined ? {} : { statusLine: view.statusLine }),
    theme: {
      ...(view.themePreset === 'crisp-obsidian' ? {} : { preset: view.themePreset }),
      ...(view.themeMode === 'auto' || view.themeMode === 'ansi' || view.themeMode === 'no-color'
        ? {}
        : { mode: view.themeMode }),
    },
    ...(view.spinnerStyle === 'starburst' ? {} : { motion: { style: view.spinnerStyle } }),
    ...(view.turnDuration === 'elapsed' ? {} : { turnDuration: view.turnDuration }),
    ...(view.inputMode === 'queue' ? {} : { inputMode: view.inputMode }),
    ...(inMemoryVoice ? { voice: inMemoryVoice } : {}),
    ...(view.voiceEnabled ? { experimental: { voice: true } } : {}),
  }
}

/** 创建偏好设置协调器：保证连续修改按上一笔落定视图串行执行，并避免覆盖并发热重载结果。 */
export function createShellPreferences(deps: ShellPreferencesDeps): ShellPreferences {
  let inMemoryVoice: UserPreferences['voice'] = deps.initialVoiceConfig
  let watchGeneration = 0
  const pendingUpdates: Parameters<ConfigControllerDeps['updatePreferences']>[] = []
  let unwatch: (() => void) | undefined

  const applyToView = (prefs: UserPreferences, note?: string, explicitThemeMode = false): void => {
    const current = deps.getView()
    const held = isOverlayRoute(current.dock, 'statusline')
      ? 'statusline'
      : isOverlayRoute(current.dock, 'config', 'voice-config')
        ? 'config'
        : null
    const nextInputMode = prefs.inputMode ?? 'queue'
    const nextThemeMode =
      prefs.theme?.mode ??
      (!explicitThemeMode && (current.themeMode === 'ansi' || current.themeMode === 'no-color')
        ? current.themeMode
        : 'auto')

    let next: ShellView = {
      ...current,
      statusLine: prefs.statusLine,
      themePreset: prefs.theme?.preset ?? 'crisp-obsidian',
      themeMode: nextThemeMode,
      spinnerStyle: prefs.motion?.style ?? 'starburst',
      voiceEnabled: prefs.experimental?.voice === true,
      voiceConfig: publicVoiceConfig(prefs.voice, process.env),
      turnDuration: prefs.turnDuration ?? 'elapsed',
      inputMode: nextInputMode,
    }

    if (held === 'statusline') {
      const selected =
        picked(current)?.value === undefined ? 0 : current.dock.kind === 'picker' ? current.dock.picker.selected : 0
      next = deps.buildStatusLineView(next, selected)
    } else if (held === 'config') {
      next = deps.refreshedConfigView(next)
    }

    if (note !== undefined) next = appendReceipt(next, note)
    deps.commit(next)
    deps.setInputMode(nextInputMode)
  }

  const drainQueue = async (store: PreferencesPort): Promise<void> => {
    // 队首保留到保存完成，确保连续切换始终基于上一笔生效后的视图计算补丁。
    while (pendingUpdates.length > 0) {
      const [input, done] = pendingUpdates[0]!
      const genAtStart = watchGeneration
      let summary = '偏好'
      let result: PreferencesUpdateResult | undefined
      let failure: string | undefined
      try {
        const patch = typeof input === 'function' ? input(deps.getView()) : input
        summary = formatPreferencesPatchSummary(patch) || '偏好'
        result = await store.update(patch)
        if (deps.isDisposed()) return
        if (!result.ok) failure = result.reason
        const explicitThemeMode = result.ok && patch.theme?.mode !== undefined
        if (watchGeneration !== genAtStart) {
          const latest = store.read()
          if (latest.ok) applyToView(latest.preferences, result.note, explicitThemeMode)
          else deps.commit(appendReceipt(deps.getView(), `${result.note}；但重新读取偏好文件失败：${latest.error}`))
        } else if (result.preferences !== undefined) {
          applyToView(result.preferences, result.note, explicitThemeMode)
        } else {
          deps.commit(appendReceipt(deps.getView(), result.note))
        }
      } catch (error) {
        if (deps.isDisposed()) return
        const reason = error instanceof Error ? error.message : String(error)
        if (!result) failure = reason
        deps.commit(appendReceipt(deps.getView(), `${summary}${result ? '状态同步失败' : '没改成'}——${reason}`))
      }
      done?.(failure)
      pendingUpdates.shift()
    }
  }

  const update: ConfigControllerDeps['updatePreferences'] = (input, done) => {
    if (deps.isDisposed()) return
    if (deps.preferences !== undefined) {
      pendingUpdates.push([input, done])
      if (pendingUpdates.length === 1) void drainQueue(deps.preferences)
      return
    }
    const patch = typeof input === 'function' ? input(deps.getView()) : input
    const raw = snapshotPreferencesFromView(deps.getView(), inMemoryVoice) as Record<string, unknown>
    const applied = applyPreferencesPatch(raw, patch, 'preferences.json')
    const summary = formatPreferencesPatchSummary(patch) || '偏好'
    if (applied.ok) {
      inMemoryVoice = applied.preferences.voice
      applyToView(applied.preferences, `已更新：${summary}`, patch.theme?.mode !== undefined)
    } else {
      deps.commit(appendReceipt(deps.getView(), `${summary}没改成——${applied.reason}`))
    }
    done?.(applied.ok ? undefined : applied.reason)
  }

  const startWatch = (): void => {
    unwatch = deps.preferences?.watch?.(
      (prefs) => {
        if (!deps.isDisposed()) {
          watchGeneration += 1
          applyToView(prefs)
        }
      },
      (error) => {
        if (!deps.isDisposed()) deps.showToast(`偏好文件热加载失败：${error}`, 'warn')
      },
    )
  }

  return {
    applyToView,
    update,
    startWatch,
    clearPending: () => {
      pendingUpdates.length = 0
    },
    stopWatch: () => {
      unwatch?.()
    },
  }
}
