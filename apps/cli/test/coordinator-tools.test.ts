import { describe, expect, test } from 'bun:test'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore } from '@magic/data'
import { attachShell } from '../src/index.ts'
import { lastModel, makeStage } from './support.ts'

const COORDINATOR_16_TOOLS = [
  'exec',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'ls',
  'web_fetch',
  'web_search',
  'skill',
  'plan',
  'history_read',
  'agent',
  'board',
  'background',
  'worktree',
] as const

const COORDINATOR_14_TOOLS_NO_WEB = COORDINATOR_16_TOOLS.filter(
  name => name !== 'web_fetch' && name !== 'web_search',
)

const WEB_CONFIG = {
  providers: {
    local: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', apiKey: 'FAKE_LOCAL' },
    web: { vendor: 'deepseek', apiKey: 'FAKE_WEB' },
  },
  models: {
    default: { provider: 'local', model: 'entry' },
    cantrip: { provider: 'local', model: 'distill' },
    spell: { provider: 'local', model: 'entry' },
    arcane: { provider: 'local', model: 'entry' },
  },
  web: { provider: 'web' },
} as const

describe('A4 收口工具全表与 worktree 静态注册 / worker 边界', () => {
  test('非 Git 工作区下 coordinator 依然静态注册 worktree：配 web 时精确 16 个，未配 web 时精确 14 个', async () => {
    for (const withWeb of [true, false]) {
      const stage = makeStage(withWeb ? { config: WEB_CONFIG } : {})
      expect(existsSync(join(stage.workspace, '.git'))).toBe(false)
      const assembly = stage.assemble({
        collaboration: async () => ({ ok: true, value: {} }),
        turns: [{ text: 'ok' }],
      })
      const shell = attachShell(assembly.shell, { timeoutMs: 10_000 })
      try {
        await shell.submit('列出工具')
        const names = (lastModel(stage).requests[0]?.tools ?? []).map(t => t.name)
        const expected = withWeb ? COORDINATOR_16_TOOLS : COORDINATOR_14_TOOLS_NO_WEB
        expect(names).toHaveLength(expected.length)
        expect([...names].sort()).toEqual([...expected].sort())
        expect(names).toContain('worktree')
        expect(names).toContain('background')
      } finally {
        shell.dispose()
        assembly.close()
        stage.dispose()
      }
    }
  })

  test('worker 与 readonly worker 均开放 worktree(action="list") 且拦截变更动作与 background', async () => {
    for (const readonly of [false, true]) {
      const stage = makeStage()
      const store = createRecordsStore({ dataDir: stage.dataDir, workspace: [realpathSync(stage.workspace)] })
      const model = {
        protocol: 'chat-completions' as const,
        endpoint: 'https://models.example/v1',
        choice: 'cantrip' as const,
        provider: 'test',
        model: 'test',
      }
      const coord = store.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
      store.collaboration.registerWorker({
        collabId: coord.collabId,
        name: 'worker-wt',
        sessionId: 'worker-s',
        readonly,
        model,
        at: 2,
      })
      store.collaboration.postMessage({ collabId: coord.collabId, sender: 'coordinator', content: '@worker-wt 检查 worktree', at: 3 })
      store.close()

      const assembly = stage.assemble({
        session: 'worker-s',
        collaboration: async () => ({ ok: true, value: {} }),
        turns: [
          {
            toolCalls: [
              { name: 'worktree', args: { action: 'list' } },
              { name: 'worktree', args: { action: 'create', branch: 'feat/forbidden' } },
              { name: 'background', args: { action: 'wait', ids: ['bg-1'] } },
            ],
          },
          { text: 'done' },
        ],
      })
      const shell = attachShell(assembly.shell, { timeoutMs: 10_000 })
      try {
        await shell.submit('核查 worktree 权限')
        const tools = lastModel(stage).requests[0]?.tools ?? []
        const names = tools.map(t => t.name)
        expect(names).toContain('worktree')
        expect(names).not.toContain('background')
        expect(names).not.toContain('agent')
        const wtSpec = tools.find(t => t.name === 'worktree')!
        const actionEnum = ((wtSpec.parameters?.properties as { action?: { enum?: string[] } } | undefined)?.action?.enum) ?? []
        expect(actionEnum).toEqual(['list'])

        const toolCalls = new Map<number, { name: string; action?: unknown }>()
        for (const e of shell.events) {
          if (e.kind === 'tool.call') toolCalls.set(e.id, { name: e.data.name, action: e.data.args['action'] })
        }
        const toolResults = shell.events.filter(e => e.kind === 'tool.result')
        expect(toolResults).toHaveLength(3)
        const byKey = new Map(toolResults.map(e => {
          const call = toolCalls.get(e.data.call)!
          return [`${call.name}:${String(call.action ?? '')}`, e.data.ok]
        }))
        expect(byKey.get('worktree:list')).toBe(true)
        expect(byKey.get('worktree:create')).toBe(false)
        expect(byKey.get('background:wait')).toBe(false)
      } finally {
        shell.dispose()
        assembly.close()
        stage.dispose()
      }
    }
  })

  test('validateRoleTools 接受 background / worktree 并拒绝已退役的旧工具名', async () => {
    const stageOk = makeStage({
      config: {
        agentRoles: {
          ops: { name: '运维', instructions: '只读核对', tools: ['read', 'worktree', 'background'] },
        },
      },
    })
    const storeOk = createRecordsStore({ dataDir: stageOk.dataDir, workspace: [realpathSync(stageOk.workspace)] })
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'test',
      model: 'test',
    }
    const coordOk = storeOk.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
    storeOk.collaboration.registerWorker({ collabId: coordOk.collabId, name: 'ops-1', sessionId: 'ops-s', role: 'ops', model, at: 2 })
    storeOk.close()
    const appOk = stageOk.assemble({ session: 'ops-s', collaboration: async () => ({ ok: true, value: {} }), turns: [{ text: 'ok' }] })
    try {
      expect((await appOk.readRules()).documents.some(d => d.name.includes('运维'))).toBe(true)
    } finally {
      appOk.close()
      stageOk.dispose()
    }

    for (const retired of ['background_stop', 'background_wait', 'worktree_list', 'worktree_create']) {
      const stageBad = makeStage({
        config: {
          agentRoles: {
            bad: { name: '旧角色', instructions: '旧配置', tools: ['read', retired] },
          },
        },
      })
      const storeBad = createRecordsStore({ dataDir: stageBad.dataDir, workspace: [realpathSync(stageBad.workspace)] })
      const coordBad = storeBad.collaboration.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
      storeBad.collaboration.registerWorker({ collabId: coordBad.collabId, name: 'bad-1', sessionId: 'bad-s', role: 'bad', model, at: 2 })
      storeBad.close()
      const appBad = stageBad.assemble({ session: 'bad-s', collaboration: async () => ({ ok: true, value: {} }) })
      try {
        await expect(appBad.readRules()).rejects.toThrow(`角色引用未知或不可用工具「${retired}」`)
      } finally {
        appBad.close()
        stageBad.dispose()
      }
    }
  })
})
