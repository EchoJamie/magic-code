import { describe, expect, test } from 'bun:test'
import type { ScheduleRecord, ScheduleRunRecord } from '@magic/protocol'
import {
  SCHEDULE_TOOL_NAME,
  SCHEDULE_TOOL_NAMES,
  defineScheduleTool,
  type ScheduleToolHost,
  type ScheduleToolMutation,
  type ScheduleToolMutationResult,
} from '../../src/index.ts'

const T0 = 1_766_620_800_000

const SAMPLE_SCHEDULE: ScheduleRecord = {
  id: 'sched-1',
  title: '每日巡检',
  workspace: '/repo/alpha',
  prompt: '检查测试与依赖',
  trigger: { kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' },
  status: 'active',
  consecutiveFailures: 0,
  nextRunAt: T0 + 3_600_000,
  lastRunAt: T0 - 3_600_000,
  lastRunOutcome: 'succeeded',
  lastRunSummary: '全部通过',
  createdAt: T0 - 86_400_000,
  updatedAt: T0 - 3_600_000,
}

const SAMPLE_RUN: ScheduleRunRecord = {
  id: 'run-1',
  scheduleId: 'sched-1',
  sessionId: 'sess-run-1',
  scheduledFor: T0 - 3_600_000,
  startedAt: T0 - 3_600_000,
  endedAt: T0 - 3_590_000,
  outcome: 'succeeded',
  summary: '全部通过',
  error: null,
  inboxStatus: 'unread',
  promotedAt: null,
}

function makeHost(
  mutateImpl: (req: ScheduleToolMutation) => ScheduleToolMutationResult = () => ({ ok: true, schedule: SAMPLE_SCHEDULE }),
): { host: ScheduleToolHost; mutations: ScheduleToolMutation[]; listQueries: ({ readonly workspace?: string } | undefined)[] } {
  const mutations: ScheduleToolMutation[] = []
  const listQueries: ({ readonly workspace?: string } | undefined)[] = []
  return {
    mutations,
    listQueries,
    host: {
      list(query) {
        listQueries.push(query)
        return [SAMPLE_SCHEDULE]
      },
      inspect(id) {
        return id === SAMPLE_SCHEDULE.id ? { schedule: SAMPLE_SCHEDULE, runs: [SAMPLE_RUN] } : undefined
      },
      async mutate(req) {
        mutations.push(req)
        return mutateImpl(req)
      },
    },
  }
}

const CTX = { signal: undefined, onOutput: undefined }

describe('defineScheduleTool', () => {
  test('元信息：coordinatorOnly、明确说明写操作需用户显式确认', () => {
    const { host } = makeHost()
    const tool = defineScheduleTool(host)
    expect(tool.spec.name).toBe(SCHEDULE_TOOL_NAME)
    expect(SCHEDULE_TOOL_NAMES).toEqual(['schedule'])
    expect(tool.access?.coordinatorOnly).toBe(true)
    expect(tool.spec.summary).toContain('确认')
    expect((tool.spec.parameters as { description?: string }).description).toContain('确认')
  })

  test('list 与 inspect 只读查询不触发 mutate', async () => {
    const { host, mutations, listQueries } = makeHost()
    const tool = defineScheduleTool(host)

    const listArgs = tool.prepare({ action: 'list', workspace: '/repo/alpha' })
    const listRes = await tool.run(listArgs, CTX)
    expect(listRes.ok).toBe(true)
    expect(listRes.output).toContain('每日巡检')
    expect(listQueries).toEqual([{ workspace: '/repo/alpha' }])

    const inspectArgs = tool.prepare({ action: 'inspect', id: 'sched-1' })
    const inspectRes = await tool.run(inspectArgs, CTX)
    expect(inspectRes.ok).toBe(true)
    expect(inspectRes.output).toContain('检查测试与依赖')
    expect(inspectRes.output).toContain('run-1')

    const missingRes = await tool.run(tool.prepare({ action: 'inspect', id: 'missing' }), CTX)
    expect(missingRes.ok).toBe(false)
    expect(missingRes.output).toContain('missing')

    expect(mutations).toHaveLength(0)
  })

  test('create 使用 defaultWorkspace 兜底并将写变更委托给宿主确认', async () => {
    const { host, mutations } = makeHost()
    const tool = defineScheduleTool(host, { defaultWorkspace: '/repo/default' })

    const parsed = tool.prepare({
      action: 'create',
      title: '巡检',
      prompt: '跑测试',
      trigger: { kind: 'interval', everyMs: 60_000 },
    })
    const res = await tool.run(parsed, CTX)
    expect(res.ok).toBe(true)
    expect(res.output).toContain('已确认')
    expect(mutations).toEqual([
      {
        action: 'create',
        title: '巡检',
        workspace: '/repo/default',
        prompt: '跑测试',
        trigger: { kind: 'interval', everyMs: 60_000 },
      },
    ])
  })

  test('宿主取消写操作时返回失败且清晰说明取消', async () => {
    const { host } = makeHost(() => ({ ok: false, cancelled: true, reason: '用户取消了确认卡' }))
    const tool = defineScheduleTool(host)

    const res = await tool.run(tool.prepare({ action: 'delete', id: 'sched-1' }), CTX)
    expect(res.ok).toBe(false)
    expect(res.output).toContain('已取消')
    expect(res.output).toContain('用户取消了确认卡')
  })

  test('update / pause / resume / delete 参数校验与边界拒绝', () => {
    const { host } = makeHost()
    const tool = defineScheduleTool(host)

    expect(() => tool.prepare({ action: 'update', id: 'sched-1' })).toThrow(/至少需提供/)
    expect(() => tool.prepare({ action: 'create', title: 't', workspace: '/w', prompt: 'p', trigger: { kind: 'cron', expr: '* * *', timezone: 'UTC' } })).toThrow(/5 字段/)
    expect(() => tool.prepare({ action: 'create', title: 't', workspace: '/w', prompt: 'p', trigger: { kind: 'interval', everyMs: 0 } })).toThrow(/everyMs.*1000/)
    expect(() => tool.prepare({ action: 'create', title: 't', workspace: '/w', prompt: 'p', trigger: { kind: 'interval', everyMs: 999 } })).toThrow(/everyMs.*1000/)
    expect(() => tool.prepare({ action: 'create', title: 't', workspace: '/w', prompt: 'p', trigger: { kind: 'once', runAt: -1 } })).toThrow(/runAt/)
    expect(() => tool.prepare({ action: 'pause', id: 'sched-1', extra: true })).toThrow(/不支持的参数键/)
    expect(() => tool.prepare({ action: 'bogus' })).toThrow(/不支持的 schedule action/)

    expect(tool.prepare({ action: 'pause', id: 'sched-1' })).toEqual({ action: 'pause', id: 'sched-1' })
    expect(tool.prepare({ action: 'resume', id: 'sched-1' })).toEqual({ action: 'resume', id: 'sched-1' })
    expect(tool.prepare({ action: 'update', id: 'sched-1', prompt: '新提示词' })).toEqual({
      action: 'update',
      id: 'sched-1',
      prompt: '新提示词',
    })
  })

  test('create/update 支持可选 model 参数，并校验非法字段；list/inspect 展示模型与运行审计信息', async () => {
    const scheduleWithModel: ScheduleRecord = {
      ...SAMPLE_SCHEDULE,
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
    }
    const runWithAudit: ScheduleRunRecord = {
      ...SAMPLE_RUN,
      modelChoice: 'arcane',
      modelProvider: 'ds',
      modelName: 'deepseek-reasoner',
    }
    const mutations: ScheduleToolMutation[] = []
    const tool = defineScheduleTool({
      list: () => [scheduleWithModel],
      inspect: () => ({ schedule: scheduleWithModel, runs: [runWithAudit] }),
      mutate: async (req) => {
        mutations.push(req)
        return { ok: true, schedule: scheduleWithModel }
      },
    }, { defaultWorkspace: '/repo/default' })

    const createParsed = tool.prepare({
      action: 'create',
      title: '深度周报',
      prompt: '总结风险',
      trigger: { kind: 'interval', everyMs: 60_000 },
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
    })
    await tool.run(createParsed, CTX)
    expect(mutations[0]).toEqual({
      action: 'create',
      title: '深度周报',
      workspace: '/repo/default',
      prompt: '总结风险',
      trigger: { kind: 'interval', everyMs: 60_000 },
      model: { choice: 'arcane', reasoning: { mode: 'level', level: 'high' } },
    })

    // update 仅传 model 合法
    const updateParsed = tool.prepare({
      action: 'update',
      id: 'sched-1',
      model: { choice: 'spell' },
    })
    expect(updateParsed).toEqual({ action: 'update', id: 'sched-1', model: { choice: 'spell' } })

    // 校验非法 model 参数
    expect(() => tool.prepare({ action: 'update', id: 'sched-1', model: {} })).toThrow(/至少需指定/)
    expect(() => tool.prepare({ action: 'update', id: 'sched-1', model: { choice: 'invalid' } })).toThrow(/cantrip \/ spell \/ arcane/)
    expect(() => tool.prepare({ action: 'update', id: 'sched-1', model: { choice: 'spell', extra: 1 } })).toThrow(/不支持的参数键/)
    expect(() => tool.prepare({ action: 'update', id: 'sched-1', model: { choice: 'spell', reasoning: { mode: 'level', level: 'high', budgetTokens: 1000 } } })).toThrow(/不接受 budgetTokens/)
    expect(() => tool.prepare({ action: 'update', id: 'sched-1', model: { choice: 'spell', reasoning: { mode: 'budget', budgetTokens: 1000, level: 'high' } } })).toThrow(/不接受 level/)

    // list / inspect 展示配置模型与运行实际模型
    const listRes = await tool.run(tool.prepare({ action: 'list' }), CTX)
    expect(listRes.output).toContain('model=arcane:reasoning=high')
    const inspectRes = await tool.run(tool.prepare({ action: 'inspect', id: 'sched-1' }), CTX)
    expect(inspectRes.output).toContain('model=arcane:ds/deepseek-reasoner')
  })

  test('writable=false 时标为只读并拒绝全部写操作', () => {
    const { host } = makeHost()
    const tool = defineScheduleTool(host, { writable: false })
    expect(tool.spec.readOnly).toBe(true)
    expect(tool.prepare({ action: 'list' })).toEqual({ action: 'list' })
    expect(tool.prepare({ action: 'inspect', id: 'sched-1' })).toEqual({ action: 'inspect', id: 'sched-1' })
    for (const action of ['create', 'update', 'pause', 'resume', 'delete']) {
      expect(() => tool.prepare({ action, id: 'sched-1', title: 't', workspace: '/w', prompt: 'p', trigger: { kind: 'interval', everyMs: 60_000 } })).toThrow(/禁止/)
    }
  })
})
