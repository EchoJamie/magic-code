import type { ShellKey } from '../input.ts'
import type { OverlayDescriptor } from './overlaySlice.ts'

export type OverlayKeyAction =
  | { readonly type: 'secret.char'; readonly char: string }
  | { readonly type: 'secret.backspace' }
  | { readonly type: 'secret.submit' }
  | { readonly type: 'secret.cancel' }
  | { readonly type: 'prompt.key'; readonly key: ShellKey }
  | { readonly type: 'loading.cancel' }
  | { readonly type: 'task.close' }
  | { readonly type: 'task.quickPick'; readonly index: number }
  | { readonly type: 'model.manage' }
  | { readonly type: 'overlay.pop' }
  | { readonly type: 'picker.move'; readonly delta: -1 | 1 }
  | { readonly type: 'picker.confirm' }
  | { readonly type: 'noop' }

export type GlobalShortcutAction =
  | { readonly type: 'open.transcript' }
  | { readonly type: 'toggle.plan' }
  | { readonly type: 'reconnect' }
  | { readonly type: 'submit.alternate' }
  | { readonly type: 'recall.queued' }

/**
 * Declarative overlay keymap: active Overlay owns its shortcuts first
 * (secret capture, quick number pick 1-3, `m` manage in `/model`, `Esc` unwind),
 * returning `null` when the key should pass through to general handlers.
 */
export function routeOverlayKey(
  key: ShellKey,
  overlay: OverlayDescriptor | null,
): OverlayKeyAction | null {
  if (overlay === null) return null

  switch (overlay.kind) {
    case 'secret-auth': {
      if (key.kind === 'escape' || key.kind === 'ctrl+c') return { type: 'secret.cancel' }
      if (overlay.question.busy === true) return { type: 'noop' }
      if (key.kind === 'char') return { type: 'secret.char', char: key.char }
      if (key.kind === 'backspace') return { type: 'secret.backspace' }
      if (key.kind === 'enter') return { type: 'secret.submit' }
      return { type: 'noop' }
    }

    case 'prompt': {
      if (key.kind === 'ctrl+c') return null
      return { type: 'prompt.key', key }
    }

    case 'loading': {
      if (key.kind === 'escape') return { type: 'loading.cancel' }
      return null
    }

    case 'task-interrupt': {
      if (key.kind === 'escape' || key.kind === 'ctrl+c') return { type: 'task.close' }
      if (key.kind === 'char' && (key.char === '1' || key.char === '2' || key.char === '3')) {
        const index = Number(key.char) - 1
        if (index < overlay.picker.rows.length) {
          return { type: 'task.quickPick', index }
        }
      }
      if (key.kind === 'up' || key.kind === 'down') {
        return { type: 'picker.move', delta: key.kind === 'up' ? -1 : 1 }
      }
      if (key.kind === 'enter') return { type: 'picker.confirm' }
      return null
    }

    case 'model-choice': {
      if (key.kind === 'char' && (key.char === 'm' || key.char === 'M')) {
        return { type: 'model.manage' }
      }
      if (key.kind === 'left' || key.kind === 'escape') return { type: 'overlay.pop' }
      if (key.kind === 'up' || key.kind === 'down') {
        return { type: 'picker.move', delta: key.kind === 'up' ? -1 : 1 }
      }
      if (key.kind === 'enter') return { type: 'picker.confirm' }
      return null
    }

    case 'model-reasoning':
    case 'input-purpose': {
      if (key.kind === 'left' || key.kind === 'escape') return { type: 'overlay.pop' }
      if (key.kind === 'up' || key.kind === 'down') {
        return { type: 'picker.move', delta: key.kind === 'up' ? -1 : 1 }
      }
      if (key.kind === 'enter') return { type: 'picker.confirm' }
      return null
    }

    case 'skills': {
      if (key.kind === 'escape') return { type: 'overlay.pop' }
      if (key.kind === 'up' || key.kind === 'down') {
        return { type: 'picker.move', delta: key.kind === 'up' ? -1 : 1 }
      }
      if (key.kind === 'enter') return { type: 'picker.confirm' }
      return null
    }

    default:
      return null
  }
}

const READER_ALLOWED_KEYS = new Set<ShellKey['kind']>(['left', 'escape', 'ctrl+c', 'ctrl+o', 'tab'])

export function isReaderPassthroughKey(key: ShellKey): boolean {
  return READER_ALLOWED_KEYS.has(key.kind)
}

/** Global shortcut resolver active outside blocking/editor overlays. */
export function routeGlobalShortcut(
  key: ShellKey,
  hasOverlay: boolean,
): GlobalShortcutAction | null {
  if (key.kind === 'ctrl+o') return { type: 'open.transcript' }
  if (key.kind === 'ctrl+t') return { type: 'toggle.plan' }
  if (key.kind === 'ctrl+r') return { type: 'reconnect' }
  if (!hasOverlay) {
    if (key.kind === 'alt+enter') return { type: 'submit.alternate' }
    if (key.kind === 'alt+up') return { type: 'recall.queued' }
  }
  return null
}
