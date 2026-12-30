import { sanitizeForDisplay } from '@magic/protocol'
import type {
  EventDataOf,
  KernelEvent,
  SessionId,
  SkillCatalogRow,
  UsedSkill,
} from '@magic/protocol'
import { clip, composerLayout, inkWidth, lineSpan, stepLeft } from '../../components/composer.ts'
import {
  backspaceRange,
  deleteRange,
  insertText,
  markerOf,
  removeRange,
  replaceWith,
  stepLeftOver,
  stepRightOver,
  type DraftRef,
} from '../../components/inline.ts'
import { displayWidth, truncate } from '../../components/lines.ts'
import type { LogLine } from '../../components/log.ts'
import { opensPathAt, verticalCaretMove } from '../../store/composerSlice.ts'
import { SYMBOLS, type ThemeTokens } from '../../theme/tokens.ts'
import { isTargetOffline, type LogRow, type ShellView, type UserImage } from '../../view.ts'
import { matchesOf, screenLayout, textOfLine, type ScreenLayout } from './transcript.ts'

export type BtwTurnStatus = 'thinking' | 'streaming' | 'completed' | 'cancelled' | 'failed'

export type BtwTurn = {
  readonly requestId: string
  readonly questionText: string
  readonly images: readonly UserImage[]
  readonly skills: readonly UsedSkill[]
  readonly submittedDraft: {
    readonly text: string
    readonly refs: readonly DraftRef[]
  }
  readonly status: BtwTurnStatus
  readonly answerText: string
  readonly model?: string | undefined
  readonly reason?: string | undefined
  readonly beforeFirstToken?: boolean | undefined
}

export type BtwPathCandidate = {
  readonly id: string
  readonly kind: 'file' | 'dir' | 'session'
  readonly display: string
  readonly source: string
  readonly meta: string
  readonly external?: true
}

export type BtwPathPicker = {
  readonly anchor: { readonly start: number; readonly end: number }
  readonly query: string
  readonly selected: number
  readonly candidates: readonly BtwPathCandidate[]
  readonly pending: boolean
}

export type BtwSkillCompletion = {
  readonly anchor: { readonly start: number; readonly end: number }
  readonly query: string
  readonly selected: number
  readonly candidates: readonly SkillCatalogRow[]
}

export type BtwFocusMode = 'browse' | 'compose'

export type BtwSessionState = {
  readonly session: SessionId
  readonly forkId: string
  readonly mode: BtwFocusMode
  readonly turns: readonly BtwTurn[]
  readonly model: string | null
  readonly top: number
  readonly followBottom: boolean
  readonly asking: string | null
  readonly term: string
  readonly at: number
  readonly draft: string
  readonly caret: number
  readonly refs: readonly DraftRef[]
  readonly verticalColumn: number | null
  readonly pathPicker: BtwPathPicker | null
  readonly skillCompletion: BtwSkillCompletion | null
  readonly note: string | null
  readonly cancelRequestedId?: string | null | undefined
  readonly terminated?: boolean | undefined
}

export type BtwKey =
  | { readonly kind: 'up' }
  | { readonly kind: 'down' }
  | { readonly kind: 'left' }
  | { readonly kind: 'right' }
  | { readonly kind: 'home' }
  | { readonly kind: 'end' }
  | { readonly kind: 'pageUp' }
  | { readonly kind: 'pageDown' }
  | { readonly kind: 'ctrl+a' }
  | { readonly kind: 'ctrl+e' }
  | { readonly kind: 'ctrl+u' }
  | { readonly kind: 'ctrl+d' }
  | { readonly kind: 'ctrl+k' }
  | { readonly kind: 'ctrl+p' }
  | { readonly kind: 'ctrl+n' }
  | { readonly kind: 'ctrl+c' }
  | { readonly kind: 'ctrl+v' }
  | { readonly kind: 'ctrl+o' }
  | { readonly kind: 'tab' }
  | { readonly kind: 'enter' }
  | { readonly kind: 'newline' }
  | { readonly kind: 'backspace' }
  | { readonly kind: 'delete' }
  | { readonly kind: 'escape' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'paste'; readonly text: string }

export type BtwEffect =
  | { readonly type: 'submit'; readonly text: string; readonly refs: readonly DraftRef[] }
  | { readonly type: 'cancel'; readonly requestId: string }
  | { readonly type: 'close' }
  | { readonly type: 'queryPaths'; readonly query: string }
  | { readonly type: 'querySkills' }
  | { readonly type: 'pasteImage' }
  | { readonly type: 'copy'; readonly scope: 'latest' | 'all'; readonly text: string }

export type BtwStepContext = {
  readonly columns: number
  readonly screenRows: number
  readonly skills: readonly SkillCatalogRow[]
  readonly reservedCommands: ReadonlySet<string>
}

export type BtwStepOutcome = {
  readonly state: BtwSessionState
  readonly effects: readonly BtwEffect[]
}

const MAX_POPUP_VISIBLE = 5
const COMPOSE_PLACEHOLDER = '继续追问（只读 · 支持 @文件 /技能 与 Ctrl+V 贴图）…'

export function createBtwSessionState(input: {
  readonly session: SessionId
  readonly forkId: string
  readonly model?: string | null | undefined
  readonly initialTurn?: BtwTurn | undefined
}): BtwSessionState {
  const hasTurn = input.initialTurn !== undefined
  return {
    session: input.session,
    forkId: input.forkId,
    mode: hasTurn ? 'browse' : 'compose',
    turns: hasTurn ? [input.initialTurn!] : [],
    model: input.model ?? null,
    top: 0,
    followBottom: true,
    asking: null,
    term: '',
    at: 0,
    draft: '',
    caret: 0,
    refs: [],
    verticalColumn: null,
    pathPicker: null,
    skillCompletion: null,
    note: null,
    terminated: false,
  }
}

export function activeInFlightBtwTurn(state: BtwSessionState): BtwTurn | undefined {
  for (let i = state.turns.length - 1; i >= 0; i -= 1) {
    const turn = state.turns[i]!
    if (turn.status === 'thinking' || turn.status === 'streaming') return turn
  }
  return undefined
}

// eslint-disable-next-line no-control-regex
const ANSI_OR_ESCAPE_SEQUENCE =
  /\u001b\](?:[^\u0007\u001b\u009c]|\u001b(?!\\))*(?:\u0007|\u001b\\|\u009c|$)|\u009d(?:[^\u0007\u001b\u009c]|\u001b(?!\\))*(?:\u0007|\u001b\\|\u009c|$)|\u001b[PX^_](?:[^\u001b\u009c]|\u001b(?!\\))*(?:\u001b\\|\u009c|$)|[\u0090\u0098\u009e\u009f](?:[^\u001b\u009c]|\u001b(?!\\))*(?:\u001b\\|\u009c|$)|\u001b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\u009b[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\u001b[\x20-\x7e]/g

/**
 * 净化多行草稿、粘贴片段与对话正文中的终端转义序列、控制字符（保留 `\n` 与 `\t`）、Bidi 覆写与孤立代理码元，
 * 严防备用屏直写 `stdout` 时发生 `?1049l` / `2J` 屏幕击穿、视觉重排或 `\x08` 光标列偏移。
 */
export function sanitizeBtwMultilineText(text: string): string {
  if (text === '') return ''
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(ANSI_OR_ESCAPE_SEQUENCE, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\ud800-\udfff]/gu, '')
}

/** 净化单行搜索词与底栏提示：先剥离 ANSI 转义序列，再折平空白并过滤一切控制字节。 */
export function sanitizeBtwInlineText(text: string): string {
  if (text === '') return ''
  return sanitizeForDisplay(sanitizeBtwMultilineText(text).replace(/[\r\n\t]+/g, ' '))
}

export function btwRowsOf(turns: readonly BtwTurn[]): readonly LogRow[] {
  const rows: LogRow[] = []
  for (const turn of turns) {
    rows.push({
      kind: 'user',
      key: `btw:u:${turn.requestId}`,
      text: sanitizeBtwMultilineText(turn.questionText),
      echoed: true,
      ...(turn.images.length > 0
        ? {
            images: turn.images.map((img) => ({
              ...img,
              marker: sanitizeBtwInlineText(img.marker ?? ''),
              name: sanitizeBtwInlineText(img.name ?? ''),
              label: sanitizeBtwInlineText(img.label ?? ''),
            })),
          }
        : {}),
      ...(turn.skills.length > 0
        ? {
            skills: turn.skills.map((sk) => ({
              ...sk,
              name: sanitizeBtwInlineText(sk.name ?? ''),
              ...(sk.label === undefined ? {} : { label: sanitizeBtwInlineText(sk.label) }),
            })),
          }
        : {}),
    })
    if (turn.answerText !== '') {
      rows.push({
        kind: 'assistant',
        key: `btw:a:${turn.requestId}`,
        text: sanitizeBtwMultilineText(turn.answerText),
      })
    } else if (turn.status === 'thinking' || turn.status === 'streaming') {
      rows.push({
        kind: 'thinking',
        key: `btw:th:${turn.requestId}`,
        text: '✦ 思考中…',
        startedAt: null,
        lastAt: null,
        flowing: true,
      })
    }
    if (turn.status === 'cancelled') {
      rows.push({
        kind: 'receipt',
        key: `btw:cancel:${turn.requestId}`,
        text: '已停止本轮旁路快问',
        tone: 'info',
      })
    } else if (turn.status === 'failed') {
      rows.push({
        kind: 'receipt',
        key: `btw:fail:${turn.requestId}`,
        text: `旁路快问失败：${sanitizeBtwMultilineText(turn.reason ?? '未知原因')}`,
        tone: 'warn',
      })
    }
  }
  return rows
}

export function btwLatestAnswer(turns: readonly BtwTurn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const answer = turns[i]!.answerText.trim()
    if (answer !== '') return turns[i]!.answerText
  }
  return null
}

export function btwMarkdownAllTurns(turns: readonly BtwTurn[]): string {
  const blocks: string[] = []
  turns.forEach((turn, idx) => {
    const answer =
      turn.answerText.trim() !== ''
        ? turn.answerText.trim()
        : turn.status === 'failed'
          ? `（失败：${turn.reason ?? '未知原因'}）`
          : turn.status === 'cancelled'
            ? '（已取消）'
            : '（生成中…）'
    blocks.push(`### Q${idx + 1}: ${turn.questionText.trim()}\n\n${answer}`)
  })
  return blocks.join('\n\n---\n\n')
}

export type MainTaskPill = {
  readonly text: string
  readonly tone: 'muted' | 'brand' | 'warn' | 'danger'
  readonly bold?: boolean
}

export function mainTaskPillOf(mainView: ShellView, isConnected: boolean): MainTaskPill {
  if (!isConnected || mainView.status.state === 'lost') {
    return {
      text: `${SYMBOLS.fail} Engine 连接已断开`,
      tone: 'danger',
    }
  }
  if (mainView.question != null) {
    return {
      text: `${SYMBOLS.warn} 主任务等待确认（按 Esc 返回处理）`,
      tone: 'warn',
      bold: true,
    }
  }
  if (isTargetOffline(mainView)) {
    return {
      text: `${SYMBOLS.warn} 远端节点离线`,
      tone: 'warn',
    }
  }
  if (mainView.archived) {
    return {
      text: `${SYMBOLS.warn} 当前会话已归档（按 Esc 返回）`,
      tone: 'warn',
    }
  }
  if (mainView.status.state === 'retrying') {
    return {
      text: '↻ 主任务：退避重试中…',
      tone: 'warn',
    }
  }
  if (mainView.status.state === 'working') {
    const running = mainView.rows.filter(
      (row): row is Extract<LogRow, { kind: 'tool' }> => row.kind === 'tool' && row.state === 'running',
    )
    if (running.length > 1) {
      return { text: `${SYMBOLS.dot} 主任务：正在执行 ${running.length} 项工具…`, tone: 'brand' }
    }
    if (running.length === 1) {
      return { text: `${SYMBOLS.dot} 主任务：正在执行 ${sanitizeBtwInlineText(running[0]!.name)}…`, tone: 'brand' }
    }
    return { text: `${SYMBOLS.dot} 主任务：流式生成中…`, tone: 'brand' }
  }
  return { text: `${SYMBOLS.ok} 主任务已就绪`, tone: 'muted' }
}

export function reduceBtwEvent(
  state: BtwSessionState,
  event: Extract<KernelEvent, { readonly kind: 'btw.state' }>,
): BtwSessionState {
  const data = event.data
  if (data.forkId !== state.forkId) return state
  if (state.terminated === true) return state
  if (data.requestId === '' && data.state === 'failed') {
    return terminateBtwSession(
      state,
      data.reason ?? '当前旁路视窗已结束（按 Esc 返回主界面）',
    )
  }
  const turnIndex = state.turns.findIndex((one) => one.requestId === data.requestId)
  if (turnIndex === -1) {
    if (data.forkTerminated === true) {
      return terminateBtwSession(
        state,
        data.reason ?? '当前旁路视窗已结束（按 Esc 返回主界面）',
      )
    }
    return state
  }

  const target = state.turns[turnIndex]!
  if (target.status === 'completed' || target.status === 'cancelled' || target.status === 'failed') {
    if (data.forkTerminated === true) {
      return terminateBtwSession(
        state,
        data.reason ?? state.note ?? '当前旁路视窗已结束（按 Esc 返回主界面）',
      )
    }
    return state
  }
  const nextModel = data.model ?? state.model

  let updated: BtwTurn = target
  let nextState: BtwSessionState = { ...state, model: nextModel }

  switch (data.state) {
    case 'thinking':
      updated = { ...target, status: 'thinking', ...(data.model === undefined ? {} : { model: data.model }) }
      break
    case 'streaming':
      updated = {
        ...target,
        status: 'streaming',
        answerText: target.answerText + (data.delta ?? ''),
        ...(data.model === undefined ? {} : { model: data.model }),
      }
      break
    case 'completed':
      updated = {
        ...target,
        status: 'completed',
        ...(data.model === undefined ? {} : { model: data.model }),
      }
      if (nextState.note === '正在停止当前生成…') {
        nextState = { ...nextState, note: null }
      }
      if (nextState.cancelRequestedId === data.requestId) {
        nextState = { ...nextState, cancelRequestedId: null }
      }
      break
    case 'cancelled':
      updated = {
        ...target,
        status: 'cancelled',
        ...(data.reason === undefined ? {} : { reason: data.reason }),
        ...(data.model === undefined ? {} : { model: data.model }),
      }
      nextState = {
        ...nextState,
        note: null,
        ...(nextState.cancelRequestedId === data.requestId ? { cancelRequestedId: null } : {}),
      }
      break
    case 'failed': {
      const beforeFirstToken = data.beforeFirstToken === true || target.answerText === ''
      updated = {
        ...target,
        status: 'failed',
        reason: data.reason ?? '未知错误',
        beforeFirstToken,
        ...(data.model === undefined ? {} : { model: data.model }),
      }
      nextState = {
        ...nextState,
        note: null,
        ...(nextState.cancelRequestedId === data.requestId ? { cancelRequestedId: null } : {}),
      }
      if (beforeFirstToken && nextState.draft === '' && nextState.refs.length === 0) {
        nextState = {
          ...nextState,
          mode: 'compose',
          draft: target.submittedDraft.text,
          caret: target.submittedDraft.text.length,
          refs: target.submittedDraft.refs,
          pathPicker: null,
          skillCompletion: null,
          note: '请求在首字到达前失败，原提问已回填至输入框可修改重试',
        }
      }
      break
    }
  }

  const turns = state.turns.map((one, idx) => (idx === turnIndex ? updated : one))
  if (data.forkTerminated === true) {
    const hasDraft = nextState.draft !== '' || nextState.refs.length > 0
    return {
      ...nextState,
      turns,
      ...(hasDraft ? {} : { mode: 'browse' as const, asking: null }),
      pathPicker: null,
      skillCompletion: null,
      terminated: true,
      note: data.reason ?? nextState.note ?? '当前旁路视窗已结束（按 Esc 返回主界面）',
    }
  }
  return { ...nextState, turns }
}

export function failInFlightBtwOnDisconnect(state: BtwSessionState, reason: string): BtwSessionState {
  const inFlight = activeInFlightBtwTurn(state)
  if (inFlight === undefined) return state
  return reduceBtwEvent(state, {
    id: 0,
    turn: null,
    at: 0,
    session: state.session,
    kind: 'btw.state',
    data: {
      forkId: state.forkId,
      requestId: inFlight.requestId,
      state: 'failed',
      reason,
      ...(inFlight.answerText.trim() === '' ? { beforeFirstToken: true } : {}),
    },
  })
}

export function terminateBtwSession(state: BtwSessionState, reason: string): BtwSessionState {
  const settled = failInFlightBtwOnDisconnect(state, reason)
  const hasDraft = settled.draft !== '' || settled.refs.length > 0
  return {
    ...settled,
    ...(hasDraft ? {} : { mode: 'browse' as const, asking: null }),
    pathPicker: null,
    skillCompletion: null,
    terminated: true,
    note: reason,
  }
}

export function syncBtwPathCandidates(
  state: BtwSessionState,
  paths: EventDataOf['paths.catalog'] | null,
  sessions: EventDataOf['session.references'] | null,
): BtwSessionState {
  const picker = state.pathPicker
  if (picker === null) return state

  const pathMatches = paths !== null && paths.query === picker.query
  const sessionMatches = sessions !== null && sessions.query === picker.query

  const candidates: BtwPathCandidate[] = []
  if (pathMatches) {
    for (const row of paths.rows) {
      candidates.push({
        id: `path:${row.path}`,
        kind: row.kind === 'directory' ? 'dir' : 'file',
        display: row.display,
        source: row.path,
        meta: row.kind === 'directory' ? 'dir' : 'file',
        ...(row.external ? { external: true as const } : {}),
      })
    }
  }
  if (sessionMatches) {
    for (const row of sessions.rows) {
      const title = row.title ?? row.member?.name ?? '未命名会话'
      candidates.push({
        id: `session:${row.id}`,
        kind: 'session',
        display: title,
        source: row.id,
        meta: 'session',
      })
    }
  }

  const prevSelectedId = picker.candidates[picker.selected]?.id
  const nextIndex = prevSelectedId === undefined ? 0 : candidates.findIndex((c) => c.id === prevSelectedId)
  const selected = candidates.length === 0 ? 0 : Math.max(0, nextIndex)

  return {
    ...state,
    pathPicker: {
      ...picker,
      candidates,
      selected,
      pending: !pathMatches,
    },
  }
}

function computeSkillCompletion(
  draft: string,
  caret: number,
  refs: readonly DraftRef[],
  skills: readonly SkillCatalogRow[],
  reservedCommands: ReadonlySet<string>,
): BtwSkillCompletion | null {
  const at = Math.max(0, Math.min(caret, draft.length))
  const head = draft.slice(0, at)
  const start = head.search(/[^\s]*$/)
  const word = head.slice(start)
  if (!word.startsWith('/') || word.length <= 1 || /\s/.test(word)) return null
  if (refs.some((ref) => ref.start <= start && ref.end >= at)) return null

  const needle = word.slice(1).toLowerCase()
  const matched = skills
    .filter((skill) => !reservedCommands.has(`/${skill.name}`) && skill.name.toLowerCase().includes(needle))
    .sort((a, b) => {
      const aStarts = a.name.toLowerCase().startsWith(needle) ? 0 : 1
      const bStarts = b.name.toLowerCase().startsWith(needle) ? 0 : 1
      return aStarts - bStarts || a.name.localeCompare(b.name)
    })

  if (matched.length === 0) return null
  return {
    anchor: { start, end: at },
    query: word.slice(1),
    selected: 0,
    candidates: matched,
  }
}

export function syncBtwSkills(
  state: BtwSessionState,
  skills: readonly SkillCatalogRow[],
  reservedCommands: ReadonlySet<string>,
): BtwSessionState {
  if (state.mode !== 'compose' || state.pathPicker !== null) return state
  return {
    ...state,
    skillCompletion: computeSkillCompletion(state.draft, state.caret, state.refs, skills, reservedCommands),
  }
}

function maxDraftLinesOf(screenRows: number): number {
  return Math.max(1, Math.min(6, Math.floor(Math.max(3, screenRows) / 3)))
}

type BtwChromePlan = {
  readonly actualCols: number
  readonly actualRows: number
  readonly compact: boolean
  readonly headerRows: number
  readonly bodyHeight: number
  readonly hasImageRow: boolean
  readonly popupLimit: number
  readonly popupRows: number
  readonly maxEditorLines: number
  readonly editorLayout: ReturnType<typeof composerLayout> | null
}

function safeDraftForRender(draft: string): string {
  return (
    draft
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, '·')
      .replace(/[\ud800-\udfff]/gu, '·')
  )
}

function computeBtwChromePlan(
  state: BtwSessionState,
  columns: number,
  screenRows: number,
): BtwChromePlan {
  const actualCols = Math.max(1, Math.floor(columns))
  const actualRows = Math.max(1, Math.floor(screenRows))
  const compact = actualRows < 7 || actualCols < 8

  if (compact) {
    if (state.mode === 'compose' && actualRows >= 2 && actualCols >= 6) {
      const headerRows = actualRows >= 3 ? 1 : 0
      const footerRows = actualRows >= 4 ? 1 : 0
      const editorLayout = composerLayout(safeDraftForRender(state.draft), state.caret, actualCols, 1, state.refs)
      const bodyHeight = Math.max(0, actualRows - headerRows - 1 - footerRows)
      return {
        actualCols,
        actualRows,
        compact: true,
        headerRows,
        bodyHeight,
        hasImageRow: false,
        popupLimit: 0,
        popupRows: 0,
        maxEditorLines: 1,
        editorLayout,
      }
    }
    const headerRows = actualRows >= 3 ? 1 : 0
    const footerRows = actualRows >= 2 ? 1 : 0
    const bodyHeight = Math.max(1, actualRows - headerRows - footerRows)
    return {
      actualCols,
      actualRows,
      compact: true,
      headerRows,
      bodyHeight,
      hasImageRow: false,
      popupLimit: 0,
      popupRows: 0,
      maxEditorLines: 0,
      editorLayout: null,
    }
  }

  const headerRows = 2
  if (state.mode === 'browse') {
    return {
      actualCols,
      actualRows,
      compact: false,
      headerRows,
      bodyHeight: Math.max(1, actualRows - 4),
      hasImageRow: false,
      popupLimit: 0,
      popupRows: 0,
      maxEditorLines: 0,
      editorLayout: null,
    }
  }

  const hasImageRow = state.refs.some((r) => r.kind === 'image') && actualRows >= 8
  const imageRows = hasImageRow ? 1 : 0
  const maxPopupBudget = Math.max(0, actualRows - 8 - imageRows)
  const popupLimit = maxPopupBudget >= 2 ? Math.min(MAX_POPUP_VISIBLE, maxPopupBudget - 1) : 0
  const popupRows =
    state.pathPicker !== null && popupLimit >= 1
      ? 1 + Math.max(1, Math.min(popupLimit, state.pathPicker.candidates.length))
      : state.skillCompletion !== null && popupLimit >= 1 && state.skillCompletion.candidates.length > 0
        ? 1 + Math.min(popupLimit, state.skillCompletion.candidates.length)
        : 0

  const fixedComposeChrome = popupRows + 3 + imageRows
  const maxEditorLines = Math.max(
    1,
    Math.min(maxDraftLinesOf(actualRows), actualRows - headerRows - 1 - fixedComposeChrome),
  )
  const editorLayout = composerLayout(
    safeDraftForRender(state.draft),
    state.caret,
    actualCols,
    maxEditorLines,
    state.refs,
  )
  const bottomCount = fixedComposeChrome + editorLayout.rows.length
  const bodyHeight = Math.max(1, actualRows - headerRows - bottomCount)

  return {
    actualCols,
    actualRows,
    compact: false,
    headerRows,
    bodyHeight,
    hasImageRow,
    popupLimit,
    popupRows,
    maxEditorLines,
    editorLayout,
  }
}

function computeTranscriptLayout(state: BtwSessionState, columns: number, screenRows: number): {
  readonly plan: BtwChromePlan
  readonly layout: ScreenLayout
  readonly bodyHeight: number
  readonly effectiveTop: number
} {
  const plan = computeBtwChromePlan(state, columns, screenRows)
  const effectiveBodyRows = Math.max(1, plan.bodyHeight)
  const layout = screenLayout(btwRowsOf(state.turns), {
    columns: plan.actualCols,
    screenRows: effectiveBodyRows + 1,
  })
  const effectiveTop = state.followBottom
    ? layout.maxTop
    : Math.min(layout.maxTop, Math.max(0, state.top))
  return { plan, layout, bodyHeight: plan.bodyHeight, effectiveTop }
}

function moveScrollTo(state: BtwSessionState, nextTop: number, layout: ScreenLayout): BtwSessionState {
  const clamped = Math.min(layout.maxTop, Math.max(0, Math.trunc(nextTop) || 0))
  return {
    ...state,
    top: clamped,
    followBottom: clamped >= layout.maxTop,
    note: null,
  }
}

function revealRow(row: number, currentTop: number, layout: ScreenLayout): number {
  if (row < currentTop) return row
  if (row >= currentTop + layout.height) return row - layout.height + 1
  return currentTop
}

function widenSelection(
  refs: readonly DraftRef[],
  from: number,
  to: number,
): { readonly from: number; readonly to: number } {
  const hit = refs.filter((ref) => ref.start < to && ref.end > from)
  if (hit.length === 0) return { from, to }
  return {
    from: Math.min(from, ...hit.map((ref) => ref.start)),
    to: Math.max(to, ...hit.map((ref) => ref.end)),
  }
}

function syncPopupsAfterEdit(
  prev: BtwSessionState,
  draft: string,
  caret: number,
  refs: readonly DraftRef[],
  ctx: BtwStepContext,
): {
  readonly pathPicker: BtwPathPicker | null
  readonly skillCompletion: BtwSkillCompletion | null
  readonly effects: readonly BtwEffect[]
} {
  const effects: BtwEffect[] = []
  let pathPicker = prev.pathPicker
  if (pathPicker !== null) {
    const start = pathPicker.anchor.start
    if (
      caret <= start ||
      draft[start] !== '@' ||
      /\s/.test(draft.slice(start + 1, caret)) ||
      refs.some((ref) => ref.start <= start && ref.end >= caret)
    ) {
      pathPicker = null
    } else {
      const query = draft.slice(start + 1, caret)
      if (query !== pathPicker.query || caret !== pathPicker.anchor.end) {
        const queryChanged = query !== pathPicker.query
        pathPicker = {
          ...pathPicker,
          anchor: { start, end: caret },
          query,
          ...(queryChanged ? { candidates: [], selected: 0, pending: true } : {}),
        }
        if (queryChanged) {
          effects.push({ type: 'queryPaths', query })
        }
      }
    }
  }

  const skillCompletion =
    pathPicker !== null
      ? null
      : computeSkillCompletion(draft, caret, refs, ctx.skills, ctx.reservedCommands)

  return { pathPicker, skillCompletion, effects }
}

function applyBrowseSingleChar(
  state: BtwSessionState,
  ch: string,
  ctx: BtwStepContext,
): BtwStepOutcome {
  const { layout, bodyHeight, effectiveTop } = computeTranscriptLayout(state, ctx.columns, ctx.screenRows)
  switch (ch) {
    case 'j':
      return { state: moveScrollTo(state, effectiveTop + 1, layout), effects: [] }
    case 'k':
      return { state: moveScrollTo(state, effectiveTop - 1, layout), effects: [] }
    case 'g':
      return { state: moveScrollTo(state, 0, layout), effects: [] }
    case 'G':
      return { state: moveScrollTo(state, layout.maxTop, layout), effects: [] }
    case 'b':
      return { state: moveScrollTo(state, effectiveTop - Math.max(1, bodyHeight - 1), layout), effects: [] }
    case ' ':
      return { state: moveScrollTo(state, effectiveTop + Math.max(1, bodyHeight - 1), layout), effects: [] }
    case '[': {
      const before = layout.turns.filter((at) => at < effectiveTop)
      const target = before.length === 0 ? effectiveTop : before[before.length - 1]!
      return { state: moveScrollTo(state, target, layout), effects: [] }
    }
    case ']': {
      const after = layout.turns.find((at) => at > effectiveTop)
      return { state: moveScrollTo(state, after ?? effectiveTop, layout), effects: [] }
    }
    case '/':
      return { state: { ...state, asking: '', note: null }, effects: [] }
    case 'n':
    case 'N': {
      const hits = matchesOf(layout.lines, state.term)
      if (hits.length === 0) return { state: { ...state, note: null }, effects: [] }
      const step = ch === 'n' ? 1 : -1
      const currentAt = Math.min(Math.max(0, state.at), hits.length - 1)
      const at = (currentAt + step + hits.length) % hits.length
      const nextTop = revealRow(hits[at]!, effectiveTop, layout)
      return {
        state: {
          ...moveScrollTo(state, nextTop, layout),
          at,
        },
        effects: [],
      }
    }
    case 'y': {
      const latest = btwLatestAnswer(state.turns)
      if (latest === null) {
        return { state: { ...state, note: '暂无可复制的回答' }, effects: [] }
      }
      return { state, effects: [{ type: 'copy', scope: 'latest', text: latest }] }
    }
    case 'Y': {
      if (state.turns.length === 0) {
        return { state: { ...state, note: '暂无可复制的问答记录' }, effects: [] }
      }
      return { state, effects: [{ type: 'copy', scope: 'all', text: btwMarkdownAllTurns(state.turns) }] }
    }
    case 'i': {
      if (state.terminated === true) {
        return {
          state: {
            ...state,
            note: state.note ?? '当前旁路分支已结束，请按 Esc 返回主界面后重新打开 /btw',
          },
          effects: [],
        }
      }
      if (activeInFlightBtwTurn(state) !== undefined) {
        return {
          state: { ...state, note: '当前轮仍在生成中，按 Esc 停止后再追问' },
          effects: [],
        }
      }
      return { state: { ...state, mode: 'compose', note: null }, effects: [] }
    }
    case 'q':
      return { state, effects: [{ type: 'close' }] }
    default:
      return { state, effects: [] }
  }
}

export function stepBtwKey(
  state: BtwSessionState,
  key: BtwKey,
  ctx: BtwStepContext,
): BtwStepOutcome {
  if (state.mode === 'browse') {
    const { layout, bodyHeight, effectiveTop } = computeTranscriptLayout(state, ctx.columns, ctx.screenRows)

    if (state.asking !== null) {
      switch (key.kind) {
        case 'text':
        case 'paste': {
          const clean = sanitizeBtwInlineText(key.text)
          if (clean === '') return { state, effects: [] }
          return {
            state: { ...state, asking: state.asking + clean },
            effects: [],
          }
        }
        case 'backspace':
          return {
            state: { ...state, asking: state.asking.slice(0, stepLeft(state.asking, state.asking.length)) },
            effects: [],
          }
        case 'ctrl+u':
          return { state: { ...state, asking: '' }, effects: [] }
        case 'escape':
        case 'ctrl+c':
          return { state: { ...state, asking: null }, effects: [] }
        case 'enter': {
          const term = state.asking
          const hits = matchesOf(layout.lines, term)
          if (hits.length === 0) {
            return { state: { ...state, asking: null, term, at: 0 }, effects: [] }
          }
          const found = hits.findIndex((row) => row >= effectiveTop)
          const at = found === -1 ? 0 : found
          const nextTop = revealRow(hits[at]!, effectiveTop, layout)
          return {
            state: {
              ...moveScrollTo(state, nextTop, layout),
              asking: null,
              term,
              at,
            },
            effects: [],
          }
        }
        case 'up':
          return { state: moveScrollTo(state, effectiveTop - 1, layout), effects: [] }
        case 'down':
          return { state: moveScrollTo(state, effectiveTop + 1, layout), effects: [] }
        default:
          return { state, effects: [] }
      }
    }

    switch (key.kind) {
      case 'up':
        return { state: moveScrollTo(state, effectiveTop - 1, layout), effects: [] }
      case 'down':
        return { state: moveScrollTo(state, effectiveTop + 1, layout), effects: [] }
      case 'ctrl+u':
        return {
          state: moveScrollTo(state, effectiveTop - Math.max(1, Math.floor(bodyHeight / 2)), layout),
          effects: [],
        }
      case 'ctrl+d':
        return {
          state: moveScrollTo(state, effectiveTop + Math.max(1, Math.floor(bodyHeight / 2)), layout),
          effects: [],
        }
      case 'pageUp':
        return { state: moveScrollTo(state, effectiveTop - Math.max(1, bodyHeight - 1), layout), effects: [] }
      case 'pageDown':
        return { state: moveScrollTo(state, effectiveTop + Math.max(1, bodyHeight - 1), layout), effects: [] }
      case 'home':
        return { state: moveScrollTo(state, 0, layout), effects: [] }
      case 'end':
        return { state: moveScrollTo(state, layout.maxTop, layout), effects: [] }
      case 'enter': {
        if (state.terminated === true) {
          return {
            state: {
              ...state,
              note: state.note ?? '当前旁路分支已结束，请按 Esc 返回主界面后重新打开 /btw',
            },
            effects: [],
          }
        }
        if (activeInFlightBtwTurn(state) !== undefined) {
          return {
            state: { ...state, note: '当前轮仍在生成中，按 Esc 停止后再追问' },
            effects: [],
          }
        }
        return { state: { ...state, mode: 'compose', note: null }, effects: [] }
      }
      case 'escape':
      case 'ctrl+c': {
        const inFlight = activeInFlightBtwTurn(state)
        if (inFlight !== undefined) {
          if (state.cancelRequestedId === inFlight.requestId || state.note === '正在停止当前生成…') {
            return { state, effects: [{ type: 'close' }] }
          }
          return {
            state: { ...state, cancelRequestedId: inFlight.requestId, note: '正在停止当前生成…' },
            effects: [{ type: 'cancel', requestId: inFlight.requestId }],
          }
        }
        return { state, effects: [{ type: 'close' }] }
      }
      case 'ctrl+o':
        return { state, effects: [{ type: 'close' }] }
      case 'text': {
        let current = state
        const effects: BtwEffect[] = []
        const chars = [...key.text]
        for (let idx = 0; idx < chars.length; idx += 1) {
          if (current.asking !== null) {
            current = {
              ...current,
              asking: current.asking + sanitizeBtwInlineText(chars.slice(idx).join('')),
            }
            break
          }
          const next = applyBrowseSingleChar(current, chars[idx]!, ctx)
          current = next.state
          effects.push(...next.effects)
          if (effects.some((e) => e.type === 'close')) break
          if (current.mode === 'compose') {
            if (idx + 1 < chars.length) {
              const rest = stepBtwKey(current, { kind: 'text', text: chars.slice(idx + 1).join('') }, ctx)
              current = rest.state
              effects.push(...rest.effects)
            }
            break
          }
        }
        return { state: current, effects }
      }
      default:
        return { state, effects: [] }
    }
  }

  // —— Compose Focus (`state.mode === 'compose'`) ——
  const at = Math.max(0, Math.min(state.caret, state.draft.length))
  const clearCol = key.kind !== 'up' && key.kind !== 'down'
  const base: BtwSessionState = clearCol && state.verticalColumn !== null
    ? { ...state, verticalColumn: null }
    : state

  // 1. PageUp / PageDown always scroll the transcript without leaving Compose mode
  if (key.kind === 'pageUp' || key.kind === 'pageDown') {
    const { layout, bodyHeight, effectiveTop } = computeTranscriptLayout(base, ctx.columns, ctx.screenRows)
    const step = Math.max(1, bodyHeight - 1) * (key.kind === 'pageUp' ? -1 : 1)
    return { state: moveScrollTo(base, effectiveTop + step, layout), effects: [] }
  }

  // 2. Active `@` path picker or `/skill` completion navigation
  if (base.pathPicker !== null) {
    const picker = base.pathPicker
    const count = picker.candidates.length
    if (key.kind === 'up' || key.kind === 'ctrl+p') {
      if (count === 0) return { state: base, effects: [] }
      return {
        state: {
          ...base,
          pathPicker: { ...picker, selected: (picker.selected - 1 + count) % count },
        },
        effects: [],
      }
    }
    if (key.kind === 'down' || key.kind === 'ctrl+n') {
      if (count === 0) return { state: base, effects: [] }
      return {
        state: {
          ...base,
          pathPicker: { ...picker, selected: (picker.selected + 1) % count },
        },
        effects: [],
      }
    }
    if (key.kind === 'escape') {
      return { state: { ...base, pathPicker: null, note: null }, effects: [] }
    }
    if (key.kind === 'tab') {
      if (count === 0) return { state: base, effects: [] }
      const picked = picker.candidates[picker.selected]!
      if (picked.kind === 'dir') {
        const query = `${picked.display}/`
        const from = picker.anchor.start + 1
        const nextDraft = base.draft.slice(0, from) + query + base.draft.slice(picker.anchor.end)
        const nextRefs = insertText(removeRange(base.refs, from, picker.anchor.end), from, query.length)
        const nextEnd = from + query.length
        return {
          state: {
            ...base,
            draft: nextDraft,
            caret: nextEnd,
            refs: nextRefs,
            pathPicker: {
              anchor: { start: picker.anchor.start, end: nextEnd },
              query,
              selected: 0,
              candidates: [],
              pending: true,
            },
            note: null,
          },
          effects: [{ type: 'queryPaths', query }],
        }
      }
      const replaced = replaceWith(
        base.draft,
        base.refs,
        { from: picker.anchor.start, to: picker.anchor.end },
        picked.kind === 'session'
          ? {
              kind: 'session',
              marker: markerOf({ kind: 'session', name: picked.display }),
              source: picked.source,
            }
          : {
              kind: 'file',
              marker: markerOf({ kind: 'file', name: picked.display }),
              source: picked.source,
              ...(picked.external ? { external: true as const } : {}),
            },
        base.caret,
      )
      const trailingSpace = replaced.draft[replaced.caret] === ' ' ? '' : ' '
      const withSpaceRefs = trailingSpace === '' ? replaced.refs : insertText(replaced.refs, replaced.caret, 1)
      const withSpaceDraft =
        trailingSpace === ''
          ? replaced.draft
          : replaced.draft.slice(0, replaced.caret) + ' ' + replaced.draft.slice(replaced.caret)
      return {
        state: {
          ...base,
          draft: withSpaceDraft,
          caret: replaced.caret + trailingSpace.length,
          refs: withSpaceRefs,
          pathPicker: null,
          note: null,
        },
        effects: [],
      }
    }
    if (key.kind === 'enter') {
      if (count === 0) {
        return picker.pending
          ? {
              state: { ...base, note: '正在读取路径候选，请稍候或按 Esc 收起候选' },
              effects: [],
            }
          : { state: { ...base, pathPicker: null, note: null }, effects: [] }
      }
      const picked = picker.candidates[picker.selected]!
      const replaced = replaceWith(
        base.draft,
        base.refs,
        { from: picker.anchor.start, to: picker.anchor.end },
        picked.kind === 'session'
          ? {
              kind: 'session',
              marker: markerOf({ kind: 'session', name: picked.display }),
              source: picked.source,
            }
          : {
              kind: picked.kind,
              marker: markerOf({ kind: picked.kind, name: picked.display }),
              source: picked.source,
              ...(picked.external ? { external: true as const } : {}),
            },
        base.caret,
      )
      const trailingSpace = replaced.draft[replaced.caret] === ' ' ? '' : ' '
      const withSpaceRefs = trailingSpace === '' ? replaced.refs : insertText(replaced.refs, replaced.caret, 1)
      const withSpaceDraft =
        trailingSpace === ''
          ? replaced.draft
          : replaced.draft.slice(0, replaced.caret) + ' ' + replaced.draft.slice(replaced.caret)
      return {
        state: {
          ...base,
          draft: withSpaceDraft,
          caret: replaced.caret + trailingSpace.length,
          refs: withSpaceRefs,
          pathPicker: null,
          note: null,
        },
        effects: [],
      }
    }
  } else if (base.skillCompletion !== null) {
    const comp = base.skillCompletion
    const count = comp.candidates.length
    if (key.kind === 'up' || key.kind === 'ctrl+p') {
      if (count === 0) return { state: base, effects: [] }
      return {
        state: {
          ...base,
          skillCompletion: { ...comp, selected: (comp.selected - 1 + count) % count },
        },
        effects: [],
      }
    }
    if (key.kind === 'down' || key.kind === 'ctrl+n') {
      if (count === 0) return { state: base, effects: [] }
      return {
        state: {
          ...base,
          skillCompletion: { ...comp, selected: (comp.selected + 1) % count },
        },
        effects: [],
      }
    }
    if (key.kind === 'escape') {
      return { state: { ...base, skillCompletion: null, note: null }, effects: [] }
    }
    if (key.kind === 'tab' || key.kind === 'enter') {
      if (count === 0) return { state: { ...base, skillCompletion: null, note: null }, effects: [] }
      const skill = comp.candidates[comp.selected]!
      const replaced = replaceWith(
        base.draft,
        base.refs,
        { from: comp.anchor.start, to: comp.anchor.end },
        {
          kind: 'skill',
          marker: markerOf({ kind: 'skill', name: skill.name }),
          name: skill.name,
          source: skill.path,
        },
        base.caret,
      )
      const trailingSpace = replaced.draft[replaced.caret] === ' ' ? '' : ' '
      const withSpaceRefs = trailingSpace === '' ? replaced.refs : insertText(replaced.refs, replaced.caret, 1)
      const withSpaceDraft =
        trailingSpace === ''
          ? replaced.draft
          : replaced.draft.slice(0, replaced.caret) + ' ' + replaced.draft.slice(replaced.caret)
      return {
        state: {
          ...base,
          draft: withSpaceDraft,
          caret: replaced.caret + trailingSpace.length,
          refs: withSpaceRefs,
          skillCompletion: null,
          note: null,
        },
        effects: [],
      }
    }
  }

  // 3. Regular Compose editing & submission
  switch (key.kind) {
    case 'left':
      return {
        state: {
          ...base,
          caret: stepLeftOver(base.refs, base.draft, at),
          pathPicker: null,
          skillCompletion: null,
        },
        effects: [],
      }
    case 'right':
      return {
        state: {
          ...base,
          caret: stepRightOver(base.refs, base.draft, at),
          pathPicker: null,
          skillCompletion: null,
        },
        effects: [],
      }
    case 'up':
    case 'down': {
      const delta = key.kind === 'up' ? -1 : 1
      const moved = verticalCaretMove(
        base.draft,
        base.refs,
        at,
        Math.max(4, ctx.columns),
        delta,
        base.verticalColumn,
      )
      if (moved === null) return { state: base, effects: [] }
      return {
        state: {
          ...base,
          caret: moved.caret,
          verticalColumn: moved.preferredColumn,
        },
        effects: [],
      }
    }
    case 'home':
    case 'ctrl+a': {
      const [start] = lineSpan(base.draft, at)
      return { state: { ...base, caret: start, pathPicker: null, skillCompletion: null }, effects: [] }
    }
    case 'end':
    case 'ctrl+e': {
      const [, end] = lineSpan(base.draft, at)
      return { state: { ...base, caret: end, pathPicker: null, skillCompletion: null }, effects: [] }
    }
    case 'backspace': {
      const range = backspaceRange(base.refs, base.draft, at)
      if (range.from === range.to) return { state: base, effects: [] }
      const nextDraft = base.draft.slice(0, range.from) + base.draft.slice(range.to)
      const nextRefs = removeRange(base.refs, range.from, range.to)
      const synced = syncPopupsAfterEdit(base, nextDraft, range.from, nextRefs, ctx)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: range.from,
          refs: nextRefs,
          pathPicker: synced.pathPicker,
          skillCompletion: synced.skillCompletion,
          note: null,
        },
        effects: synced.effects,
      }
    }
    case 'delete': {
      const range = deleteRange(base.refs, base.draft, at)
      if (range.from === range.to) return { state: base, effects: [] }
      const nextDraft = base.draft.slice(0, range.from) + base.draft.slice(range.to)
      const nextRefs = removeRange(base.refs, range.from, range.to)
      const synced = syncPopupsAfterEdit(base, nextDraft, range.from, nextRefs, ctx)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: range.from,
          refs: nextRefs,
          pathPicker: synced.pathPicker,
          skillCompletion: synced.skillCompletion,
          note: null,
        },
        effects: synced.effects,
      }
    }
    case 'ctrl+u': {
      const [lineStart] = lineSpan(base.draft, at)
      if (lineStart >= at) return { state: base, effects: [] }
      const range = widenSelection(base.refs, lineStart, at)
      const nextDraft = base.draft.slice(0, range.from) + base.draft.slice(range.to)
      const nextRefs = removeRange(base.refs, range.from, range.to)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: range.from,
          refs: nextRefs,
          pathPicker: null,
          skillCompletion: null,
          note: null,
        },
        effects: [],
      }
    }
    case 'ctrl+k': {
      const [, lineEnd] = lineSpan(base.draft, at)
      if (at >= lineEnd) return { state: base, effects: [] }
      const range = widenSelection(base.refs, at, lineEnd)
      const nextDraft = base.draft.slice(0, range.from) + base.draft.slice(range.to)
      const nextRefs = removeRange(base.refs, range.from, range.to)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: range.from,
          refs: nextRefs,
          pathPicker: null,
          skillCompletion: null,
          note: null,
        },
        effects: [],
      }
    }
    case 'newline': {
      const nextDraft = base.draft.slice(0, at) + '\n' + base.draft.slice(at)
      const nextRefs = insertText(base.refs, at, 1)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: at + 1,
          refs: nextRefs,
          pathPicker: null,
          skillCompletion: null,
          note: null,
        },
        effects: [],
      }
    }
    case 'paste': {
      const normalized = sanitizeBtwMultilineText(key.text)
      if (normalized === '') return { state: base, effects: [] }
      const nextDraft = base.draft.slice(0, at) + normalized + base.draft.slice(at)
      const nextRefs = insertText(base.refs, at, normalized.length)
      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: at + normalized.length,
          refs: nextRefs,
          pathPicker: null,
          skillCompletion: null,
          note: null,
        },
        effects: [],
      }
    }
    case 'text': {
      const cleanText = sanitizeBtwMultilineText(key.text)
      if (cleanText === '') return { state: base, effects: [] }
      const nextDraft = base.draft.slice(0, at) + cleanText + base.draft.slice(at)
      const nextCaret = at + cleanText.length
      const nextRefs = insertText(base.refs, at, cleanText.length)

      const lastAtInChunk = cleanText.lastIndexOf('@')
      if (lastAtInChunk !== -1 && !/\s/.test(cleanText.slice(lastAtInChunk + 1))) {
        const atTriggerEnd = at + lastAtInChunk + 1
        if (opensPathAt(nextDraft, atTriggerEnd)) {
          const query = nextDraft.slice(atTriggerEnd, nextCaret)
          return {
            state: {
              ...base,
              draft: nextDraft,
              caret: nextCaret,
              refs: nextRefs,
              pathPicker: {
                anchor: { start: atTriggerEnd - 1, end: nextCaret },
                query,
                selected: 0,
                candidates: [],
                pending: true,
              },
              skillCompletion: null,
              note: null,
            },
            effects: [{ type: 'queryPaths', query }],
          }
        }
      }

      const effects: BtwEffect[] = []
      const synced = syncPopupsAfterEdit(base, nextDraft, nextCaret, nextRefs, ctx)
      effects.push(...synced.effects)
      if (key.text.includes('/') && ctx.skills.length === 0) {
        effects.push({ type: 'querySkills' })
      }

      return {
        state: {
          ...base,
          draft: nextDraft,
          caret: nextCaret,
          refs: nextRefs,
          pathPicker: synced.pathPicker,
          skillCompletion: synced.skillCompletion,
          note: null,
        },
        effects,
      }
    }
    case 'ctrl+v':
      return { state: { ...base, note: null }, effects: [{ type: 'pasteImage' }] }
    case 'enter': {
      if (base.terminated === true) {
        return {
          state: {
            ...base,
            note: base.note ?? '当前旁路分支已结束，请按 Esc 返回主界面后重新打开 /btw',
          },
          effects: [],
        }
      }
      if (base.draft.trim() === '' && base.refs.length === 0) {
        return { state: base, effects: [] }
      }
      if (activeInFlightBtwTurn(base) !== undefined) {
        return {
          state: { ...base, note: '上一轮仍在生成中，请稍候或先回浏览态按 Esc 停止' },
          effects: [],
        }
      }
      return {
        state: { ...base, pathPicker: null, skillCompletion: null, note: null },
        effects: [{ type: 'submit', text: base.draft, refs: base.refs }],
      }
    }
    case 'ctrl+c': {
      if (base.draft.length > 0 || base.refs.length > 0) {
        return {
          state: {
            ...base,
            draft: '',
            caret: 0,
            refs: [],
            pathPicker: null,
            skillCompletion: null,
            note: '已清空追问草稿',
          },
          effects: [],
        }
      }
      if (base.turns.length > 0) {
        return { state: { ...base, mode: 'browse', note: null }, effects: [] }
      }
      return { state: base, effects: [{ type: 'close' }] }
    }
    case 'escape': {
      if (base.turns.length > 0) {
        return {
          state: { ...base, mode: 'browse', pathPicker: null, skillCompletion: null, note: null },
          effects: [],
        }
      }
      return { state: base, effects: [{ type: 'close' }] }
    }
    case 'ctrl+o':
      return { state: base, effects: [{ type: 'close' }] }
    default:
      return { state: base, effects: [] }
  }
}

// —— ANSI Frame Renderer (Theme-aware: Dark, Light, ANSI, and NO_COLOR) ——

const ANSI_FG_NAMED: Readonly<Record<string, string>> = {
  black: '\u001b[30m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  white: '\u001b[37m',
  gray: '\u001b[90m',
}

function rgbOf(color: string): string | null {
  const matched = /^#([0-9a-f]{6})$/i.exec(color)
  if (matched === null) return null
  const value = Number.parseInt(matched[1]!, 16)
  return `${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`
}

function fgOf(color: string | undefined, colorEnabled: boolean): string {
  if (!colorEnabled || color === undefined) return ''
  const named = ANSI_FG_NAMED[color]
  if (named !== undefined) return named
  const rgb = rgbOf(color)
  return rgb === null ? '' : `\u001b[38;2;${rgb}m`
}

function bgOf(color: string | undefined, colorEnabled: boolean): string {
  if (!colorEnabled || color === undefined) return ''
  const rgb = rgbOf(color)
  return rgb === null ? '' : `\u001b[48;2;${rgb}m`
}

function styleText(
  text: string,
  color: string | undefined,
  theme: ThemeTokens,
  bold = false,
): string {
  if (text === '') return ''
  const head = `${bold ? '\u001b[1m' : ''}${fgOf(color, theme.colorEnabled)}`
  if (head === '') return text
  return `${head}${text}\u001b[22m\u001b[39m`
}

function paintDivider(columns: number, color: string | undefined, theme: ThemeTokens): string {
  return styleText(SYMBOLS.hairline.repeat(columns), color, theme)
}

function clipLogSegments(line: LogLine, columns: number): LogLine['segments'] {
  if (displayWidth(textOfLine(line)) <= columns) return line.segments
  const clipped: LogLine['segments'][number][] = []
  let remaining = Math.max(0, columns)
  for (const piece of line.segments) {
    if (remaining <= 0) break
    const w = displayWidth(piece.text)
    if (w <= remaining) {
      clipped.push(piece)
      remaining -= w
    } else {
      const truncated = truncate(piece.text, remaining)
      if (truncated !== '') {
        clipped.push({ ...piece, text: truncated })
      }
      break
    }
  }
  return clipped
}

function paintLogLine(line: LogLine, columns: number, highlight: boolean, theme: ThemeTokens): string {
  const userBg = line.background !== undefined ? bgOf(theme.surface.user, theme.colorEnabled) : ''
  if (line.segments.length === 0) {
    if (highlight) return `\u001b[7m${' '.repeat(columns)}\u001b[27m`
    return userBg === '' ? '' : `${userBg}${' '.repeat(columns)}\u001b[49m`
  }

  const safeSegments = clipLogSegments(line, columns)
  const plainText = safeSegments.map((piece) => piece.text).join('')
  const body = safeSegments
    .map((piece) => styleText(piece.text, piece.color, theme, piece.bold === true))
    .join('')
  const padCount = line.background !== undefined ? Math.max(0, columns - displayWidth(plainText)) : 0
  const head = `${highlight ? '\u001b[7m' : ''}${!highlight ? userBg : ''}`
  const tail = `${padCount > 0 ? ' '.repeat(padCount) : ''}${!highlight && userBg !== '' ? '\u001b[49m' : ''}${highlight ? '\u001b[27m' : ''}`
  return `${head}${body}${tail}`
}

function paintTwoColumnRow(
  leftPlain: string,
  leftPaint: (clipped: string) => string,
  rightPlain: string,
  rightPaint: (clipped: string) => string,
  columns: number,
): string {
  if (columns <= 2) {
    const tiny = clip(leftPlain, columns)
    return leftPaint(tiny)
  }
  const inner = columns - 2
  if (inner < 10) {
    const single = clip(leftPlain, inner)
    const pad = Math.max(0, inner - inkWidth(single))
    return ` ${leftPaint(single)}${' '.repeat(pad)} `
  }
  const rightBudget = Math.max(1, Math.min(inner - 5, Math.floor(inner * 0.58)))
  const clippedRight = clip(rightPlain, rightBudget)
  const rightWidth = inkWidth(clippedRight)
  const minGap = inner - rightWidth >= 6 ? 2 : 1
  const leftBudget = Math.max(1, inner - rightWidth - minGap)
  const clippedLeft = clip(leftPlain, leftBudget)
  const leftWidth = inkWidth(clippedLeft)
  const gap = Math.max(1, inner - leftWidth - rightWidth)
  return ` ${leftPaint(clippedLeft)}${' '.repeat(gap)}${rightPaint(clippedRight)} `
}

function paintRefTextAnsi(
  text: string,
  spans: readonly { readonly start: number; readonly end: number }[] | undefined,
  theme: ThemeTokens,
): string {
  if (spans === undefined || spans.length === 0) {
    return styleText(text, theme.text.primary, theme)
  }
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) {
      out += styleText(text.slice(cursor, span.start), theme.text.primary, theme)
    }
    out += styleText(text.slice(span.start, span.end), theme.accent.ref, theme)
    cursor = span.end
  }
  if (cursor < text.length) {
    out += styleText(text.slice(cursor), theme.text.primary, theme)
  }
  return out
}

function popupWindowSlice<T>(
  items: readonly T[],
  selected: number,
  maxVisible: number,
): { readonly slice: readonly T[]; readonly offset: number } {
  if (items.length <= maxVisible) return { slice: items, offset: 0 }
  const half = Math.floor(maxVisible / 2)
  const offset = Math.max(0, Math.min(selected - half, items.length - maxVisible))
  return { slice: items.slice(offset, offset + maxVisible), offset }
}

export type RenderedBtwFrame = {
  readonly ansi: string
  readonly layout: ScreenLayout
  readonly bodyHeight: number
  readonly effectiveTop: number
  readonly hits: readonly number[]
}

export function renderBtwFrame(input: {
  readonly state: BtwSessionState
  readonly mainView: ShellView
  readonly isConnected: boolean
  readonly columns: number
  readonly screenRows: number
  readonly theme: ThemeTokens
}): RenderedBtwFrame {
  const { state, mainView, isConnected, theme } = input
  const { plan, layout, bodyHeight, effectiveTop } = computeTranscriptLayout(
    state,
    input.columns,
    input.screenRows,
  )
  const safeCols = plan.actualCols
  const innerWidth = Math.max(1, safeCols - 2)
  const hits = matchesOf(layout.lines, state.term)

  // 1. Top Header (+ optional Hairline when headerRows === 2)
  const modelText = state.model ?? mainView.status.model
  const leftTitlePlain = `✦ /btw  旁路快问（只读 · 退出即焚）${modelText ? `  ${sanitizeBtwInlineText(modelText)}` : ''}`
  const pill = mainTaskPillOf(mainView, isConnected)
  const pillColor =
    pill.tone === 'warn'
      ? theme.semantic.warn
      : pill.tone === 'danger'
        ? theme.semantic.danger
        : pill.tone === 'brand'
          ? theme.accent.brand
          : theme.text.muted

  const headerRow = paintTwoColumnRow(
    leftTitlePlain,
    (clipped) => {
      const prefix = '✦ /btw'
      if (!clipped.startsWith(prefix)) return styleText(clipped, theme.text.primary, theme, true)
      return (
        styleText(prefix, theme.accent.brand, theme, true) +
        styleText(clipped.slice(prefix.length), theme.text.secondary, theme)
      )
    },
    pill.text,
    (clipped) => styleText(clipped, pillColor, theme, pill.bold === true),
    safeCols,
  )
  const topRows: string[] = []
  if (plan.headerRows >= 1) topRows.push(headerRow)
  if (plan.headerRows >= 2) topRows.push(paintDivider(safeCols, theme.border.hairline, theme))

  let browseSearchCursorCol: number | null = null
  let browseFooterRowIndexInBottom = -1

  const buildBrowseFooterRow = (): string => {
    if (state.asking !== null) {
      const safeAsking = sanitizeBtwInlineText(state.asking)
      const askingPrefix = `/ ${safeAsking}`
      const rightLabel = 'Enter 跳转  Esc 取消'
      if (safeCols <= 2) {
        browseSearchCursorCol = Math.max(1, Math.min(safeCols, inkWidth(clip(askingPrefix, safeCols)) + 1))
      } else {
        const inner = safeCols - 2
        if (inner < 10) {
          browseSearchCursorCol = Math.max(1, Math.min(safeCols, 1 + inkWidth(clip(askingPrefix, inner)) + 1))
        } else {
          const rightBudget = Math.max(1, Math.min(inner - 5, Math.floor(inner * 0.58)))
          const rightWidth = inkWidth(clip(rightLabel, rightBudget))
          const minGap = inner - rightWidth >= 6 ? 2 : 1
          const leftBudget = Math.max(1, inner - rightWidth - minGap)
          browseSearchCursorCol = Math.max(1, Math.min(safeCols, 1 + inkWidth(clip(askingPrefix, leftBudget)) + 1))
        }
      }
      return paintTwoColumnRow(
        `${askingPrefix}▏`,
        (clipped) =>
          clipped.startsWith('/')
            ? styleText('/', theme.accent.brand, theme, true) +
              styleText(clipped.slice(1), theme.text.primary, theme)
            : styleText(clipped, theme.text.primary, theme),
        rightLabel,
        (clipped) => styleText(clipped, theme.text.muted, theme),
        safeCols,
      )
    }
    const total = layout.lines.length
    const shownRows = Math.max(1, bodyHeight)
    const rangeText =
      total === 0
        ? '暂无快问记录'
        : `${effectiveTop + 1}-${Math.min(total, effectiveTop + shownRows)} / ${total} 行`
    const safeAt = hits.length === 0 ? 0 : Math.min(Math.max(0, state.at), hits.length - 1)
    const safeTerm = state.term === '' ? '' : sanitizeBtwInlineText(state.term)
    const searchText =
      safeTerm === ''
        ? ''
        : `  /${safeTerm} ${hits.length === 0 ? 0 : safeAt + 1}/${hits.length}`
    const safeNote = state.note === null ? null : sanitizeBtwInlineText(state.note)
    const noteText = safeNote === null ? '' : `  ${safeNote}`
    const leftFooterPlain = `${rangeText}${searchText}${noteText}`
    const inFlight = activeInFlightBtwTurn(state) !== undefined
    const rightHints = inFlight
      ? '↑↓/jk 滚动  / 搜索  Esc 停止生成  q 退出'
      : 'Enter/i 追问  ↑↓/jk 滚动  [/] 轮次  / 搜索  y/Y 复制  Esc/q 退出'

    return paintTwoColumnRow(
      leftFooterPlain,
      (clipped) => {
        if (safeNote !== null && safeNote !== '' && clipped.includes(safeNote)) {
          const idx = clipped.indexOf(safeNote)
          const noteTone = safeNote.startsWith(SYMBOLS.ok) ? theme.semantic.ok : theme.semantic.warn
          return (
            styleText(clipped.slice(0, idx), theme.text.muted, theme) +
            styleText(clipped.slice(idx), noteTone, theme)
          )
        }
        if (safeTerm !== '' && searchText !== '' && clipped.includes(searchText.trim())) {
          const idx = clipped.indexOf(searchText.trim())
          return (
            styleText(clipped.slice(0, idx), theme.text.muted, theme) +
            styleText(
              clipped.slice(idx),
              hits.length > 0 ? theme.accent.brand : theme.semantic.warn,
              theme,
            )
          )
        }
        return styleText(clipped, theme.text.muted, theme)
      },
      rightHints,
      (clipped) => styleText(clipped, theme.text.muted, theme),
      safeCols,
    )
  }

  const paintEditorRow = (
    row: NonNullable<BtwChromePlan['editorLayout']>['rows'][number],
    idx: number,
  ): string => {
    if (safeCols <= 2) return styleText(clip(row.text || row.prefix, safeCols), theme.text.primary, theme)
    if (row.notice) {
      return ` ${styleText(clip(row.text, innerWidth), theme.text.muted, theme)}`
    }
    const prefix = row.prefix === '' ? '' : styleText(row.prefix, theme.accent.brand, theme, true)
    const placeholderBudget = Math.max(0, innerWidth - inkWidth(row.prefix))
    const content =
      row.text === ''
        ? state.draft === '' && idx === 0 && placeholderBudget >= 2
          ? styleText(clip(COMPOSE_PLACEHOLDER, placeholderBudget), theme.text.subtle, theme)
          : placeholderBudget >= 1
            ? ' '
            : ''
        : paintRefTextAnsi(row.text, row.spans, theme)
    return ` ${prefix}${content}`
  }

  const buildComposeFooterRow = (): string => {
    const safeNote = state.note === null ? null : sanitizeBtwInlineText(state.note)
    if (safeCols <= 2) {
      return styleText(clip(safeNote ?? 'Esc', safeCols), theme.text.muted, theme)
    }
    return safeNote !== null
      ? ` ${styleText(clip(safeNote, innerWidth), theme.semantic.warn, theme)}`
      : state.pathPicker !== null
        ? ` ${styleText(clip('↑↓ 选择  Tab 补全目录  Enter 选入  Esc 收起候选', innerWidth), theme.text.muted, theme)}`
        : state.skillCompletion !== null
          ? ` ${styleText(clip('↑↓ 选择技能  Tab/Enter 选入  Esc 收起候选', innerWidth), theme.text.muted, theme)}`
          : ` ${styleText(
              clip(
                `Enter 发送  Shift+Enter 换行  @ 引用文件  Ctrl+V 贴图  PgUp/PgDn 滚屏  ${state.turns.length === 0 ? 'Esc 退出' : 'Esc 返回浏览'}`,
                innerWidth,
              ),
              theme.text.muted,
              theme,
            )}`
  }

  // 2. Bottom Zone (Browse vs Compose, supporting both full & compact viewports)
  const bottomRows: string[] = []
  let editorRowOffsetInBottom = -1
  let editorCaretRow = 0
  let editorCaretCol = 0

  if (plan.compact) {
    if (plan.editorLayout !== null) {
      editorRowOffsetInBottom = 0
      editorCaretRow = plan.editorLayout.caretRow ?? 0
      editorCaretCol = plan.editorLayout.caretCol
      plan.editorLayout.rows.forEach((row, idx) => {
        bottomRows.push(paintEditorRow(row, idx))
      })
      if (plan.actualRows >= 4) {
        bottomRows.push(buildComposeFooterRow())
      }
    } else if (plan.actualRows >= 2) {
      if (state.mode !== 'compose') browseFooterRowIndexInBottom = bottomRows.length
      bottomRows.push(state.mode === 'compose' ? buildComposeFooterRow() : buildBrowseFooterRow())
    }
  } else if (state.mode === 'compose') {
    if (state.pathPicker !== null && plan.popupLimit >= 1) {
      bottomRows.push(paintDivider(safeCols, theme.border.hairline, theme))
      const picker = state.pathPicker
      if (picker.candidates.length === 0) {
        const msg = picker.pending ? '正在读取工作区路径与会话…' : `无匹配路径「@${sanitizeBtwInlineText(picker.query)}」`
        bottomRows.push(`  ${styleText(clip(msg, Math.max(1, safeCols - 3)), theme.text.muted, theme)}`)
      } else {
        const { slice, offset } = popupWindowSlice(picker.candidates, picker.selected, plan.popupLimit)
        slice.forEach((cand, idx) => {
          const absIdx = offset + idx
          const isSelected = absIdx === picker.selected
          const label = cand.kind === 'dir' ? `${cand.display}/` : cand.display
          const indexTag = idx === 0 ? `${picker.selected + 1}/${picker.candidates.length}  ` : ''
          const rightMeta = `${indexTag}${sanitizeBtwInlineText(cand.meta)}`
          const rowText = paintTwoColumnRow(
            `${isSelected ? `${SYMBOLS.cursor} ` : '  '}${sanitizeBtwInlineText(label)}`,
            (clipped) =>
              isSelected
                ? styleText(clipped, theme.accent.brand, theme, true)
                : styleText(clipped, theme.text.secondary, theme),
            rightMeta,
            (clipped) => styleText(clipped, theme.text.muted, theme),
            safeCols,
          )
          bottomRows.push(theme.selectedInverse && isSelected ? `\u001b[7m${rowText}\u001b[27m` : rowText)
        })
      }
    } else if (
      state.skillCompletion !== null &&
      plan.popupLimit >= 1 &&
      state.skillCompletion.candidates.length > 0
    ) {
      bottomRows.push(paintDivider(safeCols, theme.border.hairline, theme))
      const comp = state.skillCompletion
      const { slice, offset } = popupWindowSlice(comp.candidates, comp.selected, plan.popupLimit)
      slice.forEach((skill, idx) => {
        const absIdx = offset + idx
        const isSelected = absIdx === comp.selected
        const rightMeta = skill.description ? sanitizeBtwInlineText(skill.description) : 'skill'
        const rowText = paintTwoColumnRow(
          `${isSelected ? `${SYMBOLS.cursor} ` : '  '}/${sanitizeBtwInlineText(skill.name)}`,
          (clipped) =>
            isSelected
              ? styleText(clipped, theme.accent.brand, theme, true)
              : styleText(clipped, theme.text.secondary, theme),
          rightMeta,
          (clipped) => styleText(clipped, theme.text.muted, theme),
          safeCols,
        )
        bottomRows.push(theme.selectedInverse && isSelected ? `\u001b[7m${rowText}\u001b[27m` : rowText)
      })
    }

    bottomRows.push(paintDivider(safeCols, theme.border.edge, theme))

    if (plan.hasImageRow) {
      const imageRefs = state.refs.filter(
        (ref): ref is Extract<DraftRef, { readonly kind: 'image' }> => ref.kind === 'image',
      )
      const badges = imageRefs
        .map((img) => {
          const safeMarker = sanitizeBtwInlineText(img.marker ?? '')
          return `[${img.label ? `${safeMarker} ${sanitizeBtwInlineText(img.label)}` : safeMarker}]`
        })
        .join(' ')
      bottomRows.push(` ${styleText(clip(badges, innerWidth), theme.accent.brand, theme, true)}`)
    }

    const editorLayout = plan.editorLayout!
    editorRowOffsetInBottom = bottomRows.length
    editorCaretRow = editorLayout.caretRow ?? 0
    editorCaretCol = editorLayout.caretCol

    editorLayout.rows.forEach((row, idx) => {
      bottomRows.push(paintEditorRow(row, idx))
    })

    bottomRows.push(paintDivider(safeCols, theme.border.edge, theme))
    bottomRows.push(buildComposeFooterRow())
  } else {
    bottomRows.push(paintDivider(safeCols, theme.border.hairline, theme))
    browseFooterRowIndexInBottom = bottomRows.length
    bottomRows.push(buildBrowseFooterRow())
  }

  // 3. Body Rows (`bodyHeight` exact rows)
  const bodyRows: string[] = []
  if (state.turns.length === 0) {
    const welcome1 = '  旁路只读快问已就绪 —— 基于当前会话快照，不干扰正在执行的主任务，退出视窗即销毁。'
    const welcome2 = '  可直接提问，或用 @ 引用工作区文件与历史会话、/ 引用技能、Ctrl+V 粘贴剪贴板图片。'
    const welcomeBudget = Math.max(1, safeCols - 1)
    for (let i = 0; i < bodyHeight; i += 1) {
      if (i === 1) bodyRows.push(styleText(clip(welcome1, welcomeBudget), theme.text.muted, theme))
      else if (i === 2) bodyRows.push(styleText(clip(welcome2, welcomeBudget), theme.text.subtle, theme))
      else if (bodyHeight === 1 && i === 0) {
        bodyRows.push(styleText(clip(welcome1, welcomeBudget), theme.text.muted, theme))
      } else bodyRows.push('')
    }
  } else {
    for (let i = 0; i < bodyHeight; i += 1) {
      const rowIdx = effectiveTop + i
      const line = layout.lines[rowIdx]
      const lit = state.term !== '' && hits.includes(rowIdx)
      bodyRows.push(line === undefined ? '' : paintLogLine(line, safeCols, lit, theme))
    }
  }

  const allRows = [...topRows, ...bodyRows, ...bottomRows]
  let cursorEscape = '\u001b[?25l'
  if (state.mode === 'compose' && editorRowOffsetInBottom >= 0) {
    const row1Based = Math.max(
      1,
      Math.min(plan.actualRows, topRows.length + bodyRows.length + editorRowOffsetInBottom + editorCaretRow + 1),
    )
    const col1Based = Math.max(1, Math.min(safeCols, 1 + editorCaretCol + 1))
    cursorEscape = `\u001b[${row1Based};${col1Based}H\u001b[?25h`
  } else if (
    state.mode === 'browse' &&
    state.asking !== null &&
    browseSearchCursorCol !== null &&
    browseFooterRowIndexInBottom >= 0
  ) {
    const row1Based = Math.max(
      1,
      Math.min(allRows.length, topRows.length + bodyRows.length + browseFooterRowIndexInBottom + 1),
    )
    cursorEscape = `\u001b[${row1Based};${browseSearchCursorCol}H\u001b[?25h`
  }

  const ansi = `\u001b[H${allRows.map((row) => `${row}\u001b[0m\u001b[K`).join('\r\n')}${cursorEscape}`
  return { ansi, layout, bodyHeight, effectiveTop, hits }
}
