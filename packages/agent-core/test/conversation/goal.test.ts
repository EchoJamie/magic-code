import { describe, expect, test } from 'bun:test'
import type { GoalObject, GoalVerdict, KernelEvent, SessionId } from '@magic/protocol'
import { MECHANISM_WAIT_HOOK_ORDER, createAgentHooks, type GoalStore, type ModelGateway, type ModelRequest, type ModelResult } from '@magic/agent-core'
import { createGoalGate, TRAJECTORY_AFTER } from '../../src/conversation/goal.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import { makeStage, waitUntilIdle } from './support/harness.ts'

function memoryGoalStore(): GoalStore {
  const goals = new Map<SessionId, GoalObject>()
  const verdicts = new Map<SessionId, GoalVerdict[]>()
  return {
    getGoal: session => goals.get(session) ?? null,
    setGoal: (session, goal) => {
      const status = goal.status ?? 'active'
      const elapsedMs = goal.elapsedMs ?? 0
      const activeSince = goal.activeSince !== undefined ? goal.activeSince : (status === 'active' ? goal.setAt : null)
      goals.set(session, { text: goal.text, setAt: goal.setAt, status, elapsedMs, activeSince })
      verdicts.set(session, [])
    },
    pauseGoal: (session, at) => {
      const current = goals.get(session)
      if (!current || current.status !== 'active') return current ?? null
      const next: GoalObject = { ...current, status: 'paused', elapsedMs: current.elapsedMs + Math.max(0, at - (current.activeSince ?? at)), activeSince: null }
      goals.set(session, next)
      return next
    },
    resumeGoal: (session, at) => {
      const current = goals.get(session)
      if (!current || current.status !== 'paused') return current ?? null
      const next: GoalObject = { ...current, status: 'active', activeSince: at }
      goals.set(session, next)
      return next
    },
    finishGoal: (session, at) => {
      const current = goals.get(session)
      if (!current || current.status === 'done') return current ?? null
      const next: GoalObject = { ...current, status: 'done', elapsedMs: current.status === 'active' ? current.elapsedMs + Math.max(0, at - (current.activeSince ?? at)) : current.elapsedMs, activeSince: null }
      goals.set(session, next)
      return next
    },
    clearGoal: session => {
      goals.delete(session)
      verdicts.delete(session)
    },
    appendVerdict: (session, verdict) => {
      const list = verdicts.get(session) ?? []
      list.push(verdict)
      verdicts.set(session, list)
    },
    verdictsSince: (session, sinceAt) => (verdicts.get(session) ?? []).filter(v => v.at >= sinceAt),
  }
}

function scriptGateway(
  responder: (request: ModelRequest, index: number) => { readonly text?: string; readonly fail?: boolean; readonly incomplete?: boolean },
): { readonly gateway: ModelGateway; readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  return {
    requests,
    gateway: {
      stream(request) {
        const index = requests.length
        requests.push(request)
        const reply = responder(request, index)
        const events: KernelEvent[] = reply.fail === true
          ? [{ kind: 'model.error', data: { message: '合成失败' } } as KernelEvent]
          : [{ kind: 'model.delta', data: { channel: 'text', text: reply.text ?? '' } } as KernelEvent]
        const result: ModelResult = reply.fail === true
          ? { finishReason: 'error', complete: false }
          : { finishReason: 'stop', complete: reply.incomplete !== true }
        return {
          events: (async function* () { for (const event of events) yield event })(),
          result: Promise.resolve(result),
        }
      },
    },
  }
}

function messageText(msg: ModelRequest['messages'][number]): string {
  return 'content' in msg ? String(msg.content) : ''
}

describe('A4 · createGoalGate 真实判决器环回测试', () => {
  test('提示词已删除第零问（v1.8），按三问正确解析 continue / done / needs-you', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'user', content: { text: '重构模块' }, at: 1 })
    const answers = [
      '{"verdict":"continue","reason":"继续推进剩余 3 项"}',
      '{"verdict":"end","cause":"needs-you","reason":"等你对方案 A/B 取舍"}',
      '{"verdict":"end","cause":"done","reason":"全部测试通过，目标达成"}',
      '{"verdict":"continue","reason":"补充回归测试"}',
    ]
    const { gateway, requests } = scriptGateway((_req, i) => ({ text: answers[i] }))
    const store = memoryGoalStore()
    let nowMs = 100
    const gate = createGoalGate({
      session: 'test-session' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => (nowMs += 100),
    })

    // 未设 goal 时不判
    expect(await gate.onTurnSettled()).toBeUndefined()

    gate.setGoal('完成重构')

    // 1. 伪等待 → continue（保持 active）
    stage.records.appendEntry({ kind: 'assistant', content: { text: '主体完成，剩余 3 项要继续吗' }, at: 2 })
    const v1 = await gate.onTurnSettled()
    expect(v1).toMatchObject({ verdict: 'continue', reason: '继续推进剩余 3 项' })
    expect(gate.current()?.status).toBe('active')
    const sys = messageText(requests[0]!.messages[0]!)
    expect(sys).not.toContain('第零问')
    expect(sys).toContain('第一问')

    // 2. 真等待 → end/needs-you（等待期间仍保持 active 计时不停表）
    stage.records.appendEntry({ kind: 'assistant', content: { text: '两条路线已列出，等你选 A 或 B' }, at: 3 })
    const v2 = await gate.onTurnSettled()
    expect(v2).toMatchObject({ verdict: 'end', cause: 'needs-you', reason: '等你对方案 A/B 取舍' })
    expect(gate.current()?.status).toBe('active')
    expect(gate.current()?.activeSince).not.toBeNull()

    // pause 仅冻结计时，resume 续跑计时
    const paused = gate.pauseGoal()
    expect(paused?.status).toBe('paused')
    expect(paused?.elapsedMs).toBeGreaterThan(0)
    expect(paused?.activeSince).toBeNull()
    expect(await gate.onTurnSettled()).toBeUndefined()
    const resumed = gate.resumeGoal()
    expect(resumed?.status).toBe('active')
    expect(resumed?.elapsedMs).toBe(paused?.elapsedMs)
    expect(resumed?.activeSince).not.toBeNull()

    // 3. 声称完成且闭合 → end/done（状态切为 done 并冻结计时）
    stage.records.appendEntry({ kind: 'assistant', content: { text: '重构完成，全部测试通过' }, at: 4 })
    const v3 = await gate.onTurnSettled()
    expect(v3).toMatchObject({ verdict: 'end', cause: 'done', reason: '全部测试通过，目标达成' })
    expect(gate.current()?.status).toBe('done')
    expect(gate.current()?.activeSince).toBeNull()
    expect(await gate.onTurnSettled()).toBeUndefined()

    // 4. 新目标后声称完成但未闭合 → continue
    gate.setGoal('补充单测')
    stage.records.appendEntry({ kind: 'assistant', content: { text: '代码改好了，还没跑测试' }, at: 5 })
    const v4 = await gate.onTurnSettled()
    expect(v4).toMatchObject({ verdict: 'continue', reason: '补充回归测试' })
  })

  test('判决器调用失败或返回无法解析文本时保守收束为 end/needs-you，不伪造继续', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'assistant', content: { text: '干了一半' }, at: 2 })
    const { gateway } = scriptGateway((_req, i) => i === 0 ? { fail: true } : { text: '完全无关的乱码输出' })
    const gate = createGoalGate({
      session: 'test-session' as SessionId,
      gateway,
      goal: memoryGoalStore(),
      records: stage.records,
      now: () => 500,
    })
    gate.setGoal('目标')

    const failed = await gate.onTurnSettled()
    expect(failed?.verdict).toBe('end')
    expect(failed?.cause).toBe('needs-you')

    const unparsed = await gate.onTurnSettled()
    expect(unparsed?.verdict).toBe('end')
    expect(unparsed?.cause).toBe('needs-you')
  })

  test('连续 TRAJECTORY_AFTER 次 continue 后触发轨迹判退出；clearGoal 与换目标清空记录', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'assistant', content: { text: '推进中' }, at: 2 })
    const { gateway, requests } = scriptGateway((req) => {
      const userPrompt = messageText(req.messages[1]!)
      if (userPrompt.includes('轨迹判：连续多轮继续')) {
        return { text: '{"verdict":"end","cause":"needs-you","reason":"多轮原地打转，请介入"}' }
      }
      return { text: '{"verdict":"continue","reason":"再试一步"}' }
    })
    const store = memoryGoalStore()
    let tick = 100
    const gate = createGoalGate({
      session: 'test-session' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => ++tick,
    })

    gate.setGoal('旧目标')
    for (let i = 0; i < TRAJECTORY_AFTER - 1; i++) {
      const v = await gate.onTurnSettled()
      expect(v?.verdict).toBe('continue')
    }
    // 换目标重置记录——计数重新归零
    gate.setGoal('新目标')
    expect(store.verdictsSince('test-session' as SessionId, 0)).toHaveLength(0)

    for (let i = 0; i < TRAJECTORY_AFTER - 1; i++) {
      const v = await gate.onTurnSettled()
      expect(v?.verdict).toBe('continue')
    }
    // 第 TRAJECTORY_AFTER 次单轮判仍为 continue，随即追加一次轨迹判并返回 end/needs-you
    const exited = await gate.onTurnSettled()
    expect(exited).toMatchObject({ verdict: 'end', cause: 'needs-you', reason: '多轮原地打转，请介入' })
    expect(messageText(requests.at(-1)!.messages[1]!)).toContain('轨迹判：连续多轮继续')

    gate.stopGoal()
    expect(gate.current()).toBeNull()
    expect(await gate.onTurnSettled()).toBeUndefined()
  })
})

describe('ConversationSession：/goal 机制性等待让出豁免', () => {
  test('存在运行中后台命令或运行中 worker 时，轮末跳过 /goal 判决', async () => {
    const stage = makeStage({ turns: [{ text: '启动后台并等待' }, { text: 'worker 已派出，等待结果' }] })
    let judgeCalls = 0
    const continuationGateway: ModelGateway = {
      stream() {
        judgeCalls++
        return scriptGateway(() => ({ text: '{"verdict":"continue","reason":"不应触发"}' })).gateway.stream({ messages: [] }, {})
      },
    }
    const store = memoryGoalStore()
    let bgRunning = [{ command: 'sleep 10' }]
    let workerState: 'working' | 'waiting' = 'working'
    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collabForSession: () => ({ collabId: 'test-session', self: { name: 'coordinator', sessionId: 'test-session' } }),
        listMembers: () => [
          { collabId: 'test-session', name: 'coordinator', sessionId: 'test-session', state: 'working' },
          { collabId: 'test-session', name: 'worker-1', sessionId: 'worker-s', state: workerState },
        ],
      },
    } as never
    const hooks = createAgentHooks()
    hooks.register('beforeIdle', {
      id: 'test.background-wait',
      tier: 'builtin',
      order: MECHANISM_WAIT_HOOK_ORDER,
      run() {
        return bgRunning.length > 0
          ? { action: 'stop', status: 'rejected', reason: 'background-wait' }
          : { action: 'continue' }
      },
    })
    const session = createConversationSession({
      session: 'test-session',
      prompt: stage.promptVars,
      gateway: stage.gateway,
      continuationGateway,
      tools: stage.toolDomain,
      records,
      sink: stage.sink,
      stamper: stage.stamper,
      goal: store,
      hooks,
    })
    session.setGoal({ action: 'set', text: '完成长程任务' })

    // 场景 1：后台命令运行中 → 跳过 /goal
    session.submit({ text: '开始' })
    await waitUntilIdle(stage.sink)
    expect(judgeCalls).toBe(0)

    // 场景 2：后台命令结束，但协调者仍有在途 working worker → 仍跳过 /goal
    bgRunning = []
    session.submit({ text: '下一步' })
    await waitUntilIdle(stage.sink)
    expect(judgeCalls).toBe(0)

    workerState = 'waiting'
  })

  test('解耦 workGraph：/goal 判决器薄事实标签不再耦合工作图进度，仅保留真实工具轨迹', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'user', content: { text: '推进多步任务' }, at: 1 })
    stage.records.appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'c1', name: 'exec', args: {} }, at: 2 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '已跑完检查' }, at: 3 })
    const { gateway, requests } = scriptGateway(() => ({
      text: '{"verdict":"continue","reason":"继续补全剩余步骤"}',
    }))
    const store = memoryGoalStore()
    let tick = 100
    const gate = createGoalGate({
      session: 'coord-session' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => ++tick,
    })
    gate.setGoal('秘密托管目标文案')
    const verdict = await gate.onTurnSettled()
    expect(verdict?.verdict).toBe('continue')
    const judgePrompt = messageText(requests[0]!.messages[1]!)
    expect(judgePrompt).not.toContain('工作图：')
    expect(judgePrompt).toContain('工具：exec')
  })

  test('异步判决期间若外部执行 pause/stop，判决返回后不覆盖状态也不续跑', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'assistant', content: { text: '干完一轮' }, at: 2 })
    const store = memoryGoalStore()
    let gateRef!: ReturnType<typeof createGoalGate>
    const gateway: ModelGateway = {
      stream() {
        gateRef.pauseGoal()
        return scriptGateway(() => ({ text: '{"verdict":"continue","reason":"不应生效"}' })).gateway.stream({ messages: [] }, {})
      },
    }
    let tick = 100
    gateRef = createGoalGate({
      session: 'race-s' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => (tick += 50),
    })
    gateRef.setGoal('竞态安全测试')
    expect(await gateRef.onTurnSettled()).toBeUndefined()
    expect(gateRef.current()?.status).toBe('paused')
    expect(store.verdictsSince('race-s' as SessionId, 0)).toHaveLength(0)
  })

  test('轨迹判退出：连续 TRAJECTORY_AFTER 次 continue 后触发轨迹判，判原地打转即 end/needs-you 退出', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'user', content: { text: '修复疑难缺陷' }, at: 1 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '仍在尝试' }, at: 2 })
    let callCount = 0
    const { gateway, requests } = scriptGateway(() => {
      callCount++
      // 前 TRAJECTORY_AFTER 次正常单轮判决都返回 continue；紧接着的轨迹判返回 end/needs-you
      if (callCount <= TRAJECTORY_AFTER) {
        return { text: `{"verdict":"continue","reason":"继续尝试第 ${callCount} 步"}` }
      }
      return { text: '{"verdict":"end","cause":"needs-you","reason":"多轮原地打转，请用户介入"}' }
    })
    const store = memoryGoalStore()
    let tick = 100
    const gate = createGoalGate({
      session: 'traj-stop' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => ++tick,
    })
    gate.setGoal('修好疑难 bug')

    for (let i = 0; i < TRAJECTORY_AFTER - 1; i++) {
      expect((await gate.onTurnSettled())?.verdict).toBe('continue')
    }
    expect(requests).toHaveLength(TRAJECTORY_AFTER - 1)

    // 第 TRAJECTORY_AFTER 次 continue 触发轨迹判，随后判原地打转退出
    const finalVerdict = await gate.onTurnSettled()
    expect(requests).toHaveLength(TRAJECTORY_AFTER + 1)
    expect(messageText(requests.at(-1)!.messages[1]!)).toContain('轨迹判：连续多轮继续')
    expect(finalVerdict).toMatchObject({
      verdict: 'end',
      cause: 'needs-you',
      reason: '多轮原地打转，请用户介入',
    })
  })

  test('轨迹判：判有进展时继续推进循环', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'user', content: { text: '迁移全部模块' }, at: 1 })
    let callCount = 0
    const { gateway } = scriptGateway(() => {
      callCount++
      if (callCount <= TRAJECTORY_AFTER) {
        return { text: '{"verdict":"continue","reason":"推进下一步"}' }
      }
      return { text: '{"verdict":"continue","reason":"正在收窄范围，确有实质进展"}' }
    })
    const store = memoryGoalStore()
    let tick = 100
    const gate = createGoalGate({
      session: 'traj-go' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => ++tick,
    })
    gate.setGoal('迁移全部模块')

    let last: Awaited<ReturnType<typeof gate.onTurnSettled>>
    for (let i = 0; i < TRAJECTORY_AFTER; i++) {
      last = await gate.onTurnSettled()
    }
    expect(last?.verdict).toBe('continue')
    expect(last?.reason).toContain('实质进展')
  })

  test('goalGate 判决在途时 interrupt 会取消信号且不塞入僵尸续跑输入', async () => {
    const stage = makeStage({ turns: [{ text: '首轮完成' }, { text: '不应执行' }] })
    const store = memoryGoalStore()
    let judgeStarted!: () => void
    const judgeInFlight = new Promise<void>(resolve => { judgeStarted = resolve })
    let releaseJudge!: () => void
    const judgeRelease = new Promise<void>(resolve => { releaseJudge = resolve })
    let seenSignal: AbortSignal | undefined
    const continuationGateway: ModelGateway = {
      stream(_request, options) {
        seenSignal = options?.signal
        judgeStarted()
        return {
          events: (async function* () {
            await judgeRelease
            yield { kind: 'model.delta', data: { channel: 'text', text: '{"verdict":"continue","reason":"僵尸续跑"}' } } as KernelEvent
          })(),
          result: judgeRelease.then(() => ({ finishReason: 'stop' as const, complete: true })),
        }
      },
    }
    const session = createConversationSession({
      session: 'goal-cancel-s',
      prompt: stage.promptVars,
      gateway: stage.gateway,
      continuationGateway,
      tools: stage.toolDomain,
      records: stage.records,
      sink: stage.sink,
      stamper: stage.stamper,
      goal: store,
    })
    session.setGoal({ action: 'set', text: '长程任务' })

    session.submit({ text: '开干' })
    await judgeInFlight
    expect(seenSignal?.aborted).toBe(false)

    session.interrupt()
    expect(seenSignal?.aborted).toBe(true)

    releaseJudge()
    await waitUntilIdle(stage.sink)

    expect(store.verdictsSince('goal-cancel-s', 0)).toHaveLength(0)
    expect(stage.gateway.requests).toHaveLength(1)
    expect(stage.records.entries.filter(e => e.kind === 'user')).toHaveLength(1)
  })
})
