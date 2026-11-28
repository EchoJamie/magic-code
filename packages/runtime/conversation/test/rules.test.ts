/**
 * U32 · 规约的送达 —— 判据：**副作用之前送到 · 同一份材料不循环拦 · 重审后只执行一次**。
 *
 * 本文件咬**对话域这一半**：什么时候送、拦在哪儿、拦完怎么接上。上游（从盘上读得到什么）
 * 归执行域，判据在 `packages/execution/test/rules.test.ts`；真装配那一跳在
 * `apps/cli/test/rules.test.ts`。
 *
 * 判定法：`ProjectRules` 用**桩**（本域只认端口，读盘不是它的事），看的是三样——
 * ① **模型真收到的那份请求**（`gateway.requests[i].messages` 的首条系统消息）；
 * ② **工具的副作用**（桩处理器记下「真被写了哪几个文件」——不是「模型请求了哪几个」）；
 * ③ **落账的条目**（配对闭没闭合、规约有没有混进历史）。
 */

import { describe, expect, test } from 'bun:test'
import type {
  Entry,
  ProjectRule,
  ProjectRules,
  RulesLoad,
  RulesProblem,
  ToolCall,
  ToolSpec,
} from '@magic/contracts'
import { agentLoop } from '../src/agent-loop.ts'
import type { LoopRuntime } from '../src/agent-loop.ts'
import {
  PROJECT_RULES_BLOCK_ID,
  PROJECT_RULES_HEADING,
  buildSystemPrompt,
  renderProjectRulesBlock,
  splitSystemPrompt,
  withProjectRules,
} from '../src/prompt/index.ts'
import type { PromptVars } from '../src/prompt/index.ts'
import { MAX_SCOPE_TARGETS, createRulesDelivery, needsReviewText, overflowText } from '../src/rules.ts'
import { makeLoopRuntime, makeStage } from './support/harness.ts'
import type { Stage } from './support/harness.ts'

// —— 夹具 ——

const PROMPT: PromptVars = { cwd: '/w', shell: '/bin/sh', platform: 'darwin', date: '2026-09-18' }

/** 写文件工具——受约束的那个目标就是它的 `path`。 */
const WRITE_SPEC: ToolSpec = {
  name: 'write',
  summary: '新建 / 整写文件',
  parameters: {},
  danger: { level: 'by-call', note: '新建＝轻；覆盖＝必闸' },
}

/**
 * 一条规约文档——只填断言要看的字段。
 *
 * ⚠️ **没有版本号这一格**（2026-09-21 裁）：材料就是「来源 ＋ 范围 ＋ 条件 ＋ 正文」这几样，
 * 判「送过没有」靠下游逐字比这一份。故**同一份材料＝同一个入参**；要造「改过的规约」，
 * 改的就是它的正文（那才是真实现里发生的事：文件改了一个字）。
 */
function doc(
  name: string,
  text: string,
  root: string | null = '/w',
  paths: readonly string[] = [],
): ProjectRule {
  return {
    kind: 'magic-rules',
    path: root === null ? name : `${root}/${name}`,
    root,
    scope: root,
    paths,
    name,
    text,
  }
}

function load(
  documents: readonly ProjectRule[],
  problems: readonly RulesProblem[] = [],
  truncated = false,
): RulesLoad {
  return { documents, problems, truncated }
}

/** 规约来源桩——本域只认端口；「从哪儿读出来这些」不是它的事。 */
function stubRules(answer: (targets: readonly string[]) => RulesLoad): ProjectRules {
  return { load: async targets => answer(targets) }
}

/**
 * 一束接线：写过的路径记在 `written` 里（**副作用**的观察面）。
 * `onWrite` 给「跑动中途改了点什么」用（如改规约——验证「新输入读取修改后的规则」）。
 */
function stageWith(
  answer: (targets: readonly string[]) => RulesLoad,
  turns: readonly unknown[],
  onWrite?: (path: string, index: number) => void,
) {
  const written: string[] = []

  const stage = makeStage({
    turns: turns as never,
    definitions: [WRITE_SPEC],
    handlers: {
      write: (call) => {
        const path = String(call.args['path'])
        written.push(path)
        onWrite?.(path, written.length - 1)
        return { ok: true, output: `写了 ${path}` }
      },
    },
  })

  const runtime = makeLoopRuntime(stage, {
    rules: createRulesDelivery(stubRules(answer)),
  })

  return { stage, runtime, written }
}

/** 第 n 次模型请求里那条系统消息。 */
function systemOf(stage: Stage, index: number): string {
  const message = stage.gateway.requests[index]?.messages[0]
  return message?.role === 'system' ? message.content : ''
}

/** 条目 kind 序列——配对闭没闭合看它。 */
function kindsOf(stage: Stage): readonly string[] {
  return stage.records.entries.map((entry) => entry.kind)
}

/** 跑一个交代——不给信号（用例只关心跑完）。 */
function run(runtime: LoopRuntime, text: string): Promise<string> {
  return agentLoop(runtime, { text }, new AbortController().signal)
}

/**
 * 这一条是不是**被拦下**的那一笔（「需重审」/「超限」的回填）。
 *
 * 判别式是**产生处写下的那一位** `notExecuted`（2026-09-20 三轮裁）——不再看 `ok: false`：
 * 「没跑」与「跑了没成」是两回事，拿 `ok` 当判别式会把一笔真失败也算进来。
 */
function isHeld(entry: Entry): boolean {
  const payload: unknown = entry.payload
  return (
    entry.kind === 'tool-result' &&
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { notExecuted?: unknown }).notExecuted === true
  )
}

/** 被拦下的那几笔——「拦了几次」的断言读起来最省事。 */
function heldCount(stage: Stage): number {
  return stage.records.entries.filter(isHeld).length
}

/** 被拦下那一笔**回填给模型的原话**（回填说了什么、没说什么，读它）。 */
function heldText(stage: Stage): string {
  const content = stage.records.entries.find(isHeld)?.content

  return content !== undefined && 'text' in content ? content.text : ''
}

// —— ① 材料 ——

describe('项目规约块 —— 摆在系统提示词末尾，没有可说的就不摆', () => {
  test('一条规约都没有：**产物一字不动**（无规约时原行为）', () => {
    const base = buildSystemPrompt(PROMPT)

    expect(withProjectRules(base, load([]))).toBe(base)
    expect(renderProjectRulesBlock({ documents: [], problems: [] })).toBeUndefined()
  })

  test('有规约：标题 + 来源 + 正文，且**只报问题也照样出块**', () => {
    const base = buildSystemPrompt(PROMPT)
    const prompt = withProjectRules(base, load([doc('src/AGENTS.md', '先跑 bun run check')]))

    expect(prompt.startsWith(base)).toBe(true)
    expect(prompt).toContain(PROJECT_RULES_HEADING)
    expect(prompt).toContain('〔src/AGENTS.md')
    expect(prompt).toContain('先跑 bun run check')
    // 三句边界是材料的一部分（不是装饰）：用户此刻说的话优先、规约不授权
    expect(prompt).toContain('用户本次的明确交代优先于它们')

    const onlyProblems = renderProjectRulesBlock({
      documents: [],
      problems: [{ path: '/w/.magic/rules/bad.md', message: '读不懂', kind: 'error' }],
    })
    expect(onlyProblems?.body).toContain('没能加载的规约')
    expect(onlyProblems?.body).toContain('/w/.magic/rules/bad.md')
  })

  test('每条都带**所属根**（2026-09-20 裁：单根也报——材料要自足，范围不能靠猜）', () => {
    const two = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲', '/w/a'), doc('AGENTS.md', '乙', '/w/b')],
      problems: [],
    })
    expect(two?.body).toContain('〔AGENTS.md（根 /w/a）〕')
    expect(two?.body).toContain('〔AGENTS.md（根 /w/b）〕')

    // 单根也报：模型据此把这条规约与它手上的工作目录对上，不必靠猜
    const single = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲', '/w/a')],
      problems: [],
    })
    expect(single?.body).toContain('〔AGENTS.md（根 /w/a）〕')
  })

  test('**范围与条件随材料一起走**——不能剥完 YAML 只剩正文（2026-09-20 裁）', () => {
    // 子目录那份：根之外还要报「管到哪儿」
    const scoped = renderProjectRulesBlock({
      documents: [
        {
          ...doc('src/AGENTS.md', 'src 里先跑 check', '/w'),
          scope: '/w/src',
        },
      ],
      problems: [],
    })
    expect(scoped?.body).toContain('〔src/AGENTS.md（根 /w · 管 /w/src）〕')

    // 条件规则：`paths` 必须露出来——否则它看上去与一条全局规则一模一样
    const conditional = renderProjectRulesBlock({
      documents: [doc('.magic/rules/frontend.md', '只用函数组件', '/w', ['src/**'])],
      problems: [],
    })
    expect(conditional?.body).toContain('只在 src/** 上适用')

    // 无条件的那条**不写那句**（没条件的规则不编一个条件出来）
    const unconditional = renderProjectRulesBlock({
      documents: [doc('.magic/rules/style.md', '一律中文', '/w')],
      problems: [],
    })
    expect(unconditional?.body).not.toContain('适用')
  })

  test('取舍那类（choice）**不进模型材料**——它说给用户听，不是说给模型听', () => {
    const block = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲的约定', '/w')],
      problems: [
        { path: '/w/.claude/rules/style.md', message: '同根同名：原生优先', kind: 'choice' },
      ],
    })
    expect(block?.body).not.toContain('同根同名')

    const withError = renderProjectRulesBlock({
      documents: [],
      problems: [{ path: '/w/.magic/rules/bad.md', message: '读不懂', kind: 'error' }],
    })
    expect(withError?.body).toContain('读不懂')
  })

  test('`splitSystemPrompt` 认得出这一块（少了它，规约会被算进环境块里）', () => {
    const prompt = withProjectRules(
      buildSystemPrompt(PROMPT),
      load([doc('AGENTS.md', '甲的约定')]),
    )

    const blocks = splitSystemPrompt(prompt)

    expect(blocks.at(-1)?.id).toBe(PROJECT_RULES_BLOCK_ID)
    expect(blocks.at(-1)?.body).toContain('甲的约定')
    // 环境块仍是它自己那一块——没有被后面的规约撑大
    expect(blocks.at(-2)?.id).toBe('environment')
    expect(blocks.at(-2)?.body).not.toContain('甲的约定')
  })
})

// —— ② 送达 ——

describe('无路径规则 —— 首次模型调用前载入', () => {
  test('第一条请求就带着它（不必等谁碰一下文件夹）', async () => {
    const answer = (): RulesLoad => load([doc('AGENTS.md', '本项目一律中文')])
    const { stage, runtime } = stageWith(answer, [{ text: '你好' }])

    await run(runtime, '随便聊聊')

    expect(systemOf(stage, 0)).toContain('本项目一律中文')
  })

  test('**不进条目流**——规约是常驻指令，不是这次对话里谁说的话', async () => {
    const answer = (): RulesLoad => load([doc('AGENTS.md', '本项目一律中文')])
    const { stage, runtime } = stageWith(answer, [{ text: '好' }])

    await run(runtime, '随便聊聊')

    expect(kindsOf(stage)).toEqual(['user', 'assistant'])
    expect(JSON.stringify(stage.records.entries)).not.toContain('本项目一律中文')
  })

  test('**压缩过也还在**：覆盖移出的是旧对话，规约挂在系统提示词上', async () => {
    const answer = (): RulesLoad => load([doc('AGENTS.md', '本项目一律中文')])
    const { stage, runtime } = stageWith(answer, [{ text: '好' }])
    const through = stage.records.appendEntry({ kind: 'user', content: { text: '旧交代' }, at: 1 })
    stage.records.coverage.publish({ previousSummary: null, from: through, through, at: 2, notesSaved: true })

    await run(runtime, '接着干')

    expect(systemOf(stage, 0)).toContain('本项目一律中文')
    expect(JSON.stringify(stage.gateway.requests[0]?.messages)).not.toContain('旧交代')
    expect(stage.gateway.requests[0]?.messages[1]).toEqual({ role: 'user', content: '接着干' })
  })

  test('改过的规约**下一趟就是新的**（每趟现读，不缓存）', async () => {
    let text = '第一版'
    const answer = (): RulesLoad => load([doc('AGENTS.md', text)])
    const { stage, runtime } = stageWith(answer, [{ text: '一' }, { text: '二' }])

    await run(runtime, '第一次')
    text = '第二版'
    await run(runtime, '第二次')

    expect(systemOf(stage, 0)).toContain('第一版')
    expect(systemOf(stage, 1)).toContain('第二版')
  })
})

// —— ③ 目标预查：副作用之前 ——

describe('目标预查 —— 拦在副作用之前', () => {
  test('**首轮直接写受约束文件**：第一次写没发生 · 规则进了下一请求 · 重审后只执行一次', async () => {
    const constrained = doc('src/AGENTS.md', 'src 里先跑 bun run check')
    // 会话开局（目标为空）只送根一级；一碰到 src 才把那儿的约定交出来
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.includes('src/a.ts') ? load([doc('AGENTS.md', '根约定'), constrained]) : load([doc('AGENTS.md', '根约定')])

    const write = { name: 'write', args: { path: 'src/a.ts', content: 'x' } }
    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [write] }, // 第一轮：模型直接就要写
      { toolCalls: [write] }, // 重审后：照新规约重新提出
      { text: '写完了' },
    ])

    expect(await run(runtime, '加一个文件')).toBe('settled')

    // ① **第一次写没发生**——副作用只在「规则已进上下文」之后产生一次
    expect(written).toEqual(['src/a.ts'])
    expect(stage.tools.calls).toHaveLength(1)

    // ② 规则**进了下一请求**（第一次请求里没有它，第二次请求里有）
    expect(systemOf(stage, 0)).not.toContain('先跑 bun run check')
    expect(systemOf(stage, 1)).toContain('先跑 bun run check')

    // ③ 那一批**回填了「需重审」**，且配对闭合（有调用必有结果）
    expect(kindsOf(stage)).toEqual([
      'user',
      'assistant',
      'tool-call',
      'tool-result', // 拦下那一笔：需重审
      'assistant',
      'tool-call',
      'tool-result', // 重审后那一笔：真执行
      'assistant',
    ])
    const held = stage.records.entries[3]
    expect(held?.content).toMatchObject({ text: needsReviewText([constrained]) })
    // **「没跑」这一位由产生处写在结果上**（落账与事件同源）——下游（外壳 / 重建）读它，
    // 不从正文里猜字眼（2026-09-20 三轮裁，改的是二轮的正文协议）
    expect(held?.payload).toMatchObject({ ok: false, notExecuted: true })
  })

  test('回填**首行**是给人看的那一句——说它「没跑」的是另一位，不是这行字', () => {
    const review = needsReviewText([doc('src/AGENTS.md', 'src 的约定')])
    const [reviewFirst, ...reviewRest] = review.split('\n')

    // 首行是屏上那一格照抄的**文案**（见 `rules.ts` 的 `UNEXECUTED_*`）：它得自己读出
    // 「没跑」来——这是**给人看的**要求，不是给某个判据看的
    expect(reviewFirst).toBe('未执行 · 规约已更新，重新审视后再操作')
    // 后头那几行照旧说全：为什么（哪几条）· 没执行过 · 接下来怎么办
    const said = reviewRest.join('\n')
    expect(said).toContain('src/AGENTS.md')
    expect(said).toContain('没有任何副作用发生')
    expect(said).toContain('重新提出')

    // 超限那一份同形（**不说「规约已更新」**：那儿的下一步是找用户，不是重提）
    const [overflowFirst] = overflowText().split('\n')
    expect(overflowFirst).toContain('未执行')
    expect(overflowFirst).not.toContain('规约已更新')
  })

  test('拦下的那一次**也发一对 `tool.call` ＋ `tool.result`**——一对齐来齐走，不留幽灵工具', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.length === 0 ? load([]) : load([doc('src/AGENTS.md', 'src 的约定')])

    const write = { name: 'write', args: { path: 'src/a.ts', content: 'x' } }
    const { stage, runtime } = stageWith(answer, [
      { toolCalls: [write] },
      { toolCalls: [write] },
      { text: '好了' },
    ])

    await run(runtime, '加一个文件')

    // 两次工具调用 ⇒ **两对**事件（扣下那笔也发）。首轮的口径是「扣下的一个事件都不发」，
    // 那在记录面站得住、**在界面面站不住**：真流式增量已经按 toolcall 通道建出一行工具，
    // 它等的是 `tool.call` 来认领——不发就是屏上一个永远转圈的幽灵（工单 6）。
    const calls = stage.sink.events.filter((event) => event.kind === 'tool.call')
    const results = stage.sink.events.filter((event) => event.kind === 'tool.result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)

    // **成对**——恢复的「在途识别」找的就是「有 call 无 result」那几笔，此处一笔都不该有
    const paired = new Set(results.map((event) => (event.data as { call: number }).call))
    expect(calls.every((event) => paired.has(event.id))).toBe(true)

    // **不宣称副作用已执行**：扣下那笔的结果是 `ok: false`
    const okFlags = results.map((event) => (event.data as { ok: boolean }).ok)
    expect(okFlags).toEqual([false, true])

    // **「没跑」由产生处标出**（`notExecuted`）——事件这一路与条目那一路同源：
    // 扣下那笔带着它，真跑那笔没有（不是靠正文首行认出来的）
    const notExecuted = results.map((event) => (event.data as { notExecuted?: true }).notExecuted)
    expect(notExecuted).toEqual([true, undefined])
  })

  test('**同一份材料不循环拦截**：送过之后再碰同一个目录，直接执行', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.length === 0 ? load([]) : load([doc('src/AGENTS.md', 'src 的约定')])

    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 触发拦截
      { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 重提 → 执行
      { toolCalls: [{ name: 'write', args: { path: 'src/b.ts' } }] }, // 同一目录，已送过 → 直接执行
      { text: '完事' },
    ])

    await run(runtime, '写两个文件')

    expect(written).toEqual(['src/a.ts', 'src/b.ts'])
    // 只拦过一次——拦第二次就是「同一份材料循环拦截」
    expect(systemOf(stage, 0)).not.toContain('src 的约定')
    expect(systemOf(stage, 1)).toContain('src 的约定')
    expect(systemOf(stage, 2)).toContain('src 的约定')
  })

  test('**正文一样、范围不同的两份是两份材料**：送过一份不等于另一份也送过', async () => {
    // 同一套约定按目录铺开（复制粘贴起手最常见的写法）：正文两字不差，管的地方不同。
    // 判「送过没有」若只看正文，送过根那份就等于说子目录那份也送过了——那份约束
    // **一次都不会送到**，而用户以为 `src` 有一份（这正是删掉版本号后最容易漏的一处）。
    const same = '本目录的约定：先跑 bun run check'
    const rootDoc = doc('AGENTS.md', same)
    const srcDoc = { ...doc('src/AGENTS.md', same), scope: '/w/src' }
    const delivery = createRulesDelivery(
      stubRules((targets) =>
        targets.includes('src/a.ts') ? load([rootDoc, srcDoc]) : load([rootDoc]),
      ),
    )

    // 会话开局只送根一级：进请求的是**根那份**
    await delivery.promptFor('')

    // 碰 `src` 的目标：子目录那份还没送过 ⇒ 拦（blocking 只报它——根那份刚送过）
    const batch = [{ id: 'a', name: 'write', args: { path: 'src/a.ts' } }]
    expect((await delivery.preflight(batch))).toEqual({
      kind: 'review',
      blocking: [expect.objectContaining({ name: 'src/AGENTS.md' })],
    })

    // 重审那一趟请求带着 `src` 的目标（钉住的），两份都送到 ⇒ 重提照常执行
    await delivery.promptFor('')
    expect((await delivery.preflight(batch))).toEqual({ kind: 'pass' })
  })

  test('**条件变了、正文一字未动**：送到模型的适用面不一样 ⇒ 也是另一份材料', async () => {
    // 「只在 src/** 上适用」与「只在 src/**、lib/** 上适用」是两句不同的话——后者适用范围
    // 更宽，而它**不在 `text` 里**（正文摘掉了 front-matter）。只比正文就会漏掉这一次重审。
    const narrow = doc('.magic/rules/style.md', '一律中文', '/w', ['src/**'])
    const wide = doc('.magic/rules/style.md', '一律中文', '/w', ['src/**', 'lib/**'])
    let current = narrow
    const delivery = createRulesDelivery(stubRules(() => load([current])))

    expect(narrow.text).toBe(wide.text) // 正文确实一字未动，变的只有条件
    await delivery.promptFor('')
    const batch = [{ id: 'a', name: 'write', args: { path: 'src/a.ts' } }]
    expect((await delivery.preflight(batch))).toEqual({ kind: 'pass' }) // 同一份材料：不拦

    current = wide // 用户给这条规则多加了一段适用路径
    expect((await delivery.preflight(batch))).toEqual({
      kind: 'review',
      blocking: [expect.objectContaining({ name: '.magic/rules/style.md' })],
    })
  })

  test('一批里前几条没碰到规约也要**整批**扣下（重提这句话得对整批成立）', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.includes('src/a.ts') ? load([doc('src/AGENTS.md', 'src 的约定')]) : load([])

    const { runtime, written } = stageWith(answer, [
      {
        toolCalls: [
          { name: 'write', args: { path: 'README.md' } },
          { name: 'write', args: { path: 'src/a.ts' } },
        ],
      },
      {
        toolCalls: [
          { name: 'write', args: { path: 'README.md' } },
          { name: 'write', args: { path: 'src/a.ts' } },
        ],
      },
      { text: '好了' },
    ])

    await run(runtime, '一起写')

    // 第一轮**一个都没写**（README.md 本身没有新规约，但它和 a.ts 是同一批）
    expect(written).toEqual(['README.md', 'src/a.ts'])
  })

  test('`exec` 这类没有路径参数的调用**不会被拦**（它推不出目标，限度写在使用面上）', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.length === 0 ? load([]) : load([doc('src/AGENTS.md', 'src 的约定')])

    const { stage, runtime } = stageWith(answer, [
      { toolCalls: [{ name: 'write', args: { command: 'ls' } }] },
      { text: '好了' },
    ])

    await run(runtime, '跑一下')

    expect(stage.tools.calls).toHaveLength(1)
    expect(systemOf(stage, 0)).not.toContain('src 的约定')
  })

  test('**规约在「请求装配完、工具还没跑」之间被改** ⇒ 另是一份材料 ⇒ 重拦一次（不是无脑循环）', async () => {
    let content = 'v1'
    let loads = 0
    const answer = (targets: readonly string[]): RulesLoad => {
      loads += 1
      const current = content
      // ⚠️ 这里按**取用次数**卡：第 5 次＝第三轮「请求装配」那一下。它照旧给 v1 的正文，
      // 而同一轮紧接着的**预查**（第 6 次）读到的是 v2——这正是「用户在模型跑动的那一下
      // 改了规约」在循环里的样子。次数是本实现的取用节律，改坏了这条用例会当场红。
      if (loads === 5) content = 'v2'

      return targets.length === 0 ? load([]) : load([doc('AGENTS.md', `约定-${current}`)])
    }

    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 拦（v1）
      { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 执行（v1 已送）
      { toolCalls: [{ name: 'write', args: { path: 'src/b.ts' } }] }, // 预查读到 v2 → 再拦一次
      { toolCalls: [{ name: 'write', args: { path: 'src/b.ts' } }] }, // 执行
      { text: '好了' },
    ])

    await run(runtime, '写文件')

    // 每个文件各只写一次——重拦之后重提的那一次没有写第二遍
    expect(written).toEqual(['src/a.ts', 'src/b.ts'])
    expect(systemOf(stage, 1)).toContain('约定-v1')
    expect(systemOf(stage, 2)).toContain('约定-v1') // 第三轮的请求还带着旧版
    expect(systemOf(stage, 3)).toContain('约定-v2') // 拦下之后才换上新版
    // 两次「需重审」——第二次是改版引起的，不是无脑循环
    expect(heldCount(stage)).toBe(2)
  })

  test('**规约在两轮之间被改**：下一趟请求直接带新版，**不多拦一次**（送达在拦之前）', async () => {
    let content = 'v1'
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.length === 0 ? load([]) : load([doc('AGENTS.md', `约定-${content}`)])

    const { stage, runtime, written } = stageWith(
      answer,
      [
        { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 拦（v1 没送过）
        { toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, // 执行（v1 已送）
        { toolCalls: [{ name: 'write', args: { path: 'src/b.ts' } }] }, // v2 已在请求里送出 → 直接执行
        { text: '好了' },
      ],
      // 写第一个文件的当口，用户把规约改了——下一趟**请求装配**就会读到新版
      (_path, index) => {
        if (index === 0) content = 'v2'
      },
    )

    await run(runtime, '写文件')

    // 新版随下一趟请求一起送到，故调用**不必再拦一次**——拦是留给「送到之前就动手」的
    expect(written).toEqual(['src/a.ts', 'src/b.ts'])
    expect(systemOf(stage, 1)).toContain('约定-v1')
    expect(systemOf(stage, 2)).toContain('约定-v2')
    expect(heldCount(stage)).toBe(1)
  })
})

// —— ④ 与既有的循环控制相处 ——

describe('预查不妨碍既有的控制流', () => {
  test('**中断仍然有效**：信号已中止时不执行工具，也不落条目的调用对', async () => {
    const answer = (): RulesLoad => load([])
    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [{ name: 'write', args: { path: 'a.ts' } }] },
      { text: '不该走到' },
    ])

    const controller = new AbortController()
    controller.abort()

    expect(await agentLoop(runtime, { text: '动手' }, controller.signal)).toBe('aborted')
    expect(written).toEqual([])
    expect(kindsOf(stage)).toEqual([]) // 已中止的执行不再消费输入。
  })

  test('**历史**作用域有上界（先进先出）——长会话不会把碰过的每一个目录都攒着', async () => {
    /** 每次 `load` 被问了哪些目标——分两拨记：预查那一趟与**下一次请求**那一趟。 */
    let asked: readonly string[] = []
    const delivery = createRulesDelivery(
      stubRules((targets) => {
        asked = targets
        return load([])
      }),
    )

    const calls: readonly ToolCall[] = Array.from(
      { length: MAX_SCOPE_TARGETS + 10 },
      (_unused, index) => ({
        id: `c${index}`,
        name: 'write',
        args: { path: `d${index}/x.ts` },
      }),
    )

    // **预查查的是这一批的全部目标**（2026-09-20 裁：先查完整当前批，不先裁再查）——
    // 首轮实测：同批 65 次写、第一个目标有规约，全部写成功且任何请求都没收到那份规约
    await delivery.preflight(calls)
    expect(asked).toHaveLength(MAX_SCOPE_TARGETS + 10)

    // 而**下一次请求**（历史那一截）照旧有界：最早的 10 个目标已经出队
    await delivery.promptFor('')
    expect(asked).toHaveLength(MAX_SCOPE_TARGETS)
    expect(asked).not.toContain('d0/x.ts') // 最早那个已出队
    expect(asked).toContain(`d${MAX_SCOPE_TARGETS + 9}/x.ts`) // 最近这个在
  })

  test('**被拦批的目标被钉住**：下一次请求一定带上它们的规约（不先裁再送＝不转圈）', async () => {
    /** 只有 `src` 有规约——其余目标什么都读不出来。 */
    const delivery = createRulesDelivery(
      stubRules((targets) =>
        targets.includes('src/a.ts')
          ? load([doc('src/AGENTS.md', 'src 的约定')])
          : load([]),
      ),
    )

    // 先让历史作用域被 64 个别的目标填满（`src` 不在其中）
    await delivery.promptFor('')
    await delivery.preflight(
      Array.from({ length: MAX_SCOPE_TARGETS }, (_unused, index) => ({
        id: `c${index}`,
        name: 'write',
        args: { path: `plain/f${index}.ts` },
      })),
    )

    // 现在提一个 src 的目标：这一批必须被拦（它的规约还没送达）
    const batch = [{ id: 'x', name: 'write', args: { path: 'src/a.ts' } }]
    expect((await delivery.preflight(batch))).toEqual({
      kind: 'review',
      blocking: [expect.objectContaining({ name: 'src/AGENTS.md' })],
    })

    // **下一次请求必须带上 src**——否则「拦了又裁、裁了又拦」是一个死循环，
    // 而模型永远看不到那份规约（首轮实测：账上记着「送过」，于是直接放行）
    const asked: string[][] = []
    const probing = createRulesDelivery(
      stubRules((targets) => {
        asked.push([...targets])
        return load([])
      }),
    )
    await probing.preflight(batch)
    await probing.promptFor('')
    expect(asked.at(-1)).toContain('src/a.ts')

    // 送达之后重提 ⇒ 放行（重审后只执行一次）
    const after = createRulesDelivery(
      stubRules((targets) =>
        targets.includes('src/a.ts') ? load([doc('src/AGENTS.md', 'src 的约定')]) : load([]),
      ),
    )
    await after.promptFor('')
    expect((await after.preflight(batch)).kind).toBe('review')
    await after.promptFor('') // 重审那一趟请求——规约真送出去了
    expect((await after.preflight(batch))).toEqual({ kind: 'pass' })
  })

  test('**送达＝最近一次请求里有它**：被挤出之后重访，照样拦（首轮是永久账，直接放行）', async () => {
    const withGuard = (targets: readonly string[]): RulesLoad =>
      targets.includes('guard/f.ts') ? load([doc('guard/AGENTS.md', 'guard 的约定')]) : load([])
    const delivery = createRulesDelivery(stubRules(withGuard))

    await delivery.promptFor('')
    expect((await delivery.preflight([{ id: 'a', name: 'write', args: { path: 'guard/f.ts' } }])).kind).toBe('review')
    await delivery.promptFor('') // 规约送达
    expect((await delivery.preflight([{ id: 'a', name: 'write', args: { path: 'guard/f.ts' } }]))).toEqual({ kind: 'pass' })

    // 64 个新目标把它挤出**历史**作用域 ⇒ 下一次请求里**没有它了**
    await delivery.preflight(
      Array.from({ length: MAX_SCOPE_TARGETS }, (_unused, index) => ({
        id: `p${index}`,
        name: 'write',
        args: { path: `plain/f${index}.ts` },
      })),
    )
    expect((await delivery.promptFor(''))).not.toContain('guard 的约定')

    // 于是回头再碰 guard：**必须再拦一次**——因为当下这次请求里确实没有那份规约
    expect((await delivery.preflight([{ id: 'b', name: 'write', args: { path: 'guard/f.ts' } }])).kind).toBe('review')
  })

  test('**材料没读完整**：这一批停住，回填**不谎称「已送入上下文」**且不让模型重提', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.includes('src/a.ts')
        ? load([doc('src/AGENTS.md', 'src 的约定')], [], true) // truncated：回来那份不是全的
        : load([])

    const write = { name: 'write', args: { path: 'src/a.ts', content: 'x' } }
    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [write] },
      { text: '那算了' },
    ])

    await run(runtime, '写一个')

    // **没执行**（不静默动手）……
    expect(written).toEqual([])

    // ……且回填说的是「没读完整 ＋ 去看诊断」，**不说**「已送入上下文」
    const held = stage.records.entries.filter(isHeld)
    expect(held).toHaveLength(1)
    // 没读完整这一路与重审那一路**同一件事**：压根没跑 ⇒ 产生处标 `notExecuted`
    expect(held[0]?.payload).toMatchObject({ ok: false, notExecuted: true })
    const content = held[0]?.content
    const said = content !== undefined && 'text' in content ? content.text : ''
    // 判据是**规格那几件**（2026-09-20 四轮裁改了文案：不再说「装不下」——不可读 / 层级
    // 太深都不是「多」，那种失准的说法由三种触发共用一句）。**逐字那一行**锚在真装配
    // 那两条上（屏上那一格照抄首行）：`apps/cli/test/rules.test.ts`。
    expect(said).toContain('未完整读取') // ① 没读完整这个事实
    expect(said).toContain('magic --check') // ② 原因在哪儿看（这句只把人指过去，不自己编）
    expect(said).toContain('不要重提')
    expect(said).not.toContain('已送入上下文')
  })

  test('**超限独立于「回来的是不是新内容」**：那份不全 ⇒ 停批，哪怕一条文档都没返回', async () => {
    // 这一趟 `load` 给的是**空 `documents` ＋ `truncated`**——这正是真实现里 65 份的样子：
    // 第 65 份（`guard/AGENTS.md`）被份数上限**挡在门外**，压根进不了 `documents`。
    // 首轮把 `truncated` 套在「blocking 非空」里 ⇒ 这条 ⇒ 直接放行：实测 `written=true`、
    // 那份约束**一次都没送到**，而写已经发生了（二轮退回的端到端阻塞）。
    const answer = (): RulesLoad => load([], [], true)

    const write = { name: 'write', args: { path: 'guard/result.txt', content: 'SIDE_EFFECT' } }
    const { stage, runtime, written } = stageWith(answer, [{ toolCalls: [write] }, { text: '好' }])

    await run(runtime, '写一个')

    // **副作用一次都没发生**——完整性不成立就不动手，而不是「没看见新内容就动手」
    expect(written).toEqual([])

    // 回填照旧说「没读完整」那一套（不是「需重审」——没照诊断处置之前，重提也还是读不全）
    const said = heldText(stage)
    expect(said).toContain('未完整读取')
    expect(said).toContain('不要重提')
    expect(said).not.toContain('已送入上下文')
  })

  test('**没有新规约时，行为与不接线一字不差**（无规约工作区的原行为）', async () => {
    const answer = (): RulesLoad => load([])
    const write = { name: 'write', args: { path: 'a.ts' } }
    const { stage, runtime, written } = stageWith(answer, [
      { toolCalls: [write] },
      { text: '好了' },
    ])

    expect(await run(runtime, '写一个')).toBe('settled')

    expect(written).toEqual(['a.ts'])
    expect(kindsOf(stage)).toEqual(['user', 'assistant', 'tool-call', 'tool-result', 'assistant'])
    expect(systemOf(stage, 0)).not.toContain(PROJECT_RULES_HEADING)
  })

  test('**参数校验先于规约预检**：无效调用不被规约拦截，直接返回参数错', async () => {
    const answer = (targets: readonly string[]): RulesLoad =>
      targets.includes('src/a.ts') ? load([doc('src/AGENTS.md', 'src 的约定')]) : load([])

    const stage = makeStage({
      turns: [{ toolCalls: [{ name: 'write', args: { path: 'src/a.ts' } }] }, { text: '已改' }],
      definitions: [WRITE_SPEC],
      handlers: {
        write: (call) => call.args['content'] === undefined
          ? { ok: false, output: '参数错误（write）：缺少必填字段 content' }
          : { ok: true, output: 'ok' },
      },
    })

    const base = makeLoopRuntime(stage, {
      rules: createRulesDelivery(stubRules(answer)),
    })
    const runtime: LoopRuntime = {
      ...base,
      tools: {
        ...base.tools,
        validate: (call) => call.args['content'] === undefined ? '参数错误（write）：缺少必填字段 content' : undefined,
      },
    }

    await run(runtime, '写一个')

    const results = stage.sink.byKind('tool.result')
    expect(results).toHaveLength(1)
    expect(results[0]?.data.ok).toBe(false)
    expect(results[0]?.data.output).toEqual({ text: '参数错误（write）：缺少必填字段 content' })
    expect((results[0]?.data as { notExecuted?: true }).notExecuted).toBeUndefined()
  })
})
