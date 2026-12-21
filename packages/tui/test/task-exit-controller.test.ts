import { describe, expect, test } from 'bun:test'
import type { SessionId, StopScope } from '@magic/protocol'
import { createTaskExitController } from '../src/controllers/task-exit-controller.ts'
import { createVoiceController } from '../src/controllers/voice-controller.ts'
import { createView, openPicker, type ShellView } from '../src/view.ts'

describe('controllers/task-exit-controller', () => {
  function setup(options: { readonly withStop?: boolean } = {}) {
    let view: ShellView = createView()
    const stops: { session: SessionId; scope: StopScope }[] = []
    const toasts: string[] = []
    let layers = 0

    const controller = createTaskExitController({
      magicBase: '/Users/dev/.magic/state',
      workspaceRoots: ['/Users/dev/work app'],
      stop: options.withStop === false ? undefined : (session, scope) => stops.push({ session, scope }),
      getView: () => view,
      commit: (next) => {
        view = next
      },
      showToast: (message) => toasts.push(message),
      enterLayer: () => {
        layers += 1
      },
      popLayer: () => {
        layers = Math.max(0, layers - 1)
        if (view.dock.kind === 'picker') view = { ...view, dock: { kind: 'input' } }
      },
      nameOfSession: (session) => `Title:${session}`,
    })

    return {
      controller,
      getView: () => view,
      setView: (next: ShellView) => {
        view = next
      },
      stops,
      toasts,
      getLayers: () => layers,
    }
  }

  test('exitOrInterrupt arms idle exit, triggers EXIT on second press, and safely closes task menu on repeat Ctrl+C', () => {
    const { controller, getView, setView } = setup()

    expect(controller.exitOrInterrupt()).toEqual({ exit: false })
    expect(getView().exitArmed).toBe(true)
    expect(controller.exitOrInterrupt()).toEqual({ exit: true })

    setView({
      ...getView(),
      sessionId: 's1',
      status: { ...getView().status, state: 'working' },
    })
    expect(controller.exitOrInterrupt()).toEqual({ exit: false })
    const taskDock = getView().dock
    expect(taskDock.kind).toBe('picker')
    if (taskDock.kind === 'picker') expect(taskDock.picker.source).toBe('task')

    // Pressing Ctrl+C inside task menu closes it without side effects
    expect(controller.exitOrInterrupt()).toEqual({ exit: false })
    expect(getView().dock.kind).toBe('input')
  })

  test('stop-exit defers until sessionId arrives and sets leaving only when matching stopped done arrives', () => {
    const { controller, getView, setView, stops } = setup()
    setView({
      ...getView(),
      sessionId: null,
      status: { ...getView().status, state: 'working' },
    })
    controller.openTaskMenu()
    controller.taskAction('stop-exit')
    expect(stops).toEqual([])

    setView({ ...getView(), sessionId: 's-new' })
    controller.onSessionState(false)
    expect(stops).toEqual([{ session: 's-new', scope: 'collaboration' }])

    // Non-matching scope or phase must not exit
    controller.onStoppedReport({ session: 's-new', scope: 'run', phase: 'done' })
    expect(getView().leaving).toBe(false)

    controller.onStoppedReport({ session: 's-new', scope: 'collaboration', phase: 'done' })
    expect(getView().leaving).toBe(true)
  })

  test('clears stale exitWait on unconfirmed stop report and on taskAction(stop)', () => {
    const { controller, getView, setView, stops } = setup()
    setView({
      ...getView(),
      sessionId: 's-1',
      status: { ...getView().status, state: 'working' },
    })

    // 1) stop-exit followed by unconfirmed clears exitWait so later done does not quit
    controller.openTaskMenu()
    controller.taskAction('stop-exit')
    controller.onStoppedReport({ session: 's-1', scope: 'collaboration', phase: 'unconfirmed' })
    expect(getView().leaving).toBe(false)
    controller.onStoppedReport({ session: 's-1', scope: 'collaboration', phase: 'done' })
    expect(getView().leaving).toBe(false)

    // 2) stop-exit followed by stop (stay in Magic) clears exitWait so later done does not quit
    controller.openTaskMenu()
    controller.taskAction('stop-exit')
    controller.openTaskMenu()
    controller.taskAction('stop')
    expect(stops.length).toBe(3)
    controller.onStoppedReport({ session: 's-1', scope: 'collaboration', phase: 'done' })
    expect(getView().leaving).toBe(false)
  })

  test('exitNote formats local and remote POSIX-quoted resume commands cleanly', () => {
    const { controller, getView, setView } = setup()
    expect(controller.exitNote()).toBeNull()

    setView({ ...getView(), sessionId: 's-local' })
    expect(controller.exitNote()).toContain("cd -- '/Users/dev/work app' && MAGIC_HOME='/Users/dev/.magic' magic resume 's-local'")

    setView({
      ...getView(),
      sessionId: 's-remote',
      targetContext: {
        origin: {
          nodeId: 'node-b',
          nodeName: 'mini',
          dataLocation: '/Users/mini/.magic',
          serviceInstance: 'inst-b',
          isRemote: true,
        },
        workspace: ['/remote/repo'],
        projectRules: [],
      },
    })
    const remoteNote = controller.exitNote()
    expect(remoteNote).toContain("MAGIC_HOME='/Users/dev/.magic' magic --node 'node-b' resume 's-remote'")
    expect(remoteNote).not.toContain('cd --')
  })

  test('openPicker + workExecuting handles background runs and target offline safely', () => {
    const { controller, getView, setView } = setup()
    const pickerView = openPicker(getView(), { source: 'status', rows: [], selected: 0 })
    setView({
      ...pickerView,
      sessionId: 's1',
      runs: [{ session: 's1', state: 'idle', startedAt: 1, background: 2 } as never],
    })
    expect(controller.workExecuting()).toBe(true)
  })
})

describe('controllers/voice-controller', () => {
  test('ignores late onFinal callbacks after Escape cancellation', () => {
    let view = createView({ draft: 'hello ' } as never)
    view = { ...view, draft: 'hello ', caret: 6 }
    let captureHandlers:
      | { readonly onFinal: (text: string) => void; readonly onError: (code: string, message?: string) => void }
      | undefined
    let cancelled = 0

    const voice = createVoiceController({
      voice: {
        start: (handlers) => {
          captureHandlers = handlers
          return {
            stop: () => {},
            cancel: () => {
              cancelled += 1
            },
          }
        },
        listen: () => () => {},
      },
      getView: () => view,
      commit: (next) => {
        view = next
      },
      noteResult: (from, text) => ({ ...from, flash: text }),
    })

    voice.toggleVoice()
    expect(view.voice?.state).toBe('recording')
    expect(voice.cancelIfRecording()).toBe(true)
    expect(cancelled).toBe(1)
    expect(view.voice).toBeNull()

    // Late callback from cancelled recording must be discarded
    captureHandlers?.onFinal('ghost text')
    expect(view.draft).toBe('hello ')
  })
})
