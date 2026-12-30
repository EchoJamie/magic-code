import { expandDisplayEntry } from '@magic/agent-core'
import {
  CONTROL_FRAME_BUDGET_BYTES, CONTROL_RESERVE_BYTES, HISTORY_ENTRY_PREVIEW_BYTES,
  type Entry, type RichBlock, type RichEntry, type ScheduleRunRecord,
} from '@magic/protocol'
import type { RecordsStore } from '../data/index.ts'
import { richBlocks, richHistory } from './rich.ts'
import { clipTextBytes, fitEntryToWire, wireBytesOf } from './wire-view.ts'

/** 单个高亮块或工具组也可能超出一帧。沿用历史预览预算，保留同一条记录的正文或步骤。 */
function preview(row: RichEntry, entry: Entry): RichEntry {
  if (row.activity) {
    const perStep = HISTORY_ENTRY_PREVIEW_BYTES / row.activity.steps.length
    const steps = row.activity.steps.map(step => ({
      ...step, output: step.output && clipTextBytes(step.output, perStep),
    }))
    const available = CONTROL_FRAME_BUDGET_BYTES - CONTROL_RESERVE_BYTES - wireBytesOf(steps)
    const blocks = row.blocks.map(block => {
      if (block.kind !== 'diff') return block
      const { patch } = block
      let remaining = Math.min(HISTORY_ENTRY_PREVIEW_BYTES, available / row.blocks.length) - wireBytesOf({ ...patch, lines: [] })
      const end = patch.lines.findIndex(line => (remaining -= wireBytesOf(line) + 1) < 0)
      return end < 0 ? block : { ...block, patch: { ...patch, lines: patch.lines.slice(0, end), truncated: true } }
    })
    return { ...row, blocks, activity: { ...row.activity, steps } }
  }
  const text = 'text' in entry.content ? clipTextBytes(entry.content.text, HISTORY_ENTRY_PREVIEW_BYTES) : ''
  return { ...row, blocks: [{ kind: 'prose', spans: [{ text }] }] }
}

// 同批调用之间可能插入协作消息或被拒绝的工具结果。倒序找最早没有跨页配对的切点。
function pageStart(entries: readonly Entry[]) {
  let results = 0
  let start = 0
  for (let i = entries.length - 1; i > 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'tool-result') results++
    if (entry.kind === 'tool-call' && results) results--
    if (!results && !(entry.kind === 'tool-call' && entries[i - 1]!.kind === 'tool-call')) start = i
  }
  return start
}

export async function readRichHistory(store: RecordsStore, session: string, before?: number) {
  const size = 50
  const entries = [...store.readEntriesBack(session, before, size + 1)]
  if (!entries.length) return { rich: [] }
  // 同一批调用占满整页时，仅补读更早的记录，直到找到批次起点。
  let cursor: number | undefined
  while (entries.length > size) {
    const start = pageStart(entries)
    if (start > 0) {
      entries.splice(0, start)
      cursor = entries[0]!.id
      break
    }
    const older = store.readEntriesBack(session, entries[0]!.id, size)
    entries.unshift(...older)
    if (older.length < size) break
  }
  // 帧预算也可能在一批调用中间截断。只补读本页尚未配齐的结果，展示仍以游标为界。
  if (before !== undefined) {
    let pending = 0
    for (const entry of entries) {
      if (entry.kind === 'tool-call') pending++
      if (entry.kind === 'tool-result') pending--
    }
    if (pending > 0) {
      for await (const entry of store.readEntries(session, { from: before, to: Number.MAX_SAFE_INTEGER })) {
        if (entry.kind === 'tool-call') pending++
        else if (entry.kind === 'tool-result') pending--
        else if (entry.kind !== 'agent-message') break
        entries.push(entry)
        if (!pending) break
      }
    }
  }
  const budget = CONTROL_FRAME_BUDGET_BYTES - CONTROL_RESERVE_BYTES
  for (let i = 0; i < entries.length; i++) {
    let entry = await expandDisplayEntry(store, entries[i]!)
    // 供应商回放数据不参与展示，也不占用正文预算。
    if (entry.kind === 'assistant' && entry.payload?.reasoningState) {
      const { reasoningState: _, ...payload } = entry.payload
      entry = { ...entry, payload }
    }
    // 编辑补丁要完整解析才有真实增删统计，按展示行裁剪。
    entries[i] = entry.kind === 'tool-result' && entry.payload.editPatch !== undefined ? entry : fitEntryToWire(entry, budget).entry
  }
  const rich = richHistory(entries, before)
  let remaining = budget
  for (let i = rich.length - 1; i >= 0; i--) {
    const row = rich[i]!
    remaining -= wireBytesOf(row) + 1
    if (remaining >= 0) continue
    if (i === rich.length - 1) {
      const entry = entries.find(e => e.id === row.id)!
      return { rich: [preview(row, entry)], before: i || cursor ? row.id : undefined }
    }
    return { rich: rich.slice(i + 1), before: rich[i + 1]!.id }
  }
  return { rich, before: cursor }
}

/**
 * 读取收件箱战报锚定的最终助手回复正文（纯 `RichBlock[]`）。
 *
 * - 落定时写入了 `finalEntryId`：严格读取该条目，确保晋升后的后续对话不会覆盖战报正文；
 * - 历史运行 `finalEntryId` 缺席：确定性回退到该会话最后一条 `assistant` 条目；
 * - 仅返回最终回复正文块，不含思考过程、工具活动或用户输入，并遵守单帧 wire 预算。
 */
export async function readReportBlocks(
  store: RecordsStore,
  run: Pick<ScheduleRunRecord, 'sessionId' | 'finalEntryId'>,
  reserveBytes = CONTROL_RESERVE_BYTES,
): Promise<readonly RichBlock[]> {
  const raw = run.finalEntryId !== undefined
    ? store.readEntry(run.sessionId, run.finalEntryId)
    : store.readLastEntryOfKind(run.sessionId, 'assistant')
  if (!raw || raw.kind !== 'assistant') return []
  const expanded = await expandDisplayEntry(store, raw)
  const text = 'text' in expanded.content ? expanded.content.text : ''
  if (text.trim() === '') return []
  const budget = Math.max(1024, CONTROL_FRAME_BUDGET_BYTES - reserveBytes)
  const fittedText = clipTextBytes(text, budget)
  const blocks = richBlocks(fittedText)
  if (wireBytesOf(blocks) <= budget) return blocks
  // 高亮 token / 表格结构放大序列化体积超出一帧预算时，降级为预算内纯段落预览。
  let limit = Math.min(HISTORY_ENTRY_PREVIEW_BYTES, budget)
  for (;;) {
    const fallback: readonly RichBlock[] = [{ kind: 'prose', spans: [{ text: clipTextBytes(text, limit) }] }]
    if (wireBytesOf(fallback) <= budget || limit <= 256) return fallback
    limit = Math.max(256, Math.floor(limit / 2))
  }
}
