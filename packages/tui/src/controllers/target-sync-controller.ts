import type { Command, ModelSwitchRequest, RunNotice, RunRow, RunSnapshot, WorkContextSnapshot } from '@magic/protocol'
import { configReasoningOf, modelLabel, reasoningText } from '../boards/capabilities/models.ts'
import type { createModelSettings } from '../boards/capabilities/model-settings.ts'
import type { createMemoryPicker } from '../boards/records/memory-picker.ts'
import { idleHintOf } from '../store/composerSlice.ts'
import {
  appendReceipt,
  escapeHintOf,
  HINT_BOOTING,
  HINT_IDLE,
  HINT_LOST,
  isTargetOffline,
  presentedNoticeOf,
  windowBudgetForModel,
  withRunFacts,
  workspaceLabelOf,
  type ShellView,
  type TargetStatusView,
} from '../view.ts'

export const STARTUP_STEPS: readonly string[] = [
  '连接引擎',
  '预热执行者',
  '装载会话',
  '读取历史',
  '加载模型目录',
  '加载技能目录',
  '读取 git 状态',
]

export type TargetSyncControllerDeps = {
  readonly settingsOnly?: boolean
  readonly initialReady: boolean
  readonly initialRuns?: readonly RunRow[] | undefined
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly isReopening: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly readHistory: (session?: string) => void
  readonly cancelPendingResume: () => void
  readonly resetAccumulator: () => void
  readonly holdResume: (snapshot: RunSnapshot) => void
  readonly finishCurrentExecution: () => void
  readonly handleDetachedDraft: () => void
  readonly refreshDirectory: () => void
  readonly resetComposerForTargetSwitch: () => void
  readonly restoreQueuedOnOffline: (view: ShellView) => { readonly view: ShellView; readonly restoredAny: boolean }
  readonly resetOverlayForTargetSwitch: () => void
  readonly onOverlayTargetGoingOffline: () => void
  readonly hadManagementPendingAndClear: () => boolean
  readonly resetSessionActionsForTargetSwitch: () => void
  readonly clearTaskExitOnOffline: () => boolean
  readonly resetTaskExitForTargetSwitch: () => void
  readonly resetPathsSkillsForTargetSwitch: () => void
  readonly clearWorkPanelPositions: () => void
  readonly resetScheduleForTargetSwitch: () => void
  readonly refreshScheduleIfOpen: () => void
  readonly onBtwOffline?: ((reason: string) => void) | undefined
  readonly refreshConfigIfOpen: () => void
  readonly refreshConfigView?: (view: ShellView) => ShellView
  readonly markConfigDisconnected?: () => void
  readonly onConfigDisconnected?: () => void
  readonly onConfigReconnected?: () => void
  readonly getModels: () => ReturnType<typeof createModelSettings>
  readonly getMemory: () => ReturnType<typeof createMemoryPicker>
}

/** 负责跨节点工作目标切换、远端状态降级与恢复、启动阶段进度及外部运行事实/通知同步。 */
export function createTargetSyncController(deps: TargetSyncControllerDeps) {
  let ready = deps.initialReady
  let startupProgress = 1
  let runRevisionSeen = -1
  let lastPassiveResetContext: WorkContextSnapshot | undefined
  let remoteBootModelListed = false
  const disconnectedHint = deps.settingsOnly ? '集群管理 · /cluster · ctrl+c 退出' : HINT_LOST

  const advanceStartup = (step: number): void => {
    if (step > startupProgress) startupProgress = step
  }

  const resolveCommitStatusHint = (input: ShellView): ShellView => {
    const connected = deps.isConnected()
    const reopening = deps.isReopening()
    if (!connected) {
      return {
        ...input,
        status: { ...input.status, hint: reopening ? '正在重新打开 Magic Code' : disconnectedHint },
      }
    }
    if (!ready) {
      return { ...input, status: { ...input.status, hint: HINT_BOOTING } }
    }
    if (
      startupProgress >= 2 &&
      startupProgress < STARTUP_STEPS.length &&
      input.gitState === null &&
      input.sessionId !== null &&
      !deps.settingsOnly &&
      input.status.state !== 'working' &&
      input.status.state !== 'retrying' &&
      escapeHintOf(input) === undefined
    ) {
      return {
        ...input,
        status: {
          ...input.status,
          hint: `启动 ${startupProgress}/${STARTUP_STEPS.length} · ${STARTUP_STEPS[startupProgress - 1] ?? ''}`,
        },
      }
    }
    return input
  }

  const ensureRemoteBootModelList = (): void => {
    const view = deps.getView()
    if (remoteBootModelListed || !ready || !deps.isConnected() || deps.settingsOnly === true) return
    if (view.targetContext?.origin.isRemote !== true) return
    if (isTargetOffline(view)) return
    remoteBootModelListed = true
    deps.send({ type: 'model.list' })
  }

  /** 无会话期间在本地窗口记录模型选择；有会话时返回 false 交由内核切换。 */
  const chooseInWindow = (request: ModelSwitchRequest): boolean => {
    const view = deps.getView()
    if (view.sessionId !== null || view.collaboration?.collabId !== undefined) return false
    const choice = request.choice ?? view.modelChoice?.choice
    const reasoning = request.reasoning ?? view.modelChoice?.reasoning
    const configured = choice === undefined ? undefined : view.configuredModels[choice]
    const label =
      request.choice === undefined ? 'reasoning updated (next message)' : `Model: ${modelLabel(request.choice)} (next message)`

    let nextModelCurrent = view.modelCurrent
    if (choice !== undefined && configured !== undefined) {
      const sameProviderAndModel =
        view.modelCurrent?.provider === configured.provider && view.modelCurrent.model === configured.model
      nextModelCurrent = {
        choice,
        provider: configured.provider,
        model: configured.model,
        protocol: sameProviderAndModel ? view.modelCurrent!.protocol : 'chat-completions',
        endpoint: sameProviderAndModel ? view.modelCurrent!.endpoint : '',
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    } else if (view.modelCurrent !== null && reasoning !== undefined) {
      nextModelCurrent = { ...view.modelCurrent, reasoning }
    }

    const nextWindow =
      choice !== undefined ? (windowBudgetForModel(view.models, configured) ?? view.status.window) : view.status.window
    const nextReasoningConfig = configReasoningOf(nextModelCurrent)
    const currentRow =
      nextModelCurrent === null ? undefined : view.models.find((one) => one.provider === nextModelCurrent?.provider)
    const nextReasoningLabel =
      nextReasoningConfig === undefined
        ? view.status.reasoning
        : reasoningText(nextReasoningConfig, currentRow?.effectiveReasoning?.[nextModelCurrent?.model ?? ''])

    deps.commit({
      ...view,
      modelChoice: { ...view.modelChoice, ...request },
      modelCurrent: nextModelCurrent,
      status: {
        ...view.status,
        ...(choice === undefined ? {} : { model: modelLabel(choice) }),
        window: nextWindow,
        reasoning: nextReasoningLabel,
      },
      toast: { message: label, tone: 'ok' },
    })
    return true
  }

  const applyTargetContext = (context: WorkContextSnapshot, force = false, passive = false): void => {
    if (deps.isDisposed()) return
    if (!passive && force && lastPassiveResetContext === context) {
      lastPassiveResetContext = undefined
      return
    }
    const view = deps.getView()
    const prev = view.targetContext
    const nextWorkspace = context.workspace.length === 0 ? null : workspaceLabelOf(context.workspace)
    const sameOrigin = prev?.origin.nodeId === context.origin.nodeId && prev?.origin.isRemote === context.origin.isRemote
    const sameWorkspace =
      prev !== undefined &&
      prev.workspace.length === context.workspace.length &&
      prev.workspace.every((item, idx) => item === context.workspace[idx])
    if (!force && sameOrigin && sameWorkspace) {
      if (prev !== context) deps.commit({ ...view, targetContext: context })
      return
    }

    lastPassiveResetContext = passive ? context : undefined
    deps.cancelPendingResume()
    deps.resetAccumulator()
    runRevisionSeen = -1
    deps.resetComposerForTargetSwitch()
    deps.resetOverlayForTargetSwitch()
    deps.resetSessionActionsForTargetSwitch()
    deps.resetTaskExitForTargetSwitch()
    deps.getModels().resetForTargetSwitch()
    deps.resetPathsSkillsForTargetSwitch()
    deps.clearWorkPanelPositions()
    deps.resetScheduleForTargetSwitch()

    const latest = deps.getView()
    const nextStatus = latest.targetStatus?.nodeId === context.origin.nodeId ? latest.targetStatus : null
    const baseReset: ShellView = {
      ...latest,
      targetContext: context,
      targetStatus: nextStatus,
      workspace: nextWorkspace,
      gitState: null,
      sessionId: null,
      round: null,
      rows: [],
      settled: [],
      plan: { entry: null, plan: null },
      planCollapsed: false,
      archived: false,
      compactions: [],
      catalog: [],
      schedules: undefined,
      scheduleRuns: undefined,
      scheduleUnreadCount: undefined,
      runs: deps.initialRuns ?? [],
      collaboration: undefined,
      inputMember: undefined,
      background: undefined,
      messages: undefined,
      queued: [],
      pendingInputs: [],
      unresolvedUserMessages: [],
      inputPurpose: 'current',
      goal: null,
      question: null,
      notice: undefined,
      escapes: [],
      skills: null,
      mcp: null,
      web: null,
      paths: null,
      models: [],
      vendors: [],
      modelCurrent: null,
      modelChoice: null,
      configuredModels: {},
      loading: null,
      flash: null,
      stashed: null,
      turnTools: 0,
      taskEntry: null,
      page: latest.page + 1,
      status: {
        ...latest.status,
        state: 'idle',
        model: context.model?.choice === undefined ? null : modelLabel(context.model.choice),
        reasoning: null,
        window: null,
        usage: null,
        session: null,
        amount: null,
        hint: HINT_IDLE,
      },
    }
    const cleared = appendReceipt(
      {
        ...baseReset,
        status: {
          ...baseReset.status,
          hint: idleHintOf(baseReset),
        },
      },
      `已切换工作目标：${context.origin.isRemote ? `[${context.origin.nodeName}] ` : '本机 '}${context.workspace.join(' ＋ ')}`,
    )
    deps.commit(cleared)
    if (ready && deps.isConnected() && !isTargetOffline(deps.getView())) {
      deps.send({ type: 'model.list' })
      deps.send({ type: 'git.refresh' })
    }
  }

  const applyTargetStatus = (status: TargetStatusView): void => {
    if (deps.isDisposed()) return
    const view = deps.getView()
    if (view.targetContext?.origin.nodeId !== status.nodeId) return
    const prevState = view.targetStatus?.nodeId === status.nodeId ? view.targetStatus.state : undefined
    let next: ShellView = { ...view, targetStatus: status }
    const goingOffline = status.state === 'reconnecting' || status.state === 'offline'
    if (goingOffline) {
      const hadManagementPending = deps.hadManagementPendingAndClear()
      const wasWaitingExit = deps.clearTaskExitOnOffline()
      deps.onOverlayTargetGoingOffline()
      const wasActive =
        next.status.state === 'working' || next.status.state === 'retrying' || next.status.state === 'waiting'
      const compactions = next.compactions.map((one) =>
        ['pending', 'running'].includes(one.state.state)
          ? { ...one, state: { ...one.state, state: 'unknown' as const } }
          : one,
      )
      const restored = deps.restoreQueuedOnOffline(next)
      next = restored.view
      next = {
        ...next,
        loading: null,
        question: null,
        ...(hadManagementPending || next.flash?.startsWith('正在') ? { flash: null } : {}),
        compactions,
        ...(next.background === undefined ? {} : { background: { ...next.background, waiting: [], unknown: true } }),
        ...(wasWaitingExit ? { leaving: true } : {}),
        ...(wasActive
          ? {
              status: {
                ...next.status,
                state: 'idle',
                amount: null,
                hint: idleHintOf({ ...next, status: { ...next.status, state: 'idle' } }),
              },
            }
          : restored.restoredAny
            ? {
                status: {
                  ...next.status,
                  hint: idleHintOf(next),
                },
              }
            : {}),
      }
    }
    if (status.state === 'reconnecting' && prevState !== 'reconnecting') {
      next = { ...next, toast: { message: `远端节点 ${status.nodeName} 断线重连中…`, tone: 'warn' } }
    } else if (status.state === 'offline' && prevState !== 'offline') {
      next = appendReceipt(
        { ...next, toast: { message: `远端节点 ${status.nodeName} 已离线；可执行 /target 切换`, tone: 'warn' } },
        `远端节点 ${status.nodeName} 已离线（${status.message ?? '连接断开'}）；可执行 /target 切换其他节点或切回本机。`,
      )
    } else if (status.state === 'online' && prevState !== 'online' && prevState !== undefined) {
      runRevisionSeen = -1
      next = appendReceipt(
        { ...next, toast: { message: `远端节点 ${status.nodeName} 已恢复在线`, tone: 'ok' } },
        `远端节点 ${status.nodeName} 已恢复在线。`,
      )
    }
    const willReconnect =
      status.state === 'online' &&
      prevState !== 'online' &&
      prevState !== undefined &&
      deps.isConnected() &&
      ready &&
      deps.settingsOnly !== true
    if (prevState !== status.state) {
      if (goingOffline) deps.markConfigDisconnected?.()
      if (deps.refreshConfigView !== undefined) next = deps.refreshConfigView(next)
    }
    deps.commit(next)
    if (prevState !== status.state && deps.refreshConfigView === undefined) {
      if (goingOffline && deps.onConfigDisconnected !== undefined) deps.onConfigDisconnected()
      else if (!(willReconnect && deps.onConfigReconnected !== undefined)) deps.refreshConfigIfOpen()
    }
    // 先 commit 离线视图，再重绘 model-editor 与 /btw 旁路状态，避免被旧视图覆盖回「正在保存…」。
    if (goingOffline) {
      deps.getModels().onTargetOffline()
      const reason =
        status.state === 'reconnecting'
          ? `远端节点 ${status.nodeName} 断线重连中`
          : `远端节点 ${status.nodeName} 已离线`
      deps.onBtwOffline?.(reason)
    }
    if (willReconnect) {
      const latest = deps.getView()
      deps.send({ type: 'session.list' })
      if (latest.sessionId !== null) deps.readHistory(latest.sessionId)
      deps.send({ type: 'model.list' })
      deps.send({ type: 'git.refresh' })
      deps.getMemory().reconnected()
      deps.refreshScheduleIfOpen()
      deps.onConfigReconnected?.()
      for (const one of latest.compactions) {
        if (['pending', 'running', 'unknown'].includes(one.state.state)) {
          deps.send({ type: 'compact.query', session: one.session, requestId: one.state.requestId })
        }
      }
    }
  }

  const handleRunsUpdate = (rows: readonly RunRow[], revision?: number): void => {
    if (deps.isDisposed()) return
    if (revision !== undefined) {
      if (revision < runRevisionSeen) return
      runRevisionSeen = revision
    }
    deps.commit(withRunFacts(deps.getView(), rows))
    deps.refreshDirectory()
  }

  const handleNotice = (notice: RunNotice): void => {
    if (deps.isDisposed() || !notice.unread) return
    const view = deps.getView()
    const forHere =
      notice.session === view.sessionId ||
      view.collaboration?.members.some((one) => one.member.sessionId === notice.session) === true
    if (!forHere) {
      deps.commit({
        ...view,
        escapes: [...(view.escapes ?? []).filter((one) => one.id !== notice.id), notice].slice(-3),
      })
      return
    }
    const next = { ...view, notice }
    if (notice.kind === 'failed' && presentedNoticeOf(next) === undefined) {
      deps.commit({
        ...next,
        settled: [
          ...view.settled,
          { kind: 'receipt', key: `notice:${notice.id}`, text: notice.detail ?? '本轮无法继续，具体错误暂不可用' },
        ],
      })
    } else {
      deps.commit(next)
    }
  }

  const handleLines = (text: string): void => {
    if (deps.isDisposed()) return
    deps.commit(appendReceipt(deps.getView(), text))
  }

  const handleResumed = (_gen: number, snapshot: RunSnapshot): void => {
    if (deps.isDisposed()) return
    advanceStartup(2)
    deps.holdResume(snapshot)
  }

  const handleDetached = (): void => {
    if (deps.isDisposed()) return
    deps.finishCurrentExecution()
    deps.handleDetachedDraft()
  }

  return {
    isReady: () => ready,
    releaseInput: (): void => {
      if (ready) return
      ready = true
      const view = deps.getView()
      deps.commit({ ...view, status: { ...view.status, hint: idleHintOf(view) } })
      ensureRemoteBootModelList()
    },
    advanceStartup,
    resolveCommitStatusHint,
    resetRunRevision: () => {
      runRevisionSeen = -1
    },
    clearPassiveResetOnKey: () => {
      lastPassiveResetContext = undefined
    },
    ensureRemoteBootModelList,
    chooseInWindow,
    applyTargetContext,
    applyTargetStatus,
    handleRunsUpdate,
    handleNotice,
    handleLines,
    handleResumed,
    handleDetached,
  }
}
