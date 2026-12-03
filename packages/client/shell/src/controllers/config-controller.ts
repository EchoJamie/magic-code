import type { Command, StatusLineCell, StatusLineConfig } from '@magic/contracts'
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
import { THEME_PRESETS, type ThemeMode, type ThemePreset } from '../theme/tokens.ts'
import { openPicker, picked, type ShellView, type ToastState } from '../view.ts'

export const CONFIG_SPACE_TOGGLES = new Set(['motion', 'turnDuration', 'voice', 'theme'])

const THEME_CYCLE: readonly {
  readonly preset: ThemePreset
  readonly mode: ThemeMode
  readonly label: string
}[] = [
  { preset: 'crisp-obsidian', mode: 'auto', label: 'Crisp Obsidian · Auto' },
  { preset: 'warm-carbon', mode: 'auto', label: 'Warm Carbon · Auto' },
  { preset: 'deep-ink', mode: 'auto', label: 'Deep Ink · Auto' },
  { preset: 'crisp-obsidian', mode: 'light', label: 'Crisp Obsidian · Light' },
  { preset: 'crisp-obsidian', mode: 'dark', label: 'Crisp Obsidian · Dark' },
  { preset: 'crisp-obsidian', mode: 'ansi', label: 'Crisp Obsidian · ANSI' },
]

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
  readonly paths: ConfigPaths
  readonly evidenceLines: () => readonly string[]
}

/**
 * `/config` & `/statusline` inline panel controller: owns filter state, theme cycling,
 * Space/Enter toggles, and drill-down routing for settings screens.
 */
export function createConfigController(deps: ConfigControllerDeps) {
  let configQuery = ''

  const configInput = (): Parameters<typeof configRows>[0] => {
    const view = deps.getView()
    return {
      paths: deps.paths,
      models: view.models,
      current: view.modelCurrent,
      mcp: view.mcp,
      web: view.web,
      statusLine: view.statusLine,
      themePreset: view.themePreset,
      themeMode: view.themeMode,
      reducedMotion: view.reducedMotion,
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

  const toggleReducedMotion = (): void => {
    deps.send({ type: 'prefs.set', reducedMotion: !deps.getView().reducedMotion })
  }

  const toggleVoiceInput = (): void => {
    deps.send({ type: 'prefs.set', voice: !deps.getView().voiceEnabled })
  }

  const cycleTheme = (): void => {
    const view = deps.getView()
    const currentIndex = THEME_CYCLE.findIndex(
      (item) => item.preset === view.themePreset && item.mode === view.themeMode,
    )
    const next = THEME_CYCLE[(currentIndex + 1) % THEME_CYCLE.length] ?? THEME_CYCLE[0]!
    deps.commit({
      ...view,
      themePreset: next.preset,
      themeMode: next.mode,
      toast: { message: `Theme: ${next.label}`, tone: 'ok' },
    })
    refreshConfigPicker()
  }

  const selectConfigRow = (value: string): void => {
    const view = deps.getView()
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
    if (value === 'turnDuration') {
      deps.send({ type: 'prefs.set', turnDuration: view.turnDuration === 'active' ? 'elapsed' : 'active' })
      return
    }
    if (value === 'motion') {
      if (isOverlayRoute(view.dock, 'config')) deps.enterLayer()
      toggleReducedMotion()
      return
    }
    if (value === 'voice') {
      if (isOverlayRoute(view.dock, 'config')) deps.enterLayer()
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
    const lines = configPathLines(deps.paths)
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
    toggleReducedMotion,
    toggleVoiceInput,
    cycleTheme,
    selectConfigRow,
    themeSummary: (preset: ThemePreset, mode: ThemeMode): string => `${THEME_PRESETS[preset].label} (${mode})`,
  }
}
