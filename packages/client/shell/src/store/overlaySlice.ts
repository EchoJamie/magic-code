import type { OverlayLoading, Picker, PromptState, QuestionPrompt, ShellView } from '../view.ts'

export type { OverlayLoading }
export {
  activeOverlayRoute,
  dispatchByOverlayRoute,
  isOverlayRoute,
  overlayCapabilitiesOf,
  type OverlayCapabilities,
  type OverlayRoute,
} from './overlayRoutes.ts'

export type WorktreeEntry = {
  readonly name: string
  readonly branch: string
  readonly path: string
  readonly current?: boolean | undefined
  readonly occupiedBy?: string | undefined
}

export type OverlayDescriptor =
  | { readonly kind: 'secret-auth'; readonly question: Extract<QuestionPrompt, { readonly kind: 'secret-auth' }> }
  | { readonly kind: 'prompt'; readonly prompt: PromptState }
  | { readonly kind: 'model-choice'; readonly picker: Picker }
  | { readonly kind: 'model-reasoning'; readonly picker: Picker }
  | { readonly kind: 'skills'; readonly picker: Picker }
  | { readonly kind: 'task-interrupt'; readonly picker: Picker }
  | { readonly kind: 'input-purpose'; readonly picker: Picker }
  | { readonly kind: 'ps'; readonly picker: Picker }
  | { readonly kind: 'config'; readonly picker: Picker }
  | { readonly kind: 'statusline'; readonly picker: Picker }
  | { readonly kind: 'resume'; readonly picker: Picker }
  | { readonly kind: 'paths-info'; readonly picker: Picker }
  | { readonly kind: 'status'; readonly picker: Picker }
  | { readonly kind: 'cluster'; readonly picker: Picker }
  | { readonly kind: 'target'; readonly picker: Picker }
  | { readonly kind: 'model-manager'; readonly picker: Picker }
  | { readonly kind: 'mcp'; readonly picker: Picker }
  | { readonly kind: 'web'; readonly picker: Picker }
  | { readonly kind: 'memory'; readonly picker: Picker }
  | { readonly kind: 'compact'; readonly picker: Picker }
  | { readonly kind: 'pending-input'; readonly picker: Picker }
  | {
      readonly kind: 'worktree'
      readonly title?: string | undefined
      readonly worktrees: readonly WorktreeEntry[]
      readonly selectedIndex: number
      readonly note?: string | undefined
    }
  | { readonly kind: 'loading'; readonly loading: OverlayLoading }
  | { readonly kind: 'question-confirm'; readonly question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> }
  | { readonly kind: 'reader'; readonly reader: NonNullable<Picker['reader']> }
  | { readonly kind: 'archived' }

/** Resolve the single active dock overlay according to interaction precedence. */
export function resolveActiveOverlay(view: ShellView): OverlayDescriptor | null {
  if (view.question != null && view.question.kind === 'secret-auth') {
    return { kind: 'secret-auth', question: view.question }
  }
  if (view.question != null && view.question.kind === 'choice-input' && view.dock.kind === 'input') {
    return { kind: 'question-confirm', question: view.question }
  }
  if (view.dock.kind === 'prompt') {
    return { kind: 'prompt', prompt: view.dock.prompt }
  }
  if (view.dock.kind === 'picker') {
    const picker = view.dock.picker
    if (picker.reader !== undefined) {
      return { kind: 'reader', reader: picker.reader }
    }
    switch (picker.source) {
      case 'paths':
        return null
      case 'model-choice':
        return { kind: 'model-choice', picker }
      case 'model-reasoning':
        return { kind: 'model-reasoning', picker }
      case 'skills':
        return { kind: 'skills', picker }
      case 'task':
        return { kind: 'task-interrupt', picker }
      case 'input-purpose':
        return { kind: 'input-purpose', picker }
      case 'collaboration':
      case 'background':
      case 'background-detail':
      case 'collaboration-records':
        return { kind: 'ps', picker }
      case 'config':
        return { kind: 'config', picker }
      case 'statusline':
        return { kind: 'statusline', picker }
      case 'session':
      case 'session-actions':
      case 'session-history':
        return { kind: 'resume', picker }
      case 'paths-info':
        return { kind: 'paths-info', picker }
      case 'status':
        return { kind: 'status', picker }
      case 'cluster':
      case 'cluster-peer':
        return { kind: 'cluster', picker }
      case 'target-node':
      case 'target-workspace':
        return { kind: 'target', picker }
      case 'model':
      case 'model-detail':
      case 'model-manual':
      case 'model-editor':
      case 'models-dev':
      case 'provider':
      case 'provider-detail':
      case 'vendor':
        return { kind: 'model-manager', picker }
      case 'mcp':
        return { kind: 'mcp', picker }
      case 'web':
        return { kind: 'web', picker }
      case 'memory':
        return { kind: 'memory', picker }
      case 'compact-status':
        return { kind: 'compact', picker }
      case 'input-pending':
      case 'input-detail':
        return { kind: 'pending-input', picker }
      case 'worktree':
        return {
          kind: 'worktree',
          title: picker.title,
          worktrees: picker.worktree?.entries ?? [],
          selectedIndex: picker.selected,
          note: picker.worktree?.note,
        }
      default: {
        const exhaustive: never = picker.source
        return exhaustive
      }
    }
  }
  if (view.loading != null) {
    return { kind: 'loading', loading: view.loading }
  }
  if (view.archived) {
    return { kind: 'archived' }
  }
  return null
}

/** True when the active descriptor belongs to T3 light-tier in-place overlays. */
export function isLightOverlay(descriptor: OverlayDescriptor | null): boolean {
  if (descriptor === null) return false
  switch (descriptor.kind) {
    case 'secret-auth':
    case 'prompt':
    case 'model-choice':
    case 'model-reasoning':
    case 'skills':
    case 'task-interrupt':
    case 'input-purpose':
    case 'loading':
      return true
    default:
      return false
  }
}

export type OverlaySlice = {
  readonly active: OverlayDescriptor | null
  readonly flash: string | null
  readonly loading: OverlayLoading | null
}

export function selectOverlaySlice(view: ShellView): OverlaySlice {
  return {
    active: resolveActiveOverlay(view),
    flash: view.flash,
    loading: view.loading ?? null,
  }
}

function activeOverlayEqual(a: OverlayDescriptor | null, b: OverlayDescriptor | null): boolean {
  if (a === b) return true
  if (a === null || b === null || a.kind !== b.kind) return false
  if ('picker' in a && 'picker' in b) return a.picker === b.picker
  if ('question' in a && 'question' in b) return a.question === b.question
  if ('prompt' in a && 'prompt' in b) return a.prompt === b.prompt
  if ('reader' in a && 'reader' in b) return a.reader === b.reader
  if (a.kind === 'loading' && b.kind === 'loading') {
    return a.loading.command === b.loading.command && a.loading.label === b.loading.label
  }
  if (a.kind === 'worktree' && b.kind === 'worktree') {
    return a.worktrees === b.worktrees && a.selectedIndex === b.selectedIndex && a.note === b.note && a.title === b.title
  }
  return a.kind === 'archived' && b.kind === 'archived'
}

export function overlaySliceEqual(a: OverlaySlice, b: OverlaySlice): boolean {
  return a.flash === b.flash && a.loading === b.loading && activeOverlayEqual(a.active, b.active)
}

/** Immutable overlay stack helpers for multi-step flows and Esc unwind. */
export function pushOverlay<T>(stack: readonly T[], frame: T): readonly T[] {
  return [...stack, frame]
}

export function popOverlay<T>(stack: readonly T[]): { readonly frame: T | undefined; readonly rest: readonly T[] } {
  if (stack.length === 0) return { frame: undefined, rest: stack }
  return { frame: stack[stack.length - 1], rest: stack.slice(0, -1) }
}

export function peekOverlay<T>(stack: readonly T[]): T | undefined {
  return stack[stack.length - 1]
}

export function clearOverlayStack<T>(): readonly T[] {
  return []
}
