import type { Command, PreferencesPatch, SpinnerStyle, StatusLineCell, StatusLineConfig, ThemeModeChoice, ThemePresetChoice } from '@magic/protocol'
import {
  CONFIG_SPACE_TOGGLES,
  STATUSLINE_COLOR_ACTION,
  STATUS_LINE_DEFAULT,
  configHint,
  configPathLines,
  configRows,
  statusLineColorOf,
  statusLineHint,
  statusLineRows,
  type ConfigPaths,
} from '../boards/settings/config.ts'
import { createVoiceEditor } from '../boards/settings/voice-config.ts'
import type { createPrompt } from '../prompt.ts'
import { CONFIG_READINGS } from '../shell-commands.ts'
import { STATUSLINE_TITLE } from '../shell-status.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import type { PickerRow, ShellView, ToastState } from '../view.ts'
import { isTargetOffline, openPicker, picked } from '../view.ts'

export { CONFIG_SPACE_TOGGLES }

/** 循环切换的下一档——`cyclic` 泛指「回车在几档里转圈」的那些行（主题/明暗/动效图标）。 */
function nextOf<T>(choices: readonly T[], current: T): T {
  const at = choices.indexOf(current)
  return choices[(at + 1) % choices.length] ?? choices[0] as T
}

export type PreferencesUpdateInput = PreferencesPatch | ((currentView: ShellView) => PreferencesPatch)

export type ConfigControllerDeps = {
  readonly isConnected: () => boolean
  readonly settingsOnly?: boolean | undefined
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly updatePreferences: (patch: PreferencesUpdateInput, done?: (error?: string) => void) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly enterLayer: () => void
  readonly setWaiting: (next: 'session' | 'mcp' | 'web' | 'skills' | 'config' | null) => void
  readonly setMcpServer: (server: string) => void
  readonly cancelModelsOpen: () => void
  readonly openModelSettings: () => void
  readonly paths: ConfigPaths | (() => ConfigPaths)
  readonly evidenceLines: () => readonly string[]
}

/**
 * `/config` & `/statusline` inline panel controller: owns filter state, theme cycling,
 * Space/Enter toggles, and drill-down routing for settings screens.
 */
export function createConfigController(deps: ConfigControllerDeps) {
  let voiceEditor: ReturnType<typeof createVoiceEditor> | undefined
  let configQuery = ''
  let needsEngineRefresh = false
  let skipModelListOnRestore = false

  const resolvedPaths = (): ConfigPaths => (typeof deps.paths === 'function' ? deps.paths() : deps.paths)

  const engineUnavailableOf = (targetView: ShellView): string | undefined => {
    if (!deps.isConnected()) {
      return deps.settingsOnly === true ? '未连接会话' : 'Engine 未连接 · Ctrl+R 重连'
    }
    if (isTargetOffline(targetView)) {
      return targetView.targetStatus?.state === 'reconnecting' ? '远端重连中' : '远端已离线 · Ctrl+R 重连'
    }
    return undefined
  }

  const configInput = (targetView: ShellView = deps.getView()): Parameters<typeof configRows>[0] => ({
    paths: resolvedPaths(),
    models: targetView.models,
    current: targetView.modelCurrent,
    mcp: targetView.mcp,
    web: targetView.web,
    statusLine: targetView.statusLine,
    themePreset: targetView.themePreset,
    themeMode: targetView.themeMode,
    spinnerStyle: targetView.spinnerStyle,
    voice: targetView.voiceEnabled,
    voiceConfig: targetView.voiceConfig,
    turnDuration: targetView.turnDuration,
    inputMode: targetView.inputMode,
    engineUnavailable: engineUnavailableOf(targetView),
    filter: configQuery,
  })

  const buildConfigView = (from: ShellView): ShellView => {
    configQuery = ''
    needsEngineRefresh = !deps.isConnected() || isTargetOffline(from)
    skipModelListOnRestore = false
    const rows = configRows(configInput(from))
    return openPicker(from, {
      source: 'config',
      selected: 0,
      rows,
      filter: configQuery,
      filterCaret: 0,
      hint: configHint({ filter: configQuery, shown: rows.length }),
    })
  }

  const openConfigPicker = (): void => {
    deps.commit(buildConfigView(deps.getView()))
  }

  const refreshedConfigView = (view: ShellView): ShellView => {
    if (voiceEditor && view.dock.kind === 'picker' && view.dock.picker.source === 'voice-config') {
      return openPicker(view, voiceEditor.picker(view, view.dock.picker.selected))
    }
    if (!isOverlayRoute(view.dock, 'config')) return view
    const held = picked(view)?.value
    const rows = configRows(configInput(view))
    const at = held === undefined ? 0 : rows.findIndex((row) => row.value === held)
    const filterCaret = view.dock.kind === 'picker' && view.dock.picker.filterCaret !== undefined
      ? Math.min(view.dock.picker.filterCaret, configQuery.length)
      : configQuery.length

    return openPicker(view, {
      source: 'config',
      selected: at === -1 ? 0 : at,
      rows,
      filter: configQuery,
      filterCaret,
      hint: configHint({ filter: configQuery, shown: rows.length }),
    })
  }

  const refreshConfigPicker = (): void => {
    const view = deps.getView()
    const next = refreshedConfigView(view)
    if (next !== view) deps.commit(next)
  }

  const buildStatusLineView = (view: ShellView, selected = 0): ShellView => {
    const rows = statusLineRows({ config: view.statusLine })
    return openPicker(view, {
      source: 'statusline',
      selected: Math.min(Math.max(selected, 0), rows.length - 1),
      rows,
      title: STATUSLINE_TITLE,
      hint: statusLineHint(),
    })
  }

  const openStatusLinePicker = (selected = 0): void => {
    deps.commit(buildStatusLineView(deps.getView(), selected))
  }

  const statusLineOfView = (currentView: ShellView): StatusLineConfig =>
    currentView.statusLine ?? { cells: [...STATUS_LINE_DEFAULT] }

  const toggleStatusLine = (value: string): void => {
    deps.updatePreferences((currentView) => {
      const config = statusLineOfView(currentView)
      if (value === STATUSLINE_COLOR_ACTION) {
        return { statusLine: { ...config, color: !statusLineColorOf(config) } }
      }
      const key = value as StatusLineCell
      const cells = config.cells.includes(key)
        ? config.cells.filter((one) => one !== key)
        : [...config.cells, key]
      return { statusLine: { ...config, cells } }
    })
  }

  const toggleVoiceInput = (): void => {
    deps.updatePreferences((currentView) => ({ voice: !currentView.voiceEnabled }))
  }

  const showVoiceEditor = (selected: number, error?: string): void => {
    const view = deps.getView()
    if (!voiceEditor) return
    deps.commit(openPicker(view, voiceEditor.picker(view, selected, error)))
  }

  const selectVoiceRow = (row: PickerRow, prompt: ReturnType<typeof createPrompt>, popLayer: () => void): void => {
    const view = deps.getView()
    if (!voiceEditor || voiceEditor.saving || view.dock.kind !== 'picker') return
    if (row.value === 'save') {
      const editor = voiceEditor
      const selected = view.dock.picker.selected
      editor.saving = true
      deps.updatePreferences(editor.patch(), (error) => {
        editor.saving = false
        // 保存期间可按 Esc 退出，回执只操作发起保存的表单。
        if (editor !== voiceEditor || !isOverlayRoute(deps.getView().dock, 'voice-config')) return
        if (error !== undefined) showVoiceEditor(selected, error)
        else popLayer()
      })
      return
    }
    const ask = voiceEditor.edit(view, row.value, popLayer)
    if (!ask) return showVoiceEditor(view.dock.picker.selected)
    deps.enterLayer()
    prompt.open(ask)
  }

  const cycleTheme = (): void => {
    deps.updatePreferences((currentView) => ({
      theme: {
        preset: nextOf<ThemePresetChoice>(
          ['crisp-obsidian', 'warm-carbon', 'deep-ink'],
          currentView.themePreset,
        ),
      },
    }))
  }

  const cycleThemeMode = (): void => {
    deps.updatePreferences((currentView) => ({
      theme: {
        mode: nextOf<ThemeModeChoice>(
          ['auto', 'light', 'dark'],
          currentView.themeMode === 'ansi' || currentView.themeMode === 'no-color' ? 'auto' : currentView.themeMode,
        ),
      },
    }))
  }

  const cycleSpinnerStyle = (): void => {
    deps.updatePreferences((currentView) => ({
      motionStyle: nextOf<SpinnerStyle>(
        ['starburst', 'dots', 'breathe', 'off'],
        currentView.spinnerStyle,
      ),
    }))
  }

  const selectConfigRow = (value: string): void => {
    const view = deps.getView()
    if ((value === 'model' || value === 'mcp' || value === 'web') && !deps.isConnected()) {
      const label = value === 'model' ? '模型与连接' : value === 'mcp' ? '外部工具' : '网页查询与搜索'
      const message = deps.settingsOnly === true
        ? `集群管理界面未连接会话服务，无法打开「${label}」；本机偏好可直接修改`
        : `Engine 未连接，无法打开「${label}」；本机偏好可直接修改，按 Ctrl+R 重连`
      deps.showToast(message, 'warn')
      return
    }
    if ((value === 'model' || value === 'mcp' || value === 'web') && isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      const label = value === 'model' ? '模型与连接' : value === 'mcp' ? '外部工具' : '网页查询与搜索'
      deps.showToast(`远端节点 ${nodeName} ${stateText}，无法打开「${label}」；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    if (value === 'model') {
      deps.openModelSettings()
      return
    }
    if (value === 'statusLine') {
      deps.enterLayer()
      openStatusLinePicker()
      return
    }
    if (value === 'theme') {
      cycleTheme()
      return
    }
    if (value === 'mode') {
      cycleThemeMode()
      return
    }
    if (value === 'motion') {
      cycleSpinnerStyle()
      return
    }
    if (value === 'turnDuration') {
      deps.updatePreferences((currentView) => ({
        turnDuration: currentView.turnDuration === 'active' ? 'elapsed' : 'active',
      }))
      return
    }
    if (value === 'inputMode') {
      deps.updatePreferences((currentView) => ({
        inputMode: currentView.inputMode === 'insert' ? 'queue' : 'insert',
      }))
      return
    }
    if (value === 'voice') {
      voiceEditor = createVoiceEditor()
      deps.enterLayer()
      showVoiceEditor(0)
      return
    }
    if (value === 'mcp') {
      deps.enterLayer()
      deps.cancelModelsOpen()
      deps.setWaiting('mcp')
      deps.setMcpServer('')
      deps.send({ type: 'mcp.list' })
      return
    }
    if (value === 'web') {
      deps.enterLayer()
      deps.cancelModelsOpen()
      deps.setWaiting('web')
      deps.send({ type: 'model.list' })
      deps.send({ type: 'web.list' })
      return
    }
    const lines = configPathLines(resolvedPaths())
    deps.enterLayer()
    deps.commit(
      openPicker(view, {
        source: 'paths-info',
        title: '数据与工作区',
        rows: [{ label: '返回', meta: '', value: 'back', current: false, oneLine: true }],
        selected: 0,
        detail: [...lines, ...deps.evidenceLines()],
        hint: 'Esc 返回',
      }),
    )
  }

  const fetchConfigReadings = (skipModelList = false): void => {
    const view = deps.getView()
    if (!deps.isConnected() || isTargetOffline(view) || deps.settingsOnly === true) return
    needsEngineRefresh = false
    skipModelListOnRestore = false
    for (const one of CONFIG_READINGS) {
      if (skipModelList && one.command.type === 'model.list') continue
      deps.send(one.command)
    }
  }

  const markEngineDisconnected = (): void => {
    needsEngineRefresh = true
    skipModelListOnRestore = false
  }

  return {
    getQuery: () => configQuery,
    setQuery: (next: string) => {
      configQuery = next
      refreshConfigPicker()
    },
    buildConfigView,
    refreshedConfigView,
    buildStatusLineView,
    openConfigPicker,
    refreshConfigPicker,
    markEngineDisconnected,
    onEngineDisconnected: () => {
      markEngineDisconnected()
      refreshConfigPicker()
    },
    refreshConfigOnReconnect: (opts?: { readonly skipModelList?: boolean; readonly skipRepaint?: boolean }) => {
      if (!isOverlayRoute(deps.getView().dock, 'config')) {
        if (needsEngineRefresh && opts?.skipModelList === true) skipModelListOnRestore = true
        return
      }
      if (opts?.skipRepaint !== true) refreshConfigPicker()
      fetchConfigReadings(opts?.skipModelList === true)
    },
    refreshConfigOnRestore: () => {
      refreshConfigPicker()
      if (needsEngineRefresh && isOverlayRoute(deps.getView().dock, 'config')) {
        fetchConfigReadings(skipModelListOnRestore)
      }
    },
    openStatusLinePicker,
    toggleStatusLine,
    toggleVoiceInput,
    showVoiceEditor,
    selectVoiceRow,
    clearVoiceEditor: () => { voiceEditor = undefined },
    cycleTheme,
    selectConfigRow,
  }
}
