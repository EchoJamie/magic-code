import type { BoardMessage, CollaborationView, Entry, RunSnapshot, SnapshotTool } from '@magic/protocol'
import type { TurnTimingEvent } from '@magic/protocol'
import { foldRound, type RoundTiming } from '../boards/conversation/round.ts'
import { messageRows } from '../boards/conversation/work-graph.ts'
import {
  addToolOutput,
  appendRow,
  appendText,
  argsJson,
  closeThinking,
  contentTextOf,
  findToolIndex,
  imagesOf,
  indexOfCall,
  noticeOf,
  patchTool,
  quietRowHidden,
  quietTool,
  reduceToolCall,
  replaceLast,
  textOfLines,
  usedSkillsOf,
} from './row-helpers.ts'
import { dirLabelOf, pageHeaderOf, patchStatus, settle } from './status-helpers.ts'
import type { LogRow, ShellView } from './types.ts'
import { HINT_IDLE, HINT_WORKING } from './types.ts'

/** 接回快照使用的非事件占位源 id（与正整数记录 id 空间隔离）。 */
const RESUME_SOURCE = 0
const RECENT_GROUPS = 5

export function rebuild(
  view: ShellView,
  entries: readonly Entry[],
  options: { readonly collapseTools?: boolean; readonly timing?: readonly TurnTimingEvent[]; readonly messages?: readonly BoardMessage[] } = {},
): ShellView {
  const projected = view

  let round: RoundTiming | null = null
  const rounds: RoundTiming[] = []
  for (const event of options.timing ?? []) {
    const next = foldRound(round, event)
    if (next !== null && next !== round && next.end !== null) rounds.push(next)
    round = next
  }
  // 读历史期间新到的事实不能被较旧的读面水位覆盖。
  if (view.round !== null && (round === null || view.round.lastId > round.lastId)) round = view.round
  for (const row of [...view.settled, ...view.rows]) {
    if (row.kind === 'round' && !rounds.some((one) => one.key === row.key)) rounds.push(row.timing)
  }
  let workspace = view.workspace
  const root = view.catalog.find((one) => one.id === view.sessionId)?.workspace?.[0]
  for (const entry of entries) {
    if (entry.kind !== 'tool-result') continue
    const cwd = (entry.payload as { readonly cwd?: unknown } | undefined)?.cwd
    if (typeof cwd === 'string' && cwd !== '') workspace = dirLabelOf(cwd, root)
  }
  return {
    ...view,
    ...(options.messages === undefined ? {} : { messages: options.messages }),
    workspace,
    settled: [
      ...pageHeaderOf(view),
      ...rebuildRows(entries, options.collapseTools, rounds, options.messages ?? view.messages, view.collaboration),
    ],
    round,
    rows: [],
    unresolvedUserMessages: [],
    plan: projected.plan,
  }
}

/** 条目 → 记录行（配对工具调用与结果，并按窗口收拢早期连续工具段）。 */
function rebuildRows(
  entries: readonly Entry[],
  collapseTools = true,
  rounds: readonly RoundTiming[] = [],
  messages?: readonly BoardMessage[],
  snapshot?: CollaborationView,
): readonly LogRow[] {
  const rows: LogRow[] = []
  let pendingAt = -1

  const timeline = [...entries, ...rounds.map((timing) => ({ kind: 'round' as const, id: timing.lastId, timing }))].sort(
    (a, b) => a.id - b.id,
  )
  for (const entry of timeline) {
    if (entry.kind === 'round') {
      rows.push({ kind: 'round', key: entry.timing.key, timing: entry.timing })
      pendingAt = -1
      continue
    }
    if (entry.kind === 'agent-message') {
      const payload = entry.payload as { readonly collabId?: string; readonly seq?: number; readonly sender?: string; readonly messageId?: number } | undefined
      if (payload?.seq !== undefined) {
        const fromBoard = messages?.find((one) => one.seq === payload.seq)
        const msg: BoardMessage = fromBoard ?? {
          collabId: payload.collabId ?? snapshot?.collabId ?? '',
          seq: payload.seq,
          sender: payload.sender ?? 'member',
          content: contentTextOf(entry),
          mentions: [],
          createdAt: entry.at,
        }
        const body = messageRows(snapshot, [msg])[0]
        if (body !== undefined) rows.push({ kind: 'output', key: body.key, lines: body.lines })
      } else if (payload?.messageId !== undefined) {
        rows.push({ kind: 'receipt', key: `am:${payload.messageId ?? entry.id}`, text: `（历史协作消息 #${payload.messageId}）` })
      }
      pendingAt = -1
      continue
    }
    if (entry.kind === 'tool-call') {
      const payload = entry.payload as { readonly name?: string; readonly args?: unknown } | undefined
      rows.push({
        kind: 'tool',
        key: `rb:c:${entry.id}`,
        call: entry.id,
        name: payload?.name ?? '工具',
        argsText: payload?.args === undefined ? '' : argsJson(payload.args as Readonly<Record<string, unknown>>),
        args: (payload?.args as Readonly<Record<string, unknown>> | undefined) ?? null,
        state: 'running',
        elapsedMs: null,
        startedAt: null,
        output: [],
        ...(payload?.name !== undefined && quietTool(payload.name) ? { quiet: true as const } : {}),
      })
      pendingAt = rows.length - 1
      continue
    }

    if (entry.kind === 'tool-result') {
      const row = pendingAt === -1 ? undefined : rows[pendingAt]
      if (row !== undefined && row.kind === 'tool') {
        const payload = entry.payload as { readonly ok?: boolean; readonly notExecuted?: true } | undefined
        const ok = payload?.ok !== false
        const bulk = 'blob' in entry.content
        const text = bulk ? '' : contentTextOf(entry)
        rows[pendingAt] = {
          ...row,
          state: payload?.notExecuted === true ? 'unexecuted' : ok ? 'ok' : 'failed',
          output: bulk ? [] : textOfLines(text),
          ...(bulk ? { bulk: true as const } : {}),
        }
      }
      pendingAt = -1
      continue
    }

    pendingAt = -1
    const text = contentTextOf(entry)

    if (entry.kind === 'user' && noticeOf(entry.payload)) {
      rows.push({ kind: 'receipt', key: `rb:x:${entry.id}`, text })
    } else if (entry.kind === 'user') {
      const skills = usedSkillsOf(entry.payload)
      const images = imagesOf(entry.payload)
      rows.push({
        kind: 'user',
        key: `rb:u:${entry.id}`,
        entry: entry.id,
        text,
        echoed: false,
        ...(images.length === 0 ? {} : { images }),
        ...(skills.length === 0 ? {} : { skills }),
      })
    } else if (entry.kind === 'assistant') {
      rows.push({ kind: 'assistant', key: `rb:a:${entry.id}`, text, entry: entry.id })
    } else {
      rows.push({ kind: 'receipt', key: `rb:s:${entry.id}`, text: `（摘要）${text}` })
    }
  }

  return collapseTools ? collapseToolGroups(rows) : rows
}

/** 执行连接已核销：撤去在飞提示，保留记录和未发送草稿。 */
export function finishExecution(view: ShellView): ShellView {
  const rows = view.rows.map((row): LogRow => {
    if (row.kind !== 'tool' || row.state !== 'running') return row
    return { ...row, state: 'failed', output: [...row.output, '执行中断，外部效果待确认'] }
  })
  return patchStatus(settle({ ...view, rows }), { state: 'idle', amount: null, hint: HINT_IDLE })
}

export function applyResume(view: ShellView, snapshot: RunSnapshot): ShellView {
  let next = view

  if (snapshot.thinking !== undefined) {
    next = closeThinking(
      appendText(
        next,
        RESUME_SOURCE,
        'thinking',
        snapshot.thinkingTruncated === true ? `（接回只带了末尾）\n${snapshot.thinking}` : snapshot.thinking,
        null,
      ),
    )
  }
  if (snapshot.text !== undefined) {
    next = appendText(
      next,
      RESUME_SOURCE,
      'assistant',
      snapshot.textTruncated === true ? `（这一段太长，接回只带了末尾）\n${snapshot.text}` : snapshot.text,
      null,
    )
  }

  for (const tool of snapshot.tools) {
    next = adoptTool(next, tool)
    for (const line of tool.output) next = addToolOutput(next, tool.call, `${line}\n`)
  }

  if (snapshot.turnOpen) {
    next = patchStatus(next, { state: 'working', amount: null, hint: HINT_WORKING })
  }
  if (snapshot.model !== undefined) {
    next = patchStatus(next, { model: snapshot.model, window: snapshot.window ?? null })
  }

  return next
}

/** 把重建或接回窗口期间已经落到 `rows` 的实时增量按到达序合回视图。 */
export function mergeLiveRows(view: ShellView, liveRows: readonly LogRow[]): ShellView {
  if (liveRows.length === 0) return view
  let next = view
  for (const row of liveRows) {
    if (row.kind === 'assistant') {
      const last = next.rows[next.rows.length - 1]
      if (last?.kind === 'assistant' && last.entry === undefined) {
        const text = row.text !== '' && last.text.endsWith(row.text) ? last.text : `${last.text}${row.text}`
        next = replaceLast(next, {
          ...last,
          text,
          ...(row.entry === undefined ? {} : { entry: row.entry }),
        })
      } else {
        next = appendRow(next, row)
      }
      continue
    }
    if (row.kind === 'thinking') {
      const last = next.rows[next.rows.length - 1]
      if (last?.kind === 'thinking') {
        const text = row.text !== '' && last.text.endsWith(row.text) ? last.text : `${last.text}${row.text}`
        next = replaceLast(next, {
          ...last,
          text,
          startedAt: last.startedAt ?? row.startedAt,
          lastAt: row.lastAt ?? last.lastAt,
          flowing: row.flowing,
        })
      } else {
        next = appendRow(next, row)
      }
      continue
    }
    if (row.kind === 'tool') {
      const existing = next.rows.findIndex(
        (one) =>
          one.kind === 'tool' &&
          ((row.call !== null && one.call === row.call) ||
            (one.name === row.name && one.argsText === row.argsText && one.state === 'running')),
      )
      if (existing !== -1) {
        next = patchTool(next, existing, () => row)
      } else {
        next = appendRow(next, row)
      }
      continue
    }
    const duplicated =
      next.rows.some((one) => one.key === row.key) ||
      next.settled.some((one) => one.key === row.key) ||
      (row.kind === 'user' &&
        row.entry !== undefined &&
        [...next.settled, ...next.rows].some((one) => one.kind === 'user' && one.entry === row.entry))
    if (!duplicated) next = appendRow(next, row)
  }
  return next
}

function adoptTool(view: ShellView, tool: SnapshotTool): ShellView {
  const known = indexOfCall(view, tool.call)
  if (known !== -1) return patchTool(view, known, (row) => ({ ...row, state: 'running' }))

  const argsText = argsJson(tool.args)
  const pending = findToolIndex(
    view,
    (row) => row.call !== null && row.state === 'running' && row.name === tool.name && row.argsText === argsText,
  )
  if (pending !== -1) {
    return patchTool(view, pending, (row) => ({ ...row, call: tool.call, startedAt: tool.at }))
  }

  return reduceToolCall(view, tool.call, { name: tool.name, args: tool.args }, tool.at)
}

function collapseToolGroups(rows: readonly LogRow[]): readonly LogRow[] {
  const segments = toolSegments(rows)
  if (segments.length === 0) return rows

  const recent = new Set(segments.slice(-RECENT_GROUPS).map((segment) => segment.start))

  const visibleNames = (segment: { readonly start: number; readonly end: number }): readonly string[] =>
    rows
      .slice(segment.start, segment.end + 1)
      .filter((row): row is Extract<LogRow, { kind: 'tool' }> => row.kind === 'tool' && !quietRowHidden(row))
      .map((row) => row.name)

  const summaryAt = new Map<number, readonly string[]>()
  const dropped = new Set<number>()

  for (const segment of segments) {
    if (recent.has(segment.start)) continue
    if (segment.end === segment.start) continue

    const names = visibleNames(segment)
    if (names.length <= 1) continue

    summaryAt.set(segment.start, names)
    for (let index = segment.start + 1; index <= segment.end; index += 1) dropped.add(index)
  }

  const out: LogRow[] = []
  rows.forEach((row, index) => {
    const names = summaryAt.get(index)
    if (names !== undefined) {
      out.push({ kind: 'toolgroup', key: `rb:g:${index}`, names })
      return
    }
    if (!dropped.has(index)) out.push(row)
  })

  return out
}

function toolSegments(rows: readonly LogRow[]): readonly { readonly start: number; readonly end: number }[] {
  const segments: { start: number; end: number }[] = []

  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.kind !== 'tool') continue
    let end = index
    while (rows[end + 1]?.kind === 'tool') end += 1
    segments.push({ start: index, end })
    index = end
  }

  return segments
}
