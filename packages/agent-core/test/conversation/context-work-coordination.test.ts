import { describe, expect, test } from 'bun:test'
import type { BoardMessage, Entry, UserMessageContent } from '@magic/protocol'
import type { RecordsService } from '@magic/agent-core'
import { makeFauxRecords } from '../support/faux/index.ts'
import { assembleContext } from '../../src/conversation/context.ts'

const SESSION = 'receiving-session'
const COLLAB = 'coord-session'

function boardMsg(seq: number, sender: string, content: string): BoardMessage {
  return { collabId: COLLAB, seq, sender, content, mentions: [], createdAt: seq * 10 }
}

function boardEntry(id: number, seq: number, sender = 'parser'): Entry {
  return {
    id,
    kind: 'agent-message',
    content: { text: '' },
    at: id * 10,
    source: `${sender}-session`,
    payload: { collabId: COLLAB, seq, sender },
  }
}

function fixture() {
  const board = new Map<number, BoardMessage>()
  const entries: Entry[] = []
  const included: number[][] = []
  const base = makeFauxRecords()
  const collaboration = {
    ...base.collaboration,
    getMessage: (collabId: string, seq: number) => (collabId === COLLAB ? board.get(seq) : undefined),
  }
  const records: RecordsService = {
    ...base,
    collaboration,
    async *readEntries(_session, range) {
      for (const entry of entries) {
        if (range?.from !== undefined && entry.id < range.from) continue
        if (range?.to !== undefined && entry.id > range.to) continue
        yield entry
      }
    },
  }
  const assemble = () =>
    assembleContext({
      records,
      session: SESSION,
      systemPrompt: 'system',
      onIncluded: seqs => included.push([...seqs]),
    })
  return { board, entries, included, records, assemble }
}

function text(content: UserMessageContent): string {
  return typeof content === 'string' ? content : content.map(p => (p.type === 'text' ? p.text : '')).join('')
}

describe('Board 上下文 · 纯工作消息投影与兼容重放', () => {
  test('Board 送达消息按条目位置插入并保持单次呈现，onIncluded 仅报告实际投影 seq', async () => {
    const f = fixture()
    f.board.set(1, boardMsg(1, 'parser', '@coordinator [done] 已解析 lexer.ts'))
    f.entries.push({ id: 1, kind: 'user', content: { text: '原始要求' }, at: 1 })
    f.entries.push(boardEntry(2, 1, 'parser'))
    f.entries.push({ id: 3, kind: 'assistant', content: { text: '已收到解析结果' }, at: 3 })

    const first = await f.assemble()
    expect(first.map(m => m.role)).toEqual(['system', 'user', 'user', 'assistant'])
    expect(first[2]?.role === 'user' && text(first[2].content)).toBe(
      '[Board #1 · @parser]\n@coordinator [done] 已解析 lexer.ts',
    )
    expect(f.included.at(-1)).toEqual([1])

    f.entries.push(
      { id: 4, kind: 'user', content: { text: '继续验收' }, at: 4 },
      { id: 5, kind: 'assistant', content: { text: '' }, at: 5 },
      { id: 6, kind: 'tool-call', content: { text: '' }, payload: { id: 'c1', name: 'read', args: { path: 'a.ts' } }, at: 6 },
      { id: 7, kind: 'tool-result', content: { text: 'ok' }, payload: { ok: true, output: { text: 'ok' } }, at: 7 },
    )
    const next = await f.assemble()
    expect(next.slice(0, first.length)).toEqual([...first])
    expect(next.at(-1)).toMatchObject({ role: 'tool', callId: 'c1', output: 'ok' })
  })

  test('兼容 schema v10 及更早库保留的旧版 agent-message 条目不崩溃', async () => {
    const f = fixture()
    f.entries.push({ id: 1, kind: 'user', content: { text: '历史对话' }, at: 1 })
    f.entries.push({
      id: 2,
      kind: 'agent-message',
      content: { text: '' },
      at: 2,
      source: 'legacy-worker',
      payload: { messageId: 10, collaborationId: 'legacy-c', senderId: 'legacy-a' },
    })

    const messages = await f.assemble()
    expect(messages.map(m => m.role)).toEqual(['system', 'user', 'user'])
    expect(messages[2]?.role === 'user' && text(messages[2].content)).toBe('[历史协作消息 #10（旧版账本已退役）]')
    expect(f.included.at(-1)).toEqual([])
  })
})
