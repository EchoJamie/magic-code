import { expect, test } from 'bun:test'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collaborationRuntime, requestText, spawnMember } from './run-work-coordination-fixture.ts'

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

test('Engine 无 TUI：只等待有限测试，完成自动进入原会话一次，常驻服务仍计数且不阻止结果通知', async () => {
  const f = await collaborationRuntime('u124-no-tui', call => {
    if (call.index === 0) return { tools: [
      { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
      { tool: 'exec', args: { description: '测试命令', command: `while [ ! -f ${quote(join(f.workspace, 'finish'))} ]; do sleep 0.02; done; printf TEST_DONE`, background: true } },
    ] }
    if (call.index === 1) return { tool: 'background_wait', args: { ids: ['bg-2'] } }
    return { text: '测试结果已经处理，服务继续运行。' }
  })
  try {
    f.client.send({ type: 'input.submit', text: '保留服务并等待测试' })
    await f.wait('后台等待', () => f.manager.runs().some(run => run.backgroundWaiting))
    expect(f.calls).toHaveLength(2)
    expect(f.manager.runs()[0]?.background).toBe(2)
    expect(f.store.attention.list()).toHaveLength(0)
    const session = f.session()!
    const before = f.shell.getView().background!
    expect(before.commands).toHaveLength(2)
    expect(before.commands.every(one => one.session === session && one.execution !== '')).toBe(true)
    const output = before.commands.find(one => one.id === 'bg-2')!.outputPath
    f.closeWindows()
    writeFileSync(join(f.workspace, 'finish'), '')
    await f.wait('原会话自动处理后结果通知', () => f.store.attention.list().some(one => one.kind === 'done'))
    expect(f.calls).toHaveLength(3)
    expect(requestText(f.calls[2])).toContain('后台命令跑完了')
    expect(readFileSync(output, 'utf8')).toBe('TEST_DONE')
    expect(f.manager.runs()[0]?.background).toBe(1)
    expect(f.manager.runs()[0]?.backgroundWaiting).toBeUndefined()
    const facts = f.store.serviceFor(session).inputs.list().filter(one => one.input.background !== undefined)
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ state: 'included', input: { notice: true, background: { id: 'bg-2', exit: 0 } } })
    expect(facts[0]?.ref).toBe(`background:${before.commands[1]!.execution}:bg-2`)
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 30000)

test('Engine 用户只停选定命令，过期或跨工作身份失败，停止事实解除等待而不冒充普通失败', async () => {
  const f = await collaborationRuntime('u124-stop', call => call.index === 0 ? { tools: [
    { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
    { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
  ] } : call.index === 1 ? { tool: 'background_wait', args: { ids: ['bg-2'] } } : { text: '已理解用户停止，继续其他工作。' })
  try {
    f.client.send({ type: 'input.submit', text: '两个命令，仅等第二个' })
    await f.wait('后台等待', () => f.shell.getView().background?.waiting.length === 1)
    const command = f.shell.getView().background!.commands.find(one => one.id === 'bg-2')!
    const target = { execution: command.execution, session: command.session, id: command.id }
    f.client.send({ type: 'background.stop', target: { ...target, execution: 'stale' } })
    await f.wait('拒绝过期代次', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.target.execution === 'stale' && !one.data.result.outcome.ok))
    expect(f.shell.getView().background?.commands).toHaveLength(2)
    f.client.send({ type: 'background.stop', target: { ...target, session: 'independent-work' } })
    await f.wait('拒绝其他工作', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.target.session === 'independent-work' && !one.data.result.outcome.ok))
    expect(f.calls).toHaveLength(2)
    f.client.send({ type: 'background.stop', target })
    await f.wait('用户停止后自动处理', () => f.calls.length === 3 && f.manager.runs()[0]?.background === 1 && !f.manager.runs()[0]?.backgroundWaiting)
    expect(requestText(f.calls[2])).toContain('用户主动停止')
    expect(requestText(f.calls[2])).toContain('不得将此当作普通失败立即重启')
    expect(f.store.serviceFor(target.session).inputs.list().filter(one => one.input.background !== undefined)).toHaveLength(1)
    f.client.send({ type: 'background.stop', target })
    await f.wait('重复停止已结束目标', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.outcome.ok && one.data.result.outcome.already))
    expect(f.calls).toHaveLength(3)
    expect(f.shell.getView().background?.commands.map(one => one.id)).toEqual(['bg-1'])
  } finally { await f.close() }
}, 30000)

test('Engine 模型停止结果已承接，不再产生第二条完成输入；读快照不调用模型', async () => {
  const f = await collaborationRuntime('u124-model-stop', call => call.index === 0
    ? { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
    : call.index === 1 ? { tool: 'background_stop', args: { id: 'bg-1' } } : { text: '已停止。' })
  try {
    f.client.send({ type: 'input.submit', text: '启动并主动停止' })
    await f.wait('本轮结束', () => f.calls.length === 3 && f.manager.runs()[0]?.state === 'idle')
    const session = f.session()!
    expect(f.store.serviceFor(session).inputs.list().filter(one => one.input.background !== undefined)).toEqual([])
    const entries = []
    for await (const entry of f.store.readEntries(session)) entries.push(entry)
    expect(entries.some(entry => entry.kind === 'tool-result' && entry.payload && 'background' in entry.payload && entry.payload.background && 'stoppedBy' in entry.payload.background && entry.payload.background.stoppedBy === 'model')).toBe(true)
    const previous = f.events.filter(one => one.kind === 'background.state').length
    for (let i = 0; i < 3; i++) f.client.send({ type: 'background.list' })
    await f.wait('只读快照', () => f.events.filter(one => one.kind === 'background.state').length >= previous + 3)
    expect(f.calls).toHaveLength(3)
  } finally { await f.close() }
}, 30000)

test('Engine 整体停止先取消接续资格，迟到终态只记录，不唤醒模型', async () => {
  const f = await collaborationRuntime('u124-scope-stop', call => call.index === 0
    ? { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
    : { tool: 'background_wait', args: { ids: ['bg-1'] } })
  try {
    f.client.send({ type: 'input.submit', text: '等待后台测试' })
    await f.wait('等待', () => f.manager.runs().some(one => one.backgroundWaiting))
    const session = f.session()!
    f.client.stop(session, 'run')
    await f.wait('资源停止', () => f.manager.executors().length === 0)
    expect(f.calls).toHaveLength(2)
    const facts = f.store.serviceFor(session).inputs.list().filter(one => one.input.background !== undefined)
    expect(facts).toHaveLength(1)
    expect(facts[0]?.input.background?.stoppedBy).toBe('scope')
    expect(facts[0]?.reason).toContain('已停止')
  } finally { await f.close() }
}, 30000)


test('主会话可托管独立后台任务并派生 delegate 成员；成员无法启停后台、造人或看图，主后台仍可单独停止', async () => {
  const f = await collaborationRuntime('u124-main-only-background', async call => {
    const delegation = f.delegation()?.delegationId
    if (call.model === 'entry-model') {
      if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
      if (call.index === 1) return spawnMember
      if (call.index === 2) return { text: '主后台已启动，等待成员检查完成。' }
      if (call.index === 3) return { tool: 'background_wait', args: { ids: ['bg-1'] } }
      return { text: '尊重用户停止，后台任务已收尾。' }
    }
    if (call.index === 0) return { tool: 'respond_task', args: { operationId: 'accept', delegation, response: 'accept' } }
    if (call.index === 1) return { tool: 'exec', args: { description: '成员尝试后台', command: 'echo no-bg', background: true } }
    if (call.index === 2) return { tool: 'deliver_work', args: { operationId: 'delivered', delegation, conclusion: '成员不能启后台，已前台完成', artifacts: [], verified: ['核对通过'], unresolved: [] } }
    return { text: '成员交付完成。' }
  })
  try {
    f.client.send({ type: 'input.submit', text: '主起后台，成员独立核对' })
    await f.wait('主进入后台等待且成员已交付', () => f.delegation()?.state === 'delivered' && f.shell.getView().background?.waiting.length === 1)
    const memberReq = f.requests('member-model')[0]!
    const memberTools = (memberReq.body['tools'] as { function: { name: string } }[]).map(tool => tool.function.name)
    for (const forbidden of ['background_stop', 'background_wait', 'create_agent', 'stop_agent', 'work_graph']) {
      expect(memberTools).not.toContain(forbidden)
    }
    const memberEntries = await Array.fromAsync(f.store.readEntries(f.member()!.sessionId))
    const bgRefusal = memberEntries.find(entry => entry.kind === 'tool-result' && entry.payload && 'output' in entry.payload && JSON.stringify(entry.payload.output).includes('没有接后台能力'))
    expect(bgRefusal).toBeDefined()
    const commands = f.shell.getView().background!.commands
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({ id: 'bg-1', session: f.session() })
    f.client.send({ type: 'background.stop', target: commands[0]! })
    await f.wait('主后台命令已停止', () => f.shell.getView().background?.commands.length === 0)
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 30000)

test('陈旧详情停止仍从持久终态回已经结束，不重启执行者（三期：实例常驻）', async () => {
  const f = await collaborationRuntime('u124-ended-target', call => call.index === 0
    ? { tool: 'exec', args: { description: '测试命令', command: `while [ ! -f ${quote(join(f.workspace, 'finished'))} ]; do sleep 0.02; done`, background: true } }
    : call.index === 1 ? { tool: 'background_wait', args: { ids: ['bg-1'] } } : { text: '完成已处理。' })
  try {
    f.client.send({ type: 'input.submit', text: '等一个有限命令' })
    await f.wait('已等待', () => f.shell.getView().background?.waiting.length === 1)
    const target = f.shell.getView().background!.commands[0]!
    writeFileSync(join(f.workspace, 'finished'), '')
    // **执行者常驻**（三期）：连接在、后台命令已收束 ⇒ 事项照交，但实例不释放；
    // 陈旧停止对着活执行者发——它从自己的后台账上回持久终态（already）。
    await f.wait('完成接续', () => f.calls.length === 3)
    f.client.send({ type: 'background.stop', target })
    await f.wait('持久事实答复', () => f.events.some(event => event.kind === 'background.state' && event.data.result?.outcome.ok && event.data.result.outcome.already))
    expect(f.manager.executors().length).toBeGreaterThan(0)
    expect(f.calls).toHaveLength(3)
  } finally { await f.close() }
}, 30000)
