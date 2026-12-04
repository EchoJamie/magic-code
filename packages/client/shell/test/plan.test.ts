/**
 * 步骤清单的**行账**（2026-12-04 重写后的判据）——纯函数那一层。
 *
 * 两处都在这儿钉住，因为它们是**别处都拿不到的两笔账**：
 * - **预算**：动态区的余量怎么分给回复与清单（分错就是「清单把正文挤没了」）；
 * - **滑窗**：放不下时显示哪几步——以正在做的那一步为中心，谁也不进省略号。
 *
 * 屏上长什么样（方块、颜色、呼吸）不在这条路上——那要看帧（`plan-interaction.test.ts`）。
 */

import { describe, expect, test } from 'bun:test'
import type { PlanNote, PlanStep } from '@magic/contracts'
import {
  PLAN_KEEP_LINES,
  planBlockOf,
  planBudgetOf,
  planSlice,
} from '../src/boards/conversation/plan.ts'

// ══ 预算：给回复留够，其余给清单 ═════════════════════════════════════

describe('动态区余量的分配', () => {
  test('余量比「留给回复的那几行」还少时，清单一行都不占', () => {
    expect(planBudgetOf(0)).toBe(0)
    expect(planBudgetOf(1)).toBe(0)
    expect(planBudgetOf(PLAN_KEEP_LINES)).toBe(0)
  })

  test('扣掉留给回复的那几行，剩下的全给清单', () => {
    expect(planBudgetOf(10)).toBe(10 - PLAN_KEEP_LINES)
    expect(planBudgetOf(40)).toBe(40 - PLAN_KEEP_LINES)
  })
})

// ══ 滑窗：以当前步骤为中心 ═══════════════════════════════════════════

const stepsOf = (...specs: readonly (readonly [string, PlanStep['status']])[]): PlanStep[] =>
  specs.map(([text, status]) => ({ text, status }))

describe('滑窗：以正在做的那一步为中心', () => {
  const steps = stepsOf(
    ['步骤一', 'completed'],
    ['步骤二', 'completed'],
    ['步骤三', 'in_progress'],
    ['步骤四', 'pending'],
    ['步骤五', 'pending'],
    ['步骤六', 'pending'],
  )

  test('放得下 ⇒ 全显（room ＝ 总预算扣头行与表头）', () => {
    expect(planSlice(steps, 7).map((row) => row.at)).toEqual([0, 1, 2, 3, 4, 5])
  })

  test('放不下 ⇒ 当前一步在窗内、尽量居中（上面是做完的，下面是还没开始的）', () => {
    // room 4：当前是 at 2，start ＝ 2 − 1 ＝ 1——上面留 1 行做完的、下面 3 行没开始
    const five = planSlice(steps, 4)
    expect(five.map((row) => row.at)).toEqual([1, 2, 3, 4])

    // room 3：start ＝ 2 − 1 ＝ 1——当前一步（at 2）在中间
    const four = planSlice(steps, 3)
    expect(four.map((row) => row.at)).toEqual([1, 2, 3])
  })

  test('当前一步靠后 ⇒ 窗夹住末端，但当前一步永远在窗内', () => {
    const late = stepsOf(
      ['步骤一', 'completed'],
      ['步骤二', 'completed'],
      ['步骤三', 'completed'],
      ['步骤四', 'completed'],
      ['步骤五', 'in_progress'],
    )

    const rows = planSlice(late, 3)
    expect(rows.map((row) => row.at)).toEqual([2, 3, 4])
    expect(rows.some((row) => row.status === 'in_progress')).toBe(true)
  })

  test('没有进行中 ⇒ 按状态分：未开始看第一条，已结束看最后一条', () => {
    // 未开始（全 pending）⇒ 以第一条为中心——接下来要做的就是「步骤一」
    const fresh = planSlice(stepsOf(...Array.from({ length: 6 }, (_u, i) => [`步骤${i + 1}`, 'pending'] as const)), 3)
    expect(fresh.map((row) => row.at)).toEqual([0, 1, 2])

    // 停在半路（前面完成、后面还没开始，但进行中那格还没标上）⇒ 以第一条 pending 为中心
    const stalled = planSlice(stepsOf(
      ['步骤一', 'completed'],
      ['步骤二', 'completed'],
      ['步骤三', 'pending'],
      ['步骤四', 'pending'],
    ), 3)
    expect(stalled.map((row) => row.at)).toEqual([1, 2, 3])

    // 已结束（全 completed）⇒ 以最后一条为中心——视线停在进展的末尾
    const allDone = steps.map((one) => ({ text: one.text, status: 'completed' as const }))

    const rows = planSlice(allDone, 3)
    expect(rows.map((row) => row.at)).toEqual([3, 4, 5])
  })

  test('room 给不出（room ≤ 0）⇒ 一行都不画', () => {
    expect(planSlice(steps, 0)).toEqual([])
  })

  test('每行带着自己的 at／status／text（渲染层照画，不再认第几行）', () => {
    const rows = planSlice(steps, 4)

    expect(rows[0]).toEqual({ at: 1, status: 'completed', text: '步骤二' })
    expect(rows[1]).toEqual({ at: 2, status: 'in_progress', text: '步骤三' })
  })
})

// ══ 一整块清单：头行恒占一行，高度是账也是屏 ═════════════════════════

describe('清单那一块', () => {
  const plan = (steps: PlanStep[]): PlanNote => ({ steps, notes: '' })

  test('放得下 ⇒ 全显；高度 ＝ 头行 1 ＋ 步骤数（账与屏同一个数）', () => {
    const block = planBlockOf({ plan: plan(stepsOf(['一步', 'in_progress'])), collapsed: false, budget: 20 })

    expect(block.height).toBe(3) // 空行 1 ＋ 头行 1 ＋ 步骤 1
    expect(block.hasRunning).toBe(true)
  })

  test('放不下 ⇒ height ＝ 头行 1 ＋ 窗内行数（当前一步在窗内）', () => {
    const block = planBlockOf({ plan: plan(stepsOf(['一', 'completed'], ['二', 'in_progress'], ['三', 'pending'], ['四', 'pending'])), collapsed: false, budget: 4 })

    expect(block.height).toBe(4)
    // budget 3 ⇒ room 2：当前是 at 1，start ＝ 1 − 0 ＝ 1
    expect(block.rows.filter((row) => row.kind === 'step').map((row) => row.at)).toEqual([1, 2])
    expect(block.rows.some((row) => row.kind === 'step' && row.status === 'in_progress')).toBe(true)
  })

  test('收起 ⇒ 只剩头行（把手在渲染层），清单自己不占行、不呼吸', () => {
    const block = planBlockOf({ plan: plan(stepsOf(['一', 'in_progress'])), collapsed: true, budget: 20 })

    expect(block.height).toBe(2)
    expect(block.rows).toEqual([])
    expect(block.hasRunning).toBe(false)
  })

  test('没有清单 / 没地方 ⇒ 空块（不占位）', () => {
    expect(planBlockOf({ plan: null, collapsed: false, budget: 20 }).height).toBe(0)
    expect(planBlockOf({ plan: plan([]), collapsed: false, budget: 20 }).height).toBe(0)
    expect(planBlockOf({ plan: plan(stepsOf(['一', 'pending'])), collapsed: false, budget: 0 }).height).toBe(0)
  })

  test('budget 挤不出步骤行（只剩头行）⇒ 不画清单（全让给回复）', () => {
    expect(planBlockOf({ plan: plan(stepsOf(['一', 'pending'])), collapsed: false, budget: 1 }).height).toBe(0)
  })
})

// ══ 呼吸（motion 那一支——判据留在这儿，别处不重复）═════════════════

import { BREATH_MS, breathColor, breathOf } from '../src/motion.ts'

describe('进行中那一格的呼吸', () => {
  test('一轮两秒；两端最暗、中点最亮', () => {
    expect(breathOf(0)).toBe(0)
    expect(breathOf(BREATH_MS / 2)).toBe(1)
    expect(breathOf(BREATH_MS)).toBe(0)
  })

  test('按轮循环（此刻取模，跨多少轮都一样）', () => {
    expect(breathOf(BREATH_MS + BREATH_MS / 4)).toBeCloseTo(breathOf(BREATH_MS / 4), 6)
  })

  test('半个周期里单调（不是闪，是渐变）', () => {
    const rising = [0, 200, 400, 600, 800, 1000].map((at) => breathOf(at))
    expect([...rising].sort((left, right) => left - right)).toEqual(rising)
  })

  test('亮度 1 ＝ 原色本身（不呼吸的那些状态用的就是原色）', () => {
    expect(breathColor('#e5c07b', 1)).toBe('#e5c07b')
  })

  test('亮度 0 ＝ 压暗的那一档——「轻微」：不熄灭、也不闪', () => {
    const dim = breathColor('#e5c07b', 0)

    expect(dim).toMatch(/^#[0-9a-f]{6}$/)
    expect(dim).not.toBe('#e5c07b')
    // 每一路都还在（不是黑色、也不是只剩一路）
    expect(dim).not.toBe('#000000')
  })

  test('认不出的色原样返回（不编一个拼出来的颜色）', () => {
    expect(breathColor('red', 0.5)).toBe('red')
    expect(breathColor('', 0.5)).toBe('')
  })
})
