import { highlightCode, parseMarkdown, type MdBlock, type MdInline } from '@magic/content'
import { mcpToolLabel, parseMcpToolName } from '@magic/protocol'
import type { Content, Entry, RichBlock, RichEntry, RichRef, RichSpan, RichStep } from '@magic/protocol'
import { toolActivityDetail } from '../data/insights.ts'
import { toolDiffs, unifiedDiffs } from './rich-diff.ts'
import { mermaidDiagram } from './rich-diagram.ts'

type Emphasis = Omit<RichSpan, 'text'>

function spans(inline: readonly MdInline[], style: Emphasis = {}): RichSpan[] {
  return inline.flatMap((part): RichSpan[] => {
    switch (part.kind) {
      case 'strong': return spans(part.children, { ...style, bold: true })
      case 'em': return spans(part.children, { ...style, italic: true })
      case 'del': return spans(part.children, { ...style, strike: true })
      case 'link': return spans(part.children, { ...style, href: part.href })
      case 'break': return [{ ...style, text: '\n' }]
      case 'code': return [{ ...style, code: true, text: part.text }]
      case 'text': return [{ ...style, text: part.text }]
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
        if (language === 'diff' || language === 'patch') return unifiedDiffs(block.code)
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

// 历史读取时已将大正文和工具输出的 blob 展开为文本。
const textOf = (content: Content): string => 'text' in content ? content.text : ''

function userMessage(entry: Extract<Entry, { kind: 'user' }>): RichEntry {
  const { id, payload } = entry
  const kind = payload?.notice ? 'notice' : payload?.handoff ? 'handoff' : payload?.local ? 'local' : 'user'
  const raw = textOf(entry.content)
  const refs: RichRef[] = []
  let text = '', cursor = 0
  const materials = payload?.refs ?? payload?.inputRefs ?? []
  const parts = [...(payload?.annotations ?? []), ...materials].sort((a, b) => a.at - b.at)
  for (const ref of parts) {
    text += raw.slice(cursor, ref.at)
    cursor = ref.at + ('marker' in ref ? ref.marker.length : ref.length)
    if (!text && 'marker' in ref && (raw[cursor] === '\n' || raw[cursor] === ' ')) cursor++
    refs.push({
      kind: ref.kind,
      label: ref.kind === 'skill' ? ref.name : 'label' in ref ? ref.label : ref.source,
    })
  }
  for (const { name } of payload?.skills ?? []) refs.push({ kind: 'skill', label: name })
  text += raw.slice(cursor)
  return { id, kind, blocks: [{ kind: 'prose', spans: [{ text }] }], refs }
}

function toolStep(call: Call | undefined, result: Result | undefined): RichStep {
  const name = call?.payload.name ?? 'tool-result'
  const args = call?.payload.args
  const control = name === 'schedule' || name === 'background' || name === 'board'
  const detail = toolActivityDetail(name, args) ?? (control ? String(args?.action ?? '') : '')
  const external = parseMcpToolName(name)
  const step = { id: call?.id ?? result!.id, name: external ? mcpToolLabel(external) : name, detail }
  if (!result) return step
  const { output, ok, notExecuted, plan } = result.payload
  // 模型续读和调度回执包含内部编号。计划更新正文、命令日志和错误仍可查看。
  const receipt = control
    || name === 'plan' && plan === undefined
    || name === 'agent' && (args?.action === 'spawn' || args?.action === 'status')
  return {
    ...step, ok, notExecuted, output: name === 'history_read' || ok && receipt ? undefined : textOf(output),
    elapsedMs: call ? result.at - call.at : undefined,
  }
}

const testCommand = /^(?:(?:bun|npm|pnpm|yarn)(?: run)? test|(?:cargo|go|swift|xcodebuild) test|pytest|jest|vitest)(?:\s|$)/
const inspections = new Set(['read', 'grep', 'glob', 'ls', 'web_search', 'web_fetch', 'history_read', 'skill'])

/** 先按调用身份配对，再按调用顺序聚合。并行步骤的耗时取整组起止时间。 */
export function richHistory(entries: readonly Entry[], before?: number): RichEntry[] {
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
  let group: { id: number; at: number; steps: RichStep[]; blocks: RichBlock[]; inspections: number; tests: number; end?: number } | undefined
  function flush() {
    if (!group) return
    const { id, at, steps, blocks, inspections, tests, end } = group
    rows.push({
      kind: 'activity', id, blocks,
      activity: { steps, inspections, tests, elapsedMs: end === undefined ? undefined : end - at, failed: steps.some(s => s.ok === false) },
    })
    group = undefined
  }
  for (const { entry, result: paired } of ordered) {
    const { id, at } = entry
    if (before !== undefined && id >= before) break
    if (entry.kind === 'tool-call' || entry.kind === 'tool-result') {
      const result = entry.kind === 'tool-call' ? paired : entry
      const step = toolStep(entry.kind === 'tool-call' ? entry : undefined, result)
      const inspect = inspections.has(step.name)
      const test = step.name === 'exec' && testCommand.test(step.detail)
      if (!inspect && !test) flush()
      group ??= { id, at, steps: [], blocks: [], inspections: 0, tests: 0 }
      group.steps.push(step)
      if (entry.kind === 'tool-call' && result?.payload.ok) {
        group.blocks.push(...toolDiffs(entry.payload, textOf(result.payload.output), result.payload.editPatch))
      }
      if (result) group.end = Math.max(group.end ?? at, result.at)
      if (inspect) group.inspections++
      else if (test) group.tests++
      else flush()
      continue
    }
    flush()
    if (entry.kind === 'user') rows.push(userMessage(entry))
    else {
      const sender = entry.kind === 'agent-message' && 'sender' in entry.payload ? entry.payload.sender : undefined
      const { reasoning, reasoningMs } = (entry.kind === 'assistant' ? entry.payload : undefined) ?? {}
      rows.push({ id, kind: entry.kind, blocks: richBlocks(textOf(entry.content)), sender, reasoning, reasoningMs })
    }
  }
  flush()
  return rows
}
