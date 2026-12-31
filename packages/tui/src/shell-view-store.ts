/**
 * 会话壳视图存储：初始视图装配、工作区／配置路径／标签标题投影，
 * 以及 16ms 流式节流合并与 toast 生命周期管理。
 */
import type { WorkContextSnapshot } from '@magic/protocol'
import { modelLabel } from './boards/capabilities/models.ts'
import { runSummary } from './boards/records/sessions.ts'
import type { ConfigPaths } from './boards/settings/config.ts'
import type { SessionTitleTab } from './session-title-tab.ts'
import type { ShellOptions } from './shell-types.ts'
import { createToastController } from './store/toastSlice.ts'
import {
  appendPageNote,
  appendReceipt,
  createView,
  patchStatus,
  withBanner,
  withContextWindow,
  withRunFacts,
  workspaceLabelOf,
  type ShellView,
  type ToastState,
} from './view.ts'

export const STREAM_WINDOW_MS = 16
const TOAST_DURATION_MS = 2200

export type InitialShellView = {
  readonly view: ShellView
  readonly booting: boolean
  readonly initialTargetContext: WorkContextSnapshot | undefined
}

/** 从建壳选项构造首屏视图快照，保留启动提示、运行摘要与目标上下文。 */
export function buildInitialShellView(options: ShellOptions): InitialShellView {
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
          voiceConfig: options.voiceConfig,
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

  const summary = runSummary(view.runs, options.openingSession)
  if (summary !== undefined) view = appendPageNote(view, summary)

  if (booting) view = { ...view, status: { ...view.status, hint: '启动中 · 正在预热执行环境……' } }
  if (options.settingsOnly) {
    view = { ...view, status: { ...view.status, hint: '集群管理 · /cluster · ctrl+c 退出' } }
  }

  return { view, booting, initialTargetContext }
}

export function activeWorkspaceRootsOf(
  view: ShellView,
  fallbackRoots?: readonly string[],
): readonly string[] | undefined {
  return view.targetContext !== undefined && view.targetContext.workspace.length > 0
    ? view.targetContext.workspace
    : fallbackRoots
}

export function activeConfigPathsOf(
  view: ShellView,
  options: Pick<ShellOptions, 'workspaceRoots' | 'dataDir' | 'home'>,
): ConfigPaths {
  const ctx = view.targetContext
  const roots = activeWorkspaceRootsOf(view, options.workspaceRoots)
  if (ctx?.origin.isRemote === true) {
    const remoteData = ctx.origin.dataLocation
      ? `远端节点（${ctx.origin.nodeName}） · ${ctx.origin.dataLocation}`
      : `远端节点（${ctx.origin.nodeName}）`
    return { dataDir: remoteData, home: undefined, workspaceRoots: roots }
  }
  return { dataDir: ctx?.origin.dataLocation ?? options.dataDir, home: options.home, workspaceRoots: roots }
}

export function noteResult(from: ShellView, text: string): ShellView {
  const last = from.settled[from.settled.length - 1]
  return last !== undefined && last.kind === 'receipt' && last.text === text ? from : appendReceipt(from, text)
}

export function workspaceNameOf(from: ShellView, fallbackRoots?: readonly string[]): string {
  const root =
    from.catalog.find((one) => one.id === from.sessionId)?.workspace?.[0] ??
    activeWorkspaceRootsOf(from, fallbackRoots)?.[0]
  const base = root === undefined || root === '' ? undefined : root.split('/').filter(Boolean).at(-1)
  return base ?? '这里'
}

export function tabTitleOf(next: ShellView): string | null {
  return next.targetContext?.origin.isRemote === true
    ? `[${next.targetContext.origin.nodeName}] ${next.status.session ?? '🪄 Magic Code'}`
    : next.status.session
}

export type ShellViewStoreDeps = {
  readonly initialView: ShellView
  readonly sessionTitleTab?: SessionTitleTab | undefined
  readonly isDisposed: () => boolean
  readonly resolveCommitStatusHint: (input: ShellView) => ShellView
  readonly syncOverlayOnCommit: (next: ShellView) => void
}

export type ShellViewStore = {
  readonly getView: () => ShellView
  readonly setView: (next: ShellView) => void
  readonly commit: (input: ShellView, streaming?: boolean) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly notify: (streaming?: boolean) => void
  readonly subscribe: (listener: () => void) => () => void
  readonly updateTabTitle: () => void
  readonly clearTransient: () => void
  readonly clearSubscribers: () => void
}

/** 创建会话壳视图存储：负责状态提交、16ms 流式合并推送、toast 自动消隐与标签标题同步。 */
export function createShellViewStore(deps: ShellViewStoreDeps): ShellViewStore {
  const watchers = new Set<() => void>()
  let view = deps.initialView
  let pending: ReturnType<typeof setTimeout> | undefined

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

  const toasts = createToastController({
    durationMs: TOAST_DURATION_MS,
    onChange: (toast) => {
      if (!deps.isDisposed() && view.toast !== toast) commit({ ...view, toast })
    },
  })

  const commit = (input: ShellView, streaming = false): void => {
    const next = deps.resolveCommitStatusHint(input)
    deps.syncOverlayOnCommit(next)
    const prevToast = view.toast
    view = next
    if (next.toast !== prevToast) toasts.sync(next.toast)
    deps.sessionTitleTab?.update(tabTitleOf(next))
    if (streaming) notifyCoalesced()
    else {
      if (pending !== undefined) {
        clearTimeout(pending)
        pending = undefined
      }
      flushNow()
    }
  }

  const showToast = (message: string, tone: ToastState['tone'] = 'ok'): void => {
    commit({ ...view, toast: { message, tone } })
  }

  return {
    getView: () => view,
    setView: (next) => {
      view = next
    },
    commit,
    showToast,
    notify: (streaming = false) => {
      if (streaming) notifyCoalesced()
      else flushNow()
    },
    subscribe: (listener) => {
      watchers.add(listener)
      return () => {
        watchers.delete(listener)
      }
    },
    updateTabTitle: () => {
      deps.sessionTitleTab?.update(tabTitleOf(view))
    },
    clearTransient: () => {
      view = { ...view, draft: '', caret: 0, refs: [], queued: [] }
      if (pending !== undefined) clearTimeout(pending)
      pending = undefined
      toasts.dispose()
    },
    clearSubscribers: () => {
      watchers.clear()
      deps.sessionTitleTab?.clear()
    },
  }
}
