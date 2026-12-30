/**
 * 规约文档解析 —— front-matter 切分、YAML 解析与 `paths` 模式校验展开。
 *
 * 目录规约（`AGENTS.md` / `CLAUDE.md`）整篇照收，不解析头部；
 * 规则文档（`magic-rules` / `claude-rules` / `source`）严格校验 front-matter：
 * 仅允许 `paths` 键，任何语法错误、未知键或非法模式一律报错退回，绝不静默降级为无条件生效。
 */

import type { ProjectRule } from '@magic/protocol'
import { expandPatterns } from '../patterns.ts'
import { reasonOf } from './fs-helpers.ts'

export type ParsedDocument = {
  readonly body: string
  /** `undefined` 表示无条件生效。 */
  readonly patterns: readonly string[] | undefined
  /** 非 `undefined` 表示该份不加载（读不懂的不生效，绝不降级成更宽范围）。 */
  readonly problem: string | undefined
}

/** 解析规约文档的正文与可选 `paths` 条件列表。 */
export function parseDocument(text: string, kind: ProjectRule['kind']): ParsedDocument {
  if (kind === 'agents' || kind === 'claude-md') return { body: text, patterns: undefined, problem: undefined }

  const front = splitFrontMatter(text)
  if (front.problem !== undefined) return fail(front.problem)
  if (front.value === undefined) return { body: text, patterns: undefined, problem: undefined }

  let value: unknown
  try {
    value = Bun.YAML.parse(front.value)
  } catch (error) {
    return fail(`front-matter 读不懂（YAML）：${reasonOf(error)}`)
  }

  // 空 front-matter（只有两条 `---`）等同于未声明任何条件
  if (value === null || value === undefined) return { body: front.body, patterns: undefined, problem: undefined }

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(
      `front-matter 得是一组「键: 值」，读到的是${Array.isArray(value) ? '一个列表' : `「${String(value)}」`}` +
        `——本文件只认 \`paths\``,
    )
  }

  const fields = value as Record<string, unknown>
  const strange = Object.keys(fields).filter((key) => key !== 'paths')
  if (strange.length > 0) {
    return fail(`front-matter 里有不认识的键「${strange.join(' / ')}」——只认 \`paths\`（写错的键名不会被猜中）`)
  }

  const declared = fields['paths']
  if (declared === undefined) return { body: front.body, patterns: undefined, problem: undefined }
  // `paths:` 后为空时 YAML 解析为 `null`，与 `paths: []` 同按空列表报错
  if (declared === null || (Array.isArray(declared) && declared.length === 0)) {
    return fail('`paths:` 给了空列表——要么整条不写（＝无条件生效），要么给至少一条模式')
  }
  if (!Array.isArray(declared)) {
    return fail(
      '`paths:` 只认列表写法——上面一行 `paths:`，下面一行一条 `- 模式`；' +
        '一行写完用 `["模式", "模式"]` 也行。收到的是一个单独的值',
    )
  }
  const patterns: string[] = []
  for (const entry of declared) {
    if (typeof entry !== 'string') {
      return fail(`paths 里的这一项不是路径（${JSON.stringify(entry)}）——每一项都得是字符串`)
    }
    const expanded = expandPatterns(entry)
    if (!expanded.ok) return fail(`paths 里的模式不成立：${expanded.reason}`)
    patterns.push(...expanded.patterns)
  }

  return { body: front.body, patterns, problem: undefined }
}

function fail(problem: string): ParsedDocument {
  return { body: '', patterns: undefined, problem }
}

/**
 * 切分 front-matter——仅在首行严格为 `---` 时识别。
 * 若首行为 `---` 但缺少收尾 `---`，显式报错而不是静默当正文收下，避免 `paths` 无声失效。
 */
function splitFrontMatter(text: string): {
  readonly value: string | undefined
  readonly body: string
  readonly problem: string | undefined
} {
  const lines = text.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return { value: undefined, body: text, problem: undefined }

  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() !== '---') continue
    return {
      value: lines.slice(1, index).join('\n'),
      body: lines.slice(index + 1).join('\n').replace(/^\n+/, ''),
      problem: undefined,
    }
  }

  return {
    value: undefined,
    body: '',
    problem: 'front-matter 没闭合——头一行是 `---`，往下再没有第二条 `---`（补上收尾那条，或把开头这条删掉）',
  }
}
