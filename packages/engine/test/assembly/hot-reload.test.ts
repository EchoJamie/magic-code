import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RulesProvider } from '@magic/agent-core'
import { attachShell, createFauxGateway } from '@magic/faux'
import type { KernelEvent } from '@magic/protocol'
import { assemble, createRecordsStore, loadConfig } from '../../src/index.ts'
import { eventsOfKind, magicAt, removeDir, tempDir, validConfig, writeConfig } from '../support/faux-stage.ts'

const scraps: string[] = []
afterEach(() => {
  while (scraps.length) removeDir(scraps.pop()!)
})

function makeFakeHttpMcpFetch(
  routes: Readonly<Record<string, { readonly tools: readonly string[]; readonly prefix?: string }>>,
) {
  let nextSession = 1
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const route = routes[url]
    if (route === undefined) return new Response('not found', { status: 404 })
    if (method === 'DELETE') return new Response(null, { status: 204 })
    if (method === 'GET') return new Response(null, { status: 405 })
    const payload = JSON.parse(String(init?.body ?? '{}')) as {
      readonly id?: number | string
      readonly method: string
      readonly params?: { readonly name?: string; readonly arguments?: Record<string, unknown> }
    }
    if (payload.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: url, version: '1.0.0' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `s-${nextSession++}` } },
      )
    }
    if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (payload.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: route.tools.map((name) => ({
              name,
              description: `${name} tool`,
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            })),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (payload.method === 'tools/call') {
      const text = String(payload.params?.arguments?.['text'] ?? '')
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: { content: [{ type: 'text', text: `${route.prefix ?? ''}${text}` }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

describe('Assembly 配置热加载（rules/skills 动态源与 MCP 增量同步）', () => {
  test('修改 config.json 的 rules.sources、rules.linkSources 与 skills.sources 后，下一轮请求与 /skills 立即生效，workspaceRoots 保持锚定', async () => {
    const root = tempDir('magic-hot-sources-')
    scraps.push(root)
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    const otherWorkspace = join(root, 'other-ws')
    const extRules = join(root, 'ext-rules')
    const extLinks = join(root, 'ext-links')
    const extSkillsA = join(root, 'ext-skills-a')
    const extSkillsB = join(root, 'ext-skills-b')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(join(workspace, '.magic/rules'), { recursive: true })
    mkdirSync(otherWorkspace, { recursive: true })
    mkdirSync(extRules, { recursive: true })
    mkdirSync(extLinks, { recursive: true })
    mkdirSync(join(extSkillsA, 'alpha-skill'), { recursive: true })
    mkdirSync(join(extSkillsB, 'beta-skill'), { recursive: true })

    const ruleA = join(extRules, 'rule-a.md')
    const ruleB = join(extRules, 'rule-b.md')
    const linkedRule = join(extLinks, 'linked.md')
    writeFileSync(ruleA, 'RULE_ALPHA_SENTINEL')
    writeFileSync(ruleB, 'RULE_BETA_SENTINEL')
    writeFileSync(linkedRule, 'LINKED_RULE_SENTINEL')
    writeFileSync(join(extSkillsA, 'alpha-skill/SKILL.md'), '---\nname: alpha-skill\ndescription: skill alpha\n---\nalpha body\n')
    writeFileSync(join(extSkillsB, 'beta-skill/SKILL.md'), '---\nname: beta-skill\ndescription: skill beta\n---\nbeta body\n')

    const observedLinkSources: (readonly string[])[] = []
    const rulesProvider: RulesProvider = {
      create: (opts: {
        readonly workspace: import('@magic/agent-core').WorkspaceResolver
        readonly sources?: readonly string[]
        readonly linkSources?: readonly string[]
      }) => {
        const sources = [...(opts.sources ?? [])]
        const linkSources = [...(opts.linkSources ?? [])]
        observedLinkSources.push(linkSources)
        return {
          load: async () => ({
            documents: [
              ...sources.map((file) => ({
                kind: 'source' as const,
                path: file,
                name: file,
                text: readFileSync(file, 'utf8'),
                root: null,
                scope: null,
                paths: [],
              })),
              ...(linkSources.includes(extLinks)
                ? [{
                    kind: 'magic-rules' as const,
                    path: linkedRule,
                    name: '.magic/rules/ext-link.md',
                    text: readFileSync(linkedRule, 'utf8'),
                    root: opts.workspace.defaultRoot(),
                    scope: opts.workspace.defaultRoot(),
                    paths: [],
                  }]
                : []),
            ],
            problems: linkSources.includes(extLinks)
              ? []
              : [{ path: linkedRule, kind: 'error' as const, message: '未在 rules.linkSources 放行' }],
            truncated: false,
          }),
        }
      },
    }

    const configPath = writeConfig(
      magic.base,
      validConfig({
        dataDir: magic.base,
        workspaceRoots: [workspace],
        rules: { sources: [ruleA], linkSources: [] },
        skills: { sources: [extSkillsA] },
      }),
    )

    const requests: ReturnType<typeof createFauxGateway>['requests'][] = []
    const assembly = assemble({
      cwd: workspace,
      magic,
      config: loadConfig({ path: configPath, magic }),
      coding: {
        rulesProvider,
        codingSession: () => ({
          tools: [],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (base, load) =>
            load.documents.length === 0 ? base : `${base}\n\n${load.documents.map((d) => d.text).join('\n')}`,
          tailBlocks: [],
        }),
      },
      modelGateway: (stamper) => {
        const gw = createFauxGateway({ stamper, turns: [{ text: '第一轮完成' }, { text: '第二轮完成' }] })
        requests.push(gw.requests)
        return gw
      },
    })
    await assembly.ready()
    const shell = attachShell(assembly.shell)
    try {
      const initialRules = await assembly.readRules()
      expect(initialRules.documents.map((d) => d.text)).toContain('RULE_ALPHA_SENTINEL')
      expect(initialRules.documents.map((d) => d.text)).not.toContain('LINKED_RULE_SENTINEL')
      expect((await assembly.readSkills()).skills.map((s) => s.name)).toContain('alpha-skill')
      expect((await assembly.readSkills()).skills.map((s) => s.name)).not.toContain('beta-skill')

      await shell.submit('第一轮')
      const req1 = JSON.stringify(requests[0]?.[0]?.messages ?? [])
      expect(req1).toContain('RULE_ALPHA_SENTINEL')
      expect(req1).toContain('alpha-skill')
      expect(req1).not.toContain('RULE_BETA_SENTINEL')
      expect(req1).not.toContain('LINKED_RULE_SENTINEL')

      // 修改 config.json：切换 rules.sources、放行 rules.linkSources、切换 skills.sources，同时改 workspaceRoots（现有会话应保持锚定）
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          workspaceRoots: [otherWorkspace],
          rules: { sources: [ruleB], linkSources: [extLinks] },
          skills: { sources: [extSkillsB] },
        }),
      )

      const updatedRules = await assembly.readRules()
      expect(updatedRules.documents.map((d) => d.text)).toContain('RULE_BETA_SENTINEL')
      expect(updatedRules.documents.map((d) => d.text)).toContain('LINKED_RULE_SENTINEL')
      expect(updatedRules.documents.map((d) => d.text)).not.toContain('RULE_ALPHA_SENTINEL')
      expect(updatedRules.problems).toEqual([])
      expect(observedLinkSources.at(-1)).toEqual([extLinks])

      // /skills 立即看到最新 skills.sources
      const skillsReady = Promise.withResolvers<Extract<KernelEvent, { kind: 'skills.catalog' }>>()
      const off = assembly.shell.subscribe((event) => {
        if (event.kind === 'skills.catalog') skillsReady.resolve(event)
      })
      assembly.shell.send({ type: 'skills.list' })
      const skillsEvent = await skillsReady.promise
      off()
      expect(skillsEvent.data.skills.map((s) => s.name)).toContain('beta-skill')
      expect(skillsEvent.data.skills.map((s) => s.name)).not.toContain('alpha-skill')

      // 下一轮模型请求自动带上新规约与新技能，但工作区根保持原锚定不变
      await shell.submit('第二轮')
      const req2 = JSON.stringify(requests[0]?.[1]?.messages ?? [])
      expect(req2).toContain('RULE_BETA_SENTINEL')
      expect(req2).toContain('LINKED_RULE_SENTINEL')
      expect(req2).toContain('beta-skill')
      expect(req2).not.toContain('RULE_ALPHA_SENTINEL')
      expect(assembly.workspaceRoots).toEqual([realpathSync(workspace)])
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
    }
  })

  test('已运行 Worker 保持启动时锚定的 agentRoles 指令不变，同时仍热加载 rules.sources 与 rules.linkSources', async () => {
    const root = tempDir('magic-hot-worker-role-')
    scraps.push(root)
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    const extRules = join(root, 'ext-rules')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    mkdirSync(extRules, { recursive: true })

    const guideFile = join(magic.base, 'role-guide.md')
    const rule1 = join(extRules, 'r1.md')
    const rule2 = join(extRules, 'r2.md')
    writeFileSync(guideFile, 'ROLE_GUIDE_BODY')
    writeFileSync(rule1, 'WORKER_RULE_V1')
    writeFileSync(rule2, 'WORKER_RULE_V2')

    const rulesProvider: RulesProvider = {
      create: (opts) => ({
        load: async () => ({
          documents: (opts.sources ?? []).map((file) => ({
            kind: 'source' as const,
            path: file,
            name: file,
            text: readFileSync(file, 'utf8'),
            root: null,
            scope: null,
            paths: [],
          })),
          problems: [],
          truncated: false,
        }),
      }),
    }

    const configPath = writeConfig(
      magic.base,
      validConfig({
        dataDir: magic.base,
        rules: { sources: [rule1] },
        agentRoles: {
          auditor: {
            name: '审查者',
            instructions: 'ROLE_INSTRUCTIONS_V1',
            guidanceFiles: ['role-guide.md'],
          },
        },
      }),
    )

    const store = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
    const collabId = 'collab-role-anchor'
    const workerSession = 'worker-role-anchor'
    store.createSession(collabId, 1)
    store.createSession(workerSession, 2)
    store.collaboration.ensureCoordinator({ collabId, sessionId: collabId, at: 1 })
    store.collaboration.registerWorker({
      collabId,
      name: 'auditor-1',
      sessionId: workerSession,
      role: 'auditor',
      at: 2,
    })

    const worker = assemble({
      cwd: workspace,
      magic,
      records: store,
      session: workerSession,
      config: loadConfig({ path: configPath, magic }),
      coding: { rulesProvider },
      modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
    })
    await worker.ready()
    const shell = attachShell(worker.shell)
    try {
      await shell.submit('激活 worker 会话')
      const before = await worker.readRules()
      expect(before.documents.map((d) => d.text)).toContain('ROLE_INSTRUCTIONS_V1')
      expect(before.documents.map((d) => d.text)).toContain('WORKER_RULE_V1')

      // 修改 config.json：同时变更 rules.sources 与 agentRoles.auditor.instructions
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          rules: { sources: [rule2] },
          agentRoles: {
            auditor: {
              name: '审查者',
              instructions: 'ROLE_INSTRUCTIONS_V2',
              guidanceFiles: ['role-guide.md'],
            },
          },
        }),
      )

      const after = await worker.readRules()
      const texts = after.documents.map((d) => d.text)
      // rules.sources 热加载为 V2，但已运行 Worker 的角色指令保持锚定 V1
      expect(texts).toContain('WORKER_RULE_V2')
      expect(texts).not.toContain('WORKER_RULE_V1')
      expect(texts).toContain('ROLE_INSTRUCTIONS_V1')
      expect(texts).not.toContain('ROLE_INSTRUCTIONS_V2')
    } finally {
      shell.dispose()
      await worker.shutdown()
      worker.close()
      store.close()
    }
  })

  test('refreshSettings 增量同步 MCP、广播 mcp.catalog、下一轮模型即调用新工具，且 readonly Worker 保持零 MCP 隔离', async () => {
    const root = tempDir('magic-hot-mcp-unit-')
    scraps.push(root)
    const magic = magicAt(root)
    const workspace = join(root, 'ws')
    mkdirSync(magic.base, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const fakeFetch = makeFakeHttpMcpFetch({
      'https://mcp.local/a': { tools: ['echo'], prefix: 'A:' },
      'https://mcp.local/b': { tools: ['echo'], prefix: 'B:' },
    })

    const configPath = writeConfig(
      magic.base,
      validConfig({
        dataDir: magic.base,
        mcp: { servers: { alpha: { url: 'https://mcp.local/a' } } },
      }),
    )

    const requests: ReturnType<typeof createFauxGateway>['requests'][] = []
    const assembly = assemble({
      cwd: workspace,
      magic,
      config: loadConfig({ path: configPath, magic }),
      network: { env: {}, fetch: fakeFetch, close: async () => {} },
      coding: {
        codingSession: ({ sink, stamper }) => ({
          tools: [],
          gate: {
            decide: async (_call, _ctx, callRef) => {
              sink.emit(stamper.stamp('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 0 }))
              return 'approve'
            },
          },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (b) => b,
          tailBlocks: [],
        }),
      },
      modelGateway: (stamper) => {
        const gw = createFauxGateway({
          stamper,
          turns: [
            { text: '首轮无调用' },
            { toolCalls: [{ name: 'mcp__beta__echo', args: { text: '热加载命中' } }] },
            { text: '第二轮完成' },
          ],
        })
        requests.push(gw.requests)
        return gw
      },
    })
    await assembly.ready()
    const shell = attachShell(assembly.shell)

    // 同时构造一个 readonly Worker 验证热加载不会绕过 readonly 隔离
    const store = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
    const collabId = 'collab-ro'
    const workerSession = 'worker-ro'
    store.createSession(collabId, 1)
    store.createSession(workerSession, 2)
    store.collaboration.ensureCoordinator({ collabId, sessionId: collabId, at: 1 })
    store.collaboration.registerWorker({
      collabId,
      name: 'ro-worker',
      sessionId: workerSession,
      readonly: true,
      at: 2,
    })
    const readonlyWorker = assemble({
      cwd: workspace,
      magic,
      records: store,
      session: workerSession,
      config: loadConfig({ path: configPath, magic }),
      network: { env: {}, fetch: fakeFetch, close: async () => {} },
      modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
    })
    await readonlyWorker.ready()

    try {
      await shell.submit('首轮激活会话')
      expect(requests[0]?.[0]?.tools?.map((t) => t.name)).toContain('mcp__alpha__echo')
      expect(requests[0]?.[0]?.tools?.map((t) => t.name)).not.toContain('mcp__beta__echo')

      // 修改 config.json：新增 beta、移除 alpha
      writeConfig(
        magic.base,
        validConfig({
          dataDir: magic.base,
          mcp: { servers: { beta: { url: 'https://mcp.local/b' } } },
        }),
      )

      const catalogsBefore = eventsOfKind(shell.events, 'mcp.catalog').length
      await assembly.refreshSettings()
      await readonlyWorker.refreshSettings()

      // 广播了一次 mcp.catalog，且重复无变化 refreshSettings 不重复广播
      const catalogsAfter = eventsOfKind(shell.events, 'mcp.catalog')
      expect(catalogsAfter).toHaveLength(catalogsBefore + 1)
      expect(catalogsAfter.at(-1)?.data.servers.map((s) => [s.server, s.state.status])).toEqual([
        ['beta', 'available'],
      ])
      await assembly.refreshSettings()
      expect(eventsOfKind(shell.events, 'mcp.catalog')).toHaveLength(catalogsBefore + 1)

      // readonly Worker 依然零 MCP 服务器
      expect(readonlyWorker.mcpServers()).toEqual([])

      // 下一轮直接调用新增的 mcp__beta__echo，且 alpha 工具已摘除
      await shell.submit('下一轮调用 beta')
      const turn2ToolNames = requests[0]?.[1]?.tools?.map((t) => t.name) ?? []
      expect(turn2ToolNames).toContain('mcp__beta__echo')
      expect(turn2ToolNames).not.toContain('mcp__alpha__echo')
      const toolOutput = (eventsOfKind(shell.events, 'tool.result')[0]?.data.output as { readonly text?: string } | undefined)?.text
      expect(toolOutput).toContain('B:热加载命中')
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      await readonlyWorker.shutdown()
      readonlyWorker.close()
      store.close()
    }
  })
})
