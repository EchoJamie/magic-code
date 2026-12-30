import type { SkillCatalogRow } from '@magic/protocol'
import { patchStatus } from './status-helpers.ts'
import type {
  ActiveWord,
  CommandSpec,
  Picker,
  PickerRow,
  PromptState,
  ShellView,
} from './types.ts'
import {
  COMMANDS,
  HINT_IDLE,
  HINT_PICKER,
  HINT_PICKER_CONFIG,
  HINT_PICKER_READ,
  HINT_PICKER_SESSION,
  HINT_PICKER_TASK,
  HINT_PROMPT,
} from './types.ts'

/** 仅在已落定且未归档的活跃会话中开放 `/btw` 旁路快问；空白未开始窗口与已归档会话直接隐藏入口。 */
export function canUseBtw(view: Pick<ShellView, 'sessionId' | 'archived'>): boolean {
  return view.sessionId !== null && !view.archived
}

export function commandsForView(
  view: Pick<ShellView, 'sessionId' | 'archived'>,
  commands: readonly CommandSpec[] = COMMANDS,
): readonly CommandSpec[] {
  return canUseBtw(view) ? commands : commands.filter((command) => command.name !== '/btw')
}

export function matchCommands(
  word: string,
  skills: readonly SkillCatalogRow[] = [],
  atStart = true,
  commands: readonly CommandSpec[] = COMMANDS,
): readonly CommandSpec[] {
  if (!word.startsWith('/')) return []
  if (/\s/.test(word)) return []

  const pool = atStart ? [...commands, ...skillCommands(word, skills)] : skillCommands(word, skills)
  const scored = pool
    .map((command) => ({ command, score: scoreOf(command.name, word) }))
    .filter((row) => row.score > 0)
    .sort((left, right) => right.score - left.score || left.command.name.localeCompare(right.command.name))

  return scored.map((row) => row.command)
}

export function activeWordOf(draft: string, caret: number): ActiveWord | undefined {
  const at = Math.max(0, Math.min(caret, draft.length))
  const head = draft.slice(0, at)
  const start = head.search(/[^\s]*$/)
  const word = head.slice(start)
  if (!word.startsWith('/')) return undefined

  return { start, end: at, word, atStart: /^\s*$/.test(draft.slice(0, start)) }
}

function skillCommands(word: string, skills: readonly SkillCatalogRow[]): readonly CommandSpec[] {
  if (word.replace(/^\//, '') === '') return []

  const reserved = new Set(COMMANDS.map((command) => command.name))
  const commands: CommandSpec[] = []

  for (const skill of skills) {
    const name = `/${skill.name}`
    if (reserved.has(name)) continue
    commands.push({ name, summary: skill.description })
  }

  return commands
}

function scoreOf(name: string, word: string): number {
  const haystack = name.toLowerCase()
  const needle = word.toLowerCase()
  if (needle === '') return 1
  if (haystack.startsWith(needle)) return 3
  if (haystack.includes(needle)) return 2

  let at = 0
  for (const char of haystack) {
    if (char === needle[at]) at += 1
    if (at === needle.length) return 1
  }

  return 0
}

/** 哪几行之前要画一条分组头（渲染与高度预算共用）。 */
export function groupHeads(rows: readonly PickerRow[]): readonly boolean[] {
  return rows.map((row, index) => row.group !== undefined && row.group !== rows[index - 1]?.group)
}

/** 打开临时层；空列表也保留查询、原因与返回入口。 */
export function openPicker(view: ShellView, picker: Picker): ShellView {
  const keys =
    picker.reader !== undefined
    || picker.source === 'collaboration'
    || picker.source === 'collaboration-board'
    || picker.source === 'background'
    || picker.source === 'background-detail'
      ? ''
      : picker.source === 'paths'
        ? '↑↓ 候选 · Tab 补全 · Enter 引用 · Esc 返回'
        : picker.source === 'skills'
          ? '↑↓ 候选 · Enter 引用 · Esc 返回'
          : picker.source === 'status'
            ? 'Esc 返回'
            : picker.source === 'mcp'
              ? HINT_PICKER_READ
              : picker.source === 'task'
                ? HINT_PICKER_TASK
                : picker.source === 'session'
                  ? HINT_PICKER_SESSION
                  : picker.source === 'config'
                    ? HINT_PICKER_CONFIG
                    : HINT_PICKER

  const supplied = picker.hint ?? ''
  const hint = /↑↓|Enter|Esc|esc|回车/.test(supplied) ? supplied : [supplied, keys].filter(Boolean).join('\n')
  return patchStatus(
    { ...view, loading: null, dock: { kind: 'picker', picker: { ...picker, ...(hint === '' ? {} : { hint }) } } },
    { hint: '' },
  )
}

/** 上下移动选择。 */
export function movePicker(view: ShellView, delta: number): ShellView {
  if (view.dock.kind !== 'picker') return view

  const { picker } = view.dock
  const count = picker.rows.length
  if (count === 0) return view

  const selected = (picker.selected + delta + count) % count
  return { ...view, dock: { kind: 'picker', picker: { ...picker, selected } } }
}

/** 开一次本地小输入——接管输入行。 */
export function openPrompt(view: ShellView, prompt: PromptState): ShellView {
  return patchStatus({ ...view, dock: { kind: 'prompt', prompt } }, { hint: HINT_PROMPT })
}

/** 收起本地小输入——Esc 不留痕迹。 */
export function closePrompt(view: ShellView): ShellView {
  return view.dock.kind === 'prompt' ? patchStatus({ ...view, dock: { kind: 'input' } }, { hint: HINT_IDLE }) : view
}

/** 收起选择器——Esc 不留痕迹。 */
export function closePicker(view: ShellView): ShellView {
  return view.dock.kind === 'picker'
    ? patchStatus({ ...view, loading: null, dock: { kind: 'input' } }, { hint: HINT_IDLE })
    : view.loading != null
      ? { ...view, loading: null }
      : view
}

/** 当前选中项。 */
export function picked(view: ShellView): PickerRow | undefined {
  if (view.dock.kind !== 'picker') return undefined
  return view.dock.picker.rows[view.dock.picker.selected]
}

/** 行内参数提示：草稿首个词命中带 argHint 的命令且参数为空时返回提示文本。 */
export function argHintOf(draft: string, commands: readonly CommandSpec[] = COMMANDS): string | undefined {
  const word = draft.split(/\s+/)[0] ?? ''
  const spec = commands.find((one) => one.name === word)
  if (spec?.argHint === undefined) return undefined
  const rest = draft.slice(word.length)
  return /^\s*$/.test(rest) ? spec.argHint : undefined
}
