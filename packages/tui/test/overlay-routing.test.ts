import { describe, expect, test } from 'bun:test'
import type { Command, KernelEvent, QuestionAnswer } from '@magic/protocol'
import { createModelSettings } from '../src/boards/capabilities/model-settings.ts'
import { createMemoryPicker } from '../src/boards/records/memory-picker.ts'
import { createSessionPicker } from '../src/boards/records/session-picker.ts'
import { createClusterController } from '../src/controllers/cluster-controller.ts'
import { createConfigController } from '../src/controllers/config-controller.ts'
import { createOverlayController } from '../src/controllers/overlay-controller.ts'
import { createOverlayPickers } from '../src/controllers/overlay-pickers.ts'
import { createPathsSkillsController } from '../src/controllers/paths-skills-controller.ts'
import { createSessionActionsController } from '../src/controllers/session-actions-controller.ts'
import { createTargetController } from '../src/controllers/target-controller.ts'
import { createWorkPanelController } from '../src/controllers/work-panel-controller.ts'
import { createPrompt } from '../src/prompt.ts'
import { NONE } from '../src/shell-types.ts'
import { isReaderPassthroughKey } from '../src/store/keymap.ts'
import { reduceChoiceQuestionKey, reduceFilterablePickerKey } from '../src/store/overlaySlice.ts'
import { createView, openPicker, type QuestionPrompt, type ShellView } from '../src/view.ts'

describe('store/overlaySlice & keymap pure state machines', () => {
  const sampleQuestion: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> = {
    kind: 'choice-input',
    requestId: 'q-1',
    session: 's-1',
    title: 'Proceed with edits?',
    summary: ['Update config'],
    approveLabel: 'Approve',
    feedbackLabel: 'Suggest changes',
    selected: 0,
    feedback: '',
  }

  test('reduceChoiceQuestionKey toggles selection, collects feedback, guards empty feedback, and passes through globals', () => {
    expect(reduceChoiceQuestionKey(sampleQuestion, { kind: 'ctrl+o' })).toBeNull()
    expect(reduceChoiceQuestionKey(sampleQuestion, { kind: 'ctrl+c' })).toBeNull()

    const toggled = reduceChoiceQuestionKey(sampleQuestion, { kind: 'down' })
    expect(toggled).toEqual({
      kind: 'update',
      question: { ...sampleQuestion, selected: 1, note: undefined },
    })

    const typed = reduceChoiceQuestionKey(sampleQuestion, { kind: 'char', char: 'use pnpm' })
    expect(typed).toEqual({
      kind: 'update',
      question: { ...sampleQuestion, selected: 1, feedback: 'use pnpm', note: undefined },
    })

    const pasted = reduceChoiceQuestionKey(sampleQuestion, { kind: 'paste', text: 'line1\nline2' })
    expect(pasted).toEqual({
      kind: 'update',
      question: { ...sampleQuestion, selected: 1, feedback: 'line1 line2', note: undefined },
    })

    const approveEnter = reduceChoiceQuestionKey(sampleQuestion, { kind: 'enter' })
    expect(approveEnter).toEqual({
      kind: 'answer',
      answer: { kind: 'choice-input', requestId: 'q-1', action: 'approve' },
    })

    const feedbackEnter = reduceChoiceQuestionKey(
      { ...sampleQuestion, selected: 1, feedback: '  try bun  ' },
      { kind: 'enter' },
    )
    expect(feedbackEnter).toEqual({
      kind: 'answer',
      answer: { kind: 'choice-input', requestId: 'q-1', action: 'feedback', text: 'try bun' },
    })

    const emptyFeedbackEnter = reduceChoiceQuestionKey({ ...sampleQuestion, selected: 1 }, { kind: 'enter' })
    expect(emptyFeedbackEnter?.kind).toBe('update')
    if (emptyFeedbackEnter?.kind === 'update') {
      expect(emptyFeedbackEnter.question.note).toBe('请输入调整建议，或按 ↑ 选择同意开始执行')
    }

    const escReset = reduceChoiceQuestionKey(
      { ...sampleQuestion, selected: 1, feedback: 'draft' },
      { kind: 'escape' },
    )
    expect(escReset).toEqual({
      kind: 'update',
      question: { ...sampleQuestion, selected: 0, feedback: '', note: undefined },
    })
  })

  test('reduceFilterablePickerKey handles cursor movement and grapheme edits accurately', () => {
    expect(reduceFilterablePickerKey('a😀b', 3, { kind: 'left' })).toEqual({ kind: 'move', caret: 1 })
    expect(reduceFilterablePickerKey('a😀b', 3, { kind: 'backspace' })).toEqual({
      kind: 'edit',
      query: 'ab',
      caret: 1,
    })
    expect(reduceFilterablePickerKey('ab', 1, { kind: 'char', char: 'x' })).toEqual({
      kind: 'edit',
      query: 'axb',
      caret: 2,
    })
    expect(reduceFilterablePickerKey('ab', 0, { kind: 'delete' })).toEqual({
      kind: 'edit',
      query: 'b',
      caret: 0,
    })
    expect(reduceFilterablePickerKey('ab', 2, { kind: 'enter' })).toBeNull()
  })

  test('isReaderPassthroughKey restricts inline transcript reader keys to navigation/exit', () => {
    expect(isReaderPassthroughKey({ kind: 'escape' })).toBe(true)
    expect(isReaderPassthroughKey({ kind: 'left' })).toBe(true)
    expect(isReaderPassthroughKey({ kind: 'ctrl+o' })).toBe(true)
    expect(isReaderPassthroughKey({ kind: 'tab' })).toBe(true)
    expect(isReaderPassthroughKey({ kind: 'char', char: 'a' })).toBe(false)
    expect(isReaderPassthroughKey({ kind: 'enter' })).toBe(false)
  })
})

describe('controllers/overlay-controller modal lifecycle & layer stack', () => {
  function setup() {
    let view: ShellView = createView()
    const sent: Command[] = []
    const answers: QuestionAnswer[] = []
    let editingPending = false

    const setView = (next: ShellView) => {
      view = next
    }
    const commit = (next: ShellView) => {
      overlay.syncOnCommit(next)
      view = next
    }

    const prompt = createPrompt({
      present: (state) => commit(state === null ? { ...view, dock: { kind: 'input' } } : { ...view, dock: { kind: 'prompt', prompt: state } }),
      send: (cmd) => sent.push(cmd),
      popLayer: () => overlay.popLayer(),
      onSubmit: () => false,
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
      present: (picker) => commit(picker === null ? { ...view, dock: { kind: 'input' } } : openPicker(view, picker)),
      receipt: () => {},
      send: (cmd) => sent.push(cmd),
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      get prompt() {
        return prompt
      },
      chooseInWindow: () => false,
    })

    const directory = createSessionPicker({
      get view() {
        return { catalog: view.catalog, runs: view.runs, sessionId: view.sessionId, collaboration: view.collaboration }
      },
      get picker() {
        return null
      },
      present: (picker) => commit(openPicker(view, picker)),
      notify: () => {},
      send: (cmd) => sent.push(cmd),
    })

    const memory = createMemoryPicker({
      get picker() {
        return null
      },
      get session() {
        return view.sessionId
      },
      get archived() {
        return view.archived
      },
      get title() {
        return 'Session'
      },
      present: (picker) => commit(openPicker(view, picker)),
      push: () => overlay.enterLayer(),
      back: () => overlay.popLayer(),
      correct: () => {},
      send: (cmd) => sent.push(cmd),
    })

    const configCtl = createConfigController({
      isConnected: () => true,
      getView: () => view,
      commit,
      send: (cmd) => sent.push(cmd),
      updatePreferences: () => {},
      showToast: () => {},
      enterLayer: () => overlay.enterLayer(),
      setWaiting: (next) => overlay.setWaiting(next),
      setMcpServer: (server) => overlay.setMcpServer(server),
      cancelModelsOpen: () => models.cancelOpen(),
      openModelSettings: () => {},
      paths: { workspaceRoots: ['/repo'] },
      evidenceLines: () => [],
    })

    const clusterCtl = createClusterController({
      cluster: undefined,
      getView: () => view,
      commit,
      showToast: () => {},
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      openPrompt: (ask) => prompt.open(ask),
      closePrompt: () => prompt.clear(),
    })

    const targetCtl = createTargetController({
      target: undefined,
      cluster: undefined,
      getView: () => view,
      commit,
      showToast: () => {},
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      collapseToInput: () => overlay.collapseToInput(),
      openPrompt: (ask) => prompt.open(ask),
      closePrompt: () => prompt.close(),
      onSwitched: () => {},
    })

    const workPanel = createWorkPanelController({
      isConnected: () => true,
      getView: () => view,
      commit,
      send: (cmd) => sent.push(cmd),
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      setTurn: () => {},
      setWaiting: () => {},
      cancelModelsOpen: () => {},
      setCollaborationQuery: () => {},
      targetCollaborationModel: () => {},
      showToast: () => {},
      isDisposed: () => false,
      getReadingTop: () => 0,
    })

    const pathsSkills = createPathsSkillsController({
      getView: () => view,
      commit,
      send: (cmd) => sent.push(cmd),
      withCompletion: (next) => next,
      caretAt: () => view.caret,
      editAt: () => {},
      imageNumberOf: () => 1,
    })

    const sessionActions = createSessionActionsController({
      isConnected: () => true,
      getView: () => view,
      commit,
      send: (cmd) => sent.push(cmd),
      showToast: () => {},
      noteResult: (from) => from,
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      getReadingTop: () => 0,
      openPrompt: (ask) => prompt.open(ask),
      clearPrompt: () => prompt.clear(),
      directoryQuery: () => {},
      directoryArchived: () => false,
      directoryRestored: () => {},
      directoryRefresh: () => {},
      cancelModelsOpen: () => {},
      setWaitingSession: () => {},
      openRecords: () => {},
      openSession: () => {},
      isLastSubmitLocal: () => false,
      lastSubmitRef: () => null,
      settleDraft: () => {},
    })

    const overlayPickers = createOverlayPickers({
      isDisposed: () => false,
      isReady: () => true,
      getView: () => view,
      commit,
      send: (cmd) => sent.push(cmd),
      showToast: () => {},
      enterLayer: () => overlay.enterLayer(),
      popLayer: () => overlay.popLayer(),
      getMcpServer: () => overlay.getMcpServer(),
      setTurnOpen: () => {},
      taskAction: () => NONE,
      submitDraft: () => NONE,
      beginEditingPending: () => {},
      nameOfSession: () => 'session',
      getModels: () => models,
      getPrompt: () => prompt,
      getDirectory: () => directory,
      getMemory: () => memory,
      getConfigCtl: () => configCtl,
      getClusterCtl: () => clusterCtl,
      getTargetCtl: () => targetCtl,
      getWorkPanel: () => workPanel,
      getPathsSkills: () => pathsSkills,
      getScheduleCtl: () => ({} as never),
      getSessionActions: () => sessionActions,
    })

    const overlay = createOverlayController({
      isConnected: () => true,
      getView: () => view,
      setView,
      commit,
      send: (cmd) => sent.push(cmd),
      showToast: () => {},
      activeWorkspaceRoots: () => ['/repo'],
      questionFeed: { subscribe: () => {}, answer: (a) => answers.push(a) },
      reconnect: () => NONE,
      workExecuting: () => false,
      taskAction: () => NONE,
      closeTaskMenu: () => {},
      hasEditingPending: () => editingPending,
      getModels: () => models,
      getPrompt: () => prompt,
      getDirectory: () => directory,
      getMemory: () => memory,
      getConfigCtl: () => configCtl,
      getClusterCtl: () => clusterCtl,
      getTargetCtl: () => targetCtl,
      getWorkPanel: () => workPanel,
      getPathsSkills: () => pathsSkills,
      getScheduleCtl: () => ({} as never),
      getSessionActions: () => sessionActions,
      getOverlayPickers: () => overlayPickers,
      getOpenTaskMenu: () => {},
      editAt: () => {},
    })

    return {
      overlay,
      getView: () => view,
      setView,
      commit,
      sent,
      answers,
      setEditingPending: (next: boolean) => {
        editingPending = next
      },
    }
  }

  test('resolveConfigPending waits for all three catalog readings before opening /config picker', () => {
    const { overlay, getView, commit } = setup()
    commit({ ...getView(), loading: { command: '/config', label: 'Loading settings…' } })
    overlay.setWaiting('config')
    overlay.setConfigPending(new Set<KernelEvent['kind']>(['model.catalog', 'mcp.catalog', 'web.state']))

    overlay.resolveConfigPending('model.catalog')
    expect(getView().dock.kind).toBe('input')
    overlay.resolveConfigPending('mcp.catalog')
    expect(getView().dock.kind).toBe('input')
    overlay.resolveConfigPending('web.state')
    const dock = getView().dock
    expect(dock.kind).toBe('picker')
    if (dock.kind === 'picker') {
      expect(dock.picker.source).toBe('config')
    }
    expect(overlay.getWaiting()).toBeNull()
  })

  test('layer stack pushes picker layers, pops cleanly back to previous layer, and preserves stack while editingPending', () => {
    const { overlay, getView, commit, setEditingPending } = setup()
    commit({ ...getView(), draft: 'keep me', caret: 4 })
    commit(openPicker(getView(), { source: 'config', rows: [{ label: 'A', meta: '', value: 'a', current: false }], selected: 0 }))
    overlay.enterLayer()
    commit(openPicker(getView(), { source: 'statusline', rows: [{ label: 'B', meta: '', value: 'b', current: false }], selected: 0 }))

    overlay.popLayer()
    const afterFirstPop = getView().dock
    expect(afterFirstPop.kind).toBe('picker')
    if (afterFirstPop.kind === 'picker') expect(afterFirstPop.picker.source).toBe('config')

    setEditingPending(true)
    overlay.enterLayer()
    commit({ ...getView(), dock: { kind: 'input' }, draft: 'editing pending', caret: 3 })
    setEditingPending(false)
    overlay.popLayer()
    const afterSecondPop = getView().dock
    expect(afterSecondPop.kind).toBe('picker')
    if (afterSecondPop.kind === 'picker') expect(afterSecondPop.picker.source).toBe('config')

    overlay.popLayer()
    expect(getView().dock.kind).toBe('input')
    expect(getView().draft).toBe('keep me')
    expect(getView().caret).toBe(4)
  })

  test('handleQuestionEvent filters mismatched session secret-auth requests and clears settled requests', () => {
    const { overlay, getView, setView } = setup()
    setView({ ...getView(), sessionId: 's-active' })

    overlay.handleQuestionEvent({
      kind: 'request',
      question: { kind: 'secret-auth', requestId: 'q-other', command: 'sudo ls', session: 's-other' } as never,
    })
    expect(getView().question).toBeNull()

    overlay.handleQuestionEvent({
      kind: 'request',
      question: { kind: 'secret-auth', requestId: 'q-here', command: 'sudo ls', session: 's-active' } as never,
    })
    expect(getView().question?.requestId).toBe('q-here')

    overlay.handleQuestionEvent({ kind: 'settled', requestId: 'q-here' })
    expect(getView().question).toBeNull()
  })
})
