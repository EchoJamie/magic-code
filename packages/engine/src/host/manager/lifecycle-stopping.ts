/**
 * 停止编排——runStops 装配、停止标记、engine 整体停止与资源收尾。
 */
import { BuiltinHookViolationError, type HookContext } from '@magic/agent-core'
import type {
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  ManagerTimersSlice,
} from './context.ts'
import type { EngineHookPointMap } from './hooks.ts'
import type { Executor } from '../executor-control.ts'
import type { RunRecord } from '../facts.ts'
import { refresh } from '../facts.ts'
import { clearRecord } from '../run-store.ts'
import { createRunStops } from '../stopping.ts'

type RunStops = ReturnType<typeof import('../stopping.ts').createRunStops>

function formatStoppingError(error: unknown): string {
  if (error instanceof Error) {
    try {
      return error.message || error.name || 'Error'
    } catch {
      try {
        return error.name || 'Error'
      } catch {
        return 'Error'
      }
    }
  }
  try {
    return String(error)
  } catch {
    return Object.prototype.toString.call(error)
  }
}

export type StoppingContext =
  & Readonly<Pick<
    ManagerRuntimeDepsSlice,
    'now' | 'options' | 'paths' | 'diagnosticLog' | 'identity' | 'hooks' | 'stopGraceMs' | 'stopKillMs' | 'server' | 'store'
  >>
  & Readonly<Pick<ManagerConnectionsSlice, 'environments' | 'closingEnvironments' | 'connections' | 'compactions' | 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'lastRuns' | 'settle'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'collaboration'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster' | 'router' | 'remoteWorks' | 'gateway' | 'unsubscribeCluster' | 'closeNetworkWatch'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native' | 'closeConfigWatch'>>
  & Readonly<Pick<ManagerStoppingSlice, 'settledRuns'>>
  & Readonly<Pick<ManagerTimersSlice, 'probe' | 'pushTimer' | 'saveTimer'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns' | 'saveRuns'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'deliver' | 'liveOf' | 'releaseEnvironments'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'reportStop'>>
  & Pick<ManagerExecutorsSlice, 'stopped' | 'storeClosed'>
  & Pick<ManagerStoppingSlice, 'runStops' | 'shutdownInFlight' | 'admissionClosed'>
  & Pick<ManagerTimersSlice, 'reconcileTimer'>
  & Pick<ManagerLifecycleCapabilities, 'markStopping' | 'afterEnd' | 'stop' | 'beginStop' | 'shutdown'>

export function installStopping(ctx: StoppingContext): {
  readonly markStopping: (executor: Executor, why: string) => void
  readonly afterEnd: (run: RunRecord) => void
  readonly stop: (why: string) => void
  readonly beginStop: (why: string) => Promise<void>
  readonly shutdown: (why: string) => Promise<void>
  /** runStops 解构面——lifecycle 的 retire/onEvent 等仍要用。 */
  readonly runStops: RunStops
} {
  const { now, options, executors, lastRuns, environments, closingEnvironments, connections, paths, diagnosticLog, identity, hooks } = ctx

  type BuiltinStoppingSink = {
    readonly pushTask: (task: Promise<unknown>) => void
    readonly pushSyncError: (hookId: string, error: unknown) => void
  }
  // 按单次 hooks.run 传入的 input 对象隔离内置任务接收器，避免公开 hooks.run 重入污染 shutdown()。
  const builtinTaskSinks = new WeakMap<object, BuiltinStoppingSink>()

  const runBuiltinStoppingTask = (
    hookId: string,
    input: EngineHookPointMap['onEngineStopping']['input'],
    start: () => Promise<void> | undefined,
  ): Promise<void> | undefined => {
    const sink = builtinTaskSinks.get(input)
    let raw: Promise<void> | undefined
    try {
      raw = start()
    } catch (error) {
      // 同步抛错按 hookId 先写入当前 shutdown 的错误表，再重抛以保留 trace/strict 语义，避免后续扩展挂起时丢失。
      sink?.pushSyncError(hookId, error)
      throw error
    }
    if (raw === undefined) return
    const task = Promise.resolve(raw)
    if (sink === undefined) return task
    sink.pushTask(task)
  }

  hooks.register('onEngineStopping', {
    id: 'engine.btw-close',
    tier: 'builtin',
    order: -250,
    run: ({ input }) =>
      runBuiltinStoppingTask('engine.btw-close', input, () => {
        ctx.btw?.closeAll()
        return undefined
      }),
  })

  hooks.register('onEngineStopping', {
    id: 'engine.compactions-close',
    tier: 'builtin',
    order: -200,
    run: ({ input }) => runBuiltinStoppingTask('engine.compactions-close', input, () => ctx.compactions.close()),
  })

  hooks.register('onEngineStopping', {
    id: 'engine.lifecycle-shutdown',
    tier: 'builtin',
    order: -100,
    run: ({ input }) => runBuiltinStoppingTask('engine.lifecycle-shutdown', input, () => options.lifecycle?.shutdown()),
  })

  ctx.runStops = createRunStops({
    now, liveOf: session => ctx.liveOf(session), lastRuns, stopGraceMs: ctx.stopGraceMs, stopKillMs: ctx.stopKillMs,
    deliver: (executor, command) => ctx.deliver(executor, command),
    // reportStop 的挂载在本安装之后——按值绑定会在构造期拿到 undefined，延迟转发。
    reportStop: (id, session, scope, phase, note) => ctx.reportStop(id, session, scope, phase, note),
    changed: (immediate = false, run) => {
      if (run?.readonlyWake === true) return
      ctx.saveRuns(immediate)
      ctx.pushRuns()
    },
    log: options.log,
    onSettled(run, note) {
      if (run.readonlyWake === true) return
      if (note === undefined && run.ended !== undefined && !run.reclaimPending && run.reclaimNote === undefined &&
        run.session !== null && run.executionId !== undefined && !ctx.storeClosed && !ctx.settledRuns.has(run)) {
        void ctx.collaboration.executorExited(run.session, run.executionId, run.ended.why, run.ended.kind)
        ctx.settledRuns.add(run)
      }
    },
  })
  const { settleStop, reclaimStale, reclaimRun, escalateStop } = ctx.runStops

  function markStopping(executor: Executor, why: string): void {
    if (executor.run.ended !== undefined) return
    executor.run.stopping = true
    refresh(executor.run, now())
    options.log?.(`第 ${executor.gen} 代受理了停止：${why}`)
    if (!executor.readonlyWake) {
      ctx.saveRuns()
      ctx.pushRuns()
    }
  }

  function afterEnd(run: RunRecord): void {
    ctx.releaseEnvironments()
    void reclaimRun(run).then((note) => { ctx.releaseEnvironments(); settleStop(run, note) })
  }

  function stop(why: string): void {
    void beginStop(why).catch(error => {
      const reason = `未能确认全部工作已停止：${String(error)}`
      options.log?.(reason)
      diagnosticLog.write('error', 'manager.shutdown.failed', identity)
      options.onShutdownError?.(reason)
    })
  }

  function beginStop(why: string): Promise<void> {
    if (ctx.storeClosed) return Promise.resolve()
    if (ctx.shutdownInFlight !== undefined) return ctx.shutdownInFlight
    ctx.stopped = true
    clearInterval(ctx.probe)
    if (ctx.reconcileTimer !== undefined) {
      clearInterval(ctx.reconcileTimer)
      ctx.reconcileTimer = undefined
    }
    if (ctx.pushTimer !== undefined) clearTimeout(ctx.pushTimer)
    ctx.native.changed()
    try {
      if (!ctx.admissionClosed) {
        ctx.collaboration.shutdown(why)
        options.lifecycle?.closeAdmission()
        ctx.admissionClosed = true
      }
    } catch (error) { return Promise.reject(error) }
    ctx.shutdownInFlight = shutdown(why).finally(() => { ctx.shutdownInFlight = undefined })
    return ctx.shutdownInFlight
  }

  async function shutdown(why: string): Promise<void> {
    const errors: string[] = []
    let extensionResult: Promise<string | undefined> | undefined
    try {
      const owned = [...executors]
      for (const executor of owned) {
        executor.run.stopping = true
        refresh(executor.run, now())
        executor.link.send({ t: 'bye', why })
      }
      ctx.saveRuns(true)
      // 内置收尾任务并行启动，扩展故障与 waitUntil 拒绝被隔离，不阻塞或污染停机判定。
      const builtinTasks: Promise<void>[] = []
      const syncErrorsByHook = new Map<string, string>()
      const asyncBuiltinErrors: string[] = []
      const extensionTasks: Promise<void>[] = []
      let hookError: { readonly message: string; readonly hookId?: string } | undefined
      let traceFailures: Array<{ readonly hookId: string; readonly message: string }> = []
      const pushAsyncBuiltinError = (error: unknown): void => {
        asyncBuiltinErrors.push(formatStoppingError(error))
      }
      const pushSyncBuiltinError = (hookId: string, error: unknown): void => {
        syncErrorsByHook.set(hookId, formatStoppingError(error))
      }
      const registerBuiltinTask = (task: Promise<unknown>): void => {
        // 立刻挂载拒绝回调，防止其他钩子挂起或 strict 抛错期间触发未处理拒绝。
        builtinTasks.push(task.then(() => undefined, pushAsyncBuiltinError))
      }
      const stopInput = {
        why,
        waitUntil: (task: Promise<unknown>) => {
          extensionTasks.push(Promise.resolve(task).then(() => undefined, () => undefined))
        },
      }
      builtinTaskSinks.set(stopInput, { pushTask: registerBuiltinTask, pushSyncError: pushSyncBuiltinError })
      const hookCtxPromise = hooks.run('onEngineStopping', { input: stopInput })
      let extensionTimer: ReturnType<typeof setTimeout> | undefined
      const collectedFailures = (includeTimeout: boolean): string | undefined => {
        const failures: string[] = []
        if (hookError !== undefined) failures.push(hookError.message)
        for (const [hookId, message] of syncErrorsByHook) {
          if (hookError?.hookId !== hookId) failures.push(message)
        }
        failures.push(...asyncBuiltinErrors)
        for (const { hookId, message } of traceFailures) {
          if (!syncErrorsByHook.has(hookId)) failures.push(message)
        }
        if (includeTimeout) failures.push('协作收尾尚未确认')
        return failures.length === 0 ? undefined : failures.join('；')
      }
      const stopCompletion = (async (): Promise<string | undefined> => {
        let hookCtx: HookContext<EngineHookPointMap['onEngineStopping']['input'], undefined> | undefined
        try {
          hookCtx = await hookCtxPromise
          traceFailures = hookCtx.trace
            .filter(entry => entry.tier === 'builtin' && (entry.outcome === 'skipped-error' || entry.outcome === 'skipped-invalid'))
            .map(entry => ({ hookId: entry.hookId, message: entry.reason ?? `停机钩子异常：${entry.hookId}` }))
        } catch (error) {
          hookError = {
            message: formatStoppingError(error),
            ...(error instanceof BuiltinHookViolationError ? { hookId: error.hookId } : {}),
          }
        } finally {
          builtinTaskSinks.delete(stopInput)
          // hookCtx 落定即运行清理，不阻塞在挂起的扩展 waitUntil 任务之后。
          if (hookCtx !== undefined) await hookCtx.runFinallies()
        }
        // 先收敛内置任务再等扩展任务，避免挂起的 waitUntil 在超时分支掩盖已发生的内置故障。
        await Promise.allSettled(builtinTasks)
        await Promise.allSettled(extensionTasks)
        return collectedFailures(false)
      })()
      extensionResult = Promise.race([
        stopCompletion,
        new Promise<string>((resolve) => {
          extensionTimer = setTimeout(() => resolve(collectedFailures(true)!), ctx.stopGraceMs + 2 * ctx.stopKillMs)
        }),
      ]).finally(() => {
        if (extensionTimer !== undefined) clearTimeout(extensionTimer)
      })
      await Promise.all(owned.map(executor => escalateStop(executor)))
      if (owned.some((one) => !one.exited && one.run.ended === undefined)) {
        errors.push('仍有执行资源尚未确认退出')
      }
      await ctx.runStops.drainReclaims()
      for (const run of lastRuns.values()) {
        if (run.ended === undefined) {
          await reclaimStale(run)
        }
        if (run.owned.length > 0) await reclaimRun(run)
        if (run.reclaimNote !== undefined) errors.push(run.reclaimNote)
        settleStop(run)
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    } finally {
      // 无论 try 内是否提前抛错或 extensionResult 意外拒绝，都先收口再继续关闭存储与结算退出。
      if (extensionResult !== undefined) {
        const extensionError = await extensionResult.catch((error: unknown) => (
          error instanceof Error ? error.message : String(error)
        ))
        if (extensionError !== undefined) errors.push(extensionError)
      }
      const capture = (error: unknown) => { errors.push(error instanceof Error ? error.message : String(error)) }
      await ctx.mcpHost.shutdown().catch(capture)
      await Promise.allSettled([...environments.values()].map(network => network.close()))
      await Promise.allSettled([...closingEnvironments])
      environments.clear()
      if (ctx.saveTimer !== undefined) clearTimeout(ctx.saveTimer)
      try { ctx.saveRuns(true) } catch (error) { capture(error) }
      // 关闭连接后由客户端呈现断线状态，保留其草稿与重连入口。
      try { connections.close() } catch (error) { capture(error) }
      await ctx.closeConfigWatch().catch(capture)
      await ctx.closeNetworkWatch().catch(capture)
      try { ctx.unsubscribeCluster() } catch (error) { capture(error) }
      try { ctx.gateway?.close() } catch (error) { capture(error) }
      try { ctx.remoteWorks.close() } catch (error) { capture(error) }
      try { ctx.router.close() } catch (error) { capture(error) }
      await ctx.cluster.close().catch(capture)
      try { ctx.native.close() } catch (error) { capture(error) }
      try { ctx.server.stop(true) } catch (error) { capture(error) }
      try { clearRecord(paths) } catch (error) { capture(error) }
      ctx.storeClosed = true
      try { ctx.store.close() } catch (error) { capture(error) }
      if (errors.length > 0) {
        const summary = errors.join('；')
        options.log?.(`后台管理进程退出时有未确认项：${summary}`)
        diagnosticLog.write('warn', 'manager.shutdown.unconfirmed', {
          ...identity,
          count: errors.length,
          reason: summary.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120),
        })
      }
      options.log?.(`后台管理进程已退出（${why}）`)
      diagnosticLog.write('info', 'manager.stopped', identity)
      await diagnosticLog.close().catch(() => undefined)
      await options.beforeExit?.().catch(error => options.log?.(`退出前回调失败：${String(error)}`))
      ctx.settle()
    }
  }

  ctx.markStopping = markStopping
  ctx.afterEnd = afterEnd
  ctx.stop = stop
  ctx.beginStop = beginStop
  ctx.shutdown = shutdown

  return { markStopping, afterEnd, stop, beginStop, shutdown, runStops: ctx.runStops }
}
