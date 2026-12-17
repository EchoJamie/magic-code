/**
 * **`/goal` 的目标对象**（外部观测监工）——用户以 slash 指令设定的全局目标。
 *
 * ⚠️ **与 `plan.goal` 是两种东西**（锚定 v1.6 回调）：`plan.goal` 是模型自维护的
 * **中程自律**（每请求注入执行者上下文，见 `PlanNote.goal`）；`/goal` 是**外部观测
 * 手段**——目标**不注入执行者上下文**，由外部判决器在轮末代替人的角色做进度判定
 * 与推进。数据与展示互相独立，互不读写。
 *
 * **是否开始由用户自行决定**：`/goal` 是 slash 指令，不存在系统自动开启；短途高频
 * 对话通常不设，通常是一项有明确目标的完整任务。
 *
 * **适用域**：面向用户的智能体主会话（协调者主会话、单智能体会话）；不与 DAG worker
 * 强绑。DAG worker 的交付质量防线是 deliver 后的独立无上下文核验（另行定义，不复用
 * 本文件的判决语义）。
 */
import type { SessionId } from '../shared/ids.ts'

export type GoalStatus = 'active' | 'paused' | 'done'

export type GoalObject = {
  /**
   * **目标文本**——判决器判「反馈与目标的差距」的唯一依据。
   *
   * ⚠️ **只进判决器输入**，不进执行者上下文、不进材料链（`buildTurnSystemPrompt`
   * 不读它）——判据独立性就锚在这里。
   */
  readonly text: string
  /**
   * **设置时刻**（epoch ms）——首次设定该目标的时刻。
   *
   * 换目标（未 stop 直接重设）＝计时重置，且旧目标关联的判决记录一并失效
   * （旧记录对新目标无轨迹意义）。
   */
  readonly setAt: number
  /** 外层监工状态：active（计时中且轮末自动判定）/ paused（仅停监工、冻结计时）/ done（目标完成、冻结计时）。 */
  readonly status: GoalStatus
  /** 截至当前周期前已累计的真实墙钟运行毫秒数（含 needs-you 等待期；仅 paused 冻结，done/stop 停表）。 */
  readonly elapsedMs: number
  /** 当前 active 段的起点时刻（epoch ms）；paused / done 时为 null。 */
  readonly activeSince: number | null
}

/**
 * **轮末判决的一条记录**——判决器（独立小模型）对「本轮收尾反馈 vs 目标差距」的
 * 两态判定。
 *
 * ⚠️ **判决器只出两态**（锚定 §3.1）：`continue` ＋推进注记，或 `end` ＋成因注记；
 * **done / needs-you 的归类在机制侧按注记完成**（复用现有三类转换通知，不新增类别）。
 *
 * ⚠️ **本系统不设 max_retries / attempts / blocked**（锚定 §10.7）——「无进展退出」
 * 走轨迹判（判决记录摘要 vs 目标，仍由判决器判），与事件计数无关。
 */
export type GoalVerdict = {
  /** 判决时刻（epoch ms）。 */
  readonly at: number
  /** 两态输出：继续（自动反馈注记，开下一轮）｜结束（收束本轮）。 */
  readonly verdict: 'continue' | 'end'
  /**
   * **结束时的成因注记**——机制侧按它归类通知：目标达成 → done；等待外部 → needs-you。
   * `verdict: 'continue'` 时缺省（续跑注记在 `reason`）。
   */
  readonly cause?: 'done' | 'needs-you'
  /**
   * `continue`：需要继续推进什么（按目标差距点名）；`end`：等待外部时**说得出等什么**
   * （真等待的识别特征）；失败标注（判决器调用失败按结束处理并在此如实记录，不伪造「继续」）。
   */
  readonly reason: string
}

/**
 * **goal 生命周期动作**——`/goal` 命令落账的动作位。
 *
 * - `set`：设置（或换）目标——`elapsedMs=0`、`activeSince=setAt`、`status='active'`；
 * - `pause`：仅暂停外层监工并冻结累计时长——**不中止运行中轮次**；
 * - `resume`：恢复外层监工并续跑计时；
 * - `stop`：解除目标模式——goal 清除、**判决记录一并清空**，轮末闸停止（**不中止运行中轮次**）。
 */
export type GoalAction = 'set' | 'pause' | 'resume' | 'stop'

/**
 * **goal 持久面**（engine/data 实现为 `goal_state` / `goal_verdicts` 两表；
 * 运行时与装配经此端口读写，不碰对话条目流）。
 */
export type GoalInput = {
  readonly text: string
  readonly setAt: number
  readonly status?: GoalStatus
  readonly elapsedMs?: number
  readonly activeSince?: number | null
}

export type GoalStore = {
  getGoal(session: SessionId): GoalObject | null
  setGoal(session: SessionId, goal: GoalInput): void
  pauseGoal(session: SessionId, at: number): GoalObject | null
  resumeGoal(session: SessionId, at: number): GoalObject | null
  finishGoal(session: SessionId, at: number): GoalObject | null
  clearGoal(session: SessionId): void
  appendVerdict(session: SessionId, verdict: GoalVerdict): void
  verdictsSince(session: SessionId, sinceAt: number): readonly GoalVerdict[]
}
