import {
  computeReplacementDiff, hasUnifiedHunk, highlightCode, parseUnifiedDiff, parseUnifiedFiles,
  type DiffLine, type DiffModel,
} from '@magic/content'
import type { FilePatch, RichBlock, RichDiffLine, RichToken, ToolCallPayload, ToolResultPayload } from '@magic/protocol'

/** 在词级变更边界切分语法 Token，客户端直接按片段设置前景色与背景色。 */
function coloredLine(line: DiffLine, tokens: readonly RichToken[]): RichToken[] {
  const result: RichToken[] = []
  let span = 0
  let remaining = line.spans[0]?.text.length ?? 0
  for (const token of tokens) {
    let offset = 0
    while (offset < token.text.length) {
      const length = Math.min(remaining, token.text.length - offset)
      const text = token.text.slice(offset, offset + length)
      result.push({ text, role: token.role, ...(line.spans[span]!.emphasized ? { changed: true } : {}) })
      offset += length
      remaining -= length
      if (!remaining) remaining = line.spans[++span]?.text.length ?? 0
    }
  }
  return result
}

function filePatch(models: DiffModel[], path?: string): FilePatch {
  const lines: RichDiffLine[] = []
  let added = 0, removed = 0, row = 0
  for (const model of models) {
    added += model.added
    removed += model.removed
    const syntax = highlightCode(model.lines.map(line => line.text).join('\n'), path?.split('.').pop() ?? '')
    // 一组连续删除后紧接的新增与删除从首行开始对齐，多出的行独占下一行。
    let left = row, right = row
    model.lines.forEach((line, index) => {
      if (line.kind === 'del' && model.lines[index - 1]?.kind !== 'del') left = right = row
      if (line.kind !== 'add' && line.kind !== 'del') left = right = row + 1
      lines.push({
        kind: line.kind,
        row: line.kind === 'del' ? left++ : line.kind === 'add' ? right++ : row,
        ...(line.oldLine === null ? {} : { oldLine: line.oldLine }),
        ...(line.newLine === null ? {} : { newLine: line.newLine }),
        tokens: coloredLine(line, syntax[index]!),
      })
      row = Math.max(left, right)
    })
  }
  return { path, lines, added, removed }
}

export function unifiedDiffs(text: string): RichBlock[] {
  return parseUnifiedFiles(text).map(({ model, path }) => ({ kind: 'diff', patch: filePatch([model], path) }))
}

export function toolDiffs({ name, args }: ToolCallPayload, output: string, editPatch: ToolResultPayload['editPatch']): RichBlock[] {
  if (name === 'edit') {
    if (editPatch === '') return []
    // 旧历史只有调用参数，无法确定完整文件中的绝对行号。
    const models = editPatch === undefined
      ? ((args.edits ?? [args]) as readonly { old: string; new: string }[]).map(edit => computeReplacementDiff(edit.old, edit.new))
      : [parseUnifiedDiff(editPatch)]
    return [{ kind: 'diff', patch: filePatch(models, args.path as string) }]
  }
  if (name === 'write') {
    const path = args.path as string
    const content = args.content as string
    const syntax = highlightCode(content, path.split('.').pop()!)
    return [{ kind: 'diff', patch: { path, lines: syntax.map((tokens, row) => ({ kind: 'context', row, newLine: row + 1, tokens })) } }]
  }
  return name === 'exec' && hasUnifiedHunk(output) ? unifiedDiffs(output) : []
}
