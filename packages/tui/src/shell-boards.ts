/**
 * 会话壳基础面板装配：会话目录、工作笔记、模型设置与单行输入框。
 */
import type { Command, ModelSwitchRequest, SessionId } from '@magic/protocol'
import { createModelSettings } from './boards/capabilities/model-settings.ts'
import { createMemoryPicker } from './boards/records/memory-picker.ts'
import { createSessionPicker } from './boards/records/session-picker.ts'
import { replaceWith } from './components/inline.ts'
import { createPrompt } from './prompt.ts'
import { activeWorkspaceRootsOf } from './shell-view-store.ts'
import { isOverlayRoute } from './store/overlaySlice.ts'
import {
  appendReceipt,
  closePicker,
  closePrompt,
  isTargetOffline,
  openPicker,
  openPrompt,
  type ShellView,
  type ToastState,
} from './view.ts'

export type ShellBoardsDeps = {
  readonly workspaceRoots?: readonly string[] | undefined
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly send: (command: Command) => void
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly collapseToInput: () => void
  readonly nameOfSession: (session: SessionId) => string
  readonly handleRenameSubmit: (command: Extract<Command, { type: 'session.rename' }>, value: string) => boolean
  readonly withCompletion: (next: ShellView) => ShellView
  readonly chooseInWindow: (request: ModelSwitchRequest) => boolean
}

export type ShellBoards = {
  readonly directory: ReturnType<typeof createSessionPicker>
  readonly memory: ReturnType<typeof createMemoryPicker>
  readonly models: ReturnType<typeof createModelSettings>
  readonly prompt: ReturnType<typeof createPrompt>
}

function createDirectoryBoard(deps: ShellBoardsDeps): ReturnType<typeof createSessionPicker> {
  return createSessionPicker({
    get view() {
      const view = deps.getView()
      return { catalog: view.catalog, runs: view.runs, sessionId: view.sessionId, collaboration: view.collaboration }
    },
    get picker() {
      const view = deps.getView()
      return view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'session')
        ? { ...view.dock.picker, source: 'session' as const }
        : null
    },
    get workspaceRoots() {
      return activeWorkspaceRootsOf(deps.getView(), deps.workspaceRoots)
    },
    isTargetOffline: () => isTargetOffline(deps.getView()),
    toast: (message, tone) => deps.showToast(message, tone),
    present: (picker) => deps.commit(openPicker(deps.getView(), picker)),
    notify: (flash) => deps.commit({ ...deps.getView(), flash }),
    send: (command) => deps.send(command),
  })
}

function createMemoryBoard(deps: ShellBoardsDeps): ReturnType<typeof createMemoryPicker> {
  return createMemoryPicker({
    get picker() {
      const view = deps.getView()
      return view.dock.kind === 'picker' ? view.dock.picker : null
    },
    get session() {
      return deps.getView().sessionId
    },
    get archived() {
      return deps.getView().archived
    },
    get title() {
      const sessionId = deps.getView().sessionId
      return sessionId === null ? '尚无会话' : deps.nameOfSession(sessionId)
    },
    present: (picker) => deps.commit(openPicker(deps.getView(), picker)),
    push: () => deps.enterLayer(),
    back: () => deps.popLayer(),
    send: (command) => deps.send(command),
    correct: (ref) => {
      const view = deps.getView()
      // 成员输入视角下笔记归属必须匹配当前成员会话，防止跨会话笔记被误引。
      const target =
        view.inputMember === undefined
          ? view.sessionId
          : view.collaboration?.members.find(
              (one) => one.member.sessionId === view.inputMember || one.member.name === view.inputMember,
            )?.member.sessionId
      if (ref.kind === 'note' && ref.session !== target) {
        deps.showToast(
          `所选笔记属于 ${deps.nameOfSession(ref.session)}；请回到该对象交代，原草稿与发送目标保留。`,
          'warn',
        )
        return
      }
      deps.collapseToInput()
      const afterCollapse = deps.getView()
      deps.commit(
        deps.withCompletion({
          ...afterCollapse,
          ...replaceWith(
            afterCollapse.draft,
            afterCollapse.refs,
            { from: afterCollapse.caret, to: afterCollapse.caret },
            ref,
            afterCollapse.caret,
          ),
        }),
      )
    },
  })
}

/** 构造会话目录、工作笔记、模型设置与单行输入框四个基础子面板。 */
export function createShellBoards(deps: ShellBoardsDeps): ShellBoards {
  const directory = createDirectoryBoard(deps)
  const memory = createMemoryBoard(deps)

  const models = createModelSettings({
    get view() {
      const view = deps.getView()
      return {
        models: view.models,
        vendors: view.vendors,
        modelCurrent: view.modelCurrent,
        configuredModels: view.configuredModels,
        collaboration: view.collaboration,
      }
    },
    get picker() {
      const view = deps.getView()
      return view.dock.kind === 'picker' ? view.dock.picker : null
    },
    present: (picker) => {
      const view = deps.getView()
      deps.commit(picker === null ? closePicker(closePrompt(view)) : openPicker(view, picker))
    },
    receipt: (text) => deps.commit(appendReceipt(deps.getView(), text)),
    toast: (message, tone) => deps.showToast(message, tone),
    send: (command) => deps.send(command),
    enterLayer: () => deps.enterLayer(),
    popLayer: () => deps.popLayer(),
    get prompt() {
      return prompt
    },
    isConnected: () => deps.isConnected(),
    isTargetOffline: () => isTargetOffline(deps.getView()),
    chooseInWindow: (request) => deps.chooseInWindow(request),
  })

  const prompt = createPrompt({
    present: (state) => {
      const view = deps.getView()
      deps.commit(state === null ? closePrompt(view) : openPrompt(view, state))
    },
    send: (command) => deps.send(command),
    popLayer: () => deps.popLayer(),
    onSubmit: (command, value) => (command.type === 'session.rename' ? deps.handleRenameSubmit(command, value) : false),
  })

  return { directory, memory, models, prompt }
}
