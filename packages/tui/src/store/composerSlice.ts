import type { AgentId, Command, InputPurpose, SessionId } from '@magic/protocol'
import { composerLayout } from '../components/composer.ts'
import { imageIndexOf, refStartingAt, type DraftRef } from '../components/inline.ts'
import {
  HINT_COMPLETION,
  HINT_IDLE,
  HINT_WORKING,
  activeWordOf,
  commandsForView,
  draftRefsFromWire,
  escapeHintOf,
  matchCommands,
  type CompletionState,
  type QueuedInputView,
  type ShellView,
} from '../view.ts'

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

export function completionHint(more: number): string {
  return more > 0 ? `${HINT_COMPLETION}（还有 ${more} 条）` : HINT_COMPLETION
}

export function idleHintOf(from: ShellView): string {
  if (from.draft.length > 0 || from.refs.length > 0) {
    return from.status.state === 'working' ? 'Esc 停止 · ctrl+c 清空草稿' : '/ 命令 · ctrl+c 清空草稿'
  }
  const escape = escapeHintOf(from)
  if (escape !== undefined) return escape
  if (from.status.state === 'working') return HINT_WORKING
  if (from.status.state === 'retrying') return from.status.hint
  return HINT_IDLE
}

export function computeCompletion(next: ShellView, browsingHistory: boolean): ShellView {
  if (next.dock.kind !== 'input' || browsingHistory) return { ...next, completion: null }

  const at = activeWordOf(next.draft, next.caret)
  const found = matchCommands(
    at?.word ?? '',
    next.skills?.skills ?? [],
    at?.atStart ?? true,
    commandsForView(next),
  )
  const candidates = found

  // 光标正停在已绑定引用末尾时不重复推荐，避免吞掉紧随其后的回车提交。
  const standing = at === undefined ? undefined : refStartingAt(next.refs, at.start)
  const already = standing !== undefined && standing.end === at?.end
  const open = candidates.length > 0 && !already

  return {
    ...next,
    completion: open ? { candidates, selected: 0 } : null,
    status: {
      ...next.status,
      hint: open ? completionHint(found.length - candidates.length) : idleHintOf(next),
    },
  }
}

export function moveCompletionSelection(from: ShellView, delta: number): ShellView {
  const completion = from.completion
  if (completion === null) return from

  const count = completion.candidates.length
  const selected = (completion.selected + delta + count) % count
  return { ...from, completion: { ...completion, selected } }
}

export function applyCompletionCommand(from: ShellView, browsingHistory: boolean): ShellView {
  const row = from.completion?.candidates[from.completion.selected]
  if (row === undefined) return from

  return computeCompletion(
    {
      ...from,
      draft: `${row.name} `,
      caret: row.name.length + 1,
      completion: null,
    },
    browsingHistory,
  )
}

/** 词边界且非转义的 `@` 触发路径补全。 */
export function opensPathAt(draft: string, at: number): boolean {
  if (at < 1 || draft[at - 1] !== '@') return false
  const before = at >= 2 ? (draft[at - 2] ?? '') : ''
  if (before === '\\') return false
  return before === '' || /\s/.test(before)
}

/** 多行草稿内跨折行移动光标，避开引用内部并在跨行时沿目标列对齐。 */
export function verticalCaretMove(
  draft: string,
  refs: readonly DraftRef[],
  caret: number,
  columns: number,
  delta: -1 | 1,
  preferredColumn: number | null,
): { readonly caret: number; readonly preferredColumn: number } | null {
  const layout = composerLayout(draft, caret, columns)
  if (layout.rows.length <= 1) return null

  const row = layout.caretRow ?? 0
  const target = Math.max(0, Math.min(layout.rows.length - 1, row + delta))
  if (target === row) return { caret, preferredColumn: preferredColumn ?? layout.caretCol }

  const targetCol = preferredColumn ?? layout.caretCol
  const points = [
    0,
    ...Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(draft), (one) => one.index + one.segment.length),
  ].filter((at) => !refs.some((ref) => ref.start < at && at < ref.end))

  const geometry = new Map<number, ReturnType<typeof composerLayout>>()
  const at = (index: number) => {
    let found = geometry.get(index)
    if (found === undefined) {
      found = composerLayout(draft, points[index]!, columns)
      geometry.set(index, found)
    }
    return found
  }
  const lower = (pred: (index: number) => boolean, from = 0, to = points.length) => {
    while (from < to) {
      const mid = Math.floor((from + to) / 2)
      if (pred(mid)) to = mid
      else from = mid + 1
    }
    return from
  }
  const start = lower((index) => (at(index).caretRow ?? 0) >= target)
  const end = lower((index) => (at(index).caretRow ?? 0) > target, start)
  const near = lower((index) => at(index).caretCol >= targetCol, start, end)
  const choices = [near - 1, near].filter((index) => index >= start && index < end)
  const best = choices.sort(
    (a, b) => Math.abs(at(a).caretCol - targetCol) - Math.abs(at(b).caretCol - targetCol),
  )[0]

  return { caret: best === undefined ? caret : points[best]!, preferredColumn: targetCol }
}

/** 认下草稿中已存在的 `Image#N` 编号，避免续编新图时撞号。 */
export function adoptImageNumbers(imageNames: Map<string, number>, refs: readonly DraftRef[]): void {
  for (const ref of refs) {
    if (ref.kind !== 'image') continue
    const n = imageIndexOf(ref.marker)
    if (n === undefined) continue
    const key = ref.blob ?? ref.fingerprint ?? `__marker_${n}`
    if (imageNames.has(key)) continue
    imageNames.set(key, n)
  }
}

export function nextImageNumber(imageNames: Map<string, number>, key: string, refs: readonly DraftRef[]): number {
  adoptImageNumbers(imageNames, refs)
  const known = imageNames.get(key)
  if (known !== undefined) return known
  const next = Math.max(0, ...imageNames.values()) + 1
  imageNames.set(key, next)
  return next
}

/** 断连或远端离线时，将尚未获服务端受理的排队输入整组还回草稿并偏移引用区间。 */
export function restoreUnackedQueued(view: ShellView): {
  readonly view: ShellView
  readonly unacked: readonly QueuedInputView[]
  readonly restoredRefs: readonly DraftRef[]
} {
  const unacked = view.queued.filter((one) => one.ack !== true)
  if (unacked.length === 0) return { view, unacked, restoredRefs: [] }

  const text = unacked.map((one) => one.text).join('\n\n')
  let cursor = view.draft.length === 0 ? 0 : view.draft.length + 2
  const restoredRefs: DraftRef[] = []
  for (const one of unacked) {
    for (const ref of one.refs ?? []) {
      restoredRefs.push({ ...ref, start: ref.start + cursor, end: ref.end + cursor })
    }
    cursor += one.text.length + 2
  }
  return {
    view: {
      ...view,
      queued: view.queued.filter((one) => one.ack === true),
      draft: view.draft === '' ? text : `${view.draft}\n\n${text}`,
      caret: view.draft === '' ? text.length : view.caret,
      refs: [...view.refs, ...restoredRefs],
    },
    unacked,
    restoredRefs,
  }
}

export type PendingRecallEntry = {
  readonly ref: string
  readonly text: string
  readonly refs?: readonly DraftRef[]
  readonly sessionId: SessionId | null
  readonly member: AgentId | undefined
  readonly sent: boolean
  readonly revision?: number
}

/**
 * Alt+Up 服务端确认撤回计划：
 * - `pending`：记录待确认撤回并生成 `input.manage(withdraw)`（重复按键去重）；
 * - `executing`：插入已胜出，不撤回、留待 `message.user` 正常上屏；
 * - 未受理在途（`pendingInputs` 尚无行）：记为 `sent: false`，待 `input.pending` 到达后补发撤回。
 * 绝不提前清空 `view.queued` 或往 `view.draft` 预填副本。
 */
export function planQueuedRecall(
  view: ShellView,
  inputMember: ShellView['inputMember'],
  existingRecalls: ReadonlyMap<string, PendingRecallEntry>,
): {
  readonly commands: readonly Command[]
  readonly added: readonly PendingRecallEntry[]
} {
  if (view.queued.length === 0) return { commands: [], added: [] }

  const commands: Command[] = []
  const added: PendingRecallEntry[] = []

  for (const item of view.queued) {
    const row = view.pendingInputs.find((one) => one.ref === item.ref)
    const already = existingRecalls.get(item.ref)

    if (row === undefined) {
      if (already !== undefined) continue
      added.push({
        ref: item.ref,
        text: item.text,
        ...(item.refs === undefined || item.refs.length === 0 ? {} : { refs: item.refs }),
        sessionId: view.sessionId,
        member: inputMember,
        sent: false,
      })
      continue
    }

    if (row.state !== 'pending') continue
    if (already?.sent === true && already.revision === row.revision) continue

    const sourceRefs = row.input.refs !== undefined ? draftRefsFromWire(row.input.refs) : item.refs
    const text = row.truncated === true ? item.text : row.input.text
    added.push({
      ref: item.ref,
      text,
      ...(sourceRefs === undefined || sourceRefs.length === 0 ? {} : { refs: sourceRefs }),
      sessionId: view.sessionId,
      member: inputMember,
      sent: true,
      revision: row.revision,
    })
    commands.push({
      type: 'input.manage',
      action: 'withdraw',
      ref: item.ref,
      revision: row.revision,
      ...(inputMember === undefined ? {} : { member: inputMember }),
    })
  }

  return { commands, added }
}

/** 将服务端经 `withdrawnRefs` 原子确认撤回的条目回填到草稿，并按当前草稿偏移引用区间。 */
export function applyConfirmedRecalls(
  view: ShellView,
  items: readonly { readonly text: string; readonly refs?: readonly DraftRef[] }[],
): {
  readonly view: ShellView
  readonly restoredRefs: readonly DraftRef[]
} {
  if (items.length === 0) return { view, restoredRefs: [] }

  const text = items.map((one) => one.text).join('\n\n')
  const wasEmpty = view.draft === ''
  const wasAtEnd = view.caret >= view.draft.length
  let cursor = wasEmpty ? 0 : view.draft.length + 2
  const restoredRefs: DraftRef[] = []

  for (const item of items) {
    for (const ref of item.refs ?? []) {
      restoredRefs.push({ ...ref, start: ref.start + cursor, end: ref.end + cursor })
    }
    cursor += item.text.length + 2
  }

  const nextDraft = wasEmpty ? text : `${view.draft}\n\n${text}`
  const nextCaret = wasEmpty || wasAtEnd ? nextDraft.length : view.caret

  return {
    view: {
      ...view,
      draft: nextDraft,
      caret: nextCaret,
      refs: [...view.refs, ...restoredRefs],
    },
    restoredRefs,
  }
}
