import { highlightCode, parseMarkdown, type MdBlock, type MdInline } from '@magic/content'
import type { Content, Entry, RichBlock, RichEntry, RichRef, RichSpan, RichStep } from '@magic/protocol'
import { summarizeToolArgs } from '../data/insights.ts'
import { toolPatch, unifiedPatch } from './rich-diff.ts'
import { mermaidDiagram } from './rich-diagram.ts'

type Emphasis = Omit<RichSpan, 'text'>

function spans(inline: readonly MdInline[], style: Emphasis = {}): RichSpan[] {
  return inline.flatMap((part): RichSpan[] => {
    switch (part.kind) {
      case 'strong': return spans(part.children, { ...style, bold: true })
      case 'em': return spans(part.children, { ...style, italic: true })
      case 'del': return spans(part.children, { ...style, strike: true })
      case 'link': {
        // 笔记中的显式来源链接也可以指向早期非 UUID 会话。
        const source = /^([^/#\s]+)#([1-9]\d*)$/.exec(part.href)
        if (source && !source[1]!.endsWith('.md')) {
          return spans(part.children, { ...style, evidenceRef: { sessionId: source[1]!, entryId: Number(source[2]) } })
        }
        return spans(part.children, { ...style, href: part.href })
      }
      case 'break': return [{ ...style, text: '\n' }]
      case 'code':
      case 'text': {
        const attributes = part.kind === 'code' ? { ...style, code: true } : style
        const result: RichSpan[] = []
        let cursor = 0
        for (const match of part.text.matchAll(/\b([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})#(\d+)\b/gi)) {
          if (match.index > cursor) result.push({ ...attributes, text: part.text.slice(cursor, match.index) })
          result.push({ ...attributes, text: match[0], evidenceRef: { sessionId: match[1]!, entryId: Number(match[2]) } })
          cursor = match.index + match[0].length
        }
        if (cursor < part.text.length) result.push({ ...attributes, text: part.text.slice(cursor) })
        return result
      }
    }
  })
}

function blocksOf(blocks: readonly MdBlock[], depth = 0, quote = false): RichBlock[] {
  return blocks.flatMap((block): RichBlock[] => {
    switch (block.kind) {
      case 'heading': return [{ kind: 'heading', depth: block.depth, spans: spans(block.children) }]
      case 'paragraph': return [{ kind: quote ? 'callout' : 'prose', spans: spans(block.children) }]
      case 'hr': return [{ kind: 'rule' }]
      case 'blockquote': return blocksOf(block.blocks, depth, true)
      case 'list':
        return block.items.flatMap((item, index): RichBlock[] => [
          {
            kind: 'list', depth, spans: spans(item.inline),
            ...(block.ordered ? { ordinal: block.start + index } : {}),
            ...(item.task ? { checked: item.checked } : {}),
          },
          ...blocksOf(item.blocks, depth + 1, quote),
        ])
      case 'table':
        return [{ kind: 'table', rows: [block.header, ...block.rows].map(row => row.map(cell => spans(cell))) }]
      case 'code': {
        const language = block.lang.toLowerCase()
        if (block.mermaid) {
          const diagram = mermaidDiagram(block.code)
          if (diagram) return [{ kind: 'diagram', diagram }]
        }
        if (language === 'diff' || language === 'patch') return [{ kind: 'diff', patch: unifiedPatch(block.code) }]
        return [{ kind: 'code', language, lines: highlightCode(block.code, language) }]
      }
    }
  })
}

export function richBlocks(text: string): RichBlock[] {
  return blocksOf(parseMarkdown(text))
}

type Result = Extract<Entry, { kind: 'tool-result' }>
type Call = Extract<Entry, { kind: 'tool-call' }>

// readSessionDisplayHistory 已将大正文和工具输出的 blob 读为文本。
const textOf = (content: Content): string => 'text' in content ? content.text : ''

function userMessage(entry: Extract<Entry, { kind: 'user' }>): RichEntry {
  const { id, at, payload } = entry
  const kind = payload?.notice ? 'notice' : payload?.handoff ? 'handoff' : payload?.local ? 'local' : 'user'
  const raw = textOf(entry.content)
  const refs: RichRef[] = []
  let text = '', cursor = 0
  for (const ref of payload?.refs ?? payload?.inputRefs ?? []) {
    text += raw.slice(cursor, ref.at)
    cursor = ref.at + ref.marker.length
    refs.push({
      kind: ref.kind, source: ref.source,
      label: ref.kind === 'skill' ? ref.name : 'label' in ref ? ref.label : ref.source,
    })
  }
  for (const { name, source } of payload?.skills ?? []) refs.push({ kind: 'skill', label: name, source })
  text += raw.slice(cursor)
  return { id, at, kind, blocks: [{ kind: 'prose', spans: [{ text: refs.length ? text.trim() : text }] }], refs }
}

function toolStep(call: Call | undefined, result: Result | undefined): RichStep {
  const name = call?.payload.name ?? 'tool-result'
  const detail = summarizeToolArgs(name, call?.payload.args)
  const step = { id: call?.id ?? result!.id, call: call?.payload.id ?? result?.payload.call, name, detail }
  if (!result) return step
  const { output, ok, notExecuted } = result.payload
  const body = textOf(output)
  return {
    ...step, ok, notExecuted, output: body, resultId: result.id,
    elapsedMs: call ? result.at - call.at : undefined,
    patch: call && ok ? toolPatch(call.payload, body) : undefined,
  }
}

const testCommand = /^(?:(?:bun|npm|pnpm|yarn)(?: run)? test|(?:cargo|go|swift|xcodebuild) test|pytest|jest|vitest)(?:\s|$)/
const inspections = new Set(['read', 'grep', 'glob', 'ls', 'web_search', 'web_fetch', 'history_read', 'skill'])

/** 先按调用身份配对，再按调用顺序聚合。并行步骤的耗时取整组起止时间。 */
export function richHistory(entries: readonly Entry[]): RichEntry[] {
  const ordered: { entry: Exclude<Entry, { kind: 'continuation' }>; result?: Result }[] = []
  for (const entry of entries) {
    if (entry.kind === 'continuation') continue
    if (entry.kind === 'tool-result') {
      const { call } = entry.payload
      const pair = ordered.find(item => !item.result && item.entry.kind === 'tool-call'
        && item.entry.turn === entry.turn && (!call || item.entry.payload.id === call))
      if (pair) {
        pair.result = entry
        continue
      }
    }
    ordered.push({ entry })
  }
  const rows: RichEntry[] = []
  let group: { id: number; at: number; steps: RichStep[]; inspections: number; tests: number; end?: number } | undefined
  function flush() {
    if (!group) return
    const { id, at, steps, inspections, tests, end } = group
    rows.push({
      kind: 'activity', id, at, blocks: [],
      activity: { steps, inspections, tests, elapsedMs: end === undefined ? undefined : end - at, failed: steps.some(s => s.ok === false) },
    })
    group = undefined
  }
  for (const { entry, result: paired } of ordered) {
    const { id, at } = entry
    if (entry.kind === 'tool-call' || entry.kind === 'tool-result') {
      const result = entry.kind === 'tool-call' ? paired : entry
      const step = toolStep(entry.kind === 'tool-call' ? entry : undefined, result)
      const inspect = inspections.has(step.name)
      const test = step.name === 'exec' && testCommand.test(step.detail)
      if (!inspect && !test) flush()
      group ??= { id, at, steps: [], inspections: 0, tests: 0 }
      group.steps.push(step)
      if (result) group.end = Math.max(group.end ?? at, result.at)
      if (inspect) group.inspections++
      else if (test) group.tests++
      else flush()
      continue
    }
    flush()
    if (entry.kind === 'user') rows.push(userMessage(entry))
    else {
      const sender = entry.kind === 'agent-message' ? 'sender' in entry.payload ? entry.payload.sender : entry.payload.senderId : undefined
      const { reasoning, reasoningMs } = (entry.kind === 'assistant' ? entry.payload : undefined) ?? {}
      rows.push({ id, at, kind: entry.kind, blocks: richBlocks(textOf(entry.content)), sender, reasoning, reasoningMs })
    }
  }
  flush()
  return rows
}
