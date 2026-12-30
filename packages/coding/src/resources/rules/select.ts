/**
 * 候选规约的筛选与装配 —— 原生占位、物理/同名去重、白名单、配额限流、读取解析与条件过滤排序。
 */

import type { ProjectRule, RulesLoad, RulesProblem } from '@magic/protocol'
import { readFile, realpath, stat } from 'node:fs/promises'
import { parseDocument } from './frontmatter.ts'
import { gone, reasonOf } from './fs-helpers.ts'
import { applies, compareLoaded, identityOf } from './scope.ts'
import type { Candidate, Loaded, Marks, Place, RulesLimits } from './types.ts'

export async function select(input: {
  readonly candidates: readonly Candidate[]
  readonly places: readonly Place[]
  readonly limits: RulesLimits
  readonly problems: RulesProblem[]
  readonly allowed: (real: string) => boolean
  readonly marks: Marks
}): Promise<RulesLoad> {
  const { candidates, places, limits, problems, allowed, marks } = input
  const loaded: Loaded[] = []
  /** 物理同源去重——真路径 ＋ 实际范围（范围不同视为两条独立规则）。 */
  const seen = new Set<string>()
  /** 同根同名去重——`<root> <ruleKey>` → 已收下的那一条。 */
  const seenRule = new Map<string, Candidate>()
  let truncated = marks.truncated
  let bytes = 0

  /**
   * 原生占位——在解析与物理去重之前按文件项存在性锁住 `.magic/rules` 的同根同名规则键。
   * 即使原生文档损坏、断链或与兼容规则互链为同一实体，也禁止 `.claude/rules` 同名项静默顶替。
   */
  const nativeKeys = new Set<string>()
  for (const candidate of candidates) {
    marks.signal?.throwIfAborted()
    if (candidate.kind !== 'magic-rules' || candidate.ruleKey === null) continue
    nativeKeys.add(`${candidate.root ?? ''} ${candidate.ruleKey}`)
  }

  for (const candidate of candidates) {
    marks.signal?.throwIfAborted()
    if (loaded.length >= limits.maxDocuments) {
      problems.push({
        path: candidate.file,
        kind: 'error',
        message: `规约份数已达上限 ${limits.maxDocuments}——从这一份起不再加载（这里报的正是没读进来的那些）`,
      })
      truncated = true
      break
    }

    let real: string
    try {
      real = await realpath(candidate.file)
    } catch (error) {
      // 断链（ENOENT/ENOTDIR）已在发现面报过诊断；权限/路径等非缺席错误需补报并置截断位
      if (!gone(error)) {
        if (!problems.some((problem) => problem.path === candidate.file)) {
          problems.push({
            path: candidate.file,
            kind: 'error',
            message: `这一份读不动（取不到真身）——${reasonOf(error)}`,
          })
        }
        truncated = true
      }
      continue
    }

    const key = candidate.ruleKey === null ? undefined : `${candidate.root ?? ''} ${candidate.ruleKey}`

    // 原生占位检查必须在物理去重之前执行，避免兼容软链指向同实体时被静默吞掉而缺少取舍诊断
    if (key !== undefined && candidate.kind === 'claude-rules' && nativeKeys.has(key)) {
      const native = candidates.find(
        (other) => other.kind === 'magic-rules' && `${other.root ?? ''} ${other.ruleKey ?? ''}` === key,
      )
      problems.push({
        path: candidate.file,
        kind: 'choice',
        message:
          `同根同名：这个名字已经归 Magic 的那一份（${native?.name ?? key}）——` +
          `本条按「原生优先」不加载`,
      })
      continue
    }

    const identity = identityOf(real, candidate.root, candidate.scope)
    if (seen.has(identity)) continue
    seen.add(identity)

    const winner = key === undefined ? undefined : seenRule.get(key)
    if (key !== undefined && winner !== undefined) {
      problems.push({
        path: candidate.file,
        kind: 'choice',
        message:
          `同根同名：这一份与 ${winner.name} 重复——按「原生优先」，本条不加载`,
      })
      continue
    }

    if (!allowed(real)) {
      problems.push({
        path: candidate.file,
        kind: 'error',
        message:
          `指向工作区之外的符号链接（真身 ${real}）——未加载。要读它，` +
          `请把这个真身写进配置的 rules.linkSources`,
      })
      continue
    }

    let size: number
    try {
      size = (await stat(real)).size
    } catch (error) {
      problems.push({ path: candidate.file, kind: 'error', message: `这一份读不动（取不到状态）——${reasonOf(error)}` })
      truncated = true
      continue
    }
    if (size > limits.maxDocumentBytes) {
      problems.push({
        path: candidate.file,
        kind: 'error',
        message: `超过单份上限 ${limits.maxDocumentBytes} 字节（实际 ${size}）——未加载`,
      })
      continue
    }
    if (bytes + size > limits.maxTotalBytes) {
      problems.push({
        path: candidate.file,
        kind: 'error',
        message: `规约总量已达上限 ${limits.maxTotalBytes} 字节——从这一份起不再加载`,
      })
      truncated = true
      break
    }

    let text: string
    try {
      text = await readFile(real, 'utf8')
    } catch (error) {
      problems.push({ path: candidate.file, kind: 'error', message: `读不到：${reasonOf(error)}` })
      truncated = true
      continue
    }

    const parsed = parseDocument(text, candidate.kind)
    if (parsed.problem !== undefined) {
      problems.push({ path: candidate.file, kind: 'error', message: parsed.problem })
      continue
    }

    bytes += size
    if (key !== undefined) seenRule.set(key, candidate)

    const patterns = parsed.patterns ?? []
    const rule: ProjectRule = {
      kind: candidate.kind,
      path: real,
      root: candidate.root,
      scope: candidate.scope,
      paths: patterns,
      name: candidate.name,
      text: parsed.body,
    }

    loaded.push({ rule, conditions: patterns, order: candidate.order })
  }

  // 无条件规则始终送达；带 `paths` 的条件规则仅在命中本次至少一个目标时送达
  const applicable = loaded.filter(
    (entry) => entry.conditions.length === 0 || places.some((place) => applies(entry, place)),
  )

  return {
    documents: applicable.sort(compareLoaded).map((entry) => entry.rule),
    problems,
    truncated,
  }
}
