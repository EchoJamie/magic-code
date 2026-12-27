import { readSessionDisplayHistory } from '@magic/agent-core'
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
      ...step, patch: undefined, output: step.output && clipTextBytes(step.output, HISTORY_ENTRY_PREVIEW_BYTES),
    }))
    return { ...row, activity: { ...row.activity, steps } }
  }
  const text = 'text' in entry.content ? clipTextBytes(entry.content.text, HISTORY_ENTRY_PREVIEW_BYTES) : ''
  return { ...row, blocks: [{ kind: 'prose', spans: [{ text }] }] }
}

export async function readRichHistory(store: RecordsStore, session: string, before?: number) {
  const size = 50
  let page = store.readEntriesBack(session, before, size + 1)
  if (!page.length) return { rich: [] }
  const to = page.at(-1)!.id
  // 一次并行调用可能跨过整页。保留交界处一条记录，继续向前找完整批次的起点。
  let first: Entry | undefined
  while (page.length > size) {
    first = page.find((entry, index) => index > 0 && entry.kind !== 'tool-result' && page[index - 1]!.kind !== 'tool-call')
    if (first) break
    page = [...store.readEntriesBack(session, page[0]!.id, size), page[0]!]
  }
  const from = (first ?? page[0]!).id
  const entries: Entry[] = []
  for await (const entry of readSessionDisplayHistory(store, session, { from, to })) {
    entries.push(fitEntryToWire(entry, CONTROL_FRAME_BUDGET_BYTES / 2).entry)
  }
  const rich = richHistory(entries)
  let remaining = CONTROL_FRAME_BUDGET_BYTES - CONTROL_RESERVE_BYTES
  for (let i = rich.length - 1; i >= 0; i--) {
    const row = rich[i]!
    remaining -= wireBytesOf(row) + 1
    if (remaining >= 0) continue
    if (i === rich.length - 1) {
      const entry = entries.find(e => e.id === row.id)!
      return { rich: [preview(row, entry)], before: i || first ? row.id : undefined }
    }
    return { rich: rich.slice(i + 1), before: rich[i + 1]!.id }
  }
  return { rich, before: first?.id }
}
