import type { RecordId, ToolCall } from '@magic/contracts'

/** 宿主绑定身份与看板游标；对话循环只在请求/工具边界消费，不直接管理 worker 进程。 */
export type CollaborationBoundary = {
  /** 原子领取未读 Board `@mention` 并追加来源引用条目；返回是否有新唤醒消息。 */
  consume(): Promise<boolean>
  /** 当前成员身份、Board 任务摘要或启动协议提示（每次请求动态取）。 */
  context(): Promise<string | undefined>
  /** 停止准入、角色/只读工具边界由宿主检查。 */
  admit(call?: ToolCall): string | undefined
  /** 只在真正发出模型请求时记录已带入的消息序号。 */
  requested(messageIds?: readonly number[]): void
  /** 用户真实输入条目回执钩子（如需要同步状态）。 */
  userInput?(entry: RecordId): void | Promise<void>
}

export const COLLABORATION_HINT = '规模匹配：简单或强耦合任务单线内联推进（多步则配 `plan`）；确需并行拆分、`worktree` 隔离或独立只读核验时，加载 `swarm` 技能（或 `/swarm`）由协调者经 `agent`/`board` 派发 Worker。'

export async function collaborationPrompt(base: string, boundary?: CollaborationBoundary): Promise<string> {
  const context = await boundary?.context()
  return context === undefined || context.trim() === '' ? base : `${base}\n\n${context}`
}
