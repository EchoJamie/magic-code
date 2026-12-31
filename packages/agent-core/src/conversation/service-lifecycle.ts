/**
 * 会话关闭幂等与恢复重建控制。
 *
 * - 关闭幂等：与装配层共享 `SessionCloseState`，重复或并发 `shutdown` 仅触发一次 `onSessionClose`；
 * - 关闭清理次序：标闭 → 关闭旁路分叉 → 取消挂起压缩 → 中止在途轮 → 暂留排队项 → 等 drain 与压缩落定 → 触发 `onSessionClose` → 传播未捕获异常；
 * - 恢复重建：仅认下应用层传入的轮号水位与开工位，不发事件，禁止在运行中调用。
 */
import type { SessionId } from '@magic/protocol'
import type { AgentHookRegistry } from '../hooks/agent-points.ts'
import type { RebuildHandoff } from '../ports.ts'
import type { SideForkManager } from './side-fork.ts'
import type {
  RebuildReport,
  SessionCloseState,
  SessionRunState,
  SessionTurnProgress,
} from './service-types.ts'

export type SessionCloseGuard = {
  runOnce(): Promise<void> | undefined
}

export function createCloseGuard(
  hooks: AgentHookRegistry,
  session: SessionId,
  initial?: SessionCloseState,
): SessionCloseGuard {
  const closeState: SessionCloseState = initial ?? { dispatched: false, flight: undefined }
  return {
    runOnce() {
      if (closeState.dispatched) return closeState.flight
      closeState.dispatched = true
      if (!hooks.has('onSessionClose')) return undefined
      closeState.flight = hooks
        .run('onSessionClose', {
          sessionId: session,
          input: { session },
        })
        .then((closeCtx) => closeCtx.runFinallies())
      return closeState.flight
    },
  }
}

export async function shutdownSession(ctx: {
  readonly state: SessionRunState
  readonly sideForks: Pick<SideForkManager, 'closeAll'>
  readonly abortCompact: () => void
  readonly compactFlight: () => Promise<void> | undefined
  readonly holdQueued: () => void
  readonly drainFlight: () => Promise<void>
  readonly drainFailure: () => unknown
  readonly closeGuard: SessionCloseGuard
}): Promise<void> {
  ctx.state.closed = true
  ctx.sideForks.closeAll()
  ctx.abortCompact()
  ctx.state.current?.abort()
  ctx.holdQueued()
  await ctx.drainFlight()
  await ctx.compactFlight()
  const closing = ctx.closeGuard.runOnce()
  if (closing !== undefined) {
    await closing
  }
  const failure = ctx.drainFailure()
  if (failure !== undefined) throw failure
}

export function rebuildSession(
  ctx: {
    readonly session: SessionId
    readonly state: Pick<SessionRunState, 'running'>
    readonly progress: SessionTurnProgress
  },
  handoff: RebuildHandoff,
): RebuildReport {
  if (ctx.state.running) {
    throw new Error(
      '重建要在**放开输入之前**调（装配纪律：先接订阅、后放开输入）——在干活时重建会与循环抢同一条记录流',
    )
  }

  if (handoff.lastTurn !== null) {
    ctx.progress.turnFloor = Math.max(ctx.progress.turnFloor, handoff.lastTurn)
  }
  if (handoff.announced) {
    ctx.progress.started = true
  }

  return { session: ctx.session, lastTurn: handoff.lastTurn }
}
