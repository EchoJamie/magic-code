import type {
  ExperimentalConfig,
  MotionConfig,
  SpinnerStyle,
  StatusLineCell,
  StatusLineConfig,
  ThemeConfig,
  ThemeModeChoice,
  ThemePresetChoice,
  UserPreferences,
} from './config.ts'

/** 配置或偏好校验失败。 */
export class ConfigError extends Error {
  readonly path: string

  constructor(path: string, message: string) {
    super(path === '' ? message : `${message}（${path}）`)
    this.name = 'ConfigError'
    this.path = path
  }
}

export type LoadedPreferences = {
  /** 实际读的偏好文件路径（已展开的绝对路径）。 */
  readonly path: string
  /** 已校验的个人／界面偏好。 */
  readonly preferences: UserPreferences
  /** 加载时的文件指纹；null 明确表示文件不存在。 */
  readonly stamp?: string | null
}

function asObject(value: unknown, path: string, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(path, `${field} 须是对象`)
  }
  return value as Record<string, unknown>
}

function asStatusLine(value: unknown, path: string): StatusLineConfig {
  const raw = asObject(value, path, 'statusLine')
  const cells = raw['cells']
  if (!Array.isArray(cells) || cells.some((cell) => !['session', 'model', 'reasoning', 'context', 'workspace', 'branch'].includes(cell))) {
    throw new ConfigError(path, 'statusLine.cells 须是状态行字段数组')
  }
  if (raw['color'] !== undefined && typeof raw['color'] !== 'boolean') {
    throw new ConfigError(path, 'statusLine.color 须是布尔值')
  }
  return { cells: cells as StatusLineCell[], ...(raw['color'] === undefined ? {} : { color: raw['color'] as boolean }) }
}

function asExperimental(value: unknown, path: string): ExperimentalConfig {
  const raw = asObject(value, path, 'experimental')
  if (raw['voice'] !== undefined && typeof raw['voice'] !== 'boolean') {
    throw new ConfigError(path, 'experimental.voice 须是布尔值')
  }
  return raw['voice'] === undefined ? {} : { voice: raw['voice'] as boolean }
}

function asMotion(value: unknown, path: string): MotionConfig {
  const raw = asObject(value, path, 'motion')
  if (raw['style'] !== undefined && !['starburst', 'dots', 'breathe', 'off'].includes(String(raw['style']))) {
    throw new ConfigError(path, 'motion.style 须是 starburst / dots / breathe / off 之一')
  }
  return raw['style'] === undefined ? {} : { style: raw['style'] as SpinnerStyle }
}

function asTheme(value: unknown, path: string): ThemeConfig {
  const raw = asObject(value, path, 'theme')
  if (raw['preset'] !== undefined && !['crisp-obsidian', 'warm-carbon', 'deep-ink'].includes(String(raw['preset']))) {
    throw new ConfigError(path, 'theme.preset 须是 crisp-obsidian / warm-carbon / deep-ink 之一')
  }
  if (raw['mode'] !== undefined && !['auto', 'light', 'dark'].includes(String(raw['mode']))) {
    throw new ConfigError(path, 'theme.mode 须是 auto / light / dark 之一')
  }
  const section: { preset?: ThemePresetChoice; mode?: ThemeModeChoice } = {}
  if (raw['preset'] !== undefined) section['preset'] = raw['preset'] as ThemePresetChoice
  if (raw['mode'] !== undefined) section['mode'] = raw['mode'] as ThemeModeChoice
  return section
}

/** 读盘和局部保存共用的零 I/O 偏好形制校验；未知顶层键保留但不参与行为。 */
export function parsePreferences(parsed: unknown, path: string): LoadedPreferences {
  const raw = asObject(parsed, path, '偏好配置根')
  const statusLine = raw['statusLine'] === undefined ? undefined : asStatusLine(raw['statusLine'], path)
  const motion = raw['motion'] === undefined ? undefined : asMotion(raw['motion'], path)
  const theme = raw['theme'] === undefined ? undefined : asTheme(raw['theme'], path)
  const experimental = raw['experimental'] === undefined ? undefined : asExperimental(raw['experimental'], path)
  if (raw['turnDuration'] !== undefined && raw['turnDuration'] !== 'elapsed' && raw['turnDuration'] !== 'active') {
    throw new ConfigError(path, 'turnDuration 须是 elapsed / active')
  }
  if (raw['inputMode'] !== undefined && raw['inputMode'] !== 'queue' && raw['inputMode'] !== 'insert') {
    throw new ConfigError(path, 'inputMode 须是 queue / insert')
  }

  return {
    path,
    preferences: {
      ...(statusLine === undefined ? {} : { statusLine }),
      ...(theme === undefined ? {} : { theme }),
      ...(motion === undefined ? {} : { motion }),
      ...(raw['turnDuration'] === undefined ? {} : { turnDuration: raw['turnDuration'] as 'elapsed' | 'active' }),
      ...(raw['inputMode'] === undefined ? {} : { inputMode: raw['inputMode'] as 'queue' | 'insert' }),
      ...(experimental === undefined ? {} : { experimental }),
    },
  }
}
