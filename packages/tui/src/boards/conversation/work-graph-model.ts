/**
 * Pure collaboration & board ViewModel layer for `/ps`.
 * Zero React/Ink imports: derives DAG stages, task-member fusion, `[done]` pending-review
 * status, orphan workers, cleaned board messages, tabs, and scroll windows from protocol snapshots.
 */
import type {
  BackgroundView,
  BoardMessage,
  BoardTask,
  CollaborationMemberView,
  CollaborationUsage,
  CollaborationView,
  SessionId,
} from '@magic/protocol'
import { sanitizeForDisplay } from '@magic/protocol'
import stringWidth from 'string-width'
import { SYMBOLS } from '../../theme/tokens.ts'

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Convert newlines/tabs to spaces BEFORE `sanitizeForDisplay` so control chars never become literal `·`. */
export function cleanSingleLine(text: string): string {
  return sanitizeForDisplay(text.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** Clean a single line while preserving leading/internal indentation (`\t` -> 2 spaces, zero literal `·`). */
export function cleanPreservingIndent(text: string): string {
  return sanitizeForDisplay(text.replace(/\t/g, '  ').replace(/\r/g, ''))
}

/** Clip text by display width using grapheme clusters without collapsing repeated spaces/indentation. */
export function clipPreserveIndent(text: string, maxCols: number): string {
  const safeMax = Math.max(1, maxCols)
  if (stringWidth(text) <= safeMax) return text
  if (safeMax === 1) return '…'
  const limit = safeMax - 1
  let width = 0
  let out = ''
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const segW = stringWidth(segment)
    if (width + segW > limit) break
    out += segment
    width += segW
  }
  return `${out}…`
}

export type PsTabId = 'collaboration' | 'collaboration-board' | 'background'
export type PsBoardFilter = 'all' | 'key'

export type PsTabDescriptor = {
  readonly id: PsTabId
  readonly label: string
  readonly count?: number | undefined
}

export type TaskStageBucket = {
  readonly stage: number
  readonly tasks: readonly BoardTask[]
  readonly doneCount: number
}

export type LinkedTasks = {
  readonly upstream: ReadonlySet<string>
  readonly downstream: ReadonlySet<string>
}

export function groupTasksByStage(tasks: readonly BoardTask[]): readonly TaskStageBucket[] {
  if (tasks.length === 0) return []
  const byId = new Map(tasks.map((task) => [task.id, task] as const))
  const depthCache = new Map<string, number>()

  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 1
    visiting.add(id)
    const task = byId.get(id)
    if (task === undefined || task.dependsOn.length === 0) {
      depthCache.set(id, 1)
      return 1
    }
    let maxDep = 0
    for (const dep of task.dependsOn) {
      if (!byId.has(dep) || dep === id) continue
      maxDep = Math.max(maxDep, depthOf(dep, visiting))
    }
    const depth = maxDep + 1
    depthCache.set(id, depth)
    return depth
  }

  const buckets = new Map<number, BoardTask[]>()
  for (const task of tasks) {
    const stage = depthOf(task.id)
    const bucket = buckets.get(stage)
    if (bucket === undefined) buckets.set(stage, [task])
    else bucket.push(task)
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stage, stageTasks]) => ({
      stage,
      tasks: stageTasks,
      doneCount: stageTasks.filter((t) => t.status === 'done').length,
    }))
}

export function linkedTasksOf(
  tasks: readonly BoardTask[],
  selectedTaskId: string | null | undefined,
): LinkedTasks {
  const upstream = new Set<string>()
  const downstream = new Set<string>()
  if (selectedTaskId === null || selectedTaskId === undefined) {
    return { upstream, downstream }
  }

  const byId = new Map(tasks.map((task) => [task.id, task] as const))
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      const list = children.get(dep)
      if (list === undefined) children.set(dep, [task.id])
      else list.push(task.id)
    }
  }

  const walkUp = (id: string): void => {
    const task = byId.get(id)
    if (task === undefined) return
    for (const dep of task.dependsOn) {
      if (dep === id || !byId.has(dep) || upstream.has(dep)) continue
      upstream.add(dep)
      walkUp(dep)
    }
  }

  const walkDown = (id: string): void => {
    for (const child of children.get(id) ?? []) {
      if (child === id || downstream.has(child)) continue
      downstream.add(child)
      walkDown(child)
    }
  }

  walkUp(selectedTaskId)
  walkDown(selectedTaskId)

  return { upstream, downstream }
}

export function formatTokensCompact(usage?: CollaborationUsage): string | undefined {
  if (usage === undefined || usage.reportedCalls === 0) return undefined
  const total = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
  if (!Number.isFinite(total) || total <= 0) return undefined
  return total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${total}`
}

export function formatTokensWithUnit(usage?: CollaborationUsage): string | undefined {
  const compact = formatTokensCompact(usage)
  return compact === undefined ? undefined : `${compact} tok`
}

export function formatRelativeTime(createdAt: number, nowMs: number): string {
  const deltaMs = Math.max(0, nowMs - createdAt)
  const seconds = Math.floor(deltaMs / 1000)
  if (seconds < 60) return '刚刚'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  if (hours < 48) return '昨日'
  const d = new Date(createdAt)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${mm}-${dd}`
}

export function formatClockTime(createdAt: number): string {
  const d = new Date(createdAt)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export type BoardMessageKind = 'done' | 'checkpoint' | 'blocked' | 'dispatch' | 'note'
export type BoardBadgeTone = 'ok' | 'brand' | 'warn' | 'ref'

export type BoardBodyLine = {
  readonly text: string
  readonly heading?: boolean | undefined
  readonly code?: boolean | undefined
}

export type ParsedBoardMessage = {
  readonly collabId: string
  readonly seq: number
  readonly sender: string
  readonly mentions: readonly string[]
  readonly createdAt: number
  readonly rawContent: string
  readonly kind: BoardMessageKind
  readonly badge?: '完成' | '进展' | '阻塞' | '派发' | undefined
  readonly badgeTone?: BoardBadgeTone | undefined
  readonly isKey: boolean
  readonly summary: string
  readonly bodyLines: readonly BoardBodyLine[]
  readonly readerMarkdown: string
}

export type BoardInlineToken = {
  readonly text: string
  readonly kind: 'text' | 'seq' | 'mention'
}

const FENCE_RE = /^\s*```/
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/
const HEADING_RE = /^#{1,6}\s+(.*)$/
const LIST_ITEM_RE = /^(\s*)[-*]\s+(.*)$/

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(
      /(^|[\s([{\u3000-\u303f\uff00-\uffef])__(?!\s)((?:(?!__).)*?[^\s_])__(?=$|[\s,;:)!?\]}\u3000-\u303f\uff00-\uffef]|\.(?!\w))/g,
      '$1$2',
    )
    .replace(/\*\*/g, '')
    .replace(/`([^`]*)`/g, '$1')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripLeadingMentions(text: string, mentions: readonly string[]): string {
  let out = text.trimStart()
  if (mentions.length === 0) return out
  const allowed = new Set(mentions.map((m) => m.toLowerCase()))
  while (out.startsWith('@')) {
    const match = /^@([a-zA-Z0-9_-]+)/.exec(out)
    if (match === null) break
    const name = match[1]!
    if (!allowed.has(name.toLowerCase())) break
    out = out.slice(match[0].length).replace(/^\s*(?:[,，、:：]\s*)?/, '')
  }
  return out
}

function extractIntentTag(rawText: string, msg: BoardMessage): {
  readonly kind: BoardMessageKind
  readonly badge?: '完成' | '进展' | '阻塞' | '派发' | undefined
  readonly badgeTone?: BoardBadgeTone | undefined
  readonly stripped: string
} {
  const withoutMentions = stripLeadingMentions(rawText, msg.mentions)
  const tagRe = /^\[(done|checkpoint|blocked|error|warn)\]\s*(?:[:：]\s*)?/i
  const match = tagRe.exec(withoutMentions)
  if (match !== null) {
    const rawTag = match[1]!.toLowerCase()
    const stripped = withoutMentions.slice(match[0].length)
    if (rawTag === 'done') return { kind: 'done', badge: '完成', badgeTone: 'ok', stripped }
    if (rawTag === 'checkpoint') return { kind: 'checkpoint', badge: '进展', badgeTone: 'brand', stripped }
    return { kind: 'blocked', badge: '阻塞', badgeTone: 'warn', stripped }
  }
  const directMatch = tagRe.exec(rawText.trimStart())
  if (directMatch !== null) {
    const rawTag = directMatch[1]!.toLowerCase()
    const afterTag = stripLeadingMentions(rawText.trimStart().slice(directMatch[0].length), msg.mentions)
    if (rawTag === 'done') return { kind: 'done', badge: '完成', badgeTone: 'ok', stripped: afterTag }
    if (rawTag === 'checkpoint') return { kind: 'checkpoint', badge: '进展', badgeTone: 'brand', stripped: afterTag }
    return { kind: 'blocked', badge: '阻塞', badgeTone: 'warn', stripped: afterTag }
  }
  if (msg.sender === 'coordinator' && msg.mentions.length > 0) {
    const first = msg.mentions[0]
    if (first !== undefined && new RegExp(`^@${escapeRegExp(first)}\\b`, 'i').test(rawText.trimStart())) {
      return { kind: 'dispatch', badge: '派发', badgeTone: 'ref', stripped: withoutMentions }
    }
  }
  return { kind: 'note', badge: undefined, badgeTone: undefined, stripped: withoutMentions }
}

function buildBodyLines(cleanedText: string): readonly BoardBodyLine[] {
  const rawLines = cleanedText.split(/\r?\n/)
  const out: BoardBodyLine[] = []
  let inCode = false

  for (const raw of rawLines) {
    const line = cleanPreservingIndent(raw)
    if (FENCE_RE.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) {
      out.push({ text: `  ${line}`, code: true })
      continue
    }
    const headingMatch = HEADING_RE.exec(line.trimStart())
    if (headingMatch !== null) {
      const text = stripInlineMarkdown(headingMatch[1] ?? '').trim()
      if (text !== '') out.push({ text, heading: true })
      continue
    }
    if (HR_RE.test(line)) continue
    const listMatch = LIST_ITEM_RE.exec(line)
    if (listMatch !== null) {
      const indent = listMatch[1] ?? ''
      const content = stripInlineMarkdown(listMatch[2] ?? '').trimEnd()
      out.push({ text: `${indent}  • ${content}` })
      continue
    }
    out.push({ text: stripInlineMarkdown(line) })
  }

  // Trim leading and trailing blank lines while keeping internal paragraph breaks.
  while (out.length > 0 && out[0]!.text.trim() === '') out.shift()
  while (out.length > 0 && out.at(-1)!.text.trim() === '') out.pop()
  return out.length > 0 ? out : [{ text: '' }]
}

function buildSummary(strippedText: string): string {
  const lines = strippedText.split(/\r?\n/)
  let inCode = false
  let firstCodeLine: string | undefined
  for (const raw of lines) {
    const line = cleanPreservingIndent(raw)
    if (FENCE_RE.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) {
      const codeTrimmed = cleanSingleLine(line)
      if (firstCodeLine === undefined && codeTrimmed !== '') firstCodeLine = codeTrimmed
      continue
    }
    const trimmed = line.trim()
    if (trimmed === '' || HR_RE.test(trimmed)) continue
    const withoutHeading = trimmed.replace(/^#{1,6}\s+/, '')
    const withoutList = withoutHeading.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, '')
    const clean = stripInlineMarkdown(withoutList).replace(/\s+/g, ' ').trim()
    if (clean !== '') return clean
  }
  if (firstCodeLine !== undefined) return firstCodeLine
  return stripInlineMarkdown(cleanSingleLine(strippedText))
}

export function parseBoardMessage(msg: BoardMessage): ParsedBoardMessage {
  const sanitized = msg.content.split(/\r?\n/).map(cleanPreservingIndent).join('\n')
  const intent = extractIntentTag(sanitized, msg)
  const summary = buildSummary(intent.stripped) || cleanSingleLine(msg.content)
  const bodyLines = buildBodyLines(intent.stripped)
  return {
    collabId: msg.collabId,
    seq: msg.seq,
    sender: msg.sender,
    mentions: msg.mentions,
    createdAt: msg.createdAt,
    rawContent: msg.content,
    kind: intent.kind,
    badge: intent.badge,
    badgeTone: intent.badgeTone,
    isKey: intent.kind === 'done' || intent.kind === 'checkpoint' || intent.kind === 'blocked',
    summary,
    bodyLines,
    readerMarkdown: intent.stripped.trim(),
  }
}

export function tokenizeBoardInline(text: string): readonly BoardInlineToken[] {
  const tokens: BoardInlineToken[] = []
  const pattern = /(#[0-9]+|@[a-zA-Z0-9_-]+)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: text.slice(lastIndex, match.index), kind: 'text' })
    }
    const hit = match[0]
    tokens.push({ text: hit, kind: hit.startsWith('#') ? 'seq' : 'mention' })
    lastIndex = match.index + hit.length
  }
  if (lastIndex < text.length) {
    tokens.push({ text: text.slice(lastIndex), kind: 'text' })
  }
  return tokens.length > 0 ? tokens : [{ text, kind: 'text' }]
}

export type CollabVisualTone = 'ok' | 'brand' | 'warn' | 'danger' | 'muted'

export type CollabTaskStatusKind =
  | 'done'
  | 'error'
  | 'stopping'
  | 'stopped'
  | 'pending_review'
  | 'waiting'
  | 'running'
  | 'blocked'
  | 'ready'

export type CollabTaskVisual = {
  readonly kind: CollabTaskStatusKind
  readonly mark: string
  readonly label: string
  readonly showRowLabel: boolean
  readonly tone: CollabVisualTone
}

export type CollabWorkerVisual = {
  readonly mark: string
  readonly label: string
  readonly tone: CollabVisualTone
  readonly active: boolean
}

export function isWorkerStoppable(w: CollaborationMemberView): boolean {
  if (w.merged.state === 'stopping' || w.member.state === 'stopped') return false
  if (w.member.lastError !== undefined) return true
  return (
    w.merged.state === 'running'
    || w.merged.state === 'waiting'
    || w.merged.state === 'unknown'
    || w.member.state === 'working'
    || w.member.state === 'waiting'
  )
}

export function workerVisualState(w: CollaborationMemberView): CollabWorkerVisual {
  const m = w.member
  const active = isWorkerStoppable(w)
  if (m.lastError !== undefined) {
    return { mark: SYMBOLS.fail, label: '异常', tone: 'danger', active }
  }
  const merged = w.merged.state
  if (merged === 'stopping') {
    return { mark: SYMBOLS.warn, label: '停止中', tone: 'warn', active: false }
  }
  if (merged === 'running' || (m.state === 'working' && w.runtime === undefined)) {
    return { mark: SYMBOLS.dot, label: '运行中', tone: 'brand', active: true }
  }
  if (merged === 'unknown') {
    return { mark: SYMBOLS.warn, label: '状态待核实', tone: 'warn', active: true }
  }
  if (merged === 'waiting' || m.state === 'waiting') {
    return { mark: SYMBOLS.idle, label: '待命', tone: 'muted', active: true }
  }
  if (m.state === 'stopped') {
    return { mark: SYMBOLS.warn, label: '已停止', tone: 'muted', active: false }
  }
  return { mark: SYMBOLS.idle, label: '空闲', tone: 'muted', active: false }
}

function workerPriority(w: CollaborationMemberView): number {
  const m = w.member
  if (m.lastError !== undefined) return 0
  if (w.merged.state === 'running' || w.merged.state === 'stopping' || (m.state === 'working' && w.runtime === undefined)) return 1
  if (w.merged.state === 'waiting' || m.state === 'waiting' || w.merged.state === 'unknown') return 2
  return 3
}

export function hasActiveCollaboration(snapshot: CollaborationView | undefined): boolean {
  if (snapshot?.collabId === undefined) return false
  const workers = snapshot.members.filter((m) => m.member.name !== 'coordinator')
  return workers.length > 0 || snapshot.tasks.length > 0 || snapshot.messages.length > 0
}

export function buildPsTabs(
  snapshot: CollaborationView | undefined,
  background: BackgroundView | undefined,
): readonly PsTabDescriptor[] {
  const showBoard = hasActiveCollaboration(snapshot)
  const msgCount = snapshot?.messages.length ?? 0
  const bgCount = background?.commands.length ?? 0
  if (showBoard) {
    return [
      { id: 'collaboration', label: '协作' },
      { id: 'collaboration-board', label: '看板', count: msgCount > 0 ? msgCount : undefined },
      { id: 'background', label: '后台', count: bgCount > 0 ? bgCount : undefined },
    ]
  }
  return [
    { id: 'collaboration', label: '协作' },
    { id: 'background', label: '后台', count: bgCount > 0 ? bgCount : undefined },
  ]
}

export function buildBoardMessages(
  snapshot: CollaborationView | undefined,
  filter: PsBoardFilter,
): {
  readonly items: readonly ParsedBoardMessage[]
  readonly total: number
  readonly filtered: number
} {
  const allParsed = [...(snapshot?.messages ?? [])].reverse().map(parseBoardMessage)
  const items = filter === 'key' ? allParsed.filter((m) => m.isKey) : allParsed
  return {
    items,
    total: allParsed.length,
    filtered: items.length,
  }
}

export type CollabEntry =
  | {
      readonly kind: 'return-origin'
      readonly key: 'return:origin'
      readonly originSession: SessionId
    }
  | {
      readonly kind: 'task'
      readonly key: string
      readonly task: BoardTask
      readonly worker?: CollaborationMemberView | undefined
      readonly visual: CollabTaskVisual
      readonly blockedBy: readonly string[]
      readonly unlocks: readonly string[]
      readonly latestMessage?: ParsedBoardMessage | undefined
      readonly isCurrentSession: boolean
      readonly stage: number
    }
  | {
      readonly kind: 'member'
      readonly key: string
      readonly worker: CollaborationMemberView
      readonly visual: CollabWorkerVisual
      readonly latestMessage?: ParsedBoardMessage | undefined
      readonly isCurrentSession: boolean
    }

export type CollabFlatLine =
  | { readonly kind: 'spacer' }
  | { readonly kind: 'header'; readonly label: string; readonly dim: boolean }
  | { readonly kind: 'item'; readonly entryIndex: number; readonly entry: CollabEntry }

export type CollabModel = {
  readonly hasCollaboration: boolean
  readonly isWorkerSession: boolean
  readonly currentWorkerName?: string | undefined
  readonly workers: readonly CollaborationMemberView[]
  readonly tasks: readonly BoardTask[]
  readonly stages: readonly TaskStageBucket[]
  readonly multiStage: boolean
  readonly entries: readonly CollabEntry[]
  readonly flatLines: readonly CollabFlatLine[]
  readonly doneTasks: number
  readonly totalTasks: number
  readonly runningWorkers: number
  readonly pendingReviewCount: number
  readonly errorCount: number
  readonly totalTokens?: string | undefined
}

export function buildCollabModel(
  snapshot: CollaborationView | undefined,
  currentSessionId: SessionId | null,
): CollabModel {
  const workers = (snapshot?.members ?? []).filter((m) => m.member.name !== 'coordinator')
  const tasks = snapshot?.tasks ?? []
  const messages = snapshot?.messages ?? []
  const hasCollaboration = snapshot?.collabId !== undefined && (workers.length > 0 || tasks.length > 0 || messages.length > 0)
  const isWorkerSession = snapshot?.collabId !== undefined && currentSessionId !== null && currentSessionId !== snapshot.originSession
  const currentWorker = isWorkerSession ? workers.find((w) => w.member.sessionId === currentSessionId) : undefined

  const lastMessageBySender = new Map<string, ParsedBoardMessage>()
  for (const msg of messages) {
    lastMessageBySender.set(msg.sender, parseBoardMessage(msg))
  }

  const doneIds = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id))
  const stages = groupTasksByStage(tasks)
  const multiStage = stages.length >= 2

  const unlocksById = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      const list = unlocksById.get(dep)
      if (list === undefined) unlocksById.set(dep, [task.id])
      else list.push(task.id)
    }
  }

  const workerForTask = (task: BoardTask): CollaborationMemberView | undefined =>
    workers.find((w) => task.owner !== undefined && w.member.name === task.owner)
    ?? (task.owner === undefined ? workers.find((w) => w.member.taskId === task.id) : undefined)

  const coveredWorkers = new Set<CollaborationMemberView>()
  const entries: CollabEntry[] = []
  const flatLines: CollabFlatLine[] = []
  let pendingReviewCount = 0

  const pushEntry = (entry: CollabEntry): void => {
    const entryIndex = entries.length
    entries.push(entry)
    flatLines.push({ kind: 'item', entryIndex, entry })
  }

  if (isWorkerSession && snapshot !== undefined) {
    pushEntry({
      kind: 'return-origin',
      key: 'return:origin',
      originSession: snapshot.originSession,
    })
    if (tasks.length > 0 || workers.length > 0) {
      flatLines.push({ kind: 'spacer' })
    }
  }

  if (tasks.length > 0) {
    for (const bucket of stages) {
      if (multiStage) {
        flatLines.push({
          kind: 'header',
          label: `Stage ${bucket.stage}`,
          dim: bucket.doneCount === bucket.tasks.length && bucket.tasks.length > 0,
        })
      }
      for (const task of bucket.tasks) {
        const worker = workerForTask(task)
        const blockedBy = task.dependsOn.filter((dep) => !doneIds.has(dep))
        const latestMessage = worker !== undefined ? lastMessageBySender.get(worker.member.name) : undefined

        let visual: CollabTaskVisual
        if (task.status === 'done') {
          visual = { kind: 'done', mark: SYMBOLS.ok, label: '已完成', showRowLabel: false, tone: 'ok' }
        } else if (task.status === 'in_progress') {
          if (worker === undefined) {
            visual = { kind: 'waiting', mark: SYMBOLS.idle, label: '待命', showRowLabel: true, tone: 'muted' }
          } else if (worker.member.lastError !== undefined) {
            visual = { kind: 'error', mark: SYMBOLS.fail, label: '异常', showRowLabel: true, tone: 'danger' }
          } else if (worker.merged.state === 'stopping') {
            visual = { kind: 'stopping', mark: SYMBOLS.warn, label: '停止中', showRowLabel: true, tone: 'warn' }
          } else if (worker.member.state === 'stopped') {
            visual = { kind: 'stopped', mark: SYMBOLS.warn, label: '已停止', showRowLabel: true, tone: 'muted' }
          } else if (worker.merged.state === 'unknown') {
            visual = { kind: 'waiting', mark: SYMBOLS.warn, label: '状态待核实', showRowLabel: true, tone: 'warn' }
          } else if (
            worker.merged.state === 'waiting'
            || (worker.member.state === 'waiting' && worker.merged.state !== 'running')
          ) {
            if (latestMessage?.kind === 'done' && latestMessage.createdAt >= task.updatedAt - 5000) {
              visual = { kind: 'pending_review', mark: SYMBOLS.attention, label: '待验收', showRowLabel: true, tone: 'warn' }
              pendingReviewCount += 1
            } else {
              visual = { kind: 'waiting', mark: SYMBOLS.idle, label: '待命', showRowLabel: true, tone: 'warn' }
            }
          } else {
            visual = { kind: 'running', mark: SYMBOLS.dot, label: '运行中', showRowLabel: true, tone: 'brand' }
          }
        } else if (blockedBy.length > 0) {
          visual = { kind: 'blocked', mark: SYMBOLS.idle, label: '待前置', showRowLabel: true, tone: 'muted' }
        } else {
          visual = {
            kind: 'ready',
            mark: SYMBOLS.attention,
            label: task.owner !== undefined ? '就绪' : '待派发',
            showRowLabel: true,
            tone: 'warn',
          }
        }

        if (worker !== undefined) {
          const workerRunning = worker.merged.state === 'running'
            || worker.merged.state === 'stopping'
            || (worker.member.state === 'working' && worker.runtime === undefined)
          const isCovered = task.status !== 'done'
            || (!workerRunning && worker.member.lastError === undefined)
          if (isCovered) coveredWorkers.add(worker)
        }

        pushEntry({
          kind: 'task',
          key: `task:${task.id}`,
          task,
          worker,
          visual,
          blockedBy,
          unlocks: unlocksById.get(task.id) ?? [],
          latestMessage,
          isCurrentSession: worker !== undefined && currentSessionId !== null && worker.member.sessionId === currentSessionId,
          stage: bucket.stage,
        })
      }
    }

    const orphanWorkers = workers
      .filter((w) => !coveredWorkers.has(w))
      .slice()
      .sort((a, b) => workerPriority(a) - workerPriority(b) || a.member.name.localeCompare(b.member.name))

    if (orphanWorkers.length > 0) {
      flatLines.push({ kind: 'spacer' })
      flatLines.push({ kind: 'header', label: '其他成员', dim: false })
      for (const worker of orphanWorkers) {
        pushEntry({
          kind: 'member',
          key: `member:${worker.member.sessionId}`,
          worker,
          visual: workerVisualState(worker),
          latestMessage: lastMessageBySender.get(worker.member.name),
          isCurrentSession: currentSessionId !== null && worker.member.sessionId === currentSessionId,
        })
      }
    }
  } else if (workers.length > 0) {
    const sorted = workers
      .slice()
      .sort((a, b) => workerPriority(a) - workerPriority(b) || a.member.name.localeCompare(b.member.name))
    flatLines.push({ kind: 'header', label: '成员', dim: false })
    for (const worker of sorted) {
      pushEntry({
        kind: 'member',
        key: `member:${worker.member.sessionId}`,
        worker,
        visual: workerVisualState(worker),
        latestMessage: lastMessageBySender.get(worker.member.name),
        isCurrentSession: currentSessionId !== null && worker.member.sessionId === currentSessionId,
      })
    }
  }

  const runningWorkers = workers.filter((w) =>
    w.member.lastError === undefined
    && (w.merged.state === 'running' || (w.member.state === 'working' && w.runtime === undefined)),
  ).length
  const errorCount = workers.filter((w) => w.member.lastError !== undefined).length

  return {
    hasCollaboration,
    isWorkerSession,
    currentWorkerName: currentWorker?.member.name,
    workers,
    tasks,
    stages,
    multiStage,
    entries,
    flatLines,
    doneTasks: tasks.filter((t) => t.status === 'done').length,
    totalTasks: tasks.length,
    runningWorkers,
    pendingReviewCount,
    errorCount,
    totalTokens: formatTokensCompact(snapshot?.usage),
  }
}

export function scrollWindowForFlatLines(
  flatLines: readonly CollabFlatLine[],
  selectedEntryIndex: number,
  viewportHeight: number,
): { readonly start: number; readonly end: number } {
  const total = flatLines.length
  if (total === 0 || viewportHeight <= 0) return { start: 0, end: 0 }
  const clampedHeight = Math.max(1, Math.min(viewportHeight, total))
  const itemLineIndex = flatLines.findIndex(
    (line) => line.kind === 'item' && line.entryIndex === selectedEntryIndex,
  )
  if (itemLineIndex === -1) return { start: 0, end: clampedHeight }

  const desiredTop = itemLineIndex > 0 && flatLines[itemLineIndex - 1]?.kind === 'header'
    ? itemLineIndex - 1
    : itemLineIndex
  const half = Math.floor(clampedHeight / 2)
  let start = Math.max(0, Math.min(desiredTop, itemLineIndex - half))
  if (itemLineIndex >= start + clampedHeight) start = itemLineIndex - clampedHeight + 1
  if (desiredTop < start && itemLineIndex - desiredTop < clampedHeight) start = desiredTop
  if (start + clampedHeight > total) start = Math.max(0, total - clampedHeight)
  return { start, end: start + clampedHeight }
}
