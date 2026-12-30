/**
 * 只读历史会话洞察提取层（供 `magic insights overview | trace | entry` 复用）。
 *
 * 硬不变量：
 * - 严格只读开库（`{ readonly: true }` + `busy_timeout = 5000` + `assertCurrentSchema`），不建目录、不建库、不拿写锁；
 * - 零主观打分、零意图裁剪：仅剥离大段成功工具输出与引用展开全文等体积泡沫；
 * - `overview` 与 `trace` 复用同一套去噪口径（空会话、自指元会话、中途 `/insights` 在途末轮、Swarm Worker 区分）；
 * - 全部输出受 48 KiB UTF-8 字节预算护栏约束，始终在完整行/轮次/字符边界优雅停笔并给出续读参数。
 */
import { Database } from 'bun:sqlite'
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BLOBS_DIR } from './blobs.ts'
import {
  assertCurrentSchema,
  BOARD_MESSAGES_TABLE,
  COLLAB_MEMBERS_TABLE,
  ENTRIES_TABLE,
  EVENTS_TABLE,
  SESSIONS_TABLE,
  TURNS_TABLE,
} from './schema.ts'
import { DATABASE_FILE, DEFAULT_BUSY_TIMEOUT_MS } from './store.ts'

export const INSIGHTS_MAX_BYTES = 48 * 1024
export const DEFAULT_OVERVIEW_DAYS = 14
export const DEFAULT_OVERVIEW_LIMIT = 40
export const DEFAULT_TRACE_MSG_CHARS = 4000
export const DEFAULT_TRACE_ERR_CHARS = 600
export const DEFAULT_ENTRY_CHUNK_CHARS = 6000

const BLOB_REF_PATTERN = /^[0-9a-f]{64}$/
const MAX_BLOB_READ_BYTES = 4 * 1024 * 1024
const DAY_MS = 86_400_000
const FIRST_USER_PREVIEW_CHARS = 120
const MAX_TOOL_ARG_CHARS = 120
const UTF8_ENCODER = new TextEncoder()

export type InsightsOverviewOptions = {
  readonly dataDir: string
  readonly now: number
  readonly days?: number | undefined
  readonly workspace?: string | undefined
  readonly limit?: number | undefined
  readonly offset?: number | undefined
}

export type InsightsTraceOptions = {
  readonly dataDir: string
  readonly session: string
  readonly afterTurn?: number | undefined
}

export type InsightsEntryOptions = {
  readonly dataDir: string
  readonly session: string
  readonly entryId: number
  readonly offset?: number | undefined
}

type SessionRow = {
  readonly id: string
  readonly at: number
  readonly title: string | null
  readonly workspace: string | null
  readonly archived: number
  readonly model: string | null
  readonly model_provider: string | null
  readonly kind?: string
}

type TurnRow = {
  readonly id: number
  readonly session: string
  readonly seq: number
  readonly status: string
  readonly started_at: number
  readonly ended_at: number | null
}

type EntryRow = {
  readonly id: number
  readonly session: string
  readonly turn_id: number | null
  readonly kind: string
  readonly content_kind: string
  readonly content_text: string | null
  readonly content_blob: string | null
  readonly payload: string | null
  readonly at: number
  readonly source: string | null
}

type EventRow = {
  readonly id: number
  readonly session: string
  readonly turn_id: number | null
  readonly step_id: number | null
  readonly at: number
  readonly kind: string
  readonly data: string
}

type CollabMemberRow = {
  readonly collab_id: string
  readonly name: string
  readonly session_id: string
  readonly role: string | null
  readonly state: string
  readonly readonly: number
  readonly last_error: string | null
}

type BoardMessageRow = {
  readonly collab_id: string
  readonly seq: number
  readonly sender: string
  readonly content: string
  readonly created_at: number
}

type UsageTotals = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

type SessionFilterState = {
  readonly isMeta: boolean
  readonly excludedTurnId: number | null
  readonly activeEntries: readonly EntryRow[]
  readonly activeTurns: readonly TurnRow[]
  readonly realUserEntries: readonly EntryRow[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function parseWorkspaceList(raw: string | null): readonly string[] {
  if (raw === null || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch {
    return []
  }
}

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function clampCharBoundary(text: string, index: number, direction: 'down' | 'up'): number {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  const code = text.charCodeAt(index)
  const prev = text.charCodeAt(index - 1)
  if (isLowSurrogate(code) && isHighSurrogate(prev)) {
    return direction === 'down' ? index - 1 : index + 1
  }
  return index
}

function sliceToUtf8Bytes(text: string, maxBytes: number): { readonly text: string; readonly endIndex: number } {
  if (maxBytes <= 0 || text.length === 0) return { text: '', endIndex: 0 }
  if (utf8Bytes(text) <= maxBytes) return { text, endIndex: text.length }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const aligned = clampCharBoundary(text, mid, 'down')
    const bytes = utf8Bytes(text.slice(0, aligned))
    if (bytes <= maxBytes) {
      if (aligned === low) break
      low = aligned
    } else {
      high = Math.max(low, aligned - 1)
      if (high < mid && aligned === mid) {
        high = clampCharBoundary(text, aligned - 1, 'down')
      }
    }
  }
  const endIndex = clampCharBoundary(text, low, 'down')
  return { text: text.slice(0, endIndex), endIndex }
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, clampCharBoundary(text, maxChars, 'down'))
  const end = clampCharBoundary(text, maxChars - 1, 'down')
  return `${text.slice(0, end)}…`
}

function truncateHeadTail(text: string, maxChars: number, note: (omitted: number) => string): string {
  if (text.length <= maxChars) return text
  const markerSample = note(text.length)
  if (maxChars <= markerSample.length + 2) {
    return truncateChars(text, maxChars)
  }
  const budget = maxChars - markerSample.length
  const headLen = clampCharBoundary(text, Math.ceil(budget * 0.55), 'down')
  const tailStart = clampCharBoundary(text, text.length - Math.max(0, budget - headLen), 'up')
  const omitted = Math.max(0, tailStart - headLen)
  if (omitted === 0) return text
  return `${text.slice(0, headLen)}${note(omitted)}${text.slice(tailStart)}`
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return '-'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z`
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  if (safe < 1000) return `${safe}ms`
  const secs = Math.floor(safe / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const remSecs = secs % 60
  if (mins < 60) return remSecs === 0 ? `${mins}m` : `${mins}m${remSecs}s`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins === 0 ? `${hours}h` : `${hours}h${remMins}m`
}

function formatUsageSummary(usage: UsageTotals): string {
  const parts: string[] = []
  if (usage.inputTokens !== undefined) parts.push(`in=${usage.inputTokens}`)
  if (usage.outputTokens !== undefined) parts.push(`out=${usage.outputTokens}`)
  if (usage.cacheReadTokens !== undefined) parts.push(`cacheRead=${usage.cacheReadTokens}`)
  if (usage.cacheWriteTokens !== undefined) parts.push(`cacheWrite=${usage.cacheWriteTokens}`)
  if (usage.reasoningTokens !== undefined) parts.push(`reasoning=${usage.reasoningTokens}`)
  return parts.length === 0 ? '未上报' : parts.join(' ')
}

function addUsage(target: UsageTotals, data: Record<string, unknown>): void {
  const addNum = (key: keyof UsageTotals): void => {
    const val = data[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      target[key] = (target[key] ?? 0) + val
    }
  }
  addNum('inputTokens')
  addNum('outputTokens')
  addNum('cacheReadTokens')
  addNum('cacheWriteTokens')
  addNum('reasoningTokens')
}

function mergeUsage(target: UsageTotals, source: UsageTotals): void {
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const val = source[key]
    if (val !== undefined) target[key] = (target[key] ?? 0) + val
  }
}

function trimTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

function normalizeWorkspacePath(raw: string): string {
  const trimmed = trimTrailingSlashes(resolve(raw))
  try {
    return trimTrailingSlashes(realpathSync(trimmed))
  } catch {
    return trimmed
  }
}

function workspaceMatches(filterNorm: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false
  for (const root of roots) {
    const rootNorm = normalizeWorkspacePath(root)
    if (filterNorm === rootNorm) return true
    if (filterNorm === '/' || rootNorm === '/') return true
    if (filterNorm.startsWith(`${rootNorm}/`) || rootNorm.startsWith(`${filterNorm}/`)) return true
  }
  return false
}

function openReadonly(dataDir: string): { readonly db: Database; readonly databasePath: string } | undefined {
  const databasePath = join(dataDir, DATABASE_FILE)
  if (!existsSync(databasePath)) return undefined
  const db = new Database(databasePath, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`)
    assertCurrentSchema(db, databasePath)
    return { db, databasePath }
  } catch (error) {
    db.close()
    throw error
  }
}

function readBlobText(
  dataDir: string,
  ref: string,
): { readonly ok: true; readonly text: string; readonly truncatedBytes: number } | { readonly ok: false; readonly reason: string } {
  if (!BLOB_REF_PATTERN.test(ref)) {
    return { ok: false, reason: `非法 blob 引用：${JSON.stringify(ref)}` }
  }
  const fullPath = join(dataDir, BLOBS_DIR, ref)
  let fd: number | undefined
  try {
    fd = openSync(fullPath, 'r')
    const stat = fstatSync(fd)
    const toRead = Math.min(stat.size, MAX_BLOB_READ_BYTES)
    const truncatedBytes = Math.max(0, stat.size - toRead)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset)
      if (n === 0) break
      offset += n
    }
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const slice = buf.subarray(0, offset)
    const text = truncatedBytes > 0 ? decoder.decode(slice, { stream: true }) : decoder.decode(slice)
    return { ok: true, text, truncatedBytes }
  } catch (error) {
    return { ok: false, reason: `读取 blob 失败（${ref}）：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore close error */ }
    }
  }
}

function isRealUserEntryRow(row: Pick<EntryRow, 'kind' | 'payload'>): boolean {
  if (row.kind !== 'user') return false
  const payload = parseJsonObject(row.payload)
  if (payload === undefined) return true
  return payload['notice'] !== true && payload['handoff'] !== true && payload['local'] !== true
}

function hasInsightsSkillRef(payloadRaw: string | null): boolean {
  const payload = parseJsonObject(payloadRaw)
  if (payload === undefined) return false
  const refs = payload['refs']
  if (Array.isArray(refs)) {
    for (const item of refs) {
      if (isRecord(item) && item['kind'] === 'skill' && item['name'] === 'insights') return true
    }
  }
  const skills = payload['skills']
  if (Array.isArray(skills)) {
    for (const item of skills) {
      if (isRecord(item) && item['name'] === 'insights') return true
    }
  }
  return false
}

function isCompactionSummaryRow(row: Pick<EntryRow, 'kind' | 'payload'>): boolean {
  if (row.kind !== 'summary') return false
  const payload = parseJsonObject(row.payload)
  if (payload === undefined) return true
  return payload['format'] === 'compaction-v2' || payload['notesSaved'] === true || 'coveredThrough' in payload
}

/**
 * `overview` 与 `trace` 共享的会话过滤口径：
 * - 首条真实用户输入引用 `insights` 技能 ⇒ 自指元会话；
 * - 否则若最新一轮仍处于 `running` 且该轮真实用户输入引用 `insights` 技能 ⇒ 忽略该在途末轮。
 */
function computeSessionFilter(entries: readonly EntryRow[], turns: readonly TurnRow[]): SessionFilterState {
  const allRealUsers = entries.filter(isRealUserEntryRow)
  if (allRealUsers.length > 0 && hasInsightsSkillRef(allRealUsers[0]!.payload)) {
    return { isMeta: true, excludedTurnId: null, activeEntries: [], activeTurns: [], realUserEntries: [] }
  }
  const latestTurn = turns.length > 0
    ? [...turns].sort((a, b) => (b.seq - a.seq) || (b.id - a.id))[0]
    : undefined
  let excludedTurnId: number | null = null
  if (latestTurn !== undefined && latestTurn.status === 'running') {
    const hasInsightsInLatest = allRealUsers.some(
      (entry) => entry.turn_id === latestTurn.id && hasInsightsSkillRef(entry.payload),
    )
    if (hasInsightsInLatest) excludedTurnId = latestTurn.id
  }
  const activeEntries = excludedTurnId === null ? entries : entries.filter((entry) => entry.turn_id !== excludedTurnId)
  const activeTurns = excludedTurnId === null ? turns : turns.filter((turn) => turn.id !== excludedTurnId)
  const realUserEntries = allRealUsers.filter((entry) => entry.turn_id !== excludedTurnId)
  return { isMeta: false, excludedTurnId, activeEntries, activeTurns, realUserEntries }
}

function compactRefTags(payloadRaw: string | null): string {
  const payload = parseJsonObject(payloadRaw)
  if (payload === undefined) return ''
  const tags: string[] = []
  const refs = payload['refs']
  if (Array.isArray(refs)) {
    for (const item of refs) {
      if (!isRecord(item)) continue
      const kind = item['kind']
      const marker = typeof item['marker'] === 'string' && item['marker'] !== '' ? item['marker'] : undefined
      const label = typeof item['label'] === 'string' && item['label'] !== '' ? item['label'] : undefined
      const source = typeof item['source'] === 'string' && item['source'] !== '' ? item['source'] : undefined
      if (kind === 'skill') {
        const name = typeof item['name'] === 'string' ? item['name'] : ''
        tags.push(`[技能:${marker ?? (name ? `/${name}` : '?')}]`)
      } else if (kind === 'file') {
        tags.push(`[文件:${marker ?? label ?? source ?? '?'}]`)
      } else if (kind === 'dir') {
        tags.push(`[目录:${marker ?? label ?? source ?? '?'}]`)
      } else if (kind === 'image') {
        const mime = typeof item['mime'] === 'string' && item['mime'] !== '' ? item['mime'] : 'image'
        tags.push(`[图片:${mime}]`)
      } else if (kind === 'session') {
        tags.push(`[历史会话:${label ?? marker ?? source ?? '?'}]`)
      } else if (kind === 'note') {
        tags.push(`[笔记:${label ?? source ?? '?'}]`)
      }
    }
  }
  const skills = payload['skills']
  if (Array.isArray(skills)) {
    for (const item of skills) {
      if (!isRecord(item)) continue
      const name = typeof item['name'] === 'string' && item['name'] !== '' ? item['name'] : '?'
      tags.push(`[技能:/${name}]`)
    }
  }
  return tags.join(' ')
}

function imageAttachmentNotes(payloadRaw: string | null): readonly string[] {
  const payload = parseJsonObject(payloadRaw)
  if (payload === undefined || !Array.isArray(payload['refs'])) return []
  const notes: string[] = []
  for (const item of payload['refs']) {
    if (!isRecord(item) || item['kind'] !== 'image') continue
    const name = typeof item['name'] === 'string' && item['name'] !== '' ? item['name'] : (typeof item['marker'] === 'string' ? item['marker'] : 'image')
    const mime = typeof item['mime'] === 'string' && item['mime'] !== '' ? item['mime'] : 'unknown'
    notes.push(`[图片附件: ${name} (${mime}) — 二进制内容已跳过]`)
  }
  return notes
}

function readEntryDisplayText(
  dataDir: string,
  row: EntryRow,
): { readonly text: string; readonly blobTruncatedBytes: number; readonly error?: string } {
  if (row.content_kind === 'blob') {
    if (row.content_blob === null) return { text: '', blobTruncatedBytes: 0, error: 'content_blob 缺失' }
    const loaded = readBlobText(dataDir, row.content_blob)
    if (!loaded.ok) return { text: '', blobTruncatedBytes: 0, error: loaded.reason }
    return { text: loaded.text, blobTruncatedBytes: loaded.truncatedBytes }
  }
  return { text: row.content_text ?? '', blobTruncatedBytes: 0 }
}

function readFullEntryText(
  dataDir: string,
  row: EntryRow,
): { readonly text: string; readonly blobTruncatedBytes: number; readonly sourceLabel: string } {
  if (row.kind === 'tool-result') {
    const payload = parseJsonObject(row.payload)
    const output = payload !== undefined && isRecord(payload['output']) ? payload['output'] : undefined
    if (output !== undefined && typeof output['blob'] === 'string') {
      const ref = output['blob']
      const loaded = readBlobText(dataDir, ref)
      if (!loaded.ok) throw new Error(loaded.reason)
      return { text: loaded.text, blobTruncatedBytes: loaded.truncatedBytes, sourceLabel: `payload.output.blob:${ref.slice(0, 12)}` }
    }
  }
  if (row.content_kind === 'blob') {
    if (row.content_blob === null) throw new Error(`条目 #${row.id} 缺少 content_blob 引用`)
    const loaded = readBlobText(dataDir, row.content_blob)
    if (!loaded.ok) throw new Error(loaded.reason)
    return { text: loaded.text, blobTruncatedBytes: loaded.truncatedBytes, sourceLabel: `content_blob:${row.content_blob.slice(0, 12)}` }
  }
  return { text: row.content_text ?? '', blobTruncatedBytes: 0, sourceLabel: 'content_text' }
}

function stringArgs(args: Readonly<Record<string, unknown>>) {
  return (key: string): string | undefined => {
    const value = args[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
}

export function toolActivityDetail(name: string, args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (args === undefined) return ''
  const str = stringArgs(args)
  switch (name) {
    case 'board': {
      const action = str('action') ?? ''
      if (action === 'tasks') return `tasks:${str('op') ?? ''}`
      return action
    }
    case 'exec': {
      const cmd = str('command') ?? str('cmd') ?? ''
      const suffix = args['background'] === true ? ' [bg]' : ''
      return `${truncateChars(singleLine(cmd), MAX_TOOL_ARG_CHARS)}${suffix}`
    }
    case 'read': {
      const path = str('path') ?? ''
      const from = typeof args['from'] === 'number' ? args['from'] : undefined
      const lines = typeof args['lines'] === 'number' ? args['lines'] : undefined
      const range = from !== undefined || lines !== undefined ? ` (${from ?? 1}${lines !== undefined ? `+${lines}` : ''})` : ''
      return `${truncateChars(path, MAX_TOOL_ARG_CHARS)}${range}`
    }
    case 'write':
      return truncateChars(str('path') ?? '', MAX_TOOL_ARG_CHARS)
    case 'edit': {
      const path = str('path') ?? ''
      const edits = Array.isArray(args['edits']) ? ` (${args['edits'].length} edits)` : ''
      return `${truncateChars(path, MAX_TOOL_ARG_CHARS)}${edits}`
    }
    case 'grep': {
      const pattern = str('pattern') ?? ''
      const scope = str('path') ?? str('include')
      return truncateChars(scope ? `${pattern} in ${scope}` : pattern, MAX_TOOL_ARG_CHARS)
    }
    case 'glob': {
      const pattern = str('pattern') ?? ''
      const scope = str('path')
      return truncateChars(scope ? `${pattern} in ${scope}` : pattern, MAX_TOOL_ARG_CHARS)
    }
    case 'ls':
      return truncateChars(str('path') ?? '.', MAX_TOOL_ARG_CHARS)
    case 'skill': {
      const skillName = str('name') ?? ''
      const rel = str('relative')
      return rel ? `${skillName} -> ${rel}` : skillName
    }
    case 'plan': {
      const action = str('action') ?? (Array.isArray(args['steps']) ? 'update' : 'read')
      const count = Array.isArray(args['steps']) ? ` (${args['steps'].length} steps)` : ''
      return `${action}${count}`
    }
    case 'agent': {
      const action = str('action') ?? ''
      const member = str('name')
      const flags = [
        ...(args['readonly'] === true ? ['readonly'] : []),
        ...(str('workspace') ? [str('workspace')!] : []),
        ...(str('role') ? [`role=${str('role')!}`] : []),
      ]
      const tail = flags.length > 0 ? ` [${flags.join(',')}]` : ''
      return `${action}${member ? ` @${member}` : ''}${tail}`
    }
    case 'worktree': {
      const action = str('action') ?? ''
      const detail = str('branch') ?? str('alias') ?? str('target') ?? str('repo')
      return detail ? `${action} ${truncateChars(detail, 80)}` : action
    }
    case 'web_search':
      return truncateChars(singleLine(str('query') ?? ''), MAX_TOOL_ARG_CHARS)
    case 'web_fetch':
      return truncateChars(str('url') ?? '', MAX_TOOL_ARG_CHARS)
  }
}

function summarizeToolArgs(name: string, args: Record<string, unknown> | undefined): string {
  if (args === undefined) return ''
  const str = stringArgs(args)
  switch (name) {
    case 'history_read': {
      if (typeof args['entry'] === 'number') {
        const off = typeof args['offset'] === 'number' ? ` offset=${args['offset']}` : ''
        return `entry=#${args['entry']}${off}`
      }
      if (typeof args['before'] === 'number') return `before=#${args['before']}`
      return ''
    }
    case 'board': {
      const action = str('action') ?? ''
      if (action === 'post') return `post "${truncateChars(singleLine(str('content') ?? ''), 80)}"`
      if (action === 'read' && typeof args['since'] === 'number') return `read since=#${args['since']}`
      return toolActivityDetail(name, args) ?? ''
    }
    case 'background': {
      const action = str('action') ?? ''
      if (str('id')) return `${action} ${str('id')}`
      if (Array.isArray(args['ids'])) return `${action} [${args['ids'].map(String).join(',')}]`
      return action
    }
    default:
      return toolActivityDetail(name, args) ?? truncateChars(singleLine(JSON.stringify(args)), 100)
  }
}

function formatWorkspaceLabel(roots: readonly string[]): string {
  return roots.length === 0 ? '（未记录工作区）' : roots.join(', ')
}

function formatModels(set: ReadonlySet<string>): string {
  const list = [...set].filter((m) => m.length > 0).sort()
  return list.length === 0 ? '-' : list.join(', ')
}

function queryCollabMaps(db: Database): {
  readonly workerBySession: ReadonlyMap<string, CollabMemberRow>
  readonly workersByCollab: ReadonlyMap<string, readonly CollabMemberRow[]>
} {
  // ensureCoordinator 会为主会话自身插入 name='coordinator' 行；识别衍生 Worker 必须排除它。
  const rows = db.query<CollabMemberRow, []>(
    `SELECT collab_id, name, session_id, role, state, readonly, last_error
       FROM ${COLLAB_MEMBERS_TABLE}
      WHERE name <> 'coordinator'
      ORDER BY collab_id ASC, name ASC`,
  ).all()
  const workerBySession = new Map<string, CollabMemberRow>()
  const workersByCollab = new Map<string, CollabMemberRow[]>()
  for (const row of rows) {
    workerBySession.set(row.session_id, row)
    const list = workersByCollab.get(row.collab_id)
    if (list !== undefined) list.push(row)
    else workersByCollab.set(row.collab_id, [row])
  }
  return { workerBySession, workersByCollab }
}

function querySessionData(db: Database, sessionId: string): {
  readonly turns: readonly TurnRow[]
  readonly entries: readonly EntryRow[]
  readonly events: readonly EventRow[]
} {
  const turns = db.query<TurnRow, [string]>(
    `SELECT id, session, seq, status, started_at, ended_at
       FROM ${TURNS_TABLE}
      WHERE session = ?
      ORDER BY seq ASC, id ASC`,
  ).all(sessionId)
  const entries = db.query<EntryRow, [string]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ?
      ORDER BY id ASC`,
  ).all(sessionId)
  const events = db.query<EventRow, [string]>(
    `SELECT id, session, turn_id, step_id, at, kind, data
       FROM ${EVENTS_TABLE}
      WHERE session = ?
      ORDER BY id ASC`,
  ).all(sessionId)
  return { turns, entries, events }
}

function collectModels(session: SessionRow, events: readonly EventRow[]): Set<string> {
  const models = new Set<string>()
  for (const ev of events) {
    if (ev.kind !== 'model.call.start') continue
    const data = parseJsonObject(ev.data)
    const model = typeof data?.['model'] === 'string' && data['model'] !== '' ? data['model'] : undefined
    const provider = typeof data?.['provider'] === 'string' && data['provider'] !== '' ? data['provider'] : undefined
    if (model !== undefined) {
      models.add(provider !== undefined ? `${provider}/${model}` : model)
    }
  }
  if (models.size === 0 && session.model !== null && session.model !== '') {
    models.add(session.model_provider ? `${session.model_provider}/${session.model}` : session.model)
  }
  return models
}

function collectUsage(events: readonly EventRow[]): UsageTotals {
  const usage: UsageTotals = {}
  for (const ev of events) {
    if (ev.kind !== 'model.usage') continue
    const data = parseJsonObject(ev.data)
    if (data !== undefined) addUsage(usage, data)
  }
  return usage
}

function activeDurationMs(turns: readonly TurnRow[]): number {
  let sum = 0
  for (const turn of turns) {
    if (turn.ended_at !== null) {
      sum += Math.max(0, turn.ended_at - turn.started_at)
    }
  }
  return sum
}

/** 宏观全景：全工作区分布统计与轻量选片目录。 */
export function runInsightsOverview(options: InsightsOverviewOptions): string {
  const days = options.days ?? DEFAULT_OVERVIEW_DAYS
  const limit = options.limit ?? DEFAULT_OVERVIEW_LIMIT
  const offset = options.offset ?? 0
  const opened = openReadonly(options.dataDir)
  if (opened === undefined) {
    const windowLabel = days === 0 ? '全部历史' : `近 ${days} 天`
    return [
      'Magic Code 历史会话概览',
      `数据目录：${options.dataDir}`,
      `时间窗：${windowLabel}`,
      '工作区：全部工作区（默认中立，含已归档）',
      '',
      '暂无历史会话记录（尚未发现 records.db）。',
    ].join('\n')
  }

  const { db } = opened
  try {
    const sessions = db.query<SessionRow, []>(
      `SELECT s.id, s.at, s.title, s.workspace, COALESCE(root.archived, s.archived) AS archived, s.model, s.model_provider, s.kind
         FROM ${SESSIONS_TABLE} s
         LEFT JOIN ${COLLAB_MEMBERS_TABLE} member ON member.session_id = s.id
         LEFT JOIN ${SESSIONS_TABLE} root ON root.id = member.collab_id`,
    ).all()
    const { workerBySession, workersByCollab } = queryCollabMaps(db)
    const filterWs = options.workspace !== undefined ? normalizeWorkspacePath(options.workspace) : undefined
    const cutoffAt = days === 0 ? undefined : options.now - days * DAY_MS

    const metaCollabIds = new Set<string>()
    const sessionDataCache = new Map<string, {
      readonly session: SessionRow
      readonly filter: SessionFilterState
      readonly events: readonly EventRow[]
    }>()

    for (const session of sessions) {
      const data = querySessionData(db, session.id)
      const filter = computeSessionFilter(data.entries, data.turns)
      sessionDataCache.set(session.id, { session, filter, events: data.events })
      if (filter.isMeta) {
        metaCollabIds.add(session.id)
      }
    }

    type OverviewItem = {
      readonly id: string
      readonly title: string
      readonly workspace: readonly string[]
      readonly archived: boolean
      readonly lastAt: number
      readonly activeMs: number
      readonly models: Set<string>
      readonly turnCount: number
      readonly abortedTurns: number
      readonly failedTurns: number
      readonly realUserCount: number
      readonly toolCalls: number
      readonly toolFails: number
      readonly compactions: number
      readonly modelErrors: number
      readonly usage: UsageTotals
      readonly workers: readonly CollabMemberRow[]
      readonly firstUserPreview: string
    }

    const matched: OverviewItem[] = []
    for (const session of sessions) {
      const workerRow = workerBySession.get(session.id)
      if (workerRow !== undefined || session.kind === 'worker') continue
      const cached = sessionDataCache.get(session.id)!
      if (cached.filter.isMeta || metaCollabIds.has(session.id)) continue
      if (cached.filter.realUserEntries.length === 0) continue

      const roots = parseWorkspaceList(session.workspace)
      if (filterWs !== undefined && !workspaceMatches(filterWs, roots)) continue

      const { activeEntries, activeTurns, excludedTurnId, realUserEntries } = cached.filter
      let lastAt = session.at
      if (activeEntries.length > 0) {
        let maxEntryAt = activeEntries[0]!.at
        for (const entry of activeEntries) {
          if (entry.at > maxEntryAt) maxEntryAt = entry.at
        }
        lastAt = maxEntryAt
      }
      if (cutoffAt !== undefined && lastAt < cutoffAt) continue

      const activeEvents = excludedTurnId === null
        ? cached.events
        : cached.events.filter((ev) => ev.turn_id !== excludedTurnId)

      let toolCalls = 0
      let toolFails = 0
      let compactions = 0
      for (const entry of activeEntries) {
        if (entry.kind === 'tool-call') {
          toolCalls += 1
        } else if (entry.kind === 'tool-result') {
          const payload = parseJsonObject(entry.payload)
          if (payload?.['ok'] === false && payload['notExecuted'] !== true) toolFails += 1
        } else if (isCompactionSummaryRow(entry)) {
          compactions += 1
        }
      }

      let modelErrors = 0
      for (const ev of activeEvents) {
        if (ev.kind === 'model.error') modelErrors += 1
      }

      const firstEntry = realUserEntries[0]!
      const firstBody = readEntryDisplayText(options.dataDir, firstEntry)
      const firstTags = compactRefTags(firstEntry.payload)
      const rawPreview = firstBody.error !== undefined ? `(正文不可读)` : singleLine(firstBody.text)
      const combinedPreview = [firstTags, rawPreview].filter((part) => part !== '').join(' ')

      matched.push({
        id: session.id,
        title: session.title !== null && session.title.trim() !== '' ? singleLine(session.title) : '（无标题）',
        workspace: roots,
        archived: session.archived === 1,
        lastAt,
        activeMs: activeDurationMs(activeTurns),
        models: collectModels(session, activeEvents),
        turnCount: activeTurns.length,
        abortedTurns: activeTurns.filter((t) => t.status === 'aborted').length,
        failedTurns: activeTurns.filter((t) => t.status === 'failed').length,
        realUserCount: realUserEntries.length,
        toolCalls,
        toolFails,
        compactions,
        modelErrors,
        usage: collectUsage(activeEvents),
        workers: workersByCollab.get(session.id) ?? [],
        firstUserPreview: truncateChars(combinedPreview, FIRST_USER_PREVIEW_CHARS),
      })
    }

    matched.sort((a, b) => (b.lastAt - a.lastAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    const wsAgg = new Map<string, { sessions: number; turns: number; usage: UsageTotals }>()
    const globalUsage: UsageTotals = {}
    let totalTurns = 0
    for (const item of matched) {
      totalTurns += item.turnCount
      mergeUsage(globalUsage, item.usage)
      const key = formatWorkspaceLabel(item.workspace)
      const bucket = wsAgg.get(key)
      if (bucket !== undefined) {
        bucket.sessions += 1
        bucket.turns += item.turnCount
        mergeUsage(bucket.usage, item.usage)
      } else {
        const usageCopy: UsageTotals = {}
        mergeUsage(usageCopy, item.usage)
        wsAgg.set(key, { sessions: 1, turns: item.turnCount, usage: usageCopy })
      }
    }

    const windowLabel = days === 0 ? '全部历史' : `近 ${days} 天`
    const wsLabel = filterWs === undefined ? '全部工作区（默认中立，含已归档）' : `${filterWs}（含已归档）`
    const headerLines = [
      'Magic Code 历史会话概览',
      `数据目录：${options.dataDir}`,
      `时间窗：${windowLabel}`,
      `工作区：${wsLabel}`,
      `匹配会话：${matched.length} 条 · 总轮次：${totalTurns} · 总用量：${formatUsageSummary(globalUsage)}`,
    ]

    if (matched.length === 0) {
      return [...headerLines, '', '当前筛选范围内没有符合条件的历史会话。'].join('\n')
    }

    const wsLines: string[] = ['', '工作区分布：']
    const sortedWs = [...wsAgg.entries()].sort((a, b) => (b[1].sessions - a[1].sessions) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    for (const [ws, agg] of sortedWs) {
      wsLines.push(`  - ${ws}：${agg.sessions} 条 · ${agg.turns} 轮 · ${formatUsageSummary(agg.usage)}`)
    }

    const headerText = [...headerLines, ...wsLines, '', '会话目录：'].join('\n')
    if (offset >= matched.length) {
      const text = `${headerText}\n（--offset ${offset} 超出匹配总数 ${matched.length}）`
      return sliceToUtf8Bytes(text, INSIGHTS_MAX_BYTES).text
    }

    const baseHead = utf8Bytes(headerText) > INSIGHTS_MAX_BYTES - 512
      ? sliceToUtf8Bytes(headerText, INSIGHTS_MAX_BYTES - 512).text
      : headerText
    const chunks: string[] = [baseHead]
    let usedBytes = utf8Bytes(baseHead)
    const footerReserve = 160
    const pageEnd = Math.min(matched.length, offset + limit)
    let emitted = 0
    let lastIndex = offset - 1

    for (let i = offset; i < pageEnd; i += 1) {
      const item = matched[i]!
      const lines = [
        `[${i + 1}] ${item.id} | ${item.title}${item.archived ? ' [已归档]' : ''}`,
        `    工作区：${formatWorkspaceLabel(item.workspace)} | 最近：${formatTimestamp(item.lastAt)} | 运行：${formatDuration(item.activeMs)} | 模型：${formatModels(item.models)}`,
        `    轮次：${item.turnCount}（打断 ${item.abortedTurns} / 失败 ${item.failedTurns}）| 用户输入：${item.realUserCount} | 工具：${item.toolCalls}（失败 ${item.toolFails}）| 压缩：${item.compactions} | 模型报错：${item.modelErrors}`,
        `    用量：${formatUsageSummary(item.usage)}`,
      ]
      if (item.workers.length > 0) {
        const wDesc = item.workers.map((w) => {
          const parts = [w.role ? `role=${w.role}` : undefined, w.state, w.session_id, w.last_error ? `err=${truncateChars(singleLine(w.last_error), 60)}` : undefined]
            .filter((p): p is string => p !== undefined)
          return `@${w.name}(${parts.join(', ')})`
        }).join(' · ')
        lines.push(`    Swarm Worker：${wDesc}`)
      }
      if (item.firstUserPreview !== '') {
        lines.push(`    首条：${item.firstUserPreview}`)
      }
      const block = `\n${lines.join('\n')}`
      const blockBytes = utf8Bytes(block)
      if (emitted > 0 && usedBytes + blockBytes + footerReserve > INSIGHTS_MAX_BYTES) {
        break
      }
      if (emitted === 0 && usedBytes + blockBytes + footerReserve > INSIGHTS_MAX_BYTES) {
        const fitted = sliceToUtf8Bytes(block, Math.max(0, INSIGHTS_MAX_BYTES - usedBytes - footerReserve)).text
        chunks.push(fitted)
        usedBytes += utf8Bytes(fitted)
        emitted += 1
        lastIndex = i
        break
      }
      chunks.push(block)
      usedBytes += blockBytes
      emitted += 1
      lastIndex = i
    }

    const nextOffset = lastIndex + 1
    if (nextOffset < matched.length) {
      const args = [
        'magic insights overview',
        ...(days !== DEFAULT_OVERVIEW_DAYS ? [`--days ${days}`] : []),
        ...(options.workspace !== undefined ? [`--workspace ${JSON.stringify(options.workspace)}`] : []),
        ...(limit !== DEFAULT_OVERVIEW_LIMIT ? [`--limit ${limit}`] : []),
        `--offset ${nextOffset}`,
      ].join(' ')
      chunks.push(`\n\n[已显示 ${offset + 1}-${nextOffset} / 共 ${matched.length} 条；续读：${args}]`)
    } else {
      chunks.push(`\n\n[已显示 ${offset + 1}-${nextOffset} / 共 ${matched.length} 条]`)
    }
    return chunks.join('')
  } finally {
    db.close()
  }
}

type ToolCallRecord = {
  readonly entry: EntryRow
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown> | undefined
}

type ToolResultRecord = {
  readonly entry: EntryRow
  readonly callId: string | undefined
  readonly ok: boolean
  readonly notExecuted: boolean
}

function pairToolEntries(entries: readonly EntryRow[]): {
  readonly pairs: readonly { readonly call: ToolCallRecord; readonly result?: ToolResultRecord }[]
  readonly orphanResults: readonly ToolResultRecord[]
} {
  const calls: ToolCallRecord[] = []
  const results: ToolResultRecord[] = []
  for (const entry of entries) {
    const payload = parseJsonObject(entry.payload)
    if (entry.kind === 'tool-call') {
      calls.push({
        entry,
        callId: typeof payload?.['id'] === 'string' ? payload['id'] : '',
        name: typeof payload?.['name'] === 'string' ? payload['name'] : '?',
        args: isRecord(payload?.['args']) ? payload['args'] : undefined,
      })
    } else if (entry.kind === 'tool-result') {
      results.push({
        entry,
        callId: typeof payload?.['call'] === 'string' && payload['call'] !== '' ? payload['call'] : undefined,
        ok: payload?.['ok'] === true,
        notExecuted: payload?.['notExecuted'] === true,
      })
    }
  }
  const byCallId = new Map<string, ToolResultRecord>()
  const unkeyed: ToolResultRecord[] = []
  for (const res of results) {
    if (res.callId !== undefined) byCallId.set(res.callId, res)
    else unkeyed.push(res)
  }
  const consumed = new Set<number>()
  const pairs: { readonly call: ToolCallRecord; readonly result?: ToolResultRecord }[] = []
  for (const call of calls) {
    let matched: ToolResultRecord | undefined
    if (call.callId !== '' && byCallId.has(call.callId)) {
      matched = byCallId.get(call.callId)
      byCallId.delete(call.callId)
    } else {
      matched = unkeyed.shift()
    }
    if (matched !== undefined) consumed.add(matched.entry.id)
    pairs.push(matched === undefined ? { call } : { call, result: matched })
  }
  const orphanResults = results.filter((res) => !consumed.has(res.entry.id))
  return { pairs, orphanResults }
}

function formatTraceEntryBlock(
  dataDir: string,
  entry: EntryRow,
  boardMap: ReadonlyMap<string, BoardMessageRow>,
  renderedBoardKeys: Set<string>,
  msgChars: number,
  errChars: number,
  toolLimit?: number,
): string | undefined {
  if (entry.kind === 'continuation') return undefined
  if (isCompactionSummaryRow(entry)) {
    const body = readEntryDisplayText(dataDir, entry)
    const preview = body.error !== undefined ? `（${body.error}）` : truncateHeadTail(singleLine(body.text), Math.min(msgChars, 240), (n) => ` …[省略 ${n} 字]… `)
    return `  [compact #${entry.id}] ${preview}`
  }
  if (entry.kind === 'agent-message') {
    const payload = parseJsonObject(entry.payload)
    const collabId = typeof payload?.['collabId'] === 'string' ? payload['collabId'] : undefined
    const seq = typeof payload?.['seq'] === 'number' ? payload['seq'] : undefined
    const sender = typeof payload?.['sender'] === 'string' ? payload['sender'] : '?'
    if (collabId !== undefined && seq !== undefined) {
      const key = `${collabId}:${seq}`
      if (renderedBoardKeys.has(key)) return undefined
      renderedBoardKeys.add(key)
      const boardMsg = boardMap.get(key)
      if (boardMsg !== undefined) {
        const text = truncateHeadTail(boardMsg.content, Math.min(msgChars, 600), (n) => `\n…[已省略 ${n} 字，原文见 board #${seq}]…\n`)
        return `  [board #${seq} @${boardMsg.sender}] ${text}`
      }
      return `  [board #${seq} @${sender}] （消息正文未找到）`
    }
    return `  [agent-message #${entry.id} @${sender}]`
  }
  if (entry.kind === 'user') {
    const payload = parseJsonObject(entry.payload)
    const isNotice = payload?.['notice'] === true
    const isHandoff = payload?.['handoff'] === true
    const isLocal = payload?.['local'] === true
    const speaker = isNotice ? '系统通知' : isHandoff ? '交接材料' : isLocal ? '本地回显' : '用户'
    const body = readEntryDisplayText(dataDir, entry)
    const tags = compactRefTags(entry.payload)
    const raw = body.error !== undefined ? `（${body.error}）` : body.text
    const rendered = isRealUserEntryRow(entry)
      ? truncateHeadTail(raw, msgChars, (n) => `\n…[已省略 ${n} 字，原文见 --entry ${entry.id}]…\n`)
      : truncateHeadTail(singleLine(raw), Math.min(msgChars, 400), (n) => ` …[已省略 ${n} 字，原文见 --entry ${entry.id}]… `)
    const tagPart = tags === '' ? '' : ` ${tags}`
    return `  ${speaker} [#${entry.id}]${tagPart}：${rendered}`
  }
  if (entry.kind === 'assistant') {
    const body = readEntryDisplayText(dataDir, entry)
    const raw = body.error !== undefined ? `（${body.error}）` : body.text
    if (raw.trim() === '') return undefined
    const rendered = truncateHeadTail(raw, msgChars, (n) => `\n…[已省略 ${n} 字，原文见 --entry ${entry.id}]…\n`)
    return `  助手 [#${entry.id}]：${rendered}`
  }
  void toolLimit
  void errChars
  return undefined
}

function formatToolLines(
  dataDir: string,
  entries: readonly EntryRow[],
  errChars: number,
  maxLines?: number,
): readonly string[] {
  const { pairs, orphanResults } = pairToolEntries(entries)
  const allLines: string[] = []
  for (const { call, result } of pairs) {
    const summary = summarizeToolArgs(call.name, call.args)
    const prefix = `    · ${call.name}${summary === '' ? '' : ` ${summary}`}`
    if (result === undefined) {
      allLines.push(`${prefix} [无结果]`)
    } else if (result.notExecuted) {
      allLines.push(`${prefix} [未执行 #${result.entry.id}]`)
    } else if (result.ok) {
      allLines.push(`${prefix} ✓`)
    } else {
      const body = readEntryDisplayText(dataDir, result.entry)
      const errRaw = body.error !== undefined ? body.error : singleLine(body.text)
      const errText = errRaw === '' ? '' : ` ${truncateHeadTail(errRaw, errChars, (n) => ` …[省略 ${n} 字，见 --entry ${result.entry.id}]… `)}`
      allLines.push(`${prefix} ✗ [#${result.entry.id}]${errText}`)
    }
  }
  for (const res of orphanResults) {
    if (res.notExecuted) allLines.push(`    · 工具结果 [未执行 #${res.entry.id}]`)
    else if (res.ok) allLines.push(`    · 工具结果 [#${res.entry.id}] ✓`)
    else {
      const body = readEntryDisplayText(dataDir, res.entry)
      const errRaw = body.error !== undefined ? body.error : singleLine(body.text)
      allLines.push(`    · 工具结果 [#${res.entry.id}] ✗ ${truncateHeadTail(errRaw, errChars, (n) => ` …[省略 ${n} 字，见 --entry ${res.entry.id}]… `)}`)
    }
  }
  if (maxLines !== undefined && allLines.length > maxLines) {
    const headCount = Math.max(1, Math.floor(maxLines / 2))
    const tailCount = Math.max(0, maxLines - headCount)
    const omitted = allLines.length - headCount - tailCount
    return [
      ...allLines.slice(0, headCount),
      `    …[已折叠 ${omitted} 条工具调用，可用 --entry 回查]…`,
      ...(tailCount > 0 ? allLines.slice(allLines.length - tailCount) : []),
    ]
  }
  return allLines
}

function formatTurnBlock(
  dataDir: string,
  turn: TurnRow,
  entries: readonly EntryRow[],
  events: readonly EventRow[],
  boardMap: ReadonlyMap<string, BoardMessageRow>,
  renderedBoardKeys: Set<string>,
  msgChars: number,
  errChars: number,
  maxToolLines?: number,
): string {
  const duration = turn.ended_at !== null ? formatDuration(turn.ended_at - turn.started_at) : '进行中'
  const statusTag = turn.status === 'aborted'
    ? ' [aborted]'
    : turn.status === 'failed'
      ? ' [turn-failed]'
      : turn.status === 'running'
        ? ' [running]'
        : ''
  const lines: string[] = [`--- Turn ${turn.seq} (${formatTimestamp(turn.started_at)} · ${duration})${statusTag} ---`]

  const toolBuffer: EntryRow[] = []
  const flushTools = (): void => {
    if (toolBuffer.length === 0) return
    lines.push(...formatToolLines(dataDir, toolBuffer, errChars, maxToolLines))
    toolBuffer.length = 0
  }

  for (const entry of entries) {
    if (entry.kind === 'tool-call' || entry.kind === 'tool-result') {
      toolBuffer.push(entry)
      continue
    }
    flushTools()
    const formatted = formatTraceEntryBlock(dataDir, entry, boardMap, renderedBoardKeys, msgChars, errChars, maxToolLines)
    if (formatted !== undefined) lines.push(formatted)
  }
  flushTools()

  for (const ev of events) {
    const data = parseJsonObject(ev.data)
    if (ev.kind === 'model.error') {
      const tier = typeof data?.['tier'] === 'string' ? data['tier'] : 'unknown'
      const msg = typeof data?.['message'] === 'string' ? singleLine(data['message']) : ''
      const who = [data?.['provider'], data?.['model']].filter((v): v is string => typeof v === 'string' && v !== '').join('/')
      const whoPart = who === '' ? '' : ` ${who}`
      lines.push(`  [model.error:${tier}${whoPart}] ${truncateHeadTail(msg, errChars, (n) => ` …[省略 ${n} 字]… `)}`)
    } else if (ev.kind === 'tool.decision' && data?.['decider'] === 'kernel' && data?.['decision'] === 'reject') {
      const callRef = data['call'] !== undefined ? ` call=#${String(data['call'])}` : ''
      lines.push(`  [kernel-reject${callRef}]`)
    }
  }

  return lines.join('\n')
}

/** 单会话轮次因果脉络（去执行泡沫，保留完整意图与动作链）。 */
export function runInsightsTrace(options: InsightsTraceOptions): string {
  const opened = openReadonly(options.dataDir)
  if (opened === undefined) {
    throw new Error(`未找到记录库：${join(options.dataDir, DATABASE_FILE)}`)
  }
  const { db } = opened
  try {
    const session = db.query<SessionRow, [string]>(
      `SELECT s.id, s.at, s.title, s.workspace, COALESCE(root.archived, s.archived) AS archived, s.model, s.model_provider
         FROM ${SESSIONS_TABLE} s
         LEFT JOIN ${COLLAB_MEMBERS_TABLE} member ON member.session_id = s.id
         LEFT JOIN ${SESSIONS_TABLE} root ON root.id = member.collab_id
        WHERE s.id = ?`,
    ).get(options.session)
    if (session === null) {
      throw new Error(`未找到会话：${options.session}`)
    }

    const { workerBySession, workersByCollab } = queryCollabMaps(db)
    const workerRow = workerBySession.get(session.id)
    const workers = workersByCollab.get(session.id) ?? []
    const collabId = workerRow?.collab_id ?? (workers.length > 0 ? session.id : undefined)

    const boardMap = new Map<string, BoardMessageRow>()
    let boardRows: BoardMessageRow[] = []
    if (collabId !== undefined) {
      boardRows = db.query<BoardMessageRow, [string]>(
        `SELECT collab_id, seq, sender, content, created_at
           FROM ${BOARD_MESSAGES_TABLE}
          WHERE collab_id = ?
          ORDER BY seq ASC`,
      ).all(collabId)
      for (const row of boardRows) {
        boardMap.set(`${row.collab_id}:${row.seq}`, row)
      }
    }

    const data = querySessionData(db, session.id)
    const filter = computeSessionFilter(data.entries, data.turns)
    const { activeEntries, activeTurns, excludedTurnId } = filter
    const activeEvents = excludedTurnId === null
      ? data.events
      : data.events.filter((ev) => ev.turn_id !== excludedTurnId)

    const roots = parseWorkspaceList(session.workspace)
    let lastAt = session.at
    for (const entry of activeEntries) {
      if (entry.at > lastAt) lastAt = entry.at
    }
    const headerLines = [
      `会话追踪：${session.id} | ${session.title !== null && session.title.trim() !== '' ? singleLine(session.title) : '（无标题）'}${session.archived === 1 ? ' [已归档]' : ''}`,
      `工作区：${formatWorkspaceLabel(roots)}`,
      `时间：${formatTimestamp(session.at)} -> ${formatTimestamp(lastAt)} | 运行：${formatDuration(activeDurationMs(activeTurns))} | 轮次：${activeTurns.length}`,
      `模型：${formatModels(collectModels(session, activeEvents))} | 用量：${formatUsageSummary(collectUsage(activeEvents))}`,
    ]
    if (workerRow !== undefined) {
      headerLines.push(`身份：Swarm Worker @${workerRow.name}（所属主会话：${workerRow.collab_id}${workerRow.role ? ` · role=${workerRow.role}` : ''} · state=${workerRow.state}${workerRow.readonly === 1 ? ' · readonly' : ''}）`)
    }
    if (workers.length > 0) {
      headerLines.push('Swarm Worker：')
      for (const w of workers) {
        const err = w.last_error ? ` · last_error=${truncateChars(singleLine(w.last_error), 100)}` : ''
        headerLines.push(`  - @${w.name} (${w.session_id}${w.role ? ` · role=${w.role}` : ''} · ${w.state}${w.readonly === 1 ? ' · readonly' : ''}${err})`)
      }
    }
    if (filter.isMeta) {
      headerLines.push('提示：该会话是 /insights 元分析会话。')
    }

    const turnById = new Map<number, TurnRow>()
    for (const turn of activeTurns) turnById.set(turn.id, turn)

    const entriesByTurn = new Map<number, EntryRow[]>()
    for (const entry of activeEntries) {
      if (entry.turn_id !== null && turnById.has(entry.turn_id)) {
        const bucket = entriesByTurn.get(entry.turn_id)
        if (bucket !== undefined) bucket.push(entry)
        else entriesByTurn.set(entry.turn_id, [entry])
      }
    }

    const eventsByTurn = new Map<number, EventRow[]>()
    for (const ev of activeEvents) {
      if (ev.turn_id !== null && turnById.has(ev.turn_id)) {
        const bucket = eventsByTurn.get(ev.turn_id)
        if (bucket !== undefined) bucket.push(ev)
        else eventsByTurn.set(ev.turn_id, [ev])
      }
    }

    // 计算 --after-turn 游标对应的最大 entry.id，以便 turn_id IS NULL 条目按原序精准接续。
    const afterTurn = options.afterTurn
    let cursorMaxEntryId = 0
    if (afterTurn !== undefined) {
      for (const turn of activeTurns) {
        if (turn.seq > afterTurn) continue
        const list = entriesByTurn.get(turn.id) ?? []
        for (const entry of list) {
          if (entry.id > cursorMaxEntryId) cursorMaxEntryId = entry.id
        }
      }
    }

    // 将轮次与 turn_id IS NULL 的独立条目按 entries.id 统一排布。
    type TimelineUnit =
      | { readonly kind: 'turn'; readonly sortId: number; readonly turn: TurnRow }
      | { readonly kind: 'standalone'; readonly sortId: number; readonly entry: EntryRow }

    const units: TimelineUnit[] = []
    for (const turn of activeTurns) {
      if (afterTurn !== undefined && turn.seq <= afterTurn) continue
      const list = entriesByTurn.get(turn.id) ?? []
      const firstId = list.length > 0 ? list[0]!.id : Number.MAX_SAFE_INTEGER
      units.push({ kind: 'turn', sortId: firstId, turn })
    }
    for (const entry of activeEntries) {
      if (entry.turn_id !== null && turnById.has(entry.turn_id)) continue
      if (afterTurn !== undefined && entry.id <= cursorMaxEntryId) continue
      units.push({ kind: 'standalone', sortId: entry.id, entry })
    }
    units.sort((a, b) => {
      if (a.sortId !== b.sortId) return a.sortId - b.sortId
      if (a.kind === 'turn' && b.kind === 'turn') return a.turn.seq - b.turn.seq
      return 0
    })

    const headerText = headerLines.join('\n')
    const baseHeader = utf8Bytes(headerText) > INSIGHTS_MAX_BYTES - 1024
      ? sliceToUtf8Bytes(headerText, INSIGHTS_MAX_BYTES - 1024).text
      : headerText
    const chunks: string[] = [baseHeader]
    let usedBytes = utf8Bytes(baseHeader)
    const footerReserve = 180
    const renderedBoardKeys = new Set<string>()

    let emittedTurns = 0
    let lastEmittedTurnSeq: number | undefined = afterTurn
    let truncatedAtUnit = false

    for (let i = 0; i < units.length; i += 1) {
      const unit = units[i]!
      if (unit.kind === 'standalone') {
        const line = formatTraceEntryBlock(
          options.dataDir,
          unit.entry,
          boardMap,
          renderedBoardKeys,
          DEFAULT_TRACE_MSG_CHARS,
          DEFAULT_TRACE_ERR_CHARS,
        )
        if (line === undefined) continue
        const block = `\n${line}`
        const blockBytes = utf8Bytes(block)
        if (emittedTurns > 0 && usedBytes + blockBytes + footerReserve > INSIGHTS_MAX_BYTES) {
          truncatedAtUnit = true
          break
        }
        chunks.push(block)
        usedBytes += blockBytes
        continue
      }

      const turn = unit.turn
      const turnEntries = entriesByTurn.get(turn.id) ?? []
      const turnEvents = eventsByTurn.get(turn.id) ?? []
      const snapshotKeys = new Set(renderedBoardKeys)
      let rendered = formatTurnBlock(
        options.dataDir,
        turn,
        turnEntries,
        turnEvents,
        boardMap,
        snapshotKeys,
        DEFAULT_TRACE_MSG_CHARS,
        DEFAULT_TRACE_ERR_CHARS,
      )
      let block = `\n\n${rendered}`
      let blockBytes = utf8Bytes(block)

      if (usedBytes + blockBytes + footerReserve > INSIGHTS_MAX_BYTES) {
        if (emittedTurns > 0) {
          truncatedAtUnit = true
          break
        }
        // 极端单轮自身超预算：逐级收紧单轮字段长度，保证至少输出该轮并推进游标，绝不死循环。
        const schedules: readonly { readonly msg: number; readonly err: number; readonly tools: number }[] = [
          { msg: 1500, err: 240, tools: 40 },
          { msg: 600, err: 140, tools: 16 },
          { msg: 200, err: 80, tools: 8 },
        ]
        for (const sch of schedules) {
          const retryKeys = new Set(renderedBoardKeys)
          rendered = formatTurnBlock(
            options.dataDir,
            turn,
            turnEntries,
            turnEvents,
            boardMap,
            retryKeys,
            sch.msg,
            sch.err,
            sch.tools,
          )
          block = `\n\n${rendered}`
          blockBytes = utf8Bytes(block)
          if (usedBytes + blockBytes + footerReserve <= INSIGHTS_MAX_BYTES) {
            snapshotKeys.clear()
            for (const key of retryKeys) snapshotKeys.add(key)
            break
          }
        }
        if (usedBytes + blockBytes + footerReserve > INSIGHTS_MAX_BYTES) {
          const avail = Math.max(0, INSIGHTS_MAX_BYTES - usedBytes - footerReserve)
          const note = `\n…[单轮超 48 KiB 预算已截断，关键内容请用 --entry 回查]`
          const fitted = sliceToUtf8Bytes(block, Math.max(0, avail - utf8Bytes(note))).text
          block = `${fitted}${note}`
          blockBytes = utf8Bytes(block)
        }
        for (const key of snapshotKeys) renderedBoardKeys.add(key)
        chunks.push(block)
        usedBytes += blockBytes
        emittedTurns += 1
        lastEmittedTurnSeq = turn.seq
        if (i + 1 < units.length) truncatedAtUnit = true
        break
      }

      for (const key of snapshotKeys) renderedBoardKeys.add(key)
      chunks.push(block)
      usedBytes += blockBytes
      emittedTurns += 1
      lastEmittedTurnSeq = turn.seq
    }

    if (!truncatedAtUnit && boardRows.length > 0 && afterTurn === undefined) {
      const unrendered = boardRows.filter((row) => !renderedBoardKeys.has(`${row.collab_id}:${row.seq}`))
      if (unrendered.length > 0) {
        const boardLines: string[] = ['\n\n--- 协作板未内联消息 ---']
        for (const row of unrendered) {
          const candidate = `  [board #${row.seq} @${row.sender}] ${truncateHeadTail(row.content, 400, (n) => ` …[省略 ${n} 字]… `)}`
          const candidateBytes = utf8Bytes(`\n${candidate}`)
          if (usedBytes + candidateBytes + footerReserve > INSIGHTS_MAX_BYTES) {
            boardLines.push(`  …[其余 ${unrendered.length - (boardLines.length - 1)} 条协作消息因字节预算已省略]…`)
            break
          }
          boardLines.push(candidate)
          usedBytes += candidateBytes
        }
        chunks.push(boardLines.join('\n'))
      }
    }

    if (units.length === 0) {
      chunks.push(afterTurn !== undefined ? `\n\n（--after-turn ${afterTurn} 之后无更多轮次）` : '\n\n（无可见轮次记录）')
    } else if (truncatedAtUnit && lastEmittedTurnSeq !== undefined) {
      chunks.push(`\n\n[已触及 48 KiB 输出上限；续读：magic insights trace --session ${JSON.stringify(session.id)} --after-turn ${lastEmittedTurnSeq}]`)
    }

    return chunks.join('')
  } finally {
    db.close()
  }
}

/** 微观原文核查：按条目号安全分页读取原始正文或解码后的 blob（含 `payload.output.blob`）。 */
export function runInsightsEntry(options: InsightsEntryOptions): string {
  const offset = options.offset ?? 0
  const opened = openReadonly(options.dataDir)
  if (opened === undefined) {
    throw new Error(`未找到记录库：${join(options.dataDir, DATABASE_FILE)}`)
  }
  const { db } = opened
  try {
    const row = db.query<EntryRow, [string, number]>(
      `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
         FROM ${ENTRIES_TABLE}
        WHERE session = ? AND id = ?`,
    ).get(options.session, options.entryId)
    if (row === null) {
      throw new Error(`会话 ${options.session} 中未找到条目 #${options.entryId}`)
    }

    let turnSeq: number | undefined
    if (row.turn_id !== null) {
      const turnRow = db.query<{ seq: number }, [string, number]>(
        `SELECT seq FROM ${TURNS_TABLE} WHERE session = ? AND id = ?`,
      ).get(options.session, row.turn_id)
      if (turnRow !== null) turnSeq = turnRow.seq
    }

    const payload = parseJsonObject(row.payload)
    const metaParts = [
      `条目 #${row.id}`,
      `会话=${row.session}`,
      `kind=${row.kind}`,
      ...(turnSeq !== undefined ? [`turn=${turnSeq}`] : []),
      `at=${formatTimestamp(row.at)}`,
    ]
    if (row.kind === 'tool-call') {
      if (typeof payload?.['name'] === 'string') metaParts.push(`tool=${payload['name']}`)
    } else if (row.kind === 'tool-result') {
      if (typeof payload?.['ok'] === 'boolean') metaParts.push(`ok=${String(payload['ok'])}`)
      if (payload?.['notExecuted'] === true) metaParts.push('notExecuted=true')
    }

    const full = readFullEntryText(options.dataDir, row)
    let text = full.text
    if (row.kind === 'tool-call' && text === '' && payload !== undefined) {
      text = JSON.stringify(payload['args'] ?? payload, null, 2)
    }
    const imageNotes = row.kind === 'user' ? imageAttachmentNotes(row.payload) : []
    const totalChars = text.length
    metaParts.push(`来源=${full.sourceLabel}`, `总字符=${totalChars}`)
    if (full.blobTruncatedBytes > 0) metaParts.push(`blob已截断=${full.blobTruncatedBytes}字节`)

    const headerLines = [metaParts.join(' | ')]
    if (imageNotes.length > 0) headerLines.push(...imageNotes)
    const header = `${headerLines.join('\n')}\n---\n`
    const footerReserve = 160
    const availBytes = Math.max(0, INSIGHTS_MAX_BYTES - utf8Bytes(header) - footerReserve)

    if (offset >= totalChars) {
      return `${header}${totalChars === 0 ? '（空正文）' : `（--offset ${offset} 已到末尾，总字符 ${totalChars}）`}`
    }

    const start = clampCharBoundary(text, offset, 'down')
    const rawEnd = clampCharBoundary(text, Math.min(totalChars, start + DEFAULT_ENTRY_CHUNK_CHARS), 'down')
    const sliced = sliceToUtf8Bytes(text.slice(start, rawEnd), availBytes)
    const nextOffset = start + sliced.endIndex
    const footer = nextOffset < totalChars
      ? `\n---\n[已显示 ${start}-${nextOffset} / 共 ${totalChars} 字符；续读：magic insights entry --session ${JSON.stringify(options.session)} --entry ${options.entryId} --offset ${nextOffset}]`
      : `\n---\n[已显示 ${start}-${nextOffset} / 共 ${totalChars} 字符]`
    return `${header}${sliced.text}${footer}`
  } finally {
    db.close()
  }
}
