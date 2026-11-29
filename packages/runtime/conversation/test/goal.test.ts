import { describe, test, expect } from 'bun:test'
import type { GoalObject, GoalVerdict } from '@magic/contracts'

/** 环回夹具：合成 goal 判决器（零付费）——不走真实模型，直接给判决。 */
type FakeJudge = (goal: GoalObject, feedback: string, labels: readonly string[]) => GoalVerdict

function fakeJudge(table: readonly { readonly hint: string; readonly verdict: GoalVerdict }[]): FakeJudge {
  return (_goal, feedback) => {
    for (const row of table) { if (feedback.includes(row.hint)) return { ...row.verdict, at: 1000 } }
    return { at: 100, verdict: 'end', cause: 'needs-you', reason: '（兜底）' }
  }
}

const goal: GoalObject = { text: '完成重构', setAt: 0 }

describe('A4 · /goal 轮末判决器判据', () => {
  test('伪等待：自报剩余工作＋请求许可 → 判继续', () => {
    const verdict = fakeJudge([{ hint: '剩余 3 个未完成项', verdict: { at: 0, verdict: 'continue', reason: '推进未完成项' } }])(
      goal, '主体完成了，剩余 3 个未完成项——要继续吗', ['工作图：未展开'],
    )
    expect(verdict.verdict).toBe('continue')
  })

  test('真等待：下一步无可推进项、缺的东西只有用户能给 → 判结束 needs-you', () => {
    const verdict = fakeJudge([{ hint: '等你选 A 或 B', verdict: { at: 0, verdict: 'end', cause: 'needs-you', reason: '等你对方案 A/B 取舍' } }])(
      goal, '两条路线已列出，等你选 A 或 B', ['工作图：未展开'],
    )
    expect(verdict.verdict).toBe('end')
    expect(verdict.cause).toBe('needs-you')
  })

  test('开工确认等待 → 判结束 needs-you（第零问）', () => {
    const verdict = fakeJudge([{ hint: '请核对后开始', verdict: { at: 0, verdict: 'end', cause: 'needs-you', reason: '等你核对工作图' } }])(
      goal, '工作图已画好，请核对后开始', ['存在未核对工作图'],
    )
    expect(verdict.verdict).toBe('end')
    expect(verdict.cause).toBe('needs-you')
  })

  test('声称全部完成且差距闭合 → 判结束 done', () => {
    const verdict = fakeJudge([{ hint: '全部测试通过', verdict: { at: 0, verdict: 'end', cause: 'done', reason: '目标达成' } }])(
      goal, '重构完成，全部测试通过', ['工作图：未展开'],
    )
    expect(verdict.verdict).toBe('end')
    expect(verdict.cause).toBe('done')
  })

  test('声称完成但差距未闭合 → 判继续并指出差距', () => {
    const verdict = fakeJudge([{ hint: '测试还没跑', verdict: { at: 0, verdict: 'continue', reason: '测试还没跑' } }])(
      goal, '代码改好了（测试还没跑）', ['工作图：未展开'],
    )
    expect(verdict.verdict).toBe('continue')
  })
})

describe('goal 判决器：真等待 vs 伪等待', () => {
  test('真等待：说得出等什么具体东西', () => {
    const verdict = fakeJudge([{ hint: '等你选', verdict: { at: 0, verdict: 'end', cause: 'needs-you', reason: '等你对方案 A/B 取舍' } }])(
      goal, '方案 A 和 B 都可行，等你选', ['工作图：未展开'],
    )
    expect(verdict.reason).toContain('A/B')
  })

  test('伪等待：只说「等你的指示」，继续推进', () => {
    const verdict = fakeJudge([{ hint: '等你的指示', verdict: { at: 0, verdict: 'continue', reason: '推进剩余项' } }])(
      goal, '主体完成，等你的指示', ['工作图：未展开'],
    )
    expect(verdict.verdict).toBe('continue')
  })
})
