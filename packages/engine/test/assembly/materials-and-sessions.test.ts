import { expect, test, describe } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bindSessionReferences,
  createConversationSession,
  createMaterialReader,
  createModelGateway,
  type ModelRequest,
  type RecordsService,
  type WorkspaceIsolation,
} from '@magic/agent-core'
import { attachShell, makeFauxRecords, makeFauxSink, makeFauxToolRuntime, makeTestStamper } from '@magic/faux'
import type { BackgroundView, Entry, KernelEvent, WorktreeOperation } from '@magic/protocol'
import { createRecordsStore } from '../../src/index.ts'
import { makeEngineStage, readDatabase, removeDir, tempDir } from '../support/faux-stage.ts'

describe('材料分页读取、引用范围与固定引用首秀', () => {
  test('工具调用、大正文、会话引用、授权偏移与协作板条目均按界分页读取且不扩大权限', async () => {
    {
      const dataDir = await mkdtemp(join(tmpdir(), 'memory-tool-source-'))
      const store = createRecordsStore({ dataDir, workspace: [dataDir] })
      try {
        const records = store.serviceFor('source')
        const args = { cmd: '核对参数 😀\n'.repeat(6000), cwd: '/isolated/workspace' }
        const entry = records.appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'call-fixture-1', name: 'exec', args }, at: 1 })
        const read = createMaterialReader({ records, session: 'source' })
        let restored = ''
        let offset = 0
        let pages = 0
        for (;;) {
          const page = await read({ session: 'source', entry, offset, limit: 8000 })
          expect(page.speaker).toBe('tool-call')
          expect(page.kind).toBe('tool-call')
          expect(page.source).toMatchObject({ session: 'source', entry, offset })
          restored += page.text
          pages += 1
          if (page.complete) break
          expect(page.next).toBeGreaterThan(offset)
          offset = page.next!
        }
        expect(restored).toBe(`exec ${JSON.stringify(args)}`)
        expect(pages).toBeGreaterThan(1)
      } finally { store.close(); await rm(dataDir, { recursive: true, force: true }) }
    }

    {
      const dataDir = await mkdtemp(join(tmpdir(), 'memory-source-'))
      const store = createRecordsStore({ dataDir, workspace: [dataDir] })
      try {
        const records = store.serviceFor('source')
        const text = '正文 abc\n'.repeat(6000)
        const blob = await records.blobs.put(text)
        const entry = records.appendEntry({ kind: 'assistant', content: { blob }, payload: { reasoning: '禁止读取思考' }, at: 1 })
        const source = createMaterialReader({ records, session: 'source' })
        let restored = ''
        let offset = 0
        for (;;) {
          const page = await source({ session: 'source', entry, offset, limit: 8000 })
          restored += page.text
          if (page.next === undefined) break
          offset = page.next
        }
        expect(restored).toBe(text)
        expect((await source({ session: 'source', entry, offset: 8000, limit: 20 })).text).toBe(text.slice(8000, 8020))
        expect(restored).not.toContain('禁止读取思考')
        const resultEntry = records.appendEntry({ kind: 'tool-result', content: { text: '省略后的输出' }, payload: { ok: true, output: { blob } }, at: 2 })
        expect((await source({ session: 'source', entry: resultEntry, offset: 100, limit: 50 })).text).toBe(text.slice(100, 150))
        await expect(source({ session: 'other', entry })).rejects.toThrow('绑定范围')
        await expect(source({ session: 'source', entry: resultEntry + 1 })).rejects.toThrow('不存在')
      } finally { store.close(); await rm(dataDir, { recursive: true, force: true }) }
    }

    {
      const dataDir = await mkdtemp(join(tmpdir(), 'memory-ref-'))
      const store = createRecordsStore({ dataDir, workspace: [dataDir] })
      try {
        const records = store.serviceFor('target')
        const source = store.serviceFor('source')
        const entry = source.appendEntry({ kind: 'user', content: { text: '原交代' }, at: 1 })
        const read = createMaterialReader({ records, session: 'target', references: [{ kind: 'session', source: 'source', through: entry, at: 0, marker: '@调查' }] })
        const later = source.appendEntry({ kind: 'assistant', content: { text: '后来认识' }, at: 2 })
        expect((await read({ session: 'source', entry })).text).toBe('原交代')
        await expect(read({ session: 'source', entry: later })).rejects.toThrow('范围')
        await expect(read({ session: 'other', entry })).rejects.toThrow('范围')
        const draft = createMaterialReader({ records, session: 'target', references: [{ kind: 'session', source: 'source', at: 0, marker: '@调查' }] })
        await expect(draft({ session: 'source', entry })).rejects.toThrow('范围')

        const entry2 = source.appendEntry({ kind: 'assistant', content: { text: '前段\n明确证据和后文' }, at: 3 })
        const other = source.appendEntry({ kind: 'assistant', content: { text: '无关内容' }, at: 4 })
        const sliceRead = createMaterialReader({ records, session: 'target', allowedSources: [{ session: 'source', entry: entry2, offset: 3 }] })
        const page = await sliceRead({ session: 'source', entry: entry2, offset: 3, limit: 4 })
        expect(page.text).toBe('明确证据')
        expect(page.next).toBe(7)
        expect((await sliceRead({ session: 'source', entry: entry2, offset: page.next })).text).toBe('和后文')
        await expect(sliceRead({ session: 'source', entry: entry2, offset: 0 })).rejects.toThrow('范围')
        await expect(sliceRead({ session: 'source', entry: other })).rejects.toThrow('范围')
        await expect(sliceRead({ session: 'source', entry: entry2, part: 0, offset: 3 })).rejects.toThrow('范围')
      } finally { store.close(); await rm(dataDir, { recursive: true, force: true }) }
    }

    {
      const base = makeFauxRecords()
      const reads: number[] = []
      const records: RecordsService = {
        ...base,
        async *readEntries() {
          yield {
            id: 10,
            kind: 'agent-message' as const,
            content: { text: '' },
            at: 1,
            source: 'source',
            payload: { collabId: 'work', seq: 5, sender: 'worker-a' },
          }
        },
        collaboration: {
          ...base.collaboration,
          getMessage: (collabId, seq) => {
            reads.push(seq)
            return collabId === 'work' && seq === 5
              ? { seq: 5, collabId: 'work', sender: 'worker-a', content: '来源成员实际收到的回报', mentions: ['coordinator'], createdAt: 1 }
              : undefined
          },
        },
      }
      const read = createMaterialReader({ records, session: 'viewer', allowedSources: [{ session: 'source', entry: 10 }] })
      const page = await read({ session: 'source', entry: 10 })
      expect(page.text).toBe('[Board #5 · @worker-a]\n来源成员实际收到的回报')
      expect(page.speaker).toBe('board:worker-a')
      expect(reads).toEqual([5])
    }
  })

  test('固定引用首次提供最近 8 条真实原文，新覆盖标记不充当历史摘要', async () => {
    for (const covered of [false, true]) {
      const stage = makeEngineStage()
      const app = stage.assemble({ turns: [{ text: '已读引用' }] })
      const shell = attachShell(app.shell)
      try {
        const records = app.records.serviceFor('source')
        const ids = Array.from({ length: 20 }, (_, index) => records.appendEntry({ kind: 'user', content: { text: `历史要求 ${index}。` }, at: index }))
        if (covered) records.coverage.publish({ previousSummary: null, from: ids[0]!, through: ids[18]!, notesSaved: true, at: 30 })
        const bound = await bindSessionReferences({ text: '@来源', refs: [{ kind: 'session', source: 'source', at: 0, marker: '@来源' }] }, records)
        await shell.submit(bound)
        const input = stage.models.at(-1)!.requests[0]!.messages.filter(message => message.role === 'user').map(message => message.content).join('\n')
        expect(input).not.toContain('接续材料已保存于本会话工作笔记')
        expect(input).not.toContain('历史要求 0。')
        expect(input).not.toContain('历史要求 11。')
        expect(input).toContain('历史要求 12。')
        expect(input).toContain('历史要求 19。')
        expect(input.match(/· user · user/g)).toHaveLength(8)
        expect(input).toContain(`未带入的未覆盖记录范围：#1 至 #${ids[12]! - 1}`)
        expect(input).toContain('不能据本次节选判断这些材料不存在')
      } finally { shell.dispose(); app.close(); stage.dispose() }
    }
  })
})

describe('分离思考记录往返、AI 标题装配接线与会话工作区锚定', () => {
  test('分离思考经真实记录库、工具回填和会话重建后逐字段保留', async () => {
    const dir = tempDir('magic-reasoning-')
    let store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const model = 'MiniMax-M3'
    const detail = { type: 'reasoning.text', id: 'r1', index: 0, format: 'MiniMax-response-v1' }
    const expected = { ...detail, text: '先读文件' }
    const bodyText = '与 M3 的内嵌 `<think>` 完全不同。后半段回答仍在。'
    const requests: Record<string, unknown>[] = []
    const build = () => {
      const sink = makeFauxSink()
      const stamper = makeTestStamper({ session: 's1' })
      const gateway = createModelGateway({
        model: 'MiniMax-M3',
        providerId: 'minimax',
        config: { vendor: 'minimax', protocol: 'chat-completions' },
        apiKey: 'test',
        stamper,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body))
          requests.push(body)
          const first = requests.length === 1
          const deltas = first
            ? [
                { reasoning_content: '先读', reasoning_details: [{ ...detail, text: '先读' }] },
                { reasoning_content: '文件', reasoning_details: [{ ...detail, text: '文件' }] },
                { tool_calls: [{ index: 0, id: 'call1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
              ]
            : [{ content: bodyText }]
          const raw = [...deltas.map(delta => ({ delta })), { delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }]
            .map(choice => `data: ${JSON.stringify({ id: 'response', model, created: 1, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }] })}\n\n`).join('') + 'data: [DONE]\n\n'
          return new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
        },
      })
      const session = createConversationSession({
        session: 's1',
        prompt: { cwd: dir, shell: '/bin/sh', platform: 'test', date: '2026-10-07' },
        gateway,
        stamper,
        sink,
        records: store.serviceFor('s1'),
        tools: makeFauxToolRuntime({
          handlers: { read: async () => ({ ok: true, output: '文件内容' }) },
          definitions: [{ name: 'read', summary: '读取测试材料', parameters: { type: 'object', properties: {} }, danger: { level: 'light' } }],
        }),
      })
      return { session, sink }
    }
    const submit = async (built: ReturnType<typeof build>, text: string) => {
      const before = built.sink.byKind('agent.state').filter(e => e.data.state === 'waiting').length
      built.session.submit({ text })
      const until = Date.now() + 3000
      while (Date.now() < until) {
        await new Promise(resolve => setImmediate(resolve))
        if (built.sink.byKind('agent.state').filter(e => e.data.state === 'waiting').length > before) return
      }
      throw new Error('会话未收束')
    }
    try {
      const first = build()
      await submit(first, '读取测试材料并解释标签')
      expect(first.sink.byKind('error')).toEqual([])
      expect(requests).toHaveLength(2)
      const entries: Entry[] = []
      for await (const entry of store.readEntries('s1')) entries.push(entry)
      const assistants = entries.filter(e => e.kind === 'assistant')
      expect(assistants[0]?.payload).toEqual({
        hasToolCalls: true,
        reasoning: '先读文件',
        reasoningState: { protocol: 'chat-completions', endpoint: 'https://api.minimax.cn/v1', provider: 'minimax', model, details: [expected] },
      })
      expect(assistants[1]?.content).toEqual({ text: bodyText })
      const liveText = first.sink.byKind('model.delta').filter(e => e.data.channel === 'text').map(e => ('text' in e.data ? e.data.text : '')).join('')
      expect(liveText).toBe(bodyText)

      store.close()
      store = createRecordsStore({ dataDir: dir, workspace: [dir] })
      const restored = build()
      restored.session.rebuild({ lastTurn: 2, announced: false })
      await submit(restored, '继续')
      expect(requests).toHaveLength(3)
      for (const request of requests.slice(1)) {
        const messages = request.messages as Record<string, unknown>[]
        const assistant = messages.find(m => m.role === 'assistant' && m.tool_calls !== undefined)
        expect(assistant?.tool_calls).toEqual([{ id: 'call1', type: 'function', function: { name: 'read', arguments: '{}' } }])
        expect(assistant?.reasoning_content).toBe('先读文件')
        expect(assistant?.reasoning_details).toEqual([expected])
        expect(messages.some(m => m.role === 'tool' && m.tool_call_id === 'call1' && m.content === '文件内容')).toBe(true)
        expect(request.reasoning_split).toBe(true)
      }
    } finally { store.close(); removeDir(dir) }
  })

  test('AI 标题开关控制旁路生成并广播目录；会话工作区在首条输入按声明序锚定', async () => {
    const isTitleRequest = (request: ModelRequest): boolean =>
      request.messages.length === 2
      && request.messages[0]!.role === 'system'
      && typeof request.messages[0]!.content === 'string'
      && request.messages[0]!.content.startsWith('根据这次编码会话')

    {
      const stage = makeEngineStage()
      try {
        const assembly = stage.assemble({ turns: [{ text: '修复移动端登录按钮' }, { text: '修复移动端登录按钮' }], aiTitle: true })
        const shell = attachShell(assembly.shell, { timeoutMs: 5000 })
        const broadcast = shell.until(event => event.kind === 'session.state' && event.data.sessions.some(row => row.title === '修复移动端登录按钮'))
        await shell.submit('帮我看一下移动端登录页为什么点登录没反应')
        const event = await broadcast
        shell.dispose()
        if (event.kind !== 'session.state') throw new Error('应为 session.state')
        const row = event.data.sessions.find(one => one.title === '修复移动端登录按钮')
        expect(row).toBeDefined()
        expect(event.data.active).toBe(row!.id)
        const titleRequest = stage.models[0]!.requests.find(isTitleRequest)
        expect(titleRequest).toBeDefined()
        expect(titleRequest!.tools).toBeUndefined()
        const titleMsg = titleRequest!.messages[1]!
        expect('content' in titleMsg ? String(titleMsg.content) : '').toContain('<session>')
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeEngineStage()
      try {
        const assembly = stage.assemble({ turns: [{ text: '好的。' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('第一条交代')
        shell.dispose()
        expect(stage.models[0]!.requests.find(isTitleRequest)).toBeUndefined()
        expect((await assembly.records.listSessions())[0]?.title).toBeUndefined()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const first = tempDir('magic-mat-first-')
      const second = tempDir('magic-mat-second-')
      const stage = makeEngineStage({ config: { workspaceRoots: [first, second] } })
      try {
        const assembly = stage.assemble({ turns: [{ text: '好' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('多根之下的一件事')
        shell.dispose()
        assembly.close()
        const raw = readDatabase(assembly.paths.database)
        try {
          expect(JSON.parse(raw.sessions[0]!.workspace!)).toEqual([realpathSync(first), realpathSync(second)])
        } finally { raw.close() }
        expect(assembly.workspaceRoots).toEqual([realpathSync(first), realpathSync(second)])
      } finally { stage.dispose(); removeDir(first); removeDir(second) }
    }
  })

  test('剪贴板图片提交原子校验：坏 base64 拒收不建会话、合法图片落 BlobRef 不留 data、跨会话导出被拒与纯文本模型拒图', async () => {
    const PNG = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    const listFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [])

    {
      const stage = makeEngineStage()
      const assembly = stage.assemble({ turns: [{ text: '收到' }] })
      const handle = attachShell(assembly.shell)
      try {
        const badSettled = handle.until((e: KernelEvent) => e.kind === 'input.settled' && e.data.ref === 'bad-ref')
        assembly.shell.send({
          type: 'input.submit',
          ref: 'bad-ref',
          text: 'Image#1',
          refs: [{
            kind: 'image',
            at: 0,
            marker: 'Image#1',
            source: '剪贴板',
            label: '剪贴板',
            name: '剪贴板',
            mime: 'image/png',
            data: Buffer.from(PNG.slice(0, 30)).toString('base64'),
          }],
        })
        const rejected = await badSettled
        expect(rejected.kind === 'input.settled' && !rejected.data.ok).toBe(true)
        expect(await assembly.records.listSessions()).toHaveLength(0)
        expect(listFiles(assembly.paths.blobs)).toHaveLength(0)

        const done = handle.until((e: KernelEvent) => e.kind === 'turn.end')
        assembly.shell.send({
          type: 'input.submit',
          ref: 'ok-ref',
          text: '请看 Image#1',
          refs: [{
            kind: 'image',
            at: 3,
            marker: 'Image#1',
            source: '剪贴板',
            label: '剪贴板',
            name: '剪贴板',
            mime: 'image/png',
            data: Buffer.from(PNG).toString('base64'),
          }],
        })
        await done
        const sessions = await assembly.records.listSessions()
        expect(sessions).toHaveLength(1)
        const expectedBlob = createHash('sha256').update(PNG).digest('hex')
        expect([...(await assembly.records.blobs.get(expectedBlob))]).toEqual([...PNG])
        const entries = []
        for await (const entry of assembly.records.readEntries(sessions[0]!.id)) entries.push(entry)
        const storedRef = (entries.find((e) => e.kind === 'user')?.payload as { refs?: Record<string, unknown>[] } | undefined)?.refs?.[0]
        expect(storedRef?.['blob']).toBe(expectedBlob)
        expect('data' in (storedRef ?? {})).toBe(false)

        const exported = handle.until((e: KernelEvent) => e.kind === 'image.exported')
        assembly.shell.send({ type: 'image.export', blob: expectedBlob, name: 'shot.png', mime: 'image/png', session: 'other-session' })
        const denied = await exported
        expect(denied.kind === 'image.exported' && denied.data.problem !== undefined).toBe(true)
        expect(denied.kind === 'image.exported' ? denied.data.data : 'bad').toBeUndefined()
      } finally {
        handle.dispose()
        await assembly.shutdown()
        assembly.close()
        stage.dispose()
      }
    }

    {
      const stage = makeEngineStage({
        config: {
          providers: {
            faux: {
              protocol: 'messages',
              baseURL: 'http://127.0.0.1:1',
              apiKey: 'fake',
              modelOverrides: { 'text-only': { capabilities: { image: false } } },
            },
          },
          models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map((c) => [c, { provider: 'faux', model: 'text-only' }])),
        },
      })
      const assembly = stage.assemble({ modelGateway: undefined })
      const handle = attachShell(assembly.shell)
      try {
        const rejected = handle.until((e: KernelEvent) => e.kind === 'input.settled' && e.data.ref === 'no-img' && e.data.ok === false)
        assembly.shell.send({
          type: 'input.submit',
          ref: 'no-img',
          text: '看图 Image#1',
          refs: [{
            kind: 'image',
            at: 3,
            marker: 'Image#1',
            source: '剪贴板',
            label: '剪贴板',
            name: '剪贴板',
            mime: 'image/png',
            data: Buffer.from(PNG).toString('base64'),
          }],
        })
        const event = await rejected
        expect(event.kind === 'input.settled' && !event.data.ok ? event.data.reason : '').toContain('不支持图片')
      } finally {
        handle.dispose()
        await assembly.shutdown()
        assembly.close()
        stage.dispose()
      }
    }
  })

  test('assembly worktree.remove 不做冗余预拦截与 pre-list，将带 cwd 的 runningBackgrounds 透传给 worktreeArbitrator', async () => {
    const stage = makeEngineStage()
    const ops: WorktreeOperation[] = []
    let isolation: WorkspaceIsolation | undefined
    let notifyBackground: ((view: BackgroundView) => void) | undefined

    const assembly = stage.assemble({
      coding: {
        codingSession: (ctx) => {
          isolation = ctx.isolation
          notifyBackground = ctx.backgroundStateChanged
          return {
            tools: [],
            gate: { decide: async () => 'approve' },
            toolExtension: {},
            ownNoteCall: () => false,
            promptSections: () => [],
            formatRules: (text) => text,
            tailBlocks: [],
          }
        },
      },
      worktreeArbitrator: async (_session, request) => {
        ops.push(request)
        if (request.action === 'reconcile') {
          return { ok: true, reconcile: { activeRoot: request.primaryRoot, worktreeId: null, git: null } }
        }
        if (request.action === 'remove') {
          return { ok: true, mutation: { ok: false, error: 'delegated-to-coding' } }
        }
        return { ok: false, reason: `unexpected:${request.action}` }
      },
    })

    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('触发开局会话')
      expect(isolation).toBeDefined()
      expect(notifyBackground).toBeDefined()

      notifyBackground!({
        commands: [
          { id: 'bg-1', command: 'bun run dev', outputPath: '/tmp/bg1.log', startedAt: 1, session: 's1', execution: 'e1', cwd: '/repo/wt' },
          { id: 'bg-no-cwd', command: 'sleep 5', outputPath: '/tmp/bg2.log', startedAt: 2, session: 's1', execution: 'e1' },
        ],
        waiting: [],
      })

      ops.length = 0
      const res = await isolation!.remove!({
        session: 's1',
        primaryRoot: stage.workspace,
        workRoot: 's1',
        target: stage.workspace,
      })
      expect(res).toEqual({ ok: false, error: 'delegated-to-coding' })
      expect(ops).toEqual([
        {
          action: 'remove',
          input: {
            session: 's1',
            primaryRoot: stage.workspace,
            workRoot: 's1',
            target: stage.workspace,
            runningBackgrounds: [{ id: 'bg-1', command: 'bun run dev', cwd: '/repo/wt' }],
          },
        },
      ])
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })
})
