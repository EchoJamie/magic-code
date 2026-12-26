import { appendFileSync } from 'node:fs'
import {
  applyPreferencesPatch,
  formatPreferencesPatchSummary,
  type Command,
  type ControlTransport,
  type SessionId,
  type UserPreferences,
} from '@magic/protocol'
import { createModelSettings } from './boards/capabilities/model-settings.ts'
import { modelLabel } from './boards/capabilities/models.ts'
import { currentMember } from './boards/conversation/work-graph.ts'
import { createMemoryPicker } from './boards/records/memory-picker.ts'
import { createSessionPicker } from './boards/records/session-picker.ts'
import { runSummary } from './boards/records/sessions.ts'
import { replaceWith } from './components/inline.ts'
import { createClusterController } from './controllers/cluster-controller.ts'
import { createComposerController } from './controllers/composer-controller.ts'
import { createConfigController, type PreferencesUpdateInput } from './controllers/config-controller.ts'
import { createEventRouter } from './controllers/event-router.ts'
import { createMediaController } from './controllers/media-controller.ts'
import { createOverlayController } from './controllers/overlay-controller.ts'
import { createOverlayPickers } from './controllers/overlay-pickers.ts'
import { createPathsSkillsController } from './controllers/paths-skills-controller.ts'
import { createScheduleController } from './controllers/schedule-controller.ts'
import { createSessionActionsController } from './controllers/session-actions-controller.ts'
import { createSubmissionController } from './controllers/submission-controller.ts'
import { createTargetController } from './controllers/target-controller.ts'
import { createTargetSyncController } from './controllers/target-sync-controller.ts'
import { createTaskExitController } from './controllers/task-exit-controller.ts'
import { createVoiceController } from './controllers/voice-controller.ts'
import { createWorkPanelController } from './controllers/work-panel-controller.ts'
import type { ShellKey } from './input.ts'
import type { PreferencesPort } from './preferences-store.ts'
import { createPrompt } from './prompt.ts'
import { createSlashRouter } from './shell-commands.ts'
import { createConnectionControl } from './shell-connection.ts'
import { createHistoryAccumulator } from './shell-reduce.ts'
import { EXIT_ARM_MS, NONE, OPEN_SCREEN, type Shell, type ShellEffect, type ShellOptions } from './shell-types.ts'
import { routeGlobalShortcut, routeOverlayKey } from './store/keymap.ts'
import { isOverlayRoute, resolveActiveOverlay } from './store/overlaySlice.ts'
import { createToastController } from './store/toastSlice.ts'
import {
  appendPageNote,
  appendReceipt,
  closePicker,
  closePrompt,
  createView,
  hasPlan,
  isTargetOffline,
  openPicker,
  openPrompt,
  patchStatus,
  picked,
  withBanner,
  withContextWindow,
  withRunFacts,
  workspaceLabelOf,
  type ShellView,
  type ToastState,
} from './view.ts'

export type { ShellKey } from './input.ts'
export { EXIT_ARM_MS }
export type {
  QuestionFeed,
  ResumeFeed,
  RunFeed,
  Shell,
  ShellEffect,
  ShellOptions,
  StartupNote,
  StopReport,
  VoiceInput,
} from './shell-types.ts'

const STREAM_WINDOW_MS = 16

/** 建会话壳：构造即订阅控制传输与外部数据源，放开输入后受理提交。 */
export function createShell(transport: ControlTransport, options: ShellOptions): Shell {
  const watchers = new Set<() => void>()
  const booting = options.inputReady === false

  const openedWindow = options.contextWindow ?? null
  const initialTargetContext = options.targetContext ?? options.target?.currentContext()
  const initialTargetStatus = options.targetStatus ?? options.target?.currentStatus() ?? null
  const initialModelChoice = options.modelChoice ?? initialTargetContext?.model?.choice
  let view = withBanner(
    patchStatus(
      withContextWindow(
        createView({
          statusLine: options.statusLine,
          themePreset: options.themePreset,
          themeMode: options.themeMode,
          spinnerStyle: options.spinnerStyle,
          voiceEnabled: options.voiceEnabled,
          turnDuration: options.turnDuration,
          inputMode: options.inputMode,
          workspace: workspaceLabelOf(
            initialTargetContext !== undefined && initialTargetContext.workspace.length > 0
              ? initialTargetContext.workspace
              : options.workspaceRoots,
          ),
          gitState: options.gitState ?? null,
          targetContext: initialTargetContext,
          targetStatus: initialTargetStatus,
        }),
        openedWindow,
      ),
      {
        usage: options.openingSession === undefined ? 0 : null,
        model: initialModelChoice === undefined ? null : modelLabel(initialModelChoice),
      },
    ),
  )
  if (initialTargetContext?.origin.isRemote === true && initialTargetContext.model?.choice !== undefined) {
    view = { ...view, modelChoice: { choice: initialTargetContext.model.choice } }
  }

  for (const note of options.startupNotes ?? []) view = appendPageNote(view, note.text, note.tone)
  for (const text of options.receipts ?? []) view = appendPageNote(view, text)
  view = withRunFacts(view, options.runs?.current() ?? [])
  {
    const summary = runSummary(view.runs, options.openingSession)
    if (summary !== undefined) view = appendPageNote(view, summary)
  }

  let disposed = false
  let connected = options.settingsOnly !== true
  let reopening = false
  if (booting) view = { ...view, status: { ...view.status, hint: '启动中 · 正在预热执行环境……' } }
  if (options.settingsOnly) {
    view = { ...view, status: { ...view.status, hint: '集群管理 · /cluster · ctrl+c 退出' } }
  }

  const activeWorkspaceRoots = (from: ShellView = view): readonly string[] | undefined =>
    from.targetContext !== undefined && from.targetContext.workspace.length > 0
      ? from.targetContext.workspace
      : options.workspaceRoots

  const activeConfigPaths = (from: ShellView = view): import('./boards/settings/config.ts').ConfigPaths => {
    const ctx = from.targetContext
    const roots = activeWorkspaceRoots(from)
    if (ctx?.origin.isRemote === true) {
      const remoteData = ctx.origin.dataLocation
        ? `远端节点（${ctx.origin.nodeName}） · ${ctx.origin.dataLocation}`
        : `远端节点（${ctx.origin.nodeName}）`
      return { dataDir: remoteData, home: undefined, workspaceRoots: roots }
    }
    return { dataDir: ctx?.origin.dataLocation ?? options.dataDir, home: options.home, workspaceRoots: roots }
  }

  const noteResult = (from: ShellView, text: string): ShellView => {
    const last = from.settled[from.settled.length - 1]
    return last !== undefined && last.kind === 'receipt' && last.text === text ? from : appendReceipt(from, text)
  }

  const workspaceName = (from: ShellView): string => {
    const root = from.catalog.find((one) => one.id === from.sessionId)?.workspace?.[0] ?? activeWorkspaceRoots(from)?.[0]
    const base = root === undefined || root === '' ? undefined : root.split('/').filter(Boolean).at(-1)
    return base ?? '这里'
  }

  let pending: ReturnType<typeof setTimeout> | undefined
  const toasts = createToastController({
    durationMs: 2200,
    onChange: (toast) => {
      if (!disposed && view.toast !== toast) commit({ ...view, toast })
    },
  })
  const showToast = (message: string, tone: ToastState['tone'] = 'ok'): void => {
    commit({ ...view, toast: { message, tone } })
  }
  const flushNow = (): void => {
    for (const watcher of [...watchers]) watcher()
  }
  const notifyCoalesced = (): void => {
    if (pending !== undefined) return
    flushNow()
    pending = setTimeout(() => {
      pending = undefined
      flushNow()
    }, STREAM_WINDOW_MS)
  }
  const tabTitleOf = (next: ShellView): string | null =>
    next.targetContext?.origin.isRemote === true
      ? `[${next.targetContext.origin.nodeName}] ${next.status.session ?? '🪄 Magic Code'}`
      : next.status.session

  const commit = (input: ShellView, streaming = false): void => {
    const next = targetSync.resolveCommitStatusHint(input)
    overlay.syncOnCommit(next)
    const prevToast = view.toast
    view = next
    if (next.toast !== prevToast) toasts.sync(next.toast)
    options.sessionTitleTab?.update(tabTitleOf(next))
    if (streaming) notifyCoalesced()
    else {
      if (pending !== undefined) {
        clearTimeout(pending)
        pending = undefined
      }
      flushNow()
    }
  }

  const send = (command: Command): void => {
    if (disposed || !targetSync.isReady()) return
    if (!connected) {
      showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
      return
    }
    if (
      view.archived &&
      ((command.type === 'input.submit' && command.local !== true) ||
        ['collaboration.input', 'collaboration.resume'].includes(command.type) ||
        (command.type === 'input.manage' && command.action === 'continue'))
    ) {
      showToast('会话已归档，Ctrl+G 恢复', 'warn')
      return
    }
    composer.trackSentCommandOnBlank(command)
    transport.send(
      command.type === 'input.manage' && view.inputMember !== undefined
        ? { ...command, member: view.inputMember }
        : command,
    )
  }

  const readHistory = (session?: SessionId): void => {
    send(session === undefined ? { type: 'history.read' } : { type: 'history.read', session })
  }

  const directory = createSessionPicker({
    get view() {
      return { catalog: view.catalog, runs: view.runs, sessionId: view.sessionId, collaboration: view.collaboration }
    },
    get picker() {
      return view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'session')
        ? { ...view.dock.picker, source: 'session' as const }
        : null
    },
    get workspaceRoots() {
      return activeWorkspaceRoots()
    },
    isTargetOffline: () => isTargetOffline(view),
    toast: (message, tone) => showToast(message, tone),
    present: (picker) => commit(openPicker(view, picker)),
    notify: (flash) => commit({ ...view, flash }),
    send: (command) => send(command),
  })

  const memory = createMemoryPicker({
    get picker() {
      return view.dock.kind === 'picker' ? view.dock.picker : null
    },
    get session() {
      return view.sessionId
    },
    get archived() {
      return view.archived
    },
    get title() {
      return view.sessionId === null ? '尚无会话' : sessionActions.nameOfSession(view.sessionId)
    },
    present: (picker) => commit(openPicker(view, picker)),
    push: () => overlay.enterLayer(),
    back: () => overlay.popLayer(),
    send: (command) => send(command),
    correct: (ref) => {
      const target =
        view.inputMember === undefined
          ? view.sessionId
          : view.collaboration?.members.find((one) => one.member.sessionId === view.inputMember || one.member.name === view.inputMember)?.member.sessionId
      if (ref.kind === 'note' && ref.session !== target) {
        showToast(
          `所选笔记属于 ${sessionActions.nameOfSession(ref.session)}；请回到该对象交代，原草稿与发送目标保留。`,
          'warn',
        )
        return
      }
      overlay.collapseToInput()
      commit(
        composer.withCompletion({
          ...view,
          ...replaceWith(view.draft, view.refs, { from: view.caret, to: view.caret }, ref, view.caret),
        }),
      )
    },
  })

  const models = createModelSettings({
    get view() {
      return {
        models: view.models,
        vendors: view.vendors,
        modelCurrent: view.modelCurrent,
        configuredModels: view.configuredModels,
        collaboration: view.collaboration,
      }
    },
    get picker() {
      return view.dock.kind === 'picker' ? view.dock.picker : null
    },
    present: (picker) => commit(picker === null ? closePicker(closePrompt(view)) : openPicker(view, picker)),
    receipt: (text) => commit(appendReceipt(view, text)),
    toast: (message, tone) => showToast(message, tone),
    send: (command) => send(command),
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    get prompt() {
      return prompt
    },
    isConnected: () => connected,
    isTargetOffline: () => isTargetOffline(view),
    chooseInWindow: (request) => targetSync.chooseInWindow(request),
  })

  const prompt = createPrompt({
    present: (state) => commit(state === null ? closePrompt(view) : openPrompt(view, state)),
    send: (command) => send(command),
    popLayer: () => overlay.popLayer(),
    onSubmit: (command, value) =>
      command.type === 'session.rename' ? sessionActions.handleRenameSubmit(command, value) : false,
  })

  const applyPreferencesToView = (prefs: UserPreferences, note?: string, explicitThemeMode = false): void => {
    const current = view
    const held = isOverlayRoute(current.dock, 'statusline')
      ? 'statusline'
      : isOverlayRoute(current.dock, 'config')
        ? 'config'
        : null
    const nextInputMode = prefs.inputMode ?? 'queue'
    const nextThemeMode =
      prefs.theme?.mode ??
      (!explicitThemeMode && (current.themeMode === 'ansi' || current.themeMode === 'no-color')
        ? current.themeMode
        : 'auto')
    let next: ShellView = {
      ...current,
      statusLine: prefs.statusLine,
      themePreset: prefs.theme?.preset ?? 'crisp-obsidian',
      themeMode: nextThemeMode,
      spinnerStyle: prefs.motion?.style ?? 'starburst',
      voiceEnabled: prefs.experimental?.voice === true,
      turnDuration: prefs.turnDuration ?? 'elapsed',
      inputMode: nextInputMode,
    }
    if (held === 'statusline') {
      const selected =
        picked(current)?.value === undefined ? 0 : current.dock.kind === 'picker' ? current.dock.picker.selected : 0
      next = configCtl.buildStatusLineView(next, selected)
    } else if (held === 'config') {
      next = configCtl.refreshedConfigView(next)
    }
    if (note !== undefined) next = appendReceipt(next, note)
    commit(next)
    submission.setInputMode(nextInputMode)
  }

  const currentPreferencesSnapshot = (): UserPreferences => ({
    ...(view.statusLine === undefined ? {} : { statusLine: view.statusLine }),
    theme: {
      ...(view.themePreset === 'crisp-obsidian' ? {} : { preset: view.themePreset }),
      ...(view.themeMode === 'auto' || view.themeMode === 'ansi' || view.themeMode === 'no-color' ? {} : { mode: view.themeMode }),
    },
    ...(view.spinnerStyle === 'starburst' ? {} : { motion: { style: view.spinnerStyle } }),
    ...(view.turnDuration === 'elapsed' ? {} : { turnDuration: view.turnDuration }),
    ...(view.inputMode === 'queue' ? {} : { inputMode: view.inputMode }),
    ...(view.voiceEnabled ? { experimental: { voice: true } } : {}),
  })

  let prefsWatchGeneration = 0
  let preferenceMutationInFlight = false
  const pendingPreferenceUpdates: PreferencesUpdateInput[] = []

  const drainPreferenceQueue = (): void => {
    const store = options.preferences
    if (store === undefined || disposed) {
      pendingPreferenceUpdates.length = 0
      preferenceMutationInFlight = false
      return
    }
    const next = pendingPreferenceUpdates.shift()
    if (next === undefined) {
      preferenceMutationInFlight = false
      return
    }
    preferenceMutationInFlight = true
    const genAtStart = prefsWatchGeneration
    let summary = '偏好'
    let explicitThemeMode = false
    let pending: ReturnType<PreferencesPort['update']>
    try {
      const patch = typeof next === 'function' ? next(view) : next
      explicitThemeMode = patch.theme?.mode !== undefined
      summary = formatPreferencesPatchSummary(patch) || '偏好'
      pending = store.update(patch)
    } catch (error: unknown) {
      if (disposed) {
        pendingPreferenceUpdates.length = 0
        preferenceMutationInFlight = false
        return
      }
      const reason = error instanceof Error ? error.message : String(error)
      try { commit(appendReceipt(view, `${summary}没改成——${reason}`)) } catch {}
      drainPreferenceQueue()
      return
    }
    void pending.then(
      (result) => {
        try {
          if (disposed) return
          if (prefsWatchGeneration !== genAtStart) {
            const latest = store.read()
            if (latest.ok) {
              applyPreferencesToView(latest.preferences, result.note, result.ok && explicitThemeMode)
            } else {
              commit(appendReceipt(view, `${result.note}；但重新读取偏好文件失败：${latest.error}`))
            }
          } else if (result.ok) {
            applyPreferencesToView(result.preferences, result.note, explicitThemeMode)
          } else if (result.preferences !== undefined) {
            applyPreferencesToView(result.preferences, result.note, false)
          } else {
            commit(appendReceipt(view, result.note))
          }
        } catch (error: unknown) {
          if (!disposed) {
            const reason = error instanceof Error ? error.message : String(error)
            try { commit(appendReceipt(view, `${summary}状态同步失败——${reason}`)) } catch {}
          }
        } finally {
          if (disposed) {
            pendingPreferenceUpdates.length = 0
            preferenceMutationInFlight = false
          } else {
            drainPreferenceQueue()
          }
        }
      },
      (error: unknown) => {
        try {
          if (disposed) return
          const reason = error instanceof Error ? error.message : String(error)
          commit(appendReceipt(view, `${summary}没改成——${reason}`))
        } catch {
          // 保持队列推进，避免单次异常阻断后续偏好更新
        } finally {
          if (disposed) {
            pendingPreferenceUpdates.length = 0
            preferenceMutationInFlight = false
          } else {
            drainPreferenceQueue()
          }
        }
      },
    )
  }

  const updatePreferences = (patchOrFn: PreferencesUpdateInput): void => {
    if (disposed) return
    if (options.preferences !== undefined) {
      pendingPreferenceUpdates.push(patchOrFn)
      if (!preferenceMutationInFlight) drainPreferenceQueue()
      return
    }
    const patch = typeof patchOrFn === 'function' ? patchOrFn(view) : patchOrFn
    const raw = currentPreferencesSnapshot() as Record<string, unknown>
    const applied = applyPreferencesPatch(raw, patch, 'preferences.json')
    if (applied.ok) {
      const summary = formatPreferencesPatchSummary(patch) || '偏好'
      applyPreferencesToView(applied.preferences, `已更新：${summary}`, patch.theme?.mode !== undefined)
    } else {
      const summary = formatPreferencesPatchSummary(patch) || '偏好'
      commit(appendReceipt(view, `${summary}没改成——${applied.reason}`))
    }
  }

  const configCtl = createConfigController({
    isConnected: () => connected,
    settingsOnly: options.settingsOnly,
    getView: () => view,
    commit,
    send,
    updatePreferences,
    showToast,
    enterLayer: () => overlay.enterLayer(),
    setWaiting: (next) => overlay.setWaiting(next),
    setMcpServer: (server) => overlay.setMcpServer(server),
    cancelModelsOpen: () => models.cancelOpen(),
    openModelSettings: () => {
      const member = currentMember(view)
      if (member === undefined) models.sessionScope()
      else models.target(member.member.sessionId)
      overlay.enterLayer()
      overlay.setWaiting(null)
      send(models.request('model'))
    },
    paths: () => activeConfigPaths(),
    evidenceLines: () => overlayPickers.evidenceLines(),
  })

  const clusterCtl = createClusterController({
    cluster: options.cluster,
    getView: () => view,
    commit,
    showToast,
    copyText: options.copyText,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    openPrompt: (ask) => prompt.open(ask),
    closePrompt: () => prompt.clear(),
  })

  const targetCtl = createTargetController({
    target: options.target,
    cluster: options.cluster,
    isConnected: () => connected,
    getView: () => view,
    commit,
    showToast,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    collapseToInput: () => overlay.collapseToInput(),
    openPrompt: (ask) => prompt.open(ask),
    closePrompt: () => prompt.close(),
    onSwitched: (context) => targetSync.applyTargetContext(context, true),
  })

  const workPanel = createWorkPanelController({
    isConnected: () => connected,
    getView: () => view,
    commit,
    send,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    setTurn: (next) => overlay.setTurn(next),
    setWaiting: (next) => overlay.setWaiting(next),
    cancelModelsOpen: () => models.cancelOpen(),
    setCollaborationQuery: (next) => overlay.setCollaborationQuery(next),
    targetCollaborationModel: () => {
      models.target()
      overlay.setWaiting(null)
      send(models.openSwitcher())
    },
    copyText: options.copyText,
    showToast,
    isDisposed: () => disposed,
    getReadingTop: (key) => overlay.getReadingTop(key),
  })

  const scheduleCtl = createScheduleController({
    isConnected: () => connected,
    getView: () => view,
    commit,
    send,
    showToast,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    openPrompt: (ask) => prompt.open(ask),
    clearPrompt: () => prompt.clear(),
    openSession: (session, label) => workPanel.openSession(session, label),
  })

  const pathsSkills = createPathsSkillsController({
    getView: () => view,
    commit,
    send,
    showToast,
    withCompletion: (next) => composer.withCompletion(next),
    caretAt: () => composer.caretAt(),
    editAt: (draftText, caret, refs) => composer.editAt(draftText, caret, refs),
    imageNumberOf: (blob, refs) => media.imageNumberOf(blob, refs),
  })

  const sessionActions = createSessionActionsController({
    isConnected: () => connected,
    getView: () => view,
    commit,
    send,
    showToast,
    noteResult,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    getReadingTop: (key) => overlay.getReadingTop(key),
    stop: options.stop,
    confirmStop: options.confirmStop,
    openPrompt: (ask) => prompt.open(ask),
    clearPrompt: () => prompt.clear(),
    directoryQuery: () => directory.query(),
    directoryArchived: () => directory.archived,
    directoryRestored: (session) => directory.restored(session),
    directoryRefresh: () => directory.refresh(),
    cancelModelsOpen: () => models.cancelOpen(),
    setWaitingSession: () => overlay.setWaiting('session'),
    openRecords: (key, title, rows) => workPanel.openRecords(key, title, rows),
    openSession: (session, label) => workPanel.openSession(session, label),
    isLastSubmitLocal: () => composer.isLastSubmitLocal(),
    lastSubmitRef: () => composer.lastSubmitRef(),
    settleDraft: (ref, keepDraft) => composer.settleDraft(ref, keepDraft),
  })

  const taskExit = createTaskExitController({
    magicBase: options.magicBase,
    workspaceRoots: options.workspaceRoots,
    stop: options.stop,
    getView: () => view,
    commit,
    showToast,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    nameOfSession: (session) => sessionActions.nameOfSession(session),
  })

  const voice = createVoiceController({ voice: options.voice, getView: () => view, commit, noteResult })

  const runSlash = createSlashRouter({
    isConnected: () => connected,
    getView: () => view,
    get workspaceRoots() {
      return activeWorkspaceRoots()
    },
    setWaiting: (value) => overlay.setWaiting(value),
    setSkillSeed: (seed) => overlay.setSkillSeed(seed),
    setConfigPending: (pendingSet) => overlay.setConfigPending(pendingSet),
    setMcpServer: (server) => overlay.setMcpServer(server),
    setTurn: (value) => overlay.setTurn(value),
    setCollaborationQuery: (query) => overlay.setCollaborationQuery(query),
    openSchedule: (from) => scheduleCtl.open(from),
    openPs: (from) => workPanel.openPs(from),
    openConfigOffline: (from) => configCtl.buildConfigView(from),
    models,
    noteResult,
  })

  const media = createMediaController({
    isDisposed: () => disposed,
    getView: () => view,
    commit,
    send,
    showToast,
    noteResult,
    withCompletion: (next) => composer.withCompletion(next),
    caretAt: () => composer.caretAt(),
    editAt: (draftText, caret, refs) => composer.editAt(draftText, caret, refs),
    pasteClipboardImage: options.pasteClipboardImage,
    saveExportedImage: options.saveExportedImage,
  })

  const composer = createComposerController({
    isReady: () => targetSync.isReady(),
    isConnected: () => connected,
    getView: () => view,
    commit,
    send,
    resetImageNames: () => media.resetImageNames(),
    adoptImageNames: (refs) => media.adoptImageNames(refs),
    snapshotLayer: () => overlay.layerNow(),
    restoreLayer: (layer) => overlay.restoreLayer(layer),
    pushLayer: (layer) => overlay.pushLayer(layer),
    openPathsAt: () => pathsSkills.openPathsAt(),
    readHistory: (session) => readHistory(session),
    submitOverlay: (viaOption) => overlayPickers.submitOverlay(viaOption),
  })

  const submission = createSubmissionController({
    initialInputMode: options.inputMode,
    isConnected: () => connected,
    getView: () => view,
    commit,
    draft: (next) => composer.draft(next),
    withCompletion: (next) => composer.withCompletion(next),
    send,
    showToast,
    noteResult,
    workspaceName,
    resetImageNames: () => media.resetImageNames(),
    rememberInput: (text, refs, inputRef) => composer.rememberInput(text, refs, inputRef),
    getHistory: () => composer.getHistory(),
    getClearedSequence: () => composer.getClearedSequence(),
    acceptBatchHistory: (history, through) => composer.acceptBatchHistory(history, through),
    getLastSubmit: () => composer.getLastSubmit(),
    setLastSubmit: (next) => composer.setLastSubmit(next),
    settleDraft: (ref, keepDraft) => composer.settleDraft(ref, keepDraft),
    hasEditingPending: () => composer.getEditingPending(),
    clearEditingPending: () => composer.clearEditingPending(),
    restoreLayer: (layer) => overlay.restoreLayer(layer),
    showCompactions: () => overlayPickers.showCompactions(),
    openMemory: () => memory.open(),
    handleClusterSlash: (from, arg) => clusterCtl.handleSlash(from, arg),
    handleTargetSlash: (from, arg) => targetCtl.handleSlash(from, arg),
    runSlash,
    onExitCommand: () => taskExit.onExitCommand(),
  })

  const overlayPickers = createOverlayPickers({
    isDisposed: () => disposed,
    isReady: () => targetSync.isReady(),
    getView: () => view,
    commit,
    send,
    showToast,
    evidencePaths: options.evidencePaths,
    copyText: options.copyText,
    enterLayer: () => overlay.enterLayer(),
    popLayer: () => overlay.popLayer(),
    getMcpServer: () => overlay.getMcpServer(),
    setTurnOpen: (label) => overlay.setTurn({ kind: 'open', label }),
    taskAction: (value) => taskExit.taskAction(value),
    submitDraft: (viaOption) => submission.submitDraft(viaOption),
    beginEditingPending: (input) => composer.beginEditingPending(input),
    nameOfSession: (session) => sessionActions.nameOfSession(session),
    getModels: () => models,
    getPrompt: () => prompt,
    getDirectory: () => directory,
    getMemory: () => memory,
    getConfigCtl: () => configCtl,
    getClusterCtl: () => clusterCtl,
    getTargetCtl: () => targetCtl,
    getWorkPanel: () => workPanel,
    getPathsSkills: () => pathsSkills,
    getScheduleCtl: () => scheduleCtl,
    getSessionActions: () => sessionActions,
  })

  const overlay = createOverlayController({
    isConnected: () => connected,
    getView: () => view,
    setView: (next) => {
      view = next
    },
    commit,
    send,
    showToast,
    activeWorkspaceRoots,
    questionFeed: options.question,
    reconnect: () => connection.reconnect(),
    workExecuting: () => taskExit.workExecuting(),
    taskAction: (value) => taskExit.taskAction(value),
    closeTaskMenu: () => taskExit.closeTaskMenu(),
    hasEditingPending: () => composer.hasEditingPending(),
    getModels: () => models,
    getPrompt: () => prompt,
    getDirectory: () => directory,
    getMemory: () => memory,
    getConfigCtl: () => configCtl,
    getClusterCtl: () => clusterCtl,
    getTargetCtl: () => targetCtl,
    getWorkPanel: () => workPanel,
    getPathsSkills: () => pathsSkills,
    getScheduleCtl: () => scheduleCtl,
    getSessionActions: () => sessionActions,
    getOverlayPickers: () => overlayPickers,
    getOpenTaskMenu: () => taskExit.openTaskMenu(),
    editAt: (draftText, caret, refs) => composer.editAt(draftText, caret, refs),
  })

  const accumulator = createHistoryAccumulator({
    getView: () => view,
    commit,
    send,
    hasEmptyHistory: () => composer.hasEmptyHistory(),
    appendHistory: (inputs) => composer.appendHistory(inputs),
    drawResumed: () => connection.draw(),
  })

  const connection = createConnectionControl({
    isDisposed: () => disposed,
    isConnected: () => connected,
    setConnected: (value) => {
      connected = value
    },
    isReopening: () => reopening,
    setReopening: (value) => {
      reopening = value
    },
    getView: () => view,
    setView: (next) => {
      view = next
    },
    commit,
    send,
    readHistory: () => readHistory(),
    resetRunRevision: () => targetSync.resetRunRevision(),
    memoryReconnected: () => memory.reconnected(),
    memoryDisconnected: () => memory.disconnected(),
    clearSudoPassword: () => overlay.clearSudoPassword(),
    clearOverlayOffline: () => overlay.onTargetGoingOffline(),
    clearManagementPending: () => sessionActions.hadManagementPendingAndClearForOffline(),
    clearSessionWait: () => taskExit.clearSessionWait(),
    onModelsOffline: () => models.onTargetOffline('Engine 连接已断开'),
    refreshConfigIfOpen: () => configCtl.refreshConfigPicker(),
    refreshConfigView: (next) => configCtl.refreshedConfigView(next),
    markConfigDisconnected: () => configCtl.markEngineDisconnected(),
    onConfigDisconnected: () => configCtl.onEngineDisconnected(),
    onConfigReconnected: () => configCtl.refreshConfigOnReconnect({ skipRepaint: true }),
    lastSubmitRef: () => composer.lastSubmitRef(),
    settleDraft: (ref, keepDraft) => composer.settleDraft(ref, keepDraft),
    restoreQueuedOnOffline: (nextView) => composer.restoreQueuedOnOffline(nextView),
    clearPendingRecalls: () => composer.clearPendingRecalls(),
    isRebuilding: () => accumulator.isRebuilding(),
    takeExitWait: () => taskExit.takeExitWait(),
    options,
  })

  const targetSync = createTargetSyncController({
    settingsOnly: options.settingsOnly,
    initialReady: !booting,
    initialRuns: options.runs?.current(),
    isDisposed: () => disposed,
    isConnected: () => connected,
    isReopening: () => reopening,
    getView: () => view,
    commit,
    send,
    readHistory,
    cancelPendingResume: () => connection.cancelPendingResume(),
    resetAccumulator: () => accumulator.reset(),
    holdResume: (snapshot) => connection.hold(snapshot),
    finishCurrentExecution: () => connection.finishCurrent(),
    handleDetachedDraft: () => composer.handleDetached(),
    refreshDirectory: () => directory.refresh(),
    resetComposerForTargetSwitch: () => {
      composer.resetForTargetSwitch()
      submission.clear()
    },
    restoreQueuedOnOffline: (nextView) => composer.restoreQueuedOnOffline(nextView),
    resetOverlayForTargetSwitch: () => overlay.resetForTargetSwitch(),
    onOverlayTargetGoingOffline: () => overlay.onTargetGoingOffline(),
    hadManagementPendingAndClear: () => sessionActions.hadManagementPendingAndClearForOffline(),
    resetSessionActionsForTargetSwitch: () => sessionActions.resetForTargetSwitch(),
    clearTaskExitOnOffline: () => taskExit.clearForOffline(),
    resetTaskExitForTargetSwitch: () => taskExit.resetForTargetSwitch(),
    resetPathsSkillsForTargetSwitch: () => pathsSkills.resetForTargetSwitch(),
    clearWorkPanelPositions: () => workPanel.clearPositions(),
    resetScheduleForTargetSwitch: () => scheduleCtl.resetForTargetSwitch(),
    refreshScheduleIfOpen: () => scheduleCtl.refreshIfOpen(),
    refreshConfigIfOpen: () => configCtl.refreshConfigPicker(),
    refreshConfigView: (next) => configCtl.refreshedConfigView(next),
    markConfigDisconnected: () => configCtl.markEngineDisconnected(),
    onConfigDisconnected: () => configCtl.onEngineDisconnected(),
    onConfigReconnected: () => configCtl.refreshConfigOnReconnect({ skipModelList: true, skipRepaint: true }),
    getModels: () => models,
    getMemory: () => memory,
  })

  const onEvent = createEventRouter({
    isDisposed: () => disposed,
    isConnected: () => connected,
    isReopening: () => reopening,
    getView: () => view,
    commit,
    showToast,
    noteResult,
    accumulateHistory: (data) => accumulator.accumulate(data),
    memory,
    directory,
    models,
    workPanel,
    pathsSkills,
    scheduleCtl,
    sessionActions,
    taskExit,
    composer,
    submission,
    media,
    overlay,
    overlayPickers,
    targetSync,
  })

  const askStop = (scope: 'run' | 'turn'): ShellEffect => {
    if (!isOverlayRoute(view.dock, 'session')) return NONE
    const row = picked(view)
    if (row === undefined) return NONE
    if (options.stop === undefined) {
      showToast('这个窗口没有连着运行管理——停不了', 'warn')
      return NONE
    }
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      showToast(`远端节点 ${nodeName} ${stateText}，无法发送停止请求；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return NONE
    }
    options.stop(row.value, scope)
    return NONE
  }

  const key = (input: ShellKey): ShellEffect => {
    targetSync.clearPassiveResetOnKey()
    if (process.env['MAGIC_STDIN_TRACE'] !== undefined) {
      try {
        appendFileSync(
          process.env['MAGIC_STDIN_TRACE'],
          `key ${JSON.stringify(input)} @${(Bun.nanoseconds() / 1e6).toFixed(0)}ms\n`,
        )
      } catch {}
    }

    const activeOverlay = resolveActiveOverlay(view)
    if (activeOverlay?.kind === 'secret-auth') {
      const secretAction = routeOverlayKey(input, activeOverlay)
      if (secretAction !== null) return overlay.handleOverlayAction(secretAction, activeOverlay)
    }

    const choiceEffect = overlay.handleChoiceQuestionKey(input)
    if (choiceEffect !== undefined) return choiceEffect

    if (input.kind !== 'up' && input.kind !== 'down') composer.clearVerticalColumn()
    if (disposed) return NONE
    if (input.kind === 'voice') return voice.toggleVoice()
    if (input.kind === 'escape' && voice.cancelIfRecording()) return NONE

    if (input.kind === 'ctrl+r') {
      sessionActions.clearManagementPending()
      return connection.reconnect()
    }
    if (
      sessionActions.isManagementPending() &&
      input.kind !== 'ctrl+c' &&
      activeOverlay?.kind !== 'task-interrupt'
    ) {
      return NONE
    }
    if (input.kind === 'enter' && isOverlayRoute(view.dock, 'session') && view.flash?.endsWith(' · Enter 重试')) {
      directory.query()
      return NONE
    }
    if (input.kind === 'ctrl+g') {
      if (isOverlayRoute(view.dock, 'session')) {
        const row = picked(view)
        if (row !== undefined) sessionActions.showSessionActions(row.value)
      } else if (view.archived && view.dock.kind === 'input' && view.sessionId !== null) {
        sessionActions.showSessionActions(view.sessionId)
      }
      return NONE
    }

    const archivedEffect = overlay.handleArchivedInputKey(input)
    if (archivedEffect !== undefined) return archivedEffect

    if (input.kind === 'enter' && view.dock.kind === 'input' && view.draft.trim() === '/connect') {
      commit({ ...view, draft: '', caret: 0, refs: [], completion: null })
      return connection.reconnect()
    }
    if (!connected && input.kind === 'enter' && view.dock.kind === 'input' && !view.draft.trim().startsWith('/')) {
      if (options.settingsOnly === true) {
        commit(noteResult(view, '集群管理界面不发送任务，草稿已保留；退出后运行 magic 开始工作。'))
      } else {
        commit({ ...view, toast: { message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连', tone: 'warn' } })
      }
      return NONE
    }

    if (input.kind !== 'ctrl+c') taskExit.disarmExit()

    if (workPanel.handlePsKey(input)) return NONE

    const overlayEffect = overlay.handleActiveOverlayKey(input)
    if (overlayEffect !== undefined) return overlayEffect

    const globalAction = routeGlobalShortcut(input, view.dock.kind !== 'input')
    if (globalAction !== null) {
      switch (globalAction.type) {
        case 'open.transcript':
          return OPEN_SCREEN
        case 'toggle.plan':
          if (!hasPlan(view)) return NONE
          commit({ ...view, planCollapsed: !view.planCollapsed })
          return NONE
        case 'submit.alternate':
          return overlayPickers.submitOverlay(true)
        case 'recall.queued':
          composer.recallQueued()
          return NONE
        case 'reconnect':
          break
      }
    }

    switch (input.kind) {
      case 'ctrl+c':
        if (composer.clearDraftToHistory()) {
          taskExit.disarmExit()
          return NONE
        }
        return taskExit.exitOrInterrupt()
      case 'ctrl+p':
      case 'ctrl+n':
        if (view.dock.kind === 'input') composer.recallHistory(input.kind === 'ctrl+p' ? -1 : 1)
        return NONE
      case 'paste':
        if (view.dock.kind === 'picker') return NONE
        composer.insertAt(input.text)
        return NONE
      case 'ctrl+v':
        if (view.dock.kind === 'picker') return NONE
        media.handleClipboardPaste()
        return NONE
      case 'escape':
        if (composer.cancelEditingPending()) return NONE
        if (view.dock.kind === 'picker') {
          if (isOverlayRoute(view.dock, 'task')) taskExit.closeTaskMenu()
          else overlay.popLayer()
          return NONE
        }
        if (view.dock.kind === 'prompt') return NONE
        if (view.completion !== null) {
          commit({ ...view, completion: null })
          return NONE
        }
        taskExit.stopCurrentRunOnEsc()
        return NONE
      case 'up':
      case 'down': {
        const delta = input.kind === 'up' ? -1 : 1
        if (view.dock.kind === 'picker') {
          commit(openPickerDetailTopZero(view, delta))
          return NONE
        }
        composer.moveVertical(delta, input.columns ?? 160)
        return NONE
      }
      case 'shift+tab':
        if (workPanel.switchPs(-1)) return NONE
        if (scheduleCtl.switchTab()) return NONE
        if (isOverlayRoute(view.dock, 'session')) directory.toggleArchived()
        return NONE
      case 'tab':
        if (workPanel.switchPs(1)) return NONE
        if (scheduleCtl.switchTab()) return NONE
        if (view.dock.kind === 'input' && composer.isBrowsingHistory()) {
          composer.exitHistoryBrowse()
          composer.draft(view)
          if (view.completion !== null) return NONE
        }
        if (view.dock.kind === 'picker') {
          if (isOverlayRoute(view.dock, 'paths')) pathsSkills.tabPath()
          if (isOverlayRoute(view.dock, 'session')) directory.toggleScope()
          return NONE
        }
        if (view.completion !== null) composer.pickCompletion()
        else if (view.collaboration?.collabId !== undefined || view.background !== undefined) {
          workPanel.readCollaboration()
        }
        return NONE
      case 'ctrl+x':
        return askStop('run')
      case 'ctrl+w':
        return askStop('turn')
      case 'enter':
        return view.dock.kind === 'input' ? composer.handleEnterInInput() : overlayPickers.submitOverlay()
      case 'left':
        composer.moveLeft()
        return NONE
      case 'right':
        if (view.dock.kind === 'picker') {
          if (isOverlayRoute(view.dock, 'session') && picked(view)?.value === view.sessionId) {
            workPanel.readCollaboration()
            return NONE
          }
          if (isOverlayRoute(view.dock, 'model') && models.snapshot().modelScope !== 'session') {
            const pick = picked(view)?.pick
            if (pick !== undefined) {
              overlay.enterLayer()
              models.openDetail(pick)
            }
          }
          return NONE
        }
        composer.moveRight()
        return NONE
      case 'lineStart':
      case 'lineEnd':
        if (view.dock.kind === 'picker') return NONE
        composer.moveLineStartOrEnd(input.kind === 'lineStart' ? 'start' : 'end')
        return NONE
      case 'backspace':
        if (view.dock.kind === 'picker') return NONE
        composer.backspace()
        return NONE
      case 'delete':
        if (view.dock.kind === 'picker') return NONE
        composer.deleteForward()
        return NONE
      case 'char':
        if (view.dock.kind === 'picker') {
          if (isOverlayRoute(view.dock, 'schedule-inbox', 'schedule-list', 'schedule-runs')) {
            const ch = input.char.toLowerCase()
            if (ch === 'f') scheduleCtl.toggleInboxFilter()
            else if (ch === 'm') scheduleCtl.toggleArchiveSelected()
            else if (ch === 'p') scheduleCtl.togglePauseSelected()
            else if (ch === 'r') scheduleCtl.runNowSelected()
            else if (ch === 'd') scheduleCtl.deleteSelected()
          }
          return NONE
        }
        composer.typeChar(input.char)
        return NONE
      case 'newline':
        if (view.dock.kind === 'picker') return NONE
        composer.insertAt('\n')
        return NONE
      default:
        return NONE
    }
  }

  options.question?.subscribe((event) => overlay.handleQuestionEvent(event))
  const unsubscribeTransport = transport.subscribe(onEvent)
  const unsubscribeCluster = options.cluster?.subscribe((projection) => {
    if (disposed) return
    clusterCtl.refreshActiveClusterView(projection)
    targetCtl.refreshActiveTargetView(projection)
  })
  const unsubscribeTargetContext = options.target?.subscribeContext((context, meta) =>
    targetSync.applyTargetContext(context, meta?.switched === true, true),
  )
  const unsubscribeTargetStatus = options.target?.subscribeStatus((status) => targetSync.applyTargetStatus(status))
  options.runs?.subscribe((rows, revision) => targetSync.handleRunsUpdate(rows, revision))
  options.stopped?.((report) => {
    if (!disposed) taskExit.onStoppedReport(report)
  })
  options.lines?.((text) => targetSync.handleLines(text))
  options.notices?.((notice) => targetSync.handleNotice(notice))
  options.resumed?.subscribe((gen, snapshot) => targetSync.handleResumed(gen, snapshot))
  options.detached?.(() => targetSync.handleDetached())

  const stopPrefsWatch = options.preferences?.watch?.(
    (prefs) => {
      if (!disposed) {
        prefsWatchGeneration += 1
        applyPreferencesToView(prefs)
      }
    },
    (error) => {
      if (!disposed) showToast(`偏好文件热加载失败：${error}`, 'warn')
    },
  )

  if (options.initialOverlay === 'cluster') clusterCtl.openCluster()
  if (initialTargetContext?.origin.isRemote === true) {
    options.sessionTitleTab?.update(tabTitleOf(view))
    targetSync.ensureRemoteBootModelList()
  }

  return {
    getView: () => view,
    exitNote: () => taskExit.exitNote(),
    subscribe: (listener) => {
      watchers.add(listener)
      return () => {
        watchers.delete(listener)
      }
    },
    key,
    presented: (ids) => {
      if (disposed || !connected || options.markRead === undefined) return false
      options.markRead(ids)
      return true
    },
    readHistory,
    attachMaterial: (material) => media.attachMaterial(material),
    exportMaterial: (material) => media.exportMaterial(material),
    openCluster: () => clusterCtl.openCluster(true),
    hostGone: () => connection.disconnect('Magic Code 已退出'),
    releaseInput: () => targetSync.releaseInput(),
    disconnected: connection.disconnect,
    dispose: () => {
      disposed = true
      pendingPreferenceUpdates.length = 0
      preferenceMutationInFlight = false
      connection.cancelPendingResume()
      models.dispose()
      prompt.clear()
      overlay.clearLayers()
      composer.dispose()
      submission.clear()
      view = { ...view, draft: '', caret: 0, refs: [], queued: [] }
      if (pending !== undefined) clearTimeout(pending)
      pending = undefined
      toasts.dispose()
      voice.dispose()
      taskExit.dispose()
      unsubscribeTransport()
      stopPrefsWatch?.()
      unsubscribeCluster?.()
      unsubscribeTargetContext?.()
      unsubscribeTargetStatus?.()
      watchers.clear()
      options.sessionTitleTab?.clear()
    },
  }
}

function openPickerDetailTopZero(view: ShellView, delta: -1 | 1): ShellView {
  if (view.dock.kind !== 'picker') return view
  const { picker } = view.dock
  const count = picker.rows.length
  if (count === 0) return view
  const selected = (picker.selected + delta + count) % count
  return { ...view, dock: { kind: 'picker', picker: { ...picker, selected, detailTop: 0 } } }
}
