/**
 * Single source of truth for `/ps` optical width caps, fixed viewport heights,
 * and zero-layout-shift geometry (I4).
 * Every layout calculator is strictly independent of `picker.selected` and `confirmStop`
 * so `↑↓` navigation and inline `x` confirmation never jump panel height.
 */
import { truncate, wrap } from '../../../../components/lines.ts'
import type { Picker, ShellView } from '../../../../view.ts'
import {
  buildBoardMessages,
  buildCollabModel,
  type BoardBodyLine,
} from '../../../../boards/conversation/work-graph-model.ts'

/** 折叠空白为单空格后按显示列宽截断（与 `displayWidth` 同源）。 */
export function clipPsCell(text: string, width: number): string {
  return truncate(text.replace(/\s+/g, ' '), width)
}

export const PS_MAX_CONTENT_WIDTH = 116

export function psContentWidth(columns: number): number {
  return Math.min(Math.max(10, columns - 2), PS_MAX_CONTENT_WIDTH)
}

export function psBudgetOf(rows: number) {
  const compact = rows <= 14
  const maxPanelRows = Math.max(8, Math.min(18, Math.floor((Math.max(8, rows) - 1) / 2)))
  const gapRows = compact ? 0 : 2
  const fixedChrome = 1 /* TabBar / Title */ + 1 /* KeyHints */ + gapRows
  const bodyBudget = Math.max(4, maxPanelRows - fixedChrome)
  return { compact, maxPanelRows, fixedChrome, bodyBudget }
}

export type CollabLayout = {
  readonly compact: boolean
  readonly contentWidth: number
  readonly fixedChrome: number
  readonly stageBarRows: number
  readonly listHeight: number
  readonly detailGap: number
  readonly detailHeight: number
  readonly bodyRows: number
  readonly totalHeight: number
  readonly model: ReturnType<typeof buildCollabModel>
}

export function collabLayoutOf(
  view: ShellView,
  columns: number,
  rows: number,
): CollabLayout {
  const { compact, fixedChrome, bodyBudget } = psBudgetOf(rows)
  const contentWidth = psContentWidth(columns)
  const model = buildCollabModel(view.collaboration, view.sessionId)
  if (model.entries.length === 0) {
    return {
      compact,
      contentWidth,
      fixedChrome,
      stageBarRows: 0,
      listHeight: 1,
      detailGap: 0,
      detailHeight: 0,
      bodyRows: 1,
      totalHeight: fixedChrome + 1,
      model,
    }
  }
  const stageBarRows = model.multiStage ? (compact ? 1 : 2) : 0
  const detailHeight = 2
  const detailGap = compact ? 0 : 1
  const maxListRows = Math.max(1, bodyBudget - stageBarRows - detailGap - detailHeight)
  const listHeight = Math.min(model.flatLines.length, maxListRows)
  const bodyRows = stageBarRows + listHeight + detailGap + detailHeight
  return {
    compact,
    contentWidth,
    fixedChrome,
    stageBarRows,
    listHeight,
    detailGap,
    detailHeight,
    bodyRows,
    totalHeight: fixedChrome + bodyRows,
    model,
  }
}

export type WrappedBoardLine = {
  readonly text: string
  readonly heading?: boolean | undefined
  readonly code?: boolean | undefined
}

export function wrapBoardBodyLines(
  lines: readonly BoardBodyLine[],
  textWidth: number,
): readonly WrappedBoardLine[] {
  const safeWidth = Math.max(4, textWidth)
  const out: WrappedBoardLine[] = []
  for (const line of lines) {
    if (line.text === '') {
      out.push({ text: '', heading: line.heading, code: line.code })
      continue
    }
    const wrapped = wrap(line.text, safeWidth)
    for (const part of wrapped) {
      out.push({ text: part, heading: line.heading, code: line.code })
    }
  }
  return out.length > 0 ? out : [{ text: '' }]
}

export type BoardLayout = {
  readonly compact: boolean
  readonly contentWidth: number
  readonly fixedChrome: number
  readonly listHeight: number
  readonly previewGap: number
  readonly previewHeight: number
  readonly previewBodyMax: number
  readonly bodyRows: number
  readonly totalHeight: number
  readonly board: ReturnType<typeof buildBoardMessages>
}

export function boardLayoutOf(
  picker: Picker,
  view: ShellView,
  columns: number,
  rows: number,
): BoardLayout {
  const { compact, fixedChrome, bodyBudget } = psBudgetOf(rows)
  const contentWidth = psContentWidth(columns)
  const filter = picker.ps?.boardFilter ?? 'all'
  const board = buildBoardMessages(view.collaboration, filter)
  if (board.items.length === 0) {
    return {
      compact,
      contentWidth,
      fixedChrome,
      listHeight: 1,
      previewGap: 0,
      previewHeight: 0,
      previewBodyMax: 0,
      bodyRows: 1,
      totalHeight: fixedChrome + 1,
      board,
    }
  }
  const previewGap = compact ? 0 : 1
  const available = Math.max(3, bodyBudget - previewGap)
  const listHeight = Math.min(board.items.length, Math.max(1, Math.floor(available * 0.42)))
  const previewHeight = Math.max(2, available - listHeight)
  const previewBodyMax = Math.max(1, previewHeight - 1)
  const bodyRows = listHeight + previewGap + previewHeight
  return {
    compact,
    contentWidth,
    fixedChrome,
    listHeight,
    previewGap,
    previewHeight,
    previewBodyMax,
    bodyRows,
    totalHeight: fixedChrome + bodyRows,
    board,
  }
}

export type BoardPreviewWindow = {
  readonly lines: readonly WrappedBoardLine[]
  readonly total: number
  readonly start: number
  readonly maxTop: number
  readonly step: number
  readonly previewBodyMax: number
}

export function boardPreviewWindowFromLayout(
  picker: Picker,
  layout: BoardLayout,
): BoardPreviewWindow {
  const { board, contentWidth, previewBodyMax } = layout
  if (board.items.length === 0 || previewBodyMax <= 0) {
    return { lines: [], total: 0, start: 0, maxTop: 0, step: 1, previewBodyMax: 0 }
  }
  const clamped = Math.max(0, Math.min(picker.selected, board.items.length - 1))
  const selected = board.items[clamped]!
  const lines = wrapBoardBodyLines(selected.bodyLines, contentWidth - 2)
  const maxTop = Math.max(0, lines.length - previewBodyMax)
  const start = Math.max(0, Math.min(picker.detailTop ?? 0, maxTop))
  return {
    lines,
    total: lines.length,
    start,
    maxTop,
    step: Math.max(1, previewBodyMax),
    previewBodyMax,
  }
}

export function boardPreviewWindowOf(
  picker: Picker,
  view: ShellView,
  columns: number,
  rows: number,
): BoardPreviewWindow {
  return boardPreviewWindowFromLayout(picker, boardLayoutOf(picker, view, columns, rows))
}

export function psBoardPreviewMaxLines(
  view: ShellView,
  picker: Picker,
  columns: number,
  rows: number,
): number {
  return boardLayoutOf(picker, view, columns, rows).previewBodyMax
}

export type BackgroundLayout = {
  readonly compact: boolean
  readonly contentWidth: number
  readonly fixedChrome: number
  readonly unknownBannerRows: number
  readonly listHeight: number
  readonly detailGap: number
  readonly detailHeight: number
  readonly bodyRows: number
  readonly totalHeight: number
}

export function backgroundLayoutOf(
  view: ShellView,
  columns: number,
  rows: number,
): BackgroundLayout {
  const { compact, fixedChrome, bodyBudget } = psBudgetOf(rows)
  const contentWidth = psContentWidth(columns)
  const commands = view.background?.commands ?? []
  const unknownBannerRows = view.background?.unknown === true ? 1 : 0
  if (commands.length === 0) {
    const bodyRows = unknownBannerRows + 1
    return {
      compact,
      contentWidth,
      fixedChrome,
      unknownBannerRows,
      listHeight: 1,
      detailGap: 0,
      detailHeight: 0,
      bodyRows,
      totalHeight: fixedChrome + bodyRows,
    }
  }
  const detailHeight = 2
  const detailGap = compact ? 0 : 1
  const maxListRows = Math.max(1, bodyBudget - unknownBannerRows - detailGap - detailHeight)
  const listHeight = Math.min(commands.length, maxListRows)
  const bodyRows = unknownBannerRows + listHeight + detailGap + detailHeight
  return {
    compact,
    contentWidth,
    fixedChrome,
    unknownBannerRows,
    listHeight,
    detailGap,
    detailHeight,
    bodyRows,
    totalHeight: fixedChrome + bodyRows,
  }
}

export type BackgroundDetailWindow = {
  readonly lines: readonly string[]
  readonly total: number
  readonly start: number
  readonly hasScrollHint: boolean
  readonly height: number
}

export function backgroundDetailWindowOf(
  detail: readonly string[] | undefined,
  detailTop: number | undefined,
  contentWidth: number,
  maxLines: number,
): BackgroundDetailWindow {
  if (detail === undefined || detail.length === 0 || maxLines <= 0) {
    return { lines: [], total: 0, start: 0, hasScrollHint: false, height: 0 }
  }
  const wrapWidth = Math.max(6, contentWidth - 2)
  const all = detail.flatMap((line) => (line === '' ? [''] : wrap(line, wrapWidth)))
  if (all.length <= maxLines) {
    return { lines: all, total: all.length, start: 0, hasScrollHint: false, height: all.length }
  }
  const visible = Math.max(1, maxLines - 1)
  const maxStart = Math.max(0, all.length - visible)
  const start = Math.max(0, Math.min(detailTop ?? 0, maxStart))
  return {
    lines: all.slice(start, start + visible),
    total: all.length,
    start,
    hasScrollHint: true,
    height: visible + 1,
  }
}

export function backgroundDetailLayoutOf(
  picker: Picker,
  columns: number,
  rows: number,
) {
  const { compact, fixedChrome, bodyBudget } = psBudgetOf(rows)
  const contentWidth = psContentWidth(columns)
  const actionCount = Math.max(1, picker.rows.length)
  const detailGap = compact ? 0 : 1
  const maxDetailLines = Math.max(2, bodyBudget - detailGap - actionCount)
  const detail = backgroundDetailWindowOf(picker.detail, picker.detailTop, contentWidth, maxDetailLines)
  const actualGap = detail.height > 0 ? detailGap : 0
  const bodyRows = detail.height + actualGap + actionCount
  return {
    compact,
    contentWidth,
    fixedChrome,
    detail,
    detailGap: actualGap,
    bodyRows,
    totalHeight: fixedChrome + bodyRows,
  }
}

export function psOverlayHeight(
  picker: Picker,
  view: ShellView,
  columns: number,
  rows: number,
): number {
  switch (picker.source) {
    case 'collaboration-board':
      return boardLayoutOf(picker, view, columns, rows).totalHeight
    case 'background':
      return backgroundLayoutOf(view, columns, rows).totalHeight
    case 'background-detail':
      return backgroundDetailLayoutOf(picker, columns, rows).totalHeight
    default:
      return collabLayoutOf(view, columns, rows).totalHeight
  }
}
