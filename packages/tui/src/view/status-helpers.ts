import type {
  GitStateEventData,
  ModelCatalogRow,
  ModelRef,
  PlanNote,
  RecordId,
  RunNotice,
  RunRow,
  RunState,
  StopPhase,
  StopScope,
} from '@magic/protocol'
import { MARKS } from '../boards/conversation/marks.ts'
import { appendRow, appendSettled, hasRunningTool } from './row-helpers.ts'
import type {
  LogRow,
  ShellStatus,
  ShellView,
  StatusState,
  ToastState,
  UserImage,
} from './types.ts'
import { HINT_IDLE, HINT_WORKING } from './types.ts'

/** 手上有没有一份画得出来的清单（没有步骤不算有清单）。 */
export function hasPlan(view: ShellView): boolean {
  return (view.plan.plan?.steps.length ?? 0) > 0
}

/** 计划按自身保存记录判断先后，不依赖笔记更新。 */
export function withPlan(view: ShellView, entry: RecordId | null, plan: PlanNote | null): ShellView {
  const current = view.plan
  if (entry === null || (current.entry !== null && entry <= current.entry)) return view
  return { ...view, plan: { entry, plan } }
}

/** 当前锁定的远端节点是否处于离线或断线重连态（与本机 Entry 连接状态独立）。 */
export function isTargetOffline(view: Pick<ShellView, 'targetContext' | 'targetStatus'>): boolean {
  return (
    view.targetContext?.origin.isRemote === true &&
    view.targetStatus != null &&
    (view.targetContext.origin.nodeId === undefined ||
      view.targetStatus.nodeId === view.targetContext.origin.nodeId) &&
    (view.targetStatus.state === 'offline' || view.targetStatus.state === 'reconnecting')
  )
}

export function windowBudgetForModel(
  entries: readonly ModelCatalogRow[],
  target: ModelRef | undefined,
): number | undefined {
  if (target === undefined) return undefined
  const entry = entries.find((one) => one.provider === target.provider)
  if (entry === undefined) return undefined
  const limits =
    entry.modelInfo?.[target.model]?.limits ??
    entry.modelOverrides?.[target.model]?.limits ??
    entry.cache?.snapshot?.models.find((one) => one.id === target.model)?.limits
  return limits?.maxInputTokens ?? limits?.maxContextTokens
}

export function branchLabelOf(gitState: GitStateEventData | null): string | null {
  const git = gitState?.git
  if (git == null) return null
  const ref = git.branch ?? (git.shortSha !== undefined ? `@${git.shortSha}` : null)
  if (ref === null) return null
  if (!git.isWorktree) return `⎇ ${ref}`
  return gitState?.primaryIsGit === false ? `⑂ ${git.repoName}:${ref}` : `⑂ ${ref}`
}

export function workspaceLabelOf(roots: readonly string[] | undefined): string | null {
  if (roots === undefined || roots.length === 0) return null
  if (roots.length > 1) return `${roots.length} 个根`
  const parts = (roots[0] ?? '').split('/').filter((piece) => piece !== '')
  return parts[parts.length - 1] ?? '/'
}

/** 会话目录的显示串——相对工作区根；根本身取目录名；根外给整条路径。 */
export function dirLabelOf(cwd: string, root: string | undefined): string {
  if (root === undefined || root === '') return cwd
  if (cwd === root) return root.split('/').filter((piece) => piece !== '').pop() ?? '/'
  return cwd.startsWith(`${root}/`) ? cwd.slice(root.length + 1) : cwd
}

export function hintKeepingDock(from: ShellView, next: string): string {
  return from.dock.kind === 'input' ? next : from.status.hint
}

export type PendingInputNotice = ToastState & {
  /** 关键编辑错误、执行者不可用与可能重复副作用的警告同步落入 `view.settled`，避免 2.2s 后无痕消失。 */
  readonly persist?: true
}

const PENDING_INPUT_OK_NOTES = new Set([
  '已保存未消费输入',
  '已重试，重新送达',
  '已重新受理，重新送达',
  '已重新入队——重试',
])

const PENDING_INPUT_IGNORED_NOTES = new Set([
  '已撤回未消费输入',
  '输入已消费或已改变，未撤回',
])

const PENDING_INPUT_RULES: readonly {
  readonly match: (note: string) => boolean
  readonly tone: ToastState['tone']
  readonly persist?: true
}[] = [
  { match: (note) => note.startsWith('未修改输入：') || note.includes('不可用'), tone: 'danger', persist: true },
  { match: (note) => note.includes('可能已执行') || note.includes('可能重复'), tone: 'warn', persist: true },
  { match: (note) => PENDING_INPUT_OK_NOTES.has(note), tone: 'ok' },
  {
    match: (note) =>
      note.includes('未修改') ||
      note.includes('未重试') ||
      note.includes('未继续') ||
      note.includes('未消费') ||
      note.includes('只有失败或被拒') ||
      note.includes('不在可重试状态') ||
      note.includes('不在待消费状态'),
    tone: 'warn',
  },
]

/**
 * 将 `input.pending` 携带的操作提示归类为底部瞬时 toast（关键错误与副作用风险同步落入 `view.settled`）。
 * 撤回与插入为互斥原子结果（绝无「撤回失败」提示），旧引擎若仍下发撤回文案则静默忽略。
 */
export function pendingInputNotice(note: string): PendingInputNotice | null {
  const trimmed = note.trim()
  if (trimmed === '' || PENDING_INPUT_IGNORED_NOTES.has(trimmed)) return null
  for (const rule of PENDING_INPUT_RULES) {
    if (rule.match(trimmed)) {
      return rule.persist === true
        ? { message: trimmed, tone: rule.tone, persist: true }
        : { message: trimmed, tone: rule.tone }
    }
  }
  return { message: trimmed, tone: 'info' }
}

/** 停止阶段回执文案；过程态与正常终态不落记录区。 */
export function stopReceiptOf(input: {
  readonly title: string
  readonly scope: StopScope
  readonly phase: StopPhase
  readonly note?: string | undefined
}): string | null {
  const who = `「${input.title}」`
  const why = input.note === undefined || input.note === '' ? '' : `：${input.note}`

  if (input.scope === 'turn') {
    return input.phase === 'done'
      ? `停了${who}这一轮 · 那条运行还在（可以接着用）`
      : `没能中断${who}那一轮${why}`
  }

  switch (input.phase) {
    case 'accepted':
    case 'done':
      return null
    case 'unconfirmed':
      return `没能停掉${who}${why}`
  }
}

/** 通知只关联当前实际内容，不生成完成／审批回执。 */
export function presentedNoticeOf(view: ShellView): string | undefined {
  const notice = view.notice
  if (!notice?.unread) return
  const source = notice.source
  if (notice.kind === 'needs-you') return undefined
  return view.settled.some((row) =>
    notice.kind === 'done'
      ? source?.session === view.sessionId &&
        source.entry !== undefined &&
        row.kind === 'assistant' &&
        row.entry === source.entry &&
        row.text.trim() !== ''
      : row.kind === 'receipt' &&
        (row.key === `notice:${notice.id}` ||
          (source?.event !== undefined &&
            row.source?.session === source.session &&
            row.source.event === source.event)),
  )
    ? notice.id
    : undefined
}

export function unreadSummaryOf(notices: readonly RunNotice[]): string | undefined {
  const unread = notices.filter((one) => one.unread)
  if (unread.length === 0) return undefined

  const count = (kind: RunNotice['kind']): number => unread.filter((one) => one.kind === kind).length
  const said: string[] = []
  if (count('done') > 0) said.push(`${count('done')} 项跑完`)
  if (count('failed') > 0) said.push(`${count('failed')} 项出错`)
  if (count('needs-you') > 0) said.push(`${count('needs-you')} 项等你`)

  return `你不在的时候：${said.join(' · ')} —— /resume 看是哪几条`
}

/** 其他会话需要用户关注时的状态行右位逃逸提示。 */
export function escapeHintOf(view: Pick<ShellView, 'escapes'>): string | undefined {
  const escapes = view.escapes
  if (escapes === undefined || escapes.length === 0) return undefined

  const latest = escapes[escapes.length - 1]
  if (latest === undefined) return undefined
  const kindCopy = latest.kind === 'needs-you' ? '在等你' : latest.kind === 'failed' ? '出错了' : '跑完了'
  const more = escapes.length > 1 ? `（还有 ${escapes.length - 1} 条）` : ''

  return `${latest.session.slice(0, 8)} ${kindCopy}${more} · /resume 查看`
}

export function patchStatus(view: ShellView, patch: Partial<ShellStatus>): ShellView {
  return { ...view, status: { ...view.status, ...patch } }
}

/** 本轮的行 → 定局。 */
export function settle(view: ShellView): ShellView {
  if (view.rows.length === 0) return view
  return { ...view, settled: [...view.settled, ...view.rows], rows: [] }
}

const BANNER_KEY = 'banner'
const PAGE_NOTE_KEY = 'page:note'

function bannerRow(): LogRow {
  return { kind: 'banner', key: BANNER_KEY }
}

export function bannerFirst(rows: readonly LogRow[]): readonly LogRow[] {
  return [bannerRow(), ...rows.filter((row) => row.kind !== 'banner')]
}

export function appendPageNote(view: ShellView, text: string, tone?: 'info' | 'warn'): ShellView {
  return appendSettled(view, {
    kind: 'receipt',
    key: `${PAGE_NOTE_KEY}:${view.settled.length}`,
    text,
    ...(tone === undefined ? {} : { tone }),
  })
}

/** 历史到达前已印出的字标、开屏说明或切页回执，保留原位置与对象。 */
export function pageHeaderOf(view: ShellView): readonly LogRow[] {
  return view.settled.filter((row) => row.kind === 'banner' || row.key.startsWith(`${PAGE_NOTE_KEY}:`))
}

export function withBanner(view: ShellView): ShellView {
  return { ...view, settled: bannerFirst(view.settled) }
}

export function appendEcho(view: ShellView, text: string, images: readonly UserImage[] = []): ShellView {
  return {
    ...appendRow(view, {
      kind: 'user',
      key: `user.echo:${view.echoes}`,
      text,
      echoed: true,
      ...(images.length === 0 ? {} : { images }),
    }),
    echoes: view.echoes + 1,
  }
}

export function appendReceipt(view: ShellView, text: string, source?: RunNotice['source']): ShellView {
  return appendSettled(view, {
    kind: 'receipt',
    key: `recpt:${view.settled.length}`,
    text,
    ...(source === undefined ? {} : { source }),
  })
}

/** 一块命令输出（不落库、不重建，进定局那侧）。 */
export function appendOutput(view: ShellView, title: string, lines: readonly string[]): ShellView {
  return appendSettled(view, { kind: 'output', key: `out:${view.settled.length}`, lines: [title, ...lines] })
}

export function withContextWindow(view: ShellView, window: number | null): ShellView {
  return patchStatus(view, { window })
}

export function stateMark(state: StatusState): string {
  switch (state) {
    case 'background':
    case 'idle':
      return MARKS.idle
    case 'working':
    case 'retrying':
      return MARKS.dot
    case 'waiting':
      return MARKS.ring
    case 'error':
      return MARKS.error
    case 'lost':
      return MARKS.unknown
  }
}

export function stateText(state: StatusState): string {
  switch (state) {
    case 'background':
      return '等待后台结果'
    case 'idle':
      return '空闲'
    case 'working':
      return '工作中'
    case 'waiting':
      return '等你定夺'
    case 'retrying':
      return '正在重试'
    case 'error':
      return '出错'
    case 'lost':
      return '状态待确认'
  }
}

export function stateLabel(state: StatusState): string {
  return `${stateMark(state)} ${stateText(state)}`
}

export function withRunFacts(view: ShellView, rows: readonly RunRow[]): ShellView {
  return foldRunState({ ...view, runs: rows })
}

function factFaceOf(state: RunState): StatusState | undefined {
  if (state === 'running') return 'working'
  if (state === 'idle' || state === 'stopped') return 'idle'
  return undefined
}

function interruptedRows(view: ShellView): ShellView {
  const rows = view.rows.map((row) =>
    row.kind === 'tool' && row.state === 'running' ? { ...row, state: 'interrupted' as const } : row,
  )
  return rows === view.rows ? view : { ...view, rows }
}

export function foldRunState(view: ShellView): ShellView {
  if (isTargetOffline(view)) return view
  const run = view.sessionId === null ? undefined : view.runs.find((one) => one.session === view.sessionId)

  if (run?.state === 'stopped' && hasRunningTool(view)) view = interruptedRows(view)

  const said = run === undefined ? undefined : factFaceOf(run.state)
  if (said === undefined || said === view.status.state) return view

  const was = said === 'working' ? 'idle' : 'working'
  if (view.status.state !== was) return view

  return patchStatus(view, {
    state: said,
    amount: null,
    hint:
      view.status.hint === (said === 'working' ? HINT_IDLE : HINT_WORKING)
        ? said === 'working'
          ? HINT_WORKING
          : HINT_IDLE
        : view.status.hint,
  })
}
