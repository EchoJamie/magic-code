import type { Command } from '@magic/protocol'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { createWorkEnvironment } from '../../state/work-environment.ts'
import { createProcessLedger } from '@magic/agent-core'
import { newRunRecord, refresh } from '../facts.ts'
import type { ExecutorSpawned } from '../launch.ts'
import { sendToExecutor as send, type Executor } from '../executor-control.ts'
import type { ClientConn } from '../connections.ts'
import type {
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerMcpSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  SpawnInput,
} from './context.ts'

export type PlacementContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'paths' | 'now' | 'store' | 'diagnosticLog' | 'identity'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'environments' | 'closingEnvironments' | 'connections' | 'sessions' | 'btw'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'lastRuns' | 'control' | 'stopped'>>
  & Readonly<Pick<ManagerMcpSlice, 'mcpHost'>>
  & Readonly<Pick<ManagerStoppingSlice, 'runStops' | 'stopGenerations'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'pushRuns' | 'saveRuns'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'clearTurnNotice' | 'publishCollaboration'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'catalog' | 'pushGitState' | 'readHistory' | 'replayQuestions'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'onExecutorMessage' | 'retire'>>
  & Pick<ManagerExecutorsSlice, 'nextGen'>
  & Pick<ManagerStoppingSlice, 'nextStopGeneration'>
  & ManagerPlacementCapabilities

/** 执行者的放置、环境归属与送达；身份登记发生在发车那一刻。 */
export function installPlacement(ctx: PlacementContext): void {
  const { options, now, store, executors, lastRuns, environments, closingEnvironments, connections, sessions, diagnosticLog, identity } = ctx
  const { workRoot, isArchived } = sessions

  function environmentFor(session: string): import('../../state/work-environment.ts').WorkEnvironment | undefined {
    return environments.get(workRoot(session))
  }

  function releaseEnvironments(): void {
    for (const [root, network] of environments) {
      if ([...executors].some(one => one.network === network)) continue
      // 环境保留判据＝归档判据（收尾态已退役，closed 没了）：work 存在且 originSession
      // 未归档 ⇒ 保留；已归档（或根本没有协作账）且无在用执行者、无自有进程/reclaimPending
      // ⇒ 释放——既不能泄漏环境，也不能误收未归档工作的环境。
      const work = store.collaboration.collabForSession(root)
      if (work !== undefined && !isArchived(work.collabId)) continue
      if ([...lastRuns.values()].some(run => run.session !== null && workRoot(run.session) === root && (run.owned.length > 0 || run.reclaimPending))) continue
      environments.delete(root)
      const closing = network.close()
      closingEnvironments.add(closing)
      void closing.then(() => closingEnvironments.delete(closing), error => options.log?.(`工作网络连接尚未收妥：${String(error)}`))
    }
  }

  function liveOf(session: string): Executor | undefined {
    for (const one of executors) {
      if (!one.readonlyWake && one.run.ended === undefined && one.run.session === session) return one
    }
    return undefined
  }

  /** 起一个还没开张的执行者——**窗口的第一条命令**走它（空白启动页此时才有进程）。 */
  /**
   * 起一代**还没有会话**的执行者。
   *
   * `model` 是**这一条交代带来的**窗口选择（`UserInput.model`）——优先于连接上记的开局请求：
   * 用户刚在窗口里切过模型，第一条消息就该走它，而不是回头读启动时那份。
   */
  function spawnFresh(conn: ClientConn, model?: import('@magic/protocol').ModelSwitchRequest): Executor | undefined {
    const choice = model ?? conn.switch
    const env = conn.remotePeer === undefined
      ? (Object.keys(conn.environment).length > 0 ? conn.environment : conn.localEnvironment)
      : conn.environment
    const spawned = spawn({
      session: null,
      explicit: false,
      environment: env,
      cwd: conn.cwd,
      ...(conn.explicitWorkspace === undefined ? {} : { explicitWorkspace: conn.explicitWorkspace }),
      ...(choice === undefined ? {} : { switch: choice }),
    })
    if (spawned !== undefined) connections.bind(conn, spawned)
    return spawned
  }

  /** 真起一个——登记在**发车那一刻**（不是等它连上来）：两个窗口同时要同一条会话时，
   *  第二个必须**当场**看得见第一个，否则会各起一个。 */
  function spawn(input: SpawnInput): Executor | undefined {
    if (ctx.stopped) return undefined
    if (input.session !== null && isArchived(input.session)) return undefined
    // **单活结构保证**：同会话已有**活**执行器 → 拒绝第二个
    // （普通会话在此兜底；协作成员另由 startMember 复用活执行器并校验上次运行已核销）。
    // ⚠️ 只拦活进程（exited=false 且未 ended）：「已自动收缩退场、核销未完成」的旧代
    // **让位**——新 spawn 接管会话（consumeLedgerInputs 按会话捞账本 pending，天然接管
    // 旧代遗留待办；旧代核销照常异步完成）。把「已退出未核销」也拦下会导致新代被误拒
    // （这条已受理的输入永远无人消费——对账器只扫活执行者集合）。
    if (input.session !== null) {
      const wantReadonly = input.readonlyWake === true
      if (!wantReadonly) {
        for (const one of executors) {
          if (
            one.readonlyWake === true &&
            one.run.session === input.session &&
            one.run.ended === undefined &&
            !one.run.stopping &&
            !one.exited &&
            ctx.btw?.hasActiveForks(one) !== true
          ) {
            one.run.stopping = true
            send(one, { t: 'bye', why: '主会话已启动，空闲只读旁路实例让位' })
            void ctx.runStops?.escalateStop(one)
          }
        }
      }
      const desiredSwitchKey = JSON.stringify(input.switch ?? null)
      const desiredWorktreeKey = input.activeWorktreeRoot ?? ''
      const duplicate = [...executors].find(
        one =>
          Boolean(one.readonlyWake) === wantReadonly &&
          (!wantReadonly ||
            (!one.run.stopping &&
              (one.readonlySwitchKey ?? 'null') === desiredSwitchKey &&
              (one.readonlyWorktreeKey ?? '') === desiredWorktreeKey)) &&
          one.run.session === input.session &&
          one.run.ended === undefined &&
          !one.exited,
      )
      if (duplicate !== undefined) {
        diagnosticLog.write('warn', 'spawn.duplicate', { ...identity, session: input.session, run: String(duplicate.gen) })
        return undefined
      }
    }
    const wantReadonly = input.readonlyWake === true
    const root = input.session === null ? undefined : workRoot(input.session)
    let network: import('../../state/work-environment.ts').WorkEnvironment
    try {
      if (wantReadonly) {
        const providedEnv = input.environment ?? {}
        const effectiveEnv =
          Object.keys(providedEnv).length > 0
            ? providedEnv
            : (root === undefined ? undefined : environments.get(root)?.env) ?? {}
        network = createWorkEnvironment(effectiveEnv)
      } else {
        network = (root === undefined ? undefined : environments.get(root)) ?? createWorkEnvironment(input.environment ?? {})
      }
    }
    catch (error) { options.log?.(`工作网络配置不可用：${String(error)}`); return undefined }
    const gen = ctx.nextGen
    ctx.nextGen += 1
    const executionId = `${gen}-${crypto.randomUUID()}`
    const ledger = createProcessLedger(owned => {
      executor.run.owned = owned
      refresh(executor.run, now())
      if (!executor.readonlyWake) {
        ctx.saveRuns(true)
        ctx.pushRuns()
      }
    })
    void ctx.mcpHost.syncFromDiskIfChanged()
    let spawned: ExecutorSpawned
    try {
      spawned = options.launch.spawn({
        gen, executionId, socket: ctx.paths.socket, network, environment: network.env,
        session: input.session, cwd: input.cwd, magic: options.magic,
        records: store, ledger,
        ...(input.explicitWorkspace === undefined ? {} : { explicitWorkspace: input.explicitWorkspace }),
        ...(input.switch === undefined ? {} : { switch: input.switch }),
        ...(input.activeWorktreeRoot === undefined ? {} : { activeWorktreeRoot: input.activeWorktreeRoot }),
        ...(input.readonlyWake === true ? { readonlyWake: true as const } : {}),
      })
    } catch (error) {
      options.log?.(`装配 Agent 不成：${String(error)}`)
      if (![...environments.values()].includes(network)) {
        const closing = network.close()
        closingEnvironments.add(closing)
        void closing.then(() => closingEnvironments.delete(closing), error => options.log?.(String(error)))
      }
      return undefined
    }
    const link = spawned.link

    const executor: Executor = {
      ledger, network,
      gen,
      executionId,
      run: newRunRecord({
        gen,
        executionId,
        session: input.session,
        startedAt: now(),
        explicit: input.explicit,
        ...(wantReadonly ? { readonlyWake: true as const } : {}),
      }),
      spawned,
      exited: false,
      link,
      ...(input.readonlyWake === true
        ? {
            readonlyWake: true as const,
            readonlySwitchKey: JSON.stringify(input.switch ?? null),
            readonlyWorktreeKey: input.activeWorktreeRoot ?? '',
          }
        : {}),
      diagnostic: (level, event, data) => diagnosticLog.write(level, event, { ...identity, run: String(gen), ...(data ?? {}) }),
    }

    // 只读旁路唤醒绝不占用或污染工作根 `environments.set(root, ...)`，防止空/旁观者环境覆写后续真实写者的环境变量。
    environments.set(wantReadonly ? executionId : (root ?? executionId), network)
    executors.add(executor)
    ctx.mcpHost.pushSnapshotTo(executor)
    let failing = false
    const failed = (error: unknown) => {
      if (failing) return
      failing = true
      executor.run.stopping = true
      executor.run.reclaimNote = `工作记录处理失败：${String(error)}`
      for (const conn of connections.watching(executor)) conn.link.send({ t: 'line', text: executor.run.reclaimNote })
      diagnosticLog.write('error', 'executor.record.failed', { ...identity, run: String(gen) })
      if (!executor.exited && executor.run.ended === undefined) {
        executor.link.send({ t: 'bye', why: executor.run.reclaimNote })
        void ctx.runStops.escalateStop(executor)
      }
    }
    link.onMessage(message => { try { ctx.onExecutorMessage(executor, message) } catch (error) { options.log?.(`[failed] ${String(error)} @${message.t} ${JSON.stringify(message).slice(0, 200)}`); failed(error) } })
    link.onClose(() => { ctx.mcpHost.cancelExecutorCalls(executor) })

    spawned.onExit((reason) => {
      executor.exited = true
      ctx.control.exited(executor)
      try { ctx.retire(executor, reason) } catch (error) { failed(error) }
    })

    diagnosticLog.write('info', 'executor.started', { ...identity, run: String(gen), ...(input.session === null ? {} : { session: input.session }) })
    options.log?.(`起了执行者 第 ${gen} 代 会话=${input.session ?? '（还没开张）'}`)
    if (!executor.readonlyWake) {
      try { ctx.saveRuns(true) } catch (error) { failed(error); return undefined }
      ctx.pushRuns()
    }
    return executor
  }

  /** 接回已有会话；查看历史不触发执行，明确输入才启动下一代。 */
  function retarget(conn: ClientConn, session: string): void {
    if (isArchived(session)) { conn.link.send({ t: 'line', text: ARCHIVED_NOTE }); return }
    if (!store.hasSession(session)) {
      conn.link.send({ t: 'line', text: '该会话已不可达，未切换当前工作。' })
      return
    }
    const activeBtwSession = ctx.btw?.forkSessionOfConn(conn.id)
    if (
      (conn.selectedSession !== null && conn.selectedSession !== session) ||
      (activeBtwSession !== undefined && activeBtwSession !== session)
    ) {
      ctx.btw?.dropConn(conn.id)
    }
    const live = liveOf(session)
    if (live !== undefined) {
      connections.bind(conn, live)
      void ctx.catalog(conn).then(() => ctx.readHistory(conn, session)).then(() => ctx.publishCollaboration(conn))
      void ctx.pushGitState(conn, session)
      return
    }

    connections.selectSession(conn, session)
    ctx.replayQuestions(conn, session)
    void ctx.catalog(conn).then(() => ctx.readHistory(conn, session)).then(() => ctx.publishCollaboration(conn))
    void ctx.pushGitState(conn, session)
  }

  function bindEnvironment(executor: Executor, session: string | null): void {
    if (session === null) return
    const root = workRoot(session)
    environments.delete(executor.executionId)
    const previous = environments.get(root)
    environments.set(root, executor.network)
    if (previous !== undefined && previous !== executor.network && ![...executors].some(one => one.network === previous)) {
      const closing = previous.close()
      closingEnvironments.add(closing)
      void closing
        .catch(error => options.log?.(`工作网络连接尚未收妥：${String(error)}`))
        .finally(() => { closingEnvironments.delete(closing) })
    }
  }

  /** 送一条**命令**——`send` 的那一层皮（读起来仍是「送一条命令」）。 */
  function deliver(executor: Executor, command: Command): void {
    // 旧菜单观察到的责任在下一次输入受理时失效，即使复用同一执行者也不能误停下一轮。
    if (command.type === 'input.submit' || (command.type === 'input.manage' && (command.action === 'continue' || command.action === 'consume'))) {
      executor.run.busy = true
      refresh(executor.run, now())
      ctx.stopGenerations.set(executor.run, ctx.nextStopGeneration++)
      if (executor.run.session !== null) ctx.clearTurnNotice(executor.run.session, { explicit: true })
    }
    if (command.type === 'turn.interrupt' && executor.run.session !== null) ctx.clearTurnNotice(executor.run.session, { explicit: true })
    send(executor, { t: 'cmd', cmd: command })
  }

  ctx.releaseEnvironments = releaseEnvironments
  ctx.environmentFor = environmentFor
  ctx.liveOf = liveOf
  ctx.spawnFresh = spawnFresh
  ctx.spawn = spawn
  ctx.retarget = retarget
  ctx.bindEnvironment = bindEnvironment
  ctx.deliver = deliver
}
