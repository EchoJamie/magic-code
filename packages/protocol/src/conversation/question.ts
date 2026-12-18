/**
 * **统一 `question` 交互契约**（D7 · 并入原 `sudoAuth` 瞬时通道）。
 *
 * 两类交互形态：
 * 1. `secret-auth`（机制转移型，如 sudo 认证）：密钥不落会话、不落事件、不进模型上下文，
 *    答复直返执行进程内存；`Esc`/`Ctrl+C` 发 `cancelled: true` 立即解除阻塞。
 * 2. `choice-input`（选项卡＋自由输入型，如开工确认）：无单纯拒绝项；
 *    `approve` 落图级授权切入执行阶段，`feedback` 作为正常 user 输入回流给协调者改图。
 */
import type { ClusterNodeId } from '../shared/cluster.ts'
import type { SessionId } from '../shared/ids.ts'

export type SecretAuthQuestion = {
  readonly kind: 'secret-auth'
  readonly requestId: string
  readonly command: string
  readonly session?: SessionId
  readonly nodeId?: ClusterNodeId
  readonly nodeName?: string
}

export type ChoiceInputQuestion = {
  readonly kind: 'choice-input'
  readonly requestId: string
  readonly session: SessionId
  readonly title: string
  readonly summary: readonly string[]
  readonly approveLabel: string
  readonly feedbackLabel: string
  readonly nodeId?: ClusterNodeId
  readonly nodeName?: string
}

export type QuestionRequest = SecretAuthQuestion | ChoiceInputQuestion

export type SecretAuthAnswer = {
  readonly kind: 'secret-auth'
  readonly requestId: string
  readonly secret?: string
  readonly cancelled?: true
}

export type ChoiceInputAnswer =
  | { readonly kind: 'choice-input'; readonly requestId: string; readonly action: 'approve' }
  | { readonly kind: 'choice-input'; readonly requestId: string; readonly action: 'feedback'; readonly text: string }

export type QuestionAnswer = SecretAuthAnswer | ChoiceInputAnswer
