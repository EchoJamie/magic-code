import type { InputPurpose } from '@magic/contracts'
import type { DraftRef } from '../components/inline.ts'
import type { CompletionState, QueuedInputView, ShellView } from '../view.ts'

export type ComposerSlice = {
  readonly draft: string
  readonly caret: number
  readonly refs: readonly DraftRef[]
  readonly completion: CompletionState | null
  readonly inputPurpose: InputPurpose
  readonly queued: readonly QueuedInputView[]
  readonly exitArmed: boolean
  readonly flash: string | null
}

export function selectComposerSlice(view: ShellView): ComposerSlice {
  return {
    draft: view.draft,
    caret: view.caret,
    refs: view.refs,
    completion: view.completion,
    inputPurpose: view.inputPurpose,
    queued: view.queued,
    exitArmed: view.exitArmed,
    flash: view.flash,
  }
}

export function composerSliceEqual(a: ComposerSlice, b: ComposerSlice): boolean {
  return (
    a.draft === b.draft &&
    a.caret === b.caret &&
    a.refs === b.refs &&
    a.completion === b.completion &&
    a.inputPurpose === b.inputPurpose &&
    a.queued === b.queued &&
    a.exitArmed === b.exitArmed &&
    a.flash === b.flash
  )
}
