import type { Command, SpinnerStyle, StatusLineCell, StatusLineConfig, ThemeModeChoice, ThemePresetChoice } from '@magic/contracts'
import {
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
import { STATUSLINE_TITLE } from '../shell-status.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import type { ShellView, ToastState } from '../view.ts'
import { isTargetOffline, openPicker, picked } from '../view.ts'

export const CONFIG_SPACE_TOGGLES = new Set(['motion', 'turnDuration', 'voice', 'theme', 'mode'])

/** 循环切换的下一档——`cyclic` 泛指「回车在几档里转圈」的那些行（主题/明暗/动效图标）。 */
function nextOf<T>(choices: readonly T[], current: T): T {
  const at = choices.indexOf(current)
  return choices[(at + 1) % choices.length] ?? choices[0] as T
}

export type ConfigControllerDeps = {
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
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
  let configQuery = ''

  const resolvedPaths = (): ConfigPaths => (typeof deps.paths === 'function' ? deps.paths() : deps.paths)

  const configInput = (): Parameters<typeof configRows>[0] => {
    const view = deps.getView()
    return {
      paths: resolvedPaths(),
      models: view.models,
      current: view.modelCurrent,
      mcp: view.mcp,
      web: view.web,
      statusLine: view.statusLine,
      themePreset: view.themePreset,
      themeMode: view.themeMode,
      spinnerStyle: view.spinnerStyle,
      voice: view.voiceEnabled,
      turnDuration: view.turnDuration,
      filter: configQuery,
    }
  }

  const openConfigPicker = (): void => {
    configQuery = ''
    const rows = configRows(configInput())
    deps.commit(
      openPicker(deps.getView(), {
        source: 'config',
        selected: 0,
        rows,
        filter: configQuery,
        hint: configHint({ filter: configQuery, shown: rows.length }),
      }),
    )
  }

  const refreshConfigPicker = (): void => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'config')) return
    const held = picked(view)?.value
    const rows = configRows(configInput())
    const at = held === undefined ? 0 : rows.findIndex((row) => row.value === held)

    deps.commit(
      openPicker(view, {
        source: 'config',
        selected: at === -1 ? 0 : at,
        rows,
        filter: configQuery,
        hint: configHint({ filter: configQuery, shown: rows.length }),
      }),
    )
  }

  const openStatusLinePicker = (selected = 0): void => {
    const view = deps.getView()
    const rows = statusLineRows({ config: view.statusLine })
    deps.commit(
      openPicker(view, {
        source: 'statusline',
        selected: Math.min(Math.max(selected, 0), rows.length - 1),
        rows,
        title: STATUSLINE_TITLE,
        hint: statusLineHint(),
      }),
    )
  }

  const statusLineNow = (): StatusLineConfig => deps.getView().statusLine ?? { cells: [...STATUS_LINE_DEFAULT] }

  const changeStatusLine = (next: StatusLineConfig): void => {
    deps.send({ type: 'prefs.set', statusLine: next })
  }

  const toggleStatusLine = (value: string): void => {
    const config = statusLineNow()
    if (value === STATUSLINE_COLOR_ACTION) {
      changeStatusLine({ ...config, color: !statusLineColorOf(config) })
      return
    }
    const key = value as StatusLineCell
    const cells = config.cells.includes(key)
      ? config.cells.filter((one) => one !== key)
      : [...config.cells, key]
    changeStatusLine({ ...config, cells })
  }

  const toggleVoiceInput = (): void => {
    deps.send({ type: 'prefs.set', voice: !deps.getView().voiceEnabled })
  }

  const cycleTheme = (): void => {
    const view = deps.getView()
    // 预设循环切（三档）——**落盘**（发 `prefs.set`）：重启不作废。回话（`prefs.state`）
    // 把 view 与屏上那一行落定；回执那一句「已更新：主题」由它带。
    const preset = nextOf<ThemePresetChoice>(
      ['crisp-obsidian', 'warm-carbon', 'deep-ink'],
      view.themePreset,
    )
    deps.send({ type: 'prefs.set', theme: { preset } })
    refreshConfigPicker()
  }

  const cycleThemeMode = (): void => {
    const view = deps.getView()
    // 明暗循环切（auto → light → dark）——同样落盘。
    const mode = nextOf<ThemeModeChoice>(
      ['auto', 'light', 'dark'],
      view.themeMode === 'ansi' || view.themeMode === 'no-color' ? 'auto' : view.themeMode,
    )
    deps.send({ type: 'prefs.set', theme: { mode } })
    refreshConfigPicker()
  }

  const cycleSpinnerStyle = (): void => {
    const view = deps.getView()
    // 动效图标四档（星芒 → 点阵 → 呼吸 → 无）——**缺省动效开着**（`starburst`）。
    const style = nextOf<SpinnerStyle>(
      ['starburst', 'dots', 'breathe', 'off'],
      view.spinnerStyle,
    )
    deps.send({ type: 'prefs.set', motionStyle: style })
    refreshConfigPicker()
  }

  const selectConfigRow = (value: string): void => {
    const view = deps.getView()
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
      deps.send({ type: 'prefs.set', turnDuration: view.turnDuration === 'active' ? 'elapsed' : 'active' })
      return
    }
    if (value === 'voice') {
      toggleVoiceInput()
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

  return {
    getQuery: () => configQuery,
    setQuery: (next: string) => {
      configQuery = next
      refreshConfigPicker()
    },
    openConfigPicker,
    refreshConfigPicker,
    openStatusLinePicker,
    toggleStatusLine,
    toggleVoiceInput,
    cycleTheme,
    selectConfigRow,
  }
}
