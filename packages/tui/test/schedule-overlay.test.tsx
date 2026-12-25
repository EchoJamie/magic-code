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
} from '../src/boards/records/schedule.ts'
import { dockHeightOf } from '../src/components/app.ts'
import { createShell, type QuestionFeed, type ShellKey } from '../src/shell.ts'
import { reduceChoiceQuestionKey, resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { OverlayHost, overlayHeightOf } from '../src/ui/overlays/OverlayHost.tsx'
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

function makeHarness(options?: { readonly question?: QuestionFeed }) {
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
    emit('schedule.catalog', { schedules: SCHEDULES, unreadCount: 1 })
    emit('schedule.runs', { inboxStatus: 'unread', runs: [UNREAD_RUN] })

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
    expect(sent.at(-1)).toEqual({ type: 'schedule.runs', inboxStatus: 'archived' })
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
    emit('schedule.catalog', { schedules: SCHEDULES, unreadCount: 1 })
    emit('schedule.runs', { inboxStatus: 'unread', runs: [UNREAD_RUN] })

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

    // After deletion cursor clamps to index 2 (sched-3); press DOWN to wrap to sched-1
    shell.key(DOWN)
    shell.key(ENTER)
    expect(pickerOf().source).toBe('schedule-runs')
    expect(sent.at(-1)).toEqual({ type: 'schedule.runs', scheduleId: 'sched-1' })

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
    for (const columns of [100, 60]) {
      const { text, lineCount } = renderOverlay(view, columns, 36)
      assertCleanPanelFrame(text)
      expect(text).toContain('确认定时任务：创建')
      expect(text).toContain('写操作确认')
      expect(text).toContain('晨间巡检')
      expect(text).toContain('/Users/dev/magic-code')
      expect(text).toContain('Cron 0 9 * * 1-5')
      expect(text).toContain('2026-12-26 09:00')
      expect(text).toContain('检查 CI 状态')
      expect(text).toContain('确认执行')
      expect(text).toContain('取消 / 调整')
      expect(lineCount).toBe(overlayHeightOf(view, columns, 36, 8)!)
      expect(dockHeightOf(view, columns, 36)).toBeGreaterThanOrEqual(lineCount)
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
