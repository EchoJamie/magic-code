import type {
  Entry,
  EventDataOf,
  InputRef,
  InputRefEntry,
  KernelEvent,
  ModelErrorTier,
  PendingInputView,
  RecordId,
  UsedSkill,
  UsedSkillEntry,
} from '@magic/protocol'
import { mcpToolLabel, parseMcpToolName } from '@magic/protocol'
import type { DraftRef } from '../components/inline.ts'
import type { LogRow, QueuedInputView, ShellView, UserImage } from './types.ts'

const PLAN_TOOLS: ReadonlySet<string> = new Set(['plan', 'history_read'])

export function toolNameOf(name: string): string {
  const external = parseMcpToolName(name)
  // 'consult_arcane' 仅保留用于 v11 之前历史转录回放时的显示名映射；该工具已退役。
  return external === undefined ? (name === 'consult_arcane' ? '咨询 Arcane' : name) : mcpToolLabel(external)
}

/** 这个工具名是不是那三个辅助工具之一（参数由调用方给注册名，不是给显示名）。 */
export function quietTool(name: string): boolean {
  return PLAN_TOOLS.has(name)
}

/** 这一行默认画不画——渲染与历史重建共用同一判据。 */
export function quietRowHidden(row: LogRow): boolean {
  if (row.kind !== 'tool' || row.quiet !== true) return false
  return row.state !== 'failed' && row.state !== 'rejected' && row.state !== 'unexecuted'
}

/** 有没有工具正在跑（用于心跳与输入态切换）。 */
export function hasRunningTool(view: ShellView): boolean {
  return view.rows.some((row) => row.kind === 'tool' && row.state === 'running')
}

/** 是不是会话内容行（区别于不入库的屏上痕迹）。 */
export function isSessionRow(row: LogRow): boolean {
  return row.kind === 'user' || row.kind === 'assistant' || row.kind === 'thinking' || row.kind === 'tool'
}

export function clearFlash(view: ShellView): ShellView {
  return view.flash === null ? view : { ...view, flash: null }
}

export function appendRow(view: ShellView, row: LogRow): ShellView {
  return { ...view, rows: [...view.rows, row] }
}

export function appendSettled(view: ShellView, row: LogRow): ShellView {
  return { ...view, settled: [...view.settled, row] }
}

export function replaceLast(view: ShellView, row: LogRow): ShellView {
  return { ...view, rows: [...view.rows.slice(0, -1), row] }
}

export function replaceAt(view: ShellView, index: number, patch: (row: LogRow) => LogRow): ShellView {
  return { ...view, rows: view.rows.map((row, at) => (at === index ? patch(row) : row)) }
}

export function countTool(view: ShellView): ShellView {
  return { ...view, turnTools: view.turnTools + 1 }
}

export function patchTool(
  view: ShellView,
  index: number,
  patch: (row: Extract<LogRow, { kind: 'tool' }>) => LogRow,
): ShellView {
  const row = view.rows[index]
  if (row === undefined || row.kind !== 'tool') return view
  return replaceAt(view, index, () => patch(row))
}

export function findToolIndex(
  view: ShellView,
  predicate: (row: Extract<LogRow, { kind: 'tool' }>) => boolean,
): number {
  return view.rows.findIndex(
    (row): row is Extract<LogRow, { kind: 'tool' }> => row.kind === 'tool' && predicate(row),
  )
}

export function indexOfCall(view: ShellView, call: RecordId): number {
  return findToolIndex(view, (row) => row.call === call)
}

export function appendText2(lines: readonly string[], text: string): readonly string[] {
  const chunks = text.split('\n')
  const last = lines[lines.length - 1]
  const head = last === undefined ? [] : lines.slice(0, -1)
  if (chunks.length === 1) return [...head, (last ?? '') + (chunks[0] ?? '')]
  return [...head, (last ?? '') + (chunks[0] ?? ''), ...chunks.slice(1)]
}

export function argsJson(args: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(args)
}

/** 文本 → 行（结果 / 输出共用）。 */
export function textOfLines(text: string): readonly string[] {
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 结果里的非空行（渲染与大块行数统计共用）。 */
export function nonEmptyLines(lines: readonly string[]): readonly string[] {
  return lines.filter((line) => line.trim() !== '')
}

export function secondsLabel(delayMs: number): string {
  return `${(delayMs / 1000).toFixed(1)}s `
}

export function tierLabel(tier: ModelErrorTier): string {
  if (tier === 'transient') return '瞬时'
  if (tier === 'context-limit') return '超限'
  return '终态'
}

function firstLine(command: string): string {
  const line = command.split('\n', 1)[0]?.trim() ?? ''
  return line
}

export function backgroundDoneText(data: EventDataOf['exec.background.done']): string {
  if (data.kind === 'tool') {
    const how =
      data.stopped === true
        ? `已停掉 ${data.id}`
        : data.ok
          ? `${data.id} 完成了`
          : `${data.id} 失败了`
    return `${how}（工具 ${data.tool ?? 'async'}）· ${firstLine(data.command)} · 结果 ${data.outputPath}`
  }
  const how =
    data.stopped === true
      ? `已停掉 ${data.id}`
      : data.ok
        ? `${data.id} 跑完了`
        : `${data.id} 结束了（非正常退出）`
  const code = data.exit === null ? '退出码读不到' : `exit ${data.exit}`
  return `${how}（${code}）· ${firstLine(data.command)} · 输出 ${data.outputPath}`
}

export function noticeOf(payload: Entry['payload']): boolean {
  return (payload as { readonly notice?: unknown } | undefined)?.['notice'] === true
}

export function usedSkillsOf(payload: Entry['payload']): readonly UsedSkill[] {
  const source = payload as
    | { readonly skills?: readonly UsedSkillEntry[]; readonly refs?: readonly InputRefEntry[] }
    | undefined

  const skills = source?.['skills']
  const legacy = Array.isArray(skills)
    ? skills.map((one) => ({ name: one.name, source: one.source, label: one.label }))
    : []

  const refs = source?.['refs']
  const positional = Array.isArray(refs)
    ? refs
        .filter((one): one is Extract<InputRefEntry, { kind: 'skill' }> => one.kind === 'skill')
        .map((one) => ({ name: one.name, source: one.source, label: one.label }))
    : []

  return [...legacy, ...positional]
}

export function draftRefsFromWire(refs: readonly InputRef[]): readonly DraftRef[] {
  return refs.map(({ at, ...ref }) => ({ ...ref, start: at, end: at + ref.marker.length }))
}

export function mergeMaterializedRefs(
  current: readonly DraftRef[] | undefined,
  wireRefs: readonly InputRef[],
  keepData: boolean,
): readonly DraftRef[] {
  const next = draftRefsFromWire(wireRefs)
  if (!keepData || current === undefined) return next
  return next.map((ref, index) => {
    if (ref.kind !== 'image') return ref
    const prev = current[index]
    return prev?.kind === 'image' && prev.data !== undefined
      ? { ...ref, data: prev.data }
      : ref
  })
}

export function hydrateQueuedFromPending(
  queued: readonly QueuedInputView[],
  inputs: readonly PendingInputView[],
): readonly QueuedInputView[] {
  let changed = false
  const next = queued.map((one) => {
    const row = inputs.find((item) => item.ref === one.ref)
    if (row?.input.refs === undefined) return one
    const nextRefs = mergeMaterializedRefs(one.refs, row.input.refs, true)
    const nextImages = userImages(nextRefs)
    changed = true
    return {
      ...one,
      refs: nextRefs,
      ...(nextImages.length === 0 ? {} : { images: nextImages }),
    }
  })
  return changed ? next : queued
}

export function userImages(refs: readonly DraftRef[]): readonly UserImage[] {
  return refs
    .filter((one): one is Extract<DraftRef, { kind: 'image' }> => one.kind === 'image')
    .map((one) => ({
      marker: one.marker,
      name: one.name,
      mime: one.mime,
      blob: one.blob ?? one.fingerprint ?? '',
      source: one.source,
      label: one.label,
    }))
}

export function imagesOf(payload: Entry['payload']): readonly UserImage[] {
  const source = payload as { readonly refs?: readonly InputRefEntry[] } | undefined
  const refs = source?.['refs']
  if (!Array.isArray(refs)) return []

  return refs
    .filter((one): one is Extract<InputRefEntry, { kind: 'image' }> => one.kind === 'image')
    .map((one) => ({
      marker: one.marker,
      name: one.name,
      mime: one.mime,
      blob: one.blob,
      source: one.source,
      label: one.label,
    }))
}

export function contentTextOf(entry: Entry): string {
  return 'text' in entry.content ? entry.content.text : '（这一条很长，屏幕上没铺全）'
}

export function appendText(
  view: ShellView,
  id: RecordId,
  kind: 'assistant' | 'thinking',
  text: string,
  at: number | null,
): ShellView {
  const last = view.rows[view.rows.length - 1]

  if (last?.kind === kind && (last.kind !== 'assistant' || last.entry === undefined)) {
    return replaceLast(
      view,
      last.kind === 'thinking'
        ? { ...last, text: last.text + text, lastAt: at ?? last.lastAt, startedAt: last.startedAt ?? at }
        : { ...last, text: last.text + text },
    )
  }

  return appendRow(
    view,
    kind === 'thinking'
      ? { kind, key: `${kind}:${id}`, text, startedAt: at, lastAt: at, flowing: true }
      : { kind, key: `${kind}:${id}`, text },
  )
}

export function closeThinking(view: ShellView): ShellView {
  const last = view.rows[view.rows.length - 1]
  if (last?.kind !== 'thinking' || !last.flowing) return view
  return replaceLast(view, { ...last, flowing: false })
}

/** 往某一行的工具输出尾部接一段——增量与接回快照共用。 */
export function addToolOutput(view: ShellView, call: RecordId, text: string): ShellView {
  const target = indexOfCall(view, call)
  if (target === -1) return view
  return patchTool(view, target, (row) => ({ ...row, output: appendText2(row.output, text) }))
}

export type ToolCallData = Extract<KernelEvent, { kind: 'tool.call' }>['data']

/** `tool.call`——认领最老的未配对工具行；没有则自建。 */
export function reduceToolCall(view: ShellView, id: RecordId, data: ToolCallData, at: number): ShellView {
  const target = findToolIndex(view, (row) => row.call === null)

  if (target === -1) {
    return countTool(
      appendRow(view, {
        kind: 'tool',
        key: `tool:call:${id}`,
        call: id,
        name: toolNameOf(data.name),
        argsText: argsJson(data.args),
        args: data.args,
        state: 'running',
        elapsedMs: null,
        startedAt: at,
        output: [],
        ...(quietTool(data.name) ? { quiet: true as const } : {}),
      }),
    )
  }

  return patchTool(view, target, (row) => ({
    ...row,
    name: toolNameOf(data.name),
    call: id,
    argsText: argsJson(data.args),
    args: data.args,
    startedAt: row.startedAt ?? at,
    ...(quietTool(data.name) ? { quiet: true as const } : {}),
  }))
}
