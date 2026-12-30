import { describe, expect, test } from 'bun:test'
import type {
  Command,
  KernelEvent,
  ScheduleRecord,
  ScheduleRunRecord,
} from '@magic/protocol'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import {
  formatScheduleCadence,
  formatScheduleTime,
  buildScheduleInboxPicker,
  buildScheduleListPicker,
  buildScheduleRunsPicker,
} from '../src/boards/records/schedule.ts'
import { dockHeightOf } from '../src/components/app.ts'
import { createShell, type QuestionFeed, type ShellKey } from '../src/shell.ts'
import { reduceChoiceQuestionKey, resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { OverlayHost, overlayHeightOf } from '../src/ui/overlays/OverlayHost.tsx'
import { effectiveSchedulePicker, SCHEDULE_MAX_DETAIL_LINES } from '../src/ui/overlays/panels/ScheduleOverlay.tsx'
import { detailWindowOf } from '../src/ui/overlays/panels/helpers.tsx'
import { createView, type QuestionPrompt, type ShellView } from '../src/view.ts'
import { plain } from './screen.ts'
import { collaborationFixture } from './work-graph-fixture.ts'

const THEME = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

const ENTER: ShellKey = { kind: 'enter' }
const ESCAPE: ShellKey = { kind: 'escape' }
const TAB: ShellKey = { kind: 'tab' }
const SHIFT_TAB: ShellKey = { kind: 'shift+tab' }
const DOWN: ShellKey = { kind: 'down' }
const LEFT: ShellKey = { kind: 'left' }

function renderOverlay(view: ShellView, columns: number, rows = 36): {
  readonly text: string
  readonly lineCount: number
} {
  const raw = renderToString(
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
  )
  return { text: plain(raw), lineCount: raw.split('\n').length }
}

function assertCleanPanelFrame(text: string): void {
  expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼│┃]/u)
  expect(text).not.toMatch(/\+---|\|--/)
  expect(text).not.toContain('\u3000')
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function makeHarness(options?: { readonly question?: QuestionFeed; readonly target?: import('../src/view.ts').TargetPort }) {
  const sent: Command[] = []
  let listener: ((event: KernelEvent) => void) | undefined
  let nextId = 1
  const shell = createShell(
    {
      send(command) {
        sent.push(command)
      },
      subscribe(fn) {
        listener = fn
        return () => {
          listener = undefined
        }
      },
    },
    {
      magicBase: '/tmp/magic-schedule-tui-test',
      workspaceRoots: ['/Users/dev/magic-code'],
      question: options?.question,
      target: options?.target,
    },
  )
  const emit = (kind: KernelEvent['kind'], data: Record<string, unknown>, session = ''): void => {
    listener?.({
      id: nextId++,
      session,
      at: 1_766_640_000_000,
      kind,
      data,
    } as unknown as KernelEvent)
  }
  const typeText = (text: string): void => {
    for (const char of text) shell.key({ kind: 'char', char })
  }
  const pickerOf = () => {
    const dock = shell.getView().dock
    if (dock.kind !== 'picker') throw new Error(`Expected picker dock, got ${dock.kind}`)
    return dock.picker
  }
  return { shell, sent, emit, typeText, pickerOf }
}

const BASE_TIME = Date.UTC(2026, 11, 25, 9, 0, 0)

const SCHEDULES: readonly ScheduleRecord[] = [
  {
    id: 'sched-1',
    title: '晨间巡检',
    workspace: '/Users/dev/magic-code',
    prompt: '检查 CI 状态与未读告警，生成简报。',
    trigger: { kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' },
    status: 'active',
    consecutiveFailures: 0,
    nextRunAt: BASE_TIME + 3_600_000,
    lastRunAt: BASE_TIME,
    lastRunOutcome: 'succeeded',
    lastRunSummary: '全部检查通过，无新增告警。',
    createdAt: BASE_TIME - 86_400_000,
    updatedAt: BASE_TIME,
  },
  {
    id: 'sched-2',
    title: '依赖健康检查',
    workspace: '/Users/dev/other-repo',
    prompt: '扫描过时依赖。',
    trigger: { kind: 'interval', everyMs: 3_600_000 },
    status: 'paused',
    consecutiveFailures: 0,
    nextRunAt: null,
    lastRunAt: BASE_TIME - 7_200_000,
    lastRunOutcome: 'failed',
    lastRunSummary: '网络超时',
    createdAt: BASE_TIME - 172_800_000,
    updatedAt: BASE_TIME - 3_600_000,
  },
  {
    id: 'sched-3',
    title: '一次性迁移核对',
    workspace: '/Users/dev/magic-code',
    prompt: '确认迁移脚本已完成。',
    trigger: { kind: 'once', runAt: BASE_TIME - 1_800_000 },
    status: 'completed',
    consecutiveFailures: 0,
    nextRunAt: null,
    lastRunAt: BASE_TIME - 1_800_000,
    lastRunOutcome: 'succeeded',
    lastRunSummary: '迁移已确认。',
    createdAt: BASE_TIME - 10_000,
    updatedAt: BASE_TIME - 1_800_000,
  },
  {
    id: 'sched-4',
    title: '夜间回归',
    workspace: '/Users/dev/magic-code',
    prompt: '跑全量回归。',
    trigger: { kind: 'interval', everyMs: 86_400_000 },
    status: 'faulted',
    consecutiveFailures: 3,
    nextRunAt: null,
    lastRunAt: BASE_TIME - 3_600_000,
    lastRunOutcome: 'failed',
    lastRunSummary: '连续 3 次失败已熔断。',
    createdAt: BASE_TIME - 259_200_000,
    updatedAt: BASE_TIME - 3_600_000,
  },
]

const UNREAD_RUN: ScheduleRunRecord = {
  id: 'run-1',
  scheduleId: 'sched-1',
  sessionId: 'sess-sched-1',
  scheduledFor: BASE_TIME,
  startedAt: BASE_TIME + 1_000,
  endedAt: BASE_TIME + 15_000,
  outcome: 'succeeded',
  summary: '全部检查通过，无新增告警。',
  error: null,
  inboxStatus: 'unread',
  promotedAt: null,
}

const ARCHIVED_RUN: ScheduleRunRecord = {
  id: 'run-2',
  scheduleId: 'sched-2',
  sessionId: 'sess-sched-2',
  scheduledFor: BASE_TIME - 7_200_000,
  startedAt: BASE_TIME - 7_199_000,
  endedAt: BASE_TIME - 7_180_000,
  outcome: 'failed',
  summary: null,
  error: '依赖源不可达',
  inboxStatus: 'archived',
  promotedAt: null,
}

const PROMOTED_RUN: ScheduleRunRecord = {
  id: 'run-3',
  scheduleId: 'sched-1',
  sessionId: 'sess-sched-3',
  scheduledFor: BASE_TIME - 86_400_000,
  startedAt: BASE_TIME - 86_399_000,
  endedAt: BASE_TIME - 86_380_000,
  outcome: 'succeeded',
  summary: '已接管继续讨论',
  error: null,
  inboxStatus: 'promoted',
  promotedAt: BASE_TIME - 80_000_000,
}

describe('boards/records/schedule pure helpers', () => {
  test('formatScheduleCadence formats once, interval, and cron human-readably', () => {
    expect(formatScheduleCadence({ kind: 'once', runAt: BASE_TIME })).toBe(`单次 ${formatScheduleTime(BASE_TIME)}`)
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 30_000 })).toBe('每 30 秒')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 900_000 })).toBe('每 15 分钟')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 7_200_000 })).toBe('每 2 小时')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 86_400_000 })).toBe('每 1 天')
    expect(formatScheduleCadence({ kind: 'interval', everyMs: 1_500 })).toBe('每 1500ms')
    expect(formatScheduleCadence({ kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })).toBe(
      'Cron 0 9 * * 1-5 (Asia/Shanghai)',
    )
  })

  test('schedule list and inbox details display configured model and run audit model cleanly', () => {
    const withModel: ScheduleRecord = {
      ...SCHEDULES[0]!,
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
    }
    const listPicker = buildScheduleListPicker({
      schedules: [withModel, SCHEDULES[1]!],
      unreadCount: 1,
    })
    expect(listPicker.rows[0]?.detail?.join('\n')).toContain('模型：Arcane · high')
    expect(listPicker.rows[1]?.detail?.join('\n')).toContain('模型：跟随默认档位')

    const auditedRun: ScheduleRunRecord = {
      ...UNREAD_RUN,
      modelChoice: 'spell',
      modelProvider: 'main',
      modelName: 'deepseek-v4-pro',
    }
    const inboxPicker = buildScheduleInboxPicker({
      runs: [auditedRun, ARCHIVED_RUN],
      schedules: SCHEDULES,
      filter: 'unread',
      unreadCount: 1,
    })
    expect(inboxPicker.rows[0]?.detail?.join('\n')).toContain('模型：Spell · deepseek-v4-pro')
    expect(inboxPicker.rows[1]?.detail?.join('\n')).not.toContain('模型：')
  })
})

describe('/schedule dual-view overlay', () => {
  test('opens inbox view by default without polluting session history, rejects extra args', () => {
    const bad = makeHarness()
    bad.typeText('/schedule extra')
    bad.shell.key(ENTER)
    expect(bad.shell.getView().toast?.tone).toBe('warn')
    expect(bad.sent.filter((cmd) => cmd.type.startsWith('schedule.'))).toEqual([])
    bad.shell.dispose()

    const { shell, sent, typeText, pickerOf } = makeHarness()
    typeText('/schedule ')
    shell.key(ENTER)

    expect(resolveActiveOverlay(shell.getView())?.kind).toBe('schedule')
    expect(pickerOf().source).toBe('schedule-inbox')
    expect(sent.some((cmd) => cmd.type === 'schedule.list')).toBe(true)
    expect(sent.some((cmd) => cmd.type === 'schedule.runs' && cmd.inboxStatus === 'unread')).toBe(true)
    expect(shell.getView().settled.filter((row) => row.kind === 'user')).toHaveLength(0)

    shell.dispose()
  })

  test('inbox renders unread reports, toggles archived, archives report, and opens session read-clean', () => {
    const { shell, sent, emit, typeText } = makeHarness()

    typeText('/schedule ')
    shell.key(ENTER)
    const initCatalogReq = sent.find((cmd) => cmd.type === 'schedule.list') as Extract<Command, { type: 'schedule.list' }>
    const initInboxReq = sent.find((cmd) => cmd.type === 'schedule.runs') as Extract<Command, { type: 'schedule.runs' }>
    emit('schedule.catalog', { requestId: initCatalogReq.requestId, schedules: SCHEDULES, unreadCount: 1 })
    emit('schedule.runs', { requestId: initInboxReq.requestId, inboxStatus: 'unread', runs: [UNREAD_RUN] })

    const view = shell.getView()
    for (const columns of [100, 60]) {
      const { text, lineCount } = renderOverlay(view, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('收件箱 (1)')
      expect(text).toContain('晨间巡检')
      expect(text).toContain('成功')
      expect(text).toContain('全部检查通过')
      expect(lineCount).toBe(overlayHeightOf(view, columns, 36, 8)!)
      expect(dockHeightOf(view, columns, 36)).toBeGreaterThanOrEqual(lineCount)
    }

    // Archive current report via 'm'
    shell.key({ kind: 'char', char: 'm' })
    expect(sent.at(-1)).toEqual({
      type: 'schedule.inbox.setStatus',
      runId: 'run-1',
      status: 'archived',
    })

    // Engine emits inbox change moving run-1 out of unread into archived
    emit('schedule.inbox.changed', {
      run: { ...UNREAD_RUN, inboxStatus: 'archived' },
      unreadCount: 0,
    })
    expect(renderOverlay(shell.getView(), 100).text).toContain('暂无未读报告')

    // Toggle to archived via 'f'
    shell.key({ kind: 'char', char: 'f' })
    expect(sent.at(-1)).toMatchObject({ type: 'schedule.runs', inboxStatus: 'archived' })
    emit('schedule.runs', { inboxStatus: 'archived', runs: [ARCHIVED_RUN, { ...UNREAD_RUN, inboxStatus: 'archived' }] })
    const archivedFrame = renderOverlay(shell.getView(), 100).text
    expect(archivedFrame).toContain('已归档报告')
    expect(archivedFrame).toContain('依赖健康检查')
    expect(archivedFrame).toContain('依赖源不可达')

    // Toggle unarchive via 'm'
    shell.key({ kind: 'char', char: 'm' })
    expect(sent.at(-1)).toEqual({
      type: 'schedule.inbox.setStatus',
      runId: 'run-1',
      status: 'unread',
    })

    // Enter opens session read-clean (no input.submit)
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([{ type: 'session.open', session: 'sess-sched-1' }])
    expect(shell.getView().dock.kind).toBe('input')

    shell.dispose()
  })

  test('schedules tab supports pause/resume/runNow/delete confirmation, and run history drill-down', () => {
    const { shell, sent, emit, typeText, pickerOf } = makeHarness()

    typeText('/schedule ')
    shell.key(ENTER)
    const initCatalogReq = sent.find((cmd) => cmd.type === 'schedule.list') as Extract<Command, { type: 'schedule.list' }>
    const initInboxReq = sent.find((cmd) => cmd.type === 'schedule.runs') as Extract<Command, { type: 'schedule.runs' }>
    emit('schedule.catalog', { requestId: initCatalogReq.requestId, schedules: SCHEDULES, unreadCount: 1 })
    emit('schedule.runs', { requestId: initInboxReq.requestId, inboxStatus: 'unread', runs: [UNREAD_RUN] })

    shell.key(TAB)
    expect(pickerOf().source).toBe('schedule-list')

    const listView = shell.getView()
    for (const columns of [100, 60]) {
      const { text, lineCount } = renderOverlay(listView, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('晨间巡检')
      expect(text).toContain('magic-code')
      expect(text).toContain('active')
      expect(text).toContain('paused')
      expect(text).toContain('completed')
      expect(text).toContain('faulted')
      expect(lineCount).toBe(overlayHeightOf(listView, columns, 36, 8)!)
    }

    // Active schedule -> pause
    shell.key({ kind: 'char', char: 'p' })
    expect(sent.at(-1)).toEqual({ type: 'schedule.pause', id: 'sched-1' })

    // Run now on active schedule
    shell.key({ kind: 'char', char: 'r' })
    expect(sent.at(-1)).toEqual({ type: 'schedule.runNow', id: 'sched-1' })

    // Move to paused schedule -> resume
    shell.key(DOWN)
    shell.key({ kind: 'char', char: 'p' })
    expect(sent.at(-1)).toEqual({ type: 'schedule.resume', id: 'sched-2' })

    // Move to completed schedule -> warning toast, no RPC
    shell.key(DOWN)
    const countBeforeCompleted = sent.length
    shell.key({ kind: 'char', char: 'p' })
    expect(sent).toHaveLength(countBeforeCompleted)
    expect(shell.getView().toast?.tone).toBe('warn')

    // Move to faulted schedule -> resume
    shell.key(DOWN)
    shell.key({ kind: 'char', char: 'p' })
    expect(sent.at(-1)).toEqual({ type: 'schedule.resume', id: 'sched-4' })

    // Delete requires confirmation prompt; Esc cancels with zero RPC
    shell.key({ kind: 'char', char: 'd' })
    expect(shell.getView().dock.kind).toBe('prompt')
    const countBeforeCancel = sent.length
    shell.key(ESCAPE)
    expect(sent).toHaveLength(countBeforeCancel)
    expect(shell.getView().dock.kind).toBe('picker')

    // Delete confirmed on Enter
    shell.key({ kind: 'char', char: 'd' })
    shell.key(ENTER)
    expect(sent.at(-1)).toEqual({ type: 'schedule.delete', id: 'sched-4' })

    // Server broadcasts deletion; move selection back to sched-1 and drill into run history
    emit('schedule.changed', { action: 'deleted', scheduleId: 'sched-4' })
    expect(shell.getView().schedules?.some((one) => one.id === 'sched-4')).toBe(false)

    // Typing text in delete prompt cancels with zero RPC
    shell.key({ kind: 'char', char: 'd' })
    typeText('no')
    const countBeforeTypedCancel = sent.length
    shell.key(ENTER)
    expect(sent).toHaveLength(countBeforeTypedCancel)
    expect(pickerOf().source).toBe('schedule-list')
    expect(shell.getView().toast?.message).toContain('已取消删除')

    // After deletion cursor clamps to index 2 (sched-3); press DOWN to wrap to sched-1
    shell.key(DOWN)
    shell.key(ENTER)
    expect(pickerOf().source).toBe('schedule-runs')
    const histReq = sent.at(-1)
    expect(histReq?.type).toBe('schedule.runs')
    if (histReq?.type === 'schedule.runs') {
      expect(histReq.scheduleId).toBe('sched-1')
      expect(histReq.requestId).toBeDefined()
    }

    emit('schedule.runs', { scheduleId: 'sched-1', runs: [UNREAD_RUN, PROMOTED_RUN] })
    const runsFrame = renderOverlay(shell.getView(), 100).text
    expect(runsFrame).toContain('晨间巡检')
    expect(runsFrame).toContain('未读')
    expect(runsFrame).toContain('已接管')

    // Promoted run refuses archive RPC
    shell.key(DOWN)
    const countBeforePromotedArchive = sent.length
    shell.key({ kind: 'char', char: 'm' })
    expect(sent).toHaveLength(countBeforePromotedArchive)
    expect(shell.getView().toast?.message).toContain('/resume')

    // Left pops back to schedule-list, Shift+Tab switches back to inbox
    shell.key(LEFT)
    expect(pickerOf().source).toBe('schedule-list')
    shell.key(SHIFT_TAB)
    expect(pickerOf().source).toBe('schedule-inbox')

    // schedule.changed deleting currently drilled schedule pops back to list
    shell.key(TAB)
    shell.key(ENTER)
    expect(pickerOf().source).toBe('schedule-runs')
    emit('schedule.changed', { action: 'deleted', scheduleId: 'sched-1' })
    expect(pickerOf().source).toBe('schedule-list')

    shell.dispose()
  })

  test('disconnected shell rejects /schedule cleanly without sending commands', () => {
    const { shell, sent, typeText } = makeHarness()
    shell.disconnected('offline')
    typeText('/schedule ')
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().toast?.tone).toBe('warn')
    shell.dispose()
  })

  test('ignores stale requestId replies across filter toggles, history drills, and target switches', () => {
    const targetListeners = {
      ctx: new Set<(ctx: import('@magic/protocol').WorkContextSnapshot, meta?: { switched?: boolean }) => void>(),
      status: new Set<(status: import('../src/view.ts').TargetStatusView) => void>(),
    }
    const localCtx: import('@magic/protocol').WorkContextSnapshot = {
      origin: { nodeId: 'local' as never, nodeName: 'local', isRemote: false, dataLocation: '/tmp/local', serviceInstance: 'inst-local' },
      workspace: ['/Users/dev/magic-code'],
      projectRules: [],
    }
    const remoteCtx: import('@magic/protocol').WorkContextSnapshot = {
      origin: { nodeId: 'node-b' as never, nodeName: 'node-b', isRemote: true, dataLocation: '/srv/data', serviceInstance: 'inst-b' },
      workspace: ['/srv/repo'],
      projectRules: [],
    }
    const targetPort: import('../src/view.ts').TargetPort = {
      currentContext: () => localCtx,
      currentStatus: () => ({ nodeId: 'local' as never, nodeName: 'local', state: 'online' }),
      subscribeContext: (fn) => {
        targetListeners.ctx.add(fn)
        return () => targetListeners.ctx.delete(fn)
      },
      subscribeStatus: (fn) => {
        targetListeners.status.add(fn)
        return () => targetListeners.status.delete(fn)
      },
      listWorkspaces: async () => ({ ok: true, workspaces: [] }),
      validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
      switchTarget: async () => ({ ok: true, context: remoteCtx }),
    }
    const { shell, sent, emit, typeText } = makeHarness({ target: targetPort })

    typeText('/schedule ')
    shell.key(ENTER)
    const firstInboxReq = sent.find((cmd) => cmd.type === 'schedule.runs') as Extract<Command, { type: 'schedule.runs' }>
    expect(firstInboxReq.requestId).toBeDefined()

    // Toggle to archived before unread reply returns
    shell.key({ kind: 'char', char: 'f' })
    const archivedReq = sent.at(-1) as Extract<Command, { type: 'schedule.runs' }>
    expect(archivedReq.inboxStatus).toBe('archived')

    // Late unread reply must NOT overwrite loading state or clear loading indicator for archived
    emit('schedule.runs', {
      requestId: firstInboxReq.requestId,
      inboxStatus: 'unread',
      runs: [UNREAD_RUN],
    })
    const whileArchivedLoading = renderOverlay(shell.getView(), 100).text
    expect(whileArchivedLoading).toContain('正在读取…')
    expect(whileArchivedLoading).not.toContain('暂无已归档报告')

    // Matching archived reply renders cleanly
    emit('schedule.runs', {
      requestId: archivedReq.requestId,
      inboxStatus: 'archived',
      runs: [ARCHIVED_RUN],
    })
    expect(renderOverlay(shell.getView(), 100).text).toContain('依赖源不可达')

    // Test history drill stale requestId: A -> back -> B, late A must not clear B loading
    emit('schedule.catalog', { schedules: SCHEDULES, unreadCount: 1 })
    shell.key(TAB)
    shell.key(ENTER)
    const histReqA = sent.at(-1) as Extract<Command, { type: 'schedule.runs' }>
    shell.key(LEFT)
    shell.key(DOWN)
    shell.key(ENTER)
    const histReqB = sent.at(-1) as Extract<Command, { type: 'schedule.runs' }>
    emit('schedule.runs', {
      requestId: histReqA.requestId,
      scheduleId: 'sched-1',
      runs: [UNREAD_RUN],
    })
    expect(renderOverlay(shell.getView(), 100).text).toContain('正在读取…')
    emit('schedule.runs', {
      requestId: histReqB.requestId,
      scheduleId: 'sched-2',
      runs: [],
    })
    const emptyHistoryFrame = renderOverlay(shell.getView(), 100).text
    expect(emptyHistoryFrame.split('该任务暂无运行记录').length - 1).toBe(1)

    // Switch target -> bumps epoch; old reply from node A must be dropped
    for (const fn of targetListeners.ctx) fn(remoteCtx, { switched: true })
    emit('schedule.catalog', { requestId: (sent.find((cmd) => cmd.type === 'schedule.list') as Extract<Command, { type: 'schedule.list' }>).requestId, schedules: SCHEDULES, unreadCount: 9 })
    expect(shell.getView().schedules).toBeUndefined()

    // Reconnect while /schedule is open triggers refresh
    typeText('/schedule ')
    shell.key(ENTER)
    const countBeforeReconnect = sent.length
    for (const fn of targetListeners.status) fn({ nodeId: 'node-b' as never, nodeName: 'node-b', state: 'offline', message: 'lost' })
    for (const fn of targetListeners.status) fn({ nodeId: 'node-b' as never, nodeName: 'node-b', state: 'online' })
    expect(sent.slice(countBeforeReconnect).some((cmd) => cmd.type === 'schedule.list')).toBe(true)
    expect(sent.slice(countBeforeReconnect).some((cmd) => cmd.type === 'schedule.runs')).toBe(true)

    shell.dispose()
  })

  test('narrow schedule-runs keeps TabBar intact and height parity; PgUp/PgDn helper scrolls full detail', () => {
    const longTitle = '非常非常长的定时任务标题用于验证窄屏下不会把左侧页签挤成竖排'
    const longSchedule: ScheduleRecord = { ...SCHEDULES[0]!, title: longTitle }
    const longRunsPicker = buildScheduleRunsPicker({
      schedule: longSchedule,
      scheduleId: longSchedule.id,
      runs: [{
        ...UNREAD_RUN,
        summary: Array.from({ length: 24 }, (_, idx) => `第${idx + 1}行长摘要内容详情`).join(' '),
      }],
      unreadCount: 1,
    })
    const view = { ...createView(), dock: { kind: 'picker' as const, picker: longRunsPicker } }
    for (const columns of [60, 40]) {
      const { text, lineCount } = renderOverlay(view, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('收件箱 (1)')
      expect(text).toContain('定时任务')
      expect(lineCount).toBe(overlayHeightOf(view, columns, 36, 8)!)
    }

    // Detail window helper aligns with SCHEDULE_MAX_DETAIL_LINES (8) and reaches the final lines
    const effective = effectiveSchedulePicker(longRunsPicker)
    const win0 = detailWindowOf(effective.detail, 0, 40, SCHEDULE_MAX_DETAIL_LINES)
    expect(win0.total).toBeGreaterThan(SCHEDULE_MAX_DETAIL_LINES)
    const maxStart = Math.max(0, win0.total - win0.lines.length)
    const winEnd = detailWindowOf(effective.detail, maxStart, 40, SCHEDULE_MAX_DETAIL_LINES)
    expect(winEnd.start + winEnd.lines.length).toBe(win0.total)
  })

  test('restoreLayer refreshes schedule-list after updates received inside schedule-runs or delete prompt', () => {
    const { shell, emit, typeText } = makeHarness()
    typeText('/schedule ')
    shell.key(ENTER)
    emit('schedule.catalog', { schedules: SCHEDULES, unreadCount: 1 })
    shell.key(TAB)
    shell.key(ENTER) // drill into schedule-runs for sched-1

    // Server updates sched-1 to paused and changes unreadCount while user is in schedule-runs
    emit('schedule.changed', {
      action: 'paused',
      scheduleId: 'sched-1',
      schedule: { ...SCHEDULES[0]!, status: 'paused', nextRunAt: null },
    })
    emit('schedule.catalog', {
      schedules: SCHEDULES.map((one) => (one.id === 'sched-1' ? { ...one, status: 'paused' as const, nextRunAt: null } : one)),
      unreadCount: 3,
    })

    // Esc back must show paused + 收件箱 (3), not stale pre-drill snapshot
    shell.key(ESCAPE)
    const afterBack = renderOverlay(shell.getView(), 100).text
    expect(afterBack).toContain('收件箱 (3)')
    expect(afterBack).toContain('paused')

    shell.dispose()
  })

  test('sanitizes title/workspace/trigger and never splits UTF-16 surrogate pairs on truncation', () => {
    const emojiPrompt = `${'a'.repeat(119)}🚀tail`
    const emojiSummary = `${'b'.repeat(63)}😀end`
    const dirty: ScheduleRecord = {
      ...SCHEDULES[0]!,
      title: '巡检\u001b[31m任务',
      workspace: '/tmp/repo\u001b[2Jname',
      prompt: emojiPrompt,
      trigger: { kind: 'cron', expr: '0 9 * * *\u0007', timezone: 'UTC\u001b[0m' },
      lastRunSummary: `${'c'.repeat(95)}🔥more`,
    }
    const listPicker = buildScheduleListPicker({ schedules: [dirty], unreadCount: 0 })
    const row = listPicker.rows[0]!
    expect(row.label).not.toContain('\u001b')
    expect(row.meta).not.toContain('\u001b')
    expect(row.meta).not.toContain('\u0007')
    for (const line of row.detail ?? []) {
      expect(hasLoneSurrogate(line)).toBe(false)
      expect(line).not.toContain('\u001b')
    }
    const runsPicker = buildScheduleRunsPicker({
      schedule: dirty,
      scheduleId: dirty.id,
      runs: [
        { ...UNREAD_RUN, summary: emojiSummary },
        { ...ARCHIVED_RUN, summary: '过期未执行', error: '过期未执行' },
        { ...ARCHIVED_RUN, id: 'run-both', summary: '部分输出', error: '网络断开' },
      ],
      unreadCount: 0,
    })
    expect(hasLoneSurrogate(runsPicker.rows[0]!.meta)).toBe(false)
    for (const line of runsPicker.rows[0]!.detail ?? []) {
      expect(hasLoneSurrogate(line)).toBe(false)
      expect(line).not.toContain('\u001b')
    }
    // 摘要与错误完全相同时不重复渲染两行；同时存在时列表预览优先展示错误
    expect(runsPicker.rows[1]!.detail?.filter(line => line.includes('过期未执行'))).toHaveLength(1)
    expect(runsPicker.rows[2]!.meta).toContain('网络断开')
    expect(runsPicker.rows[2]!.detail).toContain('摘要：部分输出')
    expect(runsPicker.rows[2]!.detail).toContain('错误：网络断开')
  })

  test('archived session /schedule rejects disconnected and extra args cleanly', () => {
    const { shell, sent, emit, typeText } = makeHarness()
    emit('session.state', {
      active: 'arch-1',
      sessions: [{ id: 'arch-1', title: 'Archived', archived: true, updatedAt: BASE_TIME }],
    })
    // Extra arg toast, no command
    typeText('/schedule foo')
    shell.key(ENTER)
    expect(sent.filter((cmd) => cmd.type.startsWith('schedule.'))).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    // Disconnected rejects cleanly
    shell.key(ESCAPE)
    shell.disconnected('offline')
    typeText('/schedule')
    shell.key(ENTER)
    expect(sent.filter((cmd) => cmd.type.startsWith('schedule.'))).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    shell.dispose()
  })
})

describe('QuestionOverlay schedule confirmation card', () => {
  const SCHEDULE_QUESTION: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> = {
    kind: 'choice-input',
    requestId: 'q-sched-1',
    session: 'main',
    title: '确认定时任务：创建',
    summary: [
      '标题: 晨间巡检',
      '工作区: /Users/dev/magic-code',
      '频率: Cron 0 9 * * 1-5 (Asia/Shanghai)',
      '下次触发: 2026-12-26 09:00',
      '任务内容: 检查 CI 状态与未读告警，生成简报。',
    ],
    approveLabel: '确认执行',
    feedbackLabel: '取消 / 调整',
    selected: 0,
    feedback: '',
    note: '确认后才会写入调度表，取消无副作用。',
  }

  test('renders schedule confirmation fields even when stale collaboration tasks exist', () => {
    const view: ShellView = {
      ...createView(),
      question: SCHEDULE_QUESTION,
      collaboration: collaborationFixture,
    }
    for (const columns of [100, 60, 40]) {
      const { text, lineCount } = renderOverlay(view, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('确认定时任务：')
      if (columns >= 68) expect(text).toContain('写操作确认')
      if (columns >= 60) {
        expect(text).toContain('确认定时任务：创建')
        expect(text).toContain('/Users/dev/magic-code')
        expect(text).toContain('Cron 0 9 * * 1-5')
        expect(text).toContain('2026-12-26 09:00')
        expect(text).toContain('检查 CI 状态')
        expect(text).toContain('取消 / 调整')
      }
      expect(text).toContain('晨间巡检')
      expect(text).toContain('确认执行')
      expect(lineCount).toBe(overlayHeightOf(view, columns, 36, 8)!)
      expect(dockHeightOf(view, columns, 36)).toBeGreaterThanOrEqual(lineCount)
    }

    const withLongFeedback: ShellView = {
      ...createView(),
      question: {
        ...SCHEDULE_QUESTION,
        selected: 1,
        feedback: '把执行时间改成每个工作日上午十点半，并且同时更新说明文字和检查范围直到超出整行宽度'.repeat(2),
      },
    }
    for (const columns of [100, 60, 40]) {
      const { text, lineCount } = renderOverlay(withLongFeedback, columns, 36)
      assertCleanPanelFrame(text)
      expect(lineCount).toBe(overlayHeightOf(withLongFeedback, columns, 36, 8)!)
      expect(dockHeightOf(withLongFeedback, columns, 36)).toBeGreaterThanOrEqual(lineCount)
    }
  })

  test('Esc cancels schedule confirmation card cleanly while non-schedule cards keep consume', () => {
    const schedEsc = reduceChoiceQuestionKey(SCHEDULE_QUESTION, ESCAPE)
    expect(schedEsc).toEqual({
      kind: 'answer',
      answer: { kind: 'choice-input', requestId: 'q-sched-1', action: 'feedback', text: '用户已取消' },
    })

    const schedApprove = reduceChoiceQuestionKey(SCHEDULE_QUESTION, ENTER)
    expect(schedApprove).toEqual({
      kind: 'answer',
      answer: { kind: 'choice-input', requestId: 'q-sched-1', action: 'approve' },
    })

    const nonSchedule: Extract<QuestionPrompt, { readonly kind: 'choice-input' }> = {
      ...SCHEDULE_QUESTION,
      requestId: 'q-dag-1',
      title: 'Authorize WorkGraph DAG',
      note: undefined,
    }
    expect(reduceChoiceQuestionKey(nonSchedule, ESCAPE)).toEqual({ kind: 'consume' })
  })
})
