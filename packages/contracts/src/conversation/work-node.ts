/**
 * **WorkNode**（锚定 §2.2 状态模型）——工作图的节点事实。
 *
 * - 节点两态：pass / working；不存在 failed。
 * - 边只有走过（上游 pass）/ 没走过（派生读，不单独建状态）。
 * - mode 不设字段（D1 已定）：类型语义由节点级工具清单承载。
 * - **重开不级联**：重开某节点不自动级联重开下游。
 * - attempts / maxRetries / blocked 三个字段已删（锚定 §10.7）。
 */
import type { DelegationId, SessionId } from '../shared/ids.ts'

export type WorkNodeState = 'working' | 'pass'

export type WorkNode = {
  readonly nodeId: string
  readonly collaborationId: string
  /** 任务描述——判决器判「差距」与协调者验收的依据。 */
  readonly scope: string
  /** **验收标准**（派发门票：无 expects 不允许实例化 worker）。 */
  readonly expects: string
  readonly state: WorkNodeState
  /** 上游 nodeId 列表——走过＝上游 pass（派生读，不落边状态）。 */
  readonly dependsOn: readonly string[]
  /** 实例化后的绑定信息（未实例化＝undefined；自动创建或协调者显式指定）。 */
  readonly assignee?: {
    readonly agentId: string
    readonly agentSession: SessionId
    /** 绑定产生的委派——认收联动（receive→pass）按它回查节点。 */
    readonly delegationId?: DelegationId | undefined
  } | undefined
  /** 建立时刻。 */
  readonly at: number
  /** pass 时刻（缺省＝未 pass）。 */
  readonly passedAt?: number | undefined
  /** **实例化最小规格**——节点级工具清单、缺省模型策略。 */
  readonly instantiateSpec: {
    readonly tools: readonly string[]
    readonly model?: { readonly provider: string; readonly model: string } | undefined
  }
}

/** **交付包**——上游 worker 交给下游的结构化回执（conclusion/artifacts 引用）。 */
export type DeliveryPack = {
  readonly nodeId: string
  readonly conclusion: string
  readonly artifacts: readonly string[]
  readonly unresolved?: readonly string[] | undefined
}

/**
 * **交付核验轻档记录**（T4 · 独立无上下文核验的输出）——deliver 后、协调者验收前，
 * 由不带双方聊天历史的独立核验器输出的客观差距清单。核验不翻 pass、不打回——
 * 决定在协调者。与 /goal 判决记录分开存储（表：deliver_verifications）。
 */
export type DeliveryVerification = {
  readonly nodeId: string
  readonly delegationId: DelegationId
  /** 核验时刻（epoch ms）。 */
  readonly at: number
  /** 满足项——交付包声称且证据可对照的部分。 */
  readonly satisfied: readonly string[]
  /** 缺项——expects 要求但交付包未见对应内容的部分。 */
  readonly missing: readonly string[]
  /** 存疑项——证据不足以判定的部分。 */
  readonly uncertain: readonly string[]
}
