import type { EntryReference } from './work-coordination.ts'

/** 连续排版使用的样式片段。证据定位保留在原文位置，不在客户端重扫 Markdown。 */
export type RichSpan = {
  readonly text: string
  readonly bold?: boolean
  readonly italic?: boolean
  readonly strike?: boolean
  readonly code?: boolean
  readonly href?: string
  readonly evidenceRef?: EntryReference
}

export type RichToken = {
  readonly text: string
  readonly role: 'keyword' | 'string' | 'number' | 'comment' | 'function' | 'type' | 'variable' | 'operator' | 'plain'
  readonly changed?: boolean
}

export type RichDiffLine = {
  readonly kind: 'context' | 'add' | 'del' | 'hunk' | 'meta'
  /** Unified 按数组顺序绘制，Split 以相同的 row 对齐左右两列。 */
  readonly row: number
  readonly oldLine?: number
  readonly newLine?: number
  readonly tokens: readonly RichToken[]
}

export type FilePatch = {
  readonly path?: string
  /** 整写只有新内容，没有原文件时不推测增删统计。 */
  readonly added?: number
  readonly removed?: number
  readonly lines: readonly RichDiffLine[]
}

export type RichPoint = { readonly x: number; readonly y: number }

export type RichNode = {
  readonly id: string
  readonly label: string
  readonly shape: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type RichEdge = {
  readonly source: string
  readonly target: string
  readonly points: readonly RichPoint[]
  readonly label?: string
  readonly labelAt?: RichPoint
  readonly style: 'solid' | 'dotted' | 'thick'
  readonly hasArrowStart: boolean
  readonly hasArrowEnd: boolean
}

/** 所有坐标以画布左上角为原点，节点和文字使用中心坐标。 */
export type RichDiagram = {
  readonly width: number
  readonly height: number
  readonly nodes: readonly RichNode[]
  readonly edges: readonly RichEdge[]
}

export type RichBlock =
  | { readonly kind: 'prose'; readonly spans: readonly RichSpan[] }
  | { readonly kind: 'heading'; readonly depth: number; readonly spans: readonly RichSpan[] }
  | { readonly kind: 'list'; readonly depth: number; readonly ordinal?: number; readonly checked?: boolean; readonly spans: readonly RichSpan[] }
  | { readonly kind: 'callout'; readonly spans: readonly RichSpan[] }
  | { readonly kind: 'rule' }
  | { readonly kind: 'code'; readonly language: string; readonly lines: readonly (readonly RichToken[])[] }
  | { readonly kind: 'diff'; readonly patch: FilePatch }
  | { readonly kind: 'table'; readonly rows: readonly (readonly (readonly RichSpan[])[])[] }
  | { readonly kind: 'diagram'; readonly diagram: RichDiagram }

export type RichStep = {
  readonly id: number
  readonly call?: string
  readonly name: string
  readonly detail: string
  readonly resultId?: number
  readonly ok?: boolean
  readonly notExecuted?: boolean
  readonly elapsedMs?: number
  readonly output?: string
  readonly patch?: FilePatch
}

export type RichActivity = {
  readonly steps: readonly RichStep[]
  readonly inspections: number
  readonly tests: number
  readonly elapsedMs?: number
  readonly failed: boolean
}

export type RichRef = {
  readonly kind: string
  readonly source: string
  readonly label: string
}

export type RichEntry = {
  readonly id: number
  readonly at: number
  readonly kind: 'user' | 'assistant' | 'notice' | 'handoff' | 'local' | 'agent-message' | 'summary' | 'activity'
  readonly blocks: readonly RichBlock[]
  readonly reasoning?: string
  readonly reasoningMs?: number
  readonly refs?: readonly RichRef[]
  readonly sender?: string
  readonly activity?: RichActivity
}
