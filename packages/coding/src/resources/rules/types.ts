/**
 * 项目规约来源面的共享领域类型、常量与候选构造。
 */

import type { ProjectRule } from '@magic/protocol'
import { sep } from 'node:path'
import type { WorkspaceService } from '../../ports.ts'

/**
 * 一次读取的上限——超了报 `problems` 并停下，不静默截断。
 *
 * 本面在每次模型调用与每次工具预查各跑一遍，三个阈值分别限制单份大小、总份数与总字节数。
 */
export type RulesLimits = {
  readonly maxDocuments: number
  readonly maxDocumentBytes: number
  readonly maxTotalBytes: number
}

/** 缺省上限——够常规规约树使用，同时保证单次扫描耗时有界。 */
export const DEFAULT_RULES_LIMITS: RulesLimits = {
  maxDocuments: 64,
  maxDocumentBytes: 128 * 1024,
  maxTotalBytes: 512 * 1024,
}

/** 装配期构造入参——根视图 ＋ 用户显式点名的补充来源 ＋ 上限覆盖位（测试用）。 */
export type RulesOptions = {
  /** 工作区（根的两张表都在它手上——落点判定与执行域同源）。 */
  readonly signal?: AbortSignal
  readonly workspace: WorkspaceService
  /**
   * 用户显式配置的补充来源（`rules.sources`，`~` 已由配置加载器展开）——
   * 绝对路径，文件或目录。缺省为空；正文会被读进来送进上下文。
   * 支持传入动态读取函数，使配置热更新后下一次加载立即生效。
   */
  readonly sources?: readonly string[] | (() => readonly string[])
  /**
   * 允许规约符号链接跟出去读的落点（`rules.linkSources`）——绝对路径，文件或目录。
   * 缺省为空。仅放行读取来源，不把正文作为规约加载，作用范围仍按链接所在位置判定。
   * 支持传入动态读取函数，使配置热更新后下一次加载立即生效。
   */
  readonly linkSources?: readonly string[] | (() => readonly string[])
  /** 上限覆盖位——缺省 `DEFAULT_RULES_LIMITS`（测试覆盖超限路径时使用）。 */
  readonly limits?: Partial<RulesLimits> | undefined
}

/** 目录规约的两个文件名——Magic 原生入口在前，兼容回退在后（次序即优先级）。 */
export const DIRECTORY_DOCS = ['AGENTS.md', 'CLAUDE.md'] as const

/** 规则文档目录的两个入口——原生在前（次序即优先级）。 */
export const RULES_DIRS = [
  { segment: '.magic', kind: 'magic-rules' },
  { segment: '.claude', kind: 'claude-rules' },
] as const

/** 候选——尚未读取、尚未去重的一条潜在规约。 */
export type Candidate = {
  readonly kind: ProjectRule['kind']
  /** 发现路径（可能是软链接；真身份由 `realpath` 确定）。 */
  readonly file: string
  readonly root: string | null
  /** 作用目录——目录规约是它所在的目录；规则文档是所属根。 */
  readonly scope: string | null
  /** 相对所属根的写法（诊断与抬头用）。 */
  readonly name: string
  /**
   * 同根同名的判据（仅规则文档有）——相对规则目录的写法。
   * `.magic/rules/frontend/react.md` 与 `.claude/rules/frontend/react.md`
   * 通过相对规则名对照为同一条规则的两个入口。
   */
  readonly ruleKey: string | null
  /** 排序键——[根序, 作用深度, 来源序, 名字]。 */
  readonly order: readonly [number, number, number, string]
}

/**
 * 呈现在材料里的次序——按根分块，根内由外向内，同深度按来源序（原生在前）、再按名字。
 */
export const KIND_RANK: Readonly<Record<ProjectRule['kind'], number>> = {
  agents: 0,
  'claude-md': 1,
  'magic-rules': 2,
  'claude-rules': 3,
  source: 4,
}

/** 已读取的一条规约及其适用条件（条件仅用于内部筛选，消费者只拿到适用文档）。 */
export type Loaded = {
  readonly rule: ProjectRule
  /** 生效模式（根相对）；空数组表示无条件（会话开局即送）。 */
  readonly conditions: readonly string[]
  readonly order: Candidate['order']
}

/** 用户显式配置的一处落点（已 `realpath`），`sources` 与 `linkSources` 共用形态。 */
export type Source = { readonly real: string; readonly isDir: boolean }

/** 两份配置名册在诊断里的自称，与配置键名一致。 */
export type SourceBook = 'sources' | 'linkSources'

/**
 * 扫描完整性与取消信号标记——发现面漏看时就地置位，最终并入 `RulesLoad.truncated`。
 *
 * 置位来源：
 * - `walk` 超过 32 层深度上限；
 * - 扫描入口遇到非 `ENOENT`/`ENOTDIR` 的读取错误（见 `tryLook`）；
 * - `rules.sources` 中的条目未能归位（`linkSources` 仅是许可，不置位）。
 */
export type Marks = { truncated: boolean; signal: AbortSignal | undefined }

/** 一个目标路径归位后的结果——所属根、规范绝对路径、相对根路径。 */
export type Place = {
  readonly root: string
  /** 归到根规范形底下的绝对路径。 */
  readonly absolute: string
  /** 相对所属根路径（`paths` 模式比对基准）。 */
  readonly relative: string
}

export function candidateOf(
  kind: ProjectRule['kind'],
  file: string,
  root: string | null,
  scope: string | null,
  rootIndex: number,
  name: string,
  ruleKey: string | null = null,
): Candidate {
  return {
    kind,
    file,
    root,
    scope,
    name,
    ruleKey,
    order: [rootIndex, name.split(sep).length, KIND_RANK[kind], name],
  }
}
