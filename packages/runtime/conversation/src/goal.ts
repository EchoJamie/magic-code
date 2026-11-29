/**
 * /goal 外部观测监工（锚定 v1.6/v1.7）——goal 的持久面读写与轮末判决。
 *
 * ## 定位（与 plan.goal 是两种东西）
 *
 * - `plan.goal` 是模型自维护的**中程自律**（每请求注入执行者上下文，`withPlan`）；
 * - `/goal` 是**外部观测手段**：目标**不注入执行者上下文**，由外部判决器在轮末
 *   代替人的角色做进度判定与推进。
 *
 * ## 判决器（轮末）
 *
 * 触发：主会话某轮**收束**且**回到等待输入之前**（用户/排队输入在先——用户在场时不代跑）。
 * 输入＝goal＋本轮收尾反馈＋薄事实标签；输出两态（继续｜结束（附注记）），done/needs-you
 * 归类在机制侧。**继续** → 以判决注记合成一条输入继续跑（外部判决器代替人的角色）；
 * **结束** → goal.changed 事件带 lastVerdict，外壳呈现。
 *
 * 三条护栏照 `@magic/model` 的 `distill.ts` 与 `session-title.ts` 同法：
 * 1. **不带任何工具**（结构上发不出工具调用）；
 * 2. **不是会话的一轮**（不消耗协调者轮次；判决记录落 goal 持久面，不落对话条目流）；
 * 3. **网关由装配给**（与压缩摘要同路：`continuationGateway ?? gateway`）。
 */

import type {
  GoalObject,
  GoalStore,
  GoalVerdict,
  ModelGateway,
  RecordsService,
  SessionId,
} from '@magic/contracts'
import { isRealUserEntry } from './context.ts'
import { materialTextOf } from './material.ts'

/** 判决器的一次回答超时——到点弃（按「结束」如实标注，不伪造「继续」）。 */
const TIMEOUT_MS = 30_000

/** **无进展退出**的触发门槛——判决记录里连续这么多次「继续」就做一次轨迹判。调参项。 */
export const TRAJECTORY_AFTER = 8

/** 收尾反馈的取材码元上限——判决器只要收尾那一截（防超长条目撑爆旁路调用）。 */
const FEEDBACK_CHARS = 800

/**
 * 判决指令——**第零问（协议核对）前置**，三问按序；固定判句照方案 §4.2。
 *
 * ⚠️ 判据本体在这里：**「用户回『继续』就能解除的等待，不是等待」**——不教这条，
 * 判决器会按字面差距推「继续」，开工确认会被推穿。
 */
const SYSTEM_PROMPT = [
  '你是长程任务的外部进度监工（goal 判决器）。你只看：目标、本轮收尾反馈、事实标签。',
  '你判定这份工作应当继续推进，还是就此收束回到等待。',
  '',
  '判定按序（先到先判，后面的不再看）：',
  '第零问（协议核对）：反馈表明本轮正在等待用户核对一个已提交的计划（开工确认）。',
  '  这类等待是协议规定的介入点——判「结束」，成因填 needs-you，说明在等核对。',
  '  此判断先于一切剩余工作检查。',
  '第一问：反馈列出的剩余工作中，有没有不被协议核对所闸、且不需要用户输入即可推进的项？',
  '  有 → 判「继续」，说明下一步推进什么（点名那一项）。',
  '第二问：剩余推进是否全部依赖只有用户能给的东西（决定／信息）？',
  '  是 → 判「结束」，成因填 needs-you，说得出等什么具体东西。',
  '第三问：反馈声称全部完成 → 对照目标判差距：闭合 → 判「结束」（成因=done）；',
  '  未闭合 → 判「继续」并指出差距。',
  '',
  '固定判句：「用户回『继续』就能解除的等待，不是等待。」「真等待说得出等什么具体东西。」',
  '伪等待＝自报剩余工作＋请求许可；真等待＝下一步无可推进项、缺的东西只有用户能给。',
  '',
  '输出协议：只输出一行 JSON，不要解释、不要用引号包裹整行：',
  '{"verdict":"continue","reason":"下一步推进什么"}',
  '{"verdict":"end","cause":"done","reason":"…"}',
  '{"verdict":"end","cause":"needs-you","reason":"等什么"}',
].join('\n')

/** 取文本开头一截，不切坏代理对（同 session-title 的裁法）。 */
function clipChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const last = text.charCodeAt(maxChars - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars)
}

/** 判决答案 → 记录：优先 JSON 行；坏 JSON 时按关键词兜底（继续/结束）。 */
function verdictOf(answer: string): GoalVerdict | undefined {
  const line = answer.split('\n').map(one => one.trim()).find(one => one !== '')
  if (line === undefined) return undefined
  const start = line.indexOf('{')
  const end = line.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const raw = JSON.parse(line.slice(start, end + 1)) as {
        verdict?: string
        cause?: string
        reason?: string
      }
      const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : undefined
      if (raw.verdict === 'continue') {
        return { at: 0, verdict: 'continue', reason: reason ?? '按目标继续推进' }
      }
      if (raw.verdict === 'end') {
        const cause = raw.cause === 'done' ? ('done' as const) : ('needs-you' as const)
        return { at: 0, verdict: 'end', cause, reason: reason ?? (cause === 'done' ? '目标达成' : '等待用户输入') }
      }
    } catch {
      // 不是 JSON——按关键词兜底
    }
    if (line.includes('继续')) return { at: 0, verdict: 'continue', reason: line.trim() }
    if (line.includes('结束') || line.includes('完成')) {
      return { at: 0, verdict: 'end', cause: 'needs-you', reason: line.trim() }
    }
    return undefined
  }
  return undefined
}

/** 本轮收尾反馈——最近一条真实产出的助手正文（判决器判「差距」的材料）。 */
async function feedbackOf(records: RecordsService, session: SessionId): Promise<string> {
  let before: number | undefined
  for (;;) {
    const entries = records.readEntriesBack(session, before, 256)
    for (const entry of entries.toReversed()) {
      if (entry.kind !== 'assistant') continue
      const text = (await materialTextOf(entry, records, session)).text
      if (text.trim() !== '') return clipChars(text.trim(), FEEDBACK_CHARS)
    }
    if (entries.length < 256) return '（本轮还没有可读的反馈）'
    before = entries[0]!.id
  }
}

/** 薄事实标签（v1）——工具调用一行摘要＋图进度（正交组合：图存在时报 n/m 通过）。事实由记录域观测，非被判定方自报。 */
function thinLabelsOf(
  records: RecordsService,
  session: SessionId,
  workGraph: { readonly listNodes: (collaborationId: string) => readonly { readonly state: string }[] } | undefined,
): readonly string[] {
  const names: string[] = []
  let before: number | undefined
  scan: for (;;) {
    const entries = records.readEntriesBack(session, before, 256)
    for (const entry of entries.toReversed()) {
      if (isRealUserEntry(entry)) break scan
      if (entry.kind === 'tool-call') {
        const payload = entry.payload as { readonly name?: string } | undefined
        if (payload?.name !== undefined && !names.includes(payload.name)) names.push(payload.name)
        if (names.length >= 5) break scan
      }
    }
    if (entries.length < 256) break
    before = entries[0]!.id
  }
  // 图进度（正交组合 · T6）：协作存在且图有节点 → 报通过比例；否则「未展开」。
  const work = records.collaboration.collaborationForSession(session)
  const nodes = work === undefined || workGraph === undefined ? [] : workGraph.listNodes(work.collaborationId)
  const graphLabel = nodes.length === 0 ? '工作图：未展开'
    : `工作图：${nodes.filter(n => n.state === 'pass').length}/${nodes.length} 通过`
  return [graphLabel, ...(names.length === 0 ? [] : [`工具：${names.join('、')}`])]
}

/** /goal 的持久面读写与轮末判决（接了 goal 持久面才生效；缺省＝不做，行为一字不动）。 */
export type GoalGate = {
  /** 当前目标（未设＝null）。 */
  current(): GoalObject | null
  /** 设置（或换）目标——持久面落账，返回生效后的目标。 */
  setGoal(text: string): GoalObject
  /** 解除目标模式。 */
  clearGoal(): void
  /**
   * 轮末判决（回到等待输入之前调用）——判「继续」返回判决（调用方据此合成输入续跑）；
   * 判「结束」返回；无 goal 返回 undefined。
   */
  onTurnSettled(): Promise<GoalVerdict | undefined>
}

export function createGoalGate(deps: {
  readonly session: SessionId
  readonly gateway: ModelGateway
  readonly goal: GoalStore
  readonly records: RecordsService
  /** 图进度标签的数据源（正交组合；未接＝标签恒「未展开」，行为与此前一致）。 */
  readonly workGraph?: { readonly listNodes: (collaborationId: string) => readonly { readonly state: string }[] } | undefined
  readonly now: () => number
}): GoalGate {
  /** 轨迹判时的收尾材料——自述不可信，用判决轨迹摘要＋目标差距说话。 */
  function trajectorySummary(verdicts: readonly GoalVerdict[]): string {
    return verdicts.slice(-TRAJECTORY_AFTER).map(one => one.reason).join('；')
  }

  async function ask(goal: GoalObject, feedback: string, labels: readonly string[]): Promise<GoalVerdict> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const stream = deps.gateway.stream(
        {
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                `<goal>\n${goal.text}\n</goal>`,
                `<feedback>\n${feedback}\n</feedback>`,
                `<labels>\n${labels.join('\n')}\n</labels>`,
              ].join('\n'),
            },
          ],
        },
        { signal: controller.signal },
      )

      let answer = ''
      let failed = false
      for await (const event of stream.events) {
        if (event.kind === 'model.error') failed = true
        if (event.kind === 'model.delta' && event.data.channel === 'text') answer += event.data.text
      }
      const settled = await stream.result
      if (controller.signal.aborted || failed || settled.complete !== true) {
        return { at: deps.now(), verdict: 'end', cause: 'needs-you', reason: 'goal 判决器调用失败（本轮按结束收束，如实记录）' }
      }
      const parsed = verdictOf(answer)
      return parsed === undefined
        ? { at: deps.now(), verdict: 'end', cause: 'needs-you', reason: 'goal 判决器回复无法解读（如实记录，不伪造继续）' }
        : { ...parsed, at: deps.now() }
    } catch (error) {
      return {
        at: deps.now(),
        verdict: 'end',
        cause: 'needs-you',
        reason: `goal 判决器调用失败：${error instanceof Error ? error.message : String(error)}`,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    current: () => deps.goal.getGoal(deps.session),

    setGoal(text) {
      const goal = { text, setAt: deps.now() }
      deps.goal.setGoal(deps.session, goal)
      return goal
    },

    clearGoal() {
      deps.goal.clearGoal(deps.session)
    },

    async onTurnSettled() {
      const goal = deps.goal.getGoal(deps.session)
      if (goal === null) return undefined

      const labels = thinLabelsOf(deps.records, deps.session, deps.workGraph)
      const verdict = await ask(goal, await feedbackOf(deps.records, deps.session), labels)
      deps.goal.appendVerdict(deps.session, verdict)

      // 轨迹判——连续 TRAJECTORY_AFTER 次「继续」才做（判决轨迹摘要 vs 目标；仍由判决器判，
      // 不是计数决策）。判「无进展」→ end / needs-you（退出循环，防死循环）。
      if (verdict.verdict === 'continue') {
        const trail = deps.goal.verdictsSince(deps.session, goal.setAt)
        if (trail.length >= TRAJECTORY_AFTER && trail.slice(-TRAJECTORY_AFTER).every(one => one.verdict === 'continue')) {
          const trajectory = await ask(
            goal,
            `多轮推进判决摘要：${trajectorySummary(trail)}`,
            [...labels, '轨迹判：连续多轮继续——判断是否在原地打转'],
          )
          deps.goal.appendVerdict(deps.session, trajectory)
          if (trajectory.verdict === 'end') return trajectory
          return { ...trajectory, verdict: 'continue', at: deps.now() }
        }
      }
      return verdict
    },
  }
}
