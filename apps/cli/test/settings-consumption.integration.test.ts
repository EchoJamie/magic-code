import { runNativeSettings } from './native-settings-fixture.ts'
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import type { NativeResponse, SettingsAction } from '@magic/contracts'
import { linkOf, socketHandlers } from '@magic/host'
import { collaborationRuntime, latch, spawnMember } from './run-work-coordination-fixture.ts'

// 保存走真实原生入口；消费走真实 manager / executor / 成员创建和本地 HTTP。
test('原生保存后新成员采用新档位与独立思考，入口和已有成员保留；真实执行责任阻止实例切换', async () => {
  const held = latch(), newHeld = latch()
  const f = await collaborationRuntime('u116-settings-consumption', async call => {
    if (call.model === 'member-model') { await held.promise; return { text: '原成员保留原组合' } }
    if (call.model === 'descendant-model') { await newHeld.promise; return { text: '新角色采用已保存档位' } }
    if (call.index === 0) return spawnMember
    if (call.index === 2) return { tool: 'create_agent', args: { operationId: 'u116-new-member', name: '新审查者', role: 'reviewer', responsibility: '检查新配置的实际消费', scope: '只读设置事实', body: [{ kind: 'text', text: '依据当前配置独立检查' }] } }
    return { text: '入口仍保持 entry-model' }
  })
  const identity = f.manager.identity
  const link = linkOf<NativeResponse>(await Bun.connect({ unix: f.manager.socketPath, socket: socketHandlers() }) as never)
  const responses: NativeResponse[] = []; link.onMessage(v => responses.push(v))
  let stamp: string | null = null
  let preferencesStamp: string | null = null
  async function request(action?: SettingsAction) {
    const request = crypto.randomUUID()
    const targetStamp = action?.type === 'prefs.set' ? preferencesStamp : stamp
    const result = await runNativeSettings({ request, home: f.root, base: identity.base, configPath: identity.base + '/config.json', ...(action ? { stamp: targetStamp, action } : {}) }, {})
    if (result.snapshot) {
      stamp = result.snapshot.stamp
      preferencesStamp = result.snapshot.preferencesStamp ?? null
    }
    return result
  }
  try {
    link.send({ t: 'hello', role: 'observer', protocol: identity.protocol, version: identity.version, source: identity.source, base: identity.base })
    await f.wait('观察握手', () => responses.some(v => v.t === 'native.welcome'))
    expect((await request()).snapshot).toBeDefined(); expect(f.manager.executors().every(one => one.session === null)).toBe(true)
    f.client.send({ type: 'input.submit', text: '先委派一个独立成员。' })
    await f.wait('原成员正在调用', () => f.requests('member-model').length === 1 && f.member() !== undefined)
    const oldMember = f.member()!
    const runtimeRequest = crypto.randomUUID()
    link.send({ t: 'native.runtime.read', request: runtimeRequest })
    await f.wait('运行责任', () => responses.some(v => v.t === 'native.runtime.result' && v.request === runtimeRequest && v.canChangeData === false))
    expect((await request({ type: 'model.configure', choice: 'spell', provider: 'controlled', model: 'descendant-model' })).error).toBeUndefined()
    expect((await request({ type: 'model.configure', choice: 'cantrip', provider: 'controlled', model: 'descendant-model' })).error).toBeUndefined()
    expect((await request({ type: 'role.save', id: 'reviewer', role: { name: '审查者', instructions: '根据实际依据审查', tools: [], model: { choice: 'spell', reasoning: { mode: 'off' } } } })).error).toBeUndefined()
    expect((await request({ type: 'prefs.set', motionStyle: 'off' })).error).toBeUndefined()
    await f.wait('动态偏好采用', () => f.events.some(e => e.kind === 'prefs.state' && e.data.spinnerStyle === 'off'))
    const current = f.store.collaboration.getAgent(oldMember.agentId)!
    expect(current.model.model).toBe('member-model'); expect(current.model.choice).toBe('spell')
    expect(f.requests('descendant-model')).toHaveLength(0)
    await f.wait('入口空闲可接下一项', () => f.manager.runs().find(one => one.session === f.session())?.state === 'idle')
    f.client.send({ type: 'input.submit', text: '再按 reviewer 角色创建一个成员检查。' })
    await f.wait('新成员出站采用已保存型号', () => f.requests('descendant-model').length === 1)
    const fresh = f.members().find(one => one.role === 'reviewer')!
    expect(fresh.model.choice).toBe('spell'); expect(fresh.model.reasoning).toEqual({ mode: 'off' })
    const body = f.requests('descendant-model')[0]!.body
    expect(body.reasoning_effort).toBe('none')
    const toolNames = (body.tools as { function: { name: string } }[]).map(tool => tool.function.name)
    expect(toolNames).toEqual(['read', 'write', 'edit', 'grep', 'glob', 'ls', 'source_read', 'plan_update', 'plan_read', 'consult_arcane', 'agent_list', 'agent_output', 'send_message', 'deliver_work', 'respond_task']) // delegate 对齐子执行者：屏蔽 create_agent / stop_agent / work_graph / background_* 及空知识库时的 knowledge_*；自身笔记和计划可用。
    expect(f.requests('member-model')).toHaveLength(1); expect(f.requests('entry-model').length).toBeGreaterThanOrEqual(3)
    expect(f.store.collaboration.getAgent(f.collaboration()!.coordinatorId)?.model.model).toBe('entry-model')
    const evidence = process.env['MAGIC_SETTINGS_EVIDENCE']
    if (evidence) writeFileSync(evidence, JSON.stringify({ entry: 'native.settings.apply → manager → actual member executor → local HTTP', existingModel: current.model, newModel: fresh.model, requests: f.calls.map(({model,body}) => ({model, thinking:body.thinking, reasoning_effort:body.reasoning_effort, toolCount:Array.isArray(body.tools)?body.tools.length:0})), baseChangeBlocked:true, preferencesAdopted:true }, null, 2))
  } finally { held.release(); newHeld.release(); link.close(); await f.close() }
}, 30000)
