/**
 * 单会话实例（`ConversationSession`）——`ConversationService`（`./sessions.ts`）所持有的单条会话执行面。
 *
 * 本模块作为组合根，按职责装配子模块：
 * - `service-insert-bus.ts`：插入式消息让出探测与订阅总线；
 * - `service-compact.ts`：压缩器构造与串行刷写协调；
 * - `service-queue-ops.ts`：协作消费、插入消费、中断暂留与纯文本合并；
 * - `service-hooks.ts`：内置生命周期钩子注册与轮次边界派发；
 * - `service-turn.ts`：条目落账回调、合并项回队与轮次后处理；
 * - `service-drain.ts`：串行排空主循环、状态转场、唤起与中断；
 * - `service-lifecycle.ts`：关闭幂等、有序停机与恢复重建。
 */
import type { TurnId, UserInput } from '@magic/protocol'
import { createAgentHooks } from '../hooks/agent-points.ts'
import type { HookHandle } from '../hooks/types.ts'
import { createGoalGate, type GoalGate } from './goal.ts'
import { acceptInput, manageInput, type QueueBundle, type QueueItem, type SupplementItem } from './input-ledger.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import { tidyWorkingMemory } from './memory-tidy.ts'
import { DEFAULT_CONTEXT_POLICY, type ContextPolicy } from './policy.ts'
import { buildSystemPrompt } from './prompt/index.ts'
import { createRefDelivery } from './refs.ts'
import { createRulesDelivery } from './rules.ts'
import { createCompactCoordinator, type CompactCoordinator } from './service-compact.ts'
import { createDrainScheduler, type DrainScheduler } from './service-drain.ts'
import { registerSessionHooks, runAfterUserEntry } from './service-hooks.ts'
import { createInsertBus, type InsertBus } from './service-insert-bus.ts'
import {
  createCloseGuard,
  rebuildSession,
  shutdownSession,
  type SessionCloseGuard,
} from './service-lifecycle.ts'
import { consumeInserts, createCollaborationBridge } from './service-queue-ops.ts'
import type {
  ConversationDeps,
  ConversationSession,
  SessionRunState,
  SessionTurnProgress,
} from './service-types.ts'
import { createSessionTitleService } from './session-title.ts'
import { createSideForkManager, type SideForkManager } from './side-fork.ts'
import { createSkillsDelivery } from './skills.ts'

export type {
  ConversationDeps,
  ConversationSession,
  RebuildReport,
  SubmitRefusal,
} from './service-types.ts'

function buildSessionSystemPrompt(deps: ConversationDeps): string {
  const base = buildSystemPrompt(deps.prompt ?? {}, {
    ...(deps.promptSections ? { sections: deps.promptSections } : {}),
    ...(deps.extraPromptBlocks ? { extraBlocks: deps.extraPromptBlocks } : {}),
  })
  return deps.notes
    ? `${base}\n\n自身工作笔记目录：${deps.notes.directory}（持久跨压缩工作记忆，按需读写 MEMORY.md；仅限自身笔记工具使用，不扩大业务或 exec 权限）。`
    : base
}

function createSessionDeliveries(deps: ConversationDeps, onTitleDone: () => void) {
  const now = deps.now ?? Date.now
  const sideGateway = deps.continuationGateway ?? deps.gateway
  return {
    titles:
      deps.setTitle === undefined
        ? undefined
        : createSessionTitleService({
            session: deps.session,
            gateway: sideGateway,
            records: deps.records,
            setTitle: deps.setTitle,
            now,
            onDone: onTitleDone,
          }),
    goalGate:
      deps.goal === undefined
        ? undefined
        : createGoalGate({
            session: deps.session,
            gateway: sideGateway,
            goal: deps.goal,
            records: deps.records,
            now,
          }),
    rules: deps.rules === undefined ? undefined : createRulesDelivery(deps.rules, deps.formatRules),
    skills: deps.skills === undefined ? undefined : createSkillsDelivery(deps.skills),
    refs: createRefDelivery({
      records: deps.records,
      session: deps.session,
      notes: deps.notes,
      skills: deps.skills,
      materials: deps.materials,
      blobs: deps.records.blobs,
    }),
  }
}

function createSessionFacade(ctx: {
  readonly deps: ConversationDeps
  readonly state: SessionRunState
  readonly progress: SessionTurnProgress
  readonly pending: readonly QueueItem[]
  readonly bundle: QueueBundle
  readonly compact: CompactCoordinator
  readonly insertBus: InsertBus
  readonly scheduler: DrainScheduler
  readonly closeGuard: SessionCloseGuard
  readonly sideForks: SideForkManager
  readonly goalGate: GoalGate | undefined
}): ConversationSession {
  const { deps, state, progress, pending, bundle, compact, insertBus, scheduler, closeGuard, sideForks, goalGate } = ctx
  const { sink, stamper } = deps

  return {
    compact: (request, signal, started) => compact.request(request, signal, started),
    tidyMemory(request, signal) {
      if (state.closed) {
        return Promise.resolve({ requestId: request.requestId, state: 'failed', reason: '执行实例已关闭' })
      }
      return tidyWorkingMemory(
        {
          records: deps.records,
          session: deps.session,
          gateway: deps.continuationGateway ?? deps.gateway,
          notes: deps.notes,
          capacity: deps.capacity,
          sink,
          stamper,
          now: deps.now ?? Date.now,
        },
        { requestId: request.requestId, focus: request.focus, signal },
      )
    },
    setGoal(request) {
      if (goalGate === undefined || state.closed) return
      switch (request.action) {
        case 'stop': goalGate.stopGoal(); break
        case 'pause': goalGate.pauseGoal(); break
        case 'resume': goalGate.resumeGoal(); break
        case 'set': goalGate.setGoal(request.text); break
      }
      sink.emit(stamper.stamp('goal.changed', { goal: goalGate.current() }))
    },
    supplement(input, shared) {
      return new Promise((resolve) => acceptInput(bundle, input, shared, resolve))
    },
    wake: () => scheduler.wake(),
    manage(command) {
      manageInput(bundle, command)
    },
    submit(input: UserInput): void {
      if (state.closed) return
      if (input.local === true) {
        sink.emit(
          stamper.stamp('input.local', {
            text: input.text,
            refs: input.refs ?? [],
            ref: input.ref ?? crypto.randomUUID(),
          }),
        )
        return
      }
      acceptInput(bundle, input, false)
    },
    interrupt: () => scheduler.interrupt(),
    shutdown: () =>
      shutdownSession({
        state,
        sideForks,
        abortCompact: () => compact.abort(),
        compactFlight: () => compact.flight(),
        holdQueued: () => scheduler.holdQueued(),
        drainFlight: () => scheduler.flight(),
        drainFailure: () => scheduler.failure(),
        closeGuard,
      }),
    busy: () => state.running || pending.length > 0 || compact.isPending(),
    insertWake: insertBus.trigger,
    askBtw(request) {
      if (state.closed) {
        request.onState({
          forkId: request.forkId,
          requestId: request.requestId,
          state: 'failed',
          beforeFirstToken: true,
          reason: '会话执行实例已关闭',
        })
        return Promise.resolve()
      }
      return sideForks.ask(request)
    },
    cancelBtw(forkId, requestId) {
      sideForks.cancel(forkId, requestId)
    },
    closeBtw(forkId) {
      sideForks.close(forkId)
    },
    rebuild: (handoff) => rebuildSession({ session: deps.session, state, progress }, handoff),
  }
}

/**
 * 造一条会话实例——装配根的 `open` 工厂按会话各造一份。
 *
 * 构造期即装配系统提示词：注入值缺项当场抛 `PromptVarsError`（在挂载内置钩子之前）。
 */
export function createConversationSession(deps: ConversationDeps): ConversationSession {
  const { sink, stamper } = deps
  const hooks = deps.hooks ?? createAgentHooks()
  const policy: ContextPolicy = { ...DEFAULT_CONTEXT_POLICY, ...deps.context }
  const progress: SessionTurnProgress = { turnFloor: 0, started: false }
  const state: SessionRunState = { closed: false, running: false, current: undefined }
  const pending: QueueItem[] = []
  const supplements: SupplementItem[] = []
  const inserts: SupplementItem[] = []
  const queues = { pending, supplements, inserts }

  let runtime!: LoopRuntime
  let scheduler!: DrainScheduler
  let titleHandle: HookHandle | undefined
  const getRuntime = (): LoopRuntime => runtime

  const insertBus = createInsertBus({ state, inserts, records: deps.records })
  const compact = createCompactCoordinator({
    deps,
    policy,
    state,
    queues,
    getRuntime,
    startDrain: () => scheduler.startDrain(),
  })
  const deliveries = createSessionDeliveries(deps, () => {
    titleHandle?.unregister()
    titleHandle = undefined
  })

  const afterUserEntry = (
    entry: Parameters<typeof runAfterUserEntry>[0]['entry'],
    committedInput: UserInput,
    committedText: string,
    committedRefs: readonly string[] | undefined,
  ) =>
    runAfterUserEntry({
      session: deps.session,
      hooks,
      state,
      goalGate: deliveries.goalGate,
      sink,
      stamper,
      entry,
      committedInput,
      committedText,
      committedRefs,
    })

  const collaboration = createCollaborationBridge({ deps, state, supplements, compact, getRuntime })
  const consumeQueuedInserts = () =>
    consumeInserts({
      deps,
      state,
      inserts,
      insertBus,
      getRuntime,
      runAfterUserEntry: afterUserEntry,
    })

  const bundle: QueueBundle = {
    deps,
    sink,
    stamper,
    state,
    pending,
    supplements,
    inserts,
    startDrainIfIdle: () => scheduler.startDrainIfIdle(),
    onBeforeInsertQueued: () => insertBus.refresh(),
    onInsertWithdrawn: () => insertBus.refresh(),
    onInsertQueued: () => insertBus.notify(),
  }

  runtime = {
    session: deps.session,
    systemPrompt: buildSessionSystemPrompt(deps),
    gateway: deps.gateway,
    tools: deps.tools,
    records: deps.records,
    stepIdentity: deps.stepIdentity,
    sink,
    stamper,
    nextTurnId: (): TurnId => deps.records.allocateTurn((deps.now ?? Date.now)(), progress.turnFloor),
    now: deps.now ?? Date.now,
    blobThreshold: policy.blobThreshold,
    compact: compact.compactor,
    ...(deps.capacity ? { capacity: deps.capacity } : {}),
    rules: deliveries.rules,
    skills: deliveries.skills,
    refs: deliveries.refs,
    acceptsImages: deps.acceptsImages,
    hooks,
    collaboration,
    consumeInserts: consumeQueuedInserts,
    insertWake: insertBus.trigger,
  }

  const closeGuard = createCloseGuard(hooks, deps.session, deps.closeState)
  const sideForks = createSideForkManager({
    session: deps.session,
    runtime,
    gateway: () => deps.continuationGateway ?? deps.gateway,
    records: deps.records,
    tools: () => runtime.tools.definitions(),
    materials: deps.materials,
    skills: deps.skills,
    notes: deps.notes,
    collaboration: deps.collaboration,
    acceptsImages: deps.acceptsImages,
    capacity: deps.capacity,
    now: deps.now ?? Date.now,
  })

  titleHandle = registerSessionHooks({
    deps,
    hooks,
    state,
    runtime,
    collaboration,
    titles: deliveries.titles,
    rules: deliveries.rules,
    goalGate: deliveries.goalGate,
    sink,
    stamper,
  })

  scheduler = createDrainScheduler({
    deps,
    hooks,
    state,
    progress,
    queues,
    runtime,
    collaboration,
    insertBus,
    compact,
    sink,
    stamper,
    runAfterUserEntry: afterUserEntry,
  })

  return createSessionFacade({
    deps,
    state,
    progress,
    pending,
    bundle,
    compact,
    insertBus,
    scheduler,
    closeGuard,
    sideForks,
    goalGate: deliveries.goalGate,
  })
}
