/**
 * U06 · 定义与注册 —— 机制的第一件（定义 · 注册）。
 *
 * 判据（任务书 · 退出条件）——
 * - **危险归类**：`exec` 声明为 `by-call`（按命令解析）；**实际的按调用判定归权限域**
 *   （机械分析）——本域**只声明归类、不替它判**。故这里的断言只钉「声明」，
 *   且另有用例钉「本域没往闸门塞任何判定结论」。
 * - **定义随每次调用送模型**：规格须**可序列化**（JSON 往返不变），否则送不出去。
 */

import { describe, expect, test } from 'bun:test'
import { TOOLSET_V1, defineToolsetV1 } from '@magic/coding'
import { defineAgentTools } from '@magic/agent-core'
import { defineBackgroundTools } from '../../src/tools/background-tools.ts'
import type { ToolDefinition } from '@magic/agent-core'
import { definePlanTools } from '@magic/agent-core'
import { defineSkillTool } from '@magic/agent-core'
import { defineWebFetchTool } from '@magic/agent-core'
import { defineWebSearchTool } from '@magic/agent-core'
import { defineWorktreeTools } from '../../src/tools/worktree-tools.ts'
import { makeToolDeps } from './helpers.ts'

/** 一个最小的自定义工具——验「注册」这条机制真的通。 */
function pokeTool(log: string[]): ToolDefinition {
  return {
    spec: {
      name: 'poke',
      summary: '戳一下',
      parameters: { type: 'object', properties: { who: { type: 'string' } } },
      danger: { level: 'light' },
    },
    prepare: args => args,
    run: (args) => {
      log.push(String(args.who))
      return Promise.resolve({ ok: true, output: '戳了' })
    },
  }
}

describe('定义与注册', () => {
  test('definitions() 出七件——顺序与名称 / 描述 / 危险归类逐字段照工具集 v1 的冻结表', () => {
    const { runtime } = makeToolDeps()

    // 一件不漏、一件不多、次序照表（U13 到站后默认集＝工具集 v1）
    expect(
      runtime.definitions().map((d) => ({ name: d.name, summary: d.summary, danger: d.danger })),
    ).toEqual(
      TOOLSET_V1.map((row) => ({ name: row.name, summary: row.summary, danger: row.danger })),
    )
  })

  test('参数键——六件的键名与必填位照契约「参数键」注锚定（键名不带方言）', () => {
    const { runtime } = makeToolDeps()

    const keysOf = (name: string): { properties: string[]; required: unknown } => {
      const parameters = runtime.definitions().find((d) => d.name === name)?.parameters
      return {
        properties: Object.keys((parameters?.properties ?? {}) as Record<string, unknown>),
        required: parameters?.required,
      }
    }

    expect(keysOf('read')).toEqual({ properties: ['from', 'lines', 'path'], required: ['path'] })
    expect(keysOf('write')).toEqual({ properties: ['path', 'content'], required: ['path', 'content'] })
    expect(keysOf('edit')).toEqual({
      properties: ['path', 'old', 'new', 'edits'],
      required: ['path'],
    })
    expect(keysOf('grep')).toEqual({ properties: ['pattern', 'path', 'include', 'context'], required: ['pattern'] })
    expect(keysOf('glob')).toEqual({ properties: ['pattern', 'path'], required: ['pattern'] })
    expect(keysOf('ls')).toEqual({ properties: ['path'], required: [] })
  })

  test('七件的参数模式都可序列化（送模型＝JSON 往返不变）', () => {
    const { runtime } = makeToolDeps()

    for (const definition of runtime.definitions()) {
      expect(definition.parameters).toEqual(JSON.parse(JSON.stringify(definition.parameters)))
    }
  })

  test('危险归类＝「按调用判定（按命令解析）」——本域只声明，不判定', () => {
    const { runtime } = makeToolDeps()

    expect(runtime.definitions()[0]?.danger).toEqual({ level: 'by-call', note: '按命令解析' })
  })

  test('参数模式＝可序列化的 JSON Schema，命令键锚定 command、超时那一项可省', () => {
    const { runtime } = makeToolDeps()
    const parameters = runtime.definitions()[0]?.parameters
    expect(parameters).toBeDefined()

    // 送模型＝可序列化：JSON 往返后逐字段不变（函数 / 类实例混进去就会在这儿现形）
    expect(parameters).toEqual(JSON.parse(JSON.stringify(parameters)))

    expect(parameters?.type).toBe('object')
    expect(parameters?.required).toEqual(['command', 'description'])
    const properties = parameters?.properties as
      | Record<string, { type?: string | readonly string[]; description?: string }>
      | undefined
    expect(properties?.command?.type).toBe('string')

    // **四把键**——`command` · `description`（必填，≤50 字）· `timeoutMs` · `background`。
    // 键名跟主流工具走（Claude Code / Codex / Gemini CLI 都叫 `command`）：模型被训练成写它，
    // 而 `cmd` 是全表唯一的缩写。`cwd` 已撤（用户 2026-11-20 定）：目录只有会话那一个，
    // 换目录写进命令里。
    expect(Object.keys(properties ?? {})).toEqual(['command', 'description', 'timeoutMs', 'background'])
    expect(properties?.background?.type).toBe('boolean')

    // 「不设上界」那个写法**得在模式里看得见**：`null` 是正当的一档，不是「忘了填」。
    // 光靠一句 description 是不够的——模式是模型真正读到的那份。
    expect(properties?.timeoutMs?.type).toEqual(['number', 'null'])
    // 且它**不是必填**：不填与 `null` 同义（设计：「不填＝一直等」）
    expect(parameters?.required).not.toContain('timeoutMs')
  })

  test('默认集＝工具集 v1 七件（阶段 1 的「仅 exec」随 到站作废）；追加仍是追加', () => {
    const log: string[] = []
    const { runtime } = makeToolDeps({ tools: [pokeTool(log)] })

    expect(runtime.definitions()).toHaveLength(8) // 七件默认 ＋ 一件追加
    expect(runtime.definitions().at(-1)?.name).toBe('poke')
  })

  test('注册：自定义工具进 definitions，且真能分发到它的执行体', async () => {
    const log: string[] = []
    const { runtime, sandbox } = makeToolDeps({ tools: [pokeTool(log)] })

    expect(runtime.definitions().map((d) => d.name)).toEqual([
      'exec',
      'read',
      'write',
      'edit',
      'grep',
      'glob',
      'ls',
      'poke',
    ])

    const outcome = await runtime.invoke({ id: 'c1', name: 'poke', args: { who: '阿吉' } }, {})
    expect(log).toEqual(['阿吉'])
    expect(outcome.ok).toBe(true)
    expect(outcome.output).toBe('戳了')
    expect(sandbox.execs).toHaveLength(0) // 与沙箱无关的工具不该碰沙箱
  })

  test('注册：重名即拒——不静默覆盖（覆盖＝最难查的一类假绿）', () => {
    const log: string[] = []
    expect(() => makeToolDeps({ tools: [pokeTool(log), pokeTool(log)] })).toThrow(/重名/)
  })

  test('只读元数据：所有只读工具标记 readOnly:true，写/命令/状态变更工具绝不标记', () => {
    const webRef = () => ({
      ok: true as const,
      web: {
        fetchPage: async () => ({ ok: false as const, reason: 'stub' }),
        search: async () => ({ ok: false as const, reason: 'stub' }),
      },
      provider: 'deepseek',
      scope: 'test',
    })
    const { runtime } = makeToolDeps({
      tools: [
        ...definePlanTools({ readPlan: async () => ({ entry: null, plan: null }), readHistory: async () => ({ entries: [] }) }),
        defineWebFetchTool({ web: webRef }),
        defineWebSearchTool({ web: webRef }),
        ...defineAgentTools({ request: async () => ({ ok: true, value: {} }) }),
        ...defineWorktreeTools({ currentSession: () => 's', list: async () => ({ primaryRoot: '/', activeRoot: '/', activeWorktreeId: null, multiRepo: false, repos: [], worktrees: [] }), create: async () => ({ ok: false, activeRoot: '/' }), switchTo: async () => ({ ok: false, activeRoot: '/' }), leave: async () => ({ ok: false, activeRoot: '/' }), remove: async () => ({ ok: false, activeRoot: '/' }) }),
        defineSkillTool({ discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false, reason: 'nope' }), readReference: async () => ({ ok: false, reason: 'nope' }) }),
        ...defineBackgroundTools(),
      ],
    })

    const byName = new Map(runtime.definitions().map(spec => [spec.name, spec.readOnly]))
    expect(runtime.definitions()).toHaveLength(16)
    const expectedReadOnly = [
      'read', 'grep', 'glob', 'ls',
      'history_read',
      'web_fetch', 'web_search',
      'skill',
    ]
    for (const name of expectedReadOnly) {
      expect(byName.has(name), `${name} missing`).toBe(true)
      expect(byName.get(name), name).toBe(true)
    }

    const expectedNonReadOnly = [
      'exec', 'write', 'edit',
      'plan',
      'background',
      'agent', 'board',
      'worktree',
    ]
    for (const name of expectedNonReadOnly) {
      expect(byName.has(name), `${name} missing`).toBe(true)
      expect(byName.get(name), name).toBeUndefined()
    }

    const roPlan = definePlanTools({ readPlan: async () => ({ entry: null, plan: null }), readHistory: async () => ({ entries: [] }) }, { writable: false })
      .find(tool => tool.spec.name === 'plan')
    expect(roPlan?.spec.readOnly).toBe(true)

    const roWorktree = defineWorktreeTools({ currentSession: () => 's', list: async () => ({ primaryRoot: '/', activeRoot: '/', activeWorktreeId: null, multiRepo: false, repos: [], worktrees: [] }), create: async () => ({ ok: false, activeRoot: '/' }), switchTo: async () => ({ ok: false, activeRoot: '/' }), leave: async () => ({ ok: false, activeRoot: '/' }), remove: async () => ({ ok: false, activeRoot: '/' }) }, { readOnly: true })
      .find(tool => tool.spec.name === 'worktree')
    expect(roWorktree?.spec.readOnly).toBe(true)

    // worker 角色仅暴露 board，且不可注册 coordinator 专属的 agent 工具
    const workerTools = defineAgentTools({ request: async () => ({ ok: true, value: {} }) }, { isCoordinator: false })
    expect(workerTools.map(tool => tool.spec.name)).toEqual(['board'])
  })

  test('ToolAccessPolicy：coding 工具正确声明只读准入与覆盖语义', () => {
    const byName = new Map(defineToolsetV1().map((tool) => [tool.spec.name, tool.access]))
    expect(byName.get('read')).toEqual({ readonlyWorker: true, readCoverage: 'exact' })
    expect(byName.get('ls')).toEqual({ readonlyWorker: true, readCoverage: 'exact' })
    expect(byName.get('grep')).toEqual({ readonlyWorker: true, readCoverage: 'subtree' })
    expect(byName.get('glob')).toEqual({ readonlyWorker: true })
    expect(byName.get('write')).toEqual({ readonlyWorker: false })
    expect(byName.get('edit')).toEqual({ readonlyWorker: false })
    expect(byName.get('exec')).toEqual({ readonlyWorker: false })

    const bg = defineBackgroundTools()[0]
    expect(bg?.access).toEqual({ coordinatorOnly: true })

    const wt = defineWorktreeTools({
      currentSession: () => 's',
      list: async () => ({ primaryRoot: '/', activeRoot: '/', activeWorktreeId: null, multiRepo: false, repos: [], worktrees: [] }),
      create: async () => ({ ok: false, activeRoot: '/' }),
      switchTo: async () => ({ ok: false, activeRoot: '/' }),
      leave: async () => ({ ok: false, activeRoot: '/' }),
      remove: async () => ({ ok: false, activeRoot: '/' }),
    })[0]
    expect(wt?.access?.readonlyWorker).toBe(true)
    expect(wt?.access?.admitWorker?.({ id: '1', name: 'worktree', args: { action: 'list' } })).toBeUndefined()
    for (const denied of ['create', 'switch', 'leave', 'remove']) {
      expect(wt?.access?.admitWorker?.({ id: '2', name: 'worktree', args: { action: denied } })).toContain('worker 仅允许 worktree(action: "list")')
    }
  })

  test('注册：名为空即拒——定义面不许出现无名工具', () => {
    expect(() =>
      makeToolDeps({
        tools: [
          {
            spec: { name: '', summary: '无名', parameters: {}, danger: { level: 'light' } },
            prepare: args => args,
    run: () => Promise.resolve({ ok: true, output: '' }),
          },
        ],
      }),
    ).toThrow(/名/)
  })
})
