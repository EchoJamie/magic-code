/**
 * **执行者保活**（三期 · docker 化）——进程的生命周期归管理者：
 *
 * - **运行中保活**：在途轮次、账本待办、已派发后台命令——任一在就算运行。
 * - **连接在保活**：执行者的连接数组非空（有窗口看着它）就活着。
 * - **组级宽限**：主+子会话**全部**空闲且没有任何连接 → 从「最后一段运行结束」起
 *   保活 30 分钟（期间提醒机制照常催用户）→ 宽限到期整体回收（`bye` ＋ 升级链）。
 * - **显式全部停止**不走这里——停止编排立即收（见 `lifecycle-stopping.ts`）。
 *
 * 与旧行为的分界：执行者**不再自缩**（`considerShrink` 退役）——「闲半秒自杀」由
 * 管理者按组判。宽限的计时锚是**组级**的：组内任何成员回活、或窗口重新接上，计时清零。
 */
import { canAutoConsume } from '../../data/index.ts'
import type { Executor } from '../executor-control.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import type {
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  ManagerTimersSlice,
} from './context.ts'

export type KeepAliveContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'store' | 'diagnosticLog' | 'identity' | 'hooks' | 'keepAliveMs'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections' | 'compactions' | 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'stopped' | 'storeClosed'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops'>>
  & Pick<ManagerTimersSlice, 'keepAliveSweep'>

export function installKeepAlive(ctx: KeepAliveContext): void {
  const { now, store, executors, diagnosticLog, identity, hooks } = ctx
  const keepAliveMs = ctx.keepAliveMs
  /** 组键（工作根 / 会话 / 空白执行者身份）→ 从「全部空闲且无连接」那一刻起算。 */
  const idleSince = new Map<string, number>()

  hooks.register('isExecutorActive', {
    id: 'keepalive.run-active',
    tier: 'builtin',
    order: -400,
    run({ input: { executor } }) {
      const { run } = executor
      return run.busy || run.turnActive
        ? { action: 'stop', status: 'handled', reason: 'run-active' }
        : { action: 'continue' }
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.background',
    tier: 'builtin',
    order: -300,
    run({ input: { executor } }) {
      const { backgroundView } = executor.run
      return backgroundView !== undefined && backgroundView.commands.length > 0
        ? { action: 'stop', status: 'handled', reason: 'background-running' }
        : { action: 'continue' }
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.compaction',
    tier: 'builtin',
    order: -200,
    run({ input: { executor } }) {
      if (executor.readonlyWake) return { action: 'continue' }
      const { session } = executor.run
      // 摘要落库期间执行者仍持责任，不能按空闲回收。
      return session !== null && ctx.compactions.active(session)
        ? { action: 'stop', status: 'handled', reason: 'compaction-active' }
        : { action: 'continue' }
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.btw',
    tier: 'builtin',
    order: -150,
    run({ input: { executor } }) {
      // 用户正打开旁路快问视窗期间保留执行进程与内存分支，关窗或断连后再进入常规保活计时。
      return ctx.btw?.hasActiveForks(executor) === true
        ? { action: 'stop', status: 'handled', reason: 'btw-active' }
        : { action: 'continue' }
    },
  })

  hooks.register('isExecutorActive', {
    id: 'keepalive.pending-inputs',
    tier: 'builtin',
    order: -100,
    run({ input: { executor } }) {
      if (executor.readonlyWake) return { action: 'continue' }
      const { session } = executor.run
      if (session === null) return { action: 'continue' }
      const rows = store.serviceFor(session).inputs.list()
      return rows.some(one => canAutoConsume(one) || one.state === 'executing')
        ? { action: 'stop', status: 'handled', reason: 'pending-inputs' }
        : { action: 'continue' }
    },
  })

  /** 判定执行者此刻是否仍在保活期内。 */
  function running(executor: Executor): boolean {
    const res = hooks.runSync('isExecutorActive', {
      ...(executor.run.session === null ? {} : { sessionId: executor.run.session }),
      input: { executor },
    })
    try {
      return res.status === 'handled'
    } finally {
      res.runFinalliesSync()
    }
  }

  /** 这一代的组键：协作工作归到工作根（主会话），成员与主会话同组；无会话的按执行者自认。 */
  function groupKey(executor: Executor): string {
    if (executor.readonlyWake) return `readonly:${executor.executionId}`
    const session = executor.run.session
    if (session === null) return `fresh:${executor.executionId}`
    const work = store.collaboration.collabForSession(session)
    return work?.collabId ?? session
  }

  function sweep(): void {
    if (ctx.stopped || ctx.storeClosed) return
    const live = [...executors].filter(one => one.run.ended === undefined && !one.run.stopping && one.run.ready)
    /** 组键 → 组内执行者 */
    const groups = new Map<string, Executor[]>()
    for (const executor of live) {
      const key = groupKey(executor)
      groups.set(key, [...(groups.get(key) ?? []), executor])
    }

    const expired: Executor[] = []
    for (const [key, members] of groups) {
      const anyRunning = members.some(one => running(one))
      const anyWatched = members.some(one => ctx.connections.watching(one).length > 0)
      if (anyRunning || anyWatched) {
        idleSince.delete(key)
        continue
      }
      const since = idleSince.get(key) ?? now()
      idleSince.set(key, since)
      if (now() - since >= keepAliveMs) {
        idleSince.delete(key)
        for (const executor of members) {
          diagnosticLog.write('info', 'keepalive.reclaim', { ...identity, run: String(executor.gen), ...(executor.run.session === null ? {} : { session: executor.run.session }) })
          executor.run.stopping = true
          send(executor, { t: 'bye', why: '保活宽限到期：无连接、无在途工作' })
          void ctx.runStops.escalateStop(executor)
          expired.push(executor)
        }
      }
    }
    // 键清尾：已不在场的组不再占表
    for (const key of [...idleSince.keys()]) if (!groups.has(key)) idleSince.delete(key)
    void expired
  }

  ctx.keepAliveSweep = sweep
}
