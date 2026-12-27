import { expandDisplayEntry } from '@magic/agent-core'
import {
  CONTROL_FRAME_BUDGET_BYTES, CONTROL_RESERVE_BYTES, HISTORY_ENTRY_PREVIEW_BYTES,
  type Entry, type RichEntry,
} from '@magic/protocol'
import type { RecordsStore } from '../data/index.ts'
import { richHistory } from './rich.ts'
import { clipTextBytes, fitEntryToWire, wireBytesOf } from './wire-view.ts'

/** 单个高亮块或工具组也可能超出一帧。沿用历史预览预算，保留同一条记录的正文或步骤。 */
function preview(row: RichEntry, entry: Entry): RichEntry {
  if (row.activity) {
    const steps = row.activity.steps.map(step => ({
      ...step, output: step.output && clipTextBytes(step.output, HISTORY_ENTRY_PREVIEW_BYTES),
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

function sameBatch(previous: Entry, next: Entry) {
  return next.kind === 'tool-result' || previous.kind === 'tool-call' && next.kind === 'tool-call'
}

export async function readRichHistory(store: RecordsStore, session: string, before?: number) {
  const size = 50
  const entries = [...store.readEntriesBack(session, before, size + 1)]
  if (!entries.length) return { rich: [] }
  // 同一批调用占满整页时，仅补读更早的记录，直到找到批次起点。
  let cursor: number | undefined
  while (entries.length > size) {
    const start = entries.findIndex((entry, i) => i > 0 && !sameBatch(entries[i - 1]!, entry))
    if (start > 0) {
      entries.splice(0, start)
      cursor = entries[0]!.id
      break
    }
    const older = store.readEntriesBack(session, entries[0]!.id, size)
    entries.unshift(...older)
    if (older.length < size) break
  }
  // 帧预算可能将并行调用分到两页。游标限定展示的调用，结果需补到同批结束。
  if (before !== undefined && entries.at(-1)!.kind === 'tool-call') {
    // 显式指定上界使记录库逐块读取，省略时会先装载整个会话后缀。
    for await (const entry of store.readEntries(session, { from: before, to: Number.MAX_SAFE_INTEGER })) {
      if (!sameBatch(entries.at(-1)!, entry)) break
      entries.push(entry)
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
