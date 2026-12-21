import { describe, expect, test } from 'bun:test'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import { AppView, dockHeightOf } from '../src/components/app.ts'
import { createShell, type QuestionFeed } from '../src/shell.ts'
import { composerSliceEqual, selectComposerSlice } from '../src/store/composerSlice.ts'
import { conversationSliceEqual, selectConversationSlice } from '../src/store/conversationSlice.ts'
import { routeGlobalShortcut, routeOverlayKey } from '../src/store/keymap.ts'
import {
  clearOverlayStack,
  isLightOverlay,
  overlaySliceEqual,
  peekOverlay,
  popOverlay,
  pushOverlay,
  resolveActiveOverlay,
  selectOverlaySlice,
} from '../src/store/overlaySlice.ts'
import { createShellStore } from '../src/store/shellStore.ts'
import { selectStatusSlice, statusSliceEqual } from '../src/store/statusSlice.ts'
import { createToastController } from '../src/store/toastSlice.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { OverlayHost } from '../src/ui/overlays/OverlayHost.tsx'
import { createView, openPicker, openPrompt, type ShellView } from '../src/view.ts'
import { withFakeTimers } from './timers.ts'
import { event } from './events.ts'
import { createSpyTransport } from './fakes.ts'
import { plain } from './screen.ts'

const THEME = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

function renderOverlay(view: ShellView, columns = 84, rows = 28): string {
  return plain(
    renderToString(
      h(
        ThemeProvider,
        { theme: THEME, children: undefined },
        h(OverlayHost, {
          view,
          columns,
          rows,
          maxDraftLines: 8,
          motionNow: 0,
        }),
      ),
      { columns },
    ),
  )
}

function renderApp(view: ShellView, columns = 84, rows = 28): string {
  return plain(renderToString(h(AppView, { view, columns, rows }), { columns }))
}

function assertNoBordersOrIdeographicPadding(text: string): void {
  expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼│┃]/u)
  expect(text).not.toMatch(/\+---|\|--/)
  expect(text).not.toContain('\u3000')
}

describe('T3 · store slices & keymap', () => {
  test('slice selectors & equality comparators detect focused view updates cleanly', () => {
    const base = createView()
    const edited = { ...base, draft: 'hello', caret: 5 }

    expect(conversationSliceEqual(selectConversationSlice(base), selectConversationSlice(edited))).toBe(true)
    expect(statusSliceEqual(selectStatusSlice(base), selectStatusSlice(edited))).toBe(true)
    expect(overlaySliceEqual(selectOverlaySlice(base), selectOverlaySlice(edited))).toBe(true)
    expect(composerSliceEqual(selectComposerSlice(base), selectComposerSlice(edited))).toBe(false)

    const withLoading = { ...base, loading: { command: '/model', label: 'Loading model tiers…' } }
    expect(overlaySliceEqual(selectOverlaySlice(base), selectOverlaySlice(withLoading))).toBe(false)
    expect(resolveActiveOverlay(withLoading)?.kind).toBe('loading')
    expect(isLightOverlay(resolveActiveOverlay(withLoading))).toBe(true)
  })

  test('overlay stack helpers push, peek, pop, and clear immutably', () => {
    const s1 = pushOverlay([], 'config')
    const s2 = pushOverlay(s1, 'model')
    expect(peekOverlay(s2)).toBe('model')
    const popped = popOverlay(s2)
    expect(popped.frame).toBe('model')
    expect(peekOverlay(popped.rest)).toBe('config')
    expect(clearOverlayStack()).toEqual([])
  })

  test('toastSlice auto-dismisses transient notifications', async () => {
    await withFakeTimers(async (clock) => {
      let seen: string | null = 'initial'
      const ctrl = createToastController({
        durationMs: 25,
        onChange: (toast) => {
          seen = toast?.message ?? null
        },
      })
      ctrl.show({ message: 'Switched model tier', tone: 'ok' })
      expect(seen).toBe('Switched model tier')
      await clock.advance(45)
      expect(seen).toBeNull()
      ctrl.dispose()
    })
  })

  test('keymap routes secret-auth exclusively, task quick pick 1-3, model manage shortcut, and global keys', () => {
    const base = createView()
    const secretOverlay = resolveActiveOverlay({
      ...base,
      question: { kind: 'secret-auth', requestId: 'q1', command: 'sudo id', masked: 2 },
    })
    expect(routeOverlayKey({ kind: 'char', char: 'x' }, secretOverlay)).toEqual({ type: 'secret.char', char: 'x' })
    expect(routeOverlayKey({ kind: 'ctrl+o' }, secretOverlay)).toEqual({ type: 'noop' })
    expect(routeOverlayKey({ kind: 'escape' }, secretOverlay)).toEqual({ type: 'secret.cancel' })

    const busySecretOverlay = resolveActiveOverlay({
      ...base,
      question: { kind: 'secret-auth', requestId: 'q1', command: 'sudo id', masked: 0, busy: true },
    })
    expect(routeOverlayKey({ kind: 'escape' }, busySecretOverlay)).toEqual({ type: 'secret.cancel' })
    expect(routeOverlayKey({ kind: 'ctrl+c' }, busySecretOverlay)).toEqual({ type: 'secret.cancel' })
    expect(routeOverlayKey({ kind: 'char', char: 'x' }, busySecretOverlay)).toEqual({ type: 'noop' })
    expect(routeOverlayKey({ kind: 'backspace' }, busySecretOverlay)).toEqual({ type: 'noop' })
    expect(routeOverlayKey({ kind: 'enter' }, busySecretOverlay)).toEqual({ type: 'noop' })

    const modelOverlay = resolveActiveOverlay(
      openPicker(base, {
        source: 'model-choice',
        selected: 0,
        rows: [{ label: 'Cantrip', meta: 'minimax MiniMax-M3', value: 'cantrip', current: true }],
      }),
    )
    expect(routeOverlayKey({ kind: 'char', char: 'm' }, modelOverlay)).toEqual({ type: 'model.manage' })
    expect(routeOverlayKey({ kind: 'left' }, modelOverlay)).toEqual({ type: 'overlay.pop' })

    const taskOverlay = resolveActiveOverlay(
      openPicker(base, {
        source: 'task',
        title: 'Interrupt',
        selected: 0,
        rows: [
          { label: 'Stop', meta: '', value: 'stop', current: false },
          { label: 'Background', meta: '', value: 'background', current: false },
          { label: 'Quit', meta: '', value: 'stop-exit', current: false },
        ],
      }),
    )
    expect(routeOverlayKey({ kind: 'char', char: '2' }, taskOverlay)).toEqual({ type: 'task.quickPick', index: 1 })
    expect(routeOverlayKey({ kind: 'ctrl+c' }, taskOverlay)).toEqual({ type: 'task.close' })

    expect(routeGlobalShortcut({ kind: 'ctrl+o' }, true)).toEqual({ type: 'open.transcript' })
    expect(routeGlobalShortcut({ kind: 'alt+enter' }, true)).toBeNull()
    expect(routeGlobalShortcut({ kind: 'alt+enter' }, false)).toEqual({ type: 'submit.alternate' })
  })

  test('createShellStore wraps live Shell subscriptions', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    const store = createShellStore(shell)
    let ticks = 0
    const unsub = store.subscribe(() => { ticks += 1 })
    shell.key({ kind: 'char', char: 'a' })
    expect(store.select(selectComposerSlice).draft).toBe('a')
    expect(ticks).toBeGreaterThanOrEqual(1)
    unsub()
  })
})

describe('T3 · OverlayHost & 7 light-tier quick-pick overlays', () => {
  test('async commands show immediate in-place Loading spinner and Esc cancels cleanly (I8)', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    for (const c of '/model ') shell.key({ kind: 'char', char: c })
    shell.key({ kind: 'enter' })

    const loadingView = shell.getView()
    expect(loadingView.loading?.command).toBe('/model')
    expect(loadingView.dock.kind).toBe('input')

    const frame = renderApp(loadingView)
    assertNoBordersOrIdeographicPadding(frame)
    expect(frame).toContain('/model')
    expect(frame).toContain('Loading model tiers…')
    expect(frame).toContain('Esc cancel')

    // Cancelling via Esc clears loading placeholder immediately without polluting settled rows
    shell.key({ kind: 'escape' })
    expect(shell.getView().loading).toBeNull()
    expect(renderApp(shell.getView())).toContain('Type a message or / for commands…')
  })

  test('ModelQuickPick renders active badge, `·`-free meta, and `m` shortcut opens manage flow', () => {
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    for (const c of '/model') shell.key({ kind: 'char', char: c })
    shell.key({ kind: 'enter' })
    spy.emit(
      event('model.catalog', {
        entries: [{ provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'test', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } } }],
        configuredModels: {
          cantrip: { provider: 'minimax', model: 'MiniMax-M3' },
          spell: { provider: 'minimax', model: 'MiniMax-M2' },
        },
        current: {
          protocol: 'chat-completions',
          endpoint: 'https://fixture.invalid/v1',
          choice: 'cantrip',
          provider: 'minimax',
          model: 'MiniMax-M3',
        },
      }),
    )

    const view = shell.getView()
    expect(view.loading).toBeNull()
    const rendered = renderOverlay(view)
    assertNoBordersOrIdeographicPadding(rendered)
    expect(rendered).toContain('Switch Model Tier')
    expect(rendered).toContain('Cantrip')
    expect(rendered).toContain('active')
    expect(rendered).toContain('m manage')
    expect(rendered).not.toContain('·')

    const fullScreen = renderApp(view, 100, 30)
    const rules = fullScreen.split('\n').filter((line) => /^─{20,}$/.test(line.trim()))
    expect(rules).toHaveLength(2)

    // Pressing `m` enters manage loading flow immediately
    shell.key({ kind: 'char', char: 'm' })
    expect(shell.getView().loading?.command).toBe('/model')
    expect(spy.commands.some((cmd) => cmd.type === 'provider.list' || cmd.type === 'model.list')).toBe(true)
  })

  test('EffortQuickPick, SkillsQuickPick, InputPurposePick render cleanly with matching dockHeightOf', () => {
    const base = createView()

    const effortView = openPicker(base, {
      source: 'model-reasoning',
      rows: [
        { label: 'default', meta: 'model decides', value: 'default', current: true },
        { label: 'high', meta: 'deep reasoning', value: 'high', current: false },
      ],
      selected: 0,
    })
    const effortRendered = renderOverlay(effortView)
    assertNoBordersOrIdeographicPadding(effortRendered)
    expect(effortRendered).toContain('Reasoning Effort')
    expect(effortRendered).toContain('active')
    expect(dockHeightOf(effortView, 84, 28)).toBe(effortRendered.split('\n').length)

    const skillsView = openPicker(base, {
      source: 'skills',
      filter: 'ui',
      rows: [{ label: '/ui-review', meta: 'Audit layout contrast', value: '/ws/ui', current: false }],
      selected: 0,
    })
    const skillsRendered = renderOverlay(skillsView)
    assertNoBordersOrIdeographicPadding(skillsRendered)
    expect(skillsRendered).toContain('Skills')
    expect(skillsRendered).toContain('filter:')
    expect(skillsRendered).toContain('1/1')
    expect(dockHeightOf(skillsView, 84, 28)).toBe(skillsRendered.split('\n').length)

    const purposeView = openPicker(base, {
      source: 'input-purpose',
      rows: [
        { label: 'Current supplement', meta: 'Join running task', value: 'current', current: true },
        { label: 'Next turn', meta: 'Queue for next turn', value: 'next', current: false },
      ],
      selected: 0,
    })
    const purposeRendered = renderOverlay(purposeView)
    assertNoBordersOrIdeographicPadding(purposeRendered)
    expect(purposeRendered).toContain('Input Delivery')
    expect(purposeRendered).toContain('selected')
    expect(dockHeightOf(purposeView, 84, 28)).toBe(purposeRendered.split('\n').length)
  })

  test('TaskInterruptPick supports quick 1-3 selection without side effects on Ctrl+C cancel', () => {
    const spy = createSpyTransport()
    const stops: { session: string; scope: string }[] = []
    const shell = createShell(spy.transport, {
      magicBase: '/test/.magic',
      stop: (session, scope) => stops.push({ session, scope }),
    })
    spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: 'Work' }] }))
    spy.emit(event('turn.start', {}))
    spy.emit(event('tool.call', { name: 'exec', args: { command: 'bun test' } }, { id: 1 }))

    shell.key({ kind: 'ctrl+c' })
    const rendered = renderOverlay(shell.getView())
    assertNoBordersOrIdeographicPadding(rendered)
    expect(rendered).toContain('1. 停止当前工作')
    expect(rendered).toContain('2. 转到后台')
    expect(rendered).toContain('3. 停止并退出')
    expect(rendered).toContain('1-3 quick pick')

    // Quick pick `1` triggers stop action directly
    shell.key({ kind: 'char', char: '1' })
    expect(stops).toEqual([{ session: 's1', scope: 'collaboration' }])
    expect(shell.getView().dock.kind).toBe('input')
  })

  test('PromptOverlay renders without ideographic spaces and SecretAuthOverlay never leaks raw secrets (I7)', () => {
    const base = createView()
    const promptView = openPrompt(base, {
      label: 'Rename session',
      display: 'feat-tui',
      caret: 8,
      placeholder: 'Enter new title',
      note: 'Empty keeps current title',
    })
    const promptRendered = renderOverlay(promptView)
    assertNoBordersOrIdeographicPadding(promptRendered)
    expect(promptRendered).toContain('Rename session')
    expect(promptRendered).toContain('feat-tui')
    expect(promptRendered).toContain('Enter confirm')

    // End-to-end SecretAuthOverlay isolation test
    const spy = createSpyTransport()
    const listeners = new Set<(e: { readonly kind: 'request'; readonly question: import('@magic/protocol').QuestionRequest } | { readonly kind: 'settled'; readonly requestId: string }) => void>()
    const answers: import('@magic/protocol').QuestionAnswer[] = []
    const question: QuestionFeed = {
      subscribe: (l) => { listeners.add(l) },
      answer: (a) => { answers.push(a) },
    }
    const shell = createShell(spy.transport, { magicBase: '/test/.magic', question })
    for (const l of listeners) l({ kind: 'request', question: { kind: 'secret-auth', requestId: 'q-sec', command: 'sudo whoami' } })
    for (const ch of 'topsecret99') shell.key({ kind: 'char', char: ch })

    const snap = shell.getView()
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('topsecret99')
    const screen = renderApp(snap)
    assertNoBordersOrIdeographicPadding(screen)
    expect(screen).toContain('Password •••••••••••')
    expect(screen).not.toContain('topsecret99')

    shell.key({ kind: 'enter' })
    expect(answers).toEqual([{ kind: 'secret-auth', requestId: 'q-sec', secret: 'topsecret99' }])
    expect(JSON.stringify(shell.getView())).not.toContain('topsecret99')
  })
})
