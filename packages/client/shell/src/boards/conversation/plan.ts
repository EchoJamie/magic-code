/**
 * 外壳 · 步骤清单的**行账**（2026-12-04 重写）——纯函数，不认识 Ink。
 *
 * 规则只有两条（用户定稿）：
 * - **放得下就全显**；
 * - **放不下就以「正在做的那一步」为中心取窗**：当前一步永远在窗内、尽量居中——
 *   上面是刚做完的、下面是还没开始的，谁也不会被藏进省略号里。**没有翻页**：
 *   窗自动跟着当前步骤走（Mac 键盘没有 PgUp/PgDn，也不养第二套翻页）。
 *
 * **不折行、不截断**：步骤是陈述性短句，字符可控（用户明示）——一行就是一步。
 * 不再为「万一超宽」养折行/视口/翻页那台机器：它的账与屏分家正是 12-04 渲染
 * 碎片的根源（U31 一族的老账随之了结——这一条不再被清单触发）。
 *
 * Ctrl+T 收起兜底保留：收起时只剩头行（渲染层画）。
 *
 * 头行（`Plan N/M · Ctrl+T`）**恒占一行**、由渲染层画，它**上面还有一行与记录区隔开的
 * 空行**（2026-12-04 用户定的呼吸间隙）——故这里的 `height` 恒含这两行：账与屏同一个数，
 * 别处别再数一遍。
 */

import type { PlanNote, PlanStep } from '@magic/contracts'

// ══ 预算：动态区的余量怎么分 ══════════════════════════════════════════

/**
 * **步骤退一级的列数**——目标顶格当表头，步骤整块右移这一级（排版，不引入父子树）。
 */
export const PLAN_INDENT = 2

/**
 * **给当前回复留几行**（设计 · 终端投影与布局：剩余空间**至少为当前回复保留 3 行**
 * （不足时取实际余量），其余给清单）。
 *
 * ⚠️ 余量不够 3 行时**清单一行都不画**（`planBudgetOf` 给 0），全留给回复。
 */
export const PLAN_KEEP_LINES = 3

/** 清单最多能占几行——动态区余量扣掉留给回复的那几行，可能为负（负即 0）。 */
export function planBudgetOf(rest: number): number {
  if (rest <= PLAN_KEEP_LINES) return 0
  return rest - PLAN_KEEP_LINES
}

// ══ 一块清单：窗内步骤、高度、呼吸 ════════════════════════════════════

/** 滑窗里的一行步骤（滑窗只产步骤行，不带 kind）。 */
export type PlanStepRow = {
  /** 第几条步骤（从 0 起）——渲染色与用例据它认「这是哪一步」。 */
  readonly at: number
  readonly status: PlanStep['status']
  readonly text: string
}

/** 窗内一行——渲染层照画。目标顶格无记号（表头），步骤退一级带 glyph。 */
export type PlanBlockRow =
  | { readonly kind: 'goal'; readonly text: string }
  | ({ readonly kind: 'step' } & PlanStepRow)

/** 一块清单：窗内行 ＋ 总高（含头行）＋ 呼吸判据。 */
export type PlanBlock = {
  readonly rows: readonly PlanBlockRow[]
  /** 渲染总行数＝与记录区隔开的空行 1 ＋ 头行 1 ＋ goal（有则 1）＋ 步骤数；收起＝2；没清单/没地方＝0。 */
  readonly height: number
  /**
   * 画出来的行里有没有进行中的一步——呼吸跟着**真画出来的行**走：当前一步翻出窗
   * （被更近的更新顶掉）之后，屏上不该还有一格在暗一档亮一档地动。
   */
  readonly hasRunning: boolean
}

const EMPTY: PlanBlock = { rows: [], height: 0, hasRunning: false }

/**
 * 以「当前步骤」为中心取一窗——`budget` 是**含头行**的总行预算。
 *
 * 当前一步 = 正在进行的那条；没有进行中（全做完/全没开始）就取最后一条——
 * 视线停在进展的末尾。窗起点让它尽量居中，两端夹住不越界。
 */
export function planSlice(steps: readonly PlanStep[], room: number): readonly PlanStepRow[] {
  if (room <= 0) return []
  if (steps.length <= room) {
    return steps.map((step, at) => ({ at, status: step.status, text: step.text }))
  }

  const found = steps.findLastIndex((step) => step.status === 'in_progress')
  // 没有进行中时按状态分：有 pending（未开始 / 停在半路）⇒ 视线停在**接下来要做的那条**
  // （第一条 pending）；全 completed（已结束）⇒ 视线停在进展的末尾（最后一条）。
  const firstPending = steps.findIndex((step) => step.status === 'pending')
  const current = found !== -1 ? found : firstPending !== -1 ? firstPending : steps.length - 1
  const start = Math.max(0, Math.min(current - Math.floor((room - 1) / 2), steps.length - room))
  return steps.slice(start, start + room).map((step, offset) => ({
    at: start + offset,
    status: step.status,
    text: step.text,
  }))
}

/** 一整块清单——布局与高度同在这一处，渲染层只画不算。 */
export function planBlockOf(input: {
  readonly plan: PlanNote | null
  readonly collapsed: boolean
  readonly budget: number
}): PlanBlock {
  const steps = input.plan?.steps ?? []
  if (steps.length === 0 || input.budget <= 0) return EMPTY

  // 收起：只剩头行（把手在渲染层）＋ 与记录区之间的那行空行，清单自己不占行。
  if (input.collapsed) return { rows: [], height: 2, hasRunning: false }

  // 目标是表头：顶格一行（有目标才占，不留空表头）；剩余归步骤窗。
  const hasGoal = input.plan?.goal !== undefined && input.plan.goal !== ''
  const rows: PlanBlockRow[] = hasGoal ? [{ kind: 'goal', text: input.plan.goal }] : []
  rows.push(...planSlice(steps, input.budget - 2 - (hasGoal ? 1 : 0)).map((row) => ({ kind: 'step', ...row }) as PlanBlockRow))

  if (rows.length === (hasGoal ? 1 : 0)) return EMPTY

  return {
    rows,
    height: 2 + rows.length,
    hasRunning: rows.some((row) => row.kind === 'step' && row.status === 'in_progress'),
  }
}
