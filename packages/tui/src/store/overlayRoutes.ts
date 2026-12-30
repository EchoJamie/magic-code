import type { Picker, ShellView } from '../view.ts'

export type OverlayRoute = Picker['source']

export type OverlayCapabilities = {
  readonly filterable: boolean
  readonly leftNavigatesBack: boolean
  readonly isPsTab: boolean
  readonly isPathCompletion: boolean
}

const FILTERABLE_ROUTES = new Set<OverlayRoute>(['paths', 'skills', 'session', 'config'])
const LEFT_BLOCKED_ROUTES = new Set<OverlayRoute>([
  'paths',
  'skills',
  'session',
  'config',
  'schedule-inbox',
  'schedule-list',
  'collaboration',
  'collaboration-board',
  'background',
])
const PS_TAB_ROUTES = new Set<OverlayRoute>(['collaboration', 'collaboration-board', 'background'])

/** Return the active overlay route when a picker dock is open, or null otherwise. */
export function activeOverlayRoute(dock: ShellView['dock']): OverlayRoute | null {
  return dock.kind === 'picker' ? dock.picker.source : null
}

/** True when `dock` is an open overlay matching any of the given routes. */
export function isOverlayRoute(dock: ShellView['dock'], ...routes: readonly OverlayRoute[]): boolean {
  if (dock.kind !== 'picker') return false
  return routes.includes(dock.picker.source)
}

/** Capability flags driving shared keyboard & filter dispatch without scattered branches. */
export function overlayCapabilitiesOf(dock: ShellView['dock']): OverlayCapabilities {
  if (dock.kind !== 'picker') {
    return {
      filterable: false,
      leftNavigatesBack: false,
      isPsTab: false,
      isPathCompletion: false,
    }
  }
  const route = dock.picker.source
  return {
    filterable: FILTERABLE_ROUTES.has(route),
    leftNavigatesBack: !LEFT_BLOCKED_ROUTES.has(route),
    isPsTab: PS_TAB_ROUTES.has(route),
    isPathCompletion: route === 'paths',
  }
}

/** Declarative lookup-table dispatcher keyed by `OverlayRoute`. */
export function dispatchByOverlayRoute<R>(
  route: OverlayRoute | null,
  table: Partial<Record<OverlayRoute, () => R>>,
): R | undefined {
  if (route === null) return undefined
  const handler = table[route]
  return handler !== undefined ? handler() : undefined
}
