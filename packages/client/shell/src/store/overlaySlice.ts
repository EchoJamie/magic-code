import type { OverlayLoading, Picker, PromptState, QuestionPrompt, ShellView } from '../view.ts'

export type { OverlayLoading }

export type OverlayDescriptor =
  | { readonly kind: 'secret-auth'; readonly question: Extract<QuestionPrompt, { readonly kind: 'secret-auth' }> }
  | { readonly kind: 'prompt'; readonly prompt: PromptState }
  | { readonly kind: 'model-choice'; readonly picker: Picker }
  | { readonly kind: 'model-reasoning'; readonly picker: Picker }
  | { readonly kind: 'skills'; readonly picker: Picker }
  | { readonly kind: 'task-interrupt'; readonly picker: Picker }
  | { readonly kind: 'input-purpose'; readonly picker: Picker }
  | { readonly kind: 'loading'; readonly loading: OverlayLoading }
  | { readonly kind: 'question-confirm'; readonly question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> }
  | { readonly kind: 'reader'; readonly reader: NonNullable<Picker['reader']> }
  | { readonly kind: 'legacy-picker'; readonly picker: Picker }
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
    if (picker.source === 'paths') return null
    if (picker.source === 'model-choice') return { kind: 'model-choice', picker }
    if (picker.source === 'model-reasoning') return { kind: 'model-reasoning', picker }
    if (picker.source === 'skills') return { kind: 'skills', picker }
    if (picker.source === 'task') return { kind: 'task-interrupt', picker }
    if (picker.source === 'input-purpose') return { kind: 'input-purpose', picker }
    return { kind: 'legacy-picker', picker }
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

export function overlaySliceEqual(a: OverlaySlice, b: OverlaySlice): boolean {
  return a.flash === b.flash && a.loading === b.loading && a.active?.kind === b.active?.kind &&
    (a.active === b.active || (a.active?.kind === 'loading' && b.active?.kind === 'loading' &&
      a.active.loading.command === b.active.loading.command && a.active.loading.label === b.active.loading.label))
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
