/**
 * Semantic theme tokens, preset palettes, symbol dictionary, and brand wordmark.
 *
 * Components consume colors exclusively via `useTheme()` instead of hardcoding Hex values.
 * Crisp Obsidian is the finalized default preset (`text.primary: #EEF2F7`, `text.muted: #94A3B8`).
 */

export type ThemeMode = 'auto' | 'dark' | 'light' | 'ansi' | 'no-color'
export type ResolvedThemeMode = 'dark' | 'light' | 'ansi' | 'no-color'
export type ThemePreset = 'crisp-obsidian' | 'warm-carbon' | 'deep-ink'

export type ThemeTokens = {
  readonly mode: ResolvedThemeMode
  readonly preset: ThemePreset
  readonly colorEnabled: boolean
  readonly selectedInverse: boolean
  readonly tabActiveInverse: boolean
  readonly text: {
    readonly primary: string | undefined
    readonly secondary: string | undefined
    readonly muted: string | undefined
    readonly subtle: string | undefined
    readonly onAccent: string | undefined
  }
  readonly accent: {
    readonly brand: string | undefined
    readonly ref: string | undefined
    readonly purple: string | undefined
  }
  readonly semantic: {
    readonly ok: string | undefined
    readonly warn: string | undefined
    readonly danger: string | undefined
  }
  readonly surface: {
    readonly bg: string | undefined
    readonly user: string | undefined
    readonly selected: string | undefined
    readonly badge: string | undefined
    readonly tabActive: string | undefined
    readonly diffAdd: string | undefined
    readonly diffDel: string | undefined
    readonly diffAddStrong: string | undefined
    readonly diffDelStrong: string | undefined
  }
  readonly border: {
    readonly hairline: string | undefined
    /** 比 hairline 亮一档的**边界线**——专给 composer 的两道边（线是「面」的替代：铺底被 Ink 的
        fill 证伪后，靠线本身与记录区分界）。hairline 还被 markdown 引用/思考块标记共用，
        那些要退后，不能跟着提亮。 */
    readonly edge: string | undefined
  }
}

type PresetVariant = Omit<ThemeTokens, 'mode' | 'preset' | 'colorEnabled' | 'selectedInverse' | 'tabActiveInverse'>

export type ThemePresetDefinition = {
  readonly id: ThemePreset
  readonly label: string
  readonly dark: PresetVariant
  readonly light: PresetVariant
}

export const THEME_PRESETS: Readonly<Record<ThemePreset, ThemePresetDefinition>> = {
  'crisp-obsidian': {
    id: 'crisp-obsidian',
    label: 'Crisp Obsidian',
    dark: {
      text: {
        primary: '#EEF2F7',
        secondary: '#CBD5E1',
        muted: '#94A3B8',
        subtle: '#5C677A',
        onAccent: '#0F172A',
      },
      accent: {
        brand: '#38D2E0',
        ref: '#60A5FA',
        purple: '#B392F0',
      },
      semantic: {
        ok: '#4ADE80',
        warn: '#FBBF24',
        danger: '#F87171',
      },
      surface: {
        bg: '#11141A',
        user: '#172630',
        selected: '#1E2E3D',
        badge: '#1D2430',
        tabActive: '#EEF2F7',
        diffAdd: '#112B20',
        diffDel: '#30161B',
        diffAddStrong: '#1A4733',
        diffDelStrong: '#4F2129',
      },
      border: {
        hairline: '#293241',
        edge: '#7d92b8',
      },
    },
    light: {
      text: {
        primary: '#0F172A',
        secondary: '#334155',
        muted: '#64748B',
        subtle: '#94A3B8',
        onAccent: '#FFFFFF',
      },
      accent: {
        brand: '#0891B2',
        ref: '#2563EB',
        purple: '#7C3AED',
      },
      semantic: {
        ok: '#16A34A',
        warn: '#D97706',
        danger: '#DC2626',
      },
      surface: {
        bg: '#FFFFFF',
        user: '#EFF8FA',
        selected: '#E0F2F7',
        badge: '#F1F5F9',
        tabActive: '#0F172A',
        diffAdd: '#DCFCE7',
        diffDel: '#FEE2E2',
        diffAddStrong: '#BBF7D0',
        diffDelStrong: '#FECACA',
      },
      border: {
        hairline: '#E2E8F0',
        edge: '#8496ae',
      },
    },
  },
  'warm-carbon': {
    id: 'warm-carbon',
    label: 'Warm Carbon',
    dark: {
      text: {
        primary: '#F0EEE9',
        secondary: '#D6D2C9',
        muted: '#9C978E',
        subtle: '#645F57',
        onAccent: '#161513',
      },
      accent: {
        brand: '#40D0D6',
        ref: '#7AA2F7',
        purple: '#C099FF',
      },
      semantic: {
        ok: '#5CE08B',
        warn: '#F5C451',
        danger: '#F7768E',
      },
      surface: {
        bg: '#161513',
        user: '#1E2528',
        selected: '#262C30',
        badge: '#23211E',
        tabActive: '#F0EEE9',
        diffAdd: '#132C1E',
        diffDel: '#32181C',
        diffAddStrong: '#1D4931',
        diffDelStrong: '#52242B',
      },
      border: {
        hairline: '#302D29',
        edge: '#94856d',
      },
    },
    light: {
      text: {
        primary: '#1C1917',
        secondary: '#44403C',
        muted: '#78716C',
        subtle: '#A8A29E',
        onAccent: '#FCFBF8',
      },
      accent: {
        brand: '#0E9AA0',
        ref: '#2563EB',
        purple: '#7C3AED',
      },
      semantic: {
        ok: '#15803D',
        warn: '#B45309',
        danger: '#B91C1C',
      },
      surface: {
        bg: '#FCFBF8',
        user: '#EFF7F7',
        selected: '#E1F1F2',
        badge: '#F5F2EB',
        tabActive: '#1C1917',
        diffAdd: '#DCFCE7',
        diffDel: '#FEE2E2',
        diffAddStrong: '#BBF7D0',
        diffDelStrong: '#FECACA',
      },
      border: {
        hairline: '#E7E2D8',
        edge: '#94866f',
      },
    },
  },
  'deep-ink': {
    id: 'deep-ink',
    label: 'Deep Ink',
    dark: {
      text: {
        primary: '#EEF2F7',
        secondary: '#C9D1D9',
        muted: '#94A3B8',
        subtle: '#586475',
        onAccent: '#0D1117',
      },
      accent: {
        brand: '#39C5CF',
        ref: '#58A6FF',
        purple: '#BC8CFF',
      },
      semantic: {
        ok: '#3FB950',
        warn: '#D29922',
        danger: '#F85149',
      },
      surface: {
        bg: '#0D1117',
        user: '#13232F',
        selected: '#1B2D3E',
        badge: '#161B22',
        tabActive: '#EEF2F7',
        diffAdd: '#0E291B',
        diffDel: '#2E1418',
        diffAddStrong: '#17442B',
        diffDelStrong: '#4D1F26',
      },
      border: {
        hairline: '#262E3B',
        edge: '#778cb5',
      },
    },
    light: {
      text: {
        primary: '#0F172A',
        secondary: '#334155',
        muted: '#64748B',
        subtle: '#94A3B8',
        onAccent: '#F8FAFC',
      },
      accent: {
        brand: '#0891B2',
        ref: '#1D4ED8',
        purple: '#6D28D9',
      },
      semantic: {
        ok: '#16A34A',
        warn: '#D97706',
        danger: '#DC2626',
      },
      surface: {
        bg: '#F8FAFC',
        user: '#ECFEFF',
        selected: '#E0F2FE',
        badge: '#E2E8F0',
        tabActive: '#0F172A',
        diffAdd: '#DCFCE7',
        diffDel: '#FEE2E2',
        diffAddStrong: '#BBF7D0',
        diffDelStrong: '#FECACA',
      },
      border: {
        hairline: '#CBD5E1',
        edge: '#748ea9',
      },
    },
  },
} as const

const ANSI_VARIANT: PresetVariant = {
  text: {
    primary: 'white',
    secondary: 'white',
    muted: 'gray',
    subtle: 'gray',
    onAccent: 'black',
  },
  accent: {
    brand: 'cyan',
    ref: 'blue',
    purple: 'magenta',
  },
  semantic: {
    ok: 'green',
    warn: 'yellow',
    danger: 'red',
  },
  surface: {
    bg: undefined,
    user: undefined,
    selected: undefined,
    badge: undefined,
    tabActive: 'white',
    diffAdd: undefined,
    diffDel: undefined,
    diffAddStrong: undefined,
    diffDelStrong: undefined,
  },
  border: {
    hairline: 'gray',
    edge: 'gray',
  },
}

const NO_COLOR_VARIANT: PresetVariant = {
  text: {
    primary: undefined,
    secondary: undefined,
    muted: undefined,
    subtle: undefined,
    onAccent: undefined,
  },
  accent: {
    brand: undefined,
    ref: undefined,
    purple: undefined,
  },
  semantic: {
    ok: undefined,
    warn: undefined,
    danger: undefined,
  },
  surface: {
    bg: undefined,
    user: undefined,
    selected: undefined,
    badge: undefined,
    tabActive: undefined,
    diffAdd: undefined,
    diffDel: undefined,
    diffAddStrong: undefined,
    diffDelStrong: undefined,
  },
  border: {
    hairline: undefined,
    edge: undefined,
  },
}

export type ResolveThemeOptions = {
  readonly mode?: ThemeMode | undefined
  readonly preset?: ThemePreset | undefined
  readonly detected?: 'dark' | 'light' | undefined
  readonly noColorEnv?: boolean | undefined
}

/**
 * Resolve semantic theme tokens with precedence:
 * explicit non-`auto` mode > `NO_COLOR` / `dumb` env > detected terminal background > `'dark'`.
 */
export function resolveTheme(options: ResolveThemeOptions = {}): ThemeTokens {
  const preset: ThemePreset = options.preset ?? 'crisp-obsidian'
  const requestedMode = options.mode ?? 'auto'
  const resolvedMode: ResolvedThemeMode =
    requestedMode !== 'auto'
      ? requestedMode
      : options.noColorEnv
        ? 'no-color'
        : (options.detected ?? 'dark')

  if (resolvedMode === 'no-color') {
    return {
      mode: 'no-color',
      preset,
      colorEnabled: false,
      selectedInverse: true,
      tabActiveInverse: true,
      ...NO_COLOR_VARIANT,
    }
  }

  if (resolvedMode === 'ansi') {
    return {
      mode: 'ansi',
      preset,
      colorEnabled: true,
      selectedInverse: true,
      tabActiveInverse: true,
      ...ANSI_VARIANT,
    }
  }

  const definition = THEME_PRESETS[preset]
  const variant = resolvedMode === 'light' ? definition.light : definition.dark

  return {
    mode: resolvedMode,
    preset,
    colorEnabled: true,
    selectedInverse: false,
    tabActiveInverse: false,
    ...variant,
  }
}

/** Canonical glyph dictionary (Section 4.2): one symbol, one role; zero `·` joining or ASCII box borders. */
export const SYMBOLS = {
  cursor: '❯',
  dot: '●',
  idle: '○',
  tree: '⎿',
  thinking: '∴',
  attention: '◆',
  ok: '✓',
  fail: '×',
  warn: '!',
  hairline: '─',
  quote: '│',
  branch: '⎇',
  stageSep: '›',
  arrowLeft: '←',
  arrowUp: '↑',
  arrowDown: '↓',
  spinnerFrames: ['·', '✢', '✳', '✶', '✳', '✢'] as const,
  dotsFrames: ['⠋', '⠙', '⠸', '⠴', '⠦', '⠇'] as const,
  spinnerIntervalMs: 220,
  dotsIntervalMs: 200,
  breathePeriodMs: 2400,
} as const

/** Refined rounded half-block `MAGIC` wordmark (3 lines × 28 columns, rendered in `accent.brand`). */
export const MAGIC_WORDMARK = [
  '█▄ ▄█  ▄▀▀▄  ▄▀▀▀  ▀█▀  ▄▀▀▀',
  '█ ▀ █  █▄▄█  █ ▀█   █   █   ',
  '▀   ▀  ▀  ▀  ▀▀▀▀  ▀▀▀  ▀▀▀▀',
] as const
