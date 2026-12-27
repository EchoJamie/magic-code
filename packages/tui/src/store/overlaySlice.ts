import type { QuestionAnswer } from '@magic/protocol'
import { sanitizeForDisplay } from '@magic/protocol'
import { stepLeft, stepRight } from '../components/composer.ts'
import type { ShellKey } from '../input.ts'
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
  | { readonly kind: 'schedule'; readonly picker: Picker }
  | { readonly kind: 'config'; readonly picker: Picker }
  | { readonly kind: 'voice-config'; readonly picker: Picker }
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
      case 'collaboration-board':
      case 'background':
      case 'background-detail':
      case 'collaboration-records':
        return { kind: 'ps', picker }
      case 'schedule-inbox':
      case 'schedule-list':
      case 'schedule-runs':
        return { kind: 'schedule', picker }
      case 'config':
      case 'voice-config':
        return { kind: picker.source, picker }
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

export type ChoiceQuestionStep =
  | { readonly kind: 'update'; readonly question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> }
  | { readonly kind: 'answer'; readonly answer: Extract<QuestionAnswer, { readonly kind: 'choice-input' }> }
  | { readonly kind: 'consume' }

const CHOICE_QUESTION_PASSTHROUGH_KEYS = new Set<ShellKey['kind']>([
  'ctrl+c',
  'ctrl+o',
  'ctrl+t',
  'readerTop',
  'voice',
  'ctrl+r',
])

/**
 * Pure state machine for `choice-input` question prompt: returns `null` when
 * the key should pass through to global/session navigation handlers.
 */
export function reduceChoiceQuestionKey(
  question: Extract<QuestionPrompt, { readonly kind: 'choice-input' }>,
  input: ShellKey,
): ChoiceQuestionStep | null {
  if (CHOICE_QUESTION_PASSTHROUGH_KEYS.has(input.kind)) return null
  if (input.kind === 'up' || input.kind === 'down') {
    return {
      kind: 'update',
      question: { ...question, selected: question.selected === 0 ? 1 : 0, note: undefined },
    }
  }
  if (input.kind === 'char') {
    return {
      kind: 'update',
      question: { ...question, selected: 1, feedback: question.feedback + input.char, note: undefined },
    }
  }
  if (input.kind === 'paste') {
    const cleaned = input.text.replace(/[\r\n]+/g, ' ')
    if (cleaned === '') return { kind: 'consume' }
    return {
      kind: 'update',
      question: { ...question, selected: 1, feedback: question.feedback + cleaned, note: undefined },
    }
  }
  if (input.kind === 'backspace') {
    const next = [...question.feedback].slice(0, -1).join('')
    return { kind: 'update', question: { ...question, feedback: next, note: undefined } }
  }
  if (input.kind === 'escape') {
    if (question.title.startsWith('确认定时任务：') && question.feedback === '' && question.selected === 0) {
      return {
        kind: 'answer',
        answer: { kind: 'choice-input', requestId: question.requestId, action: 'feedback', text: '用户已取消' },
      }
    }
    if (question.feedback !== '' || question.selected === 1 || question.note !== undefined) {
      return { kind: 'update', question: { ...question, selected: 0, feedback: '', note: undefined } }
    }
    return { kind: 'consume' }
  }
  if (input.kind === 'enter') {
    const text = question.feedback.trim()
    if (question.selected === 0 && text === '') {
      return {
        kind: 'answer',
        answer: { kind: 'choice-input', requestId: question.requestId, action: 'approve' },
      }
    }
    if (text !== '') {
      return {
        kind: 'answer',
        answer: { kind: 'choice-input', requestId: question.requestId, action: 'feedback', text },
      }
    }
    return {
      kind: 'update',
      question: { ...question, note: '请输入调整建议，或按 ↑ 选择同意开始执行' },
    }
  }
  return { kind: 'consume' }
}

export type FilterableKeyStep =
  | { readonly kind: 'move'; readonly caret: number }
  | { readonly kind: 'edit'; readonly query: string; readonly caret: number }

/** Pure key transition for filterable pickers (`paths`, `skills`, `session`, `config`). */
export function reduceFilterablePickerKey(
  query: string,
  caret: number,
  input: ShellKey,
): FilterableKeyStep | null {
  if (input.kind === 'left' || input.kind === 'right') {
    return {
      kind: 'move',
      caret: input.kind === 'left' ? stepLeft(query, caret) : stepRight(query, caret),
    }
  }
  if (input.kind === 'char' || input.kind === 'paste' || input.kind === 'backspace' || input.kind === 'delete') {
    const from = input.kind === 'backspace' ? stepLeft(query, caret) : caret
    const to = input.kind === 'delete' ? stepRight(query, caret) : caret
    const text = input.kind === 'char' ? input.char : input.kind === 'paste' ? sanitizeForDisplay(input.text) : ''
    const next = query.slice(0, from) + text + query.slice(to)
    return { kind: 'edit', query: next, caret: from + text.length }
  }
  return null
}
