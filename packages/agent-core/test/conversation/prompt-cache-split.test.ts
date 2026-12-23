import { describe, expect, test } from 'bun:test'
import type { BackgroundRunning, WorktreePromptInfo } from '@magic/protocol'
import { createAgentHooks, type AgentHookRegistry, type ModelGateway, type ModelRequest } from '@magic/agent-core'
import { makeFauxRecords } from '../support/faux/index.ts'
import { agentLoop } from '../../src/conversation/agent-loop.ts'
import { COMPACT_INSTRUCTION_PREFIX } from '../../src/conversation/brief.ts'
import { RUNTIME_STATE_HEADING, assembleContext } from '../../src/conversation/context.ts'
import { createConversationSession } from '../../src/conversation/service.ts'
import {
  buildDynamicTurnTail,
  buildStaticSystemPrompt,
  buildTurnPromptParts,
  buildTurnSystemPrompt,
} from '../../src/conversation/turn-cycle.ts'
import { makeLoopRuntime, makeStage, waitUntilIdle } from './support/harness.ts'

const SESSION = 's-cache-split'
const AT = 1_700_000_000_000

function renderBgTail(runs: readonly BackgroundRunning[]): string | undefined {
  if (runs.length === 0) return undefined
  return `## 还在跑的后台命令\n${runs.map((r) => `- ${r.id}：${r.command}`).join('\n')}`
}

function renderWtTail(wt: WorktreePromptInfo | undefined): string | undefined {
  if (wt === undefined) return undefined
  const branch = wt.git?.branch ?? 'detached'
  return `## 当前工作树\n- 分支 ${branch}（${wt.activeRoot}）`
}

function withTailHooks(providers: readonly (() => string | undefined | Promise<string | undefined>)[]): AgentHookRegistry {
  const hooks = createAgentHooks()
  for (const [index, fn] of providers.entries()) {
    hooks.register('beforeModelCall', {
      id: `test.tail-${index}`,
      tier: 'extension',
      order: index,
      async run(ctx) {
        const block = await fn()
        return block === undefined || block === ''
          ? { action: 'continue' }
          : { action: 'continue', result: [...ctx.result, block] }
      },
    })
  }
  return hooks
}

describe('静态系统前缀与动态尾块拆分', () => {
  test('静态前缀仅含四段/环境/规约/技能，beforeModelCall 尾块/collaboration/plan 变化时静态前缀字节完全不变', async () => {
    const stage = makeStage()
    let bg: readonly BackgroundRunning[] = []
    let wt: WorktreePromptInfo | undefined
    let collabText: string | undefined

    const runtime = makeLoopRuntime(stage, {
      hooks: withTailHooks([() => renderBgTail(bg), () => renderWtTail(wt)]),
      collaboration: {
        consume: async () => false,
        context: async () => collabText,
        admit: () => undefined,
        requested: () => undefined,
      },
      rules: {
        promptFor: async (base) => `${base}\n\n## 项目规约\n- 规则一`,
        preflight: async () => ({ kind: 'pass' }),
      },
      skills: {
        promptFor: async (base) => `${base}\n\n## 可用技能\n- \`review\`：审查`,
      },
    })

    const initialStatic = await buildStaticSystemPrompt(runtime)
    expect(initialStatic).toContain('## 身份')
    expect(initialStatic).toContain('## 环境')
    expect(initialStatic).toContain('## 项目规约')
    expect(initialStatic).toContain('## 可用技能')
    expect(await buildDynamicTurnTail(runtime)).toBeUndefined()

    bg = [{ id: 'bg-1', command: 'bun run dev', outputPath: '/tmp/bg-1.log' }]
    wt = {
      primaryRoot: '/ws/repo',
      activeRoot: '/ws/repo-wt',
      alias: 'feat',
      managed: true,
      git: {
        root: '/ws/repo-wt',
        worktreeRoot: '/ws/repo-wt',
        commonDir: '/ws/repo/.git',
        repoName: 'repo',
        branch: 'feat/cache',
        isWorktree: true,
        isSubmodule: false,
      },
    }
    collabText = '当前职责：实现 Prompt Caching。'
    const planNote = { goal: '完成缓存改造', steps: [{ text: '拆分前后缀', status: 'in_progress' as const }], notes: '不改契约' }
    const planEntry = stage.records.appendEntry({
      kind: 'tool-result',
      content: { text: '已保存计划' },
      payload: {
        ok: true,
        output: { text: '已保存计划' },
        plan: planNote,
      },
      at: AT,
    })
    stage.records.writePlan(runtime.session, { entry: planEntry, plan: planNote })

    const parts = await buildTurnPromptParts(runtime)
    expect(parts.staticSystem).toBe(initialStatic)
    expect(parts.staticSystem).not.toContain('还在跑的后台命令')
    expect(parts.staticSystem).not.toContain('当前工作树')
    expect(parts.staticSystem).not.toContain('当前职责：实现 Prompt Caching。')
    expect(parts.staticSystem).not.toContain('【当前计划】')

    expect(parts.dynamicTail).toContain('## 还在跑的后台命令')
    expect(parts.dynamicTail).toContain('## 当前工作树')
    expect(parts.dynamicTail).toContain('当前职责：实现 Prompt Caching。')
    expect(parts.dynamicTail).toContain('【当前计划】')
    expect(parts.dynamicTail).toContain('完成缓存改造')

    const combined = await buildTurnSystemPrompt(runtime)
    expect(combined).toBe(`${parts.staticSystem}\n\n${parts.dynamicTail}`)
  })

  test('assembleContext 在空会话、首轮、图片多模态、工具结果轮与压缩轮保持角色合法且不污染前序历史', async () => {
    const empty = makeFauxRecords()
    expect(await assembleContext({ records: empty, session: SESSION, systemPrompt: 'SYS' }))
      .toEqual([{ role: 'system', content: 'SYS' }])

    const emptyWithTail = await assembleContext({
      records: empty,
      session: SESSION,
      systemPrompt: 'SYS',
      dynamicTail: '【当前计划】\n步骤：无',
    })
    expect(emptyWithTail).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: `${RUNTIME_STATE_HEADING}\n【当前计划】\n步骤：无` },
    ])

    const firstTurn = makeFauxRecords()
    firstTurn.appendEntry({ kind: 'user', content: { text: '你好' }, at: AT })
    const firstTurnMsgs = await assembleContext({
      records: firstTurn,
      session: SESSION,
      systemPrompt: 'SYS',
      dynamicTail: '【当前计划】\n步骤：无',
    })
    expect(firstTurnMsgs.map(m => m.role)).toEqual(['system', 'user'])
    expect(firstTurnMsgs[1]).toEqual({ role: 'user', content: `你好\n\n${RUNTIME_STATE_HEADING}\n【当前计划】\n步骤：无` })

    const withImage = makeFauxRecords()
    const img = new Uint8Array([1, 2, 3])
    const blob = await withImage.blobs.put(img)
    withImage.appendEntry({
      kind: 'user',
      content: { text: '看 Image#1' },
      payload: {
        refs: [{ kind: 'image', at: 2, marker: 'Image#1', source: '/a.png', label: 'a.png', name: 'a.png', mime: 'image/png', blob }],
      },
      at: AT,
    })
    const imgMsgs = await assembleContext({
      records: withImage,
      session: SESSION,
      systemPrompt: 'SYS',
      dynamicTail: '【当前计划】\n步骤：无',
    })
    expect(imgMsgs.map(m => m.role)).toEqual(['system', 'user'])
    const imgUser = imgMsgs[1]
    if (imgUser?.role !== 'user' || typeof imgUser.content === 'string') throw new Error('expected multipart user')
    expect(imgUser.content.some(p => p.type === 'image')).toBe(true)
    expect(imgUser.content.at(-1)).toEqual({ type: 'text', text: `\n\n${RUNTIME_STATE_HEADING}\n【当前计划】\n步骤：无` })

    const toolTurn = makeFauxRecords()
    toolTurn.appendEntry({ kind: 'user', content: { text: '修一下' }, at: AT })
    toolTurn.appendEntry({ kind: 'assistant', content: { text: '' }, at: AT + 1 })
    toolTurn.appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'c1', name: 'read', args: { path: 'a.ts' } }, at: AT + 2 })
    toolTurn.appendEntry({ kind: 'tool-result', content: { text: '文件内容' }, payload: { ok: true, output: { text: '文件内容' }, call: 'c1' }, at: AT + 3 })
    const baseline = await assembleContext({ records: toolTurn, session: SESSION, systemPrompt: 'SYS' })
    const withTail = await assembleContext({ records: toolTurn, session: SESSION, systemPrompt: 'SYS', dynamicTail: '【当前计划】\n目标：A' })
    expect(withTail.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(withTail.slice(0, baseline.length)).toEqual([...baseline])
    expect(withTail.at(-1)).toEqual({ role: 'user', content: `${RUNTIME_STATE_HEADING}\n【当前计划】\n目标：A` })

    const compacted = makeFauxRecords()
    const u1 = compacted.appendEntry({ kind: 'user', content: { text: '旧目标' }, at: AT })
    const a1 = compacted.appendEntry({ kind: 'assistant', content: { text: '旧回复' }, at: AT + 1 })
    compacted.coverage.publish({ previousSummary: null, from: u1, through: a1, at: AT + 2, format: 'compaction-v2', text: '摘要正文', retainedUsers: [u1] })
    const compactOnlyMsgs = await assembleContext({ records: compacted, session: SESSION, systemPrompt: 'SYS', dynamicTail: '【当前计划】\n目标：A' })
    expect(compactOnlyMsgs.map(m => m.role)).toEqual(['system', 'user', 'user'])
    expect(compactOnlyMsgs[0]).toEqual({ role: 'system', content: 'SYS' })
    expect(compactOnlyMsgs[2]).toEqual({ role: 'user', content: `旧目标\n\n${RUNTIME_STATE_HEADING}\n【当前计划】\n目标：A` })
  })

  test('动态尾块计入 fitBudget 预算且不把动态尾消息当成可裁掉的最后一段交互', async () => {
    const records = makeFauxRecords()
    records.appendEntry({ kind: 'user', content: { text: '第一段' }, at: AT })
    records.appendEntry({ kind: 'assistant', content: { text: 'a'.repeat(6_000) }, at: AT + 1 })
    records.appendEntry({ kind: 'user', content: { text: '最新请求' }, at: AT + 2 })
    records.appendEntry({ kind: 'assistant', content: { text: '准备调工具' }, at: AT + 3 })
    records.appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'c1', name: 'read', args: { path: 'a.ts' } }, at: AT + 4 })
    records.appendEntry({ kind: 'tool-result', content: { text: '短结果' }, payload: { ok: true, output: { text: '短结果' }, call: 'c1' }, at: AT + 5 })

    const msgs = await assembleContext({
      records,
      session: SESSION,
      systemPrompt: 'SYS',
      budget: 2_000,
      dynamicTail: '【当前计划】\n目标：保留最新请求',
    })
    const serialized = JSON.stringify(msgs)
    expect(serialized).not.toContain('第一段')
    expect(serialized).toContain('最新请求')
    expect(serialized).toContain('保留最新请求')
    expect(msgs.at(-1)?.role).toBe('user')

    await expect(assembleContext({
      records,
      session: SESSION,
      systemPrompt: 'SYS',
      budget: 1_000,
      dynamicTail: '大'.repeat(2_000),
    })).rejects.toThrow(/超出输入预算/)
  })

  test('多轮工具流中 plan/tailBlocks 变动时 system 与前置历史字节不变且动态尾块不落库', async () => {
    let bgRuns: readonly BackgroundRunning[] = []
    let branch = 'main'
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'plan', args: { goal: '步骤一', steps: [{ text: '步骤一', status: 'in_progress' }] } }] },
        { toolCalls: [{ name: 'exec', args: { command: 'echo hi' } }] },
        { text: '全部完成' },
      ],
      handlers: {
        plan: () => {
          bgRuns = [{ id: 'bg-1', command: 'bun dev', outputPath: '/tmp/bg-1.log' }]
          branch = 'feat/next'
          return {
            ok: true,
            output: '已更新',
            plan: { goal: '第一版目标', steps: [{ text: '步骤一', status: 'in_progress' }], notes: '' },
          }
        },
        exec: () => {
          bgRuns = []
          branch = 'feat/done'
          return {
            ok: true,
            output: '已执行',
            plan: { goal: '第二版目标', steps: [{ text: '步骤一', status: 'completed' }], notes: '已完成' },
          }
        },
      },
    })

    const runtime = makeLoopRuntime(stage, {
      hooks: withTailHooks([
        () => renderBgTail(bgRuns),
        () => renderWtTail({
          primaryRoot: '/ws/app',
          activeRoot: '/ws/app',
          git: { root: '/ws/app', worktreeRoot: '/ws/app', commonDir: '/ws/app/.git', repoName: 'app', branch, isWorktree: false, isSubmodule: false },
        }),
      ]),
    })

    expect(await agentLoop(runtime, { text: '开始工作' }, new AbortController().signal)).toBe('settled')
    expect(stage.gateway.requests).toHaveLength(3)
    const [req0, req1, req2] = stage.gateway.requests as [ModelRequest, ModelRequest, ModelRequest]

    expect(req0.messages[0]).toEqual(req1.messages[0])
    expect(req1.messages[0]).toEqual(req2.messages[0])
    expect(JSON.stringify(req0.messages[0])).not.toContain('当前工作树')

    const stablePrefixOfReq1 = req1.messages.slice(0, -1)
    expect(req2.messages.slice(0, stablePrefixOfReq1.length)).toEqual(stablePrefixOfReq1)
    expect(req1.messages.at(-1)).toMatchObject({ role: 'user' })
    expect(JSON.stringify(req1.messages.at(-1))).toContain('第一版目标')
    expect(JSON.stringify(req1.messages.at(-1))).toContain('bg-1')
    expect(JSON.stringify(req1.messages.at(-1))).toContain('分支 feat/next')

    expect(JSON.stringify(req2.messages.at(-1))).toContain('第二版目标')
    expect(JSON.stringify(req2.messages.at(-1))).not.toContain('bg-1')
    expect(JSON.stringify(req2.messages.at(-1))).toContain('分支 feat/done')

    const rawEntries = stage.records.entries.map(e => JSON.stringify(e.content))
    expect(rawEntries.some(text => text.includes(RUNTIME_STATE_HEADING))).toBe(false)
    expect(rawEntries.some(text => text.includes('## 当前工作树'))).toBe(false)
    expect(rawEntries.some(text => text.includes('## 还在跑的后台命令'))).toBe(false)
  })

  test('内联压缩与主轮次共享完全一致的静态系统前缀（不含动态尾块）', async () => {
    const stage = makeStage()
    const requests: ModelRequest[] = []
    const gateway: ModelGateway = {
      stream(req, opts) {
        requests.push(structuredClone(req))
        const last = req.messages.at(-1)
        const isCompact = last?.role === 'user'
          && typeof last.content === 'string'
          && last.content.startsWith(COMPACT_INSTRUCTION_PREFIX)
        return makeStage({
          turns: [isCompact ? { text: '## 目标与当前状态\n压缩完成\n## 未完成与下一步\n继续' } : { text: '收到' }],
        }).gateway.stream(req, opts)
      },
    }

    const service = createConversationSession({
      session: 's-compact-prefix',
      prompt: stage.promptVars,
      gateway,
      tools: stage.toolDomain,
      records: stage.records,
      sink: stage.sink,
      stamper: stage.stamper,
      hooks: withTailHooks([
        () => renderBgTail([{ id: 'bg-1', command: 'sleep 30', outputPath: '/tmp/bg-1.log' }]),
        () => renderWtTail({
          primaryRoot: '/w',
          activeRoot: '/w',
          git: { root: '/w', worktreeRoot: '/w', commonDir: '/w/.git', repoName: 'w', branch: 'dev', isWorktree: false, isSubmodule: false },
        }),
      ]),
    })

    try {
      stage.records.appendEntry({ kind: 'user', content: { text: '第一句' }, at: AT })
      stage.records.appendEntry({ kind: 'assistant', content: { text: '第一答' }, at: AT + 1 })
      service.submit({ text: '第二句' })
      await waitUntilIdle(stage.sink)

      const compactOutcome = await service.compact({ requestId: 'cmp-1' }, new AbortController().signal, () => {})
      expect(compactOutcome.state).toBe('completed')
      expect(requests).toHaveLength(2)

      const [mainReq, compactReq] = requests as [ModelRequest, ModelRequest]
      expect(compactReq.messages[0]).toEqual(mainReq.messages[0])
      expect(JSON.stringify(compactReq.messages[0])).not.toContain('还在跑的后台命令')
      expect(JSON.stringify(compactReq.messages[0])).not.toContain('当前工作树')
      expect(JSON.stringify(compactReq.messages)).not.toContain(RUNTIME_STATE_HEADING)
    } finally {
      await service.shutdown()
    }
  })
})
