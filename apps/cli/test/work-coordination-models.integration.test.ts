import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentModelConfig, AgentRoleConfig, CollaborationReply, CollaborationRequest, ModelInfoSnapshot } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { assemble } from '@magic/engine'
import { DEFAULT_CODING_INJECTION } from './support.ts'
import { resolveManagedModel } from '@magic/engine'
import { loadConfig } from '@magic/engine'
import { cacheAccessFor } from '@magic/engine'
import { createFileModelInfoCache } from '@magic/engine'
import { attachShell } from '@magic/faux'
import { magicAt, tempDir, removeDir } from './tmp.ts'

type Wire = { route: string; body: Record<string, unknown> }
function setup(rolePatch: Partial<AgentRoleConfig> = {}, image?: boolean) {
  const root = tempDir('magic-collaboration-models-')
  const magic = magicAt(root)
  const workspace = join(root, 'original')
  const changed = join(root, 'changed')
  const dataDir = magic.base
  const guide = join(root, 'guidance.md')
  const skillDir = join(workspace, '.magic', 'skills', 'review')
  for (const dir of [magic.base, workspace, changed, skillDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(guide, 'GUIDANCE_CURRENT_A')
  writeFileSync(join(workspace, 'AGENTS.md'), 'ORIGINAL_WORKSPACE_RULE')
  writeFileSync(join(changed, 'AGENTS.md'), 'MUST_NOT_LOAD_CHANGED_WORKSPACE')
  writeFileSync(join(workspace, 'same.txt'), 'ORIGINAL_FILE')
  writeFileSync(join(changed, 'same.txt'), 'CHANGED_FILE')
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: review\ndescription: review things\n---\nREQUIRED_SKILL_CURRENT_A')
  const seen: Wire[] = []
  let nextTool: { name: string; args: Record<string, unknown> } | undefined
  let usage: Record<string, unknown> | undefined = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  let onRequest: (() => void) | undefined
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as Record<string, unknown>
    seen.push({ route: new URL(request.url).pathname, body })
    onRequest?.()
    const tool = nextTool
    nextTool = undefined
    const delta = tool === undefined ? { content: '本地结果' } : { tool_calls: [{ index: 0, id: `tool-${seen.length}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
    const chunk = (delta: unknown, finish?: string) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
    const usageChunk = usage === undefined ? '' : `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [], usage })}\n\n`
    return new Response(chunk(delta) + chunk({}, tool ? 'tool_calls' : 'stop') + usageChunk + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  const providers = {
    ds: { protocol: 'chat-completions' as const, baseURL: `http://127.0.0.1:${server.port}/ds`, apiKey: 'local-only-ds', modelOverrides: Object.fromEntries(['entry-model', 'peer-model', 'switched-member', 'another', 'committed'].map(model => [model, { reasoningSupport: { levels: ['low', 'high'], disable: true } }])) },
    mm: { protocol: 'chat-completions' as const, baseURL: `http://127.0.0.1:${server.port}/mm`, apiKey: 'local-only-mm', ...(image === undefined ? {} : { modelOverrides: { 'member-model': { capabilities: { image } } } }) },
    missing: { protocol: 'chat-completions' as const, baseURL: `http://127.0.0.1:${server.port}/missing` },
  }
  const configPath = join(magic.base, 'config.json')
  const config = { dataDir, providers, models: {default: {provider: "missing", model: 'missing'}, cantrip: {provider: "ds", model: 'entry-model'}, spell: {provider: "mm", model: 'member-model'}, arcane: {provider: "ds", model: 'role-default-must-not-replace-member'}}, workspaceRoots: [changed], agentRoles: { reader: {
    name: '只读审查', instructions: 'ROLE_INSTRUCTIONS', guidanceFiles: [guide], skills: ['review'], tools: ['read'],
    model: { choice: 'arcane', reasoning: { mode: 'level' as const, level: 'high' } }, ...rolePatch,
  } } }
  writeFileSync(configPath, JSON.stringify(config))
  const store = createRecordsStore({ dataDir, workspace: [realpathSync(workspace)] })
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '原始目标' }, at: 1 })
  const coordinator = store.collaboration.ensureCoordinator({
    collabId: 'origin',
    sessionId: 'origin',
    model: { choice: 'cantrip', provider: 'ds', model: 'entry-model', protocol: 'chat-completions', endpoint: providers.ds.baseURL, reasoning: { mode: 'off' } },
    at: 2,
  })
  const agent = store.collaboration.registerWorker({
    collabId: coordinator.collabId,
    name: 'worker-a',
    sessionId: 'member',
    role: 'reader',
    model: { choice: 'cantrip', provider: 'mm', model: 'member-model', protocol: 'chat-completions', endpoint: providers.mm.baseURL, reasoning: { mode: 'default' } },
    at: 4,
  })
  const registryStub = (session: string) => async (_from: string, request: CollaborationRequest): Promise<CollaborationReply> => {
    const records = store.collaboration
    const found = records.collabForSession(session)
    if (found === undefined) return { ok: false, reason: '成员身份未登记' }
    if (request.domain === 'board' && request.action === 'post') {
      const message = records.postMessage({ collabId: found.collabId, sender: found.self.name, content: request.content, at: Date.now() })
      return { ok: true, value: { message, woken: [] } }
    }
    if (request.domain === 'board' && request.action === 'read') {
      return { ok: true, value: { messages: records.readMessages(found.collabId), tasks: records.listTasks(found.collabId) } }
    }
    return { ok: false, reason: '本用例不发送协作请求' }
  }
  const open = (session = 'member', coordinate = true, collaborationChanged?: () => void) => assemble({
    cwd: changed, session, magic, config: loadConfig({ path: configPath, magic }),
    coding: DEFAULT_CODING_INJECTION,
    collaborationChanged,
    ...(coordinate ? { collaboration: registryStub(session) } : {}),
  })
  return { root, magic, workspace, changed, dataDir, guide, skillDir, seen, store, agent, coordinator, config, configPath, providers, open,
    usage(value: Record<string, unknown> | undefined) { usage = value },
    onRequest(callback: () => void) { onRequest = callback },
    tool(name: string, args: Record<string, unknown>) { nextTool = { name, args } },
    close() { server.stop(true); store.close(); removeDir(root) },
  }
}

function texts(request: Wire | undefined): string {
  return JSON.stringify(request?.body['messages'])
}

describe('成员主机装配', () => {
  test('持久 workspace/model 优先于变更后的全局配置；角色职责、规约和技能动态进入真实请求', async () => {
    const f = setup()
    const app = f.open()
    const shell = attachShell(app.shell)
    try {
      await app.ready()
      await app.boot()
      expect(f.seen).toEqual([])
      expect(app.workspaceRoots).toEqual([realpathSync(f.workspace)])
      expect(app.models?.current()).toEqual(f.agent.model)
      f.tool('read', { path: 'same.txt' })
      await shell.submit('请检查', 3000)
      expect(f.seen[0]?.route).toBe('/mm/chat/completions')
      expect(f.seen[0]?.body['model']).toBe('member-model')
      expect(texts(f.seen[0])).toContain('ROLE_INSTRUCTIONS')
      expect(texts(f.seen[0])).toContain('ORIGINAL_WORKSPACE_RULE')
      expect(texts(f.seen[0])).not.toContain('MUST_NOT_LOAD_CHANGED_WORKSPACE')
      expect(texts(f.seen[0])).toContain('GUIDANCE_CURRENT_A')
      expect(texts(f.seen[0])).toContain('REQUIRED_SKILL_CURRENT_A')
      expect(shell.events.filter(event => event.kind === 'error' || event.kind === 'model.error')).toEqual([])
      expect(JSON.stringify(shell.events.filter(event => event.kind === 'tool.result'))).toContain('ORIGINAL_FILE')
      expect(texts(f.seen.at(-1))).toContain('ORIGINAL_FILE')
      expect(texts(f.seen.at(-1))).not.toContain('CHANGED_FILE')
      const tools = f.seen[0]?.body['tools'] as { function: { name: string } }[]
      expect(tools.some(tool => tool.function.name === 'read')).toBe(true)
      expect(tools.map(tool => tool.function.name)).toContain('board')
      expect(tools.map(tool => tool.function.name)).not.toContain('agent')
      expect(tools.map(tool => tool.function.name)).not.toContain('exec')
      writeFileSync(f.guide, 'GUIDANCE_CURRENT_B')
      writeFileSync(join(f.skillDir, 'SKILL.md'), '---\nname: review\ndescription: review things\n---\nREQUIRED_SKILL_CURRENT_B')
      await shell.submit('再检查一次', 3000)
      expect(texts(f.seen.at(-1))).toContain('GUIDANCE_CURRENT_B')
      expect(texts(f.seen.at(-1))).toContain('REQUIRED_SKILL_CURRENT_B')
      const evidence = process.env['MAGIC_ASSEMBLY_EVIDENCE']
      if (evidence) writeFileSync(evidence, JSON.stringify({ kind: 'local-controlled-assembly-http', identity: f.agent, workspace: app.workspaceRoots, requests: f.seen }, null, 2))
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('接回按当前配置重新解析来源：服务地址改变后下一次请求用新地址，不必重选模型', async () => {
    const f = setup()
    try {
      const app = f.open(), shell = attachShell(app.shell)
      try {
        await app.ready(); await app.boot()
        expect(app.models?.current()).toEqual(f.agent.model)
        await shell.submit('第一句', 3000)
        expect(f.seen[0]?.route).toBe('/mm/chat/completions')
        // 改接入地址：下一次请求按当前配置组装；保存的组合字段不迁移、不改写。
        writeFileSync(f.configPath, JSON.stringify({ ...f.config, providers: { ...f.providers, mm: { ...f.providers.mm, baseURL: `${f.providers.mm.baseURL}/changed` } } }))
        await shell.submit('第二句', 3000)
        expect(f.seen.at(-1)?.route).toBe('/mm/changed/chat/completions')
        expect(app.models?.current()?.endpoint).toBe(`${f.providers.mm.baseURL}/changed`)
        expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toEqual(f.agent.model)
      } finally { shell.dispose(); app.close() }
    } finally { f.close() }
  })

  test('旧记录缺少协议或端点时仍可接回：按当前配置组装，旧字段原样保留不迁移', async () => {
    for (const missing of ['protocol', 'endpoint'] as const) {
      const f = setup()
      const db = new Database(f.store.paths.database)
      try {
        f.store.serviceFor('member').appendEntry({ kind: 'user', content: { text: '保留旧工作原文' }, at: 10 })
        f.store.setSessionTitle('member', '旧工作标题', 11)
        f.store.setSessionArchived('member', true)
        const row = db.query<{ model_json: string }, [string]>('SELECT model_json FROM collab_members WHERE session_id = ?').get('member')!
        const legacy = JSON.parse(row.model_json)
        delete legacy[missing]
        db.query('UPDATE collab_members SET model_json = ? WHERE session_id = ?').run(JSON.stringify(legacy, null, 2), 'member')
        // 新默认本身有效，也不能据此补造旧工作的模型来源。
        writeFileSync(f.configPath, JSON.stringify({ ...f.config, models: { ...f.config.models, default: { provider: 'ds', model: 'entry-model' } } }))
        // 元数据里的 next_id 会因装配预取递增；这里只看条目、会话与成员身份有没有变。
        const snapshot = () => ({
          entries: db.query('SELECT * FROM entries ORDER BY id').all(),
          sessions: db.query('SELECT * FROM sessions ORDER BY id').all(),
          agents: db.query('SELECT * FROM collab_members ORDER BY name').all(),
        })
        const before = snapshot(), config = readFileSync(f.configPath)
        let requests = 0
        let app: ReturnType<typeof assemble> | undefined
        try {
          app = assemble({ cwd: f.changed, session: 'member', magic: f.magic, records: f.store,
            coding: DEFAULT_CODING_INJECTION,
            config: loadConfig({ path: f.configPath, magic: f.magic }),
            modelFetch: (input, init) => { requests++; return fetch(input, init) },
          })
          // 缺的是诊断字段，接回的是当前配置解析出的同一套来源。
          expect(app.models?.current()).toEqual(f.agent.model)
          expect(snapshot()).toEqual(before)
          expect(readFileSync(f.configPath)).toEqual(config)
          expect(requests).toBe(0)
          expect(f.seen).toEqual([])
          const shell = attachShell(app.shell)
          try {
            await app.ready(); await app.boot()
            await shell.submit('沿当前配置继续', 3000)
            expect(f.seen.at(-1)?.route).toBe('/mm/chat/completions')
          } finally { shell.dispose() }
        } finally { app?.close() }
        // 旧字段保留：没有补写、没有迁移。
        const after = JSON.parse(db.query<{ model_json: string }, [string]>('SELECT model_json FROM collab_members WHERE session_id = ?').get('member')!.model_json)
        expect(Object.hasOwn(after, missing)).toBe(false)
        expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toMatchObject({
          choice: 'cantrip', provider: 'mm', model: 'member-model',
        })
      } finally { db.close(); f.close() }
    }
  })

  test('旧记录没有保存的模型组合时说明缺项与下一步，不补造来源', () => {
    const f = setup()
    const db = new Database(f.store.paths.database)
    try {
      f.store.serviceFor('legacy-without-agent').appendEntry({ kind: 'user', content: { text: '保留旧工作原文' }, at: 10 })
      writeFileSync(f.configPath, JSON.stringify({ ...f.config, models: { ...f.config.models, default: { provider: 'ds', model: 'entry-model' } } }))
      const before = db.serialize()
      let requests = 0
      expect(() => {
        const app = assemble({ cwd: f.changed, session: 'legacy-without-agent', magic: f.magic, records: f.store,
          config: loadConfig({ path: f.configPath, magic: f.magic }),
          modelFetch: (input, init) => { requests++; return fetch(input, init) },
        })
        app.close()
      }).toThrow('缺少已保存的模型组合')
      expect(db.serialize().equals(before)).toBe(true)
      expect(requests).toBe(0)
      expect(f.seen).toEqual([])
    } finally { db.close(); f.close() }
  })

  test('旧记录缺连接或型号、当前配置缺服务地址时点名缺项与下一步', () => {
    for (const missing of ['provider', 'model', 'endpoint'] as const) {
      const f = setup()
      const db = new Database(f.store.paths.database)
      try {
        const row = db.query<{ model_json: string }, [string]>('SELECT model_json FROM collab_members WHERE session_id = ?').get('member')!
        const legacy = JSON.parse(row.model_json)
        let config: Record<string, unknown> = f.config
        if (missing === 'endpoint') {
          delete legacy.endpoint
          // 官方连接不给地址、又指了一个不存在的区域 ⇒ 当前配置确实没有有效服务地址。
          config = { ...f.config, providers: { ...f.providers, mm: { vendor: 'minimax', region: 'nowhere', protocol: 'chat-completions', apiKey: 'local-only-mm' } } }
        } else legacy[missing] = missing === 'provider' ? '' : ' '
        db.query('UPDATE collab_members SET model_json = ? WHERE session_id = ?').run(JSON.stringify(legacy, null, 2), 'member')
        writeFileSync(f.configPath, JSON.stringify(config))
        const before = db.serialize()
        let requests = 0
        expect(() => {
          const app = assemble({ cwd: f.changed, session: 'member', magic: f.magic, records: f.store,
            config: loadConfig({ path: f.configPath, magic: f.magic }),
            modelFetch: (input, init) => { requests++; return fetch(input, init) },
          })
          app.close()
        }).toThrow(missing === 'provider' ? '缺少连接（provider）' : missing === 'model' ? '缺少模型（model）' : '连接没有有效服务地址')
        expect(db.serialize().equals(before)).toBe(true)
        expect(requests).toBe(0)
        expect(f.seen).toEqual([])
      } finally { db.close(); f.close() }
    }
  })

  test('即使绕过协作循环准入，面向自身笔记的 write 不能越权写业务文件', async () => {
    const f = setup()
    const app = f.open('member', false)
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      f.tool('write', { path: 'forbidden.txt', content: 'SHOULD_NOT_EXIST' })
      await shell.submit('尝试伪造不可见工具', 3000)
      expect(existsSync(join(f.workspace, 'forbidden.txt'))).toBe(false)
      expect(existsSync(join(f.changed, 'forbidden.txt'))).toBe(false)
      expect(shell.events.some(event => event.kind === 'tool.result' && !event.data.ok)).toBe(true)
      expect((f.seen[0]?.body['tools'] as { function: { name: string } }[]).map(tool => tool.function.name)).toEqual([
        'read', 'write', 'edit', 'grep', 'glob', 'ls', 'plan', 'history_read',
      ])
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('两成员装配并行异构出站，切换只改本人后续请求和身份', async () => {
    const f = setup()
    const peer = f.store.collaboration.registerWorker({
      collabId: f.coordinator.collabId,
      name: 'worker-b',
      sessionId: 'peer',
      role: 'reader',
      model: { choice: 'cantrip', provider: 'ds', model: 'peer-model', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'level', level: 'high' } },
      at: 6,
    })
    const first = f.open()
    const second = f.open('peer')
    const a = attachShell(first.shell)
    const b = attachShell(second.shell)
    try {
      await Promise.all([first.ready(), second.ready()])
      await Promise.all([first.boot(), second.boot()])
      await Promise.all([a.submit('FIRST_MEMBER_A', 3000), b.submit('FIRST_MEMBER_B', 3000)])
      const initialA = f.seen.find(one => one.body['model'] === 'member-model')!
      const initialB = f.seen.find(one => one.body['model'] === 'peer-model')!
      expect(initialA.route).toBe('/mm/chat/completions')
      expect(initialA.body['reasoning_effort']).toBeUndefined()
      expect(initialB.route).toBe('/ds/chat/completions')
      expect(initialB.body['reasoning_effort']).toBe('high')
      expect(texts(initialA)).not.toContain('FIRST_MEMBER_B')
      expect(texts(initialB)).not.toContain('FIRST_MEMBER_A')
      expect(first.applyModel({ choice: 'spell', provider: 'ds', model: 'switched-member', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'level', level: 'low' } }).ok).toBe(true)
      await Promise.all([a.submit('AFTER_SWITCH_A', 3000), b.submit('AFTER_SWITCH_B', 3000)])
      expect(f.seen.find(one => one.body['model'] === 'switched-member')?.body['reasoning_effort']).toBe('low')
      expect(f.seen.findLast(one => one.body['model'] === 'peer-model')?.body['reasoning_effort']).toBe('high')
      expect(second.models?.current()).toEqual(peer.model)
      expect(f.store.collaboration.getMember(f.coordinator.collabId, peer.name)?.model).toEqual(peer.model)
      const evidence = process.env['MAGIC_ASSEMBLY_ISOLATION_EVIDENCE']
      if (evidence) writeFileSync(evidence, JSON.stringify({ kind: 'local-controlled-two-member-assembly',
        identities: f.store.collaboration.listMembers(f.coordinator.collabId), requests: f.seen }, null, 2))
    } finally { a.dispose(); b.dispose(); first.close(); second.close(); f.close() }
  })

  test('角色开放 exec 不授予删除权限，原权限闸门依然拒绝', async () => {
    const f = setup({ tools: ['exec'] })
    const app = f.open('member', false)
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      f.tool('exec', { description: '测试命令',  command: 'rm same.txt' })
      await shell.submit('检查权限', 3000)
      expect(existsSync(join(f.workspace, 'same.txt'))).toBe(true)
      expect(shell.events.some(event => event.kind === 'tool.result' && !event.data.ok)).toBe(true)
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('未知角色工具/技能及不可读指导文件阻止出站，不静默丢失约束', async () => {
    for (const patch of [{ tools: ['not-a-tool'] }, { skills: ['not-a-skill'] }, { guidanceFiles: ['/nonexistent-magic-role-guidance.md'] }]) {
      const f = setup(patch)
      const app = f.open()
      const shell = attachShell(app.shell)
      try {
        await app.ready(); await app.boot()
        await shell.submit('不得忽略缺失约束', 3000)
        expect(f.seen).toEqual([])
        expect(shell.events.some(event => event.kind === 'error')).toBe(true)
      } finally { shell.dispose(); app.close(); f.close() }
    }
  })

  test('成员切换提交 identity；供应商/能力/持久更新失败保留旧实例；入口不改协作默认', async () => {
    const f = setup()
    let app = f.open()
    try {
      await app.ready(); await app.boot()
      const before = app.models
      for (const request of [{}, { provider: 'missing' }, { provider: 'unknown' }, { reasoning: { mode: 'off' as const } }]) {
        expect(app.applyModel(request as unknown as AgentModelConfig).ok).toBe(false)
        expect(app.models).toBe(before)
        expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toEqual(f.agent.model)
      }
      const update = app.records.collaboration.updateMemberModel
      app.records.collaboration.updateMemberModel = () => { throw new Error('模拟持久更新失败') }
      expect(app.applyModel({ choice: 'cantrip', provider: 'ds', model: 'another', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'off' } }).ok).toBe(false)
      expect(app.models).toBe(before)
      app.records.collaboration.updateMemberModel = update
      const changed = { choice: 'cantrip' as const, provider: 'ds', model: 'another', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'off' as const } }
      expect(app.applyModel(changed).ok).toBe(true)
      expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toEqual(changed)
      app.close()
      app = f.open()
      await app.ready(); await app.boot()
      expect(app.models?.current()).toEqual(changed)
      app.close()
      app = f.open('origin')
      await app.ready(); await app.boot()
      expect(app.applyModel({ choice: 'spell', provider: 'mm', model: 'entry-changed', protocol: 'chat-completions', endpoint: f.providers.mm.baseURL }).ok).toBe(true)
      expect(f.store.collaboration.getMember(f.coordinator.collabId, 'coordinator')?.model?.model).toBe('entry-changed')
      expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toEqual(changed)
      expect(f.seen).toEqual([])
    } finally { app.close(); f.close() }
  })

  test('配置已提交后通知失败仍回成功，不谎报保留旧配置', async () => {
    const f = setup()
    const app = f.open('member', false, () => { throw new Error('模拟通知失败') })
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      const model = { choice: 'cantrip' as const, provider: 'ds', model: 'committed', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'off' as const } }
      expect(app.applyModel(model)).toEqual({ ok: true, selection: model })
      expect(app.models?.current()).toEqual(model)
      expect(f.store.collaboration.getMember(f.coordinator.collabId, f.agent.name)?.model).toEqual(model)
      expect(shell.events.some(event => event.kind === 'error' && event.data.message.includes('通知失败'))).toBe(true)
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('用量沿原事件记录，缺项与无用量不补零', async () => {
    const f = setup()
    const app = f.open('member', false)
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      f.usage({ prompt_tokens: 7 })
      await shell.submit('留下实际用量', 3000)
      const events = shell.events.filter(event => event.kind === 'model.usage')
      expect(events).toHaveLength(1)
      expect(events[0]?.data).toMatchObject({ inputTokens: 7 })
      expect(events[0]?.data.outputTokens).toBeUndefined()
      expect(events[0]?.data.totalTokens).toBeUndefined()
      const persisted = []
      for await (const event of app.records.serviceFor('member').readEvents('member')) if (event.kind === 'model.usage') persisted.push(event)
      expect(persisted).toEqual(events)
      f.onRequest(() => undefined)
      f.usage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } })
      await shell.submit('明确报告零用量', 3000)
      expect(shell.events.filter(event => event.kind === 'model.usage').at(-1)?.data).toEqual({
        inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, member: 'worker-a',
      })
      f.usage({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 9 })
      await shell.submit('保留供应商总量定义', 3000)
      expect(shell.events.filter(event => event.kind === 'model.usage').at(-1)?.data.totalTokens).toBe(9)
      f.usage(undefined)
      await shell.submit('这次没有报告用量', 3000)
      expect(shell.events.filter(event => event.kind === 'model.usage')).toHaveLength(3)
      const evidence = process.env['MAGIC_USAGE_EVIDENCE']
      if (evidence) writeFileSync(evidence, JSON.stringify({ kind: 'existing-model-usage-event',
        firstPersisted: persisted, events: shell.events.filter(event => event.kind === 'model.usage') }, null, 2))
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('会话目录只列原工作，底层记录目录仍可扫描成员', async () => {
    const f = setup()
    const app = f.open('origin')
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      expect((await app.records.listSessions()).map(row => row.id)).toContain('member')
      const listed = shell.until(event => event.kind === 'session.state', 3000)
      shell.send({ type: 'session.list' })
      const event = await listed
      if (event.kind !== 'session.state') throw new Error('应返回会话目录')
      expect(event.data.sessions.map(row => row.id)).toEqual(['origin'])
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('worker 成员不装配后台能力与 agent 工具，exec(background:true) 明确拒绝且不阻塞正常收尾', async () => {
    const f = setup({ tools: ['exec'] })
    const app = f.open()
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      f.tool('exec', { description: '测试命令', command: 'echo never-background', background: true })
      await shell.submit('尝试启动后台任务', 3000)
      const bgPromise = shell.until(event => event.kind === 'background.state', 3000)
      shell.send({ type: 'background.list' })
      const bgState = await bgPromise
      if (bgState.kind !== 'background.state') throw new Error('应返回后台状态')
      expect(bgState.data.commands).toEqual([])
      const tools = f.seen[0]?.body['tools'] as { function: { name: string } }[]
      const toolNames = tools.map(tool => tool.function.name)
      for (const forbidden of ['background', 'background_stop', 'background_wait', 'agent']) {
        expect(toolNames).not.toContain(forbidden)
      }
      expect(toolNames).toContain('board')
      const refused = shell.events.find(event => event.kind === 'tool.result' && !event.data.ok)
      expect(refused).toBeDefined()
      expect(JSON.stringify(refused)).toContain('没有接后台能力')
    } finally { shell.dispose(); app.close(); f.close() }
  })

  test('其他会话或自身输入图片参与成员能力检查，支持时才进入实际请求', async () => {
    for (const supported of [false, true]) {
      const f = setup({}, supported)
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
      const memberStore = f.store.serviceFor('member')
      const blob = await memberStore.blobs.put(bytes)
      const app = f.open()
      const shell = attachShell(app.shell)
      try {
        await app.ready(); await app.boot()
        await app.supplementCollaboration({
          text: '检查 Image#1',
          refs: [{ kind: 'image', at: 3, marker: 'Image#1', source: '/original-reference.png', label: '原始图片', name: 'reference.png', mime: 'image/png', blob }],
        }, false)
        await new Promise(resolve => setTimeout(resolve, 100))
        if (supported) {
          expect(JSON.stringify(f.seen.at(-1)?.body['messages'])).toContain('data:image/png;base64,')
        } else {
          expect(f.seen).toEqual([])
          expect(shell.events.some(event =>
            (event.kind === 'error' && event.data.message.includes('不支持图片')) ||
            (event.kind === 'input.settled' && !event.data.ok && event.data.reason?.includes('不支持图片') === true),
          )).toBe(true)
          expect(app.models?.current()).toEqual(f.agent.model)
        }
      } finally { shell.dispose(); app.close(); f.close() }
    }
  })

  test('supplementCollaboration 原样交付输入 ref 和材料引用', async () => {
    const f = setup()
    const app = f.open('origin')
    const shell = attachShell(app.shell)
    try {
      await app.ready(); await app.boot()
      const idle = shell.until(event => event.kind === 'agent.state' && event.data.state === 'waiting', 3000)
      await app.supplementCollaboration({ text: '检查 @same.txt', ref: 'supplement-reference',
        refs: [{ kind: 'file', source: join(f.workspace, 'same.txt'), at: 3, marker: '@same.txt' }] }, false)
      await idle
      expect(shell.events.some(event => event.kind === 'input.settled' && event.data.ref === 'supplement-reference' && event.data.ok)).toBe(true)
      expect(texts(f.seen.at(-1))).toContain('检查 @same.txt')
      const entries = []
      for await (const entry of app.records.readEntries('origin')) entries.push(entry)
      expect(entries.find(entry => entry.kind === 'user' && (entry.content as { text?: string }).text === '检查 @same.txt')?.payload).toMatchObject({
        refs: [{ kind: 'file', source: realpathSync(join(f.workspace, 'same.txt')), at: 3, marker: '@same.txt' }],
      })
    } finally { shell.dispose(); app.close(); f.close() }
  })
})

describe('manager 模型预检只读已有缓存', () => {
  test('过期缓存仍参与能力校验，绝不后台发现或调用模型', async () => {
    const f = setup()
    try {
      const cache = createFileModelInfoCache(f.dataDir)
      const config = { vendor: 'deepseek', protocol: 'chat-completions' as const, baseURL: f.providers.ds.baseURL, apiKey: f.providers.ds.apiKey }
      const snapshot: ModelInfoSnapshot = { provider: 'ds', scope: `deepseek@${config.baseURL}#chat-completions`, fetchedAt: 1, models: [{ id: 'deepseek-flash', reasoning: { levels: ['low'], disable: false } }] }
      const configuration = JSON.parse(readFileSync(f.configPath, 'utf8'))
      configuration.providers.ds = config
      configuration.models.cantrip = { provider: 'ds', model: 'deepseek-flash' }
      writeFileSync(f.configPath, JSON.stringify(configuration))
      await cache.replace(snapshot, cacheAccessFor({ vendor: config.vendor, baseURL: config.baseURL, protocol: config.protocol }))
      const defaults = { choice: 'cantrip' as const, provider: 'ds', model: 'deepseek-flash', protocol: 'chat-completions' as const, endpoint: f.providers.ds.baseURL, reasoning: { mode: 'level' as const, level: 'high' } }
      await expect(resolveManagedModel({ environment: {}, magic: f.magic, defaults })).rejects.toThrow('不支持思考档位')
      expect(await resolveManagedModel({ environment: {}, magic: f.magic, defaults, model: { reasoning: { mode: 'level', level: 'low' } } })).toEqual({ ...defaults, reasoning: { mode: 'level', level: 'low' } })
      await expect(resolveManagedModel({ environment: {}, magic: f.magic, defaults, role: 'unknown' })).rejects.toThrow('未知角色')
      await expect(resolveManagedModel({ environment: {}, magic: f.magic, defaults, model: { choice: 'spell', reasoning: { mode: 'off' } } })).rejects.toThrow('未知')
      f.store.collaboration.updateMemberModel(f.coordinator.collabId, f.agent.name, defaults, 10)
      expect(() => f.open()).toThrow('不支持思考档位')
      expect(f.seen).toEqual([])
    } finally { f.close() }
  })
})
