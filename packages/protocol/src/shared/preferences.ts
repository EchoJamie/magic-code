import type {
  ExperimentalConfig,
  InputMode,
  MotionConfig,
  SpinnerStyle,
  StatusLineCell,
  StatusLineConfig,
  ThemeConfig,
  ThemeModeChoice,
  ThemePresetChoice,
  TurnDurationMode,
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

const STATUS_LINE_CELL_SET: ReadonlySet<string> = new Set([
  'session',
  'model',
  'reasoning',
  'context',
  'workspace',
  'branch',
])
const SPINNER_STYLE_SET: ReadonlySet<string> = new Set(['starburst', 'dots', 'breathe', 'off'])
const THEME_PRESET_SET: ReadonlySet<string> = new Set(['crisp-obsidian', 'warm-carbon', 'deep-ink'])
const THEME_MODE_SET: ReadonlySet<string> = new Set(['auto', 'light', 'dark'])

function asObject(value: unknown, path: string, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(path, `${field} 须是对象`)
  }
  return value as Record<string, unknown>
}

function asStatusLine(value: unknown, path: string): StatusLineConfig {
  const raw = asObject(value, path, 'statusLine')
  const cells = raw['cells']
  if (!Array.isArray(cells) || !cells.every((cell): cell is StatusLineCell => typeof cell === 'string' && STATUS_LINE_CELL_SET.has(cell))) {
    throw new ConfigError(path, 'statusLine.cells 须是状态行字段数组')
  }
  if (new Set(cells).size !== cells.length) {
    throw new ConfigError(path, 'statusLine.cells 不能包含重复字段')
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
  if (raw['style'] !== undefined && (typeof raw['style'] !== 'string' || !SPINNER_STYLE_SET.has(raw['style']))) {
    throw new ConfigError(path, 'motion.style 须是 starburst / dots / breathe / off 之一')
  }
  return raw['style'] === undefined ? {} : { style: raw['style'] as SpinnerStyle }
}

function asTheme(value: unknown, path: string): ThemeConfig {
  const raw = asObject(value, path, 'theme')
  if (raw['preset'] !== undefined && (typeof raw['preset'] !== 'string' || !THEME_PRESET_SET.has(raw['preset']))) {
    throw new ConfigError(path, 'theme.preset 须是 crisp-obsidian / warm-carbon / deep-ink 之一')
  }
  if (raw['mode'] !== undefined && (typeof raw['mode'] !== 'string' || !THEME_MODE_SET.has(raw['mode']))) {
    throw new ConfigError(path, 'theme.mode 须是 auto / light / dark 之一')
  }
  const section: { preset?: ThemePresetChoice; mode?: ThemeModeChoice } = {}
  if (raw['preset'] !== undefined) section['preset'] = raw['preset'] as ThemePresetChoice
  if (raw['mode'] !== undefined) section['mode'] = raw['mode'] as ThemeModeChoice
  return section
}

export type PreferencesPatch = {
  readonly statusLine?: StatusLineConfig
  readonly theme?: ThemeConfig
  readonly motionStyle?: SpinnerStyle
  readonly turnDuration?: TurnDurationMode
  readonly inputMode?: InputMode
  readonly voice?: boolean
}

export type ApplyPreferencesPatchResult =
  | { readonly ok: true; readonly raw: Record<string, unknown>; readonly preferences: UserPreferences }
  | { readonly ok: false; readonly reason: string }

/** 将局部偏好补丁合并到盘上原始对象（保留未知顶层键并清理回退到默认值的已知字段）。 */
export function applyPreferencesPatch(
  raw: Record<string, unknown>,
  patch: PreferencesPatch,
  path: string,
): ApplyPreferencesPatchResult {
  try {
    parsePreferences(raw, path)
    const patchObj = asObject(patch, path, '偏好补丁')
    const statusLine = patchObj['statusLine']
    const theme = patchObj['theme']
    const motionStyle = patchObj['motionStyle']
    const turnDuration = patchObj['turnDuration']
    const voice = patchObj['voice']
    const inputMode = patchObj['inputMode']
    const next: Record<string, unknown> = { ...raw }

    if (statusLine !== undefined) {
      const valid = asStatusLine(statusLine, path)
      next['statusLine'] = {
        cells: [...valid.cells],
        ...(valid.color === undefined ? {} : { color: valid.color }),
      }
    }

    if (theme !== undefined) {
      const validTheme = asTheme(theme, path)
      const section: Record<string, unknown> = {
        ...(typeof next['theme'] === 'object' && next['theme'] !== null && !Array.isArray(next['theme'])
          ? next['theme'] as Record<string, unknown>
          : {}),
      }
      if (validTheme.preset !== undefined) {
        if (validTheme.preset === 'crisp-obsidian') delete section['preset']
        else section['preset'] = validTheme.preset
      }
      if (validTheme.mode !== undefined) {
        if (validTheme.mode === 'auto') delete section['mode']
        else section['mode'] = validTheme.mode
      }
      if (Object.keys(section).length === 0) delete next['theme']
      else next['theme'] = section
    }

    if (turnDuration !== undefined) {
      if (turnDuration === 'active') next['turnDuration'] = turnDuration
      else if (turnDuration === 'elapsed') delete next['turnDuration']
      else throw new ConfigError(path, 'turnDuration 须是 elapsed / active')
    }

    if (inputMode !== undefined) {
      if (inputMode === 'insert') next['inputMode'] = inputMode
      else if (inputMode === 'queue') delete next['inputMode']
      else throw new ConfigError(path, 'inputMode 须是 queue / insert')
    }

    if (motionStyle !== undefined) {
      if (typeof motionStyle !== 'string' || !SPINNER_STYLE_SET.has(motionStyle)) {
        throw new ConfigError(path, 'motion.style 须是 starburst / dots / breathe / off 之一')
      }
      const motion: Record<string, unknown> = {
        ...(typeof next['motion'] === 'object' && next['motion'] !== null && !Array.isArray(next['motion'])
          ? next['motion'] as Record<string, unknown>
          : {}),
      }
      if (motionStyle === 'starburst') delete motion['style']
      else motion['style'] = motionStyle
      if (Object.keys(motion).length === 0) delete next['motion']
      else next['motion'] = motion
    }

    if (voice !== undefined) {
      if (typeof voice !== 'boolean') {
        throw new ConfigError(path, 'experimental.voice 须是布尔值')
      }
      const experimental: Record<string, unknown> = {
        ...(typeof next['experimental'] === 'object' && next['experimental'] !== null && !Array.isArray(next['experimental'])
          ? next['experimental'] as Record<string, unknown>
          : {}),
      }
      if (voice) experimental['voice'] = true
      else delete experimental['voice']
      if (Object.keys(experimental).length === 0) delete next['experimental']
      else next['experimental'] = experimental
    }

    const validated = parsePreferences(next, path)
    return { ok: true, raw: next, preferences: validated.preferences }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '偏好字段无效' }
  }
}

/** 格式化偏好更新摘要文案。 */
export function formatPreferencesPatchSummary(patch: PreferencesPatch): string {
  const changed: string[] = []
  if (patch.statusLine !== undefined) changed.push('状态行')
  if (patch.theme !== undefined) changed.push('主题')
  if (patch.motionStyle !== undefined) changed.push('动效图标')
  if (patch.turnDuration !== undefined) changed.push('本轮耗时')
  if (patch.inputMode !== undefined) changed.push('输入方式')
  if (patch.voice !== undefined) changed.push('语音输入')
  return changed.join(' · ')
}

/** 按已知非敏感字段白名单投影偏好（供诊断输出使用，杜绝未知或敏感字段泄露）。 */
export function sanitizePreferences(preferences: UserPreferences): UserPreferences {
  if (typeof preferences !== 'object' || preferences === null || Array.isArray(preferences)) {
    return {}
  }
  const input = preferences as Record<string, unknown>

  let statusLine: StatusLineConfig | undefined
  const rawStatusLine = input['statusLine']
  if (typeof rawStatusLine === 'object' && rawStatusLine !== null && !Array.isArray(rawStatusLine)) {
    const sl = rawStatusLine as Record<string, unknown>
    if (
      Array.isArray(sl['cells']) &&
      sl['cells'].every((cell): cell is StatusLineCell => typeof cell === 'string' && STATUS_LINE_CELL_SET.has(cell)) &&
      new Set(sl['cells']).size === sl['cells'].length
    ) {
      statusLine = {
        cells: [...sl['cells']],
        ...(typeof sl['color'] === 'boolean' ? { color: sl['color'] } : {}),
      }
    }
  }

  let theme: ThemeConfig | undefined
  const rawTheme = input['theme']
  if (typeof rawTheme === 'object' && rawTheme !== null && !Array.isArray(rawTheme)) {
    const th = rawTheme as Record<string, unknown>
    const preset = typeof th['preset'] === 'string' && THEME_PRESET_SET.has(th['preset']) ? (th['preset'] as ThemePresetChoice) : undefined
    const mode = typeof th['mode'] === 'string' && THEME_MODE_SET.has(th['mode']) ? (th['mode'] as ThemeModeChoice) : undefined
    if (preset !== undefined || mode !== undefined) {
      theme = {
        ...(preset === undefined ? {} : { preset }),
        ...(mode === undefined ? {} : { mode }),
      }
    }
  }

  let motion: MotionConfig | undefined
  const rawMotion = input['motion']
  if (typeof rawMotion === 'object' && rawMotion !== null && !Array.isArray(rawMotion)) {
    const m = rawMotion as Record<string, unknown>
    if (typeof m['style'] === 'string' && SPINNER_STYLE_SET.has(m['style'])) {
      motion = { style: m['style'] as SpinnerStyle }
    }
  }

  const turnDuration =
    input['turnDuration'] === 'elapsed' || input['turnDuration'] === 'active'
      ? (input['turnDuration'] as TurnDurationMode)
      : undefined
  const inputMode =
    input['inputMode'] === 'queue' || input['inputMode'] === 'insert'
      ? (input['inputMode'] as InputMode)
      : undefined

  let experimental: ExperimentalConfig | undefined
  const rawExperimental = input['experimental']
  if (typeof rawExperimental === 'object' && rawExperimental !== null && !Array.isArray(rawExperimental)) {
    const exp = rawExperimental as Record<string, unknown>
    if (typeof exp['voice'] === 'boolean') {
      experimental = { voice: exp['voice'] }
    }
  }

  return {
    ...(statusLine === undefined ? {} : { statusLine }),
    ...(theme === undefined ? {} : { theme }),
    ...(motion === undefined ? {} : { motion }),
    ...(turnDuration === undefined ? {} : { turnDuration }),
    ...(inputMode === undefined ? {} : { inputMode }),
    ...(experimental === undefined ? {} : { experimental }),
  }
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
