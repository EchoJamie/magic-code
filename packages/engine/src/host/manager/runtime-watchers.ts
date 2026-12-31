/**
 * 运行期配置热加载、空白窗口技能目录广播与后台周期巡检/待办对账定时器。
 */
import { CONFIG_FILE_NAME, diagnosticsOf } from '@magic/protocol'
import { canAutoConsume } from '../../data/index.ts'
import { loadConfig, watchConfig } from '../../state/index.ts'
import { query as observe } from '../../state/observation.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import type {
  ManagerClusterSlice,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerPlacementCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerTimersSlice,
} from './context.ts'

const RECONCILE_INTERVAL_MS = 1_000
const WAKE_COOLDOWN_MS = 5_000

export type BlankSkillsBroadcastContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'now' | 'options' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpCatalog'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>

/** 配置中技能来源变化时，主动向空白或预热态本机窗口广播最新技能目录。 */
export function broadcastBlankSkillsCatalog(ctx: BlankSkillsBroadcastContext): void {
  for (const conn of ctx.connections.clients.values()) {
    if (conn.link.closed || ctx.gateway?.isRemoteTargeted(conn.id)) continue
    if (conn.target !== undefined && conn.target.run.session !== null) continue
    const session = conn.selectedSession
    void observe({ type: 'skills.list' }, {
      magic: ctx.options.magic,
      cwd: conn.cwd,
      ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
      store: ctx.store,
      session,
      mcp: ctx.mcpCatalog,
      now: ctx.now,
      ...(conn.switch === undefined ? {} : { switch: conn.switch }),
      ...(ctx.options.coding === undefined ? {} : { coding: ctx.options.coding }),
    }).then((event) => {
      if (event !== undefined && !conn.link.closed && conn.selectedSession === session) {
        conn.link.send({ t: 'ev', gen: null, event })
      }
    }).catch(() => undefined)
  }
}

export type ConfigWatchContext =
  & BlankSkillsBroadcastContext
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'diagnosticLog' | 'identity'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'control' | 'executors' | 'stopped'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Pick<ManagerNativeConfigSlice, 'configuration'>

/** 监听 `config.json` 热更新：按序同步诊断级别、MCP 服务器、空白窗口技能目录与活执行者设置。 */
export function installConfigWatch(
  ctx: ConfigWatchContext,
  initialSkillsSources: unknown,
): () => Promise<void> {
  let lastSkillsSourcesSignature = JSON.stringify(initialSkillsSources ?? [])
  let configApplySeq = 0

  return watchConfig(`${ctx.options.magic.base}/${CONFIG_FILE_NAME}`, () => loadConfig({ magic: ctx.options.magic }), async loaded => {
    const applySeq = ++configApplySeq
    const diagnostics = diagnosticsOf(loaded.config)
    ctx.diagnosticLog.setLevel(diagnostics.logLevel)
    const mcpSyncTask = ctx.mcpHost.sync(loaded.config.mcp?.servers ?? {}, loaded.stamp ?? null).catch(error => {
      if (ctx.stopped || applySeq !== configApplySeq) return
      ctx.diagnosticLog.write('warn', 'configuration.mcp.sync-failed', ctx.identity)
      ctx.options.log?.(`Engine MCP 热加载同步失败：${String(error)}`)
    })

    const nextSkillsSourcesSignature = JSON.stringify(loaded.config.skills?.sources ?? [])
    if (nextSkillsSourcesSignature !== lastSkillsSourcesSignature) {
      lastSkillsSourcesSignature = nextSkillsSourcesSignature
      broadcastBlankSkillsCatalog(ctx)
    }

    if (ctx.configuration.error !== undefined) {
      ctx.configuration = { stamp: ctx.configuration.stamp }
      ctx.native.changed()
    }

    const current = [...ctx.executors].filter(executor => !executor.exited && !executor.run.stopping && executor.run.ended === undefined)
    const syncTasks: Promise<unknown>[] = [mcpSyncTask]
    for (const executor of current) {
      syncTasks.push(
        ctx.control.settings(executor, diagnostics).catch(error => {
          if (ctx.stopped || executor.exited || executor.run.stopping || executor.run.ended !== undefined) return
          if (applySeq !== configApplySeq) return
          ctx.diagnosticLog.write('warn', 'configuration.diagnostics.sync-failed', { ...ctx.identity, run: String(executor.gen) })
          ctx.options.log?.(`执行者 #${executor.gen} 诊断配置同步失败：${String(error)}`)
        }),
      )
      syncTasks.push(
        ctx.control.settings(executor).catch(error => {
          if (ctx.stopped || executor.exited || executor.run.stopping || executor.run.ended !== undefined) return
          if (applySeq !== configApplySeq) return
          ctx.diagnosticLog.write('warn', 'configuration.settings.sync-failed', { ...ctx.identity, run: String(executor.gen) })
          ctx.options.log?.(`执行者 #${executor.gen} 配置热加载同步失败：${String(error)}`)
        }),
      )
    }
    void Promise.allSettled(syncTasks).then(() => {
      if (ctx.stopped || applySeq !== configApplySeq) return
      ctx.configuration = { stamp: loaded.stamp ?? null }
      ctx.native.changed()
    })
  }, error => {
    configApplySeq += 1
    ctx.configuration = { ...ctx.configuration, error: String(error) }
    ctx.native.changed()
    ctx.diagnosticLog.write('error', 'configuration.apply.failed', ctx.identity)
    ctx.options.log?.(`配置采用失败：${String(error)}`)
  })
}

export type ProbeTimerContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'probeIntervalMs'>>
  & Readonly<Pick<ManagerTimersSlice, 'keepAliveSweep' | 'pushTimer'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'releaseEnvironments'>>

/** 周期探针：驱动组级保活回收、工作环境释放与终端运行时长刷新。 */
export function startProbeTimer(
  ctx: ProbeTimerContext,
  publishTerminalRuns: () => void,
): ReturnType<typeof setInterval> {
  const probe = setInterval(() => {
    ctx.keepAliveSweep()
    ctx.releaseEnvironments()
    // 终端定时刷新运行时长，原生客户端仅在内容变化时重读会话。
    if (ctx.pushTimer === undefined) publishTerminalRuns()
  }, ctx.probeIntervalMs)
  probe.unref?.()
  return probe
}

export type ReconcileTimerContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'diagnosticLog' | 'identity' | 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'stopped' | 'storeClosed'>>

/** 待办对账定时：周期唤醒空闲但账本仍有可自动消费待办的活执行者（带 5s 冷却）。 */
export function startReconcileTimer(ctx: ReconcileTimerContext): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    if (ctx.stopped || ctx.storeClosed) return
    for (const executor of ctx.executors) {
      if (executor.readonlyWake || executor.run.ended !== undefined || !executor.run.ready) continue
      const session = executor.run.session
      if (session === null || ctx.sessions.isArchived(session)) continue
      const records = ctx.store.serviceFor(session)
      const hasPending = records.inputs.list().some(canAutoConsume)
      const lastWake = executor.lastWakeAt
      if (hasPending && !executor.run.busy && (lastWake === undefined || ctx.now() - lastWake >= WAKE_COOLDOWN_MS)) {
        executor.lastWakeAt = ctx.now()
        ctx.diagnosticLog.write('debug', 'reconcile.redeliver', { ...ctx.identity, session })
        send(executor, { t: 'collaboration.wake' })
      }
    }
  }, RECONCILE_INTERVAL_MS)
  timer.unref?.()
  return timer
}
