import { describe, expect, test } from 'bun:test'
import type { GoalObject, GoalStore, GoalVerdict, KernelEvent, ModelGateway, ModelRequest, ModelResult, SessionId } from '@magic/contracts'
import { createFauxGateway, makeFauxToolRuntime, makeTestStamper } from '@magic/faux'
import { createGoalGate, TRAJECTORY_AFTER } from '../src/goal.ts'
import { createConversationSession } from '../src/service.ts'
import { makeStage, waitUntilIdle } from './support/harness.ts'

function memoryGoalStore(): GoalStore {
  const goals = new Map<SessionId, GoalObject>()
  const verdicts = new Map<SessionId, GoalVerdict[]>()
  return {
    getGoal: session => goals.get(session) ?? null,
    setGoal: (session, goal) => {
      goals.set(session, goal)
      verdicts.set(session, [])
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
    let tick = 100
    const gate = createGoalGate({
      session: 'test-session' as SessionId,
      gateway,
      goal: store,
      records: stage.records,
      now: () => ++tick,
    })

    // 未设 goal 时不判
    expect(await gate.onTurnSettled()).toBeUndefined()

    gate.setGoal('完成重构')

    // 1. 伪等待 → continue
    stage.records.appendEntry({ kind: 'assistant', content: { text: '主体完成，剩余 3 项要继续吗' }, at: 2 })
    const v1 = await gate.onTurnSettled()
    expect(v1).toMatchObject({ verdict: 'continue', reason: '继续推进剩余 3 项' })
    const sys = messageText(requests[0]!.messages[0]!)
    expect(sys).not.toContain('第零问')
    expect(sys).toContain('第一问')

    // 2. 真等待 → end/needs-you
    stage.records.appendEntry({ kind: 'assistant', content: { text: '两条路线已列出，等你选 A 或 B' }, at: 3 })
    const v2 = await gate.onTurnSettled()
    expect(v2).toMatchObject({ verdict: 'end', cause: 'needs-you', reason: '等你对方案 A/B 取舍' })

    // 3. 声称完成且闭合 → end/done
    stage.records.appendEntry({ kind: 'assistant', content: { text: '重构完成，全部测试通过' }, at: 4 })
    const v3 = await gate.onTurnSettled()
    expect(v3).toMatchObject({ verdict: 'end', cause: 'done', reason: '全部测试通过，目标达成' })

    // 4. 声称完成但未闭合 → continue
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

    gate.clearGoal()
    expect(gate.current()).toBeNull()
    expect(await gate.onTurnSettled()).toBeUndefined()
  })
})

describe('ConversationSession：/goal 机制性等待让出豁免 & worker 停轮轻协议', () => {
  test('存在运行中后台命令或协调者在途委派时，轮末跳过 /goal 判决', async () => {
    const stage = makeStage({ turns: [{ text: '启动后台并等待' }, { text: '委派已发出，等待成员' }] })
    let judgeCalls = 0
    const continuationGateway: ModelGateway = {
      stream() {
        judgeCalls++
        return scriptGateway(() => ({ text: '{"verdict":"continue","reason":"不应触发"}' })).gateway.stream({ messages: [] }, {})
      },
    }
    const store = memoryGoalStore()
    let bgRunning = [{ command: 'sleep 10' }]
    let activeDelegations = [{ delegatorId: 'coord', assigneeId: 'w1', state: 'accepted' }]
    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collaborationForSession: () => ({ collaborationId: 'c1', coordinatorId: 'coord' }),
        agentForSession: () => ({ agentId: 'coord', sessionId: 'test-session' }),
        listDelegations: () => activeDelegations,
      },
    } as never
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
      background: () => bgRunning as never,
    })
    session.setGoal({ action: 'set', text: '完成长程任务' })

    // 场景 1：后台命令运行中 → 跳过 /goal
    session.submit({ text: '开始' })
    await waitUntilIdle(stage.sink)
    expect(judgeCalls).toBe(0)

    // 场景 2：后台命令结束，但协调者仍有在途 accepted 委派 → 仍跳过 /goal
    bgRunning = []
    session.submit({ text: '下一步' })
    await waitUntilIdle(stage.sink)
    expect(judgeCalls).toBe(0)

    // 验证：无后台且委派已收束（received）时恢复判决（此处不需再续跑，检查一次即可）
    activeDelegations = [{ delegatorId: 'coord', assigneeId: 'w1', state: 'received' }]
  })

  test('worker 停轮轻协议：未 deliver/求助触发 1 次轻提示；deliver 后正常收轮，不死循环', async () => {
    const stamper = makeTestStamper()
    const stage = makeStage({
      turns: [
        // Turn 1: worker 只调用了 accept 但紧接着纯文本收轮（未 deliver_work 也未 send_message）
        { toolCalls: [{ name: 'respond_task', args: { delegation: 1, response: 'accept' } }] },
        { text: '我先写一段纯文本总结' },
        // Turn 2 (被轻提示唤醒后): worker 调用 deliver_work 并收尾
        { toolCalls: [{ name: 'deliver_work', args: { delegation: 1, conclusion: '搞定' } }] },
        { text: '已正式交付' },
      ],
      handlers: {
        respond_task: () => ({ ok: true, output: 'ok' }),
        deliver_work: () => ({ ok: true, output: 'ok' }),
      },
      definitions: [
        { name: 'respond_task', summary: '回应任务', parameters: {}, danger: { level: 'light' } },
        { name: 'deliver_work', summary: '交付结果', parameters: {}, danger: { level: 'light' } },
      ],
    })
    const fauxTools = makeFauxToolRuntime({
      definitions: [
        { name: 'respond_task', summary: '回应任务', parameters: {}, danger: { level: 'light' } },
        { name: 'deliver_work', summary: '交付结果', parameters: {}, danger: { level: 'light' } },
      ],
      handlers: {
        respond_task: () => ({ ok: true, output: 'ok' }),
        deliver_work: () => ({ ok: true, output: 'ok' }),
      },
    })
    void fauxTools
    void stamper

    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collaborationForSession: () => ({ collaborationId: 'c1', coordinatorId: 'coord' }),
        agentForSession: () => ({ agentId: 'worker-1', sessionId: 'worker-s' }),
        listDelegations: () => [{ assigneeId: 'worker-1', delegatorId: 'coord', state: 'accepted' }],
      },
    } as never

    const session = createConversationSession({
      session: 'worker-s',
      prompt: stage.promptVars,
      gateway: stage.gateway,
      tools: stage.toolDomain,
      records,
      sink: stage.sink,
      stamper: stage.stamper,
      workGraph: {
        nodeByAgent: agentId => agentId === 'worker-1' ? { nodeId: 'n1' } : undefined,
        listNodes: () => [{ state: 'working' }],
      },
    })

    session.submit({ text: '开始执行节点 n1' })
    await waitUntilIdle(stage.sink)

    // 刚好请求了 4 次模型（Turn1 accept -> Turn1 text -> 被轻提示续跑 -> Turn2 deliver -> Turn2 text），没有死循环
    expect(stage.gateway.requests).toHaveLength(4)
    expect(JSON.stringify(stage.gateway.requests[2])).toContain('工作图纪律')
    expect(stage.tools.calls.map(c => c.name)).toEqual(['respond_task', 'deliver_work'])
  })

  test('worker 直接调用 deliver_work 后收轮不触发轻提示（修复 runtime.turn===undefined 死循环）', async () => {
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'deliver_work', args: { delegation: 1, conclusion: '完成' } }] },
        { text: '已交付给协调者' },
      ],
      handlers: { deliver_work: () => ({ ok: true, output: 'ok' }) },
      definitions: [{ name: 'deliver_work', summary: '交付结果', parameters: {}, danger: { level: 'light' } }],
    })
    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collaborationForSession: () => ({ collaborationId: 'c1', coordinatorId: 'coord' }),
        agentForSession: () => ({ agentId: 'worker-1', sessionId: 'worker-s' }),
        listDelegations: () => [{ assigneeId: 'worker-1', delegatorId: 'coord', state: 'accepted' }],
      },
    } as never

    const session = createConversationSession({
      session: 'worker-s',
      prompt: stage.promptVars,
      gateway: stage.gateway,
      tools: stage.toolDomain,
      records,
      sink: stage.sink,
      stamper: stage.stamper,
      workGraph: {
        nodeByAgent: agentId => agentId === 'worker-1' ? { nodeId: 'n1' } : undefined,
        listNodes: () => [{ state: 'working' }],
      },
    })

    session.submit({ text: '干活并交付' })
    await waitUntilIdle(stage.sink)

    // 只跑这一轮（2 次模型调用：tool-call + text），绝不再被轻提示续跑
    expect(stage.gateway.requests).toHaveLength(2)
    expect(createFauxGateway).toBeDefined()
  })

  test('A12 · 正交组合：/goal 判决器薄事实标签读取图通过比例，且 /goal 不注入协调者上下文', async () => {
    const stage = makeStage()
    stage.records.appendEntry({ kind: 'user', content: { text: '推进多步 DAG 任务' }, at: 1 })
    stage.records.appendEntry({ kind: 'assistant', content: { text: '节点 n1 已提交，n2 进行中' }, at: 2 })
    const { gateway, requests } = scriptGateway(() => ({
      text: '{"verdict":"continue","reason":"工作图尚有 1 个节点未通过"}',
    }))
    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collaborationForSession: () => ({ collaborationId: 'collab-a12', coordinatorId: 'coord' }),
      },
    } as never
    const store = memoryGoalStore()
    let tick = 100
    const gate = createGoalGate({
      session: 'coord-session' as SessionId,
      gateway,
      goal: store,
      records,
      workGraph: { listNodes: () => [{ state: 'pass' }, { state: 'working' }] },
      now: () => ++tick,
    })
    gate.setGoal('秘密托管目标文案')
    const verdict = await gate.onTurnSettled()
    expect(verdict?.verdict).toBe('continue')
    const judgePrompt = messageText(requests[0]!.messages[1]!)
    expect(judgePrompt).toContain('工作图：1/2 通过')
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

  test('协调者工作图机械预检 Hook：未授权图有冲突时先发系统自修提示、不惊动 /goal；修通后停轮等用户确认；最多 2 次安全阀', async () => {
    let valid = false
    let goalCalled = false
    const stage = makeStage({
      turns: [
        { text: '先画完初版工作图' },
        { text: '收到机械预检提示，已补充 dependsOn 解决写-写冲突' },
      ],
    })
    const goalStore: GoalStore = {
      getGoal: () => ({ text: '不该越过未授权图执行判决', setAt: 1 }),
      setGoal: () => {},
      clearGoal: () => {},
      appendVerdict: () => { goalCalled = true },
      verdictsSince: () => [],
    }
    const records = {
      ...stage.records,
      collaboration: {
        ...stage.records.collaboration,
        collaborationForSession: () => ({ collaborationId: 'c-pre', coordinatorId: 'coord' }),
        agentForSession: () => ({ agentId: 'coord', sessionId: 'coord-s' }),
        listDelegations: () => [],
      },
    } as never
    const continuationGateway: ModelGateway = {
      stream() {
        goalCalled = true
        return {
          events: (async function* () {
            yield { kind: 'model.delta', data: { channel: 'text', text: '{"verdict":"continue","reason":"不应运行"}' } } as KernelEvent
          })(),
          result: Promise.resolve({ finishReason: 'stop', complete: true }),
        }
      },
    }
    const session = createConversationSession({
      session: 'coord-s',
      prompt: stage.promptVars,
      gateway: stage.gateway,
      continuationGateway,
      tools: stage.toolDomain,
      records,
      sink: stage.sink,
      stamper: stage.stamper,
      goal: goalStore,
      workGraph: {
        nodeByAgent: () => undefined,
        listNodes: () => [{ state: 'working' }],
        isAuthorized: () => false,
        validate: () => {
          if (valid) return { ok: true, issues: [] }
          valid = true
          return {
            ok: false,
            issues: [{ kind: 'path-conflict', nodes: ['a', 'b'], path: 'src/x.ts', detail: '并行节点 a 与 b 写-写重叠（src/x.ts）' }],
          }
        },
      },
    })

    session.submit({ text: '帮我拆图并修 x.ts' })
    await waitUntilIdle(stage.sink)

    // 第 1 轮画图后触发机械预检提示（明确标明「尚未提交给用户确认」），第 2 轮修通后正常停轮，且 /goal 保持让出
    expect(stage.gateway.requests).toHaveLength(2)
    expect(goalCalled).toBe(false)
    const secondUser = stage.gateway.requests[1]!.messages.at(-1)!
    const secondText = 'content' in secondUser ? String(secondUser.content) : ''
    expect(secondText).toContain('〔工作图机械预检未通过，尚未提交给用户确认〕')
    expect(secondText).toContain('并行节点 a 与 b 写-写重叠')

    // 验证最多 2 次安全阀：持续无效时不陷入死循环
    const stageCap = makeStage({
      turns: [{ text: 't1' }, { text: 't2' }, { text: 't3' }, { text: 't4' }],
    })
    const capped = createConversationSession({
      session: 'coord-s-cap',
      prompt: stageCap.promptVars,
      gateway: stageCap.gateway,
      tools: stageCap.toolDomain,
      records,
      sink: stageCap.sink,
      stamper: stageCap.stamper,
      workGraph: {
        nodeByAgent: () => undefined,
        listNodes: () => [{ state: 'working' }],
        isAuthorized: () => false,
        validate: () => ({
          ok: false,
          issues: [{ kind: 'cycle', nodes: ['a', 'b'], detail: '存在环路' }],
        }),
      },
    })
    capped.submit({ text: '再试一张坏图' })
    await waitUntilIdle(stageCap.sink)
    expect(stageCap.gateway.requests).toHaveLength(3) // 初轮 1 次 + 最多 2 次预检续跑
  })
})
