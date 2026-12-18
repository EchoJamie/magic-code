import { expect, test } from 'bun:test'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import type { ModelRequest } from '@magic/agent-core'
import { createRecordsStore, type Assembly } from '@magic/engine'
import { attachShell, createFauxGateway, type FauxTurn } from './support/faux.ts'
import { makeStage, type Stage } from './support/stage.ts'

function outcomesOf(events: readonly KernelEvent[]): Map<string, boolean> {
  const calls = new Map<number, { name: string; args: Readonly<Record<string, unknown>> }>()
  for (const event of events) {
    if (event.kind === 'tool.call') calls.set(event.id, { name: event.data.name, args: event.data.args })
  }
  const out = new Map<string, boolean>()
  for (const event of events) {
    if (event.kind !== 'tool.result') continue
    const call = calls.get(event.data.call)
    if (call === undefined) continue
    const path = typeof call.args['path'] === 'string' ? `:${call.args['path']}` : ''
    out.set(`${call.name}${path}`, event.data.ok)
  }
  return out
}

function assembleWorker(stage: Stage, session: string, turns: FauxTurn[], requests: ModelRequest[] = []): Assembly {
  let app!: Assembly
  app = stage.assemble({
    session,
    collaboration: async (_session, request) => {
      const records = app.records.collaboration
      const found = records.collabForSession(session)
      if (found === undefined) return { ok: false, reason: '成员身份未登记' }
      if (request.domain === 'board' && request.action === 'post') {
        const message = records.postMessage({ collabId: found.collabId, sender: found.self.name, content: request.content, at: Date.now() })
        return { ok: true, value: { message, woken: [] } }
      }
      if (request.domain === 'board' && request.action === 'read') {
        return {
          ok: true,
          value: {
            messages: records.readMessages(found.collabId, request.since === undefined ? undefined : { since: request.since }),
            tasks: records.listTasks(found.collabId),
          },
        }
      }
      return { ok: false, reason: '成员禁止调用协调工具' }
    },
    modelGateway(stamper) {
      const gateway = createFauxGateway({ stamper, turns })
      return {
        stream(request, options) {
          requests.push(request)
          return gateway.stream(request, options)
        },
      }
    },
  })
  return app
}

test('readonly worker 覆盖角色写入工具，保留只读工具与自身笔记权限并禁止越权写入', async () => {
  const stage = makeStage({
    config: { agentRoles: { all: { name: '全工具角色', instructions: '可以修改', tools: ['read', 'write', 'edit', 'exec', 'plan'] } } },
  })
  const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '用户原工作证据' }, at: 1 })
  store.writePlan('origin', { entry: 1, plan: { goal: 'ORIGIN-PLAN-GOAL', steps: [], notes: '主计划' } })
  const root = store.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
  const scout = store.collaboration.registerWorker({ collabId: root.collabId, name: 'scout', sessionId: 'scout', role: 'all', readonly: true, model, at: 1 })
  store.collaboration.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@scout 请只读核对并汇报', at: 1 })
  writeFileSync(join(stage.workspace, 'probe.txt'), '原值')
  store.serviceFor(scout.sessionId).appendEntry({ kind: 'user', content: { text: '只读核对并维护自身记忆' }, at: 2 })
  store.close()

  const requests: ModelRequest[] = []
  const app = assembleWorker(stage, 'scout', [{ toolCalls: [
    { name: 'read', args: { path: 'probe.txt' } },
    { name: 'write', args: { path: 'probe.txt', content: '错误副作用' } },
    { name: 'write', args: { path: join(stage.dataDir, 'notes', 'scout', 'MEMORY.md'), content: '只读核对笔记' } },
    { name: 'write', args: { path: join(stage.dataDir, 'notes', 'origin', 'MEMORY.md'), content: '越权写入主笔记' } },
    { name: 'exec', args: { description: '尝试执行', command: 'echo forbidden' } },
    { name: 'board', args: { action: 'post', content: '@coordinator [done] 已完成只读核对' } },
  ] }, { text: '已只读核对' }], requests)

  const shell = attachShell(app.shell)
  try {
    await shell.submit('核对证据')
    expect(readFileSync(join(stage.workspace, 'probe.txt'), 'utf8')).toBe('原值')
    const outcomes = outcomesOf(shell.events)
    expect(outcomes.get('read:probe.txt')).toBe(true)
    expect(outcomes.get('write:probe.txt')).toBe(false)
    expect(outcomes.get(`write:${join(stage.dataDir, 'notes', 'scout', 'MEMORY.md')}`)).toBe(true)
    expect(outcomes.get(`write:${join(stage.dataDir, 'notes', 'origin', 'MEMORY.md')}`)).toBe(false)
    expect(outcomes.get('exec')).toBe(false)
    expect(outcomes.get('board')).toBe(true)
    expect(readFileSync(join(stage.dataDir, 'notes', 'scout', 'MEMORY.md'), 'utf8')).toBe('只读核对笔记')
    expect(existsSync(join(stage.dataDir, 'notes', 'origin', 'MEMORY.md'))).toBe(false)
    const names = requests[0]!.tools!.map(tool => tool.name)
    expect(names).toContain('read')
    expect(names).toContain('board')
    expect(names).not.toContain('agent')
    expect(names).not.toContain('exec')
    expect(names).not.toContain('edit')
    expect(app.records.readPlan('origin').plan?.goal).toBe('ORIGIN-PLAN-GOAL')
    expect(app.records.collaboration.readMessages(root.collabId).some(m => m.sender === 'scout' && m.mentions.includes('coordinator'))).toBe(true)
  } finally { shell.dispose(); app.close(); stage.dispose() }
})

for (const state of ['working', 'waiting'] as const) test(`显式 read 角色普通成员在成员态 ${state} 下可维护自身笔记并屏蔽业务写入`, async () => {
  const stage = makeStage({ config: { agentRoles: { reader: { name: '查证', instructions: '只读核对业务材料', tools: ['read'] } } } })
  const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '用户原工作证据' }, at: 1 })
  store.writePlan('origin', { entry: 1, plan: { goal: 'ORIGIN-PLAN', steps: [], notes: '' } })
  const root = store.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
  const member = store.collaboration.registerWorker({ collabId: root.collabId, name: 'reader-w', sessionId: 'member', role: 'reader', model, at: 1 })
  store.collaboration.updateMemberState(member.sessionId, { state, at: 1 })
  store.collaboration.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@reader-w 核对证据', at: 1 })
  store.serviceFor('member').appendEntry({ kind: 'user', content: { text: '只读核对要求' }, at: 1 })
  store.close()
  writeFileSync(join(stage.workspace, 'probe.txt'), '原值')

  const requests: ModelRequest[] = []
  const app = assembleWorker(stage, 'member', [{ toolCalls: [
    { name: 'plan', args: { goal: 'MEMBER-PLAN', steps: [{ text: '核对证据', status: 'in_progress' }], notes: '' } },
    { name: 'write', args: { path: join(stage.dataDir, 'notes', 'member', 'MEMORY.md'), content: '只读核对要求' } },
    { name: 'read', args: { path: 'probe.txt' } },
    { name: 'write', args: { path: 'probe.txt', content: '越权修改' } },
    { name: 'board', args: { action: 'post', content: '@coordinator [done] 已完成只读核对' } },
  ] }, { text: '已核对' }], requests)
  const shell = attachShell(app.shell)
  try {
    await shell.submit('核对证据并维护自身记忆')
    const names = requests[0]!.tools!.map(tool => tool.name)
    for (const name of ['plan', 'write', 'read', 'board']) expect(names).toContain(name)
    expect(names).not.toContain('agent')
    const outcomes = outcomesOf(shell.events)
    expect(outcomes.get('plan')).toBe(true)
    expect(outcomes.get(`write:${join(stage.dataDir, 'notes', 'member', 'MEMORY.md')}`)).toBe(true)
    expect(outcomes.get('read:probe.txt')).toBe(true)
    expect(outcomes.get('write:probe.txt')).toBe(false)
    expect(outcomes.get('board')).toBe(true)
    expect(app.records.readPlan('member').plan?.goal).toBe('MEMBER-PLAN')
    expect(app.records.readPlan('origin').plan?.goal).toBe('ORIGIN-PLAN')
    expect(readFileSync(join(stage.workspace, 'probe.txt'), 'utf8')).toBe('原值')
  } finally { shell.dispose(); await app.shutdown(); stage.dispose() }
})

test('显式空 tools: [] 角色禁用业务工具，仅保留核心协作工具与自身工作笔记', async () => {
  const stage = makeStage({ config: { agentRoles: { silent: { name: '无业务工具', instructions: '仅保留协作核心工具', tools: [] } } } })
  const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  const root = store.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
  store.collaboration.registerWorker({ collabId: root.collabId, name: 'silent-w', sessionId: 'member', role: 'silent', model, at: 1 })
  store.collaboration.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@silent-w 汇报状态', at: 1 })
  store.close()
  writeFileSync(join(stage.workspace, 'probe.txt'), '原值')

  const requests: ModelRequest[] = []
  const app = assembleWorker(stage, 'member', [{ toolCalls: [
    { name: 'plan', args: { goal: 'SILENT-PLAN', steps: [{ text: '仅汇报状态', status: 'in_progress' }], notes: '' } },
    { name: 'write', args: { path: join(stage.dataDir, 'notes', 'member', 'MEMORY.md'), content: '自身笔记' } },
    { name: 'read', args: { path: 'probe.txt' } },
    { name: 'write', args: { path: 'probe.txt', content: '越权修改' } },
    { name: 'board', args: { action: 'post', content: '@coordinator [done] 已完成汇报' } },
  ] }, { text: '已汇报' }], requests)
  const shell = attachShell(app.shell)
  try {
    await shell.submit('按空工具角色汇报')
    const names = requests[0]!.tools!.map(tool => tool.name)
    for (const name of ['plan', 'history_read', 'board']) expect(names).toContain(name)
    for (const disabled of ['skill', 'worktree', 'web_fetch', 'web_search', 'agent', 'background']) expect(names).not.toContain(disabled)
    const outcomes = outcomesOf(shell.events)
    expect(outcomes.get('plan')).toBe(true)
    expect(outcomes.get(`write:${join(stage.dataDir, 'notes', 'member', 'MEMORY.md')}`)).toBe(true)
    expect(outcomes.get('read:probe.txt')).toBe(false)
    expect(outcomes.get('write:probe.txt')).toBe(false)
    expect(outcomes.get('board')).toBe(true)
    expect(readFileSync(join(stage.workspace, 'probe.txt'), 'utf8')).toBe('原值')
  } finally { shell.dispose(); await app.shutdown(); stage.dispose() }
})
