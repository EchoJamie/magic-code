import { expect, test } from 'bun:test'
import { existsSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import { createFauxGateway, type FauxTurn } from '@magic/faux'
import { attachShell } from '../src/index.ts'
import { makeStage } from './support.ts'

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

test('readonly worker 覆盖角色写入工具，保留只读工具＋board＋自身记忆且禁止越权写入', async () => {
  const stage = makeStage({
    config: {
      agentRoles: {
        all: { name: '全工具角色', instructions: '可以修改', tools: ['read', 'write', 'edit', 'exec', 'plan'] },
      },
    },
  })
  const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
  const r = store.collaboration
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '用户原工作证据' }, at: 1 })
  store.writePlan('origin', { entry: 1, plan: { goal: 'ORIGIN-PLAN-GOAL', steps: [], notes: '主计划' } })
  const root = r.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
  const scout = r.registerWorker({
    collabId: root.collabId,
    name: 'scout',
    sessionId: 'scout',
    role: 'all',
    readonly: true,
    model,
    at: 1,
  })
  r.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@scout 请只读核对并汇报', at: 1 })
  writeFileSync(join(stage.workspace, 'probe.txt'), '原值')
  store.serviceFor(scout.sessionId).appendEntry({ kind: 'user', content: { text: '只读核对并维护自身记忆' }, at: 2 })
  store.close()

  const turns: readonly FauxTurn[] = [{
    toolCalls: [
      { name: 'read', args: { path: 'probe.txt' } },
      { name: 'write', args: { path: 'probe.txt', content: '错误副作用' } },
      { name: 'write', args: { path: join(stage.dataDir, 'notes', 'scout', 'MEMORY.md'), content: '只读核对笔记' } },
      { name: 'write', args: { path: join(stage.dataDir, 'notes', 'origin', 'MEMORY.md'), content: '越权写入主笔记' } },
      { name: 'exec', args: { description: '尝试执行', command: 'echo forbidden' } },
      { name: 'board', args: { action: 'post', content: '@coordinator [done] 已完成只读核对' } },
    ],
  }, { text: '已只读核对' }]
  let gateway: ReturnType<typeof createFauxGateway> | undefined
  const app = stage.assemble({
    session: 'scout',
    collaboration: async (_session, request) => {
      const records = app.records.collaboration
      const found = records.collabForSession('scout')
      if (found === undefined) return { ok: false, reason: '成员身份未登记' }
      if (request.domain === 'board' && request.action === 'post') {
        const message = records.postMessage({ collabId: found.collabId, sender: found.self.name, content: request.content, at: Date.now() })
        return { ok: true, value: { message, woken: [] } }
      }
      if (request.domain === 'board' && request.action === 'read') {
        return { ok: true, value: { messages: records.readMessages(found.collabId), tasks: records.listTasks(found.collabId) } }
      }
      return { ok: false, reason: '只读 worker 禁止调用协调工具' }
    },
    modelGateway(stamper) {
      gateway = createFauxGateway({ stamper, turns })
      return gateway
    },
  })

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
    const names = gateway!.requests[0]!.tools!.map(tool => tool.name)
    expect(names).toContain('read')
    expect(names).toContain('board')
    expect(names).not.toContain('agent')
    expect(names).not.toContain('exec')
    expect(names).not.toContain('edit')
    expect(app.records.readPlan('origin').plan?.goal).toBe('ORIGIN-PLAN-GOAL')
    expect(app.records.collaboration.readMessages(root.collabId).some(m => m.sender === 'scout' && m.mentions.includes('coordinator'))).toBe(true)
  } finally { shell.dispose(); app.close(); stage.dispose() }
})

test('普通角色仅开放 read 时仍可实际维护自身记忆，业务写入仍被白名单拒绝', async () => {
  const stage = makeStage({ config: { agentRoles: { reader: { name: '查证', instructions: '只读检查', tools: ['read'] } } } })
  const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test' }
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '主目标' }, at: 1 })
  const coord = store.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
  store.collaboration.registerWorker({ collabId: coord.collabId, name: 'reader-1', sessionId: 'reader', role: 'reader', model, at: 1 })
  store.serviceFor('reader').appendEntry({ kind: 'user', content: { text: '只读要求' }, at: 1 })
  store.close()
  writeFileSync(join(stage.workspace, 'probe.txt'), '原值')
  const app = stage.assemble({
    session: 'reader',
    turns: [{
      toolCalls: [
        { name: 'write', args: { path: join(stage.dataDir, 'notes', 'reader', 'MEMORY.md'), content: '只读要求' } },
        { name: 'write', args: { path: 'probe.txt', content: '不允许的改动' } },
      ],
    }, { text: '完成查证' }],
  })
  const shell = attachShell(app.shell)
  try {
    await shell.submit('继续只读检查')
    const outcomes = outcomesOf(shell.events)
    expect(outcomes.size).toBe(2)
    expect(outcomes.get(`write:${join(stage.dataDir, 'notes', 'reader', 'MEMORY.md')}`)).toBe(true)
    expect(outcomes.get('write:probe.txt')).toBe(false)
    expect(readFileSync(join(stage.dataDir, 'notes', 'reader', 'MEMORY.md'), 'utf8')).toBe('只读要求')
    expect(readFileSync(join(stage.workspace, 'probe.txt'), 'utf8')).toBe('原值')
  } finally { shell.dispose(); app.close(); stage.dispose() }
})
