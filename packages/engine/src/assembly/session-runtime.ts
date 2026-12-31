/** 会话链注册表、信封铸造转发、对话服务与会话级委托动作 —— 装配的会话运行态。 */
import type {
  EventDataOf,
  EventKind,
  KernelEvent,
  SessionId,
  Timestamp,
} from '@magic/protocol'
import {
  createConversationService,
  createPlanReader,
  type SessionInstance,
  type WorkspaceResolver,
} from '@magic/agent-core'
import { createActions, type SessionPorts } from '../actions/index.ts'
import { canAutoConsume } from '../data/index.ts'
import type { LoadedConfig } from '../state/index.ts'
import type { EngineEventStamper } from './agent-assembly/events.ts'
import { createAgentSession, type AgentSession } from './agent-assembly/session.ts'
import type { GitStateDomain } from './git-state.ts'
import type { ModelDomain } from './model-registry.ts'
import type { SharedResources } from './shared-resources.ts'
import type { AssembleOptions, Assembly } from './types.ts'
import type { WorktreeDomain } from './worktree-domain.ts'

export type SessionRegistry = {
  readonly current: () => AgentSession | undefined
  readonly get: (session: SessionId) => AgentSession | undefined
  readonly values: () => IterableIterator<AgentSession>
  readonly setCurrent: (session: AgentSession) => void
  readonly register: (session: SessionId, opened: AgentSession) => void
  readonly clearCurrent: () => void
  readonly consumePendingWake: () => boolean
  readonly markPendingWake: () => void
  readonly stampOrEphemeral: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
  readonly forwardStamper: EngineEventStamper
  readonly actionPorts: () => SessionPorts
}

export function createSessionRegistry(deps: { readonly now: () => Timestamp }): SessionRegistry {
  let currentChain: AgentSession | undefined
  const chains = new Map<SessionId, AgentSession>()
  let pendingWake = false

  const requireActiveStamper = (): EngineEventStamper => {
    if (currentChain === undefined) {
      throw new Error('信封铸造器还没就位——装配次序错了（会话链要先开一条）')
    }
    return currentChain.stamper
  }

  const active = (): AgentSession => {
    if (currentChain === undefined) throw new Error('会话链还没开——装配次序错了')
    return currentChain
  }

  return {
    current: () => currentChain,
    get: (session) => chains.get(session),
    values: () => chains.values(),
    setCurrent: (session) => { currentChain = session },
    register: (session, opened) => {
      chains.set(session, opened)
      currentChain = opened
    },
    clearCurrent: () => { currentChain = undefined },
    consumePendingWake: () => {
      if (!pendingWake) return false
      pendingWake = false
      return true
    },
    markPendingWake: () => { pendingWake = true },
    stampOrEphemeral: <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
      currentChain !== undefined
        ? currentChain.stamper.stamp(kind, data)
        : ({ id: 0, session: '', turn: null, at: deps.now(), kind, data } as KernelEvent),
    forwardStamper: {
      stamp: (kind, data) => requireActiveStamper().stamp(kind, data),
      beginTurn: (turn) => requireActiveStamper().beginTurn(turn),
      beginStep: (step) => requireActiveStamper().beginStep?.(step),
      setGeneration: (generation) => requireActiveStamper().setGeneration?.(generation),
    },
    actionPorts: () => {
      const current = active()
      return {
        session: current.session,
        records: current.records,
        tools: current.tools,
        stamper: current.stamper,
      }
    },
  }
}

export type SessionDelegates = Pick<
  Assembly,
  | 'compact'
  | 'tidyMemory'
  | 'setGoal'
  | 'askBtw'
  | 'cancelBtw'
  | 'closeBtw'
  | 'hasPendingInput'
  | 'hasPendingLedgerInput'
  | 'wakeCollaboration'
  | 'consumeLedgerInputs'
  | 'supplementCollaboration'
>

export type SessionConversation = {
  readonly conversation: ReturnType<typeof createConversationService>
  readonly actions: ReturnType<typeof createActions>
  readonly stampTransient: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
  readonly delegates: SessionDelegates
}

function createOpenSession(deps: {
  readonly options: AssembleOptions
  readonly loaded: LoadedConfig
  readonly now: () => Timestamp
  readonly workspace: WorkspaceResolver
  readonly resources: SharedResources
  readonly sessions: SessionRegistry
  readonly modelDomain: ModelDomain
  readonly worktree: WorktreeDomain
  readonly gitState: GitStateDomain
  readonly getConversation: () => ReturnType<typeof createConversationService>
}): (session: SessionId) => SessionInstance {
  const { options, loaded, now, workspace, resources, sessions, modelDomain, worktree, gitState, getConversation } = deps

  return (session) => {
    const previous = sessions.get(session)
    if (previous !== undefined) {
      sessions.setCurrent(previous)
      return previous
    }
    const initialActiveRoot = worktree.currentActiveRoot(session)
    const opened = createAgentSession({
      session,
      magic: options.magic,
      coding: resources.coding,
      context: options.context,
      prompt: options.prompt,
      webSource: options.webSource,
      modelGateway: options.modelGateway,
      collaboration: options.collaboration,
      collaborationChanged: options.collaborationChanged,
      loaded,
      recordsStore: resources.recordsStore,
      workspace,
      isolation: worktree.createSessionIsolation(session),
      ...(initialActiveRoot === undefined ? {} : { activeWorktreeRoot: initialActiveRoot }),
      sudoAuth: options.sudoAuth,
      scheduleMutate: options.scheduleMutate,
      sink: resources.sink,
      now,
      signal: resources.signal,
      network: resources.network,
      projectRules: resources.projectRules,
      rulesSources: resources.rulesSources,
      rulesLinkSources: resources.rulesLinkSources,
      skills: resources.skills,
      materials: resources.materials,
      mcpTools: resources.mcpTools,
      goal: resources.recordsStore.goal,
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
      onBackgroundChanged: (view) => {
        worktree.recordBackgroundView(session, view)
      },
      ...(options.onHookDiagnostic === undefined ? {} : { onHookDiagnostic: options.onHookDiagnostic }),
      ...(options.registerSessionHooks === undefined ? {} : { registerSessionHooks: options.registerSessionHooks }),
      setTitle: options.aiTitle === true
        ? (targetSession, title, at) => {
            resources.recordsStore.setSessionTitle(targetSession, title, at)
            void getConversation().announceTitleWritten()
          }
        : undefined,
      model: {
        create: (selection, stamper) => {
          const current = modelDomain.modelsOf()
          return current === undefined ? undefined : modelDomain.source.registry(selection ?? current.current(), stamper)
        },
        cantrip: modelDomain.source.cantrip,
        canDistill: () => { modelDomain.source.sync(); return modelDomain.source.configured?.cantrip !== undefined },
        connections: () => Object.keys(modelDomain.source.providers).length,
        webSource: modelDomain.source.webSource,
      },
    })
    sessions.register(session, opened)
    gitState.resetLastGitKey()
    if (sessions.consumePendingWake()) opened.service.wake()
    if (options.readonlyWake !== true) {
      resources.sink.emit(opened.stamper.stamp('background.state', opened.backgroundView()))
    }
    return opened
  }
}

function createSessionDelegates(
  sessions: SessionRegistry,
  conversation: ReturnType<typeof createConversationService>,
): SessionDelegates {
  return {
    compact: (session, request, signal, started) => {
      const target = sessions.get(session)
      if (target === undefined) {
        return Promise.resolve({ requestId: request.requestId, state: 'failed', reason: '目标会话未装配，未执行压缩' })
      }
      return target.service.compact(request, signal, started)
    },
    tidyMemory: (session, request, signal) => {
      const target = sessions.get(session)
      if (target === undefined) {
        return Promise.resolve({
          requestId: request.requestId,
          ...(request.focus === undefined ? {} : { focus: request.focus }),
          state: 'failed',
          reason: '目标会话未装配，未整理笔记',
        })
      }
      return target.service.tidyMemory(request, signal)
    },
    setGoal: (session, request) => {
      const target = sessions.get(session)
      if (target === undefined) return
      target.service.setGoal(request)
    },
    askBtw: (session, request) => {
      const target = sessions.get(session)
      if (target === undefined) {
        request.onState({
          forkId: request.forkId,
          requestId: request.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '目标会话尚未在当前执行进程中装配',
        })
        return Promise.resolve()
      }
      return target.askBtw(request)
    },
    cancelBtw: (session, forkId, requestId) => {
      sessions.get(session)?.cancelBtw(forkId, requestId)
    },
    closeBtw: (session, forkId) => {
      sessions.get(session)?.closeBtw(forkId)
    },
    hasPendingInput: () => [...sessions.values()].some(one => one.service.busy()),
    hasPendingLedgerInput: () => [...sessions.values()].some(one => one.records.inputs.list().some(canAutoConsume)),
    wakeCollaboration: () => {
      const activeChain = sessions.current()
      if (activeChain === undefined) { sessions.markPendingWake(); return }
      activeChain.service.wake()
    },
    consumeLedgerInputs: async () => {
      const activeChain = sessions.current()
      if (activeChain === undefined) { sessions.markPendingWake(); return }
      const pending = activeChain.records.inputs.list().filter(canAutoConsume)
      if (pending.length === 0) { activeChain.service.wake(); return }
      for (const row of pending) {
        conversation.submit(row.input)
      }
      activeChain.service.wake()
    },
    supplementCollaboration: async (input) => {
      const activeChain = sessions.current()
      if (activeChain === undefined) return
      await activeChain.service.supplement(input, false)
    },
  }
}

export function createSessionConversation(deps: {
  readonly options: AssembleOptions
  readonly loaded: LoadedConfig
  readonly now: () => Timestamp
  readonly workspace: WorkspaceResolver
  readonly resources: SharedResources
  readonly sessions: SessionRegistry
  readonly modelDomain: ModelDomain
  readonly worktree: WorktreeDomain
  readonly gitState: GitStateDomain
}): SessionConversation {
  const { options, loaded, now, workspace, resources, sessions, modelDomain, worktree, gitState } = deps
  const { recordsStore, sink, coding } = resources

  let conversationRef: ReturnType<typeof createConversationService>
  const open = createOpenSession({
    options,
    loaded,
    now,
    workspace,
    resources,
    sessions,
    modelDomain,
    worktree,
    gitState,
    getConversation: () => conversationRef,
  })

  // 未显式指定 ids/kinds 时仅暴露 user 会话，保持无会话控制流与内部成员/定时会话隔离。
  const conversation = createConversationService({
    session: options.session,
    open,
    records: {
      listSessions: async query =>
        recordsStore.listSessions({
          ...query,
          ...(query?.ids === undefined && query?.kinds === undefined ? { kinds: ['user'] } : {}),
        }),
      readEntries: recordsStore.readEntries,
      readEntriesBack: recordsStore.readEntriesBack,
      readEvents: session => recordsStore.serviceFor(session).readEvents(session),
      blobs: recordsStore.blobs,
    },
    readPlan: session => createPlanReader({ records: recordsStore.serviceFor(session), session }).readPlan(),
    setTitle: (session, title, at) => recordsStore.setSessionTitle(session, title, at),
    sink,
    now,
  })
  conversationRef = conversation

  const actions = createActions({ conversation, sink, now, coding })

  // 目录查询与只读反馈统一走瞬时信封，允许在尚无活跃会话时以 session="" 发散且零落库。
  const stampTransient = <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
    ({
      id: 0,
      session: conversation.active() ?? sessions.current()?.session ?? '',
      turn: null,
      at: now(),
      kind,
      data,
    }) as KernelEvent

  return {
    conversation,
    actions,
    stampTransient,
    delegates: createSessionDelegates(sessions, conversation),
  }
}
