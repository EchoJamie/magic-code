import { afterEach, describe, expect, test } from 'bun:test'
import { createElement as h } from 'react'
import { render } from 'ink-testing-library'
import { renderToString } from 'ink'
import type { BackgroundView, BoardMessage, BoardTask, CollaborationMemberView, CollaborationView } from '@magic/protocol'
import { createShell, type Shell } from '../src/shell.ts'
import { AppView, dockHeightOf } from '../src/components/app.ts'
import { displayWidth } from '../src/components/lines.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import {
  buildBoardMessages,
  buildCollabModel,
  buildPsTabs,
  cleanSingleLine,
  groupTasksByStage,
  isWorkerStoppable,
  linkedTasksOf,
  parseBoardMessage,
  tokenizeBoardInline,
} from '../src/boards/conversation/work-graph-model.ts'
import { PsOverlay, psOverlayHeight } from '../src/ui/overlays/panels/ps/PsOverlay.tsx'
import { backgroundDetailLayoutOf, boardPreviewWindowOf } from '../src/ui/overlays/panels/ps/psLayout.ts'
import { logLines } from '../src/components/log.ts'
import { createOverlayController } from '../src/controllers/overlay-controller.ts'
import { createWorkPanelController } from '../src/controllers/work-panel-controller.ts'
import { createView, type ShellView } from '../src/view.ts'
import { createSpyTransport } from './fakes.ts'
import { event } from './events.ts'
import { plain } from './screen.ts'

const shells: Shell[] = []
afterEach(() => {
  for (const s of shells.splice(0)) s.dispose()
})

function makeWorker(
  name: string,
  sessionId: string,
  overrides: Partial<CollaborationMemberView['member']> = {},
  merged: CollaborationMemberView['merged'] = { state: 'running', action: `working on ${name}` },
  usage?: CollaborationMemberView['usage'],
): CollaborationMemberView {
  return {
    member: {
      collabId: 'collab-1',
      name,
      sessionId,
      role: 'coder',
      state: merged.state === 'running' ? 'working' : 'waiting',
      workspaceMode: 'worktree',
      worktreePath: `/tmp/wt-${name}`,
      model: {
        protocol: 'chat-completions',
        endpoint: 'https://fixture.invalid/v1',
        choice: 'cantrip',
        provider: 'local',
        model: 'mini',
      },
      readonly: false,
      readSeq: 12,
      lastPostSeq: 12,
      updatedAt: 1000,
      ...overrides,
    },
    ...(usage !== undefined ? { usage } : {}),
    merged,
  }
}

function makeScenarioA(): {
  collaboration: CollaborationView
  background: BackgroundView
} {
  const tasks: readonly BoardTask[] = [
    { id: 't-suggest', collabId: 'collab-1', title: '隐藏首页建议卡（基于新 develop 重做 CSS + 测试）', dependsOn: [], owner: 'suggest-css', status: 'in_progress', updatedAt: 1000 },
    { id: 't-layout', collabId: 'collab-1', title: '首页标题按背景图 safe area 排版（基于新 develop 重做 CSS）', dependsOn: [], owner: 'layout-css', status: 'in_progress', updatedAt: 1000 },
    { id: 't-overlay', collabId: 'collab-1', title: '去掉 Dream Skin 品牌叠加层（重做 renderer/CSS/schema）', dependsOn: [], owner: 'overlay-clean', status: 'in_progress', updatedAt: 1000 },
  ]
  const members: readonly CollaborationMemberView[] = [
    {
      member: {
        collabId: 'collab-1',
        name: 'coordinator',
        sessionId: 'origin',
        state: 'waiting',
        workspaceMode: 'inherit',
        readonly: false,
        readSeq: 12,
        lastPostSeq: 10,
        updatedAt: 1000,
      },
      merged: { state: 'idle' },
    },
    makeWorker('suggest-css', 's-suggest', { taskId: 't-suggest' }, { state: 'running', action: '调整首页卡片样式并补测试' }, { calls: 4, reportedCalls: 4, inputTokens: 8200, outputTokens: 3000, totalTokens: 11200 }),
    makeWorker('layout-css', 's-layout', { taskId: 't-layout' }, { state: 'running', action: '检查标题安全区 CSS' }, { calls: 3, reportedCalls: 3, inputTokens: 4500, outputTokens: 2000, totalTokens: 6500 }),
    makeWorker('overlay-clean', 's-overlay', { taskId: 't-overlay', state: 'waiting' }, { state: 'waiting', reason: '等待协调者验收' }, { calls: 2, reportedCalls: 2, inputTokens: 4000, outputTokens: 2400, totalTokens: 6400 }),
  ]
  const messages: readonly BoardMessage[] = Array.from({ length: 12 }, (_, idx) => {
    const seq = idx + 1
    if (seq === 12) {
      return {
        collabId: 'collab-1',
        seq,
        sender: 'overlay-clean',
        content: '@coordinator [done] ## 任务 t-overlay 完成\n- 已按 #10 裁定回退 **validator**\n- 保持存量官方主题包向后兼容\n```\nbun test packages/tui\n```\n详细结果请 @coordinator 验收。',
        mentions: ['coordinator'],
        createdAt: 10_000 + seq * 1000,
      }
    }
    if (seq === 11) {
      return {
        collabId: 'collab-1',
        seq,
        sender: 'layout-css',
        content: '@coordinator [checkpoint] 回应 #9 第 1 点：CSS 改动区间不重叠',
        mentions: ['coordinator'],
        createdAt: 10_000 + seq * 1000,
      }
    }
    if (seq === 10) {
      return {
        collabId: 'collab-1',
        seq,
        sender: 'coordinator',
        content: '@overlay-clean 收到 #9，不阻塞。请保留旧字段兼容。',
        mentions: ['overlay-clean'],
        createdAt: 10_000 + seq * 1000,
      }
    }
    return {
      collabId: 'collab-1',
      seq,
      sender: 'coordinator',
      content: `@suggest-css 任务消息 #${seq}`,
      mentions: ['suggest-css'],
      createdAt: 10_000 + seq * 1000,
    }
  })
  return {
    collaboration: {
      originSession: 'origin',
      collabId: 'collab-1',
      members,
      tasks,
      messages,
      usage: { calls: 9, reportedCalls: 9, inputTokens: 16700, outputTokens: 7400, totalTokens: 24100 },
    },
    background: {
      commands: [
        {
          execution: 'exec-1',
          session: 'origin',
          id: 'bg-1',
          command: 'bun test packages/tui --watch',
          member: 'suggest-css',
          state: 'running',
          outputPath: '/tmp/magic/bg-1.log',
        },
        {
          execution: 'exec-1',
          session: 'origin',
          id: 'bg-2',
          command: 'bun run dev:engine --port 4310',
          state: 'running',
          outputPath: '/tmp/magic/bg-2.log',
        },
      ],
      waiting: [],
    },
  }
}

function makeShellRig(opts?: {
  collaboration?: CollaborationView
  background?: BackgroundView
  sessionId?: string
  connected?: boolean
  copied?: string[]
}) {
  const spy = createSpyTransport()
  const copied = opts?.copied ?? []
  const shell = createShell(
    {
      ...spy.transport,
      send(command) {
        spy.transport.send(command)
        if (command.type === 'collaboration.read' && opts?.collaboration) {
          spy.emit(event('collaboration.view', opts.collaboration))
        }
        if (command.type === 'background.list' && opts?.background) {
          spy.emit(event('background.state', opts.background, { session: opts.sessionId ?? 'origin' }))
        }
        if (command.type === 'session.open') {
          spy.emit(event('session.state', {
            active: command.session,
            sessions: [
              { id: 'origin', archived: false, at: 0 },
              { id: 's-suggest', archived: false, at: 0 },
              { id: 's-overlay', archived: false, at: 0 },
              { id: 's-layout', archived: false, at: 0 },
            ],
          }, { session: command.session }))
        }
      },
    },
    {
      magicBase: '/test/.magic',
      copyText: async (text) => { copied.push(text) },
    },
  )
  shells.push(shell)
  const activeSession = opts?.sessionId ?? 'origin'
  spy.emit(event('session.state', {
    active: activeSession,
    sessions: [
      { id: 'origin', archived: false, at: 0 },
      { id: 's-suggest', archived: false, at: 0 },
      { id: 's-overlay', archived: false, at: 0 },
      { id: 's-layout', archived: false, at: 0 },
    ],
  }, { session: activeSession }))
  if (opts?.collaboration) spy.emit(event('collaboration.view', opts.collaboration))
  if (opts?.background) spy.emit(event('background.state', opts.background, { session: activeSession }))

  const renderApp = (columns = 104, rows = 32, mode: 'dark' | 'no-color' = 'dark') =>
    plain(renderToString(h(AppView, { view: shell.getView(), columns, rows, theme: resolveTheme({ mode }) }), { columns }))

  return { spy, shell, copied, view: () => shell.getView(), renderApp }
}

describe('work-graph-model pure ViewModel', () => {
  test('groupTasksByStage handles multi-stage DAG and cycles cleanly; linkedTasksOf finds ancestors & descendants', () => {
    const tasks: readonly BoardTask[] = [
      { id: 'N1', collabId: 'c', title: 'Audit', dependsOn: [], status: 'done', updatedAt: 0 },
      { id: 'N2', collabId: 'c', title: 'Contracts', dependsOn: [], status: 'done', updatedAt: 0 },
      { id: 'N3', collabId: 'c', title: 'Theme', dependsOn: ['N1'], owner: 'coder-1', status: 'in_progress', updatedAt: 0 },
      { id: 'N4', collabId: 'c', title: 'StatusBar', dependsOn: ['N1', 'N2'], owner: 'coder-2', status: 'in_progress', updatedAt: 0 },
      { id: 'N5', collabId: 'c', title: 'Verify', dependsOn: ['N3', 'N4'], status: 'pending', updatedAt: 0 },
    ]
    expect(groupTasksByStage(tasks).map((s) => s.tasks.map((t) => t.id))).toEqual([
      ['N1', 'N2'],
      ['N3', 'N4'],
      ['N5'],
    ])
    const linked = linkedTasksOf(tasks, 'N4')
    expect([...linked.upstream].sort()).toEqual(['N1', 'N2'])
    expect([...linked.downstream]).toEqual(['N5'])

    const cyclic: readonly BoardTask[] = [
      { id: 'A', collabId: 'c', title: 'A', dependsOn: ['B'], status: 'pending', updatedAt: 0 },
      { id: 'B', collabId: 'c', title: 'B', dependsOn: ['A'], status: 'pending', updatedAt: 0 },
    ]
    expect(groupTasksByStage(cyclic).length).toBeGreaterThan(0)
  })

  test('parseBoardMessage extracts intent badges, strips markdown noise, and tokenizes #seq/@mention', () => {
    const done = parseBoardMessage({
      collabId: 'c',
      seq: 12,
      sender: 'overlay-clean',
      content: '@coordinator [done] ## **回退 validator**\n- 参见 #10\n```\nbun test\n```',
      mentions: ['coordinator'],
      createdAt: 1000,
    })
    expect(done.kind).toBe('done')
    expect(done.badge).toBe('完成')
    expect(done.isKey).toBe(true)
    expect(done.summary).toBe('回退 validator')
    expect(done.summary).not.toContain('**')
    expect(done.summary).not.toContain('[done]')
    expect(done.bodyLines.some((l) => l.text.includes('• 参见 #10'))).toBe(true)
    expect(done.bodyLines.some((l) => l.code && l.text.includes('bun test'))).toBe(true)

    const checkpoint = parseBoardMessage({
      collabId: 'c',
      seq: 11,
      sender: 'layout-css',
      content: '@coordinator [checkpoint] CSS 区间不重叠',
      mentions: ['coordinator'],
      createdAt: 1000,
    })
    expect(checkpoint.kind).toBe('checkpoint')
    expect(checkpoint.badge).toBe('进展')
    expect(checkpoint.isKey).toBe(true)

    const blocked = parseBoardMessage({
      collabId: 'c',
      seq: 8,
      sender: 'api',
      content: '[blocked] 缺少凭证',
      mentions: ['coordinator'],
      createdAt: 1000,
    })
    expect(blocked.kind).toBe('blocked')
    expect(blocked.badge).toBe('阻塞')
    expect(blocked.isKey).toBe(true)

    const dispatch = parseBoardMessage({
      collabId: 'c',
      seq: 2,
      sender: 'coordinator',
      content: '@tester 请补单测',
      mentions: ['tester'],
      createdAt: 1000,
    })
    expect(dispatch.kind).toBe('dispatch')
    expect(dispatch.badge).toBe('派发')
    expect(dispatch.isKey).toBe(false)

    expect(tokenizeBoardInline('详见 #10 请 @coder-1 复核')).toEqual([
      { text: '详见 ', kind: 'text' },
      { text: '#10', kind: 'seq' },
      { text: ' 请 ', kind: 'text' },
      { text: '@coder-1', kind: 'mention' },
      { text: ' 复核', kind: 'text' },
    ])
  })

  test('buildCollabModel fuses tasks/workers, derives 待验收 from [done], sorts orphan alerts first, and pins return:origin for worker sessions', () => {
    const { collaboration } = makeScenarioA()
    const main = buildCollabModel(collaboration, 'origin')
    expect(main.multiStage).toBe(false)
    expect(main.pendingReviewCount).toBe(1)
    expect(main.entries.map((e) => e.key)).toEqual(['task:t-suggest', 'task:t-layout', 'task:t-overlay'])
    const overlay = main.entries[2]!
    expect(overlay.kind === 'task' && overlay.visual.label).toBe('待验收')

    const withOrphans: CollaborationView = {
      ...collaboration,
      members: [
        ...collaboration.members,
        makeWorker('ok-idle', 's-idle', { taskId: undefined, state: 'waiting' }, { state: 'waiting' }),
        makeWorker('err-bot', 's-err', { taskId: undefined, state: 'waiting', lastError: '429 rate limit' }, { state: 'waiting', reason: '429' }),
      ],
    }
    const orphanModel = buildCollabModel(withOrphans, 'origin')
    const members = orphanModel.entries.filter((e) => e.kind === 'member')
    expect(members.map((m) => m.kind === 'member' ? m.worker.member.name : '')).toEqual(['err-bot', 'ok-idle'])
    expect(orphanModel.errorCount).toBe(1)

    const workerModel = buildCollabModel(collaboration, 's-suggest')
    expect(workerModel.isWorkerSession).toBe(true)
    expect(workerModel.entries[0]?.key).toBe('return:origin')
    expect(buildPsTabs(collaboration, undefined).map((t) => `${t.label}${t.count ? `(${t.count})` : ''}`)).toEqual(['协作', '看板(12)', '后台'])
    expect(buildPsTabs(undefined, undefined).map((t) => t.label)).toEqual(['协作', '后台'])
    expect(buildBoardMessages(collaboration, 'key').items.map((m) => m.seq)).toEqual([12, 11])
  })
})

describe('PsOverlay visual invariants, layout stability, and chrome silencing', () => {
  test('Scenario A: single cursor, zero duplicate workers, 待验收 derived, zero Stage 1/root/depends noise', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })
    const frame = rig.renderApp(104, 32)
    expect((frame.match(/❯/g) ?? []).length).toBe(1)
    expect((frame.match(/@layout-css/g) ?? []).length).toBe(1)
    expect((frame.match(/@overlay-clean/g) ?? []).length).toBe(1)
    expect(frame).toContain('待验收')
    expect(frame).not.toContain('Stage 1')
    expect(frame).not.toContain('root')
    expect(frame).not.toContain('depends: none')
    expect(frame).not.toContain('Roster (')
    expect(frame).not.toContain('回到主会话')
    expect(frame).toContain('看板')
    expect(frame).toContain('后台')
  })

  test('Shell chrome silencing: /ps open while working shows Esc close once, zero Esc stop, zero /ps', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.spy.emit(event('turn.start', {}, { session: 'origin' }))
    rig.shell.key({ kind: 'tab' })
    const frame = rig.renderApp(104, 32)
    expect(frame).toContain('Esc close')
    expect(frame).not.toContain('Esc stop')
    expect(frame).not.toContain('/ps')
  })

  test('Zero layout shift across ↑↓ navigation on all 3 tabs and inline x stop confirmation', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })

    const assertTabInvariant = () => {
      const dock = rig.view().dock
      if (dock.kind !== 'picker') throw new Error('expected picker')
      const baseHeight = psOverlayHeight(dock.picker, rig.view(), 104, 32)
      expect(dockHeightOf(rig.view(), 104, 32)).toBe(baseHeight)
      for (let i = 0; i < dock.picker.rows.length; i += 1) {
        const current = rig.view().dock
        if (current.kind !== 'picker') throw new Error('expected picker')
        const hNow = psOverlayHeight(current.picker, rig.view(), 104, 32)
        expect(hNow).toBe(baseHeight)
        const rendered = render(
          <ThemeProvider mode="dark">
            <PsOverlay picker={current.picker} view={rig.view()} columns={104} rows={32} />
          </ThemeProvider>,
        )
        try {
          expect(plain(rendered.lastFrame() ?? '').split('\n').length).toBe(baseHeight)
        } finally {
          rendered.unmount()
        }
        rig.shell.key({ kind: 'down' })
      }
      return baseHeight
    }

    const collabHeight = assertTabInvariant()
    rig.shell.key({ kind: 'char', char: 'x' })
    const confirmDock = rig.view().dock
    if (confirmDock.kind !== 'picker') throw new Error('expected picker')
    expect(confirmDock.picker.ps?.confirmStop?.kind).toBe('member')
    expect(psOverlayHeight(confirmDock.picker, rig.view(), 104, 32)).toBe(collabHeight)
    rig.shell.key({ kind: 'escape' })
    expect(rig.view().dock.kind).toBe('picker')
    const afterCancel = rig.view().dock
    if (afterCancel.kind === 'picker') expect(afterCancel.picker.ps?.confirmStop).toBeNull()

    rig.shell.key({ kind: 'tab' })
    assertTabInvariant()

    rig.shell.key({ kind: 'tab' })
    const bgHeight = assertTabInvariant()
    rig.shell.key({ kind: 'char', char: 'x' })
    const bgConfirm = rig.view().dock
    if (bgConfirm.kind !== 'picker') throw new Error('expected picker')
    expect(bgConfirm.picker.ps?.confirmStop?.kind).toBe('background')
    expect(psOverlayHeight(bgConfirm.picker, rig.view(), 104, 32)).toBe(bgHeight)
  })

  test('3-width (80 / 120 / 160) & NO_COLOR rendering: no wrapping, >=40 col 80-col titles, <=118 col right edge', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })
    const dock = rig.view().dock
    if (dock.kind !== 'picker') throw new Error('expected picker')

    for (const columns of [80, 120, 160]) {
      const ui = render(
        <ThemeProvider mode="dark">
          <PsOverlay picker={dock.picker} view={rig.view()} columns={columns} rows={32} />
        </ThemeProvider>,
      )
      try {
        const frame = plain(ui.lastFrame() ?? '')
        const lines = frame.split('\n')
        expect(lines.length).toBe(psOverlayHeight(dock.picker, rig.view(), columns, 32))
        const maxW = Math.max(...lines.map((l) => displayWidth(l)))
        expect(maxW).toBeLessThanOrEqual(columns === 160 ? 118 : columns)
        if (columns === 80) {
          expect(frame).toContain('隐藏首页建议卡（基于新 develop 重做 CSS')
        }
      } finally {
        ui.unmount()
      }
    }

    // NO_COLOR on Board tab shows bracketed badges [完成]
    rig.shell.key({ kind: 'tab' })
    const boardDock = rig.view().dock
    if (boardDock.kind !== 'picker') throw new Error('expected board picker')
    const uiNoColor = render(
      <ThemeProvider mode="no-color">
        <PsOverlay picker={boardDock.picker} view={rig.view()} columns={104} rows={32} />
      </ThemeProvider>,
    )
    try {
      const text = plain(uiNoColor.lastFrame() ?? '')
      expect(text).toContain('[完成]')
      expect(text).toContain('[进展]')
    } finally {
      uiNoColor.unmount()
    }
  })

  test('Interactions: smart landing on Background, Left guard, x->y stop, f filter, g jump, c copy, Enter reader, unassigned toast, worker return:origin', () => {
    const scenario = makeScenarioA()
    const expectPicker = (dock: Shell['getView'] extends () => infer V ? V extends { dock: infer D } ? D : never : never) => {
      if (dock.kind !== 'picker') throw new Error(`expected picker, got ${dock.kind}`)
      return dock.picker
    }

    // 1. Smart landing on Background when non-collab has background commands
    const bgOnly = makeShellRig({ background: scenario.background })
    bgOnly.shell.key({ kind: 'tab' })
    expect(expectPicker(bgOnly.view().dock).source).toBe('background')
    expect(expectPicker(bgOnly.view().dock).tabs?.length).toBe(2)

    // 2. Full collab flow
    const copied: string[] = []
    const rig = makeShellRig({ ...scenario, copied })
    rig.shell.key({ kind: 'tab' })

    // Left is blocked on top-level tabs
    rig.shell.key({ kind: 'left' })
    expect(rig.view().dock.kind).toBe('picker')

    // Copy worktree path with c
    rig.shell.key({ kind: 'char', char: 'c' })
    expect(copied.at(-1)).toBe('/tmp/wt-suggest-css')

    // Stop worker via x -> y
    rig.shell.key({ kind: 'char', char: 'x' })
    rig.shell.key({ kind: 'char', char: 'y' })
    expect(rig.spy.commands.at(-1)).toEqual({ type: 'collaboration.stop', member: 'suggest-css' })

    // Switch to Board tab
    rig.shell.key({ kind: 'tab' })
    expect(expectPicker(rig.view().dock).source).toBe('collaboration-board')
    // Toggle filter with f
    rig.shell.key({ kind: 'char', char: 'f' })
    expect(expectPicker(rig.view().dock).ps?.boardFilter).toBe('key')
    expect(expectPicker(rig.view().dock).rows.length).toBe(2)
    // Copy board message with c
    rig.shell.key({ kind: 'char', char: 'c' })
    expect(copied.at(-1)).toContain('[done]')
    // Open full-view reader with Enter and return with Left
    rig.shell.key({ kind: 'enter' })
    expect(expectPicker(rig.view().dock).reader).toBeDefined()
    rig.shell.key({ kind: 'left' })
    expect(expectPicker(rig.view().dock).source).toBe('collaboration-board')
    // Jump to sender session with g (currently #12 sender is overlay-clean)
    rig.shell.key({ kind: 'char', char: 'g' })
    expect(rig.spy.commands.some((c) => c.type === 'session.open' && c.session === 's-overlay')).toBe(true)

    // 3. Background detail sub-view has NO fake back row and Left returns to Background tab
    const bgRig = makeShellRig(scenario)
    bgRig.shell.key({ kind: 'tab' })
    bgRig.shell.key({ kind: 'shift+tab' })
    expect(expectPicker(bgRig.view().dock).source).toBe('background')
    bgRig.shell.key({ kind: 'enter' })
    const detailPicker = expectPicker(bgRig.view().dock)
    expect(detailPicker.source).toBe('background-detail')
    expect(detailPicker.rows.some((r) => r.value === 'back')).toBe(false)
    bgRig.shell.key({ kind: 'left' })
    expect(expectPicker(bgRig.view().dock).source).toBe('background')

    // 4. Unassigned task Enter shows informative toast without closing panel
    const multiStage: CollaborationView = {
      ...scenario.collaboration,
      tasks: [
        { id: 'N1', collabId: 'collab-1', title: 'Setup', dependsOn: [], owner: 'suggest-css', status: 'in_progress', updatedAt: 1000 },
        { id: 'N2', collabId: 'collab-1', title: 'Finish', dependsOn: ['N1'], status: 'pending', updatedAt: 1000 },
      ],
    }
    const msRig = makeShellRig({ collaboration: multiStage })
    msRig.shell.key({ kind: 'tab' })
    msRig.shell.key({ kind: 'down' })
    msRig.shell.key({ kind: 'enter' })
    expect(msRig.view().dock.kind).toBe('picker')
    expect(msRig.view().toast?.message).toContain('等待前置 N1')

    // 5. Worker sub-session lands on return:origin and Enter switches back to origin
    const wRig = makeShellRig({ ...scenario, sessionId: 's-suggest' })
    wRig.shell.key({ kind: 'tab' })
    const wDock = wRig.view().dock
    if (wDock.kind !== 'picker') throw new Error('expected worker picker')
    expect(wDock.picker.rows[wDock.picker.selected]?.value).toBe('return:origin')
    wRig.shell.key({ kind: 'enter' })
    expect(wRig.spy.commands.some((c) => c.type === 'session.open' && c.session === 'origin')).toBe(true)
  })
})

describe('Blind-review regressions (P1-1..P1-5 & P2-6..P2-9)', () => {
  const expectPicker = (dock: Shell['getView'] extends () => infer V ? V extends { dock: infer D } ? D : never : never) => {
    if (dock.kind !== 'picker') throw new Error(`expected picker, got ${dock.kind}`)
    return dock.picker
  }

  test('P1-1: pure-background /ps -> detail -> Esc pops to background (not input); /resume -> right -> /ps -> Esc returns to /resume', () => {
    const scenario = makeScenarioA()
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 'origin', sessions: [{ id: 'origin', archived: false, at: 0 }] }, { session: 'origin' }))
    spy.emit(event('background.state', scenario.background, { session: 'origin' }))

    // Open /ps without collaboration.view arriving yet (collaborationQuery remains non-null)
    shell.key({ kind: 'paste', text: '/ps' })
    shell.key({ kind: 'enter' })
    expect(expectPicker(shell.getView().dock).source).toBe('background')
    shell.key({ kind: 'enter' })
    expect(expectPicker(shell.getView().dock).source).toBe('background-detail')
    shell.key({ kind: 'escape' })
    expect(expectPicker(shell.getView().dock).source).toBe('background')
    shell.key({ kind: 'escape' })
    expect(shell.getView().dock.kind).toBe('input')

    // Layered /ps pushed on top of /resume: Esc before collaboration.view arrives pops back to /resume (not input)
    let layeredView: ShellView = {
      ...createView(),
      sessionId: 'origin',
      background: scenario.background,
      dock: {
        kind: 'picker' as const,
        picker: {
          source: 'session' as const,
          rows: [{ value: 'origin', label: 'Main', meta: '', current: true }],
          selected: 0,
        },
      },
    }
    const stubWorkPanel = createWorkPanelController({
      isConnected: () => true,
      getView: () => layeredView,
      commit: (next) => { layeredView = next },
      send: () => {},
      enterLayer: () => overlayCtl.enterLayer(),
      popLayer: () => overlayCtl.popLayer(),
      setTurn: () => {},
      setWaiting: () => {},
      cancelModelsOpen: () => {},
      setCollaborationQuery: (q) => overlayCtl.setCollaborationQuery(q),
      targetCollaborationModel: () => {},
      showToast: () => {},
      isDisposed: () => false,
      getReadingTop: () => 0,
    })
    const overlayCtl = createOverlayController({
      isConnected: () => true,
      getView: () => layeredView,
      setView: (next) => { layeredView = next },
      commit: (next) => { layeredView = next },
      send: () => {},
      showToast: () => {},
      activeWorkspaceRoots: () => undefined,
      reconnect: () => ({ exit: false }),
      workExecuting: () => false,
      taskAction: () => ({ exit: false }),
      closeTaskMenu: () => {},
      hasEditingPending: () => false,
      getModels: () => ({ snapshot: () => ({} as never), restore: () => {}, clearTarget: () => {}, cancelOpen: () => {}, showEditor: () => {} }) as never,
      getPrompt: () => ({ snapshot: () => null, restore: () => {}, show: () => {}, close: () => {}, key: () => {}, open: () => {}, clear: () => {}, submit: () => {} }) as never,
      getDirectory: () => ({ refresh: () => {} }) as never,
      getMemory: () => ({}) as never,
      getConfigCtl: () => ({}) as never,
      getClusterCtl: () => ({}) as never,
      getTargetCtl: () => ({}) as never,
      getWorkPanel: () => stubWorkPanel,
      getPathsSkills: () => ({}) as never,
      getScheduleCtl: () => ({}) as never,
      getSessionActions: () => ({ retryHistoryPreview: () => false }) as never,
      getOverlayPickers: () => ({}) as never,
      getOpenTaskMenu: () => {},
      editAt: () => {},
    })
    stubWorkPanel.readCollaboration()
    expect(expectPicker(layeredView.dock).source).toBe('background')
    expect(overlayCtl.getCollaborationQuery()).not.toBeNull()
    overlayCtl.popLayer()
    expect(expectPicker(layeredView.dock).source).toBe('session')
    expect(overlayCtl.getCollaborationQuery()).toBeNull()
  })

  test('P1-2: boardPreviewWindowOf and backgroundDetailLayoutOf scroll parity at rows 14 / 30 / 50', () => {
    const longLines = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n')
    const collab: CollaborationView = {
      originSession: 'origin',
      collabId: 'c1',
      members: [],
      tasks: [],
      messages: [{ collabId: 'c1', seq: 1, sender: 'coordinator', content: longLines, mentions: [], createdAt: 1000 }],
    }
    const rig = makeShellRig({ collaboration: collab })
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'tab' })
    const boardPicker = expectPicker(rig.view().dock)
    for (const rows of [14, 30, 50]) {
      const win = boardPreviewWindowOf(boardPicker, rig.view(), 100, rows)
      expect(win.step).toBe(win.previewBodyMax)
      expect(win.maxTop).toBe(Math.max(0, win.total - win.previewBodyMax))
    }

    // Background detail with 14 wrapped lines at rows = 50 MUST be scrollable (maxDetailLines = 11 < 14)
    const detailPicker = {
      source: 'background-detail' as const,
      title: '后台命令 bg-1',
      rows: [
        { value: 'copy', label: '复制完整输出路径', meta: '', current: false },
        { value: 'stop', label: '停止后台命令 bg-1', meta: '危险操作', current: false, tone: 'danger' as const },
      ],
      selected: 0,
      detail: Array.from({ length: 14 }, (_, i) => `detail ${i + 1}`),
      detailTop: 0,
      hint: '运行中',
    }
    const bgWin50 = backgroundDetailLayoutOf(detailPicker, 100, 50).detail
    expect(bgWin50.hasScrollHint).toBe(true)
    expect(bgWin50.total - bgWin50.lines.length).toBeGreaterThan(0)
    const bgWin30 = backgroundDetailLayoutOf(
      { ...detailPicker, detail: Array.from({ length: 8 }, (_, i) => `d${i + 1}`) },
      100,
      30,
    ).detail
    expect(bgWin30.hasScrollHint).toBe(true)
    expect(bgWin30.total - bgWin30.lines.length).toBeGreaterThan(0)
  })

  test('P1-3: confirmStop auto-clears when target finishes or stops via live event', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    // Background confirmStop cleared when command ends
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'shift+tab' })
    rig.shell.key({ kind: 'char', char: 'x' })
    expect(expectPicker(rig.view().dock).ps?.confirmStop?.kind).toBe('background')
    rig.spy.emit(event('background.state', { commands: [], waiting: [] }, { session: 'origin' }))
    expect(expectPicker(rig.view().dock).ps?.confirmStop).toBeNull()
    rig.shell.key({ kind: 'escape' })
    expect(rig.view().dock.kind).toBe('input')

    // Collaboration confirmStop cleared when worker stops -> y does NOT emit collaboration.stop
    const cRig = makeShellRig(scenario)
    cRig.shell.key({ kind: 'tab' })
    cRig.shell.key({ kind: 'char', char: 'x' })
    expect(expectPicker(cRig.view().dock).ps?.confirmStop?.kind).toBe('member')
    const stoppedCollab: CollaborationView = {
      ...scenario.collaboration,
      members: scenario.collaboration.members.map((m) =>
        m.member.name === 'suggest-css'
          ? { ...m, member: { ...m.member, state: 'stopped' }, merged: { state: 'stopped' } }
          : m,
      ),
    }
    cRig.spy.emit(event('collaboration.view', stoppedCollab, { session: 'origin' }))
    expect(expectPicker(cRig.view().dock).ps?.confirmStop).toBeNull()
    const stopCountBefore = cRig.spy.commands.filter((c) => c.type === 'collaboration.stop').length
    cRig.shell.key({ kind: 'char', char: 'y' })
    expect(cRig.spy.commands.filter((c) => c.type === 'collaboration.stop').length).toBe(stopCountBefore)
  })

  test('P1-4: zero literal · from newlines/tabs, pure code-block summary, preserved indent and __identifiers__', () => {
    expect(cleanSingleLine('line1\n\tline2\r\nline3')).toBe('line1 line2 line3')
    expect(cleanSingleLine('line1\nline2')).not.toContain('·')

    const codeOnly = parseBoardMessage({
      collabId: 'c1',
      seq: 1,
      sender: 'coder',
      content: '```ts\n\tconst x = 1\n\treturn x\n```',
      mentions: [],
      createdAt: 1000,
    })
    expect(codeOnly.summary).toBe('const x = 1')
    expect(codeOnly.summary).not.toContain('·')
    expect(codeOnly.bodyLines[0]?.text).toBe('    const x = 1')

    const ident = parseBoardMessage({
      collabId: 'c1',
      seq: 2,
      sender: 'coder',
      content: '调用 mcp__github__list_issues 与 __init__.py，并保留 __重点__',
      mentions: [],
      createdAt: 2000,
    })
    expect(ident.summary).toContain('mcp__github__list_issues')
    expect(ident.summary).toContain('__init__.py')
    expect(ident.summary).toContain('重点')

    // Multi-line background command detail preserves indentation without ·
    const bg: BackgroundView = {
      commands: [{
        id: 'bg-ml',
        execution: 'e1',
        session: 'origin',
        command: 'echo first\n  echo second\n\techo third',
        outputPath: '/tmp/out.log',
        state: 'running',
      }],
      waiting: [],
    }
    const rig = makeShellRig({ background: bg })
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'enter' })
    const ui = render(
      <ThemeProvider mode="dark">
        <PsOverlay picker={expectPicker(rig.view().dock)} view={rig.view()} columns={100} rows={32} />
      </ThemeProvider>,
    )
    try {
      const text = plain(ui.lastFrame() ?? '')
      expect(text).not.toContain('·')
      expect(text).toContain('命令  echo first')
      expect(text).toContain('        echo second')
    } finally {
      ui.unmount()
    }
  })

  test('P1-5: session switch while on background-detail resets dock to input', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'shift+tab' })
    rig.shell.key({ kind: 'enter' })
    expect(expectPicker(rig.view().dock).source).toBe('background-detail')
    rig.spy.emit(event('session.state', { active: 'other', sessions: [{ id: 'other', archived: false, at: 1 }] }, { session: 'other' }))
    expect(rig.view().dock.kind).toBe('input')
  })

  test('P2-6 & P2-7: Board tab transitions when collab empties; cold /ps waits for collaboration.view before auto-landing', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'tab' })
    expect(expectPicker(rig.view().dock).source).toBe('collaboration-board')
    rig.spy.emit(event('collaboration.view', { originSession: 'origin', members: [], tasks: [], messages: [] }, { session: 'origin' }))
    expect(expectPicker(rig.view().dock).source).toBe('background')

    // Cold /ps order 1: background arrives before empty collaboration.view -> lands on background
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 'origin', sessions: [{ id: 'origin', archived: false, at: 0 }] }, { session: 'origin' }))
    shell.key({ kind: 'paste', text: '/ps' })
    shell.key({ kind: 'enter' })
    expect(expectPicker(shell.getView().dock).source).toBe('collaboration')
    expect(expectPicker(shell.getView().dock).ps?.loading).toBe(true)
    spy.emit(event('background.state', scenario.background, { session: 'origin' }))
    expect(expectPicker(shell.getView().dock).source).toBe('collaboration')
    expect(expectPicker(shell.getView().dock).ps?.loading).toBe(true)
    spy.emit(event('collaboration.view', { originSession: 'origin', members: [], tasks: [], messages: [] }, { session: 'origin' }))
    expect(expectPicker(shell.getView().dock).source).toBe('background')

    // Cold /ps order 2 (default order): empty collaboration.view arrives before background.state -> lands on background
    const spy2 = createSpyTransport()
    const shell2 = createShell(spy2.transport, { magicBase: '/test/.magic' })
    shells.push(shell2)
    spy2.emit(event('session.state', { active: 'origin', sessions: [{ id: 'origin', archived: false, at: 0 }] }, { session: 'origin' }))
    shell2.key({ kind: 'paste', text: '/ps' })
    shell2.key({ kind: 'enter' })
    spy2.emit(event('collaboration.view', { originSession: 'origin', members: [], tasks: [], messages: [] }, { session: 'origin' }))
    expect(expectPicker(shell2.getView().dock).source).toBe('collaboration')
    spy2.emit(event('background.state', scenario.background, { session: 'origin' }))
    expect(expectPicker(shell2.getView().dock).source).toBe('background')

    // Cold /ps order 3: background arrives before active collaboration -> stays on collaboration
    const spy3 = createSpyTransport()
    const shell3 = createShell(spy3.transport, { magicBase: '/test/.magic' })
    shells.push(shell3)
    spy3.emit(event('session.state', { active: 'origin', sessions: [{ id: 'origin', archived: false, at: 0 }] }, { session: 'origin' }))
    shell3.key({ kind: 'paste', text: '/ps' })
    shell3.key({ kind: 'enter' })
    spy3.emit(event('background.state', scenario.background, { session: 'origin' }))
    spy3.emit(event('collaboration.view', scenario.collaboration, { session: 'origin' }))
    expect(expectPicker(shell3.getView().dock).source).toBe('collaboration')

    // Cold /ps order 4: both empty -> initialLandingPending cleared so later background does NOT steal focus
    const spy4 = createSpyTransport()
    const shell4 = createShell(spy4.transport, { magicBase: '/test/.magic' })
    shells.push(shell4)
    spy4.emit(event('session.state', { active: 'origin', sessions: [{ id: 'origin', archived: false, at: 0 }] }, { session: 'origin' }))
    shell4.key({ kind: 'paste', text: '/ps' })
    shell4.key({ kind: 'enter' })
    spy4.emit(event('collaboration.view', { originSession: 'origin', members: [], tasks: [], messages: [] }, { session: 'origin' }))
    spy4.emit(event('background.state', { commands: [], waiting: [] }, { session: 'origin' }))
    spy4.emit(event('background.state', scenario.background, { session: 'origin' }))
    expect(expectPicker(shell4.getView().dock).source).toBe('collaboration')
  })

  test('P2-8: 60 cols (all 3 tabs) and 96 cols (Board) always preserve Esc close with exact height parity', () => {
    const scenario = makeScenarioA()
    const rig = makeShellRig(scenario)
    rig.shell.key({ kind: 'tab' })

    const checkCols = (cols: number) => {
      const p = expectPicker(rig.view().dock)
      const ui = render(
        <ThemeProvider mode="dark">
          <PsOverlay picker={p} view={rig.view()} columns={cols} rows={24} />
        </ThemeProvider>,
      )
      try {
        const text = plain(ui.lastFrame() ?? '')
        expect(text).toContain('Esc close')
        expect(text.split('\n').length).toBe(psOverlayHeight(p, rig.view(), cols, 24))
      } finally {
        ui.unmount()
      }
    }

    checkCols(60) // collab
    rig.shell.key({ kind: 'tab' })
    checkCols(60) // board
    checkCols(96) // board
    rig.shell.key({ kind: 'tab' })
    checkCols(60) // background
  })

  test('P2-9: stopping worker not stoppable, unknown/missing worker not 运行中, multi-mention +, no premature return toast, reader keeps blank lines', () => {
    const stoppingW = makeWorker('stop-me', 's-stop', { state: 'working' }, { state: 'stopping' })
    expect(isWorkerStoppable(stoppingW)).toBe(false)

    const collab: CollaborationView = {
      originSession: 'origin',
      collabId: 'c1',
      members: [
        stoppingW,
        makeWorker('unk-w', 's-unk', { taskId: 't-unk', state: 'working' }, { state: 'unknown' }),
      ],
      tasks: [
        { id: 't-miss', collabId: 'c1', title: '无成员', dependsOn: [], status: 'in_progress', updatedAt: 1000 },
        { id: 't-unk', collabId: 'c1', title: '未知态', dependsOn: [], owner: 'unk-w', status: 'in_progress', updatedAt: 1000 },
      ],
      messages: [
        { collabId: 'c1', seq: 1, sender: 'coordinator', content: '@bob @carol 标题\n\n第二段\n\n```python\n# setup config\nx = 1\n```', mentions: ['bob', 'carol'], createdAt: 1000 },
      ],
    }
    const model = buildCollabModel(collab, 'origin')
    const miss = model.entries.find((e) => e.kind === 'task' && e.task.id === 't-miss')
    const unk = model.entries.find((e) => e.kind === 'task' && e.task.id === 't-unk')
    expect(miss?.kind === 'task' && miss.visual.label).toBe('待命')
    expect(unk?.kind === 'task' && unk.visual.label).toBe('状态待核实')

    const rig = makeShellRig({ collaboration: collab, sessionId: 'origin' })
    rig.shell.key({ kind: 'tab' })
    rig.shell.key({ kind: 'tab' })
    // Multi-mention + is visible on Board tab
    const boardUi = render(
      <ThemeProvider mode="dark">
        <PsOverlay picker={expectPicker(rig.view().dock)} view={rig.view()} columns={104} rows={24} />
      </ThemeProvider>,
    )
    try {
      expect(plain(boardUi.lastFrame() ?? '')).toContain('→ @bob+')
    } finally {
      boardUi.unmount()
    }
    // Reader keeps paragraph break line
    rig.shell.key({ kind: 'enter' })
    const reader = expectPicker(rig.view().dock).reader!
    const renderedReader = logLines(reader.rows, { columns: 80, expanded: true })
    const readerTexts = renderedReader.map((l) => l.segments.map((s) => s.text).join(''))
    expect(readerTexts.some((t) => t.trim() === '')).toBe(true)
    expect(readerTexts.some((t) => t.includes('# setup config'))).toBe(true)

    // return:origin does not flash premature toast before session.state
    const spy = createSpyTransport()
    const shell = createShell(spy.transport, { magicBase: '/test/.magic' })
    shells.push(shell)
    spy.emit(event('session.state', { active: 's-unk', sessions: [{ id: 's-unk', archived: false, at: 0 }] }, { session: 's-unk' }))
    spy.emit(event('collaboration.view', collab, { session: 's-unk' }))
    shell.key({ kind: 'tab' })
    expect(expectPicker(shell.getView().dock).rows[0]?.value).toBe('return:origin')
    shell.key({ kind: 'enter' })
    expect(spy.commands.some((c) => c.type === 'session.open' && c.session === 'origin')).toBe(true)
    expect(shell.getView().toast?.message).not.toBe('已切到 主会话')
  })
})
