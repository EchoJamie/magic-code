import type { HighlightRole } from '@magic/content'
import type { ThemeTokens } from '../../../theme/tokens.ts'

/** Map highlight semantic roles to `ThemeTokens` colors. */
export function roleColor(role: HighlightRole, theme: ThemeTokens): string | undefined {
  switch (role) {
    case 'keyword':
      return theme.accent.purple
    case 'string':
      return theme.semantic.ok
    case 'number':
      return theme.semantic.warn
    case 'comment':
      return theme.text.subtle
    case 'function':
      return theme.accent.ref
    case 'type':
      return theme.accent.brand
    case 'variable':
      return theme.text.secondary
    case 'operator':
      return theme.text.muted
    case 'plain':
      return theme.text.primary
  }
}
