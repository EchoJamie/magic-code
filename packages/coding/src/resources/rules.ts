/**
 * 项目规约 —— **来源面**：发现 · 读取 · 解析 · 去重 · 诊断。
 *
 * 契约侧为 `ProjectRules`（`@magic/protocol` / `@magic/agent-core`）。本模块只答
 * 「有什么、在哪儿、是哪一版」；「选哪些、何时送进上下文」归对话域。
 *
 * ## 四类入口（原生在前，兼容顺带）
 * 1. **目录规约**：工作区根与操作目标祖先目录里的 `AGENTS.md`，同目录无它时回退 `CLAUDE.md`；
 * 2. **原生规则**：`<root>/.magic/rules` 下的 `*.md`（支持 front-matter `paths` 限域）；
 * 3. **兼容规则**：`<root>/.claude/rules` 下的 `*.md`（同根同相对规则名以 `.magic/rules` 为准）；
 * 4. **补充来源**：用户显式配置的 `rules.sources`。
 *
 * ## 三条安全边界
 * - **只读**：仅执行目录读取与文件读取，不改权限规则、不执行脚本；
 * - **白名单隔离**：仅允许读取已注册工作区根之内与用户显式允许的 `sources`/`linkSources`；
 *   `sources` 既放行又加载正文，`linkSources` 仅放行链接目标且保持原链接作用域不变；
 * - **按需现扫**：不设全仓 watcher，不做内容 hash 或版本缓存，消费方按实际正文去重。
 */

import type { ProjectRules } from '@magic/agent-core'
import type { RulesLoad, RulesProblem } from '@magic/protocol'
import { join } from 'node:path'
import { memoDirectoryDocs, resolveSources, scanRulesDir, scanSource } from './rules/discovery.ts'
import { ancestorDirs, isAllowed, placeTarget } from './rules/scope.ts'
import { select } from './rules/select.ts'
import {
  DEFAULT_RULES_LIMITS,
  RULES_DIRS,
  type Candidate,
  type Marks,
  type Place,
  type RulesLimits,
  type RulesOptions,
} from './rules/types.ts'

export type { RulesOptions } from './rules/types.ts'

/**
 * 构造项目规约来源面。
 *
 * 构造阶段不做 I/O，扫描时机完全由调用方控制。
 */
export function createProjectRules(options: RulesOptions): ProjectRules {
  const limits: RulesLimits = { ...DEFAULT_RULES_LIMITS, ...options.limits }

  return {
    load: async (targets, signal) => await load(options, limits, targets, signal),
  }
}

async function load(
  options: RulesOptions,
  limits: RulesLimits,
  targets: readonly string[],
  signal?: AbortSignal,
): Promise<RulesLoad> {
  const workspace = options.workspace
  const roots = workspace.roots()
  const declared = workspace.declaredRoots()
  const problems: RulesProblem[] = []

  // 完整性标记必须先于 `resolveSources` 创建，使未归位的 `sources` 也能置位 `truncated`
  const marks: Marks = {
    truncated: false,
    signal:
      options.signal === undefined
        ? signal
        : signal === undefined
          ? options.signal
          : AbortSignal.any([options.signal, signal]),
  }
  marks.signal?.throwIfAborted()

  const rawSources = typeof options.sources === 'function' ? options.sources() : (options.sources ?? [])
  const rawLinkSources = typeof options.linkSources === 'function' ? options.linkSources() : (options.linkSources ?? [])
  const sources = await resolveSources(rawSources, 'sources', problems, marks)
  const linkSources = await resolveSources(rawLinkSources, 'linkSources', problems, marks)
  const allowed = (real: string): boolean =>
    isAllowed(real, roots, declared, [...sources, ...linkSources])

  const candidates: Candidate[] = []
  const directoryDocs = memoDirectoryDocs(problems)

  // ① 各根一级——目录规约 ＋ 两个规则目录
  for (const [index, root] of roots.entries()) {
    candidates.push(...(await directoryDocs(root, root, index)))
    for (const { segment, kind } of RULES_DIRS) {
      candidates.push(
        ...(await scanRulesDir(join(root, segment, 'rules'), root, kind, index, problems, allowed, marks)),
      )
    }
  }

  // ② 操作目标的祖先目录——近目录约定仅细化其子树，沿目标向上走到根为止
  const places: Place[] = []
  for (const raw of targets) {
    const place = placeTarget(raw, workspace, roots, declared)
    if (place === undefined) continue
    places.push(place)

    for (const dir of await ancestorDirs(place.absolute, place.root)) {
      candidates.push(...(await directoryDocs(dir, place.root, roots.indexOf(place.root))))
    }
  }

  // ③ 用户显式配置的补充来源
  for (const source of sources) {
    candidates.push(...(await scanSource(source, roots, roots.length, problems, marks)))
  }

  return await select({ candidates, places, limits, problems, allowed, marks })
}
