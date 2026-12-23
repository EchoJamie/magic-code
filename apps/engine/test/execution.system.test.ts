import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelRequest } from '@magic/agent-core'
import { createBackgroundRuns, createCodingExtension, createWorkspaceService, type BackgroundRegistry } from '@magic/coding'
import type { Assembly } from '@magic/engine'
import type { ModelMessage, ModelProtocol, ProviderAuth } from '@magic/protocol'
import { attachShell, createFauxGateway, type FauxTurn, type ShellHandle } from '@magic/faux'
import { collaborationRuntime, requestText } from './support/runtime.ts'
import { DEFAULT_CODING_INJECTION, eventsOfKind, lastModel, makeStage, readDatabase, removeDir, tempDir, type StageAssembleOptions } from './support/stage.ts'

const HEADING = '## 还在跑的后台命令'
const BLOCK_MARK = 'BG_BLOCK_MARK'
const OUTPUT_MARK = 'BG_OUTPUT_MARK'
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

function continuationTurn(request: ModelRequest): FauxTurn {
  const system = request.messages[0]
  if (system?.role !== 'system' || typeof system.content !== 'string' || !system.content.startsWith('这是当前模型的独立接续准备')) {
    return { text: '已处理普通输入' }
  }
  const directory = /只维护自身笔记 (.+)，通常/.exec(system.content)![1]!
  const ranges = [...system.content.matchAll(/，记录 (\d+)（[^\n]+?字符 \[(\d+),(\d+)\)/g)]
    .map(match => ({ entry: Number(match[1]), offset: Number(match[2]), end: Number(match[3]) }))
  const results = request.messages.filter(message => message.role === 'tool')
  if (results.some(result => (result.name === 'write' || result.name === 'edit') && result.ok)) {
    return { text: '本段笔记已保存', thinking: '真实保存已确认' }
  }
  if (results.some(result => !result.ok)) return { text: '本段无法完成' }
  const sources = results.filter(result => result.name === 'history_read')
  if (!sources.length) {
    return {
      thinking: '先取真实材料',
      toolCalls: [
        ...ranges.map(({ entry, offset }) => ({ name: 'history_read', args: { entry, offset } })),
        { name: 'plan', args: { action: 'read' } },
        { name: 'ls', args: { path: directory } },
      ],
    }
  }
  const path = join(directory, 'MEMORY.md')
  const listing = results.find(result => result.name === 'ls')!
  const reads = results.filter(result => result.name === 'read')
  if (listing.output.includes('MEMORY.md') && !reads.length) return { toolCalls: [{ name: 'read', args: { path } }] }
  const next = reads.length ? /下一段 from=(\d+)/.exec(reads.at(-1)!.output) : undefined
  if (next) return { toolCalls: [{ name: 'read', args: { path, from: Number(next[1]) } }] }
  let content = reads.map(result => result.output.slice(result.output.indexOf('\n') + 1)).join('')
  for (const source of sources) {
    const page = JSON.parse(source.output) as { text: string; speaker: string; source: { session: string; entry: number; offset: number } }
    const marker = ` [来源](${page.source.session}#${page.source.entry})`
    content = page.source.offset > 0 && content.endsWith(marker)
      ? content.slice(0, -marker.length) + page.text + marker
      : content + (content ? '\n' : '') + `${page.speaker}：${page.text}${marker}`
  }
  return { toolCalls: [{ name: 'write', args: { path, content } }] }
}

function assembleTracked(stage: ReturnType<typeof makeStage>, options: StageAssembleOptions = {}) {
  const background = createBackgroundRuns({
    dir: join(stage.root, 'bg'),
    workspace: createWorkspaceService({ roots: [stage.workspace] }),
  })
  const assembly = stage.assemble({
    ...options,
    coding: {
      ...DEFAULT_CODING_INJECTION,
      coding: createCodingExtension({ backgroundRuns: background }),
      codingFactory: extOpts => createCodingExtension({ ...extOpts, backgroundRuns: background }),
    },
  })
  return { assembly, background }
}

async function reapBackground(background: BackgroundRegistry | undefined): Promise<void> {
  if (background === undefined) return
  for (const run of background.running()) await background.stop(run.id)
}

async function until(probe: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !probe()) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if (!probe()) throw new Error('等待超时')
}

async function nextSessions(handle: ShellHandle, timeoutMs = 5000): Promise<{ readonly active: string; readonly sessions: readonly { id: string; title?: string }[] }> {
  const event = await handle.until(candidate => candidate.kind === 'session.state', timeoutMs)
  if (event.kind !== 'session.state') throw new Error('期望 session.state 事件')
  return { active: event.data.active, sessions: [...event.data.sessions] }
}

function tailsOf(gateway: { readonly requests: readonly { readonly messages: readonly ModelMessage[] }[] }): string[] {
  return gateway.requests.map(request => {
    const first = request.messages[0]
    if (first?.role === 'system' && typeof first.content === 'string' && first.content.includes(HEADING)) {
      throw new Error('静态系统提示词不得包含后台命令动态块')
    }
    const last = request.messages.at(-1)
    if (last === undefined || last.role !== 'user' || typeof last.content !== 'string') return ''
    const marker = last.content.indexOf('【当前运行态】')
    return marker >= 0 ? last.content.slice(marker) : ''
  })
}

function blockLine(system: string, id: string): string | undefined {
  return system.split('\n').find(one => one.startsWith(`- 〔${id}〕`))
}

function messageText(message: { readonly role: string; readonly content?: unknown; readonly name?: string; readonly output?: string }): string {
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) {
    return (message.content as readonly { type: string; text?: string }[])
      .map(part => (part.type === 'text' ? (part.text ?? '') : '〔图片〕'))
      .join('')
  }
  return message.role === 'tool' ? `${message.name ?? ''}: ${message.output ?? ''}` : String(message.output ?? '')
}

function textOfOutput(output: unknown): string {
  const source = output as { readonly text?: unknown } | undefined
  return typeof source?.text === 'string' ? source.text : JSON.stringify(output)
}

describe('exec 后台执行与运行态动态块', () => {
  test('在跑后台命令进动态块，跑完移出且不进条目表；交出去不占本轮并带输出路径回传', async () => {
    const stage = makeStage()
    let reap: (() => Promise<void>) | undefined
    try {
      const turns: readonly FauxTurn[] = [
        { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: `sleep 0.4; echo ${BLOCK_MARK}`, background: true } }] },
        { text: '交出去了，我接着做别的', usage: { inputTokens: 20, outputTokens: 5 } },
        { text: '看到它跑完了' },
      ]
      const { assembly, background } = assembleTracked(stage, { turns })
      reap = () => reapBackground(background)
      const shell = attachShell(assembly.shell)

      await shell.submit('把构建交出去')
      await until(() => eventsOfKind(shell.events, 'turn.end').length >= 3)

      const tails = tailsOf(lastModel(stage))
      expect(tails).toHaveLength(3)
      expect(tails[0]).not.toContain(HEADING)

      const receipt = eventsOfKind(shell.events, 'tool.result')[0]
      expect(receipt?.data.ok).toBe(true)

      const done = eventsOfKind(shell.events, 'exec.background.done')[0]
      expect(done).toBeDefined()
      expect(done?.data.id).toBe('bg-1')
      expect(done?.data.ok).toBe(true)
      const outputPath = done?.data.outputPath ?? ''
      expect(textOfOutput(receipt?.data.output)).toContain(outputPath)
      expect(readFileSync(outputPath, 'utf8')).toContain(BLOCK_MARK)

      expect(tails[1]).toContain(HEADING)
      expect(blockLine(tails[1] ?? '', 'bg-1')).toBe(
        `- 〔bg-1〕sleep 0.4; echo ${BLOCK_MARK}（还在跑 · 输出文件 ${outputPath}）`,
      )
      expect(tails[2]).not.toContain(HEADING)
      expect(tails[2]).not.toContain('bg-1')

      const noticeTurn = lastModel(stage).requests[2]
      const noticeText = (noticeTurn?.messages ?? []).map(messageText).join('\n')
      expect(noticeText).toContain('后台命令跑完了')
      expect(noticeText).toContain(outputPath)

      shell.send({ type: 'session.list' })
      const listed = await nextSessions(shell)
      expect(listed.sessions.find(row => row.id === assembly.session)?.title).toBe('把构建交出去')

      assembly.close()
      const raw = readDatabase(assembly.paths.database)
      try {
        const spoken = raw.entries.map(entry => entry.content_text ?? '')
        expect(spoken.some(text => text.includes(HEADING))).toBe(false)
        expect(spoken.some(text => text.includes('还在跑 · 输出文件'))).toBe(false)
      } finally {
        raw.close()
      }
      shell.dispose()
    } finally {
      await reap?.()
      stage.dispose()
    }
  })

  test('按会话隔离动态块；按 id 停止常驻后台命令后发送停机回执且移出块；压缩碰不到动态块', async () => {
    {
      const stage = makeStage()
      let reap: (() => Promise<void>) | undefined
      try {
        const turns: readonly FauxTurn[] = [
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: `echo ${OUTPUT_MARK}; sleep 60`, background: true } }] },
          { text: '交出去了' },
          { text: '知道它停了' },
          { text: '知道它停了' },
          { text: '知道它停了' },
          { text: '知道它停了' },
        ]
        const { assembly, background } = assembleTracked(stage, { turns })
        reap = () => reapBackground(background)
        const shell = attachShell(assembly.shell)

        await shell.submit('甲这边起个服务')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 2)
        const a = assembly.session!
        const chainA = stage.models[0]!
        expect(tailsOf(chainA)[1]).toContain(HEADING)
        expect(blockLine(tailsOf(chainA)[1] ?? '', 'bg-1')).toContain('sleep 60')
        expect(eventsOfKind(shell.events, 'exec.background.done')).toHaveLength(0)

        shell.send({ type: 'session.new' })
        const b = (await nextSessions(shell)).active
        expect(b).not.toBe(a)

        await shell.submit('乙这边起个服务')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 4)
        const chainB = stage.models[1]!
        const inB = tailsOf(chainB)[1] ?? ''
        expect(blockLine(inB, 'bg-2')).toContain('sleep 60')
        expect(inB).not.toContain('bg-1')

        shell.send({ type: 'session.open', session: a })
        await until(() => eventsOfKind(shell.events, 'session.state').length >= 2)
        await shell.submit('甲再来说一句')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 5)

        expect(stage.models).toHaveLength(2)
        const backInA = tailsOf(chainA)[2] ?? ''
        expect(blockLine(backInA, 'bg-1')).toContain('sleep 60')
        expect(backInA).not.toContain('bg-2')

        const before = eventsOfKind(shell.events, 'turn.end').length
        for (const id of ['bg-1', 'bg-2']) expect((await background.stop(id)).ok).toBe(true)
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= before + 2)
        const doneEvents = eventsOfKind(shell.events, 'exec.background.done')
        expect(doneEvents[0]?.data.stopped).toBe(true)
        expect(doneEvents[0]?.data.ok).toBe(false)
        expect(tailsOf(chainA).at(-1)).not.toContain(HEADING)

        const stoppedText = (chainA.requests.at(-1)?.messages ?? []).map(messageText).join('\n')
        expect(stoppedText).toContain('后台命令已停掉')
        const stoppedNotice = (chainA.requests.at(-1)?.messages ?? []).map(messageText).find(one => one.includes('后台命令已停掉')) ?? ''
        expect(stoppedNotice.split('\n')[1]).toBe(`完整输出在 ${doneEvents[0]?.data.outputPath ?? ''}`)

        shell.dispose()
        assembly.close()
      } finally {
        await reap?.()
        stage.dispose()
      }
    }

    {
      const stage = makeStage()
      let reap: (() => Promise<void>) | undefined
      try {
        const turns: readonly FauxTurn[] = [
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }] },
          { text: '交出去了', usage: { inputTokens: 500, outputTokens: 5 } },
          { text: '答复' },
          { text: '知道它停了' },
        ]
        const tails: string[] = []
        let mainCalls = 0
        const { assembly, background } = assembleTracked(stage, {
          modelGateway: stamper => ({
            stream(request, options) {
              const system = request.messages[0]
              const sysText = system?.role === 'system' && typeof system.content === 'string' ? system.content : ''
              const auxiliary = sysText.startsWith('这是当前模型的独立接续准备')
              const last = request.messages.at(-1)
              const tailText = last?.role === 'user' && typeof last.content === 'string' ? last.content : ''
              if (!auxiliary) {
                expect(sysText).not.toContain(HEADING)
                tails.push(tailText)
              }
              return createFauxGateway({ stamper, turns: [auxiliary ? continuationTurn(request) : turns[mainCalls++]!] }).stream(request, options)
            },
          }),
          context: { compactAtTokens: 100, nearTokens: 0 },
        })
        reap = () => reapBackground(background)
        const shell = attachShell(assembly.shell)

        await shell.submit('起一条后台命令')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 2)
        expect(tails[1]).toContain(HEADING)

        await shell.submit('再来一件')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 3)
        expect(eventsOfKind(shell.events, 'context.compacted').length).toBeGreaterThanOrEqual(1)

        const afterCompact = tails.at(-1) ?? ''
        expect(afterCompact).toContain(HEADING)
        expect(afterCompact).toContain('sleep 60')
        expect(afterCompact).toContain('还在跑')

        await background.stop('bg-1')
        await until(() => eventsOfKind(shell.events, 'turn.end').length >= 4)
        shell.dispose()
        assembly.close()
      } finally {
        await reap?.()
        stage.dispose()
      }
    }
  })
})

describe('Manager 后台命令全生命周期（无 TUI 控制面）', () => {
  test('无 TUI 自动续跑有限命令、选择性停止与防重复停止、模型主动停止与整体 stop 取消接续', async () => {
    {
      const f = await collaborationRuntime('exec-no-tui', call => {
        if (call.index === 0) {
          return {
            tools: [
              { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
              { tool: 'exec', args: { description: '测试命令', command: `while [ ! -f ${quote(join(f.workspace, 'finish'))} ]; do sleep 0.02; done; printf TEST_DONE`, background: true } },
            ],
          }
        }
        if (call.index === 1) return { tool: 'background', args: { action: 'wait', ids: ['bg-2'] } }
        return { text: '测试结果已经处理，服务继续运行。' }
      })
      try {
        f.client.send({ type: 'input.submit', text: '保留服务并等待测试' })
        await f.wait('后台等待', () => f.manager.runs().some(run => run.backgroundWaiting) && f.background()?.commands.length === 2)
        expect(f.calls).toHaveLength(2)
        expect(f.manager.runs()[0]?.background).toBe(2)
        expect(f.store.attention.list()).toHaveLength(0)
        const session = f.session()!
        const before = f.background()!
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
    }

    {
      const f = await collaborationRuntime('exec-stop-target', call => call.index === 0
        ? {
            tools: [
              { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
              { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
            ],
          }
        : call.index === 1 ? { tool: 'background', args: { action: 'wait', ids: ['bg-2'] } } : { text: '已理解用户停止。' })
      try {
        f.client.send({ type: 'input.submit', text: '两个命令，仅等第二个' })
        await f.wait('后台等待', () => f.background()?.waiting.length === 1)
        const command = f.background()!.commands.find(one => one.id === 'bg-2')!
        const target = { execution: command.execution, session: command.session, id: command.id }
        f.client.send({ type: 'background.stop', target: { ...target, execution: 'stale' } })
        await f.wait('拒绝过期代次', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.target.execution === 'stale' && !one.data.result.outcome.ok))
        expect(f.background()?.commands).toHaveLength(2)
        f.client.send({ type: 'background.stop', target: { ...target, session: 'independent-work' } })
        await f.wait('拒绝其他工作', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.target.session === 'independent-work' && !one.data.result.outcome.ok))
        expect(f.calls).toHaveLength(2)
        f.client.send({ type: 'background.stop', target })
        await f.wait('用户停止后自动处理', () => f.calls.length === 3 && f.manager.runs()[0]?.background === 1 && !f.manager.runs()[0]?.backgroundWaiting)
        expect(requestText(f.calls[2])).toContain('用户主动停止')
        expect(requestText(f.calls[2])).toContain('不得将此当作普通失败立即重启')
        f.client.send({ type: 'background.stop', target })
        await f.wait('重复停止已结束目标', () => f.events.some(one => one.kind === 'background.state' && one.data.result?.outcome.ok && one.data.result.outcome.already))
        expect(f.calls).toHaveLength(3)
        expect(f.background()?.commands.map(one => one.id)).toEqual(['bg-1'])
      } finally { await f.close() }
    }

    {
      const f = await collaborationRuntime('exec-model-stop', call => call.index === 0
        ? { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
        : call.index === 1 ? { tool: 'background', args: { action: 'stop', id: 'bg-1' } } : { text: '已停止。' })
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
    }

    {
      const f = await collaborationRuntime('exec-scope-stop', call => call.index === 0
        ? { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
        : { tool: 'background', args: { action: 'wait', ids: ['bg-1'] } })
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
    }
  }, 30_000)

  test('主会话独立后台与 worker 禁止后台互不干扰；常驻执行者陈旧停止回持久终态', async () => {
    {
      const f = await collaborationRuntime('exec-main-only', async call => {
        if (call.model === 'entry-model') {
          if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } }
          if (call.index === 1) return { tool: 'agent', args: { action: 'spawn', name: 'worker-a', role: 'reader', brief: '检查后回板' } }
          if (call.index === 2) return { text: '主后台已启动，等待成员检查完成。' }
          if (call.index === 3) return { tool: 'background', args: { action: 'wait', ids: ['bg-1'] } }
          return { text: '尊重用户停止，后台任务已收尾。' }
        }
        if (call.index === 0) return { tool: 'exec', args: { description: '成员尝试后台', command: 'echo no-bg', background: true } }
        if (call.index === 1) return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 成员不能启后台，已前台完成' } }
        return { text: '成员交付完成。' }
      }, { memberTools: ['read', 'exec'] })
      try {
        f.client.send({ type: 'input.submit', text: '主起后台，成员独立核对' })
        await f.wait('主进入后台等待且成员已上板汇报', () =>
          f.messages().some(m => m.content.includes('成员不能启后台')) &&
          f.background()?.waiting.length === 1)
        const memberReq = f.requests('member-model')[0]!
        const memberTools = (memberReq.body['tools'] as { function: { name: string } }[]).map(tool => tool.function.name)
        for (const forbidden of ['background', 'background_stop', 'background_wait', 'agent']) {
          expect(memberTools).not.toContain(forbidden)
        }
        const memberEntries = await Array.fromAsync(f.store.readEntries(f.member()!.sessionId))
        const bgRefusal = memberEntries.find(entry => entry.kind === 'tool-result' && entry.payload && 'output' in entry.payload && JSON.stringify(entry.payload.output).includes('没有接后台能力'))
        expect(bgRefusal).toBeDefined()
        const commands = f.background()!.commands
        expect(commands).toHaveLength(1)
        expect(commands[0]).toMatchObject({ id: 'bg-1', session: f.session() })
        f.client.send({ type: 'background.stop', target: commands[0]! })
        await f.wait('主后台命令已停止', () => f.background()?.commands.length === 0)
        expect(f.errors).toEqual([])
      } finally { await f.close() }
    }

    {
      const f = await collaborationRuntime('exec-ended-target', call => call.index === 0
        ? { tool: 'exec', args: { description: '测试命令', command: `while [ ! -f ${quote(join(f.workspace, 'finished'))} ]; do sleep 0.02; done`, background: true } }
        : call.index === 1 ? { tool: 'background', args: { action: 'wait', ids: ['bg-1'] } } : { text: '完成已处理。' })
      try {
        f.client.send({ type: 'input.submit', text: '等一个有限命令' })
        await f.wait('已等待', () => f.background()?.waiting.length === 1)
        const target = f.background()!.commands[0]!
        writeFileSync(join(f.workspace, 'finished'), '')
        await f.wait('完成接续', () => f.calls.length === 3)
        f.client.send({ type: 'background.stop', target })
        await f.wait('持久事实答复', () => f.events.some(event => event.kind === 'background.state' && event.data.result?.outcome.ok && event.data.result.outcome.already))
        expect(f.manager.executors().length).toBeGreaterThan(0)
        expect(f.calls).toHaveLength(3)
      } finally { await f.close() }
    }
  }, 30_000)
})

const protocols = ['responses', 'messages', 'chat-completions'] as const
const protoModel = 'local/protocol-loop:exact'
const protoKey = 'protocol-loop-test-key'
const commandArgs = { command: 'echo PROTO_OK', description: '回显测试' }
const promptText = '请执行 echo PROTO_OK，然后告诉我结果。'
const thoughtText = '只执行指定的本地回显命令。'
const answerText = '命令已完成，输出 PROTO_OK。'
const reasoningItem = { type: 'reasoning', id: 'reason-loop', content: [{ type: 'reasoning_text', text: thoughtText }], summary: [], private_field: 'responses-private' }
const thinkingBlock = { type: 'thinking', thinking: thoughtText, signature: 'messages-signature-A-B' }
const chatDetails = [{ type: 'reasoning.text', id: 'chat-reason', text: thoughtText, format: 'local-chat-private' }]
const authOf = (protocol: ModelProtocol): ProviderAuth => protocol === 'responses' ? 'none' : protocol === 'messages' ? 'api-key' : 'bearer'
const pathOf = (protocol: ModelProtocol) => `/custom/v9/${protocol === 'chat-completions' ? 'chat/completions' : protocol}`
const callId = (protocol: ModelProtocol) => `exec-${protocol}`

function sseFrames(protocol: ModelProtocol, first: boolean): object[] {
  const id = callId(protocol), args = JSON.stringify(commandArgs)
  if (protocol === 'responses') {
    return [
      { type: 'response.created', response: { id: 'resp-loop', created_at: 1, model: protoModel } },
      ...(first
        ? [
            { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: reasoningItem.id } },
            { type: 'response.reasoning_text.delta', item_id: reasoningItem.id, output_index: 0, delta: thoughtText },
            { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
            { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc-loop', call_id: id, name: 'exec', arguments: '' } },
            { type: 'response.function_call_arguments.delta', item_id: 'fc-loop', output_index: 1, delta: args.slice(0, 8) },
            { type: 'response.function_call_arguments.delta', item_id: 'fc-loop', output_index: 1, delta: args.slice(8) },
            { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc-loop', call_id: id, name: 'exec', arguments: args, status: 'completed' } },
          ]
        : [
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg-loop' } },
            { type: 'response.output_text.delta', item_id: 'msg-loop', output_index: 0, content_index: 0, delta: answerText },
            { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg-loop' } },
          ]),
      { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 5 } } },
    ]
  }
  if (protocol === 'messages') {
    return [
      { type: 'message_start', message: { id: 'msg-loop', type: 'message', role: 'assistant', model: protoModel, content: [], usage: { input_tokens: 12, output_tokens: 0 } } },
      ...(first
        ? [
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thoughtText } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'messages-signature-A' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: '-B' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id, name: 'exec', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(0, 8) } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(8) } },
            { type: 'content_block_stop', index: 1 },
          ]
        : [
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answerText } },
            { type: 'content_block_stop', index: 0 },
          ]),
      { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]
  }
  const deltas = first
    ? [
        { reasoning_content: thoughtText, reasoning_details: chatDetails },
        { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'exec', arguments: args.slice(0, 8) } }] },
        { tool_calls: [{ index: 0, function: { arguments: args.slice(8) } }] },
      ]
    : [{ content: answerText }]
  return [
    ...deltas.map(delta => ({ choices: [{ index: 0, delta }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 5 } },
  ]
}

type AnyJson = Record<string, any>
type CapturedReq = { protocol: ModelProtocol; url: string; headers: Headers; body: AnyJson }

function startProtocolServer() {
  const requests: CapturedReq[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const protocol = protocols.find(p => new URL(request.url).pathname === pathOf(p))
      if (protocol === undefined || request.method !== 'POST') return new Response('unexpected', { status: 404 })
      const first = !requests.some(r => r.protocol === protocol)
      requests.push({ protocol, url: request.url, headers: request.headers, body: await request.json() as AnyJson })
      const data = sseFrames(protocol, first).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
      return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const origin = `http://127.0.0.1:${server.port}`
  return { requests, origin, baseURL: `${origin}/custom/v9`, stop: () => server.stop(true) }
}

function contentText(content: any): string {
  return typeof content === 'string'
    ? content
    : (content ?? []).filter((p: AnyJson) => ['text', 'input_text', 'output_text'].includes(p.type)).map((p: AnyJson) => p.text).join('')
}

function conversationOf(request: CapturedReq): AnyJson[] {
  return request.body.input ?? request.body.messages
}

function historyOf(request: CapturedReq): AnyJson[] {
  const history: AnyJson[] = []
  for (const message of conversationOf(request)) {
    if (message.role === 'system' || message.role === 'developer' || message.type === 'reasoning') continue
    const text = contentText(message.content)
    if (text && message.role !== 'tool') history.push({ role: message.role, text })
    if (message.type === 'function_call') history.push({ call: message.call_id, name: message.name, args: JSON.parse(message.arguments) })
    if (message.type === 'function_call_output') history.push({ result: message.call_id, text: contentText(message.output) })
    if (message.role === 'tool') history.push({ result: message.tool_call_id, text })
    for (const call of message.tool_calls ?? []) history.push({ call: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) })
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === 'tool_use') history.push({ call: block.id, name: block.name, args: block.input })
      if (block.type === 'tool_result') history.push({ result: block.tool_use_id, text: contentText(block.content) })
    }
  }
  return history
}

function assertPrivateState(request: CapturedReq) {
  if (request.protocol === 'responses') {
    expect(request.body.input.filter((item: AnyJson) => item.type === 'reasoning')).toEqual([reasoningItem])
  } else if (request.protocol === 'messages') {
    expect(request.body.messages.flatMap((m: AnyJson) => Array.isArray(m.content) ? m.content : []).filter((b: AnyJson) => b.type === 'thinking')).toEqual([thinkingBlock])
  } else {
    const assistant = request.body.messages.find((m: AnyJson) => m.role === 'assistant' && m.tool_calls?.length)
    expect(assistant.reasoning_content).toBe(thoughtText)
    expect(assistant.reasoning_details).toEqual(chatDetails)
  }
}

function storedExecCalls(database: string): string[] {
  const db = readDatabase(database)
  try {
    return db.entries.filter(e => e.kind === 'tool-call').map(e => {
      const payload = JSON.parse(e.payload!)
      expect(payload).toEqual({ id: expect.any(String), name: 'exec', args: commandArgs })
      return payload.id
    })
  } finally { db.close() }
}

describe('三协议真装配 exec 与同会话协议切换循环', () => {
  for (const protocol of protocols) {
    test(`真装配 ${protocol}：exec 执行、回填与推理私有态${protocol === 'responses' ? '及同会话往返切换' : ''}`, async () => {
      let assembly: Assembly | undefined
      let shell: ShellHandle | undefined
      const endpoint = startProtocolServer()
      const stage = makeStage({
        config: {
          providers: { local: { baseURL: endpoint.baseURL, protocol, auth: authOf(protocol), apiKey: protoKey } },
          models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map(choice => [choice, { provider: 'local', model: protoModel }])),
        },
      })
      try {
        assembly = stage.assemble({
          modelGateway: undefined,
          environment: { PATH: '/usr/bin:/bin', SHELL: '/bin/sh', OPENAI_API_KEY: 'ENV_SENTINEL', ANTHROPIC_API_KEY: 'ENV_SENTINEL', MAGIC_LOCAL_API_KEY: 'ENV_SENTINEL' },
          modelFetch: (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input))
            if (url.origin !== endpoint.origin) throw new Error(`禁止非夹具模型请求：${url.origin}`)
            return globalThis.fetch(input, init)
          },
        })
        shell = attachShell(assembly.shell, { timeoutMs: 5000 })
        await shell.submit(promptText)
        expect(eventsOfKind(shell.events, 'error')).toEqual([])
        expect(eventsOfKind(shell.events, 'turn.end').map(e => e.data.reason)).toEqual(['settled', 'settled'])
        expect(eventsOfKind(shell.events, 'tool.result').map(e => ({ ok: e.data.ok, text: String((e.data.output as { text?: string }).text ?? '') }))).toEqual([
          { ok: true, text: expect.stringMatching(/^\[退出 0 · .+\]\nPROTO_OK\n$/) },
        ])
        expect(endpoint.requests).toHaveLength(2)
        const [first, second] = endpoint.requests as [CapturedReq, CapturedReq]
        expect(historyOf(first)).toEqual([{ role: 'user', text: promptText }])
        const pair = storedExecCalls(assembly.paths.database)[0]!
        expect(pair).toBe(callId(protocol))
        const completed = [
          { role: 'user', text: promptText },
          { call: pair, name: 'exec', args: commandArgs },
          { result: pair, text: expect.stringMatching(/^\[退出 0 · .+\]\nPROTO_OK\n/) },
        ]
        expect(historyOf(second)).toEqual(completed)
        expect(conversationOf(second).slice(0, conversationOf(first).length)).toEqual(conversationOf(first))
        assertPrivateState(second)

        const db = readDatabase(assembly.paths.database)
        let session: string
        try {
          expect(db.sessions).toHaveLength(1)
          session = db.sessions[0]!.id
          const assistants = db.entries.filter(e => e.kind === 'assistant')
          expect(assistants.at(-1)?.content_text).toBe(answerText)
          const payload = JSON.parse(assistants[0]!.payload!)
          expect(payload.reasoning).toBe(thoughtText)
          expect(payload.reasoningState).toMatchObject({ provider: 'local', model: protoModel, protocol, endpoint: endpoint.baseURL })
        } finally { db.close() }

        if (protocol === 'responses') {
          const switchTo = (next: ModelProtocol) => {
            const config = JSON.parse(readFileSync(stage.configPath, 'utf8'))
            config.providers.local.protocol = next
            config.providers.local.auth = authOf(next)
            writeFileSync(stage.configPath, JSON.stringify(config))
          }
          switchTo('messages')
          const nextPrompt = '在同一会话再执行一次。'
          await shell.submit(nextPrompt)
          expect(endpoint.requests).toHaveLength(4)
          const switched = endpoint.requests[2]!
          const refilled = endpoint.requests[3]!
          const oldHistory = [...completed, { role: 'assistant', text: answerText }, { role: 'user', text: nextPrompt }]
          expect(historyOf(switched)).toEqual(oldHistory)
          expect(JSON.stringify(switched.body)).not.toContain(thoughtText)
          expect(JSON.stringify(switched.body)).not.toContain('responses-private')
          const nextPair = storedExecCalls(assembly.paths.database)[1]!
          expect(nextPair).not.toBe(pair)
          expect(historyOf(refilled)).toEqual([...oldHistory, { call: nextPair, name: 'exec', args: commandArgs }, { result: nextPair, text: expect.stringMatching(/^\[退出 0 · .+\]\nPROTO_OK\n/) }])
          assertPrivateState(refilled)
          expect(JSON.stringify(refilled.body)).not.toContain('responses-private')

          switchTo('responses')
          await shell.submit('保留之前记录，确认即可。')
          expect(endpoint.requests).toHaveLength(5)
          const returned = endpoint.requests[4]!
          expect(historyOf(returned)).toEqual([...historyOf(refilled), { role: 'assistant', text: answerText }, { role: 'user', text: '保留之前记录，确认即可。' }])
          assertPrivateState(returned)
          expect(JSON.stringify(returned.body)).not.toContain('messages-signature')
          const after = readDatabase(assembly.paths.database)
          try {
            expect(after.sessions.map(s => s.id)).toEqual([session])
            const sources = after.entries.filter(e => e.kind === 'assistant').map(e => JSON.parse(e.payload ?? 'null')?.reasoningState).filter(Boolean)
            expect(sources.map(s => s.protocol)).toEqual(['responses', 'messages'])
            expect(sources[0].items).toEqual([reasoningItem])
            expect(sources[1].items).toEqual([thinkingBlock])
          } finally { after.close() }
        }

        expect(eventsOfKind(shell.events, 'error')).toEqual([])
        for (const req of endpoint.requests) {
          expect(req.url).toBe(endpoint.origin + pathOf(req.protocol))
          expect(req.body.model).toBe(protoModel)
          expect(req.headers.get('authorization')).toBe(authOf(req.protocol) === 'bearer' ? `Bearer ${protoKey}` : null)
          expect(req.headers.get('x-api-key')).toBe(authOf(req.protocol) === 'api-key' ? protoKey : null)
          expect(req.body.tools.some((tool: AnyJson) => (tool.function?.name ?? tool.name) === 'exec')).toBe(true)
          expect(JSON.stringify(req.body)).not.toContain('ENV_SENTINEL')
          if (req.protocol === 'responses') {
            expect(req.body.store).toBe(false)
            expect(req.body.truncation).toBe('disabled')
          }
        }
      } finally {
        shell?.dispose()
        assembly?.close()
        await endpoint.stop()
        stage.dispose()
      }
    }, 15_000)
  }

  test('后台任务跨会话隔离：A 后台完结自动续轮不改变 B 当前选择与端点', async () => {
    const requests: { path: string; model: string; body: Record<string, unknown> }[] = []
    let releasePath = ''
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>
        const wire = { path: new URL(request.url).pathname, model: String(body['model']), body }
        const index = requests.length
        requests.push(wire)
        const tool =
          index === 0
            ? { name: 'exec', args: { description: '测试命令', command: `while [ ! -f '${releasePath}' ]; do sleep 0.02; done; printf A_BACKGROUND_DONE`, background: true } }
            : index === 1
              ? { name: 'background', args: { action: 'wait', ids: ['bg-1'] } }
              : undefined
        const delta = tool
          ? { tool_calls: [{ index: 0, id: `call-${index}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
          : { content: `reply:${wire.path}:${wire.model}` }
        const chunk = (d: unknown, finish?: string) =>
          `data: ${JSON.stringify({ id: `r-${index}`, object: 'chat.completion.chunk', created: 1, model: wire.model, choices: [{ index: 0, delta: d, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
        return new Response(chunk(delta) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    const endpointOrigin = `http://127.0.0.1:${server.port}`
    const selections = {
      a: { choice: 'cantrip' as const, provider: 'service-a', model: 'A/Exact:2026', protocol: 'chat-completions' as const, endpoint: `${endpointOrigin}/service-a/v1` },
      b: { choice: 'spell' as const, provider: 'service-b', model: 'B/Exact:2026', protocol: 'chat-completions' as const, endpoint: `${endpointOrigin}/service-b/v2` },
    }
    const stage = makeStage({
      config: {
        providers: Object.fromEntries(
          Object.values(selections).map((s) => [s.provider, { protocol: s.protocol, baseURL: s.endpoint, auth: 'none' }]),
        ),
        models: {
          default: { provider: selections.a.provider, model: selections.a.model },
          cantrip: { provider: selections.a.provider, model: selections.a.model },
          spell: { provider: selections.b.provider, model: selections.b.model },
        },
      },
    })
    releasePath = join(stage.workspace, 'release-a-bg')
    const assembly = stage.assemble({
      modelGateway: undefined,
      modelFetch: async (input: unknown, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.origin !== endpointOrigin) throw new Error(`测试禁止外网请求：${url.origin}`)
        return fetch(input as string, init)
      },
    })
    const handle = attachShell(assembly.shell, { timeoutMs: 5000 })
    const runtimeDir = tempDir('magic-bg-iso-')
    try {
      await handle.submit('A_START_BACKGROUND')
      const a = assembly.session!
      const waitingBg = handle.events.find((e) => e.kind === 'background.state' && e.session === a && e.data.waiting.includes(a))
      if (!waitingBg) await handle.until((e) => e.kind === 'background.state' && e.session === a && e.data.waiting.includes(a))

      const bState = handle.until((e) => e.kind === 'session.state')
      handle.send({ type: 'session.new' })
      const bEvent = await bState
      if (bEvent.kind !== 'session.state') throw new Error('expected session.state')
      const b = bEvent.data.active
      expect(assembly.switchModel({ choice: 'spell' })).toEqual({ ok: true, selection: selections.b })
      await handle.submit('B_FIRST')

      const from = handle.events.length
      const resumed = handle.until((e) => e.kind === 'agent.state' && e.data.state === 'waiting' && e.session === a)
      writeFileSync(releasePath, 'ready')
      await resumed
      const modelEvents = handle.events.slice(from).filter((e) => e.kind.startsWith('model.'))
      expect(handle.events.slice(from).some((e) => e.kind === 'turn.end' && e.session === a)).toBe(true)
      expect(handle.events.slice(from).some((e) => e.kind === 'exec.background.done' && e.session === a)).toBe(true)
      expect(JSON.stringify(requests.at(-1)?.body)).toContain('〔后台命令跑完了〕')
      expect([...new Set(modelEvents.map((e) => e.session))]).toEqual([a])
      expect(assembly.session).toBe(b)
      expect(assembly.models?.current()).toEqual(selections.b)

      const beforeB = handle.events.length
      await handle.submit('B_AFTER_A_FINISHED')
      expect(requests.at(-1)).toMatchObject({ path: '/service-b/v2/chat/completions', model: selections.b.model })
      expect([...new Set(handle.events.slice(beforeB).filter((e) => e.kind.startsWith('model.')).map((e) => e.session))]).toEqual([b])
    } finally {
      try {
        await assembly.shutdown()
      } finally {
        handle.dispose()
        assembly.close()
        server.stop(true)
        removeDir(runtimeDir)
        stage.dispose()
      }
    }
  }, 15_000)
})
