import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createRecordsStore } from '../../src/data/index.ts'
import { removeDataDir, tempDataDir } from './tmp.ts'

const T0 = 1_766_620_800_000
const WORKSPACE = ['/repo/alpha']

describe('ScheduleStore · CRUD、到期查询与视图共享', () => {
  test('完整 CRUD、list 筛选、listDue、nextScheduledAt 与 forWorkspace 共享', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      const s1 = store.schedules.create({
        id: 's-1',
        title: '晨检',
        workspace: '/repo/alpha',
        prompt: '检查构建',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 10_000,
        now: T0,
      })
      store.schedules.create({
        id: 's-2',
        title: '周报',
        workspace: '/repo/beta',
        prompt: '汇总提交',
        trigger: { kind: 'cron', expr: '0 18 * * 5', timezone: 'Asia/Shanghai' },
        status: 'paused',
        nextRunAt: T0 + 1_000,
        now: T0 + 1,
      })

      expect(s1.status).toBe('active')
      expect(s1.consecutiveFailures).toBe(0)
      expect(store.schedules.get('s-1')).toEqual(s1)
      expect(store.schedules.list({ workspace: '/repo/alpha' }).map((s) => s.id)).toEqual(['s-1'])
      expect(store.schedules.list({ status: 'paused' }).map((s) => s.id)).toEqual(['s-2'])
      expect(store.forWorkspace(['/repo/beta']).schedules.get('s-1')?.title).toBe('晨检')

      // paused 不进入 listDue / nextScheduledAt；excludeIds 支持跳过运行中/排队中的任务避免零延迟自旋。
      expect(store.schedules.nextScheduledAt()).toBe(T0 + 10_000)
      expect(store.schedules.nextScheduledAt([])).toBe(T0 + 10_000)
      expect(store.schedules.nextScheduledAt(['s-1'])).toBeNull()
      expect(store.schedules.nextScheduledAt(new Set(['s-1']))).toBeNull()
      store.schedules.create({
        id: 's-3',
        title: '晚间检查',
        workspace: '/repo/alpha',
        prompt: '检查日志',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 30_000,
        now: T0 + 2,
      })
      expect(store.schedules.nextScheduledAt(['s-1'])).toBe(T0 + 30_000)
      expect(store.schedules.nextScheduledAt(new Set(['s-1', 's-3']))).toBeNull()
      store.schedules.remove('s-3')
      expect(store.schedules.listDue(T0 + 9_999)).toEqual([])
      expect(store.schedules.listDue(T0 + 10_000).map((s) => s.id)).toEqual(['s-1'])

      const updated = store.schedules.update({
        id: 's-1',
        title: '晨间巡检',
        prompt: '检查构建与单测',
        nextRunAt: T0 + 20_000,
        now: T0 + 5,
      })
      expect(updated?.title).toBe('晨间巡检')
      expect(updated?.nextRunAt).toBe(T0 + 20_000)
      expect(store.schedules.update({ id: 'missing', title: 'x', now: T0 })).toBeUndefined()

      expect(store.schedules.remove('s-2')).toBe(true)
      expect(store.schedules.remove('s-2')).toBe(false)
      expect(store.schedules.get('s-2')).toBeUndefined()
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('schedule.model 创建/保留/更新与 schedule_runs 模型审计字段持久化', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      const noModel = store.schedules.create({
        id: 's-default',
        title: '默认档位任务',
        workspace: '/repo/alpha',
        prompt: '巡检',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      expect(noModel.model).toBeUndefined()

      const pinned = store.schedules.create({
        id: 's-pinned',
        title: '指定模型任务',
        workspace: '/repo/alpha',
        prompt: '深度分析',
        trigger: { kind: 'interval', everyMs: 60_000 },
        model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      expect(pinned.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

      // update 省略 model 时保留原配置
      const titleOnly = store.schedules.update({ id: 's-pinned', title: '深度分析 v2', now: T0 + 1 })
      expect(titleOnly?.model).toEqual({ choice: 'arcane', reasoning: { mode: 'level', level: 'high' } })

      // update 显式传新 model 时覆盖
      const modelChanged = store.schedules.update({ id: 's-pinned', model: { choice: 'spell' }, now: T0 + 2 })
      expect(modelChanged?.model).toEqual({ choice: 'spell' })

      store.createSession('sess-audit', T0 + 3)
      const started = store.schedules.recordRunStart({
        id: 'run-audit',
        scheduleId: 's-pinned',
        sessionId: 'sess-audit',
        scheduledFor: T0 + 3,
        startedAt: T0 + 3,
        modelChoice: 'spell',
        modelProvider: 'main',
        modelName: 'deepseek-v4-pro',
      })
      expect(started).toMatchObject({
        modelChoice: 'spell',
        modelProvider: 'main',
        modelName: 'deepseek-v4-pro',
      })
      expect(store.schedules.getRun('run-audit')).toMatchObject({
        modelChoice: 'spell',
        modelProvider: 'main',
        modelName: 'deepseek-v4-pro',
      })
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })
})

describe('ScheduleStore · 运行生命周期、熔断与恢复', () => {
  test('连续失败 3 次自动熔断为 faulted，interrupted 不累加，成功清零，double finish 幂等', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-cb',
        title: '易错任务',
        workspace: '/repo/alpha',
        prompt: '执行检查',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })

      // 第 1 次失败
      store.schedules.recordRunStart({ id: 'r-1', scheduleId: 's-cb', sessionId: 'sess-1', scheduledFor: T0, startedAt: T0 + 1 })
      const f1 = store.schedules.finishRun({ runId: 'r-1', outcome: 'failed', endedAt: T0 + 2, error: 'err1', nextRunAt: T0 + 120_000 })
      expect(f1?.schedule?.status).toBe('active')
      expect(f1?.schedule?.consecutiveFailures).toBe(1)

      // 重复 finish 幂等，不二次计数
      const dup = store.schedules.finishRun({ runId: 'r-1', outcome: 'failed', endedAt: T0 + 3, error: 'err-dup' })
      expect(dup?.schedule?.consecutiveFailures).toBe(1)
      expect(dup?.run.error).toBe('err1')

      // interrupted 不计入失败次数
      store.schedules.recordRunStart({ id: 'r-int', scheduleId: 's-cb', sessionId: 'sess-int', scheduledFor: T0 + 10, startedAt: T0 + 11 })
      const interrupted = store.schedules.recoverInterruptedRuns(T0 + 12, '引擎重启')
      expect(interrupted).toHaveLength(1)
      expect(interrupted[0]?.outcome).toBe('interrupted')
      expect(store.schedules.get('s-cb')?.consecutiveFailures).toBe(1)

      // 第 2 次失败后成功 → 清零
      store.schedules.recordRunStart({ id: 'r-2', scheduleId: 's-cb', sessionId: 'sess-2', scheduledFor: T0 + 20, startedAt: T0 + 21 })
      expect(store.schedules.finishRun({ runId: 'r-2', outcome: 'failed', endedAt: T0 + 22, error: 'err2' })?.schedule?.consecutiveFailures).toBe(2)

      store.schedules.recordRunStart({ id: 'r-ok', scheduleId: 's-cb', sessionId: 'sess-ok', scheduledFor: T0 + 30, startedAt: T0 + 31 })
      const ok = store.schedules.finishRun({ runId: 'r-ok', outcome: 'succeeded', endedAt: T0 + 32, summary: '恢复正常' })
      expect(ok?.schedule?.consecutiveFailures).toBe(0)
      expect(ok?.schedule?.lastRunSummary).toBe('恢复正常')

      // 连续 3 次失败 → 自动 faulted 并清空 nextRunAt
      for (let i = 1; i <= 3; i += 1) {
        const rid = `r-fail-${i}`
        store.schedules.recordRunStart({ id: rid, scheduleId: 's-cb', sessionId: `sess-fail-${i}`, scheduledFor: T0 + 100 + i, startedAt: T0 + 100 + i })
        const res = store.schedules.finishRun({ runId: rid, outcome: 'failed', endedAt: T0 + 200 + i, error: `boom-${i}` })
        if (i < 3) {
          expect(res?.schedule?.status).toBe('active')
          expect(res?.schedule?.consecutiveFailures).toBe(i)
        } else {
          expect(res?.schedule?.status).toBe('faulted')
          expect(res?.schedule?.consecutiveFailures).toBe(3)
          expect(res?.schedule?.nextRunAt).toBeNull()
        }
      }

      // 恢复 faulted 任务时自动清零失败计数
      const resumed = store.schedules.setStatus('s-cb', 'active', T0 + 500_000, T0 + 300)
      expect(resumed?.status).toBe('active')
      expect(resumed?.consecutiveFailures).toBe(0)
      expect(resumed?.nextRunAt).toBe(T0 + 500_000)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('recordTerminalRun 写入过期单次任务报告到收件箱并更新为 completed', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-once',
        title: '一次性提醒',
        workspace: '/repo/alpha',
        prompt: '检查发布',
        trigger: { kind: 'once', runAt: T0 },
        nextRunAt: T0,
        now: T0 - 60_000,
      })

      const res = store.schedules.recordTerminalRun({
        id: 'r-expired',
        scheduleId: 's-once',
        sessionId: 'sess-expired',
        scheduledFor: T0,
        at: T0 + 3_600_000,
        outcome: 'interrupted',
        error: '超过 15 分钟宽限窗口，未执行',
        nextStatus: 'completed',
        nextRunAt: null,
      })

      expect(res.schedule?.status).toBe('completed')
      expect(res.schedule?.nextRunAt).toBeNull()
      expect(res.schedule?.lastRunOutcome).toBe('interrupted')
      expect(res.run.inboxStatus).toBe('unread')
      expect(store.schedules.countUnread()).toBe(1)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('recordTerminalRun 在连续 failed 达到阈值时同样熔断为 faulted 并清空 nextRunAt', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-term-cb',
        title: '终态熔断测试',
        workspace: '/repo/alpha',
        prompt: '检查',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })

      for (let i = 1; i <= 3; i += 1) {
        const res = store.schedules.recordTerminalRun({
          id: `rt-${i}`,
          scheduleId: 's-term-cb',
          sessionId: `sess-rt-${i}`,
          scheduledFor: T0 + i,
          at: T0 + 10 + i,
          outcome: 'failed',
          error: `fail-${i}`,
        })
        if (i < 3) {
          expect(res.schedule?.status).toBe('active')
          expect(res.schedule?.consecutiveFailures).toBe(i)
        } else {
          expect(res.schedule?.status).toBe('faulted')
          expect(res.schedule?.consecutiveFailures).toBe(3)
          expect(res.schedule?.nextRunAt).toBeNull()
        }
      }
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })
})

describe('ScheduleStore · Inbox 隔离、归档与原子晋升', () => {
  test('unpromotedScheduleSessionIds、setInboxStatus 与幂等 promoteSessionRun', async () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-inbox',
        title: '日报',
        workspace: '/repo/alpha',
        prompt: '生成日报',
        trigger: { kind: 'cron', expr: '0 18 * * *', timezone: 'UTC' },
        nextRunAt: T0 + 86_400_000,
        now: T0,
      })
      store.createSession('sess-a', T0 + 1)
      store.createSession('sess-b', T0 + 2)
      store.schedules.recordRunStart({ id: 'r-a', scheduleId: 's-inbox', sessionId: 'sess-a', scheduledFor: T0, startedAt: T0 + 1 })
      store.schedules.recordRunStart({ id: 'r-b', scheduleId: 's-inbox', sessionId: 'sess-b', scheduledFor: T0, startedAt: T0 + 2 })

      expect(store.schedules.countUnread()).toBe(2)
      expect(store.schedules.unpromotedScheduleSessionIds()).toEqual(['sess-b', 'sess-a'])
      expect(store.schedules.getRunBySession('sess-a')?.id).toBe('r-a')
      expect(store.schedules.listRuns({ scheduleId: 's-inbox', limit: 1 }).map((r) => r.id)).toEqual(['r-b'])

      // 归档不影响隔离（仍在 unpromoted 中），但减少 unreadCount
      const archived = store.schedules.setInboxStatus('r-a', 'archived')
      expect(archived?.inboxStatus).toBe('archived')
      expect(store.schedules.countUnread()).toBe(1)
      expect(store.schedules.unpromotedScheduleSessionIds()).toEqual(['sess-b', 'sess-a'])

      // 普通会话晋升返回 promoted: false
      expect(store.schedules.promoteSessionRun('normal-session', T0 + 10)).toEqual({ promoted: false })

      // 首次晋升原子生效且不可逆
      const first = store.schedules.promoteSessionRun('sess-a', T0 + 10)
      expect(first.promoted).toBe(true)
      expect(first.run?.inboxStatus).toBe('promoted')
      expect(first.run?.promotedAt).toBe(T0 + 10)
      expect(store.schedules.unpromotedScheduleSessionIds()).toEqual(['sess-b'])

      // 再次晋升幂等，不覆盖 promotedAt
      const second = store.schedules.promoteSessionRun('sess-a', T0 + 999)
      expect(second.promoted).toBe(false)
      expect(second.run?.promotedAt).toBe(T0 + 10)

      // setInboxStatus 不会将 promoted 降级回 unread / archived
      expect(store.schedules.setInboxStatus('r-a', 'unread')?.inboxStatus).toBe('promoted')
      expect(store.schedules.setInboxStatus('r-a', 'archived')?.inboxStatus).toBe('promoted')

      // 为未晋升会话 sess-b 写入条目、事件、输入、轮次、目标与未读通知，确认删除调度时一并清理而不泄露到 /resume 或通知列表。
      const svcB = store.serviceFor('sess-b')
      const turnB = svcB.allocateTurn(T0 + 2)
      svcB.beginStep(turnB, T0 + 2)
      svcB.appendEntry({ kind: 'user', turn: turnB, content: { text: '未晋升报告' }, at: T0 + 2 })
      svcB.appendEvent({ id: svcB.nextId(), session: 'sess-b', turn: turnB, at: T0 + 2, kind: 'turn.start', data: {} })
      svcB.inputs.accept({ text: '待处理', ref: 'r-pending-b' }, T0 + 2)
      store.goal.setGoal('sess-b', { text: 'g', setAt: T0 + 2 })
      store.attention.put({ id: 'n-b', session: 'sess-b', kind: 'done', fact: 'ok', at: T0 + 2, unread: true, deliveredTo: ['local'] })

      // 删除调度会清理 schedule_runs 与未晋升会话，但完整保留已晋升的 sessions 记录。
      expect(store.schedules.remove('s-inbox')).toBe(true)
      expect(store.schedules.listRuns({ scheduleId: 's-inbox' })).toEqual([])
      expect(store.hasSession('sess-a')).toBe(true)
      expect(store.hasSession('sess-b')).toBe(false)
      expect(store.hasEntries('sess-b')).toBe(false)
      expect(store.attention.list()).toEqual([])
      expect(store.goal.getGoal('sess-b')).toBeNull()
      expect((await store.listSessions()).map((s) => s.id)).toEqual(['sess-a'])

      // 模拟删除后执行者退出前迟到写入 turn.end 复活幽灵会话：purgeUnpromotedSession 收尾清除且不影响已存在 run 记录。
      store.serviceFor('sess-b').appendEvent({
        id: store.serviceFor('sess-b').nextId(),
        session: 'sess-b',
        turn: null,
        at: T0 + 20,
        kind: 'turn.end',
        data: { reason: 'aborted' },
      })
      expect(store.hasSession('sess-b')).toBe(true)
      expect(store.schedules.purgeUnpromotedSession('sess-b')).toBe(true)
      expect(store.hasSession('sess-b')).toBe(false)
      expect((await store.listSessions()).map((s) => s.id)).toEqual(['sess-a'])

      // 对仍在 schedule_runs 中存在的会话（如已晋升运行），purgeUnpromotedSession 拒绝删除。
      store.schedules.create({
        id: 's-keep',
        title: '保留',
        workspace: '/repo/alpha',
        prompt: 'p',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      store.createSession('sess-keep', T0 + 30)
      store.schedules.recordRunStart({ id: 'r-keep', scheduleId: 's-keep', sessionId: 'sess-keep', scheduledFor: T0, startedAt: T0 + 30 })
      store.schedules.promoteSessionRun('sess-keep', T0 + 31)
      expect(store.schedules.purgeUnpromotedSession('sess-keep')).toBe(false)
      expect(store.hasSession('sess-keep')).toBe(true)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('finishRun 持久化 finalEntryId，重复 finishRun 幂等，promoteSessionRun 不覆写 finalEntryId', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-final',
        title: '锚定回复测试',
        workspace: '/repo/alpha',
        prompt: '生成总结',
        trigger: { kind: 'interval', everyMs: 60_000 },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      store.createSession('sess-final', T0)
      store.schedules.recordRunStart({
        id: 'r-final',
        scheduleId: 's-final',
        sessionId: 'sess-final',
        scheduledFor: T0,
        startedAt: T0 + 1,
      })
      expect(store.schedules.getRun('r-final')?.finalEntryId).toBeUndefined()

      const settled = store.schedules.finishRun({
        runId: 'r-final',
        outcome: 'succeeded',
        endedAt: T0 + 10,
        summary: '简短摘要',
        finalEntryId: 77,
      })
      expect(settled?.run.finalEntryId).toBe(77)

      // 重复 finishRun 幂等，不覆盖已落定的 finalEntryId
      const dup = store.schedules.finishRun({
        runId: 'r-final',
        outcome: 'succeeded',
        endedAt: T0 + 11,
        summary: '改写摘要',
        finalEntryId: 88,
      })
      expect(dup?.run.finalEntryId).toBe(77)

      // 晋升为普通会话后仍保留原落定的 finalEntryId
      const promoted = store.schedules.promoteSessionRun('sess-final', T0 + 20)
      expect(promoted.promoted).toBe(true)
      expect(promoted.run?.finalEntryId).toBe(77)
      expect(store.schedules.getRun('r-final')?.finalEntryId).toBe(77)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('损坏或非法形态的 model_json / model_choice 降级为 undefined，不崩溃 list/get/listRuns', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: WORKSPACE })
    try {
      store.schedules.create({
        id: 's-corrupt',
        title: '损坏模型 JSON 容错',
        workspace: '/repo/alpha',
        prompt: '检查',
        trigger: { kind: 'interval', everyMs: 60_000 },
        model: { choice: 'spell' },
        nextRunAt: T0 + 60_000,
        now: T0,
      })
      store.createSession('sess-corrupt', T0)
      store.schedules.recordRunStart({
        id: 'r-corrupt',
        scheduleId: 's-corrupt',
        sessionId: 'sess-corrupt',
        scheduledFor: T0,
        startedAt: T0,
        modelChoice: 'spell',
        modelProvider: 'main',
        modelName: 'm-spell',
      })
      const rawDb = new Database(store.paths.database)
      try {
        const badPayloads = [
          '{',
          '',
          'null',
          '[]',
          '123',
          '{}',
          '{"choice":"bad"}',
          '{"choice":"spell","extra":1}',
          '{"reasoning":{"mode":"bogus"}}',
          '{"choice":"spell","reasoning":{"mode":"level","level":"high","budgetTokens":100}}',
          '{"choice":"spell","reasoning":{"mode":"budget","budgetTokens":-1}}',
        ]
        for (const bad of badPayloads) {
          rawDb.query('UPDATE schedules SET model_json = ? WHERE id = ?').run(bad, 's-corrupt')
          expect(store.schedules.get('s-corrupt')?.model).toBeUndefined()
          expect(store.schedules.list().find(s => s.id === 's-corrupt')?.model).toBeUndefined()
        }
        rawDb.query('UPDATE schedule_runs SET model_choice = ? WHERE id = ?').run('invalid-tier', 'r-corrupt')
        const run = store.schedules.getRun('r-corrupt')
        expect(run?.modelChoice).toBeUndefined()
        expect(run?.modelProvider).toBe('main')
        expect(run?.modelName).toBe('m-spell')
      } finally {
        rawDb.close()
      }
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })
})
