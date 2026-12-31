/**
 * 实时会话模型解析与多 Agent 协作服务接线。
 *
 * 模型继承不变量：
 * - `createSessionEffectiveModelReader` 优先读取活执行者当前生效模型，其次结合会话摘要与配置解析，
 *   最后回退成员持久模型，供 Worker 创建与定时任务模型继承共用同一真源。
 */
import { PENDING_INPUT_LIMIT, type AgentModelConfig, type CollabMember, type UserInput } from '@magic/protocol'
import { resolveModelSource } from '@magic/agent-core'
import { canAutoConsume } from '../../data/index.ts'
import { resolveManagedModel } from '../../state/agent-models.ts'
import { loadConfig } from '../../state/index.ts'
import { tierForModel } from '../../state/observation.ts'
import { sendToExecutor as send } from '../executor-control.ts'
import { refresh } from '../facts.ts'
import { ARCHIVED_NOTE } from '../session-management.ts'
import { createManagedCollaboration } from '../work-coordination.ts'
import type { Btw, Collaboration, Connections, Control, Sessions } from './context.ts'
import type { ManagerLateHooks, ManagerState } from './context-factory.ts'

export type SessionEffectiveModelDeps = {
  readonly state: Pick<ManagerState, 'options' | 'store' | 'flags'>
  readonly lateHooks: Pick<ManagerLateHooks, 'liveOf'>
}

export type CollaborationWiringDeps = {
  readonly state: Pick<ManagerState, 'options' | 'now' | 'store' | 'executors' | 'stopGenerations' | 'flags'>
  readonly lateHooks: Pick<
    ManagerLateHooks,
    | 'liveOf'
    | 'environmentFor'
    | 'worktree'
    | 'rows'
    | 'startMember'
    | 'cancelMembers'
    | 'pushRuns'
    | 'clearTurnNotice'
    | 'runStops'
    | 'notify'
    | 'releaseEnvironments'
    | 'native'
    | 'publishCollaboration'
  >
  readonly connections: Connections
  readonly sessions: Sessions
  readonly control: Control
  readonly btw: Btw
  readonly readSessionEffectiveModel: (session: string) => AgentModelConfig | undefined
}

/** 读取会话当前实际生效模型（活执行者优先 → 会话摘要 + 当前配置 → 成员持久模型）。 */
export function createSessionEffectiveModelReader({
  state,
  lateHooks,
}: SessionEffectiveModelDeps): (session: string) => AgentModelConfig | undefined {
  const { options, store } = state
  return (session: string): AgentModelConfig | undefined => {
    const liveModel = lateHooks.liveOf(session)?.run.model
    if (liveModel !== undefined) return liveModel
    if (state.flags.storeClosed) return undefined
    const member = store.collaboration.getMemberBySession(session)
    const summary = store.readSessionSummary(session)
    if (summary?.model !== undefined && summary.modelProvider !== undefined) {
      try {
        const loaded = loadConfig({ magic: options.magic })
        const providerConfig = loaded.config.providers[summary.modelProvider]
        if (providerConfig !== undefined) {
          const source = resolveModelSource(providerConfig, summary.model)
          const choice = summary.modelChoice ?? tierForModel(
            loaded.config.models,
            summary.modelProvider,
            summary.model,
            loaded.config.defaultTier,
          )
          const reasoning = member?.model !== undefined
            && member.model.choice === choice
            && member.model.provider === summary.modelProvider
            && member.model.model === summary.model
            ? member.model.reasoning
            : undefined
          return {
            choice,
            provider: summary.modelProvider,
            model: summary.model,
            protocol: source.protocol,
            endpoint: source.endpoint,
            ...(reasoning === undefined ? {} : { reasoning }),
          }
        }
      } catch {
        // 配置暂时不可读时回退成员持久模型。
      }
    }
    return member?.model
  }
}

export function createCollaborationService(deps: CollaborationWiringDeps): Collaboration {
  const { state, lateHooks, connections, sessions, control, btw, readSessionEffectiveModel } = deps
  const { options, now, store, executors } = state
  const { clients } = connections

  const createWorkerSession = async ({ originSession, at }: { readonly originSession: string; readonly at: number }): Promise<string> => {
    const id = crypto.randomUUID()
    store.createSession(id, at, 'worker')
    const originMeta = (await store.listSessions({ ids: [originSession] }))[0]
    if (originMeta !== undefined && originMeta.workspace !== undefined && originMeta.workspace.length > 0) {
      store.anchorSessionWorkspace(id, originMeta.workspace)
    }
    return id
  }

  const primaryRootOf = async (session: string): Promise<string | undefined> => {
    const liveRoot = lateHooks.liveOf(session)?.run.workspace[0]
    if (liveRoot !== undefined) return liveRoot
    const metaRoot = (await store.listSessions({ ids: [session] }))[0]?.workspace?.[0]
    if (metaRoot !== undefined) return metaRoot
    return [...clients.values()].find(c => c.selectedSession !== null && sessions.workRoot(c.selectedSession) === session)?.cwd
  }

  const acceptCollaborationInput = (session: string, input: UserInput): void => {
    const records = store.serviceFor(session)
    const durable = { ...input, ref: input.ref ?? crypto.randomUUID() }
    const rejectWith = (reason: string, kind: 'capacity' | 'closing' | 'archived'): never => {
      records.inputs.reject(durable, reason, now(), kind)
      lateHooks.pushRuns()
      const error = new Error(reason) as Error & { rejectedKind?: 'capacity' | 'closing' | 'archived' }
      error.rejectedKind = kind
      throw error
    }
    if (sessions.isArchived(session)) rejectWith(ARCHIVED_NOTE, 'archived')
    if (records.inputs.list().filter(one => one.state === 'pending').length >= PENDING_INPUT_LIMIT) {
      rejectWith('待办已满', 'capacity')
    }
    records.inputs.accept(durable, now())
    const live = lateHooks.liveOf(session)
    if (live === undefined || live.link.closed) return
    live.run.busy = true
    refresh(live.run, now())
    lateHooks.clearTurnNotice(session, { explicit: true })
    state.stopGenerations.set(live.run, state.flags.nextStopGeneration++)
    send(live, { t: 'collaboration.input' })
  }

  const configureExecutor = async (session: string, model: AgentModelConfig): Promise<AgentModelConfig> => {
    for (const one of executors) {
      if (
        one.readonlyWake === true &&
        (one.readonlySwitchKey ?? 'null') === 'null' &&
        one.run.session === session &&
        one.run.ended === undefined &&
        !one.run.stopping &&
        !one.exited
      ) {
        if (one.run.ready || btw.hasActiveForks(one)) {
          await control.configure(one, model).catch(() => undefined)
        } else {
          one.run.stopping = true
          send(one, { t: 'bye', why: '成员模型已切换，回收尚未就绪的旧只读旁路实例' })
          void lateHooks.runStops.escalateStop(one)
        }
      }
    }
    const live = lateHooks.liveOf(session)
    if (live === undefined) store.setSessionModel(session, model.model, model.provider, model.choice)
    else await control.configure(live, model)
    return model
  }

  const startMember = (member: CollabMember): void => {
    void lateHooks.startMember(member).catch(error => {
      const reason = error instanceof Error ? error.message : String(error)
      options.log?.(`启动成员失败：${reason}`)
      if (state.flags.storeClosed) return
      const found = store.collaboration.collabForSession(member.sessionId)
      if (found !== undefined && found.self.state === 'working') {
        store.collaboration.updateMemberState(member.sessionId, {
          state: found.self.name === 'coordinator' ? 'waiting' : 'stopped',
          at: now(),
          lastError: reason,
        })
        collaboration.changed()
      }
    })
  }

  const collaboration = createManagedCollaboration({
    store,
    now,
    accepting: () => !state.flags.stopped,
    loadConfig: async () => loadConfig({ magic: options.magic }).config,
    newSession: createWorkerSession,
    currentSessionModel: readSessionEffectiveModel,
    resolveModel: async ({ session, defaults, role, roleName, config }) => {
      const loaded = loadConfig({ magic: options.magic })
      const resolvedRoleName = roleName ?? (role === undefined
        ? undefined
        : Object.entries(loaded.config?.agentRoles ?? {}).find(([, v]) => JSON.stringify(v) === JSON.stringify(role))?.[0])
      const effectiveDefaults = readSessionEffectiveModel(session) ?? defaults
      return resolveManagedModel({
        magic: options.magic,
        environment: lateHooks.environmentFor(session)?.env ?? {},
        ...(effectiveDefaults === undefined ? {} : { defaults: effectiveDefaults }),
        ...(resolvedRoleName === undefined ? {} : { role: resolvedRoleName }),
        ...(config === undefined ? {} : { model: config }),
      })
    },
    primaryRootOf,
    createWorktree: async ({ session, primaryRoot, branch }) => {
      const res = lateHooks.worktree.create === undefined
        ? { ok: false as const, error: '当前运行环境不支持创建 worktree' }
        : await lateHooks.worktree.create({
            session,
            workRoot: session,
            primaryRoot,
            branch,
            createBranch: true,
            switchTo: true,
          })
      if (!res.ok || res.worktree === undefined) return { ok: false, reason: res.error ?? '创建 worktree 失败' }
      return { ok: true, path: res.worktree.path }
    },
    removeWorktree: async ({ session, primaryRoot, target }) => {
      if (lateHooks.worktree.remove === undefined) {
        throw new Error('当前运行环境不支持移除 worktree')
      }
      const res = await lateHooks.worktree.remove({
        session,
        workRoot: session,
        primaryRoot,
        target,
        force: true,
      })
      if (!res.ok) throw new Error(res.error ?? '移除 worktree 失败')
    },
    memberRun: session => lateHooks.rows().find(r => r.session === session),
    hasLiveRun: session => {
      for (const one of executors) {
        if (!one.readonlyWake && one.run.ended === undefined && one.run.session === session) return true
      }
      return false
    },
    start: startMember,
    wake: session => {
      if (sessions.isArchived(session)) return
      const live = lateHooks.liveOf(session)
      if (live !== undefined) send(live, { t: 'collaboration.wake' })
    },
    input: acceptCollaborationInput,
    configureExecutor,
    stopExecutor: async (session) => {
      const live = lateHooks.liveOf(session)
      if (live !== undefined) await lateHooks.cancelMembers([session])
    },
    notify: (session, kind, group, detail, source) => {
      lateHooks.notify(session, kind, group, detail, source)
    },
    changed: () => {
      lateHooks.releaseEnvironments()
      lateHooks.native.changed()
      for (const conn of clients.values()) void lateHooks.publishCollaboration(conn)
      for (const executor of executors) {
        if (executor.readonlyWake) continue
        const session = executor.run.session
        if (session !== null && !sessions.isArchived(session) && store.serviceFor(session).inputs.list().some(one => canAutoConsume(one) && one.purpose === 'next')) {
          send(executor, { t: 'collaboration.wake' })
        }
      }
    },
    log: options.log,
  })

  return collaboration
}
