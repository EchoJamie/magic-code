import type { AgentId, Command, KernelEvent } from '@magic/protocol'
import { mcpHint } from '../boards/capabilities/mcp.ts'
import type { createModelSettings, ModelNavigation } from '../boards/capabilities/model-settings.ts'
import type { createMemoryPicker } from '../boards/records/memory-picker.ts'
import type { createSessionPicker } from '../boards/records/session-picker.ts'
import { insertText, removeRange, type DraftRef } from '../components/inline.ts'
import type { ShellKey } from '../input.ts'
import type { Ask, createPrompt } from '../prompt.ts'
import { CONFIG_READINGS, HELP_LINES, HELP_TITLE, type PendingPicker } from '../shell-commands.ts'
import { statusRows } from '../shell-status.ts'
import { NONE, type QuestionFeed, type QuestionFeedEvent, type ShellEffect } from '../shell-types.ts'
import { WORKTREE_TITLE } from '../shell-worktree.ts'
import { isReaderPassthroughKey, routeOverlayKey } from '../store/keymap.ts'
import {
  activeOverlayRoute,
  dispatchByOverlayRoute,
  isOverlayRoute,
  overlayCapabilitiesOf,
  reduceChoiceQuestionKey,
  reduceFilterablePickerKey,
  resolveActiveOverlay,
  type WorktreeEntry,
} from '../store/overlaySlice.ts'
import {
  appendOutput,
  appendReceipt,
  closePicker,
  isTargetOffline,
  movePicker,
  openPicker,
  picked,
  type PageTurn,
  type PickerRow,
  type ShellView,
  type ToastState,
} from '../view.ts'
import type { createClusterController } from './cluster-controller.ts'
import { CONFIG_SPACE_TOGGLES, type createConfigController } from './config-controller.ts'
import type { createOverlayPickers } from './overlay-pickers.ts'
import type { createPathsSkillsController } from './paths-skills-controller.ts'
import type { createScheduleController } from './schedule-controller.ts'
import type { createSessionActionsController } from './session-actions-controller.ts'
import type { createTargetController } from './target-controller.ts'
import type { createWorkPanelController } from './work-panel-controller.ts'

export type Layer = {
  readonly dock: ShellView['dock']
  readonly model: ModelNavigation
  readonly asking: Ask | null
  readonly composer?: Pick<ShellView, 'draft' | 'caret' | 'refs' | 'inputPurpose'>
}

export type OverlayControllerDeps = {
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly setView: (next: ShellView) => void
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly activeWorkspaceRoots: (from?: ShellView) => readonly string[] | undefined
  readonly questionFeed?: QuestionFeed | undefined
  readonly reconnect: () => ShellEffect
  readonly workExecuting: () => boolean
  readonly taskAction: (value: string) => ShellEffect
  readonly closeTaskMenu: () => void
  readonly hasEditingPending: () => boolean
  readonly getModels: () => ReturnType<typeof createModelSettings>
  readonly getPrompt: () => ReturnType<typeof createPrompt>
  readonly getDirectory: () => ReturnType<typeof createSessionPicker>
  readonly getMemory: () => ReturnType<typeof createMemoryPicker>
  readonly getConfigCtl: () => ReturnType<typeof createConfigController>
  readonly getClusterCtl: () => ReturnType<typeof createClusterController>
  readonly getTargetCtl: () => ReturnType<typeof createTargetController>
  readonly getWorkPanel: () => ReturnType<typeof createWorkPanelController>
  readonly getPathsSkills: () => ReturnType<typeof createPathsSkillsController>
  readonly getScheduleCtl: () => ReturnType<typeof createScheduleController>
  readonly getSessionActions: () => ReturnType<typeof createSessionActionsController>
  readonly getOverlayPickers: () => ReturnType<typeof createOverlayPickers>
  readonly getOpenTaskMenu: () => void
  readonly editAt: (draft: string, caret: number, refs?: readonly DraftRef[]) => void
}

/** 管理显式浮层图层栈、模态等待态、question 交互及浮层内按键路由。 */
export function createOverlayController(deps: OverlayControllerDeps) {
  let layers: readonly Layer[] = []
  const reading = new Map<string, number>()
  let waiting: PendingPicker | null = null
  let configPending = new Set<KernelEvent['kind']>()
  let mcpServer = ''
  let skillSeed = ''
  let collaborationQuery: { readonly member?: AgentId } | null = null
  let turn: { readonly kind: PageTurn; readonly label: string | null } | null = null
  let sudoPassword = ''

  const layerNow = (captureDraft = true): Layer => {
    const { dock, draft, caret, refs, inputPurpose } = deps.getView()
    return {
      dock,
      model: deps.getModels().snapshot(),
      asking: deps.getPrompt().snapshot(),
      ...(captureDraft ? { composer: { draft, caret, refs, inputPurpose } } : {}),
    }
  }

  const enterLayer = (): void => {
    if (deps.getView().dock.kind === 'input') return
    // 普通面板共享输入框，退层时不能用旧草稿覆盖异步返回的转写。
    layers = [...layers, layerNow(deps.hasEditingPending())]
  }

  const pushLayer = (layer: Layer): void => {
    layers = [...layers, layer]
  }

  const restoreLayer = (layer: Layer): void => {
    deps.getModels().restore(layer.model)
    deps.getPrompt().restore(layer.asking)
    const view = { ...deps.getView(), ...layer.composer }
    deps.setView(view)
    if (layer.dock.kind === 'input') {
      deps.commit({ ...view, dock: layer.dock })
      return
    }
    if (layer.dock.kind === 'picker') {
      const restoredPicker = layer.dock.picker
      const restoredRoute = activeOverlayRoute(layer.dock)
      if (restoredRoute === 'voice-config') {
        deps.getConfigCtl().showVoiceEditor(restoredPicker.selected)
        return
      }
      if (restoredRoute === 'config') {
        deps.setView(openPicker(view, restoredPicker))
        deps.getConfigCtl().refreshConfigOnRestore()
        return
      }
      deps.commit(openPicker(view, restoredPicker))
      dispatchByOverlayRoute(restoredRoute, {
        'model-editor': () => deps.getModels().showEditor(),
        background: () => deps.getWorkPanel().openBackground(restoredPicker.rows[restoredPicker.selected]?.value),
        collaboration: () => deps.getWorkPanel().openCollaboration(restoredPicker.rows[restoredPicker.selected]?.value),
        'collaboration-board': () => deps.getWorkPanel().openBoard(restoredPicker.rows[restoredPicker.selected]?.value, restoredPicker.detailTop ?? 0),
        session: () => deps.getDirectory().refresh(),
        'schedule-inbox': () => deps.getScheduleCtl().refreshActiveView(),
        'schedule-list': () => deps.getScheduleCtl().refreshActiveView(),
        'schedule-runs': () => deps.getScheduleCtl().refreshActiveView(),
        'session-actions': () => {
          const target = deps.getSessionActions().getSessionTarget()
          if (target !== undefined) deps.getSessionActions().showSessionActions(target, false)
        },
      })
      return
    }
    if (layer.dock.kind === 'prompt' && layer.asking !== null) {
      deps.getPrompt().show()
    }
  }

  const collapseDock = (): void => {
    collaborationQuery = null
    deps.getModels().clearTarget()
    const view = deps.getView()
    if (view.dock.kind === 'picker') {
      deps.commit(closePicker(view))
      return
    }
    if (view.dock.kind === 'prompt') deps.getPrompt().close()
  }

  const collapseToInput = (): void => {
    deps.getConfigCtl().clearVoiceEditor()
    layers = []
    collapseDock()
  }

  const popLayer = (): void => {
    const view = deps.getView()
    if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined) {
      reading.set(view.dock.picker.reader.key, view.dock.picker.reader.top)
    }
    const below = layers.at(-1)
    if (isOverlayRoute(view.dock, 'voice-config')) deps.getConfigCtl().clearVoiceEditor()
    if (below === undefined) {
      collapseDock()
      return
    }
    layers = layers.slice(0, -1)
    if (below.dock.kind !== 'picker' || !isOverlayRoute(below.dock, 'collaboration', 'collaboration-board', 'background', 'background-detail')) {
      collaborationQuery = null
    }
    restoreLayer(below)
  }

  const syncOnCommit = (next: ShellView): void => {
    if (next.dock.kind === 'input' && !deps.hasEditingPending()) layers = []
    if (next.dock.kind === 'picker' && next.dock.picker.reader !== undefined) {
      reading.set(next.dock.picker.reader.key, next.dock.picker.reader.top)
    }
  }

  const handleQuestionEvent = (event: QuestionFeedEvent): void => {
    const view = deps.getView()
    if (event.kind === 'request') {
      if (event.question.kind === 'secret-auth') {
        const questionSession = (event.question as { readonly session?: string }).session
        if (questionSession !== undefined && view.sessionId !== null && questionSession !== view.sessionId) return
        sudoPassword = ''
        deps.commit({ ...view, question: { ...event.question, masked: 0 } })
      } else if (view.sessionId === null || view.sessionId === event.question.session) {
        deps.commit({ ...view, question: { ...event.question, selected: 0, feedback: '' } })
      }
      return
    }
    if (view.question?.requestId === event.requestId) {
      sudoPassword = ''
      deps.commit({ ...view, question: null })
    }
  }

  const handleChoiceQuestionKey = (input: ShellKey): ShellEffect | undefined => {
    const view = deps.getView()
    const question = view.question
    if (question == null || question.kind === 'secret-auth' || view.dock.kind !== 'input') return undefined
    const step = reduceChoiceQuestionKey(question, input)
    if (step === null) return undefined
    if (step.kind === 'update') {
      deps.commit({ ...view, question: step.question })
      return NONE
    }
    if (step.kind === 'answer') {
      deps.questionFeed?.answer(step.answer)
      deps.commit({ ...view, question: null })
      return NONE
    }
    return NONE
  }

  const handleOverlayAction = (
    action: NonNullable<ReturnType<typeof routeOverlayKey>>,
    overlay: ReturnType<typeof resolveActiveOverlay>,
  ): ShellEffect => {
    const view = deps.getView()
    switch (action.type) {
      case 'secret.char':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword += action.char
          deps.commit({ ...view, question: { ...overlay.question, masked: sudoPassword.length, error: undefined } })
        }
        return NONE
      case 'secret.backspace':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword = [...sudoPassword].slice(0, -1).join('')
          deps.commit({ ...view, question: { ...overlay.question, masked: sudoPassword.length, error: undefined } })
        }
        return NONE
      case 'secret.submit':
        if (overlay?.kind === 'secret-auth') {
          const secret = sudoPassword
          sudoPassword = ''
          deps.questionFeed?.answer({ kind: 'secret-auth', requestId: overlay.question.requestId, secret })
          deps.commit({ ...view, question: { ...overlay.question, masked: 0, busy: true, error: undefined } })
        }
        return NONE
      case 'secret.cancel':
        if (overlay?.kind === 'secret-auth') {
          sudoPassword = ''
          deps.questionFeed?.answer({ kind: 'secret-auth', requestId: overlay.question.requestId, cancelled: true })
          deps.commit({ ...view, question: null })
        }
        return NONE
      case 'prompt.key':
        deps.getPrompt().key(action.key)
        return NONE
      case 'loading.cancel':
        waiting = null
        deps.getModels().cancelOpen()
        deps.commit({ ...view, loading: null })
        return NONE
      case 'task.close':
        deps.closeTaskMenu()
        return NONE
      case 'task.quickPick': {
        const row = view.dock.kind === 'picker' ? view.dock.picker.rows[action.index] : undefined
        return row !== undefined ? deps.taskAction(row.value) : NONE
      }
      case 'model.manage': {
        if (isTargetOffline(view)) {
          const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
          const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
          deps.showToast(`远端节点 ${nodeName} ${stateText}，无法打开模型管理；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
          return NONE
        }
        enterLayer()
        waiting = null
        const cmd = deps.getModels().request('manage')
        deps.commit({ ...view, loading: { command: '/model', label: 'Loading providers…' } })
        deps.send(cmd)
        return NONE
      }
      case 'overlay.pop':
        popLayer()
        return NONE
      case 'picker.move': {
        const moved = movePicker(view, action.delta)
        deps.commit(
          moved.dock.kind === 'picker'
            ? { ...moved, dock: { kind: 'picker', picker: { ...moved.dock.picker, detailTop: 0 } } }
            : moved,
        )
        return NONE
      }
      case 'picker.confirm':
        return deps.getOverlayPickers().submitOverlay()
      case 'noop':
        return NONE
    }
  }

  const handleArchivedInputKey = (input: ShellKey): ShellEffect | undefined => {
    const view = deps.getView()
    if (!view.archived || view.dock.kind !== 'input') return undefined
    if (input.kind === 'char' && input.char.startsWith('/')) {
      deps.getPrompt().open({
        label: '只读会话命令',
        secret: false,
        value: input.char,
        caret: input.char.length,
        placeholder: '/resume · /target · /config',
        submit: (value) => {
          const prompt = deps.getPrompt()
          const trimmed = value.trim()
          const word = trimmed.split(/\s+/)[0] ?? ''
          if (trimmed === '/target' || trimmed.startsWith('/target ')) {
            const arg = trimmed === '/target' ? '' : trimmed.slice('/target'.length).trim()
            prompt.close()
            deps.commit(deps.getTargetCtl().handleSlash(deps.getView(), arg))
            return null
          }
          if (trimmed === '/cluster' || trimmed.startsWith('/cluster ')) {
            const arg = trimmed === '/cluster' ? '' : trimmed.slice('/cluster'.length).trim()
            prompt.close()
            deps.commit(deps.getClusterCtl().handleSlash(deps.getView(), arg))
            return null
          }
          if (trimmed === '/connect') {
            prompt.close()
            deps.reconnect()
            return null
          }
          if (trimmed === '/help') {
            prompt.close()
            deps.commit(appendOutput(deps.getView(), HELP_TITLE, HELP_LINES))
            return null
          }
          if (trimmed === '/status') {
            prompt.close()
            const current = deps.getView()
            deps.commit(
              openPicker(current, {
                source: 'status',
                title: '状态',
                selected: 0,
                rows: statusRows(current, deps.activeWorkspaceRoots()),
                hint: 'Esc 返回',
              }),
            )
            return null
          }
          if (trimmed === '/exit') {
            prompt.close()
            if (deps.workExecuting()) deps.getOpenTaskMenu()
            else deps.commit({ ...deps.getView(), leaving: true })
            return null
          }
          if (word === '/config') {
            if (trimmed !== '/config') {
              deps.showToast('认得的用法：/config（不带参数）', 'warn')
              return null
            }
            prompt.close()
            deps.getModels().cancelOpen()
            const current = deps.getView()
            if (!deps.isConnected() || isTargetOffline(current)) {
              waiting = null
              configPending.clear()
              deps.commit(deps.getConfigCtl().buildConfigView(current))
              return null
            }
            waiting = 'config'
            configPending = new Set(CONFIG_READINGS.map((one) => one.event))
            deps.commit({ ...current, loading: { command: '/config', label: 'Loading settings…' } })
            for (const one of CONFIG_READINGS) deps.send(one.command)
            return null
          }
          const latest = deps.getView()
          if (isTargetOffline(latest) && trimmed.startsWith('/')) {
            const nodeName = latest.targetContext?.origin.nodeName ?? '远端节点'
            const stateText = latest.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
            deps.showToast(`远端节点 ${nodeName} ${stateText}，无法执行 ${word}；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
            return null
          }
          if (trimmed === '/memory' || trimmed.startsWith('/memory ')) {
            prompt.clear()
            deps.getMemory().open()
            return null
          }
          if (trimmed === '/schedule' || trimmed.startsWith('/schedule ')) {
            if (!deps.isConnected()) {
              deps.showToast('Engine 未连接；按 Ctrl+R 重连', 'warn')
              return null
            }
            if (trimmed !== '/schedule') {
              deps.showToast('认得的用法：/schedule（不带参数）', 'warn')
              return null
            }
            prompt.clear()
            const opened = deps.getScheduleCtl().open(deps.getView())
            deps.commit(opened.view)
            for (const cmd of opened.commands) deps.send(cmd)
            return null
          }
          if (trimmed === '/resume') {
            deps.getModels().cancelOpen()
            waiting = 'session'
            deps.getDirectory().ordinary()
            return { type: 'session.list', archived: false }
          }
          return null
        },
      })
      return NONE
    }
    if (!['ctrl+c', 'ctrl+o', 'escape', 'ctrl+t'].includes(input.kind)) {
      deps.showToast('已归档，草稿保留——Ctrl+G 查看草稿或恢复', 'warn')
      return NONE
    }
    return undefined
  }

  const handleActiveOverlayKey = (input: ShellKey): ShellEffect | undefined => {
    const view = deps.getView()
    if (input.kind === 'pickerDetailTop') {
      if (view.dock.kind === 'picker') {
        deps.commit({ ...view, dock: { kind: 'picker', picker: { ...view.dock.picker, detailTop: input.top } } })
      }
      return NONE
    }
    if (input.kind === 'readerTop') {
      if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined) {
        const picker = view.dock.picker
        deps.commit({
          ...view,
          dock: { kind: 'picker', picker: { ...picker, reader: { ...picker.reader!, top: Math.max(0, input.top) } } },
        })
      }
      return NONE
    }
    if (input.kind === 'enter' && deps.getSessionActions().retryHistoryPreview()) return NONE
    if (view.dock.kind === 'picker' && view.dock.picker.reader !== undefined && !isReaderPassthroughKey(input)) {
      return NONE
    }

    if (view.dock.kind === 'picker' && overlayCapabilitiesOf(view.dock).filterable) {
      const picker = view.dock.picker
      const route = activeOverlayRoute(view.dock)
      const query = picker.filter ?? ''
      const caret = picker.filterCaret ?? query.length

      if (input.kind === 'backspace' && route === 'paths' && query === '' && caret === 0) {
        popLayer()
        return NONE
      }
      if (route === 'config' && input.kind === 'char' && input.char === ' ' && query === '') {
        const selectedVal = picked(view)?.value
        if (selectedVal === 'voice') {
          deps.getConfigCtl().toggleVoiceInput()
        } else if (selectedVal !== undefined && CONFIG_SPACE_TOGGLES.has(selectedVal)) {
          deps.getConfigCtl().selectConfigRow(selectedVal)
        }
        return NONE
      }

      const step = reduceFilterablePickerKey(query, caret, input)
      if (step?.kind === 'move') {
        deps.commit({
          ...view,
          ...(route === 'paths' && picker.anchor !== undefined ? { caret: picker.anchor.start + 1 + step.caret } : {}),
          dock: { kind: 'picker', picker: { ...picker, filterCaret: step.caret } },
        })
        return NONE
      }
      if (step?.kind === 'edit') {
        dispatchByOverlayRoute(route, {
          paths: () => {
            if (picker.anchor === undefined) return
            const anchor = picker.anchor
            const start = anchor.start + 1
            deps.editAt(
              view.draft.slice(0, start) + step.query + view.draft.slice(anchor.end),
              start + step.caret,
              insertText(removeRange(view.refs, start, anchor.end), start, step.query.length),
            )
            if (isTargetOffline(deps.getView())) {
              deps.commit(closePicker(deps.getView()))
              return
            }
            deps.getPathsSkills().reopenPaths({ start: anchor.start, end: start + step.query.length }, step.query)
            deps.getPathsSkills().askPaths(step.query)
          },
          skills: () => deps.getPathsSkills().openSkillsPicker(step.query, picker.anchor ?? { start: 0, end: 0 }),
          session: () => deps.getDirectory().filter(step.query),
          memory: () => deps.getMemory().filter(step.query),
          config: () => deps.getConfigCtl().setQuery(step.query),
        })
        const latest = deps.getView()
        if (latest.dock.kind === 'picker') {
          deps.commit({
            ...latest,
            dock: { kind: 'picker', picker: { ...latest.dock.picker, filterCaret: step.caret } },
          })
        }
        return NONE
      }
    }

    const overlayAfterReader = resolveActiveOverlay(deps.getView())
    const overlayAction = routeOverlayKey(input, overlayAfterReader)
    if (overlayAction !== null) return handleOverlayAction(overlayAction, overlayAfterReader)

    if (input.kind === 'left' && overlayCapabilitiesOf(deps.getView().dock).leftNavigatesBack) {
      popLayer()
      return NONE
    }
    const latest = deps.getView()
    if (latest.dock.kind === 'prompt' && input.kind !== 'ctrl+c') {
      deps.getPrompt().key(input)
      return NONE
    }
    return undefined
  }

  return {
    layerNow,
    enterLayer,
    pushLayer,
    restoreLayer,
    collapseDock,
    collapseToInput,
    popLayer,
    syncOnCommit,
    clearLayers: () => {
      layers = []
    },
    getReadingTop: (key: string) => reading.get(key) ?? 0,
    getWaiting: () => waiting,
    setWaiting: (next: PendingPicker | null) => {
      waiting = next
    },
    setConfigPending: (next: ReadonlySet<KernelEvent['kind']>) => {
      configPending = new Set(next)
    },
    getMcpServer: () => mcpServer,
    setMcpServer: (server: string) => {
      mcpServer = server
    },
    setSkillSeed: (seed: string) => {
      skillSeed = seed
    },
    getCollaborationQuery: () => collaborationQuery,
    setCollaborationQuery: (next: { readonly member?: AgentId } | null) => {
      collaborationQuery = next
    },
    getTurn: () => turn,
    setTurn: (next: { readonly kind: PageTurn; readonly label: string | null } | null) => {
      turn = next
    },
    clearTurn: () => {
      turn = null
    },
    clearSudoPassword: () => {
      sudoPassword = ''
    },
    onTurnEndClearSecret: () => {
      const view = deps.getView()
      if (view.question?.kind === 'secret-auth') {
        sudoPassword = ''
        deps.commit({ ...view, question: null })
      }
    },
    handleQuestionEvent,
    handleChoiceQuestionKey,
    handleOverlayAction,
    handleArchivedInputKey,
    handleActiveOverlayKey,
    resolveConfigPending: (kind: KernelEvent['kind']): void => {
      if (!CONFIG_READINGS.some((one) => one.event === kind)) return
      const view = deps.getView()
      if (waiting === 'config') {
        configPending.delete(kind)
        if (configPending.size === 0) {
          waiting = null
          deps.getConfigCtl().openConfigPicker()
        }
        return
      }
      if (view.loading?.command === '/config') {
        configPending.delete(kind)
        if (configPending.size === 0) deps.commit({ ...view, loading: null })
      }
      if (isOverlayRoute(deps.getView().dock, 'config')) {
        deps.getConfigCtl().refreshConfigPicker()
      }
    },
    onSkillsCatalog: (): void => {
      if (waiting === 'skills') {
        waiting = null
        deps.getPathsSkills().openSkillsPicker(skillSeed, { start: 0, end: 0 })
      }
      const view = deps.getView()
      if (view.loading?.command === '/skills') deps.commit({ ...view, loading: null })
    },
    onMcpCatalog: (event: Extract<KernelEvent, { kind: 'mcp.catalog' }>): void => {
      const pickers = deps.getOverlayPickers()
      let missingServer: string | undefined
      if (waiting === 'mcp') {
        waiting = null
        if (mcpServer === '' || event.data.servers.some((one) => one.server === mcpServer)) {
          pickers.openMcpPicker(mcpServer)
        } else {
          missingServer = mcpServer
        }
      } else {
        pickers.refreshMcpPicker()
      }
      const latest = deps.getView()
      if (latest.loading?.command === '/mcp') deps.commit({ ...latest, loading: null })
      const note = event.data.note ?? (missingServer !== undefined ? mcpHint(event.data, missingServer) : undefined)
      if (note !== undefined) deps.commit(appendReceipt(deps.getView(), note))
    },
    onWebState: (event: Extract<KernelEvent, { kind: 'web.state' }>): void => {
      const pickers = deps.getOverlayPickers()
      if (waiting === 'web') {
        waiting = null
        pickers.openWebPicker()
      } else {
        pickers.refreshWebPicker()
      }
      const latest = deps.getView()
      if (latest.loading?.command === '/web') deps.commit({ ...latest, loading: null })
      if (event.data.saved !== undefined && event.data.note !== undefined) {
        deps.commit(appendReceipt(deps.getView(), event.data.note))
      }
    },
    onWorktreeCatalog: (event: Extract<KernelEvent, { kind: 'worktree.catalog' }>): void => {
      const view = deps.getView()
      if (view.loading?.command === '/wt') deps.commit({ ...view, loading: null })
      const current = deps.getView()
      if (event.data.error !== undefined) {
        deps.commit(appendReceipt(current, event.data.error))
        deps.showToast(event.data.error, 'danger')
        return
      }
      if (event.data.repos.length === 0 && event.data.note !== undefined && event.data.requestId === undefined) {
        deps.commit(appendReceipt(current, event.data.note))
        deps.showToast(event.data.note, 'ok')
        return
      }
      const entries: WorktreeEntry[] = event.data.worktrees.map((wt) => ({
        name: `${wt.repoName}/${wt.alias}`,
        branch: wt.branch ?? (wt.shortSha === undefined ? 'detached' : `@${wt.shortSha}`),
        path: wt.path,
        current: wt.isCurrent,
        occupiedBy: wt.isCurrent ? undefined : wt.ownerWorkRoot ?? undefined,
      }))
      const rows: PickerRow[] = entries.map((entry) => ({
        label: entry.name,
        meta: `${entry.branch}  ${entry.path}`,
        current: entry.current === true,
        value: entry.path,
        oneLine: true,
      }))
      const note = [
        `${event.data.projectName}  active: ${event.data.activeRoot}`,
        ...(event.data.note === undefined ? [] : [event.data.note]),
      ].join('  ')
      enterLayer()
      deps.commit(
        openPicker(deps.getView(), {
          source: 'worktree',
          title: WORKTREE_TITLE,
          selected: Math.max(0, entries.findIndex((entry) => entry.current === true)),
          rows,
          worktree: { entries, note },
          hint: note,
        }),
      )
    },
    onSessionSwitchedCleanup: (): void => {
      collaborationQuery = null
      layers = []
      const view = deps.getView()
      if (isOverlayRoute(view.dock, 'collaboration', 'collaboration-board', 'collaboration-records', 'background', 'background-detail')) {
        deps.setView({ ...view, dock: { kind: 'input' } })
      }
      deps.getWorkPanel().clearPositions()
      deps.getModels().clearTarget()
    },
    resetForTargetSwitch: (): void => {
      deps.getConfigCtl().clearVoiceEditor()
      sudoPassword = ''
      waiting = null
      configPending.clear()
      turn = null
      collaborationQuery = null
      const view = deps.getView()
      const clearTargetDock = view.dock.kind !== 'input' && !isOverlayRoute(view.dock, 'cluster', 'cluster-peer')
      if (view.dock.kind === 'prompt') deps.getPrompt().close()
      layers = []
      if (clearTargetDock) deps.setView({ ...deps.getView(), dock: { kind: 'input' as const } })
    },
    onTargetGoingOffline: (): void => {
      waiting = null
      turn = null
      collaborationQuery = null
      sudoPassword = ''
      configPending.clear()
    },
  }
}
