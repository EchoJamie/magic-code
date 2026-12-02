import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import { resolveTheme, type ResolveThemeOptions, type ThemeTokens } from './tokens.ts'

const DEFAULT_THEME: ThemeTokens = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

const ThemeContext = createContext<ThemeTokens>(DEFAULT_THEME)

export type ThemeProviderProps =
  | {
      readonly theme: ThemeTokens
      readonly children?: ReactNode
    }
  | (ResolveThemeOptions & {
      readonly theme?: undefined
      readonly children?: ReactNode
    })

export function ThemeProvider(props: ThemeProviderProps) {
  const value = props.theme !== undefined
    ? props.theme
    : resolveTheme({
        mode: props.mode,
        preset: props.preset,
        detected: props.detected,
        noColorEnv: props.noColorEnv,
      })

  return <ThemeContext.Provider value={value}>{props.children}</ThemeContext.Provider>
}

export function useTheme(): ThemeTokens {
  return useContext(ThemeContext)
}
